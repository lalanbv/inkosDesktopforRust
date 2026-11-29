import { fetchJson, useApi, postApi } from "../hooks/use-api";
import { genreLabel } from "../lib/genre-labels";
import { groupBooksBySeries } from "./dashboard-book-groups";
import type { BookSeriesInfo } from "../shared/contracts";
import { useEffect, useMemo, useState, useRef } from "react";
import { useServiceStore } from "../store/service";
import { WritingStatsCard } from "../components/WritingStatsCard";
import { RunLogPanel } from "../components/RunLogPanel";
import { BackupPanel } from "../components/BackupPanel";
import { TrashPanel } from "../components/TrashPanel";
import { useNewSSEMessages, type SSEMessage } from "../hooks/use-sse";
import type { Theme } from "../hooks/use-theme";
import type { TFunction } from "../hooks/use-i18n";
import { useColors } from "../hooks/use-colors";
import { deriveActiveBookIds, shouldRefetchBookCollections, writeTaskSessionId } from "../hooks/use-book-activity";
import { tr } from "../lib/app-language";
import { ConfirmDialog } from "../components/ConfirmDialog";
import { Skeleton } from "../components/ui/skeleton";
import { SkeletonCards } from "../components/skeletons";
import {
  Plus,
  BookCopy,
  BookOpen,
  BarChart2,
  Zap,
  Clock,
  CheckCircle2,
  AlertCircle,
  MoreVertical,
  ChevronRight,
  Flame,
  Trash2,
  Settings,
  Download,
  FileInput,
} from "lucide-react";

interface BookSummary {
  readonly series?: BookSeriesInfo;
  readonly id: string;
  readonly title: string;
  readonly genre: string;
  readonly status: string;
  readonly chaptersWritten: number;
  readonly language?: string;
  readonly fanficMode?: string;
}

interface Nav {
  toBook: (id: string) => void;
  toBookSettings: (id: string) => void;
  toAnalytics: (id: string) => void;
  toBookCreate: () => void;
  toWork: (id: string) => void;
  toServices: () => void;
  toOnboarding: () => void;
  toImport: (tab?: "chapters" | "canon" | "fanfic" | "spinoff" | "imitation" | "backfill") => void;
  toChapter: (bookId: string, chapterNumber: number) => void;
}

function BookMenu({ bookId, bookTitle, nav, t, onDelete, onOpenChange }: {
  readonly bookId: string;
  readonly bookTitle: string;
  readonly nav: Nav;
  readonly t: TFunction;
  readonly onDelete: () => void;
  readonly onOpenChange?: (open: boolean) => void;
}) {
  const [open, setOpenRaw] = useState(false);
  const setOpen = (next: boolean) => {
    setOpenRaw(next);
    onOpenChange?.(next);
  };
  const [confirmDelete, setConfirmDelete] = useState(false);
  const menuRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const handleClick = (e: MouseEvent) => {
      if (menuRef.current && !menuRef.current.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener("mousedown", handleClick);
    return () => document.removeEventListener("mousedown", handleClick);
  }, [open]);

  const handleDelete = async () => {
    setConfirmDelete(false);
    setOpen(false);
    await fetchJson(`/books/${bookId}`, { method: "DELETE" });
    onDelete();
  };

  return (
    <div ref={menuRef} className="relative">
      <button
        onClick={() => setOpen(!open)}
        aria-label={t("book.moreActions")}
        className="p-3 rounded-xl text-muted-foreground hover:text-primary hover:bg-primary/10 hover:scale-105 active:scale-95 transition-all cursor-pointer"
      >
        <MoreVertical size={18} />
      </button>
      {open && (
        <div className="absolute right-0 top-full mt-1 w-44 bg-card border border-border rounded-xl shadow-lg shadow-primary/5 py-1 z-50 fade-in">
          <button
            onClick={() => { setOpen(false); nav.toBookSettings(bookId); }}
            className="w-full flex items-center gap-2.5 px-4 py-2.5 text-sm text-foreground hover:bg-secondary/50 transition-colors cursor-pointer"
          >
            <Settings size={14} className="text-muted-foreground" />
            {t("book.settings")}
          </button>
          <a
            href={`/api/v1/books/${bookId}/export?format=txt`}
            download
            onClick={() => setOpen(false)}
            className="w-full flex items-center gap-2.5 px-4 py-2.5 text-sm text-foreground hover:bg-secondary/50 transition-colors cursor-pointer"
          >
            <Download size={14} className="text-muted-foreground" />
            {t("book.export")}
          </a>
          <div className="border-t border-border/50 my-1" />
          <button
            onClick={() => { setOpen(false); setConfirmDelete(true); }}
            className="w-full flex items-center gap-2.5 px-4 py-2.5 text-sm text-destructive hover:bg-destructive/10 transition-colors cursor-pointer"
          >
            <Trash2 size={14} />
            {t("book.deleteBook")}
          </button>
        </div>
      )}
      <ConfirmDialog
        open={confirmDelete}
        title={t("book.deleteBook")}
        message={`${t("book.confirmDelete")}\n\n"${bookTitle}"`}
        confirmLabel={t("common.delete")}
        cancelLabel={t("common.cancel")}
        variant="danger"
        onConfirm={handleDelete}
        onCancel={() => setConfirmDelete(false)}
      />
    </div>
  );
}

import { readLastPosition } from "../lib/last-position";

export function Dashboard({ nav, sse, theme, t }: { nav: Nav; sse: { messages: ReadonlyArray<SSEMessage> }; theme: Theme; t: TFunction }) {
  const c = useColors(theme);
  const [menuOpenBookId, setMenuOpenBookId] = useState<string | null>(null);
  // 1655 号：write-next 失败通知条（壳内 alert 静默——wry 全哑族批三）。
  const [writeNotice, setWriteNotice] = useState<{ text: string; error: boolean } | null>(null);
  // R91 批二/1730 号：上次编辑位置恢复链接。
  const lastPosition = useMemo(() => readLastPosition(localStorage), []);
  const { data, loading, error, refetch } = useApi<{ books: ReadonlyArray<BookSummary> }>("/books");
  const worksQuery = useApi<{ works: ReadonlyArray<{
    readonly id: string;
    readonly title: string;
    readonly profileId: string;
    readonly status: string;
    readonly artifactCount: number;
  }> }>("/works");
  const otherWorks = (worksQuery.data?.works ?? []).filter((work) => work.profileId !== "longform-novel");

  // 180 号 C3-a：按 series 分组（纯函数见 dashboard-book-groups.ts）。
  const bookGroups = useMemo(
    () => groupBooksBySeries(data?.books ?? []),
    [data],
  );
  const writingBooks = useMemo(() => deriveActiveBookIds(sse.messages), [sse.messages]);
  const serviceStoreServices = useServiceStore((s) => s.services);
  const fetchServices = useServiceStore((s) => s.fetchServices);
  useEffect(() => { void fetchServices(); }, [fetchServices]);
  const hasServices = serviceStoreServices.some((s) => s.connected);

  // 723 号渲染卫生：sse 消息投影 useMemo 化（messages 引用每消息更新即变，
  // 组件体裸 filter 会在每次渲染重算——cap 100 下成本 µs 级，卫生级收敛）。
  const logEvents = useMemo(() => sse.messages.filter((m) => m.event === "log").slice(-8), [sse.messages]);
  const progressEvent = useMemo(() => sse.messages.filter((m) => m.event === "llm:progress").slice(-1)[0], [sse.messages]);

  useNewSSEMessages(sse.messages, (recent) => {
    if (shouldRefetchBookCollections(recent)) {
      refetch();
      worksQuery.refetch();
    }
  });

  if ((loading || worksQuery.loading) && !data) return (
    <div data-loading="skeleton" className="space-y-12">
      <div className="flex items-end justify-between border-b border-border/40 pb-8">
        <div className="space-y-3">
          <Skeleton className="h-9 w-48" />
          <Skeleton className="h-4 w-72" />
        </div>
        <Skeleton className="h-10 w-28 rounded-xl" />
      </div>
      <SkeletonCards count={3} />
    </div>
  );

  // 712 号：works 域失败降级不短路——Rust 生产腿 /works 404（695 声明的
  // 上游新增未迁域）此前把 worksQuery.error 并入致命早退，Dashboard 整个
  // 主体（书卡/写作数据/运行遥测/备份恢复面板）在 Rust 腿全部不可达（706
  // 号备案只记了「首页预览 404」，模拟真人走查实锤影响面为整页）。核心
  // 数据面 /books 失败才致命；works 域按 706 号「按最弱引擎 defensively
  // 类型化」教训优雅降级为无 otherWorks 分组。
  if (error) return (
    <div className="flex flex-col items-center justify-center py-20 bg-destructive/5 border border-destructive/20 rounded-2xl">
      <AlertCircle className="text-destructive mb-4" size={32} />
      <h2 className="text-lg font-semibold text-destructive">Failed to load library</h2>
      <p className="text-sm text-muted-foreground mt-1">{error}</p>
    </div>
  );

  if (!data?.books.length && otherWorks.length === 0) {
    return (
      <div className="flex flex-col items-center justify-center min-h-[60vh] text-center fade-in">
        <div className="w-20 h-20 rounded-full bg-primary/5 flex items-center justify-center mb-8">
          <BookOpen size={40} className="text-primary/20" />
        </div>
        <h2 className="font-serif text-3xl italic text-foreground/80 mb-3">{t("dash.noBooks")}</h2>
        <p className="text-sm text-muted-foreground max-w-xs leading-relaxed mb-10">
          {t("dash.createFirst")}
        </p>
        <button
          onClick={nav.toBookCreate}
          className="group flex items-center gap-2 px-8 py-3.5 rounded-xl text-sm font-bold bg-primary text-primary-foreground hover:scale-105 active:scale-95 transition-all shadow-lg shadow-primary/20"
        >
          <Plus size={18} />
          {t("nav.newBook")}
        </button>
      </div>
    );
  }

  return (
    <div className="space-y-12">
      {lastPosition && lastPosition.bookId && (
        <div
          data-testid="last-position-restore"
          className="rounded-xl border border-primary/20 bg-primary/5 px-5 py-3 flex items-center justify-between gap-3 flex-wrap"
        >
          <span className="text-sm text-muted-foreground">{t("dash.lastPosition")}</span>
          <button
            type="button"
            onClick={() => {
              nav.toBook(lastPosition.bookId);
              nav.toChapter(lastPosition.bookId, lastPosition.chapterNumber);
            }}
            className="text-sm font-bold text-primary cursor-pointer hover:underline"
          >
            {lastPosition.bookId} · {t("chapter.label").replace("{n}", String(lastPosition.chapterNumber))}
          </button>
        </div>
      )}
      {writeNotice ? (
        <div
          role="status"
          data-testid="write-notice"
          className={`rounded-xl border px-4 py-2 text-xs ${
            writeNotice.error
              ? "border-destructive/30 bg-destructive/5 text-destructive"
              : "border-primary/20 bg-secondary/40 text-muted-foreground"
          }`}
        >
          {writeNotice.text}
        </div>
      ) : null}
      {!hasServices && (
        <div className="rounded-lg border border-border/60 bg-card px-5 py-4 mb-8 flex items-center justify-between gap-4">
          <div>
            <div className="text-sm font-medium">{t("dash.noModelTitle")}</div>
            <div className="text-xs text-muted-foreground mt-0.5">{t("dash.noModelHint")}</div>
          </div>
          <div className="flex items-center gap-2 shrink-0">
            {/* R9/370 号：新手创作向导入口（三步探测放行 AI 功能）。 */}
            <button
              onClick={nav.toOnboarding}
              className="px-4 py-2 text-xs rounded-lg border border-border font-medium hover:bg-primary/10 transition-colors"
            >
              {t("nav.onboarding")}
            </button>
            <button
              onClick={nav.toServices}
              className="px-4 py-2 text-xs rounded-lg bg-primary text-primary-foreground font-medium hover:bg-primary/90 transition-colors"
            >
              {t("dash.goToConfig")}
            </button>
          </div>
        </div>
      )}
      {/* R13/382 号：写作数据面板（产出节奏/通过率/token）。 */}
      <WritingStatsCard />

      {/* R26/403 号：调用级运行遥测（LLM 调用元数据环形缓冲，只记元数据）。 */}
      <RunLogPanel />

      {/* R18/386 号：备份与恢复（全量 tar.gz 导出 + 两段式导入恢复）。 */}
      <BackupPanel />

      {/* R60 第二批/1683 号：书级回收站（列出/恢复/永久删除——1679 号端点的消费面）。 */}
      <TrashPanel />

      <div className="flex items-end justify-between border-b border-border/40 pb-8">
        <div>
          <h1 className="font-serif text-4xl mb-2">{t("dash.title")}</h1>
          <p className="text-sm text-muted-foreground">{t("dash.subtitle")}</p>
        </div>
        <div className="flex items-center gap-3">
          {/* 193 号：回填向导常驻入口——此前只在系列分组 header 出现，
              无 series 字段的散书项目在 Dashboard 上不可见。 */}
          <button
            onClick={() => nav.toImport("backfill")}
            title={t("backfill.hint")}
            className="flex items-center gap-2 px-4 py-2.5 rounded-xl text-sm font-medium bg-secondary/60 text-foreground border border-border/50 hover:bg-secondary transition-all"
            data-slot="dashboard-backfill-cta"
          >
            <BookCopy size={16} />
            {t("dash.backfillEntry")}
          </button>
          <button
            onClick={nav.toBookCreate}
            className="group flex items-center gap-2 px-5 py-2.5 rounded-xl text-sm font-bold bg-primary text-primary-foreground hover:scale-105 active:scale-95 transition-all shadow-lg shadow-primary/20"
          >
            <Plus size={16} />
            {t("nav.newBook")}
          </button>
        </div>
      </div>

      <div className="grid gap-6">
        {bookGroups.map((group) => (
          <div key={group.key} className="grid gap-6">
            {group.name && (
              <div className="flex items-center gap-3 pt-2">
                <h2 className="font-serif text-xl font-bold">{group.name}</h2>
                <span className="text-xs text-muted-foreground">{t("dash.seriesGroup").replace("{n}", String(group.books.length))}</span>
                <button
                  onClick={() => nav.toImport("backfill")}
                  className="text-xs text-muted-foreground hover:text-primary underline underline-offset-2"
                  data-slot="series-backfill-entry"
                >
                  {t("dash.backfillEntry")}
                </button>
                <div className="flex-1 h-px bg-border/60" />
              </div>
            )}
            {group.books.map((book, index) => {
          const isWriting = writingBooks.has(book.id);
          const staggerClass = `stagger-${Math.min(index + 1, 5)}`;
          return (
            <div
              key={book.id}
              className={`paper-sheet group relative rounded-2xl fade-in ${staggerClass} ${menuOpenBookId === book.id ? "z-50" : ""}`}
            >
              <div className="p-8 flex items-start justify-between">
                <div className="flex-1 min-w-0">
                  <div className="flex items-center gap-3 mb-3">
                    <div className="p-2 rounded-lg bg-primary/5 text-primary">
                      <BookOpen size={20} />
                    </div>
                    <button
                      onClick={() => nav.toBook(book.id)}
                      className="font-serif text-2xl hover:text-primary transition-all text-left truncate block font-medium hover:underline underline-offset-4 decoration-primary/30"
                    >
                      {book.title}
                    </button>
                  </div>

                  <div className="flex flex-wrap items-center gap-y-2 gap-x-4 text-[13px] text-muted-foreground font-medium">
                    <div className="flex items-center gap-1.5 px-2 py-0.5 rounded bg-secondary/50">
                      <span className="tracking-wider">{genreLabel(book.genre, book.language === "en" ? "en" : "zh")}</span>
                    </div>
                    <div className="flex items-center gap-1.5">
                      <Clock size={14} />
                      <span>{book.chaptersWritten} {t("dash.chapters")}</span>
                    </div>
                    <div className="flex items-center gap-1.5">
                      <div className={`w-2 h-2 rounded-full ${
                        book.status === "active" ? "bg-emerald-500" :
                        book.status === "paused" ? "bg-amber-500" :
                        "bg-muted-foreground"
                      }`} />
                      <span>{
                        book.status === "active" ? t("book.statusActive") :
                        book.status === "incubating" ? t("book.statusIncubating") :
                        book.status === "paused" ? t("book.statusPaused") :
                        book.status === "outlining" ? t("book.statusOutlining") :
                        book.status === "completed" ? t("book.statusCompleted") :
                        book.status === "dropped" ? t("book.statusDropped") :
                        book.status
                      }</span>
                    </div>
                    {book.language === "en" && (
                      <span className="px-1.5 py-0.5 rounded border border-primary/20 text-primary text-[10px] font-bold">EN</span>
                    )}
                    {book.fanficMode && (
                      <span className="flex items-center gap-1 text-purple-500">
                        <Zap size={12} />
                        <span className="italic">{book.fanficMode}</span>
                      </span>
                    )}
                    {book.series && (
                      <span className="flex items-center gap-1 px-1.5 py-0.5 rounded border border-primary/20 text-primary text-[10px] font-bold">
                        {book.series.name} · #{book.series.order}
                      </span>
                    )}
                  </div>
                </div>

                <div className="flex items-center gap-3 shrink-0 ml-6">
                  <button
                    onClick={async () => {
                      try { await postApi(`/books/${book.id}/write-next`, { sessionId: writeTaskSessionId(book.id) }); }
                      catch (e) { setWriteNotice({ text: `${book.title}: ${e instanceof Error ? e.message : "Write failed"}`, error: true }); }
                    }}
                    disabled={isWriting}
                    className={`flex items-center gap-2 px-6 py-3 rounded-xl text-sm font-bold transition-all shadow-sm ${
                      isWriting
                        ? "bg-primary/20 text-primary cursor-wait animate-pulse"
                        : "bg-secondary text-foreground hover:bg-primary hover:text-primary-foreground hover:shadow-lg hover:shadow-primary/20 hover:scale-105 active:scale-95"
                    }`}
                  >
                    {isWriting ? (
                      <>
                        <div className="w-4 h-4 border-2 border-primary/20 border-t-primary rounded-full animate-spin" />
                        {t("dash.writing")}
                      </>
                    ) : (
                      <>
                        <Zap size={16} />
                        {t("dash.writeNext")}
                      </>
                    )}
                  </button>
                  <button
                    onClick={() => nav.toAnalytics(book.id)}
                    className="p-3 rounded-xl bg-secondary text-muted-foreground hover:text-primary hover:bg-primary/10 hover:border-primary/30 hover:shadow-md hover:scale-105 active:scale-95 transition-all border border-border/50 shadow-sm"
                    title={t("dash.stats")}
                  >
                    <BarChart2 size={18} />
                  </button>
                  <BookMenu
                    bookId={book.id}
                    bookTitle={book.title}
                    nav={nav}
                    t={t}
                    onDelete={() => refetch()}
                    onOpenChange={(isOpen) => setMenuOpenBookId(isOpen ? book.id : null)}
                  />
                </div>
              </div>

              {/* Enhanced progress indicator */}
              {isWriting && (
                <div className="absolute bottom-0 left-0 right-0 h-1 bg-secondary overflow-hidden">
                   <div className="h-full bg-primary w-1/3 animate-[progress_2s_ease-in-out_infinite]" />
                </div>
              )}
            </div>
          );
            })}
          </div>
        ))}
      </div>

      {otherWorks.length > 0 && (
        <section className="space-y-4">
          <div className="border-b border-border/40 pb-4">
            <h2 className="font-serif text-3xl">{tr("其他创作", "Other creative Works")}</h2>
            <p className="mt-1 text-sm text-muted-foreground">{tr("短篇、剧本、分镜、互动世界、互动影游与翻译", "Short fiction, scripts, storyboards, interactive works, and translations")}</p>
          </div>
          <div className="grid gap-3 sm:grid-cols-2">
            {otherWorks.map((work) => (
              <button
                key={work.id}
                type="button"
                onClick={() => nav.toWork(work.id)}
                className="rounded-xl border border-border/55 bg-card p-5 text-left transition hover:border-primary/40 hover:bg-primary/[0.03]"
              >
                <div className="text-xs font-semibold uppercase tracking-[0.16em] text-primary">{work.profileId}</div>
                <div className="mt-2 truncate text-lg font-semibold">{work.title}</div>
                <div className="mt-3 text-xs text-muted-foreground">{work.artifactCount} artifacts · {work.status}</div>
              </button>
            ))}
          </div>
        </section>
      )}

      {/* Modern writing progress panel */}
      {writingBooks.size > 0 && logEvents.length > 0 && (
        <div className="glass-panel rounded-2xl p-8 border-primary/20 bg-primary/[0.02] shadow-2xl shadow-primary/5 fade-in">
          <div className="flex items-center justify-between mb-6">
            <div className="flex items-center gap-3">
              <div className="p-2 rounded-lg bg-primary text-primary-foreground shadow-lg shadow-primary/20">
                <Flame size={18} className="animate-pulse" />
              </div>
              <div>
                <h3 className="text-sm font-bold uppercase tracking-widest text-primary"> Manuscript Foundry</h3>
                <p className="text-xs text-muted-foreground mt-0.5">Real-time LLM generation tracking</p>
              </div>
            </div>
            {progressEvent && (
              <div className="flex items-center gap-4 text-xs font-bold text-primary px-4 py-2 rounded-full bg-primary/10 border border-primary/20">
                <div className="flex items-center gap-2">
                  <Clock size={12} />
                  <span>{Math.round(((progressEvent.data as { elapsedMs?: number })?.elapsedMs ?? 0) / 1000)}s</span>
                </div>
                <div className="w-px h-3 bg-primary/20" />
                <div className="flex items-center gap-2">
                  <Zap size={12} />
                  <span>{((progressEvent.data as { totalChars?: number })?.totalChars ?? 0).toLocaleString()} Chars</span>
                </div>
              </div>
            )}
          </div>

          <div className="space-y-2 font-mono text-xs bg-black/5 dark:bg-black/20 p-6 rounded-xl border border-border/50 max-h-[200px] overflow-y-auto scrollbar-thin">
            {logEvents.map((msg, i) => {
              const d = msg.data as { tag?: string; message?: string };
              return (
                <div key={i} className="flex gap-3 leading-relaxed animate-in fade-in slide-in-from-left-2 duration-300">
                  <span className="text-primary/60 font-bold shrink-0">[{d.tag}]</span>
                  <span className="text-muted-foreground">{d.message}</span>
                </div>
              );
            })}
          </div>
        </div>
      )}

      <style>{`
        @keyframes progress {
          0% { transform: translateX(-100%); }
          100% { transform: translateX(300%); }
        }
      `}</style>
    </div>
  );
}
