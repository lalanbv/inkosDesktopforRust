// InkOS 网页版一键启动器（1719 号落库；1722 号可测试化重构+新鲜度修正）。
//
// 用途：不依赖桌面壳，直接在浏览器使用工作台——`pnpm web` 后开
// http://localhost:4567/。底层拉起 Rust 引擎（inkos-engine-server）：
// 单进程同时服务 /api/v1/* 与静态前端面（INKOS_STATIC_DIR），即网页版。
//
// 背景（1719 号诊断）：4567 是壳层 DEFAULT_STUDIO_PORT，此前只有桌面壳
// 运行期间才有服务监听；引擎直跑默认端口又是 8787 且不挂静态面，浏览器
// 按文档开 4567 恒「拒绝连接」。本启动器 + 引擎默认面修复（同号）把
// 「网页版」变成一条受支持的一等入口。
//
// 行为：
// - 引擎二进制解析顺序：src-tauri/target/release/engine-rust/（壳同款布局，
//   打包面 static/ 相邻）→ engine-rs/target/release → engine-rs/target/debug；
//   都缺失时报构建指引退出。
// - 静态前端面解析顺序（1722 号新鲜度修正）：packages/studio/dist →
//   <引擎同目录>/static → src-tauri/engine-rust/static，取第一个含
//   index.html 的目录显式注入 INKOS_STATIC_DIR。dist 放首位：门禁链每轮
//   重建 dist（内容寻址换名），烤入面靠手工 rsync 易陈旧——1722 号实测
//   烤入面落后 dist 四天（1720 新 UI 不在烤入面）。bin 侧 exe 相邻兜底
//   不变（打包直跑场景无 dist 可选）。三处都无 → 纯 API 启动并明示。
// - 项目根：--root <dir> > INKOS_PROJECT_ROOT > 仓库根；须含 inkos.json。
// - 端口：--port <n> > INKOS_WEB_PORT > 4567；被占自动后移（同壳层
//   pick_free_port 语义，探测上限 +1000 且不越 65535），实际地址启动后
//   打印。
// - 信号：SIGINT/SIGTERM 原样转发引擎（引擎优雅停机：SSE flush + 排空），
//   引擎退出后本进程以其退出码退出，不留孤儿。
//
// 可测试化（1722 号）：解析/探测逻辑全部提为纯函数并 export；main 仅在
// 直接执行时运行（import 不触发）。逐功能装置=scripts/web-server.test.mjs
// （pnpm web:test）；不在 gate:ts 门禁链（被测对象是启动器非产品面），
// 改动本文件时必跑该装置。退出码：0=正常随引擎退出；1=装配失败。

import { spawn } from "node:child_process";
import { createServer } from "node:net";
import { existsSync, realpathSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");

// ---- 参数解析（--key value 与 --key=value 两形态都收） ----
export function parseArg(argv, name) {
  const idx = argv.indexOf(`--${name}`);
  if (idx >= 0 && idx + 1 < argv.length) return argv[idx + 1];
  const prefixed = argv.find((a) => a.startsWith(`--${name}=`));
  return prefixed ? prefixed.slice(name.length + 3) : undefined;
}

// ---- 项目根：必须含 inkos.json（与 studio 启动门同语义） ----
export function resolveProjectRoot(rootArg, envRoot, fallbackRoot) {
  const projectRoot = resolve(rootArg ?? envRoot ?? fallbackRoot);
  if (!existsSync(join(projectRoot, "inkos.json"))) {
    throw new Error(
      [
        "",
        `启动失败：${projectRoot} 不是 InkOS 项目目录（缺 inkos.json）。`,
        "Failed to start web server: not an InkOS project directory (inkos.json missing).",
        "",
        "请用 --root 指定项目根，或先在目标目录执行 inkos init。",
        "Pass --root <dir> or run `inkos init` in the target directory first.",
      ].join("\n"),
    );
  }
  return projectRoot;
}

// ---- 引擎二进制解析（第一个存在且是文件的候选；无 → null） ----
export function resolveEngineBin(repoRoot) {
  const candidates = [
    join(repoRoot, "src-tauri/target/release/engine-rust/inkos-engine-server"),
    join(repoRoot, "engine-rs/target/release/inkos-engine-server"),
    join(repoRoot, "engine-rs/target/debug/inkos-engine-server"),
  ];
  return candidates.find((p) => existsSync(p) && statSync(p).isFile()) ?? null;
}

// ---- 静态前端面解析（第一个含 index.html 的候选；无 → null = 纯 API） ----
export function resolveStaticDir(repoRoot, engineBinDir) {
  const candidates = [
    join(repoRoot, "packages/studio/dist"), // 1722 号：dist 最鲜（门禁链每轮重建）
    join(engineBinDir, "static"), // 打包布局 exe 相邻
    join(repoRoot, "src-tauri/engine-rust/static"), // 烤入源面（手工 rsync 刷新）
  ];
  return (
    candidates.find((p) => existsSync(join(p, "index.html")) && statSync(join(p, "index.html")).isFile()) ??
    null
  );
}

// ---- 端口探测：bind 成功 = 空闲（TOCTOU 缝隙与壳层 pick_free_port 同豁免） ----
export function probeFree(port) {
  return new Promise((resolveProbe) => {
    const srv = createServer();
    srv.once("error", () => resolveProbe(null)); // EADDRINUSE/EACCES 等一律视为不可用
    srv.listen(port, "127.0.0.1", () => {
      srv.close(() => resolveProbe(port));
    });
  });
}

// ---- 端口扫描：自 base 起找第一个空闲口；上限 +span 且不越 65535 ----
export async function pickFreePort(base, span = 1000) {
  const upper = Math.min(base + span, 65535);
  for (let p = base; p <= upper; p += 1) {
    // 串行探测：找到第一个空闲端口即停
    // eslint-disable-next-line no-await-in-loop
    const free = await probeFree(p);
    if (free !== null) return free;
  }
  return null;
}

const ENGINE_MISSING_MESSAGE = [
  "",
  "未找到引擎二进制（inkos-engine-server）。",
  "Engine binary not found. Build it first:",
  "",
  "  cd engine-rs && cargo build --release",
  "",
  "（打包布局可用 src-tauri 打包脚本产出 src-tauri/target/release/engine-rust/）",
].join("\n");

async function main() {
  const argv = process.argv.slice(2);
  const rootArg = parseArg(argv, "root");
  const portArg = parseArg(argv, "port");

  let projectRoot;
  try {
    projectRoot = resolveProjectRoot(rootArg, process.env.INKOS_PROJECT_ROOT, repoRoot);
  } catch (err) {
    console.error(err.message);
    process.exit(1);
  }

  const engineBin = resolveEngineBin(repoRoot);
  if (!engineBin) {
    console.error(ENGINE_MISSING_MESSAGE);
    process.exit(1);
  }

  const staticDir = resolveStaticDir(repoRoot, dirname(engineBin));

  const basePort = Number.parseInt(portArg ?? process.env.INKOS_WEB_PORT ?? "4567", 10);
  if (!Number.isInteger(basePort) || basePort < 1 || basePort > 65535) {
    console.error(`无效端口：${portArg ?? process.env.INKOS_WEB_PORT}`);
    process.exit(1);
  }
  const port = await pickFreePort(basePort);
  if (port === null) {
    console.error(`[${basePort}, ${Math.min(basePort + 1000, 65535)}] 区间无空闲端口。`);
    process.exit(1);
  }

  // ---- 拉起引擎（stdio 直通；信号转发；随引擎退出） ----
  const env = { ...process.env, INKOS_PORT: String(port), INKOS_PROJECT_ROOT: projectRoot };
  if (staticDir) env.INKOS_STATIC_DIR = staticDir;
  else delete env.INKOS_STATIC_DIR; // 显式置空：不残留外层 env 的陈旧值

  const faceNote = staticDir ? staticDir : "（无静态面 → 纯 API 模式）";
  console.log("");
  console.log("── InkOS 网页版 ──────────────────────────────────");
  console.log(`  地址 Address : http://localhost:${port}/`);
  console.log(`  引擎 Engine  : ${engineBin}`);
  console.log(`  项目 Project : ${projectRoot}`);
  console.log(`  前端 Static  : ${faceNote}`);
  console.log("  退出 Quit     : Ctrl-C");
  console.log("───────────────────────────────────────────────────");
  if (!staticDir) {
    console.log("  提示：未找到前端产物（packages/studio/dist 为空？）——API 正常但页面缺失。");
  }
  console.log("");

  const child = spawn(engineBin, [], { env, stdio: "inherit" });
  for (const sig of ["SIGINT", "SIGTERM"]) {
    process.on(sig, () => child.kill(sig));
  }
  child.on("error", (err) => {
    console.error(`引擎启动失败 Failed to spawn engine: ${err.message}`);
    process.exit(1);
  });
  child.on("exit", (code, signal) => {
    if (signal) process.exit(0);
    process.exit(code ?? 0);
  });
}

// 直接执行（pnpm web / node scripts/web-server.mjs）才跑 main；被测试
// 装置 import 时不触发。两侧都 realpath 化：Node ESM loader 对
// import.meta.url 做符号链接解析（/tmp→/private/tmp 等），argv[1] 不做
// ——不 realpath 对齐则经符号链接路径调用时守卫恒假、main 静默跳过
// （1722 号 F7 活体咬出）。
function invokedDirectly() {
  if (!process.argv[1]) return false;
  try {
    return pathToFileURL(realpathSync(process.argv[1])).href === import.meta.url;
  } catch {
    return false;
  }
}
if (invokedDirectly()) {
  main().catch((err) => {
    console.error(`启动器异常 Launcher error: ${err?.message ?? err}`);
    process.exit(1);
  });
}
