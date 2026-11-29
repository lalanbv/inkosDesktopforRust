//! R91（1729 号）：编辑会话耐久性——草稿恢复判定纯函数（与 TS
//! `packages/core/src/state/editor-draft.ts` 逐值同构，共享 golden
//! `packages/core/src/__tests__/golden/editor-draft-vectors.json`）。
//!
//! 哈希算法复用双端既有 `content_fingerprint`（UTF-8 sha256 前 16 hex）。

/// 打开章时的草稿恢复三态判定：`offer`（章未外部改动且草稿有未保存内容）/
/// `offer-stale`（章被外部改动且草稿 ≠ 当前内容）/ `none`（无草稿/草稿等于
/// 当前内容）。
pub fn should_offer_draft(
    current_hash: &str,
    base_hash: &str,
    draft_hash: Option<&str>,
) -> &'static str {
    let Some(draft_hash) = draft_hash else {
        return "none";
    };
    if draft_hash == current_hash {
        return "none";
    }
    if current_hash == base_hash {
        return "offer";
    }
    "offer-stale"
}

/// IndexedDB 键（同一章只留一份草稿；TS `draftStorageKey` 同形）。
pub fn draft_storage_key(book_id: &str, chapter_number: u32) -> String {
    format!("{book_id}::{chapter_number}")
}

// ── R91 基线指纹（双端同构）─────────────────────────────────
// FNV-1a 64（UTF-8 字节序；与 TS editorBaselineHash 逐值同构——消费方
// ChapterReader 是浏览器组件，node:crypto 链不可达，故不用 sha256；
// server/前端双侧基线校验都用本算法，单源即双端一致）。

const FNV_OFFSET: u64 = 0xcbf29ce484222325;
const FNV_PRIME: u64 = 0x100000001b3;

/// 编辑基线指纹：正文 UTF-8 的 FNV-1a 64 hex（16 字符）。
pub fn editor_baseline_hash(content: &str) -> String {
    let mut hash = FNV_OFFSET;
    for byte in content.bytes() {
        hash ^= u64::from(byte);
        hash = hash.wrapping_mul(FNV_PRIME);
    }
    format!("{hash:016x}")
}
