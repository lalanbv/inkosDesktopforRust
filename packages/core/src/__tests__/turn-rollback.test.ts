import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { turnRollbackPlan, type RollbackTurnMessage } from "../utils/turn-rollback.js";
import { mutationKindOf } from "../utils/mutation-kind.js";

/**
 * R87/1760 号：turnRollbackPlan 回退计划 golden 双端同读（Rust 镜像 =
 * engine-rs/src/utils/turn_rollback.rs）。kindOf 接 mutationKindOf 真源。
 */
describe("turnRollbackPlan（R87/1760 号批一数据面）", () => {
  const goldenPath = join(__dirname, "golden", "turn-rollback-vectors.json");
  const golden = JSON.parse(readFileSync(goldenPath, "utf-8")) as {
    messages: RollbackTurnMessage[];
    cases: Array<{
      name: string;
      turnIndex: number;
      expected: {
        keepMessageCount: number;
        rolledBackMessageCount: number;
        touchedFiles: string[];
        hasUnknownMutation: boolean;
        hasMutatingTools: boolean;
      } | null;
    }>;
  };

  it("golden 向量逐组与双端真源锁定（轮边界/触碰推导/未知突变/越界 null）", () => {
    for (const vector of golden.cases) {
      const plan = turnRollbackPlan(golden.messages, vector.turnIndex, mutationKindOf);
      if (vector.expected === null) {
        expect(plan, vector.name).toBeNull();
      } else {
        expect(plan, vector.name).toEqual(vector.expected);
      }
    }
  });

  it("纯问答会话（无工具轮）回退=仅截断消息，零触碰面", () => {
    const messages: RollbackTurnMessage[] = [
      { role: "user" },
      { role: "assistant" },
      { role: "user" },
      { role: "assistant" },
    ];
    const plan = turnRollbackPlan(messages, 1, mutationKindOf);
    expect(plan).toEqual({
      keepMessageCount: 2,
      rolledBackMessageCount: 2,
      touchedFiles: [],
      hasUnknownMutation: false,
      hasMutatingTools: false,
    });
  });
});
