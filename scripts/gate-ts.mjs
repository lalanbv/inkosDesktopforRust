#!/usr/bin/env node
// TS 侧统一门禁入口（509 号）：一条命令跑完全部非 Rust 门禁并汇总。
//   node scripts/gate-ts.mjs [--fast]     # --fast 跳过 build 与活体套件
// 步骤（任一失败即标红，最终退出码非零；587 号 build 前置为第一步）：
//   1. pnpm -r build              发布产物链（core/cli tsc + studio vite7+server）
//   2. pnpm -r typecheck          三包双 tsconfig 类型检查（消费新鲜 dist）
//   3. pnpm -r test               core+studio+cli 全量测试
//   4. node scripts/audit-npm.mjs npm 依赖审计（白名单语义）
//   5. node scripts/audit-semantic-patterns.mjs 语义/模板模式审计（白名单语义）
//     （1666 号入常驻：848/850/1590 建的检测器此前不在任何门禁里——R48a/1641
//     新增的章节结构事务触发一条 finding，一直红到 1670 无人见。静态 ~1s 零
//     依赖，--fast 亦跑）
//   6. node scripts/ensure-rust-bin.mjs       rust 活体腿二进制新鲜度闸
//     （643 号：活体步骤消费磁盘既有 debug 二进制而 cargo test 不编译 bin
//     目标——先 cargo build 增量核验/重建，拒绝以陈旧产物出具活体证据）
//   7. node scripts/node-fallback-smoke.mjs   双引擎一致性（mock+fixture+端点）
//   8. node scripts/engine-contract-diff.mjs  GET/写入/DELETE 契约差分
//   9. node scripts/export-epub-smoke.mjs     EPUB 导出结构冒烟
//  10. node scripts/work-domain-alternation.mjs work 域双引擎交替读写互证
//     （914 号入常驻：884 M1b 验收器械此前仅手动轮跑；works 域零 LLM/mock
//     依赖、磁盘事务形态稳定性历史良好——「器械不留门禁=护栏半闭环」，
//     与 913 docs 逻辑同型）
//  11. node scripts/check-routes.mjs 路由注册 vs handler 机械对照（915 号
//     入常驻：411/412 号孤儿端点两例实证的检测器，静态 0.07s 零依赖——
//     「已实现 axum handler 但 mod.rs 未挂路由」的注册完整性哨）
// Rust 门禁（clippy:gate / audit:rust / cargo test / duel / bench）不受本脚本
// 管理——Xcode 许可阻断期间亦不影响本脚本可用性。
//
// 1822 号：全部步骤经 gate-runner.mjs 有界运行（此前是零超时的 spawnSync 管道捕获
// ——任一步内的测试 / 网络 / 锁等待无界即整条门禁无限等，且测试拉起的孙进程握着管道
// 时步骤早已跑完也不返回）。现在：每步 45 分钟预算 + 零输出看门狗 + 子进程退出即
// 返回 + 整树回收；挂死即止（后续步骤在脏机器上无意义）并以 124 退出。子进程输出
// 落盘到 tmpdir()/inkos-gate-logs/<时间戳>-gate-ts-*/，步骤超 60s 每 60s 打一次心跳；
// INKOS_GATE_VERBOSE=1 实时转写步骤输出。

import { describeAbort, HANG_EXIT_CODE, runBounded } from "./gate-runner.mjs";

const args = process.argv.slice(2);
const fast = args.includes("--fast");
const verbose = process.env.INKOS_GATE_VERBOSE === "1";
const repoRoot = process.cwd();

const steps = [
  // 587 号：build 前置——studio/cli 的 typecheck 消费 core **dist**（package
  // main 指向发布产物），陈旧 dist 会产生「源码已对但类型红」的瞬态假红
  // （572/581 两次实测坑）。产物链先行后，typecheck/test/活体套件全部消费
  // 新鲜 dist。--fast 仍跳过 build（快速信号折衷，dist 陈旧风险备案）。
  ["build", ["pnpm", ["-r", "build"]]],
  ["typecheck", ["pnpm", ["-r", "typecheck"]]],
  ["test", ["pnpm", ["-r", "test"]]],
  ["audit:npm", ["node", ["scripts/audit-npm.mjs"]]],
  // 1666 号：语义/模板模式审计入常驻（检测器不在门禁里=红了几十轮没人看）。
  ["audit:semantic-patterns", ["node", ["scripts/audit-semantic-patterns.mjs"]]],
  // R120 批一（1791 号）：pi 运行时防回退守卫——弃用包名单（@mariozechner/pi-*，
  // registry 弃用终版 0.73.1）+ pi 家族多链检测（锁文件 importers/packages/
  // snapshots 三段 + 各 package.json 六段；基线值级锚定双向红，--update 唯一
  // 收缩通道；必红夹具自检走同一解析路径）。688 号合并把 548 号迁移铺回、
  // 旧作用域 41 文件并存七周无守卫的检测器。静态 ~0.2s 零依赖，--fast 亦跑。
  ["audit:deprecated-deps", ["node", ["scripts/audit-deprecated-deps.mjs"]]],
  // R81（1727 号）：模型卡外源化守卫——预设窗口值/收录面 vs OpenRouter 快照
  // （离线跑快照；基线只许收缩；改一个窗口值即红）。快照刷新=手动
  // `node scripts/model-catalog-diff.mjs --fetch`（外网），门禁不联网。
  ["model-catalog-diff", ["node", ["scripts/model-catalog-diff.mjs"]]],
  // R97（1739 号）：版本三处一致守卫（根 package.json 真源 vs 壳两处——
  // 施工图验收「门禁里新增一项版本三处一致」；0.1s 纯读）。--check 只校
  // 验不写盘，不一致 exit 1。
  ["check-versions", ["node", ["scripts/sync-versions.mjs", "--check"]]],
  // 1745 号：两个发版脚本的必红夹具自检入常驻（发版检查器自身也是检测器——
  // 1739 的 --self-test 不在任何门禁里，其清单键名/签名判据错了两轮无人见）。
  // 纯读+临时目录，--fast 亦跑。
  ["release-check:test", ["node", ["scripts/release-check.mjs", "--self-test"]]],
  ["sync-versions:test", ["node", ["scripts/sync-versions.test.mjs"]]],
  // R78 件三/1757 号：提交净化守卫自检入常驻（9 夹具必红；真扫描形态随
  // 暂存面变化自洽——净面绿、命中红，检测器退化自检先行作废）。
  ["commit-hygiene:test", ["node", ["scripts/commit-hygiene.mjs", "--self-check-only"]]],
  // R78 件二/1758 号：工作树供给脚本计划面测试入常驻（逐项软链清单形态/
  // workspace 折算/双 target/快照软链/verifySupply 假绿退化——四测纯函数面）。
  ["dev-worktree:test", ["node", ["scripts/dev-worktree.test.mjs"]]],
  // R78 件四/1759 号：第三方许可证清单聚合器测试入常驻（npm 聚合三形态/
  // 合成排序/新鲜度三态）。
  ["generate-licenses:test", ["node", ["scripts/generate-licenses.test.mjs"]]],
  // 1822 号：门禁有界运行器的必红自检入常驻（无限挂死 / 零输出静默 / 孙进程握管道 /
  // 逃逸会话 / 输出超限 / 外部信号——每类卡死一个真进程夹具，断言拦得住且收得回；
  // 运行器退化 = 全部门禁重新变回「可能无限等」，必须常驻可见）。
  ["gate-runner:test", ["node", ["scripts/gate-runner.test.mjs"]]],
  // 1822 号：bench 门禁复测判定纯函数自检入常驻（噪声自愈不洗基线的边界）。
  ["bench-gate:test", ["node", ["scripts/bench-gate.test.mjs"]]],
  // 1770 号：第三方许可证清单本体两锁 sha256 指纹校验入常驻（1761 已内容指纹化、
  // 纯文件读 ~0.1s 零外部依赖，--fast 亦跑；此前仅 release-check 调 --check，
  // 改锁忘刷清单在日常门禁无拦）。
  ["check-licenses", ["node", ["scripts/generate-licenses.mjs", "--check"]]],
  ...(fast
    ? []
    : [
        // 643 号：活体腿二进制新鲜度闸（详见 ensure-rust-bin.mjs 头注释）。
        ["rust-bin", ["node", ["scripts/ensure-rust-bin.mjs"]]],
        ["node-fallback-smoke", ["node", ["scripts/node-fallback-smoke.mjs"]]],
        ["engine-contract-diff", ["node", ["scripts/engine-contract-diff.mjs"]]],
        ["export-epub-smoke", ["node", ["scripts/export-epub-smoke.mjs"]]],
        // 914 号：work 域交替读写互证入常驻（884 验收器械→回归护栏）。
        ["work-alternation", ["node", ["scripts/work-domain-alternation.mjs"]]],
        // 915 号：路由注册完整性哨（孤儿端点检测器，411/412 实证器械入常驻）。
        ["check-routes", ["node", ["scripts/check-routes.mjs"]]],
        // R61 出口立案 (a)/1695 号：跨腿路由 parity 机械守卫（1693 全仓扫机制化
        // ——新不对称 exit 1，基线表含 1693 定性的惰性/单腿设计项）。
        ["route-parity", ["node", ["scripts/check-route-parity.mjs"]]],
        // R68（1708 号）：跨语言 schema 键面机械对拍——zod→JSON Schema vs
        // schemars+probe 生成面（golden/schema-parity/），迁移一致=1704 手工表
        // 逐格；serde 面新鲜度由 verify:engine-bindings 的 schema-export 腿咬。
        [
          "schema-parity",
          [
            "pnpm",
            [
              "--filter",
              "@actalk/inkos-core",
              "exec",
              "vitest",
              "run",
              "src/__tests__/schema-parity.test.ts",
            ],
          ],
        ],
      ]),
];

const results = [];
let failed = 0;
let abortedReason = null;
let abortedName = "";
let logDir = null;
for (const [name, [cmd, cmdArgs]] of steps) {
  const startedAt = Date.now();
  process.stdout.write(`▶ ${name} ... `);
  const res = await runBounded(name, cmd, cmdArgs, { cwd: repoRoot, splitStreams: true, echo: verbose });
  const seconds = ((Date.now() - startedAt) / 1000).toFixed(1);
  logDir = res.logDir;
  if (res.aborted) {
    // 红报（击杀前进程树 / 日志尾部 / 堆栈采样路径）由运行器打印。
    console.log(`✗ ${seconds}s（${res.abortReason}）`);
    results.push([name, false, seconds]);
    failed += 1;
    abortedReason = res.abortReason;
    abortedName = name;
    break;
  }
  if (res.status === 0) {
    console.log(`✓ ${seconds}s`);
    // 643 号：rust-bin 的重建/降级信息属于活体证据面（增量重建 or cargo 不可用
    // 降级），成功也要可见；其余步骤成功保持静默。
    if (name === "rust-bin" && res.stdout?.trim()) console.log(res.stdout.trimEnd().replace(/^/gm, "    "));
    results.push([name, true, seconds]);
  } else {
    failed += 1;
    console.log(`✗ ${seconds}s`);
    results.push([name, false, seconds]);
    if (res.spawnError) console.error(res.spawnError);
    if (res.stdout) console.log(res.stdout.slice(-1500));
    if (res.stderr) console.error(res.stderr.slice(-1500));
  }
}

console.log("\n──────── 门禁汇总 ────────");
for (const [name, ok, seconds] of results) {
  console.log(`${ok ? "✓" : "✗"} ${name} (${seconds}s)`);
}
if (logDir) console.log(`步骤日志：${logDir}`);
if (abortedReason !== null) {
  console.error(`[gate-ts] ✗ ${abortedName} 步子进程${describeAbort(abortedReason)}（${abortedReason}），后续步骤未跑，按 ${HANG_EXIT_CODE} 退出`);
  process.exit(HANG_EXIT_CODE);
}
if (failed > 0) {
  console.error(`[gate-ts] ✗ ${failed} 项失败`);
  process.exit(1);
}
console.log("[gate-ts] ✓ 全部门禁通过");
