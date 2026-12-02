/**
 * R80/1753 号：提示缓存命中 token 归一（Rust 镜像 =
 * engine-rs/src/utils/cache_usage.rs，golden cache-usage-vectors.json 双端同读锁定）。
 *
 * 各服务商在响应用量对象里的缓存字段名与位置不一（v13 深化三 §4.1 对照表）：
 * - Anthropic 原生：`cache_read_input_tokens` / `cache_creation_input_tokens`
 * - DeepSeek：`prompt_cache_hit_tokens`（未命中部分在 prompt_cache_miss_tokens，非命中不计）
 * - OpenAI chat completions：`prompt_tokens_details.cached_tokens`
 * - OpenAI Responses 形态：`input_tokens_details.cached_tokens`
 * - Gemini OpenAI 兼容层：`total_cached_tokens`；Gemini 原生：`totalCachedTokens` /
 *   `cachedContentTokenCount`（含 snake_case `cached_content_token_count`）
 * - Kimi/Moonshot 等 OpenAI 兼容端点：与 OpenAI chat completions 同形态
 *
 * 归一口径：
 * - 只收**非负整数**（≤ Number.MAX_SAFE_INTEGER；浮点/负数/字符串/越界跳过）；
 * - 命中候选**先命中先得**（按上表优先级序），多形态字段同时出现时取第一个
 *   有效值（确定性，不重复加和）；
 * - 缓存写只认 Anthropic 形态（其余家无显式写缓存字段）；
 * - 无任何有效候选 → { cacheReadTokens: 0, cacheWriteTokens: 0 }。
 */

export interface CacheUsageSplit {
  readonly cacheReadTokens: number;
  readonly cacheWriteTokens: number;
}

/** 候选字段按优先级读一个有效值；全无效=缺省。 */
function firstValid(usage: Record<string, unknown>, paths: ReadonlyArray<readonly string[]>): number {
  for (const path of paths) {
    let cursor: unknown = usage;
    for (const key of path) {
      if (!cursor || typeof cursor !== "object" || Array.isArray(cursor)) {
        cursor = undefined;
        break;
      }
      cursor = (cursor as Record<string, unknown>)[key];
    }
    if (
      typeof cursor === "number" && Number.isInteger(cursor) && cursor >= 0
      && cursor <= Number.MAX_SAFE_INTEGER
    ) {
      return cursor;
    }
  }
  return 0;
}

export function normalizeCacheUsage(usage: unknown): CacheUsageSplit {
  if (!usage || typeof usage !== "object" || Array.isArray(usage)) {
    return { cacheReadTokens: 0, cacheWriteTokens: 0 };
  }
  const record = usage as Record<string, unknown>;
  const cacheReadTokens = firstValid(record, [
    ["cache_read_input_tokens"], // Anthropic 原生
    ["prompt_cache_hit_tokens"], // DeepSeek
    ["prompt_tokens_details", "cached_tokens"], // OpenAI chat completions
    ["input_tokens_details", "cached_tokens"], // OpenAI Responses 形态
    ["total_cached_tokens"], // Gemini OpenAI 兼容层
    ["totalCachedTokens"], // Gemini 原生 camelCase
    ["cachedContentTokenCount"], // Gemini 原生 usageMetadata
    ["cached_content_token_count"], // Gemini 原生 snake_case
  ]);
  const cacheWriteTokens = firstValid(record, [
    ["cache_creation_input_tokens"], // Anthropic 原生
    ["cacheCreationInputTokens"], // Anthropic camelCase（SDK 中转）
  ]);
  return { cacheReadTokens, cacheWriteTokens };
}
