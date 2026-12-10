import { fetchJson, useApi, postApi } from "../hooks/use-api";
import { useCallback, useEffect, useMemo, useRef, useState, type MouseEvent as ReactMouseEvent } from "react";
// 1008 号：BookStatus 枚举真源=core（本地手打 union 曾漂移丢 "incubating"）；
// subpath 导入同 book-settings-draft（主入口拖 node:async_hooks 链进浏览器面）
import type { BookStatus } from "@actalk/inkos-core/models/book";
import { escapeForPrompt } from "@actalk/inkos-core/utils/title-candidates";
import { extractAuditFindings, formatAuditOutcome, summarizeAuditResult, type AuditFindingView } from "../lib/audit-outcome";
import { ReviewFindingsPanel } from "../components/ReviewFindingsPanel";
import { ChapterTrashPanel } from "../components/ChapterTrashPanel";
import { VersionRetentionPanel } from "../components/VersionRetentionPanel";
import { AiProvenancePanel } from "../components/AiProvenancePanel";
import { QualityDebtsCard } from "../components/QualityDebtsCard";
import { PromiseTimelineCard } from "../components/PromiseTimelineCard";
import { StyleBindingCard } from "../components/StyleBindingCard";
import { RosterCandidatesCard } from "../components/RosterCandidatesCard";
import { RecallTestCard } from "../components/RecallTestCard";
import { TensionCurveCard } from "../components/TensionCurveCard";
import { QualityTrendCard } from "../components/QualityTrendCard";
import { AssetLibraryPanel } from "../components/AssetLibraryPanel";
import { AntiAiAndExperiencePanel } from "../components/AntiAiAndExperiencePanel";
import { CodexPanel } from "../components/CodexPanel";
import { SearchPanel } from "../components/SearchPanel";
import { VolumeManageCard } from "../components/VolumeManageCard";
import { BookGoalCard } from "../components/BookGoalCard";
import { ExportPreviewCard } from "../components/ExportPreviewCard";
import { BookOutdraftSection } from "../components/BookOutdraftPanel";
import { SeriesCanonPanel } from "../components/SeriesCanonPanel";
import { ContextLensPanel } from "../components/ContextLensPanel";
import { BookBackupSection } from "../components/BookBackupSection";
import { StateFactsSection } from "../components/StateFactsSection";
import { DeconstructPanel } from "../components/DeconstructPanel";
import { DirectorPanel } from "../components/DirectorPanel";
import type { Theme } from "../hooks/use-theme";
import type { TFunction } from "../hooks/use-i18n";
import type { SSEMessage } from "../hooks/use-sse";
import { useColors } from "../hooks/use-colors";
import { deriveBookActivity, isWriteStoppedMessage, shouldRefetchBookView, writeTaskSessionId } from "../hooks/use-book-activity";
import { useEngineKind } from "../hooks/use-engine-kind";
import { ConfirmDialog } from "../components/ConfirmDialog";
import { PromptDialog } from "../components/PromptDialog";
import { TitleCandidatesPopover } from "../components/TitleCandidatesPopover";
import { GitBranch,
  ChevronLeft,
  Zap,
  FileText,
  CheckCheck,
  BarChart2,
  Download,
  Search,
  Wand2,
  Eye,
  Database,
  Check,
  X,
  ShieldCheck,
  RotateCcw,
  RefreshCw,
  Sparkles,
  Trash2,
  Save,
  Hand,
  Settings2,
  Waypoints,
  Square,
  AlertTriangle,
  BookOpen
 } from "lucide-react";
import { genreLabel } from "../lib/genre-labels";
import { TASK_STALL_THRESHOLD_BOOK_MS } from "../lib/task-progress";
import { StallWaitLine } from "../components/StallWaitLine";
import {
  clearBookSettingsDraft,
  loadBookSettingsDraft,
  saveBookSettingsDraft,
} from "../lib/book-settings-draft";

interface ChapterMeta {
  readonly number: number;
  readonly title: string;
  readonly status: string;
  readonly wordCount: number;
}

/**
 * R118（1813 号 D1 修复）：改名后后台地基修订的请求载荷构造。
 *
 * 两腿 `POST /books/:id/foundation/revise` 均只读 `feedback` 键（1811 初版误发
 * `instruction` 致换名重演 100% 返 400）；同时按施工图 v18 §3.3 风险对策在
 * 嵌入提示前对新书名执行 `escapeForPrompt` 转义，并按书语言输出双语。
 */
export function buildRenameFoundationPayload(
  newTitle: string,
  isEn: boolean,
): { readonly feedback: string } {
  const safe = escapeForPrompt(newTitle.trim());
  const feedback = isEn
    ? `Book title has been renamed to "${safe}". Please revise worldview and foundation references to the title accordingly.`
    : `书名已改为「${safe}」，请同步修订世界观设定中与书名相关的表述。`;
  return { feedback };
}

/**
 * R58/1676 号：驳回钮带两步确认（jsdom 可直测）。驳回是回滚的入口——点了就回滚到上一章
 * 的快照；被废内容进回收站（服务端 `rollback_to_chapter` / `rollbackToChapter`），但
 * 误触的代价仍是一整段进度的回退，所以先确认、取消零请求。
 */
export function RejectChapterButton({ chapterNumber, onReject, t }: {
  chapterNumber: number;
  /** 确认之后才调用。 */
  onReject: () => Promise<void>;
  t: TFunction;
}) {
  const [confirming, setConfirming] = useState(false);
  return (
    <>
      <button
        onClick={() => setConfirming(true)}
        className="p-2 rounded-lg bg-destructive/10 text-destructive hover:bg-destructive hover:text-white transition-all shadow-sm"
        title={t("book.reject")}
      >
        <X size={14} />
      </button>
      <ConfirmDialog
        open={confirming}
        title={t("book.reject")}
        message={t("book.confirmReject").replace("{n}", String(chapterNumber - 1))}
        confirmLabel={t("book.reject")}
        cancelLabel={t("common.cancel")}
        variant="danger"
        onConfirm={() => { setConfirming(false); void onReject(); }}
        onCancel={() => setConfirming(false)}
      />
    </>
  );
}

/** 644 号：写作状态提示条（纯移动自 BookDetail 内联 JSX——jsdom 可直测三态）。 */
export function WriteStatusBanner({ writing, drafting, lastError, t }: {
  writing: boolean;
  drafting: boolean;
  lastError: string | null;
  t: TFunction;
}) {
  if (!(writing || drafting || lastError)) return null;
  return (
    <div
      className={`rounded-2xl border px-4 py-3 text-sm ${
        lastError
          ? isWriteStoppedMessage(lastError)
            ? // 188 号：用户主动停止属中性结果，不以红色失败呈现（644 号：判定
              // 认 642 号双端中性文案，遗留 abort 字面兼容）
              "border-border/60 bg-secondary/30 text-muted-foreground"
            : "border-destructive/30 bg-destructive/5 text-destructive"
          : "border-primary/20 bg-primary/[0.04] text-foreground"
      }`}
    >
      {lastError ? (
        <span>
          {isWriteStoppedMessage(lastError)
            ? `${t("book.writeStopped")}`
            : `${t("book.pipelineFailed")}: ${lastError}`}
        </span>
      ) : writing ? (
        <span>{t("book.pipelineWriting")}</span>
      ) : (
        <span>{t("book.pipelineDrafting")}</span>
      )}
    </div>
  );
}

interface BookData {
  readonly book: {
    readonly id: string;
    readonly title: string;
    readonly genre: string;
    readonly status: string;
    readonly chapterWordCount: number;
    readonly targetChapters?: number;
    readonly language?: string;
    readonly fanficMode?: string;
  };
  readonly chapters: ReadonlyArray<ChapterMeta>;
  readonly nextChapter: number;
}

type ReviseMode = "spot-fix" | "polish" | "rewrite" | "rework" | "anti-detect";

interface Nav {
  toDashboard: () => void;
  toChapter: (bookId: string, num: number) => void;
  toAnalytics: (bookId: string) => void;
  toTruth: (bookId: string) => void;
  toBookTimeline: (bookId: string) => void;
}

function translateChapterStatus(status: string, t: TFunction): string {
  const map: Record<string, () => string> = {
    "ready-for-review": () => t("chapter.readyForReview"),
    "approved": () => t("chapter.approved"),
    "drafted": () => t("chapter.drafted"),
    "needs-revision": () => t("chapter.needsRevision"),
    "imported": () => t("chapter.imported"),
    "audit-failed": () => t("chapter.auditFailed"),
    // 207 号：后端 ChapterStatus 全集补齐——此前 fallthrough 显示原始枚举
    // （state-degraded 以「STATE-DEGRADED」大写暴露）。
    "state-degraded": () => t("chapter.stateDegraded"),
    "card-generated": () => t("chapter.cardGenerated"),
    "drafting": () => t("chapter.drafting"),
    "auditing": () => t("chapter.auditing"),
    "audit-passed": () => t("chapter.auditPassed"),
    "revising": () => t("chapter.revising"),
    "rejected": () => t("chapter.rejected"),
    "published": () => t("chapter.published"),
  };
  return map[status]?.() ?? status;
}

const STATUS_CONFIG: Record<string, { color: string; icon: React.ReactNode }> = {
  "ready-for-review": { color: "text-amber-500 bg-amber-500/10", icon: <Eye size={12} /> },
  approved: { color: "text-emerald-500 bg-emerald-500/10", icon: <Check size={12} /> },
  drafted: { color: "text-muted-foreground bg-muted/20", icon: <FileText size={12} /> },
  "needs-revision": { color: "text-destructive bg-destructive/10", icon: <RotateCcw size={12} /> },
  imported: { color: "text-blue-500 bg-blue-500/10", icon: <Download size={12} /> },
  "state-degraded": { color: "text-orange-500 bg-orange-500/10", icon: <AlertTriangle size={12} /> },
  "audit-passed": { color: "text-emerald-500 bg-emerald-500/10", icon: <ShieldCheck size={12} /> },
  rejected: { color: "text-destructive bg-destructive/10", icon: <X size={12} /> },
  published: { color: "text-violet-500 bg-violet-500/10", icon: <BookOpen size={12} /> },
};

export function BookDetail({
  bookId,
  nav,
  theme,
  t,
  sse,
}: {
  bookId: string;
  nav: Nav;
  theme: Theme;
  t: TFunction;
  sse: { messages: ReadonlyArray<SSEMessage> };
}) {
  const c = useColors(theme);
  const { data, loading, error, refetch } = useApi<BookData>(`/books/${bookId}`);
  const [writeRequestPending, setWriteRequestPending] = useState(false);
  // R109/1796 号：task:snapshot 恢复的等待锚（重载后 running 快照携带的
  // startedAt/lastSignalAt/lastOutputAt；SSE 实时信号到达后以较新者为准）。
  const [restoredProgress, setRestoredProgress] = useState<{
    startedAt: number | null;
    lastSignalAt: number | null;
    lastOutputAt: number | null;
  } | null>(null);
  const [draftRequestPending, setDraftRequestPending] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [confirmDeleteOpen, setConfirmDeleteOpen] = useState(false);
  const [rewritingChapters, setRewritingChapters] = useState<ReadonlyArray<number>>([]);
  const [revisingChapters, setRevisingChapters] = useState<ReadonlyArray<number>>([]);
  const [syncingChapters, setSyncingChapters] = useState<ReadonlyArray<number>>([]);
  // 1162 号：审计按章在途守卫——同排 rewrite/revise/sync 全有按章数组守卫+
  // disabled+spinner，唯 audit 裸奔（955 双提交族补扫的本排最后一块）。
  const [auditingChapters, setAuditingChapters] = useState<ReadonlyArray<number>>([]);
  // R121 批一/1830 号：最近一次审查的发现项（双形态归一）——章行下方处置面板数据源。
  const [auditFindings, setAuditFindings] = useState<Record<number, ReadonlyArray<AuditFindingView>>>({});
  // R48a/1642 号：结构操作 revision 链式乐观并发——上一次结构操作响应的
  // revision（首次 undefined=跳过校验；409=集合并发变更，提示刷新重试）。
  const [structureRevision, setStructureRevision] = useState<string | undefined>(undefined);
  // 1650/1651 号：wry 壳内 window.prompt 返回 null、alert 静默（WKUIDelegate
  // 未实现 JS 对话框）——人工反馈输入走 React PromptDialog，错误/结果提示走
  // 页内 notice 文本条。
  const [actionNotice, setActionNotice] = useState<{ text: string; error: boolean; undoable?: boolean } | null>(null);
  const [pendingBrief, setPendingBrief] = useState<{
    title: string;
    message: string;
    onSubmit: (value: string) => void;
    onCancel: () => void;
  } | null>(null);
  /** 弹层问询（返回 null=取消；空串=确认留空——原 prompt 语义保持）。 */
  const askBrief = (title: string, message: string) =>
    new Promise<string | null>((resolve) => {
      setPendingBrief({
        title,
        message,
        onSubmit: (value) => { setPendingBrief(null); resolve(value); },
        onCancel: () => { setPendingBrief(null); resolve(null); },
      });
    });
  const notifyError = (fallback: string) => (e: unknown) => {
    setActionNotice({ text: e instanceof Error ? e.message : fallback, error: true });
  };
  const notify = (text: string, undoable = false) => {
    setActionNotice({ text, error: false, undoable });
  };
  const [restructuring, setRestructuring] = useState(false);
  // R61 批三/1689 号：可撤销上一笔状态（结构操作/撤销后刷新）。
  const { data: undoStatus, refetch: refetchUndoStatus } = useApi<{
    eligible: boolean;
    reason: string | null;
    lastKind: string | null;
    lastOpId: string | null;
  }>(`/books/${bookId}/chapters/structure/undo`);
  const undoKindLabel = (kind: string | null): string | null => {
    if (kind === "split") return t("book.structureUndoKindSplit");
    if (kind === "merge") return t("book.structureUndoKindMerge");
    if (kind === "reorder") return t("book.structureUndoKindReorder");
    if (kind === "undo") return t("book.structureUndoKindUndo");
    return null;
  };
  const handleUndo = async () => {
    if (restructuring) return;
    setRestructuring(true);
    try {
      const body = await postApi<{ ok: boolean; revision: string }>(
        `/books/${bookId}/chapters/structure/undo`,
        {},
      );
      if (body.revision) setStructureRevision(body.revision);
      refetch();
      void refetchUndoStatus();
      notify(t("book.structureUndone"));
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      setActionNotice({ text: `${t("book.structureUndoFailed")}: ${message}`, error: true });
    } finally {
      setRestructuring(false);
    }
  };
  // 拖拽重排在途章号（HTML5 DnD：dragStart 记录源章，drop 落目标章）。
  const dragChapterRef = useRef<number | null>(null);
  const [savingSettings, setSavingSettings] = useState(false);
  // 1001 号：settings 表单草稿 sessionStorage 持久化（998 同族第三面，条件挂载
  // 域第二族）——BookDetail 挂在 App 层 view.page 条件渲染下，页面切换卸载后
  // 覆盖层 state 重置 null = 未保存修改丢失。惰性初始化从草稿恢复（无草稿
  // 回落 null=真源值，原语义）；onChange 同步写草稿；保存成功清草稿。
  const [settingsWordCount, setSettingsWordCount] = useState<number | null>(
    () => loadBookSettingsDraft(bookId)?.wordCount ?? null,
  );
  const [settingsTargetChapters, setSettingsTargetChapters] = useState<number | null>(
    () => loadBookSettingsDraft(bookId)?.targetChapters ?? null,
  );
  const [settingsStatus, setSettingsStatus] = useState<BookStatus | null>(
    // 1008 号：草稿库已按 core BookStatusSchema 校验返回，盲 `as` 转型撤销
    () => loadBookSettingsDraft(bookId)?.status ?? null,
  );
  // R118/1811 号：书名改名面（不入草稿库——即时编辑即时保存；null=未动）。
  const [settingsTitle, setSettingsTitle] = useState<string | null>(null);
  const persistSettingsDraft = useCallback(
    (patch: { wordCount?: number; targetChapters?: number; status?: BookStatus }) => {
      saveBookSettingsDraft(bookId, {
        wordCount: patch.wordCount ?? settingsWordCount ?? undefined,
        targetChapters: patch.targetChapters ?? settingsTargetChapters ?? undefined,
        status: patch.status ?? settingsStatus ?? undefined,
      });
    },
    [bookId, settingsWordCount, settingsTargetChapters, settingsStatus],
  );
  const [bookActionPending, setBookActionPending] = useState<string | null>(null);
  // Auto (pipeline self-reviews) vs manual (write the draft and stop; you
  // run audit / revise / approve as checkpoint actions). This is scoped to
  // the current book, with project-level mode as the inherited default.
  const [reviewMode, setReviewMode] = useState<"auto" | "manual">("auto");
  useEffect(() => {
    void fetchJson<{ mode?: string }>(`/books/${encodeURIComponent(bookId)}/chapter-review-mode`)
      .then((r) => setReviewMode(r.mode === "manual" ? "manual" : "auto"))
      .catch(() => undefined);
  }, [bookId]);
  // 189 号：时间线节拍自动沉淀（书籍级开关，默认关）。
  const [autoBeats, setAutoBeats] = useState(false);
  useEffect(() => {
    void fetchJson<{ enabled?: boolean }>(`/books/${encodeURIComponent(bookId)}/timeline-auto-beats`)
      .then((r) => setAutoBeats(r.enabled === true))
      .catch(() => undefined);
  }, [bookId]);
  // 176 号：重启恢复——挂载时按伪会话订阅一次快照（引擎/服务重启后
  // write:start/complete 事件已丢，只有检查点快照知道任务仍在跑）。收到
  // running 快照 → 恢复 writing 态；终态快照 → 静默刷新视图后关闭；无快照
  // （5s 内只有 ping）→ 超时关闭。
  useEffect(() => {
    const source = new EventSource(
      `/api/v1/events?sessionId=${encodeURIComponent(writeTaskSessionId(bookId))}`,
    );
    let settled = false;
    const close = () => {
      if (settled) return;
      settled = true;
      source.close();
    };
        source.addEventListener("task:snapshot", (event) => {
          try {
            const snapshot = JSON.parse((event as MessageEvent).data) as {
              execution?: {
                status?: string;
                startedAt?: number;
                lastSignalAt?: number;
                diagnostics?: {
                  lastOutputMs?: number | null;
                  endReason?: string;
                };
              };
            };
            if (snapshot.execution?.status === "running" || snapshot.execution?.status === "processing") {
              setWriteRequestPending(true);
              // R109/1796 号：快照恢复等待锚——startedAt/lastSignalAt/服务端
              // 产出时刻入等待行（重载后立即显示等待时长；此后 SSE 事件
              // 推进实时锚，取两者较新）。
              const execution = snapshot.execution;
              setRestoredProgress({
                startedAt: typeof execution.startedAt === "number" ? execution.startedAt : null,
                lastSignalAt: typeof execution.lastSignalAt === "number" ? execution.lastSignalAt : null,
                lastOutputAt: execution.diagnostics
                  && typeof execution.diagnostics.lastOutputMs === "number"
                  && typeof execution.startedAt === "number"
                  ? execution.startedAt + execution.diagnostics.lastOutputMs
                  : null,
              });
            } else {
              setRestoredProgress(null);
              refetch();
            }
          } catch {
            // 坏快照忽略——维持默认态。
          }
          close();
        });
    const timer = window.setTimeout(close, 5000);
    return () => {
      window.clearTimeout(timer);
      close();
    };
    // refetch 是 useApi 的稳定回调；bookId 变化即重订。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [bookId]);
  const activity = useMemo(() => deriveBookActivity(sse.messages, bookId), [bookId, sse.messages]);
  // R109/1796 号：实时派生无锚（刷新后 SSE 无历史）时用快照锚顶上；实时锚
  // 存在则以实时为准（事件推进的锚恒不早于快照落盘时刻）。
  const stallProgress = useMemo(() => {
    const derived = activity.progress;
    if (derived.startedAt !== null || derived.lastSignalAt !== null) return derived;
    if (!restoredProgress) return derived;
    return {
      ...derived,
      startedAt: restoredProgress.startedAt,
      lastSignalAt: restoredProgress.lastSignalAt,
      lastOutputAt: restoredProgress.lastOutputAt,
    };
  }, [activity.progress, restoredProgress]);
  const writing = writeRequestPending || activity.writing;
  const drafting = draftRequestPending || activity.drafting;
  const latestPersistedChapter = data ? data.nextChapter - 1 : 0;

  useEffect(() => {
    const recent = sse.messages.at(-1);
    if (!recent) return;

    const data = recent.data as { bookId?: string } | null;
    if (data?.bookId !== bookId) return;

    if (recent.event === "write:start") {
      setWriteRequestPending(false);
      return;
    }

    if (recent.event === "draft:start") {
      setDraftRequestPending(false);
      return;
    }

    if (shouldRefetchBookView(recent, bookId)) {
      setWriteRequestPending(false);
      setDraftRequestPending(false);
      refetch();
    }
  }, [bookId, refetch, sse.messages]);

  const handleWriteNext = async () => {
    setWriteRequestPending(true);
    try {
      // 176 号：sessionId 锚定检查点 + 可停止（引擎 174/175 号能力在此激活）。
      await postApi(`/books/${bookId}/write-next`, {
        sessionId: writeTaskSessionId(bookId),
      });
    } catch (e) {
      setWriteRequestPending(false);
      notifyError("Failed")(e);
    }
  };

  const handleStopWriteNext = async () => {
    try {
      // Rust 引擎实停（175 号）；Node 回退端诚实返回 aborted:false，任务
      // 继续跑完——两端都以 write:error / write:complete 收敛 UI 态。
      await postApi(`/sessions/${encodeURIComponent(writeTaskSessionId(bookId))}/abort`);
    } catch {
      // 停止失败不打断——SSE 终态事件仍会清 writing。
    }
  };

  const handleDraft = async () => {
    setDraftRequestPending(true);
    try {
      await postApi(`/books/${bookId}/draft`);
    } catch (e) {
      setDraftRequestPending(false);
      notifyError("Failed")(e);
    }
  };

  const handleToggleReviewMode = async () => {
    const next = reviewMode === "manual" ? "auto" : "manual";
    setReviewMode(next);
    try {
      await fetchJson(`/books/${encodeURIComponent(bookId)}/chapter-review-mode`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ mode: next }),
      });
    } catch {
      setReviewMode(reviewMode); // revert on failure
    }
  };

  // G11/373 号：best-of-N 多版选优开关（治理配置，默认关）。
  // 1668 号：多版选优的执行方只在产品引擎管线（2.0 core 无调用点）——Node
  // 回退腿上开关照常可存，但按钮如实标注不生效。
  const [bestOfN, setBestOfN] = useState(false);
  const engineKind = useEngineKind();
  const bestOfNInert = engineKind === "node";
  useEffect(() => {
    void (async () => {
      try {
        const data = await fetchJson<{ enabled: boolean }>(`/books/${encodeURIComponent(bookId)}/best-of-n`);
        setBestOfN(Boolean(data.enabled));
      } catch {
        // 缺省关闭
      }
    })();
  }, [bookId]);
  const handleToggleBestOfN = async () => {
    const next = !bestOfN;
    setBestOfN(next);
    try {
      await fetchJson(`/books/${encodeURIComponent(bookId)}/best-of-n`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ enabled: next }),
      });
    } catch {
      setBestOfN(bestOfN); // revert on failure
    }
  };

  const handleToggleAutoBeats = async () => {
    const next = !autoBeats;
    setAutoBeats(next);
    try {
      await fetchJson(`/books/${encodeURIComponent(bookId)}/timeline-auto-beats`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ enabled: next }),
      });
    } catch {
      setAutoBeats(!next); // revert on failure
    }
  };

  const handleDeleteBook = async () => {
    setConfirmDeleteOpen(false);
    setDeleting(true);
    try {
      const res = await fetch(`/api/v1/books/${bookId}`, { method: "DELETE" });
      if (!res.ok) {
        const json = await res.json().catch(() => ({}));
        throw new Error((json as { error?: string }).error ?? `${res.status}`);
      }
      nav.toDashboard();
    } catch (e) {
      notifyError("Delete failed")(e);
    } finally {
      setDeleting(false);
    }
  };

  const handleRewrite = async (chapterNum: number) => {
    // 1651 号：壳内 prompt 哑——React PromptDialog（留空确认=沿用 focus 语义保持）。
    const brief = await askBrief(
      t("book.rewriteBriefTitle"),
      data?.book.language === "en"
        ? "Optional rewrite brief for this run only. Leave blank to use existing focus."
        : "可选：输入这次重写要遵循的补充想法。留空则沿用现有 focus。",
    );
    if (brief === null) return;
    setRewritingChapters((prev) => [...prev, chapterNum]);
    try {
      await fetchJson(`/books/${bookId}/rewrite/${chapterNum}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ brief: brief.trim() || undefined }),
      });
      refetch();
    } catch (e) {
      notifyError("Rewrite failed")(e);
    } finally {
      setRewritingChapters((prev) => prev.filter((n) => n !== chapterNum));
    }
  };

  const handleRevise = async (chapterNum: number, mode: ReviseMode) => {
    const brief = await askBrief(
      t("book.reviseBriefTitle"),
      data?.book.language === "en"
        ? "Optional revise brief for this run only. Leave blank to use existing focus."
        : "可选：输入这次修订要遵循的补充想法。留空则沿用现有 focus。",
    );
    if (brief === null) return;
    setRevisingChapters((prev) => [...prev, chapterNum]);
    try {
      await fetchJson(`/books/${bookId}/revise/${chapterNum}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ mode, brief: brief.trim() || undefined }),
      });
      refetch();
    } catch (e) {
      notifyError("Revision failed")(e);
    } finally {
      setRevisingChapters((prev) => prev.filter((n) => n !== chapterNum));
    }
  };

  const handleSync = async (chapterNum: number) => {
    const brief = await askBrief(
      t("book.syncBriefTitle"),
      data?.book.language === "en"
        ? "Optional sync brief for interpreting the edited chapter body. Leave blank to sync directly from the text."
        : "可选：输入这次同步时要遵循的补充说明。留空则直接按正文同步。",
    );
    if (brief === null) return;
    setSyncingChapters((prev) => [...prev, chapterNum]);
    try {
      await fetchJson(`/books/${bookId}/resync/${chapterNum}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ brief: brief.trim() || undefined }),
      });
      refetch();
    } catch (e) {
      notifyError("Sync failed")(e);
    } finally {
      setSyncingChapters((prev) => prev.filter((n) => n !== chapterNum));
    }
  };

  const savingSettingsRef = useRef(false);

  const handleSaveSettings = async (event?: ReactMouseEvent<HTMLButtonElement>) => {
    // E3（1814 号）：双击吞没 + ref 同步互斥，避免连点保存双发 PUT 与双次地基修订。
    if (event && event.detail >= 2) return;
    if (!data || savingSettingsRef.current) return;
    savingSettingsRef.current = true;
    setSavingSettings(true);
    try {
      const body: Record<string, unknown> = {};
      if (settingsWordCount !== null) body.chapterWordCount = settingsWordCount;
      if (settingsTargetChapters !== null) body.targetChapters = settingsTargetChapters;
      if (settingsStatus !== null) body.status = settingsStatus;
      // R118/1811 号：书名改名面——trim 后非空才提交；改名成功后触发一次
      // 地基修订（换名重演，best-effort 失败不阻断改名、提示可手动）。
      const renamedTitle = settingsTitle?.trim() ?? "";
      const renaming = renamedTitle.length > 0 && renamedTitle !== data.book.title;
      if (renaming) body.title = renamedTitle;
      await fetchJson(`/books/${bookId}`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      if (renaming) {
        // 地基修订=LLM 链（数十秒级）——fire-and-forget，不得阻塞 refetch
        // 与保存按钮（1811 IAB 实证：await 版把页面卡在旧名整整一条链的时长）。
        // 即发即忘调用面：失败只通知（best-effort，可从地基页手动重试）。
        void (async () => {
          try {
            await fetchJson(`/books/${bookId}/foundation/revise`, {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify(
                buildRenameFoundationPayload(renamedTitle, data.book.language === "en"),
              ),
            });
          } catch (e) {
            notifyError("Foundation revision failed")(e);
          }
        })();
      }
      refetch();
      setSettingsTitle(null);
      // 1001 号：保存成功清草稿（真源已更新，覆盖层语义一致）
      clearBookSettingsDraft(bookId);
    } catch (e) {
      notifyError("Save failed")(e);
      // 失败草稿保留（不丢未保存修改）
    } finally {
      savingSettingsRef.current = false;
      setSavingSettings(false);
    }
  };

  const handleApproveAll = async () => {
    if (!data) return;
    const reviewable = data.chapters.filter((ch) => ch.status === "ready-for-review");
    let failed = 0;
    for (const chapter of reviewable) {
      try {
        await postApi(`/books/${bookId}/chapters/${chapter.number}/approve`);
      } catch {
        failed += 1;
      }
    }
    if (failed > 0) {
      notify(`${failed}/${reviewable.length} approve(s) failed`);
    }
    refetch();
  };

  const runBookAction = async (key: string, action: () => Promise<string>) => {
    setBookActionPending(key);
    try {
      notify(await action());
      refetch();
    } catch (e) {
      notifyError("Action failed")(e);
    } finally {
      setBookActionPending(null);
    }
  };

  const handleEvaluate = async () => {
    await runBookAction("eval", async () => {
      const result = await fetchJson<{
        qualityScore: number;
        totalChapters: number;
        totalWords: number;
        auditPassRate: number;
        avgAiTellDensity: number;
        hookResolveRate: number;
      }>(`/books/${bookId}/eval`);
      return [
        `${t("book.evaluate")}: ${result.qualityScore}/100`,
        `${t("dash.chapters")}: ${result.totalChapters}`,
        `${t("book.words")}: ${result.totalWords.toLocaleString()}`,
        `Audit: ${result.auditPassRate}%`,
        `AI tells: ${result.avgAiTellDensity}/1k`,
        `Hooks: ${result.hookResolveRate}%`,
      ].join("\n");
    });
  };

  const handleConsolidate = async () => {
    await runBookAction("consolidate", async () => {
      const result = await fetchJson<{ archivedVolumes?: number; retainedChapters?: number }>(`/books/${bookId}/consolidate`, {
        method: "POST",
      });
      return data?.book.language === "en"
        ? `Consolidated ${result.archivedVolumes ?? 0} volume(s). Retained ${result.retainedChapters ?? 0} recent chapter summaries.`
        : `已归并 ${result.archivedVolumes ?? 0} 个卷摘要，保留最近 ${result.retainedChapters ?? 0} 条章节摘要。`;
    });
  };

  const handleReviseFoundation = async () => {
    // 1651 号：React PromptDialog（空反馈=取消执行，原语义保持）。
    const feedback = await askBrief(
      t("book.foundationFeedbackTitle"),
      data?.book.language === "en"
        ? "Foundation revision feedback. This rewrites the book foundation, not chapter body."
        : "输入重修基础设定的反馈。此操作会重写基础设定，不直接改正文。",
    );
    if (!feedback?.trim()) return;
    await runBookAction("revise-foundation", async () => {
      await fetchJson(`/books/${bookId}/foundation/revise`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ feedback }),
      });
      return data?.book.language === "en" ? "Foundation revised." : "基础设定已重修。";
    });
  };

  const handlePlan = async () => {
    const context = await askBrief(
      t("book.planContextTitle"),
      data?.book.language === "en"
        ? "Optional planning context for the next chapter."
        : "可选：下一章规划补充说明。",
    );
    if (context === null) return;
    await runBookAction("plan", async () => {
      const result = await fetchJson<{ chapterNumber?: number; title?: string }>(`/books/${bookId}/plan`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ context: context.trim() || undefined }),
      });
      return data?.book.language === "en"
        ? `Planned chapter ${result.chapterNumber ?? "?"}: ${result.title ?? ""}`
        : `已计划第 ${result.chapterNumber ?? "?"} 章：${result.title ?? ""}`;
    });
  };

  const handleCompose = async () => {
    const context = await askBrief(
      t("book.composeContextTitle"),
      data?.book.language === "en"
        ? "Optional compose context for the next chapter."
        : "可选：下一章组装补充说明。",
    );
    if (context === null) return;
    await runBookAction("compose", async () => {
      const result = await fetchJson<{ chapterNumber?: number; title?: string }>(`/books/${bookId}/compose`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ context: context.trim() || undefined }),
      });
      return data?.book.language === "en"
        ? `Composed chapter ${result.chapterNumber ?? "?"}: ${result.title ?? ""}`
        : `已组装第 ${result.chapterNumber ?? "?"} 章：${result.title ?? ""}`;
    });
  };

  const handleRepairState = async (chapterNum: number) => {
    await runBookAction(`repair-state-${chapterNum}`, async () => {
      await fetchJson(`/books/${bookId}/repair-state/${chapterNum}`, { method: "POST" });
      return data?.book.language === "en" ? `Chapter ${chapterNum} state repaired.` : `第 ${chapterNum} 章状态已修复。`;
    });
  };

  // 审计是秒级重流（run_audit_flow + hub 双广播 + 章节索引回写）：裸 onClick 下
  // 双击/长窗口重按会并发双审计流（双倍算力 + 索引回写竞态 + 双 alert）。
  // handleRewrite 同形按章数组守卫（add / finally remove）+ 原生双击手势吞没
  // （evt.detail>=2：本地 mock 快路径飞行 < 双击间隙，飞行守卫覆盖不了规范双击）。
  const handleAudit = async (chapterNum: number, evt?: ReactMouseEvent<HTMLButtonElement>) => {
    if (evt && evt.detail >= 2) return;
    setAuditingChapters((prev) => [...prev, chapterNum]);
    try {
      // 961 号：双形态归一（Rust {passed,issues} / TS 2.0 {summary,observations}）。
      const auditResult = await fetchJson<unknown>(`/books/${bookId}/audit/${chapterNum}`, { method: "POST" });
      // R121 批一/1830 号：发现项归一进章行处置面板（审查响应已是账本过滤后上报面）。
      setAuditFindings((prev) => ({ ...prev, [chapterNum]: extractAuditFindings(auditResult) }));
      notify(formatAuditOutcome(summarizeAuditResult(auditResult)));
      refetch();
    } catch (e) {
      notifyError("Audit failed")(e);
    } finally {
      setAuditingChapters((prev) => prev.filter((n) => n !== chapterNum));
    }
  };

  // ── R48b/1643 号：章节结构操作 UI（R48a 事务层消费面）─────────────
  // 拖拽重排 + 上移/下移 → reorder 全排列事务；409 = 并发变更（1638 风险
  // 对策：提示刷新重试）。revision 链式：操作响应携带新 revision 供下笔。

  const runStructureAction = async (action: () => Promise<{ revision?: string }>): Promise<boolean> => {
    setRestructuring(true);
    try {
      const body = await action();
      if (body.revision) setStructureRevision(body.revision);
      refetch();
      void refetchUndoStatus();
      // R61 批三：结构操作成功通知带「撤销」按钮（VS Code 文件操作撤销语义）。
      notify(t("book.structureUndoAvailable"), true);
      return true;
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      if (message.includes("revision conflict")) {
        // 409：并发修改（1638 风险对策）——刷新后提示重试。
        setStructureRevision(undefined);
        refetch();
        notify(t("book.structureConflict"));
      } else {
        setActionNotice({ text: message, error: true });
      }
      return false;
    } finally {
      setRestructuring(false);
    }
  };

  const handleReorder = (from: number, to: number) => {
    if (from === to || restructuring) return;
    const order = chapters.map((ch) => ch.number).sort((a, b) => a - b);
    const fromIndex = order.indexOf(from);
    const toIndex = order.indexOf(to);
    if (fromIndex < 0 || toIndex < 0) return;
    order.splice(fromIndex, 1);
    order.splice(toIndex, 0, from);
    void runStructureAction(async () => {
      const body = await postApi<{ ok: boolean; revision: string }>(
        `/books/${bookId}/chapters/reorder`,
        { order, expectedRevision: structureRevision },
      );
      return body;
    });
  };

  const handleMergeIntoPrevious = (number: number) => {
    if (number <= 1 || restructuring) return;
    void runStructureAction(async () => {
      const body = await postApi<{ ok: boolean; revision: string }>(
        `/books/${bookId}/chapters/${number}/merge`,
        { mergeWith: number - 1 },
      );
      return body;
    });
  };

  const handleDragStart = (number: number) => {
    dragChapterRef.current = number;
  };

  const handleDrop = (targetNumber: number) => {
    const from = dragChapterRef.current;
    dragChapterRef.current = null;
    if (from != null) handleReorder(from, targetNumber);
  };

  if (loading) return (
    <div className="flex flex-col items-center justify-center py-32 space-y-4">
      <div className="w-8 h-8 border-2 border-primary/20 border-t-primary rounded-full animate-spin" />
      <span className="text-sm text-muted-foreground">{t("common.loading")}</span>
    </div>
  );

  if (error) return <div className="text-destructive p-8 bg-destructive/5 rounded-xl border border-destructive/20">Error: {error}</div>;
  if (!data) return null;

  const { book, chapters } = data;
  const totalWords = chapters.reduce((sum, ch) => sum + (ch.wordCount ?? 0), 0);
  const reviewCount = chapters.filter((ch) => ch.status === "ready-for-review").length;

  const currentWordCount = settingsWordCount ?? book.chapterWordCount;
  const currentTargetChapters = settingsTargetChapters ?? book.targetChapters ?? 0;
  const currentStatus = settingsStatus ?? (book.status as BookStatus);

  return (
    <div className="space-y-8 fade-in">
      {/* Breadcrumbs */}
      <nav className="flex items-center gap-2 text-[13px] font-medium text-muted-foreground">
        <button
          onClick={nav.toDashboard}
          className="hover:text-primary transition-colors flex items-center gap-1"
        >
          <ChevronLeft size={14} />
          {t("bread.books")}
        </button>
        <span className="text-border">/</span>
        <span className="text-foreground">{book.title}</span>
      </nav>

      {/* 1651 号：操作通知条（壳内 alert 静默——错误/结果改页内可见）。
          R61 批三/1689 号：结构操作成功通知带「撤销」按钮。 */}
      {actionNotice ? (
        <div
          role="status"
          className={`rounded-xl border px-4 py-2 text-xs ${
            actionNotice.error
              ? "border-destructive/30 bg-destructive/5 text-destructive"
              : "border-primary/20 bg-secondary/40 text-muted-foreground"
          }`}
        >
          {actionNotice.text}
          {actionNotice.undoable ? (
            <button
              type="button"
              onClick={() => void handleUndo()}
              disabled={restructuring}
              className="ml-3 underline underline-offset-2 text-primary disabled:opacity-50"
            >
              {t("book.structureUndo")}
            </button>
          ) : null}
        </div>
      ) : null}

      {/* R61 批三/1689 号：可撤销上一笔状态行（无日志时隐藏；不可撤销且原因明确时显示原因）。 */}
      {undoStatus?.eligible ? (
        <div
          role="status"
          data-testid="structure-undo-status"
          className="rounded-xl border border-primary/20 bg-secondary/30 px-4 py-2 text-xs text-muted-foreground flex items-center gap-3"
        >
          <span>
            {t("book.structureUndoAvailable")}
            {undoKindLabel(undoStatus.lastKind) ? `（${undoKindLabel(undoStatus.lastKind)}）` : ""}
          </span>
          <button
            type="button"
            onClick={() => void handleUndo()}
            disabled={restructuring}
            className="underline underline-offset-2 text-primary disabled:opacity-50"
          >
            {t("book.structureUndo")}
          </button>
        </div>
      ) : null}

      {/* G3/337 号：质量债务清单（无未决债务时自动隐藏）。 */}
      <QualityDebtsCard bookId={bookId} />

      {/* G10/338 号：承诺账本运营视图（无数据时自动隐藏）。 */}
      <PromiseTimelineCard bookId={bookId} />

      {/* G4/340 号：写法绑定管理（档案池选档 → 注入写作链）。 */}
      <StyleBindingCard bookId={bookId} />

      {/* G7b/343 号：新专名确认卡（三选确认写回名册，无候选时隐藏）。 */}
      <RosterCandidatesCard bookId={bookId} />

      {/* G1/349 号：召回测试面板（混合检索 FTS5+向量 RRF）。 */}
      <RecallTestCard bookId={bookId} />

      {/* R2/359 号：张力曲线（冲突/揭示双序列 + 启发式告警）。 */}
      <TensionCurveCard bookId={bookId} />

      {/* R3/361 号：质量趋势（审查分数折线 + 承诺紧迫度汇总）。 */}
      <QualityTrendCard bookId={bookId} />

      {/* R4/364 号：三库资产管理（列表/新增/导入导出/采用到本书两段式）。 */}
      <AssetLibraryPanel bookId={bookId} />

      {/* R5/366 号：反AI规则与经验记忆（写作禁则+审查扫描+/learn 沉淀）。 */}
      <AntiAiAndExperiencePanel bookId={bookId} />

      {/* R10/377 号：实体卡编辑（名册自动派生+正典事实注入写作）。 */}
      <CodexPanel bookId={bookId} />

      {/* R47/1640 号：全局搜索（正文/实体/伏笔/真相四轴，chapters 命中跳章滚到命中行）。 */}
      <SearchPanel bookId={bookId} nav={nav} />

      {/* R49/1644 号：卷/幕元数据管理（组织层非上下文层，删卷自动迁移章）。 */}
      <VolumeManageCard bookId={bookId} chapters={chapters} />

      {/* R51/1654 号：书级写作目标（targetWords/deadline 编辑+进度条+预计完成日）。 */}
      <BookGoalCard bookId={bookId} chapters={chapters} />

      {/* R50/1645 号：导出预览面（格式选择+章节勾选子集，Scrivener Compile 语义）。 */}
      <ExportPreviewCard bookId={bookId} chapters={chapters} />

      {/* R96 批二/1741 号：整书/按卷排版出稿（manifest→TOC→Paged.js 分页，
          页码 target-counter 回填）。懒挂载——打开详情不预拉全部章正文。 */}
      <BookOutdraftSection bookId={bookId} t={t} />

      {/* R21/391 号：上下文透视（回放每章装配清单，纯读）。 */}
      <ContextLensPanel bookId={bookId} />

      {/* R123 批一/1833 号：每书备份到用户目录（手动备份+轮换+恢复入口）。 */}
      <BookBackupSection bookId={bookId} />

      {/* R122 批一/1837 号：作者声明的时序事实（事实表+五项声明表单）。 */}
      <StateFactsSection bookId={bookId} />

      {/* R20/390 号：系列正典共享（跨书条目一次编写、逐书命中注入）。 */}
      <SeriesCanonPanel bookId={bookId} />

      {/* G5/351 号：拆书工作台（逐章证据 → 档案/节奏/可发布产物）。 */}
      <DeconstructPanel bookId={bookId} />

      {/* G6/353 号：导演驾驶舱（灵感卡/运行模式/续跑建议）。 */}
      <DirectorPanel bookId={bookId} />

      {/* Header Section */}
      <div className="flex flex-col md:flex-row md:items-end justify-between gap-6 border-b border-border/40 pb-8">
        <div className="space-y-2">
          <div className="flex items-center gap-3">
            <h1 className="text-4xl font-serif font-medium">{book.title}</h1>
            {book.language === "en" && (
              <span className="px-1.5 py-0.5 rounded border border-primary/20 text-primary text-[10px] font-bold">EN</span>
            )}
          </div>
          <div className="flex flex-wrap items-center gap-x-4 gap-y-2 text-sm text-muted-foreground font-medium">
            <span className="px-2 py-0.5 rounded bg-secondary/50 text-foreground/70 tracking-wider text-xs">{genreLabel(book.genre, book.language === "en" ? "en" : "zh")}</span>
            <div className="flex items-center gap-1.5">
              <FileText size={14} />
              <span>{chapters.length} {t("dash.chapters")}</span>
            </div>
            <div className="flex items-center gap-1.5">
              <Zap size={14} />
              <span>{totalWords.toLocaleString()} {t("book.words")}</span>
            </div>
            {book.fanficMode && (
              <span className="flex items-center gap-1 text-purple-500">
                <Sparkles size={12} />
                <span className="italic">fanfic:{book.fanficMode}</span>
              </span>
            )}
          </div>
        </div>

        <div className="flex flex-wrap gap-2">
          {/* 176 号：writing 时按钮语义翻转为「停止」——Rust 引擎在阶段边界
              实停（175 号），Node 回退端诚实不可停、任务跑完自然收敛。 */}
          <button
            onClick={writing ? handleStopWriteNext : handleWriteNext}
            disabled={!writing && drafting}
            className={`flex items-center gap-2 px-5 py-2.5 text-sm font-bold rounded-xl transition-all shadow-lg disabled:opacity-50 ${
              writing
                ? "bg-destructive text-destructive-foreground hover:scale-105 active:scale-95 shadow-destructive/20"
                : "bg-primary text-primary-foreground hover:scale-105 active:scale-95 shadow-primary/20"
            }`}
          >
            {writing ? <Square size={14} /> : <Zap size={16} />}
            {writing ? t("book.stopWriting") : t("book.writeNext")}
          </button>
          <button
            onClick={handleDraft}
            disabled={writing || drafting}
            className="flex items-center gap-2 px-5 py-2.5 text-sm font-bold bg-secondary text-foreground rounded-xl hover:bg-secondary/80 transition-all border border-border/50 disabled:opacity-50"
          >
            {drafting ? <div className="w-4 h-4 border-2 border-muted-foreground/20 border-t-muted-foreground rounded-full animate-spin" /> : <Wand2 size={16} />}
            {drafting ? t("book.drafting") : t("book.draftOnly")}
          </button>
          <button
            onClick={() => nav.toBookTimeline(bookId)}
            className="flex items-center gap-2 px-5 py-2.5 text-sm font-bold bg-secondary text-foreground rounded-xl hover:bg-secondary/80 transition-all border border-border/50"
          >
            {t("timeline.title")}
          </button>
          <button
            onClick={handleToggleReviewMode}
            title={reviewMode === "manual"
              ? t("book.reviewModeManualHint")
              : t("book.reviewModeAutoHint")}
            className="flex items-center gap-2 px-4 py-2.5 text-sm font-medium bg-secondary/60 text-foreground rounded-xl border border-border/50 hover:bg-secondary transition-all"
          >
            {reviewMode === "manual" ? <Hand size={16} /> : <Settings2 size={16} />}
            {reviewMode === "manual" ? t("book.reviewModeManual") : t("book.reviewModeAuto")}
          </button>
          {/* 189 号：时间线节拍自动沉淀（书籍级开关，默认关）——开启后写完的
              章节会按既有情节线自动补节拍到时间线。 */}
          {/* G11/373 号：best-of-N 多版选优（书籍级开关，默认关）。 */}
          <button
            onClick={handleToggleBestOfN}
            data-testid="book-best-of-n-toggle"
            title={bestOfNInert ? `${t("book.bestOfNHint")} ${t("book.bestOfNNodeLegHint")}` : t("book.bestOfNHint")}
            className={`flex items-center gap-2 px-4 py-2.5 text-sm font-medium rounded-xl border transition-all ${
              bestOfN
                ? "bg-primary/10 text-primary border-primary/30"
                : "bg-secondary/60 text-muted-foreground border-border/50 hover:bg-secondary"
            }`}
          >
            <GitBranch size={16} />
            best-of-N
            {bestOfNInert && (
              <span className="px-1.5 py-0.5 text-[10px] font-bold rounded bg-amber-500/15 text-amber-700 dark:text-amber-400">
                {t("book.nodeLegBadge")}
              </span>
            )}
          </button>
          <button
            onClick={handleToggleAutoBeats}
            title={t("book.autoBeatsHint")}
            className={`flex items-center gap-2 px-4 py-2.5 text-sm font-medium rounded-xl border transition-all ${
              autoBeats
                ? "bg-primary/10 text-primary border-primary/30"
                : "bg-secondary/60 text-muted-foreground border-border/50 hover:bg-secondary"
            }`}
          >
            <Waypoints size={16} />
            {t("book.autoBeats")}
            <span
              className={`ml-0.5 inline-block h-2 w-2 rounded-full ${autoBeats ? "bg-primary" : "bg-muted-foreground/40"}`}
            />
          </button>
          <button
            onClick={() => setConfirmDeleteOpen(true)}
            disabled={deleting}
            className="flex items-center gap-2 px-5 py-2.5 text-sm font-bold bg-destructive/10 text-destructive rounded-xl hover:bg-destructive hover:text-white transition-all border border-destructive/20 disabled:opacity-50"
          >
            {deleting ? <div className="w-4 h-4 border-2 border-destructive/20 border-t-destructive rounded-full animate-spin" /> : <Trash2 size={16} />}
            {deleting ? t("common.loading") : t("book.deleteBook")}
          </button>
        </div>
      </div>

      <WriteStatusBanner writing={writing} drafting={drafting} lastError={activity.lastError} t={t} />
      {/* R109/1796 号：write-next 无进展等待行（批二服务端节奏 10s 后阈值统一 15 秒；判据表 lib/task-progress.ts；快照恢复锚见 restoredProgress） */}
      <StallWaitLine state={stallProgress} thresholdMs={TASK_STALL_THRESHOLD_BOOK_MS} />

      {/* Tool Strip */}
      <div className="flex flex-wrap items-center gap-2 py-1">
          {reviewCount > 0 && (
            <button
              onClick={handleApproveAll}
              className="flex items-center gap-2 px-4 py-2 text-xs font-bold bg-emerald-500/10 text-emerald-600 rounded-lg hover:bg-emerald-500/20 transition-all border border-emerald-500/20"
            >
              <CheckCheck size={14} />
              {t("book.approveAll")} ({reviewCount})
            </button>
          )}
          <button
            onClick={() => nav.toTruth(bookId)}
            className="flex items-center gap-2 px-4 py-2 text-xs font-bold bg-secondary/50 text-muted-foreground rounded-lg hover:text-foreground hover:bg-secondary transition-all border border-border/50"
          >
            <Database size={14} />
            {t("book.truthFiles")}
          </button>
          <button
            onClick={() => nav.toAnalytics(bookId)}
            className="flex items-center gap-2 px-4 py-2 text-xs font-bold bg-secondary/50 text-muted-foreground rounded-lg hover:text-foreground hover:bg-secondary transition-all border border-border/50"
          >
            <BarChart2 size={14} />
            {t("book.analytics")}
          </button>
          <button
            onClick={handleEvaluate}
            disabled={bookActionPending === "eval"}
            className="flex items-center gap-2 px-4 py-2 text-xs font-bold bg-secondary/50 text-muted-foreground rounded-lg hover:text-foreground hover:bg-secondary transition-all border border-border/50 disabled:opacity-50"
          >
            <Search size={14} />
            {bookActionPending === "eval" ? t("common.loading") : t("book.evaluate")}
          </button>
          <button
            onClick={handleConsolidate}
            disabled={bookActionPending === "consolidate"}
            className="flex items-center gap-2 px-4 py-2 text-xs font-bold bg-secondary/50 text-muted-foreground rounded-lg hover:text-foreground hover:bg-secondary transition-all border border-border/50 disabled:opacity-50"
          >
            <Database size={14} />
            {bookActionPending === "consolidate" ? t("common.loading") : t("book.consolidate")}
          </button>
          <button
            onClick={handleReviseFoundation}
            disabled={bookActionPending === "revise-foundation"}
            className="flex items-center gap-2 px-4 py-2 text-xs font-bold bg-secondary/50 text-muted-foreground rounded-lg hover:text-foreground hover:bg-secondary transition-all border border-border/50 disabled:opacity-50"
          >
            <Sparkles size={14} />
            {bookActionPending === "revise-foundation" ? t("common.loading") : t("book.reviseFoundation")}
          </button>
          <button
            onClick={handlePlan}
            disabled={bookActionPending === "plan"}
            className="flex items-center gap-2 px-4 py-2 text-xs font-bold bg-secondary/50 text-muted-foreground rounded-lg hover:text-foreground hover:bg-secondary transition-all border border-border/50 disabled:opacity-50"
          >
            <FileText size={14} />
            {bookActionPending === "plan" ? t("common.loading") : t("book.planNext")}
          </button>
          <button
            onClick={handleCompose}
            disabled={bookActionPending === "compose"}
            className="flex items-center gap-2 px-4 py-2 text-xs font-bold bg-secondary/50 text-muted-foreground rounded-lg hover:text-foreground hover:bg-secondary transition-all border border-border/50 disabled:opacity-50"
          >
            <Wand2 size={14} />
            {bookActionPending === "compose" ? t("common.loading") : t("book.composeNext")}
          </button>
          {/* R66/1711：旧三格式导出下拉退役（R50/1645 号 ExportPreviewCard
              五格式预览面为统一导出入口；export-save 端点保留供 CLI/测试消费）。 */}
      </div>

      {/* Book Settings */}
      <div className="paper-sheet rounded-2xl border border-border/40 shadow-sm p-6">
        <h2 className="text-sm font-bold uppercase tracking-widest text-muted-foreground mb-4">{t("book.settings")}</h2>
        <div className="flex flex-wrap items-end gap-4">
          {/* R118/1811 号：书名改名面——编辑后随「保存设置」一并提交（改名
           * 成功自动触发一次地基修订 best-effort）；1812 号补书名候选入口联动。 */}
          <div className="flex flex-col gap-1">
            <label htmlFor="settings-title" className="text-[11px] font-bold uppercase tracking-widest text-muted-foreground">{t("book.settingsTitle")}</label>
            <div className="flex items-center gap-2">
              <input
                id="settings-title"
                type="text"
                value={settingsTitle ?? book.title}
                onChange={(e) => setSettingsTitle(e.target.value)}
                placeholder={book.title}
                className="px-3 py-2 text-sm rounded-lg border border-border/50 bg-secondary/30 outline-none focus:border-primary/50 w-48"
              />
              <TitleCandidatesPopover
                key={book.id}
                align="down"
                initialPremise={book.title}
                initialGenreId={book.genre}
                triggerLabel={t("titleCandidates.renameTrigger")}
                disabled={savingSettings}
                t={t}
                isZh={book.language !== "en"}
                onSelectTitle={(title) => setSettingsTitle(title)}
              />
            </div>
          </div>
          <div className="flex flex-col gap-1">
            <label htmlFor="settings-word-count" className="text-[11px] font-bold uppercase tracking-widest text-muted-foreground">{t("create.wordsPerChapter")}</label>
            <input
              id="settings-word-count"
              type="number"
              value={currentWordCount}
              onChange={(e) => {
                const v = Number(e.target.value);
                setSettingsWordCount(v);
                persistSettingsDraft({ wordCount: v });
              }}
              className="px-3 py-2 text-sm rounded-lg border border-border/50 bg-secondary/30 outline-none focus:border-primary/50 w-32"
            />
          </div>
          <div className="flex flex-col gap-1">
            <label htmlFor="settings-target-chapters" className="text-[11px] font-bold uppercase tracking-widest text-muted-foreground">{t("create.targetChapters")}</label>
            <input
              id="settings-target-chapters"
              type="number"
              value={currentTargetChapters}
              onChange={(e) => {
                const v = Number(e.target.value);
                setSettingsTargetChapters(v);
                persistSettingsDraft({ targetChapters: v });
              }}
              className="px-3 py-2 text-sm rounded-lg border border-border/50 bg-secondary/30 outline-none focus:border-primary/50 w-32"
            />
          </div>
          <div className="flex flex-col gap-1">
            <label htmlFor="settings-status" className="text-[11px] font-bold uppercase tracking-widest text-muted-foreground">{t("book.status")}</label>
            <select
              id="settings-status"
              value={currentStatus}
              onChange={(e) => {
                const v = e.target.value as BookStatus;
                setSettingsStatus(v);
                persistSettingsDraft({ status: v });
              }}
              className="px-3 py-2 text-sm rounded-lg border border-border/50 bg-secondary/30 outline-none focus:border-primary/50"
            >
              {/* 1028 号：core BookStatus 六值对齐（1008 备案——incubating 补齐） */}
              <option value="incubating">{t("book.statusIncubating")}</option>
              <option value="active">{t("book.statusActive")}</option>
              <option value="paused">{t("book.statusPaused")}</option>
              <option value="outlining">{t("book.statusOutlining")}</option>
              <option value="completed">{t("book.statusCompleted")}</option>
              <option value="dropped">{t("book.statusDropped")}</option>
            </select>
          </div>
          <button
            onClick={handleSaveSettings}
            disabled={savingSettings}
            className="flex items-center gap-2 px-4 py-2 text-sm font-bold bg-primary text-primary-foreground rounded-lg hover:scale-105 active:scale-95 transition-all disabled:opacity-50"
          >
            {savingSettings ? <div className="w-4 h-4 border-2 border-primary-foreground/20 border-t-primary-foreground rounded-full animate-spin" /> : <Save size={14} />}
            {savingSettings ? t("book.saving") : t("book.save")}
          </button>
        </div>
      </div>

      {/* Chapters Table */}
      <div className="paper-sheet rounded-2xl overflow-hidden border border-border/40 shadow-xl shadow-primary/5">
        <div className="overflow-x-auto">
          <table className="w-full text-sm border-collapse">
            <thead>
              <tr className="bg-muted/30 border-b border-border/50">
                <th className="text-left px-6 py-4 font-bold text-[11px] uppercase tracking-widest text-muted-foreground w-16">#</th>
                <th className="text-left px-6 py-4 font-bold text-[11px] uppercase tracking-widest text-muted-foreground">{t("book.manuscriptTitle")}</th>
                <th className="text-left px-6 py-4 font-bold text-[11px] uppercase tracking-widest text-muted-foreground w-28">{t("book.words")}</th>
                <th className="text-left px-6 py-4 font-bold text-[11px] uppercase tracking-widest text-muted-foreground w-36">{t("book.status")}</th>
                <th className="text-right px-6 py-4 font-bold text-[11px] uppercase tracking-widest text-muted-foreground">{t("book.curate")}</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-border/30">
              {chapters.map((ch, index) => {
                const staggerClass = `stagger-${Math.min(index + 1, 5)}`;
                return (
                // R121 批一/1830 号：根节点换 Fragment——审查发现处置面板以第二行
                // （colSpan 全宽）挂在本章行下。
                <>
                <tr
                  key={ch.number}
                  draggable
                  onDragStart={() => handleDragStart(ch.number)}
                  onDragOver={(e) => e.preventDefault()}
                  onDrop={() => handleDrop(ch.number)}
                  data-chapter-row={ch.number}
                  className={`group hover:bg-primary/[0.02] transition-colors fade-in ${staggerClass} ${restructuring ? "opacity-50 pointer-events-none" : ""}`}
                >
                  <td className="px-6 py-4 text-muted-foreground/60 font-mono text-xs">
                    <span
                      className="cursor-grab inline-flex items-center gap-1"
                      title={t("book.dragToReorder")}
                      data-testid={`chapter-drag-handle-${ch.number}`}
                    >
                      ⠿
                      {ch.number.toString().padStart(2, '0')}
                    </span>
                  </td>
                  <td className="px-6 py-4">
                    <button
                      onClick={() => nav.toChapter(bookId, ch.number)}
                      className="font-serif text-lg font-medium hover:text-primary transition-colors text-left"
                    >
                      {ch.title || t("chapter.label").replace("{n}", String(ch.number))}
                    </button>
                  </td>
                  <td className="px-6 py-4 text-muted-foreground font-medium tabular-nums text-xs">{(ch.wordCount ?? 0).toLocaleString()}</td>
                  <td className="px-6 py-4">
                    <div className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-[10px] font-bold uppercase tracking-tight ${STATUS_CONFIG[ch.status]?.color ?? "bg-muted text-muted-foreground"}`}>
                      {STATUS_CONFIG[ch.status]?.icon}
                      {translateChapterStatus(ch.status, t)}
                    </div>
                  </td>
                  <td className="px-6 py-4 text-right">
                    <div className="flex gap-1.5 justify-end opacity-0 group-hover:opacity-100 transition-opacity">
                      {/* R48b/1643 号：结构操作（上移/下移=键盘可达通道；拖拽
                          为增强通道）。合并到上一章=相邻合并事务。 */}
                      {ch.number > 1 && (
                        <>
                          <button
                            onClick={() => handleReorder(ch.number, ch.number - 1)}
                            disabled={restructuring}
                            className="p-2 rounded-lg bg-secondary/60 text-muted-foreground hover:text-foreground transition-all"
                            title={t("book.moveUp")}
                            data-testid={`chapter-move-up-${ch.number}`}
                          >
                            ↑
                          </button>
                          <button
                            onClick={() => handleMergeIntoPrevious(ch.number)}
                            disabled={restructuring}
                            className="p-2 rounded-lg bg-secondary/60 text-muted-foreground hover:text-foreground transition-all"
                            title={t("book.mergeIntoPrevious")}
                            data-testid={`chapter-merge-up-${ch.number}`}
                          >
                            ⇲
                          </button>
                        </>
                      )}
                      {ch.number < (chapters[chapters.length - 1]?.number ?? 0) && (
                        <button
                          onClick={() => handleReorder(ch.number, ch.number + 1)}
                          disabled={restructuring}
                          className="p-2 rounded-lg bg-secondary/60 text-muted-foreground hover:text-foreground transition-all"
                          title={t("book.moveDown")}
                          data-testid={`chapter-move-down-${ch.number}`}
                        >
                          ↓
                        </button>
                      )}
                      {ch.status === "ready-for-review" && (
                        <>
                          <button
                            onClick={async () => {
                              try { await postApi(`/books/${bookId}/chapters/${ch.number}/approve`); refetch(); }
                              catch (e) { notifyError("Approve failed")(e); }
                            }}
                            className="p-2 rounded-lg bg-emerald-500/10 text-emerald-600 hover:bg-emerald-500 hover:text-white transition-all shadow-sm"
                            title={t("book.approve")}
                          >
                            <Check size={14} />
                          </button>
                          <RejectChapterButton
                            chapterNumber={ch.number}
                            onReject={async () => {
                              try { await postApi(`/books/${bookId}/chapters/${ch.number}/reject`); refetch(); }
                              catch (e) { notifyError("Reject failed")(e); }
                            }}
                            t={t}
                          />
                        </>
                      )}
                      <button
                        onClick={(e) => handleAudit(ch.number, e)}
                        disabled={auditingChapters.includes(ch.number)}
                        className="p-2 rounded-lg bg-secondary text-muted-foreground hover:text-primary hover:bg-primary/10 transition-all shadow-sm disabled:opacity-50"
                        title={t("book.audit")}
                      >
                        {auditingChapters.includes(ch.number)
                          ? <div className="w-3.5 h-3.5 border-2 border-muted-foreground/20 border-t-muted-foreground rounded-full animate-spin" />
                          : <ShieldCheck size={14} />}
                      </button>
                      <button
                        onClick={() => handleRewrite(ch.number)}
                        disabled={rewritingChapters.includes(ch.number)}
                        className="p-2 rounded-lg bg-secondary text-muted-foreground hover:text-primary hover:bg-primary/10 transition-all shadow-sm disabled:opacity-50"
                        title={t("book.rewrite")}
                      >
                        {rewritingChapters.includes(ch.number)
                          ? <div className="w-3.5 h-3.5 border-2 border-muted-foreground/20 border-t-muted-foreground rounded-full animate-spin" />
                          : <RotateCcw size={14} />}
                      </button>
                      <button
                        onClick={() => handleSync(ch.number)}
                        disabled={syncingChapters.includes(ch.number) || ch.number !== latestPersistedChapter}
                        className="p-2 rounded-lg bg-secondary text-muted-foreground hover:text-primary hover:bg-primary/10 transition-all shadow-sm disabled:opacity-50"
                        title={data?.book.language === "en" ? "Sync truth/state from edited chapter" : "根据已编辑章节同步 truth/state"}
                      >
                        {syncingChapters.includes(ch.number)
                          ? <div className="w-3.5 h-3.5 border-2 border-muted-foreground/20 border-t-muted-foreground rounded-full animate-spin" />
                          : <RefreshCw size={14} />}
                      </button>
                      {ch.status === "state-degraded" && (
                        <button
                          onClick={() => handleRepairState(ch.number)}
                          disabled={bookActionPending === `repair-state-${ch.number}`}
                          className="p-2 rounded-lg bg-amber-500/10 text-amber-600 hover:bg-amber-500 hover:text-white transition-all shadow-sm disabled:opacity-50"
                          title={t("book.repairState")}
                        >
                          {bookActionPending === `repair-state-${ch.number}`
                            ? <div className="w-3.5 h-3.5 border-2 border-amber-600/20 border-t-amber-600 rounded-full animate-spin" />
                            : <Settings2 size={14} />}
                        </button>
                      )}
                      <select
                        disabled={revisingChapters.includes(ch.number)}
                        value=""
                        onChange={(e) => {
                          const mode = e.target.value as ReviseMode;
                          if (mode) handleRevise(ch.number, mode);
                        }}
                        className="px-2 py-1.5 text-[11px] font-bold rounded-lg bg-secondary text-muted-foreground border border-border/50 outline-none hover:text-primary hover:bg-primary/10 transition-all disabled:opacity-50 cursor-pointer"
                        title={t("book.curate")}
                        aria-label={t("book.curate")}
                      >
                        <option value="" disabled>{revisingChapters.includes(ch.number) ? t("common.loading") : t("book.curate")}</option>
                        <option value="spot-fix">{t("book.spotFix")}</option>
                        <option value="polish">{t("book.polish")}</option>
                        <option value="rewrite">{t("book.rewrite")}</option>
                        <option value="rework">{t("book.rework")}</option>
                        <option value="anti-detect">{t("book.antiDetect")}</option>
                      </select>
                    </div>
                  </td>
                </tr>
                {(auditFindings[ch.number]?.length ?? 0) > 0 && (
                  <tr>
                    <td colSpan={5} className="px-6 pb-3">
                      {/* R121 批一/1830 号：审查发现处置面板（每条四种处置+理由；
                          账本折叠列表含「待确认」stale 徽标与撤销）。 */}
                      <ReviewFindingsPanel
                        bookId={bookId}
                        chapter={ch.number}
                        findings={auditFindings[ch.number] ?? []}
                      />
                    </td>
                  </tr>
                )}
                </>
                );
              })}
            </tbody>
          </table>
        </div>

        {chapters.length === 0 && (
          <div className="flex flex-col items-center justify-center py-20 text-center">
            <div className="w-12 h-12 rounded-full bg-muted/20 flex items-center justify-center mb-4">
               <FileText size={20} className="text-muted-foreground/40" />
            </div>
            <p className="text-sm italic font-serif text-muted-foreground">
              {t("book.noChapters")}
            </p>
          </div>
        )}
      </div>

      {/* R60 第二批/1683 号：章级回收站（驳回/删除的章节内容——整批或单条找回，
          服务端找回时已登记进章节目录；onRestored=refetch 章节列表）。 */}
      <ChapterTrashPanel bookId={bookId} onRestored={refetch} />

      {/* R67 展示层/1714 号：版本保留报告（book 级 stats 报告——三参数显式、
          只读预演不删除；章级时间轴/预览/恢复在 ChapterWorkspacePanel）。 */}
      <VersionRetentionPanel bookId={bookId} />

      {/* R84 批一/1745 号：AI 参与度报告（估算；默认折叠按需拉取，不增首开请求）。 */}
      <AiProvenancePanel bookId={bookId} t={t} />

      <ConfirmDialog
        open={confirmDeleteOpen}
        title={t("book.deleteBook")}
        message={t("book.confirmDelete")}
        confirmLabel={t("common.delete")}
        cancelLabel={t("common.cancel")}
        variant="danger"
        onConfirm={handleDeleteBook}
        onCancel={() => setConfirmDeleteOpen(false)}
      />

      {/* 1651 号：人工反馈输入弹层（壳内 prompt 哑——rewrite/revise/sync/
          foundation/plan/compose 六面共用）。 */}
      <PromptDialog
        open={pendingBrief !== null}
        title={pendingBrief?.title ?? ""}
        message={pendingBrief?.message}
        confirmLabel={t("common.confirm")}
        cancelLabel={t("common.cancel")}
        multiline
        onCancel={() => pendingBrief?.onCancel()}
        onConfirm={(value) => pendingBrief?.onSubmit(value)}
      />
    </div>
  );
}
