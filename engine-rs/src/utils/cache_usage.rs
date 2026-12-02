//! R80/1753 号：提示缓存命中 token 归一（TS 镜像 =
//! packages/core/src/utils/cache-usage.ts，golden cache-usage-vectors.json
//! 双端同读锁定）。
//!
//! 各服务商在响应用量对象里的缓存字段名与位置不一（v13 深化三 §4.1 对照表）：
//! - Anthropic 原生：`cache_read_input_tokens` / `cache_creation_input_tokens`
//! - DeepSeek：`prompt_cache_hit_tokens`（miss 不计，未命中不是命中）
//! - OpenAI chat completions：`prompt_tokens_details.cached_tokens`
//! - OpenAI Responses 形态：`input_tokens_details.cached_tokens`
//! - Gemini OpenAI 兼容层：`total_cached_tokens`；Gemini 原生：`totalCachedTokens` /
//!   `cachedContentTokenCount`（含 snake_case）
//! - Kimi/Moonshot 等 OpenAI 兼容端点：与 OpenAI chat completions 同形态
//!
//! 归一口径（与 TS 逐值同构）：
//! - 只收非负整数（≤ 2^53-1 = Number.MAX_SAFE_INTEGER；浮点/负数/字符串/越界跳过——
//!   serde_json 对 `3.5`/`"1024"`/负数的 `as_f64` 路径与 TS `Number.isInteger`
//!   逐值对齐，`1e21` 这类超 2^53 的整数表示在 TS 侧是精确整数但不可靠，统一拒收）；
//! - 候选**先命中先得**（优先级序，多形态字段同时出现取第一个有效值，不重复加和）；
//! - 缓存写只认 Anthropic 形态；
//! - 无任何有效候选 → 零值。

use serde_json::Value;

/// 归一结果（TS `CacheUsageSplit` 镜像）。
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CacheUsageSplit {
    pub cache_read_tokens: u64,
    pub cache_write_tokens: u64,
}

/// 2^53-1：与 TS `Number.MAX_SAFE_INTEGER` 对齐的值上限。
const MAX_SAFE_INTEGER: f64 = 9_007_199_254_740_991.0;

/// 值有效性：非负整数且 ≤ 2^53-1（f64 路径与 TS `Number.isInteger` 逐值对齐——
/// serde_json 的 `3.0` 是 f64，`as_u64` 会拒收而 TS `Number.isInteger(3.0)` 放行，
/// 统一走 f64 分数位判定消歧）。
fn valid_count(value: Option<&Value>) -> Option<u64> {
    let n = value?.as_f64()?;
    if n >= 0.0 && n.fract() == 0.0 && n <= MAX_SAFE_INTEGER {
        Some(n as u64)
    } else {
        None
    }
}

/// 候选路径先命中先得：每条路径形如 `["prompt_tokens_details", "cached_tokens"]`。
fn first_valid(usage: &Value, paths: &[&[&str]]) -> u64 {
    for path in paths {
        let mut cursor = usage;
        let mut valid = true;
        for key in path.iter() {
            let next = cursor.get(*key);
            match next {
                Some(next) => cursor = next,
                None => {
                    valid = false;
                    break;
                }
            }
        }
        if valid {
            if let Some(count) = valid_count(Some(cursor)) {
                return count;
            }
        }
    }
    0
}

pub fn normalize_cache_usage(usage: &Value) -> CacheUsageSplit {
    if !usage.is_object() {
        return CacheUsageSplit::default();
    }
    let cache_read_tokens = first_valid(
        usage,
        &[
            &["cache_read_input_tokens"],
            &["prompt_cache_hit_tokens"],
            &["prompt_tokens_details", "cached_tokens"],
            &["input_tokens_details", "cached_tokens"],
            &["total_cached_tokens"],
            &["totalCachedTokens"],
            &["cachedContentTokenCount"],
            &["cached_content_token_count"],
        ],
    );
    let cache_write_tokens = first_valid(
        usage,
        &[
            &["cache_creation_input_tokens"],
            &["cacheCreationInputTokens"],
        ],
    );
    CacheUsageSplit {
        cache_read_tokens,
        cache_write_tokens,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const GOLDEN: &str =
        include_str!("../../../packages/core/src/__tests__/golden/cache-usage-vectors.json");

    /// 共享 golden 双端同读：逐向量归一结果与 expected 逐键相等。
    #[test]
    fn golden_locks_cache_usage_checks() {
        let parsed: Value = serde_json::from_str(GOLDEN).expect("golden 是合法 JSON");
        let vectors = parsed
            .get("vectors")
            .and_then(Value::as_array)
            .expect("golden 带 vectors 数组");
        assert!(!vectors.is_empty(), "golden 至少一组向量");
        for vector in vectors {
            let name = vector.get("name").and_then(Value::as_str).unwrap_or("?");
            let usage = vector.get("usage").unwrap_or(&Value::Null);
            let expected = vector.get("expected").expect("每组向量带 expected");
            let split = normalize_cache_usage(usage);
            assert_eq!(
                split.cache_read_tokens,
                expected
                    .get("cacheReadTokens")
                    .and_then(Value::as_u64)
                    .unwrap_or(0),
                "向量 {name} 的 cacheReadTokens 与 golden 不一致"
            );
            assert_eq!(
                split.cache_write_tokens,
                expected
                    .get("cacheWriteTokens")
                    .and_then(Value::as_u64)
                    .unwrap_or(0),
                "向量 {name} 的 cacheWriteTokens 与 golden 不一致"
            );
        }
    }

    #[test]
    fn non_object_inputs_yield_zero() {
        assert_eq!(
            normalize_cache_usage(&Value::Null),
            CacheUsageSplit::default()
        );
        assert_eq!(
            normalize_cache_usage(&Value::Bool(true)),
            CacheUsageSplit::default()
        );
        assert_eq!(
            normalize_cache_usage(&serde_json::json!(["x"])),
            CacheUsageSplit::default()
        );
        assert_eq!(
            normalize_cache_usage(&serde_json::json!("str")),
            CacheUsageSplit::default()
        );
    }

    /// 3.0 浮点表示：serde_json 解析为 f64——与 TS Number.isInteger(3.0)=true 对齐放行。
    #[test]
    fn float_integer_representation_accepted() {
        let split = normalize_cache_usage(&serde_json::json!({ "total_cached_tokens": 3.0 }));
        assert_eq!(split.cache_read_tokens, 3);
    }

    #[test]
    fn zero_split_on_empty_object() {
        assert_eq!(
            normalize_cache_usage(&serde_json::json!({})),
            CacheUsageSplit::default()
        );
    }
}
