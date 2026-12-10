import { useEffect, useState } from "react";
import { fetchJson } from "../hooks/use-api";
import { tr } from "../lib/app-language";

interface LensEntry {
  readonly order: number;
  readonly source: string;
  readonly tier: string;
  readonly tierPrecedence: number;
  readonly protected: boolean;
  readonly tokens: number;
  readonly compiled: boolean;
  readonly rank: { readonly recency?: number; readonly frequency?: number; readonly hookBonus?: number } | null;
  readonly sourceFingerprint: string | null;
  readonly freshnessStatus: "fresh" | "stale" | "unknown" | null;
}

interface LensExcluded {
  readonly source: string;
  readonly reason: "budget" | "keyword-miss" | "group-closed" | "book-mismatch";
  readonly detail: string;
}

interface LensPerTier {
  readonly tier: string;
  readonly entries: number;
  readonly tokens: number;
}

interface ContextLens {
  readonly version: number;
  readonly chapter: number;
  readonly entries: ReadonlyArray<LensEntry>;
  readonly excluded: ReadonlyArray<LensExcluded>;
  readonly perTier: ReadonlyArray<LensPerTier>;
  readonly compression: {
    readonly compiledSource: string;
    readonly budgetTokens: number;
    readonly protectedTokens: number;
    readonly compressibleTokens: number;
    readonly preCompressionSources: ReadonlyArray<{ readonly source: string; readonly tokens: number }>;
  } | null;
  readonly notes: ReadonlyArray<string>;
  readonly totals: {
    readonly entries: number;
    readonly protectedEntries: number;
    readonly compiledEntries: number;
    readonly tokens: number;
  };
}

/** 未注入原因展示标签（AW9 闭集四类）。 */
function excludeReasonLabel(reason: LensExcluded["reason"]): string {
  const zh: Record<LensExcluded["reason"], string> = {
    budget: "预算",
    "keyword-miss": "关键词未命中",
    "group-closed": "分组已关闭",
    "book-mismatch": "书不匹配",
  };
  const en: Record<LensExcluded["reason"], string> = {
    budget: "Budget",
    "keyword-miss": "Keyword miss",
    "group-closed": "Group closed",
    "book-mismatch": "Book mismatch",
  };
  return tr(zh[reason] ?? reason, en[reason] ?? reason);
}

/** 新鲜度徽标文案（null=行未携带指纹，不展示）。 */
function freshnessLabel(status: "fresh" | "stale" | "unknown"): string {
  const zh = { fresh: "新鲜", stale: "已脏", unknown: "未知" } as const;
  const en = { fresh: "fresh", stale: "stale", unknown: "unknown" } as const;
  return tr(zh[status], en[status]);
}

function freshnessClass(status: "fresh" | "stale" | "unknown"): string {
  return status === "fresh"
    ? "bg-emerald-600/15 text-emerald-700"
    : status === "stale"
      ? "bg-red-500/15 text-red-600"
      : "bg-muted text-muted-foreground";
}

/** 层级中英标签（tier id → 展示名；与 G2 契约七层一致）。 */
function tierLabel(tier: string): string {
  const zh: Record<string, string> = {
    "book-fact": "本书事实",
    "book-planning": "本书规划",
    "book-memory": "本书时序记忆",
    "user-reference": "参考资料",
    deconstruction: "拆书结论",
    "style-asset": "写法资产",
    ephemeral: "临时/未注册",
  };
  const en: Record<string, string> = {
    "book-fact": "Book facts",
    "book-planning": "Book planning",
    "book-memory": "Book memory",
    "user-reference": "User references",
    deconstruction: "Deconstruction",
    "style-asset": "Style assets",
    ephemeral: "Ephemeral",
  };
  return tr(zh[tier] ?? tier, en[tier] ?? tier);
}

/**
 * R21/391 号：Context Lens——上下文装配透明面板（书籍详情挂载，纯读）。
 * 回放每章治理装配：实际进入 prompt 的条目（层级/保护/token/排序特征）
 * + 压缩留痕（被编译的原始来源与压缩前 token）。让作者看见"模型看见了什么"。
 * R112 批二/1842 号：逐层构成条（每层条数与 token 占比）、未注入原因闭集
 * （budget/keyword-miss/group-closed/book-mismatch 四类，作者终于能看到
 * 「有什么想看而没看到、为什么」）、装配时新鲜度徽标与条目指纹。
 */
export function ContextLensPanel({ bookId }: { bookId: string }) {
  const [chapters, setChapters] = useState<ReadonlyArray<number>>([]);
  const [chapter, setChapter] = useState<number>(0);
  const [lens, setLens] = useState<ContextLens | null>(null);
  const [error, setError] = useState("");

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      setLens(null);
      setError("");
      try {
        const data = await fetchJson<{ chapters: ReadonlyArray<number> }>(
          `/books/${encodeURIComponent(bookId)}/context-lens`,
        );
        if (cancelled) return;
        setChapters(data.chapters);
        setChapter(data.chapters.length > 0 ? data.chapters[data.chapters.length - 1]! : 0);
      } catch {
        if (!cancelled) setChapters([]);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [bookId]);

  useEffect(() => {
    if (!chapter) return;
    let cancelled = false;
    void (async () => {
      try {
        const data = await fetchJson<ContextLens>(
          `/books/${encodeURIComponent(bookId)}/context-lens/${chapter}`,
        );
        if (!cancelled) {
          setLens(data);
          setError("");
        }
      } catch (cause) {
        if (!cancelled) {
          setLens(null);
          setError(cause instanceof Error ? cause.message : String(cause));
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [bookId, chapter]);

  if (chapters.length === 0) {
    return (
      <div className="rounded-lg border border-border/60 p-4 space-y-2">
        <h3 className="text-xs font-bold uppercase tracking-wider text-muted-foreground">
          {tr("上下文透视", "Context lens")}
        </h3>
        <p className="text-xs text-muted-foreground italic">
          {tr(
            "暂无装配留痕——写一章后可回放该章上下文装配清单。",
            "No assembly traces yet — write a chapter to replay its context assembly.",
          )}
        </p>
      </div>
    );
  }

  return (
    <div className="rounded-lg border border-border/60 p-4 space-y-2">
      <div className="flex items-center justify-between gap-2">
        <h3 className="text-xs font-bold uppercase tracking-wider text-muted-foreground">
          {tr("上下文透视", "Context lens")}
        </h3>
        <select
          aria-label={tr("透视章节", "Lens chapter")}
          value={chapter}
          onChange={(event) => setChapter(Number(event.target.value))}
          className="text-xs border border-border rounded-md px-2 py-1 bg-background"
        >
          {chapters.map((value) => (
            <option key={value} value={value}>
              {tr(`第 ${value} 章`, `Chapter ${value}`)}
            </option>
          ))}
        </select>
      </div>
      {error && <p className="text-[11px] text-red-600">{error}</p>}
      {lens && (
        <div className="space-y-2">
          <p className="text-[11px] text-muted-foreground">
            {tr(
              `${lens.totals.entries} 条来源 · 受保护 ${lens.totals.protectedEntries} · 约 ${lens.totals.tokens} tokens`,
              `${lens.totals.entries} sources · ${lens.totals.protectedEntries} protected · ~${lens.totals.tokens} tokens`,
            )}
            {lens.compression
              ? tr(
                  ` · 预算 ${lens.compression.budgetTokens}（已编译压缩）`,
                  ` · budget ${lens.compression.budgetTokens} (compiled)`,
                )
              : tr(" · 预算内未压缩", " · within budget, uncompressed")}
          </p>
          {lens.perTier.length > 0 && (
            <div className="space-y-1" data-slot="lens-per-tier">
              {lens.perTier.map((tier) => {
                const ratio =
                  lens.totals.tokens > 0
                    ? Math.max(2, Math.round((tier.tokens / lens.totals.tokens) * 100))
                    : 0;
                return (
                  <div key={tier.tier} className="flex items-center gap-2 text-[11px]">
                    <span className="text-muted-foreground w-24 shrink-0 truncate" title={tierLabel(tier.tier)}>
                      {tierLabel(tier.tier)}
                    </span>
                    <div className="flex-1 h-2 rounded bg-muted overflow-hidden">
                      <div className="h-full bg-primary/60" style={{ width: `${ratio}%` }} />
                    </div>
                    <span className="text-muted-foreground shrink-0 w-20 text-right">
                      {tier.entries} {tr("条", "src")} · ~{tier.tokens}
                    </span>
                  </div>
                );
              })}
            </div>
          )}
          <div className="space-y-1">
            {lens.entries.map((entry) => (
              <div
                key={`${entry.order}-${entry.source}`}
                className="flex items-center gap-2 text-[11px] border border-border/40 rounded-md px-2 py-1"
              >
                <span className="text-muted-foreground w-5 shrink-0 text-right">{entry.order}.</span>
                <span className="font-mono break-all flex-1">{entry.source}</span>
                <span className="text-muted-foreground shrink-0">{tierLabel(entry.tier)}</span>
                {entry.protected && (
                  <span className="shrink-0 px-1 rounded bg-emerald-600/15 text-emerald-700">
                    {tr("保护", "protected")}
                  </span>
                )}
                {entry.compiled && (
                  <span className="shrink-0 px-1 rounded bg-amber-600/15 text-amber-700">
                    {tr("编译产物", "compiled")}
                  </span>
                )}
                {entry.freshnessStatus && (
                  <span
                    className={`shrink-0 px-1 rounded ${freshnessClass(entry.freshnessStatus)}`}
                    title={entry.sourceFingerprint ?? undefined}
                  >
                    {freshnessLabel(entry.freshnessStatus)}
                  </span>
                )}
                <span className="text-muted-foreground shrink-0 w-12 text-right">~{entry.tokens}</span>
              </div>
            ))}
          </div>
          {lens.excluded.length > 0 && (
            <div className="text-[11px] border border-border/40 rounded-md px-2 py-1.5 space-y-0.5" data-slot="lens-excluded">
              <p className="font-bold text-red-600">
                {tr(
                  `未注入 ${lens.excluded.length} 条（想看而没看到）：`,
                  `${lens.excluded.length} candidates not injected:`,
                )}
              </p>
              {/* R112 批二/1843 号校验轮：key 用下标——同因同源可重复（两条
                  keyword-miss 候选指向同一来源时 reason+source 重号）。 */}
              {lens.excluded.map((item, index) => (
                <p key={index} className="text-muted-foreground">
                  <span className="px-1 rounded bg-red-500/10 text-red-600 mr-1">
                    {excludeReasonLabel(item.reason)}
                  </span>
                  <span className="font-mono break-all">{item.source}</span>
                  <span className="opacity-70"> — {item.detail}</span>
                </p>
              ))}
            </div>
          )}
          {lens.compression && (
            <div className="text-[11px] border border-border/40 rounded-md px-2 py-1.5 space-y-0.5">
              <p className="font-bold text-amber-700">
                {tr(
                  `压缩留痕：${lens.compression.preCompressionSources.length} 条可压缩来源被编译为单条摘要`,
                  `Compression trail: ${lens.compression.preCompressionSources.length} compressible sources compiled into one summary`,
                )}
              </p>
              {lens.compression.preCompressionSources.map((item) => (
                <p key={item.source} className="text-muted-foreground">
                  {item.source}（~{item.tokens}）
                </p>
              ))}
            </div>
          )}
          {lens.notes.length > 0 && (
            <p className="text-[11px] text-muted-foreground">
              {tr("留痕备注：", "Trace notes: ")}
              {lens.notes.join(tr("；", "; "))}
            </p>
          )}
        </div>
      )}
    </div>
  );
}
