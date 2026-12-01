//! R53/1657 号：章版本比较 diff 纯函数 golden 差分（TS 生产向量 → Rust
//! 镜像对拍）。R53 为纯前端功能（S 为主），Rust 侧 golden 纪律镜像——
//! LCS 语义（kept/removed/added 序列）双端逐行一致。

use inkos_engine::utils::text_diff::diff_chapter_text;

const VECTORS: &str =
    include_str!("../../packages/core/src/__tests__/golden/text-diff-vectors.json");

#[derive(serde::Deserialize)]
struct VectorFile {
    vectors: Vec<DiffVector>,
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct DiffVector {
    name: String,
    old_text: String,
    new_text: String,
    expected: Vec<ExpectedLine>,
}

#[derive(Debug, serde::Deserialize)]
#[serde(rename_all = "lowercase")]
enum ExpectedKind {
    Kept,
    Removed,
    Added,
}

#[derive(serde::Deserialize)]
struct ExpectedLine {
    kind: ExpectedKind,
    text: String,
}

#[test]
fn text_diff_matches_ts_golden_vectors() {
    let file: VectorFile = serde_json::from_str(VECTORS).expect("向量文件可解析");
    assert!(file.vectors.len() >= 8, "golden 非空防空转");
    for vector in &file.vectors {
        let diff = diff_chapter_text(&vector.old_text, &vector.new_text);
        assert_eq!(
            diff.len(),
            vector.expected.len(),
            "{} 行数漂移",
            vector.name
        );
        for (actual, expected) in diff.iter().zip(&vector.expected) {
            assert_eq!(actual.text, expected.text, "{} 行文本漂移", vector.name);
            assert_eq!(
                format!("{:?}", actual.kind),
                format!("{:?}", expected.kind),
                "{} 行分类漂移",
                vector.name
            );
        }
    }
}

/// R83（1751 号）：修订逐块采纳 + 中文句读切块 + 冻结词保护 golden 差分
/// （TS 生产向量 → Rust 镜像对拍，含数学不变量：全 accept ≡ newText、全 reject ≡ oldText）。
#[test]
fn diff_hunks_matches_ts_golden_vectors() {
    use inkos_engine::utils::text_diff::{
        apply_diff_hunk_decisions, build_diff_hunks, build_sentence_diff_hunks,
        detect_touched_frozen_terms, split_chinese_sentences, HunkDecision,
    };
    use std::collections::HashMap;

    const HUNK_VECTORS: &str =
        include_str!("../../packages/core/src/__tests__/golden/text-diff-hunks-vectors.json");

    let file: serde_json::Value = serde_json::from_str(HUNK_VECTORS).expect("向量文件可解析");
    let vectors = file["vectors"].as_array().expect("vectors");
    assert!(vectors.len() >= 5, "逐块采纳向量地板不得缩水");
    for vector in vectors {
        let name = vector["name"].as_str().expect("name");
        let mode = vector["mode"].as_str().expect("mode");
        let old_text = vector["oldText"].as_str().expect("oldText");
        let new_text = vector["newText"].as_str().expect("newText");

        let blocks = if mode == "line" {
            build_diff_hunks(old_text, new_text)
        } else {
            build_sentence_diff_hunks(old_text, new_text)
        };
        let actual = serde_json::to_value(&blocks).expect("serialize blocks");
        assert_eq!(actual, vector["expectedBlocks"], "块划分漂移: {name}");

        let mut decisions: HashMap<usize, HunkDecision> = HashMap::new();
        for (id, d) in vector["decisions"].as_object().expect("decisions") {
            let parsed = match d.as_str().expect("decision str") {
                "accept" => HunkDecision::Accept,
                _ => HunkDecision::Reject,
            };
            decisions.insert(id.parse::<usize>().expect("block id"), parsed);
        }
        let merged = apply_diff_hunk_decisions(&blocks, &decisions, mode == "line");
        assert_eq!(
            merged,
            vector["merged"].as_str().expect("merged"),
            "合并漂移: {name}"
        );

        let frozen: Vec<&str> = vector["frozenTerms"]
            .as_array()
            .expect("frozenTerms")
            .iter()
            .map(|v| v.as_str().expect("frozen term"))
            .collect();
        let removed_text = blocks
            .iter()
            .flat_map(|b| match b {
                inkos_engine::utils::text_diff::DiffBlock::Change { removed, .. } => {
                    removed.clone()
                }
                _ => Vec::new(),
            })
            .collect::<Vec<_>>()
            .join(if mode == "line" { "\n" } else { "" });
        let added_text = blocks
            .iter()
            .flat_map(|b| match b {
                inkos_engine::utils::text_diff::DiffBlock::Change { added, .. } => added.clone(),
                _ => Vec::new(),
            })
            .collect::<Vec<_>>()
            .join(if mode == "line" { "\n" } else { "" });
        let touched = detect_touched_frozen_terms(&removed_text, &added_text, &frozen);
        let expected_touched: Vec<String> = vector["touchedFrozenTerms"]
            .as_array()
            .expect("touchedFrozenTerms")
            .iter()
            .map(|v| v.as_str().expect("touched term").to_string())
            .collect();
        assert_eq!(touched, expected_touched, "冻结词告警漂移: {name}");

        // 数学不变量
        let all_accept = apply_diff_hunk_decisions(&blocks, &HashMap::new(), mode == "line");
        assert_eq!(all_accept, new_text, "全采不变量: {name}");
        let all_reject_decisions: HashMap<usize, HunkDecision> = blocks
            .iter()
            .flat_map(|b| match b {
                inkos_engine::utils::text_diff::DiffBlock::Change { id, .. } => {
                    Some((*id, HunkDecision::Reject))
                }
                _ => None,
            })
            .collect();
        let all_reject = apply_diff_hunk_decisions(&blocks, &all_reject_decisions, mode == "line");
        assert_eq!(all_reject, old_text, "全拒不变量: {name}");
    }

    // 句读无损切分（与 TS `splitChineseSentences` 同构）
    let sample = "甲说“你好。”她走了！真的吗？";
    assert_eq!(
        split_chinese_sentences(sample).concat(),
        sample,
        "句读切分须无损"
    );
    assert!(split_chinese_sentences("").is_empty());
}
