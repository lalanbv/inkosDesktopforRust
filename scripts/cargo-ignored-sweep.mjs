#!/usr/bin/env node
// src-tauri 挂起用例（#[ignore]）本地实跑清偿（988 号）。
//
// M1a 教训：被 #[ignore] 的测试路径是零观测盲区（两枚潜伏缺陷全在被 ignore 的
// episode 测试上）。src-tauri 的挂起用例清一色「环境门控」——CI 无 keychain /
// pfctl / release 二进制跑不了，但本机 macOS 全部前置齐备。本脚本把「挂起面
// 定期实跑」从人肉拼命令变成一条命令，并带**清单地板卫兵**：实测集合必须与
// 登记清单精确相等——静默缩水到 0 用例（重命名/删除/过滤器写错）即非零退出，
// 防止清偿面烂成恒绿（847/848 纪律）。
//
//   pnpm cargo:ignored-sweep
//
// 覆盖面（988 号 lib+watcher 实跑清偿；989 号扩面桌面 e2e 三 scope）：
// - lib 单测 7 枚：pfctl bail（C5 回归）+ keychain 真实四枚（roundtrip/
//   delete-missing/stale-tolerant/concurrent）+ updater 双通道网络面（GitHub
//   release 探测 + node 二进制真实下载校验）。
// - tests/sync_watcher_io 3 枚：notify watcher 端到端（988 号已改探针自同步，
//   固定 sleep 注册竞态已清偿）。
// - tests/e2e_updater 1 枚：is_newer 版本比较（988 号勘误：旧 ignore 理由
//   「需网络」已过时，实为纯逻辑，0.00s 级）。
// - tests/supervisor_integration 1 枚：真实 inkos sidecar 拉起→SPA 可达→
//   kill_tree 端口释放（自动先跑 desktop-package-engine.sh 组装；需 :4567
//   空闲——桌面应用在跑会假红）。
// - tests/e2e_startup 2 枚（--release）：桌面应用启动冒烟×2——**会闪现应用
//   窗口各 ~5s**（超时击杀即预期）；release profile 陈旧时本 scope 触发增量
//   release 编译（首次数分钟）。
// - tests/e2e_secrets 9 枚（--test-threads=1）：真实 keychain 契约面（990 号
//   unique_service 修复后无 ACL 弹框；需桌面解锁会话——keychain 锁定/dark wake
//   时 securityd 调用会阻塞）。
//
// 豁免：无——src-tauri 全部 23 枚挂起用例已全量收编（988/989/990 三轮）。
//
// 纪律：**勿与其它 cargo test 并行跑**——同机双 cargo 实例会因 target 锁 +
// securityd/keychain 跨进程串行化造成分钟级停滞假象（988 号自身双跑实测）。
// 网络面两枚需外网可达；pfctl 枚需非 root macOS。全程约 60-80s（release
// 陈旧时另计编译）。
//
// **超时哨兵**（992 号，清偿 990 备案①已知边界）：每 scope 带按面定的预算
// （timeoutMs）。keychain 锁定（dark wake）/securityd 异常会让 e2e_secrets
// 阻塞无限期（898「无界等待」教训同族）——哨兵把无限挂死变成有限超时 + 红报
// + 孤儿清理指引。预算含编译余量：release scope 最宽（陈旧缓存时数分钟）。
// 1822 号（门禁卡死修复）：各 scope 与前置脚本改经 gate-runner.mjs 有界运行。旧形态
// 是 spawnSync 管道捕获 + SIGKILL 只达 cargo 直接子进程——测试二进制成孤儿后握着管道，
// 预算到点门禁也回不来（「有限超时」名不副实）。现在预算到点先取证（击杀前进程树 +
// 挂起堆栈采样）再整树回收（含逃逸会话的引擎 / sidecar），红报列出残留；前置脚本
// 同样带 20 分钟预算；外部信号（Ctrl-C / SIGTERM）先回收整树再退出。
// 历史边界（已清偿）：spawnSync 的 kill 只达 cargo 直接子进程，测试二进制可能成孤儿
// （903 族）——超时报文自带特征清理指引；下次 sweep 的 supervisor 端口预检
// 与 e2e_startup 独占启动也会暴露残留。跨轮孤儿自愈仍由脚本头尾的 recoverOrphans
// 承担（1435 号补）：Node 回退 sidecar 走 pkill 特征（路径+tmp 根参数），引擎
// 孤儿走 ps 扫描 PPID=1 过滤（本仓路径特征，用户拉起的引擎 PPID≠1 不误伤）；
// 无差别 pkill 引擎/桌面 app 仍不做——误伤用户进程面。

import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describeAbort, HANG_EXIT_CODE, runBounded } from "./gate-runner.mjs";

const scriptDir = dirname(fileURLToPath(import.meta.url));
const repoRoot = join(scriptDir, "..");
const tauriDir = join(repoRoot, "src-tauri");

if (!existsSync(join(tauriDir, "Cargo.toml"))) {
  console.error("✗ src-tauri: 无 Cargo.toml（目录结构变了？先更新本脚本）");
  process.exit(3);
}

// 登记清单：实测集合必须与之精确相等。src-tauri 挂起用例增删时**有意**更新此处
// （清单漂移正是本卫兵要抓的信号）。
const INVENTORY = [
  {
    scope: "--lib",
    // 网络两枚（GitHub API + node 下载）+ keychain 四枚 + 冷编译余量。
    // 1424 号：node 下载枚加三发退避（SHASUMS 官方源 TLS 握手波动带单发必
    // 抖），失败路径合法最坏 ≈ 首发超时 30s + 退避 6s + 慢网全量下载 ~190s ≈
    // 230s——300s 旧预算余量不足，放宽到 420s；真挂死仍远低于此（哨兵语义
    // 不弱化：预算到点照旧 SIGKILL 变红报）。
    timeoutMs: 420_000,
    tests: [
      "isolation::macos::tests::pf_guard_lock_bails_without_root",
      "secrets::store::tests::keyring_real_roundtrip_upsert_read_delete",
      "secrets::store::tests::keyring_real_delete_missing_is_noop",
      "secrets::store::tests::keyring_real_index_stale_entry_tolerated",
      "secrets::store::tests::keyring_real_concurrent_upsert_no_lost_keys",
      "updater::engine::tests::real_engine_channel_check",
      "engine::node::tests::real_bootstrap_downloads_and_verifies",
    ],
  },
  {
    scope: "--test sync_watcher_io",
    // 三枚 IO 测 ~6s + 冷编译余量
    timeoutMs: 180_000,
    tests: [
      "watcher_anti_loop_programmatic_write_does_not_writeback",
      "watcher_spa_write_writebacks_to_keychain",
      "watcher_shutdown_flag_exits_thread_cleanly",
    ],
  },
  {
    scope: "--test e2e_updater",
    // 纯逻辑一枚 0.00s 级（990 勘误），预算=编译余量
    timeoutMs: 120_000,
    tests: ["test_is_newer_version_check"],
  },
  {
    scope: "--test supervisor_integration",
    // 真实 sidecar 60s 探测上限 + 端口重试 5s + 组装余量
    timeoutMs: 240_000,
    tests: ["real_inkos_sidecar_serves_spa"],
    // 真实 sidecar 前置：src-tauri/engine 组装（幂等；TS dist 缺失时脚本内
    // 自行触发 pnpm build）。缺组装时用例自带「engine 未组装」panic。
    pre: [join(repoRoot, "scripts", "desktop-package-engine.sh")],
  },
  {
    scope: "--release --test e2e_startup",
    // 最宽预算：release profile 陈旧时触发数分钟级增量编译（989 号实测 10s 级
    // 是热缓存态；冷态另计）
    timeoutMs: 1_200_000,
    tests: ["test_startup_smoke", "test_startup_logs_version"],
  },
  {
    scope: "--test e2e_secrets",
    // 本哨兵主目标：9 枚 ~19s，但 keychain 锁定（dark wake）时 securityd
    // 阻塞无上限（990 备案①）——预算到点 SIGKILL，挂死变红报
    timeoutMs: 240_000,
    // --test-threads=1：keychain 操作串行（原文件头惯例），防 securityd 并发抖动
    extraTestArgs: ["--test-threads=1"],
    tests: [
      "test_keychain_upsert",
      "test_keychain_read_all",
      "test_keychain_delete",
      "test_keychain_read_empty",
      "test_keychain_overwrite",
      "test_secrets_full_cycle",
      "test_multiple_keys",
      "test_empty_value",
      "test_unicode_value",
    ],
  },
];

function cargoAvailable() {
  try {
    execFileSync("cargo", ["--version"], { stdio: "pipe", timeout: 15_000 });
    return true;
  } catch {
    return false;
  }
}

if (!cargoAvailable()) {
  console.error("✗ 未找到 cargo。请先安装 rustup（清偿面缺失不应静默绿灯）");
  process.exit(3);
}

// 903 号纪律：spawn 前清场——上一轮异常死亡留下的孤儿下一轮回收，不依赖信号
// 语义。1435 号实证缺口有两族：
// ①Node 回退 sidecar：e2e_startup 挂死被超时哨兵 SIGKILL 时，app 的 tsx
//   sidecar（src/api/index.ts <tmp 根>）整组孤儿化（PPID=1，tsx cli+loader 成
//   对），超时指引的 inkos-desktop/engine 特征盖不住，18 枚存活 12h。特征限定
//   本仓绝对路径 + tmp 根参数（/var/folders|/tmp 下 .tmp* 目录=Rust tempfile
//   TempDir 形态）——dev:server（相对路径无参）与用户真项目根运行不匹配。
// ②引擎孤儿：e2e_startup 按设计「超时击杀即预期」（assert_cmd SIGKILL app，
//   cleanup 不可达）——release 引擎每轮必孤儿化并占默认 4567，上一轮残留让
//   下一轮 supervisor_integration（要求 :4567 空闲）假红=自毒化循环（1435 双
//   轮复现实证）。特征=本仓引擎路径 + PPID=1（父已亡）；用户 shell/桌面应用
//   拉起的引擎 PPID≠1 不误伤——自动 pkill 做不了的 PPID 过滤用 ps 扫描补齐。
// 头尾双清：开头回收上一轮残留，结尾自收本轮新增，运行后零孤儿。
const tsOrphanPattern = `${repoRoot}/packages/studio/src/api/index\\.ts (/var/folders/|/tmp/)[^ ]*\\.tmp`;
const engineOrphanNeedle = "src-tauri/target/release/engine-rust/inkos-engine-server";

function recoverOrphans(label) {
  try {
    execFileSync("pkill", ["-f", tsOrphanPattern], { stdio: "ignore", timeout: 15_000 });
  } catch {
    /* 无匹配=正常（pkill 无匹配时非零退出） */
  }
  const engineOrphans = [];
  try {
    const out = execFileSync("ps", ["-axo", "pid=,ppid=,command="], { encoding: "utf8", timeout: 15_000 });
    for (const line of out.split("\n")) {
      const m = line.match(/^\s*(\d+)\s+(\d+)\s+(.*)$/);
      if (!m) continue;
      const [, pid, ppid, command] = m;
      if (ppid === "1" && command.includes(repoRoot) && command.includes(engineOrphanNeedle)) {
        engineOrphans.push(Number(pid));
      }
    }
  } catch {
    return; // ps 不可用=环境异常，降级跳过（残留由下一轮 supervisor_integration 端口预检 panic 指认——989 号实测形态）
  }
  for (const pid of engineOrphans) {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      /* 已亡=正常 */
    }
  }
  if (engineOrphans.length > 0) {
    console.log(`[${label}] 引擎孤儿回收 ${engineOrphans.length} 枚（PPID=1 + 本仓路径特征）：${engineOrphans.join(", ")}`);
  }
}

recoverOrphans("pre-clean");

let failed = false;
let abortedReason = null;
// 外部信号中止时实际停下的 scope（null = 未因信号提前停——预算中止的路径各 scope 照常跑完）。
let stoppedAtScope = null;
// 前置脚本（引擎组装，陈旧缓存时含构建）的预算：此前无界。
const PRE_TIMEOUT_MS = 20 * 60_000;

for (const inv of INVENTORY) {
  if (inv.pre) {
    const pre = await runBounded("pre", "bash", inv.pre, { cwd: repoRoot, echo: true, timeoutMs: PRE_TIMEOUT_MS });
    if (pre.aborted || pre.status !== 0) {
      console.error(
        `✗ [${inv.scope}] 前置脚本失败（exit ${pre.status ?? 1}${pre.aborted ? `，中止原因 ${pre.abortReason}` : ""}）：bash ${inv.pre.join(" ")}`,
      );
      if (pre.aborted) {
        abortedReason = pre.abortReason;
        if (pre.abortReason === "interrupted") stoppedAtScope = inv.scope;
        break;
      }
      failed = true;
      continue;
    }
  }
  console.log(`\n== cargo test ${inv.scope} -- --ignored ==`);
  // 统计落盘再解析——cargo 管道统计伪象两次实证（532/552 号），禁 |grep|awk。
  const logDir = mkdtempSync(join(tmpdir(), "cargo-ignored-sweep-"));
  const logFile = join(logDir, "output.log");
  const args = inv.scope.split(" ").concat(["--", "--ignored"], inv.extraTestArgs ?? []);
  const run = await runBounded(inv.scope, "cargo", ["test", ...args], {
    cwd: tauriDir,
    logDir,
    splitStreams: true,
    // 992 号超时哨兵：预算到点整树回收（无限挂死→有限超时+红报）
    timeoutMs: inv.timeoutMs,
  });

  // 超时分支先行：无完整 test result 可解析——keychain 锁定（dark wake）/securityd
  // 异常/编译器僵死都是此形状。红报（击杀前进程树 / 日志尾部 / 堆栈采样路径）由运行器
  // 打印；测试二进制与它拉起的引擎随树回收，残留会在红报里点名。
  if (run.aborted) {
    const output = `${run.stdout ?? ""}\n${run.stderr ?? ""}`;
    console.error(
      [
        `✗ [${inv.scope}] ${run.abortReason === "interrupted" ? "外部信号中止" : "超时哨兵触发"}（预算 ${inv.timeoutMs}ms；中止原因 ${run.abortReason}）：`,
        "  高概率根因 = keychain 锁定（dark wake）/securityd 异常（e2e_secrets、lib keyring 面）/编译僵死。",
        "  解锁屏幕确认 keychain 可达后重跑；若红报仍列残留，手工清理特征：",
        "    pkill -f inkos-desktop; pkill -f inkos-engine-server; pkill -f 'sync_watcher_io|e2e_secrets|inkos_desktop-'",
        `    pkill -f '${tsOrphanPattern}'  # Node 回退 sidecar 孤儿组（1435 号，spawn 前清场同款特征）`,
        output.slice(-800),
      ].join("\n"),
    );
    // 哨兵路径日志目录是空的（writeFileSync 在此分支之后），直接回收
    // （1436 号硬化：删失败不致命，红报已出，空目录残留无害）
    try {
      rmSync(logDir, { recursive: true, force: true });
    } catch {
      /* 目录删不掉不致命 */
    }
    failed = true;
    abortedReason = run.abortReason;
    // 各 scope 相互独立：挂死回收后照常跑下一个（旧语义）；外部信号中止则必须停——
    // 进程即将终止，再拉起的子进程会成孤儿。
    if (run.abortReason === "interrupted") {
      stoppedAtScope = inv.scope;
      break;
    }
    continue;
  }
  const output = `${run.stdout ?? ""}\n${run.stderr ?? ""}`;
  try {
    writeFileSync(logFile, output);
  } catch {
    // 落盘失败不阻断——解析走内存副本
  }

  const okTests = [...output.matchAll(/^test (\S+) \.\.\. ok$/gm)].map((m) => m[1]);
  const failedTests = [...output.matchAll(/^test (\S+) \.\.\. FAILED$/gm)].map((m) => m[1]);
  const expected = new Set(inv.tests);
  const actual = new Set(okTests);
  const missing = inv.tests.filter((t) => !actual.has(t));
  const extra = okTests.filter((t) => !expected.has(t));

  if (run.status !== 0 || failedTests.length > 0 || missing.length > 0 || extra.length > 0) {
    const lines = output.split("\n").filter((l) => /panicked|FAILED|^error|warning: unused/.test(l));
    console.error(lines.slice(0, 40).join("\n") || output.slice(-1500));
    if (failedTests.length > 0) {
      console.error(`✗ [${inv.scope}] 挂起用例实测红：${failedTests.join(", ")}（日志 ${logFile}）`);
    }
    if (missing.length > 0) {
      console.error(
        `✗ [${inv.scope}] 清单地板卫兵：${missing.length} 枚登记用例未观测到绿——被删/改名/过滤器失效都会走到这（日志 ${logFile}）`,
      );
    }
    if (extra.length > 0) {
      console.error(
        `✗ [${inv.scope}] 清单地板卫兵：观测到 ${extra.length} 枚未登记用例——新增挂起用例须有意更新 INVENTORY（日志 ${logFile}）`,
      );
    }
    if (run.status !== 0 && failedTests.length === 0 && missing.length === 0 && extra.length === 0) {
      console.error(`✗ [${inv.scope}] cargo 非零退出（exit ${run.status}；日志 ${logFile}）`);
    }
    failed = true;
    continue;
  }

  // 绿档不留盘（1435 号）：成功即删日志目录——988 号创建以来每轮残留一个
  // （实测 149 个/588K），红档路径不删，保留日志供事后取证。
  // 1436 号硬化：rmSync 的 force 只吞 ENOENT，EPERM/EACCES 等非 ENOENT throw
  // 在裸调用下会把全绿跑崩成伪红——失败退化为老行为（残留一目录）并如实入讯息。
  let logDirCleaned = true;
  try {
    rmSync(logDir, { recursive: true, force: true });
  } catch {
    logDirCleaned = false;
  }
  console.log(
    `✓ [${inv.scope}] ${okTests.length}/${inv.tests.length} 枚挂起用例全绿，清单精确匹配${
      logDirCleaned ? "（绿档日志已清盘）" : `（绿档日志清理失败，保留 ${logDir}）`
    }`,
  );
}

recoverOrphans("post-clean");

if (abortedReason !== null) {
  // 1823 号：措辞与事实对齐——scope 挂死（非信号）时各 scope 相互独立、后续照常跑完
  // （旧语义），只有外部信号中止才真正停在当前 scope；一概称「后续 scope 未跑」会把
  // 实际已跑完的 scope 说成没跑。
  const stoppedHere = stoppedAtScope !== null;
  console.error(
    `✗ 子进程${describeAbort(abortedReason)}（${abortedReason}）${
      stoppedHere ? `，停在 ${stoppedAtScope}、后续 scope 未跑` : "，其余 scope 已照常跑完（各 scope 相互独立）"
    }，按 ${HANG_EXIT_CODE} 退出`,
  );
}
process.exit(abortedReason !== null ? HANG_EXIT_CODE : failed ? 1 : 0);
