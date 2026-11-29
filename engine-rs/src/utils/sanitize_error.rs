//! R92（1724 号）：错误与日志脱敏纯函数（与 `packages/core/src/utils/sanitize-error.ts`
//! 逐字符同构，共享 golden `sanitize-error-vectors.json` 双向锁死）。
//!
//! 规则顺序（四步确定性管线，只动「值」不动有用诊断信息）：
//! 1. 显式传入的当前密钥（长度 ≥ 6 字符，按长度降序，含原值与 URL 编码形态）精确替换；
//! 2. 查询串敏感参数（前导 `?`/`&`，大小写不敏感 `key|api_key|apikey|token|access_token|signature`）的值替换；
//! 3. `Bearer <val>` 与 `x-goog-api-key` 请求头/JSON 字段值替换；
//! 4. 可选超长截断（按 Unicode 标量值计数，超过 `max_chars` 截断并追加 `…`；日志通道传 `None` 不截断）。

use regex::Regex;
use std::borrow::Cow;
use std::collections::HashSet;
use std::sync::OnceLock;

pub const REDACTED: &str = "[REDACTED]";
pub const DEFAULT_MAX_ERROR_CHARS: usize = 2000;
const MIN_EXACT_SECRET_CHARS: usize = 6;

fn query_secret_re() -> &'static Regex {
    static R: OnceLock<Regex> = OnceLock::new();
    R.get_or_init(|| {
        Regex::new(
            r#"(?i)([?&](?:api_key|apikey|access_token|token|signature|key)=)([^&#\s"'`,}\])>]+)"#,
        )
        .expect("valid query secret regex")
    })
}

fn bearer_secret_re() -> &'static Regex {
    static R: OnceLock<Regex> = OnceLock::new();
    R.get_or_init(|| {
        Regex::new(r#"(?i)(^|[^A-Za-z0-9_])(Bearer[ \t]+)([^\s"'`,}\])>]+)"#)
            .expect("valid bearer secret regex")
    })
}

fn goog_header_secret_re() -> &'static Regex {
    static R: OnceLock<Regex> = OnceLock::new();
    R.get_or_init(|| {
        Regex::new(r#"(?i)(x-goog-api-key["']?\s*:\s*["']?)([^\s"'`,}\])>]+)"#)
            .expect("valid x-goog-api-key regex")
    })
}

/// 完整脱敏入口（对齐 TS `sanitizeErrorText(text, secrets, maxChars)`）。
pub fn sanitize_error_text(text: &str, secrets: &[&str], max_chars: Option<usize>) -> String {
    let mut out = text.to_string();

    // 1. 精确密钥替换（长串优先，含原值与 encodeURIComponent 编码形态）
    if !secrets.is_empty() {
        let mut seen = HashSet::new();
        let mut needles: Vec<String> = Vec::new();
        for raw in secrets {
            let trimmed = raw.trim();
            if trimmed.chars().count() < MIN_EXACT_SECRET_CHARS {
                continue;
            }
            if seen.insert(trimmed.to_string()) {
                needles.push(trimmed.to_string());
            }
            let encoded = crate::server::task_store::js_encode_uri_component(trimmed);
            if encoded != trimmed
                && encoded.chars().count() >= MIN_EXACT_SECRET_CHARS
                && seen.insert(encoded.clone())
            {
                needles.push(encoded);
            }
        }
        needles.sort_by_key(|item| std::cmp::Reverse(item.len()));
        for needle in &needles {
            if out.contains(needle.as_str()) {
                out = out.replace(needle.as_str(), REDACTED);
            }
        }
    }

    // 2. 查询串敏感参数值
    if out.contains('=') {
        out = query_secret_re()
            .replace_all(&out, format!("${{1}}{REDACTED}"))
            .into_owned();
    }

    // 3. Bearer 与 x-goog-api-key 值
    out = bearer_secret_re()
        .replace_all(&out, format!("${{1}}${{2}}{REDACTED}"))
        .into_owned();
    out = goog_header_secret_re()
        .replace_all(&out, format!("${{1}}{REDACTED}"))
        .into_owned();

    // 4. 可选按码点截断
    if let Some(limit) = max_chars {
        if let Some((byte_idx, _)) = out.char_indices().nth(limit) {
            out.truncate(byte_idx);
            out.push('…');
        }
    }

    out
}

/// 默认上限（2000 字符）的错误脱敏快捷入口。
pub fn sanitize_error_text_default(text: &str, secrets: &[&str]) -> String {
    sanitize_error_text(text, secrets, Some(DEFAULT_MAX_ERROR_CHARS))
}

/// 日志通道 0GC 快路径：不含潜在敏感标记时直接借用原切片（零分配、不截断 JSON 行）；
/// 命中任一潜在标记时才走完整规则替换（不截断以保持 JSON 语法完整）。
pub fn sanitize_log_line(line: &str) -> Cow<'_, str> {
    let may_contain_secret = (line.contains('=') && (line.contains('?') || line.contains('&')))
        || contains_ascii_case_insensitive(line, b"bearer")
        || contains_ascii_case_insensitive(line, b"x-goog-api-key");
    if !may_contain_secret {
        return Cow::Borrowed(line);
    }
    let sanitized = sanitize_error_text(line, &[], None);
    if sanitized == line {
        Cow::Borrowed(line)
    } else {
        Cow::Owned(sanitized)
    }
}

fn contains_ascii_case_insensitive(haystack: &str, needle_lower: &[u8]) -> bool {
    let bytes = haystack.as_bytes();
    if bytes.len() < needle_lower.len() {
        return false;
    }
    bytes.windows(needle_lower.len()).any(|win| {
        win.iter()
            .zip(needle_lower)
            .all(|(a, b)| a.to_ascii_lowercase() == *b)
    })
}
