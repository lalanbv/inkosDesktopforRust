import { mkdtemp, mkdir, readdir, rm, writeFile } from "node:fs/promises";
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

  // ── R67/1722 执行面：execute:true 按计划真实删除（先归档到回收站）──

  it("execute:true：真实删除+归档批次在回收站+重取报告归零", async () => {
    await seedVersions();
    const app = createStudioServer({} as never, root);
    const response = await app.request("/api/v1/books/b1/versions/prune", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ keepRecent: 1, maxPerChapter: 4, minKeepPerChapter: 1, execute: true }),
    });
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.executed).toBe(true);
    // 归档批次形态：`chapters/.trash/prune-{14位UTC}`（书内 POSIX 相对路径）。
    expect(body.archivedTo).toMatch(/^chapters\/\.trash\/prune-\d{14}$/);
    expect(body.removedCount).toBe(1);
    expect(body.removedBytes).toBe(9);
    expect(body.skippedIds).toEqual([]);
    // 计划面与 stats 同构（同输入同计划）。
    expect(body.chapters[0].deleteIds).toEqual([v1]);
    expect(body.totals.deleteCount).toBe(1);
    // 盘面：deleteId 原位消失；归档批次里字节保真；keep 面原样。
    const { readFile } = await import("node:fs/promises");
    const versionsDir = join(root, "works", "b1", "source", "chapters", ".versions", "0001");
    await expect(readFile(join(versionsDir, `${v1}.md`), "utf-8")).rejects.toThrow();
    for (const id of [v2, v3]) {
      expect(await readFile(join(versionsDir, `${id}.md`), "utf-8")).toBeDefined();
    }
    const batch = body.archivedTo as string;
    expect(
      await readFile(join(root, "works", "b1", "source", batch, "chapters", ".versions", "0001", `${v1}.md`), "utf-8"),
    ).toBe("正文一");
    // 回收站语法接管：prune 批次条目被列示且原路径=.versions 原位（恢复/清空可用）。
    const { listChapterTrash } = await import("@actalk/inkos-core");
    const entries = await listChapterTrash(join(root, "works", "b1", "source"));
    expect(entries.map((entry) => entry.path)).toContain(
      `${batch}/chapters/.versions/0001/${v1}.md`,
    );
    // 重取报告：可清理归零。
    const after = await app.request(
      "/api/v1/books/b1/versions/stats?keepRecent=1&maxPerChapter=4&minKeepPerChapter=1",
    );
    expect((await after.json()).totals).toMatchObject({ versionCount: 3, deleteCount: 0 });
  });

  it("execute 非严格 true：缺省/false/字符串 \"true\"/数字 1 一律 dry-run 且盘上零删除", async () => {
    await seedVersions();
    for (const execute of [undefined, false, "true", 1]) {
      const app = createStudioServer({} as never, root);
      const response = await app.request("/api/v1/books/b1/versions/prune", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ keepRecent: 1, maxPerChapter: 4, minKeepPerChapter: 1, execute }),
      });
      expect(response.status, String(execute)).toBe(200);
      const body = await response.json();
      expect(body.executed, String(execute)).toBe(false);
      expect(body.reason).toBe("first version reports only; no versions are deleted");
      const { readFile } = await import("node:fs/promises");
      const base = join(root, "works", "b1", "source", "chapters", ".versions", "0001");
      expect(await readFile(join(base, `${v1}.md`), "utf-8"), String(execute)).toBeDefined();
    }
  });

  it("execute:true 零删除计划：executed:true、archivedTo:null、不建回收站批次", async () => {
    // 夹具=单版本一章（keepRecent=1 全保，deleteCount=0）。
    const base = join(root, "works", "b1", "source", "chapters", ".versions", "0001");
    await mkdir(base, { recursive: true });
    await writeFile(join(base, `${v1}.md`), "正文一", "utf-8");
    const app = createStudioServer({} as never, root);
    const response = await app.request("/api/v1/books/b1/versions/prune", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ keepRecent: 1, maxPerChapter: 4, minKeepPerChapter: 1, execute: true }),
    });
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.executed).toBe(true);
    expect(body.archivedTo).toBeNull();
    expect(body.removedCount).toBe(0);
    expect(body.removedBytes).toBe(0);
    expect(body.skippedIds).toEqual([]);
    expect(await readdir(join(root, "works", "b1", "source", "chapters"))).not.toContain(".trash");
  });

  it("execute:true 幂等收敛 + 经回收站恢复原位（闭环可逆验证）", async () => {
    await seedVersions();
    const app = createStudioServer({} as never, root);
    const first = await app.request("/api/v1/books/b1/versions/prune", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ keepRecent: 1, maxPerChapter: 4, minKeepPerChapter: 1, execute: true }),
    });
    expect(first.status).toBe(200);
    const firstBody = await first.json();
    expect(firstBody.removedCount).toBe(1);
    const batch = firstBody.archivedTo as string;

    // 二次同参 execute:true 幂等收敛：零删除、archivedTo:null、不再建新批次。
    const second = await app.request("/api/v1/books/b1/versions/prune", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ keepRecent: 1, maxPerChapter: 4, minKeepPerChapter: 1, execute: true }),
    });
    expect(second.status).toBe(200);
    const secondBody = await second.json();
    expect(secondBody.executed).toBe(true);
    expect(secondBody.archivedTo).toBeNull();
    expect(secondBody.removedCount).toBe(0);
    expect(secondBody.removedBytes).toBe(0);
    expect(secondBody.skippedIds).toEqual([]);

    // 经回收站一等恢复接口恢复（register=章节目录登记钩子，版本文件不涉章节
    // 目录传 no-op）：版本逐字节回原位，stats 恢复 4 版本。
    const { restoreChapterTrash } = await import("@actalk/inkos-core");
    const bookDir = join(root, "works", "b1", "source");
    const restored = await restoreChapterTrash(
      bookDir,
      { path: `${batch}/chapters/.versions/0001/${v1}.md` },
      async () => {},
    );
    expect(restored.restored).toHaveLength(1);
    const afterRestore = await app.request(
      "/api/v1/books/b1/versions/stats?keepRecent=1&maxPerChapter=4&minKeepPerChapter=1",
    );
    expect((await afterRestore.json()).totals).toMatchObject({ versionCount: 4, deleteCount: 1 });
  });

  it("execute:true 参数非法 → 仍走 400 校验（执行不绕过参数面）", async () => {
    const app = createStudioServer({} as never, root);
    const response = await app.request("/api/v1/books/b1/versions/prune", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ keepRecent: 1, maxPerChapter: 4, minKeepPerChapter: 0, execute: true }),
    });
    expect(response.status).toBe(400);
    expect((await response.json()).error).toBe(
      "Invalid prune params: minKeepPerChapter must be an integer >= 1",
    );
  });
});
