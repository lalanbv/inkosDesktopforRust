//! R122 批一/1837 号：作者声明三动作与作者优先投影——共享 golden
//! `packages/core/src/__tests__/golden/author-declaration-vectors.json`
//! 双腿同读（TS author-declaration.test.ts 同文件）。

use inkos_engine::models::runtime_state::{
    apply_author_fact_declaration, author_precedence_facts, facts_at, AuthorFactAction,
    AuthorFactDeclaration, CurrentStateFact, CurrentStateState,
};
use serde_json::Value;

const VECTORS: &str =
    include_str!("../../packages/core/src/__tests__/golden/author-declaration-vectors.json");

fn declaration_of(item: &Value) -> AuthorFactDeclaration {
    AuthorFactDeclaration {
        subject: item["subject"].as_str().expect("subject").into(),
        predicate: item["predicate"].as_str().expect("predicate").into(),
        object: item["object"].as_str().expect("object").into(),
        action: match item["action"].as_str().expect("action") {
            "declare" => AuthorFactAction::Declare,
            "replace" => AuthorFactAction::Replace,
            "expire" => AuthorFactAction::Expire,
            other => panic!("unknown action: {other}"),
        },
        effective_chapter: item["effectiveChapter"].as_u64().expect("chapter") as u32,
    }
}

fn facts_of(value: &Value) -> Vec<CurrentStateFact> {
    value
        .as_array()
        .expect("facts array")
        .iter()
        .map(|item| CurrentStateFact {
            subject: item["subject"].as_str().expect("subject").into(),
            predicate: item["predicate"].as_str().expect("predicate").into(),
            object: item["object"].as_str().expect("object").into(),
            valid_from_chapter: item["validFromChapter"].as_u64().expect("from") as u32,
            valid_until_chapter: item["validUntilChapter"].as_u64().map(|n| n as u32),
            source_chapter: item["sourceChapter"].as_u64().expect("source") as u32,
            source_fingerprint: None,
            declared_by: item["declaredBy"].as_str().map(str::to_string),
        })
        .collect()
}

fn fact_key(fact: &CurrentStateFact) -> String {
    format!(
        "{}\u{0}{}\u{0}{}\u{0}{}\u{0}{}\u{0}{}",
        fact.predicate,
        fact.object,
        fact.valid_from_chapter,
        fact.valid_until_chapter
            .map_or_else(String::new, |n| n.to_string()),
        fact.declared_by.clone().unwrap_or_default(),
        fact.subject,
    )
}

fn sorted_fact_keys(facts: &[CurrentStateFact]) -> Vec<String> {
    let mut keys: Vec<String> = facts.iter().map(fact_key).collect();
    keys.sort();
    keys
}

#[test]
fn author_declaration_vectors_apply() {
    let golden: Value = serde_json::from_str(VECTORS).unwrap();
    for vector in golden["vectors"].as_array().expect("vectors") {
        let name = vector["name"].as_str().expect("name");
        let chapter = vector["chapter"].as_u64().expect("chapter") as u32;
        let facts = facts_of(&vector["facts"]);
        let state = CurrentStateState {
            chapter,
            facts: facts.clone(),
        };
        let next = apply_author_fact_declaration(&state, &declaration_of(&vector["declaration"]));
        let expected = facts_of(&vector["expectedFacts"]);
        assert_eq!(
            sorted_fact_keys(&next.facts),
            sorted_fact_keys(&expected),
            "golden：{name} 事实面不等价"
        );

        // 未来章生效门（与 TS expectAt 断言同源）：声明章之前不含作者事实。
        for (query, expect_key) in [
            (10u64, "expectAt10"),
            (20, "expectAt20"),
            (31, "expectAt31"),
            (32, "expectAt32"),
        ] {
            if let Some(expected_keys) = vector[expect_key].as_array() {
                let expected_list: Vec<String> = expected_keys
                    .iter()
                    .map(|item| item.as_str().expect("key").to_string())
                    .collect();
                let actual: Vec<String> = facts_at(&next.facts, query as u32)
                    .iter()
                    .map(|f| format!("{}|{}|{}", f.subject, f.predicate, f.object))
                    .collect();
                assert_eq!(actual, expected_list, "golden：{name} facts_at @{query}");
            }
        }
    }
}

#[test]
fn author_precedence_vectors_apply() {
    let golden: Value = serde_json::from_str(VECTORS).unwrap();
    for vector in golden["precedence"].as_array().expect("precedence") {
        let name = vector["name"].as_str().expect("name");
        let chapter = vector["chapter"].as_u64().expect("chapter") as u32;
        let facts = facts_of(&vector["facts"]);
        let kept = author_precedence_facts(&facts, chapter);
        let expected: Vec<String> = vector["expected"]
            .as_array()
            .expect("expected array")
            .iter()
            .map(|item| item.as_str().expect("key").to_string())
            .collect();
        let mut actual: Vec<String> = kept
            .iter()
            .map(|fact| {
                format!(
                    "{}|{}|{}|{}",
                    fact.subject,
                    fact.predicate,
                    fact.object,
                    fact.declared_by.clone().unwrap_or_else(|| "none".into())
                )
            })
            .collect();
        actual.sort();
        assert_eq!(actual, expected, "golden：{name} 压制面不等价");
    }
}
