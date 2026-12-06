import { readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { classifyAbortReason } from "../api/task-diagnostics.js";

const here = dirname(fileURLToPath(import.meta.url));
const golden = JSON.parse(
  readFileSync(join(here, "golden", "abort-reason-vectors.json"), "utf-8"),
) as {
  comment: string;
  vectors: ReadonlyArray<{ readonly message: string; readonly expect: string }>;
};

/**
 * R109/1797 号：中止错误文本 → 结构化原因的双端同读（Rust 镜像
 * engine-rs/tests/task_progress_diagnostics.rs 的 vectors 测试，
 * include_str 同一文件）。向量文本 = 两腿 Inactivity Display 逐字同形。
 */
describe("abort reason shared vectors (TS side)", () => {
  it("全部向量双端同判", () => {
    for (const vector of golden.vectors) {
      expect(classifyAbortReason(vector.message), vector.message).toBe(vector.expect);
    }
  });

  it("null/undefined 兜底 error（可选键缺失面）", () => {
    expect(classifyAbortReason(null)).toBe("error");
    expect(classifyAbortReason(undefined)).toBe("error");
  });
});
