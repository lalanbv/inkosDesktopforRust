import type {
  ChapterTrace,
  ContextPackage,
} from "../models/input-governance.js";
import { estimateTextTokens } from "../llm/provider.js";
import {
  ChapterTraceSchema,
} from "../models/input-governance.js";
import type { PlanChapterOutput } from "../agents/planner.js";

export function buildGovernedTrace(params: {
  readonly chapterNumber: number;
  readonly plan: PlanChapterOutput;
  readonly contextPackage: ContextPackage;
  readonly composerInputs: ReadonlyArray<string>;
  readonly notes?: ReadonlyArray<string>;
  readonly compression?: ChapterTrace["compression"];
  readonly retrieval?: ChapterTrace["retrieval"];
}): ChapterTrace {
  const protectedEntries = params.contextPackage.selectedContext.filter((entry) =>
    isProtectedContextSource(entry),
  );
  const compressibleEntries = params.contextPackage.selectedContext.filter((entry) =>
    !isProtectedContextSource(entry),
  );
  const protectedTokens = sumContextTokens(protectedEntries);
  const compressibleTokens = sumContextTokens(compressibleEntries);

  return ChapterTraceSchema.parse({
    chapter: params.chapterNumber,
    plannerInputs: params.plan.plannerInputs,
    composerInputs: params.composerInputs,
    selectedSources: params.contextPackage.selectedContext.map((entry) => entry.source),
    contextTiers: {
      protectedSources: protectedEntries.map((entry) => entry.source),
      compressibleSources: compressibleEntries.map((entry) => entry.source),
    },
    tokenBudget: {
      protectedTokens,
      compressibleTokens,
      totalSelectedTokens: protectedTokens + compressibleTokens,
    },
    ...(params.compression ? { compression: params.compression } : {}),
    ...(params.retrieval ? { retrieval: params.retrieval } : {}),
    notes: params.notes ?? [],
  });
}

/**
 * 保护源（不可压缩）判定：按来源字符串查保护集——与 Rust
 * `is_protected_context_source` 1:1 同构（1828 号对齐：此前信任条目上的
 * `protection` 键，条目缺键时恒 false，与 Rust 的按源判定分叉——旧 golden
 * 的 protected=true 形态即 Rust 形态）。
 */
const PROTECTED_CONTEXT_SOURCES: ReadonlySet<string> = new Set([
  "runtime/chapter_memo",
  "story/current_focus.md",
  "story/author_intent.md",
  "story/audit_drift.md",
  "story/outline/story_frame.md",
  "story/story_bible.md",
  "story/outline/volume_map.md",
  "story/volume_outline.md",
  "story/parent_canon.md",
  "story/fanfic_canon.md",
]);

const PROTECTED_CONTEXT_SOURCE_PREFIXES: ReadonlyArray<string> = [
  "story/outline/story_frame.md#",
  "story/story_bible.md#",
  "story/outline/volume_map.md#",
  "story/volume_outline.md#",
  "story/current_state.md",
  "story/pending_hooks.md#",
  "runtime/hook_debt#",
];

export function isProtectedContextSource(input: { readonly source: string }): boolean {
  if (PROTECTED_CONTEXT_SOURCES.has(input.source)) return true;
  return PROTECTED_CONTEXT_SOURCE_PREFIXES.some((prefix) => input.source.startsWith(prefix));
}

function sumContextTokens(entries: ReadonlyArray<ContextPackage["selectedContext"][number]>): number {
  return entries.reduce((total, entry) => total + estimateContextSourceTokens(entry), 0);
}

function estimateContextSourceTokens(entry: ContextPackage["selectedContext"][number]): number {
  return estimateTextTokens([entry.source, entry.reason, entry.excerpt].filter(Boolean).join("\n"));
}
