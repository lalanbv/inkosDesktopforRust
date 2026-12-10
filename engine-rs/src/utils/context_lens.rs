//! Context Lens——上下文装配透明投影（R21/391 号，四轮 P0；R112/1828 号 v2、
//! 1842 号批二 v3）。
//!
//! TS 真源：`packages/core/src/utils/context-lens.ts`。纯函数零 IO：
//! 每章治理落盘的 `chapter-NNNN.context.json`（预算后实际进入 prompt 的包）
//! 与 `chapter-NNNN.trace.json`（治理留痕）投影成单一只读视图。
//! 共享向量 `packages/core/src/__tests__/golden/context-lens-vectors.json`
//! 差分：`tests/golden_context_lens_diff.rs`。
//!
//! R112 v2 增补：条目内容指纹透传（`sourceFingerprint`，沿用 R104 批二键名）、
//! 未注入原因闭集（`excluded`：budget＝trace.compression.compressedSources、
//! keyword-miss＝trace.retrieval.candidates−semanticSelectedIds，语义选择未跑
//! 时不推导）、缺失清单（`missing`：被选条目 excerpt 空缺）、逐层构成
//! （`perTier`：precedence 降序）。
//!
//! R112 批二/1842 号 v3 增补：闭集四类全接线——group-closed＝trace.codex.closed
//! 的 capacity/override（实体卡场景命中却未注入：命中数前 8 封顶被裁、book 同名
//! 条目覆盖 series 条目）、book-mismatch＝closed 的 book-scope（series 条目 books
//! 绑定不含当前书）；条目 `freshnessStatus` 透传（装配时状态行指纹 vs 来源章当前
//! 正文指纹；缺省 null=不判定不臆测）。

use serde::Serialize;
#[cfg(feature = "export-bindings")]
use ts_rs::TS;

use crate::models::input_governance::{
    ChapterTrace, ContextFreshnessStatus, ContextPackage, ContextSource, ContextSourceRank,
    TraceCodexClosure, TraceCodexClosureKind, TraceCodexLayer, TraceSourceTokens,
};
use crate::utils::context_assembly::{estimate_context_source_tokens, is_protected_context_source};
use crate::utils::context_source_tier::context_source_tier;

pub const CONTEXT_LENS_VERSION: u32 = 3;

/// 层内排序特征透传（复用 ContextSourceRank 序列化：缺省维度省略）。
pub type ContextLensRank = ContextSourceRank;

/// 未注入原因闭集（AW9 四类；v3 起四类产生点全接线）。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[cfg_attr(feature = "export-bindings", derive(TS))]
#[cfg_attr(feature = "export-bindings", ts(export))]
#[serde(rename_all = "kebab-case")]
pub enum ContextLensExcludeReason {
    Budget,
    KeywordMiss,
    GroupClosed,
    BookMismatch,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[cfg_attr(feature = "export-bindings", derive(TS))]
#[cfg_attr(feature = "export-bindings", ts(export))]
#[serde(rename_all = "camelCase")]
pub struct ContextLensExcluded {
    pub source: String,
    pub reason: ContextLensExcludeReason,
    pub detail: String,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[cfg_attr(feature = "export-bindings", derive(TS))]
#[cfg_attr(feature = "export-bindings", ts(export))]
#[serde(rename_all = "camelCase")]
pub struct ContextLensMissing {
    pub source: String,
    pub reason: String,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[cfg_attr(feature = "export-bindings", derive(TS))]
#[cfg_attr(feature = "export-bindings", ts(export))]
#[serde(rename_all = "camelCase")]
pub struct ContextLensPerTier {
    pub tier: String,
    pub entries: usize,
    pub tokens: u64,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[cfg_attr(feature = "export-bindings", derive(TS))]
#[cfg_attr(feature = "export-bindings", ts(export))]
#[serde(rename_all = "camelCase")]
pub struct ContextLensEntry {
    /// 1 起装配序（context.json 数组序，即 G2 优先级契约的最终序）。
    pub order: u32,
    pub source: String,
    pub tier: String,
    pub tier_precedence: i32,
    pub protected: bool,
    pub tokens: u64,
    pub compiled: bool,
    pub rank: Option<ContextSourceRank>,
    /// R112：条目内容指纹透传（缺省=未携带）。
    pub source_fingerprint: Option<String>,
    /// R112 批二：装配时新鲜度透传（缺省=行未携带指纹，不判定不臆测）。
    pub freshness_status: Option<ContextFreshnessStatus>,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[cfg_attr(feature = "export-bindings", derive(TS))]
#[cfg_attr(feature = "export-bindings", ts(export))]
#[serde(rename_all = "camelCase")]
pub struct ContextLensCompression {
    pub compiled_source: String,
    pub budget_tokens: u64,
    pub protected_tokens: u64,
    pub compressible_tokens: u64,
    /// 压缩前被编译的原始可压缩来源与逐源 token（trace.compression.sourceTokens 透传）。
    pub pre_compression_sources: Vec<TraceSourceTokens>,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[cfg_attr(feature = "export-bindings", derive(TS))]
#[cfg_attr(feature = "export-bindings", ts(export))]
#[serde(rename_all = "camelCase")]
pub struct ContextLensTotals {
    pub entries: usize,
    pub protected_entries: usize,
    pub compiled_entries: usize,
    pub tokens: u64,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[cfg_attr(feature = "export-bindings", derive(TS))]
#[cfg_attr(feature = "export-bindings", ts(export))]
#[serde(rename_all = "camelCase")]
pub struct ContextLens {
    pub version: u32,
    pub chapter: u32,
    pub entries: Vec<ContextLensEntry>,
    /// R112：未注入原因闭集（排除候选与被裁来源，推导顺序即契约）。
    pub excluded: Vec<ContextLensExcluded>,
    /// R112：缺失清单（被选条目正文摘录空缺）。
    pub missing: Vec<ContextLensMissing>,
    /// R112：逐层构成（条数与 token，precedence 降序）。
    pub per_tier: Vec<ContextLensPerTier>,
    /// 无留痕时序列化为 null（与 TS `compression: null` 对齐，不加 skip）。
    pub compression: Option<ContextLensCompression>,
    pub notes: Vec<String>,
    pub totals: ContextLensTotals,
}

/// tier 顺序表（precedence 降序的稳定推导，对齐 context_source_tier 的 precedence）。
const CONTEXT_SOURCE_TIER_ORDER: [&str; 7] = [
    "book-fact",
    "book-planning",
    "book-memory",
    "user-reference",
    "deconstruction",
    "style-asset",
    "ephemeral",
];

/// 实体卡关闭观测 → 来源名（层前缀与注入面同构）。
fn codex_closure_source(closure: &TraceCodexClosure) -> String {
    match closure.layer {
        TraceCodexLayer::Book => format!("codex/{}", closure.name),
        TraceCodexLayer::Series => format!("codex-series/{}", closure.name),
    }
}

/// 未注入候选的排除判定（R112 闭集；产生点与顺序即契约）。
fn derive_excluded(
    trace: &ChapterTrace,
    selected_sources: &std::collections::BTreeSet<String>,
) -> Vec<ContextLensExcluded> {
    let mut excluded = Vec::new();
    // budget：超预算被编译替代的原始可压缩来源（编译产物已在 entries 中）。
    if let Some(trail) = trace.compression.as_ref() {
        for source in &trail.compressed_sources {
            excluded.push(ContextLensExcluded {
                source: source.clone(),
                reason: ContextLensExcludeReason::Budget,
                detail: format!("compiled into {}", trail.compiled_source),
            });
        }
    }
    // group-closed：实体卡场景命中却未注入（trace.codex.closed 装配留痕——容量
    // 封顶与同名覆盖）；book-mismatch：series 条目书域圈定不含当前书。两类分开
    // 收集，闭集序 budget → group-closed → book-mismatch → keyword-miss（AW9
    // 正典序），同类内保持留痕序。
    let mut book_mismatched = Vec::new();
    for closure in trace
        .codex
        .as_ref()
        .map(|face| face.closed.as_slice())
        .unwrap_or(&[])
    {
        if closure.kind == TraceCodexClosureKind::BookScope {
            book_mismatched.push(ContextLensExcluded {
                source: codex_closure_source(closure),
                reason: ContextLensExcludeReason::BookMismatch,
                detail: format!(
                    "bound to books: {}",
                    closure.books.as_deref().unwrap_or_default().join(",")
                ),
            });
            continue;
        }
        excluded.push(ContextLensExcluded {
            source: codex_closure_source(closure),
            reason: ContextLensExcludeReason::GroupClosed,
            detail: if closure.kind == TraceCodexClosureKind::Capacity {
                "codex group closed at 8 scene-hit entries".to_string()
            } else {
                "overridden by book entry of the same name".to_string()
            },
        });
    }
    excluded.append(&mut book_mismatched);
    // keyword-miss：检索候选未被语义选择选中。仅在语义选择确实在跑
    // （selectionMode=semantic 且选中集非空）时推导——complete 模式不臆测口径。
    if let Some(retrieval) = trace.retrieval.as_ref() {
        if retrieval.selection_mode == "semantic" && !retrieval.semantic_selected_ids.is_empty() {
            let selected_ids: std::collections::BTreeSet<&str> = retrieval
                .semantic_selected_ids
                .iter()
                .map(String::as_str)
                .collect();
            for candidate in &retrieval.candidates {
                if selected_sources.contains(&candidate.source)
                    || selected_ids.contains(candidate.id.as_str())
                {
                    continue;
                }
                excluded.push(ContextLensExcluded {
                    source: candidate.source.clone(),
                    reason: ContextLensExcludeReason::KeywordMiss,
                    detail: format!("semantic score {}", candidate.score),
                });
            }
        }
    }
    excluded
}

/// 缺失清单：被选条目正文摘录空缺（R112 批一口径——只做 empty-excerpt）。
fn derive_missing(entries: &[ContextSource]) -> Vec<ContextLensMissing> {
    entries
        .iter()
        .filter(|entry| {
            entry
                .excerpt
                .as_ref()
                .map(|text| text.trim().is_empty())
                .unwrap_or(true)
        })
        .map(|entry| ContextLensMissing {
            source: entry.source.clone(),
            reason: "empty-excerpt".to_string(),
        })
        .collect()
}

/// 上下文装配透明投影：context.json（实况）× trace.json（留痕）→ 单一只读视图。
pub fn build_context_lens(context_package: &ContextPackage, trace: &ChapterTrace) -> ContextLens {
    let compression = trace.compression.as_ref();
    let entries: Vec<ContextLensEntry> = context_package
        .selected_context
        .iter()
        .enumerate()
        .map(|(index, entry)| {
            let tier = context_source_tier(&entry.source);
            ContextLensEntry {
                order: index as u32 + 1,
                source: entry.source.clone(),
                tier: tier.as_str().to_string(),
                tier_precedence: tier.precedence(),
                protected: is_protected_context_source(&entry.source),
                tokens: u64::from(estimate_context_source_tokens(entry)),
                compiled: compression
                    .map(|trail| trail.compiled_source == entry.source)
                    .unwrap_or(false),
                rank: entry.rank.clone(),
                source_fingerprint: entry.source_fingerprint.clone(),
                freshness_status: entry.freshness_status,
            }
        })
        .collect();
    let selected_sources: std::collections::BTreeSet<String> =
        entries.iter().map(|entry| entry.source.clone()).collect();
    let excluded = derive_excluded(trace, &selected_sources);
    let missing = derive_missing(&context_package.selected_context);
    // 逐层构成（条数与 token，precedence 降序——同 CONTEXT_SOURCE_TIER_ORDER 序）。
    let mut per_tier: Vec<ContextLensPerTier> = Vec::new();
    for tier_name in CONTEXT_SOURCE_TIER_ORDER {
        let tier_entries: Vec<&ContextLensEntry> = entries
            .iter()
            .filter(|entry| entry.tier == tier_name)
            .collect();
        if tier_entries.is_empty() {
            continue;
        }
        per_tier.push(ContextLensPerTier {
            tier: tier_name.to_string(),
            entries: tier_entries.len(),
            tokens: tier_entries.iter().map(|entry| entry.tokens).sum(),
        });
    }
    let totals = ContextLensTotals {
        entries: entries.len(),
        protected_entries: entries.iter().filter(|entry| entry.protected).count(),
        compiled_entries: entries.iter().filter(|entry| entry.compiled).count(),
        tokens: entries.iter().map(|entry| entry.tokens).sum(),
    };
    ContextLens {
        version: CONTEXT_LENS_VERSION,
        chapter: context_package.chapter,
        entries,
        excluded,
        missing,
        per_tier,
        compression: compression.map(|trail| ContextLensCompression {
            compiled_source: trail.compiled_source.clone(),
            budget_tokens: trail.budget_tokens,
            protected_tokens: trail.protected_tokens,
            compressible_tokens: trail.compressible_tokens,
            pre_compression_sources: trail
                .source_tokens
                .iter()
                .map(|item| TraceSourceTokens {
                    source: item.source.clone(),
                    tokens: item.tokens,
                })
                .collect(),
        }),
        notes: trace.notes.clone(),
        totals,
    }
}
