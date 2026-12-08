import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createStudioServer } from "../api/server.js";

describe("POST /api/v1/agent pageContext contract (R117/1816)", () => {
  let root: string;
  let app: ReturnType<typeof createStudioServer>;
  const J = { "Content-Type": "application/json" };

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "page-context-route-"));
    for (const key of ["INKOS_LLM_API_KEY", "INKOS_LLM_BASE_URL", "INKOS_LLM_MODEL", "INKOS_LLM_SERVICE"]) {
      vi.stubEnv(key, "");
    }
    await writeFile(
      join(root, "inkos.json"),
      JSON.stringify({
        name: "page-context-test",
        version: "0.1.0",
        language: "zh",
        llm: {
          service: "openai",
          provider: "openai",
          configSource: "studio",
          model: "gpt-4o-mini",
        },
      }),
      "utf-8",
    );
    app = createStudioServer({} as never, root);
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    await rm(root, { recursive: true, force: true });
  });

  async function createSession(): Promise<string> {
    const res = await app.request("/api/v1/sessions", {
      method: "POST",
      headers: J,
      body: JSON.stringify({ sessionKind: "chat" }),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { session: { sessionId: string } };
    return body.session.sessionId;
  }

  it("rejects malformed or non-closed-set pageContext with 400 INVALID_PAGE_CONTEXT", async () => {
    const sessionId = await createSession();
    const badPayloads = [
      "book",
      ["book"],
      { pageId: "non-existent-page" },
      { pageId: "chapter", selectedText: "free text forbidden" },
      { pageId: "chapter", chapterNumber: 0 },
      { pageId: "chapter", chapterNumber: 1e20 },
      { pageId: "chapter", anchor: { fromLine: 15, toLine: 10 } },
      { pageId: "book", progress: { totalChapters: 3, completedFacets: ["arbitrary"] } },
      { pageId: "book", progress: { totalChapters: 3, completedFacets: Array.from({ length: 33 }, () => "bible") } },
    ];
    for (const pageContext of badPayloads) {
      const res = await app.request("/api/v1/agent", {
        method: "POST",
        headers: J,
        body: JSON.stringify({
          instruction: "hello",
          sessionId,
          pageContext,
        }),
      });
      expect(res.status, JSON.stringify(pageContext)).toBe(400);
      const body = (await res.json()) as { error?: { code?: string; message?: string } };
      expect(body.error?.code, JSON.stringify(pageContext)).toBe("INVALID_PAGE_CONTEXT");
    }
  });

  it("accepts valid closed-set pageContext without altering LLM config guard or confirmed action routing", async () => {
    const sessionId = await createSession();
    // 聊天轮带合法 pageContext：仍穿过参数校验，到达 LLM 配置守卫返回 400 LLM_CONFIG_ERROR
    const chatRes = await app.request("/api/v1/agent", {
      method: "POST",
      headers: J,
      body: JSON.stringify({
        instruction: "帮我看看当前页面",
        sessionId,
        pageContext: {
          pageId: "book",
          chapterNumber: 3,
          anchor: { fromLine: 5, toLine: 12 },
          progress: { totalChapters: 8, completedFacets: ["bible", "chapters"] },
        },
      }),
    });
    expect(chatRes.status).toBe(400);
    const chatBody = (await chatRes.json()) as { error?: { code?: string } };
    expect(chatBody.error?.code).toBe("LLM_CONFIG_ERROR");

    // 确认式结构动作带合法 pageContext：不因 pageContext 被误路由到聊天轮守卫
    const actionRes = await app.request("/api/v1/agent", {
      method: "POST",
      headers: J,
      body: JSON.stringify({
        instruction: "remove node",
        sessionId,
        actionSource: "button",
        requestedIntent: "remove_node",
        pageContext: { pageId: "film" },
      }),
    });
    const actionBody = (await actionRes.json().catch(() => null)) as { error?: { code?: string } } | null;
    expect(actionBody?.error?.code).not.toBe("INVALID_PAGE_CONTEXT");
    expect(actionBody?.error?.code).not.toBe("LLM_CONFIG_ERROR");
  });

  it("handles non-object and malformed JSON payloads on POST /api/v1/agent with 400 instead of 500 (1817 G5)", async () => {
    for (const rawBody of ["null", "[]", "\"text\"", "{invalid"]) {
      const res = await app.request("/api/v1/agent", {
        method: "POST",
        headers: J,
        body: rawBody,
      });
      expect(res.status, rawBody).toBe(400);
      const body = (await res.json()) as { error?: string };
      expect(body.error, rawBody).toBe("No instruction provided");
    }
  });
});
