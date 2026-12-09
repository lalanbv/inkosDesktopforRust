#!/usr/bin/env node
// bench 门禁判定纯函数（scripts/bench-gate.mjs）的测试（node 直跑）。
//   node scripts/bench-gate.test.mjs
// 1822 号：噪声自愈的两个不变量——① 复测过滤器精确命中目标 bench（不前缀误伤、
// 覆盖 criterion 的无组名 id 形态）；② 判定值取各轮最优且基线只读（真回退各轮同向偏高，
// 取最优也消不掉）。import 该模块不得触发 main（不拉起 cargo bench）。
// 同号终验时追加：③ 基线覆盖面——基线文件形状守卫 + 实测集合与基线集合双向全等
// （1800 号手工登记把键写在 benches 外面，该基准 22 轮没参与对比而门禁照绿）。
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { buildBenchFilter, pickBest, regressionsOf, remeasureRounds, validateBaseline } from "./bench-gate.mjs";

const scriptDir = dirname(fileURLToPath(import.meta.url));
const scratch = mkdtempSync(join(tmpdir(), "bench-gate-test-"));

// ① 复测过滤器：各层后缀并集 + 整体锚定。
const filter = buildBenchFilter(["sse_broadcast/dispatch/1", "tool_registry/lookup_last_hit"]);
assert.equal(filter, "^(?:sse_broadcast/dispatch/1|dispatch/1|1|tool_registry/lookup_last_hit|lookup_last_hit)$");
const regex = new RegExp(filter);
assert.equal(regex.test("dispatch/1"), true, "criterion 以无组名 id 匹配——须命中");
assert.equal(regex.test("sse_broadcast/dispatch/1"), true, "全路径形态亦须命中");
assert.equal(regex.test("lookup_last_hit"), true);
assert.equal(regex.test("dispatch/10"), false, "前缀相同的参数化 bench 不得被拖进复测");
assert.equal(regex.test("sse_broadcast/dispatch/10"), false);
assert.equal(regex.test("lookup_last_hit_extra"), false, "锚定：超集名不得命中");
assert.equal(regex.test("tool_registry/dispatch/1"), false, "别的组同名函数不得命中");

// 正则元字符转义：id 含 . ( ) 时不抛、按字面匹配。
const tricky = new RegExp(buildBenchFilter(["foo/bar.baz(1)"]));
assert.equal(tricky.test("bar.baz(1)"), true);
assert.equal(tricky.test("barXbaz11"), false, "未转义时 . 与 ( ) 会变成通配——须按字面匹配");
console.log("✓ 复测过滤器：各层后缀并集、整体锚定、元字符转义");

// ② 判定：阈值判定 > threshold（恰等于不算）、新增项单列、行按 id 排序。
const baseline = { alpha: 100, beta: 100, gamma: 100 };
const first = regressionsOf(baseline, { alpha: 100, beta: 131, gamma: 130, fresh: 5 }, 1.3);
assert.deepEqual(first.regressions.map((r) => r.id), ["beta"]);
assert.deepEqual(first.additions, ["fresh"]);
assert.deepEqual(first.rows.map((r) => r.id), ["alpha", "beta", "gamma"]);

// 噪声自愈：首轮 +31% 的项复测回落 → 取最优后过门（走门禁主流程同一个 pickBest）。
const samples = { beta: [131, 110] };
const healed = regressionsOf(baseline, { ...Object.fromEntries(Object.entries(samples).map(([id, s]) => [id, pickBest(s)])), alpha: 100, gamma: 100 }, 1.3);
assert.deepEqual(healed.regressions, [], "负载噪声（仅首轮偏高）复测后须过门");

// 真回退各轮同向偏高：取最优也消不掉。
const real = { beta: [150, 148, 149] };
const stillRed = regressionsOf(baseline, { alpha: 100, gamma: 100, beta: pickBest(real.beta) }, 1.3);
assert.deepEqual(stillRed.regressions.map((r) => r.id), ["beta"]);
assert.equal(stillRed.regressions[0].now, 148, "判定值须是各轮最优而非末轮");
// 基线对象不得被判定函数改写（基线只读）。
assert.deepEqual(baseline, { alpha: 100, beta: 100, gamma: 100 });
console.log("✓ 判定：阈值边界、新增项、噪声复测回落过门、真回退取最优仍红、基线只读");

// ③ 复测轮数环境变量。
assert.equal(remeasureRounds({}), 2);
assert.equal(remeasureRounds({ BENCH_GATE_REMEASURE_ROUNDS: "" }), 2);
assert.equal(remeasureRounds({ BENCH_GATE_REMEASURE_ROUNDS: "0" }), 0);
assert.equal(remeasureRounds({ BENCH_GATE_REMEASURE_ROUNDS: "3" }), 3);
assert.equal(remeasureRounds({ BENCH_GATE_REMEASURE_ROUNDS: "9" }), 5, "上限封顶");
for (const bad of ["abc", "-1", "1.5"]) {
  assert.throws(() => remeasureRounds({ BENCH_GATE_REMEASURE_ROUNDS: bad }), /BENCH_GATE_REMEASURE_ROUNDS=.* 无效/, `非法值 ${bad} 须报错`);
}
console.log("✓ 复测轮数：默认 2 / 0 关闭 / 上限 5 / 非法值报错");

// ④ 基线形状守卫。合法形状零问题；真实事故形状（1800 号：bench 键落在顶层）必须点名。
const shape = { collectedAt: "2026-12-08T01:40:00.000Z", host: "darwin/arm64", benches: { "sse_broadcast/dispatch/1": 100 } };
assert.deepEqual(validateBaseline(shape), []);
// 真实事故形状逐字复刻：顶层多出 annotation/annotation_locate_view_30x50k（且 µs 当 ns 记成 414）。
const incident = { ...shape, "annotation/annotation_locate_view_30x50k": 414 };
const incidentProblems = validateBaseline(incident);
assert.equal(incidentProblems.length, 1, JSON.stringify(incidentProblems));
assert.ok(
  incidentProblems[0].includes("顶层混入基准键「annotation/annotation_locate_view_30x50k」"),
  `须点名错位的键：${incidentProblems[0]}`,
);
for (const bad of [null, undefined, [], "text", 42]) {
  assert.equal(validateBaseline(bad).length, 1, `非对象 ${JSON.stringify(bad)} 须报问题`);
}
assert.ok(validateBaseline({}).some((problem) => problem.includes("缺 benches")), "缺 benches 须报");
assert.ok(validateBaseline({ benches: [] }).some((problem) => problem.includes("缺 benches")), "benches 为数组须报");
for (const bad of [0, -5, NaN, Infinity, "414", null]) {
  const problems = validateBaseline({ benches: { "warm/x": bad } });
  assert.equal(problems.length, 1, `值 ${JSON.stringify(bad)} 须报问题`);
  assert.ok(problems[0].includes("「warm/x」"), problems[0]);
}
console.log("✓ 基线形状守卫：顶层错位键点名（1800 号事故形状）、非对象、缺 benches、非法值");

// ⑤ 端到端：假 cargo 按 bench-gate 的调用形状写 criterion estimates.json（第 n 次调用用
// 脚本里的第 n 个均值），实跑门禁主流程——复测环只在真遇到噪声时才触发，不能等真出事
// 才发现过滤器 / 取最优 / 判定有问题。基线与 criterion 目录都走注入的临时路径。
const FAKE_CARGO = [
  "#!/usr/bin/env node",
  'const fs = require("node:fs");',
  'const path = require("node:path");',
  "const args = process.argv.slice(2);",
  'if (args[0] !== "bench") process.exit(0);',
  'const dir = process.env.FAKE_CARGO_DIR;',
  'const script = JSON.parse(fs.readFileSync(process.env.FAKE_CARGO_SCRIPT, "utf8"));',
  "const dash = args.indexOf(\"--\");",
  "const filter = dash >= 0 ? (args[dash + 1] ?? null) : null;",
  "const round = fs.existsSync(process.env.FAKE_CARGO_COUNTER) ? Number(fs.readFileSync(process.env.FAKE_CARGO_COUNTER, \"utf8\")) : 0;",
  "fs.writeFileSync(process.env.FAKE_CARGO_COUNTER, String(round + 1));",
  "const regex = filter ? new RegExp(filter) : null;",
  "const ran = [];",
  "for (const id of Object.keys(script)) {",
  "  const parts = id.split(\"/\");",
  "  if (regex && !parts.some((_, start) => regex.test(parts.slice(start).join(\"/\")))) continue;",
  '  if (regex && process.env.FAKE_CARGO_MISS === "1") continue;', // 模拟过滤器漂移：有过滤器时什么都不重写
  "  const means = script[id];",
  "  const leaf = path.join(dir, ...parts);",
  '  fs.mkdirSync(path.join(leaf, "new"), { recursive: true });',
  '  fs.writeFileSync(path.join(leaf, "new", "estimates.json"), JSON.stringify({ mean: { point_estimate: means[Math.min(round, means.length - 1)] } }));',
  "  const at = new Date(Date.now() + (round + 1) * 1000);", // 每轮 mtime 严格递增
  '  fs.utimesSync(path.join(leaf, "new", "estimates.json"), at, at);',
  "  ran.push(id);",
  "}",
  'fs.appendFileSync(process.env.FAKE_CARGO_LOG, `${JSON.stringify({ filter, ran })}\\n`);',
].join("\n");

function runGate({ baseline, script, env = {}, miss = false, args = ["--ignore-load"], baselineText }) {
  const root = mkdtempSync(join(scratch, "e2e-"));
  const criterionDir = join(root, "criterion");
  const baselinePath = join(root, "baseline.json");
  const baselineTextDefault = JSON.stringify({ collectedAt: "2026-12-09T00:00:00.000Z", host: "test", benches: baseline }, null, 2);
  const expectedBaseline = `${baselineText ?? baselineTextDefault}\n`;
  writeFileSync(baselinePath, expectedBaseline);
  const scriptPath = join(root, "script.json");
  writeFileSync(scriptPath, JSON.stringify(script));
  const shimDir = join(root, "bin");
  mkdirSync(shimDir);
  writeFileSync(join(shimDir, "cargo"), FAKE_CARGO, { mode: 0o755 });
  const callLog = join(root, "calls.log");
  const res = spawnSync(process.execPath, [join(scriptDir, "bench-gate.mjs"), ...args], {
    encoding: "utf8",
    timeout: 60_000,
    env: {
      ...process.env,
      PATH: `${shimDir}${delimiter}${process.env.PATH}`,
      BENCH_GATE_CRITERION_DIR: criterionDir,
      BENCH_GATE_BASELINE_PATH: baselinePath,
      BENCH_GATE_REMEASURE_SETTLE_MS: "10",
      FAKE_CARGO_DIR: criterionDir,
      FAKE_CARGO_SCRIPT: scriptPath,
      FAKE_CARGO_COUNTER: join(root, "counter"),
      FAKE_CARGO_LOG: callLog,
      ...(miss ? { FAKE_CARGO_MISS: "1" } : {}),
      ...env,
    },
  });
  const calls = existsSync(callLog)
    ? readFileSync(callLog, "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line))
    : [];
  return { status: res.status, stdout: res.stdout, stderr: res.stderr, calls, baselineText: readFileSync(baselinePath, "utf8"), expectedBaseline };
}

try {
  const baseline = { "sse_broadcast/dispatch/1": 100, "warm/x": 100 };
  const filterForDispatch = "^(?:sse_broadcast/dispatch/1|dispatch/1|1)$";

  // 噪声自愈：首轮 +50% 的项复测回落 → 只复测它一个、取最优 110、过门、基线只读。
  const healed = runGate({ baseline, script: { "sse_broadcast/dispatch/1": [150, 110], "warm/x": [100] } });
  assert.equal(healed.status, 0, `须过门：${healed.stderr}${healed.stdout.slice(-600)}`);
  assert.deepEqual(healed.calls.map((call) => call.filter), [null, filterForDispatch], "首轮无过滤器，复测带锚定过滤器");
  assert.deepEqual(healed.calls[1].ran, ["sse_broadcast/dispatch/1"], "复测只能跑回退项——未回退的项不得被重跑");
  assert.ok(healed.stdout.includes("隔离复测第 1/2 轮"), healed.stdout.slice(-800));
  assert.ok(healed.stdout.includes("1 轮隔离复测后全部回落"), healed.stdout.slice(-400));
  assert.equal(healed.baselineText, healed.expectedBaseline, "基线文件必须逐字节不变（不是 --update）");
  console.log("✓ 端到端·噪声自愈：只复测回退项、取最优过门、基线只读");

  // 真回退：各轮同向偏高，取最优也消不掉 → 跑满 2 轮后红。
  const real = runGate({ baseline, script: { "sse_broadcast/dispatch/1": [150, 149, 148], "warm/x": [100] } });
  assert.equal(real.status, 1, `真回退须红：${real.stdout.slice(-800)}`);
  assert.equal(real.calls.length, 3, "首轮 + 两轮复测");
  assert.ok(real.stderr.includes("复测后仍超阈值"), `${real.stderr}${real.stdout.slice(-800)}`);
  assert.equal(real.baselineText, real.expectedBaseline);
  console.log("✓ 端到端·真回退：跑满 2 轮仍红并列出各轮样本");

  // 零回退：不进复测环。
  const clean = runGate({ baseline, script: { "sse_broadcast/dispatch/1": [100], "warm/x": [100] } });
  assert.equal(clean.status, 0);
  assert.equal(clean.calls.length, 1, "无回退不得复测");
  assert.ok(!clean.stdout.includes("隔离复测"));
  console.log("✓ 端到端·零回退：不进复测环");

  // 复测关闭：首轮超阈直接红。
  const off = runGate({ baseline, script: { "sse_broadcast/dispatch/1": [150], "warm/x": [100] }, env: { BENCH_GATE_REMEASURE_ROUNDS: "0" } });
  assert.equal(off.status, 1);
  assert.equal(off.calls.length, 1);
  console.log("✓ 端到端·关闭复测：首轮超阈直接红");

  // 过滤器漂移（criterion 未重写 estimates.json）：正向确认拦截，判 2 而非拿旧样本冒充复测。
  const miss = runGate({ baseline, script: { "sse_broadcast/dispatch/1": [150], "warm/x": [100] }, miss: true });
  assert.equal(miss.status, 2, `过滤器未命中须判 2：${miss.stdout.slice(-600)}`);
  assert.ok(miss.stderr.includes("复测过滤器未命中"), miss.stderr);
  console.log("✓ 端到端·过滤器未命中：正向确认拦截并判 2");

  // 负载闸改「有界等待 + 照跑」：阈值设成必超（非 Windows 恒有非零 loadavg）。
  const overLoad = ["--max-load", "0.0000001"];
  const quiet = { "sse_broadcast/dispatch/1": [100], "warm/x": [100] };
  const waitedOut = runGate({ baseline, script: quiet, args: overLoad, env: { BENCH_GATE_LOAD_WAIT_MS: "50" } });
  assert.equal(waitedOut.status, 0, waitedOut.stderr + waitedOut.stdout.slice(-400));
  assert.equal(waitedOut.calls.length, 1, "负载仍高也要照跑——不得把「何时重跑」甩给人");
  assert.ok(waitedOut.stderr.includes("等待期满负载仍偏高"), waitedOut.stderr);
  assert.ok(waitedOut.stdout.includes("起跑负载"), "结论里须标注起跑负载偏高");
  console.log("✓ 端到端·负载超阈：有界等待后期满照跑并标注");

  const refused = runGate({ baseline, script: quiet, args: [...overLoad, "--strict-load"], env: { BENCH_GATE_LOAD_WAIT_MS: "50" } });
  assert.equal(refused.status, 3, `--strict-load 须恢复旧语义拒跑：${refused.stderr}`);
  assert.equal(refused.calls.length, 0, "拒跑时不得起 bench");
  console.log("✓ 端到端·--strict-load：恢复旧语义超阈即拒跑（退出码 3）");

  const skipped = runGate({ baseline, script: quiet, args: [...overLoad, "--ignore-load"], env: { BENCH_GATE_LOAD_WAIT_MS: "50" } });
  assert.equal(skipped.status, 0, skipped.stderr);
  assert.ok(!skipped.stderr.includes("负载"), `--ignore-load 不检查负载：${skipped.stderr}`);
  console.log("✓ 端到端·--ignore-load：跳过负载检查");

  // ── 基线覆盖面（同号终验时钓出的盲区）──
  const dispatch = "sse_broadcast/dispatch/1";

  // 基线形状非法（1800 号事故形状：bench 键落在顶层）→ 判 2，且不起 bench（先修基线）。
  const malformed = JSON.stringify({ collectedAt: "2026-12-08T01:40:00.000Z", host: "test", benches: { [dispatch]: 100 }, "annotation/annotation_locate_view_30x50k": 414 }, null, 2);
  const badShape = runGate({ baseline: { [dispatch]: 100 }, script: { [dispatch]: [100] }, baselineText: malformed });
  assert.equal(badShape.status, 2, `基线形状非法须判 2：${badShape.stdout.slice(-400)}`);
  assert.equal(badShape.calls.length, 0, "形状非法不得起 bench");
  assert.ok(badShape.stderr.includes("基线文件形状非法"), badShape.stderr);
  assert.ok(badShape.stderr.includes("顶层混入基准键「annotation/annotation_locate_view_30x50k」"), badShape.stderr);
  console.log("✓ 端到端·基线形状非法：点名错位键并判 2，不起 bench");

  // --list 同样先验形状。
  const badList = runGate({ baseline: { [dispatch]: 100 }, script: {}, args: ["--list"], baselineText: malformed });
  assert.equal(badList.status, 2, badList.stderr + badList.stdout);
  console.log("✓ 端到端·--list：基线形状非法同样判 2");

  // 未登记基线：不参与回退检测 = 盲区 → 判 2 并给出可直接登记的实测纳秒值；基线只读。
  const unregistered = runGate({ baseline: { [dispatch]: 100 }, script: { [dispatch]: [100], "warm/x": [123.45] } });
  assert.equal(unregistered.status, 2, `未登记的 bench 须判 2 而不是提示放行：${unregistered.stdout.slice(-400)}`);
  assert.ok(unregistered.stderr.includes("基线与实测集合不一致"), unregistered.stderr);
  assert.ok(unregistered.stderr.includes("+ warm/x：实测均值 123.45 纳秒"), `须给出可直接登记的实测值：${unregistered.stderr}`);
  assert.equal(unregistered.baselineText, unregistered.expectedBaseline, "判 2 也不得改写基线");
  console.log("✓ 端到端·未登记基线：判 2 并给出实测纳秒值，基线只读");

  // 基线含本轮没测到的 bench（已删 / 改名）→ 判 2。
  const gone = runGate({ baseline: { [dispatch]: 100, "gone/y": 100 }, script: { [dispatch]: [100] } });
  assert.equal(gone.status, 2, `基线里本轮没测到的 bench 须判 2：${gone.stdout.slice(-400)}`);
  assert.ok(gone.stderr.includes("- gone/y"), gone.stderr);
  console.log("✓ 端到端·基线含已删 bench：判 2");

  // 回退与覆盖面问题并存：两边都报，退出码取回退的 1。
  const both = runGate({ baseline: { [dispatch]: 100 }, script: { [dispatch]: [150], "warm/x": [100] }, env: { BENCH_GATE_REMEASURE_ROUNDS: "0" } });
  assert.equal(both.status, 1, `有回退时退出码取 1：${both.stderr}`);
  assert.ok(both.stderr.includes("复测后仍超阈值"), both.stderr);
  assert.ok(both.stderr.includes("基线与实测集合不一致"), "回退不得掩盖覆盖面问题");
  console.log("✓ 端到端·回退与覆盖面并存：两边都报，退出码取回退的 1");
} finally {
  rmSync(scratch, { recursive: true, force: true });
}

console.log("[bench-gate.test] 17/17 通过");
