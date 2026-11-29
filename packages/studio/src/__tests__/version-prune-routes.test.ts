import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createStudioServer } from "../api/server.js";

/**
 * R67/1712：版本保留两端点（stats/prune）——数量/字节/保留计划；首版恒
 * dry-run 只报告不清理（存量书零行为变化）。engine-rs books_state_routes.rs
 * versions_stats/versions_prune 镜像同水位测试（字节夹具两端同值：UTF-8
 * 中文 3 字节/字）；计划语义由共享 golden version-prune-vectors.json 钉死，
 * 此处只钉端点装配面（参数解析/错误码/字节 join/executed 恒 false）。
 */
describe("version prune routes (R67/1712)", () => {
  let root: string;
  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "version-prune-"));
  });
  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  const v1 = "1767225601000_manual_00000000-0000-4000-8000-000000000001";
  const v2 = "1767225602000_agent_00000000-0000-4000-8000-000000000002";
  const v3 = "1767312001000_revision_00000000-0000-4000-8000-000000000003";
  const sv = "1767225605000_structure_00000000-0000-4000-8000-000000000004";

  const seedVersions = async () => {
    const base = join(root, "works", "b1", "source", "chapters", ".versions");
    await mkdir(join(base, "0001"), { recursive: true });
    await mkdir(join(base, "0002"), { recursive: true });
    // 字节面夹具：UTF-8 中文=3 字节/字（9/18/12/12 → 章一 39、章二 12）。
    await writeFile(join(base, "0001", `${v1}.md`), "正文一", "utf-8");
    await writeFile(join(base, "0001", `${v2}.md`), "正文二字数多", "utf-8");
    await writeFile(join(base, "0001", `${v3}.md`), "次日版本", "utf-8");
    await writeFile(join(base, "0002", `${sv}.md`), "结构存档", "utf-8");
  };

  it("stats：数量/字节/计划 + dry-run 确定性", async () => {
    await seedVersions();
    const app = createStudioServer({} as never, root);
    const url = "/api/v1/books/b1/versions/stats?keepRecent=1&maxPerChapter=4&minKeepPerChapter=1";
    const response = await app.request(url);
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.bookId).toBe("b1");
    expect(body.params).toEqual({ keepRecent: 1, maxPerChapter: 4, minKeepPerChapter: 1 });
    expect(body.chapters).toHaveLength(2);
    // 第1章：asc=[v1,v2,v3]，recent1={v3}，候选 {v1,v2} 同日 keeper=v2 → delete=[v1]。
    expect(body.chapters[0].chapterNumber).toBe(1);
    expect(body.chapters[0].versionCount).toBe(3);
    expect(body.chapters[0].bytes).toBe(39);
    expect(body.chapters[0].deleteIds).toEqual([v1]);
    expect(body.chapters[0].deletableBytes).toBe(9);
    expect(body.chapters[1]).toMatchObject({ chapterNumber: 2, deleteIds: [], bytes: 12 });
    expect(body.totals).toEqual({
      versionCount: 4,
      totalBytes: 51,
      keepCount: 3,
      deleteCount: 1,
      deletableBytes: 9,
    });
    const again = await app.request(url);
    expect(await again.json()).toEqual(body);
  });

  it("prune：executed 恒 false、盘上零删除", async () => {
    await seedVersions();
    const app = createStudioServer({} as never, root);
    const response = await app.request("/api/v1/books/b1/versions/prune", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ keepRecent: 1, maxPerChapter: 4, minKeepPerChapter: 1 }),
    });
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.executed).toBe(false);
    expect(body.reason).toBe("first version reports only; no versions are deleted");
    expect(body.chapters[0].deleteIds).toEqual([v1]);
    const { readFile } = await import("node:fs/promises");
    const base = join(root, "works", "b1", "source", "chapters", ".versions", "0001");
    for (const id of [v1, v2, v3]) {
      expect(await readFile(join(base, `${id}.md`), "utf-8"), `dry-run 不得删 ${id}`).toBeDefined();
    }
  });

  it("400：参数缺/非法消息两腿同文、校验顺序同位", async () => {
    const app = createStudioServer({} as never, root);
    const missing = await app.request("/api/v1/books/b1/versions/stats");
    expect(missing.status).toBe(400);
    expect((await missing.json()).error).toBe(
      "Invalid prune params: minKeepPerChapter must be an integer >= 1",
    );
    const invalid = await app.request("/api/v1/books/b1/versions/prune", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ keepRecent: 1, maxPerChapter: 4, minKeepPerChapter: 0 }),
    });
    expect(invalid.status).toBe(400);
    expect((await invalid.json()).error).toBe(
      "Invalid prune params: minKeepPerChapter must be an integer >= 1",
    );
  });

  it("参数解析=JS Number/Number.isInteger 语义（R67/1713 双腿对拍钉定）", async () => {
    await seedVersions();
    const app = createStudioServer({} as never, root);
    // GET：空串→0、指数→1000、进制字面量→16、尾点→3（Number 语义合法——
    // engine-rs parse::<i64> 曾对这批形态误 400，1713 号修）。
    for (const [raw, expected] of [
      ["", 0],
      ["1e3", 1000],
      ["0x10", 16],
      ["3.", 3],
    ] as const) {
      const response = await app.request(
        `/api/v1/books/b1/versions/stats?keepRecent=${raw}&maxPerChapter=4&minKeepPerChapter=1`,
      );
      expect(response.status, `keepRecent=${raw}`).toBe(200);
      const body = await response.json();
      expect(body.params.keepRecent, `keepRecent=${raw}`).toBe(expected);
    }
    // 非整数形态 → 400 keepRecent 消息（isInteger false）。
    const invalid = await app.request(
      "/api/v1/books/b1/versions/stats?keepRecent=3.5&maxPerChapter=4&minKeepPerChapter=1",
    );
    expect(invalid.status).toBe(400);
    expect((await invalid.json()).error).toBe(
      "Invalid prune params: keepRecent must be an integer >= 0",
    );
    // POST：f64 形态整数（JSON.parse 后即 Number）合法；字符串 "3" 非法
    // （原始值判型不强制转换）；字面 null body → 500（body.keepRecent 属性
    // 访问 TypeError，V8 原话）。
    const floatForm = await app.request("/api/v1/books/b1/versions/prune", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: '{"keepRecent":1,"maxPerChapter":4.0,"minKeepPerChapter":1e0}',
    });
    expect(floatForm.status).toBe(200);
    expect((await floatForm.json()).params).toEqual({
      keepRecent: 1,
      maxPerChapter: 4,
      minKeepPerChapter: 1,
    });
    const stringForm = await app.request("/api/v1/books/b1/versions/prune", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: '{"keepRecent":"3","maxPerChapter":4,"minKeepPerChapter":1}',
    });
    expect(stringForm.status).toBe(400);
    expect((await stringForm.json()).error).toBe(
      "Invalid prune params: keepRecent must be an integer >= 0",
    );
    const nullBody = await app.request("/api/v1/books/b1/versions/prune", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "null",
    });
    expect(nullBody.status).toBe(500);
    expect((await nullBody.json()).error).toBe(
      "Cannot read properties of null (reading 'keepRecent')",
    );
  });

  it("无版本书 → 200 空统计", async () => {
    const app = createStudioServer({} as never, root);
    const response = await app.request(
      "/api/v1/books/b1/versions/stats?keepRecent=2&maxPerChapter=4&minKeepPerChapter=1",
    );
    expect(response.status).toBe(200);
    expect((await response.json()).chapters).toEqual([]);
  });
});
