//! R67/1712：版本保留计划共享 golden 差分——与 core
//! `__tests__/version-prune.test.ts` golden 段读同一份
//! `version-prune-vectors.json`（期望值由 TS 生产函数 versionPrunePlan
//! 派生；Rust 漂移即红即修）。成功用例比计划全形（章节序/keepIds 序/
//! deleteIds 序/totals），错误用例比 expectedError 逐字同文。

const VECTORS: &str = include_str!(concat!(
    env!("CARGO_MANIFEST_DIR"),
    "/../packages/core/src/__tests__/golden/version-prune-vectors.json"
));

use inkos_engine::state::version_prune::{
    version_prune_plan, VersionPruneInput, VersionPruneParams,
};

/// JSON 向量 → 借视图输入（source/created_at/id 直接借用——测试内向量
/// 活得比调用久）。
fn to_inputs(tc: &serde_json::Value) -> Vec<VersionPruneInput<'_>> {
    tc["versions"]
        .as_array()
        .expect("versions array")
        .iter()
        .map(|v| VersionPruneInput {
            chapter_number: v["chapterNumber"].as_u64().unwrap() as u32,
            id: v["id"].as_str().unwrap(),
            source: v["source"].as_str().unwrap(),
            created_at: v["createdAt"].as_str().unwrap(),
            character_count: v["characterCount"].as_u64().unwrap() as usize,
        })
        .collect()
}

fn to_params(tc: &serde_json::Value) -> VersionPruneParams {
    let p = &tc["params"];
    VersionPruneParams {
        keep_recent: p["keepRecent"].as_i64(),
        max_per_chapter: p["maxPerChapter"].as_i64(),
        min_keep_per_chapter: p["minKeepPerChapter"].as_i64(),
    }
}

#[test]
fn version_prune_plan_matches_shared_golden_vectors() {
    let vectors: serde_json::Value = serde_json::from_str(VECTORS).unwrap();
    let mut success_cases = 0usize;
    let mut error_cases = 0usize;
    for tc in vectors["cases"].as_array().unwrap() {
        let name = tc["name"].as_str().unwrap();
        let inputs = to_inputs(tc);
        let params = to_params(tc);
        match tc.get("expectedError") {
            Some(expected_error) => {
                error_cases += 1;
                let message = expected_error.as_str().unwrap();
                let error = version_prune_plan(&inputs, &params)
                    .expect_err(&format!("{name}: 应抛参数错误"));
                assert_eq!(error.0, message, "{name}: 错误消息漂移（两腿须逐字同文）");
            }
            None => {
                success_cases += 1;
                let plan = version_prune_plan(&inputs, &params)
                    .unwrap_or_else(|error| panic!("{name}: 不应报参数错误：{}", error.0));
                let expected = &tc["expected"];
                let expected_chapters = expected["chapters"].as_array().unwrap();
                assert_eq!(
                    plan.chapters.len(),
                    expected_chapters.len(),
                    "{name}: 章节数漂移"
                );
                for (chapter, expected_chapter) in plan.chapters.iter().zip(expected_chapters) {
                    assert_eq!(
                        chapter.chapter_number,
                        expected_chapter["chapterNumber"].as_u64().unwrap() as u32,
                        "{name}: 章节号漂移"
                    );
                    let expected_keep: Vec<&str> = expected_chapter["keepIds"]
                        .as_array()
                        .unwrap()
                        .iter()
                        .map(|v| v.as_str().unwrap())
                        .collect();
                    assert_eq!(
                        chapter.keep_ids, expected_keep,
                        "{name}: keepIds（含新→旧序）漂移"
                    );
                    let expected_delete: Vec<&str> = expected_chapter["deleteIds"]
                        .as_array()
                        .unwrap()
                        .iter()
                        .map(|v| v.as_str().unwrap())
                        .collect();
                    assert_eq!(
                        chapter.delete_ids, expected_delete,
                        "{name}: deleteIds（含旧→新序）漂移"
                    );
                }
                assert_eq!(
                    plan.totals.keep_count,
                    expected["totals"]["keepCount"].as_u64().unwrap() as usize,
                    "{name}: totals.keepCount 漂移"
                );
                assert_eq!(
                    plan.totals.delete_count,
                    expected["totals"]["deleteCount"].as_u64().unwrap() as usize,
                    "{name}: totals.deleteCount 漂移"
                );
            }
        }
    }
    // 向量面收缩哨：golden 只许增不许减（成功+错误两族的在位数各自钉底）。
    assert!(
        success_cases >= 10,
        "成功用例在位 {success_cases}，低于地板 10——向量表被收缩？"
    );
    assert!(
        error_cases >= 3,
        "错误用例在位 {error_cases}，低于地板 3——向量表被收缩？"
    );
}
