import type { ChapterTrace, ContextPackage, ContextSource } from "../models/input-governance.js";
import { estimateTextTokens } from "../llm/provider.js";
import { isProtectedContextSource } from "./context-assembly.js";
import {
  contextSourceTier,
  contextSourceTierDescriptor,
  type ContextSourceTierId,
} from "./context-source-tier.js";

/** 层内排序特征透传形状（对齐 Rust ContextSourceRank：缺省维度省略）。 */
export interface ContextLensRank {
  readonly recency?: number;
  readonly frequency?: number;
  readonly hookBonus?: number;
}

/**
 * Context Lens——上下文装配透明投影（R21/391 号，四轮 P0）。
 *
 * 对标 Novelcrafter Codex 视图 / WNW 装配清单的"让作者看见模型看见了什么"：
 * 每章治理装配落盘的两件工件（`chapter-NNNN.context.json` 实际进入 prompt 的
 * 包 + `chapter-NNNN.trace.json` 治理留痕）在这里投影成单一只读视图：
 *
 *   - entries 以 context.json 为准（预算后真况），order=1 起装配序；
 *   - tier/precedence 按来源分类表现算（不信任留痕），protected 独立判定；
 *   - tokens 复用 367 号估算口径（estimateTextTokens），零新增计数器；
 *   - 压缩发生时包里只剩受保护条目 + 单条编译产物，被编译掉的原始来源与
 *     压缩前 token 从 trace.compression.sourceTokens 透传（preCompressionSources）。
 *
 * 纯函数零 IO——写作链不感知本模块；端点读盘后投影，UI 渲染。
 * 双端契约：`engine-rs/src/utils/context_lens.rs` 1:1 镜像；共享向量
 * `golden/context-lens-vectors.json`（TS：`golden-context-lens.test.ts`；
 * Rust 差分：`tests/golden_context_lens_diff.rs`）。
 *
 * R112/1828 号（v2）：条目内容指纹与缺失清单、未注入原因闭集、逐层构成——
 *   - entries[].sourceFingerprint：条目上的内容指纹透传（ContextSource 可选键，
 *     沿用 R104 批二键名；null = 未携带，即缺失清单口径）；
 *   - excluded（未注入原因闭集，AW9 四类）：`budget`（超预算被编译替代，
 *     产生点 trace.compression.compressedSources）、`keyword-miss`（检索候选
 *     未被语义选择选中，产生点 trace.retrieval.candidates−semanticSelectedIds；
 *     selectionMode=complete 或无语义选择时不推导=无口径不臆测）。
 *   - missing（缺失清单）：被选条目 excerpt 空缺 → `empty-excerpt`；
 *   - perTier（逐层构成）：entries 按 tier 聚合的条数与 token（precedence 降序，
 *     Lens UI 逐来源构成的数据面）。
 *
 * R112 批二/1842 号（v3）：闭集四类全接线 + 装配时新鲜度——
 *   - `group-closed`：实体卡场景命中却未注入。产生点 trace.codex.closed
 *     （Rust compose 装配留痕）：kind=capacity（命中数前 8 封顶被裁，book/series
 *     两层）与 kind=override（book 同名条目覆盖 series 条目，覆盖即省略）；
 *   - `book-mismatch`：series 条目 `books` 绑定不含当前书（kind=book-scope）——
 *     书域圈定是本批给系列正典补的真实产生点（无绑定的条目照旧全书适用）；
 *   - entries[].freshnessStatus：装配时把状态行携带的来源章指纹与该章当前正文
 *     指纹比对的结论（fresh/stale；章文件不可读=unknown；行未携带=null 不判定）。
 */

export const CONTEXT_LENS_VERSION = 3;

export interface ContextLensRank {
  readonly recency?: number;
  readonly frequency?: number;
  readonly hookBonus?: number;
}

/** 未注入原因闭集（AW9 四类；v3 起四类产生点全接线）。 */
export type ContextLensExcludeReason =
  | "budget"
  | "keyword-miss"
  | "group-closed"
  | "book-mismatch";

/** 实体卡关闭观测（trace.codex.closed 条目；Rust compose 装配留痕的两腿同形）。 */
export interface ContextLensCodexClosure {
  readonly name: string;
  readonly layer: "book" | "series";
  readonly kind: "capacity" | "override" | "book-scope";
  readonly books?: ReadonlyArray<string>;
}

export interface ContextLensExcluded {
  readonly source: string;
  readonly reason: ContextLensExcludeReason;
  readonly detail: string;
}

export interface ContextLensMissing {
  readonly source: string;
  readonly reason: "empty-excerpt";
}

export interface ContextLensPerTier {
  readonly tier: ContextSourceTierId;
  readonly entries: number;
  readonly tokens: number;
}

export interface ContextLensEntry {
  /** 1 起装配序（context.json 数组序，即 G2 优先级契约的最终序）。 */
  readonly order: number;
  readonly source: string;
  readonly tier: ContextSourceTierId;
  readonly tierPrecedence: number;
  readonly protected: boolean;
  readonly tokens: number;
  readonly compiled: boolean;
  readonly rank: ContextLensRank | null;
  /** 条目内容指纹（R112：沿用 R104 批二键名；null = 未携带）。 */
  readonly sourceFingerprint: string | null;
  /**
   * 装配时新鲜度（R112 批二）：状态行指纹 vs 来源章当前正文指纹的比对结论。
   * null = 行未携带指纹（不判定不臆测）。
   */
  readonly freshnessStatus: "fresh" | "stale" | "unknown" | null;
}

export interface ContextLensCompression {
  readonly compiledSource: string;
  readonly budgetTokens: number;
  readonly protectedTokens: number;
  readonly compressibleTokens: number;
  /** 压缩前被编译的原始可压缩来源与逐源 token（trace.compression.sourceTokens 透传）。 */
  readonly preCompressionSources: ReadonlyArray<{ readonly source: string; readonly tokens: number }>;
}

export interface ContextLens {
  readonly version: typeof CONTEXT_LENS_VERSION;
  readonly chapter: number;
  readonly entries: ReadonlyArray<ContextLensEntry>;
  readonly excluded: ReadonlyArray<ContextLensExcluded>;
  readonly missing: ReadonlyArray<ContextLensMissing>;
  readonly perTier: ReadonlyArray<ContextLensPerTier>;
  readonly compression: ContextLensCompression | null;
  readonly notes: ReadonlyArray<string>;
  readonly totals: {
    readonly entries: number;
    readonly protectedEntries: number;
    readonly compiledEntries: number;
    readonly tokens: number;
  };
}

/** 实体卡关闭观测 → 来源名（层前缀与注入面同构）。 */
function codexClosureSource(closure: ContextLensCodexClosure): string {
  return closure.layer === "book" ? `codex/${closure.name}` : `codex-series/${closure.name}`;
}

/** 未注入候选的排除判定（R112 闭集；产生点与顺序即契约）。 */
function deriveExcluded(
  trace: ChapterTrace,
  selectedSources: ReadonlySet<string>,
): ContextLensExcluded[] {
  const excluded: ContextLensExcluded[] = [];
  // budget：超预算被编译替代的原始可压缩来源（编译产物已在 entries 中）。
  for (const source of trace.compression?.compressedSources ?? []) {
    excluded.push({
      source,
      reason: "budget",
      detail: `compiled into ${trace.compression?.compiledSource ?? "runtime/compiled-compressible-context"}`,
    });
  }
  // group-closed：实体卡场景命中却未注入（trace.codex.closed 装配留痕——容量
  // 封顶与同名覆盖）。与 budget 同为 reason-major 序：同类内保持留痕序。
  // book-mismatch：series 条目书域圈定不含当前书。两类分开收集，闭集序
  // budget → group-closed → book-mismatch → keyword-miss（AW9 正典序）。
  const bookMismatched: ContextLensExcluded[] = [];
  for (const closure of trace.codex?.closed ?? []) {
    if (closure.kind === "book-scope") {
      bookMismatched.push({
        source: codexClosureSource(closure),
        reason: "book-mismatch",
        detail: `bound to books: ${(closure.books ?? []).join(",")}`,
      });
      continue;
    }
    excluded.push({
      source: codexClosureSource(closure),
      reason: "group-closed",
      detail: closure.kind === "capacity"
        ? "codex group closed at 8 scene-hit entries"
        : "overridden by book entry of the same name",
    });
  }
  excluded.push(...bookMismatched);
  // keyword-miss：检索候选未被语义选择选中。仅在语义选择确实在跑（selectionMode
  // =semantic 且选中集非空）时推导——complete 模式/无选择不臆测口径。
  const retrieval = trace.retrieval;
  if (retrieval?.selectionMode === "semantic" && retrieval.semanticSelectedIds.length > 0) {
    const selectedIds = new Set(retrieval.semanticSelectedIds);
    for (const candidate of retrieval.candidates) {
      if (selectedSources.has(candidate.source) || selectedIds.has(candidate.id)) continue;
      excluded.push({
        source: candidate.source,
        reason: "keyword-miss",
        detail: `semantic score ${candidate.score}`,
      });
    }
  }
  return excluded;
}

/** 缺失清单：被选条目正文摘录空缺（R112 批一口径——只做 empty-excerpt）。 */
function deriveMissing(entries: ReadonlyArray<ContextSource>): ContextLensMissing[] {
  return entries
    .filter((entry) => !entry.excerpt || entry.excerpt.trim().length === 0)
    .map((entry) => ({ source: entry.source, reason: "empty-excerpt" as const }));
}

/** 逐层构成：entries 按 tier 聚合条数与 token（precedence 降序）。 */
function derivePerTier(entries: ReadonlyArray<{
  tier: ContextSourceTierId;
  tokens: number;
}>): ContextLensPerTier[] {
  const order = [...CONTEXT_SOURCE_TIER_ORDER];
  const byTier = new Map<ContextSourceTierId, { entries: number; tokens: number }>();
  for (const entry of entries) {
    const slot = byTier.get(entry.tier) ?? { entries: 0, tokens: 0 };
    slot.entries += 1;
    slot.tokens += entry.tokens;
    byTier.set(entry.tier, slot);
  }
  return [...byTier.entries()]
    .map(([tier, agg]) => ({ tier, entries: agg.entries, tokens: agg.tokens }))
    .sort((left, right) => {
      const leftIndex = order.indexOf(left.tier);
      const rightIndex = order.indexOf(right.tier);
      return (leftIndex === -1 ? order.length : leftIndex) - (rightIndex === -1 ? order.length : rightIndex);
    });
}

/** tier 顺序表（precedence 降序的稳定推导——避免依赖 descriptor 的异常路径）。 */
const CONTEXT_SOURCE_TIER_ORDER: readonly ContextSourceTierId[] = [
  "book-fact",
  "book-planning",
  "book-memory",
  "user-reference",
  "deconstruction",
  "style-asset",
  "ephemeral",
];

/** 上下文装配透明投影：context.json（实况）× trace.json（留痕）→ 单一只读视图。 */
export function buildContextLens(params: {
  readonly contextPackage: ContextPackage;
  readonly trace: ChapterTrace;
}): ContextLens {
  const compression = params.trace.compression ?? null;
  const entries = params.contextPackage.selectedContext.map((entry, index) => {
    const tier = contextSourceTier(entry.source);
    return {
      order: index + 1,
      source: entry.source,
      tier,
      tierPrecedence: contextSourceTierDescriptor(tier).precedence,
      protected: isProtectedContextSource(entry),
      tokens: estimateContextLensSourceTokens(entry),
      compiled: compression?.compiledSource === entry.source,
      rank: (entry as { rank?: ContextLensRank | null }).rank ?? null,
      sourceFingerprint: entry.sourceFingerprint ?? null,
      freshnessStatus: entry.freshnessStatus ?? null,
    };
  });
  const excluded = deriveExcluded(params.trace, new Set(entries.map((entry) => entry.source)));
  const missing = deriveMissing(params.contextPackage.selectedContext);
  const perTier = derivePerTier(entries);
  return {
    version: CONTEXT_LENS_VERSION,
    chapter: params.contextPackage.chapter,
    entries,
    excluded,
    missing,
    perTier,
    compression: compression
      ? {
          compiledSource: compression.compiledSource,
          budgetTokens: compression.budgetTokens,
          protectedTokens: compression.protectedTokens,
          compressibleTokens: compression.compressibleTokens,
          preCompressionSources: (compression as { sourceTokens?: ContextLensCompression["preCompressionSources"] }).sourceTokens ?? [],
        }
      : null,
    notes: params.trace.notes,
    totals: {
      entries: entries.length,
      protectedEntries: entries.filter((entry) => entry.protected).length,
      compiledEntries: entries.filter((entry) => entry.compiled).length,
      tokens: entries.reduce((total, entry) => total + entry.tokens, 0),
    },
  };
}

/** 与 context-assembly 装配留痕同口径（source+reason+excerpt，空段剔除）。 */
function estimateContextLensSourceTokens(entry: ContextSource): number {
  return estimateTextTokens([entry.source, entry.reason, entry.excerpt].filter(Boolean).join("\n"));
}
