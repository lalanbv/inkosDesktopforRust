#!/usr/bin/env node
// R110 批二/1844 号：context-tier-vectors 生成脚本（可重入：构造→自检→写盘→
// 回读校验）。共享向量双腿同读（TS golden-context-tier.test + Rust
// golden_context_tier.rs），锁三档画像逐值一致、宽松解析回落面、完整上下文
// 免选公式（floor 整除）与预算可用输入公式（非负域）。
import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const OUT = join(root, "packages/core/src/__tests__/golden/context-tier-vectors.json");

// ── 与 context-tier.ts / context_tier.rs 逐值一致（实现漂移=golden 红）──
const PROFILES = {
  fast: { tier: "fast", retrievalSearchLimit: 80, completeContextShare: 2, safetyMarginTokens: 256 },
  standard: { tier: "standard", retrievalSearchLimit: 200, completeContextShare: 2, safetyMarginTokens: 0 },
  deep: { tier: "deep", retrievalSearchLimit: 400, completeContextShare: 2, safetyMarginTokens: 0 },
};
const SEARCH_LIMIT_CEILING = 200;

function resolveTier(value) {
  return value === "fast" || value === "standard" || value === "deep" ? value : "standard";
}

// 完整上下文免选公式：floor((window − max(0,reserved) − max(0,margin)) / max(1,share))。
// 向量全部落在非负域（window ≥ reserved+margin；负域两腿语义不同——TS 原生减法
// 可为负、Rust saturating_sub——由各自单测钉住，不进共享向量）。
function completeContextAllowance(windowTokens, reservedOutputTokens, profile) {
  return Math.floor(
    (windowTokens - Math.max(0, reservedOutputTokens) - Math.max(0, profile.safetyMarginTokens))
    / Math.max(1, profile.completeContextShare),
  );
}

function budgetAvailableInput(windowTokens, reservedOutputTokens, marginTokens) {
  return windowTokens - Math.max(0, reservedOutputTokens) - Math.max(0, marginTokens);
}

const vectors = {
  version: 1,
  source: "scripts/generate-context-tier-vectors.mjs（R110 批二/1844 号；期望值由本脚本的公式派生，双腿同读）",
  profiles: Object.values(PROFILES),
  searchLimitCeiling: SEARCH_LIMIT_CEILING,
  resolve: [
    { value: null, expectedTier: "standard" },
    { value: undefined, expectedTier: "standard" },
    { value: "standard", expectedTier: "standard" },
    { value: "fast", expectedTier: "fast" },
    { value: "deep", expectedTier: "deep" },
    { value: "quick", expectedTier: "standard" },
    { value: " fast ", expectedTier: "standard" },
    { value: "FAST", expectedTier: "standard" },
    { value: "", expectedTier: "standard" },
    { value: 3, expectedTier: "standard" },
  ],
  allowance: [
    { windowTokens: 32768, reservedOutputTokens: 8192, tier: "standard", expectedAllowance: completeContextAllowance(32768, 8192, PROFILES.standard) },
    { windowTokens: 32768, reservedOutputTokens: 8192, tier: "fast", expectedAllowance: completeContextAllowance(32768, 8192, PROFILES.fast) },
    { windowTokens: 32768, reservedOutputTokens: 8192, tier: "deep", expectedAllowance: completeContextAllowance(32768, 8192, PROFILES.deep) },
    { windowTokens: 8000, reservedOutputTokens: 2000, tier: "fast", expectedAllowance: completeContextAllowance(8000, 2000, PROFILES.fast) },
    { windowTokens: 1001, reservedOutputTokens: 0, tier: "standard", expectedAllowance: completeContextAllowance(1001, 0, PROFILES.standard) },
    { windowTokens: 1001, reservedOutputTokens: 0, tier: "fast", expectedAllowance: completeContextAllowance(1001, 0, PROFILES.fast) },
  ],
  budget: [
    { windowTokens: 32768, reservedOutputTokens: 8192, marginTokens: PROFILES.standard.safetyMarginTokens, expectedAvailableInputTokens: budgetAvailableInput(32768, 8192, PROFILES.standard.safetyMarginTokens) },
    { windowTokens: 32768, reservedOutputTokens: 8192, marginTokens: PROFILES.fast.safetyMarginTokens, expectedAvailableInputTokens: budgetAvailableInput(32768, 8192, PROFILES.fast.safetyMarginTokens) },
    { windowTokens: 8000, reservedOutputTokens: 2000, marginTokens: PROFILES.fast.safetyMarginTokens, expectedAvailableInputTokens: budgetAvailableInput(8000, 2000, PROFILES.fast.safetyMarginTokens) },
    { windowTokens: 1001, reservedOutputTokens: 0, marginTokens: 0, expectedAvailableInputTokens: budgetAvailableInput(1001, 0, 0) },
  ],
};

// ── 自检（写盘前全断言）──
const assert = (cond, message) => { if (!cond) throw new Error(`自检失败: ${message}`); };
assert(PROFILES.standard.retrievalSearchLimit === SEARCH_LIMIT_CEILING, "标准档检索窗口=检索面共享上限");
assert(PROFILES.deep.retrievalSearchLimit > SEARCH_LIMIT_CEILING, "深档检索窗口须超过共享上限（索引组件 maxLimit 放行）");
assert(PROFILES.fast.retrievalSearchLimit < SEARCH_LIMIT_CEILING, "快档检索窗口须小于共享上限");
assert(vectors.allowance.every((v) => Number.isInteger(v.expectedAllowance) && v.expectedAllowance > 0), "免选向量须为正整数");
assert(completeContextAllowance(1001, 0, PROFILES.standard) === 500, "奇数 floor 语义");
assert(completeContextAllowance(1001, 0, PROFILES.fast) === 372, "快档边距 floor 语义");
assert(completeContextAllowance(32768, 8192, PROFILES.fast) === 12160, "快档公式样例");
assert(completeContextAllowance(32768, 8192, PROFILES.standard) === 12288, "标准档公式样例");
assert(vectors.resolve.every((v) => PROFILES[resolveTier(v.value)] !== undefined), "解析向量期望档位合法");

writeFileSync(OUT, `${JSON.stringify(vectors, null, 2)}\n`);

// ── 回读校验 ──
const reread = JSON.parse(readFileSync(OUT, "utf-8"));
assert(reread.version === 1, "回读 version");
assert(reread.profiles.length === 3, "回读三档画像");
assert(reread.resolve.length === 10, "回读解析向量数");
assert(reread.allowance.length === 6, "回读免选向量数");
assert(reread.budget.length === 4, "回读预算向量数");
const reParsed = JSON.parse(readFileSync(OUT, "utf-8"));
assert(JSON.stringify(reParsed) === JSON.stringify(vectors), "回读逐字节等价");
console.log(`[generate-context-tier-vectors] 写盘+回读校验全绿: ${OUT}`);
