import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { syncWorkSourceArtifacts } from "@actalk/inkos-core";
import { parseAiDisclosureMarkdownFrontmatter } from "@actalk/inkos-core/state/ai-provenance";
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
      join(root, "inkos.json"),
      JSON.stringify({ name: "r84-test", version: "0.1.0", language: "zh" }),
      "utf-8",
    );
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
    // 同步写齐章正文供 R84 批二导出五格式测试使用
    await writeFile(join(bookDir, "chapters", "0001_山门.md"), "# 山门\n\n山门初开。", "utf-8");
    await writeFile(join(bookDir, "chapters", "0002_渡口.md"), "# 渡口\n\n江风微凉。", "utf-8");
    await writeFile(join(bookDir, "chapters", "0003_拆章.md"), "# 拆章\n\n结构留档。", "utf-8");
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

  it("R84 批二：GET /export?includeAiDisclosure=true 覆盖 md/docx/epub/md-zip/txt 五格式且关开关零变化", async () => {
    const app = createStudioServer({} as never, root);

    // 1) md：关闭无 frontmatter；开启写入且可无损读回
    const mdOff = await app.request("/api/v1/books/b1/export?format=md");
    expect(mdOff.status).toBe(200);
    expect((await mdOff.text()).startsWith("---\n")).toBe(false);

    const mdOn = await app.request("/api/v1/books/b1/export?format=md&includeAiDisclosure=true");
    expect(mdOn.status).toBe(200);
    const mdOnText = await mdOn.text();
    const parsedMd = parseAiDisclosureMarkdownFrontmatter(mdOnText);
    expect(parsedMd).toEqual({
      label: "ai_assisted",
      contentProducer: "InkOS Desktop",
      produceId: "b1",
      estimatedAiRatio: 0.5,
      estimatedAiWordRatio: expect.any(Number),
      chapterCount: 3,
      methodology: "version-source-attribution-v1",
    });

    // 2) docx（STORE 零压缩）：关闭不含 docProps/custom.xml；开启写入 5-part 自定义属性
    const docxOff = await app.request("/api/v1/books/b1/export?format=docx");
    const docxOffRaw = Buffer.from(await docxOff.arrayBuffer()).toString("utf-8");
    expect(docxOffRaw).not.toContain("docProps/custom.xml");

    const docxOn = await app.request("/api/v1/books/b1/export?format=docx&includeAiDisclosure=true");
    expect(docxOn.status).toBe(200);
    const docxOnRaw = Buffer.from(await docxOn.arrayBuffer()).toString("utf-8");
    expect(docxOnRaw).toContain("docProps/custom.xml");
    expect(docxOnRaw).toContain("inkos:aiDisclosureLabel");
    expect(docxOnRaw).toContain(">ai_assisted</vt:lpwstr>");

    // 3) epub：200 且返回有效 zip（OPF 元数据逐条解析见 core 测试）
    const epubOn = await app.request("/api/v1/books/b1/export?format=epub&includeAiDisclosure=true");
    expect(epubOn.status).toBe(200);
    const epubBytes = new Uint8Array(await epubOn.arrayBuffer());
    expect(epubBytes[0]).toBe(0x50);
    expect(epubBytes[1]).toBe(0x4b);

    // 4) md-zip：200 且含 ai-disclosure.json 条目名
    const zipOn = await app.request("/api/v1/books/b1/export?format=md-zip&includeAiDisclosure=true");
    expect(zipOn.status).toBe(200);
    const zipRaw = Buffer.from(await zipOn.arrayBuffer()).toString("latin1");
    expect(zipRaw).toContain("ai-disclosure.json");

    // 5) txt：正文零污染，响应头 X-Inkos-Ai-Disclosure 携带伴随清单 Base64 JSON
    const txtOn = await app.request("/api/v1/books/b1/export?format=txt&includeAiDisclosure=true");
    expect(txtOn.status).toBe(200);
    const txtBody = await txtOn.text();
    expect(txtBody).not.toContain("ai_disclosure_label");
    const headerB64 = txtOn.headers.get("X-Inkos-Ai-Disclosure");
    expect(headerB64).toBeTruthy();
    const decoded = JSON.parse(Buffer.from(headerB64!, "base64").toString("utf-8")) as {
      label: string;
      produceId: string;
    };
    expect(decoded.label).toBe("ai_assisted");
    expect(decoded.produceId).toBe("b1");

    // 6) POST /export-save (txt + includeAiDisclosure=true) 落盘伴随文件（先注册 work artifacts）
    await syncWorkSourceArtifacts({ projectRoot: root, workId: "b1", accept: true });
    const saved = await app.request("/api/v1/books/b1/export-save", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ format: "txt", includeAiDisclosure: true }),
    });
    expect(saved.status).toBe(200);
    const savedBody = (await saved.json()) as {
      ok: boolean;
      path: string;
      companionDisclosurePath?: string;
    };
    expect(savedBody.companionDisclosurePath).toBe(`${savedBody.path}.ai-disclosure.json`);
    const diskCompanion = await readFile(savedBody.companionDisclosurePath!, "utf-8");
    expect(diskCompanion).toContain('"label": "ai_assisted"');
  });
});
