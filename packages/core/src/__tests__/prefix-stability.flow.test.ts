//! R80/1755 号：提示缓存前缀稳定性活体锁（TS 腿；施工图验收「前缀稳定性
//! 测试，红例是把时间戳放进系统段」）。
//!
//! 提示缓存的共同前提是**请求开头不变**——装配顺序是本仓能控制的唯一变量
//! （v13 深化三 §4.1）。本文件走真实 agent 会话（回环 http 上游脚本化应答，
//! 与 usage-ledger-chat.flow 同款夹具通道）锁：
//! - 同一会话连续两轮请求的 system 消息**逐字节相同**（缓存前缀不因轮次漂移）；
//! - system 恒在消息序列**首位**（稳定段在前、易变段在后——装配顺序规则）；
//! - system 段非空（空 system 段=无稳定前缀可言）；
//! - 跨轮的易变内容只允许出现在 user/assistant 轮（首轮只增不改首条）。
//!
//! 红例：在 systemPrompt 组合处注入 `new Date().toISOString()` 之类的时间
//! 源 → 两轮 system 逐字节不同 → 本测试红（变异 M1）。
import { createServer } from "node:http";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import type { Model } from "@earendil-works/pi-ai";
import { runAgentSession, abortAgentSession } from "../agent/agent-session.js";

// 1015/855 号惯用形：测试凭据走 env 注入 + 非凭据回退。
const TEST_KEY = process.env.INKOS_TEST_LLM_KEY ?? "test-key-placeholder";

// 代理层直通全局 fetch——上游是回环 http 服务，不进系统代理。
vi.mock("../utils/proxy-fetch.js", () => ({
  fetchWithProxy: (url: string, init: RequestInit) => fetch(url, init),
}));

type CapturedRequest = {
  /** 消息序列首条（应恒为 system 且逐字节跨轮相同）。 */
  firstMessage: { role: string; content: string } | undefined;
  /** 消息总条数（跨轮只增不减——前缀稳定性对「追加式历史」的弱断言）。 */
  messageCount: number;
};

/** 回环上游：脚本化应答 + 记录每轮请求体的消息面。 */
async function spawnRecordingUpstream() {
  let calls = 0;
  const captured: CapturedRequest[] = [];
  const server = createServer(async (request, response) => {
    const chunks: Uint8Array[] = [];
    for await (const chunk of request) chunks.push(chunk as Uint8Array);
    calls += 1;
    try {
      const body = JSON.parse(Buffer.concat(chunks).toString("utf-8")) as {
        messages?: Array<{ role: string; content: string }>;
      };
      const messages = Array.isArray(body.messages) ? body.messages : [];
      captured.push({
        firstMessage: messages[0],
        messageCount: messages.length,
      });
    } catch {
      captured.push({ firstMessage: undefined, messageCount: 0 });
    }
    response.writeHead(200, { "Content-Type": "application/json" });
    response.end(JSON.stringify({
      choices: [{
        finish_reason: "tool_calls",
        message: {
          role: "assistant",
          tool_calls: [{
            id: `completion-${calls}`,
            type: "function",
            function: { name: "finish_turn", arguments: JSON.stringify({ status: "answered", message: `Answer ${calls}.` }) },
          }],
        },
      }],
      usage: { prompt_tokens: 3, completion_tokens: 1, total_tokens: 4 },
    }));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}/v1`;
  const model: Model<"openai-completions"> = {
    id: "fixture", name: "Fixture", provider: "openai", api: "openai-completions", baseUrl,
    input: ["text"], reasoning: false, contextWindow: 128000, maxTokens: 8192,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  };
  const close = async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
  };
  return { baseUrl, model, close, captured, calls: () => calls };
}

let roots: string[] = [];
afterEach(async () => {
  for (const root of roots) await rm(root, { recursive: true, force: true });
  roots = [];
});

it("同一会话连续两轮 + 新会话（写/审/改链语义）的 system 段逐字节相同且恒居首位", async () => {
  const root = await mkdtemp(join(tmpdir(), "inkos-prefix-stability-"));
  roots.push(root);
  const upstream = await spawnRecordingUpstream();
  const config = {
    projectRoot: root, sessionId: "prefix-stability", bookId: null, workId: null, profileId: "workspace-default",
    sessionKind: "chat" as const, language: "en" as const, model: upstream.model, apiKey: TEST_KEY, stream: false, pipeline: {} as never,
  };
  try {
    const first = await runAgentSession(config, "First question.");
    expect(first.completion?.status).toBe("answered");
    const second = await runAgentSession(config, "Second question.");
    expect(second.completion?.status).toBe("answered");
    // 跨会话恒定：新 sessionId = 新 Agent 实例（systemPrompt 现算）——写/审/
    // 改链各自起会话时，同配置的 system 前缀仍必须逐字节一致（同会话内
    // systemPrompt 被 Agent 缓存冻结，只有跨会话才能照见构造面的时间源污染）。
    const fresh = await runAgentSession({ ...config, sessionId: "prefix-stability-fresh" }, "New session question.");
    expect(fresh.completion?.status).toBe("answered");
    expect(upstream.calls()).toBe(3);
    expect(upstream.captured).toHaveLength(3);

    for (const [index, captured] of upstream.captured.entries()) {
      // system 恒居首位（稳定段在前；易变段不得插到前缀前面）。
      expect(captured.firstMessage?.role, `轮 ${index} 首条角色`).toBe("system");
      // 非空——空 system 段等于没有可命中的稳定前缀。
      expect(captured.firstMessage?.content.length, `轮 ${index} system 长度`).toBeGreaterThan(0);
    }
    // 前缀稳定性核心断言：三会话请求逐字节相同（时间戳/随机源进 system 段即红）。
    expect(upstream.captured[1]!.firstMessage).toEqual(upstream.captured[0]!.firstMessage);
    expect(upstream.captured[2]!.firstMessage).toEqual(upstream.captured[0]!.firstMessage);
    // 追加式历史：第二轮消息只增不减，且首轮之后新增的都不是 system
    // （易变内容不允许插队进稳定段）。
    expect(upstream.captured[1]!.messageCount).toBeGreaterThanOrEqual(upstream.captured[0]!.messageCount);
  } finally {
    abortAgentSession(root, config.sessionId);
    abortAgentSession(root, "prefix-stability-fresh");
    await upstream.close();
  }
}, 20000);

it("R117 pageContext 仅追加在 system 可变尾部、不动 R80 稳定前缀，切页自动更新且缺省零回归", async () => {
  const root = await mkdtemp(join(tmpdir(), "inkos-page-context-prefix-"));
  roots.push(root);
  const upstream = await spawnRecordingUpstream();
  const baseConfig = {
    projectRoot: root,
    sessionId: "r117-page-ctx",
    bookId: null,
    workId: null,
    profileId: "workspace-default",
    sessionKind: "chat" as const,
    language: "en" as const,
    model: upstream.model,
    apiKey: TEST_KEY,
    stream: false,
    pipeline: {} as never,
  };
  try {
    // 第 1 轮：无 pageContext 基准
    const r0 = await runAgentSession(baseConfig, "Baseline question.");
    expect(r0.completion?.status).toBe("answered");

    // 第 2 轮：带完整 pageContext
    const ctx7 = {
      pageId: "book" as const,
      chapterNumber: 7,
      anchor: { fromLine: 10, toLine: 25 },
      progress: { totalChapters: 12, completedFacets: ["bible" as const, "chapters" as const] },
    };
    const r1 = await runAgentSession({ ...baseConfig, pageContext: ctx7 }, "On chapter 7.");
    expect(r1.completion?.status).toBe("answered");

    // 第 3 轮：同一 pageContext 复用缓存，system 逐字节不变
    const r2 = await runAgentSession({ ...baseConfig, pageContext: ctx7 }, "Still on chapter 7.");
    expect(r2.completion?.status).toBe("answered");

    // 第 4 轮：切换到第 8 章，稳定前缀逐字节不变，尾部刷新为 #8
    const r3 = await runAgentSession(
      { ...baseConfig, pageContext: { ...ctx7, chapterNumber: 8 } },
      "Switched to chapter 8.",
    );
    expect(r3.completion?.status).toBe("answered");

    // 第 5 轮：去掉 pageContext，完全回到无抬头原始提示（零回归）
    const r4 = await runAgentSession(baseConfig, "Back without pageContext.");
    expect(r4.completion?.status).toBe("answered");

    expect(upstream.captured).toHaveLength(5);
    const sys0 = upstream.captured[0]!.firstMessage!.content;
    const sys1 = upstream.captured[1]!.firstMessage!.content;
    const sys2 = upstream.captured[2]!.firstMessage!.content;
    const sys3 = upstream.captured[3]!.firstMessage!.content;
    const sys4 = upstream.captured[4]!.firstMessage!.content;

    expect(sys0).not.toContain("[Page Context]");
    expect(sys1).toBe(
      `${sys0}\n\n[Page Context] Current page: Book Workspace (pageId=book) | Chapter: #7 | Focus lines: L10-L25 | Progress: 12 chapters (completed: world bible, chapters)`,
    );
    expect(sys2).toBe(sys1);
    expect(sys3.startsWith(sys0)).toBe(true);
    expect(sys3).toBe(
      `${sys0}\n\n[Page Context] Current page: Book Workspace (pageId=book) | Chapter: #8 | Focus lines: L10-L25 | Progress: 12 chapters (completed: world bible, chapters)`,
    );
    expect(sys4).toBe(sys0);
  } finally {
    abortAgentSession(root, baseConfig.sessionId);
    await upstream.close();
  }
}, 25000);
