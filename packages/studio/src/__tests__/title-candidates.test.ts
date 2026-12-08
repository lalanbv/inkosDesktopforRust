import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createStudioServer } from "../api/server.js";

/**
 * R118（1812 号）：`POST /api/v1/books/title-candidates` TS 路由契约测试。
 *
 * 覆盖：
 * - 结构化 JSON 产出 + 去重 + 长度上限 + 逐行回退
 * - 项目语言（inkos.json language）切换 zh / en 驱动上游提示语言
 * - 可选 genreId 解析题材名进提示 + 路径穿越 400 拒收
 * - 入参校验（空 premise / 非法 genreId / 非法 count / count 夹逼到 20 / 10.0 等价 10）
 * - 模型空/不可解析响应 500
 * - 纯不落盘断言（调完后项目根无新建书或杂项文件）
 */
describe("POST /api/v1/books/title-candidates (R118/1812)", () => {
  let root: string;
  let app: ReturnType<typeof createStudioServer>;
  let mockServer: ReturnType<typeof createServer> | null = null;
  let mockBaseUrl = "";
  let capturedBodies: Array<{ messages?: Array<{ role?: string; content?: string }> }> = [];
  let nextReplyContent = "";

  const J = { "Content-Type": "application/json" };
  const postCandidates = async (body: unknown) => {
    const res = await app.request("/api/v1/books/title-candidates", {
      method: "POST",
      headers: J,
      body: JSON.stringify(body),
    });
    return { status: res.status, body: (await res.json().catch(() => null)) as any };
  };

  const writeConfig = async (language: "zh" | "en") => {
    await writeFile(
      join(root, "inkos.json"),
      JSON.stringify({
        name: "title-candidates-test",
        version: "0.1.0",
        language,
        llm: {
          service: "custom",
          provider: "openai",
          configSource: "studio",
          model: "mock-model",
          services: [
            {
              service: "custom",
              name: "Mock",
              models: ["mock-model"],
              baseUrl: mockBaseUrl,
              apiFormat: "chat",
              stream: false,
            },
          ],
          baseUrl: mockBaseUrl,
          apiFormat: "chat",
          stream: false,
        },
      }),
      "utf-8",
    );
  };

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "title-candidates-route-"));
    for (const key of ["INKOS_LLM_API_KEY", "INKOS_LLM_BASE_URL", "INKOS_LLM_MODEL", "INKOS_LLM_SERVICE"]) {
      vi.stubEnv(key, "");
    }
    capturedBodies = [];
    nextReplyContent = JSON.stringify({
      candidates: [
        { title: "《烬火长明》", positioning: "末世废土，小人物点燃最后灯塔" },
        { title: "烬火长明", positioning: "重复书名应被过滤" },
        { title: "星海遗钟", positioning: "硬科幻文明考古悬疑" },
      ],
    });

    mockServer = createServer(async (req: IncomingMessage, res: ServerResponse) => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      }
      const raw = Buffer.concat(chunks).toString("utf-8");
      const parsed = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
      capturedBodies.push(parsed as { messages?: Array<{ role?: string; content?: string }> });

      if (parsed.stream === true) {
        const chunk1 = JSON.stringify({
          choices: [{ delta: { content: nextReplyContent }, finish_reason: null }],
        });
        const finish = JSON.stringify({
          choices: [{ delta: {}, finish_reason: "stop" }],
        });
        const usage = JSON.stringify({
          choices: [],
          usage: { prompt_tokens: 10, completion_tokens: 10, total_tokens: 20 },
        });
        res.writeHead(200, { "Content-Type": "text/event-stream" });
        res.end(`data: ${chunk1}\n\ndata: ${finish}\n\ndata: ${usage}\n\ndata: [DONE]\n\n`);
        return;
      }

      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          choices: [
            {
              message: { role: "assistant", content: nextReplyContent },
              finish_reason: "stop",
            },
          ],
          usage: { prompt_tokens: 10, completion_tokens: 10, total_tokens: 20 },
        }),
      );
    });

    await new Promise<void>((resolve) => {
      mockServer!.listen(0, "127.0.0.1", () => resolve());
    });
    const addr = mockServer.address();
    if (!addr || typeof addr === "string") throw new Error("failed to bind mock server");
    mockBaseUrl = `http://127.0.0.1:${addr.port}`;

    await writeConfig("zh");
    app = createStudioServer({} as never, root);
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    if (mockServer) {
      await new Promise<void>((resolve) => mockServer!.close(() => resolve()));
      mockServer = null;
    }
    await rm(root, { recursive: true, force: true });
  });

  it("returns deduped candidates from JSON response without writing any disk artifacts", async () => {
    await mkdir(join(root, "genres"), { recursive: true });
    await writeFile(
      join(root, "genres", "cyber-wuxia.md"),
      [
        "---",
        "id: cyber-wuxia",
        "name: 赛博武侠",
        'chapterTypes: ["战斗章", "布局章"]',
        'fatigueWords: ["冷笑"]',
        "numericalSystem: false",
        "powerScaling: true",
        "eraResearch: false",
        'pacingRule: "快节奏反转"',
        'satisfactionTypes: ["智斗碾压"]',
        "auditDimensions: [1, 2, 3]",
        "---",
        "",
        "## 题材禁忌",
        "- 无",
        "",
      ].join("\n"),
      "utf-8",
    );
    const beforeEntries = (await readdir(root)).sort();

    const result = await postCandidates({
      premise: '义体剑客寻找失落"{太虚}"剑谱',
      genreId: "cyber-wuxia",
      count: 5,
    });

    expect(result).toEqual({
      status: 200,
      body: {
        candidates: [
          { title: "烬火长明", positioning: "末世废土，小人物点燃最后灯塔" },
          { title: "星海遗钟", positioning: "硬科幻文明考古悬疑" },
        ],
      },
    });
    expect(capturedBodies).toHaveLength(1);
    const userMsg = capturedBodies[0].messages?.find((m) => m.role === "user")?.content ?? "";
    expect(userMsg).toContain("5 个候选书名");
    expect(userMsg).toContain("题材：赛博武侠");
    expect(userMsg).toContain('\\"\\{太虚\\}\\"');

    // 纯不落盘：项目根目录内容未增加任何书籍或持久化文件
    const afterEntries = (await readdir(root)).sort();
    expect(afterEntries).toEqual(beforeEntries);
  });

  it("falls back to line-based parsing when model output is not valid JSON", async () => {
    nextReplyContent = [
      "1. 《青铜潮汐》 —— 蒸汽与古神交织的海港悬疑",
      "2、灰烬档案：冷硬派密室探案",
      "3. 青铜潮汐 | 重复应被去重",
    ].join("\n");

    const result = await postCandidates({ premise: "海港蒸汽朋克悬疑", count: 10 });
    expect(result).toEqual({
      status: 200,
      body: {
        candidates: [
          { title: "青铜潮汐", positioning: "蒸汽与古神交织的海港悬疑" },
          { title: "灰烬档案", positioning: "冷硬派密室探案" },
        ],
      },
    });
  });

  it("switches prompt language to English when inkos.json language is en", async () => {
    await writeConfig("en");
    nextReplyContent = JSON.stringify({
      candidates: [{ title: "Clockwork Meridian", positioning: "A heist across a fractured sky-empire." }],
    });

    const result = await postCandidates({ premise: "Sky pirates steal a timekeeping relic", count: 25 });
    expect(result.status).toBe(200);
    expect(result.body.candidates).toEqual([
      { title: "Clockwork Meridian", positioning: "A heist across a fractured sky-empire." },
    ]);
    const userMsg = capturedBodies[0].messages?.find((m) => m.role === "user")?.content ?? "";
    // count=25 被夹逼到上限 20
    expect(userMsg).toContain("Generate 20 book title candidates");
    expect(userMsg).toContain("Premise: Sky pirates steal a timekeeping relic");
  });

  it("validates premise, genreId, and count with exact 400 errors", async () => {
    expect(await postCandidates({})).toEqual({
      status: 400,
      body: { error: "premise must be a non-empty string" },
    });
    expect(await postCandidates({ premise: "   " })).toEqual({
      status: 400,
      body: { error: "premise must be a non-empty string" },
    });
    expect(await postCandidates({ premise: "ok", genreId: 123 })).toEqual({
      status: 400,
      body: { error: "genreId must be a string" },
    });
    expect(await postCandidates({ premise: "ok", genreId: "../secret" })).toEqual({
      status: 400,
      body: { error: "Invalid genreId" },
    });
    expect(await postCandidates({ premise: "ok", count: 0 })).toEqual({
      status: 400,
      body: { error: "count must be a positive integer" },
    });
    expect(await postCandidates({ premise: "ok", count: 1.5 })).toEqual({
      status: 400,
      body: { error: "count must be a positive integer" },
    });
    expect(await postCandidates({ premise: "ok", count: "5" })).toEqual({
      status: 400,
      body: { error: "count must be a positive integer" },
    });
    expect(await postCandidates({ premise: "ok", count: 1e20 })).toEqual({
      status: 400,
      body: { error: "count must be a positive integer" },
    });
    // 1815 F3：顶层非对象 JSON（null / [] / 标量）均须回 400，不得抛 TypeError 500
    for (const nonObj of [null, [], "str", 42]) {
      expect(await postCandidates(nonObj)).toEqual({
        status: 400,
        body: { error: "premise must be a non-empty string" },
      });
    }
    expect(capturedBodies).toHaveLength(0);
  });

  it("returns 500 when model returns empty or unparseable noise", async () => {
    nextReplyContent = "```json\n{}\n```";
    const result = await postCandidates({ premise: "太空歌剧" });
    expect(result).toEqual({
      status: 500,
      body: { error: "Failed to parse title candidates from model response" },
    });
  });
});
