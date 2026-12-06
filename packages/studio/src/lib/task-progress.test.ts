import { describe, expect, it } from "vitest";
import {
  TASK_STALL_THRESHOLD_BOOK_MS,
  TASK_STALL_THRESHOLD_CHAT_MS,
  advanceSignal,
  classifyTaskEvent,
  deriveTaskProgress,
  narrativeSignalFrom,
  progressSignalFrom,
  stallCopy,
  taskStallView,
  type TaskProgressEventInput,
} from "./task-progress.js";

const START = 1_000_000;

function events(list: ReadonlyArray<Partial<TaskProgressEventInput> & { event: string; at: number }>): TaskProgressEventInput[] {
  return list.map(({ at, ...rest }) => ({ timestamp: START + at, ...rest }));
}

describe("R109 判据表（唯一事实源）", () => {
  it("ping 永不推进信号——停顿行按本步开始计时（必红变异咬合：把 ping 计入则此用例红）", () => {
    const state = deriveTaskProgress(events([
      { event: "ping", at: 5_000 },
      { event: "ping", at: 10_000 },
      { event: "ping", at: 16_000 },
    ]), START);
    expect(state.lastSignalAt).toBe(START);
    expect(state.lastSignalKind).toBeNull();
    const view = taskStallView(state, START + 16_000, TASK_STALL_THRESHOLD_CHAT_MS);
    expect(view.show).toBe(true);
    expect(view.kind).toBe("no-output");
  });

  it("llm:progress 等值不推进、增字推进（必红变异咬合：等值计入则此用例红）", () => {
    const state = deriveTaskProgress(events([
      { event: "write:start", at: 0 },
      { event: "llm:progress", at: 1_000, totalChars: 100 },
      // 服务端墙钟定时器：30 秒后照发，但一个新字都没有。
      { event: "llm:progress", at: 31_000, totalChars: 100 },
    ]), START);
    expect(state.lastSignalAt).toBe(START + 1_000);
    expect(state.hasOutput).toBe(true);
    const view = taskStallView(state, START + 47_000, TASK_STALL_THRESHOLD_BOOK_MS);
    expect(view.show).toBe(true);
    expect(view.kind).toBe("stalled-after-output");
  });

  it("llm:progress 增字推进并累积 chars 基线", () => {
    const state = deriveTaskProgress(events([
      { event: "llm:progress", at: 0, totalChars: 10 },
      { event: "llm:progress", at: 20_000, totalChars: 40 },
    ]));
    expect(state.chars).toBe(40);
    expect(state.lastSignalAt).toBe(START + 20_000);
  });

  it("draft:delta 空文本不是信号、非空推进；thinking:delta 同族", () => {
    const state = deriveTaskProgress(events([
      { event: "draft:start", at: 0 },
      { event: "draft:delta", at: 1_000, text: "" },
      { event: "thinking:delta", at: 2_000, text: "" },
      { event: "draft:delta", at: 3_000, text: "夜色漫过城墙。" },
    ]));
    expect(state.lastSignalAt).toBe(START + 3_000);
    expect(state.hasOutput).toBe(true);
    expect(state.lastSignalKind).toBe("text");
  });

  it("log/tool/phase/compression 恒有效且只算阶段叙事；纯叙事停顿显示 stage-only 态", () => {
    const state = deriveTaskProgress(events([
      { event: "write:start", at: 0 },
      { event: "log", at: 1_000 },
      { event: "tool:start", at: 2_000 },
      { event: "context:compression", at: 3_000 },
    ]));
    expect(state.hasPhaseNarrative).toBe(true);
    expect(state.hasOutput).toBe(false);
    const view = taskStallView(state, START + 48_000, TASK_STALL_THRESHOLD_BOOK_MS);
    expect(view.show).toBe(true);
    expect(view.kind).toBe("stage-only");
  });

  it("未列名事件不是信号（闭集保守）", () => {
    const state = deriveTaskProgress(events([
      { event: "book:creating", at: 0 },
      { event: "something:entirely-new", at: 5_000 },
    ]), START);
    // book:creating 以 :creating 结尾，既非 :start/:complete/:error → unknown；
    // 两条都不是信号，锚点保持显式 startedAt。
    expect(state.lastSignalAt).toBe(START);
    expect(state.hasPhaseNarrative).toBe(false);
  });

  it("*:error 是终态：等待行隐藏（转失败面）", () => {
    const state = deriveTaskProgress(events([
      { event: "write:start", at: 0 },
      { event: "write:error", at: 1_000 },
    ]));
    expect(state.terminal).toBe(true);
    expect(taskStallView(state, START + 60_000, TASK_STALL_THRESHOLD_BOOK_MS).show).toBe(false);
  });

  it("阈值边界：恰等于阈值显示（≥）；批二两界面阈值统一 15s（服务端节奏 10s）", () => {
    const state = deriveTaskProgress(events([{ event: "write:start", at: 0 }]), START);
    expect(taskStallView(state, START + 15_000, TASK_STALL_THRESHOLD_CHAT_MS).show).toBe(true);
    expect(taskStallView(state, START + 14_999, TASK_STALL_THRESHOLD_CHAT_MS).show).toBe(false);
    expect(TASK_STALL_THRESHOLD_CHAT_MS).toBe(15_000);
    expect(TASK_STALL_THRESHOLD_BOOK_MS).toBe(15_000);
  });

  it("三态文案只陈述事实并带秒数", () => {
    expect(stallCopy({ show: true, kind: "no-output", waitedMs: 16_000, outputWaitedMs: null }).zh).toContain("尚未收到任何输出");
    expect(stallCopy({ show: true, kind: "stage-only", waitedMs: 46_000, outputWaitedMs: null }).zh).toContain("没有正文输出");
    expect(stallCopy({ show: true, kind: "stalled-after-output", waitedMs: 20_000, outputWaitedMs: null }).zh).toContain("停顿 20 秒");
  });

  it("stalled-after-output 文案锚=服务端产出时刻（1796：不再依赖事件到达时刻）", () => {
    // 事件到达锚 20s，服务端产出时刻更晚（事件批次延迟）→ 秒数取服务端锚。
    expect(
      stallCopy({ show: true, kind: "stalled-after-output", waitedMs: 20_000, outputWaitedMs: 8_000 }).zh,
    ).toContain("停顿 8 秒");
    // 无产出证据（null）回退信号锚。
    expect(
      stallCopy({ show: true, kind: "stalled-after-output", waitedMs: 20_000, outputWaitedMs: null }).zh,
    ).toContain("停顿 20 秒");
  });

  it("1796：progress 事件携带服务端 lastOutputAt（增字推进+等值并入；无效值忽略）", () => {
    const first = progressSignalFrom(undefined, 100, 50, 90);
    expect(first).toMatchObject({ kind: "progress", chars: 50, lastOutputAt: 90 });
    // 等值事件：锚不推进，但服务端产出时刻证据更新并入。
    const second = progressSignalFrom(first, 200, 50, 150);
    expect(second).toMatchObject({ at: first!.at, chars: 50, lastOutputAt: 150 });
    // 无效值（null/非数）保留既有证据。
    expect(progressSignalFrom(second, 300, 50, null)).toMatchObject({ lastOutputAt: 150 });
    expect(progressSignalFrom(second, 300, 50, "x")).toMatchObject({ lastOutputAt: 150 });
  });

  it("1796：deriveTaskProgress 重放 lastOutputAt（增字取服务端、等值并入、产出前 null）", () => {
    const state = deriveTaskProgress(events([
      { event: "write:start", at: 0 },
      { event: "log", at: 1_000 },
      { event: "llm:progress", at: 2_000, totalChars: 10, lastOutputAt: 1_900 },
      { event: "llm:progress", at: 12_000, totalChars: 10, lastOutputAt: 11_500 },
      { event: "llm:progress", at: 22_000, totalChars: 10 },
    ]), START);
    expect(state.lastOutputAt).toBe(11_500);
    expect(state.chars).toBe(10);
    // 无产出：恒 null。
    const noOutput = deriveTaskProgress(events([
      { event: "write:start", at: 0 },
      { event: "llm:progress", at: 2_000, totalChars: 0, lastOutputAt: null },
    ]), START);
    expect(noOutput.lastOutputAt).toBe(null);
  });

  it("1796：taskStallView 输出服务端产出锚 outputWaitedMs（钳 ≥0）", () => {
    const state = deriveTaskProgress(events([
      { event: "write:start", at: 0 },
      { event: "llm:progress", at: 2_000, totalChars: 10, lastOutputAt: START + 1_900 },
    ]), START);
    const view = taskStallView(state, START + 30_000, 15_000);
    expect(view.show).toBe(true);
    expect(view.kind).toBe("stalled-after-output");
    expect(view.waitedMs).toBe(28_000);
    expect(view.outputWaitedMs).toBe(28_100);
    // 时钟抖动防御：产出时刻晚于 now → 钳 0。
    const skewed = taskStallView(state, START + 1_000, 15_000);
    expect(skewed.show).toBe(false);
    const future = taskStallView(
      deriveTaskProgress(events([
        { event: "write:start", at: 0 },
        { event: "llm:progress", at: 2_000, totalChars: 10, lastOutputAt: START + 60_000 },
      ]), START),
      START + 30_000,
      15_000,
    );
    expect(future.outputWaitedMs).toBe(0);
  });

  it("store 侧助手：progressSignalFrom 等值返回原样；narrativeSignalFrom 恒推进", () => {
    const first = progressSignalFrom(undefined, 100, 50);
    expect(first).toMatchObject({ kind: "progress", chars: 50, hasOutput: true });
    expect(progressSignalFrom(first, 200, 50)).toBe(first);
    const log = narrativeSignalFrom(first, 300, "log");
    expect(log).toMatchObject({ kind: "log", at: 300, chars: 50, hasOutput: true, hasPhaseNarrative: true });
    expect(advanceSignal(undefined, 1, "phase")).toMatchObject({ hasOutput: false, hasPhaseNarrative: true });
  });

  it("事件名分类闭集", () => {
    expect(classifyTaskEvent("llm:progress")).toBe("progress");
    expect(classifyTaskEvent("ping")).toBe("ping");
    expect(classifyTaskEvent("write:error")).toBe("terminal");
    expect(classifyTaskEvent("tool:end")).toBe("tool");
    expect(classifyTaskEvent("book:creating")).toBe("unknown");
  });
});
