import { useCallback, useEffect, useState } from "react";
import { Check, MessageSquare, RotateCcw, Sparkles, Trash2, X } from "lucide-react";
import type { TFunction } from "../hooks/use-i18n";
import { fetchJson } from "../hooks/use-api";

/**
 * R103 批一/1799 号：正文批注侧栏（编辑态）。
 *
 * 数据源 GET /books/:id/chapters/:num/annotations（读取面对盘上正文逐条
 * 派生锚定位四级与 stale——location.status=missing 即「已失锚」呈现态，
 * 失锚不清除仍可读可复制）。创建由 ChapterReader 工具条划选发起
 * （selectionAnchor 截取引文与前后文，位置锚 UTF-16 传 start/end），
 * 本面板负责创建表单、列表与解决/重开/删除/定位。
 *
 * R103 批二/1802 号：统一修改候选区——「统一修改」按本章未决批注走
 * POST …/annotations/revise（LLM 修改报告，回链校验失败不落盘），候选
 * 逐块采纳/忽略（R83 逐块采纳语义：每块可独立采纳，采纳即正文替换 +
 * 对应批注转 adopted）。正文已变（contentStale）时提示重新生成。
 */

export interface AnnotationAnchorView {
  readonly quote: string;
  readonly prefix: string;
  readonly suffix: string;
  readonly start: number;
  readonly end: number;
}

export interface AnnotationItemView {
  readonly id: string;
  readonly status: "pending" | "resolved";
  readonly content: string;
  readonly anchor: AnnotationAnchorView;
  readonly basedOnHash: string;
  readonly createdAt: string;
  readonly resolvedAt: string | null;
  readonly resolution: { readonly mode: string } | null;
  readonly location: { readonly status: string; readonly start: number; readonly end: number };
  readonly stale: boolean;
}

/** 候选块视图（批二/1802）。 */
export interface AnnotationCandidateBlockView {
  readonly annotationId: string;
  readonly summary: string;
  readonly find: string;
  readonly replace: string;
  readonly findStart: number;
  readonly findEnd: number;
  readonly status: "pending" | "adopted" | "dismissed";
}

interface AnnotationsResponse {
  readonly revision: number;
  readonly items: ReadonlyArray<AnnotationItemView>;
  readonly staleCount: number;
}

interface CandidatesResponse {
  readonly revision: number;
  readonly basedOnHash: string;
  readonly blocks: ReadonlyArray<AnnotationCandidateBlockView>;
  readonly contentStale: boolean;
}

/** 划选 → 锚点截取（引文 + 前后文各 200 码点 + UTF-16 位置）。空选区 null。 */
export function selectionAnchor(
  content: string,
  start: number,
  end: number,
): { quote: string; prefix: string; suffix: string; start: number; end: number } | null {
  if (!(end > start) || start < 0 || end > content.length) return null;
  return {
    quote: content.slice(start, end),
    prefix: content.slice(Math.max(0, start - 200), start),
    suffix: content.slice(end, Math.min(content.length, end + 200)),
    start,
    end,
  };
}

export interface AnnotationPanelProps {
  readonly bookId: string;
  readonly chapterNumber: number;
  /** 划选锚点（父组件工具条发起；null=无在建批注）。 */
  readonly selection: {
    quote: string;
    prefix: string;
    suffix: string;
    start: number;
    end: number;
  } | null;
  readonly onSelectionConsumed: () => void;
  /** 侧栏条目「定位」→ 父组件在编辑器中设置选区并滚动。 */
  readonly onLocate: (start: number, end: number) => void;
  /** 候选块采纳成功 → 父组件以服务端返回的盘上正文刷新编辑器（批二/1802）。 */
  readonly onContentReplaced: (content: string) => void;
  readonly onNotice: (message: string) => void;
  readonly t: TFunction;
}

export function AnnotationPanel({
  bookId,
  chapterNumber,
  selection,
  onSelectionConsumed,
  onLocate,
  onContentReplaced,
  onNotice,
  t,
}: AnnotationPanelProps) {
  const [data, setData] = useState<AnnotationsResponse | null>(null);
  const [candidates, setCandidates] = useState<CandidatesResponse | null>(null);
  const [draftContent, setDraftContent] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [revising, setRevising] = useState(false);
  const [actingBlock, setActingBlock] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const payload = await fetchJson<AnnotationsResponse>(
        `/books/${encodeURIComponent(bookId)}/chapters/${chapterNumber}/annotations`,
      );
      setData(payload);
    } catch {
      setData({ revision: 0, items: [], staleCount: 0 });
    }
  }, [bookId, chapterNumber]);

  const loadCandidates = useCallback(async () => {
    try {
      const payload = await fetchJson<CandidatesResponse>(
        `/books/${encodeURIComponent(bookId)}/chapters/${chapterNumber}/annotations/candidates`,
      );
      setCandidates(payload);
    } catch {
      setCandidates(null);
    }
  }, [bookId, chapterNumber]);

  useEffect(() => {
    void load();
    void loadCandidates();
  }, [load, loadCandidates]);

  const handleCreate = async () => {
    if (!selection || draftContent.trim().length === 0 || submitting) return;
    setSubmitting(true);
    try {
      await fetchJson(`/books/${encodeURIComponent(bookId)}/chapters/${chapterNumber}/annotations`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          content: draftContent.trim(),
          quote: selection.quote,
          prefix: selection.prefix,
          suffix: selection.suffix,
          start: selection.start,
          end: selection.end,
        }),
      });
      setDraftContent("");
      onSelectionConsumed();
      await load();
    } catch (e) {
      onNotice(e instanceof Error ? e.message : t("annotations.createFailed"));
    } finally {
      setSubmitting(false);
    }
  };

  /** 统一修改：LLM 报告 → 回链校验 → 覆写候选边车（批二/1802）。 */
  const handleRevise = async () => {
    if (revising) return;
    setRevising(true);
    try {
      await fetchJson(
        `/books/${encodeURIComponent(bookId)}/chapters/${chapterNumber}/annotations/revise`,
        { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" },
      );
      onNotice(t("annotations.reviseComplete"));
      await Promise.all([load(), loadCandidates()]);
    } catch (e) {
      onNotice(e instanceof Error ? e.message : t("annotations.reviseFailed"));
    } finally {
      setRevising(false);
    }
  };

  const handleAdopt = async (annotationId: string) => {
    if (actingBlock) return;
    setActingBlock(annotationId);
    try {
      const result = await fetchJson<{ content: string }>(
        `/books/${encodeURIComponent(bookId)}/chapters/${chapterNumber}/annotations/candidates/${annotationId}/adopt`,
        { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" },
      );
      onContentReplaced(result.content);
      onNotice(t("annotations.adoptComplete"));
      await Promise.all([load(), loadCandidates()]);
    } catch (e) {
      onNotice(e instanceof Error ? e.message : t("annotations.adoptFailed"));
    } finally {
      setActingBlock(null);
    }
  };

  const handleDismiss = async (annotationId: string) => {
    if (actingBlock) return;
    setActingBlock(annotationId);
    try {
      await fetchJson(
        `/books/${encodeURIComponent(bookId)}/chapters/${chapterNumber}/annotations/candidates/${annotationId}/dismiss`,
        { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" },
      );
      await loadCandidates();
    } catch (e) {
      onNotice(e instanceof Error ? e.message : t("annotations.failed"));
    } finally {
      setActingBlock(null);
    }
  };

  const patchItem = async (annotationId: string, body: Record<string, unknown>) => {
    try {
      await fetchJson(
        `/books/${encodeURIComponent(bookId)}/chapters/${chapterNumber}/annotations/${annotationId}`,
        {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(body),
        },
      );
      await load();
    } catch (e) {
      onNotice(e instanceof Error ? e.message : t("annotations.failed"));
    }
  };

  const removeItem = async (annotationId: string) => {
    try {
      await fetchJson(
        `/books/${encodeURIComponent(bookId)}/chapters/${chapterNumber}/annotations/${annotationId}`,
        { method: "DELETE" },
      );
      onNotice(t("annotations.deleted"));
      await load();
    } catch (e) {
      onNotice(e instanceof Error ? e.message : t("annotations.failed"));
    }
  };

  // 形态守卫：响应缺 items/非数组（如 mock 兜底 {} 或损坏响应）不崩——
  // 列表与未决计数统一从守卫后的数组派生。
  const items = Array.isArray(data?.items) ? data.items : [];

  return (
    <section
      data-testid="annotation-panel"
      aria-label={t("annotations.title")}
      className="mt-6 border border-border/40 rounded-xl bg-secondary/20 p-4"
    >
      <div className="flex items-center gap-2 text-xs font-bold text-muted-foreground mb-3">
        <MessageSquare size={14} className="text-primary/60" />
        <span>
          {t("annotations.title")}
          {items.length > 0 ? ` · ${items.length}` : ""}
          {data && data.staleCount > 0 ? ` · ${t("annotations.stale")} ${data.staleCount}` : ""}
        </span>
        {items.filter((item) => item.status === "pending").length > 0 ? (
          <button
            onClick={() => void handleRevise()}
            disabled={revising}
            data-testid="annotation-revise"
            className="ml-auto flex items-center gap-1 px-2 py-1 rounded bg-primary/10 text-primary hover:bg-primary/20 text-[10px] font-bold cursor-pointer disabled:opacity-50"
          >
            <Sparkles size={11} className={revising ? "animate-pulse" : ""} />
            {revising ? t("annotations.revising") : t("annotations.revise")}
          </button>
        ) : null}
      </div>

      {selection ? (
        <div data-testid="annotation-create-form" className="mb-4 rounded-lg border border-primary/30 bg-primary/5 p-3">
          <p className="text-[11px] text-muted-foreground mb-2 line-clamp-2">
            「{selection.quote.length > 80 ? `${selection.quote.slice(0, 80)}…` : selection.quote}」
          </p>
          <textarea
            value={draftContent}
            onChange={(e) => setDraftContent(e.target.value)}
            placeholder={t("annotations.contentPlaceholder")}
            data-testid="annotation-content-input"
            className="w-full min-h-16 rounded-md border border-border/40 bg-background p-2 text-xs focus:outline-none focus:border-primary/50"
          />
          <div className="flex gap-2 mt-2">
            <button
              onClick={() => void handleCreate()}
              disabled={submitting || draftContent.trim().length === 0}
              data-testid="annotation-submit"
              className="px-3 py-1.5 rounded-md bg-primary text-primary-foreground text-xs font-medium disabled:opacity-50 cursor-pointer"
            >
              {t("annotations.save")}
            </button>
            <button
              onClick={onSelectionConsumed}
              className="px-3 py-1.5 rounded-md bg-secondary text-muted-foreground text-xs font-medium cursor-pointer"
            >
              {t("annotations.cancel")}
            </button>
          </div>
        </div>
      ) : null}

      {items.length === 0 ? (
        <p data-testid="annotation-empty" className="text-xs text-muted-foreground/70">
          {t("annotations.empty")}
        </p>
      ) : (
        <ul className="flex flex-col gap-2">
          {items.map((item) => {
            const orphaned = item.location.status === "missing";
            return (
              <li
                key={item.id}
                data-testid={`annotation-item-${item.id}`}
                className={`rounded-lg border p-3 text-xs ${
                  item.status === "resolved"
                    ? "border-border/30 bg-secondary/30 opacity-75"
                    : orphaned
                      ? "border-amber-500/40 bg-amber-500/5"
                      : "border-border/40 bg-background"
                }`}
              >
                <div className="flex items-center gap-2 mb-1.5 flex-wrap">
                  <span
                    className={`px-1.5 py-0.5 rounded text-[10px] font-bold ${
                      item.status === "resolved"
                        ? "bg-emerald-500/15 text-emerald-600 dark:text-emerald-400"
                        : "bg-primary/10 text-primary"
                    }`}
                  >
                    {item.status === "resolved" ? t("annotations.resolved") : t("annotations.pending")}
                  </span>
                  {item.stale ? (
                    <span className="px-1.5 py-0.5 rounded text-[10px] font-bold bg-amber-500/15 text-amber-600 dark:text-amber-400">
                      {t("annotations.stale")}
                    </span>
                  ) : null}
                  {orphaned ? (
                    <span className="px-1.5 py-0.5 rounded text-[10px] font-bold bg-destructive/15 text-destructive">
                      {t("annotations.orphaned")}
                    </span>
                  ) : null}
                  <button
                    onClick={() => onLocate(item.location.start, item.location.end)}
                    className="ml-auto text-[10px] text-muted-foreground hover:text-primary cursor-pointer underline-offset-2 hover:underline"
                  >
                    {t("annotations.locate")}
                  </button>
                </div>
                <p className="text-[11px] text-muted-foreground mb-1 line-clamp-2">
                  「{item.anchor.quote.length > 80 ? `${item.anchor.quote.slice(0, 80)}…` : item.anchor.quote}」
                </p>
                <p className="text-foreground/90 whitespace-pre-wrap">{item.content}</p>
                <div className="flex gap-2 mt-2">
                  {item.status === "pending" ? (
                    <button
                      onClick={() => void patchItem(item.id, { status: "resolved" })}
                      className="flex items-center gap-1 px-2 py-1 rounded bg-secondary hover:bg-secondary/70 text-[10px] font-medium cursor-pointer"
                    >
                      <Check size={11} />
                      {t("annotations.resolve")}
                    </button>
                  ) : (
                    <button
                      onClick={() => void patchItem(item.id, { status: "pending" })}
                      className="flex items-center gap-1 px-2 py-1 rounded bg-secondary hover:bg-secondary/70 text-[10px] font-medium cursor-pointer"
                    >
                      <RotateCcw size={11} />
                      {t("annotations.reopen")}
                    </button>
                  )}
                  <button
                    onClick={() => void removeItem(item.id)}
                    data-testid={`annotation-delete-${item.id}`}
                    className="flex items-center gap-1 px-2 py-1 rounded bg-secondary hover:bg-destructive/15 hover:text-destructive text-[10px] font-medium cursor-pointer"
                  >
                    <Trash2 size={11} />
                    {t("annotations.delete")}
                  </button>
                </div>
              </li>
            );
          })}
        </ul>
      )}

      {candidates && Array.isArray(candidates.blocks) && candidates.blocks.length > 0 ? (
        <div data-testid="annotation-candidates" className="mt-4 pt-3 border-t border-border/40">
          <div className="flex items-center gap-2 text-[11px] font-bold text-muted-foreground mb-2">
            <Sparkles size={12} className="text-primary/60" />
            <span>{t("annotations.candidatesTitle")}</span>
          </div>
          {candidates.contentStale ? (
            <div
              data-testid="annotation-candidates-stale"
              className="mb-2 rounded-md border border-amber-500/30 bg-amber-500/10 px-2 py-1.5 text-[10px] text-amber-700 dark:text-amber-300"
            >
              {t("annotations.candidatesStale")}
            </div>
          ) : null}
          <ul className="flex flex-col gap-2">
            {candidates.blocks.map((block) => (
              <li
                key={block.annotationId}
                data-testid={`annotation-candidate-${block.annotationId}`}
                className={`rounded-lg border p-2.5 text-xs ${
                  block.status === "pending"
                    ? "border-primary/30 bg-background"
                    : "border-border/30 bg-secondary/30 opacity-75"
                }`}
              >
                <div className="flex items-center gap-2 mb-1.5">
                  <span className="px-1.5 py-0.5 rounded text-[10px] font-bold bg-primary/10 text-primary">
                    {block.annotationId}
                  </span>
                  {block.status !== "pending" ? (
                    <span className="px-1.5 py-0.5 rounded text-[10px] font-bold bg-secondary text-muted-foreground">
                      {block.status === "adopted"
                        ? t("annotations.candidateAdopted")
                        : t("annotations.candidateDismissed")}
                    </span>
                  ) : null}
                </div>
                <p className="text-[11px] text-muted-foreground mb-1">{block.summary}</p>
                <p className="rounded bg-destructive/10 px-2 py-1 text-[11px] text-destructive whitespace-pre-wrap line-clamp-3">
                  − {block.find}
                </p>
                <p className="mt-1 rounded bg-primary/10 px-2 py-1 text-[11px] text-primary whitespace-pre-wrap line-clamp-3">
                  + {block.replace}
                </p>
                {block.status === "pending" ? (
                  <div className="flex gap-2 mt-2">
                    <button
                      onClick={() => void handleAdopt(block.annotationId)}
                      disabled={actingBlock !== null}
                      data-testid={`annotation-adopt-${block.annotationId}`}
                      className="flex items-center gap-1 px-2 py-1 rounded bg-primary text-primary-foreground text-[10px] font-bold cursor-pointer disabled:opacity-50"
                    >
                      <Check size={11} />
                      {t("annotations.candidateAdopt")}
                    </button>
                    <button
                      onClick={() => void handleDismiss(block.annotationId)}
                      disabled={actingBlock !== null}
                      data-testid={`annotation-dismiss-${block.annotationId}`}
                      className="flex items-center gap-1 px-2 py-1 rounded bg-secondary hover:bg-secondary/70 text-[10px] font-medium cursor-pointer disabled:opacity-50"
                    >
                      <X size={11} />
                      {t("annotations.candidateDismiss")}
                    </button>
                  </div>
                ) : null}
              </li>
            ))}
          </ul>
        </div>
      ) : null}
    </section>
  );
}
