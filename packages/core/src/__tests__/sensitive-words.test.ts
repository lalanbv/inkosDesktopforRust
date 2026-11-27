import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { analyzeSensitiveWords } from "../agents/sensitive-words.js";

/**
 * R64 批二：敏感词分析共享 golden（两腿同读）。
 *
 * Rust 差分：`engine-rs/tests/golden_sensitive_words_diff.rs`
 * （以同一矢量文件驱动 `analyze_sensitive_words`）——本文件驱动
 * 复活的 `analyzeSensitiveWords`（1.x 原版 df931004，上游 2.0
 * b399a8d3 退役；Rust 是其逐字移植）。issues 期望值为完整序列化
 * 形态（含 repairScope:null），found 逐字段一致。
 */

const here = dirname(fileURLToPath(import.meta.url));

interface GoldenVector {
  readonly name: string;
  readonly language: "zh" | "en";
  readonly content: string;
  readonly customWords?: ReadonlyArray<string>;
  readonly expectedIssues: ReadonlyArray<unknown>;
  readonly expectedFound: ReadonlyArray<unknown>;
}

interface GoldenFile {
  readonly vectors: ReadonlyArray<GoldenVector>;
}

const golden: GoldenFile = JSON.parse(
  await readFile(join(here, "golden", "sensitive-words-vectors.json"), "utf-8"),
);

describe("analyzeSensitiveWords shared golden (R64 批二/1703 号)", () => {
  for (const v of golden.vectors) {
    it(`golden: ${v.name}`, async () => {
      const result = analyzeSensitiveWords(v.content, v.customWords, v.language);
      expect(JSON.parse(JSON.stringify(result.issues))).toEqual(v.expectedIssues);
      expect(JSON.parse(JSON.stringify(result.found))).toEqual(v.expectedFound);
    });
  }

  it("golden 覆盖面：至少含 clean/政治 block/自定义词/regex 字面四族", () => {
    const names = golden.vectors.map((v) => v.name);
    for (const required of [
      "clean-content",
      "political-block-zh-count",
      "custom-words-zh",
      "regex-metachar-literal",
    ]) {
      expect(names).toContain(required);
    }
  });
});
