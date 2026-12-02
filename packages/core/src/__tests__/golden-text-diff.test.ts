//! R53/1657 号：章版本比较 diff 纯函数 golden 锚面（TS 生产向量）——
//! 同文/中行改/尾加/头删/旧空/双空/块重写/CRLF 行内容。Rust 侧 =
//! engine-rs/tests/golden_text_diff_diff.rs 同文件差分。
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  applyDiffHunkDecisions,
  buildDiffHunks,
  buildSentenceDiffHunks,
  detectTouchedFrozenTerms,
  diffChapterText,
  diffSummary,
  splitChineseSentences,
  type DiffBlock,
  type TextDiffLine,
} from "../utils/text-diff.js";

const here = dirname(fileURLToPath(import.meta.url));
const fixture = JSON.parse(
  readFileSync(resolve(here, "golden/text-diff-vectors.json"), "utf-8"),
) as {
  vectors: Array<{ name: string; oldText: string; newText: string; expected: TextDiffLine[] }>;
  summarySample: { kept: number; removed: number; added: number };
};

describe("diffChapterText golden（R53/1657 号）", () => {
  it.each(fixture.vectors.map((v) => [v.name, v] as const))("%s", (_name, vector) => {
    expect([...diffChapterText(vector.oldText, vector.newText)]).toEqual(vector.expected);
  });

  it("diffSummary 汇总", () => {
    expect(fixture.summarySample).toEqual({ kept: 2, removed: 1, added: 1 });
    expect(diffSummary(diffChapterText("a\nb\n", "a\nc\n"))).toEqual({ kept: 2, removed: 1, added: 1 });
  });

  it("golden 非空防空转", () => {
    expect(fixture.vectors.length).toBeGreaterThanOrEqual(8);
  });
});

// ── R83（1751 号）：修订逐块采纳 + 中文句读切块 + 冻结词保护 ───────────

const hunkFixture = JSON.parse(
  readFileSync(resolve(here, "golden/text-diff-hunks-vectors.json"), "utf-8"),
) as {
  vectors: Array<{
    name: string;
    mode: "line" | "sentence";
    oldText: string;
    newText: string;
    expectedBlocks: DiffBlock[];
    decisions: Record<string, "accept" | "reject">;
    merged: string;
    frozenTerms: string[];
    touchedFrozenTerms: string[];
  }>;
};

describe("修订逐块采纳 golden（R83/1751 号）", () => {
  it("块划分与决策合并双端逐格锁定", () => {
    expect(hunkFixture.vectors.length).toBeGreaterThanOrEqual(5);
    for (const vector of hunkFixture.vectors) {
      const blocks =
        vector.mode === "line"
          ? buildDiffHunks(vector.oldText, vector.newText)
          : buildSentenceDiffHunks(vector.oldText, vector.newText);
      expect(blocks, `块划分漂移: ${vector.name}`).toEqual(vector.expectedBlocks);
      const merged = applyDiffHunkDecisions(
        blocks,
        Object.fromEntries(
          Object.entries(vector.decisions).map(([id, d]) => [Number(id), d]),
        ),
        vector.mode,
      );
      expect(merged, `合并漂移: ${vector.name}`).toBe(vector.merged);
      const touched = detectTouchedFrozenTerms(
        vector.expectedBlocks.flatMap((b) => (b.kind === "change" ? b.removed : [])).join(vector.mode === "line" ? "\n" : ""),
        vector.expectedBlocks.flatMap((b) => (b.kind === "change" ? b.added : [])).join(vector.mode === "line" ? "\n" : ""),
        vector.frozenTerms,
      );
      expect(touched, `冻结词告警漂移: ${vector.name}`).toEqual(vector.touchedFrozenTerms);
    }
  });

  it("数学不变量：全 accept ≡ newText，全 reject ≡ oldText；splitChineseSentences 无损", () => {
    for (const vector of hunkFixture.vectors) {
      const blocks =
        vector.mode === "line"
          ? buildDiffHunks(vector.oldText, vector.newText)
          : buildSentenceDiffHunks(vector.oldText, vector.newText);
      const allAccept = applyDiffHunkDecisions(blocks, {}, vector.mode);
      const allReject = applyDiffHunkDecisions(
        blocks,
        Object.fromEntries(blocks.flatMap((b) => (b.kind === "change" ? [[b.id, "reject" as const]] : []))),
        vector.mode,
      );
      expect(allAccept, `全采不变量: ${vector.name}`).toBe(vector.newText);
      expect(allReject, `全拒不变量: ${vector.name}`).toBe(vector.oldText);
    }
    const sample = "甲说“你好。”她走了！真的吗？";
    expect(splitChineseSentences(sample).join("")).toBe(sample);
    expect(splitChineseSentences("")).toEqual([]);

    // 增补平面 emoji 代理对不被切碎 + 全相同长文本公共前缀零 DP 快路径不变量
    const emojiSample = "她说“出发😀。”火箭升空🚀！";
    expect(splitChineseSentences(emojiSample)).toEqual(["她说“出发😀。”", "火箭升空🚀！"]);
    expect(splitChineseSentences(emojiSample).join("")).toBe(emojiSample);
    const sameLines = Array.from({ length: 500 }, (_, idx) => `第${idx + 1}行正文`).join("\n");
    const sameBlocks = buildDiffHunks(sameLines, sameLines);
    expect(sameBlocks).toHaveLength(1);
    expect(sameBlocks[0]?.kind).toBe("equal");
  });
});
