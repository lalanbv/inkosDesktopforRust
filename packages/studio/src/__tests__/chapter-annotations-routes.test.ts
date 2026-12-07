import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createStudioServer } from "../api/server.js";

/**
 * R103 批一/1799 号：批注 CRUD 端点语义（TS 腿；Rust books_state_routes
 * annotations_crud_route_semantics 同水位镜像）——空表起步 → POST 201 →
 * GET 派生 location/stale → PATCH 解决 → revision 冲突 409 → DELETE；
 * 边车落盘 story/runtime/chapter-NNNN.annotations.json。
 */
describe("chapter annotations CRUD（R103 批一/1799 号）", () => {
  let root: string;
  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "r103-annotations-"));
    const dir = join(root, "works", "b1", "source", "chapters");
    await mkdir(dir, { recursive: true });
    await writeFile(
      join(dir, "0001_风起.md"),
      "# 第1章 风起\n\n林动睁开双眼。",
      "utf-8",
    );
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

  it("空表起步 → POST 201 → 边车按章落盘", async () => {
    const empty = await req("GET", "/api/v1/books/b1/chapters/1/annotations");
    expect(empty.status).toBe(200);
    const emptyBody = (await empty.json()) as { revision: number; items: unknown[]; staleCount: number };
    expect(emptyBody).toMatchObject({ revision: 0, staleCount: 0 });
    expect(emptyBody.items).toHaveLength(0);

    const created = await req("POST", "/api/v1/books/b1/chapters/1/annotations", {
      content: "节奏可以再紧一点",
      quote: "林动睁开双眼",
      prefix: "# 第1章 风起\n\n",
      suffix: "",
      start: 10,
      end: 16,
    });
    expect(created.status).toBe(201);
    const createBody = (await created.json()) as {
      item: { id: string; status: string; basedOnHash: string };
      revision: number;
    };
    expect(createBody.item.id).toBe("a-000001");
    expect(createBody.item.status).toBe("pending");
    expect(createBody.item.basedOnHash).toHaveLength(16);
    expect(createBody.revision).toBe(1);

    const { readFile } = await import("node:fs/promises");
    const sidecar = await readFile(
      join(root, "works", "b1", "source", "story", "runtime", "chapter-0001.annotations.json"),
      "utf-8",
    );
    expect(sidecar.trimEnd().endsWith("}")).toBe(true);
  });

  it("quote 空校验 400 双端同文；章缺失 404", async () => {
    const bad = await req("POST", "/api/v1/books/b1/chapters/1/annotations", {
      content: "x",
      quote: "",
    });
    expect(bad.status).toBe(400);
    expect(((await bad.json()) as { error: string }).error).toBe(
      "annotation quote must not be empty",
    );

    const missing = await req("GET", "/api/v1/books/b1/chapters/7/annotations");
    expect(missing.status).toBe(404);
    expect(((await missing.json()) as { error: string }).error).toBe(
      "Chapter 7 not found.",
    );
  });

  it("GET 派生 location=exact + stale 随正文漂移；PATCH/DELETE/revision 409", async () => {
    await req("POST", "/api/v1/books/b1/chapters/1/annotations", {
      content: "节奏可以再紧一点",
      quote: "林动睁开双眼",
      prefix: "# 第1章 风起\n\n",
      suffix: "",
      start: 10,
      end: 16,
    });

    const first = await req("GET", "/api/v1/books/b1/chapters/1/annotations");
    const firstBody = (await first.json()) as {
      items: Array<{ location: { status: string; start: number }; stale: boolean }>;
      staleCount: number;
    };
    expect(firstBody.items[0]!.location).toMatchObject({ status: "exact", start: 10 });
    expect(firstBody.items[0]!.stale).toBe(false);
    expect(firstBody.staleCount).toBe(0);

    // 正文前移 quote（插入三码元）→ stale=true 且 exact 重定位到 13。
    const { writeFile } = await import("node:fs/promises");
    await writeFile(
      join(root, "works", "b1", "source", "chapters", "0001_风起.md"),
      "# 第1章 风起\n\n楔子。林动睁开双眼。",
      "utf-8",
    );
    const drifted = await req("GET", "/api/v1/books/b1/chapters/1/annotations");
    const driftedBody = (await drifted.json()) as {
      items: Array<{ location: { status: string; start: number }; stale: boolean }>;
      staleCount: number;
    };
    expect(driftedBody.items[0]!.stale).toBe(true);
    expect(driftedBody.staleCount).toBe(1);
    expect(driftedBody.items[0]!.location).toMatchObject({ status: "exact", start: 13 });

    const conflict = await req(
      "PATCH",
      "/api/v1/books/b1/chapters/1/annotations/a-000001",
      { status: "resolved", expectedRevision: 99 },
    );
    expect(conflict.status).toBe(409);
    expect((await conflict.json()) as { code: string }).toMatchObject({
      code: "ANNOTATION_REVISION_CONFLICT",
    });

    const resolved = await req(
      "PATCH",
      "/api/v1/books/b1/chapters/1/annotations/a-000001",
      { status: "resolved" },
    );
    expect(resolved.status).toBe(200);
    const resolvedBody = (await resolved.json()) as {
      item: { status: string; resolution: { mode: string } | null; resolvedAt: string | null };
      revision: number;
    };
    expect(resolvedBody.item).toMatchObject({ status: "resolved", resolution: { mode: "manual" } });
    expect(resolvedBody.item.resolvedAt).toBeTypeOf("string");
    expect(resolvedBody.revision).toBe(2);

    const removed = await req("DELETE", "/api/v1/books/b1/chapters/1/annotations/a-000001");
    expect(removed.status).toBe(200);
    expect((await removed.json()) as Record<string, unknown>).toMatchObject({
      ok: true,
      revision: 3,
      removedId: "a-000001",
    });

    const gone = await req("DELETE", "/api/v1/books/b1/chapters/1/annotations/a-000009");
    expect(gone.status).toBe(404);
    expect(((await gone.json()) as { error: string }).error).toBe(
      "Annotation a-000009 not found",
    );
  });

  it("basedOnHash 显式传入时保存原样（编辑未保存稿场景）", async () => {
    const created = await req("POST", "/api/v1/books/b1/chapters/1/annotations", {
      content: "错字",
      quote: "林动睁开双眼",
      basedOnHash: "0123456789abcdef",
    });
    const body = (await created.json()) as { item: { basedOnHash: string } };
    expect(body.item.basedOnHash).toBe("0123456789abcdef");
  });

  it("损坏边车宽松读兜默认空表（1799 审查轮 A：形态错误不得 500）", async () => {
    const { mkdir, writeFile } = await import("node:fs/promises");
    const runtimeDir = join(root, "works", "b1", "source", "story", "runtime");
    await mkdir(runtimeDir, { recursive: true });
    await writeFile(
      join(runtimeDir, "chapter-0001.annotations.json"),
      JSON.stringify({ version: 1, revision: 4, chapter: 1, items: "not-an-array" }),
      "utf-8",
    );
    const response = await req("GET", "/api/v1/books/b1/chapters/1/annotations");
    expect(response.status).toBe(200);
    expect((await response.json()) as Record<string, unknown>).toMatchObject({
      revision: 0,
      staleCount: 0,
    });
    const broken = await req("POST", "/api/v1/books/b1/chapters/1/annotations", {
      content: "重新起步",
      quote: "林动睁开双眼",
    });
    expect(broken.status).toBe(201);
    expect(((await broken.json()) as { revision: number }).revision).toBe(1);
  });

  it("expectedRevision 类型不符形态（负数/浮点/字符串）→ 409（1799 审查轮 B）", async () => {
    await req("POST", "/api/v1/books/b1/chapters/1/annotations", {
      content: "节奏",
      quote: "林动睁开双眼",
    });
    for (const bad of [-1, 12.5, "99"]) {
      const response = await req(
        "PATCH",
        "/api/v1/books/b1/chapters/1/annotations/a-000001",
        { status: "resolved", expectedRevision: bad },
      );
      expect(response.status).toBe(409);
      expect((await response.json()) as { code: string }).toMatchObject({
        code: "ANNOTATION_REVISION_CONFLICT",
      });
    }
  });

  it("DELETE query expectedRevision 形态对齐（1801 审查轮 G）", async () => {
    await req("POST", "/api/v1/books/b1/chapters/1/annotations", {
      content: "节奏",
      quote: "林动睁开双眼",
    });
    // 超大数字串：合法数字即比较 → 409（与 Rust parse::<u64> 对齐）。
    const overflow = await req(
      "DELETE",
      "/api/v1/books/b1/chapters/1/annotations/a-000001?expectedRevision=4294967296",
    );
    expect(overflow.status).toBe(409);
    expect((await overflow.json()) as { code: string }).toMatchObject({
      code: "ANNOTATION_REVISION_CONFLICT",
    });
    // 负数/非数字：两腿同为「跳过校验」→ 200 正常删除。
    const negative = await req(
      "DELETE",
      "/api/v1/books/b1/chapters/1/annotations/a-000001?expectedRevision=-1",
    );
    expect(negative.status).toBe(200);
    expect((await negative.json()) as Record<string, unknown>).toMatchObject({
      ok: true,
      removedId: "a-000001",
    });
  });
});
