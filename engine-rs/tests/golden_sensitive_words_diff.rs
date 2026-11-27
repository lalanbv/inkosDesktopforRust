//! R64 批二：敏感词分析共享 golden 差分（两腿同一矢量文件）。
//!
//! 唯一事实源 = `packages/core/src/__tests__/golden/sensitive-words-vectors.json`。
//! TS 侧（`packages/core/src/__tests__/sensitive-words.test.ts`）驱动复活的
//! `analyzeSensitiveWords`（1.x 原版 df931004；上游 2.0 b399a8d3 退役）；
//! 本文件驱动 `analyze_sensitive_words`——Rust 是 1.x 原版的逐字移植
//! （词表/文案/子串计数/转义字面匹配零语义差），对同一输入必须产出
//! 逐字段一致的 issues（含 repairScope:null）与 found（word/count/severity）。
//!
//! issues 顺序 = 内置表序（政治→色情→极端暴力）后接自定义，两腿同构确定序，
//! 逐元素严格比对（不排序）。

use inkos_engine::agents::sensitive_words::{analyze_sensitive_words, SensitiveWordResult};
use inkos_engine::utils::language::WritingLanguage;
use serde_json::Value;

const VECTORS: &str =
    include_str!("../../packages/core/src/__tests__/golden/sensitive-words-vectors.json");

#[test]
fn sensitive_words_matches_shared_vector_table() {
    let vectors: Value = serde_json::from_str(VECTORS).unwrap();
    for v in vectors["vectors"].as_array().expect("vectors array") {
        let name = v["name"].as_str().unwrap();
        let content = v["content"].as_str().unwrap();
        let custom: Option<Vec<String>> = v["customWords"].as_array().map(|words| {
            words
                .iter()
                .map(|w| w.as_str().expect("custom word string").to_string())
                .collect()
        });
        let language = if v["language"].as_str() == Some("en") {
            WritingLanguage::En
        } else {
            WritingLanguage::Zh
        };
        let result: SensitiveWordResult =
            analyze_sensitive_words(content, custom.as_deref(), language);
        let actual = serde_json::to_value(&result).unwrap();
        assert_eq!(
            &actual["issues"], &v["expectedIssues"],
            "issues drifted in golden vector '{name}'"
        );
        assert_eq!(
            &actual["found"], &v["expectedFound"],
            "found drifted in golden vector '{name}'"
        );
    }
}

/// 端点 payload 装配与 golden 同路径：ok=无 critical 命中、matches=found 全量
/// （`books_routes::sensitive_check_payload` 端点侧复用本形态，TS 腿 server.ts
/// 同字段对齐——此处置为差分测试防端点装配面漂移）。
#[test]
fn sensitive_check_payload_ok_semantics_align_with_golden() {
    let vectors: Value = serde_json::from_str(VECTORS).unwrap();
    for v in vectors["vectors"].as_array().expect("vectors array") {
        let name = v["name"].as_str().unwrap();
        let content = v["content"].as_str().unwrap();
        let custom: Option<Vec<String>> = v["customWords"].as_array().map(|words| {
            words
                .iter()
                .map(|w| w.as_str().expect("custom word string").to_string())
                .collect()
        });
        let language = if v["language"].as_str() == Some("en") {
            WritingLanguage::En
        } else {
            WritingLanguage::Zh
        };
        let result = analyze_sensitive_words(content, custom.as_deref(), language);
        let expected_issues = v["expectedIssues"]
            .as_array()
            .expect("expectedIssues array");
        let has_critical = expected_issues
            .iter()
            .any(|issue| issue["severity"] == "critical");
        // ok 推导直接由 golden 期望表复核（不依赖 issues 类型自身）。
        let ok = !has_critical;
        let payload = inkos_engine::server::books_routes::sensitive_check_payload(&result);
        assert_eq!(payload["ok"], ok, "ok semantics drifted in '{name}'");
        assert_eq!(
            &payload["matches"], &v["expectedFound"],
            "payload matches drifted in '{name}'"
        );
    }
}
