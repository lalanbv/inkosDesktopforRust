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

function diffSequences(
  oldUnits: ReadonlyArray<string>,
  newUnits: ReadonlyArray<string>,
): TextDiffLine[] {
  const n = oldUnits.length;
  const m = newUnits.length;
  // DP 表（Uint32Array 行级复用——数千单元 O(n·m) 内存量级可控）。
  const dp: Uint32Array[] = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1));
  for (let i = n - 1; i >= 0; i -= 1) {
    for (let j = m - 1; j >= 0; j -= 1) {
      dp[i][j] =
        oldUnits[i] === newUnits[j]
          ? dp[i + 1][j + 1] + 1
          : Math.max(dp[i + 1][j], dp[i][j + 1]);
    }
  }
  const out: TextDiffLine[] = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (oldUnits[i] === newUnits[j]) {
      out.push({ kind: "kept", text: oldUnits[i] });
      i += 1;
      j += 1;
    } else if (dp[i + 1][j] >= dp[i][j + 1]) {
      out.push({ kind: "removed", text: oldUnits[i] });
      i += 1;
    } else {
      out.push({ kind: "added", text: newUnits[j] });
      j += 1;
    }
  }
  while (i < n) {
    out.push({ kind: "removed", text: oldUnits[i] });
    i += 1;
  }
  while (j < m) {
    out.push({ kind: "added", text: newUnits[j] });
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
 */
export function splitChineseSentences(text: string): ReadonlyArray<string> {
  if (text.length === 0) return [];
  const chars = Array.from(text);
  const out: string[] = [];
  let start = 0;
  let i = 0;
  while (i < chars.length) {
    const ch = chars[i]!;
    if (SENTENCE_TERMINATORS.has(ch)) {
      i += 1;
      if (ch !== "\n") {
        while (i < chars.length && CLOSING_PUNCT.has(chars[i]!)) {
          i += 1;
        }
      }
      out.push(chars.slice(start, i).join(""));
      start = i;
    } else {
      i += 1;
    }
  }
  if (start < chars.length) {
    out.push(chars.slice(start).join(""));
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
