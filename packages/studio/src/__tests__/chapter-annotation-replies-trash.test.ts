import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createStudioServer } from "../api/server.js";

/**
 * R103 批三/1803 号：批注回复 + 回收站 + 模糊重定位可选（TS 腿；Rust
 * annotation_replies_trash_route_semantics 同水位镜像）——回复增删（r-NNNNNN
 * 批注内递增）、删除批注迁入回收站边车（chapter-NNNN.annotation-trash.json，
 * R60 惯用形：恢复不覆盖撞 id 409 一个不移）、trash 列表/单项清除/清空、
 * GET ?fuzzy=0 严格呈现面。
 */

const CONTENT = "# 第1章 风起\n\n林动睁开双眼。";

describe("chapter annotation replies + trash（R103 批三/1803 号）", () => {
  let root: string;
  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "r103-replies-trash-"));
    const dir = join(root, "works", "b1", "source", "chapters");
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, "0001_风起.md"), CONTENT, "utf-8");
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

  const runtimeDir = () => join(root, "works", "b1", "source", "story", "runtime");

  /** 建一条批注（默认 quote=林动睁开双眼）。 */
  const createAnnotation = async (quote = "林动睁开双眼") => {
    const response = await req("POST", "/api/v1/books/b1/chapters/1/annotations", {
      content: "节奏可以再紧一点",
      quote,
      prefix: "# 第1章 风起\n\n",
      suffix: "",
      start: 10,
      end: 16,
    });
    expect(response.status).toBe(201);
    return (await response.json()) as { item: { id: string }; revision: number };
  };

  it("回复：POST 201 递增 r-NNNNNN / GET 列表 / 删除 / 校验与 404 双端同文", async () => {
    const created = await createAnnotation();
    expect(created.item.id).toBe("a-000001");

    const first = await req(
      "POST",
      "/api/v1/books/b1/chapters/1/annotations/a-000001/replies",
      { content: "已改，下次注意" },
    );
    expect(first.status).toBe(201);
    const firstBody = (await first.json()) as {
      item: { id: string; replies: Array<{ id: string; content: string }> };
      reply: { id: string };
      revision: number;
    };
    expect(firstBody.reply.id).toBe("r-000001");
    expect(firstBody.item.replies).toHaveLength(1);
    expect(firstBody.revision).toBe(2);

    const second = await req(
      "POST",
      "/api/v1/books/b1/chapters/1/annotations/a-000001/replies",
      { content: "补一条" },
    );
    expect(((await second.json()) as { reply: { id: string } }).reply.id).toBe("r-000002");

    // 列表读取面（annotateView 派生携带 replies）。
    const listed = await req("GET", "/api/v1/books/b1/chapters/1/annotations");
    const listedBody = (await listed.json()) as {
      items: Array<{ id: string; replies: Array<{ id: string }> }>;
    };
    expect(listedBody.items[0]!.replies.map((reply) => reply.id)).toEqual(["r-000001", "r-000002"]);

    // 删除回复 + revision 冲突 409 同族。
    const conflict = await req(
      "DELETE",
      "/api/v1/books/b1/chapters/1/annotations/a-000001/replies/r-000002?expectedRevision=99",
    );
    expect(conflict.status).toBe(409);
    expect((await conflict.json()) as { code: string }).toMatchObject({
      code: "ANNOTATION_REVISION_CONFLICT",
    });
    const removed = await req(
      "DELETE",
      "/api/v1/books/b1/chapters/1/annotations/a-000001/replies/r-000002",
    );
    expect(removed.status).toBe(200);
    expect((await removed.json()) as Record<string, unknown>).toMatchObject({
      ok: true,
      revision: 4,
      removedId: "r-000002",
    });

    // 校验双端同文 + 批注缺失 404 + 回复缺失 404。
    const empty = await req("POST", "/api/v1/books/b1/chapters/1/annotations/a-000001/replies", {
      content: "",
    });
    expect(empty.status).toBe(400);
    expect(((await empty.json()) as { error: string }).error).toBe(
      "annotation reply must not be empty",
    );
    const tooLong = await req("POST", "/api/v1/books/b1/chapters/1/annotations/a-000001/replies", {
      content: "改".repeat(2001),
    });
    expect(((await tooLong.json()) as { error: string }).error).toBe(
      "annotation reply exceeds 2000 code units",
    );
    const missingAnnotation = await req(
      "POST",
      "/api/v1/books/b1/chapters/1/annotations/a-000009/replies",
      { content: "x" },
    );
    expect(missingAnnotation.status).toBe(404);
    expect(((await missingAnnotation.json()) as { error: string }).error).toBe(
      "Annotation a-000009 not found",
    );
    const missingReply = await req(
      "DELETE",
      "/api/v1/books/b1/chapters/1/annotations/a-000001/replies/r-000009",
    );
    expect(((await missingReply.json()) as { error: string }).error).toBe("Reply r-000009 not found");
  });

  it("删除批注迁入回收站：trash 边车条目 + 列表 + 恢复成功（id/状态保留）", async () => {
    const created = await createAnnotation();
    // 先解决再删——恢复后状态必须原样保留。
    await req("PATCH", "/api/v1/books/b1/chapters/1/annotations/a-000001", {
      status: "resolved",
    });

    const removed = await req("DELETE", "/api/v1/books/b1/chapters/1/annotations/a-000001");
    expect(removed.status).toBe(200);
    expect((await removed.json()) as Record<string, unknown>).toMatchObject({
      ok: true,
      revision: 3,
      removedId: "a-000001",
    });
    // 批注列表空；trash 边车文件落盘且有条目（必红变异 V2 目标：不迁移则此断言红）。
    const listed = await req("GET", "/api/v1/books/b1/chapters/1/annotations");
    expect(((await listed.json()) as { items: unknown[] }).items).toHaveLength(0);
    const trashText = await readFile(
      join(runtimeDir(), "chapter-0001.annotation-trash.json"),
      "utf-8",
    );
    expect(trashText).toContain("a-000001");
    expect(trashText).toContain("trashedAt");

    const trashListed = await req("GET", "/api/v1/books/b1/chapters/1/annotations/trash");
    expect(trashListed.status).toBe(200);
    const trashBody = (await trashListed.json()) as {
      revision: number;
      items: Array<{ item: { id: string; status: string; resolution: { mode: string } | null }; trashedAt: string }>;
    };
    expect(trashBody.revision).toBe(1);
    expect(trashBody.items).toHaveLength(1);
    expect(trashBody.items[0]!.item.id).toBe("a-000001");
    expect(trashBody.items[0]!.item.status).toBe("resolved");
    expect(trashBody.items[0]!.trashedAt).toBeTypeOf("string");

    // 恢复成功：id/状态保留、trash 清空、两 revision 递增。
    const restored = await req(
      "POST",
      "/api/v1/books/b1/chapters/1/annotations/trash/a-000001/restore",
    );
    expect(restored.status).toBe(200);
    const restoredBody = (await restored.json()) as {
      ok: boolean;
      revision: number;
      restoredId: string;
      item: { id: string; status: string };
    };
    expect(restoredBody).toMatchObject({
      ok: true,
      revision: 4,
      restoredId: "a-000001",
    });
    expect(restoredBody.item.status).toBe("resolved");
    const afterTrash = await req("GET", "/api/v1/books/b1/chapters/1/annotations/trash");
    expect(((await afterTrash.json()) as { revision: number; items: unknown[] })).toMatchObject({
      revision: 2,
      items: [],
    });
  });

  it("恢复不覆盖：撞现存 id → 409 ANNOTATION_TRASH_RESTORE_CONFLICT 且 trash 一个不移（必红变异 V3 目标）", async () => {
    await createAnnotation();
    await req("DELETE", "/api/v1/books/b1/chapters/1/annotations/a-000001");
    // 现实场景：书从备份回写产生同 id 批注（绕路由直写边车夹具）。
    const now = "2026-12-07T00:00:00.000Z";
    await mkdir(runtimeDir(), { recursive: true });
    await writeFile(
      join(runtimeDir(), "chapter-0001.annotations.json"),
      JSON.stringify({
        version: 1,
        revision: 9,
        chapter: 1,
        items: [
          {
            id: "a-000001",
            status: "pending",
            content: "备份回写的同 id 批注",
            anchor: { quote: "林动睁开双眼", prefix: "", suffix: "", start: 10, end: 16 },
            basedOnHash: "0123456789abcdef",
            createdAt: now,
            resolvedAt: null,
            resolution: null,
            replies: [],
          },
        ],
      }),
      "utf-8",
    );
    const response = await req(
      "POST",
      "/api/v1/books/b1/chapters/1/annotations/trash/a-000001/restore",
    );
    expect(response.status).toBe(409);
    expect((await response.json()) as Record<string, unknown>).toMatchObject({
      code: "ANNOTATION_TRASH_RESTORE_CONFLICT",
      error: "Annotation a-000001 already exists",
    });
    // 一个不移：trash 仍有该条目；现存批注未被覆盖。
    const trashListed = await req("GET", "/api/v1/books/b1/chapters/1/annotations/trash");
    expect(((await trashListed.json()) as { items: unknown[] }).items).toHaveLength(1);
    const listed = await req("GET", "/api/v1/books/b1/chapters/1/annotations");
    const listedBody = (await listed.json()) as { items: Array<{ content: string }> };
    expect(listedBody.items[0]!.content).toBe("备份回写的同 id 批注");
  });

  it("trash 单项清除与清空（purge 只清现存）+ 404 同文", async () => {
    await createAnnotation();
    await req("DELETE", "/api/v1/books/b1/chapters/1/annotations/a-000001");
    const removed = await req(
      "DELETE",
      "/api/v1/books/b1/chapters/1/annotations/trash/a-000001",
    );
    expect(removed.status).toBe(200);
    expect((await removed.json()) as Record<string, unknown>).toMatchObject({
      ok: true,
      revision: 2,
      removedId: "a-000001",
    });
    const again = await req("DELETE", "/api/v1/books/b1/chapters/1/annotations/trash/a-000001");
    expect(again.status).toBe(404);
    expect(((await again.json()) as { error: string }).error).toBe(
      "Trashed annotation a-000001 not found",
    );
    const missing = await req(
      "POST",
      "/api/v1/books/b1/chapters/1/annotations/trash/a-000001/restore",
    );
    expect(((await missing.json()) as { error: string }).error).toBe(
      "Trashed annotation a-000001 not found",
    );

    // purge：两条进站后清空（purgedCount=2、trash 空表）。
    // 注：trash 已清空 → 新建批注编号从 a-000001 重新起。
    await createAnnotation();
    await createAnnotation();
    const first = await req("DELETE", "/api/v1/books/b1/chapters/1/annotations/a-000001");
    expect(first.status).toBe(200);
    const second = await req("DELETE", "/api/v1/books/b1/chapters/1/annotations/a-000002");
    expect(second.status).toBe(200);
    const purged = await req("POST", "/api/v1/books/b1/chapters/1/annotations/trash/purge");
    expect(purged.status).toBe(200);
    expect((await purged.json()) as Record<string, unknown>).toMatchObject({
      ok: true,
      purgedCount: 2,
    });
    const trashListed = await req("GET", "/api/v1/books/b1/chapters/1/annotations/trash");
    expect(((await trashListed.json()) as { items: unknown[] }).items).toHaveLength(0);
  });

  it("模糊重定位可选：默认 fuzzy；?fuzzy=0 → missing（stale 不受影响）", async () => {
    // quote 整体不在正文、头部 12 码元恰一次命中 → fuzzy 态（引文尾段被改写）。
    await req("POST", "/api/v1/books/b1/chapters/1/annotations", {
      content: "指向夜色的模糊锚",
      quote: "远处的灯火在夜色里明明灭灭摇曳",
      prefix: "",
      suffix: "",
      start: 14,
      end: 29,
    });
    // 正文：头 12 码元「远处的灯火在夜色里明明灭」恰一次命中，引文尾段不同。
    const drifted = "# 第1章 风起\n\n城睡了。远处的灯火在夜色里明明灭亮着。";
    await writeFile(join(root, "works", "b1", "source", "chapters", "0001_风起.md"), drifted, "utf-8");

    const defaultView = await req("GET", "/api/v1/books/b1/chapters/1/annotations");
    const defaultBody = (await defaultView.json()) as {
      items: Array<{ location: { status: string; start: number }; stale: boolean }>;
    };
    expect(defaultBody.items[0]!.location.status).toBe("fuzzy");
    expect(defaultBody.items[0]!.location.start).toBe(14);

    const strictView = await req("GET", "/api/v1/books/b1/chapters/1/annotations?fuzzy=0");
    const strictBody = (await strictView.json()) as {
      items: Array<{ location: { status: string; start: number }; stale: boolean }>;
    };
    expect(strictBody.items[0]!.location.status).toBe("missing");
    expect(strictBody.items[0]!.location.start).toBe(14);
    // stale 派生不受 strict 影响。
    expect(defaultBody.items[0]!.stale).toBe(strictBody.items[0]!.stale);
  });
});
