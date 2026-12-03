import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  chapterVersionChainKey,
  turnRollbackRestorePlan,
  TurnRollbackRestoreParamsError,
} from "../utils/turn-rollback-restore.js";

/**
 * R87 批三/1765 号：turnRollbackRestorePlan 还原执行计划 golden 双端同读
 * （Rust 镜像 = engine-rs/src/utils/turn_rollback_restore.rs）。「本轮之前」
 * = 链（createdAt 降序）中第 editCount 条；畸形契约（editCount<1/同章重复）
 * 双端同文抛参数错误。
 */
describe("turnRollbackRestorePlan（R87 批三文件还原执行计划）", () => {
  const goldenPath = join(__dirname, "golden", "turn-rollback-restore-vectors.json");
  const golden = JSON.parse(readFileSync(goldenPath, "utf-8")) as {
    cases: Array<{
      name: string;
      editedChapters: Parameters<typeof turnRollbackRestorePlan>[0]["editedChapters"];
      chains: Parameters<typeof turnRollbackRestorePlan>[0]["chains"];
      expected?: unknown;
      expectedError?: string;
    }>;
  };

  it("golden 向量逐组与双端真源锁定（链计数还原/降级 skip/畸形参数）", () => {
    for (const vector of golden.cases) {
      if (vector.expectedError !== undefined) {
        expect(() => turnRollbackRestorePlan({ editedChapters: vector.editedChapters, chains: vector.chains }), vector.name)
          .toThrow(TurnRollbackRestoreParamsError);
        try {
          turnRollbackRestorePlan({ editedChapters: vector.editedChapters, chains: vector.chains });
        } catch (error) {
          expect((error as Error).message, `${vector.name} 错误文案漂移`).toBe(vector.expectedError);
        }
        continue;
      }
      expect(turnRollbackRestorePlan({ editedChapters: vector.editedChapters, chains: vector.chains }), vector.name)
        .toEqual(vector.expected);
    }
  });

  it("chapterVersionChainKey 双端一致聚合键（4 位补零）", () => {
    expect(chapterVersionChainKey("bk1", 3)).toBe("bk1:0003");
    expect(chapterVersionChainKey("bk1", 12)).toBe("bk1:0012");
    expect(chapterVersionChainKey("bk1", 1234)).toBe("bk1:1234");
  });

  it("链计数还原语义：本轮 N 次编辑恰插链顶 N 档，第 N 档（最早本轮档）内容恒=本轮之前", () => {
    const plan = turnRollbackRestorePlan({
      editedChapters: [{ bookId: "bk", chapterNumber: 2, editCount: 2 }],
      chains: {
        "bk:0002": [{ id: "c3" }, { id: "c2" }, { id: "c1" }],
      },
    });
    // 本轮 2 次编辑插链顶两档（c3、c2——c2 是第一次编辑存的「改前」）→
    // 还原目标 = c2 = chain[editCount-1]。
    expect(plan.actions).toEqual([
      { bookId: "bk", chapterNumber: 2, action: "restore", versionId: "c2" },
    ]);
  });
});
