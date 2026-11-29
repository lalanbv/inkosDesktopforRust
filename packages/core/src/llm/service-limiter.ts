/**
 * R79（1726 号）：模型调用的服务级并发上限（TS 腿）。
 *
 * 与 engine-rs AgentRouter 的 `ServiceLimiter` 同语义（槽位键 =
 * `serviceSlotKey(baseUrl)` 双端同形）：上限来自 inkos.json 服务条目
 * `maxInFlight`（缺省不限——直通零开销路径）；上限满则 FIFO 排队，等待计入
 * `waiting`、持证计入 `in_flight`；被取消（AbortSignal）的等待者立即出队并
 * reject（名额即时释放——v14 验收条「被取消的请求立即释放名额」）。
 */

import { serviceSlotKey } from "./retry-after.js";

interface LimitState {
  readonly limit: number;
  inFlight: number;
  readonly queue: Array<{
    resolve: () => void;
    reject: (reason: unknown) => void;
    signal?: AbortSignal;
    onAbort: () => void;
  }>;
}

const states = new Map<string, LimitState>();

/** 观测快照（上限/在途/排队——R79「排队数可观测」读面；仅含已建槽位）。 */
export function serviceConcurrencyStats(): Array<{
  readonly slot: string;
  readonly limit: number;
  readonly inFlight: number;
  readonly waiting: number;
}> {
  return Array.from(states.entries()).map(([slot, state]) => ({
    slot,
    limit: state.limit,
    inFlight: state.inFlight,
    waiting: state.queue.length,
  }));
}

function stateFor(slot: string, limit: number): LimitState {
  let state = states.get(slot);
  if (!state) {
    state = { limit, inFlight: 0, queue: [] };
    states.set(slot, state);
  }
  return state;
}

/**
 * 取服务槽位。`limit` 缺省（undefined/非正数）直通零开销（release 为 no-op）；
 * 上限满则 FIFO 排队；`signal` 中止时未获准的等待者立即出队 reject。
 * 返回 release 函数（幂等——重复调用只释放一次）。
 */
export async function acquireServiceSlot(
  baseUrl: string,
  limit: number | undefined,
  signal?: AbortSignal,
): Promise<() => void> {
  if (limit === undefined || !Number.isInteger(limit) || limit < 1) {
    return () => {};
  }
  const slot = serviceSlotKey(baseUrl);
  const state = stateFor(slot, limit);
  if (!state.queue.length && state.inFlight < state.limit) {
    state.inFlight += 1;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      state.inFlight -= 1;
      const next = state.queue.shift();
      if (next) {
        state.inFlight += 1;
        next.resolve();
      }
    };
  }
  return new Promise<() => void>((resolve, reject) => {
    const entry = {
      resolve: () => {
        cleanup();
        let released = false;
        resolve(() => {
          if (released) return;
          released = true;
          state.inFlight -= 1;
          const next = state.queue.shift();
          if (next) {
            state.inFlight += 1;
            next.resolve();
          }
        });
      },
      reject: (reason: unknown) => {
        cleanup();
        reject(reason);
      },
      signal,
      onAbort: () => {
        // R79/1726 号：被取消的等待者**立即从 FIFO 队列移除**（幽灵条目会在
        // release 时吞掉一个名额——取消即时释放的验收本体）。
        const index = state.queue.indexOf(entry);
        if (index >= 0) state.queue.splice(index, 1);
        entry.reject(signal?.reason ?? new Error("LLM request aborted"));
      },
    };
    const cleanup = () => {
      signal?.removeEventListener("abort", entry.onAbort);
    };
    if (signal?.aborted) {
      reject(signal.reason ?? new Error("LLM request aborted"));
      return;
    }
    signal?.addEventListener("abort", entry.onAbort, { once: true });
    state.queue.push(entry);
  });
}
