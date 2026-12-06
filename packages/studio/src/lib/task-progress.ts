/**
 * R109/1795 号：长任务无进展等待面的判据表与纯派生（1788 深化四 §3.1–§3.3）。
 *
 * 本模块是「有效信号」判据的唯一事实源（§3.2 判据表）：
 * | 信号                    | 有效 | 条件 |
 * | `ping`                  | 否   | 永不（连接保活不是进展） |
 * | `llm:progress`          | 是   | `totalChars` 比已观测值大（服务端墙钟定时器无新字也发，`elapsedMs` 增长不是信号） |
 * | `draft:delta`           | 是   | 文本非空 |
 * | `thinking:delta`        | 是   | 文本非空（与 draft:delta 同族：用户可见的输出） |
 * | `log`、`tool:start/end` | 是   | 总是 |
 * | 各类 `*:start/complete` | 是   | 总是 |
 * | `context:compression`   | 是   | 总是 |
 * | `*:error`               | 否   | 终态，转失败面（等待行消失） |
 * 未列名事件不是信号（闭集保守：未知事件不打断等待判定）。
 *
 * 停顿三态的文案（§3.3，只陈述观察到的事实）：
 * 1 尚未收到任何输出——自本步开始计时；
 * 2 有过输出后停顿——自最近一次有效信号计时；
 * 3 有阶段叙事但没有输出信号。
 *
 * 阈值分界面（§3.1）：批二（1796 号）服务端节奏 10s + 首字信号落地后，
 * 两界面统一 15 秒（节奏加余量；旧书籍页 45s 为 30s 节奏的过渡值）。
 */

export const TASK_STALL_THRESHOLD_CHAT_MS = 15_000;
export const TASK_STALL_THRESHOLD_BOOK_MS = 15_000;

export type TaskSignalKind =
  | "progress"
  | "text"
  | "thinking"
  | "log"
  | "tool"
  | "phase"
  | "compression"
  | "ping"
  | "terminal"
  | "unknown";

/** 运行中任务卡上的信号锚（客户端接收时刻，非服务端墙钟）。 */
export interface TaskProgressSnapshot {
  readonly at: number;
  readonly kind: TaskSignalKind;
  /** 已观测到的最大 totalChars（判据表的比较基线）。 */
  readonly chars: number;
  /** 是否出现过「输出」信号（progress 增字 / 文本增量）。 */
  readonly hasOutput: boolean;
  /** 是否出现过阶段叙事（log/tool/phase/compression）。 */
  readonly hasPhaseNarrative: boolean;
  /**
   * R109/1796 号：服务端记录的最近一次产出时刻（epoch ms，服务端墙钟）。
   * 「stalled-after-output」文案锚以它为准（§3.3 批二：距最近一次有效输出，
   * 不依赖事件到达时刻）；null=尚未收到产出时刻证据。
   */
  readonly lastOutputAt: number | null;
}

/** SSE 事件名 → 判据表行。未列名事件 → `unknown`（不是信号）。 */
export function classifyTaskEvent(event: string): TaskSignalKind {
  if (event === "llm:progress") return "progress";
  if (event === "draft:delta") return "text";
  if (event === "thinking:delta") return "thinking";
  if (event === "log") return "log";
  if (event === "tool:start" || event === "tool:end") return "tool";
  if (event === "context:compression") return "compression";
  if (event === "ping") return "ping";
  if (event.endsWith(":error")) return "terminal";
  if (event.endsWith(":start") || event.endsWith(":complete")) return "phase";
  return "unknown";
}

function isNarrative(kind: TaskSignalKind): boolean {
  return kind === "log" || kind === "tool" || kind === "phase" || kind === "compression";
}

/** 推进到 kind 信号（对 log/tool/phase/compression 恒有效；调用方先过判据表）。 */
export function advanceSignal(
  previous: TaskProgressSnapshot | undefined,
  at: number,
  kind: TaskSignalKind,
  patch: { readonly chars?: number; readonly output?: boolean; readonly lastOutputAt?: number | null } = {},
): TaskProgressSnapshot {
  const patchedLastOutputAt = patch.lastOutputAt === undefined
    ? previous?.lastOutputAt ?? null
    : patch.lastOutputAt;
  return {
    at,
    kind,
    chars: Math.max(previous?.chars ?? 0, patch.chars ?? previous?.chars ?? 0),
    hasOutput: (previous?.hasOutput ?? false) || (patch.output ?? false),
    hasPhaseNarrative: (previous?.hasPhaseNarrative ?? false) || isNarrative(kind),
    lastOutputAt: patchedLastOutputAt,
  };
}

/**
 * `llm:progress` 的信号判定（store 路用）：`totalChars` 未增加 → 原样返回
 * （undefined 保持 undefined）——ping 语义从这里开始就进不来。
 * `lastOutputAt`（服务端产出时刻）随增字事件携带（等值事件不推进信号锚，
 * 但其 lastOutputAt 若更新也并入——见 deriveTaskProgress 同款口径）。
 */
export function progressSignalFrom(
  previous: TaskProgressSnapshot | undefined,
  at: number,
  totalChars: number,
  lastOutputAt?: unknown,
): TaskProgressSnapshot | undefined {
  const serverLastOutputAt = typeof lastOutputAt === "number" && Number.isFinite(lastOutputAt)
    ? lastOutputAt
    : null;
  if (Number.isFinite(totalChars) && totalChars > (previous?.chars ?? 0)) {
    return advanceSignal(previous, at, "progress", {
      chars: totalChars,
      output: true,
      lastOutputAt: serverLastOutputAt ?? previous?.lastOutputAt ?? null,
    });
  }
  // 等值遥测不推进信号锚，但服务端产出时刻证据仍并入（重连后锚修复）。
  if (previous && serverLastOutputAt !== null && serverLastOutputAt !== previous.lastOutputAt) {
    return { ...previous, lastOutputAt: serverLastOutputAt };
  }
  return previous;
}

/** 叙事类信号（log/tool/compression）恒有效。 */
export function narrativeSignalFrom(
  previous: TaskProgressSnapshot | undefined,
  at: number,
  kind: "log" | "tool" | "compression",
): TaskProgressSnapshot {
  return advanceSignal(previous, at, kind);
}

/** store 快照 → 重放派生态（等待行组件的统一入参形态）。 */
export function snapshotToTaskProgressState(
  startedAt: number | null | undefined,
  snapshot: TaskProgressSnapshot | null | undefined,
): TaskProgressState {
  return {
    startedAt: startedAt ?? null,
    lastSignalAt: snapshot?.at ?? null,
    lastSignalKind: snapshot?.kind ?? null,
    chars: snapshot?.chars ?? 0,
    hasOutput: snapshot?.hasOutput ?? false,
    hasPhaseNarrative: snapshot?.hasPhaseNarrative ?? false,
    lastOutputAt: snapshot?.lastOutputAt ?? null,
    terminal: false,
  };
}

export interface TaskProgressEventInput {
  readonly event: string;
  readonly timestamp: number;
  readonly totalChars?: unknown;
  readonly text?: unknown;
  /** R109/1796 号：llm:progress 载荷的服务端产出时刻（epoch ms | null）。 */
  readonly lastOutputAt?: unknown;
}

export interface TaskProgressState {
  readonly startedAt: number | null;
  readonly lastSignalAt: number | null;
  readonly lastSignalKind: TaskSignalKind | null;
  readonly chars: number;
  readonly hasOutput: boolean;
  readonly hasPhaseNarrative: boolean;
  /** 服务端记录的最近一次产出时刻（epoch ms；null=尚无产出证据）。 */
  readonly lastOutputAt: number | null;
  readonly terminal: boolean;
}

function lastOutputAtOf(item: TaskProgressEventInput): number | null {
  return typeof item.lastOutputAt === "number" && Number.isFinite(item.lastOutputAt)
    ? item.lastOutputAt
    : null;
}

/** 全量重放派生（幂等；卸载期事件不丢——ProgressSection 999 号同款纪律）。 */
export function deriveTaskProgress(
  events: ReadonlyArray<TaskProgressEventInput>,
  startedAt?: number,
): TaskProgressState {
  let lastSignalAt: number | null = startedAt ?? null;
  let lastSignalKind: TaskSignalKind | null = null;
  let chars = 0;
  let hasOutput = false;
  let hasPhaseNarrative = false;
  let lastOutputAt: number | null = null;
  let terminal = false;
  for (const item of events) {
    const kind = classifyTaskEvent(item.event);
    if (kind === "terminal") {
      terminal = true;
      continue;
    }
    // 判据表：ping 永不、未列名事件不是信号。
    if (kind === "ping" || kind === "unknown") continue;
    let output = false;
    if (kind === "progress") {
      const value = typeof item.totalChars === "number" && Number.isFinite(item.totalChars)
        ? item.totalChars
        : 0;
      // 等值遥测不推进信号锚，但服务端产出时刻证据仍并入（重连锚修复）。
      if (value <= chars) {
        const serverAt = lastOutputAtOf(item);
        if (serverAt !== null && serverAt !== lastOutputAt) lastOutputAt = serverAt;
        continue;
      }
      chars = value;
      output = true;
      const serverAt = lastOutputAtOf(item);
      if (serverAt !== null) lastOutputAt = serverAt;
    } else if (kind === "text" || kind === "thinking") {
      if (typeof item.text !== "string" || item.text.length === 0) continue;
      output = true;
    }
    lastSignalAt = item.timestamp;
    lastSignalKind = kind;
    hasOutput = hasOutput || output;
    hasPhaseNarrative = hasPhaseNarrative || isNarrative(kind);
  }
  return {
    startedAt: startedAt ?? null,
    lastSignalAt,
    lastSignalKind,
    chars,
    hasOutput,
    hasPhaseNarrative,
    lastOutputAt,
    terminal,
  };
}

export type TaskStallKind = "no-output" | "stage-only" | "stalled-after-output";

export interface TaskStallView {
  readonly show: boolean;
  readonly kind: TaskStallKind;
  readonly waitedMs: number;
  /**
   * R109/1796 号：「距最近一次有效输出」的服务端锚（§3.3 批二——显示不依赖
   * 事件到达时刻）。null=无产出时刻证据，文案回退 waitedMs。
   */
  readonly outputWaitedMs: number | null;
}

/** 停顿判定：自最近一次有效信号（无信号则自本步开始）计时，≥ 阈值才显示。 */
export function taskStallView(
  state: TaskProgressState | null | undefined,
  nowMs: number,
  thresholdMs: number,
): TaskStallView {
  if (!state || state.terminal) {
    return { show: false, kind: "no-output", waitedMs: 0, outputWaitedMs: null };
  }
  const anchor = state.lastSignalAt ?? state.startedAt;
  if (anchor === null) {
    return { show: false, kind: "no-output", waitedMs: 0, outputWaitedMs: null };
  }
  const waitedMs = Math.max(0, nowMs - anchor);
  const outputWaitedMs = state.lastOutputAt === null
    ? null
    : Math.max(0, nowMs - state.lastOutputAt);
  if (waitedMs < thresholdMs) {
    return { show: false, kind: "no-output", waitedMs, outputWaitedMs };
  }
  const kind: TaskStallKind = state.hasOutput
    ? "stalled-after-output"
    : state.hasPhaseNarrative
      ? "stage-only"
      : "no-output";
  return { show: true, kind, waitedMs, outputWaitedMs };
}

/** 三态文案（§3.3：只陈述观察到的事实，不依赖阈值语义）。 */
export function stallCopy(view: TaskStallView): { readonly zh: string; readonly en: string } {
  // stalled-after-output 的秒数以服务端产出时刻为准（本机引擎=同时钟）；
  // 无证据时回退信号锚。
  const seconds = Math.floor((view.outputWaitedMs ?? view.waitedMs) / 1000);
  switch (view.kind) {
    case "stalled-after-output":
      return {
        zh: `最近一次输出后已停顿 ${seconds} 秒`,
        en: `Stalled for ${seconds}s since the last output`,
      };
    case "stage-only":
      return {
        zh: `有阶段推进，但最近 ${seconds} 秒没有正文输出`,
        en: `Stages advanced, but no prose output in the last ${seconds}s`,
      };
    default:
      return {
        zh: `已启动 ${seconds} 秒，尚未收到任何输出`,
        en: `Started ${seconds}s ago, no output yet`,
      };
  }
}
