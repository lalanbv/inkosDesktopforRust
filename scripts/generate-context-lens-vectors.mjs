/**
 * R112 批二/1842 号：Context Lens 共享 golden 重导脚本（可重入）。
 *
 * 做法照 golden-json-write-verification 惯例：构造 → 自检 → 写盘 → 回读校验，
 * 任一环节不符即非零退出。既有四向量（全层级无压缩 / 预算压缩实况 / 冷启动 /
 * 排除面+指纹+缺失）**输入面逐字节不动**，按 v3 实现全量重导 expected 并与
 * 旧 expected 做形态等价自检（version 2→3、每条 entry 恰新增
 * freshnessStatus:null——其余逐字节相同即放行，任何别的漂移直接失败），只
 * **追加**批二新向量：
 *   - `codex closures + freshness`（全闭集一例）：trace.codex.closed 四类关闭
 *     （capacity book / capacity series / override / book-scope 带 books）与
 *     budget、keyword-miss 同场，钉闭集序 budget → group-closed → book-mismatch
 *     → keyword-miss 与三段 detail 文案；条目带 fresh/stale/unknown/缺省四面
 *     freshnessStatus 透传。
 *
 * 用法：先 `pnpm --filter @actalk/inkos-core build`，再
 * `node scripts/generate-context-lens-vectors.mjs`。
 */

import { readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const core = require("../packages/core/dist/utils/context-lens.js");
const governance = require("../packages/core/dist/models/input-governance.js");

const goldenPath = new URL(
  "../packages/core/src/__tests__/golden/context-lens-vectors.json",
  import.meta.url,
);
const golden = JSON.parse(readFileSync(goldenPath, "utf-8"));

const fail = (message) => {
  console.error(`[context-lens-vectors] ${message}`);
  process.exit(1);
};

// 直投派生（与 golden-context-lens.test.ts 同形）：既有向量输入面携带 rank 等
// TS schema 未登记的 Rust 形键（严格 zod 会拒），投影函数按结构读取；zod parse
// 面自检只做在批二新向量上（证明 freshnessStatus/codex 键在 schema 内）。
const derive = (testCase) =>
  core.buildContextLens({
    contextPackage: testCase.contextPackage,
    trace: testCase.trace,
  });

// ── 防漂移自检：既有向量按 v3 全量重导，与旧 expected 做形态等价比对 ──
// 形态等价 = version 换 3 + 每条 entry 恰追加 freshnessStatus:null，其余逐字节相同。

for (const testCase of golden.cases) {
  const fresh = derive(testCase);
  const old = testCase.expected;
  const reshaped = JSON.parse(JSON.stringify(old));
  reshaped.version = core.CONTEXT_LENS_VERSION;
  for (const entry of reshaped.entries ?? []) {
    if ("freshnessStatus" in entry) fail(`case '${testCase.name}' old entry already carries freshnessStatus`);
    entry.freshnessStatus = null;
  }
  if (JSON.stringify(fresh) !== JSON.stringify(reshaped)) {
    fail(`case '${testCase.name}' drifted beyond the declared v2→v3 reshape`);
  }
}

// ── 批二新向量：codex closures（group-closed / book-mismatch）+ freshness 透传 ──

const closuresCaseInput = {
  name: "codex closures with full closed-set ordering and freshness passthrough",
  contextPackage: {
    chapter: 20,
    selectedContext: [
      {
        source: "runtime/chapter_memo",
        reason: "Carry the planner's chapter memo into governed writing.",
        excerpt: "goal=推进镜界主线 | 林动与应欢欢会合",
        protection: "protected",
        sourceFingerprint: "fp-chapter-19-body-a1b2c3d4",
        freshnessStatus: "fresh",
      },
      {
        source: "story/chapter_summaries.md#4",
        reason: "Relevant episodic memory retrieved for the current chapter goal.",
        excerpt: "第 4 章：祖石认主 | 林动初窥符文",
        protection: "compressible",
        sourceFingerprint: "fp-chapter-04-body-e5f6a7b8",
        freshnessStatus: "stale",
      },
      {
        source: "story/pending_hooks.md#H07",
        reason: "Carry forward unresolved hooks that match the chapter focus.",
        excerpt: "H07 | seeded | 神秘石符的来历尚未揭示",
        protection: "compressible",
        sourceFingerprint: "fp-chapter-11-body-c9d0e1f2",
        freshnessStatus: "unknown",
      },
      {
        source: "codex/林动",
        reason: "Entity cards detected in this scene (canon facts).",
        excerpt: "林动：青阳镇林家子弟，习得大荒囚天指。",
      },
      {
        source: "codex-series/wu_dong_qian_kun",
        reason: "Series entity cards detected in this scene (cross-book canon).",
        excerpt: "应欢欢：道主之女，使炎雷之力。",
      },
    ],
  },
  trace: {
    chapter: 20,
    plannerInputs: ["story/outline/volume_map.md"],
    composerInputs: ["story/runtime/chapter-0020.runtime.json"],
    selectedSources: [
      "runtime/chapter_memo",
      "story/chapter_summaries.md#4",
      "story/pending_hooks.md#H07",
      "codex/林动",
      "codex-series/wu_dong_qian_kun",
    ],
    contextTiers: {
      protectedSources: ["runtime/chapter_memo"],
      compressibleSources: [
        "story/chapter_summaries.md#4",
        "story/pending_hooks.md#H07",
        "codex/林动",
        "codex-series/wu_dong_qian_kun",
      ],
    },
    tokenBudget: {
      protectedTokens: 37,
      compressibleTokens: 120,
      totalSelectedTokens: 157,
    },
    compression: {
      compiledSource: "runtime/compiled-compressible-context",
      protectedSources: ["runtime/chapter_memo"],
      compressedSources: ["story/volume_summaries.md#卷二"],
      protectedTokens: 37,
      compressibleTokens: 16,
      budgetTokens: 120,
      sourceTokens: [
        { source: "story/volume_summaries.md#卷二", tokens: 16 },
      ],
    },
    retrieval: {
      engine: "sqlite-fts5-bm25",
      query: "林动 应欢欢 镜界 会合",
      selectionMode: "semantic",
      candidates: [
        { id: "doc-10", kind: "summary", source: "story/chapter_summaries.md#4", score: 14.0 },
        { id: "doc-11", kind: "hook", source: "story/pending_hooks.md#H07", score: 11.5 },
        { id: "doc-12", kind: "summary", source: "story/chapter_summaries.md#7", score: -1000000 },
      ],
      semanticSelectedIds: ["doc-10", "doc-11"],
    },
    codex: {
      closed: [
        { name: "小炎", layer: "book", kind: "capacity" },
        { name: "武祖", layer: "series", kind: "capacity" },
        { name: "应欢欢", layer: "series", kind: "override" },
        { name: "异魔皇", layer: "series", kind: "book-scope", books: ["b2", "b3"] },
      ],
    },
    notes: [],
  },
  expected: undefined,
};
const closuresCase = closuresCaseInput;
// 批二键面 zod parse 自检：freshnessStatus（条目）与 codex.closed（trace）在
// schema 内——严格 parse 过得去才写盘。
governance.ContextPackageSchema.parse(closuresCase.contextPackage);
governance.ChapterTraceSchema.parse(closuresCase.trace);
closuresCase.expected = derive(closuresCase);

// 自检：闭集序与文案字面（防「两腿同错」——golden 与对跑同钉这四句）。
{
  const got = closuresCase.expected;
  if (got.version !== core.CONTEXT_LENS_VERSION || got.version !== 3) {
    fail(`closures case version must be 3, got ${got.version}`);
  }
  const reasons = got.excluded.map((entry) => entry.reason);
  const wanted = ["budget", "group-closed", "group-closed", "group-closed", "book-mismatch", "keyword-miss"];
  if (JSON.stringify(reasons) !== JSON.stringify(wanted)) {
    fail(`closures case reason order drifted: ${JSON.stringify(reasons)}`);
  }
  const details = got.excluded.map((entry) => entry.detail);
  const wantedDetails = [
    "compiled into runtime/compiled-compressible-context",
    "codex group closed at 8 scene-hit entries",
    "codex group closed at 8 scene-hit entries",
    "overridden by book entry of the same name",
    "bound to books: b2,b3",
    "semantic score -1000000",
  ];
  if (JSON.stringify(details) !== JSON.stringify(wantedDetails)) {
    fail(`closures case details drifted: ${JSON.stringify(details)}`);
  }
  const freshness = got.entries.map((entry) => entry.freshnessStatus);
  const wantedFreshness = ["fresh", "stale", "unknown", null, null];
  if (JSON.stringify(freshness) !== JSON.stringify(wantedFreshness)) {
    fail(`closures case freshness passthrough drifted: ${JSON.stringify(freshness)}`);
  }
  const sources = got.excluded.map((entry) => entry.source);
  const wantedSources = [
    "story/volume_summaries.md#卷二",
    "codex/小炎",
    "codex-series/武祖",
    "codex-series/应欢欢",
    "codex-series/异魔皇",
    "story/chapter_summaries.md#7",
  ];
  if (JSON.stringify(sources) !== JSON.stringify(wantedSources)) {
    fail(`closures case sources drifted: ${JSON.stringify(sources)}`);
  }
}

// ── 追加写入（既有四向量输入面不动，expected 重导为 v3）──

const existingNames = new Set(golden.cases.map((testCase) => testCase.name));
if (existingNames.has(closuresCase.name)) {
  // 可重入：已追加过时替换同名向量后再重导。
  golden.cases = golden.cases.filter((testCase) => testCase.name !== closuresCase.name);
}
for (const testCase of golden.cases) {
  testCase.expected = derive(testCase);
}
golden.cases.push(closuresCase);
golden.meta.invariants = [
  ...golden.meta.invariants.filter(
    (line) => !line.includes("R112 批二"),
  ),
  "R112 批二/1842 号：trace.codex.closed 映射 group-closed（capacity/override）与 book-mismatch（book-scope）；闭集序 budget → group-closed → book-mismatch → keyword-miss",
  "R112 批二/1842 号：entries[].freshnessStatus 透传（fresh/stale/unknown；缺省 null=不判定不臆测）",
];

const serialized = `${JSON.stringify(golden, null, 2)}\n`;
writeFileSync(goldenPath, serialized, "utf-8");

// ── 回读校验：写盘内容与内存对象逐字节一致，且全部向量可再次派生 ──

const reread = JSON.parse(readFileSync(goldenPath, "utf-8"));
if (JSON.stringify(reread) !== JSON.stringify(golden)) {
  fail("re-read mismatch after write");
}
for (const testCase of reread.cases) {
  const fresh = derive(testCase);
  if (JSON.stringify(fresh) !== JSON.stringify(testCase.expected)) {
    fail(`post-write re-derive mismatch for '${testCase.name}'`);
  }
}

console.log(
  `[context-lens-vectors] ok: ${reread.cases.length} cases (v${core.CONTEXT_LENS_VERSION}), closures case appended`,
);
