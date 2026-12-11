//! R110 批二/1844 号：三档上下文预算与显式预留（v20 深化三 §4.5④，AW8）。
//!
//! TS 镜像 = `packages/core/src/utils/context-tier.ts`（golden
//! context-tier-vectors 双腿同读锁逐值一致）。快/标准/深三档，检索深度随档位；
//! 输出预留与安全边距写成有名字的量。档位来自书级配置 book.json 的
//! `writing.contextDepth`（宽松字符串——非法/缺省回落 standard，非法值不毁书
//! 加载）。standard 档与既有行为逐字节一致（存量零回归）。

/// 档位（值域与 TS `ContextDepthTier` 一致）。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ContextDepthTier {
    Fast,
    Standard,
    Deep,
}

impl ContextDepthTier {
    pub fn as_str(self) -> &'static str {
        match self {
            ContextDepthTier::Fast => "fast",
            ContextDepthTier::Standard => "standard",
            ContextDepthTier::Deep => "deep",
        }
    }
}

/// 档位画像（与 TS `ContextDepthProfile` 逐值一致）。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ContextDepthProfile {
    pub tier: ContextDepthTier,
    /// 检索深度：故事记忆 BM25 候选窗口。
    pub retrieval_search_limit: usize,
    /// 完整上下文免选份额分母（TS 侧消费；Rust compose 无 TS 的完整集免选
    /// 快路，数值随 golden 锁一致）。
    pub complete_context_share: u64,
    /// 安全边距：预算判定前从可用输入显式扣除。
    pub safety_margin_tokens: u64,
}

/// 检索面共享上限（LocalSearchIndex 组件与检索 API 面的既有契约 1..=200）。
pub const SEARCH_LIMIT_CEILING: usize = 200;

/// 快档检索窗口。
pub const FAST_RETRIEVAL_SEARCH_LIMIT: usize = 80;
/// 标准档检索窗口（=检索面共享上限；Rust 旧值 32 是 244 号移植时镜像的
/// TS b399a8d3 改造前旧形——考古 1844 号，本号对齐）。
pub const STANDARD_RETRIEVAL_SEARCH_LIMIT: usize = SEARCH_LIMIT_CEILING;
/// 深档检索窗口（索引组件按调用方 max_limit 放行；检索 API 面契约不变）。
pub const DEEP_RETRIEVAL_SEARCH_LIMIT: usize = 400;

/// 完整上下文免选份额（消费面的另一半=指令/方法/正文/协议）。
pub const COMPLETE_CONTEXT_ALLOWANCE_SHARE: u64 = 2;
/// 快档安全边距。
pub const FAST_SAFETY_MARGIN_TOKENS: u64 = 256;
/// 标准/深档安全边距（0=与既有预算行为逐字节一致）。
pub const STANDARD_SAFETY_MARGIN_TOKENS: u64 = 0;

/// 缺省档（book.json 未带键时）。
pub const DEFAULT_CONTEXT_DEPTH_TIER: ContextDepthTier = ContextDepthTier::Standard;

/// 三档画像表（构造函数单源，逐值 golden 锁定）。
pub fn context_depth_profile(tier: ContextDepthTier) -> ContextDepthProfile {
    match tier {
        ContextDepthTier::Fast => ContextDepthProfile {
            tier,
            retrieval_search_limit: FAST_RETRIEVAL_SEARCH_LIMIT,
            complete_context_share: COMPLETE_CONTEXT_ALLOWANCE_SHARE,
            safety_margin_tokens: FAST_SAFETY_MARGIN_TOKENS,
        },
        ContextDepthTier::Standard => ContextDepthProfile {
            tier,
            retrieval_search_limit: STANDARD_RETRIEVAL_SEARCH_LIMIT,
            complete_context_share: COMPLETE_CONTEXT_ALLOWANCE_SHARE,
            safety_margin_tokens: STANDARD_SAFETY_MARGIN_TOKENS,
        },
        ContextDepthTier::Deep => ContextDepthProfile {
            tier,
            retrieval_search_limit: DEEP_RETRIEVAL_SEARCH_LIMIT,
            complete_context_share: COMPLETE_CONTEXT_ALLOWANCE_SHARE,
            safety_margin_tokens: STANDARD_SAFETY_MARGIN_TOKENS,
        },
    }
}

/// 宽松解析：缺省/非法回落 standard（键写自由面 + 非法值不毁书加载）。
/// 字面量与 TS 严格等值一致（不做 trim/大小写归一）。
pub fn resolve_context_depth_profile(value: Option<&str>) -> ContextDepthProfile {
    let tier = match value {
        Some("fast") => ContextDepthTier::Fast,
        Some("deep") => ContextDepthTier::Deep,
        _ => DEFAULT_CONTEXT_DEPTH_TIER,
    };
    context_depth_profile(tier)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn profiles_match_named_constants() {
        let fast = context_depth_profile(ContextDepthTier::Fast);
        assert_eq!(fast.retrieval_search_limit, FAST_RETRIEVAL_SEARCH_LIMIT);
        assert_eq!(fast.retrieval_search_limit, 80);
        assert_eq!(fast.safety_margin_tokens, FAST_SAFETY_MARGIN_TOKENS);
        assert_eq!(fast.safety_margin_tokens, 256);
        assert_eq!(
            fast.complete_context_share,
            COMPLETE_CONTEXT_ALLOWANCE_SHARE
        );

        let standard = context_depth_profile(ContextDepthTier::Standard);
        assert_eq!(
            standard.retrieval_search_limit,
            STANDARD_RETRIEVAL_SEARCH_LIMIT
        );
        assert_eq!(standard.retrieval_search_limit, 200);
        assert_eq!(standard.safety_margin_tokens, 0);

        let deep = context_depth_profile(ContextDepthTier::Deep);
        assert_eq!(deep.retrieval_search_limit, DEEP_RETRIEVAL_SEARCH_LIMIT);
        assert_eq!(deep.retrieval_search_limit, 400);
        assert_eq!(deep.safety_margin_tokens, 0);
    }

    #[test]
    fn resolve_falls_back_to_standard_on_missing_or_invalid() {
        assert_eq!(
            resolve_context_depth_profile(None).tier,
            ContextDepthTier::Standard
        );
        assert_eq!(
            resolve_context_depth_profile(Some("standard")).tier,
            ContextDepthTier::Standard
        );
        assert_eq!(
            resolve_context_depth_profile(Some("fast")).tier,
            ContextDepthTier::Fast
        );
        assert_eq!(
            resolve_context_depth_profile(Some("deep")).tier,
            ContextDepthTier::Deep
        );
        // 非法值不毁书：一律回落 standard。
        assert_eq!(
            resolve_context_depth_profile(Some("quick")).tier,
            ContextDepthTier::Standard
        );
        assert_eq!(
            resolve_context_depth_profile(Some("")).tier,
            ContextDepthTier::Standard
        );
        assert_eq!(
            resolve_context_depth_profile(Some(" fast ")).tier,
            ContextDepthTier::Standard,
            "档位字面量严格等值（不 trim，与 TS 一致）"
        );
        assert_eq!(
            resolve_context_depth_profile(Some("FAST")).tier,
            ContextDepthTier::Standard,
            "档位字面量区分大小写（与 TS 严格等值一致）"
        );
    }
}
