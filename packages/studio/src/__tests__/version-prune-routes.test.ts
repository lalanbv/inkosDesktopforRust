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

  it("无版本书 → 200 空统计", async () => {
    const app = createStudioServer({} as never, root);
    const response = await app.request(
      "/api/v1/books/b1/versions/stats?keepRecent=2&maxPerChapter=4&minKeepPerChapter=1",
    );
    expect(response.status).toBe(200);
    expect((await response.json()).chapters).toEqual([]);
  });
});
