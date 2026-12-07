//! 1808：preview 组装面精确档单腿活体（R104 批三）。
//!
//! 批二时 `compute_chapter_impact_preview` 在差集空时早退返回 None——纯润色
//! 一字之变的过期派生物被吞（只活在纯函数 golden 向量里，到不了 UI/拦截面）。
//! 本文件咬 Rust 腿组装面：变异（恢复差集空早退）由「纯润色不再吞过期派生
//! 物」恰目标红；两腿同构由 duel `impact_preview_duel` stale 段咬。
//!
//! 夹具形态与 duel stale 段同源：story/state 四件结构化状态（三类派生记录
//! 带指纹），名册 md 行无指纹（不参与精确档）。

use std::fs;

/// sha256 前 16 hex（与 `content_fingerprint` 同算法；双端指纹同输入钉同值
/// 由 1684 golden 咬——此处就地实现供夹具构造，不 import 生产函数=期望值
/// 与被测面无共享代码路径）。
fn sha256_prefix16(input: &str) -> String {
    use sha2::Digest;
    format!("{:x}", sha2::Sha256::digest(input.as_bytes()))[..16].to_string()
}

fn write_book(root: &std::path::Path, fingerprint: &str) {
    fs::create_dir_all(root.join("chapters")).unwrap();
    fs::create_dir_all(root.join("story").join("state")).unwrap();
    fs::write(
        root.join("chapters").join("0002_云涌.md"),
        "# 第2章 云涌\n\n少年握紧了拳。",
    )
    .unwrap();
    fs::write(
        root.join("story").join("entity_roster.md"),
        "# 实体名册（Entity Roster）\n\n## entity-1\n- name: 少年\n- aliases:\n- kind: character\n- registeredAt: 1\n\n## entity-2\n- name: 少女\n- aliases:\n- kind: character\n- registeredAt: 2\n",
    )
    .unwrap();
    // md 源五件补齐：Rust load_runtime_state_snapshot 先 bootstrap——四件
    // state 与 durable 进度不一致时走慢路径从 md 重算 manifest 写回（788/790
    // 既有语义）。md 缺失会让 lastAppliedChapter 回落 0 → 校验红。md 行与
    // 手写 state 四件同源（同章同记录），bootstrap 幂等保留。
    fs::write(
        root.join("story").join("current_state.md"),
        "# 当前状态\n\n> 当前章节: 2\n\n| 主体 | 关系 / 属性 | 当前事实 | 生效章节 | 失效章节 | 来源章节 |\n| --- | --- | --- | --- | --- | --- |\n| 少年 | 持有 | 玉佩 | 1 |  | 2 |\n",
    )
    .unwrap();
    fs::write(
        root.join("story").join("pending_hooks.md"),
        "# 伏笔\n\n| hook_id | start_chapter | type | status | last_advanced | expected_payoff | notes |\n| --- | --- | --- | --- | --- | --- | --- |\n| hook-stale | 2 | promise | open | 2 | 玉佩来历 | 祖传玉佩 |\n",
    )
    .unwrap();
    fs::write(
        root.join("story").join("chapter_summaries.md"),
        "# 章节摘要\n\n| 2 | 云涌 | 少年 | 握紧了拳 |  |  | 平静 | 常规 |  |  |\n",
    )
    .unwrap();
    fs::write(
        root.join("story").join("info_gaps.md"),
        "# 信息差账本（Info Gaps）\n",
    )
    .unwrap();
    fs::write(
        root.join("story").join("state").join("manifest.json"),
        // manifest/current 双 0：Rust 读取面 bootstrap 的快路径要求 manifest
        // lastApplied == 章文件连续前缀（夹具只有章 2 → 前缀 0），慢路径重算
        // 会把 manifest 压回 0 → current.chapter 超前校验红（788/790 既有语
        // 义；TS 腿四件齐直接读不重算）。双 0 让快慢路径都收敛到 Ok，
        // facts.sourceChapter=2 的精确档参与不受影响。
        r#"{"schemaVersion":2,"language":"zh","lastAppliedChapter":0,"projectionVersion":1,"migrationWarnings":[]}"#,
    )
    .unwrap();
    fs::write(
        root.join("story").join("state").join("current_state.json"),
        format!(
            r#"{{"chapter":0,"facts":[{{"subject":"少年","predicate":"持有","object":"玉佩","validFromChapter":1,"validUntilChapter":null,"sourceChapter":2,"sourceFingerprint":"{fingerprint}"}}]}}"#
        ),
    )
    .unwrap();
    fs::write(
        root.join("story").join("state").join("hooks.json"),
        r#"{"hooks":[{"hookId":"hook-stale","startChapter":2,"type":"promise","status":"open","lastAdvancedChapter":2,"expectedPayoff":"玉佩来历","notes":""}]}"#,
    )
    .unwrap();
    fs::write(
        root.join("story").join("state").join("chapter_summaries.json"),
        r#"{"rows":[{"chapter":2,"title":"云涌","characters":"少年","events":"握紧了拳","stateChanges":"","hookActivity":"","mood":"","chapterType":""}]}"#,
    )
    .unwrap();
}

#[tokio::test]
async fn stale_only_preview_is_not_swallowed() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path().to_path_buf();
    write_book(&root, "aaaaaaaaaaaaaaaa");
    let result = inkos_engine::interaction::edit_controller::compute_chapter_impact_preview(
        &root,
        2,
        "# 第2章 云涌\n\n少年握紧了拳。",
        "# 第2章 云涌\n\n少年攥紧了拳。",
        &[],
    )
    .await
    .expect("纯润色有过期派生物时 result 非 None（组装面不吞 stale）");
    assert!(!result.high_impact);
    assert!(result.entries.is_empty());
    assert!(
        result.entity_delta.added.is_empty() && result.entity_delta.removed.is_empty(),
        "差集空"
    );
    assert_eq!(result.stale_derivatives.len(), 1);
    assert_eq!(result.stale_derivatives[0].identity, "少年 持有 玉佩");
    assert_eq!(result.stale_derivatives[0].source_chapter, 2);
}

#[tokio::test]
async fn matching_fingerprint_stays_null() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path().to_path_buf();
    // 新稿真实指纹 → 已重结算不参与，维持零条目放行（result=None）。
    let fingerprint = sha256_prefix16("# 第2章 云涌\n\n少年攥紧了拳。");
    write_book(&root, &fingerprint);
    let result = inkos_engine::interaction::edit_controller::compute_chapter_impact_preview(
        &root,
        2,
        "# 第2章 云涌\n\n少年握紧了拳。",
        "# 第2章 云涌\n\n少年攥紧了拳。",
        &[],
    )
    .await;
    assert!(result.is_none(), "指纹相同时零过期派生物（result=None）");
}

#[tokio::test]
async fn delta_path_still_reports_high_impact() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path().to_path_buf();
    write_book(&root, "aaaaaaaaaaaaaaaa");
    let result = inkos_engine::interaction::edit_controller::compute_chapter_impact_preview(
        &root,
        2,
        "# 第2章 云涌\n\n少年握紧了拳。",
        "# 第2章 云涌\n\n少女握紧了拳。",
        &[],
    )
    .await
    .expect("差集非空时 result 非 None");
    assert!(result.high_impact);
    assert_eq!(result.entity_delta.added, vec!["少女".to_string()]);
    assert_eq!(result.entity_delta.removed, vec!["少年".to_string()]);
    // 来源章=被改章的过期事实照常随高影响结果携带。
    assert_eq!(result.stale_derivatives.len(), 1);
    assert_eq!(result.stale_derivatives[0].identity, "少年 持有 玉佩");
}
