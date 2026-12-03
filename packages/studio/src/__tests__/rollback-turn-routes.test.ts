import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createStudioServer } from "../api/server.js";
import {
  archiveChapterVersion,
  listChapterVersions,
  transcriptPath,
  writeTextAtomic,
} from "@actalk/inkos-core";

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
      { ...base, type: "message", seq: 2, timestamp: 1_001, requestId: "r0", uuid: "u0", parentUuid: null, role: "user",
        display: { userInput: { text: "先打个招呼", language: "zh", attachments: [] } }, message: { text: "先打个招呼" } },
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

  // ── 1766 号修复回归（engine-rs/tests/rollback_turn_route.rs 对偶）──

  it("re-rolls back the continued chain to its active-chain predecessor instead of wiping it (P0)", async () => {
    const app = createStudioServer({} as never, root);
    // 第一次回退（turnIndex=1）→ head 4，branch_moved 落盘。
    const first = await app.request(`/api/v1/sessions/${SESSION}/rollback-turn`, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ turnIndex: 1 }),
    });
    expect(first.status).toBe(200);
    expect(((await first.json()) as { head: number }).head).toBe(4);

    // 续聊一轮（显式 parentSeq 接在 head 4 上：seq 10-13）。
    const base = { version: 1 as const, sessionId: SESSION };
    const continuation = [
      { ...base, type: "request_started", seq: 10, timestamp: 1_005, parentSeq: 4, requestId: "r2", input: "第二问" },
      { ...base, type: "message", seq: 11, timestamp: 1_005, parentSeq: 10, requestId: "r2", uuid: "u2", parentUuid: "u0a", role: "user",
        display: { userInput: { text: "第二问", language: "zh", attachments: [] } }, message: { text: "第二问" } },
      { ...base, type: "message", seq: 12, timestamp: 1_005, parentSeq: 11, requestId: "r2", uuid: "u2a", parentUuid: "u2", role: "assistant",
        display: { completion: { status: "answered", message: "好的。" } }, message: { text: "好的。" } },
      { ...base, type: "request_committed", seq: 13, timestamp: 1_006, parentSeq: 12, requestId: "r2" },
    ];
    await writeFile(transcriptPath(root, SESSION),
      continuation.map((event) => JSON.stringify(event)).join("\n") + "\n",
      { encoding: "utf-8", flag: "a" });

    // 再回退新轮（turnIndex=1）：head 必须落活跃链前驱 seq 4——旧实现取锚
    // seq-1（物理前驱 = branch_moved 元事件）会把整条活跃链读面清空。
    const second = await app.request(`/api/v1/sessions/${SESSION}/rollback-turn`, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ turnIndex: 1 }),
    });
    expect(second.status).toBe(200);
    const body = await second.json() as { head: number; rolledBackTurns: number; branchCount: number };
    expect(body.head).toBe(4);
    expect(body.rolledBackTurns).toBe(1);
    expect(body.branchCount).toBe(2);

    const after = await app.request(`/api/v1/sessions/${SESSION}`);
    const derived = ((await after.json()) as { session: { head: number; branchCount: number; messages: ReadonlyArray<{ role: string; content: string }> } }).session;
    expect(derived.head).toBe(4);
    expect(derived.branchCount).toBe(2);
    const texts = derived.messages.map((message) => message.content).join("\n");
    expect(texts).toContain("先打个招呼");
    expect(texts).not.toContain("第二问");
  });

  it("resets the leaf when the first turn anchor is the chain root", async () => {
    // 无 session_created 的 transcript：轮锚即链根（seq 0 在链位 0）→
    // resetLeaf（toSeq=null，head 置空）。旧实现 coerce 到 0 = branch 到锚
    // 自身（被回退轮的锚留在链上、head 0）。
    const base = { version: 1 as const, sessionId: SESSION };
    await writeFile(transcriptPath(root, SESSION), [
      JSON.stringify({ ...base, type: "request_started", seq: 0, timestamp: 1_000, parentSeq: null, requestId: "r0", input: "唯一一问" }),
      JSON.stringify({ ...base, type: "message", seq: 1, timestamp: 1_000, parentSeq: 0, requestId: "r0", uuid: "u0", parentUuid: null, role: "user", message: { text: "唯一一问" } }),
      JSON.stringify({ ...base, type: "message", seq: 2, timestamp: 1_000, parentSeq: 1, requestId: "r0", uuid: "u0a", parentUuid: "u0", role: "assistant",
        display: { completion: { status: "answered", message: "答。" } }, message: { text: "答。" } }),
      JSON.stringify({ ...base, type: "request_committed", seq: 3, timestamp: 1_001, parentSeq: 2, requestId: "r0" }),
    ].join("\n") + "\n", "utf-8");
    const app = createStudioServer({} as never, root);

    const rolled = await app.request(`/api/v1/sessions/${SESSION}/rollback-turn`, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ turnIndex: 0 }),
    });
    expect(rolled.status).toBe(200);
    const body = await rolled.json() as { head: number | null; branchCount: number; rolledBackTurns: number };
    expect(body.head).toBeNull();
    expect(body.branchCount).toBe(1);
    expect(body.rolledBackTurns).toBe(1);

    const after = await app.request(`/api/v1/sessions/${SESSION}`);
    expect(((await after.json()) as { session: { head: number | null } }).session.head).toBeNull();
  });

  it("accepts integral float turnIndex and rejects beyond MAX_SAFE_INTEGER like the Rust leg", async () => {
    const app = createStudioServer({} as never, root);
    // 1.0 与 1 同一数学值（此前 Rust as_i64 拒 1.0 = 跨腿分叉，两侧现同收）。
    const integral = await app.request(`/api/v1/sessions/${SESSION}/rollback-turn`, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ turnIndex: 1.0 }),
    });
    expect(integral.status).toBe(200);
    expect(((await integral.json()) as { head: number }).head).toBe(4);

    // 超 2^53-1 双端同界 400（1e30 数学上是整数但超出安全整数界）。
    const beyond = await app.request(`/api/v1/sessions/${SESSION}/rollback-turn`, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ turnIndex: 1e30 }),
    });
    expect(beyond.status).toBe(400);
    expect(JSON.stringify(await beyond.json())).toContain("INVALID_TURN_INDEX");
  });

  it("passes corrupted toolExecutions elements through without false unknown-mutation flags", async () => {
    // 元素级损坏是两端 reader 都放行的形态（z.array(z.unknown())/Vec<Value>）：
    // 旧 TS 实现把非字符串 tool 折叠成 "" → 误置 hasUnknownMutation 警示位
    // （Rust 同数据跳过不置位 = 跨腿分叉）；修复后原样透传计划函数内部防御。
    const base = { version: 1 as const, sessionId: SESSION };
    await writeFile(transcriptPath(root, SESSION), [
      JSON.stringify({ ...base, type: "session_created", seq: 0, timestamp: 1_000, bookId: null, title: null, createdAt: 1_000, updatedAt: 1_000 }),
      JSON.stringify({ ...base, type: "request_started", seq: 1, timestamp: 1_001, requestId: "r0", input: "损坏轮" }),
      JSON.stringify({ ...base, type: "message", seq: 2, timestamp: 1_001, requestId: "r0", uuid: "u0", parentUuid: null, role: "user", message: { text: "损坏轮" } }),
      JSON.stringify({ ...base, type: "message", seq: 3, timestamp: 1_001, requestId: "r0", uuid: "u0a", parentUuid: "u0", role: "assistant",
        display: { toolExecutions: [42, null, { tool: 7, args: { path: "chapters/x.md" } }, { args: {} }] }, message: { text: "。" } }),
      JSON.stringify({ ...base, type: "request_committed", seq: 4, timestamp: 1_002, requestId: "r0" }),
    ].join("\n") + "\n", "utf-8");
    const app = createStudioServer({} as never, root);

    const rolled = await app.request(`/api/v1/sessions/${SESSION}/rollback-turn`, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ turnIndex: 0 }),
    });
    expect(rolled.status).toBe(200);
    const body = await rolled.json() as {
      touchedFiles: readonly string[]; hasUnknownMutation: boolean; hasMutatingTools: boolean; rolledBackTurns: number;
    };
    expect(body.touchedFiles).toEqual([]);
    expect(body.hasUnknownMutation).toBe(false);
    expect(body.hasMutatingTools).toBe(false);
    expect(body.rolledBackTurns).toBe(1);
  });
});

/**
 * R87 批三/1765 号：execute:true 文件字节面还原活体——施工图验收场景
 * 「一轮改三章 → 回退 → 三章逐字节还原」。落盘面 = 章版本链
 * works/<id>/source/chapters/.versions/<NNNN>/（archiveChapterVersion 每次
 * 编辑恰存一档「改前内容」）；还原判定 = 链长计数（turnRollbackRestorePlan）；
 * R61 互不干扰 = 还原后链长不变（不插档）。
 */
describe("session rollback-turn execute:true (R87 批三 文件还原活体)", () => {
  const BOOK = "bkrestore";
  const CHAPTERS: ReadonlyArray<{ readonly number: number; readonly file: string; readonly before: string; readonly after: string }> = [
    { number: 1, file: "0001_风起.md", before: "第一章改前正文。", after: "第一章被本轮改写。结尾不同。" },
    { number: 2, file: "0002_云涌.md", before: "第二章改前正文。", after: "第二章被本轮改写。" },
    { number: 3, file: "0003_雷鸣.md", before: "第三章改前正文。", after: "第三章被本轮改写。" },
  ];
  let root: string;
  const SESSION = "sess-rollback-execute";
  let sourceDir: string;

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "rollback-turn-exec-"));
    // 章文件 + 改前版本档（模拟既有书在轮内被编辑一次的落盘效果：每次编辑
    // 先 archive 改前内容、再覆写章文件本体——edit-controller 同序）。
    sourceDir = join(root, "works", BOOK, "source");
    await mkdir(join(sourceDir, "chapters"), { recursive: true });
    for (const chapter of CHAPTERS) {
      await writeTextAtomic(join(sourceDir, "chapters", chapter.file), chapter.after);
      await archiveChapterVersion(sourceDir, chapter.number, chapter.before, "agent", new Date(1_700_000_000_000));
    }
    // 会话：第 0 轮纯对话；第 1 轮 replace 三章（白名单工具、带 bookId）。
    await mkdir(join(root, ".inkos", "sessions"), { recursive: true });
    const base = { version: 1 as const, sessionId: SESSION };
    const events = [
      { ...base, type: "session_created", seq: 0, timestamp: 1_000, bookId: BOOK, title: null, createdAt: 1_000, updatedAt: 1_000 },
      { ...base, type: "request_started", seq: 1, timestamp: 1_001, requestId: "r0", input: "先聊聊" },
      { ...base, type: "message", seq: 2, timestamp: 1_001, requestId: "r0", uuid: "u0", parentUuid: null, role: "user", message: { text: "先聊聊" } },
      { ...base, type: "message", seq: 3, timestamp: 1_001, requestId: "r0", uuid: "u0a", parentUuid: "u0", role: "assistant",
        display: { completion: { status: "answered", message: "好。" } }, message: { text: "好。" } },
      { ...base, type: "request_committed", seq: 4, timestamp: 1_002, requestId: "r0" },
      { ...base, type: "request_started", seq: 5, timestamp: 1_003, requestId: "r1", input: "改三章" },
      { ...base, type: "message", seq: 6, timestamp: 1_003, requestId: "r1", uuid: "u1", parentUuid: "u0a", role: "user", message: { text: "改三章" } },
      { ...base, type: "message", seq: 7, timestamp: 1_003, requestId: "r1", uuid: "u1a", parentUuid: "u1", role: "assistant",
        display: {
          completion: { status: "delivered", message: "改好了。" },
          toolExecutions: CHAPTERS.map((chapter, executionIndex) => ({
            id: `te1-${executionIndex}`,
            tool: "replace_chapter_text",
            label: `replace 第${chapter.number}章`,
            status: "completed" as const,
            args: { bookId: BOOK, chapterNumber: chapter.number, fullText: chapter.after },
            result: "ok",
            startedAt: 1_003,
            completedAt: 1_004,
          })),
        }, message: { text: "改好了。" } },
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

  it("验收活体：一轮改三章 execute:true 回退后三章逐字节还原，且版本链长度不变（R61 互不干扰）", async () => {
    const app = createStudioServer({} as never, root);
    const rolled = await app.request(`/api/v1/sessions/${SESSION}/rollback-turn`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ turnIndex: 1, execute: true }),
    });
    expect(rolled.status).toBe(200);
    const body = await rolled.json() as {
      ok: boolean; head: number | null; rolledBackTurns: number;
      filesRolledBack: number; filesNote?: string;
      fileActions: ReadonlyArray<{ bookId: string; chapterNumber: number; action: string; versionId?: string; reason?: string; path?: string }>;
      unrestorableMutations: ReadonlyArray<{ tool: string; reason: string; count: number }>;
    };
    expect(body.ok).toBe(true);
    expect(body.rolledBackTurns).toBe(1);
    expect(body.filesRolledBack).toBe(3);
    expect(body.fileActions).toHaveLength(3);
    for (const [index, action] of body.fileActions.entries()) {
      expect(action.bookId).toBe(BOOK);
      expect(action.chapterNumber).toBe(CHAPTERS[index]!.number);
      expect(action.action).toBe("restore");
      expect(action.versionId).toMatch(/_agent_/);
      expect(action.path).toBe(`works/${BOOK}/source/chapters/${CHAPTERS[index]!.file}`);
    }
    expect(body.unrestorableMutations).toEqual([]);

    // 验收核心：三章逐字节还原 = 改前正文。
    for (const chapter of CHAPTERS) {
      const content = await readFile(join(sourceDir, "chapters", chapter.file), "utf-8");
      expect(content, `第 ${chapter.number} 章字节面`).toBe(chapter.before);
    }

    // R61 互不干扰：还原不插档——每章版本链长度不变（仍各 1 条）。
    for (const chapter of CHAPTERS) {
      const versions = await listChapterVersions(sourceDir, chapter.number);
      expect(versions, `第 ${chapter.number} 章版本链`).toHaveLength(1);
      expect(versions[0]!.source).toBe("agent");
    }

    // 会话面：回退生效（head = 第 0 轮 committed）。
    const after = await app.request(`/api/v1/sessions/${SESSION}`);
    const derived = ((await after.json()) as { session: { head: unknown } }).session;
    expect(derived.head).toBe(4);
  });

  it("execute 缺省（批二契约零变化）与白名单外工具逐条降级、未知突变工具 400 不执行", async () => {
    // ① execute 缺省：filesRolledBack 恒 false + filesNote，文件面零触碰。
    const app = createStudioServer({} as never, root);
    const plain = await app.request(`/api/v1/sessions/${SESSION}/rollback-turn`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ turnIndex: 1 }),
    });
    expect(plain.status).toBe(200);
    const plainBody = await plain.json() as { filesRolledBack: boolean; filesNote?: string; fileActions?: unknown };
    expect(plainBody.filesRolledBack).toBe(false);
    expect(typeof plainBody.filesNote).toBe("string");
    expect(plainBody.fileActions).toBeUndefined();
    const untouched = await readFile(join(sourceDir, "chapters", CHAPTERS[0]!.file), "utf-8");
    expect(untouched).toBe(CHAPTERS[0]!.after);

    // ② 白名单外写工具：降级备案不执行（write_truth_file 无版本链）。
    const mixedBase = { version: 1 as const, sessionId: "sess-rollback-mixed" };
    const mixedEvents = [
      { ...mixedBase, type: "session_created", seq: 0, timestamp: 1_000, bookId: BOOK, title: null, createdAt: 1_000, updatedAt: 1_000 },
      { ...mixedBase, type: "request_started", seq: 1, timestamp: 1_001, requestId: "r0", input: "改一章加真值" },
      { ...mixedBase, type: "message", seq: 2, timestamp: 1_001, requestId: "r0", uuid: "v0", parentUuid: null, role: "user", message: { text: "改一章加真值" } },
      { ...mixedBase, type: "message", seq: 3, timestamp: 1_001, requestId: "r0", uuid: "v0a", parentUuid: "v0", role: "assistant",
        display: {
          completion: { status: "delivered", message: "完成。" },
          toolExecutions: [
            { id: "te0-0", tool: "replace_chapter_text", label: "replace 第1章", status: "completed" as const, args: { bookId: BOOK, chapterNumber: 1, fullText: "x" }, result: "ok", startedAt: 1_001, completedAt: 1_002 },
            { id: "te0-1", tool: "write_truth_file", label: "write 真值", status: "completed" as const, args: { bookId: BOOK, fileName: "current_focus.md", content: "新焦点" }, result: "ok", startedAt: 1_001, completedAt: 1_002 },
          ],
        }, message: { text: "完成。" } },
      { ...mixedBase, type: "request_committed", seq: 4, timestamp: 1_002, requestId: "r0" },
    ];
    await writeFile(transcriptPath(root, "sess-rollback-mixed"), mixedEvents.map((e) => JSON.stringify(e)).join("\n") + "\n", "utf-8");
    const mixed = await app.request("/api/v1/sessions/sess-rollback-mixed/rollback-turn", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ turnIndex: 0, execute: true }),
    });
    expect(mixed.status).toBe(200);
    const mixedBody = await mixed.json() as {
      filesRolledBack: number;
      fileActions: ReadonlyArray<{ chapterNumber: number; action: string; versionId?: string; reason?: string }>;
      unrestorableMutations: ReadonlyArray<{ tool: string; reason: string; count: number }>;
    };
    expect(mixedBody.filesRolledBack).toBe(1);
    expect(mixedBody.fileActions).toEqual([
      { bookId: BOOK, chapterNumber: 1, action: "restore", versionId: expect.stringMatching(/_agent_/), path: `works/${BOOK}/source/chapters/${CHAPTERS[0]!.file}` },
    ]);
    expect(mixedBody.unrestorableMutations).toEqual([
      { tool: "write_truth_file", reason: "no-version-chain", count: 1 },
    ]);

    // ③ 未知突变工具（表外名）：400 UNSUPPORTED_ROLLBACK——不猜不执行。
    const unknownBase = { version: 1 as const, sessionId: "sess-rollback-unknown" };
    const unknownEvents = [
      { ...unknownBase, type: "session_created", seq: 0, timestamp: 1_000, bookId: BOOK, title: null, createdAt: 1_000, updatedAt: 1_000 },
      { ...unknownBase, type: "request_started", seq: 1, timestamp: 1_001, requestId: "r0", input: "神秘工具" },
      { ...unknownBase, type: "message", seq: 2, timestamp: 1_001, requestId: "r0", uuid: "w0", parentUuid: null, role: "user", message: { text: "神秘工具" } },
      { ...unknownBase, type: "message", seq: 3, timestamp: 1_001, requestId: "r0", uuid: "w0a", parentUuid: "w0", role: "assistant",
        display: {
          completion: { status: "delivered", message: "完成。" },
          toolExecutions: [{ id: "un-0", tool: "totally_unknown_tool", label: "未知", status: "completed" as const, args: {}, result: "ok", startedAt: 1_001, completedAt: 1_002 }],
        }, message: { text: "完成。" } },
      { ...unknownBase, type: "request_committed", seq: 4, timestamp: 1_002, requestId: "r0" },
    ];
    await writeFile(transcriptPath(root, "sess-rollback-unknown"), unknownEvents.map((e) => JSON.stringify(e)).join("\n") + "\n", "utf-8");
    const unknown = await app.request("/api/v1/sessions/sess-rollback-unknown/rollback-turn", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ turnIndex: 0, execute: true }),
    });
    expect(unknown.status).toBe(400);
    const unknownBody = await unknown.json() as { code?: string } | { error?: { code?: string } };
    expect(JSON.stringify(unknownBody)).toContain("UNSUPPORTED_ROLLBACK");
    // 会话未动（先文件后会话的序：400 在 branch 之前抛出）。
    const stillThere = await app.request("/api/v1/sessions/sess-rollback-unknown");
    expect(stillThere.status).toBe(200);
  });

  it("链长不足与新增章降级：version-pruned / no-versions 显式 skip，不猜不还原", async () => {
    // 第 2 章清空版本链（新增章语义：本轮之前不存在）；第 3 章链仅 1 档
    //（beforeEach 的 agent 档）而本轮记 2 次 patch——1 < 2 → version-pruned。
    const versionsDir2 = join(sourceDir, "chapters", ".versions", "0002");
    await rm(versionsDir2, { recursive: true, force: true });
    const base = { version: 1 as const, sessionId: "sess-rollback-degraded" };
    const events = [
      { ...base, type: "session_created", seq: 0, timestamp: 1_000, bookId: BOOK, title: null, createdAt: 1_000, updatedAt: 1_000 },
      { ...base, type: "request_started", seq: 1, timestamp: 1_001, requestId: "r0", input: "改章" },
      { ...base, type: "message", seq: 2, timestamp: 1_001, requestId: "r0", uuid: "d0", parentUuid: null, role: "user", message: { text: "改章" } },
      { ...base, type: "message", seq: 3, timestamp: 1_001, requestId: "r0", uuid: "d0a", parentUuid: "d0", role: "assistant",
        display: {
          completion: { status: "delivered", message: "完成。" },
          toolExecutions: [
            { id: "de-0", tool: "patch_chapter_text", label: "patch 第2章", status: "completed" as const, args: { bookId: BOOK, chapterNumber: 2, targetText: "a", replacementText: "b" }, result: "ok", startedAt: 1_001, completedAt: 1_002 },
            { id: "de-1", tool: "patch_chapter_text", label: "patch 第3章 a→b", status: "completed" as const, args: { bookId: BOOK, chapterNumber: 3, targetText: "a", replacementText: "b" }, result: "ok", startedAt: 1_001, completedAt: 1_002 },
            { id: "de-2", tool: "patch_chapter_text", label: "patch 第3章 c→d", status: "completed" as const, args: { bookId: BOOK, chapterNumber: 3, targetText: "c", replacementText: "d" }, result: "ok", startedAt: 1_001, completedAt: 1_002 },
          ],
        }, message: { text: "完成。" } },
      { ...base, type: "request_committed", seq: 4, timestamp: 1_002, requestId: "r0" },
    ];
    await writeFile(transcriptPath(root, "sess-rollback-degraded"), events.map((e) => JSON.stringify(e)).join("\n") + "\n", "utf-8");
    const app = createStudioServer({} as never, root);
    const rolled = await app.request("/api/v1/sessions/sess-rollback-degraded/rollback-turn", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ turnIndex: 0, execute: true }),
    });
    expect(rolled.status).toBe(200);
    const body = await rolled.json() as {
      filesRolledBack: number;
      fileActions: ReadonlyArray<{ chapterNumber: number; action: string; reason?: string }>;
    };
    // 第 2 章链空 → no-versions；第 3 章链 2 档 ≤ 2 次编辑 → version-pruned。
    expect(body.filesRolledBack).toBe(0);
    expect(body.fileActions).toEqual([
      { bookId: BOOK, chapterNumber: 2, action: "skip", reason: "no-versions" },
      { bookId: BOOK, chapterNumber: 3, action: "skip", reason: "version-pruned" },
    ]);
  });
});
