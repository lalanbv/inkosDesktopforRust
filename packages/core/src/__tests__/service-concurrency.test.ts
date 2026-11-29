import { describe, expect, it } from "vitest";
import {
  acquireServiceSlot,
  serviceConcurrencyStats,
} from "../llm/service-limiter.js";
import {
  createLLMClient,
  chatCompletion,
  withTransientLLMRetry,
} from "../llm/provider.js";

/**
 * R79（1726 号）：服务级并发上限 TS 腿镜像测试——limit=2 时 4 并发在途峰值
 * ≤2；被取消（AbortSignal）的等待者立即出队（名额即时释放——v14 验收条）；
 * 无上限直通零开销；createLLMClient 从服务条目解析 `maxInFlight`；
 * `withTransientLLMRetry` 对带 `retryAfterMs` 的错误按其封顶等待。
 */

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

describe("service limiter（R79/1726 号）", () => {
  const slots: string[] = [];

  function uniqueSlot(): string {
    const slot = `https://r79-slot-${slots.length + 1}.example.com/v1`;
    slots.push(slot);
    return slot;
  }

  it("limit=2 时 4 个并发取号在途峰值恰 ≤2 且全部完成、计数收口归零", async () => {
    const slot = uniqueSlot();
    const stats = () =>
      serviceConcurrencyStats().find((entry) => entry.slot === slot);
    let peak = 0;
    const run = async () => {
      const release = await acquireServiceSlot(slot, 2);
      const current = stats()?.inFlight ?? 0;
      peak = Math.max(peak, current);
      await delay(60);
      release();
    };
    await Promise.all([run(), run(), run(), run()]);
    expect(peak).toBeLessThanOrEqual(2);
    expect(stats()?.inFlight).toBe(0);
    expect(stats()?.limit).toBe(2);
  });

  it("被取消的等待者立即出队让位：waiting 归零且后续取号即时获准", async () => {
    const slot = uniqueSlot();
    const abortController = new AbortController();
    const releaseHolder = await acquireServiceSlot(slot, 1);
    const cancelled = acquireServiceSlot(slot, 1, abortController.signal);
    const queued = acquireServiceSlot(slot, 1);
    await delay(20);
    expect(
      serviceConcurrencyStats().find((entry) => entry.slot === slot)?.waiting,
    ).toBe(2);
    // 取消 waiter1：立即出队（名额不占、队列 FIFO 前进到 waiter2）
    abortController.abort();
    await expect(cancelled).rejects.toThrow();
    expect(
      serviceConcurrencyStats().find((entry) => entry.slot === slot)?.waiting,
    ).toBe(1);
    releaseHolder();
    await (await queued)();
    // waiter2 已获准（inFlight=1）；释放后收口归零
    serviceConcurrencyStats();
    const entry = serviceConcurrencyStats().find((item) => item.slot === slot);
    expect(entry?.waiting).toBe(0);
    entry?.inFlight === 1 && (await delay(0));
    // 显式释放 waiter2 持有的名额
    const release2 = await acquireServiceSlot(slot, 1);
    release2();
    expect(
      serviceConcurrencyStats().find((item) => item.slot === slot)?.inFlight,
    ).toBe(0);
  });

  it("release 幂等：重复调用只释放一次", async () => {
    const slot = uniqueSlot();
    const release = await acquireServiceSlot(slot, 1);
    const statsBefore = serviceConcurrencyStats().find(
      (entry) => entry.slot === slot,
    )?.inFlight;
    release();
    release();
    release();
    expect(
      serviceConcurrencyStats().find((entry) => entry.slot === slot)?.inFlight,
    ).toBe((statsBefore ?? 1) - 1);
  });

  it("无上限（undefined / 0 / 非整数）直通零开销：不建槽位", async () => {
    const slot = uniqueSlot();
    for (const limit of [undefined, 0, 1.5] as const) {
      const release = await acquireServiceSlot(slot, limit);
      release();
    }
    expect(serviceConcurrencyStats().find((entry) => entry.slot === slot)).toBeUndefined();
  });

  it("createLLMClient 从匹配服务条目解析 maxInFlight（R79 schema 键消费面）", () => {
    const client = createLLMClient({
      provider: "openai",
      baseUrl: "https://api.example.com/v1",
      apiKey: "",
      model: "test-model",
      service: "zhipu",
      configSource: "studio",
      apiFormat: "chat",
      stream: true,
      thinkingBudget: 0,
      cover: null,
      services: [
        { service: "zhipu", maxInFlight: 3 },
        { service: "other" },
      ],
    });
    expect(client._maxInFlight).toBe(3);
    const unmatched = createLLMClient({
      provider: "openai",
      baseUrl: "https://api.example.com/v1",
      apiKey: "",
      model: "test-model",
      service: "custom",
      configSource: "studio",
      apiFormat: "chat",
      stream: true,
      thinkingBudget: 0,
      cover: null,
      services: [{ service: "zhipu", maxInFlight: 3 }],
    });
    expect(unmatched._maxInFlight).toBeUndefined();
  });

  it("chatCompletion 接线面：limit=1 两并发经服务槽位串行化（fetch 峰值=1 且槽位收口归零）", async () => {
    const slot = uniqueSlot();
    const originalFetch = globalThis.fetch;
    let inFlight = 0;
    let peak = 0;
    globalThis.fetch = (async () => {
      inFlight += 1;
      peak = Math.max(peak, inFlight);
      await delay(80);
      inFlight -= 1;
      return new Response(
        JSON.stringify({
          choices: [{ message: { role: "assistant", content: "ok" } }],
          usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }) as typeof fetch;
    try {
      const client = {
        ...createLLMClient({
          provider: "openai",
          baseUrl: slot,
          apiKey: "",
          model: "test-model",
          service: "custom",
          configSource: "studio",
          apiFormat: "chat",
          stream: false,
          thinkingBudget: 0,
          cover: null,
        }),
        _maxInFlight: 1,
      };
      await Promise.all([
        chatCompletion(client, "test-model", [
          { role: "user", content: "你好" } as never,
        ]),
        chatCompletion(client, "test-model", [
          { role: "user", content: "你好" } as never,
        ]),
      ]);
      expect(peak).toBe(1);
      const entry = serviceConcurrencyStats().find((item) => item.slot === slot);
      expect(entry, "chatCompletion must have acquired the service slot").toBeTruthy();
      expect(entry?.inFlight).toBe(0);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});

describe("withTransientLLMRetry 的 Retry-After 遵从（R79/1726 号）", () => {
  it("错误携带 retryAfterMs 时按其封顶等待（快于线性退避 800ms）", async () => {
    const started = Date.now();
    let attempts = 0;
    await withTransientLLMRetry(async () => {
      attempts += 1;
      if (attempts === 1) {
        const error = new Error("HTTP 429: rate limited");
        Object.assign(error, { retryAfterMs: 50 });
        throw error;
      }
      return "ok";
    });
    const elapsed = Date.now() - started;
    expect(attempts).toBe(2);
    // 50ms Retry-After 远小于线性退避 800ms
    expect(elapsed).toBeLessThan(600);
  });

  it("无 retryAfterMs 时走既有线性退避（≥800ms）", async () => {
    const started = Date.now();
    let attempts = 0;
    await withTransientLLMRetry(async () => {
      attempts += 1;
      if (attempts === 1) {
        throw new Error("HTTP 429: rate limited");
      }
      return "ok";
    });
    const elapsed = Date.now() - started;
    expect(attempts).toBe(2);
    expect(elapsed).toBeGreaterThanOrEqual(780);
  });
});
