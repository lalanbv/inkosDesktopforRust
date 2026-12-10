//! R65 第二步：as-of 事实查询共享 golden 差分（双腿同一事实源）。
//!
//! 唯一事实源 = `packages/core/src/__tests__/golden/state-facts-asof.json`。
//! TS 侧（`state-facts-asof.test.ts`）以同构输入驱动 `factsAt`
//! （`models/runtime-state.ts`）；本文件驱动 `facts_at`
//! （`models/runtime_state.rs`）——两腿同语义。
//! - 失效端沿用 `CurrentStateFact::is_active_at`（失效章等于当前章仍有效，
//!   1699 号定线 `>=`）。
//! - 生效端要求 `valid_from_chapter <= chapter`（未来事实未生效）。
//!
//! expected 为 [subject, predicate, object] 码点序规范化比对（不钉落盘序）。

use inkos_engine::models::runtime_state::{facts_at, CurrentStateFact};
use serde_json::Value;

const VECTORS: &str =
    include_str!("../../packages/core/src/__tests__/golden/state-facts-asof.json");

fn fact_from_tuple(v: &Value) -> CurrentStateFact {
    let row = v.as_array().expect("fact tuple");
    assert!(
        row.len() == 5,
        "fact tuple must be [subject, predicate, object, from, until]"
    );
    CurrentStateFact {
        subject: row[0].as_str().expect("subject").into(),
        predicate: row[1].as_str().expect("predicate").into(),
        object: row[2].as_str().expect("object").into(),
        valid_from_chapter: row[3].as_u64().expect("validFrom") as u32,
        valid_until_chapter: row[4].as_u64().map(|n| n as u32),
        source_chapter: row[3].as_u64().expect("validFrom") as u32,
        source_fingerprint: None,
        // golden 向量不带作者声明（declaredBy 与该表正交）。
        declared_by: None,
    }
}

#[test]
fn facts_at_matches_shared_asof_table() {
    let vectors: Value = serde_json::from_str(VECTORS).unwrap();
    for case in vectors["cases"].as_array().expect("cases array") {
        let name = case["name"].as_str().unwrap();
        let chapter = case["queryChapter"].as_u64().unwrap() as u32;
        let facts: Vec<CurrentStateFact> = case["inputFacts"]
            .as_array()
            .expect("inputFacts")
            .iter()
            .map(fact_from_tuple)
            .collect();
        let actual: Vec<Value> = facts_at(&facts, chapter)
            .into_iter()
            .map(|fact| serde_json::json!([fact.subject, fact.predicate, fact.object]))
            .collect();
        let mut expected: Vec<Value> = case["expected"].as_array().expect("expected").clone();
        let key = |v: &Value| {
            (
                v[1].as_str().unwrap_or("").to_string(),
                v[2].as_str().unwrap_or("").to_string(),
            )
        };
        let mut sorted_actual = actual;
        sorted_actual.sort_by_key(&key);
        expected.sort_by_key(key);
        assert_eq!(sorted_actual, expected, "as-of case '{name}' drifted");
    }
}
