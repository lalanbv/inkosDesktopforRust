import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  detectEntityMiswrites,
  detectIdiomMiswrites,
  runChineseTextChecks,
  type ChineseTextHit,
} from "../utils/chinese-text.js";

/**
 * R89（1752 号）：中文文本数据确定性检查——共享 golden 双端同读
 * （Rust `engine-rs/src/utils/chinese_text.rs` `include_str!` 逐格断言）。
 * 命中只作建议（severity=warning）；正确成语/正确专名精确出现不误报。
 */
describe("中文文本检查 golden（R89/1752 号）", () => {
  const here = dirname(fileURLToPath(import.meta.url));
  const golden = JSON.parse(
    readFileSync(join(here, "golden", "chinese-text-vectors.json"), "utf-8"),
  ) as {
    vectors: ReadonlyArray<{
      name: string;
      text: string;
      entityNames: ReadonlyArray<string>;
      expectedHits: ReadonlyArray<ChineseTextHit>;
    }>;
  };

  it("5 向量逐格锁定（正确不误报/差一字命中/同音/形近/精确出现不算）", () => {
    expect(golden.vectors.length).toBeGreaterThanOrEqual(5);
    for (const vector of golden.vectors) {
      const hits = runChineseTextChecks(vector.text, vector.entityNames);
      expect(hits, `中文文本检查漂移: ${vector.name}`).toEqual(vector.expectedHits);
    }
  });

  it("两族检测可分别调用且组合入口跑齐（无重复）", () => {
    const text = "一意一意的灵动在山门徘徊。";
    const idioms = detectIdiomMiswrites(text);
    const entities = detectEntityMiswrites(text, ["林动"]);
    expect(idioms).toHaveLength(1);
    expect(entities).toHaveLength(1);
    expect(runChineseTextChecks(text, ["林动"])).toEqual([...idioms, ...entities]);
  });
});
