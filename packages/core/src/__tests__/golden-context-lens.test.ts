import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { buildContextLens } from "../utils/context-lens.js";
import type { ChapterTrace, ContextPackage } from "../models/input-governance.js";

/**
 * R112/1828 号：Context Lens 共享 golden 的 TS 消费面（此前缺口——vectors 只有
 * Rust 差分在读，TS 实现可漂而 golden 不咬；本测试补上双向咬合）。
 * 唯一事实源 = `__tests__/golden/context-lens-vectors.json`（期望由 TS 实现派生：
 * scripts 派生脚本实跑后写盘，本测试只对拍）。
 */
const vectors = JSON.parse(
  readFileSync(new URL("./golden/context-lens-vectors.json", import.meta.url), "utf-8"),
) as {
  cases: ReadonlyArray<{
    name: string;
    contextPackage: ContextPackage;
    trace: ChapterTrace;
    expected: {
      entries: ReadonlyArray<Record<string, unknown>>;
      excluded: ReadonlyArray<{ source: string }>;
    };
  }>;
};

describe("golden-context-lens", () => {
  it("lens projection matches the shared vectors (v3)", () => {
    for (const c of vectors.cases) {
      const got = JSON.parse(JSON.stringify(buildContextLens({ contextPackage: c.contextPackage, trace: c.trace })));
      expect(got, `context lens vector '${c.name}' drifted`).toEqual(c.expected);
    }
  });

  it("never trusts trace tier lists for protection", () => {
    // 保护判定必须独立于留痕：清空 trace 分层不影响 lens 的 protected/tier。
    const vector = vectors.cases[0]!;
    const tampered = JSON.parse(JSON.stringify(vector)) as typeof vector;
    tampered.trace.contextTiers.protectedSources = [];
    tampered.trace.contextTiers.compressibleSources = [];
    const got = JSON.parse(JSON.stringify(buildContextLens({ contextPackage: tampered.contextPackage, trace: tampered.trace })));
    expect(got.entries).toEqual(vector.expected.entries);
  });

  it("derives the exclusion closed set from trace evidence only (v3)", () => {
    // budget：与 compression.compressedSources 一一对应；keyword-miss：仅在
    // 语义选择在跑时对未选中候选推导——complete 模式不臆测口径。
    for (const c of vectors.cases) {
      const got = buildContextLens({ contextPackage: c.contextPackage, trace: c.trace });
      const budget = got.excluded.filter((e) => e.reason === "budget").map((e) => e.source);
      const expected = c.expected as { entries: ReadonlyArray<{ source: string }>; excluded: ReadonlyArray<{ source: string }> };
      expect(budget, `${c.name}: budget exclusions`).toEqual(c.trace.compression?.compressedSources ?? []);
      if (c.trace.retrieval?.selectionMode !== "semantic" || c.trace.retrieval.semanticSelectedIds.length === 0) {
        expect(got.excluded.some((e) => e.reason === "keyword-miss"), `${c.name}: no keyword-miss without a live selection`).toBe(false);
      }
      // group-closed/book-mismatch：与 trace.codex.closed 逐条对应（层前缀映射）。
      const closures = c.trace.codex?.closed ?? [];
      const closedSources = got.excluded
        .filter((e) => e.reason === "group-closed" || e.reason === "book-mismatch")
        .map((e) => e.source);
      expect(closedSources, `${c.name}: codex closures`).toEqual(
        closures.map((closure) => (closure.layer === "book" ? `codex/${closure.name}` : `codex-series/${closure.name}`)),
      );
      // 与期望的双向自洽：excluded 闭集与预期逐条一致（闭集序：budget →
      // group-closed → book-mismatch → keyword-miss）。
      expect(got.excluded.map((e) => e.source)).toEqual(expected.excluded.map((e) => e.source));
    }
  });

  it("maps codex closures to the closed-set reasons with detail copy (v3 batch face)", () => {
    // R112 批二/1842 号：capacity/override → group-closed、book-scope →
    // book-mismatch；detail 三句字面钉（与 Rust 镜像与对跑同钉，拦两腿同错）。
    const vector = vectors.cases.find((c) => c.name.includes("codex closures"));
    if (!vector) throw new Error("codex closures vector missing from golden file");
    const got = buildContextLens({ contextPackage: vector.contextPackage, trace: vector.trace });
    expect(got.version).toBe(3);
    expect(got.excluded).toEqual([
      { source: "story/volume_summaries.md#卷二", reason: "budget", detail: "compiled into runtime/compiled-compressible-context" },
      { source: "codex/小炎", reason: "group-closed", detail: "codex group closed at 8 scene-hit entries" },
      { source: "codex-series/武祖", reason: "group-closed", detail: "codex group closed at 8 scene-hit entries" },
      { source: "codex-series/应欢欢", reason: "group-closed", detail: "overridden by book entry of the same name" },
      { source: "codex-series/异魔皇", reason: "book-mismatch", detail: "bound to books: b2,b3" },
      { source: "story/chapter_summaries.md#7", reason: "keyword-miss", detail: "semantic score -1000000" },
    ]);
    // freshnessStatus 透传：fresh/stale/unknown/缺省（null=不判定不臆测）。
    expect(got.entries.map((entry) => entry.freshnessStatus)).toEqual(["fresh", "stale", "unknown", null, null]);
  });
});
