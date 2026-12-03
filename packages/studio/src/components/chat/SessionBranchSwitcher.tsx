import { useCallback, useState } from "react";
import { GitBranch, History, Loader2, RotateCcw } from "lucide-react";
import { fetchJson } from "../../hooks/use-api";
import { useChatStore } from "../../store/chat";
import type {
  RollbackTurnResult,
  SessionBranchPoint,
  SessionBranchPointsResponse,
} from "../../store/chat/types";
import { ConfirmDialog } from "../ConfirmDialog";
import { getAppLanguage, tr } from "../../lib/app-language";
import { formatRelativeTime } from "../../lib/intl-format";

/**
 * R36 分支切换器（638 号）：消费 GET /sessions/:id/branches 与
 * POST /sessions/:id/branch（637 号双端 REST）。挂在聊天输入状态条上——
 * 分支点 = 已提交轮的收尾提交点，切换 = head 指针移动（append-only，
 * 弃用路径零删改、可切回），成功后 store 重拉详情，active 链投影立即生效。
 */

function formatRelative(timestamp: number): string {
  // R73/1756 号：手写档位改走 Intl.RelativeTimeFormat 单源（zh「3分钟前」/
  // en "3 minutes ago"；30 天外封顶落日期时间——相对值失去直觉价值）。
  return formatRelativeTime(timestamp, Date.now(), getAppLanguage());
}

function previewText(point: SessionBranchPoint, isZh: boolean): string {
  const oneLine = point.preview.trim().replace(/\s+/g, " ");
  if (!oneLine) return isZh ? "（无文本预览）" : "(no text preview)";
  return oneLine.length > 42 ? `${oneLine.slice(0, 42)}…` : oneLine;
}

export function SessionBranchSwitcher({
  sessionId,
  isDraft,
  disabled,
  isZh,
}: {
  readonly sessionId: string | null;
  readonly isDraft: boolean;
  readonly disabled: boolean;
  readonly isZh: boolean;
}) {
  const branchSession = useChatStore((s) => s.branchSession);
  const rollbackTurn = useChatStore((s) => s.rollbackTurn);
  const [open, setOpen] = useState(false);
  const [loading, setLoading] = useState(false);
  const [loadFailed, setLoadFailed] = useState(false);
  const [points, setPoints] = useState<ReadonlyArray<SessionBranchPoint>>([]);
  const [branchCount, setBranchCount] = useState(0);
  const [confirmTarget, setConfirmTarget] = useState<SessionBranchPoint | null>(null);
  const [switching, setSwitching] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // R87 批三（1765 号）：「回到本轮之前」含文件字节面还原——独立确认态与
  // 结果备案（还原数/降级清单），与「仅切分支」互不混用。
  const [rollbackTarget, setRollbackTarget] = useState<SessionBranchPoint | null>(null);
  const [rolling, setRolling] = useState(false);
  const [rollbackNotice, setRollbackNotice] = useState<string | null>(null);

  // 显示轮号 k（1 基，降序条目）→ turnIndex = k-1（0 基轮锚序：撤销该轮
  // 及其后全部轮次）。
  const turnIndexOf = (point: SessionBranchPoint): number =>
    Math.max(0, points.findIndex((candidate) => candidate.seq === point.seq));

  const loadPoints = useCallback(async (targetId: string) => {
    setLoading(true);
    setLoadFailed(false);
    try {
      const data = await fetchJson<SessionBranchPointsResponse>(
        `/sessions/${encodeURIComponent(targetId)}/branches`,
      );
      // 新轮在前（seq 降序）——最近对话离用户操作意图最近。
      setPoints([...data.points].sort((a, b) => b.seq - a.seq));
      setBranchCount(data.branchCount);
    } catch {
      setLoadFailed(true);
      setPoints([]);
    } finally {
      setLoading(false);
    }
  }, []);

  const toggleOpen = () => {
    const next = !open;
    setOpen(next);
    setError(null);
    if (next && sessionId) void loadPoints(sessionId);
  };

  const handleConfirmSwitch = async () => {
    if (!sessionId || !confirmTarget) return;
    setSwitching(true);
    setError(null);
    try {
      await branchSession(sessionId, confirmTarget.seq);
      setConfirmTarget(null);
      setOpen(false);
      setPoints([]);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      setConfirmTarget(null);
    } finally {
      setSwitching(false);
    }
  };

  // R87 批三：「回到本轮之前（含文件还原）」——rollback-turn execute:true。
  // 成功后强替重拉已在 store action 内完成；面板重拉分支点并展示文件面备案。
  const formatRollbackNotice = (result: RollbackTurnResult, isZh: boolean): string => {
    if (result.filesRolledBack === false) {
      return isZh ? "已回到该轮之前（对话）。" : "Rolled back (conversation only).";
    }
    const base = isZh
      ? `已回到该轮之前：还原 ${result.filesRolledBack} 个章文件。`
      : `Rolled back: restored ${result.filesRolledBack} chapter file(s).`;
    const skips = (result.fileActions ?? []).filter((action) => action.action === "skip");
    const unrestorable = result.unrestorableMutations ?? [];
    const parts: string[] = [];
    if (skips.length > 0) {
      const skipText = skips
        .map((action) => (
          action.reason === "no-versions"
            ? (isZh ? `第${action.chapterNumber}章无版本可还原` : `ch.${action.chapterNumber} no versions`)
            : (isZh ? `第${action.chapterNumber}章${action.reason}` : `ch.${action.chapterNumber} ${action.reason}`)
        ))
        .join(isZh ? "、" : ", ");
      parts.push(isZh ? `未还原：${skipText}` : `not restored: ${skipText}`);
    }
    if (unrestorable.length > 0) {
      const unrestorableText = unrestorable
        .map((item) => `${item.tool}×${item.count}`)
        .join(isZh ? "、" : ", ");
      parts.push(isZh ? `无版本链改动（未还原）：${unrestorableText}` : `no version chain (not restored): ${unrestorableText}`);
    }
    return parts.length === 0 ? base : `${base}${isZh ? "；" : "; "}${parts.join(isZh ? "；" : "; ")}`;
  };

  const handleConfirmRollback = async () => {
    if (!sessionId || !rollbackTarget) return;
    setRolling(true);
    setError(null);
    setRollbackNotice(null);
    try {
      const result = await rollbackTurn(sessionId, turnIndexOf(rollbackTarget));
      setRollbackNotice(formatRollbackNotice(result, isZh));
      setRollbackTarget(null);
      await loadPoints(sessionId);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      setRollbackTarget(null);
    } finally {
      setRolling(false);
    }
  };

  if (!sessionId || isDraft) return null;

  // 「当前」= 在链点位中 seq 最大者（head 至少推进到它；其后的元事件不改写对话）。
  const currentSeq = points.reduce<number | null>(
    (acc, point) => (point.onActiveChain && (acc === null || point.seq > acc) ? point.seq : acc),
    null,
  );

  return (
    <div className="relative" data-slot="session-branch-switcher">
      <button
        type="button"
        data-slot="session-branch-trigger"
        onClick={toggleOpen}
        disabled={disabled}
        className={`flex items-center gap-1.5 rounded-md px-2 py-1.5 text-xs font-medium transition-colors disabled:opacity-40 ${
          open ? "bg-primary/10 text-primary" : "text-muted-foreground/70 hover:bg-muted hover:text-primary"
        }`}
        title={isZh ? "对话分支：回到某一轮重开" : "Conversation branches: rewind to a round"}
        aria-label={isZh ? "对话分支" : "Conversation branches"}
      >
        <GitBranch size={13} />
        {branchCount > 0 ? <span data-slot="session-branch-count">{branchCount}</span> : null}
      </button>

      {open ? (
        <div
          data-slot="session-branch-panel"
          className="absolute bottom-[calc(100%+10px)] right-0 z-40 w-80 overflow-hidden rounded-2xl border border-border/60 bg-card/95 shadow-2xl backdrop-blur"
        >
          <div className="border-b border-border/40 px-4 py-3">
            <div className="flex items-center gap-2 text-sm font-bold">
              <History size={14} className="text-primary" />
              {isZh ? "对话分支" : "Conversation branches"}
            </div>
            <p className="mt-0.5 text-xs leading-5 text-muted-foreground">
              {isZh
                ? "回到某一轮结束的位置继续；之后的对话不会删除，可随时切回。"
                : "Rewind to the end of any round; later turns are kept and can be restored."}
            </p>
          </div>
          <div className="max-h-[300px] overflow-y-auto p-2">
            {loading ? (
              <div className="flex items-center justify-center gap-2 px-2 py-6 text-sm text-muted-foreground">
                <Loader2 size={14} className="animate-spin" />
                {isZh ? "加载分支点..." : "Loading branch points..."}
              </div>
            ) : loadFailed ? (
              <div className="px-2 py-6 text-center text-sm text-muted-foreground">
                {isZh ? "分支点加载失败。" : "Failed to load branch points."}
              </div>
            ) : points.length === 0 ? (
              <div className="px-2 py-6 text-center text-sm text-muted-foreground">
                {isZh ? "还没有已完成的对话轮。" : "No committed rounds yet."}
              </div>
            ) : (
              points.map((point, index) => {
                const isCurrent = point.seq === currentSeq;
                return (
                  <div
                    key={point.seq}
                    className={`rounded-xl border transition-all ${
                      isCurrent
                        ? "border-primary/40 bg-primary/5"
                        : "border-transparent hover:border-primary/30 hover:bg-secondary/35"
                    }`}
                  >
                    <button
                      type="button"
                      data-slot="session-branch-point"
                      disabled={isCurrent || switching}
                      onClick={() => setConfirmTarget(point)}
                      className="w-full rounded-xl px-3 py-2 text-left disabled:cursor-default"
                    >
                      <div className="flex items-center gap-2">
                        <span className="text-xs font-semibold text-foreground">
                          {isZh ? `第 ${points.length - index} 轮` : `Round ${points.length - index}`}
                        </span>
                        {isCurrent ? (
                          <span
                            data-slot="session-branch-current"
                            className="rounded-full bg-primary/15 px-2 py-0.5 text-[10px] font-bold uppercase tracking-wide text-primary"
                          >
                            {isZh ? "当前" : "current"}
                          </span>
                        ) : !point.onActiveChain ? (
                          <span
                            data-slot="session-branch-abandoned"
                            className="rounded-full bg-secondary px-2 py-0.5 text-[10px] font-medium text-muted-foreground"
                          >
                            {isZh ? "已弃用分支" : "abandoned"}
                          </span>
                        ) : null}
                        <span className="ml-auto shrink-0 text-[11px] text-foreground/70">
                          {formatRelative(point.timestamp)}
                        </span>
                      </div>
                      <p className="mt-0.5 truncate text-xs leading-5 text-muted-foreground">
                        {previewText(point, isZh)}
                      </p>
                    </button>
                    <button
                      type="button"
                      data-slot="session-rollback-turn"
                      disabled={rolling || switching}
                      onClick={() => setRollbackTarget(point)}
                      title={isZh
                        ? "撤销该轮及其后的对话，并把章文件字节面还原到该轮之前（章版本链写回；无法还原的改动会逐条列出）"
                        : "Revoke this round and later ones; restore chapter files to their state before it (via the version chain; unrestorable changes are listed)"}
                      className="mx-3 mb-2 flex items-center gap-1 rounded-lg bg-secondary/50 px-2 py-1 text-[11px] font-medium text-foreground/70 transition-colors hover:bg-primary/10 hover:text-primary disabled:opacity-40"
                    >
                      <RotateCcw size={11} />
                      {isZh ? `回到第 ${points.length - index} 轮之前（含文件还原）` : `Restore files to before round ${points.length - index}`}
                    </button>
                  </div>
                );
              })
            )}
            {rollbackNotice ? (
              <div className="mt-1 rounded-xl bg-primary/10 px-3 py-2 text-xs text-primary" data-slot="session-rollback-notice">
                {rollbackNotice}
              </div>
            ) : null}
            {error ? (
              <div className="mt-1 rounded-xl bg-destructive/10 px-3 py-2 text-xs text-destructive" data-slot="session-branch-error">
                {error}
              </div>
            ) : null}
          </div>
        </div>
      ) : null}

      <ConfirmDialog
        open={confirmTarget !== null}
        title={isZh ? "切换对话分支" : "Switch branch"}
        message={
          confirmTarget
            ? (isZh
              ? `回到「${previewText(confirmTarget, isZh)}」之后继续对话？之后的轮次不会删除，随时可从本面板切回。`
              : `Continue from "${previewText(confirmTarget, isZh)}"? Later turns are kept and can be restored anytime.`)
            : ""
        }
        confirmLabel={isZh ? "切到此分支" : "Switch"}
        cancelLabel={isZh ? "取消" : "Cancel"}
        onConfirm={() => void handleConfirmSwitch()}
        onCancel={() => { if (!switching) setConfirmTarget(null); }}
      />

      <ConfirmDialog
        open={rollbackTarget !== null}
        title={isZh ? "回到本轮之前（含文件还原）" : "Restore to before this round (with files)"}
        message={
          rollbackTarget
            ? (isZh
              ? `撤销第 ${points.findIndex((candidate) => candidate.seq === rollbackTarget.seq) + 1} 轮及其后的全部对话（不删除、可切回），并把章文件字节面还原到该轮之前：章文件从版本链写回；无版本可还原的改动会逐条列出、不会静默跳过。`
              : `Revoke round ${points.findIndex((candidate) => candidate.seq === rollbackTarget.seq) + 1} and later (kept, switchable), and restore chapter files to their state before it: chapters are written back from the version chain; unrestorable changes are listed explicitly.`)
            : ""
        }
        confirmLabel={isZh ? "回退并还原文件" : "Roll back and restore"}
        cancelLabel={isZh ? "取消" : "Cancel"}
        onConfirm={() => void handleConfirmRollback()}
        onCancel={() => { if (!rolling) setRollbackTarget(null); }}
      />
    </div>
  );
}
