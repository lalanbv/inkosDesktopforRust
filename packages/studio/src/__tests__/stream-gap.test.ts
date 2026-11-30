import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createStudioServer } from "../api/server.js";

/**
 * R93（1734 号）：SSE anchor 帧与帧 `id:`（TS 腿端点面；Rust sse.rs
 * events 流测试镜像同水位）。anchor 帧形态 `id: <seq>` + `event:
 * stream:anchor` + `data: {"seq":N}`——客户端缺口计算数据源。不做服务端
 * 重放、不下发 `retry:`（帧面无 retry 字段即契约）。
 */
describe("SSE anchor 与帧 id（R93/1734 号）", () => {
  let root: string;
  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "r93-sse-"));
  });
  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it("连接建立帧序列：ping → stream:anchor（id+seq 负载）", async () => {
    const app = createStudioServer({} as never, root);
    const response = await app.request("/api/v1/events");
    expect(response.status).toBe(200);
    const reader = response.body!.getReader();
    const decoder = new TextDecoder();
    let text = "";
    const deadline = Date.now() + 5000;
    while (!text.includes("event: stream:anchor") && Date.now() < deadline) {
      const { value, done } = await reader.read();
      if (done) break;
      text += decoder.decode(value, { stream: true });
    }
    await reader.cancel().catch(() => undefined);
    expect(text).toContain("event: ping");
    // anchor 帧形态：hono 帧序 event→data→id（id 行在帧尾；Rust 腿 axum
    // 帧序不同——双腿断言各自按引擎帧序，契约面=三字段都在帧内）。
    expect(text).toMatch(/event: stream:anchor\ndata: [^\n]*\nid: \d+/);
    expect(text).toContain('"seq":');
    // 契约负面：不下发 retry: 字段（不做服务端重放语义的一半——重放由
    // task:snapshot / session replay 承担）
    expect(text).not.toContain("retry:");
  });
});
