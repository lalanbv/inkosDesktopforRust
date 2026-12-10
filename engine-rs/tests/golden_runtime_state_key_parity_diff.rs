//! 1704：runtime-state 四件持久化键面 parity 守卫（Rust 腿）。
//!
//! 唯一事实源 = `packages/core/src/__tests__/golden/runtime-state-key-parity.json`
//! （TS 腿逐格断言 = `runtime-state-key-parity.test.ts` + 读链活体
//! `runtime-state-store.test.ts`；本文件断 serde 序列化实跑键面）。
//! 背景：上游 `7e60e13f` 把 TS `HookRecordSchema` 重铺为 strict 9 键，fork 伏笔
//! 运营域六键（kind/payoffTiming/coreHook/halfLifeChapters/advancedCount/promoted）
//! 被裁剪——Rust serde（Option+skip_serializing_if）照常产出，TS strict 拒收会让
//! `readStateJsonTolerant` 把整件当缺失静默重建（1429/1699 strict 拒收同族）。
//! 新增 serde 字段或 zod 键必须先登记共享表——两腿读表逐格断言，未登记即红。

use inkos_engine::models::runtime_state::{
    ChapterSummaryRow, CurrentStateFact, CurrentStateState, HookKind, HookPayoffTiming, HookRecord,
    HookStatus, HooksState, StateManifest,
};
use serde_json::{Map, Value};

const VECTORS: &str =
    include_str!("../../packages/core/src/__tests__/golden/runtime-state-key-parity.json");

fn table() -> Value {
    serde_json::from_str(VECTORS).expect("shared golden parses")
}

fn str_list(v: &Value, path: &[&str]) -> Vec<String> {
    let mut cursor = v;
    for step in path {
        cursor = &cursor[*step];
    }
    cursor
        .as_array()
        .unwrap_or_else(|| panic!("missing list at {path:?}"))
        .iter()
        .map(|item| item.as_str().expect("string item").to_string())
        .collect()
}

fn sorted_keys(value: &Value) -> Vec<String> {
    let map: &Map<String, Value> = value.as_object().expect("object value");
    let mut keys: Vec<String> = map.keys().cloned().collect();
    keys.sort();
    keys
}

fn full_hook() -> HookRecord {
    HookRecord {
        hook_id: "fk-1703".into(),
        start_chapter: 1,
        hook_type: "promise".into(),
        status: HookStatus::Open,
        kind: Some(HookKind::Crisis),
        status_raw: String::new(),
        last_advanced_chapter: 3,
        expected_payoff: String::new(),
        expected_payoff_chapter: Some(12),
        payoff_timing: Some(HookPayoffTiming::MidArc),
        notes: String::new(),
        depends_on: Some(vec!["fk-1".into()]),
        pays_off_in_arc: Some("arc-2".into()),
        core_hook: Some(true),
        half_life_chapters: Some(30),
        advanced_count: Some(2),
        promoted: Some(true),
        // 1807 批二：精确档来源指纹（full 形态带键）。
        source_fingerprint: Some("0123456789abcdef".into()),
    }
}

fn sparse_hook() -> HookRecord {
    HookRecord {
        kind: None,
        expected_payoff_chapter: None,
        payoff_timing: None,
        depends_on: None,
        pays_off_in_arc: None,
        core_hook: None,
        half_life_chapters: None,
        advanced_count: None,
        promoted: None,
        // 1807 批二：sparse 形态显式不带指纹键（..full_hook() 的展开会被
        // full 的 Some 覆盖——显式 None 才是「无 optional 键」的检验形态）。
        source_fingerprint: None,
        ..full_hook()
    }
}

#[test]
fn serde_serializes_manifest_keys_exactly_as_table() {
    let golden = table();
    let manifest = StateManifest {
        schema_version: 2,
        language: "zh".into(),
        last_applied_chapter: 6,
        projection_version: 1,
        migration_warnings: vec![],
    };
    let serialized = serde_json::to_value(&manifest).expect("manifest serializes");
    let expected = str_list(&golden, &["files", "manifest", "rust", "always"]);
    assert_eq!(sorted_keys(&serialized), sorted_list(expected));
    // migrationWarnings 恒产出：空表也写键（1699 容错面的写入方形态）。
    assert_eq!(serialized["migrationWarnings"], Value::Array(vec![]));
}

fn sorted_list(mut items: Vec<String>) -> Vec<String> {
    items.sort();
    items
}

#[test]
fn serde_serializes_full_hook_keys_exactly_as_table() {
    let golden = table();
    let record = full_hook();
    let serialized = serde_json::to_value(&record).expect("hook serializes");
    let always = str_list(&golden, &["files", "hookRecord", "rust", "always"]);
    let conditional = str_list(&golden, &["files", "hookRecord", "rust", "conditional"]);
    let mut expected = always;
    expected.extend(conditional);
    assert_eq!(sorted_keys(&serialized), sorted_list(expected));
    // statusRaw 是内存字段（skip_serializing）：设值也绝不落盘。
    assert!(serialized.get("statusRaw").is_none());
}

#[test]
fn serde_serializes_sparse_hook_keys_exactly_as_always() {
    let golden = table();
    let serialized = serde_json::to_value(sparse_hook()).expect("hook serializes");
    let expected = str_list(&golden, &["files", "hookRecord", "rust", "always"]);
    assert_eq!(sorted_keys(&serialized), sorted_list(expected));
}

#[test]
fn serde_current_state_fact_keeps_null_until_key() {
    let golden = table();
    let fact = CurrentStateFact {
        subject: "protagonist".into(),
        predicate: "当前位置".into(),
        object: "坊市".into(),
        valid_from_chapter: 1,
        valid_until_chapter: None,
        source_chapter: 1,
        source_fingerprint: None,
        declared_by: None,
    };
    let serialized = serde_json::to_value(&fact).expect("fact serializes");
    let expected = str_list(&golden, &["files", "currentStateFact", "rust", "always"]);
    assert_eq!(sorted_keys(&serialized), sorted_list(expected));
    // nullable 无 skip：未失效也恒产出 null 键（TS nullable 镜像）。
    assert_eq!(serialized["validUntilChapter"], Value::Null);
}

#[test]
fn serde_current_state_state_keys_match_table() {
    let golden = table();
    let state = CurrentStateState::default();
    let serialized = serde_json::to_value(&state).expect("state serializes");
    let expected = str_list(&golden, &["files", "currentStateState", "rust", "always"]);
    assert_eq!(sorted_keys(&serialized), sorted_list(expected));
}

#[test]
fn serde_chapter_summary_row_tension_keys_are_conditional() {
    let golden = table();
    let row = ChapterSummaryRow::default();
    let serialized = serde_json::to_value(&row).expect("row serializes");
    let always = str_list(&golden, &["files", "chapterSummaryRow", "rust", "always"]);
    assert_eq!(sorted_keys(&serialized), sorted_list(always.clone()));
    assert!(serialized.get("conflictLevel").is_none());
    assert!(serialized.get("revealLevel").is_none());

    let tensioned = ChapterSummaryRow {
        conflict_level: Some(6),
        reveal_level: Some(4),
        // 1807 批二：conditional 全集观测须带指纹键（表已登记三键）。
        source_fingerprint: Some("0123456789abcdef".into()),
        ..ChapterSummaryRow::default()
    };
    let serialized = serde_json::to_value(&tensioned).expect("row serializes");
    let conditional = str_list(
        &golden,
        &["files", "chapterSummaryRow", "rust", "conditional"],
    );
    let mut expected = always;
    expected.extend(conditional);
    assert_eq!(sorted_keys(&serialized), sorted_list(expected));
}

#[test]
fn hooks_state_and_summaries_state_keys_match_table() {
    let golden = table();
    let hooks = serde_json::to_value(HooksState::default()).expect("hooks serializes");
    assert_eq!(
        sorted_keys(&hooks),
        sorted_list(str_list(
            &golden,
            &["files", "hooksState", "rust", "always"]
        ))
    );
    let summaries =
        serde_json::to_value(inkos_engine::models::runtime_state::ChapterSummariesState::default())
            .expect("summaries serializes");
    assert_eq!(
        sorted_keys(&summaries),
        sorted_list(str_list(
            &golden,
            &["files", "chapterSummariesState", "rust", "always"]
        ))
    );
}

#[test]
fn shared_samples_round_trip_through_rust() {
    let golden = table();
    let rust_shaped = &golden["samples"]["rustShapedHook"];
    let record: HookRecord =
        serde_json::from_value(rust_shaped.clone()).expect("TS golden sample parses in Rust");
    assert_eq!(record.hook_id, "fk-1703");
    assert_eq!(record.kind, Some(HookKind::Crisis));
    assert_eq!(record.payoff_timing, Some(HookPayoffTiming::MidArc));
    assert_eq!(record.core_hook, Some(true));
    assert_eq!(record.half_life_chapters, Some(30));
    assert_eq!(record.advanced_count, Some(2));
    assert_eq!(record.promoted, Some(true));

    let upstream_shaped = &golden["samples"]["upstreamShapedHook"];
    let upstream: HookRecord =
        serde_json::from_value(upstream_shaped.clone()).expect("upstream sample parses in Rust");
    assert_eq!(upstream.kind, None);
    assert_eq!(upstream.payoff_timing, None);
    assert_eq!(upstream.status, HookStatus::Progressing);
}

#[test]
fn cross_rules_hold_in_shared_table() {
    // 交叉规则在表内两腿各自断：任一侧登记矛盾当场红。
    let golden = table();
    for (file, parity) in golden["files"].as_object().expect("files object") {
        let ts_required = str_list(parity, &["ts", "required"]);
        let ts_optional = str_list(parity, &["ts", "optional"]);
        let ts_absent = str_list(parity, &["ts", "absent"]);
        let rust_always = str_list(parity, &["rust", "always"]);
        let rust_conditional = str_list(parity, &["rust", "conditional"]);
        let rust_never = str_list(parity, &["rust", "never"]);
        for key in &ts_required {
            assert!(
                rust_always.contains(key),
                "{file}: ts.required {key} 不在 rust.always——读产品引擎文件必缺键"
            );
        }
        for key in &rust_conditional {
            assert!(
                ts_optional.contains(key),
                "{file}: rust.conditional {key} 不在 ts.optional——strict 拒收产品引擎文件"
            );
        }
        for key in &rust_never {
            assert!(
                !ts_required.contains(key) && !ts_optional.contains(key) && ts_absent.contains(key),
                "{file}: rust.never {key} 必须登记在 ts.absent"
            );
        }
    }
}
