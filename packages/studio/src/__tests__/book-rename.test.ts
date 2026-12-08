import { describe, expect, it, beforeEach, afterEach } from "vitest";
import { mkdtemp, mkdir, rm, writeFile, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createStudioServer } from "../api/server.js";
import { buildRenameFoundationPayload } from "../pages/BookDetail.js";

// R118/1811 号：书名改名面（PUT /api/v1/books/:id 的 title 键）——trim 后
// 非空落盘 book.json（id/目录名不变=无幽灵树）；空串/纯空白 400 同文同码
// （Rust update_book 同契约，双端测试各自锁）。

describe("PUT books/:id title 改名面（R118/1811 号）", () => {
  let root: string;
  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "r118-rename-"));
    const bookDir = join(root, "works", "b1", "source");
    await mkdir(join(bookDir, "chapters"), { recursive: true });
    await mkdir(join(bookDir, "story"), { recursive: true });
    await writeFile(
      join(bookDir, "book.json"),
      JSON.stringify({
        id: "b1",
        title: "旧书名",
        genre: "xuanhuan",
        platform: "qidian",
        status: "active",
        targetChapters: 200,
        chapterWordCount: 2000,
        language: "zh",
        createdAt: "2026-12-08T00:00:00.000Z",
        updatedAt: "2026-12-08T00:00:00.000Z",
      }),
      "utf-8",
    );
    await writeFile(join(bookDir, "chapters", "index.json"), "[]", "utf-8");
  });
  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  const app = () => createStudioServer({} as never, root);
  const req = (method: string, path: string, body?: unknown) =>
    app().request(path, {
      method,
      headers: body === undefined ? undefined : { "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });

  const bookJson = () => readFile(join(root, "works", "b1", "source", "book.json"), "utf-8");

  it("title 落盘 book.json（trim 生效），响应携带新名", async () => {
    const res = await req("PUT", "/api/v1/books/b1", { title: "  镜花新月  " });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { ok: boolean; book: { title: string } };
    expect(body.ok).toBe(true);
    expect(body.book.title).toBe("镜花新月");
    expect((await bookJson())).toContain("镜花新月");
  });

  it("空串/纯空白 400 同文，盘面保持旧名", async () => {
    const res = await req("PUT", "/api/v1/books/b1", { title: "   " });
    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: string }).error).toBe(
      "title must be a non-empty string",
    );
    expect((await bookJson())).toContain("旧书名");
  });

  it("title 缺省=其它键照常更新且不动书名（回归守卫）", async () => {
    const res = await req("PUT", "/api/v1/books/b1", { targetChapters: 300 });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { book: { title: string; targetChapters: number } };
    expect(body.book.title).toBe("旧书名");
    expect(body.book.targetChapters).toBe(300);
  });

  it("非字符串 title（number/null）同 400（TS typeof 守卫）", async () => {
    for (const bad of [42, null]) {
      const res = await req("PUT", "/api/v1/books/b1", { title: bad });
      expect(res.status).toBe(400);
      expect(((await res.json()) as { error: string }).error).toBe(
        "title must be a non-empty string",
      );
    }
  });

  it("1813 D1 端到端咬合：BookDetail 换名重演载荷直打 foundation/revise 必过入参校验（绝非 feedback is required）", async () => {
    const payload = buildRenameFoundationPayload('镜花"{新月}"', false);
    const res = await req("POST", "/api/v1/books/b1/foundation/revise", payload);
    const body = (await res.json()) as { error?: unknown };
    // 夹具未配 inkos.json，合法载荷应跳过 feedback 校验并进入 LLM 配置层（400 LLM_CONFIG_ERROR）；
    // 若载荷退回 1811 初版的 { instruction }，此处会被 "feedback is required" 立即咬红。
    expect(body.error).not.toBe("feedback is required");
    expect(res.status).toBe(400);
    expect(body).toEqual({
      error: { code: "LLM_CONFIG_ERROR", message: expect.any(String) },
    });
  });
});
