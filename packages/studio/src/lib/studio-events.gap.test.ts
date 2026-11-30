import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { closeStudioEventConnections, subscribeStudioEvents } from "./studio-events";

/**
 * R93（1734 号）：前端连接层缺口告知——anchor 对比本端已见号合成
 * `stream:gap`（首连=基线不提示；重连缺帧=提示）。jsdom 无 EventSource，
 * 注入最小 mock（onopen/addEventListener/close/readyState）。
 */

type Frame = { id?: string; data?: string };
class MockEventSource {
  static last: MockEventSource | null = null;
  url: string;
  readyState = 1;
  onopen: (() => void) | null = null;
  onerror: (() => void) | null = null;
  private listeners = new Map<string, Set<(event: MessageEvent) => void>>();
  constructor(url: string) {
    this.url = url;
    MockEventSource.last = this;
  }
  addEventListener(type: string, listener: (event: MessageEvent) => void): void {
    const set = this.listeners.get(type) ?? new Set();
    set.add(listener);
    this.listeners.set(type, set);
  }
  close(): void {
    this.readyState = 2;
  }
  emit(type: string, frame: Frame): void {
    for (const listener of this.listeners.get(type) ?? []) {
      const message = new MessageEvent(type, {
        data: frame.data ?? "",
        lastEventId: frame.id ?? "",
      });
      listener(message);
    }
  }
  open(): void {
    this.onopen?.();
  }
}

const realEventSource = globalThis.EventSource;

describe("前端 SSE 缺口告知（R93/1734 号）", () => {
  beforeEach(() => {
    (globalThis as unknown as { EventSource: unknown }).EventSource = MockEventSource;
    closeStudioEventConnections();
  });
  afterEach(() => {
    closeStudioEventConnections();
    (globalThis as unknown as { EventSource: unknown }).EventSource = realEventSource;
  });

  it("首连 anchor=基线不提示 gap；重连缺帧合成 stream:gap", () => {
    const subscription = subscribeStudioEvents("/api/v1/events");
    const source = MockEventSource.last!;
    const gapListener = vi.fn();
    subscription.addEventListener("stream:gap", gapListener);

    // 首连：业务帧 id=5 → 本端已见 5。帧号追踪只对「已注册类型」的帧生效
    // （连接层按类型挂 lastEventId 追踪器）——不注册 write:start 监听则
    // lastSeenSeq 恒 0，基线只活在 anchor 自身，缺口可抵扣面未被本测覆盖。
    subscription.addEventListener("write:start", vi.fn());
    source.emit("write:start", { id: "5", data: "{}" });
    source.open();
    // anchor 公告 5 → 无缺口（isFirstConnect 已由 seen=5 跳过）
    source.emit("stream:anchor", { id: "5", data: '{"seq":5}' });
    expect(gapListener).not.toHaveBeenCalled();

    // 断线重连（浏览器 EventSource 重连触发 onopen；连接层复用同一
    // mock——模拟服务端重启后新连接：新 anchor 公告 12 > 已见 5 →
    // 缺 7 帧 → 合成 gap）
    source.open();
    source.emit("stream:anchor", { id: "12", data: '{"seq":12}' });
    expect(gapListener).toHaveBeenCalledTimes(1);
    const payload = JSON.parse(gapListener.mock.calls[0][0].data) as { skipped: number };
    expect(payload.skipped).toBe(7);

    // 缺口后的帧继续推高已见号；anchor 无缺口不再合成
    source.emit("write:delta", { id: "13", data: "{}" });
    source.emit("stream:anchor", { id: "13", data: '{"seq":13}' });
    expect(gapListener).toHaveBeenCalledTimes(1);
  });

  it("无 id 的帧不推高已见号（ping 等无序帧零影响）", () => {
    const subscription = subscribeStudioEvents("/api/v1/events");
    const source = MockEventSource.last!;
    const gapListener = vi.fn();
    subscription.addEventListener("stream:gap", gapListener);
    source.emit("write:start", { id: "3", data: "{}" });
    source.emit("ping", { data: "" });
    source.emit("stream:anchor", { id: "3", data: '{"seq":3}' });
    expect(gapListener).not.toHaveBeenCalled();
    // id 非数字形态（lastEventId 空串）不产生缺口
    source.emit("stream:anchor", { data: '{"seq":3}' });
    expect(gapListener).not.toHaveBeenCalled();
  });

  // 1742 号：序号是进程内单调——服务端重启后公告号回退。本端已见号属于上一个
  // 进程的纪元，必须重置基线；旧形态不重置（max(已见, 已公告) 停在旧值），
  // 此后直到新序号超过旧值之前，真实缺口全部漏判。
  it("服务端重启（公告号回退）重置基线且不报缺口；之后的真实缺口仍能判出", () => {
    const subscription = subscribeStudioEvents("/api/v1/events");
    const source = MockEventSource.last!;
    const gapListener = vi.fn();
    subscription.addEventListener("stream:gap", gapListener);

    // 上一进程：已见 5000（帧号追踪器按类型注册——先注册 write:delta 监听，
    // 不注册则该帧不推高 lastSeenSeq、基线只活在 notifiedSeq 且被下一 anchor
    // 覆写，重置分支成为死代码，旧形态漏判场景不可复现=变异存活实证）。
    subscription.addEventListener("write:delta", vi.fn());
    source.emit("write:delta", { id: "5000", data: "{}" });
    source.open();
    source.emit("stream:anchor", { id: "5000", data: '{"seq":5000}' });
    expect(gapListener).not.toHaveBeenCalled();

    // 服务端重启：重连后 anchor=3（< 5000）——不是缺口，是纪元更换。
    source.open();
    source.emit("stream:anchor", { id: "3", data: '{"seq":3}' });
    expect(gapListener).not.toHaveBeenCalled();

    // 新进程内真实缺口：再次重连 anchor=50（基线 3 → 缺 47）必须判出。
    // 旧形态：seen=max(5000,3)=5000 > 50 → missed=0 → 漏判。
    source.open();
    source.emit("stream:anchor", { id: "50", data: '{"seq":50}' });
    expect(gapListener).toHaveBeenCalledTimes(1);
    const payload = JSON.parse(gapListener.mock.calls[0][0].data) as { skipped: number };
    expect(payload.skipped).toBe(47);
  });
});
