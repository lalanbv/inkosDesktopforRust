/**
 * R53/1657 号：章版本比较 LCS 行级 diff 纯函数（Rust 镜像 =
 * engine-rs/src/utils/text_diff.rs，golden text-diff-vectors.json 锁定）。
 *
 * 算法与 studio `series-backfill-diff.ts` 的 `diffLines` 同构（186 号
 * LCS DP 形态——O(n·m) 行数 ≤ 数千可接受）；抽出 core 单源供章历史比较
 * 面消费（series-backfill 未来可切本源，备案不强制）。行切分 = `\n` split
 * （保留 `\r`？——章正文正典 LF，CR 视作行内容一部分）。
 */

export interface TextDiffLine {
  readonly kind: "kept" | "removed" | "added";
  readonly text: string;
}

/** R83（1751 号）：逐块采纳块类型（静态块 / 可独立采纳或拒绝的变更块）。 */
export type DiffBlock =
  | { readonly kind: "equal"; readonly units: ReadonlyArray<string> }
  | {
      readonly kind: "change";
      readonly id: number;
      readonly removed: ReadonlyArray<string>;
      readonly added: ReadonlyArray<string>;
    };

export type HunkDecision = "accept" | "reject";

/**
 * LCS DP 单元格上限（16_000_000 × 4B = 64 MiB）：超长文档退化为整段单块替换，
 * 防 O(n·m) OOM；仍严格满足全 accept ≡ newText、全 reject ≡ oldText 不变量
 * （与 Rust `DIFF_DP_CELL_LIMIT` 同值同构）。
 */
const DIFF_DP_CELL_LIMIT = 16_000_000;

function diffSequences(
  oldUnits: ReadonlyArray<string>,
  newUnits: ReadonlyArray<string>,
): TextDiffLine[] {
  const n = oldUnits.length;
  const m = newUnits.length;
  // 公共前缀直通：回溯首判条件即为 `oldUnits[i] === newUnits[j]`，剥离公共前缀
  // 与全量 DP 逐项同序等价；完全相同文本走 0 DP 分配快路径。
  let prefix = 0;
  while (prefix < n && prefix < m && oldUnits[prefix] === newUnits[prefix]) {
    prefix += 1;
  }
  const out: TextDiffLine[] = [];
  for (let k = 0; k < prefix; k += 1) {
    out.push({ kind: "kept", text: oldUnits[k]! });
  }
  const remN = n - prefix;
  const remM = m - prefix;
  if (remN === 0) {
    for (let j = prefix; j < m; j += 1) {
      out.push({ kind: "added", text: newUnits[j]! });
    }
    return out;
  }
  if (remM === 0) {
    for (let i = prefix; i < n; i += 1) {
      out.push({ kind: "removed", text: oldUnits[i]! });
    }
    return out;
  }
  const cols = remM + 1;
  if ((remN + 1) * cols > DIFF_DP_CELL_LIMIT) {
    for (let i = prefix; i < n; i += 1) {
      out.push({ kind: "removed", text: oldUnits[i]! });
    }
    for (let j = prefix; j < m; j += 1) {
      out.push({ kind: "added", text: newUnits[j]! });
    }
    return out;
  }
  // 单块扁平 Uint32Array（1 次连续内存分配替代 remN+1 次数组分配，优化缓存局部性）。
  const dp = new Uint32Array((remN + 1) * cols);
  for (let i = remN - 1; i >= 0; i -= 1) {
    const oldVal = oldUnits[prefix + i];
    const rowOff = i * cols;
    const nextRowOff = rowOff + cols;
    for (let j = remM - 1; j >= 0; j -= 1) {
      dp[rowOff + j] =
        oldVal === newUnits[prefix + j]
          ? dp[nextRowOff + j + 1]! + 1
          : Math.max(dp[nextRowOff + j]!, dp[rowOff + j + 1]!);
    }
  }
  let i = 0;
  let j = 0;
  while (i < remN && j < remM) {
    if (oldUnits[prefix + i] === newUnits[prefix + j]) {
      out.push({ kind: "kept", text: oldUnits[prefix + i]! });
      i += 1;
      j += 1;
    } else if (dp[(i + 1) * cols + j]! >= dp[i * cols + j + 1]!) {
      out.push({ kind: "removed", text: oldUnits[prefix + i]! });
      i += 1;
    } else {
      out.push({ kind: "added", text: newUnits[prefix + j]! });
      j += 1;
    }
  }
  while (i < remN) {
    out.push({ kind: "removed", text: oldUnits[prefix + i]! });
    i += 1;
  }
  while (j < remM) {
    out.push({ kind: "added", text: newUnits[prefix + j]! });
    j += 1;
  }
  return out;
}

/** LCS 行级 diff：旧独有=removed（红）、新独有=added（绿）、共有=kept。 */
export function diffChapterText(oldText: string, newText: string): ReadonlyArray<TextDiffLine> {
  return diffSequences(oldText.split("\n"), newText.split("\n"));
}

/** diff 汇总（UI 引导与测试断言用）。 */
export function diffSummary(lines: ReadonlyArray<TextDiffLine>): {
  readonly kept: number;
  readonly removed: number;
  readonly added: number;
} {
  let kept = 0;
  let removed = 0;
  let added = 0;
  for (const line of lines) {
    if (line.kind === "kept") kept += 1;
    else if (line.kind === "removed") removed += 1;
    else added += 1;
  }
  return { kept, removed, added };
}

function groupDiffToBlocks(lines: ReadonlyArray<TextDiffLine>): DiffBlock[] {
  const blocks: DiffBlock[] = [];
  let nextId = 0;
  let i = 0;
  while (i < lines.length) {
    if (lines[i]!.kind === "kept") {
      const units: string[] = [];
      while (i < lines.length && lines[i]!.kind === "kept") {
        units.push(lines[i]!.text);
        i += 1;
      }
      blocks.push({ kind: "equal", units });
    } else {
      const removed: string[] = [];
      const added: string[] = [];
      while (i < lines.length && lines[i]!.kind !== "kept") {
        if (lines[i]!.kind === "removed") removed.push(lines[i]!.text);
        else added.push(lines[i]!.text);
        i += 1;
      }
      blocks.push({ kind: "change", id: nextId++, removed, added });
    }
  }
  return blocks;
}

/** R83（1751 号）：按行级 diff 聚合成可逐块采纳/拒绝的变更块序列（与 Rust 同构）。 */
export function buildDiffHunks(oldText: string, newText: string): ReadonlyArray<DiffBlock> {
  return groupDiffToBlocks(diffChapterText(oldText, newText));
}

const SENTENCE_TERMINATORS = new Set(["。", "！", "？", "；", "!", "?", "\n"]);
const CLOSING_PUNCT = new Set(["”", "’", "」", "』", "）", "》", '"', ")"]);

/**
 * R83（1751 号）：中文句读无损切分（`splitChineseSentences(s).join("") === s`）。
 * 句末标点（。！？；!?\n）后紧邻的闭引号/闭括号归属当前句，避免对话右引号孤立到下句。
 * 索引扫描直切 `text.slice`（所有终结符与闭标点均在 BMP，零中间字符数组 GC 分配）。
 */
export function splitChineseSentences(text: string): ReadonlyArray<string> {
  if (text.length === 0) return [];
  const out: string[] = [];
  let start = 0;
  let i = 0;
  const len = text.length;
  while (i < len) {
    const ch = text[i]!;
    if (SENTENCE_TERMINATORS.has(ch)) {
      i += 1;
      if (ch !== "\n") {
        while (i < len && CLOSING_PUNCT.has(text[i]!)) {
          i += 1;
        }
      }
      out.push(text.slice(start, i));
      start = i;
    } else {
      i += 1;
    }
  }
  if (start < len) {
    out.push(text.slice(start));
  }
  return out;
}

/** R83（1751 号）：按中文句读切分并聚合成句级逐块采纳序列（单段多句精准采纳）。 */
export function buildSentenceDiffHunks(
  oldText: string,
  newText: string,
): ReadonlyArray<DiffBlock> {
  return groupDiffToBlocks(
    diffSequences(splitChineseSentences(oldText), splitChineseSentences(newText)),
  );
}

/**
 * 按逐块决策（accept 取新 / reject 保留旧；缺省按 accept）合并成最终文本。
 * `mode`: `"line"` 用 `"\n"` 连接，`"sentence"` 直接无缝拼接。
 * 数学不变量：全 accept ≡ newText，全 reject ≡ oldText。
 */
export function applyDiffHunkDecisions(
  blocks: ReadonlyArray<DiffBlock>,
  decisions: Readonly<Record<number, HunkDecision>>,
  mode: "line" | "sentence" = "line",
): string {
  const units: string[] = [];
  for (const block of blocks) {
    if (block.kind === "equal") {
      for (const unit of block.units) units.push(unit);
    } else {
      const decision = decisions[block.id] ?? "accept";
      const chosen = decision === "accept" ? block.added : block.removed;
      for (const unit of chosen) units.push(unit);
    }
  }
  return mode === "line" ? units.join("\n") : units.join("");
}

function countNonOverlapping(haystack: string, needle: string): number {
  if (needle.length === 0) return 0;
  let count = 0;
  let pos = 0;
  while (pos <= haystack.length - needle.length) {
    const idx = haystack.indexOf(needle, pos);
    if (idx === -1) break;
    count += 1;
    pos = idx + needle.length;
  }
  return count;
}

/**
 * R83（1751 号）：检测某变更块是否增删了设定专名/冻结词（次数变化即告警，按输入序去重）。
 */
export function detectTouchedFrozenTerms(
  removedText: string,
  addedText: string,
  frozenTerms: ReadonlyArray<string>,
): ReadonlyArray<string> {
  const seen = new Set<string>();
  const touched: string[] = [];
  for (const raw of frozenTerms) {
    const term = raw.trim();
    if (!term || seen.has(term)) continue;
    seen.add(term);
    if (countNonOverlapping(removedText, term) !== countNonOverlapping(addedText, term)) {
      touched.push(term);
    }
  }
  return touched;
}
