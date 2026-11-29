import { useCallback, useEffect, useRef, useState } from "react";
// R67 展示层/1714 号：版本保留报告面板（BookDetail 挂载，章级回收站面板之后）。
// 消费 1712/1713 双腿同契约端点：GET /api/v1/books/:id/versions/stats
// ?keepRecent=&maxPerChapter=&minKeepPerChapter=。三参数显式传入（服务器不
// 发明默认——输入框预填是 UI 起始值，非服务器默认）；POST …/prune 本轮不接：
// 其响应=stats 超集但 executed 恒 false（首版只报告不清理），多一次往返零
// 信息增量，执行面轮（确认门+按计划删除）接线时一并接调用点。章级时间轴/
// 预览/恢复在 ChapterWorkspacePanel，此处只做 book 级占用与清理计划报告。
// 纯助手 parseVersionId/formatBytes 导出供测试；输入框取非受控形态（表单值
// 只在点「统计」时刻读，避免逐键触发重取）。
import { fetchJson } from "../hooks/use-api";
import { tr } from "../lib/app-language";

export interface ParsedVersionId {
  readonly createdAt: number | null;
  readonly source: string;
}

/**
 * 版本 id 形态 `{毫秒时间戳}_{source}_{uuid}`（R61/R67 惯例）。畸形 id
 * （首段非全数字/无源段）返回 null，渲染层回退展示原串。
 */
export function parseVersionId(id: string): ParsedVersionId | null {
  const first = id.indexOf("_");
  if (first <= 0) return null;
  const millis = id.slice(0, first);
  if (!/^\d+$/.test(millis)) return null;
  const rest = id.slice(first + 1);
  const second = rest.indexOf("_");
  const source = second === -1 ? rest : rest.slice(0, second);
  if (!source) return null;
  const createdAt = Number(millis);
  return { createdAt: Number.isSafeInteger(createdAt) && createdAt > 0 ? createdAt : null, source };
}

/** 字节人读形态；负数/非有限值（服务端不该出现）显示占位符。 */
export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return "—";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(2)} MB`;
}

interface RetentionTotals {
  readonly versionCount: number;
  readonly totalBytes: number;
  readonly keepCount: number;
  readonly deleteCount: number;
  readonly deletableBytes: number;
}

interface RetentionChapter {
  readonly chapterNumber: number;
  readonly versionCount: number;
  readonly bytes: number;
  readonly keepIds: ReadonlyArray<string>;
  readonly deleteIds: ReadonlyArray<string>;
  readonly deletableBytes: number;
}

interface RetentionStats {
  readonly bookId: string;
  readonly params: {
    readonly keepRecent: number;
    readonly maxPerChapter: number;
    readonly minKeepPerChapter: number;
  };
  readonly totals: RetentionTotals;
  readonly chapters: ReadonlyArray<RetentionChapter>;
}

interface RetentionPruneResult extends RetentionStats {
  readonly executed: boolean;
  readonly archivedTo?: string | null;
  readonly removedCount?: number;
  readonly removedBytes?: number;
  readonly skippedIds?: ReadonlyArray<string>;
}

// UI 起始值（非服务器默认——服务器无默认，三参数恒显式）：保守起见让首份
// 报告的「可清理」偏小，用户自行调参探索。
const PRESET = { keepRecent: "10", maxPerChapter: "50", minKeepPerChapter: "3" };

function NumberField({
  label,
  min,
  defaultValue,
  inputRef,
  testid,
}: {
  readonly label: string;
  readonly min: number;
  readonly defaultValue: string;
  readonly inputRef: React.RefObject<HTMLInputElement | null>;
  readonly testid: string;
}) {
  return (
    <label className="flex flex-col gap-1 text-xs text-muted-foreground">
      {label}
      <input
        ref={inputRef}
        type="number"
        min={min}
        step={1}
        defaultValue={defaultValue}
        data-testid={testid}
        className="w-24 rounded-md border border-border bg-background px-2 py-1 text-xs text-foreground"
      />
    </label>
  );
}

function Stat({ label, value, danger }: { readonly label: string; readonly value: string; readonly danger?: boolean }) {
  return (
    <div className="rounded-md border border-border/40 px-3 py-2">
      <div className="text-xs text-muted-foreground">{label}</div>
      <div className={`text-sm font-medium ${danger ? "text-destructive" : ""}`}>{value}</div>
    </div>
  );
}

export function VersionRetentionPanel({ bookId }: { readonly bookId: string }) {
  const [expanded, setExpanded] = useState(false);
  const [stats, setStats] = useState<RetentionStats | null>(null);
  const [loading, setLoading] = useState(false);
  const [pruning, setPruning] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const [notice, setNotice] = useState<{ readonly text: string; readonly error: boolean } | null>(null);
  const [openChapter, setOpenChapter] = useState<number | null>(null);
  // 非受控输入：值只在「统计」点击时刻经 ref 读取。
  const keepRef = useRef<HTMLInputElement>(null);
  const maxRef = useRef<HTMLInputElement>(null);
  const minRef = useRef<HTMLInputElement>(null);
  // 1008 号惯例：响应竞态守卫（seq latest-wins），旧报告晚到不得覆盖。
  const seqRef = useRef(0);

  const base = `/api/v1/books/${bookId}/versions/stats`;
  const pruneUrl = `/api/v1/books/${bookId}/versions/prune`;

  const loadStats = useCallback(
    async (options?: {
      readonly keepNotice?: boolean;
      readonly overrideParams?: RetentionStats["params"];
    }) => {
      const seq = ++seqRef.current;
      setLoading(true);
      setConfirming(false);
      if (!options?.keepNotice) setNotice(null);
      try {
        const keepVal = options?.overrideParams
          ? String(options.overrideParams.keepRecent)
          : (keepRef.current?.value ?? "");
        const maxVal = options?.overrideParams
          ? String(options.overrideParams.maxPerChapter)
          : (maxRef.current?.value ?? "");
        const minVal = options?.overrideParams
          ? String(options.overrideParams.minKeepPerChapter)
          : (minRef.current?.value ?? "");
        const query =
          `?keepRecent=${encodeURIComponent(keepVal)}` +
          `&maxPerChapter=${encodeURIComponent(maxVal)}` +
          `&minKeepPerChapter=${encodeURIComponent(minVal)}`;
        const payload = await fetchJson<RetentionStats>(`${base}${query}`);
        if (seq !== seqRef.current) return;
        setStats(payload);
        setOpenChapter(null);
      } catch (error) {
        if (seq !== seqRef.current) return;
        setStats(null);
        setNotice({ text: error instanceof Error ? error.message : String(error), error: true });
      } finally {
        if (seq === seqRef.current) setLoading(false);
      }
    },
    [base],
  );

  // R67/1722 执行面：始终按「当前报告预览过的 stats.params」执行（绝不读未点
  // 「统计」的输入框草稿，保证所见即所删），归档到回收站后自动重取最新报告。
  const executePrune = useCallback(async () => {
    if (!stats || pruning) return;
    const params = stats.params;
    setPruning(true);
    setConfirming(false);
    setNotice(null);
    try {
      const result = await fetchJson<RetentionPruneResult>(pruneUrl, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          keepRecent: params.keepRecent,
          maxPerChapter: params.maxPerChapter,
          minKeepPerChapter: params.minKeepPerChapter,
          execute: true,
        }),
      });
      const removed = result.removedCount ?? 0;
      const freed = result.removedBytes ?? 0;
      const archivedTo = result.archivedTo;
      setNotice({
        text:
          removed > 0
            ? tr(
                `已清理 ${removed} 份旧版本，释放 ${formatBytes(freed)}（已归档至 ${archivedTo ?? "回收站"}，可在章节回收站找回）。`,
                `Cleaned ${removed} old versions, reclaimed ${formatBytes(freed)} (archived to ${archivedTo ?? "trash"}, recoverable from Chapter Trash).`,
              )
            : tr("没有可清理的版本文件。", "No version files needed cleanup."),
        error: false,
      });
      await loadStats({ keepNotice: true, overrideParams: params });
    } catch (error) {
      setNotice({ text: error instanceof Error ? error.message : String(error), error: true });
    } finally {
      setPruning(false);
    }
  }, [stats, pruning, pruneUrl, loadStats]);

  // loadStats 依赖恒定（只依赖 base）：effect 只在展开时取一次报告，
  // 输入值变更由「统计」按钮驱动。
  useEffect(() => {
    if (expanded) void loadStats();
  }, [expanded, loadStats]);

  return (
    <div className="rounded-lg border border-border/60 px-5 py-4" data-testid="version-retention-panel">
      <div className="flex items-center justify-between gap-4 flex-wrap">
        <div>
          <div className="text-sm font-medium">
            {tr("版本保留", "Version retention")}
            {stats !== null && stats.totals.versionCount > 0 && (
              <span className="ml-2 text-xs text-muted-foreground">
                {stats.totals.versionCount} {tr("个版本", "versions")}
              </span>
            )}
          </div>
          <div className="text-xs text-muted-foreground mt-0.5">
            {tr(
              "统计各章版本文件的占用与可清理空间；统计只读不会删除任何文件，确认清理后旧版会先归档至章节回收站。",
              "Per-chapter version storage and reclaimable space; computing reports deletes nothing, and confirmed cleanup archives old versions to Chapter Trash first.",
            )}
          </div>
        </div>
        <button
          onClick={() => setExpanded(!expanded)}
          className="px-4 py-2 text-xs rounded-lg border border-border font-medium cursor-pointer hover:bg-primary/10 transition-colors"
        >
          {expanded ? tr("收起", "Hide") : tr("报告", "Report")}
        </button>
      </div>
      {expanded && (
        <div className="w-full space-y-3 border-t border-border/40 pt-3 mt-3">
          <div className="flex items-end gap-3 flex-wrap">
            <NumberField label={tr("最近保留份数", "Keep recent")} min={0} defaultValue={PRESET.keepRecent} inputRef={keepRef} testid="retention-input-keep-recent" />
            <NumberField label={tr("每章上限", "Chapter cap")} min={1} defaultValue={PRESET.maxPerChapter} inputRef={maxRef} testid="retention-input-max-per-chapter" />
            <NumberField label={tr("每章至少保留", "Chapter floor")} min={1} defaultValue={PRESET.minKeepPerChapter} inputRef={minRef} testid="retention-input-min-keep-per-chapter" />
            <button
              onClick={() => void loadStats()}
              disabled={loading || pruning}
              data-testid="retention-compute"
              className="px-4 py-2 text-xs rounded-lg bg-primary/10 text-primary font-medium disabled:opacity-50 cursor-pointer"
            >
              {loading ? tr("统计中…", "Computing…") : tr("统计", "Compute")}
            </button>
            {stats !== null && stats.totals.deleteCount > 0 && !confirming && (
              <button
                type="button"
                onClick={() => setConfirming(true)}
                disabled={loading || pruning}
                data-testid="retention-prune-trigger"
                className="px-4 py-2 text-xs rounded-lg border border-destructive/40 bg-destructive/10 text-destructive font-medium disabled:opacity-50 cursor-pointer hover:bg-destructive/15 transition-colors"
              >
                {pruning
                  ? tr("清理中…", "Cleaning…")
                  : tr(
                      `清理 ${stats.totals.deleteCount} 份旧版本`,
                      `Clean ${stats.totals.deleteCount} old versions`,
                    )}
              </button>
            )}
          </div>
          {confirming && stats !== null && stats.totals.deleteCount > 0 && (
            <div
              data-testid="retention-prune-confirm-bar"
              className="rounded-lg border border-destructive/40 bg-destructive/5 px-3 py-2.5 flex items-center justify-between gap-3 flex-wrap"
            >
              <span className="text-xs text-destructive">
                {tr(
                  `确认按已统计参数（最近 ${stats.params.keepRecent} / 上限 ${stats.params.maxPerChapter} / 至少 ${stats.params.minKeepPerChapter}）清理 ${stats.totals.deleteCount} 份旧版本（约 ${formatBytes(stats.totals.deletableBytes)}）？文件会先移入章节回收站，可随时找回。`,
                  `Clean ${stats.totals.deleteCount} old versions (~${formatBytes(stats.totals.deletableBytes)}) using computed params (${stats.params.keepRecent}/${stats.params.maxPerChapter}/${stats.params.minKeepPerChapter})? Files are archived to Chapter Trash first.`,
                )}
              </span>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => setConfirming(false)}
                  disabled={pruning}
                  data-testid="retention-prune-cancel"
                  className="px-3 py-1.5 text-xs rounded-md border border-border bg-background text-muted-foreground hover:text-foreground cursor-pointer"
                >
                  {tr("取消", "Cancel")}
                </button>
                <button
                  type="button"
                  onClick={() => void executePrune()}
                  disabled={pruning}
                  data-testid="retention-prune-confirm"
                  className="px-3 py-1.5 text-xs rounded-md bg-destructive text-destructive-foreground font-medium disabled:opacity-50 cursor-pointer"
                >
                  {pruning ? tr("清理中…", "Cleaning…") : tr("确认清理", "Confirm cleanup")}
                </button>
              </div>
            </div>
          )}
          {notice && (
            <p
              data-testid="retention-notice"
              className={`text-xs ${notice.error ? "text-destructive" : "text-primary"}`}
            >
              {notice.text}
            </p>
          )}
          {stats !== null && stats.chapters.length === 0 && (
            <p className="text-xs text-muted-foreground" data-testid="retention-empty">
              {tr("这本书还没有版本文件。", "This book has no version files yet.")}
            </p>
          )}
          {stats !== null && stats.chapters.length > 0 && (
            <>
              <div className="grid grid-cols-2 gap-2 md:grid-cols-5" data-testid="retention-totals">
                <Stat label={tr("版本总数", "Versions")} value={String(stats.totals.versionCount)} />
                <Stat label={tr("总占用", "Total size")} value={formatBytes(stats.totals.totalBytes)} />
                <Stat label={tr("将保留份数", "Kept")} value={String(stats.totals.keepCount)} />
                <Stat label={tr("将清理份数", "To clean up")} value={String(stats.totals.deleteCount)} />
                <Stat label={tr("可释放空间", "Reclaimable")} value={formatBytes(stats.totals.deletableBytes)} danger={stats.totals.deletableBytes > 0} />
              </div>
              <div className="space-y-1">
                {stats.chapters.map((chapter) => (
                  <div
                    key={chapter.chapterNumber}
                    className="rounded-md border border-border/40 px-3 py-2"
                    data-testid={`retention-chapter-${chapter.chapterNumber}`}
                  >
                    <button
                      type="button"
                      onClick={() => setOpenChapter(openChapter === chapter.chapterNumber ? null : chapter.chapterNumber)}
                      className="w-full flex items-center justify-between gap-3 text-left text-xs cursor-pointer"
                    >
                      <span className="font-medium text-foreground">{tr(`第 ${chapter.chapterNumber} 章`, `Chapter ${chapter.chapterNumber}`)}</span>
                      <span className="text-muted-foreground">
                        {chapter.versionCount} {tr("个版本", "versions")} · {formatBytes(chapter.bytes)}
                        {chapter.deleteIds.length > 0 && (
                          <span className="ml-2 text-destructive">
                            {tr(
                              `可清理 ${chapter.deleteIds.length} 份 / ${formatBytes(chapter.deletableBytes)}`,
                              `${chapter.deleteIds.length} to clean / ${formatBytes(chapter.deletableBytes)}`,
                            )}
                          </span>
                        )}
                      </span>
                    </button>
                    {openChapter === chapter.chapterNumber && chapter.deleteIds.length > 0 && (
                      <div className="mt-2 border-t border-border/40 pt-2 space-y-1">
                        <p className="text-xs text-muted-foreground font-medium">{tr("将清理（旧 → 新）", "To clean up (old → new)")}</p>
                        {chapter.deleteIds.map((id) => {
                          const parsed = parseVersionId(id);
                          return (
                            <p key={id} className="text-xs text-muted-foreground" data-testid="retention-delete-entry">
                              {parsed === null ? (
                                id
                              ) : (
                                <>
                                  {parsed.createdAt !== null ? new Date(parsed.createdAt).toLocaleString() : tr("时间未知", "Unknown time")}
                                  <span className="mx-2 text-border">·</span>
                                  {parsed.source}
                                </>
                              )}
                            </p>
                          );
                        })}
                      </div>
                    )}
                  </div>
                ))}
              </div>
            </>
          )}
        </div>
      )}
    </div>
  );
}
