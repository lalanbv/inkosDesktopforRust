import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createStudioServer } from "../api/server.js";

/**
 * R84 批一（1745 号）：`GET /api/v1/books/:id/ai-provenance`（TS 腿；Rust
 * `books_state_routes::ai_provenance` 镜像同水位测试）。覆盖 200 三类章+字数加权 /
 * 404 缺失书 / 400 INVALID_BOOK_ID。
 */
describe("GET /api/v1/books/:id/ai-provenance（R84 批一/1745 号）", () => {
  let root: string;

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "r84-provenance-"));
    const bookDir = join(root, "works", "b1", "source");
    await mkdir(join(bookDir, "chapters", ".versions", "0001"), { recursive: true });
    await mkdir(join(bookDir, "chapters", ".versions", "0002"), { recursive: true });
    await mkdir(join(bookDir, "chapters", ".versions", "0003"), { recursive: true });
    await mkdir(join(root, ".inkos"), { recursive: true });
    await writeFile(
      join(root, "works", "b1", "work.json"),
      JSON.stringify({
        version: 2,
        id: "b1",
        title: "人机共写",
        profileId: "longform-novel",
        language: "zh",
        status: "draft",
        lineage: [],
        artifacts: [],
        metadata: {},
        createdAt: "2026-11-22T00:00:00.000Z",
        updatedAt: "2026-11-22T00:00:00.000Z",
      }),
      "utf-8",
    );
    await writeFile(
      join(bookDir, "book.json"),
      JSON.stringify({
        id: "b1",
        title: "人机共写",
        platform: "other",
        genre: "xuanhuan",
        status: "active",
        targetChapters: 8,
        chapterWordCount: 1600,
        language: "zh",
        createdAt: "2026-11-22T00:00:00.000Z",
        updatedAt: "2026-11-22T00:00:00.000Z",
      }),
      "utf-8",
    );
    await writeFile(
      join(bookDir, "chapters", "index.json"),
      JSON.stringify([
        {
          number: 2,
          title: "渡口",
          status: "approved",
          wordCount: 1000,
          createdAt: "2026-12-01T00:00:00Z",
          updatedAt: "2026-12-01T00:00:00Z",
          auditIssues: [],
          lengthWarnings: [],
        },
        {
          number: 1,
          title: "山门",
          status: "approved",
          wordCount: 3000,
          createdAt: "2026-12-01T00:00:00Z",
          updatedAt: "2026-12-01T00:00:00Z",
          auditIssues: [],
          lengthWarnings: [],
        },
        {
          number: 3,
          title: "拆章",
          status: "approved",
          wordCount: 500,
          createdAt: "2026-12-01T00:00:00Z",
          updatedAt: "2026-12-01T00:00:00Z",
          auditIssues: [],
          lengthWarnings: [],
        },
      ]),
      "utf-8",
    );
    // 第 1 章：纯人工 1 次
    await writeFile(
      join(bookDir, "chapters", ".versions", "0001", "1767225601000_manual_00000000-0000-4000-8000-000000000001.md"),
      "人工正文",
      "utf-8",
    );
    // 第 2 章：AI 起草 + AI 修订 + 人工修改（2 AI / 1 人工 → 0.6667）
    await writeFile(
      join(bookDir, "chapters", ".versions", "0002", "1767225602000_agent_00000000-0000-4000-8000-000000000002.md"),
      "AI初稿",
      "utf-8",
    );
    await writeFile(
      join(bookDir, "chapters", ".versions", "0002", "1767225603000_revision_00000000-0000-4000-8000-000000000003.md"),
      "AI修订",
      "utf-8",
    );
    await writeFile(
      join(bookDir, "chapters", ".versions", "0002", "1767225604000_manual_00000000-0000-4000-8000-000000000004.md"),
      "人工精修",
      "utf-8",
    );
    // 第 3 章：仅结构中性存档 → unknown（不计入人机分子分母）
    await writeFile(
      join(bookDir, "chapters", ".versions", "0003", "1767225605000_structure_00000000-0000-4000-8000-000000000005.md"),
      "结构留档",
      "utf-8",
    );
  });

  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it("200：按版本来源估算书级/章级 AI 参与度、中性来源隔离、按章号升序", async () => {
    const app = createStudioServer({} as never, root);
    const response = await app.request("/api/v1/books/b1/ai-provenance");
    expect(response.status).toBe(200);
    const report = (await response.json()) as {
      bookTitle: string;
      disclosureLabel: string;
      summary: {
        totalChapters: number;
        attributedChapters: number;
        humanOnlyChapters: number;
        aiAssistedChapters: number;
        unknownChapters: number;
        aiVersionEvents: number;
        manualVersionEvents: number;
        neutralVersionEvents: number;
        estimatedAiRatio: number | null;
        estimatedAiWordRatio: number | null;
      };
      chapters: Array<{ number: number; classification: string; aiRatio: number | null }>;
    };
    expect(report.bookTitle).toBe("人机共写");
    expect(report.disclosureLabel).toBe("ai_assisted");
    expect(report.summary).toMatchObject({
      totalChapters: 3,
      attributedChapters: 2,
      humanOnlyChapters: 1,
      aiAssistedChapters: 1,
      unknownChapters: 1,
      aiVersionEvents: 2,
      manualVersionEvents: 2,
      neutralVersionEvents: 1,
      estimatedAiRatio: 0.5,
      estimatedAiWordRatio: 0.1667,
    });
    expect(report.chapters.map((c) => [c.number, c.classification, c.aiRatio])).toEqual([
      [1, "human_only", 0],
      [2, "ai_assisted", 0.6667],
      [3, "unknown", null],
    ]);
  });

  it("404 书缺失 + 400 非法 bookId（与 books/:id 同契约）", async () => {
    const app = createStudioServer({} as never, root);
    const missing = await app.request("/api/v1/books/missing/ai-provenance");
    expect(missing.status).toBe(404);
    expect(await missing.json()).toEqual({ error: 'Book "missing" not found' });

    const bad = await app.request("/api/v1/books/bad..id/ai-provenance");
    expect(bad.status).toBe(400);
    expect(await bad.json()).toEqual({
      error: { code: "INVALID_BOOK_ID", message: 'Invalid book ID: "bad..id"' },
    });
  });
});
