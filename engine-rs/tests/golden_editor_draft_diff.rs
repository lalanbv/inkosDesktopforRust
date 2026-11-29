//! R91（1729 号）：编辑草稿恢复判定共享 golden 差分（与 TS
//! `packages/core/src/__tests__/golden-editor-draft.test.ts` 同读一份向量）。

use inkos_engine::utils::editor_draft::{draft_storage_key, should_offer_draft};

const VECTORS: &str = include_str!(concat!(
    env!("CARGO_MANIFEST_DIR"),
    "/../packages/core/src/__tests__/golden/editor-draft-vectors.json"
));

#[test]
fn should_offer_draft_matches_shared_golden_vectors() {
    let file: serde_json::Value = serde_json::from_str(VECTORS).expect("valid vectors json");
    let vectors = file["vectors"].as_array().expect("vectors array");
    assert!(vectors.len() >= 5, "共享向量地板不少于 5 条");
    for v in vectors {
        let name = v["name"].as_str().expect("name");
        let current = v["currentHash"].as_str().expect("currentHash");
        let base = v["baseHash"].as_str().expect("baseHash");
        let draft = v["draftHash"].as_str();
        let expected = v["expected"].as_str().expect("expected");
        assert_eq!(
            should_offer_draft(current, base, draft),
            expected,
            "vector `{name}` mismatch"
        );
    }
}

#[test]
fn draft_storage_key_matches_ts_shape() {
    assert_eq!(draft_storage_key("b1", 3), "b1::3");
    assert_eq!(draft_storage_key("镜花水月", 12), "镜花水月::12");
}
