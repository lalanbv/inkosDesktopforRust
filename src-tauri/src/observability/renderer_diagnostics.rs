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
pub fn redact_fragments(text: &str) -> String {
    let lower = text.to_lowercase();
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
    let line = projected.to_string();
    let mut file = std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(&log_path)?;
    writeln!(file, "{line}")?;
    Ok(line)
}

#[cfg(test)]
mod tests {
    use super::*;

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

    #[test]
    fn append_writes_jsonl_and_rotates() {
        let dir = std::env::temp_dir().join(format!(
            "r94-shell-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|d| d.as_nanos())
                .unwrap_or(0)
        ));
        let line = append_renderer_diagnostic(
            &dir,
            r#"{"kind":"window-error","message":"?api_key=test-key-shell1"}"#,
        )
        .expect("append");
        assert!(!line.contains("test-key-shell1"), "返回行应已脱敏: {line}");
        let written = std::fs::read_to_string(dir.join("renderer.log")).expect("file");
        assert!(written.trim_end().ends_with('}'));
        assert!(!written.contains("test-key-shell1"));

        // 轮转：凑满 1 MiB 后下一行触发 .1
        {
            use std::io::Write;
            let mut f = std::fs::OpenOptions::new()
                .append(true)
                .open(dir.join("renderer.log"))
                .expect("open");
            f.write_all(&[b'x'; 1024 * 1024]).expect("fill");
        }
        append_renderer_diagnostic(&dir, r#"{"kind":"window-error","message":"second"}"#)
            .expect("append after rotate");
        assert!(dir.join("renderer.log.1").is_file(), "应轮转出 .1");
        std::fs::remove_dir_all(&dir).ok();
    }
}
