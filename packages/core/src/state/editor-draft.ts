/**
 * R91（1729 号）：编辑会话耐久性——草稿判定纯函数与记录形态。
 *
 * 与 engine-rs/src/utils/editor_draft.rs 逐字符同构，共享 golden
 * `__tests__/golden/editor-draft-vectors.json` 双端锁死。
 *
 * - `shouldOfferDraft(currentHash, baseHash, draftHash)`：打开章时的草稿恢复
 *   三态判定（v14 §3.2 恢复入口语义）——
 *   `offer`：章内容未被外部改动（current==base）且草稿与基线不同（确有未保存
 *   内容）→ 提示恢复；
 *   `offer-stale`：章已被外部改动（current≠base）且草稿 ≠ 当前内容 → 提示
 *   「草稿基于旧版本」，恢复前先比较；
 *   `none`：无草稿 / 草稿就是当前内容（已保存过或无实质修改）/ 草稿恰等于
 *   外部新内容（别人改完和我写的一样）→ 不提示。
 * - 哈希算法复用双端既有 `contentFingerprint`（UTF-8 sha256 前 16 hex，本
 *   模块不另造 hash）。
 * - `EditorDraft`：草稿落盘记录（IndexedDB 值形态；`baseHash` 为打开章时的
 *   内容指纹，`savedAt` 为最后一次节流写盘时刻毫秒）。
 */

export interface EditorDraft {
  readonly bookId: string;
  readonly chapterNumber: number;
  readonly baseHash: string;
  readonly draftContent: string;
  readonly savedAt: number;
}

export type DraftOfferDecision = "offer" | "offer-stale" | "none";

export function shouldOfferDraft(
  currentHash: string,
  baseHash: string,
  draftHash: string | null,
): DraftOfferDecision {
  if (draftHash === null) return "none";
  if (draftHash === currentHash) return "none";
  if (currentHash === baseHash) return "offer";
  return "offer-stale";
}

/** IndexedDB 键（同一章只留一份草稿）。 */
export function draftStorageKey(bookId: string, chapterNumber: number): string {
  return `${bookId}::${chapterNumber}`;
}

// ── R91 基线指纹（浏览器安全）─────────────────────────────────
// FNV-1a 64（UTF-8 字节序；与仓内 asset-library/quality-trend/
// rule-experience-engine 三处 fnv1aHex16 先例同形）。不用 sha256：
// 消费方 ChapterReader 是浏览器组件，node:crypto 链不可达；基线校验
// 双端（server/前端）都用本函数，算法单源即双端一致。

const FNV_OFFSET = 0xcbf29ce484222325n;
const FNV_PRIME = 0x100000001b3n;
const FNV_MASK = 0xffffffffffffffffn;

/** 编辑基线指纹：正文 UTF-8 的 FNV-1a 64 hex（16 字符；浏览器安全纯函数）。 */
export function editorBaselineHash(content: string): string {
  const bytes = new TextEncoder().encode(content);
  let hash = FNV_OFFSET;
  for (const byte of bytes) {
    hash ^= BigInt(byte);
    hash = (hash * FNV_PRIME) & FNV_MASK;
  }
  return hash.toString(16).padStart(16, "0");
}
