import { useEffect, useState } from "react";
import { HOOK_KIND_IDS, hookKindLabel, type HookKind } from "@actalk/inkos-core/utils/hook-kind";
// 822 号：条目类型单一真源（此前本地接口与 core PromiseTimelineEntry 物理拷贝——
// 821 加 withdrawn 时需手工双写同步，即 816 教训的类型版）。
import type { PromiseTimelineEntry } from "@actalk/inkos-core/utils/promise-ledger";
import { cn } from "../lib/utils";
import { fetchJson } from "../hooks/use-api";
import { tr } from "../lib/app-language";

interface PacingDebt {
  readonly hookId: string;
  readonly stalledChapters: number;
  readonly expectedPayoff: string;
}

interface WeakHookRun {
  readonly fromChapter: number;
  readonly toChapter: number;
  readonly length: number;
}

interface PromisesPayload {
  readonly timeline: ReadonlyArray<PromiseTimelineEntry>;
  readonly pacingDebts: ReadonlyArray<PacingDebt>;
  readonly weakRuns: { runs: ReadonlyArray<WeakHookRun>; longestRun: number };
  readonly currentChapter: number;
}

// R119/1819 号：预计回收章逾期态配色（活跃伏笔才判逾期；终态/延后不标）。
const PAUSED_OR_TERMINAL_PROMISE_STATES = new Set(["fulfilled", "withdrawn"]);

function payoffChapterBadge(entry: PromiseTimelineEntry): {
  readonly label: string;
  readonly overdue: boolean;
} | null {
  if (typeof entry.expectedPayoffChapter !== "number" || entry.expectedPayoffChapter < 1) {
    return null;
  }
  if (PAUSED_OR_TERMINAL_PROMISE_STATES.has(entry.state)) return null;
  // R119/1820 审查轮（F5）：红档锚 timeline 的 `state === "overdue"` 而非自算
  // `currentChapter >= chapter`——state 判定在钩子级已豁免终态，且延后（deferred）
  // 钩子投影为 open/advancing：主动延后是写作决策，不得标红「已过期」（与
  // hook_health 告警豁免 deferred 的语义对齐）；自算还隐含用 payload 级
  // currentChapter 二次推断、与 state 判定口径分叉的隐患。
  // R119/1820 审查轮（F5）：红档锚 timeline 的 `state === "overdue"` 而非自算
  // `currentChapter >= chapter`——state 判定在钩子级已豁免终态，且延后（deferred）
  // 钩子投影为 open/advancing：主动延后是写作决策，不得标红「已过期」（与
  // hook_health 告警豁免 deferred 的语义对齐）；自算还隐含用 payload 级
  // currentChapter 二次推断、与 state 判定口径分叉的隐患。
  const overdue = entry.state === "overdue";
  return {
    label: tr(
      `预计第 ${entry.expectedPayoffChapter} 章回收`,
      `Payoff by ch. ${entry.expectedPayoffChapter}`,
    ),
    overdue,
  };
}

const STATE_STYLE: Record<PromiseTimelineEntry["state"], string> = {
  overdue: "bg-red-500/10 text-red-600",
  open: "bg-muted text-muted-foreground",
  advancing: "bg-sky-500/10 text-sky-600",
  fulfilled: "bg-emerald-500/10 text-emerald-600",
  // 818 号：撤回=历史信息（弱化+删除线，与 PendingHooksView superseded 徽标同风格）。
  withdrawn: "bg-zinc-500/15 text-muted-foreground line-through decoration-muted-foreground/60",
};

const STATE_LABEL: Record<PromiseTimelineEntry["state"], { zh: string; en: string }> = {
  overdue: { zh: "已逾期", en: "Overdue" },
  open: { zh: "已开启", en: "Opened" },
  advancing: { zh: "推进中", en: "Advancing" },
  fulfilled: { zh: "已兑付", en: "Fulfilled" },
  withdrawn: { zh: "已撤回", en: "Withdrawn" },
};

// R23/396 号：7 类规范分类徽标配色（与 PendingHooksView 同映射）。
const HOOK_KIND_COLOR: Record<HookKind, string> = {
  promise: "bg-amber-500/15 text-amber-600 dark:text-amber-400",
  suspense: "bg-violet-500/15 text-violet-600 dark:text-violet-400",
  crisis: "bg-red-500/15 text-red-600 dark:text-red-400",
  artifact: "bg-lime-500/15 text-lime-600 dark:text-lime-400",
  information: "bg-sky-500/15 text-sky-600 dark:text-sky-400",
  emotion: "bg-pink-500/15 text-pink-600 dark:text-pink-400",
  worldview: "bg-teal-500/15 text-teal-600 dark:text-teal-400",
};

/**
 * G10/338 号：承诺账本运营视图（书籍详情挂载）。
 * 节奏债告警（core hook 搁置超 N 章）+ 连续弱钩段 + 承诺时间线
 * （开启/推进/兑付状态投影）。全空时整卡不渲染。
 */
export function PromiseTimelineCard({ bookId }: { bookId: string }) {
  const [payload, setPayload] = useState<PromisesPayload | null>(null);
  // R23/396 号：timeline 按类过滤（"all" = 不筛）。
  const [kindFilter, setKindFilter] = useState<HookKind | "all">("all");

  useEffect(() => {
    let cancelled = false;
    fetchJson<PromisesPayload>(`/books/${encodeURIComponent(bookId)}/promises`)
      .then((r) => {
        if (!cancelled) setPayload(r);
      })
      .catch(() => {
        if (!cancelled) setPayload(null);
      });
    return () => {
      cancelled = true;
    };
  }, [bookId]);

  if (!payload) return null;
  const { timeline, pacingDebts, weakRuns } = payload;
  if (timeline.length === 0 && pacingDebts.length === 0) return null;

  // 台账里实际出现的分类（保持词表序）——空类不占筛选位。
  const presentKinds = HOOK_KIND_IDS.filter((kind) =>
    timeline.some((entry) => entry.kind === kind),
  );
  const visibleTimeline = kindFilter === "all"
    ? timeline
    : timeline.filter((entry) => entry.kind === kindFilter);

  return (
    <div className="rounded-lg border border-border/60 p-4 space-y-3">
      <h3 className="text-xs font-bold uppercase tracking-wider text-muted-foreground">
        {tr("承诺账本", "Promise ledger")}
      </h3>

      {presentKinds.length > 1 && (
        <div className="flex flex-wrap items-center gap-1.5">
          <button
            type="button"
            onClick={() => setKindFilter("all")}
            className={cn(
              "text-[12px] px-2 py-0.5 rounded-full transition-colors",
              kindFilter === "all"
                ? "bg-foreground text-background"
                : "bg-secondary/60 text-muted-foreground hover:bg-secondary",
            )}
          >
            {tr("全部", "All")}
          </button>
          {presentKinds.map((kind) => (
            <button
              key={kind}
              type="button"
              onClick={() => setKindFilter(kindFilter === kind ? "all" : kind)}
              className={cn(
                "text-[12px] px-2 py-0.5 rounded-full transition-colors",
                kindFilter === kind
                  ? HOOK_KIND_COLOR[kind]
                  : "bg-secondary/60 text-muted-foreground hover:bg-secondary",
              )}
            >
              {tr(hookKindLabel(kind, "zh"), hookKindLabel(kind, "en"))}
            </button>
          ))}
        </div>
      )}

      {pacingDebts.length > 0 && (
        <div className="space-y-1">
          {pacingDebts.map((debt) => (
            <div key={debt.hookId} className="text-xs text-red-600 flex flex-wrap items-center gap-1.5">
              <span className="font-bold">{tr("节奏债", "Pacing debt")}</span>
              <span>{debt.hookId}</span>
              <span className="text-muted-foreground">
                {tr("核心承诺已搁置", "core promise stalled")} {debt.stalledChapters} {tr("章", "ch.")}
                {debt.expectedPayoff ? ` · ${tr("期望", "expect")} ${debt.expectedPayoff}` : ""}
              </span>
            </div>
          ))}
        </div>
      )}

      {weakRuns.longestRun > 0 && (
        <div className="text-xs text-amber-600 flex flex-wrap items-center gap-1.5">
          <span className="font-bold">{tr("连续弱钩", "Weak-hook run")}</span>
          {weakRuns.runs.map((run) => (
            <span key={`${run.fromChapter}-${run.toChapter}`} className="bg-amber-500/10 px-2 py-0.5 rounded-full">
              {tr("第", "Ch.")} {run.fromChapter}–{run.toChapter} {tr("章", "")} ({run.length})
            </span>
          ))}
        </div>
      )}

      <ul className="space-y-1.5">
        {visibleTimeline.map((entry) => (
          <li key={entry.hookId} className="flex flex-wrap items-center gap-2 text-xs">
            <span className={`px-2 py-0.5 rounded-full font-bold ${STATE_STYLE[entry.state]}`}>
              {tr(STATE_LABEL[entry.state].zh, STATE_LABEL[entry.state].en)}
            </span>
            <span className="font-medium text-foreground">{entry.hookId}</span>
            {entry.kind && (
              <span className={cn("px-1.5 py-0.5 rounded-full", HOOK_KIND_COLOR[entry.kind])}>
                {tr(hookKindLabel(entry.kind, "zh"), hookKindLabel(entry.kind, "en"))}
              </span>
            )}
            {entry.summary && <span className="text-muted-foreground line-clamp-1">{entry.summary}</span>}
            {(() => {
              // R119/1819 号：预计回收章徽标——到期/过期红色档，未到期中性紫档。
              const badge = payoffChapterBadge(entry);
              if (!badge) return null;
              return (
                <span
                  className={cn(
                    "text-[12px] px-1.5 py-0.5 rounded-full",
                    badge.overdue
                      ? "bg-red-500/10 text-red-600"
                      : "bg-violet-500/10 text-violet-600",
                  )}
                >
                  {badge.label}
                </span>
              );
            })()}
            <span className="text-muted-foreground/70">
              {tr("开启", "opened")} {entry.openedAt || "—"}
              {entry.lastAdvancedAt !== undefined && ` · ${tr("推进", "advanced")} ${entry.lastAdvancedAt}`}
              {entry.expectedPayoff && ` · ${tr("期望", "expect")} ${entry.expectedPayoff}`}
            </span>
          </li>
        ))}
      </ul>
    </div>
  );
}
