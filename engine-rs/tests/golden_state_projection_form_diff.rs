//! R65 1b：投影形态收敛共享 golden 差分（双腿同一事实源）。
//!
//! 唯一事实源 = `packages/core/src/__tests__/golden/state-projection-form.json`。
//! TS 侧（`state-projection-form.test.ts`）以同构输入驱动
//! `renderCurrentStateProjection` / `parseCurrentStateFacts`；本文件驱动
//! `render_current_state_projection` / `parse_current_state_facts`——两腿同语义。
//! - render 三模式逐字节（zh 全量 / zh active-only / en 全量）。
//! - parse 四形态（SPO 六列 / SPO 五列 / 1.x 槽位表 / bullet），expected 为
//!   [subject,predicate,object,from,until,source] 六元组、subject+predicate+object
//!   码点序规范化比对（不钉行序）。
//! - roundTrip：全量渲染 → 解析须无损还原六元组（1699 保留历史在恢复链无损）。

use inkos_engine::models::runtime_state::CurrentStateState;
use inkos_engine::state::projections::render_current_state_projection;
use inkos_engine::utils::language::WritingLanguage;
use inkos_engine::utils::story_markdown::parse_current_state_facts;
use serde_json::Value;

const VECTORS: &str =
    include_str!("../../packages/core/src/__tests__/golden/state-projection-form.json");

fn state_from_value(state: &Value) -> CurrentStateState {
    let facts = state["facts"]
        .as_array()
        .expect("facts array")
        .iter()
        .map(
            |fact| inkos_engine::models::runtime_state::CurrentStateFact {
                subject: fact["subject"].as_str().expect("subject").into(),
                predicate: fact["predicate"].as_str().expect("predicate").into(),
                object: fact["object"].as_str().expect("object").into(),
                valid_from_chapter: fact["validFromChapter"].as_u64().expect("from") as u32,
                valid_until_chapter: fact["validUntilChapter"].as_u64().map(|n| n as u32),
                source_chapter: fact["sourceChapter"].as_u64().expect("source") as u32,
                source_fingerprint: None,
                // R122 批一/1837 号：golden 事实向量不带作者声明。
                declared_by: None,
            },
        )
        .collect();
    CurrentStateState {
        chapter: state["chapter"].as_u64().expect("chapter") as u32,
        facts,
    }
}

fn facts_to_sorted_json(facts: &[inkos_engine::state::memory_db::NewFact]) -> Vec<Value> {
    let mut rows: Vec<Value> = facts
        .iter()
        .map(|fact| {
            serde_json::json!([
                fact.subject,
                fact.predicate,
                fact.object,
                fact.valid_from_chapter,
                fact.valid_until_chapter,
                fact.source_chapter,
            ])
        })
        .collect();
    let key = |v: &Value| {
        (
            v[0].as_str().unwrap_or("").to_string(),
            v[1].as_str().unwrap_or("").to_string(),
            v[2].as_str().unwrap_or("").to_string(),
        )
    };
    rows.sort_by_key(key);
    rows
}

fn expected_sorted(expected: &[Value]) -> Vec<Value> {
    let mut rows = expected.to_vec();
    let key = |v: &Value| {
        (
            v[0].as_str().unwrap_or("").to_string(),
            v[1].as_str().unwrap_or("").to_string(),
            v[2].as_str().unwrap_or("").to_string(),
        )
    };
    rows.sort_by_key(key);
    rows
}

#[test]
fn render_matches_shared_form_table_byte_exactly() {
    let vectors: Value = serde_json::from_str(VECTORS).unwrap();
    let state = state_from_value(&vectors["render"]["state"]);

    assert_eq!(
        render_current_state_projection(&state, WritingLanguage::Zh, true),
        vectors["render"]["zhFull"].as_str().unwrap(),
        "zh 全量模式漂移"
    );
    assert_eq!(
        render_current_state_projection(&state, WritingLanguage::Zh, false),
        vectors["render"]["zhActive"].as_str().unwrap(),
        "zh active-only 模式漂移"
    );
    assert_eq!(
        render_current_state_projection(&state, WritingLanguage::En, true),
        vectors["render"]["enFull"].as_str().unwrap(),
        "en 全量模式漂移"
    );
}

#[test]
fn parse_matches_shared_form_table() {
    let vectors: Value = serde_json::from_str(VECTORS).unwrap();
    for case in vectors["parse"].as_array().expect("parse cases") {
        let name = case["name"].as_str().unwrap();
        let facts = parse_current_state_facts(
            case["markdown"].as_str().unwrap(),
            case["fallbackChapter"].as_i64().unwrap(),
        );
        assert_eq!(
            facts_to_sorted_json(&facts),
            expected_sorted(case["expected"].as_array().expect("expected rows")),
            "parse case '{name}' drifted"
        );
    }
}

#[test]
fn round_trip_full_render_restores_facts() {
    let vectors: Value = serde_json::from_str(VECTORS).unwrap();
    let state = state_from_value(&vectors["render"]["state"]);
    let rendered = render_current_state_projection(&state, WritingLanguage::Zh, true);
    let parsed_back = parse_current_state_facts(&rendered, 0);
    assert_eq!(
        facts_to_sorted_json(&parsed_back),
        expected_sorted(&facts_to_sorted_json_as_value(&state)),
        "全量渲染→解析往返必须无损（1699 保留历史的恢复链基础）"
    );
}

fn facts_to_sorted_json_as_value(state: &CurrentStateState) -> Vec<Value> {
    let mut rows: Vec<Value> = state
        .facts
        .iter()
        .map(|fact| {
            serde_json::json!([
                fact.subject,
                fact.predicate,
                fact.object,
                fact.valid_from_chapter as i64,
                fact.valid_until_chapter.map(|n| n as i64),
                fact.source_chapter as i64,
            ])
        })
        .collect();
    let key = |v: &Value| {
        (
            v[0].as_str().unwrap_or("").to_string(),
            v[1].as_str().unwrap_or("").to_string(),
            v[2].as_str().unwrap_or("").to_string(),
        )
    };
    rows.sort_by_key(key);
    rows
}
