//! R110 批二/1844 号：context-tier 共享向量双腿同读（TS golden-context-tier.test
//! 同一 JSON）。锁三档画像逐值、宽松解析回落面、完整上下文免选公式（floor 整除）
//! 与预算可用输入公式（非负域）与 TS `packages/core/src/utils/context-tier.ts`
//! 逐项一致。
use inkos_engine::utils::context_tier::{
    context_depth_profile, resolve_context_depth_profile, ContextDepthTier,
    DEEP_RETRIEVAL_SEARCH_LIMIT, FAST_RETRIEVAL_SEARCH_LIMIT, FAST_SAFETY_MARGIN_TOKENS,
    SEARCH_LIMIT_CEILING, STANDARD_RETRIEVAL_SEARCH_LIMIT,
};

const VECTORS: &str =
    include_str!("../../packages/core/src/__tests__/golden/context-tier-vectors.json");

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct Vectors {
    #[allow(dead_code)]
    version: u32,
    profiles: Vec<ProfileVector>,
    search_limit_ceiling: u64,
    resolve: Vec<ResolveVector>,
    allowance: Vec<AllowanceVector>,
    budget: Vec<BudgetVector>,
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct ProfileVector {
    tier: String,
    retrieval_search_limit: usize,
    complete_context_share: u64,
    safety_margin_tokens: u64,
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct ResolveVector {
    value: Option<serde_json::Value>,
    expected_tier: String,
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct AllowanceVector {
    window_tokens: u64,
    reserved_output_tokens: u64,
    tier: String,
    expected_allowance: u64,
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct BudgetVector {
    window_tokens: u64,
    reserved_output_tokens: u64,
    margin_tokens: u64,
    expected_available_input_tokens: u64,
}

fn tier_of(name: &str) -> ContextDepthTier {
    match name {
        "fast" => ContextDepthTier::Fast,
        "deep" => ContextDepthTier::Deep,
        "standard" => ContextDepthTier::Standard,
        other => panic!("未知档位: {other}"),
    }
}

/// JSON null/缺省在 TS 侧都是 `undefined` 语义；向量里 value 可能是 null 或标量。
fn resolve_value(value: Option<&serde_json::Value>) -> Option<String> {
    value.and_then(|v| v.as_str().map(str::to_string))
}

#[test]
fn profiles_match_shared_vectors() {
    let vectors: Vectors = serde_json::from_str(VECTORS).expect("向量可解析");
    assert_eq!(vectors.profiles.len(), 3);
    for vector in &vectors.profiles {
        let profile = context_depth_profile(tier_of(&vector.tier));
        assert_eq!(
            profile.retrieval_search_limit, vector.retrieval_search_limit,
            "档位 {} 检索窗口漂移",
            vector.tier
        );
        assert_eq!(
            profile.complete_context_share, vector.complete_context_share,
            "档位 {} 免选份额漂移",
            vector.tier
        );
        assert_eq!(
            profile.safety_margin_tokens, vector.safety_margin_tokens,
            "档位 {} 安全边距漂移",
            vector.tier
        );
    }
    assert_eq!(vectors.search_limit_ceiling, SEARCH_LIMIT_CEILING as u64);
    assert_eq!(SEARCH_LIMIT_CEILING, 200);
    assert_eq!(STANDARD_RETRIEVAL_SEARCH_LIMIT, SEARCH_LIMIT_CEILING);
    assert_eq!(FAST_RETRIEVAL_SEARCH_LIMIT, 80);
    assert_eq!(DEEP_RETRIEVAL_SEARCH_LIMIT, 400);
    assert_eq!(FAST_SAFETY_MARGIN_TOKENS, 256);
}

#[test]
fn resolve_and_formulas_match_shared_vectors() {
    let vectors: Vectors = serde_json::from_str(VECTORS).expect("向量可解析");
    for vector in &vectors.resolve {
        let resolved =
            resolve_context_depth_profile(resolve_value(vector.value.as_ref()).as_deref());
        assert_eq!(
            resolved.tier.as_str(),
            vector.expected_tier,
            "value={:?}",
            vector.value
        );
    }
    for vector in &vectors.allowance {
        let profile = resolve_context_depth_profile(Some(&vector.tier));
        // 完整上下文免选公式：floor 整除 = u64 整数除法（向量非负域）。
        let allowance = (vector
            .window_tokens
            .saturating_sub(vector.reserved_output_tokens)
            .saturating_sub(profile.safety_margin_tokens))
            / profile.complete_context_share.max(1);
        assert_eq!(
            allowance, vector.expected_allowance,
            "tier={} window={}",
            vector.tier, vector.window_tokens
        );
    }
    for vector in &vectors.budget {
        let available = vector
            .window_tokens
            .saturating_sub(vector.reserved_output_tokens)
            .saturating_sub(vector.margin_tokens);
        assert_eq!(available, vector.expected_available_input_tokens);
    }
}
