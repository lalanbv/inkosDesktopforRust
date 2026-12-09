#!/usr/bin/env node
// 门禁有界运行器（1822 号）：门禁链所有子进程的唯一 spawn 面——「门禁永不无限等」。
//
// 背景（用户实测：sweep / testgate / gate:ts / bench / bench:gate 卡死十几个小时，
// 子进程零输出）。三层缺陷叠加，每一层单独就足以让门禁永不返回：
//   ① 零超时：gate-ts.mjs 22 步、cargo-test-gate.mjs 三处 cargo、bench-gate.mjs、
//      ensure-rust-bin.mjs、两个 audit 脚本全是无 timeout 的 spawnSync/execFileSync
//      ——任一测试 / 网络 / 锁等待无界，门禁就无限等。
//   ② 管道捕获 + 孙进程握管道：spawnSync 管道捕获时要等管道 EOF 才返回；测试拉起的
//      引擎 / sidecar / 夹具一旦泄漏（继承了 stdio），cargo 早已退出门禁也不返回
//      （Node v26.14.0 实证：子进程 0 秒退出，门禁等满孙进程整个寿命）。
//   ③ 超时只杀直接子进程：cargo-ignored-sweep.mjs 自述「已知边界」——cargo 被
//      SIGKILL，测试二进制 / 服务成孤儿继续占端口，毒化下一轮（903 / 1431 / 1435 号族）。
//
// 本模块的合约（每条都有 gate-runner.test.mjs 的真进程夹具咬合，并接入 gate:ts 常驻）：
//   - 有界：每步必带墙钟预算（默认 45 分钟；INKOS_GATE_TIMEOUT_SCALE 全局缩放），
//     到点先取证后击杀，调用方以 124 退出——不存在无限等。
//   - 不依赖管道 EOF：子进程 stdio 落盘到日志文件（可直接 tail -f），直接子进程退出
//     即返回；泄漏的孙进程握的是日志 fd，不是门禁的 stdout（上一层的后台任务也不挂）。
//   - 整树回收：子进程 detached 成新会话 / 进程组组长；中止按「进程组 + 祖先后代
//     快照」SIGTERM→宽限→SIGKILL，目标以 pid+启动时刻双重校验（防 PID 复用误杀）；
//     正常退出后同一判据回收泄漏后代并如实报出（孤儿池 903 族的根治面）。
//   - 看得见：每 60s 心跳（已运行 / 距上次输出 / 日志路径）；中止红报自带击杀前
//     进程树、日志尾部与挂起进程堆栈采样（macOS sample）；cargo 锁等待即时报出占用者。
//   - 静默看门狗：连续 DEFAULT_STALL_MS 零输出即判挂死；cargo 编译期按输出状态机
//     暂停（冷编译合法静默可达十余分钟）；INKOS_GATE_STALL_MS=0 关闭。
//   - Ctrl-C / SIGTERM / SIGHUP 转发：先回收整棵树，再按默认语义退出，不留孤儿。
//   - 门禁自身 stdio 写失败守卫：下游关闭管道（`| head`、IDE 收走管道）时 EPIPE 不得
//     炸掉门禁进程——崩溃不是信号，子进程树会失管成孤儿。
//
// 环境变量：
//   INKOS_GATE_TIMEOUT_SCALE  全局预算缩放（默认 1；冷编译 / 慢机器可调大，须 ≥ 0.1）
//   INKOS_GATE_STALL_MS       静默看门狗阈值（默认 600000；0 = 关闭）
//
// POSIX（macOS / Linux）为设计目标：detached 会话与进程组信号在 Windows 上不可用，
// 该平台退化为「仅杀直接子进程」（行为同旧 spawnSync），预算与落盘日志照常生效。

import { spawn, execFileSync } from "node:child_process";
import {
  closeSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, readSync, rmSync, statSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const SECOND = 1_000;
const MINUTE = 60 * SECOND;

export const DEFAULT_TIMEOUT_MS = 45 * MINUTE;
export const DEFAULT_STALL_MS = 10 * MINUTE;
export const DEFAULT_KILL_GRACE_MS = 5 * SECOND;
export const DEFAULT_MAX_OUTPUT_BYTES = 64 * 1024 * 1024;
const INTERRUPT_KILL_GRACE_MS = 1 * SECOND;
const POLL_MS = 1_000;
const ECHO_POLL_MS = 200;
const SNAPSHOT_INTERVAL_MS = 5 * SECOND;
const HEARTBEAT_MS = 60 * SECOND;
const LOCK_NOTICE_MS = 60 * SECOND;
const LEAK_GRACE_MS = 1_500;
const SURVIVOR_GRACE_MS = 3 * SECOND;
const MAX_SAMPLED = 3;
const LOG_RUNS_KEEP = 10;
const LOG_RUN_MIN_AGE_MS = 5 * MINUTE;
const FORWARD_SIGNALS = ["SIGINT", "SIGTERM", "SIGHUP"];
/** 调用方约定：门禁因子进程挂死 / 被中止而失败时的退出码（与 coreutils timeout 同码）。 */
export const HANG_EXIT_CODE = 124;

const isPosix = process.platform !== "win32";
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// ── 门禁自身 stdio 的写失败守卫 ──────────────────────────────────────────────
// macOS 上 stdout/stderr 是异步管道：下游关闭（`| head`、IDE 收走管道）后 write 的 EPIPE
// 会以未处理 'error' 事件炸掉门禁进程（Node v26.14.0 实证）——崩溃不是信号，运行器
// 来不及回收子进程树，detached 的子进程就成了继续跑的孤儿。故 stdio 写错误一律吞掉
// 并标记失效：子进程输出始终在日志文件里，门禁照常以正确退出码收尾。
let stdioBroken = false;
function installStdioGuard() {
  if (installStdioGuard.done) return;
  installStdioGuard.done = true;
  for (const stream of [process.stdout, process.stderr]) {
    if (stream && typeof stream.on === "function") {
      stream.on("error", () => {
        stdioBroken = true;
      });
    }
  }
}
installStdioGuard();

function envNumber(name, fallback, min) {
  const raw = process.env[name];
  if (raw === undefined || raw.trim() === "") return fallback;
  const value = Number(raw);
  if (!Number.isFinite(value) || value < min) {
    throw new Error(`${name}=${raw} 无效（须为 ≥ ${min} 的数字）`);
  }
  return value;
}

/** 全局预算缩放：每一步的有效预算 = 自身预算 × 本系数。 */
export function timeoutScale() {
  return envNumber("INKOS_GATE_TIMEOUT_SCALE", 1, 0.1);
}

export function defaultStallMs() {
  return envNumber("INKOS_GATE_STALL_MS", DEFAULT_STALL_MS, 0);
}

// ── 进程表 ──────────────────────────────────────────────────────────────────
// `ps -axo pid=,ppid=,pgid=,stat=,lstart=,command=`：lstart 自带空格且日列右对齐
// （"Wed Dec  9 21:08:40 2026"），stat 为无空格定长态（Z 开头 = 僵尸）。启动时刻是
// 进程身份的第二因子——回收目标只认「pid 相同 ∧ 启动时刻相同」，PID 复用不误杀。
const PS_LINE_RE = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s+([A-Z][a-z]{2}\s+[A-Z][a-z]{2}\s+\d{1,2}\s+\d{2}:\d{2}:\d{2}\s+\d{4})\s+(.*)$/;
const PS_COLUMNS = "pid=,ppid=,pgid=,stat=,lstart=,command=";

export function parsePsTable(text) {
  const rows = [];
  for (const line of String(text).split("\n")) {
    const match = PS_LINE_RE.exec(line);
    if (!match) continue;
    rows.push({
      pid: Number(match[1]),
      ppid: Number(match[2]),
      pgid: Number(match[3]),
      zombie: match[4].startsWith("Z"),
      started: match[5].replace(/\s+/g, " ").trim(),
      command: match[6],
    });
  }
  return rows;
}

/** 进程表快照；ps 瞬态失败（进程表变动 / 系统繁忙）重试三次后返回 null（调用面降级）。 */
function psTable() {
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      return parsePsTable(
        execFileSync("ps", ["-axo", PS_COLUMNS], { encoding: "utf8", timeout: 15_000, maxBuffer: 64 * 1024 * 1024 }),
      );
    } catch {
      /* 重试 */
    }
  }
  return null;
}

/** rootPid 的全部后代（按快照时刻的 ppid 链）。 */
export function collectDescendants(rows, rootPid) {
  const childrenOf = new Map();
  for (const row of rows) {
    const siblings = childrenOf.get(row.ppid);
    if (siblings) siblings.push(row);
    else childrenOf.set(row.ppid, [row]);
  }
  const out = [];
  const seen = new Set();
  const stack = [...(childrenOf.get(rootPid) ?? [])];
  while (stack.length > 0) {
    const row = stack.pop();
    if (seen.has(row.pid)) continue;
    seen.add(row.pid);
    out.push(row);
    for (const child of childrenOf.get(row.pid) ?? []) stack.push(child);
  }
  return out;
}

/** pid 自身与祖先（绝不作为回收目标——防进程表错位时误杀门禁自身）。 */
function ancestorsOf(rows, pid) {
  const byPid = new Map(rows.map((row) => [row.pid, row]));
  const out = new Set([pid]);
  let current = byPid.get(pid);
  // 环 / 错位保护：最多上溯 64 层。
  for (let depth = 0; current && depth < 64; depth += 1) {
    if (out.has(current.ppid)) break;
    out.add(current.ppid);
    current = byPid.get(current.ppid);
  }
  return out;
}

const isSameProcess = (a, b) => a.pid === b.pid && a.started === b.started;
const isLiveIn = (rows, target) => rows.some((row) => !row.zombie && isSameProcess(row, target));

/** 目标全部消失（或仅余僵尸）即返回 []；超时返回仍存活的目标。 */
async function waitGone(targets, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const rows = psTable();
    if (rows) {
      const alive = targets.filter((target) => isLiveIn(rows, target));
      if (alive.length === 0) return [];
    }
    if (Date.now() >= deadline) {
      const last = rows ?? psTable();
      return last ? targets.filter((target) => isLiveIn(last, target)) : targets;
    }
    await sleep(100);
  }
}

function killRow(row, signal) {
  if (row.pid <= 1) return;
  try {
    process.kill(row.pid, signal);
  } catch {
    /* 已退出 = 回收完成 */
  }
}

const childStillRunning = (child) => child.exitCode === null && child.signalCode === null;

/**
 * 整树回收：进程组信号 + 逐个后代信号，SIGTERM → 宽限 → SIGKILL。
 * 宽限期内「后代全部消失且直接子进程已退出」即止；否则宽限用满升级 SIGKILL。
 * @returns {Promise<{survivors: object[]}>} 宽限后仍存活的目标（正常恒空）
 */
async function reapTree(child, exited, rows, tree, graceMs) {
  const protectedPids = rows ? ancestorsOf(rows, process.pid) : new Set([process.pid, 1]);
  const targets = [];
  const push = (row) => {
    if (row && row.pid !== child.pid && row.pid !== process.pid && !protectedPids.has(row.pid) && !targets.some((t) => t.pid === row.pid)) {
      targets.push(row);
    }
  };
  for (const row of tree) push(row);
  // 同组其余成员（后代快照之后才拉起的）。
  for (const row of rows ?? []) if (row.pgid === child.pid) push(row);
  const signalAll = (signal) => {
    if (isPosix) {
      try {
        process.kill(-child.pid, signal);
      } catch {
        /* 组已空 */
      }
    }
    try {
      child.kill(signal);
    } catch {
      /* 已退出 */
    }
    for (const row of targets) killRow(row, signal);
  };

  signalAll("SIGTERM");
  // 宽限上限 graceMs；「直接子进程已退出且后代清空」即提前结束。
  await Promise.race([
    exited.then(() => (targets.length > 0 ? waitGone(targets, graceMs) : null)),
    sleep(graceMs),
  ]);
  const rowsNow = psTable();
  const alive = rowsNow ? targets.filter((target) => isLiveIn(rowsNow, target)) : targets;
  if (alive.length > 0 || childStillRunning(child)) {
    signalAll("SIGKILL");
    return { survivors: alive.length > 0 ? await waitGone(alive, SURVIVOR_GRACE_MS) : [] };
  }
  return { survivors: [] };
}

// ── 输出状态机（静默看门狗的合法静默豁免）────────────────────────────────────
// cargo 的编译期可以十几分钟不出一行（冷编译：一次 "Compiling inkos-engine" 之后
// 要静默编完 lib + 全部测试二进制），而编译警告行会出现在静默段之前——所以不能看
// 「最后一行像不像编译输出」，要按状态机记「见过 Finished 没有」：
//   run ──Compiling/Downloading/…──▶ compile ──Finished──▶ run
//   任意 ──Blocking waiting for…──▶ lock（等锁不是编译，看门狗照常计时）
const COMPILE_START_RE = /^\s*(?:Compiling|Checking|Downloading|Downloaded|Updating|Locking|Adding|Archiving|Unpacking|Fresh)\b/;
const COMPILE_END_RE = /^\s*Finished\b/;
const LOCK_WAIT_TEXT = "Blocking waiting for";

export function nextPhase(phase, line) {
  if (COMPILE_END_RE.test(line)) return "run";
  if (COMPILE_START_RE.test(line)) return "compile";
  if (line.includes(LOCK_WAIT_TEXT)) return "lock";
  return phase;
}

function feedLines(state, chunk, onLine) {
  state.carry += state.decoder.decode(chunk, { stream: true });
  let start = 0;
  for (;;) {
    const end = state.carry.indexOf("\n", start);
    if (end < 0) break;
    onLine(state.carry.slice(start, end));
    start = end + 1;
  }
  // 半行留到下一块；无换行的超长输出（进度条）只保留尾部防膨胀。
  const rest = state.carry.slice(start);
  state.carry = rest.length > 8_192 ? rest.slice(-8_192) : rest;
}

/** 自 offset 起新增的字节（文件被截短则从头重读）。 */
function readNewBytes(path, state) {
  let size;
  try {
    size = statSync(path).size;
  } catch {
    return null;
  }
  if (size < state.offset) state.offset = 0;
  if (size === state.offset) return null;
  const chunks = [];
  const fd = openSync(path, "r");
  try {
    while (state.offset < size) {
      const length = Math.min(size - state.offset, 1024 * 1024);
      const buffer = Buffer.allocUnsafe(length);
      const read = readSync(fd, buffer, 0, length, state.offset);
      if (read <= 0) break;
      chunks.push(buffer.subarray(0, read));
      state.offset += read;
    }
  } finally {
    closeSync(fd);
  }
  return chunks.length > 0 ? Buffer.concat(chunks) : null;
}

function fileSize(path) {
  try {
    return statSync(path).size;
  } catch {
    return 0;
  }
}

function readText(path) {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return "";
  }
}

function tailLines(path, maxLines, maxBytes = 8_192) {
  let text;
  try {
    const size = fileSize(path);
    if (size === 0) return [];
    const buffer = Buffer.allocUnsafe(Math.min(size, maxBytes));
    const fd = openSync(path, "r");
    try {
      readSync(fd, buffer, 0, buffer.length, size - buffer.length);
    } finally {
      closeSync(fd);
    }
    text = new TextDecoder("utf-8").decode(buffer);
  } catch {
    return [];
  }
  return text.split("\n").filter((line) => line.trim() !== "").slice(-maxLines);
}

export function formatDuration(ms) {
  if (ms < MINUTE) return ms < 10 * SECOND ? `${(ms / SECOND).toFixed(1)}s` : `${Math.round(ms / SECOND)}s`;
  const total = Math.round(ms / SECOND);
  if (total < 60 * MINUTE / SECOND) return `${Math.floor(total / 60)}m${String(total % 60).padStart(2, "0")}s`;
  return `${Math.floor(total / 3_600)}h${String(Math.floor((total % 3_600) / 60)).padStart(2, "0")}m${String(total % 60).padStart(2, "0")}s`;
}

/** 进程树缩进渲染（root 在前，后代按快照的 ppid 链缩进）。 */
export function renderTree(rootRow, tree) {
  if (!rootRow && tree.length === 0) return [];
  const rows = rootRow ? [rootRow, ...tree] : tree;
  const depthOf = new Map(rootRow ? [[rootRow.pid, 0]] : []);
  const lines = [];
  for (const row of rows) {
    const depth = depthOf.get(row.pid) ?? (depthOf.get(row.ppid) ?? -1) + 1;
    depthOf.set(row.pid, depth);
    lines.push(`${"  ".repeat(depth + 1)}${row.pid}  ${row.command}`);
  }
  return lines;
}

/** 击杀前取证：快照进程树；hang 时另对叶子进程抓堆栈采样（macOS sample，最多 3 个各 2s）。 */
async function captureEvidence(childPid, logDir, slug, { sample }) {
  const rows = psTable();
  const tree = rows ? collectDescendants(rows, childPid) : [];
  const rootRow = rows?.find((row) => row.pid === childPid) ?? null;
  const samplePaths = [];
  if (sample && process.platform === "darwin" && rows) {
    const leaves = tree.filter((row) => !row.zombie && !tree.some((other) => other.ppid === row.pid));
    const picked = (leaves.length > 0 ? leaves : rootRow ? [rootRow] : []).slice(0, MAX_SAMPLED);
    for (const row of picked) {
      const target = join(logDir, `${slug}.sample-${row.pid}.txt`);
      try {
        execFileSync("sample", [String(row.pid), "2", "-file", target], { stdio: "ignore", timeout: 30_000 });
        samplePaths.push(target);
      } catch {
        /* sample 不可用 / 无权限：取证降级，不影响击杀 */
      }
    }
  }
  return { rows, tree, rootRow, samplePaths };
}

/**
 * 正常退出后的泄漏回收：上一次后代快照里仍存活的后代 + 残留的同组成员。
 * 先给 LEAK_GRACE_MS 自然退出（正常收尾中的子进程不算泄漏），仍存活即 SIGKILL。
 */
async function reapLeaks(childPid, tracked) {
  const collect = () => {
    const rows = psTable();
    if (!rows) return [];
    const found = [];
    for (const row of tracked) {
      if (isLiveIn(rows, row) && !found.some((t) => t.pid === row.pid)) found.push(row);
    }
    for (const row of rows) {
      if (row.pgid === childPid && row.pid !== childPid && isLiveIn(rows, row) && !found.some((t) => t.pid === row.pid)) {
        found.push(row);
      }
    }
    return found;
  };
  const candidates = collect();
  if (candidates.length === 0) return { leaks: [], survivors: [] };
  await sleep(LEAK_GRACE_MS);
  const leaks = collect();
  if (leaks.length === 0) return { leaks: [], survivors: [] };
  for (const row of leaks) killRow(row, "SIGKILL");
  return { leaks, survivors: await waitGone(leaks, SURVIVOR_GRACE_MS) };
}

// ── 日志目录 ────────────────────────────────────────────────────────────────
// 每个门禁进程一个目录：tmpdir()/inkos-gate-logs/<yyyyMMdd-HHmmss>-<tag>-<随机>/，
// 文件名 = <步骤名>.log（或 .out.log / .err.log；同名加 -序号）。调用方可传 logDir
// 落到自己的目录（testgate / sweep 的既有日志目录惯例不变）。只保留最近
// LOG_RUNS_KEEP 份，LOG_RUN_MIN_AGE_MS 内改动过的一律不动（另一会话可能有门禁在跑）。
let processLogDir = null;
const logNameCounts = new Map();

/**
 * 按 mtime 保留目录（唯一清理路径：本模块的日志目录与 testgate 的门禁日志共用）。
 * 清理是附带品不是判据：删除失败只计入 errors，不影响门禁结论。
 */
export function pruneDirsByMtime(root, { match, keep, now, minAgeMs }) {
  let entries;
  try {
    entries = readdirSync(root, { withFileTypes: true });
  } catch {
    return { removed: 0, kept: 0, errors: ["tmpdir 不可读"] };
  }
  const dirs = [];
  const errors = [];
  for (const entry of entries) {
    if (!entry.isDirectory() || !match(entry.name)) continue;
    try {
      dirs.push({ path: join(root, entry.name), mtimeMs: statSync(join(root, entry.name)).mtimeMs });
    } catch (error) {
      errors.push(`${entry.name}: ${error.message}`);
    }
  }
  dirs.sort((a, b) => b.mtimeMs - a.mtimeMs);
  let removed = 0;
  let kept = 0;
  dirs.forEach((dir, index) => {
    if (index < keep || now - dir.mtimeMs < minAgeMs) {
      kept += 1;
      return;
    }
    try {
      rmSync(dir.path, { recursive: true, force: true });
      removed += 1;
    } catch (error) {
      errors.push(`${dir.path}: ${error.message}`);
    }
  });
  return { removed, kept, errors };
}

const RUN_DIR_NAME_RE = /^\d{8}-\d{6}-/;

export function gateLogDir(tag = "gate") {
  if (processLogDir) return processLogDir;
  const root = join(tmpdir(), "inkos-gate-logs");
  mkdirSync(root, { recursive: true });
  pruneDirsByMtime(root, { match: (name) => RUN_DIR_NAME_RE.test(name), keep: LOG_RUNS_KEEP, now: Date.now(), minAgeMs: LOG_RUN_MIN_AGE_MS });
  // 本地时间戳（用户按本地钟点找日志）。
  const now = new Date();
  const pad = (value) => String(value).padStart(2, "0");
  const stamp = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
  const safeTag = tag.replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "") || "gate";
  processLogDir = mkdtempSync(join(root, `${stamp}-${safeTag}-`));
  return processLogDir;
}

const slugify = (label) => String(label ?? "step").replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 60) || "step";

function reserveLogPaths(logDir, slug, split) {
  const key = `${logDir}/${slug}`;
  const count = (logNameCounts.get(key) ?? 0) + 1;
  logNameCounts.set(key, count);
  const base = join(logDir, count === 1 ? slug : `${slug}-${count}`);
  return split
    ? { stdout: `${base}.out.log`, stderr: `${base}.err.log` }
    : { stdout: `${base}.log`, stderr: `${base}.log` };
}

// ── 主入口 ──────────────────────────────────────────────────────────────────
const ABORT_TITLES = {
  budget: "预算超限",
  stall: "零输出静默超限",
  "output-limit": "输出超限",
  interrupted: "外部信号中止",
};

/** 调用方汇总行用：外部信号 ≠ 挂死，措辞不能混（按了 Ctrl-C 的人不该读到「挂死已拦截」）。 */
export const describeAbort = (reason) =>
  reason === "interrupted" ? "外部信号中止，已回收整棵进程树" : "挂死已拦截并回收";

/**
 * 有界运行一个门禁子进程。
 * @param {string} label 步骤名（日志文件名 / 红报标题）
 * @param {string} cmd
 * @param {string[]} args
 * @param {object} [options]
 *   cwd / env
 *   timeoutMs       墙钟预算（默认 DEFAULT_TIMEOUT_MS × INKOS_GATE_TIMEOUT_SCALE）
 *   stallMs         静默看门狗（默认 INKOS_GATE_STALL_MS；0 关闭）
 *   splitStreams    true = stdout/stderr 分文件（解析器依赖分流时用）
 *   echo            true = 子进程输出实时转写到本进程 stdio（要看进度的步骤）
 *   logDir          日志目录（默认本进程专属目录 gateLogDir()）
 *   trackDescendants false = 不做周期后代快照（测量型步骤省开销；仅同组回收）
 *   sampleOnHang    false = 挂死时不抓堆栈采样
 *   pollMs          轮询周期（默认 1s；echo 步骤 200ms；测试夹具用小值）
 *   killGraceMs / maxOutputBytes
 * @returns {Promise<object>} status / signal / stdout / stderr / logPaths / durationMs，
 *   aborted（挂死或外部信号中止）、abortReason（budget|stall|output-limit|interrupted|null）、
 *   leaks（退出后回收的泄漏后代）、survivors（杀不掉的残留，正常恒空）、lockWait、tree、samplePaths
 */
export async function runBounded(label, cmd, args = [], options = {}) {
  const timeoutMs = Math.max(250, Math.round((options.timeoutMs > 0 ? options.timeoutMs : DEFAULT_TIMEOUT_MS) * timeoutScale()));
  const stallMs = options.stallMs ?? defaultStallMs();
  const killGraceMs = options.killGraceMs ?? DEFAULT_KILL_GRACE_MS;
  const maxOutputBytes = options.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES;
  const splitStreams = Boolean(options.splitStreams);
  const echo = Boolean(options.echo);
  const trackDescendants = options.trackDescendants ?? true;
  const sampleOnHang = options.sampleOnHang ?? true;
  const pollMs = options.pollMs ?? (echo ? ECHO_POLL_MS : POLL_MS);
  const cwd = options.cwd ?? process.cwd();
  const logDir = options.logDir ?? gateLogDir("gate");
  mkdirSync(logDir, { recursive: true });
  const slug = slugify(label);
  const logPaths = reserveLogPaths(logDir, slug, splitStreams);
  const display = [cmd, ...args].join(" ");
  const startedAt = Date.now();

  const outFd = openSync(logPaths.stdout, "w");
  const errFd = splitStreams ? openSync(logPaths.stderr, "w") : outFd;
  // 状态机只跟 cargo 状态流（分流的 stderr；合流的唯一流）——测试自己打印的 "Compiling"
  // 字样不得把看门狗按到暂停态。
  const streams = [
    { path: logPaths.stdout, state: { offset: 0, decoder: new TextDecoder(), carry: "" }, echoTo: process.stdout, trackPhase: !splitStreams },
  ];
  if (splitStreams) {
    streams.push({ path: logPaths.stderr, state: { offset: 0, decoder: new TextDecoder(), carry: "" }, echoTo: process.stderr, trackPhase: true });
  }

  const child = spawn(cmd, args, {
    cwd,
    env: options.env ?? process.env,
    detached: isPosix,
    stdio: ["ignore", outFd, errFd],
  });

  let exitInfo = null;
  let spawnError = null;
  const exited = new Promise((resolve) => {
    // 常驻 error 收集器：exit 之后的 kill 失败（EPERM 等）不得成为未处理事件。
    child.on("error", (error) => {
      if (exitInfo === null && spawnError === null) spawnError = error;
      resolve(null);
    });
    child.on("exit", (status, signal) => {
      exitInfo = { status, signal };
      resolve(exitInfo);
    });
  });
  if (child.pid === undefined) {
    await exited;
    closeSync(outFd);
    if (splitStreams) closeSync(errFd);
    const message = spawnError?.message ?? "spawn 失败";
    return {
      ok: false, status: null, signal: null, aborted: false, abortReason: null,
      spawnError: message, durationMs: Date.now() - startedAt, stdout: "", stderr: "",
      logPaths, logDir, leaks: [], survivors: [], lockWait: false, tree: [], samplePaths: [],
    };
  }

  let stop = false;
  let abortReason = null;
  let receivedSignal = null;
  let lastOutputAt = startedAt;
  let phase = "run";
  let lockWait = false;
  let lockSince = 0;
  let lockNotified = false;
  let lastSnapshotAt = 0;
  let lastDescendants = [];
  let lastHeartbeatAt = startedAt;

  const signalHandlers = new Map();
  for (const signal of FORWARD_SIGNALS) {
    const handler = (name) => {
      if (abortReason === null) {
        abortReason = "interrupted";
        receivedSignal = name ?? signal;
        stop = true;
      }
    };
    process.once(signal, handler);
    signalHandlers.set(signal, handler);
  }

  const tick = () => {
    const now = Date.now();
    let grew = false;
    for (const stream of streams) {
      const chunk = readNewBytes(stream.path, stream.state);
      if (!chunk) continue;
      grew = true;
      if (echo && !stdioBroken) {
        try {
          stream.echoTo.write(chunk);
        } catch {
          stdioBroken = true;
        }
      }
      if (stream.trackPhase) {
        feedLines(stream.state, chunk, (line) => {
          phase = nextPhase(phase, line);
        });
      }
    }
    if (grew) lastOutputAt = now;
    // 已退出：只收尾读输出，不再做挂死判定（正常退出不得因恰逢预算而误判）。
    if (exitInfo !== null) return;

    const totalBytes = fileSize(logPaths.stdout) + (splitStreams ? fileSize(logPaths.stderr) : 0);
    if (totalBytes > maxOutputBytes) {
      abortReason = abortReason ?? "output-limit";
      stop = true;
      return;
    }
    const elapsed = now - startedAt;
    if (elapsed >= timeoutMs) {
      abortReason = abortReason ?? "budget";
      stop = true;
      return;
    }
    // 等锁（lock）不是编译：看门狗照常计时，只有 compile 态豁免。
    if (stallMs > 0 && phase !== "compile" && now - lastOutputAt >= stallMs) {
      abortReason = abortReason ?? "stall";
      stop = true;
      return;
    }
    if (trackDescendants && now - lastSnapshotAt >= SNAPSHOT_INTERVAL_MS) {
      const rows = psTable();
      if (rows) {
        lastDescendants = collectDescendants(rows, child.pid);
        lastSnapshotAt = now;
      }
    }
    if (phase === "lock") {
      if (lockSince === 0) lockSince = now;
      lockWait = true;
      if (!lockNotified && now - lockSince >= LOCK_NOTICE_MS) {
        lockNotified = true;
        const rows = psTable();
        const own = new Set(collectDescendants(rows ?? [], child.pid).map((row) => row.pid));
        own.add(child.pid);
        const holders = (rows ?? [])
          .filter((row) => !own.has(row.pid) && !row.zombie && /\b(?:cargo|rustc)\b/.test(row.command))
          .map((row) => `    ${row.pid}  ${row.command}`);
        process.stderr.write(
          `⚠ [${label}] cargo 已等锁 ${formatDuration(now - lockSince)}（另一 cargo 实例占用构建目录 / 包缓存）——占用者：\n`
          + (holders.length > 0 ? `${holders.join("\n")}\n` : "    （进程表未见其它 cargo——若持续到预算即判挂死）\n"),
        );
      }
    } else {
      lockSince = 0;
    }
    if (now - lastHeartbeatAt >= HEARTBEAT_MS) {
      lastHeartbeatAt = now;
      process.stderr.write(
        `⏳ [${label}] 已运行 ${formatDuration(elapsed)}（距上次输出 ${formatDuration(now - lastOutputAt)}）· 日志 ${logDir}\n`,
      );
    }
  };

  let survivors = [];
  let leaksSurvivors = [];
  let leaks = [];
  let treeKillMissed = 0;
  let tree = [];
  let rootRow = null;
  let samplePaths = [];
  try {
    while (!stop && exitInfo === null) {
      // 子进程一退出立即唤醒（不为轮询周期白等）；每个 tick 读走新增输出。
      await Promise.race([exited, sleep(pollMs)]);
      tick();
    }

    if (stop && exitInfo === null) {
      // 先取证（进程还活着才采得到树与堆栈），后击杀。
      const evidence = await captureEvidence(child.pid, logDir, slug, { sample: sampleOnHang && abortReason !== "interrupted" });
      ({ tree, rootRow, samplePaths } = evidence);
      ({ survivors } = await reapTree(
        child,
        exited,
        evidence.rows,
        evidence.tree,
        abortReason === "interrupted" ? INTERRUPT_KILL_GRACE_MS : killGraceMs,
      ));
      await Promise.race([exited, sleep(killGraceMs + SURVIVOR_GRACE_MS + 2 * SECOND)]);
    }
    if (exitInfo !== null) {
      ({ leaks, survivors: leaksSurvivors } = await reapLeaks(child.pid, lastDescendants));
      // 中止路径上仍被泄漏回收兜住的后代 = 整树击杀的漏收（不可与正常路径的泄漏混同）。
      treeKillMissed = abortReason !== null ? leaks.length : 0;
      survivors = [...survivors, ...leaksSurvivors];
    }
  } finally {
    for (const [signal, handler] of signalHandlers) process.removeListener(signal, handler);
    closeSync(outFd);
    if (splitStreams) closeSync(errFd);
  }

  const stdout = readText(logPaths.stdout);
  const stderr = splitStreams ? readText(logPaths.stderr) : "";
  const durationMs = Date.now() - startedAt;

  if (abortReason !== null) {
    const silenceMs = Date.now() - lastOutputAt;
    const detail = {
      budget: `${ABORT_TITLES.budget}（${formatDuration(timeoutMs)}）`,
      stall: `${ABORT_TITLES.stall}（${formatDuration(silenceMs)}；cargo 编译期不计）`,
      "output-limit": `${ABORT_TITLES["output-limit"]}（> ${maxOutputBytes} 字节）`,
      interrupted: `${ABORT_TITLES.interrupted}（已回收整棵进程树）`,
    }[abortReason];
    const lines = [
      `✗ [${label}] ${abortReason === "interrupted" ? ABORT_TITLES.interrupted : "挂死拦截"}——${detail}`,
      `  命令：${display}`,
      `  目录：${cwd}`,
      `  已运行 ${formatDuration(durationMs)}，距上次输出 ${formatDuration(silenceMs)}`,
    ];
    if (tree.length > 0 || rootRow) {
      lines.push("  进程树（击杀前）：", ...renderTree(rootRow, tree));
    }
    for (const path of samplePaths) lines.push(`  挂起堆栈采样：${path}`);
    // 外部信号中止是调用方主动停的：日志尾部与挂死排查提示都是噪声，也不该把人引向放宽预算。
    const tail = abortReason === "interrupted"
      ? []
      : [...tailLines(logPaths.stdout, 20), ...(splitStreams ? tailLines(logPaths.stderr, 20) : [])];
    if (tail.length > 0) lines.push(`  日志尾部（${logPaths.stdout}）：`, ...tail.map((line) => `    ${line}`));
    lines.push(`  已回收 ${tree.length + 1} 个进程，残留 ${survivors.length}。`);
    if (treeKillMissed > 0) {
      lines.push(`  ⚠ 其中 ${treeKillMissed} 个逃逸了进程组信号、靠退出后的泄漏回收兜底收回（整树击杀面有漏，应排查）：`);
      for (const row of leaks) lines.push(`    ${row.pid}  ${row.command}`);
    }
    for (const row of survivors) lines.push(`    残留 ${row.pid}  ${row.command}`);
    lines.push(
      abortReason === "interrupted"
        ? "  收到 Ctrl-C / SIGTERM / SIGHUP——本步未完成，重跑即可（这不是挂死）。"
        : "  排查：先看日志尾部与堆栈采样定位挂在哪一步；确认是预算不足（非挂死）时用",
    );
    if (abortReason !== "interrupted") {
      lines.push("        INKOS_GATE_TIMEOUT_SCALE=<倍数> 放宽后重跑；零输出误判可用 INKOS_GATE_STALL_MS=0 关闭看门狗。");
    }
    process.stderr.write(`${lines.join("\n")}\n`);
  } else if (leaks.length > 0) {
    process.stderr.write(
      `⚠ [${label}] 退出后残留 ${leaks.length} 个后代进程，已回收（泄漏=生命周期缺陷，应修根因）：\n`
      + `${leaks.map((row) => `    ${row.pid}  ${row.command}`).join("\n")}\n`,
    );
    for (const row of survivors) process.stderr.write(`⚠ [${label}] 无法回收：${row.pid}  ${row.command}\n`);
  }

  // 外部信号中止：本步处理器已摘除；宿主没有自己的处理器时恢复默认语义（按信号终止）。
  if (abortReason === "interrupted" && receivedSignal && process.listenerCount(receivedSignal) === 0) {
    setImmediate(() => process.kill(process.pid, receivedSignal));
  }

  return {
    ok: abortReason === null && exitInfo?.status === 0,
    status: exitInfo?.status ?? null,
    signal: exitInfo?.signal ?? null,
    rootPid: child.pid,
    aborted: abortReason !== null,
    abortReason,
    durationMs,
    stdout,
    stderr,
    logPaths,
    logDir,
    leaks,
    survivors,
    treeKillMissed,
    lockWait,
    tree,
    samplePaths,
  };
}

/**
 * execFileSync 的有界替身：非零退出 / 中止 / spawn 失败即抛（调用方的 try/finally
 * 清理照常走），成功返回运行结果。活体套件里的夹具播种等「必须成功才继续」的步骤用。
 */
export async function runChecked(label, cmd, args = [], options = {}) {
  const res = await runBounded(label, cmd, args, options);
  if (res.aborted || res.status !== 0) {
    const error = new Error(
      `${label} 失败（exit ${res.status ?? "null"}${res.aborted ? `，中止原因 ${res.abortReason}` : ""}${res.spawnError ? `，${res.spawnError}` : ""}）`,
    );
    error.status = res.status;
    error.stdout = res.stdout;
    error.stderr = res.stderr;
    throw error;
  }
  return res;
}
