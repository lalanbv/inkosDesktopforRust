//! R92（1724 号）：错误与日志脱敏纯函数共享 golden 差分（与 TS
//! `packages/core/src/__tests__/golden-sanitize-error.test.ts` 同读一份向量）。

use inkos_engine::utils::sanitize_error::{sanitize_error_text, sanitize_log_line};
use std::borrow::Cow;

const VECTORS: &str = include_str!(concat!(
    env!("CARGO_MANIFEST_DIR"),
    "/../packages/core/src/__tests__/golden/sanitize-error-vectors.json"
));

#[test]
fn sanitize_error_text_matches_shared_golden_vectors() {
    let file: serde_json::Value = serde_json::from_str(VECTORS).expect("valid vectors json");
    let vectors = file["vectors"].as_array().expect("vectors array");
    assert!(vectors.len() >= 8, "共享向量地板不少于 8 条");

    for v in vectors {
        let name = v["name"].as_str().expect("name");
        let text = v["text"].as_str().expect("text");
        let secrets_owned: Vec<String> = v["secrets"]
            .as_array()
            .expect("secrets")
            .iter()
            .map(|s| s.as_str().expect("secret str").to_string())
            .collect();
        let secret_refs: Vec<&str> = secrets_owned.iter().map(String::as_str).collect();
        let max_chars = v["maxChars"].as_u64().map(|n| n as usize);
        let expected = v["expected"].as_str().expect("expected");

        let actual = sanitize_error_text(text, &secret_refs, max_chars);
        assert_eq!(actual, expected, "vector `{name}` mismatch");
    }
}

#[test]
fn sanitize_log_line_is_zero_alloc_on_clean_lines() {
    let clean = r#"{"level":"INFO","msg":"chapter 1 written (model=deepseek-chat, status=200)"}"#;
    assert!(matches!(sanitize_log_line(clean), Cow::Borrowed(_)));
    let dirty = r#"{"level":"ERROR","msg":"request failed ?key=test-key-log-999999"}"#;
    let out = sanitize_log_line(dirty);
    assert!(matches!(out, Cow::Owned(_)));
    assert!(!out.contains("test-key-log-999999"));
    assert!(out.contains("?key=[REDACTED]"));
}
