// R65 1b 投影形态收敛：共享 golden 双腿同读（Rust 差分 tests/golden_state_projection_form_diff.rs
// 驱动同一 JSON）+ fork 恢复缺口回归锁（SPO md 经 bootstrap 重建无损）。
// golden 读取走 readFile 动态读（1699/1701 同 idiom——静态 JSON import 在
// NodeNext module 下需要 import attributes，包 typecheck 不过）。
import { mkdtemp, readFile, rm, writeFile, mkdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { tmpdir } from "node:os";
import { describe, expect, it } from "vitest";
import { renderCurrentStateProjection } from "../state/state-projections.js";
import { parseCurrentStateFacts } from "../utils/story-markdown.js";
import { bootstrapStructuredStateFromMarkdown } from "../state/state-bootstrap.js";

const here = dirname(fileURLToPath(import.meta.url));

/** golden 六元组 [subject,predicate,object,from,until(null=未失效),source]。 */
type FactRow = [
  string,
  string,
  string,
  number,
  number | null,
  number,
];

interface ProjectionFormVectors {
  render: {
    state: {
      chapter: number;
      facts: Array<{
        subject: string;
        predicate: string;
        object: string;
        validFromChapter: number;
        validUntilChapter: number | null;
        sourceChapter: number;
      }>;
    };
    zhFull: string;
    zhActive: string;
    enFull: string;
  };
  parse: ReadonlyArray<{
    readonly name: string;
    readonly markdown: string;
    readonly fallbackChapter: number;
    readonly expected: ReadonlyArray<FactRow>;
  }>;
}

async function loadVectors(): Promise<ProjectionFormVectors> {
  return JSON.parse(
    await readFile(join(here, "golden", "state-projection-form.json"), "utf-8"),
  ) as ProjectionFormVectors;
}

const factKey = (row: FactRow) => `${row[0]}\u0000${row[1]}\u0000${row[2]}`;

function factsToRows(
  facts: ReadonlyArray<{
    subject: string;
    predicate: string;
    object: string;
    validFromChapter: number;
    validUntilChapter: number | null;
    sourceChapter: number;
  }>,
): FactRow[] {
  return facts.map(
    (fact) =>
      [
        fact.subject,
        fact.predicate,
        fact.object,
        fact.validFromChapter,
        fact.validUntilChapter,
        fact.sourceChapter,
      ] as FactRow,
  );
}

// 规范化比对排序：两侧（TS/Rust）各自用各自确定序对同一集合排序后逐格断言，
// 集合本身由 golden 固定——TS 侧 `<`（UTF-16 码元序）自洽即可，不钉跨腿行序。
function sortedRows(rows: ReadonlyArray<FactRow>): FactRow[] {
  return [...rows].sort((left, right) =>
    factKey(left) < factKey(right) ? -1 : factKey(left) > factKey(right) ? 1 : 0,
  );
}

describe("state projection form (shared golden)", () => {
  it("renders full document mode byte-exactly (zh includeExpired)", async () => {
    const vectors = await loadVectors();
    expect(
      renderCurrentStateProjection(vectors.render.state, "zh", { includeExpired: true }),
    ).toBe(vectors.render.zhFull);
  });

  it("renders active-only mode byte-exactly (zh default, upstream semantics)", async () => {
    const vectors = await loadVectors();
    expect(renderCurrentStateProjection(vectors.render.state, "zh")).toBe(
      vectors.render.zhActive,
    );
  });

  it("renders english headers byte-exactly (en includeExpired)", async () => {
    const vectors = await loadVectors();
    expect(
      renderCurrentStateProjection(vectors.render.state, "en", { includeExpired: true }),
    ).toBe(vectors.render.enFull);
  });

  it("parses all four markdown form vectors identically to the table", async () => {
    const vectors = await loadVectors();
    for (const vector of vectors.parse) {
      const facts = parseCurrentStateFacts(vector.markdown, vector.fallbackChapter);
      expect(sortedRows(factsToRows(facts)), vector.name).toEqual(
        sortedRows([...vector.expected]),
      );
    }
  });

  it("round-trips full render back to identical facts", async () => {
    const vectors = await loadVectors();
    const rendered = renderCurrentStateProjection(vectors.render.state, "zh", {
      includeExpired: true,
    });
    const parsedBack = parseCurrentStateFacts(rendered, 0);
    expect(sortedRows(factsToRows(parsedBack))).toEqual(
      sortedRows(factsToRows(vectors.render.state.facts)),
    );
  });
});

describe("bootstrap restores spo markdown losslessly (fork recovery gap lock)", () => {
  it("derives facts with validUntil and quote-line chapter from spo projection", async () => {
    const root = await mkdtemp(join(tmpdir(), "inkos-asof-bootstrap-"));
    try {
      await mkdir(join(root, "chapters"), { recursive: true });
      await mkdir(join(root, "story"), { recursive: true });
      const spoMarkdown = [
        "# 当前状态",
        "",
        "> 当前章节: 6",
        "",
        "| 主体 | 关系 / 属性 | 当前事实 | 生效章节 | 失效章节 | 来源章节 |",
        "| --- | --- | --- | --- | --- | --- |",
        "| protagonist | 当前位置 | 山洞 | 3 | 5 | 3 |",
        "| protagonist | 当前位置 | 河埠码头 | 6 |  | 6 |",
        "",
      ].join("\n");
      await writeFile(join(root, "story", "current_state.md"), spoMarkdown, "utf-8");

      const snapshot = await bootstrapStructuredStateFromMarkdown({ bookDir: root });

      expect(snapshot.currentState.chapter).toBe(6);
      expect(sortedRows(factsToRows(snapshot.currentState.facts))).toEqual(
        sortedRows([
          ["protagonist", "当前位置", "山洞", 3, 5, 3],
          ["protagonist", "当前位置", "河埠码头", 6, null, 6],
        ] as FactRow[]),
      );
      // 物化四件之 current_state.json 落盘（含失效行=历史不丢）。
      const materialized = JSON.parse(
        await readFile(join(root, "story", "state", "current_state.json"), "utf-8"),
      ) as { facts: unknown[] };
      expect(materialized.facts).toHaveLength(2);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
