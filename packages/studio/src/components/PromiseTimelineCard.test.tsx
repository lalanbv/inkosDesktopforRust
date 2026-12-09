// @vitest-environment jsdom
//! R119/1820 审查轮（F5）：承诺账本预计回收章徽标的红档语义锁——红档必须锚
//! timeline 的 `state === "overdue"`（钩子级判定，已豁免终态），deferred（主动延后）
//! 钩子投影为 open/advancing：延后是写作决策，不得标红「已过期」（与 hook_health
//! 告警豁免 deferred 对齐）。M9 变异位 = 恢复自算 `currentChapter >= chapter`。
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
import { PromiseTimelineCard } from "./PromiseTimelineCard";

const fetchJsonMock = vi.fn();
vi.mock("../hooks/use-api", () => ({
  fetchJson: (...args: ReadonlyArray<unknown>) => fetchJsonMock(...args),
}));

function payloadWith(entries: ReadonlyArray<Record<string, unknown>>) {
  return {
    timeline: entries,
    pacingDebts: [],
    weakRuns: { runs: [], longestRun: 0 },
    currentChapter: 12,
  };
}

afterEach(() => {
  cleanup();
  fetchJsonMock.mockReset();
});

describe("PromiseTimelineCard expected payoff chapter badge (R119/F5)", () => {
  it("marks overdue-active red but keeps a deferred hook violet even past its chapter", async () => {
    fetchJsonMock.mockResolvedValue(
      payloadWith([
        // 活跃钩子：预计章 8 < currentChapter 12 → state=overdue → 红档。
        {
          hookId: "H01",
          summary: "镜框后的字条",
          openedAt: 1,
          lastAdvancedAt: 2,
          expectedPayoff: "镜中的信",
          expectedPayoffChapter: 8,
          state: "overdue",
        },
        // 延后钩子：预计章 5 已过，但延后是写作决策 → state=open → 徽标紫档不标红。
        {
          hookId: "H02",
          summary: "钥匙去向",
          openedAt: 1,
          expectedPayoff: "旧钥匙",
          expectedPayoffChapter: 5,
          state: "open",
        },
      ]),
    );
    render(<PromiseTimelineCard bookId="b1" />);
    const overdueBadge = await screen.findByText("预计第 8 章回收");
    expect(overdueBadge.className).toContain("bg-red-500/10");
    const deferredBadge = await screen.findByText("预计第 5 章回收");
    expect(deferredBadge.className).toContain("bg-violet-500/10");
    expect(deferredBadge.className).not.toContain("bg-red-500/10");
  });

  it("hides the badge on fulfilled/withdrawn entries entirely", async () => {
    fetchJsonMock.mockResolvedValue(
      payloadWith([
        {
          hookId: "H03",
          summary: "姐妹和解",
          openedAt: 1,
          lastAdvancedAt: 2,
          expectedPayoff: "和解",
          expectedPayoffChapter: 3,
          state: "fulfilled",
        },
        {
          hookId: "H04",
          summary: "被撤回的前提",
          openedAt: 1,
          expectedPayoff: "碎镜",
          expectedPayoffChapter: 4,
          state: "withdrawn",
        },
      ]),
    );
    render(<PromiseTimelineCard bookId="b1" />);
    await screen.findByText("姐妹和解");
    expect(screen.queryByText("预计第 3 章回收")).toBeNull();
    expect(screen.queryByText("预计第 4 章回收")).toBeNull();
  });
});
