import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { afterAll, describe, expect, it } from "vitest";
import { collectSelectedContext, selectCurrentStateEntries } from "../agents/composer.js";
import type { PlanChapterOutput } from "../agents/planner.js";

/**
 * R112 批二/1842 号：状态行→条目指纹写入点（TS 腿活体）。
 *
 * 结构化状态行携带 sourceFingerprint 时，装配出的条目随行落
 * sourceFingerprint，并与来源章当前正文指纹比对落 freshnessStatus
 * （fresh=一致 / stale=不一致 / unknown=章文件不可读；行未携带=条目不带键）。
 * 锚章口径：事实=sourceChapter、摘要=自身章号、伏笔=lastAdvancedChapter。
 */

const fingerprintOf = (content: string): string =>
  createHash("sha256").update(content, "utf-8").digest("hex").slice(0, 16);

const chapterA = "第一章 开篇\n\n林渊在青石广场醒来。";
const chapterB = "第二章 推进\n\n林渊踏出山门南下。";

const planFor = (chapter: number): PlanChapterOutput => ({
  intent: { chapter, goal: "推进主线" },
  memo: { chapter, goal: "推进主线", body: "推进主线", threadRefs: [] },
  intentMarkdown: "推进主线",
  plannerInputs: [],
  runtimePath: "runtime/test",
});

const selectAll = async (request: { candidates: ReadonlyArray<{ source: string }> }) =>
  request.candidates.map((candidate) => candidate.source);

describe("context freshness write faces (R112 batch 2)", () => {
  const roots: string[] = [];

  afterAll(async () => {
    for (const root of roots) await rm(root, { recursive: true, force: true });
  });

  const makeBook = async (): Promise<string> => {
    const bookDir = await mkdtemp(join(tmpdir(), "inkos-freshness-"));
    roots.push(bookDir);
    await mkdir(join(bookDir, "chapters"), { recursive: true });
    await mkdir(join(bookDir, "story", "state"), { recursive: true });
    await writeFile(join(bookDir, "chapters", "0001_开篇.md"), chapterA, "utf-8");
    await writeFile(join(bookDir, "chapters", "0002_推进.md"), chapterB, "utf-8");
    const fpA = fingerprintOf(chapterA);
    const fpB = fingerprintOf(chapterB);
    await writeFile(
      join(bookDir, "story", "state", "manifest.json"),
      JSON.stringify({
        schemaVersion: 2,
        language: "zh",
        lastAppliedChapter: 2,
        projectionVersion: 1,
      }),
      "utf-8",
    );
    await writeFile(
      join(bookDir, "story", "state", "current_state.json"),
      JSON.stringify({
        chapter: 2,
        facts: [
          {
            subject: "林渊",
            predicate: "身负",
            object: "古神血脉",
            validFromChapter: 1,
            validUntilChapter: null,
            sourceChapter: 1,
            sourceFingerprint: fpA,
          },
          {
            subject: "林渊",
            predicate: "持有",
            object: "师尊遗物",
            validFromChapter: 2,
            validUntilChapter: null,
            sourceChapter: 2,
            sourceFingerprint: "deadbeefdeadbeef",
          },
          {
            subject: "林渊",
            predicate: "居于",
            object: "青石镇",
            validFromChapter: 1,
            validUntilChapter: null,
            sourceChapter: 3,
            sourceFingerprint: "cafebabecafebabe",
          },
          {
            subject: "林渊",
            predicate: "习得",
            object: "大荒囚天指",
            validFromChapter: 2,
            validUntilChapter: null,
            sourceChapter: 2,
          },
        ].sort((left, right) => left.predicate.localeCompare(right.predicate)),
      }),
      "utf-8",
    );
    await writeFile(
      join(bookDir, "story", "state", "hooks.json"),
      JSON.stringify({
        hooks: [
          {
            hookId: "H01",
            startChapter: 1,
            type: "悬念",
            status: "open",
            lastAdvancedChapter: 2,
            expectedPayoff: "师尊遗物的来历",
            notes: "剑穗之谜",
            sourceFingerprint: fpB,
          },
          {
            hookId: "H02",
            startChapter: 1,
            type: "悬念",
            status: "open",
            lastAdvancedChapter: 1,
            expectedPayoff: "青石镇的秘辛",
            notes: "镇口石碑",
          },
        ],
      }),
      "utf-8",
    );
    await writeFile(
      join(bookDir, "story", "state", "chapter_summaries.json"),
      JSON.stringify({
        rows: [
          {
            chapter: 1,
            title: "开篇",
            characters: "林渊",
            events: "林渊醒来",
            stateChanges: "无",
            hookActivity: "",
            mood: "平静",
            chapterType: "日常",
            sourceFingerprint: fpA,
          },
          {
            chapter: 2,
            title: "推进",
            characters: "林渊",
            events: "林渊南下",
            stateChanges: "无",
            hookActivity: "",
            mood: "紧张",
            chapterType: "推进",
          },
        ],
      }),
      "utf-8",
    );
    return bookDir;
  };

  it("current-state fact entries carry row fingerprints with assembly-time freshness", async () => {
    const bookDir = await makeBook();
    const entries = await selectCurrentStateEntries({
      storyDir: join(bookDir, "story"),
      plan: planFor(3),
      language: "zh",
      selector: selectAll,
    });
    const byObject = (needle: string) =>
      entries.find((entry) => entry.excerpt!.includes(needle))!;
    // fresh：指纹与第 1 章当前正文一致。
    expect(byObject("object: 古神血脉")).toMatchObject({
      sourceFingerprint: fingerprintOf(chapterA),
      freshnessStatus: "fresh",
    });
    // stale：指纹与第 2 章当前正文不一致（来源章被改写）。
    expect(byObject("object: 师尊遗物")).toMatchObject({
      freshnessStatus: "stale",
    });
    // unknown：来源章文件不可读（第 3 章不存在）。
    expect(byObject("object: 青石镇")).toMatchObject({
      freshnessStatus: "unknown",
    });
    // 行未携带指纹 → 条目不带键（存量零变化，不判定不臆测）。
    const bare = byObject("object: 大荒囚天指");
    expect(bare).toBeDefined();
    expect("sourceFingerprint" in bare).toBe(false);
    expect("freshnessStatus" in bare).toBe(false);
  });

  it("summary and hook entries carry the write face through collectSelectedContext", async () => {
    const bookDir = await makeBook();
    const { entries } = await collectSelectedContext(
      join(bookDir, "story"),
      planFor(3),
      "zh",
      selectAll,
      async (request) => request.candidates.map((candidate) => candidate.id),
    );
    const summaryFresh = entries.find((entry) => entry.source === "story/chapter_summaries.md#1");
    expect(summaryFresh).toMatchObject({
      sourceFingerprint: fingerprintOf(chapterA),
      freshnessStatus: "fresh",
    });
    const summaryBare = entries.find((entry) => entry.source === "story/chapter_summaries.md#2");
    expect(summaryBare).toBeDefined();
    expect("sourceFingerprint" in summaryBare!).toBe(false);
    expect("freshnessStatus" in summaryBare!).toBe(false);
    // 伏笔锚章=lastAdvancedChapter：H01 推进到第 2 章、指纹与当前第 2 章一致 → fresh。
    const hookFresh = entries.find((entry) => entry.source === "story/pending_hooks.md#H01");
    expect(hookFresh).toMatchObject({
      sourceFingerprint: fingerprintOf(chapterB),
      freshnessStatus: "fresh",
    });
    const hookBare = entries.find((entry) => entry.source === "story/pending_hooks.md#H02");
    expect(hookBare).toBeDefined();
    expect("sourceFingerprint" in hookBare!).toBe(false);
    expect("freshnessStatus" in hookBare!).toBe(false);
  });
});
