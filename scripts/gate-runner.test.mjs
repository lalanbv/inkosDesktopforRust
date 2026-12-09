#!/usr/bin/env node
// 门禁有界运行器（scripts/gate-runner.mjs）的真进程测试（node 直跑）。
//   node scripts/gate-runner.test.mjs [名称过滤子串]
//
// 每个用例都是 1822 号用户实测的一类卡死的夹具复现，断言新运行器「拦得住 + 收得回」：
//   ① 正常路径与退出码透传       ② 预算超限（无限挂死夹具）    ③ 零输出静默看门狗
//   ④ cargo 编译期看门狗暂停     ⑤ 孙进程握管道不挂 + 泄漏回收（含逃逸会话）
//   ⑥ 整树击杀含逃逸会话的孙进程 ⑦ 输出超限                   ⑧ cargo 锁等待识别
//   ⑨ 外部信号转发（默认语义 / 宿主自有处理器）                ⑩ 回收不误伤旁人
//   ⑨b 实时转写与落盘一致 / 下游关闭 stdout 管道不因 EPIPE 崩溃（崩溃 = 子树失管）
//   ⑪ 纯解析面（进程表 / 后代 / 状态机 / 渲染 / 保留期 / 环境变量）
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, utimesSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { dirname } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  collectDescendants,
  defaultStallMs,
  formatDuration,
  nextPhase,
  parsePsTable,
  pruneDirsByMtime,
  renderTree,
  runBounded,
  timeoutScale,
} from "./gate-runner.mjs";

const scriptDir = dirname(fileURLToPath(import.meta.url));
const NODE = process.execPath;
const HANG = "setInterval(() => {}, 1000)";
const filter = process.argv[2] ?? "";
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const scratch = mkdtempSync(join(tmpdir(), "gate-runner-test-"));
const logDir = join(scratch, "logs");

/** 存活 = 进程表有此 pid 且非僵尸（僵尸由 launchd 收割，不占资源）。 */
function isLive(pid) {
  try {
    const out = execFileSync("ps", ["-o", "stat=", "-p", String(pid)], { encoding: "utf8" }).trim();
    return out !== "" && !out.startsWith("Z");
  } catch {
    return false;
  }
}
async function waitDead(pid, timeoutMs = 5_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!isLive(pid)) return true;
    await sleep(100);
  }
  return false;
}

const cases = [];
const test = (name, fn, { skip = false } = {}) => cases.push({ name, fn, skip });
// 每个用例自带 8s 预算：夹具自身退化（该退出的子进程没退出）时测试在秒级失败，
// 而不是把本测试变成下一个「卡十几小时」。
const fast = { logDir, sampleOnHang: false, killGraceMs: 800, pollMs: 100, timeoutMs: 8_000 };

// ── ① 正常路径 ──────────────────────────────────────────────────────────────
test("正常路径：退出码 / 分流日志 / 零泄漏", async () => {
  const ok = await runBounded("ok", NODE, ["-e", "console.log('hi'); console.error('err')"], { ...fast, splitStreams: true, stallMs: 0 });
  assert.equal(ok.ok, true);
  assert.equal(ok.status, 0);
  assert.equal(ok.aborted, false);
  assert.equal(ok.abortReason, null);
  assert.equal(ok.stdout.trim(), "hi");
  assert.equal(ok.stderr.trim(), "err");
  assert.equal(ok.leaks.length, 0, `不应有泄漏：${JSON.stringify(ok.leaks)}`);
  assert.equal(ok.survivors.length, 0);
  const fail = await runBounded("exit7", NODE, ["-e", "process.exit(7)"], { ...fast, stallMs: 0 });
  assert.equal(fail.ok, false);
  assert.equal(fail.status, 7, "非零退出码原样透传，不得被当成挂死");
  assert.equal(fail.aborted, false);
  const missing = await runBounded("no-such-bin", join(scratch, "no-such-binary"), [], { ...fast, stallMs: 0 });
  assert.equal(missing.ok, false);
  assert.equal(missing.status, null);
  assert.ok(missing.spawnError, "命令不存在须报 spawnError 而非抛未处理异常");
  console.log("✓ ① 正常路径：退出码透传（0 / 7 / spawn 失败）、分流日志、零泄漏");
});

test("正常路径：合流日志与同名步骤加序号", async () => {
  const first = await runBounded("dup name", NODE, ["-e", "console.log('a')"], { ...fast, stallMs: 0 });
  const second = await runBounded("dup-name", NODE, ["-e", "console.log('b')"], { ...fast, stallMs: 0 });
  assert.equal(first.logPaths.stdout, join(logDir, "dup-name.log"));
  assert.equal(second.logPaths.stdout, join(logDir, "dup-name-2.log"));
  assert.equal(readFileSync(first.logPaths.stdout, "utf8"), "a\n");
  assert.equal(readFileSync(second.logPaths.stdout, "utf8"), "b\n");
  assert.equal(first.stderr, "", "合流模式 stderr 并入 stdout（stderr 为空串）");
  console.log("✓ ① 正常路径：合流日志落盘、同名步骤加序号不互相覆盖");
});

// ── ② 预算超限 ──────────────────────────────────────────────────────────────
test("预算超限：无限挂死夹具必被拦截并回收", async () => {
  // 红报走本进程 stderr：截下来断言「挂死类中止必须带排查提示」（与 ⑨ 的外部信号对照——
  // 按了 Ctrl-C 的人不该读到「放宽预算 / 关看门狗」，反过来真挂死也不能漏掉指引）。
  const originalWrite = process.stderr.write;
  const started = Date.now();
  let report = "";
  process.stderr.write = (chunk) => { report += chunk; return true; };
  let res;
  try {
    res = await runBounded("budget", NODE, ["-e", HANG], { ...fast, timeoutMs: 1_200, stallMs: 0 });
  } finally {
    process.stderr.write = originalWrite;
  }
  const wall = Date.now() - started;
  assert.equal(res.aborted, true);
  assert.equal(res.abortReason, "budget");
  assert.equal(res.ok, false);
  assert.ok(res.durationMs >= 1_200, `须等满预算才判（${res.durationMs}ms）`);
  assert.ok(wall < 8_000, `判后须在宽限内收尾（${wall}ms）`);
  assert.equal(res.survivors.length, 0);
  assert.ok(report.includes("挂死拦截"), `预算超限须标「挂死拦截」：${report}`);
  assert.ok(report.includes("INKOS_GATE_TIMEOUT_SCALE") && report.includes("INKOS_GATE_STALL_MS"), `挂死类中止须带排查提示：${report}`);
  console.log(`✓ ② 预算超限：${wall}ms 内返回（旧形态=无限等），残留 ${res.survivors.length}`);
});

test("预算超限：挂起堆栈采样落盘（macOS sample）", async () => {
  const res = await runBounded("sample", NODE, ["-e", HANG], { ...fast, timeoutMs: 600, stallMs: 0, sampleOnHang: true });
  assert.equal(res.abortReason, "budget");
  assert.equal(res.samplePaths.length, 1, `叶子进程须恰采样一次：${JSON.stringify(res.samplePaths)}`);
  assert.ok(existsSync(res.samplePaths[0]) && statSync(res.samplePaths[0]).size > 0, "采样文件须非空");
  console.log("✓ ② 预算超限：挂起进程堆栈采样落盘（下次挂死可直接定位卡点）");
}, { skip: process.platform !== "darwin" });

test("预算超限：对 SIGTERM 免疫的子进程仍被 SIGKILL 升级回收", async () => {
  // 903 号备案的「对 TERM 完全免疫」形态：只发 SIGTERM 的回收对它无效。
  const res = await runBounded("term-immune", NODE, ["-e", "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000)"], {
    ...fast,
    timeoutMs: 1_200,
    stallMs: 0,
  });
  assert.equal(res.abortReason, "budget");
  assert.equal(res.survivors.length, 0, `免疫 TERM 的子进程须被 SIGKILL 回收：${JSON.stringify(res.survivors)}`);
  assert.equal(await waitDead(res.rootPid), true, "子进程不得存活");
  console.log("✓ ② 预算超限：SIGTERM 免疫的子进程经 SIGKILL 升级回收");
});

// ── ③ 静默看门狗 ────────────────────────────────────────────────────────────
test("静默看门狗：有输出后永远静默即判挂死（不等满预算）", async () => {
  const res = await runBounded("stall", NODE, ["-e", "console.log('started'); setInterval(() => {}, 1000)"], {
    ...fast,
    timeoutMs: 60_000,
    stallMs: 1_000,
  });
  assert.equal(res.abortReason, "stall");
  assert.ok(res.durationMs < 10_000, `看门狗须远早于 60s 预算触发（${res.durationMs}ms）`);
  assert.equal(res.survivors.length, 0);
  console.log(`✓ ③ 静默看门狗：${res.durationMs}ms 拦截（预算 60s）`);
});

test("静默看门狗：INKOS_GATE_STALL_MS=0 关闭", async () => {
  const res = await runBounded("stall-off", NODE, ["-e", "setTimeout(() => {}, 2200)"], { ...fast, timeoutMs: 6_000, stallMs: 0 });
  assert.equal(res.ok, true, "关闭看门狗后合法静默 2.2s 不得被误杀");
  console.log("✓ ③ 静默看门狗：stallMs=0 关闭后合法静默不误杀");
});

// ── ④ cargo 编译期暂停 ──────────────────────────────────────────────────────
test("cargo 编译期：长静默不触发看门狗（含编译警告行之后的静默）", async () => {
  const script = "echo '   Compiling demo v0.1.0'; sleep 0.3; echo 'warning: unused variable: x'; sleep 6";
  const res = await runBounded("compile", "sh", ["-c", script], { ...fast, timeoutMs: 2_500, stallMs: 800 });
  assert.equal(res.abortReason, "budget", `编译期静默只能由预算终止，实得 ${res.abortReason}`);
  assert.equal(res.survivors.length, 0);
  console.log("✓ ④ cargo 编译期：静默 1.7s > 看门狗 0.8s 未误判，最终由预算终止");
});

test("cargo 编译结束：Finished 之后看门狗恢复计时", async () => {
  const script = "echo '   Compiling demo v0.1.0'; echo '     Finished `test` profile'; sleep 6";
  const res = await runBounded("compiled", "sh", ["-c", script], { ...fast, timeoutMs: 20_000, stallMs: 800 });
  assert.equal(res.abortReason, "stall", `Finished 之后即测试执行期，静默须判挂死，实得 ${res.abortReason}`);
  assert.ok(res.durationMs < 6_000, `须在 sleep 6 结束前拦截（${res.durationMs}ms）`);
  console.log("✓ ④ cargo 编译结束：Finished 后看门狗恢复计时并拦截");
});

// ── ⑤ 孙进程握管道 + 泄漏回收 ──────────────────────────────────────────────
// 子进程显式 process.exit：Node 父进程持有未 unref 的子进程句柄时不会自然退出，
// 而这里要复现的正是「父已退、孙仍活且握着继承来的 stdio」。
const leakScript = (detached, lingerMs) => [
  'const { spawn } = require("node:child_process");',
  `const grand = spawn(process.execPath, ["-e", ${JSON.stringify(HANG)}], { detached: ${detached}, stdio: "inherit" });`,
  "console.log(grand.pid);",
  `setTimeout(() => process.exit(0), ${lingerMs});`,
].join("\n");

test("孙进程握管道：子进程退出即返回，泄漏的同组孙进程被回收", async () => {
  const res = await runBounded("leak-group", NODE, ["-e", leakScript(false, 0)], { ...fast, stallMs: 0 });
  assert.equal(res.status, 0);
  assert.equal(res.aborted, false);
  assert.ok(res.durationMs < 8_000, `孙进程永生，门禁不得等它（${res.durationMs}ms；旧 spawnSync 管道形态=永不返回）`);
  const grandPid = Number(res.stdout.trim());
  assert.ok(Number.isInteger(grandPid) && grandPid > 1, `须拿到孙进程 pid：${JSON.stringify(res.stdout)}`);
  assert.equal(res.leaks.length, 1, `泄漏须恰为孙进程一个：${JSON.stringify(res.leaks)}`);
  assert.equal(res.leaks[0].pid, grandPid);
  assert.equal(await waitDead(grandPid), true, "泄漏的孙进程须被回收");
  assert.equal(res.survivors.length, 0);
  console.log(`✓ ⑤ 孙进程握管道：${res.durationMs}ms 返回并回收泄漏孙进程 ${grandPid}`);
});

test("孙进程握管道：逃逸到独立会话的孙进程（detached）同样被回收", async () => {
  // 子进程多活 0.6s：让首次后代快照记下孙进程，再退出——此后孙进程 PPID=1、
  // 自成会话，进程组判据够不着，只有「祖先后代快照 + 启动时刻校验」能回收。
  const res = await runBounded("leak-session", NODE, ["-e", leakScript(true, 600)], { ...fast, stallMs: 0 });
  assert.equal(res.status, 0);
  assert.equal(res.aborted, false);
  assert.ok(res.durationMs < 9_000, `不得等孙进程（${res.durationMs}ms）`);
  const grandPid = Number(res.stdout.trim());
  assert.equal(res.leaks.length, 1, `逃逸会话的孙进程须被识别为泄漏：${JSON.stringify(res.leaks)}`);
  assert.equal(await waitDead(grandPid), true, "逃逸会话的孙进程须被回收");
  console.log(`✓ ⑤ 孙进程握管道：逃逸会话的孙进程 ${grandPid} 经后代快照回收`);
});

// ── ⑥ 整树击杀 ──────────────────────────────────────────────────────────────
test("整树击杀：挂死时逃逸会话的孙进程一并回收", async () => {
  const script = [
    'const { spawn } = require("node:child_process");',
    `const grand = spawn(process.execPath, ["-e", ${JSON.stringify(HANG)}], { detached: true, stdio: "inherit" });`,
    "console.log(grand.pid);",
    "setInterval(() => {}, 1000);",
  ].join("\n");
  const res = await runBounded("tree-kill", NODE, ["-e", script], { ...fast, timeoutMs: 1_200, stallMs: 0 });
  assert.equal(res.abortReason, "budget");
  const grandPid = Number(res.stdout.trim());
  assert.ok(res.tree.some((row) => row.pid === grandPid), `击杀前快照须含逃逸会话的孙进程：${JSON.stringify(res.tree.map((r) => r.pid))}`);
  // 必须是整树击杀收掉的：退出后的泄漏回收只是兜底，主防护失效时这里要先红。
  assert.equal(res.treeKillMissed, 0, `逃逸会话的孙进程须由整树击杀回收，不得靠泄漏兜底：${JSON.stringify(res.leaks)}`);
  assert.equal(res.leaks.length, 0, `中止路径不应走到泄漏回收：${JSON.stringify(res.leaks)}`);
  assert.equal(await waitDead(grandPid), true, "逃逸会话的孙进程须随树回收");
  assert.equal(res.survivors.length, 0);
  console.log(`✓ ⑥ 整树击杀：逃逸会话的孙进程 ${grandPid} 随树回收，残留 0`);
});

// ── ⑦ 输出超限 ──────────────────────────────────────────────────────────────
test("输出超限：刷屏进程按上限中止", async () => {
  const res = await runBounded("flood", NODE, ["-e", "process.stdout.write('x'.repeat(200000)); setInterval(() => {}, 1000)"], {
    ...fast,
    timeoutMs: 20_000,
    stallMs: 0,
    maxOutputBytes: 64 * 1024,
  });
  assert.equal(res.abortReason, "output-limit");
  assert.ok(res.durationMs < 6_000, `须在首个轮询 tick 拦截（${res.durationMs}ms）`);
  console.log("✓ ⑦ 输出超限：超上限即中止（旧 maxBuffer 1MB 形态的等价护栏）");
});

// ── ⑧ cargo 锁等待 ──────────────────────────────────────────────────────────
test("cargo 锁等待：识别并保持看门狗计时", async () => {
  const script = "echo '   Blocking waiting for file lock on build directory'; sleep 5";
  const res = await runBounded("lock", "sh", ["-c", script], { ...fast, timeoutMs: 20_000, stallMs: 1_200 });
  assert.equal(res.lockWait, true, "须识别出 cargo 等锁");
  assert.equal(res.abortReason, "stall", "等锁不是编译，看门狗不得暂停");
  console.log("✓ ⑧ cargo 锁等待：识别成功且不享有编译期豁免");
});

// ── ⑨ 外部信号转发 ──────────────────────────────────────────────────────────
const runSignalHost = async (mode) => {
  const resultPath = join(scratch, `sig-${mode}.json`);
  const source = [
    `import { runBounded } from ${JSON.stringify(pathToFileURL(join(scriptDir, "gate-runner.mjs")).href)};`,
    'import { writeFileSync } from "node:fs";',
    ...(mode === "host-handler" ? ['process.on("SIGTERM", () => console.log("HOST-HANDLER"));'] : []),
    `const res = await runBounded("sig", process.execPath, ["-e", ${JSON.stringify('console.log(["SIG","FIXTURE","OUTPUT"].join("-")); ' + HANG)}], { logDir: ${JSON.stringify(logDir)}, stallMs: 0, sampleOnHang: false, killGraceMs: 500, pollMs: 100, timeoutMs: 8000 });`,
    `writeFileSync(${JSON.stringify(resultPath)}, JSON.stringify({ aborted: res.aborted, reason: res.abortReason, pids: [res.rootPid, ...res.tree.map((row) => row.pid)] }));`,
  ].join("\n");
  const host = spawn(NODE, ["--input-type=module", "-e", source], { stdio: ["ignore", "pipe", "pipe"] });
  let out = "";
  let err = "";
  host.stdout.on("data", (chunk) => { out += chunk; });
  host.stderr.on("data", (chunk) => { err += chunk; });
  await sleep(700);
  const hostExit = new Promise((resolve) => host.on("exit", (status, signal) => resolve({ status, signal })));
  host.kill("SIGTERM");
  const exit = await Promise.race([hostExit, sleep(15_000).then(() => null)]);
  return { exit, out, err, resultPath };
};

test("外部信号：宿主无自有处理器——回收整树后按默认语义终止", async () => {
  const { exit, resultPath } = await runSignalHost("default");
  assert.notEqual(exit, null, "宿主须随信号退出（不得吞信号）");
  assert.equal(exit.signal, "SIGTERM", `须以默认语义按信号终止：${JSON.stringify(exit)}`);
  const result = JSON.parse(readFileSync(resultPath, "utf8"));
  assert.equal(result.reason, "interrupted");
  assert.ok(result.pids.length === 1, `击杀前快照须含挂死子进程：${JSON.stringify(result.pids)}`);
  assert.equal(await waitDead(result.pids[0]), true, "挂死子进程须随宿主回收");
  console.log("✓ ⑨ 外部信号：无自有处理器的宿主回收整树后按 SIGTERM 终止");
});

test("外部信号：宿主自有处理器——不被吞，宿主接管收尾", async () => {
  const { exit, out, err, resultPath } = await runSignalHost("host-handler");
  assert.notEqual(exit, null);
  assert.equal(exit.status, 0, `宿主处理器接管后正常退出：${JSON.stringify(exit)}`);
  assert.equal(out.includes("HOST-HANDLER"), true, "宿主自有 SIGTERM 处理器须被调用");
  const result = JSON.parse(readFileSync(resultPath, "utf8"));
  assert.equal(result.reason, "interrupted");
  assert.equal(await waitDead(result.pids[0]), true, "挂死子进程须在宿主处理器之前回收");
  // 外部信号 ≠ 挂死：红报如实标注，且不得把人引向「放宽预算 / 关看门狗」、不带日志尾部噪声
  // （1822 号实战：对正在跑的 gate:ts 发 SIGINT，旧措辞让主动停止看起来像挂死）。
  assert.ok(err.includes("外部信号中止"), `外部信号中止须如实标注：${err}`);
  assert.ok(err.includes("这不是挂死"), `须说明不是挂死：${err}`);
  assert.ok(!err.includes("挂死拦截"), `外部信号中止不得标「挂死拦截」：${err}`);
  assert.ok(!err.includes("INKOS_GATE_TIMEOUT_SCALE") && !err.includes("INKOS_GATE_STALL_MS"), `外部信号中止不得打印挂死排查提示：${err}`);
  // 夹具挂死前先打一行：日志尾部非空，「不带日志尾部」的断言才咬得住（空输出下恒真）。
  assert.ok(!err.includes("日志尾部") && !err.includes("SIG-FIXTURE-OUTPUT"), `外部信号中止不带日志尾部：${err}`);
  console.log("✓ ⑨ 外部信号：宿主自有处理器照常触发并接管收尾；红报不冒充挂死、不带排查噪声");
});

test("实时转写：echo 步骤的输出原样转写到本进程 stdout，日志文件同步落盘", async () => {
  const originalWrite = process.stdout.write;
  const relayed = [];
  process.stdout.write = (chunk) => {
    relayed.push(Buffer.isBuffer(chunk) ? chunk.toString("utf8") : String(chunk));
    return true;
  };
  try {
    const res = await runBounded(
      "echo-step",
      NODE,
      ["-e", "console.log('live-1'); console.error('err-line'); setTimeout(() => console.log('live-2'), 300)"],
      { ...fast, echo: true, stallMs: 0 },
    );
    assert.equal(res.status, 0);
    // 合流模式：子进程 stderr 与 stdout 写同一日志文件，转写顺序即落盘顺序。
    assert.equal(relayed.join(""), "live-1\nerr-line\nlive-2\n");
    assert.equal(res.stdout, "live-1\nerr-line\nlive-2\n");
    assert.equal(relayed.join(""), res.stdout, "转写内容须与日志文件逐字节一致");
  } finally {
    process.stdout.write = originalWrite;
  }
  console.log("✓ 实时转写：echo 输出与落盘日志逐字节一致");
});

test("下游关闭 stdout 管道：门禁不得因 EPIPE 崩溃（崩溃 = 子树失管成孤儿）", async () => {
  const resultPath = join(scratch, "epipe.json");
  const source = [
    `import { runBounded } from ${JSON.stringify(pathToFileURL(join(scriptDir, "gate-runner.mjs")).href)};`,
    'import { writeFileSync } from "node:fs";',
    `const res = await runBounded("echo-flood", process.execPath, ["-e", "process.stdout.write('x'.repeat(400000)); setTimeout(() => console.log('tail'), 400)"], { logDir: ${JSON.stringify(logDir)}, echo: true, pollMs: 100, timeoutMs: 8000, stallMs: 0 });`,
    `writeFileSync(${JSON.stringify(resultPath)}, JSON.stringify({ status: res.status, bytes: res.stdout.length }));`,
  ].join("\n");
  const host = spawn(NODE, ["--input-type=module", "-e", source], { stdio: ["ignore", "pipe", "pipe"] });
  let err = "";
  host.stderr.on("data", (chunk) => {
    err += chunk;
  });
  // 下游立刻关闭：宿主对 stdout 的任何转写都是 EPIPE。
  host.stdout.destroy();
  const exit = await new Promise((resolve) => host.on("exit", (status, signal) => resolve({ status, signal })));
  assert.deepEqual(exit, { status: 0, signal: null }, `宿主不得因未处理 EPIPE 崩溃：${err.slice(-600)}`);
  const result = JSON.parse(readFileSync(resultPath, "utf8"));
  assert.equal(result.status, 0, "子进程照常跑完");
  assert.equal(result.bytes, 400_000 + "tail\n".length, "管道断了输出也不丢——都在日志文件里");
  console.log("✓ 下游关闭管道：门禁不崩溃、正常收尾、输出不丢");
});

// ── ⑩ 不误伤旁人 ────────────────────────────────────────────────────────────
test("回收边界：与步骤无亲缘关系的旁人进程不被误杀", async () => {
  const decoy = spawn(NODE, ["-e", HANG], { detached: true, stdio: "ignore" });
  try {
    await sleep(300);
    const res = await runBounded("leak-boundary", NODE, ["-e", leakScript(false, 0)], { ...fast, stallMs: 0 });
    assert.equal(res.leaks.length, 1);
    assert.equal(isLive(decoy.pid), true, "旁人进程不得被回收");
  } finally {
    try { process.kill(-decoy.pid, "SIGKILL"); } catch { /* 已退出 */ }
  }
  console.log("✓ ⑩ 回收边界：旁人进程完好");
});

// ── ⑪ 纯解析面 ──────────────────────────────────────────────────────────────
test("进程表解析：lstart 多空格 / 僵尸态 / 噪声行", () => {
  const psOutput = [
    "    101     99   101 Ss  Wed Dec  9 20:53:52 2026 /bin/zsh -lc pnpm test",
    "  201    1   101 Z  Wed Dec  9 21:08:40 2026 node -e setInterval", // 僵尸
    "  202    1   999 S+     Thu Jan  1 00:00:01 2026    /Applications/Some App.app/Contents/MacOS/Some App --flag a b",
    "garbage line without columns",
    "",
  ].join("\n");
  const rows = parsePsTable(psOutput);
  assert.deepEqual(rows.map((row) => [row.pid, row.ppid, row.pgid, row.zombie, row.started]), [
    [101, 99, 101, false, "Wed Dec 9 20:53:52 2026"],
    [201, 1, 101, true, "Wed Dec 9 21:08:40 2026"],
    [202, 1, 999, false, "Thu Jan 1 00:00:01 2026"],
  ]);
  assert.equal(rows[2].command, "/Applications/Some App.app/Contents/MacOS/Some App --flag a b", "命令含空格须整段保留");
  console.log("✓ ⑪ 进程表解析：lstart 归一、僵尸识别、命令含空格整段保留");
});

test("后代收集：按 ppid 链，不含旁支与自身", () => {
  const row = (pid, ppid) => ({ pid, ppid, pgid: 1, zombie: false, started: "x", command: `p${pid}` });
  const rows = [row(1, 0), row(10, 1), row(11, 10), row(12, 11), row(13, 10), row(20, 1), row(21, 20)];
  const tree = collectDescendants(rows, 10).map((r) => r.pid).sort((a, b) => a - b);
  assert.deepEqual(tree, [11, 12, 13]);
  assert.deepEqual(collectDescendants(rows, 99), []);
  assert.deepEqual(renderTree(rows[1], collectDescendants(rows, 10)), [
    "  10  p10",
    "    13  p13",
    "    11  p11",
    "      12  p12",
  ]);
  assert.deepEqual(renderTree(null, []), [], "空树渲染为空");
  console.log("✓ ⑪ 后代收集：三层链 + 兄弟分支，渲染缩进按深度");
});

test("输出状态机：compile 暂停 / Finished 恢复 / 等锁不豁免", () => {
  assert.equal(nextPhase("run", "   Compiling inkos-engine v0.1.0"), "compile");
  assert.equal(nextPhase("compile", "warning: unused variable: x"), "compile");
  assert.equal(nextPhase("compile", "test foo ... ok"), "compile", "未 Finished 前测试行不得切回 run（防误判）");
  assert.equal(nextPhase("compile", "     Finished `test` profile [unoptimized + debuginfo] target(s) in 0.84s"), "run");
  assert.equal(nextPhase("run", "     Blocking waiting for file lock on build directory"), "lock");
  assert.equal(nextPhase("lock", "   Compiling serde v1.0.0"), "compile");
  assert.equal(nextPhase("lock", "     Finished `dev` profile"), "run");
  assert.equal(nextPhase("run", "hello"), "run");
  console.log("✓ ⑪ 输出状态机：compile / Finished / lock 三态转移正确");
});

test("时长渲染 / 环境变量解析 / 保留期清理", () => {
  assert.equal(formatDuration(1_500), "1.5s");
  assert.equal(formatDuration(45_000), "45s");
  assert.equal(formatDuration(2_700_000), "45m00s");
  assert.equal(formatDuration(3_723_000), "1h02m03s");
  const scale = process.env.INKOS_GATE_TIMEOUT_SCALE;
  const stall = process.env.INKOS_GATE_STALL_MS;
  try {
    delete process.env.INKOS_GATE_TIMEOUT_SCALE;
    delete process.env.INKOS_GATE_STALL_MS;
    assert.equal(timeoutScale(), 1);
    assert.equal(defaultStallMs(), 600_000);
    process.env.INKOS_GATE_TIMEOUT_SCALE = "2.5";
    process.env.INKOS_GATE_STALL_MS = "0";
    assert.equal(timeoutScale(), 2.5);
    assert.equal(defaultStallMs(), 0);
    process.env.INKOS_GATE_TIMEOUT_SCALE = "abc";
    assert.throws(() => timeoutScale(), /INKOS_GATE_TIMEOUT_SCALE=abc 无效/, "非法缩放须报错而非静默取默认");
  } finally {
    if (scale === undefined) delete process.env.INKOS_GATE_TIMEOUT_SCALE; else process.env.INKOS_GATE_TIMEOUT_SCALE = scale;
    if (stall === undefined) delete process.env.INKOS_GATE_STALL_MS; else process.env.INKOS_GATE_STALL_MS = stall;
  }
  const root = mkdtempSync(join(scratch, "prune-"));
  const make = (base, name, ageMs) => {
    const path = join(base, name);
    mkdirSync(path);
    const at = new Date(Date.now() - ageMs);
    utimesSync(path, at, at);
    return name;
  };
  const old = ["a", "b", "c", "d", "e"].map((name, index) => make(root, `20261209-100000-${name}`, 3_600_000 + index * 60_000));
  const busy = make(root, "20261209-100001-busy", 0);
  make(root, "unrelated", 3_600_000);
  // 新→旧：busy、a、b、c、d、e。留 2（busy、a），其余 4 个旧目录全删；无关目录名不匹配不动。
  const pruned = pruneDirsByMtime(root, {
    match: (name) => name !== "unrelated",
    keep: 2,
    now: Date.now(),
    minAgeMs: 5 * 60_000,
  });
  assert.deepEqual({ removed: pruned.removed, kept: pruned.kept }, { removed: 4, kept: 2 });
  assert.deepEqual(readdirSync(root).sort(), [old[0], busy, "unrelated"].sort());
  // 在用保护优先于保留份数：12 个在用 + 5 个旧、只留 2 → 旧的全删，在用的 12 个全留。
  const root2 = mkdtempSync(join(scratch, "prune2-"));
  const busyNames = [];
  for (let index = 0; index < 12; index += 1) busyNames.push(make(root2, `20261209-100003-busy${index}`, 0));
  for (let index = 0; index < 5; index += 1) make(root2, `20261209-100004-old${index}`, 7_200_000 + index * 60_000);
  const second = pruneDirsByMtime(root2, { match: () => true, keep: 2, now: Date.now(), minAgeMs: 5 * 60_000 });
  assert.deepEqual({ removed: second.removed, kept: second.kept }, { removed: 5, kept: 12 });
  assert.deepEqual(readdirSync(root2).sort(), busyNames.sort());
  console.log("✓ ⑪ 时长渲染 / 环境变量（非法值报错）/ 保留期（留新·在用保护优先·无关不动）");
});

// ── 执行 ────────────────────────────────────────────────────────────────────
// 用例级看门狗：挂死检测器的测试自己绝不能挂死——任何用例超 CASE_WATCHDOG_MS 未完成
// 即判红并继续（运行器退化成「等孙进程 / 无限等」时，这里是最后一道防线）。
const CASE_WATCHDOG_MS = 40_000;
let failed = 0;
let skipped = 0;
try {
  for (const { name, fn, skip } of cases) {
    if (filter && !name.includes(filter)) continue;
    if (skip) {
      skipped += 1;
      console.log(`⏭ ${name}（本平台不适用）`);
      continue;
    }
    const started = Date.now();
    try {
      let watchdog;
      await Promise.race([
        fn(),
        new Promise((_, reject) => {
          watchdog = setTimeout(() => reject(new Error(`用例 ${CASE_WATCHDOG_MS}ms 未完成——运行器或夹具挂死`)), CASE_WATCHDOG_MS);
        }),
      ]);
      clearTimeout(watchdog);
    } catch (error) {
      failed += 1;
      console.error(`✗ ${name}（${Date.now() - started}ms）\n${error?.stack ?? error}`);
    }
  }
} finally {
  rmSync(scratch, { recursive: true, force: true });
}
if (filter) {
  console.log(`[gate-runner.test] 过滤「${filter}」：失败 ${failed}`);
} else {
  console.log(`[gate-runner.test] ${cases.length - skipped - failed}/${cases.length - skipped} 通过${skipped ? `（跳过 ${skipped}）` : ""}`);
}
process.exit(failed > 0 ? 1 : 0);
