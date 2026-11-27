import { readFile, rm, writeFile, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import {
  factsAt,
  type CurrentStateFact,
} from "../models/runtime-state.js";
import { selectCurrentStateEntries } from "../agents/composer.js";
import type { PlanChapterOutput } from "../agents/planner.js";

/**
 * R65 第二步：as-of 事实查询共享 golden（双腿同一事实源）。
 *
 * Rust 差分：`engine-rs/tests/golden_state_facts_asof_diff.rs`
 * （以 `CurrentStateFact` 驱动 `facts_at`）；本文件以同构输入驱动
 * `factsAt`——两腿同语义。端点：失效章等于当前章仍有效（`>=`，
 * 1699 号定线）；生效端 `validFromChapter <= chapter`。
 * 装配咬合：composer `selectCurrentStateEntries` 按目标章截断候选
 * （失效历史行与未来事实不进写作上下文）。
 */

const here = dirname(fileURLToPath(import.meta.url));

interface AsOfCase {
  readonly name: string;
  readonly queryChapter: number;
  readonly inputFacts: readonly (readonly [
    string,
    string,
    string,
    number,
    number | null,
  ])[];
  readonly expected: readonly (readonly [string, string, string])[];
}

interface Vectors {
  readonly cases: readonly AsOfCase[];
}

const load = async (): Promise<Vectors> =>
  JSON.parse(await readFile(join(here, "golden", "state-facts-asof.json"), "utf-8")) as Vectors;

const toFact = (row: readonly [string, string, string, number, number | null]): CurrentStateFact => ({
  subject: row[0],
  predicate: row[1],
  object: row[2],
  validFromChapter: row[3],
  validUntilChapter: row[4],
  sourceChapter: row[3],
});

const canonical = (facts: readonly CurrentStateFact[]): CurrentStateFact[] =>
  [...facts].sort((left, right) => (
    left.predicate < right.predicate ? -1
      : left.predicate > right.predicate ? 1
        : left.object < right.object ? -1
          : left.object > right.object ? 1
            : 0
  ));

describe("state facts as-of shared golden", () => {
  it("as-of table matches factsAt", async () => {
    const vectors = await load();
    for (const c of vectors.cases) {
      const actual = canonical(factsAt(c.inputFacts.map(toFact), c.queryChapter))
        .map((fact) => [fact.subject, fact.predicate, fact.object] as const);
      const expected = [...c.expected].sort((left, right) => (
        left[1] < right[1] ? -1 : left[1] > right[1] ? 1 : left[2] < right[2] ? -1 : left[2] > right[2] ? 1 : 0
      ));
      expect(actual, c.name).toEqual(expected);
    }
  });
});

describe("composer as-of assembly", () => {
  const root = join(tmpdir(), `inkos-asof-${process.pid}-${Date.now()}`);
  const storyDir = join(root, "story");
  const stateDir = join(storyDir, "state");

  afterAll(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it("expired history and future facts never reach context assembly", async () => {
    await mkdir(stateDir, { recursive: true });
    const facts: CurrentStateFact[] = [
      { subject: "hero", predicate: "位置", object: "forest", validFromChapter: 3, validUntilChapter: 5, sourceChapter: 3 },
      { subject: "hero", predicate: "位置", object: "mountain", validFromChapter: 6, validUntilChapter: null, sourceChapter: 6 },
      { subject: "hero", predicate: "武器", object: "sword", validFromChapter: 7, validUntilChapter: null, sourceChapter: 7 },
    ];
    await writeFile(join(stateDir, "manifest.json"), JSON.stringify({
      schemaVersion: 2, language: "en", lastAppliedChapter: 6, projectionVersion: 1,
    }));
    await writeFile(join(stateDir, "current_state.json"), JSON.stringify({ chapter: 6, facts }));
    await writeFile(join(stateDir, "hooks.json"), JSON.stringify({ hooks: [] }));
    await writeFile(join(stateDir, "chapter_summaries.json"), JSON.stringify({ rows: [] }));

    const plan = {
      intent: { chapter: 6, goal: "as-of assembly", outlineNode: null },
      memo: { body: "" },
    } as unknown as PlanChapterOutput;
    const entries = await selectCurrentStateEntries({
      storyDir,
      plan,
      language: "en",
      selector: async (request) => request.candidates.map((candidate) => candidate.source),
    });

    expect(entries).toHaveLength(1);
    expect(entries[0]?.excerpt).toContain("mountain");
    expect(entries[0]?.excerpt).not.toContain("forest");
    expect(entries[0]?.excerpt).not.toContain("sword");
  });
});
