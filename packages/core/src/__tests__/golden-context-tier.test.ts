import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  CONTEXT_DEPTH_PROFILES,
  DEFAULT_CONTEXT_DEPTH_TIER,
  DEEP_RETRIEVAL_SEARCH_LIMIT,
  FAST_SAFETY_MARGIN_TOKENS,
  FAST_RETRIEVAL_SEARCH_LIMIT,
  SEARCH_LIMIT_CEILING,
  SEMANTIC_PROMPT_OVERHEAD_TOKENS,
  STANDARD_RETRIEVAL_SEARCH_LIMIT,
  resolveContextDepthProfile,
  type ContextDepthProfile,
} from "../utils/context-tier.js";

// R110 批二/1844 号：共享向量双腿同读（Rust golden_context_tier.rs 同一文件）。
const vectors = JSON.parse(
  readFileSync(join(import.meta.dirname, "golden/context-tier-vectors.json"), "utf-8"),
) as {
  profiles: Array<{
    tier: string;
    retrievalSearchLimit: number;
    completeContextShare: number;
    safetyMarginTokens: number;
  }>;
  searchLimitCeiling: number;
  resolve: Array<{ value: unknown; expectedTier: string }>;
  allowance: Array<{
    windowTokens: number;
    reservedOutputTokens: number;
    tier: string;
    expectedAllowance: number;
  }>;
  budget: Array<{
    windowTokens: number;
    reservedOutputTokens: number;
    marginTokens: number;
    expectedAvailableInputTokens: number;
  }>;
};

describe("R110 批二 context-tier 共享向量", () => {
  it("三档画像逐值与向量一致", () => {
    expect(vectors.profiles).toHaveLength(3);
    for (const vector of vectors.profiles) {
      const profile = CONTEXT_DEPTH_PROFILES[vector.tier as keyof typeof CONTEXT_DEPTH_PROFILES];
      expect(profile, `档位 ${vector.tier} 必须在位`).toBeDefined();
      expect(profile.retrievalSearchLimit).toBe(vector.retrievalSearchLimit);
      expect(profile.completeContextShare).toBe(vector.completeContextShare);
      expect(profile.safetyMarginTokens).toBe(vector.safetyMarginTokens);
    }
  });

  it("宽松解析向量逐条一致（非法/缺省回落 standard）", () => {
    for (const vector of vectors.resolve) {
      expect(resolveContextDepthProfile(vector.value).tier, `value=${String(vector.value)}`).toBe(
        vector.expectedTier,
      );
    }
  });

  it("完整上下文免选公式向量逐条一致（floor 整除+边距先扣）", () => {
    for (const vector of vectors.allowance) {
      const profile = resolveContextDepthProfile(vector.tier);
      const allowance = Math.floor(
        (vector.windowTokens
          - Math.max(0, vector.reservedOutputTokens)
          - Math.max(0, profile.safetyMarginTokens))
        / Math.max(1, profile.completeContextShare),
      );
      expect(allowance, `tier=${vector.tier} window=${vector.windowTokens}`).toBe(
        vector.expectedAllowance,
      );
    }
  });

  it("预算可用输入公式向量逐条一致（非负域）", () => {
    for (const vector of vectors.budget) {
      const available = vector.windowTokens
        - Math.max(0, vector.reservedOutputTokens)
        - Math.max(0, vector.marginTokens);
      expect(available).toBe(vector.expectedAvailableInputTokens);
    }
  });

  it("有名常量与画像表内部自洽", () => {
    expect(SEARCH_LIMIT_CEILING).toBe(vectors.searchLimitCeiling);
    expect(STANDARD_RETRIEVAL_SEARCH_LIMIT).toBe(SEARCH_LIMIT_CEILING);
    expect(FAST_RETRIEVAL_SEARCH_LIMIT).toBe(80);
    expect(DEEP_RETRIEVAL_SEARCH_LIMIT).toBe(400);
    expect(DEFAULT_CONTEXT_DEPTH_TIER).toBe("standard");
    expect(FAST_SAFETY_MARGIN_TOKENS).toBe(256);
    expect(SEMANTIC_PROMPT_OVERHEAD_TOKENS).toBe(4096);
    // 标准/深档安全边距 0=与既有行为逐字节一致（存量零回归锚点）。
    expect(CONTEXT_DEPTH_PROFILES.standard.safetyMarginTokens).toBe(0);
    expect(CONTEXT_DEPTH_PROFILES.deep.safetyMarginTokens).toBe(0);
    expect(CONTEXT_DEPTH_PROFILES.standard).toEqual(
      resolveContextDepthProfile(undefined),
    );
  });

  it("resolveContextDepthProfile 返回画像表同引用（零拷贝）", () => {
    const profile: ContextDepthProfile = resolveContextDepthProfile("fast");
    expect(profile).toBe(CONTEXT_DEPTH_PROFILES.fast);
  });
});
