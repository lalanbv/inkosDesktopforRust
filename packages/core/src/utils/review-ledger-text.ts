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

// ── R121 批二/1841 号：证据锚规范化（纯文本定位面）──

/** 证据锚偏移编码（固定 UTF-16 码元；Rust 镜像在 encode_utf16 同域计算）。 */
export const EVIDENCE_ANCHOR_ENCODING = "utf-16";
/** 锚版本（批二首版=1；重锚/位移升级语义照 R103 批注锚，后续轮扩展）。 */
export const EVIDENCE_ANCHOR_VERSION = 1;

/** 锚定位形态（段落号+起止偏移；quoteHash/编码/版本由 review-ledger.ts 包装补齐）。 */
export interface EvidenceAnchorShape {
  /** 1-based 段落号：全文中「完全位于 start 之前」的空白行分段符（\n{2,}）计数+1。 */
  readonly paragraph: number;
  /** UTF-16 码元偏移（含）。 */
  readonly start: number;
  /** UTF-16 码元偏移（排他）。 */
  readonly end: number;
}

/**
 * 证据锚定位（纯文本，浏览器安全；找不到→null，宁可无锚不臆测）。
 *
 * 命中判定照 R103 批注锚 exact 档同款：有 hint（创建时的位置线索）取距 hint
 * 最近的命中（并列取更早），无 hint 取首个命中。段号分段符=连续换行 ≥2
 * （`\n{2,}`，非重叠贪婪匹配），match 完全位于命中之前（match 末下标 ≤ start）
 * 才计数——JS 正则语义，Rust 镜像按 UTF-16 码元数组扫描同判据，共享 golden
 * `anchor` 组逐项对拍（含中英混排与星形字符的码元鉴别力向量）。
 */
export function resolveEvidenceAnchorShape(content: string, quote: string, hintStart?: number): EvidenceAnchorShape | null {
  if (quote.length === 0 || quote.length > content.length) return null;
  let hit = -1;
  if (typeof hintStart === "number" && Number.isInteger(hintStart) && hintStart >= 0) {
    let best = -1;
    let bestDistance = Number.POSITIVE_INFINITY;
    let cursor = content.indexOf(quote);
    while (cursor !== -1) {
      const distance = Math.abs(cursor - hintStart);
      if (distance < bestDistance) {
        bestDistance = distance;
        best = cursor;
      }
      cursor = content.indexOf(quote, cursor + 1);
    }
    hit = best;
  } else {
    hit = content.indexOf(quote);
  }
  if (hit < 0) return null;
  const end = hit + quote.length;
  // 分段符扫描用 matchAll（源码不出现 .exec( ——Mimosa 命令注入误判触发面，
  // 1833 备案三触发面之一；语义与非重叠贪婪 `\n{2,}` 全量匹配一致）。
  let paragraph = 1;
  for (const match of content.matchAll(/\n{2,}/g)) {
    if (match.index + match[0].length <= hit) paragraph += 1;
    else break;
  }
  return { paragraph, start: hit, end };
}
