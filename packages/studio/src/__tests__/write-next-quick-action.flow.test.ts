import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it, expect } from "vitest";
import { createWorkManifest, saveWorkManifest, evictAgentCache } from "@actalk/inkos-core";
import { createStudioServer } from "../api/server.js";
import { loadStudioTaskSnapshot } from "../api/task-store.js";

// 1827 复验轮：对话页快速动作「写下一章」（POST /agent，requestedIntent=write_next、
// actionSource=quick-action）的组参在 794 号把 startChapterNumber 定为必填后漏补——
// capability decode 恒拒、0s 失败卡（活体走查实证；write-next 路由的同款补法在位，
// 本分支漏了按族扫）。本测试钉「decode 必须通过、任务执行记录必须落盘」：
// 摘除 startChapterNumber 的反例即回 "params decode failed" 红。
it("write_next quick action params carry the durable next chapter (capability decode passes)", async () => {
  const root = await mkdtemp(join(tmpdir(), "inkos-write-next-quick-"));
  let sessionId: string | undefined;
  try {
    await mkdir(join(root, ".inkos"), { recursive: true });
    await writeFile(join(root, "inkos.json"), JSON.stringify({
      name: "fixture", version: "0.1.0", language: "en",
      llm: { defaultModel: "fixture", services: [{ service: "custom", name: "fixture", baseUrl: "http://127.0.0.1:9/" }] },
    }));
    await writeFile(join(root, ".inkos/secrets.json"), JSON.stringify({ services: { "custom:fixture": { apiKey: "fixture" } } }));
    // 真 manifest：保证请求穿过前置守卫、到达 capability decode（防断言自证——
    // 若夹具缺书，前置守卫先拒，摘键反例会存活）。
    await saveWorkManifest(root, createWorkManifest({ id: "book", title: "Fixture", profileId: "longform-novel", language: "en" }));
    const app = createStudioServer({} as never, root);
    const post = (body: unknown) => ({ method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
    const created = await (await app.request("/api/v1/sessions", post({ bookId: "book", sessionKind: "book" }))).json();
    sessionId = created.session?.sessionId as string;
    expect(sessionId, JSON.stringify(created)).toBeTruthy();
    // 管线会在 decode 之后的真实执行里失败（上游不可达）——本测试只钉 decode：
    // 错误体不得是 "params decode failed"，且任务执行记录已落盘。
    const response = await app.request("/api/v1/agent", post({
      sessionId, sessionKind: "book", activeBookId: "book",
      actionSource: "quick-action", requestedIntent: "write_next",
      instruction: "写下一章", clientRequestId: "probe-1827",
    }));
    const body = await response.json();
    const rendered = JSON.stringify(body);
    expect(rendered, `status=${response.status} body=${rendered.slice(0, 400)}`).not.toMatch(/params decode failed/);
    const task = await loadStudioTaskSnapshot(root, sessionId);
    expect(task?.execution, "decode 通过后任务执行记录应已落盘").toBeTruthy();
  } finally {
    if (sessionId) evictAgentCache(sessionId);
    await rm(root, { recursive: true, force: true });
  }
}, 20000);
