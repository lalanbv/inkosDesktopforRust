import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { mutationKindOf, mutationKindTableKeys, type MutationKind } from "../utils/mutation-kind.js";

/**
 * R87/1760 号：突变分类表与共享 golden 双端同读锁定（Rust registry 真源；
 * Rust 常驻测试 mutation_kind_table_matches_golden 同表对拍——双腿漂移即红）。
 */
describe("mutation-kind（R87/1760 号）", () => {
  const goldenPath = join(__dirname, "golden", "mutation-kind-table.json");
  const golden = JSON.parse(readFileSync(goldenPath, "utf-8")) as ReadonlyArray<[string, MutationKind]>;
  const goldenMap = new Map(golden);

  it("TS 表与 registry 真源逐键一致（键集与值双向）", () => {
    const tsKeys = mutationKindTableKeys();
    expect(tsKeys.length).toBe(goldenMap.size);
    for (const [name, kind] of goldenMap) {
      expect(mutationKindOf(name), `${name} 漂移`).toBe(kind);
    }
    // 反向：TS 表无 golden 外的键。
    for (const key of tsKeys) {
      expect(goldenMap.has(key), `TS 表多出 golden 外键 ${key}`).toBe(true);
    }
  });

  it("三态语义守卫（代表性工具分类面）", () => {
    expect(mutationKindOf("read")).toBe("ReadOnly");
    expect(mutationKindOf("import_chapters")).toBe("ProductionMutation");
    expect(mutationKindOf("resync_chapter_state")).toBe("ProductionMutation");
    expect(mutationKindOf("ingest_material")).toBe("ProjectWrite");
    expect(mutationKindOf("retired_tool_from_history")).toBeNull();
  });
});
