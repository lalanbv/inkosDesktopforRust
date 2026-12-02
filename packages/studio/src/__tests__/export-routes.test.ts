import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { syncWorkSourceArtifacts } from "@actalk/inkos-core";
import { createStudioServer } from "../api/server.js";

/**
 * R50/1647 号：导出双端点 HTTP 薄层——GET /export approvedOnly 回填
 * （fb8c8e3e 状态机替换时 TS 侧遗失，Rust 47 号移植体一直保留=同端点
 * 行为漂移）+ export-save chapters 子集/正典扩展名/空子集报错。
 * 事务与打包语义面由 core work-export flow + Rust e2e books50 覆盖。
 */
describe("export routes (R50/1647)", () => {
  const roots: string[] = [];
  afterEach(() => {
    // 1669 号：此前这里是空转（`void root`，注释称「清理交由进程退出」——进程
    // 退出并不删临时目录），系统 tmp 累计 800+ 个 export-routes-* 根。
    for (const root of roots.splice(0)) {
      rmSync(root, { recursive: true, force: true });
    }
  });

  function seedApp() {
    const root = mkdtempSync(join(tmpdir(), "export-routes-"));
    roots.push(root);
    const workDir = join(root, "works", "b1");
    const bookDir = join(workDir, "source");
    mkdirSync(join(bookDir, "chapters"), { recursive: true });
    // export-save 走 executeExplicitCapabilityTool → loadWorkManifest 读取。
    mkdirSync(join(root, ".inkos"), { recursive: true });
    writeFileSync(
      join(workDir, "work.json"),
      JSON.stringify({
        version: 2, id: "b1", title: "导出测试书", profileId: "longform-novel",
        language: "zh", status: "draft", lineage: [], artifacts: [], metadata: {},
        createdAt: "2026-11-22T00:00:00.000Z", updatedAt: "2026-11-22T00:00:00.000Z",
      }),
    );
    writeFileSync(
      join(bookDir, "book.json"),
      JSON.stringify({
        id: "b1", title: "导出测试书", platform: "other", genre: "xuanhuan",
        status: "active", targetChapters: 8, chapterWordCount: 1600, language: "zh",
        createdAt: "2026-11-22T00:00:00.000Z", updatedAt: "2026-11-22T00:00:00.000Z",
      }),
    );
    const rows = [
      { number: 1, title: "风起", status: "approved", body: "林动睁开双眼。" },
      { number: 2, title: "云涌", status: "ready-for-review", body: "正文二乙。" },
      { number: 3, title: "收束", status: "approved", body: "正文三丙。" },
    ] as const;
    for (const row of rows) {
      writeFileSync(
        join(bookDir, "chapters", `${String(row.number).padStart(4, "0")}_${row.title}.md`),
        `# ${row.title}\n\n${row.body}\n`,
      );
    }
    writeFileSync(
      join(bookDir, "chapters", "index.json"),
      JSON.stringify(
        rows.map(({ number, title, status }) => ({
          number, title, status, wordCount: 8,
          createdAt: "2026-11-22T00:00:00.000Z", updatedAt: "2026-11-22T00:00:00.000Z",
          auditIssues: [], lengthWarnings: [],
        })),
      ),
    );
    const app = createStudioServer({} as never, root);
    return { root, bookDir, app };
  }

  /** export-save 走 capability 运行时的交付证据链——导出源须已注册为
   * work artifacts（生产路径=写作链落盘时注册；测试夹具用 source-sync
   * 等价注册，与 work-export flow 测试同惯用形）。 */
  async function seedRegisteredApp() {
    const seeded = seedApp();
    await syncWorkSourceArtifacts({ projectRoot: seeded.root, workId: "b1", accept: true });
    return seeded;
  }

  it("GET /export approvedOnly=true → 仅 approved 章（遗失能力回填）", async () => {
    const { app } = seedApp();
    const response = await app.request("/api/v1/books/b1/export?format=md&approvedOnly=true");
    expect(response.status).toBe(200);
    const text = await response.text();
    expect(text).toContain("林动睁开双眼");
    expect(text).toContain("正文三丙");
    expect(text).not.toContain("正文二乙");
  });

  it("GET /export chapters 勾选子集 → 子集正文（既有 1645 面回归）", async () => {
    const { app } = seedApp();
    const response = await app.request("/api/v1/books/b1/export?format=md&chapters=2");
    expect(response.status).toBe(200);
    const text = await response.text();
    expect(text).toContain("正文二乙");
    expect(text).not.toContain("林动睁开双眼");
  });

  it("GET /export 空子集 → 500 Export failed（Rust 同文案对齐）", async () => {
    const { app } = seedApp();
    const response = await app.request("/api/v1/books/b1/export?format=md&chapters=99");
    expect(response.status).toBe(500);
    expect(((await response.json()) as { error: string }).error).toBe("Export failed");
  });

  it("GET/PUT /project/writing-goal 日目标键（缺省 500 → 设 800 → 回读，R51/1654）", async () => {
    const { root, app } = seedApp();
    // project config 文件（loadRawConfig 读 inkos.json——空对象起）。
    writeFileSync(join(root, "inkos.json"), "{}");
    // 缺省 500（project config 无 writing 段）。
    const initial = await app.request("/api/v1/project/writing-goal");
    expect(initial.status).toBe(200);
    expect(((await initial.json()) as { dailyGoalWords: number }).dailyGoalWords).toBe(500);
    // PUT 正整数 → 落盘 writing.dailyGoalWords。
    const saved = await app.request("/api/v1/project/writing-goal", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: '{"dailyGoalWords": 800}',
    });
    expect(saved.status).toBe(200);
    expect(((await saved.json()) as { dailyGoalWords: number }).dailyGoalWords).toBe(800);
    // 回读 + 盘面（root 的 project config 文件含键）。
    const reread = await app.request("/api/v1/project/writing-goal");
    expect(((await reread.json()) as { dailyGoalWords: number }).dailyGoalWords).toBe(800);
    const configText = JSON.stringify(JSON.parse(readFileSync(join(root, "inkos.json"), "utf-8") as unknown as string));
    expect(configText).toContain("dailyGoalWords");
    // 非正整数 → 500 拒。
    const invalid = await app.request("/api/v1/project/writing-goal", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: '{"dailyGoalWords": -3}',
    });
    expect(invalid.status).toBe(500);
  });

  it("prompt-packs 端点族全链（Node 回退腿，R54/1663 回座）", async () => {
    const { app } = seedApp();
    const list = await app.request("/api/v1/prompt-packs");
    expect(list.status).toBe(200);
    const listBody = (await list.json()) as { packs: ReadonlyArray<{ id: string }>; prompts: ReadonlyArray<{ id: string; packId: string; source: string; overridden: boolean }> };
    expect(listBody.packs.map((pack) => pack.id)).toEqual(["longform", "play", "interactive-film"]);
    expect(listBody.prompts).toHaveLength(12);
    const writer = listBody.prompts.find((entry) => entry.id === "longform.writer")!;
    expect(writer.source).toBe("builtin");
    expect(writer.overridden).toBe(false);
    const put = await app.request("/api/v1/prompt-packs/LONGFORM.Writer", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ content: "# 回退腿覆盖" }),
    });
    expect(put.status).toBe(200);
    const putBody = (await put.json()) as { prompt: { source: string; overridden: boolean; content: string }; regressionHint: string };
    expect(putBody.prompt.source).toBe("project");
    expect(putBody.prompt.content).toBe("# 回退腿覆盖");
    expect(putBody.regressionHint).toBe("prompt-changed");
    const versions = await app.request("/api/v1/prompt-packs/longform.writer/versions");
    const versionsBody = (await versions.json()) as { versions: ReadonlyArray<{ ts: string; action: string; content: string }> };
    expect(versionsBody.versions).toHaveLength(1);
    expect(versionsBody.versions[0]!.action).toBe("put");
    const restore = await app.request("/api/v1/prompt-packs/longform.writer/versions/restore", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ts: versionsBody.versions[0]!.ts }),
    });
    expect(restore.status).toBe(200);
    const after = (await (await app.request("/api/v1/prompt-packs/longform.writer/versions")).json()) as { versions: ReadonlyArray<{ action: string }> };
    expect(after.versions.map((row) => row.action)).toEqual(["restore", "put"]);
    const del = await app.request("/api/v1/prompt-packs/longform.writer", { method: "DELETE" });
    expect(del.status).toBe(200);
    const delBody = (await del.json()) as { prompt: { source: string; overridden: boolean } };
    expect(delBody.prompt.source).toBe("builtin");
    expect(delBody.prompt.overridden).toBe(false);
    const unknown = await app.request("/api/v1/prompt-packs/ghost.prompt", { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ content: "x" }) });
    expect(unknown.status).toBe(404);
  });

  it("回滚到 delete 版的历史行记 delete；对该行再回滚仍是 builtin——不写空覆盖（1666 活体走查缺陷）", async () => {
    const { root, app } = seedApp();
    const overrideFile = join(root, "prompt", "longform", "writer.md");
    const versionsOf = async () =>
      ((await (await app.request("/api/v1/prompt-packs/longform.writer/versions")).json()) as {
        versions: ReadonlyArray<{ ts: string; action: string; content: string }>;
      }).versions;
    const restore = (ts: string) =>
      app.request("/api/v1/prompt-packs/longform.writer/versions/restore", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ts }),
      });
    const put = () =>
      app.request("/api/v1/prompt-packs/longform.writer", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ content: "# 覆盖" }),
      });

    // ① PUT → DELETE：delete 行入账（按 action 取行，不依赖 ts 排序）。
    expect((await put()).status).toBe(200);
    expect((await app.request("/api/v1/prompt-packs/longform.writer", { method: "DELETE" })).status).toBe(200);
    expect(existsSync(overrideFile)).toBe(false);
    const deleteTs = (await versionsOf()).find((row) => row.action === "delete")!.ts;

    // ② 再写一次覆盖 → 回滚到 delete 版：回 builtin，新行记 delete（效果=移除）。
    expect((await put()).status).toBe(200);
    const rolled = await restore(deleteTs);
    expect(rolled.status).toBe(200);
    expect(((await rolled.json()) as { prompt: { source: string } }).prompt.source).toBe("builtin");
    expect(existsSync(overrideFile)).toBe(false);
    const rows = await versionsOf();
    expect(rows.map((row) => row.action).sort()).toEqual(["delete", "delete", "put", "put"]);
    const rollbackTs = rows.find((row) => row.action === "delete" && row.ts !== deleteTs)!.ts;

    // ③ 对这条新行再回滚 → 仍是 builtin（修复前：写入 0 字节覆盖，
    //    source=project、content=""）。
    const again = await restore(rollbackTs);
    expect(again.status).toBe(200);
    const againBody = (await again.json()) as { prompt: { source: string; overridden: boolean; content: string } };
    expect(againBody.prompt.source).toBe("builtin");
    expect(againBody.prompt.overridden).toBe(false);
    expect(againBody.prompt.content).toContain("long-form chapter writer");
    expect(existsSync(overrideFile)).toBe(false);
  });

  it("prompt-packs 负路径矩阵——与 Rust put_prompt_pack_invalid_branches / prompt_pack_versions_unknown_prompt_is_not_found 同负载（1666）", async () => {
    const { root, app } = seedApp();
    const send = (method: string, path: string, body?: string) =>
      app.request(path, {
        method,
        ...(body !== undefined ? { headers: { "Content-Type": "application/json" }, body } : {}),
      });
    const errorOf = async (res: Response) => ({
      status: res.status,
      error: (await res.json() as { error: unknown }).error,
    });

    // ① :promptId 白名单——四个端点同规则（versions 端点此前漏校验=未知 id
    // 200 空列表，Rust 为 404）；消息回显**原值**（Rust 同款）。
    for (const [method, path, body] of [
      ["GET", "/api/v1/prompt-packs/unknown.prompt/versions", undefined],
      ["POST", "/api/v1/prompt-packs/unknown.prompt/versions/restore", "{}"],
      ["DELETE", "/api/v1/prompt-packs/unknown.prompt", undefined],
      ["PUT", "/api/v1/prompt-packs/unknown.prompt", "{\"content\":\"x\"}"],
      ["GET", "/api/v1/prompt-packs/%20/versions", undefined],
    ] as const) {
      const { status, error } = await errorOf(await send(method, path, body));
      expect(status, `${method} ${path}`).toBe(404);
      expect(error, `${method} ${path}`).toEqual({
        code: "PROMPT_PACK_PROMPT_NOT_FOUND",
        message: path.includes("%20") ? "Prompt pack prompt not found:  " : "Prompt pack prompt not found: unknown.prompt",
      });
    }

    // ② PUT 载荷：非 JSON / 空体单独报「must be JSON」；解析成功但 content
    // 非串（含 null / 数组 / 缺键）统一「content must be a string」。
    const put = (body: string) => send("PUT", "/api/v1/prompt-packs/longform.writer", body);
    const mustBeJson = { code: "INVALID_PROMPT_PACK_PAYLOAD", message: "Prompt pack payload must be JSON" };
    const contentNotString = { code: "INVALID_PROMPT_PACK_PAYLOAD", message: "content must be a string" };
    expect(await errorOf(await put("not-json"))).toEqual({ status: 400, error: mustBeJson });
    expect(await errorOf(await put(""))).toEqual({ status: 400, error: mustBeJson });
    for (const body of ["null", "[1,2]", "{}", "{\"content\":123}"]) {
      expect(await errorOf(await put(body)), body).toEqual({ status: 400, error: contentNotString });
    }

    // ③ restore 载荷：同一分层；未知 ts → PROMPT_VERSION_NOT_FOUND。
    const restore = (body: string) => send("POST", "/api/v1/prompt-packs/longform.writer/versions/restore", body);
    const tsNotString = { code: "INVALID_PROMPT_VERSION_PAYLOAD", message: "ts must be a string" };
    expect(await errorOf(await restore("not-json"))).toEqual({
      status: 400, error: { code: "INVALID_PROMPT_VERSION_PAYLOAD", message: "Restore payload must be JSON" },
    });
    for (const body of ["null", "[]", "{}", "{\"ts\":1}"]) {
      expect(await errorOf(await restore(body)), body).toEqual({ status: 400, error: tsNotString });
    }
    expect(await errorOf(await restore("{\"ts\":\"1970-01-01T00:00:00.000Z\"}"))).toEqual({
      status: 400, error: { code: "PROMPT_VERSION_NOT_FOUND", message: "Prompt version not found" },
    });

    // ④ 被拒请求零副作用：无版本行、无覆盖文件。
    const versions = await (await send("GET", "/api/v1/prompt-packs/LONGFORM.Writer/versions")).json() as { versions: unknown[] };
    expect(versions.versions).toEqual([]);
    expect(existsSync(join(root, "prompt"))).toBe(false);
  });

  it("GET /usage/budget-status——services 预算+账本投影（R55/1661）", async () => {
    const { root, app } = seedApp();
    writeFileSync(
      join(root, "inkos.json"),
      JSON.stringify({ llm: { services: { deepseek: { baseUrl: "https://api.deepseek.com", dailyTokenBudget: 1000 } } } }),
    );
    const today = new Date().toISOString().slice(0, 10);
    const row = (service: string, total: number) =>
      JSON.stringify({ ts: `${today}T01:00:00.000Z`, serviceKey: service, model: "m", promptTokens: Math.floor(total / 2), completionTokens: total - Math.floor(total / 2), totalTokens: total });
    mkdirSync(join(root, ".inkos"), { recursive: true });
    writeFileSync(join(root, ".inkos", "usage-log.jsonl"), [row("api.deepseek.com", 850), row("other.example", 999)].join("\n") + "\n");
    const response = await app.request("/api/v1/usage/budget-status");
    expect(response.status).toBe(200);
    const body = (await response.json()) as { statuses: Array<{ serviceKey: string; daily: number; ratio: number; level: string; confirmRequired: boolean }>; todayKey: string };
    expect(body.statuses).toHaveLength(1);
    expect(body.statuses[0]).toMatchObject({ serviceKey: "deepseek", daily: 850, ratio: 0.85, level: "warn", confirmRequired: false });
    expect(body.todayKey).toBe(today);
  });

  // ── 1666 号：budget-status 读侧勘误 + 数组形态归一不丢预算键 ──────────
  // 1661 的用例是「默认端口 + 对象形态」夹具，照不见下面任何一条。

  type BudgetStatusRow = { serviceKey: string; daily: number; monthly: number; ratio: number; level: string; confirmRequired: boolean };
  const seedUsage = (root: string, rows: ReadonlyArray<readonly [service: string, total: number]>) => {
    mkdirSync(join(root, ".inkos"), { recursive: true });
    writeFileSync(
      join(root, ".inkos", "usage-log.jsonl"),
      rows.map(([service, total]) => JSON.stringify({
        ts: `${new Date().toISOString().slice(0, 10)}T01:00:00.000Z`, serviceKey: service, model: "m",
        promptTokens: Math.floor(total / 2), completionTokens: total - Math.floor(total / 2), totalTokens: total,
      })).join("\n") + "\n",
    );
  };
  const fetchBudget = async (app: ReturnType<typeof createStudioServer>) => {
    const response = await app.request("/api/v1/usage/budget-status");
    expect(response.status).toBe(200);
    return (await response.json()) as { statuses: BudgetStatusRow[]; todayKey: string };
  };

  it("带端口的 baseUrl 按不含端口的 host 匹配账本行（写点同口径）", async () => {
    const { root, app } = seedApp();
    writeFileSync(join(root, "inkos.json"), JSON.stringify({
      llm: { services: { "custom:Local": { name: "Local", baseUrl: "http://127.0.0.1:1234/v1", dailyTokenBudget: 1000 } } },
    }));
    // 账本行由 chat 写点落：serviceKey = host（不含端口）。读侧若用 URL.host
    // （127.0.0.1:1234）永远匹配不上 → 恒报 0。
    seedUsage(root, [["127.0.0.1", 850]]);
    const body = await fetchBudget(app);
    // R80/1753 号：缓存命中面四键（播种行无缓存列 → 缓存全零、命中率 0；
    // prompt 聚合 = seedUsage 行的 floor(total/2) = 425）。
    expect(body.statuses).toEqual([
      {
        serviceKey: "custom:Local", daily: 850, monthly: 850, ratio: 0.85, level: "warn", confirmRequired: false,
        promptTokens: 425, cacheReadTokens: 0, cacheWriteTokens: 0, cacheHitRatio: 0,
      },
    ]);
  });

  it("R80：账本行带缓存列 → 投影聚合与命中率贯通（旧行缺列按 0 读）", async () => {
    const { root, app } = seedApp();
    writeFileSync(join(root, "inkos.json"), JSON.stringify({
      llm: { services: { deepseek: { baseUrl: "https://api.deepseek.com", dailyTokenBudget: 1000 } } },
    }));
    const today = new Date().toISOString().slice(0, 10);
    mkdirSync(join(root, ".inkos"), { recursive: true });
    writeFileSync(
      join(root, ".inkos", "usage-log.jsonl"),
      [
        // 新行形态：带缓存命中列（prompt=500、命中 250 → 命中率 0.5）。
        JSON.stringify({ ts: `${today}T01:00:00.000Z`, serviceKey: "api.deepseek.com", model: "m", promptTokens: 500, completionTokens: 350, totalTokens: 850, cacheReadTokens: 250 }),
        // 旧行形态（R55 六字段）：缺列按 0 读，不破坏聚合。
        JSON.stringify({ ts: `${today}T02:00:00.000Z`, serviceKey: "api.deepseek.com", model: "m", promptTokens: 100, completionTokens: 50, totalTokens: 150 }),
      ].join("\n") + "\n",
    );
    const body = await fetchBudget(app);
    expect(body.statuses).toHaveLength(1);
    expect(body.statuses[0]).toMatchObject({
      serviceKey: "deepseek",
      daily: 1000,
      ratio: 1,
      level: "over",
      confirmRequired: true,
      // 聚合面：prompt=600、命中=250、写=0；命中率 = round(250/600*100)/100 = 0.42。
      promptTokens: 600,
      cacheReadTokens: 250,
      cacheWriteTokens: 0,
      cacheHitRatio: 0.42,
    });
  });

  it("R80/1755：includeUnbudgeted=true 展开无预算条目与纯账本行服务（缺省/非严格字面=缺省 false）", async () => {
    const { root, app } = seedApp();
    writeFileSync(join(root, "inkos.json"), JSON.stringify({
      llm: { services: { deepseek: { baseUrl: "https://api.deepseek.com", dailyTokenBudget: 1000 }, plain: { baseUrl: "https://plain.example.com" } } },
    }));
    const today = new Date().toISOString().slice(0, 10);
    mkdirSync(join(root, ".inkos"), { recursive: true });
    writeFileSync(
      join(root, ".inkos", "usage-log.jsonl"),
      [
        JSON.stringify({ ts: `${today}T01:00:00.000Z`, serviceKey: "api.deepseek.com", model: "m", promptTokens: 500, completionTokens: 350, totalTokens: 850, cacheReadTokens: 250 }),
        JSON.stringify({ ts: `${today}T02:00:00.000Z`, serviceKey: "plain.example.com", model: "m", promptTokens: 100, completionTokens: 50, totalTokens: 150 }),
        JSON.stringify({ ts: `${today}T03:00:00.000Z`, serviceKey: "removed.example.com", model: "m", promptTokens: 300, completionTokens: 100, totalTokens: 400, cacheReadTokens: 120 }),
      ].join("\n") + "\n",
    );
    const fetchStatuses = async (query: string) => {
      const response = await app.request(`/api/v1/usage/budget-status${query}`);
      expect(response.status).toBe(200);
      return ((await response.json()) as { statuses: Array<{ serviceKey: string; daily: number; ratio: number; level: string; confirmRequired: boolean; promptTokens: number; cacheReadTokens: number; cacheHitRatio: number }> }).statuses;
    };
    // ① 缺省：只列预算条目（响应面零变化）。
    expect((await fetchStatuses("")).map((row) => row.serviceKey)).toEqual(["deepseek"]);
    // ② 非严格 "true" 字面 = 缺省 false。
    for (const variant of ["True", "1", "yes", ""]) {
      expect((await fetchStatuses(`?includeUnbudgeted=${variant}`)).map((row) => row.serviceKey), variant).toEqual(["deepseek"]);
    }
    // ③ true：配置序在前（对象形态=键序），纯账本行键按码点序追加。
    const statuses = await fetchStatuses("?includeUnbudgeted=true");
    expect(statuses.map((row) => row.serviceKey)).toEqual(["deepseek", "plain", "removed.example.com"]);
    // 无预算配置条目：账本命中、预算面全零。
    expect(statuses[1]).toMatchObject({ daily: 150, ratio: 0, level: "ok", confirmRequired: false, promptTokens: 100 });
    // 纯账本行服务：无预算行 + 缓存命中面贯通（120/300=0.4）。
    expect(statuses[2]).toMatchObject({ daily: 400, level: "ok", promptTokens: 300, cacheReadTokens: 120, cacheHitRatio: 0.4 });
  });

  it("数组形态 services（Node 腿 PUT 后的盘上形态）：键=serviceConfigKey、只列有预算的条目、保持配置序", async () => {
    const { root, app } = seedApp();
    writeFileSync(join(root, "inkos.json"), JSON.stringify({
      llm: { services: [
        { service: "custom", name: "Local", baseUrl: "http://127.0.0.1:1234/v1", dailyTokenBudget: 1000 },
        { service: "deepseek", baseUrl: "https://api.deepseek.com" },
        { service: "openai", baseUrl: "https://api.openai.com/v1", monthlyTokenBudget: 5000, confirmAtBudget: false },
      ] },
    }));
    seedUsage(root, [["127.0.0.1", 1100], ["api.openai.com", 6000], ["api.deepseek.com", 999999]]);
    const body = await fetchBudget(app);
    // 此前按 Object.entries 取原始键 → serviceKey 是 "0"/"2"，且预算键读不到。
    expect(body.statuses).toEqual([
      {
        serviceKey: "custom:Local", daily: 1100, monthly: 1100, ratio: 1.1, level: "over", confirmRequired: true,
        promptTokens: 550, cacheReadTokens: 0, cacheWriteTokens: 0, cacheHitRatio: 0,
      },
      {
        serviceKey: "openai", daily: 6000, monthly: 6000, ratio: 1.2, level: "over", confirmRequired: false,
        promptTokens: 3000, cacheReadTokens: 0, cacheWriteTokens: 0, cacheHitRatio: 0,
      },
    ]);
  });

  it("对象形态：键序同 Rust（serde_json Map=BTreeMap），裸 custom → custom:{name}", async () => {
    const { root, app } = seedApp();
    writeFileSync(join(root, "inkos.json"), JSON.stringify({
      llm: { services: {
        zeta: { dailyTokenBudget: 10 },
        "custom:a": { dailyTokenBudget: 10 },
        custom: { name: "Plain", dailyTokenBudget: 10 },
        "custom:B": { dailyTokenBudget: 10 },
        alpha: { monthlyTokenBudget: 10 },
      } },
    }));
    const body = await fetchBudget(app);
    expect(body.statuses.map((row) => row.serviceKey)).toEqual(["alpha", "custom:Plain", "custom:B", "custom:a", "zeta"]);
    expect(body.statuses.every((row) => row.level === "ok" && row.ratio === 0 && !row.confirmRequired)).toBe(true);
  });

  it("零 / 负 / 小数预算 = 未设（Rust budget_field 同款），不入列", async () => {
    const { root, app } = seedApp();
    writeFileSync(join(root, "inkos.json"), JSON.stringify({
      llm: { services: { zero: { dailyTokenBudget: 0 }, negative: { monthlyTokenBudget: -5 }, fraction: { dailyTokenBudget: 1.5 }, valid: { dailyTokenBudget: 10 } } },
    }));
    const body = await fetchBudget(app);
    expect(body.statuses.map((row) => row.serviceKey)).toEqual(["valid"]);
  });

  it("模型选择器的服务 id 与预算行 serviceKey 同形（确认门按当前服务匹配的前提）", async () => {
    const { root, app } = seedApp();
    // 1666 号：ChatPage 确认门判据=「当前所用服务」的预算行，匹配方式是客户端
    // 服务 id 与 budget-status 的 serviceKey 字符串相等。两者必须出自同一归一化
    // （custom:{name ?? "Custom"}）——否则判据收窄后会从「多拦」变成「永不拦」。
    writeFileSync(join(root, "inkos.json"), JSON.stringify({
      llm: { services: {
        "custom:Local%20Gateway": { baseUrl: "http://127.0.0.1:9/v1", models: ["fixture-model"], dailyTokenBudget: 1000 },
        custom: { name: "Plain", baseUrl: "http://127.0.0.1:9/v1", dailyTokenBudget: 1000 },
      } },
    }));
    // 1015/855 号惯用形：测试凭据走 env 注入 + 非凭据回退。
    const testKey = process.env.INKOS_TEST_LLM_KEY ?? "test-key-placeholder";
    mkdirSync(join(root, ".inkos"), { recursive: true });
    writeFileSync(join(root, ".inkos", "secrets.json"), JSON.stringify({
      services: { "custom:Local Gateway": { apiKey: testKey }, "custom:Plain": { apiKey: testKey } },
    }));
    const picker = await (await app.request("/api/v1/services/models/custom")).json() as { groups: Array<{ service: string }> };
    const budget = await fetchBudget(app);
    const pickerIds = picker.groups.map((group) => group.service).sort();
    const budgetKeys = budget.statuses.map((row) => row.serviceKey).sort();
    expect(pickerIds).toEqual(["custom:Local Gateway", "custom:Plain"]);
    expect(budgetKeys).toEqual(pickerIds);
  });

  // 1666 号活体走查抓到的崩溃：预算键真正落盘后，Node 回退腿加载项目配置
  // （core zod LLMServiceEntrySchema，strict）即抛 Unrecognized key(s)，
  // /api/v1/agent 对话整个不可用。此前被「PUT 存不下预算」巧合掩盖。
  it("services 条目带预算键 / maxTokens 时项目配置可加载——/agent 走到会话检查而非 schema 崩溃", async () => {
    const { root, app } = seedApp();
    writeFileSync(join(root, "inkos.json"), JSON.stringify({
      name: "预算走查", version: "0.1.0",
      llm: {
        service: "custom:Local", defaultModel: "m",
        services: [
          { service: "custom", name: "Local", baseUrl: "http://127.0.0.1:9/v1", models: ["m"], dailyTokenBudget: 100, monthlyTokenBudget: 5000, confirmAtBudget: false, maxTokens: 2048 },
          { service: "deepseek", dailyTokenBudget: 0, maxTokens: 1.5 },
        ],
      },
    }));
    mkdirSync(join(root, ".inkos"), { recursive: true });
    const testKey = process.env.INKOS_TEST_LLM_KEY ?? "test-key-placeholder";
    writeFileSync(join(root, ".inkos", "secrets.json"), JSON.stringify({ services: { "custom:Local": { apiKey: testKey } } }));
    const res = await app.request("/api/v1/agent", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ sessionId: "no-such-session", instruction: "你好" }),
    });
    // 配置加载在会话加载之前：schema 崩溃时这里是 500（INKOS_ACTION_ERROR），
    // 修复后走到会话检查 = 404 SESSION_NOT_FOUND。
    const text = await res.text();
    expect(res.status, text).toBe(404);
    expect((JSON.parse(text) as { error: { code: string } }).error.code).toBe("SESSION_NOT_FOUND");
  });

  it("服务级 maxTokens 经 PUT 往返保留（Rust 持久化键，归一透传）", async () => {
    const { root, app } = seedApp();
    writeFileSync(join(root, "inkos.json"), JSON.stringify({
      llm: { services: [{ service: "custom", name: "Local", baseUrl: "http://127.0.0.1:9/v1", models: ["m"], maxTokens: 2048 }] },
    }));
    const res = await app.request("/api/v1/services/config", {
      method: "PUT", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ services: [{ service: "deepseek", baseUrl: "https://api.deepseek.com" }] }),
    });
    expect(res.status).toBe(200);
    const saved = JSON.parse(readFileSync(join(root, "inkos.json"), "utf-8")) as { llm: { services: Array<Record<string, unknown>> } };
    const local = saved.llm.services.find((entry) => entry.name === "Local");
    expect(local).toMatchObject({ maxTokens: 2048, models: ["m"] });
    // 载荷里的 maxTokens 也落盘（Rust from_json 同款）。
    const deepseek = saved.llm.services.find((entry) => entry.service === "deepseek");
    expect(deepseek).not.toHaveProperty("maxTokens");
  });

  it("PUT /services/config 数组载荷不丢预算键，二次保存既有条目预算保留（数据丢失点回归锁）", async () => {
    const { root, app } = seedApp();
    writeFileSync(join(root, "inkos.json"), JSON.stringify({ llm: {} }));
    const put = (services: unknown) => app.request("/api/v1/services/config", {
      method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ services }),
    });
    const savedEntry = (name: string) => {
      const saved = JSON.parse(readFileSync(join(root, "inkos.json"), "utf-8")) as { llm: { services: Array<Record<string, unknown>> } };
      return saved.llm.services.find((entry) => entry.name === name || entry.service === name);
    };
    // 首次保存：载荷里的预算键须落盘（此前数组分支在归一时就把它们丢了——
    // Node 腿无法经 API 存下任何预算）。
    const first = await put([{ service: "custom", name: "Local", baseUrl: "http://127.0.0.1:1234/v1", dailyTokenBudget: 1000, monthlyTokenBudget: 50000, confirmAtBudget: false }]);
    const firstText = await first.text();
    expect(first.status, firstText).toBe(200);
    expect(savedEntry("Local")).toMatchObject({ dailyTokenBudget: 1000, monthlyTokenBudget: 50000, confirmAtBudget: false });
    // 二次保存（动的是另一条目）：盘上已是数组形态，既有条目的预算键须保留。
    const second = await put([{ service: "deepseek", baseUrl: "https://api.deepseek.com" }]);
    expect(second.status).toBe(200);
    expect(savedEntry("Local")).toMatchObject({ dailyTokenBudget: 1000, monthlyTokenBudget: 50000, confirmAtBudget: false });
    // 非法预算值不入盘。
    await put([{ service: "openai", baseUrl: "https://api.openai.com/v1", dailyTokenBudget: 0, monthlyTokenBudget: -5 }]);
    expect(savedEntry("openai")).not.toHaveProperty("dailyTokenBudget");
    expect(savedEntry("openai")).not.toHaveProperty("monthlyTokenBudget");
  });

  it("PUT 章保存记账 → GET /writing-log-rows 行面（R51/1653）", async () => {
    const { app } = seedApp();
    // 章 1 正文改长（wordCount 变化 → 账本一行）。
    const edit = await app.request("/api/v1/books/b1/chapters/1", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ content: "# 风起\n\n林动睁开双眼，看见了一片崭新的天地与远方的山脉。" }),
    });
    expect(edit.status).toBe(200);
    const response = await app.request("/api/v1/writing-log-rows");
    expect(response.status).toBe(200);
    const body = (await response.json()) as {
      rows: Array<{ bookId: string; ts: string; chapterNum: number; before: number; after: number }>;
    };
    expect(body.rows).toHaveLength(1);
    expect(body.rows[0]).toMatchObject({ bookId: "b1", chapterNum: 1, before: 8 });
    expect(body.rows[0]!.after).toBeGreaterThan(body.rows[0]!.before);
    expect(typeof body.rows[0]!.ts).toBe("string");
  });

  it("GET /export format=docx → OOXML 4-part（R50/1652 全量面）", async () => {
    const { app } = seedApp();
    const response = await app.request("/api/v1/books/b1/export?format=docx");
    expect(response.status).toBe(200);
    expect(response.headers.get("Content-Type")).toBe(
      "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    );
    expect(response.headers.get("Content-Disposition")).toContain('filename="b1.docx"');
    const bytes = Buffer.from(await response.arrayBuffer());
    // zip 魔数（jszip STORE）。
    expect([...bytes.subarray(0, 4)]).toEqual([0x50, 0x4b, 0x03, 0x04]);
    // jszip 是 core 依赖（studio 无权直引）——条目名/正文按字节断言；内容级
    // 解包由 core golden-chapter-docx 测试（jszip 全量解析）覆盖。
    for (const entry of ["[Content_Types].xml", "_rels/.rels", "word/document.xml", "word/styles.xml"]) {
      expect(bytes.includes(Buffer.from(entry, "utf-8"))).toBe(true);
    }
    expect(bytes.includes(Buffer.from("导出测试书", "utf-8"))).toBe(true);
    expect(bytes.includes(Buffer.from("林动睁开双眼。", "utf-8"))).toBe(true);
  });

  it("GET /export format=docx chapters 子集 → 子集正文（R50/1652 子集面）", async () => {
    const { app } = seedApp();
    const response = await app.request("/api/v1/books/b1/export?format=docx&chapters=2");
    expect(response.status).toBe(200);
    const bytes = Buffer.from(await response.arrayBuffer());
    expect(bytes.includes(Buffer.from("正文二乙。", "utf-8"))).toBe(true);
    expect(bytes.includes(Buffer.from("林动睁开双眼", "utf-8"))).toBe(false);
  });

  it("POST export-save md-zip chapters 子集 → 落盘 b1.zip 正典扩展名 + 子集条目", async () => {
    const { bookDir, app } = await seedRegisteredApp();
    const response = await app.request("/api/v1/books/b1/export-save", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: '{"format":"md-zip","chapters":[1,3]}',
    });
    expect(response.status).toBe(200);
    const body = (await response.json()) as { ok: boolean; chapters: number; path: string; format: string };
    expect(body.ok).toBe(true);
    expect(body.format).toBe("md-zip");
    // 此前 body 的 chapters 被静默忽略=全量 3 章（契约谎言）。
    expect(body.chapters).toBe(2);
    // 落盘名=正典扩展名 b1.zip（此前 fmt 原样拼出 b1.md-zip）。
    expect(body.path.endsWith("b1.zip")).toBe(true);
    expect(body.path.endsWith("md-zip")).toBe(false);
    // jszip 是 core 依赖（studio 无权直引）——条目名以 UTF-8 明文出现在
    // local file header 与 central directory，按字节断言；内容级解包由
    // core work-export flow 测试（jszip 全量解析）覆盖。
    const zipBytes = readFileSync(join(bookDir, "b1.zip"));
    expect(zipBytes.includes(Buffer.from("00_ungrouped/0001_风起.md", "utf-8"))).toBe(true);
    expect(zipBytes.includes(Buffer.from("00_ungrouped/0003_收束.md", "utf-8"))).toBe(true);
    expect(zipBytes.includes(Buffer.from("manifest.json", "utf-8"))).toBe(true);
    expect(zipBytes.includes(Buffer.from("0002_云涌", "utf-8"))).toBe(false);
  });
});
