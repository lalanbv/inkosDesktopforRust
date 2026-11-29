import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { generateImageFromPrompt } from "../pipeline/short-fiction-runner.js";
import { createEmbeddingClient } from "../retrieval/embedding-client.js";
import { wrapLLMError } from "../llm/provider.js";
import { createFileSink, createLogger } from "../utils/logger.js";

/**
 * R92（1724 号）：TS 腿密钥与错误面脱敏哨兵测试。
 *
 * 沿用 INKOS_TEST_LLM_KEY env 注入 + `test-key-` 回退惯例（855 号凭据形态守卫），
 * 验证：①Gemini 封面密钥走 x-goog-api-key 请求头、URL 绝不含 ?key= 或哨兵值；
 * ②封面 / 嵌入 / 模型错误出口在网关回显密钥时绝不泄漏哨兵值；
 * ③日志落盘通道（inkos.log）绝不落盘查询串/Bearer/x-goog-api-key 密钥值；
 * ④静态守卫：生产源码不含 `:generateContent?key=`。
 */

const SENTINEL = process.env.INKOS_TEST_LLM_KEY?.trim() || "test-key-r92-sentinel-9f8e7d6c";

async function withLoopbackServer(
  handler: (req: IncomingMessage, res: ServerResponse) => void,
  run: (baseUrl: string) => Promise<void>,
): Promise<void> {
  const server = createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") {
    server.close();
    throw new Error("failed to bind loopback test server");
  }
  const baseUrl = `http://127.0.0.1:${address.port}`;
  try {
    await run(baseUrl);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

describe("R92 密钥与错误面脱敏哨兵（TS 腿）", () => {
  const tempRoots: string[] = [];
  afterEach(async () => {
    for (const dir of tempRoots.splice(0)) {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("Gemini 封面走 x-goog-api-key 请求头，URL 无 ?key= 且网关 500 回显错误串不含哨兵值", async () => {
    let seenUrl = "";
    let seenHeader: string | string[] | undefined;
    const responseJson = JSON.stringify({
      error: `gateway rejected ?key=${SENTINEL} and Bearer ${SENTINEL} and raw ${SENTINEL}`,
    });
    await withLoopbackServer(
      (req, res) => {
        seenUrl = req.url ?? "";
        seenHeader = req.headers["x-goog-api-key"];
        res.writeHead(500, { "Content-Type": "application/json" });
        res.end(responseJson);
      },
      async (baseUrl) => {
        let caught = "";
        try {
          await generateImageFromPrompt(
            {
              api: "gemini",
              baseUrl,
              model: "gemini-3.1-flash-image-preview",
              apiKey: SENTINEL,
            },
            "ink wash landscape",
            "1024x1024",
          );
        } catch (error) {
          caught = error instanceof Error ? error.message : String(error);
        }
        expect(seenUrl).toBe("/models/gemini-3.1-flash-image-preview:generateContent");
        expect(seenUrl).not.toContain("?key=");
        expect(seenUrl).not.toContain(SENTINEL);
        expect(seenHeader).toBe(SENTINEL);
        expect(caught).toContain("HTTP 500");
        expect(caught).toContain("[REDACTED]");
        expect(caught).not.toContain(SENTINEL);
      },
    );
  });

  it("嵌入客户端在网关 500 回显密钥时错误串不含哨兵值", async () => {
    const envVar = "INKOS_R92_SENTINEL_EMBED_KEY";
    const prev = process.env[envVar];
    process.env[envVar] = SENTINEL;
    const responseJson = JSON.stringify({
      error: `upstream echo Authorization: Bearer ${SENTINEL} raw=${SENTINEL}`,
    });
    try {
      await withLoopbackServer(
        (_req, res) => {
          res.writeHead(500, { "Content-Type": "application/json" });
          res.end(responseJson);
        },
        async (baseUrl) => {
          const client = createEmbeddingClient({
            provider: "openai-compatible",
            baseUrl,
            model: "text-embedding-3-small",
            apiKeyEnv: envVar,
          });
          expect(client).not.toBeNull();
          let caught = "";
          try {
            await client!.embed(["测试段落"]);
          } catch (error) {
            caught = error instanceof Error ? error.message : String(error);
          }
          expect(caught).toContain("HTTP 500");
          expect(caught).toContain("[REDACTED]");
          expect(caught).not.toContain(SENTINEL);
        },
      );
    } finally {
      if (prev === undefined) delete process.env[envVar];
      else process.env[envVar] = prev;
    }
  });

  it("wrapLLMError 对 400/5xx 与兜底错误串均脱敏", () => {
    const err400 = wrapLLMError(
      Object.assign(new Error("400 Bad Request"), {
        error: { message: `bad header x-goog-api-key: ${SENTINEL} and ?key=${SENTINEL}` },
      }),
    );
    expect(err400.message).toContain("[REDACTED]");
    expect(err400.message).not.toContain(SENTINEL);

    const err5xx = wrapLLMError(
      Object.assign(new Error("500 status code (no body)"), {
        error: { reason: "UPSTREAM_ECHO", message: `Bearer ${SENTINEL}` },
      }),
    );
    expect(err5xx.message).toContain("[REDACTED]");
    expect(err5xx.message).not.toContain(SENTINEL);

    const errFallback = wrapLLMError(
      new Error(`unexpected upstream failure with Bearer ${SENTINEL} at ?api_key=${SENTINEL}`),
    );
    expect(errFallback.message).toContain("[REDACTED]");
    expect(errFallback.message).not.toContain(SENTINEL);
  });

  it("logger + file sink 落盘日志行脱敏（查询串/Bearer/x-goog-api-key）", async () => {
    const root = await mkdtemp(join(tmpdir(), "r92-logger-"));
    tempRoots.push(root);
    const logPath = join(root, "inkos.log");
    const logger = createLogger({
      tag: "r92-sentinel",
      sinks: [createFileSink(logPath)],
    });
    logger.error(
      `failed POST /models/x:generateContent?key=${SENTINEL} header x-goog-api-key: ${SENTINEL} Bearer ${SENTINEL}`,
    );
    const disk = await readFile(logPath, "utf-8");
    expect(disk).toContain("[REDACTED]");
    expect(disk).not.toContain(SENTINEL);
    // 落盘 JSON 行保持合法可解析
    const parsed = JSON.parse(disk.trim()) as { message: string };
    expect(parsed.message).not.toContain(SENTINEL);
  });

  it("静态守卫：short-fiction-runner.ts 生产代码不再含 ?key= 查询串拼装", async () => {
    const runner = await readFile(
      new URL("../pipeline/short-fiction-runner.ts", import.meta.url),
      "utf-8",
    );
    expect(runner).not.toContain(":generateContent?key=");
    expect(runner).toContain("x-goog-api-key");
  });
});
