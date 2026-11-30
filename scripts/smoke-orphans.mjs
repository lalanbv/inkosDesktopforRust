#!/usr/bin/env node
// 903 号「spawn 前清场」的会话安全形态（1741 号）。
//
// 背景：node-fallback-smoke / export-epub-smoke / walkthrough-env 起跑前清场，回收
// 上一轮异常死亡留下的 detached 孤儿（占端口、拖垮系统——903 实证 ~600 孤儿）。旧
// 形态是对特征做全机态 `pkill -f`：特征是本仓 smoke 家族的 tmp 根名与 walkthrough-mock
// 路径，**不分会话 / worktree**——两个并行会话的 gate:ts 活体腿时间重叠时，后起一方的
// 清场把对方正在跑的夹具（argv 含 `inkos-smoke-rust-<根>`）与 mock LLM 直接 SIGKILL
// （1737 号实证：`[smoke] [rust] 异常中断：Command failed: node …/walkthrough-fixture.mjs`，
// 无 stderr、无 crash dump、引擎日志中途截断；单跑通过）。walkthrough-env 的
// `pkill -f tsx/dist/cli.mjs` 面更宽——全机任何 tsx 进程（含并行会话的 duel sidecar）。
//
// 会话安全判据：**孤儿 = 命中特征 ∧ PPID = 1**（父已亡、被 launchd 收养）。存活会话的
// 子进程 PPID = 仍活着的 smoke 主进程，不满足判据，零误伤——与 cargo-ignored-sweep 的
// 引擎孤儿 PPID 过滤（1435 号）同一惯例。回收用 SIGKILL（信号兜底实证不可靠，903 号）；
// 自成进程组的组长（detached 子进程）整组回收（tsx 包装→node 重执行三层形态）。
//
// 必红自检：每次清场前用一次性的真进程对（孤儿 / 存活子进程）现场证明「只回收孤儿」
// ——判据退化回全机态 pkill 时存活子进程被误杀 → 自检红 → 所在门禁腿红。

import { execFileSync, spawn } from "node:child_process";

/**
 * smoke 家族清场特征（node-fallback-smoke / export-epub-smoke 共用）：本仓两
 * smoke 的 tmp 根名与 walkthrough-mock 路径——与旧 `pkill -f` 源串同写法。
 */
export const SMOKE_ORPHAN_PATTERNS = Object.freeze([
  "inkos-smoke-node-",
  "inkos-smoke-rust-",
  "inkos-epub-smoke-",
  "walkthrough-mock\\.mjs",
]);

/** `ps` 行解析：`pid ppid pgid command`（command 可含空格）。 */
const PS_LINE = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(.*)$/;

function psTable() {
  return execFileSync("ps", ["-axo", "pid=,ppid=,pgid=,command="], { encoding: "utf8" });
}

/**
 * 列出命中任一特征且已孤儿化（PPID=1）的进程。
 * @param {string[]} patterns 正则（源串形态，与旧 pkill -f 特征同写法）
 * @param {{ psOutput?: string, selfPid?: number }} [options] 注入面（测试用）
 * @returns {{ pid: number, pgid: number, command: string }[]}
 */
export function listOrphans(patterns, { psOutput, selfPid = process.pid } = {}) {
  const regexes = patterns.map((pattern) => new RegExp(pattern));
  const orphans = [];
  for (const line of (psOutput ?? psTable()).split("\n")) {
    const match = PS_LINE.exec(line);
    if (!match) continue;
    const [, pid, ppid, pgid, command] = match;
    if (ppid !== "1") continue;
    if (Number(pid) === selfPid) continue;
    if (!regexes.some((regex) => regex.test(command))) continue;
    orphans.push({ pid: Number(pid), pgid: Number(pgid), command });
  }
  return orphans;
}

function pgidOf(pid) {
  const out = execFileSync("ps", ["-o", "pgid=", "-p", String(pid)], { encoding: "utf8" }).trim();
  return out ? Number(out) : null;
}

/**
 * 回收命中特征的孤儿进程（只回收 PPID=1 的）。
 * @returns {number[]} 已发 SIGKILL 的 pid
 */
export function killOrphans(patterns) {
  const selfPgid = pgidOf(process.pid);
  const killed = [];
  for (const orphan of listOrphans(patterns)) {
    try {
      if (orphan.pgid === orphan.pid && orphan.pgid !== selfPgid) {
        // 自成进程组的组长：整组回收（含 tsx 包装下重执行的子孙）。
        process.kill(-orphan.pgid, "SIGKILL");
      } else {
        process.kill(orphan.pid, "SIGKILL");
      }
      killed.push(orphan.pid);
    } catch {
      /* 已退出=回收完成 */
    }
  }
  return killed;
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
async function waitUntil(predicate, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return true;
    await sleep(50);
  }
  return predicate();
}

/**
 * 必红自检：造「孤儿」与「存活子进程」各一（argv 同带一次性特征），跑真实
 * `killOrphans`，断言孤儿被回收、存活子进程完好。
 * @returns {Promise<{ ok: boolean, detail: string }>}
 */
export async function selfCheckOrphanCleanup() {
  const marker = `inkos-orphan-selfcheck-${process.pid}-${Date.now()}`;
  const sleeper = "setInterval(() => {}, 1000)";
  // 存活子进程：父=本进程（活着）——旧的全机态 pkill 形态会把它一并杀掉。
  const live = spawn(process.execPath, ["-e", sleeper, marker], { detached: true, stdio: "ignore" });
  try {
    // 孤儿：由随即退出的中间父进程 detached 拉起 → 父亡后被 launchd 收养（PPID=1）。
    const intermediary = [
      'const { spawn } = require("node:child_process");',
      "const child = spawn(process.execPath, [\"-e\", \"setInterval(() => {}, 1000)\", process.argv[1]], { detached: true, stdio: \"ignore\" });",
      "child.unref();",
      "process.stdout.write(String(child.pid));",
    ].join("\n");
    const orphanPid = Number(
      execFileSync(process.execPath, ["-e", intermediary, marker], { encoding: "utf8" }).trim(),
    );
    const reparented = await waitUntil(() => listOrphans([marker]).some((o) => o.pid === orphanPid), 5_000);
    if (!reparented) {
      return { ok: false, detail: `夹具失效：孤儿 ${orphanPid} 未被收养为 PPID=1（5s）` };
    }
    const before = listOrphans([marker]).map((o) => o.pid);
    if (before.includes(live.pid)) {
      return { ok: false, detail: `夹具失效：存活子进程 ${live.pid} 被判成孤儿（PPID=1）` };
    }
    const killed = killOrphans([marker]);
    const orphanGone = await waitUntil(() => !alive(orphanPid), 5_000);
    const liveKept = alive(live.pid);
    if (!orphanGone || !liveKept) {
      return {
        ok: false,
        detail: `清场判据失效：孤儿${orphanGone ? "已回收" : ` ${orphanPid} 未回收`}、存活子进程${liveKept ? "完好" : ` ${live.pid} 被误杀`}（killed=${JSON.stringify(killed)}）——判据须为「命中特征 ∧ PPID=1」`,
      };
    }
    return { ok: true, detail: `孤儿 ${orphanPid} 已回收、存活子进程 ${live.pid} 完好` };
  } catch (error) {
    return { ok: false, detail: `自检异常：${error?.message ?? error}` };
  } finally {
    try {
      process.kill(-live.pid, "SIGKILL");
    } catch {
      try {
        live.kill("SIGKILL");
      } catch {
        /* 已退出 */
      }
    }
  }
}
