import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createStudioServer } from "../api/server.js";

/**
 * R64 批二/1703 号：POST /api/v1/books/:id/check 独立检查端点（v1=sensitive
 * 维度）——契约镜像 engine-rs books_routes::check（duel 对跑双腿逐键一致；
 * books_routes oneshot 组 + 共享 golden 双端同读）。
 * 本文件把状态码、响应体形态（含 repairScope:null）与 book_rules.json 咬合、
 * 语言三态钉成 studio 腿回归面（route-coverage-guard 1664：新增路由必须有
 * 可达断言）。校验次序：缺 content 400 先于无书 404（workspace brief 1668
 * 同序，两腿一致）。
 */
describe("POST /api/v1/books/:id/check (R64 批二/1703)", () => {
  let root: string;
  let app: ReturnType<typeof createStudioServer>;
  const J = { "Content-Type": "application/json" };
  const call = async (path: string, body?: unknown) => {
    const res = await app.request(path, {
      method: "POST",
      headers: J,
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: res.status, body: (await res.json().catch(() => null)) as any };
  };

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "sensitive-check-"));
    app = createStudioServer({} as never, root);
  });
  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  const writeBook = async (language = "zh") => {
    const sourceDir = join(root, "works", "b1", "source");
    await mkdir(join(sourceDir, "chapters"), { recursive: true });
    await writeFile(
      join(sourceDir, "book.json"),
      JSON.stringify({
        id: "b1", title: "镜花水月", platform: "qidian", genre: "xuanhuan", status: "active",
        targetChapters: 12, chapterWordCount: 3000, language,
        createdAt: "2026-11-28T00:00:00.000Z", updatedAt: "2026-11-28T00:00:00.000Z",
      }),
      "utf-8",
    );
    return sourceDir;
  };

  it("缺 content 400（先于存在性）；无书 404", async () => {
    await writeBook();
    expect(await call("/api/v1/books/b1/check", {})).toMatchObject({
      status: 400,
      body: { error: "content is required" },
    });
    expect(await call("/api/v1/books/b1/check", { language: "zh" })).toMatchObject({
      status: 400,
    });
    expect(await call("/api/v1/books/ghost/check", { content: "正文" })).toMatchObject({
      status: 404,
      body: { error: 'Book "ghost" not found' },
    });
    // 无书+缺 content：仍是 400（校验先于存在性）。
    expect(await call("/api/v1/books/ghost/check", {})).toMatchObject({ status: 400 });
  });

  it("命中面：内置 block→critical+ok=false+repairScope null；book_rules.json 自定义词咬合", async () => {
    const sourceDir = await writeBook();
    await mkdir(join(sourceDir, "story"), { recursive: true });
    await writeFile(
      join(sourceDir, "story", "book_rules.json"),
      JSON.stringify({ sensitiveWords: ["灵气紊乱"] }),
      "utf-8",
    );
    const hit = await call("/api/v1/books/b1/check", {
      content: "他提到了文革，随后灵气紊乱。",
    });
    expect(hit.status).toBe(200);
    expect(hit.body.ok).toBe(false);
    expect(hit.body.issues[0]).toEqual({
      severity: "critical",
      category: "敏感词",
      description: "检测到政治敏感词：\"文革\"×1",
      suggestion: "必须删除或替换政治敏感词，否则无法发布",
      repairScope: null,
    });
    expect(hit.body.issues[1]).toMatchObject({ severity: "warning" });
    expect(hit.body.matches).toEqual([
      { word: "文革", count: 1, severity: "block" },
      { word: "灵气紊乱", count: 1, severity: "warn" },
    ]);
  });

  it("干净内容 ok=true；语言三态：请求覆盖 > book.json language", async () => {
    await writeBook("zh");
    const clean = await call("/api/v1/books/b1/check", { content: "平凡的一天，少年在山间赶路。" });
    expect(clean).toMatchObject({ status: 200, body: { ok: true, issues: [], matches: [] } });

    const en = await call("/api/v1/books/b1/check", { content: "他提到了文革。", language: "en" });
    expect(en.body.issues[0].category).toBe("Sensitive terms");
    await writeBook("en");
    const bookEn = await call("/api/v1/books/b1/check", { content: "他提到了文革。" });
    expect(bookEn.body.issues[0].category).toBe("Sensitive terms");
    const zh = await call("/api/v1/books/b1/check", { content: "他提到了文革。", language: "zh" });
    expect(zh.body.issues[0].category).toBe("敏感词");
  });

  it("R89/1752：includeChineseChecks 缺省不附 chineseHits；开启后返回成语误写与名册/显式专名命中且不置 ok=false", async () => {
    const sourceDir = await writeBook("zh");
    await mkdir(join(sourceDir, "story"), { recursive: true });
    await writeFile(
      join(sourceDir, "story", "entity_roster.md"),
      "## entity-1\n- name: 林动\n- kind: person\n- registeredAt: 1700000000\n",
      "utf-8",
    );

    const off = await call("/api/v1/books/b1/check", {
      content: "灵动做事一意一意，林云在旁沉默。",
    });
    expect(off.status).toBe(200);
    expect("chineseHits" in off.body).toBe(false);

    const fromRoster = await call("/api/v1/books/b1/check", {
      content: "灵动做事一意一意，林云在旁沉默。",
      includeChineseChecks: true,
    });
    expect(fromRoster.status).toBe(200);
    expect(fromRoster.body.ok).toBe(true);
    expect(fromRoster.body.chineseHits).toEqual([
      {
        kind: "idiom",
        fragment: "一意一意",
        expected: "一心一意",
        start: 4,
        end: 8,
        severity: "warning",
      },
      {
        kind: "entity_homophone",
        fragment: "灵动",
        expected: "林动",
        start: 0,
        end: 2,
        severity: "warning",
      },
      {
        kind: "entity_shape",
        fragment: "林云",
        expected: "林动",
        start: 9,
        end: 11,
        severity: "warning",
      },
    ]);

    const explicit = await call("/api/v1/books/b1/check", {
      content: "灵动在山门前止步，清风拂面。",
      includeChineseChecks: true,
      entityNames: ["青峰"],
    });
    expect(explicit.status).toBe(200);
    expect(explicit.body.ok).toBe(true);
    expect(explicit.body.chineseHits).toEqual([
      {
        kind: "entity_homophone",
        fragment: "清风",
        expected: "青峰",
        start: 9,
        end: 11,
        severity: "warning",
      },
    ]);
  });
});
