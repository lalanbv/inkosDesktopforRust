import { useEffect, useRef, useState } from "react";
import { findQueryMatch, queryTokens } from "@actalk/inkos-core/retrieval/global-search";
import { shouldOfferDraft, editorBaselineHash } from "@actalk/inkos-core/state/editor-draft";
import { diffChapterText, diffSummary } from "@actalk/inkos-core/utils/text-diff";
import {
  loadEditorDraft,
  saveEditorDraft,
  deleteEditorDraft,
  registerDraftFlusher,
} from "../lib/editor-draft-store";
import { saveLastPosition } from "../lib/last-position";
import { takeChapterFocus } from "../lib/chapter-focus";
import { fetchJson, postApi, useApi } from "../hooks/use-api";
import type { Theme } from "../hooks/use-theme";
import type { StringKey, TFunction } from "../hooks/use-i18n";

// R104 批一/1805 号：影响原因码 → i18n 键（StringKey 静态索引；未知码回退 fact）。
const IMPACT_REASON_KEYS: Record<string, StringKey> = {
  fact: "impact.reasonFact",
  hook: "impact.reasonHook",
  "info-gap": "impact.reasonInfoGap",
  summary: "impact.reasonSummary",
  "search-hit": "impact.reasonSearchHit",
};

// R104 批三/1808 号：过期派生物 kind → i18n 键（与原因码同命名空间；
// roster 是名册独有类，复用 reason 家族词条 + 新增 kindRoster）。
const IMPACT_KIND_KEYS: Record<string, StringKey> = {
  fact: "impact.reasonFact",
  hook: "impact.reasonHook",
  summary: "impact.reasonSummary",
  "info-gap": "impact.reasonInfoGap",
  roster: "impact.kindRoster",
};
import { useColors } from "../hooks/use-colors";
import { Skeleton } from "../components/ui/skeleton";
import { EntityHighlightOverlay, EDITOR_TYPOGRAPHY_CLASS } from "../components/EntityHighlightOverlay";
import { AnnotationPanel, selectionAnchor } from "../components/AnnotationPanel";
import { SkeletonParagraphs } from "../components/skeletons";
import { usePreferencesStore } from "../store/preferences";
import { usePanelWidth } from "../hooks/use-panel-width";
import { ChapterWorkspacePanel } from "../components/ChapterWorkspacePanel";
import { ReadingSettingsPanel } from "../components/ReadingSettingsPanel";
import {
  buildReadingSurfaceStyle,
  type ReadingSurfaceStyle,
  type ReadingTheme,
} from "../lib/reading-settings";
import {
  ChevronLeft,
  ChevronRight,
  Check,
  X,
  Columns2,
  List,
  RotateCcw,
  BookOpen,
  Hash,
  Type,
  Clock,
  Pencil,
  Save,
  Eye,
  Printer,
  SlidersHorizontal,
  MessageSquarePlus,
} from "lucide-react";
import { OutdraftPreview } from "../components/OutdraftPreview";
import { chapterToOutdraftHtml } from "../lib/paragraph-html";
import { FOOTNOTE_CSS } from "@actalk/inkos-core/state/footnotes";

interface ChapterData {
  readonly chapterNumber: number;
  readonly filename: string;
  readonly content: string;
}

interface BookData {
  readonly book: {
    readonly title: string;
  };
}

interface Nav {
  toBook: (id: string) => void;
  toDashboard: () => void;
}

export function ChapterReader({ bookId, chapterNumber, nav, theme, t }: {
  bookId: string;
  chapterNumber: number;
  nav: Nav;
  theme: Theme;
  t: TFunction;
}) {
  const c = useColors(theme);
  // P4-1 打字机模式：专注开启时正文段落降透明，点击段落聚焦
  const focusMode = usePreferencesStore((state) => state.focusMode);
  // R72 批二（1718 号）：阅读视图排版设置（默认派生自共享排版令牌，localStorage 持久化）
  const readingSettings = usePreferencesStore((state) => state.readingSettings);
  const readingSurfaceStyle = buildReadingSurfaceStyle(readingSettings);
  const [settingsOpen, setSettingsOpen] = useState(false);
  // R96 批一/1740 号：出稿预览开关（Paged.js 分页；懒挂载——开启才加载引擎）。
  const [outdraftOpen, setOutdraftOpen] = useState(false);
  const [activeParagraph, setActiveParagraph] = useState<number | null>(null);
  // 读写对照分屏（UI 优化方案目标布局「可分屏 ≤2 组」）：右侧只读对照章，
  // 宽度拖拽钳制 260~720 + 记忆（P3-2 use-panel-width 参数化复用，贴右缘）。
  const [splitOpen, setSplitOpen] = useState(false);
  const [splitChapter, setSplitChapter] = useState<number | null>(
    chapterNumber > 1 ? chapterNumber - 1 : null,
  );
  const split = usePanelWidth({
    min: 260,
    max: 720,
    defaultWidth: 420,
    storageKey: "inkos:studio:reader-split-width",
    side: "right",
  });
  const { data, loading, error, refetch } = useApi<ChapterData>(
    `/books/${bookId}/chapters/${chapterNumber}`,
  );
  // 198 号：面包屑显示书名（此前暴露 bookId，与顶栏不一致）；加载前回退 id。
  const { data: bookData } = useApi<BookData>(`/books/${bookId}`);
  const [editing, setEditing] = useState(false);
  // R52/1656 号：实体高亮 overlay——Codex 卡拉取（编辑态一次）+ 全局开关
  // （localStorage 默认开；书级覆盖挂观察）。
  const [entityCards, setEntityCards] = useState<ReadonlyArray<{
    name: string; aliases?: ReadonlyArray<string>; kind?: string; summary?: string; facts?: ReadonlyArray<string>;
  }> | null>(null);
  const [entityHighlightOn] = useState(
    () => (globalThis.localStorage?.getItem("inkos.entityHighlight") ?? "on") === "on",
  );
  const [editContent, setEditContent] = useState("");
  const [saving, setSaving] = useState(false);
  const [splitting, setSplitting] = useState(false);
  // R104 批一/1805 号：保存前影响预览确认（差集非空=高影响、或精确档过期
  // 派生物非空时弹卡；纯润色且无过期派生物直接保存不出噪声）。响应形态守卫
  // （1802/1803 定律）：任意响应形态派生零条目，mock 兜底 {} 不再咬穿渲染面。
  interface ImpactPreviewResult {
    readonly highImpact: boolean;
    readonly entityDelta?: { readonly added?: ReadonlyArray<string>; readonly removed?: ReadonlyArray<string> };
    readonly entries?: ReadonlyArray<{
      readonly chapter: number;
      readonly reasons?: ReadonlyArray<{ readonly code?: string; readonly evidence?: string }>;
    }>;
    // R104 批三/1808 号：精确档过期派生物（来源章=被改章且指纹失配）。
    readonly staleDerivatives?: ReadonlyArray<{
      readonly kind?: string;
      readonly identity?: string;
      readonly sourceChapter?: number;
    }>;
  }
  const [impactPreview, setImpactPreview] = useState<ImpactPreviewResult | null>(null);
  const [impactChecking, setImpactChecking] = useState(false);
  // 1651 号：壳内 alert 静默——拆分/保存提示改页内可见文本。
  const [readerNotice, setReaderNotice] = useState("");
  const [workspaceRevision, setWorkspaceRevision] = useState(0);
  // R48b/1643 号：编辑态光标拆分（R48a split 事务消费面）——光标 UTF-16
  // 偏移 = textarea.selectionStart（splitUtf16 契约同语义）。
  const editAreaRef = useRef<HTMLTextAreaElement | null>(null);

  // ── R103 批一/1799 号：正文批注（编辑态划选建批注 + 侧栏）──────────
  // 划选锚点 = selectionAnchor（引文 + 前后文各 200 码点 + UTF-16 位置）；
  // 侧栏读取面对盘上正文派生锚定位四级与 stale。定位 = 编辑器设置选区滚动。
  const [annotationSelection, setAnnotationSelection] = useState<
    { quote: string; prefix: string; suffix: string; start: number; end: number } | null
  >(null);

  const handleAddAnnotation = () => {
    const area = editAreaRef.current;
    if (!area) return;
    const anchor = selectionAnchor(editContent, area.selectionStart, area.selectionEnd);
    if (!anchor) {
      setReaderNotice(t("annotations.selectFirst"));
      return;
    }
    setAnnotationSelection(anchor);
  };

  const handleLocateAnnotation = (start: number, end: number) => {
    const area = editAreaRef.current;
    if (!area) return;
    area.focus();
    area.setSelectionRange(start, end);
    area.scrollIntoView({ behavior: "smooth", block: "center" });
  };
  useEffect(() => {
    if (!editing || entityCards !== null || !bookId) return;
    void fetchJson<{ cards: ReadonlyArray<{ name: string; aliases?: string[]; kind?: string; summary?: string; facts?: string[] }> }>(
      `/books/${encodeURIComponent(bookId)}/codex`,
    )
      .then((payload) => setEntityCards(payload.cards ?? []))
      .catch(() => setEntityCards([]));
  }, [editing, entityCards, bookId]);

  const handleSplitAtCursor = async () => {
    const offset = editAreaRef.current?.selectionStart ?? -1;
    if (offset <= 0 || offset >= editContent.length) {
      // 1651 号：壳内 alert 静默——边界提示改页内文本。
      setReaderNotice(t("reader.splitAtCursorBoundary"));
      return;
    }
    setSplitting(true);
    try {
      // 1646 号审查修复：拆分事务读盘上版本——编辑未保存即拆=拆旧稿+编辑
      // 丢失（所见非所得）。先落盘当前编辑内容再拆，保证拆分对象=所见。
      await fetchJson(`/books/${bookId}/chapters/${chapterNumber}`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ content: editContent }),
      });
      await postApi(`/books/${bookId}/chapters/${chapterNumber}/split`, { offset });
      setEditing(false);
      nav.toBook(bookId);
    } catch (e) {
      setReaderNotice(e instanceof Error ? e.message : "Split failed");
    } finally {
      setSplitting(false);
    }
  };

  // R47/1640 号：⌘P 正文命中一次性焦点——数据到位后定位首个命中段落，
  // scrollIntoView 居中 + 闪烁高亮（takeChapterFocus 取走即清，防重放）。
  const [focusQuery, setFocusQuery] = useState<string | null>(null);
  const [focusParagraph, setFocusParagraph] = useState<number | null>(null);
  const focusTimersRef = useRef<number[]>([]);
  useEffect(() => {
    const pending = takeChapterFocus(bookId, chapterNumber);
    if (pending) setFocusQuery(pending);
  }, [bookId, chapterNumber]);
  useEffect(() => {
    if (!data || !focusQuery || editing) return;
    const lines = data.content.split("\n");
    const titleLine = lines.find((l) => l.startsWith("# "));
    const body = lines.filter((l) => l !== titleLine).join("\n").trim();
    const paragraphsForFocus = body.split(/\n\n+/).filter(Boolean);
    const tokens = queryTokens(focusQuery);
    const hitIndex = paragraphsForFocus.findIndex(
      (para) => findQueryMatch(para, tokens) !== null,
    );
    if (hitIndex < 0) return;
    setFocusParagraph(hitIndex);
    const frame = window.requestAnimationFrame(() => {
      document
        .querySelector('[data-search-hit="true"]')
        ?.scrollIntoView({ behavior: "smooth", block: "center" });
    });
    const clearTimer = window.setTimeout(() => setFocusParagraph(null), 2600);
    focusTimersRef.current.push(frame, clearTimer);
    return () => {
      for (const timer of focusTimersRef.current) {
        window.cancelAnimationFrame(timer);
        window.clearTimeout(timer);
      }
      focusTimersRef.current = [];
    };
  }, [data, focusQuery, editing]);

  // ── R91/1729 号：编辑会话耐久性 ──────────────────────────────
  // 编辑态切片（基线内容/基线指纹/脏标志）+ 节流 2 秒草稿落 IndexedDB +
  // 恢复横幅 + 409 基线冲突处理 + 取消丢弃页内确认。所有离开路径（切章/
  // 切路由/刷新/崩溃）均有草稿兜底，唯一丢失路径 = 显式确认丢弃。
  const editBaseContentRef = useRef("");
  const editBaseHashRef = useRef("");
  const [editorDirty, setEditorDirty] = useState(false);
  const [baselineConflict, setBaselineConflict] = useState<{
    readonly serverContent: string;
  } | null>(null);
  const [discardConfirming, setDiscardConfirming] = useState(false);
  const [draftOffer, setDraftOffer] = useState<{
    readonly draftContent: string;
    readonly stale: boolean;
  } | null>(null);
  const [externalModified, setExternalModified] = useState(false);
  const [conflictDiffVisible, setConflictDiffVisible] = useState(false);
  const draftSaveTimerRef = useRef<number | null>(null);
  // R91/1729 号：编辑内容最新值 ref（退出 flush 的注册闭包要读到非过期值）。
  const editContentRef = useRef("");
  // 章切换：flush 未落盘草稿后再重置（切章守卫——2s 节流可能还有未写盘内容）。
  useEffect(() => {
    return () => {
      if (draftSaveTimerRef.current !== null) {
        window.clearTimeout(draftSaveTimerRef.current);
        draftSaveTimerRef.current = null;
        if (editBaseHashRef.current && editContentRef.current) {
          writeDraftNow(editContentRef.current);
        }
      }
    };
  }, [bookId, chapterNumber]);

  // R91/1730 号：beforeunload 脏守卫——浏览器刷新/关标签时原生确认。
  useEffect(() => {
    if (!editorDirty) return;
    const handler = (e: BeforeUnloadEvent) => {
      e.preventDefault();
      e.returnValue = "";
    };
    window.addEventListener("beforeunload", handler);
    return () => window.removeEventListener("beforeunload", handler);
  }, [editorDirty]);

  // R91/1730 号：外部修改主动检测——编辑态每 15 秒 refetch 一次并与基线
  // 指纹比对，盘面被人改动即提前提示（无需等到保存 409 才发现）。
  useEffect(() => {
    if (!editing || !bookId) return;
    const interval = window.setInterval(() => {
      void fetchJson(`/books/${bookId}/chapters/${chapterNumber}`)
        .then((payload: unknown) => {const p = payload as { content: string };
          const diskHash = editorBaselineHash(p.content);
          if (diskHash !== editBaseHashRef.current) {
            setExternalModified(true);
          } else {
            setExternalModified(false);
          }
        })
        .catch(() => {});
    }, 15_000);
    return () => window.clearInterval(interval);
  }, [editing, bookId, chapterNumber]);

  // 打开章（非编辑态）时查草稿：shouldOfferDraft 三态判定 → 恢复横幅。
  useEffect(() => {
    if (editing || !data || !bookId) return;
    let cancelled = false;
    void loadEditorDraft(bookId, chapterNumber).then((draft) => {
      if (cancelled || !draft) return;
      const currentHash = editorBaselineHash(data.content);
      const decision = shouldOfferDraft(currentHash, draft.baseHash, editorBaselineHash(draft.draftContent));
      if (decision === "none") {
        void deleteEditorDraft(bookId, chapterNumber);
        return;
      }
      setDraftOffer({ draftContent: draft.draftContent, stale: decision === "offer-stale" });
    }).catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [editing, data, bookId, chapterNumber]);

  const writeDraftNow = (content: string) => {
    void saveEditorDraft({
      bookId,
      chapterNumber,
      baseHash: editBaseHashRef.current,
      draftContent: content,
      savedAt: Date.now(),
    }).catch(() => {});
  };

  const scheduleDraftSave = (content: string) => {
    if (draftSaveTimerRef.current !== null) {
      window.clearTimeout(draftSaveTimerRef.current);
    }
    draftSaveTimerRef.current = window.setTimeout(() => {
      draftSaveTimerRef.current = null;
      writeDraftNow(content);
    }, 2000);
  };

  // 卸载/切章：未落盘的节流草稿立即 flush（2 秒节流下最多丢打字间隙）。
  useEffect(() => {
    return () => {
      if (draftSaveTimerRef.current !== null) {
        window.clearTimeout(draftSaveTimerRef.current);
        draftSaveTimerRef.current = null;
        if (editBaseHashRef.current && editContent) {
          writeDraftNow(editContent);
        }
      }
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const clearDraft = () => {
    void deleteEditorDraft(bookId, chapterNumber).catch(() => {});
    if (draftSaveTimerRef.current !== null) {
      window.clearTimeout(draftSaveTimerRef.current);
      draftSaveTimerRef.current = null;
    }
  };

  const handleStartEdit = () => {
    if (!data) return;
    setEditContent(data.content);
    editContentRef.current = data.content;
    editBaseContentRef.current = data.content;
    editBaseHashRef.current = editorBaselineHash(data.content);
    setEditorDirty(false);
    setBaselineConflict(null);
    setEditing(true);
  };

  const handleEditChange = (next: string) => {
    setEditContent(next);
    editContentRef.current = next;
    setEditorDirty(true);
    scheduleDraftSave(next);
  };

  const handleCancelEdit = () => {
    if (editorDirty && !discardConfirming) {
      // 页内确认（1651 号：壳内 confirm/alert 静默）。
      setDiscardConfirming(true);
      return;
    }
    setDiscardConfirming(false);
    setEditorDirty(false);
    setBaselineConflict(null);
    clearDraft();
    setEditing(false);
    setEditContent("");
    editContentRef.current = "";
  };



  // R91/1729 号：编辑态挂载即时 flush 注册——壳退出（r91://flush-drafts）
  // 时 App 调 flushAllEditorDrafts → 本回调取消节流计时器并立即写盘。
  useEffect(() => {
    if (!editing) return;
    const flush = async () => {
      if (draftSaveTimerRef.current !== null) {
        window.clearTimeout(draftSaveTimerRef.current);
        draftSaveTimerRef.current = null;
      }
      if (editBaseHashRef.current && editContentRef.current) {
        await saveEditorDraft({
          bookId,
          chapterNumber,
          baseHash: editBaseHashRef.current,
          draftContent: editContentRef.current,
          savedAt: Date.now(),
        }).catch(() => {});
      }
    };
    const unregister = registerDraftFlusher(flush);
    return unregister;
  }, [editing, bookId, chapterNumber]);

  // R104 批一/1805 号：保存按钮 → 先影响预览（差集非空=高影响弹卡）→
  // 确认后照旧 PUT。纯润色（预览失败/零条目）直接保存不出噪声。
  const requestSave = async () => {
    setImpactChecking(true);
    try {
      const res = await fetchJson<unknown>(`/books/${bookId}/chapters/${chapterNumber}/impact-preview`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ content: editContent }),
      });
      const candidate = (res as { result?: unknown } | null)?.result;
      if (candidate && typeof candidate === "object") {
        const result = candidate as ImpactPreviewResult;
        // R104 批三/1808 号：高影响（差集非空）或有过期派生物（纯润色一字
        // 之变同样使指纹失配）都弹卡确认。
        const staleCount = Array.isArray(result.staleDerivatives) ? result.staleDerivatives.length : 0;
        if (result.highImpact === true || staleCount > 0) {
          setImpactPreview(result);
          return;
        }
      }
    } catch {
      // 预览失败不阻断保存（best-effort）。
    } finally {
      setImpactChecking(false);
    }
    await performSave();
  };

  const performSave = async () => {
    setImpactPreview(null);
    setSaving(true);
    try {
      await fetchJson(`/books/${bookId}/chapters/${chapterNumber}`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ content: editContent, baseHash: editBaseHashRef.current }),
      });
      setEditing(false);
      setEditorDirty(false);
      setBaselineConflict(null);
      clearDraft();
      editContentRef.current = "";
      refetch();
      setWorkspaceRevision((revision) => revision + 1);
    } catch (e) {
      const code = (e as { code?: string } | null)?.code;
      const serverContent = (e as { currentContent?: string } | null)?.currentContent;
      if (code === "CHAPTER_BASELINE_CONFLICT" && typeof serverContent === "string") {
        setBaselineConflict({ serverContent });
      } else {
        setReaderNotice(e instanceof Error ? e.message : "Save failed");
      }
    } finally {
      setSaving(false);
    }
  };

  // R91 批二/1730 号：打开章时持久化最后编辑位置（Dashboard 恢复链接读）。
  useEffect(() => {
    saveLastPosition(bookId, chapterNumber);
  }, [bookId, chapterNumber]);

  if (loading && !data) return (
    <div data-loading="skeleton" className="space-y-10 py-4">
      <div className="space-y-3">
        <Skeleton className="h-9 w-2/5" />
        <Skeleton className="h-4 w-24" />
      </div>
      <SkeletonParagraphs count={4} />
    </div>
  );

  if (error) return <div className="text-destructive p-8 bg-destructive/5 rounded-xl border border-destructive/20">Error: {error}</div>;
  if (!data) return null;

  // Split markdown content into title and body
  const lines = data.content.split("\n");
  const titleLine = lines.find((l) => l.startsWith("# "));
  const title = titleLine?.replace(/^#\s*/, "") ?? `Chapter ${chapterNumber}`;
  const body = lines
    .filter((l) => l !== titleLine)
    .join("\n")
    .trim();
  // R96 批一/1740 号：出稿预览输入（R96 批三/1743 切 chapterToOutdraftHtml——
  // 单章同样支持脚注引用/文末区块）。
  const chapterTitle = title;
  const paragraphHtml = chapterToOutdraftHtml(body);

  const paragraphs = body.split(/\n\n+/).filter(Boolean);

  return (
    <div className="w-full space-y-10 fade-in">
      {/* Navigation & Actions */}
      <div className="flex flex-col md:flex-row md:items-center justify-between gap-6">
        <nav className="flex items-center gap-2 text-[13px] font-medium text-muted-foreground">
          <button
            onClick={nav.toDashboard}
            className="hover:text-primary transition-colors flex items-center gap-1"
          >
            {t("bread.books")}
          </button>
          <span className="text-border">/</span>
          <button
            onClick={() => nav.toBook(bookId)}
            className="hover:text-primary transition-colors truncate max-w-[120px]"
          >
            {bookData?.book.title ?? bookId}
          </button>
          <span className="text-border">/</span>
          <span className="text-foreground flex items-center gap-1">
            <Hash size={12} />
            {chapterNumber}
          </span>
        </nav>

        {/* R66：打印双入口的浏览器侧入口（壳内另有文件菜单「打印…」→ wry
            print()，macOS）——window.print 走 @media print 纯阅读版式（print.css）。
            R72 批二：阅读设置浮层挂于同一工具条，工具条与浮层均 print:hidden。 */}
        <div className="relative flex flex-wrap gap-2 print:hidden">
          <button
            type="button"
            onClick={() => setSettingsOpen((v) => !v)}
            aria-expanded={settingsOpen}
            data-testid="reader-settings-toggle"
            className={`flex items-center gap-2 px-4 py-2 text-xs font-bold rounded-xl transition-all border border-border/50 ${
              settingsOpen
                ? "bg-primary/10 text-primary"
                : "bg-secondary text-muted-foreground hover:text-foreground hover:bg-secondary/80"
            }`}
          >
            <SlidersHorizontal size={14} />
            {t("reader.settings")}
          </button>
          {settingsOpen ? (
            <ReadingSettingsPanel t={t} onClose={() => setSettingsOpen(false)} />
          ) : null}
          {outdraftOpen ? (
            <div className="basis-full">
              <OutdraftPreview
                chapterTitle={chapterTitle}
                html={paragraphHtml}
                extraCss={FOOTNOTE_CSS}
                t={t}
              />
            </div>
          ) : null}
          {/* R96 批一/1740 号：出稿预览（Paged.js 分页页盒；页码/页眉打印形态）。 */}
          <button
            onClick={() => setOutdraftOpen((open) => !open)}
            data-testid="reader-outdraft"
            className="flex items-center gap-2 px-4 py-2 text-xs font-bold bg-secondary text-muted-foreground rounded-xl hover:text-foreground hover:bg-secondary/80 transition-all border border-border/50"
          >
            <BookOpen size={14} />
            {outdraftOpen ? t("reader.outdraftClose") : t("reader.outdraft")}
          </button>
          <button
            onClick={() => window.print()}
            data-testid="reader-print"
            className="flex items-center gap-2 px-4 py-2 text-xs font-bold bg-secondary text-muted-foreground rounded-xl hover:text-foreground hover:bg-secondary/80 transition-all border border-border/50"
          >
            <Printer size={14} />
            {t("reader.print")}
          </button>
          <button
            onClick={() => nav.toBook(bookId)}
            className="flex items-center gap-2 px-4 py-2 text-xs font-bold bg-secondary text-muted-foreground rounded-xl hover:text-foreground hover:bg-secondary/80 transition-all border border-border/50"
          >
            <List size={14} />
            {t("reader.backToList")}
          </button>

          {/* 1651 号：页内提示条（壳内 alert 静默）。 */}
          {readerNotice ? (
            <span role="status" data-testid="reader-notice" className="text-xs text-destructive self-center">{readerNotice}</span>
          ) : null}

          {/* Edit / Preview toggle */}
          {editing ? (
            <>
              <button
                onClick={() => void handleSplitAtCursor()}
                disabled={splitting}
                className="flex items-center gap-2 px-4 py-2 text-xs font-bold bg-secondary text-muted-foreground rounded-xl hover:text-foreground transition-all border border-border/50 disabled:opacity-50"
                title={t("reader.splitAtCursor")}
                data-testid="reader-split-at-cursor"
              >
                {t("reader.splitAtCursor")}
              </button>
              <button
                onClick={handleAddAnnotation}
                data-testid="reader-add-annotation"
                className="flex items-center gap-2 px-4 py-2 text-xs font-bold bg-secondary text-muted-foreground rounded-xl hover:text-foreground transition-all border border-border/50"
                title={t("annotations.add")}
              >
                <MessageSquarePlus size={14} />
                {t("annotations.add")}
              </button>
              <button
                onClick={requestSave}
                disabled={saving || impactChecking}
                className="flex items-center gap-2 px-4 py-2 text-xs font-bold bg-primary text-primary-foreground rounded-xl hover:scale-105 active:scale-95 transition-all shadow-sm disabled:opacity-50"
              >
                {saving ? <div className="w-3.5 h-3.5 border-2 border-primary-foreground/20 border-t-primary-foreground rounded-full animate-spin" /> : <Save size={14} />}
                {saving ? t("book.saving") : t("book.save")}
              </button>
              <button
                onClick={handleCancelEdit}
                className="flex items-center gap-2 px-4 py-2 text-xs font-bold bg-secondary text-muted-foreground rounded-xl hover:text-foreground transition-all border border-border/50"
              >
                <Eye size={14} />
                {t("reader.preview")}
              </button>
            </>
          ) : (
            <button
              onClick={handleStartEdit}
              className="flex items-center gap-2 px-4 py-2 text-xs font-bold bg-secondary text-muted-foreground rounded-xl hover:text-primary hover:bg-primary/10 transition-all border border-border/50"
            >
              <Pencil size={14} />
              {t("reader.edit")}
            </button>
          )}

          {/* 读写对照分屏开关（UI 优化方案目标布局：可分屏 ≤2 组） */}
          <button
            onClick={() => setSplitOpen((v) => !v)}
            data-testid="reader-split-toggle"
            className={`flex items-center gap-2 px-4 py-2 text-xs font-bold rounded-xl transition-all border border-border/50 ${
              splitOpen
                ? "bg-primary/10 text-primary"
                : "bg-secondary text-muted-foreground hover:text-primary hover:bg-primary/10"
            }`}
          >
            <Columns2 size={14} />
            {splitOpen ? t("reader.splitClose") : t("reader.split")}
          </button>
        </div>
      </div>

      <ChapterWorkspacePanel
        key={`${chapterNumber}-${workspaceRevision}`}
        bookId={bookId}
        chapterNumber={chapterNumber}
        t={t}
        onChapterChanged={refetch}
        onChapterDeleted={() => nav.toBook(bookId)}
      />

      {/* Manuscript Sheet */}
      {/* 分屏组：左=主稿（读/写），右=只读对照章（拖宽/换章/关闭） */}
      <div className={splitOpen ? "flex items-stretch gap-0" : undefined}>
        <div className={splitOpen ? "flex-1 min-w-0" : undefined}>
      <div
        data-testid="reader-paper"
        data-reader-theme={readingSettings.theme}
        style={readingSurfaceStyle}
        className="paper-sheet reader-paper rounded-2xl p-8 md:p-16 lg:p-24 shadow-2xl shadow-primary/5 min-h-[80vh] relative overflow-hidden"
      >
        {/* Physical Paper Details */}
        <div className="absolute top-0 left-8 w-px h-full bg-primary/5 hidden md:block" />
        <div className="absolute top-0 right-8 w-px h-full bg-primary/5 hidden md:block" />

        <header className="mb-16 text-center">
          <div className="flex items-center justify-center gap-2 text-muted-foreground/30 mb-8 select-none">
            <div className="h-px w-12 bg-border/40" />
            <BookOpen size={20} />
            <div className="h-px w-12 bg-border/40" />
          </div>
          <h1
            style={{ color: "var(--reader-fg, var(--foreground))" }}
            className="text-4xl md:text-5xl font-serif font-medium italic tracking-tight leading-tight"
          >
            {title}
          </h1>
          <div
            style={{ color: "var(--reader-muted, var(--muted-foreground))" }}
            className="mt-8 flex items-center justify-center gap-4 text-[10px] font-bold uppercase tracking-[0.2em] opacity-80"
          >
            <span>{t("reader.manuscriptPage")}</span>
            <span className="text-border">·</span>
            <span>{chapterNumber.toString().padStart(2, '0')}</span>
          </div>
        </header>

        {editing ? (
          <div className="relative space-y-3" data-editor-overlay-host="true">
            {draftOffer && (
              <div
                data-testid="draft-restore-banner"
                className={`rounded-lg border px-4 py-3 text-xs space-y-2 ${draftOffer.stale ? "border-amber-500/40 bg-amber-500/5" : "border-primary/30 bg-primary/5"}`}
              >
                <p className={draftOffer.stale ? "text-amber-600 dark:text-amber-400" : "text-foreground"}>
                  {draftOffer.stale
                    ? t("reader.draftStale")
                    : t("reader.draftFound")}
                </p>
                <div className="flex gap-2">
                  <button
                    type="button"
                    data-testid="draft-restore-accept"
                    onClick={() => {
                      handleEditChange(draftOffer.draftContent);
                      setDraftOffer(null);
                    }}
                    className="px-3 py-1.5 rounded-md bg-primary/10 text-primary text-xs font-medium cursor-pointer"
                  >
                    {t("reader.draftRestore")}
                  </button>
                  <button
                    type="button"
                    data-testid="draft-restore-discard"
                    onClick={() => {
                      clearDraft();
                      setDraftOffer(null);
                    }}
                    className="px-3 py-1.5 rounded-md border border-border text-muted-foreground text-xs cursor-pointer"
                  >
                    {t("reader.draftDiscard")}
                  </button>
                </div>
              </div>
            )}
            {impactPreview && (
              <div
                data-testid="impact-preview-card"
                className="rounded-lg border border-amber-500/40 bg-amber-500/5 px-4 py-3 text-xs space-y-2"
              >
                {/* R104 批三/1808 号：标题分场景——差集空且零条目=纯过期档
                 * （不涉实体增删与下游波及），标题不再说「影响以下内容」。 */}
                <div className="font-medium text-amber-600 dark:text-amber-400">
                  {((impactPreview.entityDelta?.added?.length ?? 0) === 0
                    && (impactPreview.entityDelta?.removed?.length ?? 0) === 0
                    && (impactPreview.entries?.length ?? 0) === 0)
                    ? t("impact.staleOnlyTitle")
                    : t("impact.previewTitle")}
                </div>
                <div className="flex flex-wrap gap-1.5">
                  {(impactPreview.entityDelta?.added ?? []).map((name) => (
                    <span key={`added-${name}`} className="px-1.5 py-0.5 rounded bg-emerald-500/10 text-emerald-600 dark:text-emerald-400">
                      +{name}
                    </span>
                  ))}
                  {(impactPreview.entityDelta?.removed ?? []).map((name) => (
                    <span key={`removed-${name}`} className="px-1.5 py-0.5 rounded bg-destructive/10 text-destructive">
                      −{name}
                    </span>
                  ))}
                </div>
                <ul className="space-y-1">
                  {(impactPreview.entries ?? []).map((entry) => (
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
                {(impactPreview.staleDerivatives?.length ?? 0) > 0 && (
                  <div className="space-y-1" data-testid="impact-stale-list">
                    <div className="font-medium text-amber-600 dark:text-amber-400">
                      {t("impact.staleTitle")}
                    </div>
                    <ul className="space-y-1">
                      {(impactPreview.staleDerivatives ?? []).map((derivative, index) => (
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
                    data-testid="impact-cancel"
                    onClick={() => setImpactPreview(null)}
                    className="px-3 py-1.5 rounded-md border border-border text-muted-foreground text-xs cursor-pointer"
                  >
                    {t("impact.cancel")}
                  </button>
                  <button
                    type="button"
                    data-testid="impact-confirm"
                    onClick={() => void performSave()}
                    className="px-3 py-1.5 rounded-md bg-primary text-primary-foreground text-xs cursor-pointer"
                  >
                    {t("impact.confirmSave")}
                  </button>
                </div>
              </div>
            )}
            {externalModified && !baselineConflict && (
              <div
                data-testid="external-modified-banner"
                className="rounded-lg border border-amber-500/40 bg-amber-500/5 px-4 py-2.5 text-xs"
              >
                <span className="text-amber-600 dark:text-amber-400">
                  {t("reader.externalModified")}
                </span>
              </div>
            )}
            {discardConfirming && (
              <div
                data-testid="discard-confirm-bar"
                className="rounded-lg border border-destructive/40 bg-destructive/5 px-4 py-3 text-xs flex items-center justify-between gap-3 flex-wrap"
              >
                <span className="text-destructive">{t("reader.discardConfirm")}</span>
                <div className="flex gap-2">
                  <button
                    type="button"
                    data-testid="discard-cancel"
                    onClick={() => setDiscardConfirming(false)}
                    className="px-3 py-1.5 rounded-md border border-border text-muted-foreground text-xs cursor-pointer"
                  >
                    {t("reader.discardKeepEditing")}
                  </button>
                  <button
                    type="button"
                    data-testid="discard-confirm"
                    onClick={() => {
                      setDiscardConfirming(false);
                      setEditorDirty(false);
                      clearDraft();
                      setEditing(false);
                      setEditContent("");
                    }}
                    className="px-3 py-1.5 rounded-md bg-destructive text-destructive-foreground text-xs font-medium cursor-pointer"
                  >
                    {t("reader.discardConfirmButton")}
                  </button>
                </div>
              </div>
            )}
            {baselineConflict && (
              <div
                data-testid="baseline-conflict-banner"
                className="rounded-lg border border-destructive/40 bg-destructive/5 px-4 py-3 text-xs space-y-2"
              >
                <p className="text-destructive font-medium">{t("reader.baselineConflict")}</p>
                <p className="text-muted-foreground">{t("reader.baselineConflictHint")}</p>
                {conflictDiffVisible && (
                  <div data-testid="baseline-conflict-diff" className="rounded-md border border-border/40 bg-background p-3 space-y-0.5 max-h-64 overflow-y-auto font-mono text-[11px] leading-relaxed">
                    {(() => {
                      const diff = diffChapterText(baselineConflict.serverContent, editContent);
                      const summary = diffSummary(diff);
                      return (
                        <>
                          <p className="text-muted-foreground mb-1">
                            {t("reader.diffSummary")}: +{summary.added} −{summary.removed}
                          </p>
                          {diff.map((line, i) => (
                            <p
                              key={i}
                              className={
                                line.kind === "added"
                                  ? "bg-green-500/10 text-green-700 dark:text-green-400 px-2 rounded"
                                  : line.kind === "removed"
                                    ? "bg-red-500/10 text-red-700 dark:text-red-400 px-2 rounded"
                                    : "text-muted-foreground px-2"
                              }
                            >
                              {line.kind === "added" ? "+" : line.kind === "removed" ? "−" : " "}
                              {" "}
                              {line.text}
                            </p>
                          ))}
                        </>
                      );
                    })()}
                  </div>
                )}
                <button
                  type="button"
                  data-testid="baseline-conflict-toggle-diff"
                  onClick={() => setConflictDiffVisible((v) => !v)}
                  className="text-primary underline cursor-pointer"
                >
                  {conflictDiffVisible
                    ? t("reader.baselineHideDiff")
                    : t("reader.baselineShowDiff")}
                </button>
                <div className="flex gap-2 flex-wrap">
                  <button
                    type="button"
                    data-testid="baseline-load-server"
                    onClick={() => {
                      handleEditChange(baselineConflict.serverContent);
                      editBaseContentRef.current = baselineConflict.serverContent;
                      editBaseHashRef.current = editorBaselineHash(baselineConflict.serverContent);
                      setEditorDirty(false);
                      setBaselineConflict(null);
                      clearDraft();
                    }}
                    className="px-3 py-1.5 rounded-md bg-primary/10 text-primary text-xs font-medium cursor-pointer"
                  >
                    {t("reader.baselineLoadServer")}
                  </button>
                  <button
                    type="button"
                    data-testid="baseline-overwrite"
                    onClick={() => {
                      // 显式覆盖：不带 baseHash 保存（丢外部修改的知情选择）。
                      setBaselineConflict(null);
                      void (async () => {
                        setSaving(true);
                        try {
                          await fetchJson(`/books/${bookId}/chapters/${chapterNumber}`, {
                            method: "PUT",
                            headers: { "Content-Type": "application/json" },
                            body: JSON.stringify({ content: editContent }),
                          });
                          setEditing(false);
                          setEditorDirty(false);
                          clearDraft();
                          refetch();
                          setWorkspaceRevision((revision) => revision + 1);
                        } catch (e) {
                          setReaderNotice(e instanceof Error ? e.message : "Save failed");
                        } finally {
                          setSaving(false);
                        }
                      })();
                    }}
                    className="px-3 py-1.5 rounded-md bg-destructive text-destructive-foreground text-xs font-medium cursor-pointer"
                  >
                    {t("reader.baselineOverwrite")}
                  </button>
                </div>
              </div>
            )}
            {entityHighlightOn && entityCards !== null ? (
              <EntityHighlightOverlay text={editContent} cards={entityCards} textareaRef={editAreaRef} />
            ) : null}
            <textarea
              ref={editAreaRef}
              value={editContent}
              onChange={(e) => handleEditChange(e.target.value)}
              className={`relative z-10 w-full min-h-[60vh] bg-transparent ${EDITOR_TYPOGRAPHY_CLASS} text-foreground/90 focus:outline-none resize-none border border-border/30 rounded-lg focus:border-primary/40 focus:ring-2 focus:ring-primary/10 transition-all`}
              autoFocus
            />
            <AnnotationPanel
              bookId={bookId}
              chapterNumber={chapterNumber}
              selection={annotationSelection}
              onSelectionConsumed={() => setAnnotationSelection(null)}
              onLocate={handleLocateAnnotation}
              // R103 批二/1802：候选块采纳成功 → 以服务端返回的盘上正文刷新
              // 编辑器（raw 内容同坐标系，与 selectionAnchor 锚定一致）。
              onContentReplaced={(content) => setEditContent(content)}
              onNotice={setReaderNotice}
              t={t}
            />
          </div>
        ) : (
          <article
            data-testid="reader-manuscript"
            className="prose prose-zinc dark:prose-invert max-w-none reader-manuscript"
          >
            {paragraphs.map((para, i) => (
              <p
                key={i}
                onClick={focusMode ? () => setActiveParagraph(i) : undefined}
                data-search-hit={i === focusParagraph ? "true" : undefined}
                className={`${focusMode && activeParagraph !== null && i !== activeParagraph ? "typewriter-dim" : ""} ${i === focusParagraph ? "bg-primary/10 ring-1 ring-primary/30 rounded-lg px-4 py-3 transition-colors" : ""}`.trim() || undefined}
              >
                {para}
              </p>
            ))}
          </article>
        )}

        <footer className="mt-24 pt-12 border-t border-border/20 flex flex-col items-center gap-6 text-center print:hidden">
          <div className="flex items-center gap-4 text-xs font-medium text-muted-foreground">
             <div className="flex items-center gap-1.5 px-3 py-1.5 rounded-full bg-secondary/50">
               <Type size={14} className="text-primary/60" />
               <span>{body.length.toLocaleString()} {t("reader.characters")}</span>
             </div>
             <div className="flex items-center gap-1.5 px-3 py-1.5 rounded-full bg-secondary/50">
               <Clock size={14} className="text-primary/60" />
               <span>{Math.ceil(body.length / 500)} {t("reader.minRead")}</span>
             </div>
          </div>
          <p className="text-[10px] uppercase tracking-widest text-muted-foreground/40 font-bold">{t("reader.endOfChapter")}</p>
        </footer>
      </div>
        </div>

        {splitOpen ? (
          <>
            {/* 分隔条：拖拽调宽（260~720 钳制 + 记忆），双击复位 420 */}
            <div
              role="separator"
              aria-orientation="vertical"
              data-testid="reader-split-divider"
              onPointerDown={split.beginResize}
              onPointerMove={split.handleResizeMove}
              onPointerUp={split.endResize}
              onDoubleClick={split.resetWidth}
              className="w-1 shrink-0 cursor-col-resize bg-transparent hover:bg-primary/30 active:bg-primary/50 transition-colors"
            />
            <SplitChapterPane
              bookId={bookId}
              chapter={splitChapter}
              onChapterChange={setSplitChapter}
              onClose={() => setSplitOpen(false)}
              width={split.width}
              readerTheme={readingSettings.theme}
              surfaceStyle={readingSurfaceStyle}
              t={t}
            />
          </>
        ) : null}
      </div>

      {/* Footer Navigation */}
      <div className="flex justify-between items-center py-8">
        {chapterNumber > 1 ? (
          <button
            onClick={() => nav.toBook(bookId)}
            className="flex items-center gap-2 text-sm font-bold text-muted-foreground hover:text-primary transition-all group"
          >
            <RotateCcw size={16} className="group-hover:-rotate-45 transition-transform" />
            {t("reader.chapterList")}
          </button>
        ) : (
          <div />
        )}
      </div>
    </div>
  );
}

/**
 * 只读对照栏（读写对照分屏的右半）：独立拉取对照章，标题行含
 * 上一章/下一章/直接跳章与关闭；正文只读渲染（对照用途，无编辑面）。
 */
function SplitChapterPane({
  bookId,
  chapter,
  onChapterChange,
  onClose,
  width,
  readerTheme,
  surfaceStyle,
  t,
}: {
  bookId: string;
  chapter: number | null;
  onChapterChange: (next: number | null) => void;
  onClose: () => void;
  width: number;
  readerTheme: ReadingTheme;
  surfaceStyle: ReadingSurfaceStyle;
  t: TFunction;
}) {
  const [jump, setJump] = useState("");
  // 空串 = 未选对照章：buildApiUrl 返回 null → hook 安静空态（不请求）。
  const { data, loading, error } = useApi<ChapterData>(
    chapter === null ? "" : `/books/${bookId}/chapters/${chapter}`,
  );

  const commitJump = () => {
    const n = Number.parseInt(jump, 10);
    if (Number.isInteger(n) && n >= 1) onChapterChange(n);
    setJump("");
  };

  const lines = data?.content.split("\n") ?? [];
  const titleLine = lines.find((l) => l.startsWith("# "));
  const title = titleLine?.replace(/^#\s*/, "") ?? (chapter !== null ? `Chapter ${chapter}` : "");
  const body = lines.filter((l) => l !== titleLine).join("\n").trim();
  const paragraphs = body.split(/\n\n+/).filter(Boolean);

  return (
    <aside
      data-testid="reader-split-pane"
      data-reader-theme={readerTheme}
      style={{ ...surfaceStyle, width }}
      className="reader-paper shrink-0 overflow-hidden rounded-2xl border border-border/40 bg-secondary/20 p-6 flex flex-col min-h-[80vh]"
    >
      <div className="flex items-center justify-between gap-2 pb-3 border-b border-border/30">
        <div className="flex items-center gap-1 min-w-0">
          <button
            onClick={() => chapter !== null && chapter > 1 && onChapterChange(chapter - 1)}
            disabled={chapter === null || chapter <= 1}
            className="p-1.5 rounded-lg hover:bg-secondary text-muted-foreground disabled:opacity-30 transition-colors"
            aria-label={t("reader.splitPrev")}
          >
            <ChevronLeft size={14} />
          </button>
          <span className="text-xs font-bold text-foreground truncate">
            {chapter === null ? t("reader.compareChapter") : `${t("reader.compareChapter")} · ${chapter}`}
          </span>
          <button
            onClick={() => chapter !== null && onChapterChange(chapter + 1)}
            disabled={chapter === null}
            className="p-1.5 rounded-lg hover:bg-secondary text-muted-foreground disabled:opacity-30 transition-colors"
            aria-label={t("reader.splitNext")}
          >
            <ChevronRight size={14} />
          </button>
        </div>
        <div className="flex items-center gap-1">
          <input
            value={jump}
            onChange={(e) => setJump(e.target.value)}
            onKeyDown={(e) => e.key === "Enter" && commitJump()}
            onBlur={commitJump}
            inputMode="numeric"
            placeholder="#"
            data-testid="reader-split-jump"
            className="w-12 px-2 py-1 text-xs text-center bg-background/60 border border-border/40 rounded-lg focus:border-primary/40 focus:outline-none"
          />
          <button
            onClick={onClose}
            className="p-1.5 rounded-lg hover:bg-secondary text-muted-foreground transition-colors"
            aria-label={t("reader.splitClose")}
          >
            <X size={14} />
          </button>
        </div>
      </div>

      <div className="flex-1 overflow-y-auto pt-4" data-testid="reader-split-body">
        {chapter === null ? (
          <p className="text-xs text-muted-foreground/70 leading-6 pt-8 text-center">
            {t("reader.splitPlaceholder")}
          </p>
        ) : loading && !data ? (
          <SkeletonParagraphs count={4} />
        ) : error ? (
          <p className="text-xs text-destructive pt-8 text-center">
            {t("reader.splitLoadFailed")}: {error}
          </p>
        ) : (
          <>
            <h2
              style={{ color: "var(--reader-fg, var(--foreground))" }}
              className="font-serif text-base font-medium italic opacity-85 mb-6 text-center"
            >
              {title}
            </h2>
            <article
              data-testid="reader-split-manuscript"
              className="prose prose-zinc dark:prose-invert max-w-none reader-manuscript-split"
            >
              {paragraphs.map((para, i) => (
                <p key={i}>
                  {para}
                </p>
              ))}
            </article>
          </>
        )}
      </div>
    </aside>
  );
}
