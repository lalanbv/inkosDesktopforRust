//! 渲染进程诊断落盘（R94 批一/1731 号）——`cmd_r94_report_renderer_diagnostic`
//! 的写入面。
//!
//! 双落点（R94 §3.3「壳内经自有壳命令转发到壳日志」）：
//! 1. tracing 一行（壳日志 inkos.YYYY-MM-DD.log——M4a 既有滚动日志，时间线可
//!    与引擎 diag 日志、渲染进程 JSONL 对齐）；
//! 2. `app_data/diagnostics/renderer.log` JSONL 追加（1 MiB 轮转 `.1` 单代，
//!    与 TS 腿 server.ts / engine-rs diagnostics_routes 同形态）。
//!
//! 安全：信封投影（kind 白名单六种 + message 必填）+ 逐字段截断 + 本地轻量
//! 脱敏。前端已经过 R92 `sanitizeErrorText` 全量清洗，此处是传输层防线
//!（不信任 IPC 对端）——src-tauri 不依赖 engine-rs，按同规则子集手写
//!（查询串敏感参数值 / Bearer / x-goog-api-key 值 → `[REDACTED]`，零新依赖）。

use serde_json::{json, Value};
use std::io::Write;

/// kind 白名单（与前端 RENDERER_DIAGNOSTIC_KINDS、双腿服务端投影同集）。
const RENDERER_KINDS: [&str; 6] = [
    "window-error",
    "unhandled-rejection",
    "react-uncaught",
    "react-caught",
    "react-recoverable",
    "react-boundary",
];

/// 单字段截断上限（与前端 RENDERER_FIELD_MAX_CHARS、双腿投影同值）。
pub const RENDERER_FIELD_MAX_CHARS: usize = 8000;
/// renderer.log 单文件上限；超过轮转 `.1`（单代保留，磁盘 ~2 MiB 有界）。
pub const RENDERER_LOG_MAX_BYTES: u64 = 1024 * 1024;

const REDACTED: &str = "[REDACTED]";

/// 查询串敏感参数名（小写匹配；与 core sanitize-error 同名单）。
const SENSITIVE_QUERY_KEYS: [&str; 6] = [
    "key",
    "api_key",
    "apikey",
    "token",
    "access_token",
    "signature",
];

/// 传输层脱敏（同规则子集，零依赖手写——src-tauri 无 regex 依赖）：
/// - 查询串敏感参数值 → `[REDACTED]`（值段读到下一个 `&` 或串尾）
/// - `Bearer <token>` → `[REDACTED]`
/// - `x-goog-api-key: <value>` → `[REDACTED]`
///
/// 大小写折叠必须是 **ASCII 逐字节**（`to_ascii_lowercase`，长度恒等）：
/// `lower` 的下标要拿去切原串，Unicode `to_lowercase` 会改字节长度（`İ`
/// 2→3、开尔文符号 3→1）→ 下标错位 = 整段不脱敏 / 字符中间切片 panic /
/// 密钥尾部残留（1737 号三形态实测）。模式串全是 ASCII，ASCII 折叠即足够。
pub fn redact_fragments(text: &str) -> String {
    let lower = text.to_ascii_lowercase();
    let mut cuts: Vec<(usize, usize)> = Vec::new();

    for key in SENSITIVE_QUERY_KEYS {
        let mut from = 0;
        while let Some(rel) = lower[from..].find(&format!("{key}=")) {
            let key_at = from + rel;
            // 查询串锚定：前面必须是 '?' 或 '&'（或串首）
            let anchored = key_at == 0
                || lower.as_bytes()[key_at - 1] == b'?'
                || lower.as_bytes()[key_at - 1] == b'&';
            let value_at = key_at + key.len() + 1;
            if anchored && value_at <= lower.len() {
                let end = lower[value_at..]
                    .find(['&', '#'])
                    .map(|rel| value_at + rel)
                    .unwrap_or(lower.len());
                if end > value_at {
                    cuts.push((value_at, end));
                }
            }
            from = key_at + key.len() + 1;
            if from >= lower.len() {
                break;
            }
        }
    }

    // Bearer <token>
    let mut from = 0;
    while let Some(rel) = lower[from..].find("bearer ") {
        let value_at = from + rel + "bearer ".len();
        let end = lower[value_at..]
            .find(|c: char| {
                c.is_whitespace() || matches!(c, '"' | '\'' | '`' | ',' | '}' | ')' | '>' | ']')
            })
            .map(|rel| value_at + rel)
            .unwrap_or(lower.len());
        if end > value_at {
            cuts.push((value_at, end));
        }
        from = value_at;
        if from >= lower.len() {
            break;
        }
    }

    // x-goog-api-key: <value>
    let mut from = 0;
    while let Some(rel) = lower[from..].find("x-goog-api-key") {
        let after = from + rel + "x-goog-api-key".len();
        let colon = lower[after..].find(':').map(|r| after + r);
        if let Some(colon_at) = colon {
            let mut value_at = colon_at + 1;
            while value_at < lower.len()
                && (lower.as_bytes()[value_at] == b' '
                    || lower.as_bytes()[value_at] == b'\t'
                    || lower.as_bytes()[value_at] == b'"'
                    || lower.as_bytes()[value_at] == b'\'')
            {
                value_at += 1;
            }
            let end = lower[value_at..]
                .find(|c: char| {
                    c.is_whitespace() || matches!(c, '"' | '\'' | '`' | ',' | '}' | ')' | '>' | ']')
                })
                .map(|rel| value_at + rel)
                .unwrap_or(lower.len());
            if end > value_at {
                cuts.push((value_at, end));
            }
        }
        from = after;
        if from >= lower.len() {
            break;
        }
    }

    if cuts.is_empty() {
        return text.to_string();
    }
    cuts.sort_unstable();
    cuts.dedup();
    let mut out = String::with_capacity(text.len());
    let bytes = text.as_bytes();
    let mut cursor = 0;
    for (start, end) in cuts {
        if start < cursor || end > bytes.len() {
            continue;
        }
        out.push_str(&text[cursor..start]);
        out.push_str(REDACTED);
        cursor = end;
    }
    out.push_str(&text[cursor..]);
    out
}

fn truncate_chars(text: &str, limit: usize) -> String {
    match text.char_indices().nth(limit) {
        Some((byte_idx, _)) => {
            let mut out = text[..byte_idx].to_string();
            out.push('…');
            out
        }
        None => text.to_string(),
    }
}

fn field_text(body: &Value, key: &str, limit: usize) -> String {
    let raw = body.get(key).and_then(Value::as_str).unwrap_or_default();
    if raw.is_empty() {
        return String::new();
    }
    truncate_chars(&redact_fragments(raw), limit)
}

/// 信封投影：kind 白名单 + message 必填非空字符串；未知键丢弃；逐字段
/// 脱敏+截断。非法 → None（调用方记 warn 不落盘）。
pub fn project_renderer_report(raw: &str) -> Option<Value> {
    let body: Value = serde_json::from_str(raw).ok()?;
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
        _ => std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_millis() as u64)
            .unwrap_or(0),
    };
    let mut object = serde_json::Map::new();
    object.insert("ts".to_string(), json!(ts));
    object.insert("kind".to_string(), json!(kind));
    object.insert(
        "message".to_string(),
        json!(truncate_chars(
            &redact_fragments(message),
            RENDERER_FIELD_MAX_CHARS
        )),
    );
    object.insert("route".to_string(), json!(field_text(&body, "route", 500)));
    object.insert(
        "sessionId".to_string(),
        json!(field_text(&body, "sessionId", 200)),
    );
    object.insert(
        "appVersion".to_string(),
        json!(field_text(&body, "appVersion", 100)),
    );
    object.insert(
        "userAgent".to_string(),
        json!(field_text(&body, "userAgent", 300)),
    );
    if let Some(stack) = optional_large(&body, "stack") {
        object.insert("stack".to_string(), json!(stack));
    }
    if let Some(component_stack) = optional_large(&body, "componentStack") {
        object.insert("componentStack".to_string(), json!(component_stack));
    }
    Some(Value::Object(object))
}

fn optional_large(body: &Value, key: &str) -> Option<String> {
    let raw = body.get(key)?.as_str()?;
    if raw.is_empty() {
        return None;
    }
    Some(truncate_chars(
        &redact_fragments(raw),
        RENDERER_FIELD_MAX_CHARS,
    ))
}

/// 落盘一行（目录惰性创建；≥1 MiB 先轮转 `.1`）。返回写盘行文本供调用方
/// tracing 转发（壳日志时间线面）。
pub fn append_renderer_diagnostic(
    dir: &std::path::Path,
    raw_report: &str,
) -> std::io::Result<String> {
    let projected = project_renderer_report(raw_report)
        .ok_or_else(|| std::io::Error::new(std::io::ErrorKind::InvalidInput, "invalid report"))?;
    append_projected_line_with(dir, &projected, |log_path| {
        std::fs::OpenOptions::new()
            .create(true)
            .append(true)
            .open(log_path)
    })
}

/// 追加核心（writer 经参数注入，供测试钉「整行单次 write」；与引擎腿
/// `diagnostics_routes::append_renderer_diagnostic_line_with` 同形）。
fn append_projected_line_with<W: std::io::Write>(
    dir: &std::path::Path,
    projected: &Value,
    open: impl FnOnce(&std::path::Path) -> std::io::Result<W>,
) -> std::io::Result<String> {
    std::fs::create_dir_all(dir)?;
    let log_path = dir.join("renderer.log");
    if let Ok(meta) = std::fs::metadata(&log_path) {
        if meta.is_file() && meta.len() >= RENDERER_LOG_MAX_BYTES {
            let rotated = dir.join("renderer.log.1");
            let _ = std::fs::remove_file(&rotated);
            match std::fs::rename(&log_path, rotated) {
                // 并发追加方（async 命令在线程池上并行）抢先完成同一次轮转
                // ——日志已被挪走，照常追加到新文件，不是写入失败。
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
                result => result?,
            }
        }
    }
    let line = projected.to_string();
    let mut writer = open(&log_path)?;
    write_line(&mut writer, &line)?;
    Ok(line)
}

/// 整行（含换行）**单次 write**：`File` 无缓冲，`writeln!` 会把 serde_json 的
/// Display 分片变成几十次小 write（引擎腿实测 34 次），并发追加可在行中间
/// 交错；O_APPEND 下单次 write 原子落整行。
fn write_line<W: Write>(writer: &mut W, line: &str) -> std::io::Result<()> {
    let mut buffered = String::with_capacity(line.len() + 1);
    buffered.push_str(line);
    buffered.push('\n');
    writer.write_all(buffered.as_bytes())
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 1737 号：整行（含换行）单次 write 落盘——经真实追加核心 + 注入的
    /// 计数 writer 断言（`writeln!` 形态 = 几十次小 write）。
    #[test]
    fn append_line_is_a_single_write() {
        use std::sync::atomic::{AtomicUsize, Ordering};
        use std::sync::{Arc, Mutex};
        struct CountingWriter {
            buffer: Arc<Mutex<Vec<u8>>>,
            writes: Arc<AtomicUsize>,
        }
        impl std::io::Write for CountingWriter {
            fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
                self.writes.fetch_add(1, Ordering::SeqCst);
                self.buffer.lock().unwrap().extend_from_slice(buf);
                Ok(buf.len())
            }
            fn flush(&mut self) -> std::io::Result<()> {
                Ok(())
            }
        }
        let root = tempfile::tempdir().expect("temp root");
        let projected = json!({
            "ts": 1,
            "kind": "window-error",
            "message": "多行\n内容",
            "route": "#/x",
        });
        let buffer = Arc::new(Mutex::new(Vec::new()));
        let writes = Arc::new(AtomicUsize::new(0));
        let (writer_buffer, writer_writes) = (buffer.clone(), writes.clone());
        let line = append_projected_line_with(root.path(), &projected, move |_| {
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
        let written = String::from_utf8(buffer.lock().unwrap().clone()).expect("utf-8 line");
        assert_eq!(written, format!("{line}\n"), "写入内容 = 返回行 + 换行");
        assert!(
            !written.trim_end_matches('\n').contains('\n'),
            "一行 = 一个物理行（内部换行已转义）: {written:?}"
        );
        let parsed: Value = serde_json::from_str(written.trim_end()).expect("行是单个 JSON 值");
        assert_eq!(parsed["message"], "多行\n内容");
    }

    #[test]
    fn redacts_query_bearer_and_goog_header_values() {
        let out =
            redact_fragments("fetch failed: https://api.example.com/v1?key=test-key-abc123&x=1");
        assert!(out.contains("[REDACTED]"), "query 值应脱敏: {out}");
        assert!(!out.contains("test-key-abc123"), "原始密钥不得存活: {out}");
        assert!(out.contains("x=1"), "非敏感参数保留: {out}");

        let bearer = redact_fragments("at fn (line:1)\nAuthorization: Bearer sk-live-token-99");
        assert!(
            !bearer.contains("sk-live-token-99"),
            "bearer 值应脱敏: {bearer}"
        );

        let goog = redact_fragments("x-goog-api-key: AIzaSyVeryLongTokenValue42");
        assert!(
            !goog.contains("AIzaSyVeryLongTokenValue42"),
            "goog 头值应脱敏: {goog}"
        );

        let plain = redact_fragments("ordinary error message with key=value words");
        assert_eq!(
            plain, "ordinary error message with key=value words",
            "非查询串锚定不误伤"
        );
    }

    #[test]
    fn projection_rejects_invalid_and_projects_fields() {
        assert!(project_renderer_report("not json").is_none());
        assert!(project_renderer_report(r#"{"kind":"bogus","message":"m"}"#).is_none());
        assert!(project_renderer_report(r#"{"kind":"window-error"}"#).is_none());
        assert!(
            project_renderer_report(r#"{"kind":"window-error","message":""}"#).is_none(),
            "空 message 拒绝",
        );

        let projected = project_renderer_report(
            r##"{"ts":1700000000000,"kind":"react-boundary","message":"boom at ?key=test-key-zz9",
               "route":"#/book/b1","appVersion":"2.0.0","junk":{"drop":"me"}}"##,
        )
        .expect("valid");
        let text = projected.to_string();
        assert!(!text.contains("test-key-zz9"), "密钥不得存活: {text}");
        assert!(!text.contains("junk"), "未知键丢弃: {text}");
        assert_eq!(
            projected.get("kind").and_then(Value::as_str),
            Some("react-boundary"),
        );
    }

    // 1737 号：小写化**不得改变字节长度**——`lower` 的下标是拿去切原串的。
    //
    // Unicode `to_lowercase` 会改长度（`İ` U+0130 → `i`+U+0307：2→3 字节；
    // 开尔文符号 U+212A → `k`：3→1 字节），之后所有下标对原串错位。三个
    // 失效形态各自独立钉（修复前实测：① 整段密钥原样返回、② panic、
    // ③ 密钥尾部残留）。模式串全是 ASCII，ASCII 大小写折叠（逐字节 1:1）
    // 即足够。

    /// ① 膨胀 + 密钥在串尾：截取段 `end > len` 被整体跳过 → 整段密钥不脱敏。
    #[test]
    fn redaction_tail_secret_after_expanding_unicode_is_not_skipped() {
        assert_eq!(
            redact_fragments("İ failed https://api.example.com/v1?key=test-key-tail-77"),
            "İ failed https://api.example.com/v1?key=[REDACTED]",
        );
        assert_eq!(
            redact_fragments("İ Authorization: Bearer test-key-bearer-99"),
            "İ Authorization: Bearer [REDACTED]",
        );
        assert_eq!(
            redact_fragments("İ x-goog-api-key: test-key-goog-11"),
            "İ x-goog-api-key: [REDACTED]",
        );
    }

    /// ② 膨胀 + 密钥值含多字节字符：下标落在字符中间 → panic。
    #[test]
    fn redaction_multibyte_secret_after_expanding_unicode_does_not_panic() {
        assert_eq!(
            redact_fragments("İ?key=密钥secret&x=1"),
            "İ?key=[REDACTED]&x=1",
        );
    }

    /// ③ 收缩（开尔文符号）+ `&` 终止：截取段左移 → 密钥尾部残留。
    #[test]
    fn redaction_after_contracting_unicode_keeps_whole_secret_redacted() {
        assert_eq!(
            redact_fragments("\u{212A} ?key=test-key-shrink-88&x=1"),
            "\u{212A} ?key=[REDACTED]&x=1",
        );
    }

    /// ASCII 大小写不敏感匹配保持；非锚定的 `key=` 不误伤；非 ASCII 原样透传。
    #[test]
    fn redaction_ascii_case_folding_and_passthrough() {
        assert_eq!(
            redact_fragments("İstanbul 参数 key=普通文本"),
            "İstanbul 参数 key=普通文本",
        );
        assert_eq!(
            redact_fragments("?API_KEY=test-key-upper-5"),
            "?API_KEY=[REDACTED]",
        );
    }

    /// 临时根改 RAII `tempdir`（1737 号）：旧夹具以「pid + 纳秒时间戳」命名，
    /// macOS 墙钟只到微秒级，并行用例同瞬间启动会拿到同一个根（引擎腿同款
    /// 夹具整组连跑实测碰撞）。
    #[test]
    fn append_writes_jsonl_and_rotates() {
        let dir = tempfile::tempdir().expect("temp root");
        let line = append_renderer_diagnostic(
            dir.path(),
            r#"{"kind":"window-error","message":"?api_key=test-key-shell1"}"#,
        )
        .expect("append");
        assert!(!line.contains("test-key-shell1"), "返回行应已脱敏: {line}");
        let written = std::fs::read_to_string(dir.path().join("renderer.log")).expect("file");
        assert!(written.trim_end().ends_with('}'));
        assert!(!written.contains("test-key-shell1"));

        // 轮转：凑满 1 MiB 后下一行触发 .1
        {
            let mut f = std::fs::OpenOptions::new()
                .append(true)
                .open(dir.path().join("renderer.log"))
                .expect("open");
            f.write_all(&[b'x'; 1024 * 1024]).expect("fill");
        }
        append_renderer_diagnostic(dir.path(), r#"{"kind":"window-error","message":"second"}"#)
            .expect("append after rotate");
        assert!(dir.path().join("renderer.log.1").is_file(), "应轮转出 .1");
    }
}
