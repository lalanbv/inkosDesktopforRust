import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createStudioServer } from "../api/server.js";

/**
 * R104 批一/1805 号：定稿重开影响清单（TS 腿；Rust impact_preview_route_semantics
 * 同水位镜像）——POST impact-preview 只读预览（五类依据+检索命中注入，验收
 * 原样=改章 3 把佩剑给乙，章 5 事实与章 7 伏笔被标出；纯润色零条目放行）、
 * 入口拦截（chapter-replace 事务落 story/runtime/impact-notices.json）+
 * 「已知悉」消项持久化（重读文件确认）、approved 定稿被替换的「已被替换的
 * 定稿」标签边车（workspace versions 徽标 + clear 保留名单第四次同族补行
 * 幸存）。
 */

const CHAPTER3 = "# 第3章 对峙\n\n林动握着石珠站在崖边。";
const CHAPTER3_REWORK = "# 第3章 对峙\n\n应欢欢握着石珠站在崖边。";
const CHAPTER5 = "# 第5章 现身\n\n林动亮出石珠。皇室的徽记一闪而过。";
const CHAPTER7 = "# 第7章 推进\n\n林动继续赶路。";

const ENTITY_ROSTER = `# 实体名册（Entity Roster）

## entity-1
- name: 林动
- aliases: 林少爷
- kind: character
- registeredAt: 1

## entity-2
- name: 应欢欢
- aliases:
- kind: character
- registeredAt: 1
`;

const CURRENT_STATE = `# 当前状态

> 当前章节: 5

| 主体 | 关系 / 属性 | 当前事实 | 生效章节 | 失效章节 | 来源章节 |
| --- | --- | --- | --- | --- | --- |
| 林动 | 持有 | 石珠 | 5 |  | 5 |
`;

const PENDING_HOOKS = `# 伏笔

| hook_id | start_chapter | type | status | last_advanced | expected_payoff | notes |
| --- | --- | --- | --- | --- | --- | --- |
| hook-1 | 2 | promise | open | 7 | 石珠之谜 | 上古石珠 |
`;

const INFO_GAPS = `# 信息差账本（Info Gaps）

## gap-1
- secret: 主角身世
- knows: 林动
- readerKnows: false
- registeredAt: 6
- keywords: 皇室
`;

const CHAPTER_SUMMARIES = `# 章节摘要

| 5 | 现身 | 林动、应欢欢 | 亮出石珠 |  |  | 紧张 | 转折 | 4 | 5 |
`;

interface ImpactEntryLike {
  readonly chapter: number;
  readonly reasons: ReadonlyArray<{ code: string; evidence: string }>;
}

describe("chapter impact preview + notices（R104 批一/1805 号）", () => {
  let root: string;
  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "r104-impact-"));
    const bookDir = join(root, "works", "b1", "source");
    const chapters = join(bookDir, "chapters");
    await mkdir(chapters, { recursive: true });
    await mkdir(join(bookDir, "story"), { recursive: true });
    await writeFile(join(chapters, "0003_对峙.md"), CHAPTER3, "utf-8");
    await writeFile(join(chapters, "0005_现身.md"), CHAPTER5, "utf-8");
    await writeFile(join(chapters, "0007_推进.md"), CHAPTER7, "utf-8");
    await writeFile(join(chapters, "index.json"), JSON.stringify([
      { number: 3, title: "对峙", status: "approved", wordCount: 12, createdAt: "2026-12-08T00:00:00.000Z", updatedAt: "2026-12-08T00:00:00.000Z", auditIssues: [], lengthWarnings: [] },
      { number: 5, title: "现身", status: "approved", wordCount: 14, createdAt: "2026-12-08T00:00:00.000Z", updatedAt: "2026-12-08T00:00:00.000Z", auditIssues: [], lengthWarnings: [] },
      { number: 7, title: "推进", status: "approved", wordCount: 11, createdAt: "2026-12-08T00:00:00.000Z", updatedAt: "2026-12-08T00:00:00.000Z", auditIssues: [], lengthWarnings: [] },
    ]), "utf-8");
    await writeFile(join(bookDir, "story", "entity_roster.md"), ENTITY_ROSTER, "utf-8");
    await writeFile(join(bookDir, "story", "current_state.md"), CURRENT_STATE, "utf-8");
    await writeFile(join(bookDir, "story", "pending_hooks.md"), PENDING_HOOKS, "utf-8");
    await writeFile(join(bookDir, "story", "info_gaps.md"), INFO_GAPS, "utf-8");
    await writeFile(join(bookDir, "story", "chapter_summaries.md"), CHAPTER_SUMMARIES, "utf-8");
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

  it("预览：400 双端同文 / 404 / 纯润色零条目 / 高影响五类验收原样", async () => {
    const missing = await req("POST", "/api/v1/books/b1/chapters/3/impact-preview", {});
    expect(missing.status).toBe(400);
    expect(((await missing.json()) as { error: string }).error).toBe(
      "impact preview requires content or versionId",
    );

    const absent = await req("POST", "/api/v1/books/b1/chapters/9/impact-preview", { content: "任意" });
    expect(absent.status).toBe(404);
    expect(((await absent.json()) as { error: string }).error).toBe("Chapter 9 not found.");

    // 纯润色：两稿实体集合不变 → 高影响 false、entries 空放行（第零道门）。
    const polish = await req("POST", "/api/v1/books/b1/chapters/3/impact-preview", {
      content: "# 第3章 对峙\n\n林动静静握着石珠站在崖边。",
    });
    expect(polish.status).toBe(200);
    const polishBody = (await polish.json()) as { result: { highImpact: boolean; entries: ImpactEntryLike[]; staleDerivatives?: unknown[] } };
    expect(polishBody.result.highImpact).toBe(false);
    expect(polishBody.result.entries).toEqual([]);
    // 1809 审查轮：零条目放行形态带 staleDerivatives 空表键（兜底与正常结果
    // 键面一致；Rust serde 默认对象同带空表——duel 场景二两腿全等咬合）。
    expect(polishBody.result.staleDerivatives).toEqual([]);

    // 高影响（验收原样）：林动→应欢欢（差集非空），章 5 事实+章摘要+检索命中、
    // 章 7 伏笔推进；reasons 固定序 fact→summary→search-hit。
    const impact = await req("POST", "/api/v1/books/b1/chapters/3/impact-preview", {
      content: CHAPTER3_REWORK,
    });
    expect(impact.status).toBe(200);
    const body = (await impact.json()) as {
      ok: boolean;
      chapterNumber: number;
      result: { highImpact: boolean; entityDelta: { added: string[]; removed: string[] }; entries: ImpactEntryLike[] };
    };
    expect(body.ok).toBe(true);
    expect(body.chapterNumber).toBe(3);
    expect(body.result.highImpact).toBe(true);
    expect(body.result.entityDelta).toEqual({ added: ["应欢欢"], removed: ["林动"] });
    // 第 6 章入域（信息差登记章）由未失效事实（validUntil=null）覆盖 → fact；
    // 其关键词「皇室」不在新稿 → info-gap 不命中。
    expect(body.result.entries).toEqual([
      { chapter: 5, reasons: [
        { code: "fact", evidence: "林动 持有 石珠" },
        { code: "summary", evidence: "应欢欢" },
        { code: "search-hit", evidence: "林动" },
      ] },
      { chapter: 6, reasons: [{ code: "fact", evidence: "林动 持有 石珠" }] },
      { chapter: 7, reasons: [
        { code: "fact", evidence: "林动 持有 石珠" },
        { code: "hook", evidence: "hook-1" },
        { code: "search-hit", evidence: "林动" },
      ] },
    ]);
  });

  // R104 批四/1810 号：mode="static"——重写发起前静态依赖提示。oldContent
  // 置空 → 差集=正文实体全集（把正文所有实体当作受影响面），五类判定与
  // 精确档照常；只读预览不落账。
  it("static 模式：差集=正文实体全集的静态依赖面（显式 content）", async () => {
    const resp = await req("POST", "/api/v1/books/b1/chapters/3/impact-preview", {
      mode: "static",
      content: CHAPTER3,
    });
    expect(resp.status).toBe(200);
    const body = (await resp.json()) as {
      ok: boolean;
      result: { highImpact: boolean; entityDelta: { added: string[]; removed: string[] }; entries: ImpactEntryLike[]; staleDerivatives: unknown[] };
    };
    expect(body.ok).toBe(true);
    expect(body.result.highImpact).toBe(true);
    // 差集=正文实体全集（不是新旧稿差集）：added=全部命中实体、removed 恒空。
    expect(body.result.entityDelta).toEqual({ added: ["林动"], removed: [] });
    // 五类判定以全集为受影响面逐章判定（evidence 的 summary 命中序=全集序）。
    expect(body.result.entries).toEqual([
      { chapter: 5, reasons: [
        { code: "fact", evidence: "林动 持有 石珠" },
        { code: "summary", evidence: "林动" },
        { code: "search-hit", evidence: "林动" },
      ] },
      { chapter: 6, reasons: [{ code: "fact", evidence: "林动 持有 石珠" }] },
      { chapter: 7, reasons: [
        { code: "fact", evidence: "林动 持有 石珠" },
        { code: "hook", evidence: "hook-1" },
        { code: "search-hit", evidence: "林动" },
      ] },
    ]);
    // 夹具书无结构化状态指纹 → 存量无指纹不参与精确档（stale 恒空）。
    expect(body.result.staleDerivatives).toEqual([]);
  });

  it("static 模式：content/versionId 双缺省=盘上正文基准；非 static 双缺省仍 400", async () => {
    const staticResp = await req("POST", "/api/v1/books/b1/chapters/3/impact-preview", {
      mode: "static",
    });
    expect(staticResp.status).toBe(200);
    const staticBody = (await staticResp.json()) as {
      result: { highImpact: boolean; entityDelta: { added: string[]; removed: string[] } };
    };
    // 盘上章 3=CHAPTER3（本用例先于入口拦截用例执行，盘面未被改写）。
    expect(staticBody.result.highImpact).toBe(true);
    expect(staticBody.result.entityDelta).toEqual({ added: ["林动"], removed: [] });

    const missing = await req("POST", "/api/v1/books/b1/chapters/3/impact-preview", {});
    expect(missing.status).toBe(400);
    expect(((await missing.json()) as { error: string }).error).toBe(
      "impact preview requires content or versionId",
    );
  });

  it("入口拦截：保存落 notices + 已知悉消项持久化（重读文件确认）", async () => {
    // 差集为空的保存不落任何清单文件（纯润色零 I/O 快路径）。
    await req("PUT", "/api/v1/books/b1/chapters/3", {
      content: "# 第3章 对峙\n\n林动静静握着石珠站在崖边。",
    });
    await expect(readFile(join(runtimeDir(), "impact-notices.json"), "utf-8")).rejects.toMatchObject({
      code: "ENOENT",
    });

    // 高影响保存 → 未处理清单 upsert（sourceChapter=3）。
    const saved = await req("PUT", "/api/v1/books/b1/chapters/3", { content: CHAPTER3_REWORK });
    expect(saved.status).toBe(200);
    const listed = await req("GET", "/api/v1/books/b1/impact-notices");
    expect(listed.status).toBe(200);
    const listBody = (await listed.json()) as { notices: Array<{ sourceChapter: number; highImpact: boolean; entries: ImpactEntryLike[] }> };
    expect(listBody.notices).toHaveLength(1);
    expect(listBody.notices[0]?.sourceChapter).toBe(3);
    expect(listBody.notices[0]?.highImpact).toBe(true);
    expect(listBody.notices[0]?.entries.map((entry) => entry.chapter)).toEqual([5, 6, 7]);

    // 已知悉（单章）→ 消项持久化：重读边车文件确认 notices 已移除。
    const ack = await req("POST", "/api/v1/books/b1/impact-notices/acknowledge", { sourceChapter: 3 });
    expect(ack.status).toBe(200);
    expect(((await ack.json()) as { acknowledged: number }).acknowledged).toBe(1);
    const disk = JSON.parse(await readFile(join(runtimeDir(), "impact-notices.json"), "utf-8")) as {
      notices: unknown[];
    };
    expect(disk.notices).toEqual([]);
    const after = await req("GET", "/api/v1/books/b1/impact-notices");
    expect(((await after.json()) as { notices: unknown[] }).notices).toEqual([]);

    // 重复已知悉 = 0（幂等）；非法 sourceChapter 400。
    const repeat = await req("POST", "/api/v1/books/b1/impact-notices/acknowledge", { sourceChapter: 3 });
    expect(((await repeat.json()) as { acknowledged: number }).acknowledged).toBe(0);
    const invalid = await req("POST", "/api/v1/books/b1/impact-notices/acknowledge", { sourceChapter: "3" });
    expect(invalid.status).toBe(400);
  });

  it("approved 定稿被替换：版本标签边车 + workspace 徽标 + 保留名单幸存", async () => {
    const saved = await req("PUT", "/api/v1/books/b1/chapters/3", { content: CHAPTER3_REWORK });
    expect(saved.status).toBe(200);

    // 边车在位（chapter-0003.approved-superseded.json）且记录了本次归档版本 id。
    const tagRaw = await readFile(join(runtimeDir(), "chapter-0003.approved-superseded.json"), "utf-8");
    const tag = JSON.parse(tagRaw) as { versionIds: string[] };
    expect(tag.versionIds.length).toBe(1);

    // workspace versions 响应合并标签（supersededApproved: true 只落在命中的 id）。
    const workspace = await req("GET", "/api/v1/books/b1/chapters/3/workspace");
    expect(workspace.status).toBe(200);
    const body = (await workspace.json()) as { versions: Array<{ id: string; supersededApproved?: boolean }> };
    const tagged = body.versions.filter((version) => version.supersededApproved === true);
    expect(tagged.map((version) => version.id)).toEqual(tag.versionIds);
    expect(tagged.length).toBeGreaterThanOrEqual(1);

    // clear 保留名单第四次同族补行：再次保存正文，标签边车幸存且幂等追加。
    const again = await req("PUT", "/api/v1/books/b1/chapters/3", {
      content: "# 第3章 对峙\n\n应欢欢握着石珠站在崖边，望着远处。",
    });
    expect(again.status).toBe(200);
    const tagAgain = JSON.parse(
      await readFile(join(runtimeDir(), "chapter-0003.approved-superseded.json"), "utf-8"),
    ) as { versionIds: string[] };
    expect(tagAgain.versionIds.length).toBe(2);
  });

  it("版本号输入：versionId 预览与缺失 404 同文族", async () => {
    // 先造一个版本（保存一次归档旧稿）。
    await req("PUT", "/api/v1/books/b1/chapters/3", { content: CHAPTER3_REWORK });
    const workspace = await req("GET", "/api/v1/books/b1/chapters/3/workspace");
    const body = (await workspace.json()) as { versions: Array<{ id: string }> };
    const versionId = body.versions[0]?.id;
    expect(versionId).toBeTruthy();

    const preview = await req("POST", "/api/v1/books/b1/chapters/3/impact-preview", { versionId });
    expect(preview.status).toBe(200);
    const previewBody = (await preview.json()) as { result: { highImpact: boolean } };
    expect(previewBody.result.highImpact).toBe(true);

    const missing = await req("POST", "/api/v1/books/b1/chapters/3/impact-preview", { versionId: "does-not-exist" });
    expect(missing.status).toBe(404);
  });
});
