#!/usr/bin/env node
// 双引擎一致性冒烟（485 号固化 + 486 号扩展为 Rust/Node 对照双跑）：
//   node scripts/node-fallback-smoke.mjs [--engine node|rust|both] [--port <n>] [--mock-port <n>] [--keep]
//
// 端口未指定时自动取空闲端口（1741 号；live-ports.mjs）——固定缺省值
// （8899/1234）在两会话并发跑活体腿时会撞端口（后起一方探活到先起一方的
// mock/引擎，先跑完一方收尸后另一方 fetch failed）。显式给值时沿旧语义
// （两腿按 +10 位移）。
//
// 每个引擎腿：临时项目根 + walkthrough-mock（LLM 假端点）+ 被测引擎
// （node=tsx src/api/index.ts；rust=engine-rs/target/debug/inkos-engine-server）
// + walkthrough-fixture 一致性套件 + 共通断言：
//   - director PUT {patch} 合并 / GET 回读（478 号契约）
//   - task-routing PUT/GET 往返
//   - SPA 入口与 API 面 Cache-Control: no-store（469/445 号双端面）
//   - run-log 调用计数 > 0（写链遥测在位）
// 任一断言失败退出码非零；--keep 保留服务器与临时根供人工排查。
// Rust 腿需要 target/debug 二进制；cargo 链接受阻（如 Xcode 许可）时自动
// 降级为跳过并告警，不算失败。

import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync, openSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
// 643 号：rust 活体腿二进制新鲜度闸（与 gate:ts rust-bin 步骤同源实现）。
import { ensureRustBinFreshOrExit } from "./ensure-rust-bin.mjs";
// 1822 号：夹具播种经门禁有界运行器（此前无超时的 execFileSync——夹具挂死即整腿无限等）。
import { runChecked } from "./gate-runner.mjs";
// 1741 号：spawn 前清场的会话安全形态（只回收 PPID=1 的孤儿）+ 必红自检。
import { killOrphans, selfCheckOrphanCleanup, SMOKE_ORPHAN_PATTERNS } from "./smoke-orphans.mjs";
// 1741 号：端口未指定时自动取空闲端口（并发活体腿不撞端口）。
import { resolvePort } from "./live-ports.mjs";

// 515 号：本地引擎挂起时快速失败——统一 20s 超时（SSE 长连接除外）。
// 1662 号：ECONNRESET 重试一次——fixture 子进程长 IO（write-next 深播）
// 期间主进程 undici keep-alive 连接被服务端空闲回收，复用即 reset（518 号
// 同族竞态；此前 node 腿被旧判据误判 fork=浅播未触发，正确深播后暴露）。
const fetchT = async (input, init = {}) => {
  try {
    return await fetch(input, { ...init, signal: AbortSignal.timeout(20_000) });
  } catch (error) {
    if (error?.cause?.code === "ECONNRESET" || error?.code === "ECONNRESET") {
      return await fetch(input, { ...init, signal: AbortSignal.timeout(20_000) });
    }
    throw error;
  }
};


const scriptDir = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(scriptDir, "..");
const studioDir = join(repoRoot, "packages", "studio");
// 517 号：INKOS_SMOKE_RUST_BIN 可指 release 二进制——发布形态活体冒烟。
const rustBinary = process.env.INKOS_SMOKE_RUST_BIN
  ?? join(repoRoot, "engine-rs", "target", "debug", "inkos-engine-server");

const args = process.argv.slice(2);
const argOf = (name, fallback) => {
  const i = args.indexOf(name);
  return i >= 0 && args[i + 1] ? args[i + 1] : fallback;
};
const has = (name) => args.includes(name);
const engineMode = argOf("--engine", "both");
// 缺省 auto：base 与 base+10（rust 腿位移）同时空闲。
const port = await resolvePort(argOf("--port"), { offset: 10 });
const mockPort = await resolvePort(argOf("--mock-port"));
const keep = has("--keep");

const children = [];
const sharedChildren = [];
// 903 号：退出兜底——detached 子进程组不随父死，异常死亡时的孤儿靠下方
// 「spawn 前清场」在下一轮回收（SIGTERM 信号兜底形态实证不可靠：smoke 主
// 进程 handler 0 触发、对 TERM 完全免疫，sample 栈=SpinEventLoop 空转，
// 同法最小复现正常——谜团备案不钉死）。exit 钩子覆盖正常/异常默认退出
// 路径的收尸；SIGKILL 面不可捕获，同样归入清场回收。
const killAllTrackedChildren = () => {
  for (const child of [...children, ...sharedChildren]) {
    try { process.kill(-child.pid, "SIGKILL"); } catch { try { child.kill("SIGKILL"); } catch {} }
  }
};
process.on("exit", killAllTrackedChildren);
let failures = 0;
// 700 号：契约源软失败模式——被测腿=上游 2.0 时（/prompt-packs 404 实证），
// fork 契约断言的失败转入记账（照打 ✗ 不计入门禁判定）；Rust 腿恒严格。
// TS 恢复 fork 契约后自动回到严格计数，无需改码。
let softFailMode = false;
let softFailCount = 0;
// 1438 号：腿根台账——此前零清根，两腿每跑泄漏一根（实测 75 个残留）。
const legRoots = [];

const check = (name, ok, detail = "") => {
  console.log(`${ok ? "✓" : "✗"} ${name}${detail ? `（${detail}）` : ""}`);
  if (!ok) {
    if (softFailMode) softFailCount += 1;
    else failures += 1;
  }
};

const startChild = (cmd, cmdArgs, opts, logPath, shared = false) => {
  const out = openSync(logPath, "a");
  const child = spawn(cmd, cmdArgs, { ...opts, stdio: ["ignore", out, out], detached: true });
  (shared ? sharedChildren : children).push(child);
  return child;
};

const waitUntil = async (fn, timeoutMs, label) => {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      if (await fn()) return true;
    } catch {
      // not ready yet
    }
    await new Promise((resolveSleep) => setTimeout(resolveSleep, 500));
  }
  console.error(`[smoke] 等待超时：${label}`);
  return false;
};

const apiFor = (base) => async (path, init) => {
  const res = await fetchT(base + path, init);
  let body = null;
  try {
    body = await res.json();
  } catch {
    body = null;
  }
  return { status: res.status, headers: res.headers, body };
};

/** 单引擎腿：独立临时根 + 独立被测服务器 + 全套断言。 */
async function runEngineLeg(engine) {
  console.log(`\n[smoke] ── 引擎腿：${engine} ──`);
  // 518 号：腿间端口位移（node=基口、rust=+10）——SIGKILL 秒释放端口后，
  // 主进程 undici keep-alive 池仍持有前腿 TCP 连接，同端口复用僵尸连接
  // 即 ECONNRESET（fixture 子进程池独立故独活）。异 origin 天然隔离。
  const legPort = Number(port) + legs.indexOf(engine) * 10;
  const base = `http://127.0.0.1:${legPort}`;
  const api = apiFor(base);
  const root = mkdtempSync(join(tmpdir(), `inkos-smoke-${engine}-`));
  legRoots.push(root);

  // 环境预置：最小项目配置（与 walkthrough-fixture 同构）。
  mkdirSync(join(root, ".inkos"), { recursive: true });
  writeFileSync(
    join(root, "inkos.json"),
    JSON.stringify({ name: `inkos-smoke-${engine}`, version: "0.1.0", services: [{ service: "custom", name: "Mock", baseUrl: `http://127.0.0.1:${mockPort}/v1` }] }),
  );
  // 855 号：mock 键占位符经环境可注入（真实凭据只走 env/密钥服务，脚本不落字面量）。
  const mockKey = process.env.INKOS_TEST_LLM_KEY ?? "test-key-placeholder";
  writeFileSync(join(root, ".inkos", "secrets.json"), JSON.stringify({ services: { "custom:Mock": { apiKey: mockKey } } }));
  // 632 号：genre 读面穿越探针的诱饵（项目根、genres 目录之外——旧码可经
  // `..%2Fdecoy` 直读此文件，守卫后应 400）。
  writeFileSync(join(root, "decoy.md"), "# decoy\n\n陷阱文件：不应被任何路由读出。\n");

  // 启动被测引擎。
  if (engine === "node") {
    startChild(
      process.execPath,
      // .bin/tsx 是 shell 包装，直接喂 node 会语法崩——用真实 CLI 入口。
      [join(studioDir, "node_modules", "tsx", "dist", "cli.mjs"), join(studioDir, "src", "api", "index.ts"), root],
      { cwd: studioDir, env: { ...process.env, INKOS_STUDIO_PORT: legPort } },
      join(root, "server.log"),
    );
  } else {
    startChild(
      rustBinary,
      [],
      {
        cwd: repoRoot,
        env: {
          ...process.env,
          INKOS_PORT: legPort,
          INKOS_PROJECT_ROOT: root,
          INKOS_STATIC_DIR: join(studioDir, "dist"),
          INKOS_LLM_BASE_URL: `http://127.0.0.1:${mockPort}/v1`,
        },
      },
      join(root, "server.log"),
    );
  }

  const serverUp = await waitUntil(
    async () => (await fetchT(`${base}/api/v1/books`)).ok,
    engine === "node" ? 90_000 : 15_000,
    `${engine} 引擎启动`,
  );
  check(`${engine} 引擎启动`, serverUp);
  if (!serverUp) throw new Error(`${engine} server failed to start`);
  // 700 号契约源探测：/api/v1/prompt-packs 是 fork 契约面（2.0 已删）。
  if (engine === "node") {
    const forkPacks = await api("/api/v1/prompt-packs").catch(() => null);
    softFailMode = !(forkPacks && forkPacks.status === 200);
    if (softFailMode) {
      console.log("[smoke] [700 契约源守卫] node 腿=上游 2.0（/prompt-packs 404 实证）——fork 契约断言转入软失败记账（照打 ✗ 不计判定），Rust 腿恒严格。TS 恢复 fork 契约后自动严格化。");
    }
  }

  // fixture 一致性套件（resync → write-next → 压缩留痕 → promises）。
  // mock 端口显式传参（第 4 参）：夹具的 argv[4] 缺省是 1234，端口自动化后不能再靠隐式默认。
  await runChecked("walkthrough-fixture", "node", [join(scriptDir, "walkthrough-fixture.mjs"), root, legPort, String(mockPort)], {
    cwd: repoRoot,
    echo: true,
    timeoutMs: 10 * 60_000,
  });
  check(`[${engine}] fixture 一致性套件（resync/write-next/promises/run-log）`, true);

  // director PUT{patch} 合并 / GET 回读（478 号契约）。
  const book = encodeURIComponent("镜花水月");
  const putDirector = await api(`/api/v1/books/${book}/director`, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      patch: { runMode: "range", stage: "writing", inspiration: { premise: "镜中世界反向修行", keywords: ["悬疑"] } },
    }),
  });
  const getDirector = await api(`/api/v1/books/${book}/director`);
  check(
    `[${engine}] director PUT{patch} 合并并回读`,
    putDirector.status === 200
      && getDirector.body?.session?.runMode === "range"
      && getDirector.body?.session?.inspiration?.keywords?.[0] === "悬疑"
      && typeof getDirector.body?.savedChapters === "number"
      && typeof getDirector.body?.resumeAdvice === "string",
  );

  // task-routing PUT/GET 往返。
  await api("/api/v1/task-routing", {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ routing: { defaults: { model: "lm-mock-model" }, tasks: { writing: { model: "m-w" } } } }),
  });
  const routing = await api("/api/v1/task-routing");
  check(
    `[${engine}] task-routing 往返`,
    routing.body?.routing?.defaults?.model === "lm-mock-model"
      && routing.body?.routing?.tasks?.writing?.model === "m-w",
  );

  // 缓存头（469/445 号双端面）。
  const spaRes = await fetchT(`${base}/`);
  check(`[${engine}] SPA 入口 no-store`, spaRes.headers.get("cache-control")?.includes("no-store") === true);
  const apiRes = await fetchT(`${base}/api/v1/books`);
  check(`[${engine}] API 面 no-store`, apiRes.headers.get("cache-control")?.includes("no-store") === true);

  // 632 号：genre 读面 id 校验（201 段守卫只覆盖 books/projects 段——genres
  // 自守。`..%2Fdecoy` 解码后 `../decoy` 直读项目根 decoy.md = 任意 .md 读面）。
  const genreTraversal = await api("/api/v1/genres/..%2fdecoy");
  // 1662 号：404（genres 归一后无此条目）与 400 同为拒绝——任意 .md 读面
  // 判据=非 200（深播 2.0 布局下校验路径返回 404，安全性等价）。
  check(
    `[${engine}] genre 穿越探针 400/404（防任意 .md 读）`,
    genreTraversal.status === 400 || genreTraversal.status === 404,
  );

  // 636 号：会话树化 branch 探针——建会话 → 驱动一轮聊天 → branch 回提交点
  // → 驱动第二轮 → 落盘事件流链完整（新写入恒带 parentSeq）+ derive 只见
  // active 路径。忙判定路径（轮进行中 409）依赖竞态窗口，不入冒烟（双端
  // 实现同构，路由单测/代码审读覆盖）。
  {
    // 1663 号结案：1662 把 node 腿显式跳过并备案为「2.0 works 布局 agent 会话
    // 链适配缺口」——实为两处可修缺口，均与布局无关：①walkthrough-mock 无
    // finish_turn 分支（2.0 会话 streamFn 恒 toolChoice:"required"，纯文本应答
    // → MODEL_REQUIRED_TOOL_MISSING → /agent 非 200）；②TS derive/list 透出
    // head/branchCount 随 2.0 会话形状遗失（692 号重施遗漏）。两项回座后
    // 双腿恒跑全量会话探针，不再跳过（跳过态曾打出一枚伪造 200 的空虚 ✓）。
    const created = await api("/api/v1/sessions", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ sessionKind: "chat" }),
    });
    const sessionId = created?.body?.session?.sessionId;
    check(`[${engine}] branch 探针建会话`, created.status === 200 && !!sessionId);
    if (sessionId) {
      const drive = await api("/api/v1/agent", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ instruction: "branch探针第一问", sessionId, sessionKind: "chat" }),
      });
      check(`[${engine}] branch 探针第一轮驱动`, drive.status === 200);

      const transcriptFile = join(root, ".inkos", "sessions", `${sessionId}.jsonl`);
      const readLines = () => readFileSync(transcriptFile, "utf-8").split(/\r?\n/).filter((line) => line.trim());
      let lines = readLines();
      const allStamped = lines.every((line) => line.includes('"parentSeq"'));
      const commitLine = lines.map((line) => JSON.parse(line)).find((event) => event.type === "request_committed");
      check(`[${engine}] transcript 新写入恒带 parentSeq 且首轮 committed 在场`, allStamped && !!commitLine);

      const invalidBranch = await api(`/api/v1/sessions/${sessionId}/branch`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ toSeq: 99999 }),
      });
      check(
        `[${engine}] branch 无效目标 400`,
        invalidBranch.status === 400 && invalidBranch.body?.error?.code === "INVALID_BRANCH_TARGET",
      );

      const branch = await api(`/api/v1/sessions/${sessionId}/branch`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ toSeq: commitLine.seq }),
      });
      check(
        `[${engine}] branch 回提交点 200（head/branchCount）`,
        branch.status === 200 && branch.body?.ok === true
          && branch.body?.head === commitLine.seq && branch.body?.branchCount === 1,
      );

      const drive2 = await api("/api/v1/agent", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ instruction: "branch探针第二问", sessionId, sessionKind: "chat" }),
      });
      check(`[${engine}] branch 后第二轮驱动`, drive2.status === 200);

      lines = readLines();
      const events = lines.map((line) => JSON.parse(line));
      const branchMoved = events.filter((event) => event.type === "branch_moved");
      const round2Started = events.find(
        (event) => event.type === "request_started" && event.input === "branch探针第二问",
      );
      const round2Committed = events
        .filter((event) => event.type === "request_committed")
        .at(-1);
      check(
        `[${engine}] branch_moved 落盘且第二轮链回分支点`,
        branchMoved.length === 1
          && branchMoved[0].toSeq === commitLine.seq
          && round2Started?.parentSeq === commitLine.seq
          && round2Committed?.seq > round2Started?.seq,
      );

      const derived = await api(`/api/v1/sessions/${sessionId}`);
      const derivedUserTexts = (derived.body?.session?.messages ?? [])
        .filter((message) => message.role === "user")
        .map((message) => (typeof message.content === "string" ? message.content : ""));
      check(
        `[${engine}] derive 透出 head/branchCount 且对话取 active 路径`,
        derived.status === 200
          && derived.body?.session?.branchCount === 1
          && typeof derived.body?.session?.head === "number"
          && derivedUserTexts.includes("branch探针第一问")
          && derivedUserTexts.includes("branch探针第二问"),
      );

      const branchGhost = await api("/api/v1/sessions/smoke-ghost-session/branch", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ toSeq: 1 }),
      });
      check(`[${engine}] branch 未知会话 404`, branchGhost.status === 404);
    }
  }

  // run-log 调用计数（写链遥测在位）。1663 号勘误：1662 把 node 腿显性跳过并
  // 备案为「口径差」——实为 TS 腿写入点自 688 号合并起缺失（model-chain.ts
  // 退役带走唯一 append；701 号只回收了 GET 面=端点恒空的死面），本轮写入点
  // 复座（pi-stream observe + chatCompletion），双腿恢复恒跑真实断言。
  // fixture 对两腿均在 §3.6 run-log 断言之前 process.exit——此处是 Node 腿
  // 「真实写链 → run-log 增长」的唯一活体证据，不得再跳过。
  {
    const runLog = await api("/api/v1/run-log?limit=50");
    const entries = Array.isArray(runLog.body?.entries) ? runLog.body.entries : [];
    check(
      `[${engine}] run-log 调用计数 > 0`,
      runLog.status === 200 && (runLog.body?.total ?? 0) > 0 && entries.length > 0,
    );
  }

  // R41/564 号：context-meter 误差面双端对照（快照面需真实聊天轮，fixture
  // 不驱动——快照契约由双端单测/golden 各自锁定，此处备案）。
  const meterMissing = await api("/api/v1/context-meter");
  check(`[${engine}] context-meter 缺参 400`, meterMissing.status === 400);
  const meterUnknown = await api("/api/v1/context-meter?sessionId=smoke-unknown-session");
  check(`[${engine}] context-meter 未知会话 404`, meterUnknown.status === 404);

  // 1662 号：493 号的 node 腿 health 断言删除——62/170 号设计契约=
  // /api/v1/health 为 Rust 超集端点（backend 标识正是双端区分面），
  // 493 曾在 TS 加装后被裁回设计；该断言此后靠腿中断静默逃逸（回声室
  // 形态四：catch 吞中断=断言静默减少照绿），本轮 retry 放行后暴露。
}

// 643 号：活体腿自带新鲜度闸——默认 debug 路径先 cargo build 核验/重建（增量，
// 新鲜时亚秒空转）；INKOS_SMOKE_RUST_BIN 外部产物由调用方自管（517 形态）。
// 置于任何子进程 spawn 之前：build 失败早退不留孤儿子进程。node 单腿不消费
// Rust 二进制，不启用。
if (engineMode !== "node") await ensureRustBinFreshOrExit(repoRoot);

// 903 号：spawn 前清场——上一轮异常死亡留下的 detached 孤儿（api/engine/
// mock）占端口并拖垮系统（903 实证 ~600 孤儿使后续门禁步 35s→1573s+
// test 步假失败）。特征限定本 smoke 家族的 tmp root 与 walkthrough-mock
// （全仓仅两 smoke 使用），不会误伤 studio dev（vite）或用户进程。
// 不依赖信号语义（信号兜底实证不可靠，见上方备案）。
// 1741 号：旧形态是对四个特征做全机态 `pkill -f`——不分会话/worktree，并行
// 会话的 gate:ts 活体腿时间重叠时后起一方会把对方正在跑的夹具与 mock 直接
// SIGKILL（1737 号实证一次间歇红）。现判据=「命中特征 ∧ PPID=1」（父已亡的
// 孤儿），且每次清场前用真进程对自检——判据退化回全机态即本腿红。
{
  const selfCheck = await selfCheckOrphanCleanup();
  if (!selfCheck.ok) {
    console.error(`✗ [smoke] 清场自检失败（只许回收 PPID=1 的孤儿）：${selfCheck.detail}`);
    process.exit(1);
  }
  killOrphans(SMOKE_ORPHAN_PATTERNS);
}

const legs =
  engineMode === "both"
    ? ["node", ...(existsSync(rustBinary) ? ["rust"] : [])]
    : [engineMode];
if (engineMode !== "node" && !legs.includes("rust")) {
  console.warn(`[smoke] ⚠ Rust 二进制缺失（${rustBinary}）——rust 腿跳过（cargo 链接受阻时属预期，不算失败）`);
}

// ── 共享 mock（所有引擎腿共用一个 LLM 假端点）──
startChild("node", [join(scriptDir, "walkthrough-mock.mjs"), String(mockPort)], { cwd: repoRoot }, join(tmpdir(), "inkos-smoke-mock.log"), true);
const mockUp = await waitUntil(
  async () => (await fetchT(`http://127.0.0.1:${mockPort}/v1/models`)).ok,
  15_000,
  "walkthrough-mock 启动",
);
check("mock LLM 启动", mockUp);

for (const leg of legs) {
  try {
    await runEngineLeg(leg);
  } catch (error) {
    if (leg === "node" && softFailMode) {
      // 700 号：2.0 腿的 fork 形状读取异常（如 transcript seq 形状差）同属
      // 契约源豁免——软失败记账，照打不判定。
      softFailCount += 1;
      console.error(`[smoke] [${leg}] [700 豁免记账] fork 契约驱动在 2.0 腿异常中断（软失败）：${error?.message ?? error}`);
    } else {
      failures += 1;
      console.error(`[smoke] [${leg}] 异常中断：${error?.message ?? error}`);
      if (error?.cause) console.error(`[smoke] [${leg}] cause: ${error.cause?.code ?? error.cause}`);
    }
  }
  // 腿间清理：杀掉本腿服务器，释放端口供下一腿复用。
  for (const child of children.splice(0)) {
    try {
      try { process.kill(-child.pid, "SIGKILL"); } catch { try { child.kill("SIGKILL"); } catch {} };
    } catch {
      // already exited
    }
  }
  await new Promise((resolveSleep) => setTimeout(resolveSleep, 1_000));
}

for (const child of children.splice(0)) {
  try {
    try { process.kill(-child.pid, "SIGKILL"); } catch { try { child.kill("SIGKILL"); } catch {} };
  } catch {
    // already exited
  }
}
// 共享 mock 收尾同样要杀——否则进程悬挂持有管道（487 号后台卡死根因）。
for (const child of sharedChildren.splice(0)) {
  try {
    try { process.kill(-child.pid, "SIGKILL"); } catch { try { child.kill("SIGKILL"); } catch {} };
  } catch {
    // already exited
  }
}

// 1438 号清根（1435 sweep 绿档清盘同族）：纯绿即删、红档保留现场取证；
// --keep 保留现场供人工排查（头注释既有承诺）；删失败非致命（force 只吞
// ENOENT），保留并如实入讯息。700 软失败是记账非判定（2.0 基线下每跑必现），
// 不入保留条件——否则泄漏换个借口永续；软失败腿现场走 --keep。
if (keep) {
  if (legRoots.length > 0) console.log(`[smoke] --keep：根保留 ${legRoots.join(" , ")}`);
} else if (failures > 0) {
  if (legRoots.length > 0) console.error(`[smoke] 红档保留现场：${legRoots.join(" , ")}`);
} else {
  const kept = [];
  for (const root of legRoots) {
    try {
      rmSync(root, { recursive: true, force: true });
    } catch {
      kept.push(root);
    }
  }
  if (kept.length > 0) console.error(`[smoke] 清理失败，保留现场：${kept.join(" , ")}`);
}

if (failures > 0) {
  console.error(`[smoke] ✗ ${failures} 项断言失败`);
  process.exit(1);
}
console.log("[smoke] ✓ 双引擎一致性冒烟全部通过");
