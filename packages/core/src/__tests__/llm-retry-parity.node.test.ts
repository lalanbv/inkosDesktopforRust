import * as http from "node:http";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createLLMClient, chatCompletion } from "../llm/provider.js";
import { LLMConfigSchema } from "../models/project.js";

/**
 * 1793 号（R120 批三 / R110）：两腿重试面对照表 Node 侧读表测试——与
 * engine-rs `chat_retry_budget_duel` 同读 `llm-retry-parity.json`
 * （config-write-parity 同型：两侧测试读同一文件逐格断言）。
 *
 * ①表结构契约：六层 id 集恰等、活动层计数、关键行字段非空、duelBudget 双腿钉值。
 * ②活体钉 chatCompletion 语义层：502 恒答下上游恰 3 次（1 初次+2 重试，
 *   TRANSIENT_LLM_RETRIES=2；1793 号探针实测 elapsed≈2.5s=800+1600ms 线性退避），
 *   终态 502 包装错误。Rust 会话路 1 次（直连零重试）由 duel 活体钉。
 */
const TABLE_PATH = join(import.meta.dirname, "../../../studio/src/__tests__/golden/llm-retry-parity.json");
const TABLE = JSON.parse(readFileSync(TABLE_PATH, "utf8")) as {
  layers: Array<{ id: string; leg: string; budget: string; active: boolean; finalCode: string }>;
  duelBudget: { upstreamCallsExpected: { node: number; rust: number }; mockStatus: number };
  retryingVisibility: Record<string, string>;
};

it("llm-retry-parity table keeps its six-layer contract", () => {
  expect(TABLE.layers.map((l) => l.id)).toEqual([
    "upstream-provider-retry",
    "chat-completion-semantic",
    "rust-chat-transient",
    "pi-stream-http-inner",
    "observe-transport",
    "guard-zero-event",
  ]);
  expect(TABLE.layers.filter((l) => l.active)).toHaveLength(5);
  expect(TABLE.layers.filter((l) => l.leg === "rust")).toHaveLength(1);
  // 上游层必须保持「关」的定线（改开=两层叠加翻倍，须对照表+两侧测试同批改）。
  expect(TABLE.layers[0].active).toBe(false);
  for (const layer of TABLE.layers) {
    expect(layer.budget.length, `${layer.id}.budget`).toBeGreaterThan(0);
    expect(layer.finalCode.length, `${layer.id}.finalCode`).toBeGreaterThan(0);
  }
  expect(TABLE.duelBudget.upstreamCallsExpected).toEqual({ node: 3, rust: 1 });
  expect(TABLE.duelBudget.mockStatus).toBe(502);
  expect(TABLE.retryingVisibility.onResponseEvidence).toContain("onResponse");
});

describe("chatCompletion semantic-layer retry budget (table duelBudget cross-check)", () => {
  let server: http.Server;
  let hits = 0;
  let baseUrl = "";

  beforeEach(async () => {
    hits = 0;
    server = http.createServer((_req, res) => {
      hits += 1;
      // 恒 502（buffered pi 路对上游实际发 stream:true——completeSimple 聚合
      // 流式实现，mock 不得按 body.stream 分支；表 duelBudget.note 同记）。
      res.writeHead(502, { "content-type": "application/json", "retry-after": "0" });
      res.end(JSON.stringify({ error: { message: "bad gateway", type: "bad_gateway" } }));
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}/v1`;
  });

  afterEach(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  it("retries a 502 exactly TRANSIENT_LLM_RETRIES=2 times (3 upstream calls total)", async () => {
    const client = createLLMClient(LLMConfigSchema.parse({
      provider: "openai", service: "custom", configSource: "env", baseUrl,
      apiKey: process.env.INKOS_TEST_LLM_KEY ?? "test-key-retry-parity", model: "fixture-model",
      apiFormat: "chat", stream: false, temperature: 0.3, thinkingBudget: 0,
    }));
    let message = "";
    await expect(
      chatCompletion(client, "fixture-model", [{ role: "user", content: "probe" }], { retry: true }),
    ).rejects.toSatisfy((error: Error) => {
      message = error.message;
      return true;
    });
    expect(hits).toBe(TABLE.duelBudget.upstreamCallsExpected.node);
    expect(message).toContain("502");
  });
});
