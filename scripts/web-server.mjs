// InkOS 网页版一键启动器（1719 号）。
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
// - 静态前端面解析顺序：<引擎同目录>/static → src-tauri/engine-rust/static →
//   packages/studio/dist，取第一个含 index.html 的目录显式注入
//   INKOS_STATIC_DIR（bin 侧另有 exe 相邻兜底；此处显式化补 engine-rs/target
//   布局无相邻 static 的缺口）。三处都无 → 纯 API 启动并明示。
// - 项目根：--root <dir> > INKOS_PROJECT_ROOT > 仓库根；须含 inkos.json。
// - 端口：--port <n> > INKOS_WEB_PORT > 4567；被占自动后移（同壳层
//   pick_free_port 语义，探测上限 +1000），实际地址启动后打印。
// - 信号：SIGINT/SIGTERM 原样转发引擎（引擎优雅停机：SSE flush + 排空），
//   引擎退出后本进程以其退出码退出，不留孤儿。

import { spawn } from "node:child_process";
import { createServer } from "node:net";
import { existsSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");

// ---- 参数解析（--key value 与 --key=value 两形态都收） ----
function readArg(name) {
  const argv = process.argv.slice(2);
  const idx = argv.indexOf(`--${name}`);
  if (idx >= 0 && idx + 1 < argv.length) return argv[idx + 1];
  const prefixed = argv.find((a) => a.startsWith(`--${name}=`));
  return prefixed ? prefixed.slice(name.length + 3) : undefined;
}

const rootArg = readArg("root");
const portArg = readArg("port");

// ---- 项目根：必须含 inkos.json（与 studio 启动门同语义） ----
const projectRoot = resolve(rootArg ?? process.env.INKOS_PROJECT_ROOT ?? repoRoot);
if (!existsSync(join(projectRoot, "inkos.json"))) {
  console.error(
    [
      "",
      `启动失败：${projectRoot} 不是 InkOS 项目目录（缺 inkos.json）。`,
      "Failed to start web server: not an InkOS project directory (inkos.json missing).",
      "",
      "请用 --root 指定项目根，或先在目标目录执行 inkos init。",
      "Pass --root <dir> or run `inkos init` in the target directory first.",
    ].join("\n"),
  );
  process.exit(1);
}

// ---- 引擎二进制解析（第一个存在且是文件的候选） ----
const engineCandidates = [
  join(repoRoot, "src-tauri/target/release/engine-rust/inkos-engine-server"),
  join(repoRoot, "engine-rs/target/release/inkos-engine-server"),
  join(repoRoot, "engine-rs/target/debug/inkos-engine-server"),
];
const engineBin = engineCandidates.find((p) => existsSync(p) && statSync(p).isFile());
if (!engineBin) {
  console.error(
    [
      "",
      "未找到引擎二进制（inkos-engine-server）。",
      "Engine binary not found. Build it first:",
      "",
      "  cd engine-rs && cargo build --release",
      "",
      "（打包布局可用 src-tauri 打包脚本产出 src-tauri/target/release/engine-rust/）",
    ].join("\n"),
  );
  process.exit(1);
}

// ---- 静态前端面解析（第一个含 index.html 的候选；可空 = 纯 API） ----
const staticCandidates = [
  join(dirname(engineBin), "static"),
  join(repoRoot, "src-tauri/engine-rust/static"),
  join(repoRoot, "packages/studio/dist"),
];
const staticDir = staticCandidates.find(
  (p) => existsSync(join(p, "index.html")) && statSync(join(p, "index.html")).isFile(),
);

// ---- 端口探测：bind 成功 = 空闲（TOCTOU 缝隙与壳层 pick_free_port 同豁免） ----
function probeFree(port) {
  return new Promise((resolveProbe) => {
    const srv = createServer();
    srv.once("error", () => resolveProbe(null)); // EADDRINUSE/EACCES 等一律视为不可用
    srv.listen(port, "127.0.0.1", () => {
      srv.close(() => resolveProbe(port));
    });
  });
}

const basePort = Number.parseInt(portArg ?? process.env.INKOS_WEB_PORT ?? "4567", 10);
if (!Number.isInteger(basePort) || basePort < 1 || basePort > 65535) {
  console.error(`无效端口：${portArg ?? process.env.INKOS_WEB_PORT}`);
  process.exit(1);
}
let port = null;
for (let p = basePort; p < basePort + 1000; p += 1) {
  // 串行探测：找到第一个空闲端口即停
  // eslint-disable-next-line no-await-in-loop
  const free = await probeFree(p);
  if (free !== null) {
    port = free;
    break;
  }
}
if (port === null) {
  console.error(`[${basePort}, ${basePort + 1000}) 区间无空闲端口。`);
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
