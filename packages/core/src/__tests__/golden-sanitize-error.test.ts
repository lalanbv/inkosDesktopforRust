import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { sanitizeErrorText } from "../utils/sanitize-error.js";

/**
 * R92（1724 号）：错误与日志脱敏纯函数共享 golden（engine-rs
 * tests/golden_sanitize_error_diff.rs 读同一份 JSON 向量，逐字符锁死）。
 */
describe("sanitizeErrorText 共享 golden（与 Rust 双端逐字符同构）", () => {
  const here = dirname(fileURLToPath(import.meta.url));
  const file = JSON.parse(
    readFileSync(join(here, "golden", "sanitize-error-vectors.json"), "utf-8"),
  ) as {
    vectors: ReadonlyArray<{
      readonly name: string;
      readonly text: string;
      readonly secrets: readonly string[];
      readonly maxChars: number | null;
      readonly expected: string;
    }>;
  };

  it("向量地板不少于 8 条且逐条精确匹配", () => {
    expect(file.vectors.length).toBeGreaterThanOrEqual(8);
    for (const v of file.vectors) {
      expect(sanitizeErrorText(v.text, v.secrets, v.maxChars), v.name).toBe(v.expected);
    }
  });
});
