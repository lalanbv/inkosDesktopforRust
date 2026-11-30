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
pub fn append_renderer_diagnostic_line(dir: &Path, line: &Value) -> std::io::Result<()> {
    std::fs::create_dir_all(dir)?;
    let log_path = dir.join("renderer.log");
    if let Ok(meta) = std::fs::metadata(&log_path) {
        if meta.is_file() && meta.len() >= RENDERER_LOG_MAX_BYTES {
            let rotated = dir.join("renderer.log.1");
            let _ = std::fs::remove_file(&rotated);
            std::fs::rename(&log_path, rotated)?;
        }
    }
    use std::io::Write;
    let mut file = std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(&log_path)?;
    writeln!(file, "{line}")
}

/// `POST /api/v1/diagnostics/renderer`——投影/脱敏后追加一行，`{"ok":true}`。
pub async fn post_renderer_diagnostic(
    State(runtime): State<BooksRuntime>,
    Json(body): Json<Value>,
) -> Result<Json<Value>, StatusCode> {
    let projected = project_renderer_report(&body).ok_or(StatusCode::BAD_REQUEST)?;
    let dir = diagnostics_dir(runtime.state.project_root());
    append_renderer_diagnostic_line(&dir, &projected)
        .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?;
    Ok(Json(json!({ "ok": true })))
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

    fn temp_root() -> std::path::PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "r94-diag-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|d| d.as_nanos())
                .unwrap_or(0)
        ));
        std::fs::create_dir_all(&dir).expect("create temp root");
        dir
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
        let router = app(&root);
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
        let line = std::fs::read_to_string(diagnostics_dir(&root).join("renderer.log"))
            .expect("diagnostics file");
        assert!(line.trim_end().ends_with('}'), "JSONL 单行: {line}");
        assert!(line.contains("[REDACTED]"), "写盘行应已脱敏: {line}");
        assert!(
            !line.contains("test-key-qq7"),
            "写盘行不得含原始密钥: {line}"
        );
        std::fs::remove_dir_all(&root).ok();
    }

    #[tokio::test]
    async fn endpoint_rejects_invalid_body_with_400() {
        use tower::util::ServiceExt;
        let root = temp_root();
        let router = app(&root);
        let response = router
            .oneshot(
                axum::http::Request::builder()
                    .method("POST")
                    .uri("/api/v1/diagnostics/renderer")
                    .header("content-type", "application/json")
                    .body(axum::body::Body::from(
                        r#"{"kind":"bogus","message":"m"}"#.to_string(),
                    ))
                    .expect("request"),
            )
            .await
            .expect("response");
        assert_eq!(response.status(), axum::http::StatusCode::BAD_REQUEST);
        std::fs::remove_dir_all(&root).ok();
    }

    #[test]
    fn rotation_moves_full_log_to_dot_one() {
        let dir = temp_root();
        std::fs::create_dir_all(&dir).expect("dir");
        let big: Value = json!({"message": "x".repeat(4096)});
        for _ in 0..300 {
            append_renderer_diagnostic_line(&dir, &big).expect("append");
        }
        assert!(
            dir.join("renderer.log.1").is_file(),
            "超过 1 MiB 应轮转出 .1",
        );
        std::fs::remove_dir_all(&dir).ok();
    }
}
