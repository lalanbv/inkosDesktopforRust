import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createStudioServer } from "../api/server.js";

/**
 * R96 批二（1741 号）：出稿清单端点（TS 腿；Rust books_state_routes
 * `export_manifest` 镜像同水位测试）。组织语义单源=projectVolumeGroups；
 * 卷序/空卷保留/默认卷殿后/组内章升序/章题回填；书缺失 404 同 books/:id 文案。
 */
describe("GET /api/v1/books/:id/export-manifest（R96 批二/1741 号）", () => {
  let root: string;
  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "r96-manifest-"));
    const bookDir = join(root, "works", "b1", "source");
    await mkdir(join(bookDir, "chapters"), { recursive: true });
    await mkdir(join(root, ".inkos"), { recursive: true });
    await writeFile(
      join(root, "works", "b1", "work.json"),
      JSON.stringify({
        version: 2, id: "b1", title: "风起之卷", profileId: "longform-novel",
        language: "zh", status: "draft", lineage: [], artifacts: [], metadata: {},
        createdAt: "2026-11-22T00:00:00.000Z", updatedAt: "2026-11-22T00:00:00.000Z",
      }),
      "utf-8",
    );
    await writeFile(
      join(bookDir, "book.json"),
      JSON.stringify({
        id: "b1", title: "风起之卷", platform: "other", genre: "xuanhuan",
        status: "active", targetChapters: 8, chapterWordCount: 1600, language: "zh",
        createdAt: "2026-11-22T00:00:00.000Z", updatedAt: "2026-11-22T00:00:00.000Z",
        writing: {
          volumes: [
            { id: "v2", title: "第二卷", order: 2 },
            { id: "v1", title: "第一卷", order: 1 },
          ],
        },
      }),
      "utf-8",
    );
    await writeFile(
      join(bookDir, "chapters", "index.json"),
      JSON.stringify([
        { number: 2, title: "灯下", status: "approved", wordCount: 100, createdAt: "2026-11-30T00:00:00Z", updatedAt: "2026-11-30T00:00:00Z", auditIssues: [], lengthWarnings: [], volumeId: "v1" },
        { number: 1, title: "风起", status: "approved", wordCount: 120, createdAt: "2026-11-30T00:00:00Z", updatedAt: "2026-11-30T00:00:00Z", auditIssues: [], lengthWarnings: [], volumeId: "v1" },
        { number: 3, title: "渡口", status: "approved", wordCount: 90, createdAt: "2026-11-30T00:00:00Z", updatedAt: "2026-11-30T00:00:00Z", auditIssues: [], lengthWarnings: [] },
      ]),
      "utf-8",
    );
  });
  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it("清单形态：卷序/空卷保留/默认卷殿后/组内章升序/章题回填", async () => {
    const app = createStudioServer({} as never, root);
    const response = await app.request("/api/v1/books/b1/export-manifest");
    expect(response.status).toBe(200);
    const manifest = (await response.json()) as {
      bookTitle: string;
      volumes: Array<{
        volumeId: string | null;
        title: string | null;
        chapters: Array<{ number: number; title: string }>;
      }>;
    };
    expect(manifest.bookTitle).toBe("风起之卷");
    // projectVolumeGroups 语义：全部已定义卷按 order 升序（含空卷）+ 未分组章归默认卷殿后
    expect(manifest.volumes).toHaveLength(3);
    const [v1, v2, ungrouped] = manifest.volumes;
    expect(v1).toEqual({
      volumeId: "v1",
      title: "第一卷",
      chapters: [
        { number: 1, title: "风起" },
        { number: 2, title: "灯下" },
      ],
    });
    expect(v2).toEqual({ volumeId: "v2", title: "第二卷", chapters: [] });
    expect(ungrouped).toEqual({
      volumeId: null,
      title: null,
      chapters: [{ number: 3, title: "渡口" }],
    });
  });

  it("书缺失 → 404 同 books/:id 文案；非法 bookId → 400（1744）", async () => {
    const app = createStudioServer({} as never, root);
    const response = await app.request("/api/v1/books/missing/export-manifest");
    expect(response.status).toBe(404);
    const body = (await response.json()) as { error: string };
    expect(body.error).toContain("missing");

    const bad = await app.request("/api/v1/books/bad..id/export-manifest");
    expect(bad.status).toBe(400);
    const badBody = (await bad.json()) as { error: { code: string; message: string } };
    expect(badBody.error).toEqual({
      code: "INVALID_BOOK_ID",
      message: 'Invalid book ID: "bad..id"',
    });
  });

  it("golden 导出清单向量可读", async () => {
    const golden = JSON.parse(
      await readFile(
        join(dirname(fileURLToPath(import.meta.url)), "../../../core/src/__tests__/golden/export-manifest-vectors.json"),
        "utf-8",
      ),
    ) as { expectedManifest: { bookTitle: string; volumes: unknown[] } };
    expect(golden.expectedManifest.volumes.length).toBe(3);
  });
});
