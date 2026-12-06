//! R115/1794 号：章索引四键回写保真——「Node 腿写的行读进再写回，键值逐字
//! 不变」的读取路径断言（1788 深化四 §2 处置 3）。共享 golden
//! `chapter-index-key-fidelity.json` 双端同读（TS 镜像
//! `chapter-index-key-fidelity.test.ts`），样本值取自生产写入点字面
//! （manual-edit-review / upstream-revision / STATE_PROJECTION_SOURCE_CHANGED）。
//!
//! 必红变异咬合面：给 ChapterMeta 任一新键挂 `#[serde(skip)]`，本组用例红
//! （skip ⇒ 键不解析不写回 = 丢键复现）。`statuslessRow` 额外钉住 serde
//! default：无 status 行解析成功（缺省=重建行同款 ready-for-review），不走
//! 解析失败→重建路径（重建会丢全部额外键）。

use inkos_engine::state::manager::StateManager;

const GOLDEN: &str =
    include_str!("../../packages/core/src/__tests__/golden/chapter-index-key-fidelity.json");

fn golden() -> serde_json::Value {
    serde_json::from_str(GOLDEN).expect("golden 可解析")
}

async fn roundtrip(root: &std::path::Path, rows: serde_json::Value) -> Vec<serde_json::Value> {
    let state = StateManager::new(root.to_path_buf());
    let book = root.join("books").join("b1");
    std::fs::create_dir_all(book.join("chapters")).unwrap();
    std::fs::write(
        book.join("chapters").join("index.json"),
        serde_json::to_string_pretty(&rows).unwrap(),
    )
    .unwrap();
    let loaded = state.load_chapter_index("b1").await.expect("加载");
    state.save_chapter_index("b1", &loaded).await.expect("保存");
    let raw = std::fs::read_to_string(book.join("chapters").join("index.json")).unwrap();
    serde_json::from_str::<Vec<serde_json::Value>>(&raw).expect("写回文件可解析")
}

/// Node 写的行（四键在场、无 status）→ 读进 → 写回 → 四键逐字保留；
/// status 缺省取重建行同款 ready-for-review（解析成功，不走重建路径）。
#[tokio::test]
async fn node_written_row_survives_load_save_roundtrip() {
    let dir = tempfile::tempdir().unwrap();
    let node_row = golden()["nodeWrittenRow"].clone();
    let back = roundtrip(dir.path(), serde_json::json!([node_row.clone()])).await;
    assert_eq!(back.len(), 1, "行数不变（解析失败→重建会给出别的行集）");
    let row = &back[0];
    assert_eq!(
        row.get("observations"),
        node_row.get("observations"),
        "observations 丢失/变形——Rust ChapterMeta.observations 未保真"
    );
    assert_eq!(
        row.get("provenance"),
        node_row.get("provenance"),
        "provenance 丢失"
    );
    assert_eq!(
        row.get("pendingStateProjection"),
        node_row.get("pendingStateProjection"),
        "pendingStateProjection 丢失/变形"
    );
    assert_eq!(
        row.get("lengthSpec"),
        node_row.get("lengthSpec"),
        "lengthSpec 丢失/变形"
    );
    assert_eq!(
        row.get("status"),
        Some(&serde_json::json!("ready-for-review")),
        "无 status 行的缺省应=重建行同款 ready-for-review"
    );
    // 解析成功 ⇒ 没走重建路径的旁证：重建需要章文件在场才会给出非空行，
    // 这里没有章文件，若走了重建行集会是空 → 由上面的 len 断言咬住。
}

/// Rust 独有键写回原样保留；裸行（无额外键）回写不得新增空键；
/// statusless 行同样全键保真。
#[tokio::test]
async fn rust_rows_and_bare_rows_keep_their_keysets() {
    let g = golden();

    let dir = tempfile::tempdir().unwrap();
    let back = roundtrip(
        dir.path(),
        serde_json::json!([g["rustWrittenRow"].clone(), g["plainRow"].clone()]),
    )
    .await;
    assert_eq!(
        back[0].get("reviewNote"),
        g["rustWrittenRow"].get("reviewNote")
    );
    assert_eq!(
        back[0].get("detectionScore"),
        g["rustWrittenRow"].get("detectionScore")
    );
    assert_eq!(
        back[0].get("detectionProvider"),
        g["rustWrittenRow"].get("detectionProvider")
    );
    assert_eq!(
        back[0].get("detectedAt"),
        g["rustWrittenRow"].get("detectedAt")
    );
    for key in [
        "observations",
        "provenance",
        "pendingStateProjection",
        "lengthSpec",
    ] {
        assert!(
            back[1].get(key).is_none(),
            "裸行回写不得新增 {key} 键（缺省不落键契约）"
        );
    }

    let dir = tempfile::tempdir().unwrap();
    let back = roundtrip(dir.path(), serde_json::json!([g["statuslessRow"].clone()])).await;
    assert_eq!(
        back[0].get("status"),
        Some(&serde_json::json!("ready-for-review"))
    );
}
