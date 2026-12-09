#!/usr/bin/env node
// 走查环境一键编排（437 号，405 号遗留第 2 项收口）：mock + 引擎 + fixture 数据
// 三件套一条命令拉起，浏览器直接开走。
//
//   node scripts/walkthrough-env.mjs [--engine rust|node] [--port 8787] [--mock-port 1234] [--root <dir>] [--build]
//
// --engine rust（默认）= inkos-engine-server；--engine node = studio server
// 回退端（tsx src/api/index.ts，LLM 走项目配置 custom:Mock——644 号：642 号
// write-next 可停性修复面在 Node 直连端点，活体走查须能指定回退端后端）。
// 默认 root=/tmp/inkos-walk-env（已存在则复用，fixture 脚本幂等）。
// --build：引擎二进制或 studio dist 缺失时自动构建（默认只检查并给出命令）。
//
// 编排内容：
//   1. 启动 walkthrough-mock（LLM 假端点）；
//   2. 启动被测后端（Rust 引擎 env 直配 LLM；Node 回退端先写与 fixture 同形
//      的最小项目配置再起——510 号启动检查要求 root 已有 inkos.json）；
//   3. 双端就绪探测后调 walkthrough-fixture.mjs 写 fixture 书 + resync +
//      write-next + 断言（详见该脚本）；
//   4. 打印走查地址；Ctrl+C 一并停掉两进程（数据留在 root 供复跑）。
//
// 本脚本只编排不造数据——数据面单点在 walkthrough-fixture.mjs（405/406 号）。

import { spawn } from "node:child_process";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
// 1741 号：spawn 前清场的会话安全形态（只回收 PPID=1 的孤儿）。
import { killOrphans, selfCheckOrphanCleanup } from "./smoke-orphans.mjs";
// 1822 号：--build 的两步构建经门禁有界运行器（此前无超时的 spawnSync）。
import { HANG_EXIT_CODE, runBounded } from "./gate-runner.mjs";

const scriptDir = dirname(fileURLToPath(import.meta.url));
const repoRoot = join(scriptDir, "..");

function parseArgs(argv) {
  const out = { engine: "rust", port: "8787", mockPort: "1234", root: "/tmp/inkos-walk-env", build: false };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === "--engine") out.engine = argv[++i];
    else if (a === "--port") out.port = argv[++i];
    else if (a === "--mock-port") out.mockPort = argv[++i];
    else if (a === "--root") out.root = argv[++i];
    else if (a === "--build") out.build = true;
    else if (a === "--help" || a === "-h") out.help = true;
    else {
      console.error(`未知参数：${a}`);
      process.exit(2);
    }
  }
  if (out.engine !== "rust" && out.engine !== "node") {
    console.error(`--engine 仅支持 rust|node（收到 ${out.engine}）`);
    process.exit(2);
  }
  return out;
}

const args = parseArgs(process.argv.slice(2));
if (args.help) {
  console.log("用法：node scripts/walkthrough-env.mjs [--engine rust|node] [--port 8787] [--mock-port 1234] [--root <dir>] [--build]");
  process.exit(0);
}

const engineBin = join(repoRoot, "engine-rs", "target", "debug", "inkos-engine-server");
const studioDist = join(repoRoot, "packages", "studio", "dist");
const mockScript = join(scriptDir, "walkthrough-mock.mjs");
const fixtureScript = join(scriptDir, "walkthrough-fixture.mjs");

async function run(cmd, cmdArgs, cwd, label, slug) {
  console.log(`[env] ${label}: ${cmd} ${cmdArgs.join(" ")}`);
  const r = await runBounded(slug, cmd, cmdArgs, { cwd, echo: true });
  if (r.aborted || r.status !== 0) {
    console.error(`[env] ✗ ${label} 失败`);
    process.exit(r.aborted ? HANG_EXIT_CODE : 1);
  }
}

// ── 前置检查（--build 时自动补齐）──
if (args.engine === "rust" && !existsSync(engineBin)) {
  if (args.build) await run("cargo", ["build"], join(repoRoot, "engine-rs"), "构建引擎", "build-engine");
  else {
    console.error(`[env] ✗ 引擎二进制缺失：${engineBin}`);
    console.error("    先构建：cd engine-rs && cargo build（或本脚本加 --build）");
    process.exit(1);
  }
}
if (!existsSync(join(studioDist, "index.html"))) {
  if (args.build) await run("pnpm", ["--filter", "./packages/studio", "build"], repoRoot, "构建 studio", "build-studio");
  else {
    console.error(`[env] ✗ studio dist 缺失：${studioDist}`);
    console.error("    先构建：pnpm --filter ./packages/studio build（或本脚本加 --build）");
    process.exit(1);
  }
}
for (const f of [mockScript, fixtureScript]) {
  if (!existsSync(f)) {
    console.error(`[env] ✗ 配套脚本缺失：${f}`);
    process.exit(1);
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitReady(name, url, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const ok = await fetch(url).then((r) => r.ok).catch(() => false);
    if (ok) {
      console.log(`[env] ✓ ${name} 就绪（${url}）`);
      return true;
    }
    await sleep(400);
  }
  return false;
}

const children = [];
let shuttingDown = false;
// 1087 号（903/817 判例对齐 export-epub-smoke 形态）：SIGTERM 兜底形态实证
// 不可靠（Node 26 detached 语境子进程信号免疫——1086 实测 3 孤儿残留）——
// 进程组 SIGKILL + exit 钩子收尸 + spawn 前清场。
function killAllTrackedChildren() {
  for (const child of children) {
    try { try { process.kill(-child.pid, "SIGKILL"); } catch { try { child.kill("SIGKILL"); } catch {} }; } catch { /* exited */ }
  }
}
// spawn 前清场：回收上一轮泄漏孤儿（1086 号实测 3 个 tsx studio server 残留）。
// 1741 号：旧形态 `pkill -f tsx/dist/cli.mjs` 是全机态——会连带杀掉并行会话的
// duel sidecar / 探针与本机任何 tsx 进程；现只回收 PPID=1 的孤儿（上一轮泄漏
// 的 detached server）。自检失败（判据退化）时放弃清场而非误杀；端口被存活
// 进程占用时由下方就绪探测超时报出，不再靠杀进程腾位。
await (async () => {
  const selfCheck = await selfCheckOrphanCleanup();
  if (!selfCheck.ok) {
    console.warn(`[env] 清场自检失败，跳过孤儿回收（${selfCheck.detail}）`);
    return;
  }
  killOrphans(["tsx/dist/cli\\.mjs"]);
})();
function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`\n[env] 收到 ${signal}，停止子进程…`);
  killAllTrackedChildren();
  process.exit(0);
}
process.on("SIGINT", () => shutdown("SIGINT"));
process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("exit", killAllTrackedChildren);

// ── 1. mock ──
const mock = spawn(process.execPath, [mockScript, args.mockPort], { stdio: "inherit" });
children.push(mock);
mock.on("exit", (code) => {
  if (!shuttingDown) console.error(`[env] ✗ mock 意外退出（${code}）`);
});

if (!(await waitReady("mock", `http://127.0.0.1:${args.mockPort}/v1/models`, 15000))) {
  console.error("[env] ✗ mock 未就绪");
  shutdown("timeout");
}

// ── 2. 被测后端（rust=引擎 / node=studio 回退端）──
const backendLabel = args.engine === "node" ? "回退端" : "引擎";
let backend;
if (args.engine === "node") {
  // node 回退端启动要求 root 已有项目配置（510 号启动检查）——先写与 fixture
  // 同形的最小配置（fixture 随后幂等重写），LLM 走 custom:Mock → walkthrough-mock。
  // 706 号：不再带 writing 段——2.0 ProjectConfigSchema strict 无此键，
  // 写入即 boot 崩（resolveEffectiveLLMConfig ZodError；696/698 同型契约源自适应，
  // env 先于后端启动无法探测，按 688 双栈定线 node 腿=2.0 基底硬适配；
  // fork-node 契约恢复时本段随 walkthrough-fixture 的 forkContract 分支一并恢复）。
  mkdirSync(join(args.root, ".inkos"), { recursive: true });
  writeFileSync(join(args.root, "inkos.json"), JSON.stringify({
    name: "walkthrough",
    version: "0.1.0",
    language: "zh",
    llm: {
      service: "custom:Mock",
      defaultModel: "lm-mock-model",
      services: [{ service: "custom", name: "Mock", baseUrl: `http://127.0.0.1:${args.mockPort}/v1` }],
    },
  }, null, 2));
  // 855 号：mock 键占位符经环境可注入（真实凭据只走 env/密钥服务，脚本不落字面量）。
  const mockKey = process.env.INKOS_TEST_LLM_KEY ?? "test-key-placeholder";
  writeFileSync(join(args.root, ".inkos", "secrets.json"), JSON.stringify({
    services: { "custom:Mock": { apiKey: mockKey } },
  }));
  // .bin/tsx 是 shell 包装，直接喂 node 会语法崩——用真实 CLI 入口（515 号）。
  backend = spawn(process.execPath, [
    join(repoRoot, "packages", "studio", "node_modules", "tsx", "dist", "cli.mjs"),
    join(repoRoot, "packages", "studio", "src", "api", "index.ts"),
    args.root,
  ], {
    stdio: "inherit",
    cwd: repoRoot,
    env: { ...process.env, INKOS_STUDIO_PORT: args.port, INKOS_PROJECT_ROOT: args.root },
  });
} else {
  backend = spawn(engineBin, [], {
    stdio: "inherit",
    cwd: repoRoot,
    env: {
      ...process.env,
      INKOS_PROJECT_ROOT: args.root,
      // /v1 必须带：模型列表与 chat/completions 都走 mock 的 /v1 面（436 号实测）。
      INKOS_LLM_BASE_URL: `http://127.0.0.1:${args.mockPort}/v1`,
      INKOS_LLM_API_KEY: process.env.INKOS_TEST_LLM_KEY ?? "test-key-placeholder",
      INKOS_LLM_MODEL: "lm-mock-model",
      INKOS_STATIC_DIR: studioDist,
      INKOS_PORT: args.port,
      INKOS_BUILTIN_GENRES_DIR: join(args.root, "assets", "genres"),
    },
  });
}
children.push(backend);
backend.on("exit", (code) => {
  if (!shuttingDown) console.error(`[env] ✗ ${backendLabel}意外退出（${code}）`);
});

const base = `http://127.0.0.1:${args.port}`;
if (!(await waitReady(backendLabel, `${base}/api/v1/books`, 30000))) {
  console.error(`[env] ✗ ${backendLabel}未就绪`);
  shutdown("timeout");
}

// ── 3. fixture 数据（幂等，可重复跑）──
console.log("[env] 写入 fixture 数据 + resync + write-next …");
const fixtureExit = await new Promise((resolve) => {
  const fixture = spawn(process.execPath, [fixtureScript, args.root, args.port, args.mockPort], {
    stdio: "inherit",
  });
  fixture.on("exit", resolve);
});
if (fixtureExit !== 0) {
  console.error(`[env] ✗ fixture 断言失败（exit ${fixtureExit}），环境保持运行供排查`);
  shutdown("fixture-failed");
}

// ── 4. 就绪提示，常驻直到 Ctrl+C ──
console.log("");
console.log("════════════════════════════════════════════════");
console.log(`[env] ✓ 走查环境就绪：${base}（后端 ${backendLabel}，项目根 ${args.root}）`);
console.log("[env]   四 UI 面点验要点见上方 fixture 输出；Ctrl+C 停止。");
console.log("════════════════════════════════════════════════");
await new Promise(() => {});
