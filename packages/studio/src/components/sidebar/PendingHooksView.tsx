import { useState } from "react";
import { HOOK_KIND_IDS, hookKindLabel, type HookKind } from "@actalk/inkos-core/utils/hook-kind";
import { cn } from "../../lib/utils";
import { tr } from "../../lib/app-language";
import { parsePendingHooks } from "../../lib/truth-display";
interface PendingHooksViewProps {
  readonly content: string;
}

const HOOK_TYPE_COLOR: Record<string, string> = {
  "主线伏笔": "bg-amber-500/15 text-amber-600 dark:text-amber-400",
  "角色前置": "bg-emerald-500/15 text-emerald-600 dark:text-emerald-400",
  "情感线伏笔": "bg-pink-500/15 text-pink-600 dark:text-pink-400",
  "次要伏笔": "bg-blue-500/15 text-blue-600 dark:text-blue-400",
};

// R23/396 号：7 类规范分类徽标配色（与旧自由文本 type 徽标并排，互不替代）。
const HOOK_KIND_COLOR: Record<HookKind, string> = {
  promise: "bg-amber-500/15 text-amber-600 dark:text-amber-400",
  suspense: "bg-violet-500/15 text-violet-600 dark:text-violet-400",
  crisis: "bg-red-500/15 text-red-600 dark:text-red-400",
  artifact: "bg-lime-500/15 text-lime-600 dark:text-lime-400",
  information: "bg-sky-500/15 text-sky-600 dark:text-sky-400",
  emotion: "bg-pink-500/15 text-pink-600 dark:text-pink-400",
  worldview: "bg-teal-500/15 text-teal-600 dark:text-teal-400",
};

function hookTypeColor(type: string): string {
  return HOOK_TYPE_COLOR[type] ?? "bg-zinc-500/15 text-zinc-600 dark:text-zinc-400";
}

// 996 号：筛选态 localStorage 持久化——本组件挂在 ContextDock 的
// `visible` 条件渲染下（ContextDock:96 `if (!visible) return null`），dock
// 开合或 ArtifactView 重拉（loading 分支替换）都会卸载重建本组件，内部
// useState 重置导致「点筛选后列表还原全量」（987 走查备案：首轮点击后
// ~800ms 还原全量）。持久化对齐仓库 UI 偏好惯例（usePanelWidth 的
// DOCK_WIDTH_STORAGE_KEY 同形）。SSR（renderToString 测试）下 localStorage
// 未定义 → typeof 卫兵回落 "all"。
const HOOKS_KIND_FILTER_STORAGE_KEY = "inkos.hooksKindFilter";

function loadKindFilter(): HookKind | "all" {
  try {
    if (typeof localStorage === "undefined") return "all";
    const raw = localStorage.getItem(HOOKS_KIND_FILTER_STORAGE_KEY);
    if (raw === null || raw === "all") return "all";
    return (HOOK_KIND_IDS as readonly string[]).includes(raw) ? (raw as HookKind) : "all";
  } catch {
    return "all";
  }
}

function saveKindFilter(value: HookKind | "all"): void {
  try {
    if (typeof localStorage === "undefined") return;
    localStorage.setItem(HOOKS_KIND_FILTER_STORAGE_KEY, value);
  } catch {
    // 隐私模式/配额满：筛选态回退为会话内态，不影响主功能
  }
}

// Renders pending_hooks.md (a 14-column tracking table) as browsable cards:
// the actual foreshadow text up front, with kind / type / core / payoff as
// small tags, plus a kind filter (R23/396 号 — 选择器按分类筛选子集).
// Bookkeeping columns (half-life, dependencies, …) are intentionally dropped.
export function PendingHooksView({ content }: PendingHooksViewProps) {
  const hooks = parsePendingHooks(content);
  const [kindFilter, setKindFilterState] = useState<HookKind | "all">(loadKindFilter);
  const setKindFilter = (value: HookKind | "all") => {
    setKindFilterState(value);
    saveKindFilter(value);
  };

  // 台账里实际出现的分类（保持词表序）——空类不占筛选位。
  const presentKinds = HOOK_KIND_IDS.filter((kind) =>
    hooks.some((hook) => hook.kind === kind),
  );
  const visibleHooks = kindFilter === "all"
    ? hooks
    : hooks.filter((hook) => hook.kind === kindFilter);

  if (hooks.length === 0) {
    return (
      <p className="text-[14px] leading-6 text-muted-foreground/60 italic">
        {tr("还没有埋下伏笔。", "No foreshadowing planted yet.")}
      </p>
    );
  }
  return (
    <div className="flex flex-col gap-2">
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
      {visibleHooks.map((hook) => (
        <div key={hook.id} className="rounded-lg bg-secondary/30 px-3 py-2.5">
          <div className="flex items-center gap-1.5 mb-1.5 flex-wrap">
            {hook.status === "deferred" && (
              <span className="text-[12px] px-1.5 py-0.5 rounded-full bg-zinc-500/10 text-muted-foreground">
                {tr("种子", "Seed")}
              </span>
            )}
            {(hook.status === "open" || hook.status === "progressing") && (
              <span className="text-[12px] px-1.5 py-0.5 rounded-full bg-emerald-500/15 text-emerald-600 dark:text-emerald-400">
                {tr("活跃", "Active")}
              </span>
            )}
            {/* 814 号：终态徽标补全——resolved（已兑现）/ superseded（805 号撤回：前提被作者
                修订明确撤回，保留原文+依据供历史查证，不再是活跃正典或未来承诺）。此前两态
                无标，与 open 外观无差。 */}
            {hook.status === "resolved" && (
              <span className="text-[12px] px-1.5 py-0.5 rounded-full bg-sky-500/15 text-sky-600 dark:text-sky-400">
                {tr("已回收", "Resolved")}
              </span>
            )}
            {hook.status === "superseded" && (
              <span className="text-[12px] px-1.5 py-0.5 rounded-full bg-zinc-500/15 text-muted-foreground line-through decoration-muted-foreground/60">
                {tr("已撤回", "Withdrawn")}
              </span>
            )}
            {hook.kind && (
              <span className={cn("text-[12px] px-1.5 py-0.5 rounded-full", HOOK_KIND_COLOR[hook.kind])}>
                {tr(hookKindLabel(hook.kind, "zh"), hookKindLabel(hook.kind, "en"))}
              </span>
            )}
            {hook.type && (
              <span className={cn("text-[12px] px-1.5 py-0.5 rounded-full", hookTypeColor(hook.type))}>
                {hook.type}
              </span>
            )}
            {hook.payoff && (
              <span className="text-[12px] text-muted-foreground/50 ml-auto">{tr("回收", "Payoff")} · {hook.payoff}</span>
            )}
            {/* R119/1819 号：计划预计回收章号徽标（纯展示；逾期判定与标色在
                承诺账本卡片 PromiseTimelineCard——那边有权威 currentChapter）。 */}
            {hook.expectedPayoffChapter !== undefined && (
              <span className="text-[12px] px-1.5 py-0.5 rounded-full bg-violet-500/10 text-violet-600 dark:text-violet-400">
                {tr(`预计第 ${hook.expectedPayoffChapter} 章回收`, `Payoff by ch. ${hook.expectedPayoffChapter}`)}
              </span>
            )}
          </div>
          {/* 814 号：whitespace-pre-line——撤回 notes 形态为「既有 + 换行 + 依据」（811/812 号
              解析侧已把 <br> 还原为换行），按行展示；已撤回条目正文弱化。
              832 号：superseded 时拆分首行（原文前提 划线）与撤回依据（弱化前缀），使作者
              一眼区分「被撤回的前提」与「撤回理由」。 */}
          {hook.status === "superseded" && hook.content.includes("\n") ? (
            <div className="text-[15px] leading-7 font-['SimSun','Songti_SC','STSong',serif]">
              <p className="line-through decoration-muted-foreground/60 text-muted-foreground/70">
                {hook.content.split("\n")[0]}
              </p>
              {hook.content.split("\n").slice(1).map((line, idx) => (
                <p key={idx} className="text-[13px] text-muted-foreground/60 leading-5">
                  ↳ {line}
                </p>
              ))}
            </div>
          ) : (
            <p
              className={cn(
                "text-[15px] leading-7 font-['SimSun','Songti_SC','STSong',serif] whitespace-pre-line",
                hook.status === "superseded" ? "text-muted-foreground/70" : "text-foreground",
              )}
            >
              {hook.content}
            </p>
          )}
        </div>
      ))}
    </div>
  );
}
