import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { editorBaselineHash } from "@actalk/inkos-core/state/editor-draft";
import { createStudioServer } from "../api/server.js";

/**
 * R103 批二/1802 号：批注统一修改候选面（TS 腿；Rust books_state_routes
 * annotation_candidates_route_semantics 同水位镜像）——候选读取、逐块采纳
 * （正文替换+批注转 adopted+重定基线）、基线 409、忽略；LLM 产生面（revise
 * 路由的模型调用）由 strangler_duel annotation_candidates_duel 真跑覆盖，
 * 此处覆盖确定性面（上限/空态/采纳语义）。
 */

const CONTENT = "# 第1章 风起\n\n林动睁开双眼，望着斑驳的土墙。远处的灯火在夜色里明明灭灭，像是谁也不肯先睡。他握紧了拳头。";
// 三块（与共享 golden 同源区间）：10-16 / 25-38 / 48-54。
const BLOCKS = [
  { annotationId: "a-000001", summary: "开场节奏放缓一拍", find: "林动睁开双眼", replace: "林动猛然睁开双眼", findStart: 10, findEnd: 16 },
  { annotationId: "a-000002", summary: "灯火描写精简", find: "远处的灯火在夜色里明明灭灭", replace: "远处的灯火在夜色里忽明忽暗", findStart: 25, findEnd: 38 },
  { annotationId: "a-000003", summary: "结尾动作加层次", find: "他握紧了拳头", replace: "他缓缓握紧了拳头", findStart: 48, findEnd: 54 },
] as const;

describe("chapter annotation candidates（R103 批二/1802 号）", () => {
  let root: string;
  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "r103-candidates-"));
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

  /** 落三批注 + 三候选块夹具（pending a-000001..3）。 */
  const seedCandidates = async () => {
    await mkdir(runtimeDir(), { recursive: true });
    await writeFile(
      join(runtimeDir(), "chapter-0001.annotations.json"),
      JSON.stringify({
        version: 1,
        revision: 3,
        chapter: 1,
        items: BLOCKS.map((block, index) => ({
          id: block.annotationId,
          status: "pending",
          content: `批注${index + 1}`,
          anchor: { quote: block.find, prefix: "", suffix: "", start: block.findStart, end: block.findEnd },
          basedOnHash: editorBaselineHash(CONTENT),
          createdAt: "2026-12-07T00:00:00.000Z",
          resolvedAt: null,
          resolution: null,
        })),
      }),
      "utf-8",
    );
    await writeFile(
      join(runtimeDir(), "chapter-0001.annotation-candidates.json"),
      JSON.stringify({
        version: 1,
        revision: 1,
        chapter: 1,
        basedOnHash: editorBaselineHash(CONTENT),
        createdAt: "2026-12-07T00:00:00.000Z",
        blocks: BLOCKS.map((block) => ({ ...block, status: "pending" })),
      }),
      "utf-8",
    );
  };

  it("GET 空态兜默认 + 章缺失 404", async () => {
    const empty = await req("GET", "/api/v1/books/b1/chapters/1/annotations/candidates");
    expect(empty.status).toBe(200);
    expect((await empty.json()) as Record<string, unknown>).toMatchObject({
      version: 1,
      revision: 0,
      chapter: 1,
      basedOnHash: "",
      createdAt: "",
      blocks: [],
      contentStale: false,
    });

    const missing = await req("GET", "/api/v1/books/b1/chapters/7/annotations/candidates");
    expect(missing.status).toBe(404);
    expect(((await missing.json()) as { error: string }).error).toBe("Chapter 7 not found.");
  });

  it("revise 无未决批注 400 / 超 100 条 400（双端同文）", async () => {
    const none = await req("POST", "/api/v1/books/b1/chapters/1/annotations/revise", {});
    expect(none.status).toBe(400);
    expect(((await none.json()) as { error: string }).error).toBe("no pending annotations to revise");

    await mkdir(runtimeDir(), { recursive: true });
    const items = Array.from({ length: 101 }, (_, index) => ({
      id: `a-${String(index + 1).padStart(6, "0")}`,
      status: "pending",
      content: `批注${index + 1}`,
      anchor: { quote: "林动", prefix: "", suffix: "", start: 10, end: 12 },
      basedOnHash: editorBaselineHash(CONTENT),
      createdAt: "2026-12-07T00:00:00.000Z",
      resolvedAt: null,
      resolution: null,
    }));
    await writeFile(
      join(runtimeDir(), "chapter-0001.annotations.json"),
      JSON.stringify({ version: 1, revision: 101, chapter: 1, items }),
      "utf-8",
    );
    const overflow = await req("POST", "/api/v1/books/b1/chapters/1/annotations/revise", {});
    expect(overflow.status).toBe(400);
    expect(((await overflow.json()) as { error: string }).error).toBe(
      "annotation revise supports at most 100 pending annotations per call",
    );
  });

  it("三块逐块独立采纳：正文替换+批注转 adopted+重定基线（其余块区间平移）", async () => {
    await seedCandidates();

    // ① 采纳中段块（a-000002）→ 其余块区间平移（后块 +delta、前块不变）。
    const first = await req(
      "POST",
      "/api/v1/books/b1/chapters/1/annotations/candidates/a-000002/adopt",
      {},
    );
    expect(first.status).toBe(200);
    const firstBody = (await first.json()) as {
      ok: boolean;
      annotationId: string;
      revision: number;
      candidatesRevision: number;
      content: string;
    };
    expect(firstBody).toMatchObject({
      ok: true,
      annotationId: "a-000002",
      revision: 4,
      candidatesRevision: 2,
    });
    expect(firstBody.content).toBe(
      CONTENT.replace("远处的灯火在夜色里明明灭灭", "远处的灯火在夜色里忽明忽暗"),
    );
    // 盘上正文真被替换（章替换事务补尾换行——既有语义）。
    expect(await readFile(join(root, "works", "b1", "source", "chapters", "0001_风起.md"), "utf-8")).toBe(
      `${firstBody.content}\n`,
    );
    // 批注转已解决（resolution.mode="adopted"），其余仍 pending。
    const annotations = await req("GET", "/api/v1/books/b1/chapters/1/annotations");
    const annotationBody = (await annotations.json()) as {
      items: Array<{ id: string; status: string; resolution: { mode: string } | null }>;
    };
    expect(annotationBody.items.map((item) => [item.id, item.status, item.resolution?.mode ?? null])).toEqual([
      ["a-000001", "pending", null],
      ["a-000002", "resolved", "adopted"],
      ["a-000003", "pending", null],
    ]);
    // 候选重定基线：basedOnHash=盘上新正文指纹、contentStale=false；a-000002
    // 的 replace 与 find 等长（delta=0）→ 后块区间不变。
    const candidates = await req("GET", "/api/v1/books/b1/chapters/1/annotations/candidates");
    const candidatesBody = (await candidates.json()) as {
      revision: number;
      basedOnHash: string;
      contentStale: boolean;
      blocks: Array<{ annotationId: string; status: string; findStart: number; findEnd: number }>;
    };
    expect(candidatesBody.revision).toBe(2);
    // 重定基线对盘上真值取（章替换事务补尾换行）。
    expect(candidatesBody.basedOnHash).toBe(editorBaselineHash(`${firstBody.content}\n`));
    expect(candidatesBody.contentStale).toBe(false);
    expect(candidatesBody.blocks.map((block) => [block.annotationId, block.status, block.findStart, block.findEnd])).toEqual([
      ["a-000001", "pending", 10, 16],
      ["a-000002", "adopted", 25, 38],
      ["a-000003", "pending", 48, 54],
    ]);

    // ② ③ 余下两块继续独立采纳（三块全采纳=验收「三个可独立采纳的块」）。
    const second = await req(
      "POST",
      "/api/v1/books/b1/chapters/1/annotations/candidates/a-000001/adopt",
      {},
    );
    expect(second.status).toBe(200);
    // 正 delta 平移：a-000001 replace 比 find 长 2 → 后块区间 +2。
    const afterShift = await req("GET", "/api/v1/books/b1/chapters/1/annotations/candidates");
    const afterShiftBody = (await afterShift.json()) as {
      blocks: Array<{ annotationId: string; status: string; findStart: number; findEnd: number }>;
    };
    expect(afterShiftBody.blocks.find((block) => block.annotationId === "a-000003")).toMatchObject({
      status: "pending",
      findStart: 50,
      findEnd: 56,
    });
    const third = await req(
      "POST",
      "/api/v1/books/b1/chapters/1/annotations/candidates/a-000003/adopt",
      {},
    );
    expect(third.status).toBe(200);
    const finalContent = CONTENT.replace("远处的灯火在夜色里明明灭灭", "远处的灯火在夜色里忽明忽暗")
      .replace("林动睁开双眼", "林动猛然睁开双眼")
      .replace("他握紧了拳头", "他缓缓握紧了拳头");
    // 第三块响应 content 对盘上真值取（前两次采纳已补尾换行）。
    expect(((await third.json()) as { content: string }).content).toBe(`${finalContent}\n`);
    expect(await readFile(join(root, "works", "b1", "source", "chapters", "0001_风起.md"), "utf-8")).toBe(
      `${finalContent}\n`,
    );
    // 已采纳块重复采纳 → 404（块已不在 pending）。
    const again = await req(
      "POST",
      "/api/v1/books/b1/chapters/1/annotations/candidates/a-000002/adopt",
      {},
    );
    expect(again.status).toBe(404);
    // 章替换事务留版本账本（versionSource=revision）。
    const workspace = await req("GET", "/api/v1/books/b1/chapters/1/workspace");
    expect(workspace.status).toBe(200);
    const workspaceBody = (await workspace.json()) as {
      versions: Array<{ source: string }>;
    };
    expect(workspaceBody.versions.some((version) => version.source === "revision")).toBe(true);
  });

  it("外部改动正文后采纳 → 409 ANNOTATION_CANDIDATE_BASELINE_CONFLICT（必红变异目标）", async () => {
    await seedCandidates();
    // 外部改动：正文尾部追加一句（find 区间 10..16 保持完好——变异去掉
    // 文件级基线校验时采纳会错误成功，本用例必红）。
    const drifted = `${CONTENT}他望着窗外。`;
    await writeFile(join(root, "works", "b1", "source", "chapters", "0001_风起.md"), drifted, "utf-8");
    const response = await req(
      "POST",
      "/api/v1/books/b1/chapters/1/annotations/candidates/a-000001/adopt",
      {},
    );
    expect(response.status).toBe(409);
    expect((await response.json()) as Record<string, unknown>).toMatchObject({
      code: "ANNOTATION_CANDIDATE_BASELINE_CONFLICT",
      basedOnHash: editorBaselineHash(CONTENT),
    });
    // 正文与批注均未被改动。
    expect(await readFile(join(root, "works", "b1", "source", "chapters", "0001_风起.md"), "utf-8")).toBe(drifted);
    const annotations = await req("GET", "/api/v1/books/b1/chapters/1/annotations");
    const annotationBody = (await annotations.json()) as { items: Array<{ status: string }> };
    expect(annotationBody.items.every((item) => item.status === "pending")).toBe(true);
  });

  it("候选缺失/块缺失 404（双端同文）；dismiss 忽略后批注仍 pending", async () => {
    const noFile = await req(
      "POST",
      "/api/v1/books/b1/chapters/1/annotations/candidates/a-000001/adopt",
      {},
    );
    expect(noFile.status).toBe(404);
    expect(((await noFile.json()) as { error: string }).error).toBe("annotation candidates not found");

    await seedCandidates();
    const missing = await req(
      "POST",
      "/api/v1/books/b1/chapters/1/annotations/candidates/a-000009/adopt",
      {},
    );
    expect(missing.status).toBe(404);
    expect(((await missing.json()) as { error: string }).error).toBe(
      "Candidate block for annotation a-000009 not found",
    );

    const dismissed = await req(
      "POST",
      "/api/v1/books/b1/chapters/1/annotations/candidates/a-000003/dismiss",
      {},
    );
    expect(dismissed.status).toBe(200);
    expect((await dismissed.json()) as Record<string, unknown>).toMatchObject({
      ok: true,
      annotationId: "a-000003",
      candidatesRevision: 2,
    });
    const candidates = await req("GET", "/api/v1/books/b1/chapters/1/annotations/candidates");
    const candidatesBody = (await candidates.json()) as {
      blocks: Array<{ annotationId: string; status: string }>;
    };
    expect(candidatesBody.blocks.find((block) => block.annotationId === "a-000003")!.status).toBe("dismissed");
    // 忽略不触批注：a-000003 仍 pending；重复忽略 → 404。
    const annotations = await req("GET", "/api/v1/books/b1/chapters/1/annotations");
    const annotationBody = (await annotations.json()) as { items: Array<{ id: string; status: string }> };
    expect(annotationBody.items.find((item) => item.id === "a-000003")!.status).toBe("pending");
    const again = await req(
      "POST",
      "/api/v1/books/b1/chapters/1/annotations/candidates/a-000003/dismiss",
      {},
    );
    expect(again.status).toBe(404);
  });
});
