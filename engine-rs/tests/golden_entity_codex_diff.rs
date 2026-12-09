//! R10/375 号：实体卡 Codex 化共享 golden 差分（三轮 P0）。
//!
//! 唯一事实源 = `packages/core/src/__tests__/golden/entity-codex-vectors.json`。
//!
//! R107/1826 号扩五组（立场闭集 / 消费面关系读取 / 读面单源 / 图谱度量层；派生组
//! 随 firstChapter 派生重算）——期望值由 TS 实现实跑派生，Rust 读同一文件对拍。

use inkos_engine::utils::entity_codex::{
    build_relationship_graph, derive_codex_cards, match_codex_cards, merge_codex_view,
    normalize_relationship_kind, relationship_kind_id, relationship_kind_label, render_codex_block,
    revise_codex_card, CodexRevision, CodexRosterEntity, EntityCodexCard, RelationshipKind,
    RELATIONSHIP_KIND_IDS,
};
use inkos_engine::utils::language::WritingLanguage;
use serde_json::{json, Value};

const VECTORS: &str =
    include_str!("../../packages/core/src/__tests__/golden/entity-codex-vectors.json");

fn roster_of(raw: &Value) -> CodexRosterEntity {
    serde_json::from_value(raw.clone()).expect("roster entity shape")
}

#[test]
fn derive_matches_shared_vectors() {
    let vectors: Value = serde_json::from_str(VECTORS).unwrap();
    for vector in vectors["derive"].as_array().expect("derive array") {
        let roster: Vec<CodexRosterEntity> = vector["roster"]
            .as_array()
            .unwrap()
            .iter()
            .map(roster_of)
            .collect();
        let got = derive_codex_cards(&roster);
        let got_json = serde_json::to_value(&got).unwrap();
        assert_eq!(
            got_json,
            vector["expected"],
            "derive vector '{}' drifted",
            vector["name"].as_str().unwrap()
        );
    }
}

#[test]
fn revise_matches_shared_vectors() {
    let vectors: Value = serde_json::from_str(VECTORS).unwrap();
    for vector in vectors["revise"].as_array().expect("revise array") {
        let base: EntityCodexCard =
            serde_json::from_value(vector["base"].clone()).expect("base card");
        let revision: CodexRevision =
            serde_json::from_value(vector["revision"].clone()).expect("revision shape");
        let got = revise_codex_card(&base, &revision);
        let got_json = serde_json::to_value(&got).unwrap();
        assert_eq!(
            got_json,
            vector["expected"],
            "revise vector '{}' drifted",
            vector["name"].as_str().unwrap()
        );
    }
}

#[test]
fn match_matches_shared_vectors() {
    let vectors: Value = serde_json::from_str(VECTORS).unwrap();
    for vector in vectors["match"].as_array().expect("match array") {
        let cards: Vec<EntityCodexCard> = vector["cards"]
            .as_array()
            .unwrap()
            .iter()
            .map(|raw| serde_json::from_value(raw.clone()).expect("card shape"))
            .collect();
        let got = match_codex_cards(vector["text"].as_str().unwrap(), &cards);
        let got_pairs: Vec<(String, i64)> = got
            .iter()
            .map(|codex_match| (codex_match.card.name.clone(), codex_match.hits))
            .collect();
        let expected_pairs: Vec<(String, i64)> = vector["expected"]
            .as_array()
            .unwrap()
            .iter()
            .map(|entry| {
                (
                    entry["name"].as_str().unwrap().to_string(),
                    entry["hits"].as_i64().unwrap(),
                )
            })
            .collect();
        assert_eq!(
            got_pairs,
            expected_pairs,
            "match vector '{}' drifted",
            vector["name"].as_str().unwrap()
        );
    }
}

#[test]
fn render_matches_shared_vectors() {
    let vectors: Value = serde_json::from_str(VECTORS).unwrap();
    for vector in vectors["render"].as_array().expect("render array") {
        let matches: Vec<inkos_engine::utils::entity_codex::CodexMatch> =
            serde_json::from_value(vector["matches"].clone()).expect("matches shape");
        let language = match vector["language"].as_str().unwrap() {
            "en" => WritingLanguage::En,
            _ => WritingLanguage::Zh,
        };
        let got = render_codex_block(&matches, language);
        let expected = &vector["expected"];
        if expected.is_null() {
            assert!(
                got.is_none(),
                "render vector '{}' should be none",
                vector["name"].as_str().unwrap()
            );
            continue;
        }
        assert_eq!(
            got.as_deref(),
            expected.as_str(),
            "render vector '{}' drifted",
            vector["name"].as_str().unwrap()
        );
    }
}

#[test]
fn relationship_kind_matches_shared_vectors() {
    let vectors: Value = serde_json::from_str(VECTORS).unwrap();
    // 闭集全集与 golden 标签表同序一一对应（TS `RELATIONSHIP_KIND_IDS`）。
    let ids: Vec<&str> = RELATIONSHIP_KIND_IDS
        .into_iter()
        .map(relationship_kind_id)
        .collect();
    let label_rows = vectors["kindLabels"].as_array().expect("kindLabels array");
    let expected_ids: Vec<&str> = label_rows
        .iter()
        .map(|entry| entry["id"].as_str().unwrap())
        .collect();
    assert_eq!(ids, expected_ids, "闭集全集或次序与 golden 漂移");
    for entry in label_rows {
        let kind: RelationshipKind = serde_json::from_value(entry["id"].clone()).unwrap();
        assert_eq!(
            relationship_kind_label(kind, "zh"),
            entry["zh"].as_str().unwrap(),
            "zh 标签漂移：{}",
            relationship_kind_id(kind)
        );
        assert_eq!(
            relationship_kind_label(kind, "en"),
            entry["en"].as_str().unwrap(),
            "en 标签漂移：{}",
            relationship_kind_id(kind)
        );
    }
    for vector in vectors["kind"].as_array().expect("kind array") {
        let got = match &vector["raw"] {
            Value::String(raw) => normalize_relationship_kind(raw),
            _ => None,
        };
        assert_eq!(
            got.map(relationship_kind_id),
            vector["expected"].as_str(),
            "kind vector '{}' drifted",
            vector["name"].as_str().unwrap()
        );
    }
}

/// 消费面关系读取：composer 的读法（逐卡 `from_value(..).ok()`）——宽容读之后
/// 「坏卡」只剩无名（name 非字符串/空串）一种；关系逐条容错与 TS
/// `normalizeCodexCards` 对拍。
#[test]
fn relationship_read_matches_shared_vectors() {
    let vectors: Value = serde_json::from_str(VECTORS).unwrap();
    for vector in vectors["relationshipRead"]
        .as_array()
        .expect("relationshipRead array")
    {
        let got: Vec<Value> = vector["cards"]
            .as_array()
            .unwrap()
            .iter()
            .filter_map(|raw| serde_json::from_value::<EntityCodexCard>(raw.clone()).ok())
            .map(|card| {
                json!({
                    "name": card.name,
                    "relationships": card
                        .relationships
                        .iter()
                        .map(|relation| {
                            let mut value = json!({ "target": relation.target, "note": relation.note });
                            if let Some(kind) = relation.kind {
                                value["kind"] = json!(relationship_kind_id(kind));
                            }
                            value
                        })
                        .collect::<Vec<Value>>(),
                })
            })
            .collect();
        assert_eq!(
            Value::Array(got),
            vector["expected"],
            "relationshipRead vector '{}' drifted",
            vector["name"].as_str().unwrap()
        );
    }
}

#[test]
fn merge_codex_view_matches_shared_vectors() {
    let vectors: Value = serde_json::from_str(VECTORS).unwrap();
    for vector in vectors["merge"].as_array().expect("merge array") {
        let file_cards: Vec<Value> =
            serde_json::from_value(vector["fileCards"].clone()).expect("fileCards array");
        let got = merge_codex_view(file_cards, vector["roster"].as_str().unwrap());
        assert_eq!(
            Value::Array(got),
            vector["expected"],
            "merge vector '{}' drifted",
            vector["name"].as_str().unwrap()
        );
    }
}

#[test]
fn relationship_graph_matches_shared_vectors() {
    let vectors: Value = serde_json::from_str(VECTORS).unwrap();
    for vector in vectors["graph"].as_array().expect("graph array") {
        let cards: Vec<EntityCodexCard> = vector["cards"]
            .as_array()
            .unwrap()
            .iter()
            .filter_map(|raw| serde_json::from_value(raw.clone()).ok())
            .collect();
        let got =
            serde_json::to_value(build_relationship_graph(&cards, vector["chapter"].as_i64()))
                .expect("RelationshipGraph 序列化不应失败");
        assert_eq!(
            got,
            vector["expected"],
            "graph vector '{}' drifted",
            vector["name"].as_str().unwrap()
        );
    }
}
