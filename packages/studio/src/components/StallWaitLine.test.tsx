// @vitest-environment jsdom
import { act, render } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { StallWaitLine } from "./StallWaitLine";
import { deriveTaskProgress, type TaskProgressState } from "../lib/task-progress.js";

const T0 = 1_000_000;

// 时钟只由 advanceTimersByTime 单一驱动（它同时推进 Date.now 与共享 1s 定时器；
// 混用 setSystemTime 会双跳）。
beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(T0);
});

afterEach(() => {
  vi.useRealTimers();
});

describe("StallWaitLine（R109 等待行组件行为）", () => {
  it("阈值内不渲染；过阈值出现「尚未收到任何输出」并持续计时", () => {
    const state: TaskProgressState = stateOfNoEvents();
    const view = render(<StallWaitLine state={state} thresholdMs={15_000} />);
    act(() => {
      vi.advanceTimersByTime(14_000);
    });
    expect(view.container.textContent).not.toContain("尚未收到任何输出");
    act(() => {
      vi.advanceTimersByTime(2_000);
    });
    expect(view.container.textContent).toContain("尚未收到任何输出");
    act(() => {
      vi.advanceTimersByTime(30_000);
    });
    expect(view.container.textContent).toContain("46 秒");
    view.unmount();
  });

  it("有效信号后锚点前移：停顿从最近信号起算，文案转「停顿」态", () => {
    const state = deriveTaskProgress([
      { event: "write:start", timestamp: T0 },
      { event: "llm:progress", timestamp: T0 + 10_000, totalChars: 100 },
    ], T0);
    const view = render(<StallWaitLine state={state} thresholdMs={15_000} />);
    // 最近信号在 T0+10s；T0+24s 时停顿 14s——仍不显示。
    act(() => {
      vi.advanceTimersByTime(24_000);
    });
    expect(view.container.textContent).not.toContain("停顿");
    act(() => {
      vi.advanceTimersByTime(2_000);
    });
    expect(view.container.textContent).toContain("最近一次输出后已停顿 16 秒");
    view.unmount();
  });

  it("只有阶段叙事没有正文输出时显示 stage-only 态", () => {
    const state = deriveTaskProgress([
      { event: "write:start", timestamp: T0 },
      { event: "log", timestamp: T0 + 2_000 },
    ], T0);
    const view = render(<StallWaitLine state={state} thresholdMs={15_000} />);
    act(() => {
      vi.advanceTimersByTime(18_000);
    });
    expect(view.container.textContent).toContain("有阶段推进");
    expect(view.container.textContent).toContain("没有正文输出");
    view.unmount();
  });

  it("终态隐藏（*:error 转失败面）", () => {
    const state = deriveTaskProgress([
      { event: "write:start", timestamp: T0 },
      { event: "write:error", timestamp: T0 + 1_000 },
    ], T0);
    const view = render(<StallWaitLine state={state} thresholdMs={15_000} />);
    act(() => {
      vi.advanceTimersByTime(60_000);
    });
    expect(view.container.textContent).toBe("");
    view.unmount();
  });
});

function stateOfNoEvents(): TaskProgressState {
  return deriveTaskProgress([], T0);
}
