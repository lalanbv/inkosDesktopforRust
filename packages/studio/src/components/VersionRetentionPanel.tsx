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
  const [notice, setNotice] = useState<{ readonly text: string; readonly error: boolean } | null>(null);
  const [openChapter, setOpenChapter] = useState<number | null>(null);
  // 非受控输入：值只在「统计」点击时刻经 ref 读取。
  const keepRef = useRef<HTMLInputElement>(null);
  const maxRef = useRef<HTMLInputElement>(null);
  const minRef = useRef<HTMLInputElement>(null);
  // 1008 号惯例：响应竞态守卫（seq latest-wins），旧报告晚到不得覆盖。
  const seqRef = useRef(0);

  const base = `/api/v1/books/${bookId}/versions/stats`;

  const loadStats = useCallback(async () => {
    const seq = ++seqRef.current;
    setLoading(true);
    setNotice(null);
    try {
      const query =
        `?keepRecent=${encodeURIComponent(keepRef.current?.value ?? "")}` +
        `&maxPerChapter=${encodeURIComponent(maxRef.current?.value ?? "")}` +
        `&minKeepPerChapter=${encodeURIComponent(minRef.current?.value ?? "")}`;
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
  }, [base]);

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
              "统计各章版本文件的占用与可清理空间；本报告只读，不会删除任何文件。",
              "Per-chapter version storage and reclaimable space; this report is read-only and deletes nothing.",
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
              disabled={loading}
              data-testid="retention-compute"
              className="px-4 py-2 text-xs rounded-lg bg-primary/10 text-primary font-medium disabled:opacity-50 cursor-pointer"
            >
              {loading ? tr("统计中…", "Computing…") : tr("统计", "Compute")}
            </button>
          </div>
          {notice && <p className={`text-xs ${notice.error ? "text-destructive" : "text-primary"}`}>{notice.text}</p>}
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
