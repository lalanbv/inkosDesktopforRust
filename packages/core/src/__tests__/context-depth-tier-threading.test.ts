import { mkdtemp, rm, writeFile, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { retrieveMemorySelection } from "../utils/memory-retrieval.js";
import {
  applyContextBudgetIfNeeded,
} from "../agents/composer.js";
import { LocalSearchIndex } from "../retrieval/local-search.js";
import { SEARCH_LIMIT_CEILING } from "../utils/context-tier.js";
import type { ContextPackage } from "../models/input-governance.js";

// R110 批二/1844 号：检索深度随档位穿线 + 索引 maxLimit 放行 + 预算安全边距。
// 活体临时书目录（同 context-freshness-write 惯例）。

const tempDirs: string[] = [];
afterAll(async () => {
  await Promise.all(tempDirs.map((dir) => rm(dir, { recursive: true, force: true })));
});

async function makeBookDir(summaryCount: number): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "inkos-context-depth-"));
  tempDirs.push(dir);
  const stateDir = join(dir, "story", "state");
  await mkdir(stateDir, { recursive: true });
  // 250 行摘要：正文都带鉴别词「雪刃」（BM25 OR 命中全量）。
  const rows = Array.from({ length: summaryCount }, (_, index) => ({
    chapter: index + 1,
    title: `第${index + 1}章`,
    characters: "林昭",
    events: `雪刃交锋 第${index + 1}回`,
    stateChanges: "无",
    hookActivity: "无",
    mood: "紧张",
    chapterType: "正文章",
  }));
  await writeFile(join(stateDir, "chapter_summaries.json"), JSON.stringify({ rows }), "utf-8");
  await writeFile(join(stateDir, "hooks.json"), JSON.stringify({ hooks: [] }), "utf-8");
  return dir;
}

describe("R110 批二 检索深度随档位穿线", () => {
  it("searchLimit=80：Bm25 命中段恰 80 行，其余以 -1e6 补入候选池", async () => {
    const bookDir = await makeBookDir(250);
    const selection = await retrieveMemorySelection({
      bookDir,
      chapterNumber: 251,
      goal: "雪刃",
      semanticSelector: async () => [],
      searchLimit: 80,
    });
    const scored = selection.retrievalTrace.candidates.filter((c) => c.score > -1_000_000);
    expect(scored).toHaveLength(80);
    // 全量候选池不变（TS allCandidates 面）：250 行全部在列。
    expect(selection.retrievalTrace.candidates).toHaveLength(250);
    // 命中段在前（BM25 分数降序语义），未命中段 -1e6。
    expect(selection.retrievalTrace.candidates[80]?.score).toBe(-1_000_000);
  });

  it("缺省=标准档 200：250 行中恰 200 行带 BM25 分", async () => {
    const bookDir = await makeBookDir(250);
    const selection = await retrieveMemorySelection({
      bookDir,
      chapterNumber: 251,
      goal: "雪刃",
      semanticSelector: async () => [],
    });
    const scored = selection.retrievalTrace.candidates.filter((c) => c.score > -1_000_000);
    expect(scored).toHaveLength(SEARCH_LIMIT_CEILING);
  });

  it("searchLimit=400（深档）：索引 maxLimit 放行，全量带分", async () => {
    const bookDir = await makeBookDir(250);
    const selection = await retrieveMemorySelection({
      bookDir,
      chapterNumber: 251,
      goal: "雪刃",
      semanticSelector: async () => [],
      searchLimit: 400,
    });
    const scored = selection.retrievalTrace.candidates.filter((c) => c.score > -1_000_000);
    expect(scored).toHaveLength(250);
  });

  it("索引组件：缺省上限 200 契约不变（检索 API 面不传 maxLimit 即不变）", () => {
    const dir = tempDirs[tempDirs.length - 1]!;
    const index = new LocalSearchIndex(join(dir, "probe-memory.db"));
    try {
      const documents = Array.from({ length: 250 }, (_, i) => ({
        id: `probe:${i}`,
        scope: "probe-scope",
        kind: "chapter-summary",
        source: `story#${i}`,
        title: "标题",
        body: `雪刃 第${i}回`,
      }));
      index.replaceScope("probe-scope", documents);
      expect(index.search("雪刃", { scope: "probe-scope", limit: 400 })).toHaveLength(200);
      expect(index.search("雪刃", { scope: "probe-scope", limit: 400, maxLimit: 400 })).toHaveLength(250);
      expect(index.search("雪刃", { scope: "probe-scope" })).toHaveLength(24);
    } finally {
      index.close();
    }
  });
});

// ── 预算安全边距（有名量穿线）──

function makePackage(entryCount: number): ContextPackage {
  return {
    chapter: 2,
    selectedContext: Array.from({ length: entryCount }, (_, index) => ({
      source: `story/chapter_summaries.md#${index + 1}`,
      reason: "Relevant episodic memory.",
      excerpt: `雪刃内容片段${index} 的一些正文用于估算 token`,
    })),
  } as ContextPackage;
}

describe("R110 批二 预算安全边距", () => {
  it("边距 0=既有行为；边距 256 提前触发压缩", async () => {
    // 条目实测估算合计 ≈1910 token。
    const pkg = makePackage(60);
    // 窗口 2200/预留 100：无边距可用 2100 > 1910 → 不压；边距 256 可用 1844 < 1910 → 压缩。
    const noMargin = await applyContextBudgetIfNeeded({
      contextPackage: pkg,
      chapterNumber: 2,
      goal: "雪刃",
      language: "zh",
      contextBudget: { contextWindowTokens: 2200, reservedOutputTokens: 100 },
    });
    expect(noMargin.compression).toBeUndefined();
    expect(noMargin.notes).toEqual([]);

    const compiler = async () => "  紧凑编译结果  ";
    const withMargin = await applyContextBudgetIfNeeded({
      contextPackage: pkg,
      chapterNumber: 2,
      goal: "雪刃",
      language: "zh",
      contextBudget: { contextWindowTokens: 2200, reservedOutputTokens: 100 },
      compiler,
      safetyMarginTokens: 256,
    });
    expect(withMargin.compression).toBeDefined();
    expect(withMargin.compression?.budgetTokens).toBe(2200 - 100 - 256);
  });
});
