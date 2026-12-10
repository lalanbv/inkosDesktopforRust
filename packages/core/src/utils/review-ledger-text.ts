/**
 * 处置账本键面纯文本函数（R121 批一/1830 号）。
 *
 * 独立模块=浏览器侧子路径导出（`@actalk/inkos-core/utils/review-ledger-text`）
 * 的零 `node:*` 依赖约束——review-ledger.ts 的边车路径函数要 `node:path`，键面
 * 纯函数拆在这里，由 review-ledger.ts re-export 保持单源。Rust 镜像
 * `engine-rs/src/utils/review_ledger.rs` 同名函数同语义（共享 golden 对拍）。
 */

/** 发现项类别缺省类（TS Observation.category 可选；宁可少吞不臆测归类）。 */
export const UNCATEGORIZED_FINDING_CATEGORY = "uncategorized";

/**
 * 规范化发现项文本：trim + 连续空白折叠为单空格。空白集与 JS `\s` 对齐（含
 * 全角空格 U+3000 与 BOM；Rust 对偶手写同集谓词——`char::is_whitespace` 不含
 * U+FEFF，需补齐）。
 */
export function normalizeFindingText(text: string): string {
  return text.trim().replace(/\s+/g, " ");
}

/** 发现项键三元：类别＋锚位置＋规范化文本（以锚位置为主）。 */
export interface FindingLedgerKey {
  readonly chapter: number;
  readonly category: string;
  readonly normalizedText: string;
}

/** 类别空白串归 uncategorized（保守，宁可少吞）。 */
export function findingLedgerKey(input: {
  readonly chapter: number;
  readonly category?: string;
  readonly text: string;
}): FindingLedgerKey {
  const category = input.category === undefined ? "" : input.category;
  const trimmedCategory = normalizeFindingText(category);
  return {
    chapter: input.chapter,
    category: trimmedCategory.length > 0 ? trimmedCategory : UNCATEGORIZED_FINDING_CATEGORY,
    normalizedText: normalizeFindingText(input.text),
  };
}
