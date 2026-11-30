import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  classifyDbKind,
  DB_INTEGRITY_GUIDE_MESSAGE,
  decideCorruptionAction,
  isolatedDbPath,
} from "../../state/db-integrity.js";

/**
 * R95（1733 号）：数据库性质分类与损坏处置——共享 golden 双端同读
 * （Rust utils/db_integrity.rs include_str! 同文件逐值断言）。
 */
describe("golden db-integrity（R95/1733 号）", () => {
  it("向量逐值锁死分类与处置", async () => {
    const goldenPath = join(import.meta.dirname, "db-integrity-vectors.json");
    const golden = JSON.parse(await readFile(goldenPath, "utf-8")) as {
      vectors: ReadonlyArray<{ path: string; kind: string; action: string }>;
      guideMessage: string;
      isolatedDbPath: ReadonlyArray<{ original: string; nowMs: number; expected: string }>;
    };
    for (const vector of golden.vectors) {
      const kind = classifyDbKind(vector.path);
      expect(kind, `kind 漂移: ${vector.path}`).toBe(vector.kind);
      expect(decideCorruptionAction(kind), `action 漂移: ${vector.path}`).toBe(vector.action);
    }
    expect(golden.guideMessage).toBe(DB_INTEGRITY_GUIDE_MESSAGE);
    for (const testCase of golden.isolatedDbPath) {
      expect(isolatedDbPath(testCase.original, testCase.nowMs)).toBe(testCase.expected);
    }
  });

  it("反斜杠输入归一（与 TS 腿 Rust 镜像同语义）", () => {
    expect(classifyDbKind(".inkos\\retrieval.db")).toBe("derived-retrieval");
    expect(classifyDbKind("works\\b1\\source\\story\\memory.db")).toBe("user-memory");
  });
});
