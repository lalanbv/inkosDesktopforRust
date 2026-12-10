#!/usr/bin/env node
// npm 依赖漏洞审计（467 号；454 号备案脚本化）。
//
// 对 pnpm-lock.yaml 跑 `pnpm audit --json`（npmjs registry——npmmirror 无
// audit 端点，必须显式指定）。语义对齐 scripts/audit-rust.mjs：
// - **白名单放行**：已定性接受风险的 dev 工具链告警只汇总不拦截
//   （每条须注来源循环号与理由；无补丁线的 modulo 3.x 最新即为终态）；
// - **新告警拦截**：白名单之外的任何 advisory 非零退出——新漏洞不应静默绿灯。
//
//   node scripts/audit-npm.mjs            # 全量扫描 + 必红自检
//   node scripts/audit-npm.mjs --json     # 附带输出原始 advisory 摘要
//   node scripts/audit-npm.mjs --self-check-only  # 只跑必红自检（毫秒级）
//
// 前置：pnpm（同仓库包管理器）。
//
// 848 号形状卫兵（846 号 audit:rust 恒绿事故同型，活体实证）：端点瞬态错误
// 响应是顶层 `{"error": ...}` 的对象（无 advisories 键），旧代码
// `Object.values(parsed.advisories ?? {})` 把它静默当 0 advisory → 假绿。
// 现：JSON 里无 `advisories` 键=端点故障/改形/限流，未知≠绿灯，exit 3 并
// 原样回显响应头；metadata.vulnerabilities 汇总与 advisory 计数矛盾（0 vs
// 非空）同样 exit 3。另加必红自检：内联夹具走与真审计同一条
// classifyAdvisories 路径（未白名单告警→红；错误形状→红；全白名单→绿），
// 任一不符判定检测器退化、本次全部绿灯结论作废。
//
// 854 号定性面收窄：白名单从「整模块放行」改为「按 GHSA id 钉定」——模块级匹配会把
// 同模块**未来新增的任意 advisory**（哪怕 critical）静默当作已接受风险放行，放行面
// 大于定性面（846/848 恒绿族同型）。活体实证：@vitest/mocker 的 GHSA-qxg6-89mg-rqv8
//（2026-10 新发，dev-server mock 注册代码注入）从未被定性，仅因模块名顺带放行。现
// 每条白名单钉定其定性过的 GHSA id 集合，未钉定 id 一律拦截（自检加第 4 夹具锁该路径）。

import { runBounded } from "./gate-runner.mjs";

const REGISTRY = "https://registry.npmjs.org/";

/**
 * 已接受风险白名单：module → { ids, reason, since }。
 * 维护规则：新增条目必须给出**定性过的 GHSA id 集合**与理由、来源循环号；移除条目
 * 即恢复拦截。854 号起按 id 钉定——同模块出现未钉定 id 的新 advisory 一律拦截，
 * 须人工定性后把新 id 加入 ids（reason 里同步补理由）。
 */
// 501 号：白名单清零——esbuild（vite 7.3.6）、brace-expansion/postcss-selector-
// parser（override 直达补丁线）、fast-xml-parser/provider-utils（override 出清，
// 同 major 补丁线）、vitest/@vitest/mocker（482 号 vitest 5）全部修复。
// 维护规则不变：新增条目必须给出定性理由与来源；移除条目即恢复拦截。
// 688 号：上游 2.0 合并带来依赖树整体换代（约 185 条 → override 直达补丁线
// 消化至 5 条；30 键 override 见根 package.json pnpm.overrides），剩余为
// 跨 major 决策/无补丁线/低危渲染面，逐条定性如下：
const ACCEPTED = new Map([
  // 858 号：vitest/@vitest/mocker 两钉定摘除（688 号立「随上游跳线」、854 号收窄至
  // id 钉定）——本轮改判：dev-only 依赖的 package.json 一行差异对上游合并成本可忽略
  // （与 core/studio/cli 发布版本号解耦），而三条 advisory 的持续再定性负担是真实负债。
  // 活体=vitest ^3.0.0→^5.1.0 跨两 major（vite 6.4.5 满足 v5 peer ^6.4.0，msw 2.12.13
  // 满足 mocker peer；三包套件 998+725+81 全绿零测试代码改动），GHSA-5xrq-8626-4rwp /
  // GHSA-82fw-gwwq-j7x9 / GHSA-qxg6-89mg-rqv8 随补丁线（4.1.11+/4.1.12，5.x 全含）出清。
  // 白名单条目移除即恢复拦截：同模块再现任何新 id 一律红。
  // 858 号：braces 钉定摘除（688 号立）——GHSA-vfj7-8cjw-p6xm 已不在 pnpm audit
  // 报告面（857 号实报 10 条即无 braces；树内 3.0.3=latest，公告面上游侧更新后
  // 不再命中）。移除条目即恢复拦截：若公告面再现须重新定性再加回。
  // katex GHSA-238p-pmpm-9mq7（low）：补丁线 >=0.18.2 为跨 major（streamdown 依赖
  // katex 0.16 线）；fork 阅读器渲染自有内容，原型污染需恶意 LaTeX 输入。
  // streamdown 升级 katex 线时移除本条即恢复拦截。
  // 824 号：streamdown 2.7.1 已移除自身 katex 依赖——0.16 线现由 @streamdown/math
  // 的 katex ^0.16.27 契约拉入（math 插件渲染面），条目维持、理由更新。
  ["katex", { ids: ["GHSA-238p-pmpm-9mq7"], reason: "low；补丁线 0.18.2 跨 major（@streamdown/math 钉 katex ^0.16.27，streamdown 2.7 已移除自身 katex）；渲染面需恶意输入方可触发", since: "688" }],
  // 700 号：esbuild GHSA-g7r4-m6w7-qqqr（low，Windows dev server 任意读）——
  // 补丁线 >=0.28.1 但 vite 6.4.1 与 esbuild 0.25 配对；esbuild@<0.28 override
  // 强提 0.28 会破坏 vite:esbuild-transpile（studio client build 活体实证）。
  // 升级随 vite bump（vite 7 线自带新 esbuild），到时移除本条即恢复拦截。
  ["esbuild", { ids: ["GHSA-g7r4-m6w7-qqqr"], reason: "low；补丁线 >=0.28.1 与 vite 6.4.1 的 0.25 配对冲突（override 强提破坏 vite 构建，700 号活体实证）；dev server 面", since: "700" }],
  // 758 号：deepmerge GHSA-gcqx-w48m-w2h4（low，mergeObject 原型污染）——
  // patched <0.0.0（advisory 明示无修复版，4.3.1 即最新终态，501 号 braces
  // 同型先例）。消费面=streamdown→rehype-sanitize→hast-util-sanitize 渲染链
  // （Markdown 安全过滤配置合并，均为静态配置非用户可控源），跟进上游发版
  // 后移除本条即恢复拦截。
  ["deepmerge", { ids: ["GHSA-gcqx-w48m-w2h4"], reason: "low；无补丁线（patched <0.0.0，4.3.1 即最新终态）；streamdown→rehype-sanitize 渲染链静态配置合并面", since: "758" }],
  // 758 号：zod GHSA-mrhx-c7xc-m3w5（high，超大受限集合校验内存耗尽 DoS）——
  // 补丁线 4.6.6（3.x 无补丁线），树内 3.25.76 是 @modelcontextprotocol/sdk /
  // @anthropic-ai/sdk / zod-to-json-schema 的 peer 契约（688 号 vitest 同型：
  // 跨 major 升级须随上游 SDK 动作）。暴露面定性=单机桌面应用，zod 校验输入
  // 来自本地 LLM provider 与用户内容，无远程攻击者可控入口；上游 MCP SDK 升
  // zod 4 契约时移除本条即恢复拦截。
  ["zod", { ids: ["GHSA-mrhx-c7xc-m3w5"], reason: "high；补丁线 4.6.6 跨 major（3.x 无补丁线），MCP/Anthropic SDK peer 契约待随上游升级；单机桌面无远程攻击面", since: "758" }],
  // 759 号：@hono/node-server GHSA-rmxm-3fg6-px4f（moderate，serveStatic 路径
  // 二次解码致静态前缀中间件绕过；非目录穿越）——漏洞区间 >=1.19.10 <2.1.3，
  // 1.x 线 latest-1（1.19.17，即当前唯一解析线）仍在区间内，补丁仅存在于
  // 2.1.3+（跨 major 须随上游 2.x 动作，688 号 vitest / 758 号 zod 同型）。
  // 暴露面定性=fork 调用图零命中：studio server.ts 仅消费 serve（grep 实证
  // serveStatic 全仓零引用），静态服务为自实现路由；公告仅影响挂中间件的
  // serveStatic 使用方。上游升 2.x 时移除本条即恢复拦截。
  ["@hono/node-server", { ids: ["GHSA-rmxm-3fg6-px4f"], reason: "moderate；补丁线 2.1.3 跨 major（1.x 终态 1.19.17 仍在漏洞区间），须随上游升级；fork 零调用面（仅 serve，serveStatic 零引用）", since: "759" }],
  // 784 号：minimatch GHSA-g3hv-75wg-m249（moderate，globparts 放大 DoS）——
  // 漏洞区间 <11.0.1，补丁线 11.0.1 跨 major；仓内两条依赖链均锁旧 major
  //（epub-gen-memory→ejs→jake→filelist 锁 ^5；shadcn→ts-morph→@ts-morph/common
  // 锁 ^10），override 强提 11 破坏传递契约。暴露面定性=运行时零执行：
  // jake/filelist 是 ejs 的构建工具链依赖（引擎只调 ejs render，jake CLI
  // 任务从不执行）；ts-morph 链=shadcn 纯 dev CLI。且 DoS 需攻击者可控
  // glob 模式入参，单机引擎无该输入面。
  // 1752 号：同链新增 GHSA-c859-jr93-m5j4（moderate，minimatch.escape() 输出
  // 与字面不完全匹配；漏洞区间 >=7.4.0 <=11.0.7，补丁线 >=11.0.8 跨 major），
  // 锁内仅 @ts-morph/common@0.27.0 引入 minimatch@10.2.6（纯 dev CLI 链），
  // 全仓源码零引用 minimatch 及 escape()，运行时零执行。ejs/ts-morph 升级到
  // minimatch 11.0.8+ 时移除本条即恢复拦截。
  ["minimatch", { ids: ["GHSA-g3hv-75wg-m249", "GHSA-c859-jr93-m5j4"], reason: "moderate；补丁线 11.0.1/11.0.8 均跨 major（filelist 锁 ^5、@ts-morph/common 锁 ^10，override 强提破坏传递契约）；运行时零执行（jake/filelist 为 ejs 构建工具链，引擎仅 ejs render；ts-morph 纯 dev，全仓零调 minimatch.escape()）且无攻击者可控 glob 入参面", since: "784/1752" }],
  // 1489 号：picomatch GHSA-fc5q-39xc-vjpf（CVE-2026-112366，high，单分支重复
  // extglob 致 ReDoS）——漏洞区间 <=4.0.7 全线且 patched: None（无补丁线，
  // 4.0.7 即最新终态，758 deepmerge 同型）。引入链 vite→fdir/tinyglobby→
  // picomatch 与 shadcn→dotenvx→fdir 等全为 devDependencies 构建工具链；
  // 暴露面定性=ReDoS 须攻击者可控 glob 模式入参，构建工具的 glob 输入为本仓
  // 自家源码文件名/配置，无不可信输入面；运行时（桌面应用/引擎）零执行。
  // 上游发布补丁线（4.0.8+）随 vite/fdir/tinyglobby bump 出清时移除本条。
  ["picomatch", { ids: ["GHSA-fc5q-39xc-vjpf"], reason: "high；无补丁线（patched None，4.0.7 即终态）；dev 构建链（vite/fdir/tinyglobby/shadcn）且 glob 输入为自家源码面，运行时零执行", since: "1489" }],
  // 1762 号（上游 2.0 合并）：@stablelib/ed25519 GHSA-x3ff-w252-2g7j（moderate，
  // Ed25519 签名 malleability——缺 S<L 检查可对同一消息构造多有效签名，非密钥
  // 泄露/伪造）——stablelib 库冻结无补丁线（1.0.3 即终态，758 deepmerge 同型）。
  // 引入链=earendil pi-ai 1.6.0→@anthropic-ai/sdk→@stablelib/ed25519（SDK 内部
  // identity 校验）；暴露面=单机桌面无远程攻击者可控的单签名假设入口。
  // anthropic SDK 换库时移除本条即恢复拦截。
  ["@stablelib/ed25519", { ids: ["GHSA-x3ff-w252-2g7j"], reason: "moderate；无补丁线（stablelib 冻结，1.0.3 即终态）；earendil pi-ai→@anthropic-ai/sdk 传递链，签名 malleability 非密钥泄露且单机桌面无该假设攻击面", since: "1762" }],
  // 备案（1831 让位改号轮）：css-what 三条 moderate（GHSA-2xp8-p559-r942 /
  // GHSA-9j36-46c5-8qff / GHSA-4x64-245j-54h4，选择器解析可用性族）曾在白名单
  // 登记定性——并行会话 1830 号（62cdd170）以 override 直达补丁线（css-select@<7
  // 升 7.0.0→css-what 8.1.0）先行出清，白名单死条目随之摘除；条目移除即恢复拦截。
]);

const args = process.argv.slice(2);
const verbose = args.includes("--json");
if (args.includes("--self-check-only")) {
  runSelfCheck();
  process.exit(0);
}

/** 形状卫兵：无 `advisories` 键 / null = 端点故障、改形或限流——未知≠绿灯（848 号）。 */
function auditShapeFailure(parsed) {
  if (!parsed || typeof parsed !== "object") return "响应不是对象";
  if (!("advisories" in parsed) || parsed.advisories == null) {
    return `响应无 advisories 键（端点故障/改形/限流）${parsed.error ? `，error=${JSON.stringify(parsed.error).slice(0, 120)}` : ""}`;
  }
  // metadata 汇总与 advisory 计数矛盾（npm v1 形状都有 metadata）。
  const vulns = parsed.metadata?.vulnerabilities;
  if (vulns && typeof vulns === "object") {
    const total = ["info", "low", "moderate", "high", "critical"]
      .reduce((sum, k) => sum + (Number(vulns[k]) || 0), 0);
    const count = Object.keys(parsed.advisories).length;
    if (total > 0 && count === 0) return `metadata 汇总 ${total} 条 findings 但 advisories 为空——形状矛盾`;
    if (total === 0 && count > 0) return `advisories 有 ${count} 条但 metadata 汇总为 0——形状矛盾`;
  }
  return null;
}

/** advisory 的 GHSA id（pnpm v1 顶层 `github_advisory_id`；缺失时从 url 兜底提取）。 */
function advisoryGhsaId(advisory) {
  if (typeof advisory.github_advisory_id === "string" && advisory.github_advisory_id) {
    return advisory.github_advisory_id;
  }
  const fromUrl = typeof advisory.url === "string" ? advisory.url.match(/GHSA-[a-z0-9-]+/i) : null;
  return fromUrl?.[0] ?? "?";
}

/** 分类（真审计与自检共用的唯一路径）：白名单放行 vs 拦截。854 号起按 id 钉定——
 * 已白名单模块出现未钉定 id 的新 advisory 同样拦截（定性面 ≠ 模块名面）。 */
function classifyAdvisories(parsed) {
  const accepted = [];
  const unaccepted = [];
  for (const a of Object.values(parsed.advisories)) {
    const name = a.module_name ?? "?";
    const severity = a.severity ?? "?";
    const id = advisoryGhsaId(a);
    const entry = ACCEPTED.get(name);
    if (entry && entry.ids.includes(id)) {
      accepted.push(`  = ${name} [${severity}] ${entry.reason}（${entry.since} 接受）`);
    } else if (entry) {
      unaccepted.push(`  ✗ ${name} [${severity}] 已白名单模块的新 advisory（${id}），需重新定性后加入 ids ${a.title ?? ""} ${a.url ?? ""}`.trim());
    } else {
      unaccepted.push(`  ✗ ${name} [${severity}] ${a.title ?? ""} ${a.url ?? ""}`.trim());
    }
  }
  return { accepted, unaccepted };
}

// 1822 号：pnpm audit 经 gate-runner.mjs 有界运行（registry 经代理不可达 / 握手悬挂
// 时旧的无超时 execFileSync 会把 gate:ts 整条挂死）——10 分钟预算，中止即「未知≠绿灯」。
const AUDIT_TIMEOUT_MS = 10 * 60_000;
const auditRun = await runBounded("pnpm-audit", "pnpm", ["audit", "--json", `--registry=${REGISTRY}`], {
  splitStreams: true,
  timeoutMs: AUDIT_TIMEOUT_MS,
});
const auditStdout = auditRun.stdout ?? "";
// pnpm audit 发现漏洞时以非零码退出，stdout 仍是 JSON——按 JSON 形状判可用性，不按退出码。
if (auditRun.aborted || auditRun.spawnError || (auditRun.status !== 0 && !auditStdout.trim().startsWith("{"))) {
  console.error(`[audit-npm] pnpm audit 执行失败（registry 不可达？${auditRun.aborted ? `中止原因 ${auditRun.abortReason}` : ""}）`);
  console.error(auditRun.spawnError ?? auditRun.stderr?.slice(-4000) ?? "");
  process.exit(3);
}
const raw = auditStdout;

let parsed;
try {
  parsed = JSON.parse(raw);
} catch {
  console.error("[audit-npm] audit 输出非 JSON");
  process.exit(3);
}

const shapeFailure = auditShapeFailure(parsed);
if (shapeFailure) {
  // 848 号：端点瞬态错误对象（顶层 {"error": ...}）此前被 `?? {}` 吞成
  // 「✓ 0 advisory」假绿——未知≠绿灯，exit 3 响亮并回显响应头供定性。
  console.error(`[audit-npm] ✗ 形状卫兵：${shapeFailure}`);
  console.error(`[audit-npm] 响应头 240 字节：${raw.slice(0, 240)}`);
  console.error("[audit-npm] （多为端点瞬态故障——稍后重跑一次；持续失败则查 pnpm/registry 版本变化）");
  process.exit(3);
}

const advisories = Object.values(parsed.advisories);
if (advisories.length === 0) {
  console.log("[audit-npm] ✓ 0 advisory");
  runSelfCheck();
  process.exit(0);
}

const { accepted, unaccepted } = classifyAdvisories(parsed);

if (verbose) {
  for (const line of [...accepted, ...unaccepted]) console.log(line);
}

console.log(`[audit-npm] advisory 合计 ${advisories.length}：白名单放行 ${accepted.length}，拦截 ${unaccepted.length}`);
if (unaccepted.length > 0) {
  console.error("[audit-npm] ✗ 新增未白名单告警：\n" + unaccepted.join("\n"));
  runSelfCheck();
  process.exit(1);
}
console.log("[audit-npm] ✓ 全部为已接受风险（dev 工具链），通过");
runSelfCheck();

// ── 必红自检（848 号）：三枚内联夹具走与真审计同一条 auditShapeFailure/classifyAdvisories
// 路径，毫秒级离线。任一不符=检测器退化，本次所有绿灯结论作废（码 1）。
function runSelfCheck() {
  const cases = [
    {
      name: "未白名单告警→红",
      parsed: {
        advisories: { 1: { module_name: "left-pad", severity: "high", title: "t", url: "u" } },
        metadata: { vulnerabilities: { info: 0, low: 0, moderate: 0, high: 1, critical: 0 } },
      },
      ok: (r) => r.unaccepted.length === 1 && r.accepted.length === 0,
    },
    {
      name: "错误形状（无 advisories 键）→红",
      parsed: { error: { code: "ENOTFOUND" } },
      ok: (r) => r.shapeFailure !== null,
    },
    {
      name: "全白名单（id 钉定）→绿",
      parsed: {
        advisories: { 1: { module_name: "katex", github_advisory_id: "GHSA-238p-pmpm-9mq7", severity: "low", title: "t", url: "u" } },
        metadata: { vulnerabilities: { info: 0, low: 1, moderate: 0, high: 0, critical: 0 } },
      },
      ok: (r) => r.unaccepted.length === 0 && r.accepted.length === 1,
    },
    {
      name: "已白名单模块未钉定新 id→红（854）",
      parsed: {
        advisories: { 1: { module_name: "zod", github_advisory_id: "GHSA-0000-0000-854new", severity: "critical", title: "t", url: "u" } },
        metadata: { vulnerabilities: { info: 0, low: 0, moderate: 0, high: 0, critical: 1 } },
      },
      ok: (r) => r.unaccepted.length === 1 && r.accepted.length === 0,
    },
  ];
  console.log("[audit-npm] == 必红自检（4 夹具） ==");
  let failed = false;
  for (const c of cases) {
    const shapeFailure = auditShapeFailure(c.parsed);
    const result = {
      shapeFailure,
      ...(shapeFailure ? {} : classifyAdvisories(c.parsed)),
    };
    if (c.ok(result)) {
      console.log(`[audit-npm]   ✓ ${c.name}`);
    } else {
      console.error(`[audit-npm]   ✗ ${c.name}——检测器退化，本次绿灯结论作废`);
      failed = true;
    }
  }
  if (failed) process.exit(1);
}
