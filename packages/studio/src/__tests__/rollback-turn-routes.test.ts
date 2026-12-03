import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createStudioServer } from "../api/server.js";
import { transcriptPath } from "@actalk/inkos-core";

/**
 * R87 批二：聊天轮次检查点「回到本轮之前」端点（1760 数据面 + 1762 端点接线；
 * 并行会话实施、随上游合并轮一并落库——归属勘误见 1762 号档案）。
 *
 * 契约面：turnIndex 形态守卫 400 / 越界 404 TURN_NOT_FOUND / 缺会话 404 /
 * 成功回退 = branch 到该轮 request_started 之前（append-only 可切回）+
 * turnRollbackPlan 触碰面列出（filesRolledBack 恒 false 显式备案）。
 * 与 engine-rs 侧回退计划纯函数 turn_rollback_plan（1760 批一 golden）同源。
 */
describe("session rollback-turn route (R87 批二)", () => {
  let root: string;
  const SESSION = "sess-rollback-test";

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "rollback-turn-"));
    await mkdir(join(root, ".inkos", "sessions"), { recursive: true });
    const base = { version: 1 as const, sessionId: SESSION };
    const events = [
      { ...base, type: "session_created", seq: 0, timestamp: 1_000, bookId: null, title: null, createdAt: 1_000, updatedAt: 1_000 },
      // 第 0 轮：纯对话（无工具执行）。turnRollbackPlan 轮边界=user 消息锚
      //（1760 批一契约）——夹具每轮带 user 消息事件。
      { ...base, type: "request_started", seq: 1, timestamp: 1_001, requestId: "r0", input: "先打个招呼" },
      { ...base, type: "message", seq: 2, timestamp: 1_001, requestId: "r0", uuid: "u0", parentUuid: null, role: "user", message: { text: "先打个招呼" } },
      { ...base, type: "message", seq: 3, timestamp: 1_001, requestId: "r0", uuid: "u0a", parentUuid: "u0", role: "assistant",
        display: { completion: { status: "answered", message: "你好。" } }, message: { text: "你好。" } },
      { ...base, type: "request_committed", seq: 4, timestamp: 1_002, requestId: "r0" },
      // 第 1 轮：带写链工具执行（触碰面应含章文件）
      { ...base, type: "request_started", seq: 5, timestamp: 1_003, requestId: "r1", input: "写第一章" },
      { ...base, type: "message", seq: 6, timestamp: 1_003, requestId: "r1", uuid: "u1", parentUuid: "u0a", role: "user", message: { text: "写第一章" } },
      { ...base, type: "message", seq: 7, timestamp: 1_003, requestId: "r1", uuid: "u1a", parentUuid: "u1", role: "assistant",
        display: {
          completion: { status: "delivered", message: "写好了。" },
          // write_truth_file = mutation-kind golden 表内 ProjectWrite 工具（1760
          // 批一注册表；表外名会走 hasUnknownMutation 降级支——彼形态由 golden
          // 向量钉定，此处钉表内工具的正判定面）。
          toolExecutions: [{ tool: "write_truth_file", args: { path: "chapters/0001_风起.md" }, result: { ok: true } }],
        }, message: { text: "写好了。" } },
      { ...base, type: "request_committed", seq: 8, timestamp: 1_004, requestId: "r1" },
    ];
    await writeFile(
      transcriptPath(root, SESSION),
      events.map((e) => JSON.stringify(e)).join("\n") + "\n",
      "utf-8",
    );
  });
  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it("rolls back to before a turn via the branch base and lists touched files without touching bytes", async () => {
    const app = createStudioServer({} as never, root);

    // 回退第 1 轮（写链轮）：branch 到该轮 request_started(seq=4) 之前
    const rolled = await app.request(`/api/v1/sessions/${SESSION}/rollback-turn`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ turnIndex: 1 }),
    });
    expect(rolled.status).toBe(200);
    const body = await rolled.json() as {
      ok: boolean; head: number | null; branchCount: number; rolledBackTurns: number;
      touchedFiles: readonly string[]; hasMutatingTools: boolean; hasUnknownMutation: boolean;
      filesRolledBack: boolean; filesNote?: string;
    };
    expect(body.ok).toBe(true);
    expect(body.head).toBe(4); // replay 语义：锚前一事件 seq（第 0 轮 committed）
    expect(body.branchCount).toBe(1);
    expect(body.rolledBackTurns).toBe(1);
    // 触碰面：写链工具（create_chapter 带文件级键）进触碰面；纯对话轮不产生触碰
    expect(body.touchedFiles).toEqual(["chapters/0001_风起.md"]);
    expect(body.hasMutatingTools).toBe(true);
    expect(body.hasUnknownMutation).toBe(false);
    // 批三备案：字节面还原未接线，恒 false 显式声明（不静默假装还原）
    expect(body.filesRolledBack).toBe(false);
    expect(typeof body.filesNote).toBe("string");

    // append-only 可切回：旧链事件仍在，branches 读面能看到弃用标记
    const after = await app.request(`/api/v1/sessions/${SESSION}`);
    expect(after.status).toBe(200);
    const derived = ((await after.json()) as { session: { head: unknown; branchCount: unknown } }).session;
    expect(derived.head).toBe(4);
    expect(derived.branchCount).toBe(1);
  });

  it("rejects malformed turnIndex, out-of-range turns and missing sessions", async () => {
    const app = createStudioServer({} as never, root);

    // 形态守卫：非整数/负数/缺参 → 400 INVALID_TURN_INDEX
    for (const turnIndex of [-1, 1.5, "0", null]) {
      const bad = await app.request(`/api/v1/sessions/${SESSION}/rollback-turn`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ turnIndex }),
      });
      expect(bad.status).toBe(400);
      const badBody = await bad.json() as { code?: string } | { error?: { code?: string } };
      expect(JSON.stringify(badBody)).toContain("INVALID_TURN_INDEX");
    }

    // 越界 → 404 TURN_NOT_FOUND（两轮：0/1 合法，2 越界；越界在 plan null 判据复判）
    const outOfRange = await app.request(`/api/v1/sessions/${SESSION}/rollback-turn`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ turnIndex: 2 }),
    });
    expect(outOfRange.status).toBe(404);
    const rangeBody = await outOfRange.json() as { error: { code?: string } };
    expect(rangeBody.error.code).toBe("TURN_NOT_FOUND");

    // 缺会话 → 404
    const missing = await app.request("/api/v1/sessions/sess-missing/rollback-turn", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ turnIndex: 0 }),
    });
    expect(missing.status).toBe(404);
  });

  it("rolls back turn 0 to the chain root (revoking all turns, touched set spans revoked rounds)", async () => {
    const app = createStudioServer({} as never, root);
    const rolled = await app.request(`/api/v1/sessions/${SESSION}/rollback-turn`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ turnIndex: 0 }),
    });
    expect(rolled.status).toBe(200);
    const body = await rolled.json() as { head: number | null; rolledBackTurns: number; touchedFiles: readonly string[]; hasMutatingTools: boolean };
    // 第 0 轮锚=seq1 → 回到链根（rawToSeq=0）；撤销面=该轮及其后全部轮次
    // ——第 1 轮的写链工具进触碰面（plan 面是「撤销范围内的触碰」非「该轮触碰」）。
    expect(body.rolledBackTurns).toBe(2);
    expect(body.touchedFiles).toEqual(["chapters/0001_风起.md"]);
    expect(body.hasMutatingTools).toBe(true);
  });
});
