import { useEffect, useRef, useState } from "react";
import {
  History,
  Lightbulb,
  RefreshCw,
  RotateCcw,
  Save,
  Sparkles,
  Trash2,
} from "lucide-react";
import type { StringKey, TFunction } from "../hooks/use-i18n";
import { fetchJson, useApi } from "../hooks/use-api";
import { ConfirmDialog } from "./ConfirmDialog";
import { SelectiveDiffReview } from "./SelectiveDiffReview";
// R53/1657 号：章版本比较 LCS 行级 diff（core 子路径，golden 双端锁定）。
import { diffChapterText, diffSummary, type TextDiffLine } from "@actalk/inkos-core/utils/text-diff";
// R91/1729 号：保存基线指纹（逐块合并保存携带 baseHash 防外部修改被静默覆盖）。
import { editorBaselineHash } from "@actalk/inkos-core/state/editor-draft";

interface ChapterVersion {
  readonly id: string;
  readonly source: "manual" | "agent" | "revision" | "regeneration" | "restore" | "structure";
  readonly createdAt: string;
  readonly characterCount: number;
  // R104 批一/1805 号：「已被替换的定稿」展示标签（服务端从边车合并）。
  readonly supersededApproved?: boolean;
}

interface ChapterWorkspace {
  readonly chapterNumber: number;
  readonly brief: string;
  readonly plan: string | null;
  readonly versions: ReadonlyArray<ChapterVersion>;
  readonly canDelete: boolean;
}

interface VersionContent {
  readonly content: string;
}

interface InspirationResult {
  readonly card: string;
}

type BusyAction = "save" | "rewrite" | "inspiration" | "restore" | "delete" | "apply-merged" | null;

// R104 批一/1805 号：影响原因码 → i18n 键（StringKey 静态索引；未知码回退 fact）。
const IMPACT_REASON_KEYS: Record<string, StringKey> = {
  fact: "impact.reasonFact",
  hook: "impact.reasonHook",
  "info-gap": "impact.reasonInfoGap",
  summary: "impact.reasonSummary",
  "search-hit": "impact.reasonSearchHit",
};

// R104 批三/1808 号：过期派生物 kind → i18n 键（与 ChapterReader 同表）。
const IMPACT_KIND_KEYS: Record<string, StringKey> = {
  fact: "impact.reasonFact",
  hook: "impact.reasonHook",
  summary: "impact.reasonSummary",
  "info-gap": "impact.reasonInfoGap",
  roster: "impact.kindRoster",
};

interface ImpactNoticeItem {
  readonly sourceChapter: number;
  readonly createdAt?: string;
  readonly entityDelta?: { readonly added?: ReadonlyArray<string>; readonly removed?: ReadonlyArray<string> };
  readonly entries?: ReadonlyArray<{
    readonly chapter: number;
    readonly reasons?: ReadonlyArray<{ readonly code?: string; readonly evidence?: string }>;
  }>;
  // R104 批三/1808 号：精确档过期派生物。
  readonly staleDerivatives?: ReadonlyArray<{
    readonly kind?: string;
    readonly identity?: string;
    readonly sourceChapter?: number;
  }>;
}

interface ImpactPreviewShape {
  readonly entityDelta?: { readonly added?: ReadonlyArray<string>; readonly removed?: ReadonlyArray<string> };
  readonly entries?: ReadonlyArray<{
    readonly chapter: number;
    readonly reasons?: ReadonlyArray<{ readonly code?: string; readonly evidence?: string }>;
  }>;
  readonly staleDerivatives?: ReadonlyArray<{
    readonly kind?: string;
    readonly identity?: string;
    readonly sourceChapter?: number;
  }>;
}

// 响应形态守卫（1802/1803 定律）：任意响应形态派生空表，mock 兜底 {} 不咬穿。
const asNoticeItems = (value: unknown): ReadonlyArray<ImpactNoticeItem> => {
  const items = (value as { notices?: unknown } | null)?.notices;
  return Array.isArray(items) ? (items as ReadonlyArray<ImpactNoticeItem>) : [];
};

export function ChapterWorkspacePanel({
  bookId,
  chapterNumber,
  t,
  onChapterChanged,
  onChapterDeleted,
}: {
  readonly bookId: string;
  readonly chapterNumber: number;
  readonly t: TFunction;
  readonly onChapterChanged: () => void;
  readonly onChapterDeleted: () => void;
}) {
  const path = `/books/${bookId}/chapters/${chapterNumber}/workspace`;
  const { data, loading, error, refetch } = useApi<ChapterWorkspace>(path);
  const [brief, setBrief] = useState("");
  const [busy, setBusy] = useState<BusyAction>(null);
  const [notice, setNotice] = useState("");
  const [actionError, setActionError] = useState("");
  const [inspiration, setInspiration] = useState("");
  const [versionPreview, setVersionPreview] = useState<{ id: string; content: string; diff?: ReadonlyArray<TextDiffLine> } | null>(null);
  // R83（1751 号）：逐块采纳合并保存状态——当前正文/基线指纹在比较时抓取，粒度行/句读可切换。
  const [currentContent, setCurrentContent] = useState("");
  const [baselineFingerprint, setBaselineFingerprint] = useState("");
  const [diffGranularity, setDiffGranularity] = useState<"line" | "sentence">("line");
  // 1650 号：恢复/删除确认弹层状态（React ConfirmDialog）。
  const [pendingRestore, setPendingRestore] = useState<string | null>(null);
  const [pendingDelete, setPendingDelete] = useState(false);
  // R104 批一/1805 号：恢复前影响预览（确认框展示期可见）+ 本章待处理清单。
  const [restoreImpact, setRestoreImpact] = useState<ImpactPreviewShape | null>(null);
  // R104 批四/1810 号：重写发起前静态依赖提示卡数据面。
  const [rewritePreview, setRewritePreview] = useState<ImpactPreviewShape | null>(null);
  const [impactNotices, setImpactNotices] = useState<ReadonlyArray<ImpactNoticeItem>>([]);
  // 版本预览/比较请求序号守卫：防连点多版本乱序覆盖，及切章/卸载后陈旧响应写回。
  const previewSeqRef = useRef(0);

  useEffect(() => {
    if (data) setBrief(data.brief);
  }, [data]);

  // R104 批一：本章待处理清单（书级边车按 sourceChapter 过滤）+ 形态守卫。
  useEffect(() => {
    let alive = true;
    void (async () => {
      try {
        const res = await fetchJson<unknown>(`/books/${bookId}/impact-notices`);
        if (alive) {
          setImpactNotices(asNoticeItems(res).filter((item) => item.sourceChapter === chapterNumber));
        }
      } catch {
        if (alive) setImpactNotices([]);
      }
    })();
    return () => {
      alive = false;
    };
  }, [bookId, chapterNumber]);

  // 1806 审查轮 D6：执行面动作（恢复/已知悉）改变清单后即时重拉——此前只在
  // 挂载/切章拉取，恢复落新清单后折叠区不出现（走查实证的服务端有·UI 无时滞）。
  const refreshImpactNotices = async () => {
    const res = await fetchJson<unknown>(`/books/${bookId}/impact-notices`);
    setImpactNotices(asNoticeItems(res).filter((item) => item.sourceChapter === chapterNumber));
  };

  const acknowledgeNotice = (sourceChapter: number | undefined) => {
    void runAction("restore", async () => {
      await fetchJson(`/books/${bookId}/impact-notices/acknowledge`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(sourceChapter === undefined ? {} : { sourceChapter }),
      });
      await refreshImpactNotices();
      setNotice(t("reader.saved"));
    });
  };

  useEffect(() => {
    previewSeqRef.current += 1;
    setVersionPreview(null);
    setCurrentContent("");
    setBaselineFingerprint("");
    setActionError("");
    setNotice("");
    setPendingRestore(null);
    setPendingDelete(false);
    return () => {
      previewSeqRef.current += 1;
    };
  }, [bookId, chapterNumber]);

  const runAction = async (action: Exclude<BusyAction, null>, task: () => Promise<void>) => {
    setBusy(action);
    setNotice("");
    setActionError("");
    try {
      await task();
    } catch (cause) {
      setActionError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(null);
    }
  };

  const saveBrief = () => runAction("save", async () => {
    await fetchJson(`${path}/brief`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ brief }),
    });
    await refetch();
    setNotice(t("reader.saved"));
  });

  const rewrite = () => runAction("rewrite", async () => {
    await fetchJson(`/books/${bookId}/rewrite/${chapterNumber}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ brief }),
    });
    await Promise.all([refetch(), Promise.resolve(onChapterChanged())]);
    setNotice(t("reader.rewriteComplete"));
  });

  // R104 批四/1810 号：重写发起前静态依赖提示——先打 static 预览（差集=
  // 正文实体全集），有受影响章或过期派生物时弹卡确认（best-effort：预览
  // 失败/零条目直接发起，与保存入口的「预览失败不阻断」同语义）。
  const requestRewrite = async () => {
    setRewritePreview(null);
    try {
      const res = await fetchJson<unknown>(`/books/${bookId}/chapters/${chapterNumber}/impact-preview`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ mode: "static" }),
      });
      const candidate = (res as { result?: unknown } | null)?.result;
      if (candidate && typeof candidate === "object") {
        const result = candidate as ImpactPreviewShape & { highImpact?: unknown };
        const hasEntries = (result.entries ?? []).length > 0;
        const hasStale = (result.staleDerivatives ?? []).length > 0;
        if (result.highImpact === true || hasEntries || hasStale) {
          setRewritePreview(result);
          return;
        }
      }
    } catch {
      // 预览失败不阻断重写（best-effort）。
    }
    void rewrite();
  };

  const drawInspiration = () => runAction("inspiration", async () => {
    const result = await fetchJson<InspirationResult>(`${path}/inspiration`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ brief }),
    });
    setInspiration(result.card);
  });

  const previewVersion = async (versionId: string) => {
    const seq = ++previewSeqRef.current;
    setActionError("");
    try {
      const result = await fetchJson<VersionContent>(
        `/books/${bookId}/chapters/${chapterNumber}/versions/${versionId}`,
      );
      if (seq !== previewSeqRef.current) return;
      setVersionPreview({ id: versionId, content: result.content });
    } catch (cause) {
      if (seq === previewSeqRef.current) {
        setActionError(cause instanceof Error ? cause.message : String(cause));
      }
    }
  };

  // R53/1657 号：与当前正文比较——版本=旧（removed 红）、当前=新（added 绿）。
  const compareVersion = async (versionId: string) => {
    const seq = ++previewSeqRef.current;
    setActionError("");
    try {
      const [versionResult, currentResult] = await Promise.all([
        fetchJson<VersionContent>(
          `/books/${bookId}/chapters/${chapterNumber}/versions/${versionId}`,
        ),
        fetchJson<{ content?: string }>(
          `/books/${bookId}/chapters/${chapterNumber}`,
        ),
      ]);
      if (seq !== previewSeqRef.current) return;
      setCurrentContent(currentResult.content ?? "");
      setBaselineFingerprint(editorBaselineHash(currentResult.content ?? ""));
      setVersionPreview({
        id: versionId,
        content: versionResult.content,
        diff: [...diffChapterText(versionResult.content ?? "", currentResult.content ?? "")],
      });
    } catch (cause) {
      if (seq === previewSeqRef.current) {
        setActionError(cause instanceof Error ? cause.message : String(cause));
      }
    }
  };

  // R83（1751 号）：逐块采纳合并保存——按当前粒度（行/句读）合并成稿后
  // PUT 章节，携带比较时抓取的当前正文基线指纹（R91 409 语义：外部改动
  // 先被拒而非静默覆盖），成功后刷新版本列表与正文。
  const applyMergedRevision = (merged: string) => {
    setActionError("");
    void runAction("apply-merged", async () => {
      await fetchJson(`/books/${bookId}/chapters/${chapterNumber}`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ content: merged, baseHash: baselineFingerprint }),
      });
      setVersionPreview(null);
      await Promise.all([refetch(), Promise.resolve(onChapterChanged())]);
      setNotice(t("reader.blockApplyComplete"));
    });
  };

  const restoreVersion = (versionId: string) => {
    // 1650 号：wry 壳内 window.confirm 恒 false（原实现=恢复按钮永取消）
    // ——改 React ConfirmDialog 待确认后再执行。
    setPendingRestore(versionId);
    setRestoreImpact(null);
    // R104 批一：恢复前影响预览——高影响时在确认框上方展示清单（预览失败
    // 静默走原确认流，不阻断）。
    void (async () => {
      try {
        const res = await fetchJson<unknown>(
          `/books/${bookId}/chapters/${chapterNumber}/impact-preview`,
          {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ versionId }),
          },
        );
        const candidate = (res as { result?: unknown } | null)?.result;
        if (candidate && typeof candidate === "object") {
          const result = candidate as ImpactPreviewShape & { highImpact?: unknown };
          // R104 批三/1808 号：高影响或有过期派生物（恢复旧稿同样使来源章
          // 指纹失配）都在确认框上方展示清单——与保存入口同语义。
          const staleCount = Array.isArray(result.staleDerivatives) ? result.staleDerivatives.length : 0;
          if (result.highImpact === true || staleCount > 0) setRestoreImpact(result);
        }
      } catch {
        // best-effort。
      }
    })();
  };

  const performRestore = (versionId: string) => {
    setPendingRestore(null);
    void runAction("restore", async () => {
      await fetchJson(
        `/books/${bookId}/chapters/${chapterNumber}/versions/${versionId}/restore`,
        { method: "POST" },
      );
      setVersionPreview(null);
      await Promise.all([refetch(), Promise.resolve(onChapterChanged())]);
      // 1806 审查轮 D6：恢复入口也在执行面落新清单（高影响差集），即时重拉。
      await refreshImpactNotices();
      setNotice(t("reader.restoreComplete"));
    });
  };

  const deleteChapter = () => {
    // 1650 号：同上——React ConfirmDialog 确认后执行（壳内 confirm 死路）。
    setPendingDelete(true);
  };

  const performDelete = () => {
    setPendingDelete(false);
    void runAction("delete", async () => {
      await fetchJson(`/books/${bookId}/chapters/${chapterNumber}`, { method: "DELETE" });
      onChapterDeleted();
    });
  };

  const addInspirationToBrief = () => {
    setBrief((current) => [current.trim(), inspiration.trim()].filter(Boolean).join("\n\n"));
    setNotice("");
  };

  return (
    <section className="rounded-2xl border border-primary/20 bg-card/80 p-5 md:p-7 shadow-sm space-y-6">
      <header className="flex flex-col gap-2 md:flex-row md:items-start md:justify-between">
        <div>
          <h2 className="flex items-center gap-2 text-xl font-serif font-semibold text-foreground">
            <Sparkles size={19} className="text-primary" />
            {t("reader.workspace")}
          </h2>
          <p className="mt-1 text-sm leading-6 text-muted-foreground">{t("reader.workspaceHint")}</p>
        </div>
        {data?.canDelete && (
          <button
            type="button"
            onClick={deleteChapter}
            disabled={busy !== null}
            className="inline-flex items-center justify-center gap-2 rounded-xl border border-destructive/25 bg-destructive/5 px-3 py-2 text-xs font-bold text-destructive dark:text-red-400 transition-colors hover:bg-destructive hover:text-white disabled:opacity-50"
          >
            <Trash2 size={14} />
            {t("reader.deleteChapter")}
          </button>
        )}
      </header>

      {loading && !data ? (
        <div className="flex items-center gap-2 text-sm text-muted-foreground">
          <RefreshCw size={15} className="animate-spin" />
          {t("common.loading")}
        </div>
      ) : (
        <>
          <label className="block space-y-2">
            <span className="text-sm font-bold text-foreground">{t("reader.chapterBrief")}</span>
            <textarea
              value={brief}
              onChange={(event) => setBrief(event.target.value)}
              placeholder={t("reader.chapterBriefPlaceholder")}
              rows={5}
              className="w-full resize-y rounded-xl border border-border/70 bg-background/70 px-4 py-3 text-sm leading-6 text-foreground outline-none transition focus:border-primary/50 focus:ring-2 focus:ring-primary/10"
            />
          </label>

          <div className="flex flex-wrap gap-2">
            <button
              type="button"
              onClick={() => void saveBrief()}
              disabled={busy !== null}
              className="inline-flex items-center gap-2 rounded-xl border border-border bg-secondary px-4 py-2 text-xs font-bold text-foreground transition hover:border-primary/30 hover:text-primary disabled:opacity-50"
            >
              <Save size={14} />
              {t("reader.saveBrief")}
            </button>
            <button
              type="button"
              onClick={() => void requestRewrite()}
              disabled={busy !== null}
              className="inline-flex items-center gap-2 rounded-xl bg-primary px-4 py-2 text-xs font-bold text-primary-foreground shadow-sm transition hover:brightness-105 disabled:opacity-50"
            >
              <RefreshCw size={14} className={busy === "rewrite" ? "animate-spin" : ""} />
              {busy === "rewrite" ? t("reader.rewriting") : t("reader.rewriteFromBrief")}
            </button>
            <button
              type="button"
              onClick={() => void drawInspiration()}
              disabled={busy !== null}
              className="inline-flex items-center gap-2 rounded-xl border border-amber-500/25 bg-amber-500/10 px-4 py-2 text-xs font-bold text-amber-700 transition hover:bg-amber-500/15 dark:text-amber-300 disabled:opacity-50"
            >
              <Lightbulb size={14} />
              {busy === "inspiration" ? t("reader.drawing") : t("reader.inspiration")}
            </button>
          </div>
        </>
      )}

      {(error || actionError) && (
        <div className="rounded-xl border border-destructive/20 bg-destructive/5 px-4 py-3 text-sm text-destructive">
          {error || actionError}
        </div>
      )}
      {notice && (
        <div className="rounded-xl border border-emerald-500/20 bg-emerald-500/5 px-4 py-3 text-sm text-emerald-700 dark:text-emerald-300">
          {notice}
        </div>
      )}

      {inspiration && (
        <article className="rounded-xl border border-amber-500/20 bg-amber-500/5 p-4">
          <div className="whitespace-pre-wrap text-sm leading-6 text-foreground">{inspiration}</div>
          <button
            type="button"
            onClick={addInspirationToBrief}
            className="mt-3 inline-flex items-center gap-2 text-xs font-bold text-amber-700 hover:text-amber-600 dark:text-amber-300"
          >
            <Lightbulb size={13} />
            {t("reader.addToBrief")}
          </button>
        </article>
      )}

      <details className="rounded-xl border border-border/60 bg-background/50 px-4 py-3">
        <summary className="cursor-pointer text-sm font-bold text-foreground">
          {t("reader.generatedPlan")}
        </summary>
        <pre className="mt-4 max-h-80 overflow-auto whitespace-pre-wrap font-mono text-xs leading-6 text-muted-foreground">
          {data?.plan || t("reader.noPlan")}
        </pre>
      </details>

      <div className="space-y-3">
        <h3 className="flex items-center gap-2 text-sm font-bold text-foreground">
          <History size={15} className="text-primary" />
          {t("reader.versionHistory")}
        </h3>
        {/* 工作台接口未就绪/失败时 data 为 null：versions 可选链避免整页崩溃 */}
        {data?.versions?.length ? (
          <div className="space-y-2">
            {data.versions.map((version) => (
              <div
                key={version.id}
                className="flex flex-col gap-3 rounded-xl border border-border/60 bg-background/50 px-4 py-3 md:flex-row md:items-center md:justify-between"
              >
                <div className="text-xs text-muted-foreground">
                  <span className="font-bold text-foreground">{version.source}</span>
                  {version.supersededApproved && (
                    <span
                      data-testid="superseded-approved-badge"
                      className="mx-2 rounded bg-amber-500/10 px-1.5 py-0.5 text-[10px] font-bold text-amber-600 dark:text-amber-400"
                    >
                      {t("impact.supersededApproved")}
                    </span>
                  )}
                  <span className="mx-2 text-border">·</span>
                  {new Date(version.createdAt).toLocaleString()}
                  <span className="mx-2 text-border">·</span>
                  {version.characterCount.toLocaleString()} {t("reader.characters")}
                </div>
                <div className="flex gap-2">
                  <button
                    type="button"
                    onClick={() => void previewVersion(version.id)}
                    className="rounded-lg px-3 py-1.5 text-xs font-bold text-muted-foreground transition hover:bg-secondary hover:text-foreground"
                  >
                    {t("reader.viewVersion")}
                  </button>
                  <button
                    type="button"
                    onClick={() => void compareVersion(version.id)}
                    data-testid="compare-version"
                    className="rounded-lg px-3 py-1.5 text-xs font-bold text-muted-foreground transition hover:bg-secondary hover:text-foreground"
                  >
                    {t("reader.compareVersion")}
                  </button>
                  <button
                    type="button"
                    onClick={() => restoreVersion(version.id)}
                    disabled={busy !== null}
                    className="inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-xs font-bold text-primary transition hover:bg-primary/10 disabled:opacity-50"
                  >
                    <RotateCcw size={13} />
                    {t("reader.restoreVersion")}
                  </button>
                </div>
              </div>
            ))}
          </div>
        ) : (
          <p className="text-sm text-muted-foreground">{t("reader.noVersions")}</p>
        )}
      </div>

      {versionPreview && (
        <div className="rounded-xl border border-primary/15 bg-background p-4 space-y-2" data-version-preview={versionPreview.diff ? "diff" : "plain"}>
          {versionPreview.diff ? (
            <>
              <p className="text-[11px] text-muted-foreground" data-testid="diff-guide">{t("reader.diffGuide")}</p>
              <p className="text-[11px] text-muted-foreground" data-testid="diff-summary">
                {t("reader.diffSummary")}: {(() => {
                  const s = diffSummary(versionPreview.diff);
                  return `${s.kept} kept · ${s.removed} − · ${s.added} +`;
                })()}
              </p>
              <div className="max-h-96 overflow-auto font-mono text-xs leading-6" data-testid="diff-lines">
                {versionPreview.diff.map((line, index) => (
                  <div
                    key={index}
                    data-diff-kind={line.kind}
                    className={
                      line.kind === "removed"
                        ? "bg-destructive/10 text-destructive px-2 rounded"
                        : line.kind === "added"
                          ? "bg-primary/10 text-primary px-2 rounded"
                          : "text-muted-foreground px-2"
                    }
                  >
                    {line.kind === "removed" ? "− " : line.kind === "added" ? "+ " : "  "}{line.text}
                  </div>
                ))}
              </div>
              {/* R83（1751 号）：修订逐块采纳——按行/句读粒度逐块采纳或拒绝，
                  合并保存携带比较时抓取的基线指纹（R91 409 防外部覆盖）。 */}
              <div className="border-t border-border/40 pt-3">
                <SelectiveDiffReview
                  key={versionPreview.id}
                  oldText={versionPreview.content}
                  newText={currentContent}
                  mode={diffGranularity}
                  disabled={busy !== null}
                  onModeChange={setDiffGranularity}
                  onApply={applyMergedRevision}
                  t={t}
                />
              </div>
            </>
          ) : (
            <pre className="max-h-96 overflow-auto whitespace-pre-wrap font-serif text-sm leading-7 text-foreground/90">
              {versionPreview.content}
            </pre>
          )}
        </div>
      )}

      {/* R104 批四/1810 号：重写发起前静态依赖提示卡（差集=正文实体全集；
       * 确认后照旧发起重写——预览只读不落账）。 */}
      {rewritePreview && (
        <div
          data-testid="rewrite-preview-card"
          className="rounded-xl border border-amber-500/40 bg-amber-500/5 px-4 py-3 text-xs space-y-2"
        >
          <div className="font-medium text-amber-600 dark:text-amber-400">{t("impact.rewriteTitle")}</div>
          <ul className="space-y-1">
            {(rewritePreview.entries ?? []).map((entry) => (
              <li key={entry.chapter} className="text-muted-foreground">
                <span className="text-foreground">{t("impact.chapterLabel")} {entry.chapter}</span>
                {" "}
                {(entry.reasons ?? []).map((reason) => {
                  const key = IMPACT_REASON_KEYS[reason.code ?? ""] ?? "impact.reasonFact";
                  return `${t(key)}${reason.evidence ? `：${reason.evidence}` : ""}`;
                }).join("；")}
              </li>
            ))}
          </ul>
          {(rewritePreview.staleDerivatives?.length ?? 0) > 0 && (
            <div className="space-y-1" data-testid="rewrite-preview-stale-list">
              <div className="font-medium text-amber-600 dark:text-amber-400">
                {t("impact.staleTitle")}
              </div>
              <ul className="space-y-1">
                {(rewritePreview.staleDerivatives ?? []).map((derivative, index) => (
                  <li
                    key={`${derivative.kind ?? "unknown"}-${derivative.identity ?? index}`}
                    className="text-muted-foreground"
                  >
                    {t(IMPACT_KIND_KEYS[derivative.kind ?? ""] ?? "impact.kindRoster")}
                    {derivative.identity ? `：${derivative.identity}` : ""}
                  </li>
                ))}
              </ul>
            </div>
          )}
          <div className="flex gap-2 justify-end">
            <button
              type="button"
              data-testid="rewrite-preview-cancel"
              onClick={() => setRewritePreview(null)}
              className="px-3 py-1.5 rounded-md border border-border text-muted-foreground text-xs cursor-pointer"
            >
              {t("impact.cancel")}
            </button>
            <button
              type="button"
              data-testid="rewrite-preview-confirm"
              onClick={() => { setRewritePreview(null); void rewrite(); }}
              disabled={busy !== null}
              className="px-3 py-1.5 rounded-md bg-primary text-primary-foreground text-xs cursor-pointer disabled:opacity-50"
            >
              {t("impact.confirmRewrite")}
            </button>
          </div>
        </div>
      )}

      {/* R104 批一/1805 号：恢复前影响清单（确认框展示期可见）。R104 批三/
       * 1808 号：标题分场景词条——复用保存词条「确认保存？」对恢复动作语义
       * 略歪（1806 走查备案）。 */}
      {pendingRestore !== null && restoreImpact && (
        <div
          data-testid="restore-impact-card"
          className="rounded-xl border border-amber-500/40 bg-amber-500/5 px-4 py-3 text-xs space-y-2"
        >
          <div className="font-medium text-amber-600 dark:text-amber-400">{t("impact.previewTitleRestore")}</div>
          <ul className="space-y-1">
            {(restoreImpact.entries ?? []).map((entry) => (
              <li key={entry.chapter} className="text-muted-foreground">
                <span className="text-foreground">{t("impact.chapterLabel")} {entry.chapter}</span>
                {" "}
                {(entry.reasons ?? []).map((reason) => {
                  const key = IMPACT_REASON_KEYS[reason.code ?? ""] ?? "impact.reasonFact";
                  return `${t(key)}${reason.evidence ? `：${reason.evidence}` : ""}`;
                }).join("；")}
              </li>
            ))}
          </ul>
          {(restoreImpact.staleDerivatives?.length ?? 0) > 0 && (
            <div className="space-y-1" data-testid="restore-impact-stale-list">
              <div className="font-medium text-amber-600 dark:text-amber-400">
                {t("impact.staleTitle")}
              </div>
              <ul className="space-y-1">
                {(restoreImpact.staleDerivatives ?? []).map((derivative, index) => (
                  <li
                    key={`${derivative.kind ?? "unknown"}-${derivative.identity ?? index}`}
                    className="text-muted-foreground"
                  >
                    {t(IMPACT_KIND_KEYS[derivative.kind ?? ""] ?? "impact.kindRoster")}
                    {derivative.identity ? `：${derivative.identity}` : ""}
                  </li>
                ))}
              </ul>
            </div>
          )}
        </div>
      )}

      {/* R104 批一/1805 号：本章待处理清单（「已知悉」消项持久化）。 */}
      {impactNotices.length > 0 && (
        <details className="rounded-xl border border-amber-500/30 bg-amber-500/5 px-4 py-3" data-testid="impact-notices-region">
          <summary className="cursor-pointer text-sm font-bold text-amber-600 dark:text-amber-400">
            {t("impact.noticesTitle")} ({impactNotices.length})
          </summary>
          <ul className="mt-3 space-y-2">
            {impactNotices.map((item) => (
              <li key={item.sourceChapter} className="flex items-start justify-between gap-3 text-xs">
                <div className="text-muted-foreground">
                  <span className="text-foreground">{t("impact.chapterLabel")} {item.sourceChapter}</span>
                  {(item.entries ?? []).map((entry) => (
                    <div key={entry.chapter}>
                      {t("impact.chapterLabel")} {entry.chapter}:{" "}
                      {(entry.reasons ?? []).map((reason) => {
                        const key = IMPACT_REASON_KEYS[reason.code ?? ""] ?? "impact.reasonFact";
                        return `${t(key)}${reason.evidence ? `：${reason.evidence}` : ""}`;
                      }).join("；")}
                    </div>
                  ))}
                  {/* R104 批三/1808 号：过期派生物呈现（纯润色一字之变也会
                   * 落此类条目；重审通过/状态重同步自动消项）。 */}
                  {(item.staleDerivatives?.length ?? 0) > 0 && (
                    <div data-testid="notice-stale-list">
                      {t("impact.staleTitle")}
                      {(item.staleDerivatives ?? []).map((derivative, index) => (
                        <div key={`${derivative.kind ?? "unknown"}-${derivative.identity ?? index}`}>
                          {t(IMPACT_KIND_KEYS[derivative.kind ?? ""] ?? "impact.kindRoster")}
                          {derivative.identity ? `：${derivative.identity}` : ""}
                        </div>
                      ))}
                    </div>
                  )}
                </div>
                <button
                  type="button"
                  data-testid="impact-acknowledge"
                  onClick={() => acknowledgeNotice(item.sourceChapter)}
                  disabled={busy !== null}
                  className="shrink-0 rounded-lg border border-border px-2.5 py-1 font-bold text-muted-foreground transition hover:text-foreground disabled:opacity-50"
                >
                  {t("impact.acknowledge")}
                </button>
              </li>
            ))}
          </ul>
          <button
            type="button"
            onClick={() => acknowledgeNotice(undefined)}
            disabled={busy !== null}
            className="mt-3 rounded-lg px-2.5 py-1 text-xs font-bold text-muted-foreground transition hover:text-foreground disabled:opacity-50"
          >
            {t("impact.acknowledgeAll")}
          </button>
        </details>
      )}

      {/* 1650 号：恢复/删除确认弹层（壳内原生 confirm 恒 false）。 */}
      <ConfirmDialog
        open={pendingRestore !== null}
        title={t("reader.restoreVersion")}
        message={t("reader.restoreConfirm")}
        confirmLabel={t("reader.restoreVersion")}
        cancelLabel={t("common.cancel")}
        onConfirm={() => { if (pendingRestore !== null) performRestore(pendingRestore); }}
        onCancel={() => setPendingRestore(null)}
      />
      <ConfirmDialog
        open={pendingDelete}
        title={t("reader.deleteChapter")}
        message={t("reader.deleteChapterConfirm")}
        confirmLabel={t("reader.deleteChapter")}
        cancelLabel={t("common.cancel")}
        variant="danger"
        onConfirm={performDelete}
        onCancel={() => setPendingDelete(false)}
      />
    </section>
  );
}
