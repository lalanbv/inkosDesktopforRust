// R110 批二/1844 号：三档上下文预算与显式预留（v20 深化三 §4.5④，AW8）。
//
// 快/标准/深三档，检索深度随档位；输出预留与安全边距写成有名字的量。
// 档位来自书级配置 book.json 的 `writing.contextDepth`（宽松字符串键——非法/
// 缺省一律回落 standard，与 trash retentionDays / backup.intervalHours 同水位
// 降级：非法值不毁书加载）。standard 档与既有行为逐字节一致（存量零回归）。

export type ContextDepthTier = "fast" | "standard" | "deep";

export interface ContextDepthProfile {
  readonly tier: ContextDepthTier;
  /** 检索深度：故事记忆 BM25 候选窗口（LocalSearchIndex 检索上限）。 */
  readonly retrievalSearchLimit: number;
  /**
   * 完整上下文免选份额分母：完整集 ≤ (窗口−输出预留−安全边距)/share 时跳过
   * 语义选择（既有 `/2` 语义的有名化——另一半留给消费面的指令/方法/正文/协议）。
   */
  readonly completeContextShare: number;
  /** 安全边距：预算判定前从可用输入显式扣除（token 估算为启发式，留余量）。 */
  readonly safetyMarginTokens: number;
}

/** 检索面共享上限（LocalSearchIndex 组件与检索 API 面的既有契约 1..=200）。 */
export const SEARCH_LIMIT_CEILING = 200;

/** 快档检索窗口（小语义选择器提示=快档主杠杆）。 */
export const FAST_RETRIEVAL_SEARCH_LIMIT = 80;
/** 标准档检索窗口（=检索面共享上限；Rust 旧值 32 是 244 号移植时镜像的
 * TS b399a8d3 改造前旧形——考古 1844 号，本号对齐）。 */
export const STANDARD_RETRIEVAL_SEARCH_LIMIT = SEARCH_LIMIT_CEILING;
/** 深档检索窗口（索引组件按调用方 maxLimit 放行；检索 API 面契约不变）。 */
export const DEEP_RETRIEVAL_SEARCH_LIMIT = 400;

/** 完整上下文免选份额（消费面的另一半=指令/方法/正文/协议）。 */
export const COMPLETE_CONTEXT_ALLOWANCE_SHARE = 2;
/** 快档安全边距（提前 256 token 进入压缩=更小写作上下文）。 */
export const FAST_SAFETY_MARGIN_TOKENS = 256;
/** 标准/深档安全边距（0=与既有预算行为逐字节一致）。 */
export const STANDARD_SAFETY_MARGIN_TOKENS = 0;

export const DEFAULT_CONTEXT_DEPTH_TIER: ContextDepthTier = "standard";

export const CONTEXT_DEPTH_PROFILES: Readonly<
  Record<ContextDepthTier, ContextDepthProfile>
> = {
  fast: {
    tier: "fast",
    retrievalSearchLimit: FAST_RETRIEVAL_SEARCH_LIMIT,
    completeContextShare: COMPLETE_CONTEXT_ALLOWANCE_SHARE,
    safetyMarginTokens: FAST_SAFETY_MARGIN_TOKENS,
  },
  standard: {
    tier: "standard",
    retrievalSearchLimit: STANDARD_RETRIEVAL_SEARCH_LIMIT,
    completeContextShare: COMPLETE_CONTEXT_ALLOWANCE_SHARE,
    safetyMarginTokens: STANDARD_SAFETY_MARGIN_TOKENS,
  },
  deep: {
    tier: "deep",
    retrievalSearchLimit: DEEP_RETRIEVAL_SEARCH_LIMIT,
    completeContextShare: COMPLETE_CONTEXT_ALLOWANCE_SHARE,
    safetyMarginTokens: STANDARD_SAFETY_MARGIN_TOKENS,
  },
};

/** 宽松解析：缺省/非法回落 standard（键写自由面 + 非法值不毁书加载）。 */
export function resolveContextDepthProfile(value: unknown): ContextDepthProfile {
  const tier: ContextDepthTier =
    value === "fast" || value === "standard" || value === "deep"
      ? value
      : DEFAULT_CONTEXT_DEPTH_TIER;
  return CONTEXT_DEPTH_PROFILES[tier];
}

/** 语义精简输入的提示开销预留（semantic-input 既有 4096 缺省的有名化）。 */
export const SEMANTIC_PROMPT_OVERHEAD_TOKENS = 4096;
