import * as http from "node:http";
import { once } from "node:events";
import { afterEach, beforeEach, expect, it } from "vitest";
import { createLLMClient, chatCompletion } from "../llm/provider.js";
import { LLMConfigSchema } from "../models/project.js";

/**
 * 1793 号（R120 批三 / §3.5 验收「对跑加一条」的 Node 侧兑现）：pi 迁移后上游
 * 请求体**契约钉**——1792 号回环探针对拍零语义差异的结论固化成常驻测试，
 * 作用域/SDK 再迁移时此钉先红。两态（stream:false/true）各跑一次，断言：
 * 六键形状恰等、stream_options.include_usage、tools 字段缺席（1.5.1 起
 * 无工具不发空 tools）、UA=InkOS/2.0.0（上游 1.4.0 UA 变更被本仓显式头
 * 中和，1792 探针实证）、messages 逐字。
 */
const EXPECTED_BODY_KEYS = ["max_completion_tokens", "messages", "model", "stream", "stream_options", "temperature"].sort();

let server: http.Server;
let baseUrl: string;
const captured: Array<{ headers: Record<string, unknown>; body: Record<string, unknown> }> = [];

beforeEach(async () => {
  captured.length = 0;
  server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const headers = { ...req.headers };
      delete headers.authorization;
      let body: Record<string, unknown> = {};
      try { body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>; } catch { /* keep {} */ }
      captured.push({ headers, body });
      if (body.stream === true) {
        // 流式请求须 SSE 应答（1.8.0 对 JSON 应答的流式请求抛「流结束无 finish_reason」）。
        res.writeHead(200, { "content-type": "text/event-stream" });
        const chunk = (delta: Record<string, unknown>, finish: string | null) => {
          res.write(`data: ${JSON.stringify({
            id: "chatcmpl-shape", object: "chat.completion.chunk", created: 1,
            model: "fixture-model", choices: [{ index: 0, delta, finish_reason: finish }],
          })}\n\n`);
        };
        chunk({ role: "assistant", content: "ok" }, null);
        chunk({}, "stop");
        res.write("data: [DONE]\n\n");
        res.end();
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({
        id: "chatcmpl-shape", object: "chat.completion", created: 1, model: "fixture-model",
        choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
        usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 },
      }));
    });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address() as { port: number };
  baseUrl = `http://127.0.0.1:${address.port}/v1`;
});

afterEach(async () => {
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

const MESSAGES = [
  { role: "system", content: "You are a shape probe." },
  { role: "user", content: "Say ok." },
] as const;

async function runCase(stream: boolean): Promise<void> {
  const client = createLLMClient(LLMConfigSchema.parse({
    provider: "openai", service: "custom", configSource: "env", baseUrl,
    apiKey: process.env.INKOS_TEST_LLM_KEY ?? "test-key-shape-probe", model: "fixture-model",
    apiFormat: "chat", stream, temperature: 0.3, thinkingBudget: 0,
  }));
  await chatCompletion(client, "fixture-model", MESSAGES, { retry: false });
}

it("pins the upstream chat request shape across both stream modes (1792 probe contract)", async () => {
  await runCase(false);
  await runCase(true);
  expect(captured).toHaveLength(2);
  for (const [index, capture] of captured.entries()) {
    const body = capture.body as {
      model: unknown; messages: unknown; stream: unknown; stream_options: unknown;
      max_completion_tokens: unknown; temperature: unknown; tools?: unknown;
    };
    // 六键形状恰等（1792 探针形态；多键/少键都算漂移）。
    expect(Object.keys(body).sort(), `case[${index}] body keys`).toEqual(EXPECTED_BODY_KEYS);
    // 无工具请求不发 tools 字段（1.5.1 起行为；1792 前后对拍两态皆缺席）。
    expect("tools" in body, `case[${index}] tools absent`).toBe(false);
    expect(body.model).toBe("fixture-model");
    expect(body.stream_options).toEqual({ include_usage: true });
    expect(body.temperature).toBe(0.3);
    expect((body.messages as Array<{ role: string; content: string }>).map((m) => m.role)).toEqual(["system", "user"]);
    expect((body.messages as Array<{ role: string; content: string }>)[1].content).toBe("Say ok.");
    // UA：上游 1.4.0 变更被本仓显式头中和（1792 探针实证）。
    expect(capture.headers["user-agent"]).toBe("InkOS/2.0.0");
  }
  // 两态仅 stream 布尔不同，其余逐字段一致。
  const [complete, streaming] = captured.map((c) => ({ ...c.body, messages: JSON.stringify(c.body.messages) }));
  expect({ ...complete, stream: undefined }).toEqual({ ...streaming, stream: undefined });
});
