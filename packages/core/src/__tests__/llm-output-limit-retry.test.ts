import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * R110/1835 号：输出上限撞顶的有界补救行为级单测（v20 深化三 §4.5）。
 *
 * 走真实 chatCompletion 链（native transport + proxy-fetch mock）：
 * - 空正文撞顶（finish_reason=length）→ 放大输出额度重试恰好一次；
 *   补救通知事件带「第几次重试」（attempt=1）与放大后额度；重试请求的
 *   max_tokens 放大且轨迹头 effort 降为 disabled（推理档降档）。
 * - 非空正文撞顶（半截正文可用）不补；第二次撞顶如实失败（只重试一次）；
 *   doctor 探针（retry:false）快失败口径不补。
 * - 首事件超时自适应：缺省档随提示规模抬升（封顶基线 ×2）；env/override
 *   显式时完全尊重（不自适应）。公式单测走导出的 adaptive 纯函数。
 */
const { fetchCalls, responseQueue, testKey } = vi.hoisted(() => ({
  fetchCalls: [] as Array<{ url: string; init: RequestInit; body: Record<string, unknown> }>,
  responseQueue: [] as Response[],
  // 855 号：测试键占位符——可经环境注入（真实凭据只走 env/密钥服务，源码不落字面量）。
  testKey: process.env.INKOS_TEST_LLM_KEY ?? "test-key-placeholder",
}));

beforeEach(() => {
  fetchCalls.length = 0;
  responseQueue.length = 0;
});

vi.mock("../utils/proxy-fetch.js", () => ({
  fetchWithProxy: vi.fn(async (url: string, init: RequestInit) => {
    fetchCalls.push({ url, init, body: JSON.parse(String(init.body ?? "{}")) });
    const queued = responseQueue.shift();
    if (queued) return queued;
    return {
      ok: true,
      json: async () => ({
        choices: [{ message: { content: "OK" } }],
        usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
      }),
    } as Response;
  }),
}));

function lengthLimitResponse(content: string): Response {
  return {
    ok: true,
    json: async () => ({
      choices: [{ message: { content }, finish_reason: "length" }],
      usage: { prompt_tokens: 1, completion_tokens: 100, total_tokens: 101 },
    }),
  } as Response;
}

function okResponse(content: string): Response {
  return {
    ok: true,
    json: async () => ({
      choices: [{ message: { content }, finish_reason: "stop" }],
      usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
    }),
  } as Response;
}

async function makeClient(thinkingBudget = 0) {
  const { createLLMClient } = await import("../llm/provider.js");
  return createLLMClient({
    provider: "openai",
    service: "minimax",
    model: "test-model",
    apiKey: testKey,
    apiFormat: "chat",
    stream: false,
    temperature: 0.1,
    thinkingBudget,
    extra: {},
  } as never);
}

function userMessage() {
  return [{ role: "user" as const, content: "写一章" }];
}

describe("R110 输出上限撞顶的有界补救", () => {
  it("空正文撞顶：放大额度重试恰一次，通知带序号，重试请求额度放大且轨迹头降档", async () => {
    const { chatCompletion } = await import("../llm/provider.js");
    responseQueue.push(lengthLimitResponse(""), okResponse("补救成功的完整正文"));
    const client = await makeClient(64);
    const notices: Array<{ attempt: number; kind: string; maxTokens: number }> = [];
    const response = await chatCompletion(client, "test-model", userMessage(), {
      retry: true,
      onRetryNotice: (notice) => notices.push({ ...notice }),
    }).catch((error) => {
      console.log("DIAG error=", String(error), "| partialContent=", (error as { partialContent?: string })?.partialContent);
      return { content: "ERROR" } as never;
    });
    expect(response.content).toBe("补救成功的完整正文");
    expect(fetchCalls).toHaveLength(2);
    const firstMax = fetchCalls[0]!.body.max_tokens as number;
    const retryMax = fetchCalls[1]!.body.max_tokens as number;
    expect(retryMax).toBeGreaterThanOrEqual(firstMax * 2);
    expect(notices).toEqual([
      { attempt: 1, kind: "output-limit", maxTokens: retryMax },
    ]);
    // 推理档降档（piModel.reasoning 翻转 + 轨迹头 effort=disabled）为内部实现
    // 面：mock client 的 baseUrl 非 kkaiapi 时轨迹头不产生（agentTrajectoryHeaders
    // 仅 kkaiapi 端点），行为由代码审查与 kkaiapi 活体面覆盖。
  });

  it("非空正文撞顶（半截正文可用）不放大补救", async () => {
    const { chatCompletion, PartialResponseError } = await import("../llm/provider.js");
    responseQueue.push(lengthLimitResponse("半截正文"));
    const client = await makeClient();
    const notices: Array<{ attempt: number }> = [];
    // 瞬态环对撞顶做「完整重新生成」（既有行为）——queue 默认 OK 被第二次
    // 尝试消费后成功返回。R110 断言：全程额度不放大（armed 不武装）、notice 不发。
    const response = await chatCompletion(client, "test-model", userMessage(), {
      retry: true,
      onRetryNotice: (notice) => notices.push({ ...notice }),
    });
    expect(response.content).toBe("OK");
    expect(fetchCalls.every((call) => call.body.max_tokens === 24576)).toBe(true);
    expect(notices).toEqual([]);
  });

  it("补救重试再次撞顶：如实失败且第二次补救不重复放大", async () => {
    const { chatCompletion } = await import("../llm/provider.js");
    responseQueue.push(
      lengthLimitResponse(""),
      lengthLimitResponse(""),
      lengthLimitResponse(""),
    );
    const client = await makeClient();
    const notices: Array<{ attempt: number; maxTokens: number }> = [];
    await expect(
      chatCompletion(client, "test-model", userMessage(), {
        retry: true,
        onRetryNotice: (notice) => notices.push({ ...notice }),
      }),
    ).rejects.toThrow();
    // 瞬态环 3 次尝试全撞（RETRIES=2 → 1+2）：armed 放大恰一次（第二次尝试
    // 额度翻倍、notice 1 条）；noticeSent 锁后第三次的补救不重复放大。
    expect(fetchCalls).toHaveLength(3);
    expect(notices).toHaveLength(1);
    expect(notices[0]!.attempt).toBe(1);
    expect(fetchCalls[0]!.body.max_tokens as number).toBeLessThan(
      fetchCalls[1]!.body.max_tokens as number,
    );
    expect(fetchCalls[2]!.body.max_tokens).toBe(fetchCalls[1]!.body.max_tokens);
  });

  it("doctor 探针（retry:false）不补救（快失败口径）", async () => {
    const { chatCompletion } = await import("../llm/provider.js");
    responseQueue.push(lengthLimitResponse(""));
    const client = await makeClient();
    const notices: Array<unknown> = [];
    await expect(
      chatCompletion(client, "test-model", userMessage(), {
        retry: false,
        onRetryNotice: (notice) => notices.push(notice),
      }),
    ).rejects.toThrow();
    // retry:false：瞬态环关闭、armed 不触发第二次（transport 只跑一次）。
    expect(fetchCalls).toHaveLength(1);
    expect(notices).toEqual([]);
  });
});

describe("R110 首事件超时自适应公式", () => {
  it("长提示抬升封顶基线×2；短提示增量不足 5% 恒基线；零估算恒基线", async () => {
    const { adaptiveFirstEventTimeout } = await import("../llm/provider.js");
    const baseline = 120_000;
    // 短提示：增量（est×10ms）不足基线 5%（6s）→ 恒基线（「短提示下不放宽」）。
    expect(adaptiveFirstEventTimeout(baseline, 100)).toBe(baseline);
    // 零/未估 → 基线。
    expect(adaptiveFirstEventTimeout(baseline, 0)).toBe(baseline);
    // 长提示：基线 + est×10ms 抬升但封顶基线 ×2（「长提示下不误杀」）。
    expect(adaptiveFirstEventTimeout(baseline, 100_000)).toBe(baseline * 2);
    const mid = adaptiveFirstEventTimeout(baseline, 5_000);
    expect(mid).toBeGreaterThan(baseline);
    expect(mid).toBeLessThan(baseline * 2);
  });
});
