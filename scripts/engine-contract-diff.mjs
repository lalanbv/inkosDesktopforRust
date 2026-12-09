#!/usr/bin/env node
// 双引擎 GET 契约活体差分（487 号）：
//   node scripts/engine-contract-diff.mjs [--rust-port <n>] [--node-port <n>] [--mock-port <n>]
//   node scripts/engine-contract-diff.mjs --probe "<path1,path2,...>"   # 候选端点探测（684 号）
//
// 端口未指定时自动取空闲端口（1741 号；live-ports.mjs）——固定缺省值
// （8901/8902/1234）在两会话并发跑活体腿时会撞端口：后起一方的 mock 绑不上
// 却探活到先起一方的 mock 照常推进，先跑完一方收尸后本进程 fetch failed。
//
// 同时起 Rust 引擎与 TS 回退端（各自独立临时根 + 同一 mock LLM），各跑一遍
// fixture 保证数据形态一致，然后对一组稳定 GET 端点做**归一化深比对**：
//   - 递归剪除易变键（时间戳/耗时/计数等内部实现差异）
//   - 键集合与剩余值必须逐字节一致
// 输出 DIVERGE 清单；退出码非零 = 存在契约漂移。供双引擎改动后回归。

import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync, mkdirSync, openSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
// 643 号：rust 活体腿二进制新鲜度闸（与 gate:ts rust-bin 步骤同源实现）。
import { ensureRustBinFreshOrExit } from "./ensure-rust-bin.mjs";
// 1822 号：夹具播种经门禁有界运行器（此前无超时的 execFileSync——夹具挂死即差分器无限等）。
import { runChecked } from "./gate-runner.mjs";
// 1741 号：端口未指定时自动取空闲端口（并发活体腿不撞端口）。
import { resolvePort } from "./live-ports.mjs";

// 515 号：本地引擎挂起时快速失败——统一 20s 超时（SSE 长连接除外）。
const fetchT = (input, init = {}) => fetch(input, { ...init, signal: AbortSignal.timeout(20_000) });


const scriptDir = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(scriptDir, "..");
const studioDir = join(repoRoot, "packages", "studio");
const rustBinary = process.env.INKOS_SMOKE_RUST_BIN
  ?? join(repoRoot, "engine-rs", "target", "debug", "inkos-engine-server");

const args = process.argv.slice(2);
const argOf = (name, fallback) => {
  const i = args.indexOf(name);
  return i >= 0 && args[i + 1] ? args[i + 1] : fallback;
};
const rustPort = await resolvePort(argOf("--rust-port"));
const nodePort = await resolvePort(argOf("--node-port"));
const mockPort = await resolvePort(argOf("--mock-port"));
const keep = args.includes("--keep");
// 810 号：分歧响应体预览长度可调（默认 300 保持日志形态）——字段级分叉常落在 300 字之外
// （803/804/810 三轮都靠 --keep 现场或二次脚本才看到分叉字段），取证时设
// INKOS_DIFF_BODY_PREVIEW=4000 一次看全。
const BODY_PREVIEW = Math.max(60, Number(process.env.INKOS_DIFF_BODY_PREVIEW ?? "300") || 300);
// 684 号：探测模式一等公民化——488/634 的「新增端点先活体探测双端 200 再入列」
// 原为临时手搓，现固化为 --probe "<path1,path2,...>"。起齐 mock+双引擎+fixture
// 后对候选 GET 逐个报状态码对与响应形状，不比对不计数；$BOOK=书名编码、
// $SESSION=双端各自会话清单首项 id。
const probePaths = argOf("--probe", null);
const PROBE_PATHS = probePaths
  ? probePaths.split(",").map((s) => s.trim()).filter(Boolean)
  : null;

/** 探测模式完成后的早退哨兵：finally 清理必须照常执行，故不能 process.exit。 */
class ProbeEarlyExit extends Error {}

// 643 号：差分器的存在意义就是双引擎对照——先过活体腿新鲜度闸（默认 debug
// 路径 cargo build 核验/重建；env 外部产物 517 形态仅核在，新鲜度调用方自管）。
// 二进制缺失时快速失败并给可行动指引（旧形态 spawn 失败后要等 30s 启动超时才崩）。
await ensureRustBinFreshOrExit(repoRoot);
if (!existsSync(rustBinary)) {
  console.error(`[diff] ✗ Rust 二进制缺失（${rustBinary}）——先在 engine-rs 下 cargo build，或设 INKOS_SMOKE_RUST_BIN 指定外部产物`);
  process.exit(1);
}

const children = [];
const startChild = (cmd, cmdArgs, opts, logPath) => {
  const out = openSync(logPath, "a");
  const child = spawn(cmd, cmdArgs, { ...opts, stdio: ["ignore", out, out], detached: true });
  children.push(child);
  return child;
};
const waitUntil = async (fn, timeoutMs, label) => {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      if (await fn()) return true;
    } catch { /* not ready */ }
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error(`等待超时：${label}`);
};
const apiFor = (base, root) => async (path, init) => {
  const res = await fetchT(base + path, init);
  const text = await res.text();
  // 根路径归一化：doctor 等端点会回显各自的临时根绝对路径。
  const normalized = root ? text.split(root).join("%ROOT%") : text;
  let body = null;
  try { body = JSON.parse(normalized); } catch { body = null; }
  return { status: res.status, body, text: normalized, contentType: res.headers.get("content-type") ?? "" };
};

// 685 号：动态占位解析（id 含创建时刻时间戳等非确定成分的端点）。
// $TRANSLATION=对**各腿引擎**分别 POST /translations/create（纯文件加工无
// LLM 依赖）取返回 projectId——双腿 id 天然不同，占位按引擎解析；创建失败
// （缺夹具源文件等）返回 null，调用方降级报告。$SESSION=各腿会话清单首项 id。
/** $TRANSLATION 解析出的双腿各自翻译项目 id（%TID% 归一化用）。 */
const resolvedTranslationIds = new Map();
const resolveDynamicPath = async (port, raw) => {
  let p = raw.replaceAll("$BOOK", BOOK);
  if (p.includes("$TRANSLATION")) {
    const res = await fetchT(`http://127.0.0.1:${port}/api/v1/translations/create`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ filePath: "translations-src.md", sourceLanguage: "zh", targetLanguage: "en", title: "镜花手记" }),
    }).catch(() => null);
    const body = res ? await res.json().catch(() => null) : null;
    const id = body?.projectId ?? null;
    if (!id) return null;
    resolvedTranslationIds.set(port, String(id));
    p = p.replaceAll("$TRANSLATION", encodeURIComponent(String(id)));
  }
  if (p.includes("$SESSION")) {
    const res = await fetchT(`http://127.0.0.1:${port}/api/v1/sessions`);
    const body = await res.json().catch(() => null);
    const first = body?.sessions?.[0]?.id ?? body?.[0]?.id ?? null;
    if (!first) return null;
    p = p.replaceAll("$SESSION", encodeURIComponent(String(first)));
  }
  return p;
};

/** 递归剪除易变键并做键排序规范化（保证两侧同构可比）。 */
const VOLATILE = new Set([
  "ts", "createdAt", "updatedAt", "timestamp", "durationMs", "elapsedMs",
  "lastAdvanced", "lastAdvancedChapter", "recordedAt", "registeredAt",
  "lastAppliedChapter", "chapterNumber", "nextChapter", "savedChapters",
  "total", "kept", "tookOverCount", "failureCount",
  // 684 号：interaction/session 惰性建会话，sessionId=创建时刻毫秒戳——
  // 双腿各自起引擎天然不同（run-6 活体捕获 1ms 之差假分叉）。
  "sessionId",
  // 964 号：写法档案指纹分析时刻（双腿各自落盘时刻天然不同）。
  "analyzedAt",
]);
const prune = (node) => {
  if (Array.isArray(node)) return node.map(prune);
  if (node && typeof node === "object") {
    const out = {};
    for (const key of Object.keys(node).sort()) {
      if (VOLATILE.has(key)) continue;
      out[key] = prune(node[key]);
    }
    return out;
  }
  return node;
};

/** 按路径模式剪除豁免子树（"*" 匹配任意单段；完整模式命中即整体剪除）。 */
const pruneWaivedPaths = (node, patterns) => {
  if (!patterns.length) return node;
  const walk = (value, seg) => {
    if (Array.isArray(value)) return value.map((item, i) => walk(item, [...seg, String(i)]));
    if (value && typeof value === "object") {
      const out = {};
      for (const key of Object.keys(value).sort()) {
        if (patterns.some((pattern) => pattern.length === seg.length + 1
          && (pattern[seg.length] === "*" || pattern[seg.length] === key))) {
          continue;
        }
        out[key] = walk(value[key], [...seg, key]);
      }
      return out;
    }
    return value;
  };
  return walk(node, []);
};

/** 返回首个分叉点的 JSON 指针（用于差分报告定位）。 */
const firstDiffPath = (a, b, path = "") => {
  if (a === b) return null;
  if (typeof a !== typeof b || a === null || b === null || Array.isArray(a) !== Array.isArray(b)) return path || "$";
  if (Array.isArray(a)) {
    if (a.length !== b.length) return `${path}（长度 ${a.length} vs ${b.length}）`;
    for (let i = 0; i < a.length; i += 1) {
      const hit = firstDiffPath(a[i], b[i], `${path}/${i}`);
      if (hit) return hit;
    }
    return null;
  }
  if (typeof a === "object") {
    for (const key of Object.keys(a).sort()) {
      const hit = firstDiffPath(a[key], b[key], `${path}/${key}`);
      if (hit) return hit;
    }
    return null;
  }
  return path || "$";
};

/**
 * 698 号超集键声明：TS 超集（2.0 加法字段）与 Rust 超集（fork 诊断扩展）取交集键
 * 对比，超集键打印声明不拦截。958 号：共有键为空=形状全分叉（超集关系以共有核为
 * 前提）——必红实证：Rust 返回 StyleProfile 九键、TS 返回 {guide} 时双侧剥离后
 * 同为 {} 恒判 ✓（846 号「解析型门禁正向确认」同族）。
 */
const stripDeclaredSupersetKeys = (pn, pr) => {
  if (!pn || !pr || typeof pn !== "object" || typeof pr !== "object" || Array.isArray(pn) || Array.isArray(pr)) {
    return { cn: pn, cr: pr, declaredKeys: "", shapeDisjoint: false };
  }
  const nk = Object.keys(pn).filter((k) => !(k in pr));
  const rk = Object.keys(pr).filter((k) => !(k in pn));
  if (!nk.length && !rk.length) return { cn: pn, cr: pr, declaredKeys: "", shapeDisjoint: false };
  return {
    cn: Object.fromEntries(Object.entries(pn).filter(([k]) => !nk.includes(k))),
    cr: Object.fromEntries(Object.entries(pr).filter(([k]) => !rk.includes(k))),
    declaredKeys: `（声明超集键：node=[${nk.join(",")}] rust=[${rk.join(",")}]）`,
    shapeDisjoint: Object.keys(pn).length === nk.length,
  };
};
// 958 号门禁自检（847 号必红夹具同形）：形状全分叉必判 disjoint、真超集必不判——
// 自检失败即门禁失效，拒绝运行（不得以恒绿门禁出具「0 分歧」）。
{
  const disjoint = stripDeclaredSupersetKeys({ guide: "g" }, { avgSentenceLength: 1, sourceName: "s" });
  const emptySide = stripDeclaredSupersetKeys({}, { a: 1 });
  const superset = stripDeclaredSupersetKeys({ a: 1, extra: 2 }, { a: 1 });
  if (!disjoint.shapeDisjoint || !emptySide.shapeDisjoint || superset.shapeDisjoint || JSON.stringify(superset.cn) !== '{"a":1}') {
    console.error("[diff] ✗ 超集键剥离自检失败——共有键为空判定失效，门禁拒绝运行");
    process.exit(2);
  }
}

// 契约端点清单（GET；:id=镜花水月）。
const BOOK = encodeURIComponent("镜花水月");

/** 新增端点先经活体探测确认双端 200 再入列（488 号扩至 26 端点、634 号扩至 36）。
 *
 * 634 号探测备案（双端设计内超集，不入对照）：
 * - `/api/v1/writing-stats-rows`：仅 Rust 有——WritingStatsCard 在 TS 聚合面
 *   `/writing-stats` 不可达时的行级回退（组件注释明示），TS 404 是设计。
 * - `/api/v1/asset-library/:kind/assets` GET：Rust 有列表 GET；TS 同路径仅 PUT
 *   批量 upsert，列表走 `GET /api/v1/asset-library/:kind`——读面形态差异，
 *   前端各走各的等价读。
 *
 * 686 号探测备案（第五轮 probe 实录）：
 * - `/api/v1/writing-stats`：node=200 rust=404——TS 聚合投影面（R13/382），
 *   与上行 -rows 互补成对，前端回退链已消费，维持备案。
 * - `/api/v1/project/input-governance-mode`：probe 实录 node=404 rust=200——
 *   TS 上游 e7c04465 已删该端点与 legacy 管线分支，686 号 Rust 随动移除
 *   （端点+WriteNextConfig.input_governance_mode+ProjectConfig 键+bindings），
 *   inkos.json 遗留键双端同为未知键忽略；本条移除后双端 404 一致。
 */

/**
 * 已知分歧豁免表（487 号）：路径段数组，"*" 匹配任意单段；命中子树整体剪除。
 * 每条必须注明备案依据——豁免=已知双端行为差异，不是错误默认放行。
 */
// 905 号：quality-trend 双键（BOOK 具体名/:id 模板）共用的字段级豁免面
// （结构面 points 集合/chapter/passed/failingChapters/urgency/currentChapter
// 不豁免、纳入比对；理由与活体证据见 WAIVERS 内 quality-trend 条目注释）。
const QUALITY_TREND_WAIVED_PATHS = [
  ["trend", "averageScore"],
  ["trend", "scoredChapters"],
  ["trend", "points", "*", "issueCount"],
  ["trend", "points", "*", "overallScore"],
];
const WAIVERS = new Map([
  // 519 号裁决：resync 端点双端幂等等价（活体精测），483 备案的 currentChapter
  // 分歧实为 Rust write-next 投影段时序缺陷（persist 前读旧 state）——修复后
  // promises/roster-candidates 豁免撤销。仅存 context-lens 装配留痕差异：
  // TS resync 产出 ch1 留痕而 Rust 不产（透明回放完整性，不影响写作数据）。
  [`/api/v1/books/${BOOK}/context-lens`, { reason: "519 号裁决备案：TS resync 产出 ch1 装配留痕而 Rust 不产（仅 lens 回放面）", paths: [["chapters"]] }],
  // 905 号豁免精准化（勘误 815/884 备案）：quality-trend 分歧四字段收窄——
  // 活体取证（INKOS_DIFF_BODY_PREVIEW=4000 双端响应对照）定案：
  // ① node 正典派生（808 号：2.0 原生书无 review_metrics 写链，账本缺席走
  //    chapters/index.json observations 计数；scoredChapters/averageScore/
  //    overallScore 诚实空=协议扩展登记面）；rust 账本路径（815 号 record_
  //    chapter_review_metric 写链在位）→ 双端数据源结构差为设计内。
  // ② rust issueCount=审稿+机检合成合流（write_next run_post_write_checks
  //    经 Arc 注入审核环+title-dedup/paragraph-shape 多源 push 后 record 计
  //    数）；node=纯 review observations（submitSourcedReview 记录面）——
  //    ch2 1 vs 0 的 1 来自机检维度，**815「mock 两协议审改内容不对称」归因
  //    勘误**（mock 恒 88 分零 issue，与该分叉无关；「mock 记录工具支」出口
  //    撤销）。结构面（points 集合/chapter/passed/failingChapters/urgency/
  //    currentChapter）活体全同，本豁免只剪四字段，结构面纳入比对。
  // ③ 勘误 884/885 备案载体：该端点在共享面清单存在 BOOK 具体名与 :id 模板
  //    两种形态——具体名键豁免生效而 :id 键从未命中（每跑报 ✗ 即此），双键
  //    同 paths 修正。现场终态≠比对时刻态（收尾重置，899 --keep 教训同族），
  //    取证以 INKOS_DIFF_BODY_PREVIEW 跑中响应为准。
  [`/api/v1/books/${BOOK}/quality-trend`, { reason: "905 号定性：双端数据源结构差（node 正典派生 vs rust 审稿+机检合流账本）+数值分协议缺口（815 上游面登记）——结构面已纳入比对", paths: QUALITY_TREND_WAIVED_PATHS }],
  [`/api/v1/books/:id/quality-trend`, { reason: "905 号定性（同上；:id 模板形态键——共享面扫描清单用 :id，此前从未命中豁免）", paths: QUALITY_TREND_WAIVED_PATHS }],
  // 章节审计 issue 明细随双端机检维度差异波动（种子内容分叉叙事已废：
  // 505 号活体证实三库种子归一后逐字节一致，产品决策需求撤销——567/572 号
  // 勘误链把本注释对齐 505 裁决）
  [`/api/v1/books/${BOOK}`, { reason: "审计 issue 明细随双端机检维度差异波动", paths: [["chapters", "*", "auditIssues"], ["nextChapter"]] }],
  // 488 号扩展腿发现（501/505 号已清偿：skills/genres 内置清单镜像缺口=环境
  // 伪象双端等价、三库种子归一后逐字节一致——豁免已撤销，留注释存史）：

  // doctor 回退端缺 retrieval.chunkCount 键——Rust 侧修复需 cargo
  [`/api/v1/doctor`, { reason: "回退端多 retrieval.chunkCount（Rust 侧补齐需 cargo）", paths: [["retrieval"]] }],
  // lens rank 打分内部实现差异（展示面）。
  [`/api/v1/books/${BOOK}/context-lens/2`, { reason: "resync 管线内部装配差异（483/484 备案）：entry source/rank 随内部实现波动；686 号扩备案：totals 选择计数亦随检索层 BM25 阈值边缘命中翻转（528 号恒定比例因子同类——H02/H03/note-1/2 在阈值边缘，双端 SQLite bm25 常数差致 retrieved 翻转，与 hybrid-search 边缘命中备案同源）", paths: [["entries"], ["totals"]] }],
  // 684 号：backend 是引擎身份标识（node-fallback vs rust-engine）、version
  // 是双端独立版本号（studio 1.8.0 vs engine 0.1.0）——均为设计内身份面。
  [`/api/v1/health`, { reason: "684 号备案：backend/version=双端身份标识（node-fallback vs rust-engine；1.8.0 vs 0.1.0）", paths: [["backend"], ["version"]] }],
  // 684 号：run-log entries 是 LLM 调用记账——双端管线编排实现差异（调用
  // 次数/agent 序非镜像，如 planner 重试编排不同）；产出等价由工件树差分 +
  // 导出 TEXT 面锁定，记账明细非契约面。
  [`/api/v1/run-log`, { reason: "684 号备案：LLM 调用记账随双端编排实现差异（次数/agent 序），产出等价由工件树差分锁定", paths: [["entries"]] }],
  // 686 号备案：logs entries 是 studio 阶段叙事环形缓冲（R13 logger 投影）
  // ——双端阶段粒度刻意不同（node 细粒度逐阶段 vs rust 宏阶段双语同文），
  // 非契约面；写作产出等价由工件树差分锁定（run-log 684 备案同类）。
  [`/api/v1/logs`, { reason: "686 号备案：阶段叙事环形缓冲双端粒度刻意不同（run-log 684 备案同类），产出等价由工件树差分锁定", paths: [["entries"]] }],
]);
const ENDPOINTS = [
  "/api/v1/books",
  `/api/v1/books/${BOOK}`,
  `/api/v1/books/${BOOK}/timeline`,
  `/api/v1/books/${BOOK}/promises`,
  `/api/v1/books/${BOOK}/quality-trend`,
  `/api/v1/books/${BOOK}/tension-curve`,
  // 520 号扩展（write-next 投影消费面回归）：
  `/api/v1/books/${BOOK}/quality-debts`,
  `/api/v1/books/${BOOK}/context-lens`,
  `/api/v1/books/${BOOK}/director`,
  `/api/v1/books/${BOOK}/codex`,
  `/api/v1/books/${BOOK}/anti-ai-rules`,
  `/api/v1/books/${BOOK}/experience`,
  "/api/v1/asset-library/genre-base",
  "/api/v1/task-routing",
  "/api/v1/project/notify",
  // 488 号扩展（活体探测双端 200）：
  "/api/v1/sessions",
  "/api/v1/translations",
  "/api/v1/skills",
  "/api/v1/style-profiles",
  "/api/v1/radar/history",
  "/api/v1/genres",
  "/api/v1/asset-library/progression-mode",
  "/api/v1/asset-library/world-sample",
  "/api/v1/doctor",
  `/api/v1/books/${BOOK}/chapters/2`,
  // 687 号：双形态同号面（fixture 故意播种 0001-连字符种子 + resync 产
  // 0001_规范名并存）——读侧数值等值定位（findChapterFileByNumber 双端镜像）
  // 的字节级回归锁：filename+content 双腿恒等。
  // 845 号：择优改为正典 `_` 胜出（与索引重建 selectChapterFiles 同胜者；此前 padded
  // 类内字典序 '-'<'_' 取连字符旧章，与索引侧互斥）。node 详情路由此前为 startsWith +
  // readdir 顺序，本锁在 APFS 哈希序下巧合恒等——现双端均走共享真源，恒等为确定性。
  `/api/v1/books/${BOOK}/chapters/1`,
  `/api/v1/books/${BOOK}/context-lens/2`,
  `/api/v1/books/${BOOK}/roster-candidates`,
  // 634 号扩容（488 号协议第二轮：活体探测双端 200 后入列）：
  "/api/v1/genres/cozy",
  "/api/v1/prompt-packs",
  `/api/v1/books/${BOOK}/chapters/2/workspace`,
  `/api/v1/books/${BOOK}/timeline-auto-beats`,
  `/api/v1/books/${BOOK}/chapter-review-mode`,
  `/api/v1/books/${BOOK}/series-id`,
  `/api/v1/books/${BOOK}/best-of-n`,
  `/api/v1/books/${BOOK}/style-binding`,
  `/api/v1/books/${BOOK}/detect/stats`,
  // 684 号扩容（488 号协议第三轮：--probe 活体探测双端 200 后入列；探测协议
  // 自本轮起一等公民化）。project/services/interaction/health 全家 + 书级
  // analytics/eval/truth/fanfic/series-backfill 读面。
  "/api/v1/health",
  "/api/v1/daemon",
  "/api/v1/run-log",
  "/api/v1/services",
  "/api/v1/services/config",
  "/api/v1/services/models",
  "/api/v1/services/models/custom",
  "/api/v1/project",
  "/api/v1/project/detection",
  "/api/v1/project/chapter-review-mode",
  "/api/v1/project/default-model",
  "/api/v1/project/model-overrides",
  "/api/v1/project/research-search",
  "/api/v1/cover/config",
  "/api/v1/interactive-films",
  "/api/v1/interaction/session",
  `/api/v1/books/${BOOK}/analytics`,
  `/api/v1/books/${BOOK}/eval`,
  `/api/v1/books/${BOOK}/truth`,
  `/api/v1/books/${BOOK}/truth/story_bible.md`,
  `/api/v1/books/${BOOK}/series-backfill/existing`,
  `/api/v1/books/${BOOK}/fanfic`,
  // 684 号：导出正文面（TEXT 模式）——txt 载荷 = 书名 + 章节原文拼接，
  // 双端夹具同源必须逐字节一致（epub/tar.gz 二进制容器不在此列，见
  // STATUS_ONLY）。
  `/api/v1/books/${BOOK}/export?format=txt`,
  // 685 号扩容（488 号协议第四轮：夹具播种真实实体——固定 id 会话 + 静态
  // story-graph + 翻译源文件；翻译 id 经 $TRANSLATION 动态占位双腿各解）。
  `/api/v1/sessions/1730000000000-diffwalk`,
  `/api/v1/sessions/1730000000000-diffwalk/branches`,
  `/api/v1/projects/diff-film/story-graph`,
  `/api/v1/projects/diff-film/story-graph/validation`,
  `/api/v1/projects/diff-film/story-graph/analysis`,
  `/api/v1/translations/$TRANSLATION`,
  // 686 号扩容（488 号协议第五轮：probe 活体探测双端同码后入列）。logs /
  // services 按服务读面（模型清单+secret 脱盲面）/三库便携导出/系列 canon
  // 惰性空面/play run 惰性面/film export 四格式（json、ink、html 文本面 +
  // tar.gz 容器面——686 号当日修复 Option null 序列化与 json 尾换行后字节级
  // 等价，入列锁回归）。
  "/api/v1/logs",
  "/api/v1/services/custom:Mock/models",
  "/api/v1/services/custom:Mock/secret",
  "/api/v1/asset-library/world-sample/export",
  "/api/v1/series/nonexistent/canon",
  "/api/v1/play/runs/nonworld/nonrun",
  "/api/v1/projects/diff-film/export/json",
  "/api/v1/projects/diff-film/export/ink",
  "/api/v1/projects/diff-film/export/html",
  "/api/v1/projects/diff-film/export",
];

// 684 号：非 JSON 端点的两种弱比对模式。
// - TEXT：响应为纯文本契约面（导出正文）——归一化后逐字节比对，强于仅状态码；
// - STATUS_ONLY：响应为二进制容器（gzip/tar/epub），容器内部时间戳与压缩
//   字典序天然非确定，字节级比对不可行——锁状态码 + content-type 前缀。
const TEXT_ENDPOINTS = new Set([
  `/api/v1/books/${BOOK}/export?format=txt`,
  // 686 号：film 导出文本面（ink 脚本 + 自包含可玩 HTML——GRAPH 内嵌序列化
  // 双端字节级等价由 686 号 Option-null/js-number/尾换行三修复锁定）。
  `/api/v1/projects/diff-film/export/ink`,
  `/api/v1/projects/diff-film/export/html`,
]);
const STATUS_ONLY_ENDPOINTS = new Set([
  `/api/v1/backup/export`,
  // 686 号：film 项目便携包（tar.gz 容器面——tar 头时间戳非确定）。
  `/api/v1/projects/diff-film/export`,
]);

// 855 号：mock 键占位符经环境可注入（真实凭据只走 env/密钥服务，脚本不落字面量）。
const mockKey = process.env.INKOS_TEST_LLM_KEY ?? "test-key-placeholder";

const preseed = (root) => {
  mkdirSync(join(root, ".inkos"), { recursive: true });
  writeFileSync(
    join(root, "inkos.json"),
    JSON.stringify({ name: "inkos-contract-diff", version: "0.1.0", services: [{ service: "custom", name: "Mock", baseUrl: `http://127.0.0.1:${mockPort}/v1` }] }),
  );
  writeFileSync(join(root, ".inkos", "secrets.json"), JSON.stringify({ services: { "custom:Mock": { apiKey: mockKey } } }));
};

// ── 1. mock + 双引擎 + 双根 ──
startChild("node", [join(scriptDir, "walkthrough-mock.mjs"), String(mockPort)], { cwd: repoRoot }, join(tmpdir(), "inkos-diff-mock.log"));
await waitUntil(async () => (await fetchT(`http://127.0.0.1:${mockPort}/v1/models`)).ok, 15_000, "mock 启动");

const roots = {};
const engines = [];
{
  const root = mkdtempSync(join(tmpdir(), "inkos-diff-node-"));
  preseed(root);
  roots.node = root;
  startChild(
    process.execPath,
    [join(studioDir, "node_modules", "tsx", "dist", "cli.mjs"), join(studioDir, "src", "api", "index.ts"), root],
    { cwd: studioDir, env: { ...process.env, INKOS_STUDIO_PORT: String(nodePort) } },
    join(root, "server.log"),
  );
  engines.push({ name: "node", port: nodePort, root });
}
{
  const root = mkdtempSync(join(tmpdir(), "inkos-diff-rust-"));
  preseed(root);
  roots.rust = root;
  startChild(
    rustBinary,
    [],
    {
      cwd: repoRoot,
      env: {
        ...process.env,
        INKOS_PORT: String(rustPort),
        INKOS_PROJECT_ROOT: root,
        INKOS_STATIC_DIR: join(studioDir, "dist"),
        INKOS_LLM_BASE_URL: `http://127.0.0.1:${mockPort}/v1`,
        // 内置题材目录缺省相对 CWD——编排 cwd=repoRoot 与桌面壳不同，
        // 显式钉到 fixture 预置的 assets 目录（488 号）。
          INKOS_BUILTIN_GENRES_DIR: join(repoRoot, "packages", "core", "genres"),
          INKOS_BUILTIN_SKILLS_DIR: join(repoRoot, "packages", "core", "skills"),
      },
    },
    join(root, "server.log"),
  );
  engines.push({ name: "rust", port: rustPort, root });
}

const makeEventCollector = (base) => {
  const names = new Set();
  const controller = new AbortController();
  const task = (async () => {
    try {
      const res = await fetch(`${base}/api/v1/events`, {
        headers: { Accept: "text/event-stream" },
        signal: controller.signal,
      });
      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buf = "";
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        buf += decoder.decode(value, { stream: true });
        let idx;
        while ((idx = buf.indexOf("\n")) >= 0) {
          const line = buf.slice(0, idx);
          buf = buf.slice(idx + 1);
          if (line.startsWith("event:")) {
            const name = line.slice(6).trim();
            if (name && name !== "ping") names.add(name);
          }
        }
      }
    } catch {
      // 流中断 = 收集结束
    }
  })();
  return { names, stop: async () => { controller.abort(); await task.catch(() => {}); } };
}
try {
  for (const engine of engines) {
    const base = `http://127.0.0.1:${engine.port}`;
    await waitUntil(async () => (await fetchT(`${base}/api/v1/books`)).ok, 30_000, `${engine.name} 启动`);
  }

  // 695 号契约源守卫（688 号守卫的升级版；1662 判据换 /api/v1/health——
  // prompt-packs 已双端同构）：/api/v1/health 是 fork 独有面
  //（上游 2.0 已删）。node 腿 404 ⇒ TS 契约源=上游 2.0 → 进入「三域活体分歧
  // 报告」模式：fork 契约字节级对跑（全量 ENDPOINTS 表）整体失效不再逐端点跑，
  // 改为跑三域报告（共享面缩减集活体对比 + fork-only/上游新增两域声明清单活体
  // 确认），门禁输出成为迁移进度实时度量；报告后豁免记账收尾（exit 0）。
  // TS 恢复 fork 契约（2.0 迁移落地）后自动回到严格全量表对跑，无需改码。
  let twoDomainReportMode = false;
  {
    const probe = await fetchT(`http://127.0.0.1:${nodePort}/api/v1/health`).catch(() => null);
    if (!probe || !probe.ok) {
      twoDomainReportMode = true;
      console.log("[diff] [695 契约源守卫] node 腿=上游 2.0（/api/v1/health 404 实证）→ 三域活体分歧报告模式。");
    }
  }

  // SSE 收集器：双引擎就绪后先挂流，再跑各腿 fixture（492 号活体事件差分）。
  const collectors = [
    { name: "node", ...makeEventCollector(`http://127.0.0.1:${nodePort}`) },
    { name: "rust", ...makeEventCollector(`http://127.0.0.1:${rustPort}`) },
  ];
  await new Promise((r) => setTimeout(r, 800));

  for (const engine of engines) {
    try {
      // mock 端口显式传参（第 4 参）：夹具的 argv[4] 缺省是 1234，端口自动化后不能再靠隐式默认。
      await runChecked("walkthrough-fixture", "node", [join(scriptDir, "walkthrough-fixture.mjs"), engine.root, engine.port, String(mockPort)], {
        cwd: repoRoot,
        // 698 号：报告模式下 TS 腿播种 canonical 形态 + index（2.0 进度链语义，
        // 双腿各单一章节 → chaptersWritten 对称）；严格模式两腿保持 687 原播种。
        env: {
          ...process.env,
          ...(twoDomainReportMode ? { WALKTHROUGH_REPORT_MODE: "1" } : {}),
          ...(twoDomainReportMode && engine.name === "node" ? { WALKTHROUGH_SEED_REPORT: "1" } : {}),
        },
        echo: true,
        timeoutMs: 10 * 60_000,
      });
    } catch (error) {
      // 695 号：报告模式下 TS 腿（2.0 严格 schema）对 fork 段夹具的部分拒绝不致命
      //——文件级播种（inkos.json/book.json/chapters）已先行落盘，共享面 GET 照常。
      if (twoDomainReportMode) {
        console.log(`[diff] [695 报告模式] ${engine.name} 腿 fixture 部分失败（预期内：2.0 严格 schema 拒 fork 段），继续三域报告。`);
      } else {
        throw error;
      }
    }
  }

  // ── 1.5 探测模式（684 号）：候选端点双端状态码对，入列前置协议 ──
  if (PROBE_PATHS) {
    const shapeOf = (x) => {
      const text = x.text.split(roots.node).join("%ROOT%").split(roots.rust).join("%ROOT%");
      let b = null;
      try { b = JSON.parse(text); } catch { return `${x.ct} ${x.text.length}B 非JSON·首64=${text.slice(0, 64)}`; }
      if (Array.isArray(b)) return `JSON[${b.length}] 首=${JSON.stringify(b[0] ?? null).slice(0, 200)}`;
      return `JSON{${Object.keys(b).join(",")}}`;
    };
    console.log(`[probe] 探测 ${PROBE_PATHS.length} 个候选端点（状态码对 + 响应形状；入列先探测——634 号协议）`);
    for (const raw of PROBE_PATHS) {
      const np = await resolveDynamicPath(nodePort, raw);
      const rp = await resolveDynamicPath(rustPort, raw);
      if (!np || !rp) {
        console.log(`[probe] $SESSION-解析失败（会话清单空） ${raw}`);
        continue;
      }
      const [n, r] = await Promise.all([
        fetchT(`http://127.0.0.1:${nodePort}${np}`).then(async (res) => ({ status: res.status, ct: res.headers.get("content-type") ?? "", text: await res.text() })).catch((e) => ({ status: -1, ct: "", text: String(e) })),
        fetchT(`http://127.0.0.1:${rustPort}${rp}`).then(async (res) => ({ status: res.status, ct: res.headers.get("content-type") ?? "", text: await res.text() })).catch((e) => ({ status: -1, ct: "", text: String(e) })),
      ]);
      const verdict = n.status === r.status
        ? (n.status === 200 ? "BOTH-200 " : `BOTH-${n.status}`)
        : `✗DIVERGE node=${n.status} rust=${r.status}`;
      console.log(`[probe] ${verdict} ${raw}`);
      console.log(`    node : ${shapeOf(n)}`);
      console.log(`    rust : ${shapeOf(r)}`);
    }
    throw new ProbeEarlyExit();
  }

  // ── 2. SSE 事件面活体收集（492 号）──
;

// ── 3. 逐端点归一化深比对 ──
  const [nodeApi, rustApi] = [
    apiFor(`http://127.0.0.1:${nodePort}`, roots.node),
    apiFor(`http://127.0.0.1:${rustPort}`, roots.rust),
  ];
  let divergences = 0;
  let compared = 0;

  // ── 792 号：legacy 夹具通道——788-791 双栈 legacy 收敛的全端点动态认证 ──
  // 向双腿根各播种一本 legacy 书（章节产物 + markdown 真相面，无 state 四件、
  // 无 index.json——1.x 迁移书形态），对只读端点集做归一化差分。此前 788-791
  // 的认证是单测级（TS 腿 vitest）+ 静态对照；本通道把它升级为双引擎活体
  // 全端点差分，可抓出未审计面上的残余发散。纯读零 LLM 依赖（秒级）。
  // 双模式接线：严格模式（主表后）与 695 报告模式（豁免记账收尾前）各调一次。
  const runLegacyChannel = async () => {
    for (const engine of engines) {
      console.log(`[diff] legacy 夹具播种：${engine.name} root=${engine.root}`);
      await runChecked("legacy-fixture", "node", [join(scriptDir, "legacy-fixture.mjs"), engine.root, engine.port], {
        cwd: repoRoot,
        echo: true,
        timeoutMs: 10 * 60_000,
      });
    }
    const LEGACY_BOOK = "legacy-book";
    const LEGACY_ENDPOINTS = [
      "/api/v1/books",
      `/api/v1/books/${LEGACY_BOOK}`,
      `/api/v1/books/${LEGACY_BOOK}/chapters/1`,
      `/api/v1/books/${LEGACY_BOOK}/chapters/1/workspace`,
      `/api/v1/books/${LEGACY_BOOK}/truth`,
      `/api/v1/books/${LEGACY_BOOK}/timeline`,
      `/api/v1/books/${LEGACY_BOOK}/chapter-review-mode`,
      `/api/v1/books/${LEGACY_BOOK}/series-backfill/existing`,
      `/api/v1/books/${LEGACY_BOOK}/analytics`,
      `/api/v1/books/${LEGACY_BOOK}/eval`,
      "/api/v1/genres",
    ];
    console.log(`\n[diff] legacy 通道：${LEGACY_ENDPOINTS.length} 端点（792 号，双栈 legacy 收敛动态认证）`);
    for (const endpoint of LEGACY_ENDPOINTS) {
      let nodeRes = await nodeApi(endpoint);
      let rustRes = await rustApi(endpoint);
      // /books 全表含 walkthrough 书——报告模式双腿播种不对称（fork 章节数
      // 刻意不同，695 号），会污染 legacy 通道。只比 legacy-book 条目：
      // 双端都必须含它（可见性认证）+ 条目归一化一致。
      if (endpoint === "/api/v1/books") {
        const pick = (res) => {
          const body = res.body;
          if (!body || !Array.isArray(body.books)) return res;
          return {
            ...res,
            body: {
              books: body.books.filter((book) => book.id === LEGACY_BOOK),
              incompleteWorkIds: (body.incompleteWorkIds ?? []).filter((id) => id === LEGACY_BOOK),
            },
          };
        };
        nodeRes = pick(nodeRes);
        rustRes = pick(rustRes);
      }
      compared += 1;
      if (nodeRes.status !== rustRes.status) {
        divergences += 1;
        console.log(`✗ legacy ${endpoint}：状态码分歧 node=${nodeRes.status} rust=${rustRes.status}`);
        continue;
      }
      const aNode = prune(nodeRes.body);
      const aRust = prune(rustRes.body);
      const a = JSON.stringify(aNode);
      const b = JSON.stringify(aRust);
      if (a === b) {
        console.log(`✓ legacy ${endpoint}（${nodeRes.status}）`);
      } else {
        divergences += 1;
        console.log(`✗ legacy ${endpoint}：归一化后不一致`);
        console.log(`    首个分叉：${firstDiffPath(aNode, aRust) ?? "?"}`);
        console.log(`    node=${a.slice(0, BODY_PREVIEW)}`);
        console.log(`    rust=${b.slice(0, BODY_PREVIEW)}`);
      }
    }
  };

  // ── R47/1640 号 search 通道（双模式接线）：受控搜索书活体差分 ──
  // fixture = scripts/search-fixture.mjs（search-book，纯文件播种幂等，
  // legacy-fixture.mjs 同惯用形）。chapters/entity/truth 三轴严格差分；
  // hits[].score 剥离（686 备案双端 SQLite bm25 常数差 + ICU 版本漂移容忍面
  // ——token 序列已由 search-tokenizer-vectors golden 锁定，命中集/序/片段=
  // 契约面）；hook 轴不入严格通道（798 备案双端源结构差：TS=state 正典派生
  // vs Rust=memory.db 投影——轴逻辑由双端单测 + highlight/ranking golden 覆盖）。
  const runSearchChannel = async () => {
    for (const engine of engines) {
      console.log(`[diff] search 夹具播种：${engine.name} root=${engine.root}`);
      await runChecked("search-fixture", "node", [join(scriptDir, "search-fixture.mjs"), engine.root], {
        cwd: repoRoot,
        echo: true,
        timeoutMs: 10 * 60_000,
      });
    }
    const SEARCH_BOOK = "search-book";
    const stripScores = (node) => {
      if (Array.isArray(node)) {
        for (const item of node) stripScores(item);
      } else if (node && typeof node === "object") {
        delete node.score;
        for (const value of Object.values(node)) stripScores(value);
      }
      return node;
    };
    const SEARCH_ENDPOINTS = [
      // chapters 轴：BM25 词频序（0002 tf2 > 0001 tf1）+ 标题权重（0003）。
      `/api/v1/books/${SEARCH_BOOK}/search?q=${encodeURIComponent("灵气")}&scope=chapters`,
      `/api/v1/books/${SEARCH_BOOK}/search?q=${encodeURIComponent("林动")}&scope=chapters`,
      // limit 收敛面（灵气 首位=0002）。
      `/api/v1/books/${SEARCH_BOOK}/search?q=${encodeURIComponent("灵气")}&scope=chapters&limit=1`,
      // entity 轴：文件卡 name 权重 3 + 名册派生卡（青阳镇）。
      `/api/v1/books/${SEARCH_BOOK}/search?q=${encodeURIComponent("林动")}&scope=entity`,
      `/api/v1/books/${SEARCH_BOOK}/search?q=${encodeURIComponent("青阳镇")}&scope=entity`,
      // truth 轴：查询词取双端 truth 枚举交集文件独占词（entity_* 文件仅在
      // Rust flat 侧——「之谜」只在 story_bible.md，轴序=枚举序）。
      `/api/v1/books/${SEARCH_BOOK}/search?q=${encodeURIComponent("之谜")}&scope=truth`,
      // 零命中（200 空集，双端空集形状一致）。
      `/api/v1/books/${SEARCH_BOOK}/search?q=${encodeURIComponent("完全不相关")}&scope=chapters`,
      // 负路径：空 query 400 / 非法 scope 400（错误文案逐字）。
      `/api/v1/books/${SEARCH_BOOK}/search?q=`,
      `/api/v1/books/${SEARCH_BOOK}/search?q=x&scope=bogus`,
    ];
    console.log(`\n[diff] search 通道：${SEARCH_ENDPOINTS.length} 端点（R47/1640 号，四轴搜索面双端同构）`);
    for (const endpoint of SEARCH_ENDPOINTS) {
      const nodeRes = await nodeApi(endpoint);
      const rustRes = await rustApi(endpoint);
      compared += 1;
      if (nodeRes.status !== rustRes.status) {
        divergences += 1;
        console.log(`✗ search ${endpoint}：状态码分歧 node=${nodeRes.status} rust=${rustRes.status}`);
        continue;
      }
      const aNode = JSON.stringify(stripScores(prune(nodeRes.body)));
      const aRust = JSON.stringify(stripScores(prune(rustRes.body)));
      if (aNode === aRust) {
        console.log(`✓ search ${endpoint}（${nodeRes.status}）`);
      } else {
        divergences += 1;
        console.log(`✗ search ${endpoint}：归一化后不一致`);
        console.log(`    首个分叉：${firstDiffPath(nodeRes.body, rustRes.body) ?? "?"}`);
        console.log(`    node=${aNode.slice(0, BODY_PREVIEW)}`);
        console.log(`    rust=${aRust.slice(0, BODY_PREVIEW)}`);
      }
    }
  };

  // ── 3.0 三域活体分歧报告（695 号）：TS 腿=上游 2.0 时的迁移进度度量 ──
  // 域定义（由 687 fork server 与 2.0 server 路由面机械比对生成，691 后现状）：
  // ①共享面=双端在位的路由（缩减集，活体逐端点对比）；②fork-only=仅 Rust 在位
  // （TS 已退役面=迁移回收清单，活体确认 Rust 有/TS 404；TS 复活即报「迁移进展」；
  // 双缺=Rust 面回归须查）；③上游新增=仅 TS 在位（Rust 2.0 待办，反向同理）。
  // 动态段以双端 /books 首个 id 实例化；报告后豁免记账收尾（exit 0）。
  if (twoDomainReportMode) {
    const booksNode = await nodeApi("/api/v1/books").then((r) => r.body).catch(() => null);
    const booksRust = booksNode?.books?.length ? null : await rustApi("/api/v1/books").then((r) => r.body).catch(() => null);
    const BOOK_ID = booksNode?.books?.[0]?.id ?? booksRust?.books?.[0]?.id ?? null;
    const inst = (route) => route
      .replaceAll(":id", encodeURIComponent(BOOK_ID ?? "b1"))
      .replaceAll(":num", "1")
      .replaceAll(":kind", "genre-base")
      .replaceAll(":seriesId", "series-sample");
    const probe = async (base, route) => {
      const res = await fetchT(`${base}${inst(route)}`).catch(() => null);
      if (!res) return -1;
      const text = await res.text().catch(() => "");
      // 404 二分：路由缺失 = Hono 默认纯文本「404 Not Found」；资源缺失 = 路由
      // 在位的 typed JSON 错误体（{error:...}）。上游新增域靠它区分「TS 面回归」
      // 与「集合为空的正常资源缺失」。
      const routeLevel404 = res.status === 404 && text.trim().startsWith("404");
      return { status: res.status, routeLevel404 };
    };

    // ① 共享面缩减集（双端在位、零或轻 fixture 依赖）
    const SHARED_FACE = [
      "/api/v1/books",
      "/api/v1/sessions",
      "/api/v1/skills",
      "/api/v1/asset-library/genre-base",
      "/api/v1/asset-library/progression-mode",
      "/api/v1/asset-library/world-sample",
      "/api/v1/project/notify",
      "/api/v1/doctor",
      // 701/702 号：fork-only 面回收（第一批零 SQLite 族 + 第二批 MemoryDB 只读族，TS 侧路由已复活）。
      // 注：run-log（684 备案+报告模式双腿执行深度差）与 /writing-stats
      //（Rust 实际面为 /writing-stats-rows 互补成对，聚路面随 702 批次）不入选。
      "/api/v1/books/:id/tension-curve",
      "/api/v1/task-routing",
      "/api/v1/style-profiles",
      // 957 号：写法档案域穿越守卫探针（POST name=`../evil`——双端 400 invalid
      // profile name，名字直拼盘路径守卫同判据同消息；真实档案写读面由双端
      // 套件锁定）。
      { path: "/api/v1/style-profiles", method: "POST", body: { name: "../evil", profile: {} } },
      // 964 号：档案池文本写入形态——POST {name,text} 双端服务端算统计指纹落池，紧随
      // GET 列表全 body 比对=跨引擎指纹逐字段同值活体锁（analyzedAt 入 VOLATILE；
      // 指纹算法另由 style-fingerprint-vectors.json 双端 golden 锁）。
      {
        path: "/api/v1/style-profiles", method: "POST",
        body: { name: "契约指纹", text: "　　夜色像是一张网，罩住了整座城。林动站在檐下，仿佛同雾气融在一起。\n\n　　“难道你还不明白？”她问。他笑了笑：“怎么可能不明白。”他看着远方，风很大，风很大，雨很急，雨很急。\"走吧\"他说。" },
      },
      "/api/v1/style-profiles",
      // 958 号：文风分析 2.0 形态（compileStyleGuide → {guide}）——walkthrough-mock
      // 回显 system 首段+激活技能标题行+user 全文，fullBody 全 body 比对即锁双端
      // 提示词/技能注入序/响应形态同形（55 号 Rust 旧形态返回 StyleProfile=文风页
      // 分析结果恒空）。
      {
        path: "/api/v1/style/analyze", method: "POST", fullBody: true,
        body: { text: "  林动握紧了拳。他抬起头，灵气涌动。  ", sourceName: "契约样本" },
      },
      // 981 号：翻译 create 三形态探针（972/981 漂移清偿锁——TS HTTP 面此前仅
      // filePath 单形态，sourceText/sources 键被静默忽略）。①inline 快乐路径
      // （sourceText+glossary→双腿 200，各自落 works/<id>，只比状态码=写面口径）；
      // ②歧义 filePath+sourceText→双腿 400 CREATION_SOURCE_CONFLICT（守卫先于
      // 文件访问，零副作用）；③空 sources→双腿 400 CREATION_SOURCE_REQUIRED
      // （TS 面在 handler 先拦——工具链 schema minItems:1 会 500 包装取不到码面）。
      {
        path: "/api/v1/translations/create", method: "POST",
        body: { sourceText: "# 第一章 雨夜\n\n雨水落在旧码头。\n", glossary: [{ source: "码头", target: "dock" }], sourceLanguage: "zh", targetLanguage: "en", title: "契约探针" },
      },
      {
        path: "/api/v1/translations/create", method: "POST",
        body: { filePath: "translations-src.md", sourceText: "文本", sourceLanguage: "zh", targetLanguage: "en" },
      },
      {
        path: "/api/v1/translations/create", method: "POST",
        body: { sources: [], sourceLanguage: "zh", targetLanguage: "en" },
      },
      // 982 号：registry 坏元素负路径锁定（缺 artifactId——serde 契约
      // deny_unknown_fields+三键；双腿同码 WORK_RESOURCE_ID_INVALID 404，
      // TS 面在 handler 先拦对齐 Rust 状态码）。
      {
        path: "/api/v1/translations/create", method: "POST",
        body: { sources: [{ workId: "w1" }], sourceLanguage: "zh", targetLanguage: "en" },
      },
      "/api/v1/books/:id/best-of-n",
      "/api/v1/books/:id/anti-ai-rules",
      // 703 号：genre 写面 + experience 读面回收（第三批）。
      { path: "/api/v1/genres/create", method: "POST" },
      { path: "/api/v1/genres/:id", method: "PUT" },
      { path: "/api/v1/genres/:id/copy", method: "POST" },
      "/api/v1/books/:id/experience",
      // 705 号：experience 写/删面 + deconstruct 写面回收（第四批）。
      // 带 body 的探针走双端 200 快乐路径（合法 ExperienceEntry / 最小 chapters
      // 满足 Rust typed-extractor 必填字段；空载荷探针会打出 TS 500 vs Rust 422
      // 的错误协议差伪影）。写面探针只比状态码（响应体形状 fork/2.0 协议差）。
      {
        path: "/api/v1/books/:id/experience", method: "PUT",
        body: { entries: [{ id: "probe_1", chapter: 0, kind: "technique", text: "contract-diff probe", enabled: true, createdAt: "2026-01-01T00:00:00.000Z" }] },
      },
      { path: "/api/v1/books/:id/experience/:entryId", method: "DELETE" },
      // 705 审查补强：固定 name——缺省名含 Date.now() 双腿各生成不同文件名，
      // 未来严格模式恢复时破坏工件树可比性。
      { path: "/api/v1/books/:id/deconstruct", method: "POST", body: { name: "probe", chapters: [{ chapter: 1, characters: ["甲"], events: "事件" }] } },
      "/api/v1/books/:id/promises",
      "/api/v1/books/:id/quality-trend",
      "/api/v1/books/:id/quality-debts",
      "/api/v1/books/:id/roster-candidates",
      "/api/v1/genres",
      // 707 号：timeline 域 + series 域回收（第五批，7 条路由 36→29）。
      // GET 先于 PUT 排列：GET 比对缺省基线，PUT 走状态码对比（写面协议差）。
      "/api/v1/books/:id/timeline",
      {
        path: "/api/v1/books/:id/timeline", method: "PUT",
        // bookId 用真实 BOOK_ID 动态构造——静态假 id 会双双打出
        // 「bookId 与路由不符」400 掩盖快乐路径。
        body: { version: 1, bookId: BOOK_ID ?? "b1", updatedAt: "2026-01-01T00:00:00.000Z", plotlines: [{ id: "probe", name: "probe", cells: [] }] },
      },
      "/api/v1/books/:id/timeline-auto-beats",
      // enabled:false + 键缺省 = 双端零净写入的幂等探针（enabled:true 会把
      // 夹具 book.json 置位，污染后续 auto-beats GET 基线）。
      { path: "/api/v1/books/:id/timeline-auto-beats", method: "PUT", body: { enabled: false } },
      "/api/v1/books/:id/series-id",
      { path: "/api/v1/books/:id/series-id", method: "PUT", body: { seriesId: null } },
      "/api/v1/series/:seriesId/canon",
      { path: "/api/v1/series/:seriesId/canon", method: "PUT", body: { entries: [{ name: "probe", kind: "person", summary: "contract-diff probe" }] } },
      "/api/v1/books/:id/series-backfill/existing",
      // extract 空载荷探针只打守卫链（400/400）——真实载荷会触发 LLM 调用。
      { path: "/api/v1/books/:id/series-backfill/extract", method: "POST", body: {} },
      // apply 空载荷探针=无草稿守卫（400/400）——草稿落盘属 extract 快乐路径。
      { path: "/api/v1/books/:id/series-backfill/apply", method: "POST", body: {} },
      // 707 号：选后再析两面回收（G14a/335，UI 活消费）。rankings 榜单源双端
      // 容错（网络失败静默跳过恒 resolve）→ 200/200 稳定；analyze 带
      // {selection:{}} 走嫁接分析路径，mock 无市场分析师分派 → 回退文本无
      // JSON 双端解析失败 500/500（状态码对称=路由在位，703 号写面口径）。
      { path: "/api/v1/radar/rankings", method: "POST" },
      { path: "/api/v1/radar/analyze", method: "POST", body: { selection: {} } },
      // 709 号：章节审核模式双路径回收（118 号三态，4 HTTP 路由=2 条目，27→25）。
      // GET 先于 PUT：GET 比缺省基线全 body（三态投影 auto/null/auto 双端一致）；
      // PUT 走状态码（写面协议差），enabled 值取幂等（auto 写入=键归一，无净变化）。
      "/api/v1/project/chapter-review-mode",
      { path: "/api/v1/project/chapter-review-mode", method: "PUT", body: { mode: "auto" } },
      "/api/v1/books/:id/chapter-review-mode",
      { path: "/api/v1/books/:id/chapter-review-mode", method: "PUT", body: { mode: "inherit" } },
      // 710 号：备份双面回收（R18/386→443/444，2 条目 25→23）。export=二进制
      // gzip 容器面（双腿压缩器不同，字节级 body 对比不可行——STATUS_ONLY 口径
      // 与 686 号 film 便携包同型，statusOnly 标记跳过 body 对比）；import 空载
      // 荷探针=无 manifest 守卫（400/400），不传真实归档。
      { path: "/api/v1/backup/export", statusOnly: true },
      { path: "/api/v1/backup/import", method: "POST", body: {} },
      // 954 号：快照回滚用户可执行闭环双面（2 条目）。snapshots 缺省基线=
      // 空列表 `{snapshots:[]}`（差分器 root 无 backups/，双端一致全 body
      // 对比）；rollback 空探针=name 形态守卫（invalid snapshot name
      // 400/400）——真实回滚需先产快照，管道同一性由 backup-routes 双端
      // 套件锁定（rollback 走 import 同一执行体）。
      "/api/v1/backup/snapshots",
      { path: "/api/v1/backup/rollback", method: "POST" },
      // 956 号：完全回滚（deleteIntroduced=1）守卫探针——合法形态缺失先
      // 400 snapshot not found（形态守卫先于盘面，删除语义不触达）。
      { path: "/api/v1/backup/rollback?name=pre-restore-1.tar&deleteIntroduced=1", method: "POST" },
      // 713 号：导演域三面 + context-meter 双探针回收（G6/353-354 + R41/564，
      // 3 条目 23→20）。GET 先于 PUT：GET 比缺省基线全 body（session=null,
      // resumeAdvice 双端 golden 同源，savedChapters 在 VOLATILE）；PUT 走状态
      // 码（写面协议差；patch 幂等 stage 值，updatedAt 已 VOLATILE 剔除）。
      "/api/v1/books/:id/director",
      { path: "/api/v1/books/:id/director", method: "PUT", body: { patch: { stage: "inspiration" } } },
      // directions=LLM 面：mock 无导演分派 → 回退文本无 JSON 块双端解析为空
      // 数组 200/200（若 mock 未配则双端 500/500）——状态码对称=路由在位（708
      // 号 radar analyze 同口径）。
      { path: "/api/v1/director/directions", method: "POST", body: { inspiration: { premise: "contract-diff probe inspiration" } } },
      // context-meter：缺参 400 typed 错误体双端同形（fork 逐字嫁接）；未知
      // 会话 404 同形。均 GET 全 body 对比。
      "/api/v1/context-meter",
      { path: "/api/v1/context-meter?sessionId=contract-diff-probe" },
      // 714 号：章节管线五面回收（BookDetail 活消费，4 条目 20→15）。
      // plan/compose=LLM 管线面（mock 已有「创作总编」Rust planner 文本支 +
      // 714 新增 TS submit_chapter_memo 工具支——双腿分派各自保真）；写面
      // 状态码口径。:num/:chapter 不在 instShared 替换表——字面写死 fixture
      // 第 1 章。
      // 797 号：plan/compose 移表尾——node 腿二探针走 CreativeEpisode 机制，
      // 未注册 episode 时 preserveFailedWork 会 syncWorkSourceArtifacts(accept:
      // false) 把工作副本回滚到上一接受修订（写链第 2 章被整个回滚——797 号
      // 活体实锤：共享面 eval 空/index=[]）。与 approve/reject 同类变异探针。
      // repair-state 护栏探针：fixture 第 1 章非 state-degraded → 双端同护栏
      // 500（Rust run_repair_state 与 fork 逐字同门槛）。
      { path: "/api/v1/books/:id/repair-state/1", method: "POST" },
      // 797 号：approve/reject 为状态变异面（reject 回滚到快照 0——对称深播
      // 后快照在位双端 200，但双腿回滚语义差会清空/改写章节与账本，污染其后
      // 全部 GET 对比）→ 移共享面表尾（draft 同款防污染先例）；写链状态收敛
      // 的 GET 基线（promises/quality-trend/roster/eval/detect）先于变异探针。
      // R48a/1641 号：章节结构操作三事务（有章区、自愈回链——split(2,off4)
      // →3 新章 → merge(3,mergeWith:2) 回并恢复原集合 → reorder([2,1]) 倒序
      // → reorder([1,2]) 复原，其后 approve/reject 变异语义不受影响）。
      // statusOnly：响应含 updatedAt 派生 revision（双端时间戳差逐位必伪红）；
      // 事务语义由 golden vectors + 双端单测锁。
      { path: "/api/v1/books/:id/chapters/2/split", method: "POST", body: { offset: 4 }, statusOnly: true },
      { path: "/api/v1/books/:id/chapters/3/merge", method: "POST", body: { mergeWith: 2 }, statusOnly: true },
      { path: "/api/v1/books/:id/chapters/reorder", method: "POST", body: { order: [2, 1] }, statusOnly: true },
      { path: "/api/v1/books/:id/chapters/reorder", method: "POST", body: { order: [1, 2] }, statusOnly: true },
      { path: "/api/v1/books/:id/chapters/1/approve", method: "POST" },
      { path: "/api/v1/books/:id/chapters/1/reject", method: "POST" },
      { path: "/api/v1/books/:id/chapters/2/reject", method: "POST" },
      // 715 号：卷级归并回收（ConsolidatorAgent，单条目 15→14）。fixture 无
      // volume_map → 双端幂等零归档分支（不打 LLM）200/200 稳定。
      { path: "/api/v1/books/:id/consolidate", method: "POST" },
      // 716 号：实体卡 + 上下文透视四路由回收（3 条目 14→11）。codex GET 先
      // 于 PUT：GET 比派生合并基线全 body（fixture 无名册 → cards:[] 双端一
      // 致）；PUT 走状态码（写面协议差）。context-lens 列表放 plan/compose
      // 探针之后（plan 落盘 chapter-0002 trace → chapters:[2] 双端一致）；
      // 详情面 statusOnly——lens entries 随双腿管线装配深度差而不同（node 3
      // vs rust 14，698 号「执行深度是比对第一变量」同类），状态对称=投影
      // 可计算且路由在位。
      "/api/v1/books/:id/codex",
      { path: "/api/v1/books/:id/codex", method: "PUT", body: { cards: [{ name: "苏檀", aliases: ["苏少爷"], kind: "person", summary: "probe card", facts: [], relationships: [] }] } },
      "/api/v1/books/:id/context-lens",
      { path: "/api/v1/books/:id/context-lens/2", statusOnly: true },
      // 717 号：写作质量面四路由回收（4 条目 11→7）。eval/detect 零 LLM
      // （启发式/结构规则，fixture 第 1 章同文双端同构 → 全 body 对比，真
      // 阈值漂移当场暴露）；draft 放表尾（fire-and-forget 后台写第 2 章，
      // 防污染同轮后续 GET 基线）状态码口径。
      "/api/v1/books/:id/eval",
      { path: "/api/v1/books/:id/detect/1", method: "POST" },
      { path: "/api/v1/books/:id/detect-all", method: "POST" },
      { path: "/api/v1/books/:id/draft", method: "POST", body: { wordCount: 800 } },
      // 718 号：面板族尾批三路由回收（3 条目 7→4）。style-binding GET 基线
      // （binding:null 双端）+ PUT 空载荷 400（profileName required 双端同
      // 护栏，非 GET 状态码口径）；hybrid-search/fanfic refresh 空载荷 400
      // 同护栏（query/sourceText required）。
      "/api/v1/books/:id/style-binding",
      // PUT 探针载荷=profileName 在而 profile 缺失 → 双端 404 同构（profileName
      // 缺失的空载荷会打 TS untyped 400 vs Rust typed-extractor 422 的错误
      // 协议差伪影——705 号同类，备案不走该探针）。
      { path: "/api/v1/books/:id/style-binding", method: "PUT", body: { profileName: "probe-missing" } },
      { path: "/api/v1/books/:id/hybrid-search", method: "POST", body: {} },
      { path: "/api/v1/books/:id/fanfic/refresh", method: "POST", body: {} },
      // 797 号：变异探针尾批（plan→compose→approve→reject×2，见上文注）——
      // 其后无 GET 基线可污染；plan/compose 的 episode 回滚与 reject 的章节
      // 清空语义差单列为 695 工项。
      { path: "/api/v1/books/:id/plan", method: "POST" },
      { path: "/api/v1/books/:id/compose", method: "POST" },
      { path: "/api/v1/books/:id/chapters/1/approve", method: "POST" },
      { path: "/api/v1/books/:id/chapters/1/reject", method: "POST" },
      { path: "/api/v1/books/:id/chapters/2/reject", method: "POST" },
    ];
    console.log("[diff] ═══ 695 三域活体分歧报告（迁移进度度量）═══");
    let sharedDiffs = 0;
    let sharedCompared = 0;
    for (const endpointEntry of SHARED_FACE) {
      const endpoint = typeof endpointEntry === "string" ? endpointEntry : endpointEntry.path;
      const probeMethod = typeof endpointEntry === "string" ? "GET" : (endpointEntry.method ?? "GET");
      // 705 号：body 支持——快乐路径探针（避开 TS untyped json() 500 vs Rust
      // typed-extractor 422 的错误协议差伪影，见 SHARED_FACE 表内备案）。
      const probeInit = typeof endpointEntry === "object" && endpointEntry.body !== undefined
        ? {
          method: probeMethod,
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(endpointEntry.body),
        }
        : { method: probeMethod };
      // 705 号：动态段以真实 BOOK_ID 实例化——字面 ":id" 会被 2.0 腿
      // INVALID_BOOK_ID 中间件整体拦成 400，book 域共享面此前只对比到
      // 双端 400 错误体（弱证据）；真实 id 让 GET 面做真实数据全 body
      // 对比、写面走 200 快乐路径。:entryId 用 PUT 探针刚播种的条目 id，
      // DELETE 走命中路径（200 落盘删除）而非 404 未命中路径。
      const instShared = (route) => route
        .replaceAll(":id", encodeURIComponent(BOOK_ID ?? "b1"))
        .replaceAll(":entryId", "probe_1")
        .replaceAll(":seriesId", "series_sample");
      const [n, r] = await Promise.all([
        nodeApi(instShared(endpoint), probeInit),
        rustApi(instShared(endpoint), probeInit),
      ]);
      sharedCompared += 1;
      // 与严格比对同口径：prune 规范化（键排序 + VOLATILE 剔除）——
      // 裸 stringify 会把双端序列化键序差异误报为分歧。
      // 698 号：超集键声明——TS 超集（2.0 加法字段，fork 契约面无此键）与
      // Rust 超集（fork 诊断扩展）取交集键对比，超集键打印声明不拦截
      //（stripDeclaredSupersetKeys；958 号起共有键为空=形状全分叉判分歧）。
      // 905 号：接入 WAIVERS 豁免（685 号「集合以模板串为键」同口径——
      // 此前本段无豁免机制，quality-trend 的字段级豁免从未命中，每跑报
      // ✗ 分叉即此；命中后结构面纳入比对、仅豁免字段剪除）。
      const sharedWaiverPaths = WAIVERS.get(endpoint)?.paths ?? [];
      const pn = pruneWaivedPaths(prune(n.body), sharedWaiverPaths);
      const pr = pruneWaivedPaths(prune(r.body), sharedWaiverPaths);
      // 非 GET（写面）探针：状态码对比即可——空载荷的错误体形状属 fork/2.0
      // 错误协议差（495 号 422 对齐面），非契约分歧；GET 面保持全 body 对比。
      // 710 号：statusOnly 标记=二进制容器面（gzip/tar）扩展——双腿压缩器不同，
      // 字节级 body 对比不可行，与严格模式 STATUS_ONLY_ENDPOINTS（686 号）同口径。
      // 958 号：fullBody 标记=非 GET 探针显式选入**严格**全 body 对比（不做超集键
      // 剥离——响应确定且双端契约同形的计算面，如 mock 回显锁定的 style/analyze）。
      const statusOnly = typeof endpointEntry === "object" && endpointEntry.statusOnly === true;
      const fullBody = typeof endpointEntry === "object" && endpointEntry.fullBody === true;
      const { cn, cr, declaredKeys, shapeDisjoint } = fullBody
        ? { cn: pn, cr: pr, declaredKeys: "", shapeDisjoint: false }
        : stripDeclaredSupersetKeys(pn, pr);
      const same = (probeMethod === "GET" || fullBody) && !statusOnly
        ? n.status === r.status && !shapeDisjoint && JSON.stringify(cn) === JSON.stringify(cr)
        : n.status === r.status;
      if (same) {
        console.log(`✓ 共享面 ${endpoint}（${n.status}）${declaredKeys}`);
      } else {
        sharedDiffs += 1;
        const fork = shapeDisjoint ? "共有键为空（形状全分叉）" : firstDiffPath(cn, cr) ?? "?";
        console.log(`✗ 共享面 ${endpoint}：状态 node=${n.status} rust=${r.status}${n.status === r.status ? `；首个分叉：${fork}` : ""}${declaredKeys}`);
        console.log(`    node : ${JSON.stringify(shapeDisjoint ? pn : cn).slice(0, BODY_PREVIEW)}`);
        console.log(`    rust : ${JSON.stringify(shapeDisjoint ? pr : cr).slice(0, BODY_PREVIEW)}`);
      }
    }

    // ② fork-only 域（Rust 有/TS 404 = 声明确认；TS 200 = 迁移进展；双缺 = Rust 回归）
    // 707 号：timeline 域 + series 域回收第五批移出 7 条（36→29）；
    // 708 号 radar 两面、709 号 review-mode 双条目、710 号 backup 双条目续收（→23）；
    // 713 号导演域双条目 + context-meter 单条目续收（→20）；
    // 714 号章节管线五条目续收（approve/reject/plan/compose/repair-state →15；
    // 715 号 consolidate 单条目续收（story-markdown/hook-lifecycle/hook-policy/
    // hook-promotion 四 util 连片恢复 + ConsolidatorAgent →14）；
    // 718 号面板族尾批三条目续收（style-binding/hybrid-search/fanfic refresh
    // →4）。**fork-only 有界面全部清偿**（707-718 十二批 36→4）。
    // 719 号：余 4 条正式豁免裁决（逐条理由备查，非「低优先待办」）——
    //   ① /api/v1/debug/tools：Rust 超集声明域（fork chat tool-catalog 对跑
    //     面；2.0 工具目录走 harness 体系无此 HTTP 面，零 UI 消费方）——豁免。
    //   ② /api/v1/health：Rust loopback-guard 内部面；2.0 健康面由
    //     /api/v1/doctor 承担（超集等价）——豁免（等价面在位）。
    //   ③ /api/v1/interaction/session：交互影游惰性建会话面；2.0 影游创作走
    //     agent sessionKind（sessionKind="interactive-film-authoring"），
    //     fork HTTP 面无 UI 消费方——豁免（2.0 harness 会话面覆盖）。
    //   ④ /api/v1/prompt-packs：fork 提示包库 HTTP 面；studio 全仓 grep 零
    //     UI 消费方（708/709 号两次跳过先例）——豁免（零消费方；若后续
    //     提示包产品化再接管）。
    // 豁免≠删除：Rust 面保留原样（产品引擎功能不受影响）；TS 侧不接管；
    // fork-only 域表保留此 4 条作为声明域常驻哨（漂移行活体监测 Rust 回归）。
    // 1662 号：prompt-packs 族双端同构（TS 回退腿接管）——移出 fork-only 表。
    const FORK_ONLY_ROUTES = [
      "/api/v1/debug/tools",
      "/api/v1/health", "/api/v1/interaction/session",
    ];
    let forkOnlyConfirmed = 0;
    const forkOnlyDrift = [];
    for (const route of FORK_ONLY_ROUTES) {
      const [tsP, rP] = await Promise.all([
        probe(`http://127.0.0.1:${nodePort}`, route),
        probe(`http://127.0.0.1:${rustPort}`, route),
      ]);
      const tsStatus = typeof tsP === "number" ? tsP : tsP.status;
      const rustStatus = typeof rP === "number" ? rP : rP.status;
      if (rustStatus >= 200 && rustStatus < 500 && tsStatus === 404) forkOnlyConfirmed += 1;
      else if (tsStatus !== 404) forkOnlyDrift.push(`${route}: ts=${tsStatus} rust=${rustStatus}（TS 已复活=迁移进展）`);
      else forkOnlyDrift.push(`${route}: ts=404 rust=404（双缺=Rust 面回归，须查）`);
    }

    // ③ 上游新增域（TS 有/Rust 404 = 声明确认；Rust 200 = 迁移进展；双缺 = TS 回归）
    // 动态 :id 用父集合真实首 id（TS /works、/episodes 各取一枚；空集合回退静态声明）。
    const firstId = async (path) => {
      const body = await nodeApi(path).then((r) => r.body).catch(() => null);
      return body?.works?.[0]?.id ?? body?.episodes?.[0]?.id ?? null;
    };
    const realWorkId = await firstId("/api/v1/works");
    const realEpisodeId = await firstId("/api/v1/episodes");
    const UPSTREAM_NEW_ROUTES = [
      "/api/v1/works", "/api/v1/works/:id", "/api/v1/works/:id/artifacts",
      "/api/v1/episodes", "/api/v1/episodes/:id",
      "/api/v1/profiles", "/api/v1/profiles/:id",
      "/api/v1/projects/:id/preview/html",
      "/api/v1/skills/:skillId/documents",
      "/api/v1/works/:id/artifacts/:artifactId/revisions/:revisionId",
      "/api/v1/works/:id/artifacts/:artifactId/revisions/:revisionId/adopt",
    ];
    let upstreamNewConfirmed = 0;
    const upstreamNewDrift = [];
    let upstreamNewDeclared = 0;
    for (const route of UPSTREAM_NEW_ROUTES) {
      // 深链段（:artifactId/:revisionId）无真实工件必双 404——静态声明不计数，
      // 随迁移面验收（有真实 works 后本探测自然可确认）。
      if (route.includes(":artifactId") || route.includes(":revisionId")) {
        upstreamNewDeclared += 1;
        continue;
      }
      const resolved = route
        .replaceAll(":id", encodeURIComponent(realWorkId ?? realEpisodeId ?? "probe-placeholder"));
      const [tsP, rP] = await Promise.all([
        probe(`http://127.0.0.1:${nodePort}`, resolved),
        probe(`http://127.0.0.1:${rustPort}`, resolved),
      ]);
      const tsStatus = typeof tsP === "number" ? tsP : tsP.status;
      const tsRouteMissing = typeof tsP === "object" && tsP.routeLevel404 === true;
      const rustStatus = typeof rP === "number" ? rP : rP.status;
      if (tsStatus >= 200 && tsStatus < 500 && rustStatus === 404) upstreamNewConfirmed += 1;
      else if (rustStatus !== 404) upstreamNewDrift.push(`${route}: ts=${tsStatus} rust=${rustStatus}（Rust 已跟进=迁移进展）`);
      else if (tsRouteMissing) upstreamNewDrift.push(`${route}: ts=404(路由缺失) rust=404（TS 面回归，须查）`);
      else upstreamNewConfirmed += 1; // TS 404 typed = 路由在位、资源缺失（空集合常态）
    }

    // ── 884 号 M1b：works 域活体对比（923 行「随迁移面验收」兑现）────────
    // Rust 腿已接线 works/episodes/profiles GET 全域 + adopt：works 域从上游
    // 新增「声明确认」升级为逐端点归一化深比对。前提 = walkthrough-fixture
    // §2.9 双腿同源播种（walk-diff work 双版本 artifact + ep-walkdiff-1）。
    // 归一化：episode 随机 id（episode-<uuid>）与事件时间戳为腿内随机量；
    // work.json 的 createdAt/updatedAt 为固定夹具值，走 VOLATILE 剪除。
    const episodePlaceholder = (node) => {
      if (typeof node === "string") {
        return node.replace(/episode-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g, "$EPISODE");
      }
      if (Array.isArray(node)) return node.map(episodePlaceholder);
      if (node && typeof node === "object") {
        const out = {};
        for (const [key, value] of Object.entries(node)) {
          if (key === "startedAt" || key === "completedAt") {
            out[key] = "$TIME";
            continue;
          }
          out[key] = episodePlaceholder(value);
        }
        return out;
      }
      return node;
    };
    // 夹具不对称备案：node 腿 fixture 独跑 migrateLegacyWorks（§2.5 对称深播）
    // → /works 全集 node 多出 legacy 迁移工作（镜花水月等）；rust 腿仅 §2.9
    // 对称播种（walk-diff）。活体对比锚定对称夹具 walk-diff：列表面比对称子集
    //（全集差异=夹具差异非引擎差异），深链全用 walk-diff。
    const worksWorkId = "walk-diff";
    const WORKS_PROBE_PROFILE = {
      version: 2, id: "work-probe", title: "差分探针", description: "",
      capabilityIds: ["workspace"], requiredSkillIds: [], recommendedSkillIds: [],
      artifactKinds: [],
      confirmation: { inferredMutation: "execute", explicitRecoverableMutation: "execute", destructiveMutation: "confirm" },
      artifactSchemas: {}, qualityCriteria: [], production: {},
    };
    const WORKS_PROBE_PROFILE_TITLE_OVERRIDE = { ...WORKS_PROBE_PROFILE, title: "差分探针（改题）" };
    const SUBSETS = {
      works: (body) => (body && Array.isArray(body.works)
        ? { works: body.works.filter((work) => work?.id === worksWorkId) }
        : body),
      profiles: (body) => (body && Array.isArray(body.profiles)
        ? { profiles: body.profiles.filter((profile) => profile?.id === "work-probe") }
        : body),
    };
    const WORKS_LIVE_ROUTES = [
      { method: "GET", path: "/api/v1/works", subset: "works" },
      { method: "GET", path: `/api/v1/works/${encodeURIComponent(worksWorkId)}` },
      { method: "GET", path: `/api/v1/works/${encodeURIComponent(worksWorkId)}/artifacts` },
      // 深链：夹具 outline r2（快照固定 checksum）→ content 面逐字节等价
      { method: "GET", path: `/api/v1/works/${encodeURIComponent(worksWorkId)}/artifacts/outline/revisions/r2` },
      // 列表面用 workId 过滤（全集含 node-only legacy 迁移工作）
      { method: "GET", path: `/api/v1/episodes?workId=${encodeURIComponent(worksWorkId)}` },
      // 固定夹具 episode（非列表首项——adopt 会插入 NOW 时间戳新 episode）
      { method: "GET", path: "/api/v1/episodes/ep-walkdiff-1" },
      { method: "GET", path: "/api/v1/profiles" },
      // 885 号 M2：profiles 写面活体（双腿各播同一探针 → 写后归并对比）
      { method: "POST", path: "/api/v1/profiles", body: WORKS_PROBE_PROFILE, label: "POST profiles(探针)" },
      { method: "GET", path: "/api/v1/profiles", subset: "profiles", label: "GET profiles(含探针)" },
      { method: "PUT", path: "/api/v1/profiles/work-probe", body: WORKS_PROBE_PROFILE_TITLE_OVERRIDE, label: "PUT profiles(探针改题)" },
      { method: "POST", path: "/api/v1/profiles", body: WORKS_PROBE_PROFILE, label: "POST profiles(重名→409)" },
      // adopt：夹具工件路径为 artifacts/outline（非 source/）→ 双端同因失败
      //（ARTIFACT_DERIVED → 500 INTERNAL_ERROR 固定文案），对比 = 状态码 + 错误面
      { method: "POST", path: `/api/v1/works/${encodeURIComponent(worksWorkId)}/artifacts/outline/revisions/r2/adopt`, body: { expectedCurrentRevisionId: "r2" } },
    ];
    let worksCompared = 0;
    let worksDiffs = 0;
    const worksLive = [];
    for (const spec of WORKS_LIVE_ROUTES) {
      const init = spec.body
        ? { method: spec.method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(spec.body) }
        : { method: spec.method };
      const [nodeRes, rustRes] = await Promise.all([
        nodeApi(spec.path, init).catch(() => null),
        rustApi(spec.path, init).catch(() => null),
      ]);
      const label = spec.label ?? `${spec.method} ${spec.path}`;
      if (!nodeRes || !rustRes) {
        worksDiffs += 1;
        worksLive.push(`✗ ${label}：双腿探测失败（node=${nodeRes ? "ok" : "fail"} rust=${rustRes ? "ok" : "fail"}）`);
        continue;
      }
      worksCompared += 1;
      const subset = spec.subset ? SUBSETS[spec.subset] : null;
      const nodeBody = subset ? subset(nodeRes.body ?? null) : (nodeRes.body ?? null);
      const rustBody = subset ? subset(rustRes.body ?? null) : (rustRes.body ?? null);
      const statusEqual = nodeRes.status === rustRes.status;
      const bodyEqual = JSON.stringify(prune(episodePlaceholder(nodeBody)))
        === JSON.stringify(prune(episodePlaceholder(rustBody)));
      if (statusEqual && bodyEqual) {
        worksLive.push(`✓ ${label} → ${nodeRes.status}（归一化深比对一致）`);
      } else {
        worksDiffs += 1;
        worksLive.push(`✗ ${label} → node=${nodeRes.status} rust=${rustRes.status}${statusEqual ? "｜body 分歧：" + JSON.stringify({ node: prune(episodePlaceholder(nodeBody)), rust: prune(episodePlaceholder(rustBody)) }).slice(0, BODY_PREVIEW) : ""}`);
      }
    }
    for (const line of worksLive) console.log(`[diff] [works 活体] ${line}`);

    console.log(`[diff] ── 度量：共享面 ${sharedCompared} 对比 / ${sharedDiffs} 分歧；fork-only ${forkOnlyConfirmed}/${FORK_ONLY_ROUTES.length} 声明确认；上游新增 ${upstreamNewConfirmed}/${UPSTREAM_NEW_ROUTES.length - upstreamNewDeclared} 声明确认（+${upstreamNewDeclared} 深链静态声明）；works 活体 ${worksCompared - worksDiffs}/${worksCompared} 对比 / ${worksDiffs} 分歧（884 M1b）`);
    for (const d of forkOnlyDrift) console.log(`[diff] [fork-only 漂移] ${d}`);
    for (const d of upstreamNewDrift) console.log(`[diff] [上游新增 漂移] ${d}`);
    console.log("[diff] [695 豁免记账] fork 契约全量字节级对跑待 Rust 2.0 迁移落地后自动恢复（688 号 §五）；");
    console.log("[diff] [695 豁免记账] 共享面分歧=真实迁移工项；两域漂移行=进度信号（复活/跟进）或回归（双缺）。");
    // 792 号：legacy 通道在报告模式下照常跑（腿对称、纯读——与模式无关）。
    await runLegacyChannel();
    // R47/1640 号：search 通道同径（纯文件播种+纯读，双模式接线）。
    await runSearchChannel();
    throw new ProbeEarlyExit("695 三域活体分歧报告收尾（豁免记账 exit 0）");
  }

  // ── 写后读对照（490 号）：481 号静态 body 审计的活体升级——变更端点
  // 双端写入同一载荷，断言状态码一致；持久化等价随后由 GET 差分面覆盖。
  const WRITE_SET = [
    ["/api/v1/task-routing", { routing: { defaults: { model: "lm-mock-model" }, tasks: { writing: { model: "m-w" } } } }],
    [`/api/v1/books/${BOOK}/codex`, { cards: [{ id: "card_wen", kind: "character", name: "苏檀", summary: "镜宗外门新晋弟子，随身碎镜。", facts: ["佩带母亲遗留碎镜"] }] }],
    [`/api/v1/books/${BOOK}/anti-ai-rules`, { rules: [{ id: "rule_probe", type: "phrase", pattern: "须发皆张", isRegex: false, severity: "warning", message: "避免使用陈词套语「须发皆张」。", enabled: true }] }],
    [`/api/v1/books/${BOOK}/experience`, { entries: [{ id: "exp_probe", chapter: 0, kind: "technique", text: "冷开场探针：环境先于人声。", enabled: true, createdAt: "2026-09-16T00:00:00.000Z" }] }],
    [`/api/v1/books/${BOOK}/timeline-auto-beats`, { enabled: true }],
    [`/api/v1/books/${BOOK}/best-of-n`, { enabled: true, candidates: 3, minScore: 70 }],
    [`/api/v1/books/${BOOK}/chapter-review-mode`, { mode: "manual" }],
    [`/api/v1/books/${BOOK}/series-id`, { seriesId: null }],
  ];
  // 错误面契约（495 号）：非法载荷双端一致 422——Rust typed-extractor 拒绝 /
  // TS 显式校验（此前 node=500 vs rust=422 分歧，已对齐）。
  const ERROR_FACE = [
    [`/api/v1/books/${BOOK}/experience`, { entries: [{ id: "bad_probe", kind: "technique" }] }],
  ];
  for (const [path, body] of ERROR_FACE) {
    const payload = JSON.stringify(body);
    const nodeStatus = (await nodeApi(path, { method: "PUT", headers: { "Content-Type": "application/json" }, body: payload })).status;
    const rustStatus = (await rustApi(path, { method: "PUT", headers: { "Content-Type": "application/json" }, body: payload })).status;
    compared += 1;
    if (nodeStatus === rustStatus && nodeStatus === 422) {
      console.log(`✓ PUT ${path} 非法载荷双端 422`);
    } else {
      divergences += 1;
      console.log(`✗ PUT ${path} 非法载荷：node=${nodeStatus} rust=${rustStatus}（期望双端 422）`);
    }
  }

  // ── DELETE 面对照（502 号）：单条删除后读面等价 ──
  // experience：PUT 两条 → DELETE 一条 → 双端 GET 均只剩保留条；
  const expPath = `/api/v1/books/${BOOK}/experience`;
  const expEntries = {
    entries: [
      { id: "exp_del", chapter: 0, kind: "technique", text: "待删除探针条目。", enabled: true, createdAt: "2026-09-16T00:00:00.000Z" },
      { id: "exp_keep", chapter: 0, kind: "hook", text: "保留探针条目：章末钩回落。", enabled: true, createdAt: "2026-09-16T00:00:00.000Z" },
    ],
  };
  for (const api of [nodeApi, rustApi]) {
    await api(expPath, { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify(expEntries) });
  }
  const delExp = async (base) => {
    const res = await fetchT(`${base}${expPath}/exp_del`, { method: "DELETE" });
    return res.status;
  };
  compared += 1;
  {
    const s1 = await delExp(`http://127.0.0.1:${nodePort}`);
    const s2 = await delExp(`http://127.0.0.1:${rustPort}`);
    if (s1 === s2 && s1 < 400) {
      console.log(`✓ DELETE ${expPath}/exp_del（双端 ${s1}）`);
    } else {
      divergences += 1;
      console.log(`✗ DELETE ${expPath}/exp_del：node=${s1} rust=${s2}`);
    }
  }

  // asset-library：PUT 单资产 → DELETE → 双端 GET 均回到种子态
  const assetPath = "/api/v1/asset-library/world-sample/assets";
  const probeAsset = { asset: { id: "probe_ws", kind: "world-sample", name: "差分探针世界样本", body: "探针正文", expectations: [], taboos: [], samples: [] } };
  for (const api of [nodeApi, rustApi]) {
    await api(assetPath, { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify(probeAsset) });
  }
  {
    const s1 = (await fetchT(`http://127.0.0.1:${nodePort}${assetPath}/probe_ws`, { method: "DELETE" })).status;
    const s2 = (await fetchT(`http://127.0.0.1:${rustPort}${assetPath}/probe_ws`, { method: "DELETE" })).status;
    compared += 1;
    if (s1 === s2 && s1 < 400) {
      console.log(`✓ DELETE ${assetPath}/probe_ws（双端 ${s1}）`);
    } else {
      divergences += 1;
      console.log(`✗ DELETE ${assetPath}/probe_ws：node=${s1} rust=${s2}`);
    }
  }

  for (const [path, body] of WRITE_SET) {
    const payload = JSON.stringify(body);
    const nodeStatus = (await nodeApi(path, { method: "PUT", headers: { "Content-Type": "application/json" }, body: payload })).status;
    const rustStatus = (await rustApi(path, { method: "PUT", headers: { "Content-Type": "application/json" }, body: payload })).status;
    compared += 1;
    if (nodeStatus === rustStatus && nodeStatus < 400) {
      console.log(`✓ PUT ${path}（${nodeStatus}）`);
    } else {
      divergences += 1;
      console.log(`✗ PUT ${path}：状态码分歧 node=${nodeStatus} rust=${rustStatus}`);
    }
  }

  for (const endpoint of ENDPOINTS) {
    // 685 号：动态占位按腿解析（$TRANSLATION 等 id 非确定端点）——waiver/
    // TEXT/STATUS 集合仍以模板串为键。
    const [nodePath, rustPath] = await Promise.all([
      resolveDynamicPath(nodePort, endpoint),
      resolveDynamicPath(rustPort, endpoint),
    ]);
    if (!nodePath || !rustPath) {
      console.log(`- ${endpoint}：动态占位解析失败（创建面缺依赖），跳过`);
      continue;
    }
    let nodeRes = await nodeApi(nodePath);
    let rustRes = await rustApi(rustPath);
    // 685 号：$TRANSLATION 端点的响应体内嵌双腿各自的翻译项目 id（章节
    // source/translated 相对路径前缀）——语义自洽的纯身份值，替换为 %TID% 再比。
    if (endpoint.includes("$TRANSLATION")) {
      const scrub = (res, port) => {
        const tid = resolvedTranslationIds.get(port);
        if (!tid) return res;
        const text = res.text.split(tid).join("%TID%");
        let body = null;
        try { body = JSON.parse(text); } catch { /* 非 JSON 面 */ }
        return { ...res, text, body };
      };
      nodeRes = scrub(nodeRes, nodePort);
      rustRes = scrub(rustRes, rustPort);
    }
    if (nodeRes.status === 404 && rustRes.status === 404) {
      console.log(`- ${endpoint}：双端 404，跳过`);
      continue;
    }
    if (nodeRes.status !== rustRes.status) {
      console.log(`✗ ${endpoint}：状态码分歧 node=${nodeRes.status} rust=${rustRes.status}`);
      divergences += 1;
      compared += 1;
      continue;
    }
    // 684 号：文本契约面——归一化换行后逐字节比对（导出正文双端夹具同源）。
    if (TEXT_ENDPOINTS.has(endpoint)) {
      compared += 1;
      const a = nodeRes.text.replace(/\r\n/g, "\n").trimEnd();
      const b = rustRes.text.replace(/\r\n/g, "\n").trimEnd();
      if (a === b) {
        console.log(`✓ TEXT ${endpoint}（${nodeRes.status}，${a.length}B 逐字节一致）`);
      } else {
        divergences += 1;
        const la = a.split("\n");
        const lb = b.split("\n");
        const at = la.findIndex((line, i) => line !== lb[i]);
        console.log(`✗ TEXT ${endpoint}：首处分叉行 #${at + 1}`);
        console.log(`    node=${JSON.stringify(la[at] ?? "").slice(0, 200)}`);
        console.log(`    rust=${JSON.stringify(lb[at] ?? "").slice(0, 200)}`);
      }
      continue;
    }
    // 684 号：二进制容器面——只锁状态码 + content-type（gzip/tar 内部时间戳
    // 与压缩序天然非确定，字节级比对不可行；持久化内容等价由工件树差分覆盖）。
    if (STATUS_ONLY_ENDPOINTS.has(endpoint)) {
      compared += 1;
      const ct = (r) => (r.contentType ?? "").split(";")[0].trim();
      const nonEmpty = nodeRes.text.length > 0 && rustRes.text.length > 0;
      if (ct(nodeRes) === ct(rustRes) && nonEmpty) {
        console.log(`✓ STATUS-ONLY ${endpoint}（${nodeRes.status}，ct=${ct(nodeRes)}，bytes node=${nodeRes.text.length}/rust=${rustRes.text.length}）`);
      } else {
        divergences += 1;
        console.log(`✗ STATUS-ONLY ${endpoint}：node=${nodeRes.status}/${ct(nodeRes)} rust=${rustRes.status}/${ct(rustRes)} nonEmpty=${nonEmpty}`);
      }
      continue;
    }
    // asset-library 双端数组排序语义不同（node 按 id、rust 按定义序）——按 id 归一。
    let nodeBody = nodeRes.body;
    let rustBody = rustRes.body;
    if (endpoint.startsWith("/api/v1/asset-library/")) {
      const sortAssets = (o) => {
        if (o && Array.isArray(o.assets)) {
          return { ...o, assets: [...o.assets].sort((x, y) => String(x.id).localeCompare(String(y.id))) };
        }
        return o;
      };
      nodeBody = sortAssets(nodeBody);
      rustBody = sortAssets(rustBody);
    }
    // 684 号：truth 列表面归一化——①`runtime/` 工作产物为 node-only 备案
    // 不对称（工件树差分同源备案）②`.json` 条目 preview 是 200 字符截断的
    // 内部持久化原文：序列化风格（键序/默认键/信封）双端不同且截断后不可
    // 语义解析——内容等价由各自 API 面端点（anti-ai-rules/codex 等）锁定，
    // 此处只比文件名在场性 ③md/yaml 条目 name+size+preview 全量比对
    // ④readdir 序不稳定，按 name 排序后比对。
    if (endpoint === `/api/v1/books/${BOOK}/truth`) {
      const normalizeTruth = (o) => ({
        files: (o?.files ?? [])
          .filter((f) => !String(f.name).startsWith("runtime/"))
          .map((f) => (String(f.name).endsWith(".json") ? { name: f.name } : f))
          .sort((x, y) => String(x.name).localeCompare(String(y.name))),
      });
      nodeBody = normalizeTruth(nodeBody);
      rustBody = normalizeTruth(rustBody);
    }
    const waiver = WAIVERS.get(endpoint);
    const aNode = pruneWaivedPaths(prune(nodeBody), waiver?.paths ?? []);
    const aRust = pruneWaivedPaths(prune(rustBody), waiver?.paths ?? []);
    const a = JSON.stringify(aNode);
    const b = JSON.stringify(aRust);
    compared += 1;
    if (a === b) {
      console.log(`✓ ${endpoint}`);
    } else {
      divergences += 1;
      console.log(`✗ ${endpoint}：归一化后不一致`);
      console.log(`    首个分叉：${firstDiffPath(aNode, aRust) ?? "?"}`);
      console.log(`    node=${a.slice(0, 260)}`);
      console.log(`    rust=${b.slice(0, 260)}`);
    }
  }
  // ── resync POST 活体对照（518 号：483 架构分歧备案的差分器实证面）──
  // fixture 已跑过一次 resync/1（walkthrough-fixture 步骤 3），此处第二次 POST
  // 兼职验证幂等性。归一化：auditResult.summary 文案双端各自实现（剥）；
  // tokenUsage / lengthTelemetry 保存在性、剥 LLM 计数内部值（prompt 模板
  // 毫级差异会进计数）；contextTrace 为 TS 独有字段（剥）。
  {
    // 探针钉最新持久化章（fixture write-next 已生成 ch2）：TS 侧有
      // "仅最新章可同步"守卫，resync 非 latest 直接 500——探针走 latest 面。
      const resyncPath = `/api/v1/books/${BOOK}/resync/2`;
    const nodeRes = await nodeApi(resyncPath, { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" });
    const rustRes = await rustApi(resyncPath, { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" });
    compared += 1;
    if (nodeRes.status !== rustRes.status || nodeRes.status >= 400) {
      divergences += 1;
      console.log(`✗ POST ${resyncPath}：状态码 node=${nodeRes.status} rust=${rustRes.status}`);
      if (nodeRes.body && typeof nodeRes.body === "object") console.log(`    node body=${JSON.stringify(nodeRes.body).slice(0, 300)}`);
      if (rustRes.body && typeof rustRes.body === "object") console.log(`    rust body=${JSON.stringify(rustRes.body).slice(0, 300)}`);
    } else {
      const presence = (v) => (v === undefined || v === null ? null : "object");
      const normalize = (o) => {
        if (!o || typeof o !== "object") return o;
        const { tokenUsage, lengthTelemetry, contextTrace, auditResult, ...rest } = o;
        return {
          ...rest,
          auditResult: auditResult && typeof auditResult === "object"
            ? { passed: auditResult.passed ?? null, issues: auditResult.issues ?? [] }
            : presence(auditResult),
          tokenUsage: presence(tokenUsage),
          lengthTelemetry: presence(lengthTelemetry),
        };
      };
      // prune：键序归一 + VOLATILE 剥离——双端序列化键序不同（node 契约序
      // vs rust 结构体序），内容一致时裸 stringify 也会假分叉。
      const a = JSON.stringify(prune(normalize(nodeRes.body)));
      const b = JSON.stringify(prune(normalize(rustRes.body)));
      if (a === b) {
        console.log(`✓ POST ${resyncPath}（${nodeRes.status}，响应形状归一后一致；二次调用幂等）`);
      } else {
        divergences += 1;
        console.log(`✗ POST ${resyncPath}：归一化后不一致`);
        console.log(`    首个分叉：${firstDiffPath(normalize(nodeRes.body), normalize(rustRes.body)) ?? "?"}`);
        console.log(`    node=${a.slice(0, 300)}`);
        console.log(`    rust=${b.slice(0, 300)}`);
      }
      // 豁免面缩小复核：resync 关联三端点做无豁免裸比对（信息输出，不计数）。
      // promises/roster-candidates 豁免已随 519 修复撤销；context-lens 仍按
      // 519 裁决备案装配留痕差异（chapters 长度分叉为预期）。
      for (const endpoint of [`/api/v1/books/${BOOK}/promises`, `/api/v1/books/${BOOK}/context-lens`, `/api/v1/books/${BOOK}/roster-candidates`]) {
        const n = await nodeApi(endpoint);
        const r = await rustApi(endpoint);
        const an = JSON.stringify(prune(n.body));
        const br = JSON.stringify(prune(r.body));
        if (an === br) {
          console.log(`[diff] 豁免复核 ${endpoint}：裸比对一致 ✓`);
        } else {
          console.log(`[diff] 豁免复核 ${endpoint}：无豁免 ✗ 首个分叉：${firstDiffPath(prune(n.body), prune(r.body)) ?? "?"}`);
        }
      }
    }
  }

  // ── hybrid-search POST 活体对照（520 号：G1/349 混合召回投影消费面）──
  // 无 embedding 配置 → 双端 mode=fts5-fallback；BM25/RRF 分数为浮点，
  // 归一化仅比 id 序与 mode（分数面受实现精度影响，非契约）。
  {
    const searchPath = `/api/v1/books/${BOOK}/hybrid-search`;
    const searchBody = JSON.stringify({ query: "苏檀 碎镜", k: 5 });
    const nodeRes = await nodeApi(searchPath, { method: "POST", headers: { "Content-Type": "application/json" }, body: searchBody });
    const rustRes = await rustApi(searchPath, { method: "POST", headers: { "Content-Type": "application/json" }, body: searchBody });
    compared += 1;
    // 520 号：BM25 打分/次序随双端分词实现波动（lens rank 同型备案）——
    // 契约面 = mode + top 命中 + 双端交集（排序无关）；各自边缘命中输出观察。
    const idsOf = (o) => (o?.fts ?? []).map((h) => h.id);
    const nodeIds = idsOf(nodeRes.body);
    const rustIds = idsOf(rustRes.body);
    const a = JSON.stringify({ mode: nodeRes.body?.mode, top: nodeIds[0] ?? null, inter: nodeIds.filter((id) => rustIds.includes(id)).sort() });
    const b = JSON.stringify({ mode: rustRes.body?.mode, top: rustIds[0] ?? null, inter: rustIds.filter((id) => nodeIds.includes(id)).sort() });
    const onlyNode = nodeIds.filter((id) => !rustIds.includes(id));
    const onlyRust = rustIds.filter((id) => !nodeIds.includes(id));
    if (onlyNode.length || onlyRust.length) {
      console.log(`[diff] hybrid-search 边缘命中（BM25 排序抖动备案）：仅 node=[${onlyNode}] 仅 rust=[${onlyRust}]`);
    }
    console.log(`[diff][hs] a=${a}`);
    console.log(`[diff][hs] b=${b}`);
    // 528 号：BM25 分数绝对值观察（非契约，永久豁免定性）。双端公式同源
    // （FTS5 bm25(fts, 5.0, 1.0) 同参数），活体实测双端分差呈**恒定比例因子**
    // （node/rust ≈ 1.1646，各命中一致）——单一全局常数差（SQLite 版本间 bm25
    // 内部常量），单调缩放不影响排序与交集；若 df/avgdl 统计不同则各命中比例
    // 会发散，实测不发散即排除。token 序 CLDR 微差由 521 golden 向量锁主流面。
    // 排序一致性由交集契约覆盖；此处仅观察输出，不计数。
    const scoresOf = (o) => JSON.stringify((o?.fts ?? []).map((h) => [h.id, Number((h.score ?? 0).toFixed(4))]));
    console.log(`[diff][hs] score node=${scoresOf(nodeRes.body)} rust=${scoresOf(rustRes.body)}`);
    if (nodeRes.status === rustRes.status && nodeRes.status < 400 && a === b) {
      console.log(`✓ POST ${searchPath}（${nodeRes.status}，mode=${nodeRes.body?.mode}，fts 命中序一致）`);
    } else {
      divergences += 1;
      console.log(`✗ POST ${searchPath}：node=${nodeRes.status} rust=${rustRes.status}`);
      console.log(`    node=${JSON.stringify(nodeRes.body)?.slice(0, 240)}`);
      console.log(`    rust=${JSON.stringify(rustRes.body)?.slice(0, 240)}`);
    }
  }

  // ── 落盘工件内容面对照（522 号：API 响应面之下的内容面）──
  // mock 确定性下双端正文/真相/结构化 state 应一致；memory.db（二进制+WAL 态）、
  // audit_drift（时间线敏感）、runtime 留痕（trace/run/context 含耗时与时戳）豁免。
  {
    const bookDirOf = (root) => join(root, "books", decodeURIComponent(BOOK));
    const isVolatile = (rel) =>
      rel.startsWith("story/memory.db")
      || rel === "story/audit_drift.md"
      || rel.endsWith(".trace.json")
      || rel.endsWith(".run.json")
      || rel.endsWith(".context.json");
    const walkFiles = (dir, prefix = "") => {
      const out = [];
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
        if (entry.isDirectory()) out.push(...walkFiles(join(dir, entry.name), rel));
        else out.push(rel);
      }
      return out.sort();
    };
    const sortKeys = (v) => (Array.isArray(v) ? v.map(sortKeys)
      : v && typeof v === "object" ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, sortKeys(v[k])]))
      : v);
    // 525 号：非契约噪声归一。
    // ① runtime plan/intent 里的绝对 root 路径（双腿 tmp 目录天然不同）；
    // ② yaml 行首缩进（TS yaml 序列化两空格 vs serde_yaml 顶层列表——语义等价）。
    const stripVolatileText = (t, root) => t.split(root).join("<root>").split(tmpdir()).join("<tmp>")
      .split("\r\n").join("\n")
      .split("\n").map((l) => l.trim()).filter((l) => l.length > 0).join("\n");
    // 527 号裁决：内容备案清单全量清偿——522 号建立时 7 项备案（尾换行装置
    // 形态/settle tension 注入列/plan 措辞/rule-stack 序列化格式/status_raw
    // 形状），经 523–526 号修复与归一化后活体实测命中归零，清单出清；此后
    // 任何工件内容分歧（归一化后）直接计入 divergences 硬拦截，新分歧原则
    // 上定性修复，不再新增备案。
    const ALLOWED_CONTENT_DIFFS = new Set([]);
    // 527 号裁决（永久备案）：resync 留痕三件套仅 TS 侧产出。intent/plan/
    // rule-stack 在 TS 是 resolveGovernedPlan 的 planner memo 化缓存+人类可读
    // 留痕；Rust write-next 主链同等 memo 已存在（write_next.rs
    // load_persisted_plan 复用跳过 planner LLM），缺失仅影响 resync 后首章
    // write-next 多一次 planner 调用（成本面，非正确性面）+回放留痕缺失。
    // 补齐须给 Rust resync 直写链加 governed plan 阶段=改变 resync 的 LLM
    // 调用面，519 号已裁决 resync 架构维持现状——故永久备案，不清偿。
    const ALLOWED_ONLY_NODE = new Set([
      "story/runtime/chapter-0001.intent.md",
      "story/runtime/chapter-0001.plan.md",
      "story/runtime/chapter-0001.rule-stack.yaml",
    ]);
    const nodeFiles = walkFiles(bookDirOf(roots.node));
    const rustFiles = walkFiles(bookDirOf(roots.rust));
    const nodeCore = nodeFiles.filter((f) => !isVolatile(f));
    const rustCore = rustFiles.filter((f) => !isVolatile(f));
    const nodeSet = new Set(nodeCore);
    const rustSet = new Set(rustCore);
    const onlyNode = nodeCore.filter((f) => !rustSet.has(f));
    const onlyRust = rustCore.filter((f) => !nodeSet.has(f));
    compared += 1;
    // 527 号起工件对照全量硬门禁：内容分歧零备案（清单已清偿出清）；
    // 仅 resync 留痕三件套按 527 裁决永久备案（仅 node 存在性，见上）。
    const unknownOnlyNode = onlyNode.filter((f) => !ALLOWED_ONLY_NODE.has(f));
    const unknownOnlyRust = onlyRust.filter((f) => !ALLOWED_ONLY_NODE.has(f));
    if (unknownOnlyNode.length || unknownOnlyRust.length) {
      divergences += unknownOnlyNode.length + unknownOnlyRust.length;
      console.log(`✗ 落盘工件树（未备案）：仅 node=[${unknownOnlyNode}] 仅 rust=[${unknownOnlyRust}]`);
    } else if (onlyNode.length || onlyRust.length) {
      console.log(`[diff] 落盘工件树（备案）：仅 node=[${onlyNode}] 仅 rust=[${onlyRust}]`);
    } else {
      console.log(`✓ 落盘工件树存在性（${nodeCore.length} 个内容工件双端一致）`);
    }
    let contentDiffs = 0;
    let unexpected = 0;
    for (const rel of nodeCore.filter((f) => rustSet.has(f))) {
      let a = readFileSync(join(bookDirOf(roots.node), rel), "utf-8");
      let b = readFileSync(join(bookDirOf(roots.rust), rel), "utf-8");
      if (rel.endsWith(".json")) {
        // json 归一化：键序差异非契约（TS 对象序 vs serde 结构体序），缺键/值差异才是；
        // ISO 时间戳值归一（双腿独立起引擎，写入时刻天然不同，524 号）。
        const TS_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/;
        const stamp = (v) => (typeof v === "string" && TS_RE.test(v) ? "<ts>" : v);
        const norm = (t) => JSON.stringify(sortKeys(JSON.parse(t)), (k, v) => stamp(v));
        try {
          a = norm(a);
          b = norm(b);
        } catch { /* 非法 json 保持裸文本比 */ }
      } else if (rel.endsWith(".md") || rel.endsWith(".yaml")) {
        a = stripVolatileText(a, roots.node);
        b = stripVolatileText(b, roots.rust);
      }
      if (a !== b) {
        if (ALLOWED_CONTENT_DIFFS.has(rel)) {
          contentDiffs += 1;
          console.log(`[diff] 工件内容分歧（备案）：${rel}`);
        } else {
          unexpected += 1;
          console.log(`✗ 工件内容分歧（未备案）：${rel}（node ${a.length}B / rust ${b.length}B）`);
        }
      }
    }
    if (contentDiffs > 0) {
      console.log(`[diff] 工件内容分歧共 ${contentDiffs} 个（备案清单内）`);
    } else {
      console.log(`✓ 落盘工件内容一致（归一化后；零备案硬门禁）`);
    }
    if (unexpected > 0) {
      divergences += unexpected;
      console.log(`✗ 未备案工件分歧 ${unexpected} 个——先定性修复（527 起内容面零备案）`);
    }
  }

  // 确定性广播触发：directions 端点必广播 director:start + complete|error。
  const trigger = apiFor("", "");
  const triggers = engines.map((engine) =>
    fetch(`http://127.0.0.1:${engine.port}/api/v1/director/directions`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ inspiration: { premise: "SSE 差分探针。", keywords: [] }, count: 2 }),
    }).then((r) => r.text()).catch(() => "fetch-error"),
  );
  await Promise.all(triggers);
  // 宽限期：node 侧 LLM 失败重试/回包可能迟于 rust（492 号观察），留 3s 再停表。
  await new Promise((r) => setTimeout(r, 3000));
  for (const collector of collectors) await collector.stop();

  // ── SSE 事件名集合比对（416 号静态对照的活体升级）──
  const [nodeCol, rustCol] = collectors;
  // 终态归一化（492 号）：directions 触发在双端必有且仅有一个终态事件，
  // 但容错口径不同——TS 对 mock 的 propose 兜底响应报 director:error，
  // Rust 容错空结果报 director:complete。等价类归并后再比集合。
  const normalize = (names) => new Set([...names].map((n) => (n === "director:complete" || n === "director:error" ? "director:terminal" : n)));
  const nodeNames = normalize(nodeCol.names);
  const rustNames = normalize(rustCol.names);
  const onlyNode = [...nodeNames].filter((n) => !rustNames.has(n));
  const onlyRust = [...rustNames].filter((n) => !nodeNames.has(n));
  console.log(`[diff] SSE 事件数：node=${nodeNames.size} rust=${rustNames.size}（director 终态归一等价）`);
  console.log(`[diff] node 事件：${[...nodeCol.names].sort().join(", ")}`);
  console.log(`[diff] rust 事件：${[...rustCol.names].sort().join(", ")}`);
  if (onlyNode.length) console.log(`✗ 仅 node 广播：${onlyNode.join(", ")}`);
  if (onlyRust.length) console.log(`✗ 仅 rust 广播：${onlyRust.join(", ")}`);
  if (onlyNode.length || onlyRust.length) divergences += 1;
  else console.log(`✓ SSE 事件名集合双端一致`);

  // ── 工具目录面差分（R38b/544 号施工图 §2.3；555 号转硬对照）──────────────
  // 双端 debug/tools 裸数组同形（条目 {name, description, parametersSha256}，
  // camelCase；Rust 侧 serde rename_all 550 号潜伏 bug 已修）。对照规则：
  // rust-only 必须空集（硬要求）；node-only 对照豁免表（设计内不对称备案）；
  // 交集逐件 description 逐字 + parametersSha256 相等 + 两键类型守卫。
  {
    // node-only 13 名（555 号活体实测实名；设计内不对称：Rust 不作为 agent
    // 工具注册——agent_route.rs 备案「Rust 走 propose→confirm + 端点」）。逐组 rationale：
    // - 四建书件：chat 会话确认意图一次性件，Rust 侧端点承载（354 号链）；
    // - 六一次性生产件：short/script/storyboard/interactive_film 确认意图件+
    //   短篇翻译+play_start，Rust 侧 play/production 端点承载；
    // - film 三一次性件：draft_structure/connect_choice/remove_node 确认意图
    //   直执件，Rust 侧 film 端点承载。
    const TOOL_CATALOG_ONLY_NODE = new Set([
      "fanfic_create", "continuation_import", "spinoff_create", "imitation_create",
      "short_fiction_run", "translation_create", "script_create",
      "storyboard_create", "interactive_film_create", "play_start",
      "draft_structure", "connect_choice", "remove_node",
    ]);
    // 哈希豁免单件（89 号偏差备案）：generate_cover 的 coverBaseUrl/Endpoint/
    // Model/Size/ApiKeyEnv 五键 Rust 链不支持（Rust json! 刻意未列入，book_edit_
    // tools.rs 备案注释），TS 侧在列——schema 差异是行为面真实缺口的忠实投影，
    // 补齐方向=Rust cover 覆盖链实现后出清。description 仍硬对照。
    const TOOL_CATALOG_HASH_EXEMPT = new Set(["generate_cover"]);
    const toolsOf = async (base) => {
      try {
        const res = await fetchT(`${base}/api/v1/debug/tools`);
        if (!res.ok) return null;
        return await res.json();
      } catch {
        return null;
      }
    };
    const [nodeTools, rustTools] = await Promise.all([
      toolsOf(`http://127.0.0.1:${engines[0].port}`),
      toolsOf(`http://127.0.0.1:${engines[1].port}`),
    ]);
    compared += 1;
    if (!Array.isArray(nodeTools) || !Array.isArray(rustTools)) {
      divergences += 1;
      console.log(`✗ 工具目录：双端 debug/tools 必须在场（node=${Array.isArray(nodeTools)} rust=${Array.isArray(rustTools)}）`);
    } else {
      const byName = (list) => new Map(list.map((t) => [t.name, t]));
      const a = byName(nodeTools);
      const b = byName(rustTools);
      const onlyA = [...a.keys()].filter((n) => !b.has(n));
      const onlyB = [...b.keys()].filter((n) => !a.has(n));
      const unknownOnlyNode = onlyA.filter((n) => !TOOL_CATALOG_ONLY_NODE.has(n));
      const malformed = [...a.values(), ...b.values()].filter((t) =>
        typeof t?.name !== "string" || typeof t?.description !== "string"
        || typeof t?.parametersSha256 !== "string" || t.parametersSha256.length !== 64);
      const mismatches = [...a.keys()].filter((n) => b.has(n)
        && (a.get(n).description !== b.get(n).description
          || (!TOOL_CATALOG_HASH_EXEMPT.has(n)
            && a.get(n).parametersSha256 !== b.get(n).parametersSha256)));
      const allowedOnlyNode = onlyA.filter((n) => TOOL_CATALOG_ONLY_NODE.has(n));
      if (onlyB.length || unknownOnlyNode.length || mismatches.length || malformed.length) {
        divergences += 1;
        if (onlyB.length) console.log(`✗ 工具目录仅 rust（硬要求空集）：[${onlyB}]`);
        if (unknownOnlyNode.length) console.log(`✗ 工具目录仅 node（未备案）：[${unknownOnlyNode}]`);
        if (mismatches.length) console.log(`✗ 工具目录漂移（description/parametersSha256）：[${mismatches}]`);
        if (malformed.length) console.log(`✗ 工具目录条目形状非法：${malformed.length} 件`);
      } else {
        const intersect = a.size - allowedOnlyNode.length;
        console.log(`✓ 工具目录双端一致（交集 ${intersect} 件逐件比对 + node-only 备案 ${allowedOnlyNode.length} 件）`);
      }
    }
  }

  // ── 会话事件日志面（R43/565 号）：双腿各建一 chat 会话 + 驱动一轮 agent
  // （mock 确定性纯文本回复——聊天 system 提示词含「同人」关键词走 CANON
  // 分支，无工具调用），读双腿 {root}/.inkos/sessions/{id}.jsonl 逐行取
  // type 比对请求族事件计数；再 GET 会话 derive 读面深比对。R43 写前落盘
  // 时序（request_started+user 先于 LLM 请求）下事件族双端同构。
  // session_metadata_updated 豁免：标题生成 prompt 双端未 golden 锁定，
  // mock 分支可能分歧（备案）。
  {
    const familyTypes = ["session_created", "request_started", "message", "request_committed", "request_failed"];
    const chatSession = {};
    for (const engine of engines) {
      const base = `http://127.0.0.1:${engine.port}`;
      let sessionId = null;
      try {
        const created = await fetchT(`${base}/api/v1/sessions`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ sessionKind: "chat" }),
        });
        sessionId = (await created.json())?.session?.sessionId ?? null;
        if (created.ok && sessionId) {
          const drive = await fetchT(`${base}/api/v1/agent`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              instruction: "你好，介绍一下这个项目。",
              sessionId,
              sessionKind: "chat",
            }),
          });
          if (!drive.ok) {
            console.log(`✗ 会话日志面：${engine.name} 聊天驱动失败 status=${drive.status}`);
            sessionId = null;
          }
        } else {
          console.log(`✗ 会话日志面：${engine.name} 建会话失败 status=${created.status}`);
        }
      } catch (error) {
        console.log(`✗ 会话日志面：${engine.name} 驱动异常：${error?.message ?? error}`);
        sessionId = null;
      }
      if (sessionId) chatSession[engine.name] = sessionId;
    }
    if (chatSession.node && chatSession.rust) {
      const legCounts = {};
      for (const engine of engines) {
        const counts = {};
        const file = join(engine.root, ".inkos", "sessions", `${chatSession[engine.name]}.jsonl`);
        try {
          for (const line of readFileSync(file, "utf-8").split(/\r?\n/)) {
            if (!line.trim()) continue;
            const type = JSON.parse(line)?.type;
            if (typeof type === "string") counts[type] = (counts[type] ?? 0) + 1;
          }
        } catch (error) {
          console.log(`✗ 会话日志面：${engine.name} 读取事件日志失败：${error?.message ?? error}`);
        }
        legCounts[engine.name] = counts;
      }
      const project = (counts) => Object.fromEntries(familyTypes.map((type) => [type, counts[type] ?? 0]));
      compared += 1;
      const nodeProjected = project(legCounts.node ?? {});
      const rustProjected = project(legCounts.rust ?? {});
      if (JSON.stringify(nodeProjected) === JSON.stringify(rustProjected)) {
        const total = familyTypes.reduce((sum, type) => sum + rustProjected[type], 0);
        console.log(`✓ 会话事件日志面双端一致（请求族 ${total} 事件逐类型计数相同 ${JSON.stringify(rustProjected)}；metadata_updated 豁免备案）`);
      } else {
        divergences += 1;
        console.log(`✗ 会话事件日志面分歧：node=${JSON.stringify(nodeProjected)} rust=${JSON.stringify(rustProjected)}`);
      }

      // derive 读面活体对照：GET /api/v1/sessions/:id 深比对（身份/易变键
      // 剪除后键集合+值逐字节）。
      const SESSION_IDENTITY = new Set(["sessionId", "id", "uuid"]);
      const pruneSession = (node) => {
        if (Array.isArray(node)) return node.map(pruneSession);
        if (node && typeof node === "object") {
          const out = {};
          for (const key of Object.keys(node).sort()) {
            if (VOLATILE.has(key) || SESSION_IDENTITY.has(key)) continue;
            out[key] = pruneSession(node[key]);
          }
          return out;
        }
        return node;
      };
      const sessionOf = async (engine) => {
        const res = await fetchT(`http://127.0.0.1:${engine.port}/api/v1/sessions/${chatSession[engine.name]}`);
        return res.ok ? res.json().catch(() => null) : null;
      };
      const [nodeSession, rustSession] = await Promise.all([sessionOf(engines[0]), sessionOf(engines[1])]);
      compared += 1;
      if (!nodeSession || !rustSession) {
        divergences += 1;
        console.log(`✗ 会话 derive 读面：双端 GET /sessions/:id 必须在场`);
      } else {
        const diffPath = firstDiffPath(pruneSession(nodeSession), pruneSession(rustSession));
        if (diffPath) {
          divergences += 1;
          console.log(`✗ 会话 derive 读面分歧 @ ${diffPath}`);
        } else {
          console.log(`✓ 会话 derive 读面双端一致（深比对含消息角色/内容/工具卡）`);
        }
      }

      // ── R36 branch 维度（636 号）：双腿各 branch 回首轮提交点 → 驱动第二轮
      // → per-leg 链完整性（branch_moved 恰 1 条 / 第二轮 started.parentSeq ==
      // toSeq / 全事件带 parentSeq）→ 跨腿 derive 深比对。head 是绝对 seq，
      // metadata_updated 计数豁免可致双端 seq 漂移——branch 比对面 head 按
      // volatile 剪除（branchCount/消息面结构等价仍硬比，备案）。
      {
        const branchToCommit = async (engine) => {
          const file = join(engine.root, ".inkos", "sessions", `${chatSession[engine.name]}.jsonl`);
          let commitSeq = null;
          try {
            for (const line of readFileSync(file, "utf-8").split(/\r?\n/)) {
              if (!line.trim()) continue;
              const event = JSON.parse(line);
              if (event.type === "request_committed") {
                commitSeq = event.seq;
                break;
              }
            }
          } catch {
            commitSeq = null;
          }
          if (commitSeq === null) return null;
          const res = await fetchT(`http://127.0.0.1:${engine.port}/api/v1/sessions/${chatSession[engine.name]}/branch`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ toSeq: commitSeq }),
          });
          return res.ok ? res.json().catch(() => null) : null;
        };
        const [nodeBranch, rustBranch] = await Promise.all([branchToCommit(engines[0]), branchToCommit(engines[1])]);
        compared += 1;
        if (!nodeBranch?.ok || !rustBranch?.ok) {
          divergences += 1;
          console.log(`✗ branch 面：双腿 branch 必须成功 node=${JSON.stringify(nodeBranch)} rust=${JSON.stringify(rustBranch)}`);
        } else {
          const drive2 = async (engine) => fetchT(`http://127.0.0.1:${engine.port}/api/v1/agent`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              instruction: "再简短介绍一遍这个项目。",
              sessionId: chatSession[engine.name],
              sessionKind: "chat",
            }),
          });
          const [dNode, dRust] = await Promise.all([drive2(engines[0]), drive2(engines[1])]);
          const chainOk = (engine) => {
            const file = join(engine.root, ".inkos", "sessions", `${chatSession[engine.name]}.jsonl`);
            try {
              const events = readFileSync(file, "utf-8")
                .split(/\r?\n/)
                .filter((line) => line.trim())
                .map((line) => JSON.parse(line));
              const moves = events.filter((event) => event.type === "branch_moved");
              const started2 = events.find(
                (event) => event.type === "request_started" && event.input === "再简短介绍一遍这个项目。",
              );
              return moves.length === 1
                && !!started2
                && started2.parentSeq === moves[0].toSeq
                && events.every((event) => "parentSeq" in event);
            } catch {
              return false;
            }
          };
          compared += 1;
          if (!dNode.ok || !dRust.ok || !chainOk(engines[0]) || !chainOk(engines[1])) {
            divergences += 1;
            console.log(`✗ branch 面：第二轮驱动/链完整性不过 node=${dNode.status}/${chainOk(engines[0])} rust=${dRust.status}/${chainOk(engines[1])}`);
          } else {
            const BRANCH_VOLATILE = new Set([...VOLATILE, "head"]);
            const pruneBranchSession = (node) => {
              if (Array.isArray(node)) return node.map(pruneBranchSession);
              if (node && typeof node === "object") {
                const out = {};
                for (const key of Object.keys(node).sort()) {
                  if (BRANCH_VOLATILE.has(key) || SESSION_IDENTITY.has(key)) continue;
                  out[key] = pruneBranchSession(node[key]);
                }
                return out;
              }
              return node;
            };
            const sessionAfter = async (engine) => {
              const res = await fetchT(`http://127.0.0.1:${engine.port}/api/v1/sessions/${chatSession[engine.name]}`);
              return res.ok ? res.json().catch(() => null) : null;
            };
            const [nodeAfter, rustAfter] = await Promise.all([sessionAfter(engines[0]), sessionAfter(engines[1])]);
            compared += 1;
            const diffPathBranch = nodeAfter && rustAfter
              ? firstDiffPath(pruneBranchSession(nodeAfter), pruneBranchSession(rustAfter))
              : "(双端 GET 必须在场)";
            if (diffPathBranch) {
              divergences += 1;
              console.log(`✗ branch 后 derive 读面分歧 @ ${diffPathBranch}`);
            } else {
              console.log(`✓ branch 面双端一致（branch+第二轮+链完整性+derive 深比对；head 绝对 seq 豁免备案）`);
            }

            // ── 分支点读面（638 号）：双腿 GET /branches 必须在场且等价。
            // 点位 seq/timestamp/head 为绝对序数（同 head 豁免因果链），
            // 结构面（点位数/preview 文本/在链标记/branchCount）硬比。
            const branchesOf = async (engine) => {
              const res = await fetchT(`http://127.0.0.1:${engine.port}/api/v1/sessions/${chatSession[engine.name]}/branches`);
              return res.ok ? res.json().catch(() => null) : null;
            };
            const [nodePoints, rustPoints] = await Promise.all([branchesOf(engines[0]), branchesOf(engines[1])]);
            compared += 1;
            const normalizeBranches = (payload) => payload && typeof payload === "object"
              ? {
                branchCount: payload.branchCount,
                points: (Array.isArray(payload.points) ? payload.points : []).map((point) => ({
                  preview: point.preview,
                  onActiveChain: point.onActiveChain,
                })),
              }
              : null;
            const nodeNorm = normalizeBranches(nodePoints);
            const rustNorm = normalizeBranches(rustPoints);
            const pointsShapeOk = (payload) => payload && Array.isArray(payload.points) && payload.points.length >= 2
              && payload.points.every((point) => typeof point.preview === "string" && typeof point.onActiveChain === "boolean");
            if (!pointsShapeOk(nodePoints) || !pointsShapeOk(rustPoints)) {
              divergences += 1;
              console.log(`✗ 分支点读面：双腿 GET /branches 形态不过 node=${JSON.stringify(nodePoints)?.slice(0, 200)} rust=${JSON.stringify(rustPoints)?.slice(0, 200)}`);
            } else if (JSON.stringify(nodeNorm) !== JSON.stringify(rustNorm)) {
              divergences += 1;
              console.log(`✗ 分支点读面分歧 node=${JSON.stringify(nodeNorm)} rust=${JSON.stringify(rustNorm)}`);
            } else {
              console.log(`✓ 分支点读面双端一致（${nodeNorm.points.length} 点位；seq/timestamp/head 绝对序数豁免备案）`);
            }
          }
        }
      }

      // ── 上下文计量快照面（564 备案清偿，581 号）：会话面驱动的 chat 轮
      // 落幕后双腿 GET /context-meter 必有快照。语义面锁死（键集/来源/
      // 锚点态/数值符号）；tokens 数值不深比——聊天 system prompt 双端未
      // golden 锁定，估算基数可差（启发式同源但输入面不同源，备案）。
      {
        const meterOf = async (engine) => {
          const res = await fetchT(
            `http://127.0.0.1:${engine.port}/api/v1/context-meter?sessionId=${chatSession[engine.name]}`,
          );
          return res.ok ? res.json().catch(() => null) : null;
        };
        const [nodeMeter, rustMeter] = await Promise.all([
          meterOf(engines[0]),
          meterOf(engines[1]),
        ]);
        compared += 1;
        const shapeOk = (m) =>
          m && typeof m === "object"
          && typeof m.heuristicTokens === "number" && m.heuristicTokens > 0
          && m.source === "estimate"
          && m.anchorValid === false
          && typeof m.surfaceNodes === "number" && m.surfaceNodes > 0
          && typeof m.inputWindow === "number" && m.inputWindow > 0;
        if (!shapeOk(nodeMeter) || !shapeOk(rustMeter)) {
          divergences += 1;
          console.log(`✗ 上下文计量快照面：形态不符 node=${JSON.stringify(nodeMeter)} rust=${JSON.stringify(rustMeter)}`);
        } else {
          const keysMatch =
            JSON.stringify(Object.keys(nodeMeter).sort()) === JSON.stringify(Object.keys(rustMeter).sort());
          const windowMatch = nodeMeter.inputWindow === rustMeter.inputWindow;
          if (!keysMatch || !windowMatch) {
            divergences += 1;
            if (!keysMatch) console.log(`✗ 上下文计量快照面键集分歧：node=${Object.keys(nodeMeter).sort()} rust=${Object.keys(rustMeter).sort()}`);
            if (!windowMatch) console.log(`✗ 上下文计量快照面窗口分歧：node=${nodeMeter.inputWindow} rust=${rustMeter.inputWindow}`);
          } else {
            console.log(`✓ 上下文计量快照面双端一致（键集+estimate 来源+无锚点态+窗口相等 inputWindow=${rustMeter.inputWindow}+surfaceNodes 计数非零；tokens 数值备案不深比——聊天 system prompt 双端未 golden 锁定）`);
          }
        }
      }
    }
  }

  // ── stream 偏好面（622 号）：层 1 显式 service+model 双腿各驱动两轮——
  // 非流式轮（custom:MockNF，stream:false）+ 流式轮（custom:Mock，缺省流式）。
  // 每轮独立 chat 会话 + 会话过滤 SSE 收集器，对照有序事件名序列与
  // draft:delta 载荷文本。此前该链仅单端单测（613/621 号），活体双端从未
  // 同场对照——606 备案的 Node 线上恒流式（pi-ai completeSimple 内部恒
  // streamSimple）与 Rust 线上真非流式（streaming_client 108 号整体 JSON）
  // 在 mock 协议保真（622 号按请求 stream 旗标返回形态）后首次活体对齐。
  // session_metadata_updated 沿会话面豁免备案剔除；ping 为协议保活非合同。
  {
    // 622 号：驱动前活体补丁——第二服务 MockNF（stream:false）。在 fixture
    // 跑完之后追加（fixture 会整体重写 inkos.json，preseed 会被覆盖），配置
    // 双端均逐请求加载无启动缓存，热补丁即刻生效；fixture 环境对其他消费者
    // （走查/冒烟）保持单服务不变。追加在 Mock 之后，首个有 key 服务仍是
    // custom:Mock，既有维度的层 2/3 解析行为不变。
    for (const engine of engines) {
      const configPath = join(engine.root, "inkos.json");
      const config = JSON.parse(readFileSync(configPath, "utf-8"));
      // 层 1 显式服务解析只读标准布局 llm.services（593 号教训：顶层 services
      // 为非标布局，层 2/3 靠 INKOS_LLM_BASE_URL 环境兜底才工作）。
      const llm = (config.llm && typeof config.llm === "object" && !Array.isArray(config.llm))
        ? config.llm
        : (config.llm = {});
      llm.services = Array.isArray(llm.services) ? llm.services : [];
      if (!llm.services.some((s) => `${s.service ?? "custom"}:${s.name}` === "custom:MockNF")) {
        llm.services.push({ service: "custom", name: "MockNF", baseUrl: `http://127.0.0.1:${mockPort}/v1`, stream: false });
      }
      writeFileSync(configPath, JSON.stringify(config));
      const secretsPath = join(engine.root, ".inkos", "secrets.json");
      const secrets = JSON.parse(readFileSync(secretsPath, "utf-8"));
      secrets.services = secrets.services ?? {};
      secrets.services["custom:MockNF"] = { apiKey: mockKey };
      writeFileSync(secretsPath, JSON.stringify(secrets));
    }

    const makeSessionCollector = (base) => {
      const events = [];
      const controller = new AbortController();
      const task = (async () => {
        try {
          const res = await fetch(`${base}/api/v1/events`, {
            headers: { Accept: "text/event-stream" },
            signal: controller.signal,
          });
          const reader = res.body.getReader();
          const decoder = new TextDecoder();
          let buf = "";
          let lastEvent = null;
          for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            buf += decoder.decode(value, { stream: true });
            let idx;
            while ((idx = buf.indexOf("\n")) >= 0) {
              const line = buf.slice(0, idx);
              buf = buf.slice(idx + 1);
              if (line.startsWith("event:")) {
                lastEvent = line.slice(6).trim();
              } else if (line.startsWith("data:")) {
                const name = lastEvent;
                lastEvent = null;
                if (!name || name === "ping") continue;
                let data = null;
                try { data = JSON.parse(line.slice(5).trim()); } catch { /* 忽略非 JSON */ }
                if (data && typeof data.sessionId === "string") events.push({ name, data });
              }
            }
          }
        } catch { /* 流中断 = 收集结束 */ }
      })();
      return { events, stop: async () => { controller.abort(); await task.catch(() => {}); } };
    };

    const drivePreferenceTurn = async (engine, service) => {
      const base = `http://127.0.0.1:${engine.port}`;
      const created = await fetchT(`${base}/api/v1/sessions`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ sessionKind: "chat" }),
      });
      const sessionId = (await created.json().catch(() => null))?.session?.sessionId ?? null;
      if (!created.ok || !sessionId) return { error: `建会话失败 status=${created.status}` };
      const collector = makeSessionCollector(base);
      await new Promise((r) => setTimeout(r, 300));
      try {
        const drive = await fetchT(`${base}/api/v1/agent`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            instruction: "你好，介绍一下这个项目。",
            sessionId,
            sessionKind: "chat",
            service,
            model: "lm-mock-model",
          }),
        });
        if (!drive.ok) {
          const detail = await drive.text().catch(() => "");
          return { error: `驱动失败 status=${drive.status} ${detail.slice(0, 200)}` };
        }
      } catch (error) {
        return { error: `驱动异常：${error?.message ?? error}` };
      }
      await new Promise((r) => setTimeout(r, 800));
      await collector.stop();
      const names = collector.events.map((e) => e.name);
      const deltas = collector.events.filter((e) => e.name === "draft:delta").map((e) => e.data?.text ?? "");
      return { names, deltas };
    };

    const preferenceArms = [
      { key: "nonStream", service: "custom:MockNF" },
      { key: "stream", service: "custom:Mock" },
    ];
    const preferenceResults = {};
    for (const engine of engines) {
      preferenceResults[engine.name] = {};
      for (const arm of preferenceArms) {
        preferenceResults[engine.name][arm.key] = await drivePreferenceTurn(engine, arm.service);
      }
    }
    // 有序事件名序列对照（会话过滤后全序）。session:title 剔除备案：双端
    // 发射点有意不同——Rust 126 号「终态事件后补发」（agent:complete 之后），
    // Node 在跑轮前补发（agent:complete 之前）；标题事件在场性双端一致，
    // 相对终态的时序非合同（前端两类事件独立消费，序无关）。
    const projectPreferenceNames = (turn) => Array.isArray(turn?.names)
      ? turn.names.filter((n) => n !== "session:title" && n !== "session_metadata_updated")
      : null;
    for (const arm of preferenceArms) {
      compared += 1;
      const nodeTurn = preferenceResults.node?.[arm.key];
      const rustTurn = preferenceResults.rust?.[arm.key];
      if (nodeTurn?.error || rustTurn?.error) {
        divergences += 1;
        console.log(`✗ stream 偏好面[${arm.key}]：驱动失败 node=${nodeTurn?.error ?? "-"} rust=${rustTurn?.error ?? "-"}`);
        continue;
      }
      const nodeNames = projectPreferenceNames(nodeTurn);
      const rustNames = projectPreferenceNames(rustTurn);
      if (JSON.stringify(nodeNames) !== JSON.stringify(rustNames)) {
        divergences += 1;
        console.log(`✗ stream 偏好面[${arm.key}]事件序分歧：node=${JSON.stringify(nodeNames)} rust=${JSON.stringify(rustNames)}`);
        continue;
      }
      // draft:delta 形态：恰一次 + 载荷文本双端逐字节一致。不锚 mock CANON
      // 常量——差分器对照双端等价，mock 内容正确性是 mock 自身的事。
      const nodeDeltas = nodeTurn.deltas ?? [];
      const rustDeltas = rustTurn.deltas ?? [];
      const deltaShapeOk = nodeDeltas.length === 1 && rustDeltas.length === 1;
      const deltaTextOk = deltaShapeOk && nodeDeltas[0].length > 0 && nodeDeltas[0] === rustDeltas[0];
      if (!deltaShapeOk || !deltaTextOk) {
        divergences += 1;
        console.log(`✗ stream 偏好面[${arm.key}]draft:delta 形态/文本分歧：node=${JSON.stringify(nodeDeltas.map((t) => t.slice(0, 40)))} rust=${JSON.stringify(rustDeltas.map((t) => t.slice(0, 40)))}`);
      } else {
        console.log(`✓ stream 偏好面[${arm.key}]双端一致（事件序 ${JSON.stringify(rustNames)} + draft:delta 恰一次且载荷文本逐字节相等）`);
      }
    }
  }

  // ── 技能写面周期（576 号）：导入 → 用户面在册 → 删除 → 出册。566 号
  // skills 写端点此前无活体双端对照（574 号仅 Node 单腿真机）；周期同时
  // 驱动双腿 broadcast skills:change（SSE 事件名集合随上文收集器进入比对）。
  {
    const md = [
      "---",
      "name: diff-skill-probe",
      "description: 576 号差分器技能写面探针。",
      "---",
      "探针正文。",
    ].join("\n");
    const dataUrl = `data:text/markdown;base64,${Buffer.from(md, "utf8").toString("base64")}`;
    const results = {};
    for (const engine of engines) {
      const base = `http://127.0.0.1:${engine.port}`;
      const steps = {};
      try {
        const imported = await fetchT(`${base}/api/v1/skills/import`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ files: [{ path: "diff-skill-probe/SKILL.md", dataUrl }] }),
        });
        const importedBody = await imported.json().catch(() => null);
        steps.importStatus = imported.status;
        steps.importId = importedBody?.skill?.id ?? null;
        const listed = await fetchT(`${base}/api/v1/skills`);
        const listedBody = await listed.json().catch(() => null);
        const probe = (listedBody?.skills ?? []).find((s) => s.id === "diff-skill-probe");
        steps.listedAfterImport = Boolean(probe);
        steps.listedSource = probe?.source ?? null;
        const removed = await fetchT(`${base}/api/v1/skills/diff-skill-probe`, { method: "DELETE" });
        steps.deleteStatus = removed.status;
        const relisted = await fetchT(`${base}/api/v1/skills`);
        const relistedBody = await relisted.json().catch(() => null);
        steps.listedAfterDelete = (relistedBody?.skills ?? []).some((s) => s.id === "diff-skill-probe");
      } catch (error) {
        steps.error = error?.message ?? String(error);
      }
      results[engine.name] = steps;
    }
    compared += 1;
    const expected = (steps) =>
      steps.importStatus === 200 && steps.importId === "diff-skill-probe"
      && steps.listedAfterImport === true && steps.listedSource === "project"
      && steps.deleteStatus === 200 && steps.listedAfterDelete === false;
    if (expected(results.node) && expected(results.rust)) {
      console.log(`✓ 技能写面周期双端一致（导入→在册 project→删除→出册；skills:change 事件名面由 STUDIO_SSE_EVENTS golden+双端 broadcast 路由锁定，不在本表——收集器已于会话面比对面停表）`);
    } else {
      divergences += 1;
      console.log(`✗ 技能写面周期分歧：node=${JSON.stringify(results.node)} rust=${JSON.stringify(results.rust)}`);
    }
  }

  // ── 792 号 legacy 通道（双模式接线，函数定义见计数器声明处）──
  await runLegacyChannel();
  // ── R47/1640 号 search 通道（四轴搜索面双端同构，函数定义同处）──
  await runSearchChannel();

  console.log(`\n[diff] 对照 ${compared} 个端点，分歧 ${divergences} 个`);
  if (divergences > 0) process.exitCode = 1;
} catch (error) {
  if (error instanceof ProbeEarlyExit) {
    // 探测模式正常收尾（finally 负责杀子进程/清根）。
  } else {
    console.error(`[diff] 异常中断：${error?.message ?? error}`);
    process.exitCode = 1;
  }
} finally {
  for (const child of children) {
    try { try { process.kill(-child.pid, "SIGKILL"); } catch { try { child.kill("SIGKILL"); } catch {} }; } catch { /* exited */ }
  }
  if (!keep) {
    // 1438 号硬化：force 只吞 ENOENT，删失败退化为保留现场并如实入讯息
    // （cargo-ignored-sweep 1436 同族——finally 内裸调用 throw 会把绿判崩成伪红）。
    const kept = [];
    for (const root of Object.values(roots)) {
      try {
        rmSync(root, { recursive: true, force: true });
      } catch {
        kept.push(root);
      }
    }
    if (kept.length > 0) console.error(`[diff] 清理失败，保留现场：${kept.join(" , ")}`);
  } else {
    console.log(`[diff] --keep：根保留 ${Object.values(roots).join(" , ")}`);
  }
}
