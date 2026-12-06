// @vitest-environment jsdom
import { act, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useHeartbeatMs } from "./use-heartbeat.js";

// 时钟是模块级单例——挂着的订阅者必须显式卸载，否则跨测试残留会让
// 「卸载归零后拆除」断言永远看不到重建。
const mounts: Array<{ unmount: () => void }> = [];

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  for (const mounted of mounts.splice(0)) mounted.unmount();
  vi.useRealTimers();
});

describe("共享 1Hz 时钟（R109）", () => {
  it("订阅者每秒拿到新的 Date.now()", () => {
    const hooked = renderHook(() => useHeartbeatMs());
    mounts.push(hooked);
    const before = hooked.result.current;
    act(() => {
      vi.advanceTimersByTime(1_000);
    });
    expect(hooked.result.current).toBeGreaterThanOrEqual(before);
  });

  it("卸载归零后定时器拆除、再订阅重建", () => {
    const setIntervalSpy = vi.spyOn(globalThis, "setInterval");
    const first = renderHook(() => useHeartbeatMs());
    mounts.push(first);
    const callsWhileMounted = setIntervalSpy.mock.calls.length;
    expect(callsWhileMounted).toBeGreaterThan(0);
    first.unmount();
    mounts.length = 0;
    const second = renderHook(() => useHeartbeatMs());
    mounts.push(second);
    // 第二次挂载时定时器已被释放重建——而不是复用一个永不拆除的计时器。
    expect(setIntervalSpy.mock.calls.length).toBeGreaterThan(callsWhileMounted);
  });
});
