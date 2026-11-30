// @vitest-environment jsdom
//! R51/1653 号：写作目标面板交互测试——账本行面 → 月历三档着色/streak/
//! 日目标编辑（localStorage 持久）。纯函数语义由 core golden 锁定，此处
//! 锁渲染接线（dayKey 前端本地计算、月首偏移、三档 class）。
//! 时钟策略（1745 号勘误）：月历只渲染当前月，而「今天/昨/前日」相对日期
//! 在每月 1/2 号会落进上月=月格不存在必红（2026-11-30 23:33 全绿 →
//! 00:00 起跑即红实证）。定锚月中只伪造 Date（`toFake:["Date"]`，计时器
//! 保持真实——waitFor 与假计时器死锁，真实 setTimeout 不受影响）。
import { localDayKey } from "@actalk/inkos-core/utils/writing-goal";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { WritingGoalPanel } from "./WritingGoalPanel";

const fetchJsonMock = vi.hoisted(() => vi.fn());

vi.mock("../hooks/use-api", () => ({
  fetchJson: (path: string) => fetchJsonMock(path),
}));

function shiftDays(offset: number): string {
  const now = new Date();
  return localDayKey(new Date(now.getFullYear(), now.getMonth(), now.getDate() + offset));
}

function seedRows(): Array<{ bookId: string; ts: string; chapterNum: number; before: number; after: number }> {
  const at = (offset: number, before: number, after: number) => {
    const now = new Date();
    const local = new Date(now.getFullYear(), now.getMonth(), now.getDate() + offset, 12, 0, 0);
    return { bookId: "b1", ts: local.toISOString(), chapterNum: 1, before, after };
  };
  return [
    at(0, 100, 700),   // 今日 +600（达成 500 → 计入）
    at(-1, 400, 1000), // 昨日 +600（达成）
    at(-2, 0, 100),    // 前日 +100（未达）
  ];
}

describe("WritingGoalPanel（R51/1653 号）", () => {
  beforeEach(() => {
    // 定锚月中（6 月 15 日午间）：相对日期负偏移（-2/-4）恒在当月月历内，
    // 断言与真实日历解耦；只伪造 Date，计时器真实（waitFor 可正常等待）。
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(2026, 5, 15, 12, 0, 0));
    globalThis.localStorage?.clear();
    fetchJsonMock.mockReset();
  });
  afterEach(() => {
    cleanup();
    vi.useRealTimers();
  });

  it("行面 → 月历三档着色 + streak（今日达成计入）", async () => {
    fetchJsonMock.mockResolvedValue({ rows: seedRows() });
    render(<WritingGoalPanel />);
    // streak：今日+昨日两日达成 → 2（data-goal 锚避免与月历日格文本撞）。
    await waitFor(() => {
      expect(document.querySelector('[data-goal="streak"]')?.textContent).toBe("2");
    });
    const metCell = document.querySelector(`[data-goal-cell="${shiftDays(0)}"]`);
    expect(metCell?.className).toContain("bg-primary");
    expect(metCell?.className).not.toContain("bg-primary/40");
    const unmetCell = document.querySelector(`[data-goal-cell="${shiftDays(-2)}"]`);
    expect(unmetCell?.className).toContain("bg-primary/40");
    // 无记录日（更早两天）muted 档。
    const emptyCell = document.querySelector(`[data-goal-cell="${shiftDays(-4)}"]`);
    expect(emptyCell?.className).toContain("bg-muted");
  });

  it("日目标编辑落 localStorage 并即时重算着色档与 streak", async () => {
    fetchJsonMock.mockResolvedValue({ rows: seedRows() });
    render(<WritingGoalPanel />);
    await waitFor(() => {
      expect(document.querySelector(`[data-goal-cell="${shiftDays(-2)}"]`)).toBeTruthy();
    });
    const input = screen.getByDisplayValue("500");
    fireEvent.change(input, { target: { value: "100" } });
    // 目标降为 100：前日（+100）从「未达」升「达成」档；streak 三日全达成 → 3。
    await waitFor(() => {
      const cell = document.querySelector(`[data-goal-cell="${shiftDays(-2)}"]`);
      expect(cell?.className).toContain("bg-primary");
      expect(cell?.className).not.toContain("bg-primary/40");
    });
    expect(globalThis.localStorage?.getItem("inkos.dailyGoalWords")).toBe("100");
    expect(document.querySelector('[data-goal="streak"]')?.textContent).toBe("3");
  });

  it("行面失败 → 面板降级空账本（不炸卡）", async () => {
    fetchJsonMock.mockRejectedValue(new Error("unreachable"));
    render(<WritingGoalPanel />);
    await waitFor(() => {
      expect(document.querySelector('[data-goal-panel="ready"]')).toBeTruthy();
    });
    // 全月无记录 → 全 muted（零崩溃、网格仍在）。
    const anyCell = document.querySelector('[data-goal-cell]');
    expect(anyCell?.className).toContain("bg-muted");
  });
});
