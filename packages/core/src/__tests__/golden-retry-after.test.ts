import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  parseRetryAfterDelayMs,
  serviceSlotKey,
  RETRY_AFTER_CAP_MS,
} from "../llm/retry-after.js";

/**
 * R79（1726 号）：Retry-After 解析与服务槽位键共享 golden（engine-rs
 * tests/golden_retry_after_diff.rs 读同一份 JSON，逐数值锁死）。
 */
describe("Retry-After 解析共享 golden（与 Rust 双端同构）", () => {
  const here = dirname(fileURLToPath(import.meta.url));
  const file = JSON.parse(
    readFileSync(join(here, "golden", "retry-after-vectors.json"), "utf-8"),
  ) as {
    capMs: number;
    nowMs: number;
    vectors: ReadonlyArray<{
      readonly name: string;
      readonly header: string | null;
      readonly expected: number | null;
    }>;
  };

  it("逐向量精确匹配（秒数/日期/缺省/非法/封顶）", () => {
    expect(file.vectors.length).toBeGreaterThanOrEqual(10);
    for (const v of file.vectors) {
      expect(
        parseRetryAfterDelayMs(v.header, file.nowMs, file.capMs),
        v.name,
      ).toBe(v.expected);
    }
  });

  it("封顶常量与 golden 一致（60 秒）", () => {
    expect(RETRY_AFTER_CAP_MS).toBe(file.capMs);
    expect(RETRY_AFTER_CAP_MS).toBe(60_000);
  });

  it("serviceSlotKey：尾斜杠归一、其余逐字（双端同形）", () => {
    expect(serviceSlotKey("https://api.example.com/v1")).toBe("https://api.example.com/v1");
    expect(serviceSlotKey("https://api.example.com/v1/")).toBe("https://api.example.com/v1");
    expect(serviceSlotKey("https://api.example.com/v1///")).toBe("https://api.example.com/v1");
    expect(serviceSlotKey("http://127.0.0.1:1234/v1")).toBe("http://127.0.0.1:1234/v1");
    // 大小写保留（同形规则：只归一尾斜杠，不做大小写折叠——URL path 大小写敏感）
    expect(serviceSlotKey("https://Api.Example.com/V1/")).toBe("https://Api.Example.com/V1");
  });
});
