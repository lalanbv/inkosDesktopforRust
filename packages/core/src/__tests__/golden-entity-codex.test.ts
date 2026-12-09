//! R10/375 号：实体卡 Codex 化 golden 断言。
//!
//! 唯一事实源 = `golden/entity-codex-vectors.json`；Rust 侧
//! `engine-rs/tests/golden_entity_codex_diff.rs` 读同一文件差分。
//! 四组断言：名册同源派生（排序/置空）、卡片修订（扩展字段/截断）、
//! 场景命中（别名计数/排序/零命中省略）、注入渲染（双语/空）。
//!
//! R107/1826 号扩五组：立场闭集归一与标签、消费面关系读取（逐条容错）、读面单源
//! （文件卡 + 名册派生卡合并 / firstChapter 补缺）、图谱度量层（节点 / 有向边 /
//! 矩阵 / 按登记章过滤）。期望值由 TS 实现实跑派生后落盘，Rust 差分读同一文件
//! 对拍——两腿对同一份输入的输出逐值相等。
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  RELATIONSHIP_KIND_IDS,
  buildRelationshipGraph,
  deriveCodexCards,
  matchCodexCards,
  mergeCodexView,
  normalizeCodexCards,
  normalizeRelationshipKind,
  relationshipKindLabel,
  renderCodexBlock,
  reviseCodexCard,
  type EntityCodexCard,
  type RelationshipGraph,
  type RelationshipKind,
} from "../utils/entity-codex.js";
import type { RosterEntity } from "../utils/entity-roster.js";

const here = dirname(fileURLToPath(import.meta.url));
const vectors = JSON.parse(
  readFileSync(resolve(here, "golden/entity-codex-vectors.json"), "utf-8"),
) as {
  kind: Array<{ name: string; raw: unknown; expected: RelationshipKind | null }>;
  kindLabels: Array<{ id: RelationshipKind; zh: string; en: string }>;
  derive: Array<{ name: string; roster: ReadonlyArray<RosterEntity>; expected: EntityCodexCard[] }>;
  revise: Array<{
    name: string;
    base: EntityCodexCard;
    revision: Partial<Pick<EntityCodexCard, "summary" | "facts" | "relationships">>;
    expected: EntityCodexCard;
  }>;
  match: Array<{
    name: string;
    text: string;
    cards: EntityCodexCard[];
    expected: Array<{ name: string; hits: number }>;
  }>;
  render: Array<{
    name: string;
    language: "zh" | "en";
    matches: Array<{ card: EntityCodexCard; hits: number }>;
    expected: string | null;
  }>;
  relationshipRead: Array<{
    name: string;
    cards: unknown[];
    expected: Array<{
      name: string;
      relationships: Array<{ target: string; note: string; kind?: RelationshipKind }>;
    }>;
  }>;
  merge: Array<{ name: string; fileCards: unknown[]; roster: string; expected: unknown[] }>;
  graph: Array<{ name: string; cards: unknown[]; chapter: number | null; expected: RelationshipGraph }>;
};

describe("entity codex contract (R10)", () => {
  it("normalizes relationship kinds and labels per shared vectors", () => {
    // 闭集全集与标签表一一对应（新增立场漏登标签 → 在此红）。
    expect(RELATIONSHIP_KIND_IDS).toEqual(vectors.kindLabels.map((entry) => entry.id));
    for (const vector of vectors.kind) {
      expect(normalizeRelationshipKind(vector.raw) ?? null, vector.name).toEqual(vector.expected);
    }
    for (const entry of vectors.kindLabels) {
      expect(relationshipKindLabel(entry.id, "zh"), entry.id).toBe(entry.zh);
      expect(relationshipKindLabel(entry.id, "en"), entry.id).toBe(entry.en);
    }
  });

  it("reads relationships leniently per entry per shared vectors", () => {
    for (const vector of vectors.relationshipRead) {
      const got = normalizeCodexCards(vector.cards).map((card) => ({
        name: card.name,
        relationships: card.relationships.map(({ target, note, kind }) => ({
          target,
          note,
          ...(kind ? { kind } : {}),
        })),
      }));
      expect(got, vector.name).toEqual(vector.expected);
    }
  });

  it("merges file cards with roster-derived cards per shared vectors", () => {
    for (const vector of vectors.merge) {
      expect(mergeCodexView(vector.fileCards, vector.roster), vector.name).toEqual(vector.expected);
    }
  });

  it("builds the relationship graph per shared vectors", () => {
    for (const vector of vectors.graph) {
      expect(
        buildRelationshipGraph(vector.cards, { chapter: vector.chapter ?? undefined }),
        vector.name,
      ).toEqual(vector.expected);
    }
  });

  it("derives cards from roster per shared vectors", () => {
    for (const vector of vectors.derive) {
      expect(deriveCodexCards(vector.roster), vector.name).toEqual(vector.expected);
    }
  });

  it("revises cards per shared vectors", () => {
    for (const vector of vectors.revise) {
      expect(reviseCodexCard(vector.base, vector.revision), vector.name).toEqual(vector.expected);
    }
  });

  it("matches scene text per shared vectors", () => {
    for (const vector of vectors.match) {
      const got = matchCodexCards(vector.text, vector.cards);
      expect(
        got.map((match) => ({ name: match.card.name, hits: match.hits })),
        vector.name,
      ).toEqual(vector.expected);
    }
  });

  it("renders codex blocks per shared vectors", () => {
    for (const vector of vectors.render) {
      const got = renderCodexBlock(vector.matches as never, vector.language);
      expect(got ?? null, vector.name).toEqual(vector.expected);
    }
  });
});
