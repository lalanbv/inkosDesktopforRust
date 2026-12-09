#!/usr/bin/env node
// 177 号 W-D4：bench 常态化本地门禁。
//
// 跑 engine-rs 热路径基准（criterion），与入库基线 scripts/bench-baseline.json
// 对比，任一 bench 均值超阈值（默认 +30%）即非零退出。
//
//   node scripts/bench-gate.mjs              # 跑 bench + 对比门禁
//   node scripts/bench-gate.mjs --update     # 跑 bench + 刷新基线（优化落地后显式执行）
//   node scripts/bench-gate.mjs --threshold 1.5
//   node scripts/bench-gate.mjs --list       # 只看基线不跑 bench
//
// 负载前置检查（257 号遗留 #2）：criterion 采样对 CPU 竞争极敏感——实测
// load≈4.6/18 核（约 0.23/核）时满跑门禁即出现 +190%~+520% 的假回退，且每轮
// 漂移的基准各不相同。1 分钟 loadavg 占核数比 > maxLoad（默认 0.20）时先等负载
// 回落（最多 BENCH_GATE_LOAD_WAIT_MS，默认 2 分钟）；期满仍高则照跑——负载噪声由
// 隔离复测自愈（见下 1822 号 ②）。旧语义「超阈即拒跑（退出码 3）」用 --strict-load
// 恢复；--ignore-load 跳过检查。Windows 无 loadavg（恒 [0,0,0]）自动通过。阈值可
// `--max-load 0.3` 或 env BENCH_GATE_MAX_LOAD 调整。
//
// 基线是机器相关的（同机对比才有意义）——换机后请 --update 重建。
// criterion 采样默认较慢（数分钟）；接受它，门禁的意义就在可信均值。
//
// 1822 号（卡死修复 + 噪声自愈）：
//   ① cargo bench 经 gate-runner.mjs 有界运行（60 分钟预算 + 零输出看门狗；此前是零
//      超时的 execFileSync——cargo 锁等待 / rustc 或 criterion 僵死即无限等）。
//   ② 噪声自愈：负载噪声只会让测量**变慢**（+30%~+150%，且每轮漂移的基准各不相同
//      ——1819/1820/1821 三轮实证：上一轮 +152% 的 sse 下一轮回到基线，换成另两项
//      +32%/+37%），真回退则各轮同向偏高。故超阈值项自动**隔离复测**（只跑回退项，
//      最多 BENCH_GATE_REMEASURE_ROUNDS 轮，默认 2），取各轮最优值判定；复测后仍超
//      阈值 = 真回退或持续负载，红报列出各轮样本。基线文件全程只读——这不是
//      --update 洗基线。由此不再需要「等静默窗口的后台循环」（那种循环一挂数小时，
//      正是 bench「卡死」的真身）。
//   ③ 覆盖面不变量（1822 号终验时钓出）：实测集合 == 基线集合，双向对不上即判 2——
//      1800 号手工登记把键写到了 benches 外面，该基准带着「未在基线」提示跑了 22 轮
//      没参与对比。新增 bench 必须登记（红报给出实测纳秒值与逐字键名），删 / 改名
//      必须同步移除旧键；基线文件形状（顶层键 / 值类型）同样是硬校验。

import { existsSync, readdirSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import os from "node:os";
import { describeAbort, HANG_EXIT_CODE, runBounded } from "./gate-runner.mjs";

const scriptDir = dirname(fileURLToPath(import.meta.url));
const repoRoot = join(scriptDir, "..");
const engineDir = join(repoRoot, "engine-rs");
// 测试注入面（bench-gate.test.mjs 用假 cargo 端到端跑主流程）：三个 BENCH_GATE_* 注入
// 环境变量生产不设，缺省即真实路径 / 真实间隔。
const criterionDir = process.env.BENCH_GATE_CRITERION_DIR ?? join(engineDir, "target", "criterion");
const baselinePath = process.env.BENCH_GATE_BASELINE_PATH ?? join(scriptDir, "bench-baseline.json");

// 全量：冷编译（bench profile 优化构建可达十余分钟）+ criterion 采样约 8 分钟。
const BENCH_TIMEOUT_MS = 60 * 60_000;
// 复测：只跑回退项（每项约 10s）。
const REMEASURE_TIMEOUT_MS = 15 * 60_000;
const REMEASURE_SETTLE_MS = Number(process.env.BENCH_GATE_REMEASURE_SETTLE_MS ?? 3_000);
// 负载超阈时的有界等待：默认 2 分钟（1 分钟 loadavg 的回落量级），每 10s 复查。
const LOAD_POLL_MS = 10_000;
const DEFAULT_REMEASURE_ROUNDS = 2;
const MAX_REMEASURE_ROUNDS = 5;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const escapeRegExp = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * criterion 位置过滤器的构造：criterion 0.8 把过滤器对「不含组名的 id」做正则匹配
 * （benchmark_group.rs `filter_matches(id.id())`），而磁盘目录名是「组/函数/参数」——
 * 故对每个 id 取各层后缀并集并整体锚定：^(?:a/b/c|b/c|c)$，既覆盖 id 形态又不前缀误伤
 * （"…/dispatch/1" 不得把 "…/dispatch/10" 也拖进来）。
 */
export function buildBenchFilter(ids) {
  const variants = new Set();
  for (const id of ids) {
    const parts = id.split("/");
    for (let start = 0; start < parts.length; start += 1) variants.add(parts.slice(start).join("/"));
  }
  return `^(?:${[...variants].map(escapeRegExp).join("|")})$`;
}

/** 对比门禁的纯判定：rows（在基线内的全部）/ regressions（超阈值）/ additions（基线外）。 */
export function regressionsOf(baselineBenches, current, threshold) {
  const rows = [];
  const regressions = [];
  const additions = [];
  for (const id of Object.keys(current).sort()) {
    if (!(id in baselineBenches)) {
      additions.push(id);
      continue;
    }
    const base = baselineBenches[id];
    const now = current[id];
    const ratio = now / base;
    rows.push({ id, base, now, ratio });
    if (ratio > threshold) regressions.push({ id, base, now, ratio });
  }
  return { rows, regressions, additions };
}

/** 判定值：各轮样本的最优（负载噪声只会让测量变慢；真回退各轮同向偏高，取最优也消不掉）。 */
export const pickBest = (samples) => Math.min(...samples);

/** 复测轮数：env BENCH_GATE_REMEASURE_ROUNDS（0 关闭，上限 MAX_REMEASURE_ROUNDS）。 */
export function remeasureRounds(env = process.env) {
  const raw = env.BENCH_GATE_REMEASURE_ROUNDS;
  if (raw === undefined || raw.trim() === "") return DEFAULT_REMEASURE_ROUNDS;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 0) {
    throw new Error(`BENCH_GATE_REMEASURE_ROUNDS=${raw} 无效（须为 0–${MAX_REMEASURE_ROUNDS} 的整数）`);
  }
  return Math.min(value, MAX_REMEASURE_ROUNDS);
}

/** 基线文件只允许的顶层键——bench 键必须嵌在 benches 里。 */
const BASELINE_TOP_KEYS = ["collectedAt", "host", "benches"];

/**
 * 基线文件形状守卫：顶层混入 bench 键 / 缺 benches / 值不是有限正数都报出来。
 * 1800 号手工登记把 `annotation/annotation_locate_view_30x50k` 写到了顶层（JSON 合法、
 * 门禁不报错），该基准因此 22 轮没参与对比——解析型门禁须正向确认，不能缺失即绿。
 */
export function validateBaseline(baseline) {
  if (!baseline || typeof baseline !== "object" || Array.isArray(baseline)) return ["基线不是 JSON 对象"];
  const problems = [];
  for (const key of Object.keys(baseline)) {
    if (!BASELINE_TOP_KEYS.includes(key)) problems.push(`顶层混入基准键「${key}」——bench 键必须嵌在 benches 里`);
  }
  const { benches } = baseline;
  if (!benches || typeof benches !== "object" || Array.isArray(benches)) {
    problems.push("缺 benches 对象");
    return problems;
  }
  for (const [id, ns] of Object.entries(benches)) {
    if (typeof ns !== "number" || !Number.isFinite(ns) || ns <= 0) {
      problems.push(`「${id}」的基线值不是有限正数（纳秒）：${JSON.stringify(ns)}`);
    }
  }
  return problems;
}

// criterion 目录名 = bench id 的路径形态（group/function[/value]）；
// estimates.json 只存在于叶子的 new/ 上一级。
function discoverBenchIds() {
  const ids = [];
  const walk = (dir, prefix) => {
    let entries;
    try {
      entries = readdirSync(dir);
    } catch {
      return;
    }
    for (const entry of entries) {
      if (entry === "report" || entry.startsWith(".")) continue;
      const full = join(dir, entry);
      const id = prefix ? `${prefix}/${entry}` : entry;
      if (existsSync(join(full, "new", "estimates.json"))) {
        ids.push(id);
      } else {
        walk(full, id);
      }
    }
  };
  walk(criterionDir, "");
  return ids.sort();
}

const estimatesPath = (benchId) => join(criterionDir, ...benchId.split("/"), "new", "estimates.json");

function readMeanNs(benchId) {
  const raw = JSON.parse(readFileSync(estimatesPath(benchId), "utf-8"));
  return raw.mean.point_estimate;
}

function fmtNs(ns) {
  if (ns >= 1e6) return `${(ns / 1e6).toFixed(2)} ms`;
  if (ns >= 1e3) return `${(ns / 1e3).toFixed(2)} µs`;
  return `${ns.toFixed(2)} ns`;
}

async function main() {
  const args = process.argv.slice(2);
  const doUpdate = args.includes("--update");
  const listOnly = args.includes("--list");
  const thresholdIdx = args.indexOf("--threshold");
  const threshold = thresholdIdx >= 0 ? Number(args[thresholdIdx + 1]) : 1.3;
  // `--` 之后的参数透传 cargo bench（如 `-- --quick`、
  // `-- --warm-up-time 1 --measurement-time 1`——快速自检用，基线请全量跑）。
  const dashIdx = args.indexOf("--");
  const benchPassThrough = dashIdx >= 0 ? args.slice(dashIdx + 1) : [];

  if (!Number.isFinite(threshold) || threshold <= 1) {
    console.error(`无效阈值：${args[thresholdIdx + 1]}（须 > 1）`);
    return 2;
  }

  // 负载前置检查（257 号遗留 #2）：满载下 criterion 均值不可信，拒绝比污染基线好。
  const ignoreLoad = args.includes("--ignore-load");
  const maxLoadIdx = args.indexOf("--max-load");
  const maxLoad = maxLoadIdx >= 0
    ? Number(args[maxLoadIdx + 1])
    : Number(process.env.BENCH_GATE_MAX_LOAD ?? 0.2);
  if (!Number.isFinite(maxLoad) || maxLoad <= 0) {
    console.error(`无效负载阈值：${maxLoadIdx >= 0 ? args[maxLoadIdx + 1] : process.env.BENCH_GATE_MAX_LOAD}（须 > 0）`);
    return 2;
  }
  const rounds = remeasureRounds();

  // 负载前置检查（257 号遗留 #2）→ 1822 号改为「有界等待 + 照跑」：旧形态是超阈即拒跑
  // （退出码 3），把「什么时候重跑」甩给人——那正是「等静默窗口」后台循环（一挂数小时）
  // 的起点。criterion 采样对 CPU 竞争极敏感不假，但回退项现在有隔离复测兜底：负载
  // 偏高只影响单轮样本，取各轮最优即消。故超阈时最多等 BENCH_GATE_LOAD_WAIT_MS（默认
  // 2 分钟）让 1 分钟均值回落，仍高则照跑并在结论里标注；确要「超阈即拒跑」的旧语义
  // 用 --strict-load。
  const strictLoad = args.includes("--strict-load");
  const loadWaitMs = Number(process.env.BENCH_GATE_LOAD_WAIT_MS ?? 120_000);
  if (!Number.isFinite(loadWaitMs) || loadWaitMs < 0) {
    console.error(`无效负载等待时长：${process.env.BENCH_GATE_LOAD_WAIT_MS}（须为 ≥ 0 的毫秒数）`);
    return 2;
  }
  const loadState = () => {
    const [load1] = os.loadavg();
    const cores = os.cpus().length || 1;
    return { load1, cores, ratio: load1 / cores };
  };
  const describeLoad = (state) => `1 分钟 loadavg ${state.load1.toFixed(2)} / ${state.cores} 核 = ${(state.ratio * 100).toFixed(0)}%/核`;
  /** 返回起跑时的负载（null = 未检查）；false = --strict-load 拒跑。 */
  const awaitLoadWindow = async () => {
    if (ignoreLoad) return null;
    let state = loadState();
    if (state.ratio <= maxLoad) return state;
    console.error(`⚠ 机器负载偏高：${describeLoad(state)}，超过阈值 ${(maxLoad * 100).toFixed(0)}%/核——最多等 ${Math.round(loadWaitMs / 1000)}s 让其回落。`);
    const deadline = Date.now() + loadWaitMs;
    // 轮询间隔随等待时长缩放（测试注入 50ms 等待时不至于被 10s 轮询拖慢）。
    const pollMs = Math.min(LOAD_POLL_MS, Math.max(50, Math.ceil(loadWaitMs / 12)));
    while (Date.now() < deadline) {
      await sleep(pollMs);
      state = loadState();
      if (state.ratio <= maxLoad) {
        console.error(`  负载已回落：${describeLoad(state)}，开跑。`);
        return state;
      }
    }
    if (strictLoad) {
      console.error(`✗ --strict-load：${describeLoad(state)} 仍超阈值，拒跑（criterion 采样对 CPU 竞争极敏感，257 号实测漂移 +190%~+520%）。`);
      return false;
    }
    console.error(`  等待期满负载仍偏高（${describeLoad(state)}）——照跑：负载噪声由隔离复测自愈，复测后仍超阈值才是真回退或持续负载。`);
    return state;
  };

  const baseline = existsSync(baselinePath)
    ? JSON.parse(readFileSync(baselinePath, "utf-8"))
    : null;
  // --update 会整份重写基线，旧文件的形状无所谓；其余路径先验形状再谈对比。
  if (baseline && !doUpdate) {
    const problems = validateBaseline(baseline);
    if (problems.length > 0) {
      console.error(`✗ 基线文件形状非法（${baselinePath}）：\n${problems.map((problem) => `    ${problem}`).join("\n")}`);
      console.error("    形状非法的 bench 不参与回退检测 = 盲区；修好基线后重跑。");
      return 2;
    }
  }

  if (listOnly) {
    if (!baseline) {
      console.log("（无基线文件——先跑一次门禁自动采集）");
      return 0;
    }
    console.log(`基线采集于 ${baseline.collectedAt}（${baseline.host}）`);
    for (const [id, ns] of Object.entries(baseline.benches)) {
      console.log(`  ${id.padEnd(46)} ${fmtNs(ns)}`);
    }
    return 0;
  }

  const loadAtStart = await awaitLoadWindow();
  if (loadAtStart === false) return 3;
  const startedOverThreshold = loadAtStart !== null && loadAtStart.ratio > maxLoad;

  const runBench = async (label, filter, timeoutMs) => {
    const shown = `cargo bench --bench hot_paths${filter ? ` -- '${filter}'` : ""}`;
    console.log(`\n跑 bench：${shown}（engine-rs，criterion 采样需数分钟）…`);
    const run = await runBounded(label, "cargo", ["bench", "--bench", "hot_paths", "--", ...(filter ? [filter] : []), ...benchPassThrough], {
      cwd: engineDir,
      echo: true,
      timeoutMs,
      // 测量型步骤：不做周期后代快照（省开销），仅同组回收。
      trackDescendants: false,
    });
    if (run.aborted) {
      console.error(`✗ bench ${describeAbort(run.abortReason)}（${run.abortReason}），按 ${HANG_EXIT_CODE} 退出`);
      return false;
    }
    if (run.status !== 0) throw new Error(`cargo bench 退出码 ${run.status ?? "null"}${run.spawnError ? `（${run.spawnError}）` : ""}`);
    return true;
  };

  if (!(await runBench("cargo-bench", null, BENCH_TIMEOUT_MS))) return HANG_EXIT_CODE;

  const benchIds = discoverBenchIds();
  if (!benchIds.length) {
    console.error("未发现任何 criterion 结果（target/criterion 为空）");
    return 2;
  }

  // 各轮样本：measured[id] = [首轮, 复测 1, …]；判定值取各轮最优（负载噪声只增不减）。
  const measured = {};
  const sample = (ids) => {
    for (const id of ids) (measured[id] ??= []).push(readMeanNs(id));
  };
  sample(benchIds);
  let current = Object.fromEntries(benchIds.map((id) => [id, pickBest(measured[id])]));

  if (!baseline || doUpdate) {
    writeFileSync(
      baselinePath,
      `${JSON.stringify(
        {
          collectedAt: new Date().toISOString(),
          host: `${os.platform()}/${os.arch()}`,
          benches: current,
        },
        null,
        2,
      )}\n`,
    );
    console.log(`\n${doUpdate ? "基线已刷新" : "首次基线已写入"}：${baselinePath}`);
    for (const [id, ns] of Object.entries(current)) {
      console.log(`  ${id.padEnd(46)} ${fmtNs(ns)}`);
    }
    return 0;
  }

  // 对比门禁 + 噪声自愈：超阈值项隔离复测，取各轮最优。
  let { regressions } = regressionsOf(baseline.benches, current, threshold);
  let round = 0;
  const filterMisses = [];
  while (regressions.length > 0 && round < rounds) {
    round += 1;
    console.log(`\n⚠ ${regressions.length} 个 bench 超阈值——隔离复测第 ${round}/${rounds} 轮（只跑回退项，取各轮最优）：`);
    for (const { id, base, now, ratio } of regressions) {
      console.log(`    ${id.padEnd(46)} ${fmtNs(base)} → ${fmtNs(now)}（+${((ratio - 1) * 100).toFixed(1)}%）`);
    }
    await sleep(REMEASURE_SETTLE_MS);
    const ids = regressions.map(({ id }) => id);
    const before = Object.fromEntries(ids.map((id) => [id, statSync(estimatesPath(id)).mtimeMs]));
    if (!(await runBench(`cargo-bench-remeasure-${round}`, buildBenchFilter(ids), REMEASURE_TIMEOUT_MS))) return HANG_EXIT_CODE;
    // 正向确认：estimates.json 必须被本轮重写——过滤器未命中时读回的是上一轮旧值。
    for (const id of ids) {
      if (statSync(estimatesPath(id)).mtimeMs <= before[id]) filterMisses.push(`${id}（第 ${round} 轮）`);
    }
    sample(ids);
    for (const id of ids) current[id] = pickBest(measured[id]);
    ({ regressions } = regressionsOf(baseline.benches, current, threshold));
  }

  const { rows, additions } = regressionsOf(baseline.benches, current, threshold);
  // 覆盖面不变量：实测集合 == 基线集合（双向）。两边对不上的 bench 不参与回退检测——旧形态
  // 对「未在基线」只提示不红，1800 号登记错位的基准带着提示跑了 22 轮没人被拦。
  const removed = Object.keys(baseline.benches).filter((id) => !benchIds.includes(id));
  const coverageBroken = additions.length > 0 || removed.length > 0;

  console.log(`\n基线采集于 ${baseline.collectedAt}（${baseline.host}），阈值 +${Math.round((threshold - 1) * 100)}%`);
  for (const { id, base, now, ratio } of rows) {
    const pct = ((ratio - 1) * 100).toFixed(1);
    const mark = ratio > threshold ? " ✗" : ratio < 1 ? `（${pct}%）` : `（+${pct}%）`;
    const samples = measured[id];
    const shown = samples.length > 1
      ? `[${samples.map(fmtNs).join(", ")}] 取最优 ${fmtNs(now)}`
      : fmtNs(now);
    console.log(`  ${id.padEnd(46)} ${fmtNs(base)} → ${shown}  ${mark}`);
  }
  for (const id of additions) console.log(`  + 未登记基线：${id.padEnd(40)} 实测 ${fmtNs(current[id])}`);
  for (const id of removed) console.log(`  - 本轮没测到：${id}`);

  if (filterMisses.length > 0) {
    console.error(`\n✗ 复测过滤器未命中（criterion 未重写这些项的 estimates.json，判定值仍是首轮样本）：\n${filterMisses.map((m) => `    ${m}`).join("\n")}`);
    console.error("    criterion id 形态或过滤语义漂移——修 buildBenchFilter 后重跑，本轮复测结论不可信。");
    return 2;
  }

  const loadNote = startedOverThreshold
    ? `（起跑负载 ${describeLoad(loadAtStart)} 高于阈值 ${(maxLoad * 100).toFixed(0)}%/核）`
    : "";
  if (coverageBroken) {
    console.error(`\n✗ 基线与实测集合不一致（${additions.length} 个未登记 / ${removed.length} 个本轮没测到）：`);
    for (const id of additions) {
      console.error(`    + ${id}：实测均值 ${current[id].toFixed(2)} 纳秒——登记进 scripts/bench-baseline.json 的 benches（键名逐字照抄）后重跑`);
    }
    for (const id of removed) console.error(`    - ${id}：bench 已删或改名——从 benches 移除`);
  }
  if (regressions.length) {
    console.error(`\n✗ ${regressions.length} 个 bench 复测后仍超阈值（真回退，或负载持续偏高使各轮同向偏高）${loadNote}：`);
    for (const { id, base, now, ratio } of regressions) {
      console.error(`    ${id}: ${fmtNs(base)} → ${fmtNs(now)}（+${((ratio - 1) * 100).toFixed(1)}%） 各轮 ${measured[id].map(fmtNs).join(", ")}`);
    }
    console.error(`  当前 1 分钟 loadavg ${os.loadavg()[0].toFixed(2)}；确属优化后请 node scripts/bench-gate.mjs --update 刷新基线。`);
    return 1;
  }
  // 回退优先报（退出码 1）；无回退但覆盖面不全 = 配置问题，判 2 而不是带着盲区放行。
  if (coverageBroken) return 2;
  if (round > 0) {
    console.log(`\n✓ bench 门禁通过（${rows.length} 条全部与基线对比，${round} 轮隔离复测后全部回落阈值内——首轮超限项为负载噪声${loadNote}）`);
    return 0;
  }
  console.log(`\n✓ bench 门禁通过（${rows.length} 条全部与基线对比${loadNote}）`);
  return 0;
}

// 直接运行 vs 被 bench-gate.test.mjs import（纯函数面）——两侧 realpath 化（1745 号同族，
// 与 ensure-rust-bin.mjs invokedDirectly 同形）。
function invokedDirectly() {
  if (!process.argv[1]) return false;
  try {
    return pathToFileURL(realpathSync(process.argv[1])).href === import.meta.url;
  } catch {
    return false;
  }
}

if (invokedDirectly()) {
  main()
    .then((code) => process.exit(code))
    .catch((error) => {
      console.error(error instanceof Error ? error.message : String(error));
      process.exit(2);
    });
}
