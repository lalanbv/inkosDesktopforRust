//! R79（1726 号）：Retry-After 解析与服务槽位键共享 golden 差分（与 TS
//! `packages/core/src/__tests__/golden-retry-after.test.ts` 同读一份向量）。

use inkos_engine::llm::retry_after::{
    parse_retry_after_delay_ms, service_slot_key, RETRY_AFTER_CAP_MS,
};

const VECTORS: &str = include_str!(concat!(
    env!("CARGO_MANIFEST_DIR"),
    "/../packages/core/src/__tests__/golden/retry-after-vectors.json"
));

#[test]
fn parse_retry_after_matches_shared_golden_vectors() {
    let file: serde_json::Value = serde_json::from_str(VECTORS).expect("valid vectors json");
    let cap_ms = file["capMs"].as_u64().expect("capMs");
    let now_ms = file["nowMs"].as_i64().expect("nowMs");
    assert_eq!(cap_ms, RETRY_AFTER_CAP_MS);
    assert_eq!(cap_ms, 60_000);

    let vectors = file["vectors"].as_array().expect("vectors array");
    assert!(vectors.len() >= 10, "共享向量地板不少于 10 条");
    for v in vectors {
        let name = v["name"].as_str().expect("name");
        let header = v["header"].as_str();
        let expected = if v["expected"].is_null() {
            None
        } else {
            Some(v["expected"].as_u64().expect("expected u64"))
        };
        let actual = parse_retry_after_delay_ms(header, now_ms, cap_ms);
        assert_eq!(actual, expected, "vector `{name}` mismatch");
    }
}

#[test]
fn service_slot_key_matches_ts_shape() {
    assert_eq!(
        service_slot_key("https://api.example.com/v1"),
        "https://api.example.com/v1"
    );
    assert_eq!(
        service_slot_key("https://api.example.com/v1/"),
        "https://api.example.com/v1"
    );
    assert_eq!(
        service_slot_key("https://api.example.com/v1///"),
        "https://api.example.com/v1"
    );
    assert_eq!(
        service_slot_key("https://Api.Example.com/V1/"),
        "https://Api.Example.com/V1"
    );
}
