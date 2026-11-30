import { fetchJson } from "../hooks/use-api";
// R93/1734 号：SSE 缺口计算纯函数（core 浏览器安全子路径——客户端禁全
// barrel，服务端导出会把 node:* 拖进打包图；1731 轮教训）。
import { decideStreamGap, isServerSeqReset, parseEventSeq } from "@actalk/inkos-core/state/stream-gap";
import type { SessionResponse } from "../store/chat/types";

export interface StudioEventStream {
  addEventListener(type: string, listener: (event: MessageEvent) => void): void;
  close(): void;
}

type Subscription = StudioEventStream & { onopen: (() => void) | null; onerror: (() => void) | null; listeners: Map<string, Set<(event: MessageEvent) => void>>; replay(): void };
type Connection = {
  source: EventSource;
  subscribers: Set<Subscription>;
  events: Set<string>;
  /// 本端已见最大序号（R93/1734 号：帧 lastEventId 追踪——已收帧可抵扣缺口）。
  lastSeenSeq: number;
  /// 已公告/已基线化的最大 anchor 号（首 anchor 即基线，不做首连提示）。
  notifiedSeq: number;
  /// 重连后待判定标志（R93/1734 号）：anchor 只在连接建立发一次——gap
  /// 判定只消费「onopen 之后的首个 anchor」，同连接后续 anchor 噪声排除。
  reopenPending: boolean;
};
const connections = new Map<string, Connection>();

/** Dashboard and conversation consumers share one HTTP connection in each page. */
export function subscribeStudioEvents(url = "/api/v1/events"): Subscription {
  const [endpoint, query] = url.split("?");
  const sessionId = new URLSearchParams(query).get("sessionId");
  let connection = connections.get(endpoint);
  if (!connection) {
    const source = new EventSource(endpoint);
    connection = {
      source, subscribers: new Set(), events: new Set(),
      lastSeenSeq: 0, notifiedSeq: 0, reopenPending: false,
    };
    connections.set(endpoint, connection);
    const current = connection;
    source.onopen = () => {
      // R93/1734 号：本次连接建立后的首个 anchor 参与缺口判定。
      current.reopenPending = true;
      for (const item of current.subscribers) { item.onopen?.(); item.replay(); }
    };
    source.onerror = () => { for (const item of current.subscribers) item.onerror?.(); };
    // R93/1734 号：连接级 `stream:anchor`——服务端公告号 vs 本端已见号做
    // 缺口计算；非首连且 miss>0 时合成 `stream:gap` 分发（消费方=任务卡
    // 日志区一行）。不做服务端重放——状态由 task:snapshot/replay 对齐。
    source.addEventListener("stream:anchor", (event) => {
      try {
        const data = JSON.parse((event as MessageEvent).data) as { seq?: number };
        const announced = typeof data.seq === "number" ? data.seq : 0;
        if (announced <= 0) return;
        // 只消费重连后首个 anchor（连接建立只发一次；同连接 anchor 不重判）。
        if (!current.reopenPending) return;
        current.reopenPending = false;
        // 1745 号：公告号回退 = 服务端重启（序号进程内单调）——本端已见号属于
        // 上一个进程的纪元，重置基线且不报缺口（状态由 onopen 的 replay 对齐）。
        // 不重置则 max(已见, 已公告) 停在旧值，此后直到新序号超过它之前的真实
        // 缺口全部漏判。
        const seenBeforeReset = Math.max(current.lastSeenSeq, current.notifiedSeq);
        if (isServerSeqReset(seenBeforeReset, announced)) {
          current.lastSeenSeq = announced;
          current.notifiedSeq = announced;
          return;
        }
        // 缺口差 = announced - max(已见帧号, 已公告基线)：已收帧可抵扣
        //（消费者监听过的类型），首 anchor 即基线（isFirstConnect 不提示）。
        const seen = Math.max(current.lastSeenSeq, current.notifiedSeq);
        const decision = decideStreamGap(seen, announced);
        current.notifiedSeq = announced;
        if (decision.isFirstConnect || decision.missed <= 0) return;
        const gap = new MessageEvent("stream:gap", {
          data: JSON.stringify({ skipped: decision.missed, aligned: true }),
        });
        for (const item of current.subscribers) {
          for (const handler of item.listeners.get("stream:gap") ?? []) handler(gap);
        }
      } catch { /* anchor 负载异常忽略 */ }
    });
  }
  const current = connection;
  let closed = false;
  const subscription: Subscription = {
    onopen: null, onerror: null, listeners: new Map(),
    replay() {
      if (!sessionId) return;
      void fetchJson<SessionResponse>(`/sessions/${encodeURIComponent(sessionId)}`).then(result => {
        if (closed) return;
        const snapshot = new MessageEvent("session:snapshot", { data: JSON.stringify(result) });
        for (const listener of subscription.listeners.get("session:snapshot") ?? []) listener(snapshot);
        if (result.task) {
          const event = new MessageEvent("task:snapshot", { data: JSON.stringify(result.task) });
          for (const listener of subscription.listeners.get("task:snapshot") ?? []) listener(event);
        }
      }).catch(() => { /* A new draft session may not be persisted yet. */ });
    },
    addEventListener(type, listener) {
      if (closed) return;
      const listeners = subscription.listeners.get(type) ?? new Set();
      listeners.add(listener); subscription.listeners.set(type, listeners);
      if (!current.events.has(type)) {
        current.events.add(type);
        current.source.addEventListener(type, ((event: MessageEvent) => {
          // R93/1734 号：帧 lastEventId 追踪本端已见号（anchor 对比的基线）。
          const seq = parseEventSeq(event.lastEventId);
          if (seq > current.lastSeenSeq) current.lastSeenSeq = seq;
          for (const item of current.subscribers) for (const handler of item.listeners.get(type) ?? []) handler(event);
        }) as EventListener);
      }
    },
    close() {
      if (closed) return;
      closed = true; current.subscribers.delete(subscription); subscription.listeners.clear();
      if (current.subscribers.size === 0) { current.source.close(); connections.delete(endpoint); }
    },
  };
  current.subscribers.add(subscription);
  if (current.source.readyState === 1) queueMicrotask(() => { if (!closed) { subscription.onopen?.(); subscription.replay(); } });
  return subscription;
}

export function closeStudioEventConnections(): void {
  for (const connection of [...connections.values()]) for (const subscription of [...connection.subscribers]) subscription.close();
}
