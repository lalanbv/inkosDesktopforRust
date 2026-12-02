import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { normalizeCacheUsage } from "../utils/cache-usage.js";

/**
 * R80/1753 号：缓存命中 token 归一（Rust 镜像 =
 * engine-rs/src/utils/cache_usage.rs，共享 golden 双端同读锁定）。
 */
describe("normalizeCacheUsage", () => {
  const goldenPath = join(__dirname, "golden", "cache-usage-vectors.json");
  const golden = JSON.parse(readFileSync(goldenPath, "utf-8")) as {
    vectors: Array<{
      name: string;
      usage: unknown;
      expected: { cacheReadTokens: number; cacheWriteTokens: number };
    }>;
  };

  it("golden 向量逐组与双端真源锁定（含四家字段形态与优先级）", () => {
    expect(golden.vectors.length).toBeGreaterThanOrEqual(10);
    for (const vector of golden.vectors) {
      const split = normalizeCacheUsage(vector.usage);
      expect(split.cacheReadTokens).toBe(vector.expected.cacheReadTokens);
      expect(split.cacheWriteTokens).toBe(vector.expected.cacheWriteTokens);
    }
  });

  it.each([
    [undefined, 0],
    [null, 0],
    ["1024", 0],
    [123, 0],
    [[{ total_cached_tokens: 5 }], 0],
  ])("非对象输入归零（%p）", (input, expected) => {
    expect(normalizeCacheUsage(input).cacheReadTokens).toBe(expected);
    expect(normalizeCacheUsage(input).cacheWriteTokens).toBe(0);
  });

  it("浮点整数表示 3.0 与 TS Number.isInteger 对齐放行", () => {
    expect(normalizeCacheUsage({ total_cached_tokens: 3.0 }).cacheReadTokens).toBe(3);
  });

  it("越界 2^53 拒收并落到下一候选（与 Rust f64 分数位判定同构）", () => {
    const split = normalizeCacheUsage({
      total_cached_tokens: 9007199254740992,
      totalCachedTokens: 777,
    });
    expect(split.cacheReadTokens).toBe(777);
  });
});
