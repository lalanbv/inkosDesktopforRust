/**
 * R122 批一/1837 号：作者声明三动作与作者优先投影——共享 golden
 * `author-declaration-vectors.json` 双腿同读（Rust
 * `author_declaration_vectors_test` include_str 同文件）。
 *
 * 覆盖 spec 验收三面：未来章声明（第 10 章声明第 20 章起，factsAt 门使
 * 第 10 章不可见）、替换关断（同主谓开放事实到前一章）、作者优先（同主谓
 * 并存压制模型推断）。
 */

import { readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  AUTHOR_FACT_ACTIONS,
  CurrentStateFactSchema,
  applyAuthorFactDeclaration,
  authorPrecedenceFacts,
  factsAt,
  type CurrentStateFact,
  type CurrentStateState,
} from "../models/runtime-state.js";

const here = dirname(fileURLToPath(import.meta.url));
const golden = JSON.parse(
  readFileSync(join(here, "golden", "author-declaration-vectors.json"), "utf8"),
) as {
  version: number;
  vectors: Array<{
    name: string;
    chapter: number;
    facts: Array<{ subject: string; predicate: string; object: string; validFromChapter: number; validUntilChapter: number | null; sourceChapter: number; declaredBy?: string }>;
    declaration: { subject: string; predicate: string; object: string; action: string; effectiveChapter: number };
    expectedFacts: Array<Record<string, unknown>>;
    expectAt10?: string[];
    expectAt20?: string[];
    expectAt31?: string[];
    expectAt32?: string[];
  }>;
  precedence: Array<{
    name: string;
    chapter: number;
    facts: Array<{ subject: string; predicate: string; object: string; validFromChapter: number; validUntilChapter: number | null; sourceChapter: number; declaredBy?: string }>;
    expected: string[];
  }>;
};

const stateOf = (chapter: number, facts: CurrentStateFact[]): CurrentStateState => ({ chapter, facts });
const keyOf = (fact: CurrentStateFact): string => `${fact.subject}|${fact.predicate}|${fact.object}`;
const keyWithSource = (fact: CurrentStateFact): string =>
  `${fact.subject}|${fact.predicate}|${fact.object}|${fact.declaredBy ?? "none"}`;

describe("作者声明三动作（applyAuthorFactDeclaration；R122/1837）", () => {
  it("动作闭集与 schema 形态钉定", () => {
    expect(AUTHOR_FACT_ACTIONS).toEqual(["declare", "replace", "expire"]);
    // 宽松读正验：带 declaredBy 的状态文件必须可解析且保留键（R115 教训——
    // strict 根不认 Rust 写进 JSON 的键=Node 回退腿对碰过的项目 boot 即崩）。
    const parsed = CurrentStateFactSchema.parse({
      subject: "林昭",
      predicate: "师承",
      object: "玄机子",
      validFromChapter: 20,
      validUntilChapter: null,
      sourceChapter: 10,
      declaredBy: "author",
    });
    expect(parsed.declaredBy).toBe("author");
    // 缺省（结算事实）无该键照常解析。
    expect(
      CurrentStateFactSchema.parse({
        subject: "a",
        predicate: "b",
        object: "c",
        validFromChapter: 1,
        validUntilChapter: null,
        sourceChapter: 1,
      }).declaredBy,
    ).toBeUndefined();
  });

  for (const vector of golden.vectors) {
    it(`golden：${vector.name}`, () => {
      const next = applyAuthorFactDeclaration(
        stateOf(vector.chapter, vector.facts as CurrentStateFact[]),
        vector.declaration as Parameters<typeof applyAuthorFactDeclaration>[1],
      );
      // 等键事实（同主谓的历史多段）按全键定序，避免平局序抖动。
      const fullKey = (fact: CurrentStateFact): string =>
        `${fact.predicate}\u0000${fact.object}\u0000${fact.validFromChapter}\u0000${fact.validUntilChapter}\u0000${fact.declaredBy ?? ""}`;
      const sorted = [...next.facts].sort((left, right) => fullKey(left).localeCompare(fullKey(right)));
      const expected = [...vector.expectedFacts]
        .map((item) => ({ ...item, declaredBy: (item as { declaredBy?: string }).declaredBy }))
        .sort((left, right) =>
          fullKey(left as CurrentStateFact).localeCompare(fullKey(right as CurrentStateFact)),
        );
      expect(JSON.parse(JSON.stringify(sorted))).toEqual(JSON.parse(JSON.stringify(expected)));

      // 未来章生效门：声明章之前的 as-of 不含作者事实，生效章含。
      if (vector.expectAt10 !== undefined) {
        expect(factsAt(next.facts, 10).map(keyOf)).toEqual(vector.expectAt10);
      }
      if (vector.expectAt20 !== undefined) {
        expect(factsAt(next.facts, 20).map(keyOf)).toEqual(vector.expectAt20);
      }
      if (vector.expectAt31 !== undefined) {
        expect(factsAt(next.facts, 31).map(keyOf)).toEqual(vector.expectAt31);
      }
      if (vector.expectAt32 !== undefined) {
        expect(factsAt(next.facts, 32).map(keyOf)).toEqual(vector.expectAt32);
      }
    });
  }

  it("纯函数不改传入数组", () => {
    const state = stateOf(5, [
      { subject: "林昭", predicate: "佩剑", object: "青霜剑", validFromChapter: 1, validUntilChapter: null, sourceChapter: 1 },
    ]);
    const snapshot = JSON.stringify(state);
    applyAuthorFactDeclaration(state, {
      subject: "林昭",
      predicate: "佩剑",
      object: "赤霄剑",
      action: "replace",
      effectiveChapter: 6,
    });
    expect(JSON.stringify(state)).toBe(snapshot);
  });
});

describe("作者声明优先（authorPrecedenceFacts；R122/1837）", () => {
  for (const vector of golden.precedence) {
    it(`golden：${vector.name}`, () => {
      const kept = authorPrecedenceFacts(vector.facts as CurrentStateFact[], vector.chapter);
      expect(kept.map(keyWithSource).sort()).toEqual([...vector.expected].sort());
    });
  }

  it("結算不覆寫作者聲明：投影層作者優先壓制同主謂的模型推斷（R122 批二）", () => {
    // 作者聲明 + 結算事實並存時，投影層只保留作者事實。
    // applyFactOps 的 skip-author 邏輯（R122 批二改動）由代碼審查確認：
    // expire 迴圈和 upsert 關斷迴圈各加 declaredBy === "author" → continue。
    const facts: CurrentStateFact[] = [
      { subject: "林昭", predicate: "师承", object: "玄机子", validFromChapter: 10, validUntilChapter: null, sourceChapter: 10, declaredBy: "author" },
      { subject: "林昭", predicate: "师承", object: "某某真人", validFromChapter: 25, validUntilChapter: null, sourceChapter: 25 },
    ];
    const projected = authorPrecedenceFacts(facts, 25);
    expect(projected.length).toBe(1);
    expect(projected[0]!.declaredBy).toBe("author");
    expect(projected[0]!.object).toBe("玄机子");
    // 模型事實仍在底層（未被刪除，只是被投影壓制）。
    expect(facts.length).toBe(2);
  });
});
