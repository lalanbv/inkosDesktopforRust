/**
 * R109/1796 号：任务层信号账本与终态诊断（与 engine-rs
 * `server/task_progress.rs` 逐字段镜像；九字段两腿同形，共享 golden
 * `task-progress-diagnostics.json` 双端逐字同读）。
 *
 * 判据表与客户端派生在 `lib/task-progress.ts` 单源（1795 号）；本模块只做
 * 服务端账本：任务侧把进度事件 / 日志 / 文本增量喂入，终态产出
 * `TaskDiagnostics`（write:error / agent:error / tool:end 载荷与任务快照）。
 */

import { isWriteStoppedMessage } from "../shared/write-stopped.js";

export interface TaskDiagnostics {
  readonly startedAt: number;
  readonly elapsedMs: number;
  readonly firstResponseMs: number | null;
  readonly lastResponseMs: number | null;
  readonly lastOutputMs: number | null;
  readonly phase: string | null;
  readonly endReason: string;
  readonly visibleEvents: number;
  readonly reasoningEvents: number;
}

const PHASE_MAX_CHARS = 200;

function truncatePhase(message: string): string {
  const trimmed = message.trim();
  if (trimmed.length === 0) return "";
  // 与 Rust 同款按码点截断（String::char_indices 语义 → 展开码点取前 200）。
  let end = 0;
  let count = 0;
  for (const char of trimmed) {
    if (count >= PHASE_MAX_CHARS) break;
    end += char.length;
    count += 1;
  }
  return trimmed.slice(0, end);
}

export class TaskSignalTracker {
  private readonly startedAt: number;
  private firstResponseMs: number | null = null;
  private lastResponseMs: number | null = null;
  private firstOutputMs: number | null = null;
  private lastOutputMs: number | null = null;
  private observedChars = 0;
  private visibleEvents = 0;
  private reasoningEvents = 0;
  private phase: string | null = null;

  constructor(now: number = Date.now()) {
    this.startedAt = now;
  }

  private noteResponse(now: number): void {
    if (this.firstResponseMs === null) {
      this.firstResponseMs = Math.max(0, now - this.startedAt);
    }
    this.lastResponseMs = Math.max(0, now - this.startedAt);
  }

  /** `llm:progress` 事件：totalChars 比已观测值大 → 可见输出事件（判据表同款）。 */
  onProgress(totalChars: number): void {
    const now = Date.now();
    this.noteResponse(now);
    if (Number.isFinite(totalChars) && totalChars > this.observedChars) {
      this.observedChars = totalChars;
      this.visibleEvents += 1;
      if (this.firstOutputMs === null) this.firstOutputMs = Math.max(0, now - this.startedAt);
      this.lastOutputMs = Math.max(0, now - this.startedAt);
    }
  }

  /** 文本增量（draft:delta 等，非空才计）。 */
  onVisibleDelta(): void {
    const now = Date.now();
    this.noteResponse(now);
    this.visibleEvents += 1;
    if (this.firstOutputMs === null) this.firstOutputMs = Math.max(0, now - this.startedAt);
    this.lastOutputMs = Math.max(0, now - this.startedAt);
  }

  /** 思考增量（thinking:delta 等，非空才计）。 */
  onReasoningDelta(): void {
    const now = Date.now();
    this.noteResponse(now);
    this.reasoningEvents += 1;
  }

  /** 上下文压缩事件（恒有效信号，非输出）。 */
  onCompression(): void {
    this.noteResponse(Date.now());
  }

  /** 阶段叙事（log 消息，截断 200 字符——只做展示，不进判据）。 */
  onPhase(message: string): void {
    this.noteResponse(Date.now());
    const truncated = truncatePhase(message);
    if (truncated.length > 0) this.phase = truncated;
  }

  /** 终态诊断。endReason：`error` / `stopped` / `aborted`（调用方定性）。 */
  diagnostics(endReason: string, now: number = Date.now()): TaskDiagnostics {
    return {
      startedAt: this.startedAt,
      elapsedMs: Math.max(0, now - this.startedAt),
      firstResponseMs: this.firstResponseMs,
      lastResponseMs: this.lastResponseMs,
      lastOutputMs: this.lastOutputMs,
      phase: this.phase,
      endReason,
      visibleEvents: this.visibleEvents,
      reasoningEvents: this.reasoningEvents,
    };
  }

  /** 运行中的最近信号时刻（epoch ms）——快照 lastSignalAt 的来源。 */
  lastSignalAt(): number | null {
    return this.lastResponseMs === null ? null : this.startedAt + this.lastResponseMs;
  }
}

/** 任务信号馈入点（buildPipelineConfig taskSignalTap 的事件形态）。 */
export type TaskSignalInput =
  | { readonly kind: "progress"; readonly totalChars: number }
  | { readonly kind: "log"; readonly message: string }
  | { readonly kind: "compression" };

/** 终态原因分类（R109 批三：中止错误面区分首事件超时/输出中断）。 */
export type TaskAbortReason =
  | "stopped"
  | "first-event-timeout"
  | "output-interrupted"
  | "error";

/**
 * R109/1797 号：终态错误文本 → 结构化原因。判序：stopped（649/1005 号三形
 * 文案）→ 首事件超时（`LLMStreamInactivityError` stage=first-event，TS/Rust
 * Display 逐字同文）→ 输出中断（stage=idle）→ 兜底 error。与 engine-rs
 * `task_progress::classify_abort_reason` 同判（共享向量
 * `__tests__/golden/abort-reason-vectors.json` 双端同读）。
 */
export function classifyAbortReason(message: string | null | undefined): TaskAbortReason {
  if (!message) return "error";
  if (isWriteStoppedMessage(message)) return "stopped";
  if (message.includes("produced no event within")) return "first-event-timeout";
  if (message.includes("produced no new event for")) return "output-interrupted";
  return "error";
}

/** tracker 馈入适配（Node 侧唯一入口，类型面收敛）。 */
export function feedTaskSignal(tracker: TaskSignalTracker, signal: TaskSignalInput): void {
  switch (signal.kind) {
    case "progress":
      tracker.onProgress(signal.totalChars);
      break;
    case "log":
      tracker.onPhase(signal.message);
      break;
    case "compression":
      tracker.onCompression();
      break;
  }
}
