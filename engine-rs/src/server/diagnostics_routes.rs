//! 渲染进程诊断端点（R94 批一/1731 号）——双腿同路径
//! `POST /api/v1/diagnostics/renderer`。
//!
//! 回退腿（浏览器）与壳（`cmd_r94_report_renderer_diagnostic`）共同的上游
//! 落点：`<root>/.inkos/diagnostics/renderer.log` JSONL（1 MiB 轮转 `.1` 单代，
//! 与 TS 腿 `server.ts` appendRendererDiagnosticLine、壳 observability 同形态）。
//!
//! 信封投影 + 逐字段截断 + R92 脱敏在写盘前执行（不信任传输层）：
//! - kind 白名单六种；message 必填非空字符串（否则 400 INVALID_REPORT）
//! - 未知键一律丢弃（日志行是结构化面，不收垃圾）
//! - 逐字段 `sanitize_error_text`（查询串密钥/Bearer/x-goog-api-key 值 →
//!   `[REDACTED]`）+ 按码点截断（message/stack/componentStack 8000，其余
//!   小字段各自更紧的上限——与 TS 投影同值）
//!
//! 键序备案：serde_json 缺省 BTreeMap（字母序）输出，TS `JSON.stringify` 是
//! 插入序——JSONL 行键序两腿不同属既定事实，消费者按键名读（哨兵测试与
//! engine-contract-diff 均不比对该文件的键序）。

use std::path::{Path, PathBuf};

use axum::extract::State;
use axum::http::StatusCode;
use axum::Json;
use serde_json::{json, Value};

use super::books_routes::BooksRuntime;
use crate::utils::sanitize_error::sanitize_error_text;

/// kind 白名单（与前端 RENDERER_DIAGNOSTIC_KINDS、TS 投影同集）。
const RENDERER_KINDS: [&str; 6] = [
    "window-error",
    "unhandled-rejection",
    "react-uncaught",
    "react-caught",
    "react-recoverable",
    "react-boundary",
];

/// 单字段截断上限（与前端 RENDERER_FIELD_MAX_CHARS、TS 投影、壳命令同值）。
pub const RENDERER_FIELD_MAX_CHARS: usize = 8000;
/// renderer.log 单文件上限；超过轮转 `.1`（单代保留，磁盘 ~2 MiB 有界）。
pub const RENDERER_LOG_MAX_BYTES: u64 = 1024 * 1024;

/// 诊断目录（R70 log_dir 的 diagnostics 姊妹面：`<root>/.inkos/diagnostics`）。
pub fn diagnostics_dir(root: &Path) -> PathBuf {
    root.join(".inkos").join("diagnostics")
}

fn now_millis() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

fn field_max(kind: FieldKind) -> Option<usize> {
    match kind {
        FieldKind::Large => Some(RENDERER_FIELD_MAX_CHARS),
        FieldKind::Route => Some(500),
        FieldKind::SessionId => Some(200),
        FieldKind::AppVersion => Some(100),
        FieldKind::UserAgent => Some(300),
    }
}

#[derive(Clone, Copy)]
enum FieldKind {
    Large,
    Route,
    SessionId,
    AppVersion,
    UserAgent,
}

fn optional_text(body: &Value, key: &str, kind: FieldKind) -> Option<String> {
    let raw = body.get(key)?.as_str()?;
    if raw.is_empty() {
        return None;
    }
    Some(sanitize_error_text(raw, &[], field_max(kind)))
}

/// 信封投影：kind 白名单 + message 必填非空字符串；未知键一律丢弃；
/// 逐字段脱敏+截断。非法 → None（端点回 400）。
pub fn project_renderer_report(body: &Value) -> Option<Value> {
    if !body.is_object() {
        return None;
    }
    let kind = body.get("kind")?.as_str()?;
    if !RENDERER_KINDS.contains(&kind) {
        return None;
    }
    let message = body.get("message")?.as_str()?;
    if message.is_empty() {
        return None;
    }
    let ts = match body.get("ts").and_then(Value::as_f64) {
        // f64→u64 cast 自带饱和语义（Rust 1.45+），无需 min 钳制。
        Some(v) if v.is_finite() && v > 0.0 => v as u64,
        _ => now_millis(),
    };
    let mut object = serde_json::Map::new();
    object.insert("ts".to_string(), json!(ts));
    object.insert("kind".to_string(), json!(kind));
    object.insert(
        "message".to_string(),
        json!(sanitize_error_text(
            message,
            &[],
            Some(RENDERER_FIELD_MAX_CHARS)
        )),
    );
    object.insert(
        "route".to_string(),
        json!(optional_text(body, "route", FieldKind::Route).unwrap_or_default()),
    );
    object.insert(
        "sessionId".to_string(),
        json!(optional_text(body, "sessionId", FieldKind::SessionId).unwrap_or_default()),
    );
    object.insert(
        "appVersion".to_string(),
        json!(optional_text(body, "appVersion", FieldKind::AppVersion).unwrap_or_default()),
    );
    object.insert(
        "userAgent".to_string(),
        json!(optional_text(body, "userAgent", FieldKind::UserAgent).unwrap_or_default()),
    );
    if let Some(stack) = optional_text(body, "stack", FieldKind::Large) {
        object.insert("stack".to_string(), json!(stack));
    }
    if let Some(component_stack) = optional_text(body, "componentStack", FieldKind::Large) {
        object.insert("componentStack".to_string(), json!(component_stack));
    }
    Some(Value::Object(object))
}

/// JSONL 追加（目录惰性创建；≥1 MiB 先轮转 `.1` 再追加）。
///
/// 整行（含换行）**一次 `write_all` 落盘**：`File` 无缓冲，`writeln!` 会把
/// serde_json 的 Display 分片逐片变成多次小 write——并发追加方（不同 tokio
/// worker 上的报告）可能在行中间插入，产出一行两个 JSON 对象的损坏行；
/// O_APPEND 下单次 write 原子落整行（1737 号）。writer 经参数注入供测试
/// 钉「每行恰一次 write」。
pub fn append_renderer_diagnostic_line(dir: &Path, line: &Value) -> std::io::Result<()> {
    append_renderer_diagnostic_line_with(dir, line, |log_path| {
        std::fs::OpenOptions::new()
            .create(true)
            .append(true)
            .open(log_path)
    })
}

fn append_renderer_diagnostic_line_with<W: std::io::Write>(
    dir: &Path,
    line: &Value,
    open: impl FnOnce(&Path) -> std::io::Result<W>,
) -> std::io::Result<()> {
    std::fs::create_dir_all(dir)?;
    let log_path = dir.join("renderer.log");
    if let Ok(meta) = std::fs::metadata(&log_path) {
        if meta.is_file() && meta.len() >= RENDERER_LOG_MAX_BYTES {
            let rotated = dir.join("renderer.log.1");
            let _ = std::fs::remove_file(&rotated);
            match std::fs::rename(&log_path, rotated) {
                // 并发追加方抢先完成同一次轮转（日志已被挪走）——照常追加到
                // 新文件，不是写入失败。
                Err(err) if err.kind() == std::io::ErrorKind::NotFound => {}
                result => result?,
            }
        }
    }
    let mut writer = open(&log_path)?;
    write_line(&mut writer, line)
}

/// 整行序列化后单次写入（契约面：调用方拿到的是「一行 = 一次 write」）。
fn write_line<W: std::io::Write>(writer: &mut W, line: &Value) -> std::io::Result<()> {
    let mut text = line.to_string();
    text.push('\n');
    writer.write_all(text.as_bytes())
}

/// `POST /api/v1/diagnostics/renderer`——投影/脱敏后追加一行，`{"ok":true}`。
///
/// 与 TS 腿同契约（1737 号双腿活体对照后对齐）：请求体不问 `Content-Type`
/// 直接按 JSON 解析（TS `c.req.json()` 不校验 content-type——此前 `Json`
/// 提取器对缺头请求回 415、对非法 JSON 回显解析器内部报错的 text/plain，
/// 两腿同一请求结果不同）；任何不可用信封（非法 JSON / 非对象 / kind 白名单
/// 外 / 缺 message）统一回 `400 {"error":{"code":"INVALID_REPORT",...}}`，
/// 落盘失败回 `500 {"ok":false}`——状态码与响应体同 TS。备案：请求体沿
/// axum 缺省 2 MiB 上限（超限 413）——TS 侧无上限，属防护性差异。
///
/// 落盘经 `spawn_blocking`（763/764 号惯例：async handler 内的磁盘 I/O 不占
/// tokio worker）。
pub async fn post_renderer_diagnostic(
    State(runtime): State<BooksRuntime>,
    body: axum::body::Bytes,
) -> axum::response::Response {
    use axum::response::IntoResponse;

    let parsed = serde_json::from_slice::<Value>(&body).ok();
    let Some(projected) = parsed.as_ref().and_then(project_renderer_report) else {
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({
                "error": {
                    "code": "INVALID_REPORT",
                    "message": "invalid renderer diagnostic report",
                }
            })),
        )
            .into_response();
    };
    let dir = diagnostics_dir(runtime.state.project_root());
    let appended =
        tokio::task::spawn_blocking(move || append_renderer_diagnostic_line(&dir, &projected))
            .await;
    match appended {
        Ok(Ok(())) => Json(json!({ "ok": true })).into_response(),
        _ => (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(json!({ "ok": false })),
        )
            .into_response(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::llm::agent_router::{AgentRouter, LlmEndpointConfig};
    use crate::server::books_routes::BooksRuntime;
    use crate::state::manager::StateManager;
    use axum::routing::post;
    use axum::Router;

    /// 最小测试路由（仅本端点；完整组合由 router_books 挂载——R91 教训：
    /// 测试 router 必须真实注册被测路由，否则 405 假红）。
    fn app(root: &Path) -> Router {
        let runtime = BooksRuntime {
            hub: std::sync::Arc::new(crate::server::sse::BroadcastHub::new()),
            state: std::sync::Arc::new(StateManager::new(root)),
            router: std::sync::Arc::new(AgentRouter::new(
                LlmEndpointConfig {
                    context_window_tokens: 128_000,
                    base_url: "http://127.0.0.1:9".into(),
                    api_key: "k".into(),
                    model: "m".into(),
                    max_tokens: 1024,
                    extra_headers: Default::default(),
                },
                Default::default(),
            )),
            builtin_genres_dir: root.to_path_buf(),
            revision_gate: crate::pipeline::merged_audit::RevisionGate::default(),
        };
        Router::new().route(
            "/api/v1/diagnostics/renderer",
            post(post_renderer_diagnostic).with_state(runtime),
        )
    }

    /// 临时项目根（RAII）。1737 号：1731 的 `temp_root()` 以「pid + 纳秒时间戳」
    /// 命名——macOS 墙钟只到微秒级，并行用例同瞬间启动会拿到**同一个根**（整组
    /// 连跑实测 mkfifo EEXIST，4/5 轮红）；`tempdir` 由系统保证唯一，离开作用域
    /// 自动清理（也免去各用例尾部的手工 remove_dir_all）。
    fn temp_root() -> tempfile::TempDir {
        tempfile::tempdir().expect("temp root")
    }

    #[test]
    fn projection_accepts_valid_envelope_and_redacts_query_secrets() {
        let body: Value = serde_json::from_str(
            r##"{"ts":1700000000000,"kind":"window-error",
                "message":"fetch failed: https://api.example.com/v1?key=test-key-abc123",
                "stack":"at fn (url:1)\nBearer sk-test-token-xyz","route":"#/book/b1",
                "sessionId":"s1","appVersion":"2.0.0","userAgent":"ua",
                "unknownJunk":{"drop":"me"}}"##,
        )
        .expect("valid json");
        let projected = project_renderer_report(&body).expect("valid envelope");
        let text = projected.to_string();
        assert!(
            text.contains("[REDACTED]"),
            "query/bearer 值应被脱敏: {text}"
        );
        assert!(
            !text.contains("test-key-abc123"),
            "原始密钥不得落盘: {text}"
        );
        assert!(
            !text.contains("sk-test-token-xyz"),
            "原始 bearer 不得落盘: {text}"
        );
        assert!(
            !text.contains("unknownJunk"),
            "未知键必须被投影丢弃: {text}"
        );
        assert_eq!(
            projected.get("kind").and_then(Value::as_str),
            Some("window-error")
        );
        assert_eq!(
            projected.get("ts").and_then(Value::as_u64),
            Some(1700000000000)
        );
    }

    #[test]
    fn projection_rejects_invalid_envelopes() {
        assert!(project_renderer_report(&Value::Null).is_none());
        assert!(project_renderer_report(&json!("str")).is_none());
        assert!(
            project_renderer_report(&json!({"kind":"not-a-kind","message":"m"})).is_none(),
            "kind 白名单外必须拒绝",
        );
        assert!(
            project_renderer_report(&json!({"kind":"window-error"})).is_none(),
            "缺 message 必须拒绝",
        );
        assert!(
            project_renderer_report(&json!({"kind":"window-error","message":""})).is_none(),
            "空 message 必须拒绝",
        );
    }

    #[tokio::test]
    async fn endpoint_appends_sanitized_line_to_diagnostics_file() {
        use tower::util::ServiceExt;
        let root = temp_root();
        let router = app(root.path());
        let body = json!({
            "kind": "react-boundary",
            "message": "render blew up at https://x.example/?api_key=test-key-qq7",
            "componentStack": "in ChapterReader",
            "appVersion": "2.0.0",
        });
        let response = router
            .oneshot(
                axum::http::Request::builder()
                    .method("POST")
                    .uri("/api/v1/diagnostics/renderer")
                    .header("content-type", "application/json")
                    .body(axum::body::Body::from(body.to_string()))
                    .expect("request"),
            )
            .await
            .expect("response");
        assert_eq!(response.status(), axum::http::StatusCode::OK);
        let line = std::fs::read_to_string(diagnostics_dir(root.path()).join("renderer.log"))
            .expect("diagnostics file");
        assert!(line.trim_end().ends_with('}'), "JSONL 单行: {line}");
        assert!(line.contains("[REDACTED]"), "写盘行应已脱敏: {line}");
        assert!(
            !line.contains("test-key-qq7"),
            "写盘行不得含原始密钥: {line}"
        );
    }

    /// 端点直打（含响应体文本）：供错误面/落盘面断言复用。
    async fn post_body(root: &Path, headers: &[(&str, &str)], body: &str) -> (StatusCode, String) {
        use tower::util::ServiceExt;
        let router = app(root);
        let mut builder = axum::http::Request::builder()
            .method("POST")
            .uri("/api/v1/diagnostics/renderer");
        for (name, value) in headers {
            builder = builder.header(*name, *value);
        }
        let response = router
            .oneshot(
                builder
                    .body(axum::body::Body::from(body.to_string()))
                    .expect("request"),
            )
            .await
            .expect("response");
        let status = response.status();
        let bytes = axum::body::to_bytes(response.into_body(), usize::MAX)
            .await
            .expect("body");
        (
            status,
            String::from_utf8(bytes.to_vec()).expect("utf-8 body"),
        )
    }

    /// 1737 号：错误面与 TS 腿逐键同形——TS 对任何不可用信封统一回 400
    /// `{"error":{"code":"INVALID_REPORT","message":"invalid renderer diagnostic report"}}`。
    /// 此前 `Json` 提取器回空体 400 / text/plain 解析器内部报错。
    #[tokio::test]
    async fn endpoint_error_face_matches_ts_leg() {
        let root = temp_root();
        let json_headers = [("content-type", "application/json")];
        for (label, body) in [
            ("非法 JSON", r#"{"kind":"#),
            ("JSON 数组（非对象）", "[]"),
            ("空 body", ""),
            ("kind 白名单外", r#"{"kind":"bogus","message":"m"}"#),
            ("缺 message", r#"{"kind":"window-error"}"#),
            ("空 message", r#"{"kind":"window-error","message":""}"#),
        ] {
            let (status, text) = post_body(root.path(), &json_headers, body).await;
            assert_eq!(status, StatusCode::BAD_REQUEST, "{label}");
            let parsed: Value = serde_json::from_str(&text).unwrap_or_else(|_| {
                panic!("{label}：错误体必须是 JSON（与 TS 同形），实际 {text:?}")
            });
            assert_eq!(parsed["error"]["code"], "INVALID_REPORT", "{label}");
            assert_eq!(
                parsed["error"]["message"], "invalid renderer diagnostic report",
                "{label}"
            );
        }
        assert!(!diagnostics_dir(root.path()).exists(), "全部拒收面零写盘");
    }

    /// 1737 号：请求体不问 Content-Type——TS `c.req.json()` 不校验 content-type
    /// （缺头 + 合法 JSON = 200 落盘）；此前 `Json` 提取器对缺头请求回 415。
    #[tokio::test]
    async fn endpoint_accepts_json_body_without_content_type_like_ts_leg() {
        let root = temp_root();
        let (status, text) = post_body(
            root.path(),
            &[],
            r#"{"kind":"window-error","message":"no content type"}"#,
        )
        .await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(text, r#"{"ok":true}"#);
        let line = std::fs::read_to_string(diagnostics_dir(root.path()).join("renderer.log"))
            .expect("diagnostics file");
        assert!(line.contains("no content type"), "缺头请求同样落盘: {line}");
    }

    /// 1737 号：落盘失败回 `500 {"ok":false}`（TS 同形）——把 `.inkos` 占成
    /// 普通文件，diagnostics 目录创建失败。
    #[tokio::test]
    async fn endpoint_write_failure_returns_ok_false_500() {
        let root = temp_root();
        std::fs::write(root.path().join(".inkos"), b"not a dir").expect("block .inkos");
        let (status, text) = post_body(
            root.path(),
            &[("content-type", "application/json")],
            r#"{"kind":"window-error","message":"m"}"#,
        )
        .await;
        assert_eq!(status, StatusCode::INTERNAL_SERVER_ERROR);
        assert_eq!(text, r#"{"ok":false}"#);
    }

    /// 1737 号：整行（含换行）单次 write 落盘——`writeln!` 形态会把 serde_json
    /// 的 Display 分片变成多次小 write，并发追加可在行中间交错。
    #[test]
    fn append_line_is_a_single_write() {
        use std::io::Write;
        use std::sync::atomic::{AtomicUsize, Ordering};
        struct CountingWriter {
            buffer: std::sync::Arc<std::sync::Mutex<Vec<u8>>>,
            writes: std::sync::Arc<AtomicUsize>,
        }
        impl Write for CountingWriter {
            fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
                self.writes.fetch_add(1, Ordering::SeqCst);
                self.buffer.lock().unwrap().extend_from_slice(buf);
                Ok(buf.len())
            }
            fn flush(&mut self) -> std::io::Result<()> {
                Ok(())
            }
        }
        let buffer = std::sync::Arc::new(std::sync::Mutex::new(Vec::new()));
        let writes = std::sync::Arc::new(AtomicUsize::new(0));
        let (writer_buffer, writer_writes) = (buffer.clone(), writes.clone());
        let dir = temp_root();
        let value = json!({
            "ts": 1,
            "kind": "window-error",
            "message": "多行\n内容",
            "route": "#/x",
        });
        append_renderer_diagnostic_line_with(dir.path(), &value, move |_| {
            Ok(CountingWriter {
                buffer: writer_buffer,
                writes: writer_writes,
            })
        })
        .expect("append");
        assert_eq!(
            writes.load(Ordering::SeqCst),
            1,
            "整行（含换行）必须单次 write 落盘"
        );
        let text = String::from_utf8(buffer.lock().unwrap().clone()).expect("utf-8 line");
        assert!(text.ends_with('\n'), "行尾换行必须在同一次 write 内");
        assert!(
            !text.trim_end_matches('\n').contains('\n'),
            "一行 = 一个物理行（内部换行已转义）: {text:?}"
        );
        let parsed: Value = serde_json::from_str(text.trim_end()).expect("行是单个 JSON 值");
        assert_eq!(parsed["message"], "多行\n内容");
    }

    /// 1737 号：落盘经 `spawn_blocking`——handler 内的磁盘 I/O 不得占 tokio
    /// 运行时线程。用命名管道把 `open()` 确定性卡住：`renderer.log` 是 FIFO
    /// 时以写端打开会阻塞到读端出现；此时同一（current_thread 运行时）线程上
    /// 的其他任务必须仍能推进。看门狗线程 2s 后兜底开读端——修复缺失时运行
    /// 时线程被 `open()` 卡死、只能靠看门狗解围 → `rescued` 断言红（不 hang）。
    #[cfg(unix)]
    #[test]
    fn endpoint_disk_io_does_not_block_the_runtime_thread() {
        use std::sync::atomic::{AtomicBool, Ordering};
        use std::sync::Arc;
        use std::time::{Duration, Instant};

        let root = temp_root();
        let dir = diagnostics_dir(root.path());
        std::fs::create_dir_all(&dir).expect("diagnostics dir");
        let fifo = dir.join("renderer.log");
        let mkfifo = std::process::Command::new("mkfifo")
            .arg(&fifo)
            .output()
            .expect("mkfifo");
        assert!(
            mkfifo.status.success(),
            "mkfifo 失败: {}",
            String::from_utf8_lossy(&mkfifo.stderr)
        );

        let done = Arc::new(AtomicBool::new(false));
        let rescued = Arc::new(AtomicBool::new(false));
        let watchdog = {
            let (done, rescued, fifo) = (done.clone(), rescued.clone(), fifo.clone());
            std::thread::spawn(move || {
                let started = Instant::now();
                while !done.load(Ordering::SeqCst) {
                    if started.elapsed() >= Duration::from_secs(2) {
                        rescued.store(true, Ordering::SeqCst);
                        // 兜底开读端解围（读端保持到 handler 写完）。
                        if let Ok(reader) = std::fs::File::open(&fifo) {
                            std::thread::sleep(Duration::from_millis(300));
                            drop(reader);
                        }
                        return;
                    }
                    std::thread::sleep(Duration::from_millis(5));
                }
            })
        };

        let runtime = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap();
        let request_root = root.path().to_path_buf();
        let (status, elapsed, reader_opened) = runtime.block_on(async {
            use tower::util::ServiceExt;
            let request = tokio::spawn(async move {
                app(&request_root)
                    .oneshot(
                        axum::http::Request::builder()
                            .method("POST")
                            .uri("/api/v1/diagnostics/renderer")
                            .header("content-type", "application/json")
                            .body(axum::body::Body::from(
                                r#"{"kind":"window-error","message":"fifo"}"#.to_string(),
                            ))
                            .expect("request"),
                    )
                    .await
                    .expect("response")
                    .status()
                    .as_u16()
            });
            let started = Instant::now();
            // 运行时线程必须仍能调度其他任务（handler 的 open() 卡在阻塞池）。
            for _ in 0..64 {
                tokio::task::yield_now().await;
            }
            let progressed = started.elapsed();
            let mut reader = None;
            if !rescued.load(Ordering::SeqCst) {
                // 读端打开即与卡住的写端配对；保持到响应返回，防 writer EPIPE。
                reader = Some(std::fs::File::open(&fifo).expect("open fifo reader"));
                done.store(true, Ordering::SeqCst);
            }
            let status = request.await.expect("request task");
            drop(reader);
            (status, progressed, true)
        });
        done.store(true, Ordering::SeqCst);
        watchdog.join().expect("watchdog");
        assert!(
            !rescued.load(Ordering::SeqCst),
            "运行时线程被 handler 的磁盘 I/O 卡住（靠看门狗解围）——落盘必须经 spawn_blocking"
        );
        assert!(
            elapsed < Duration::from_secs(1),
            "同线程任务推进耗时异常 {elapsed:?}（reader_opened={reader_opened}）"
        );
        assert_eq!(status, 200);
    }

    #[test]
    fn rotation_moves_full_log_to_dot_one() {
        let dir = temp_root();
        let big: Value = json!({"message": "x".repeat(4096)});
        for _ in 0..300 {
            append_renderer_diagnostic_line(dir.path(), &big).expect("append");
        }
        assert!(
            dir.path().join("renderer.log.1").is_file(),
            "超过 1 MiB 应轮转出 .1",
        );
    }
}
