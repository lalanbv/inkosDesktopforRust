//! R103 批一/1800 审查轮：章替换事务**不清除批注边车**（作者持久数据）。
//! 活体走查实证：修复前保存一章会把 story/runtime/chapter-NNNN.annotations.json
//! 连同写作交接物一起静默删光——直接违反「失锚不清除」核心语义（正文修改
//! 恰是失锚高发场景）。Rust edit_controller 清理测试同水位镜像。
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { StateManager } from "../state/manager.js";
import { executeEditTransaction, type EditExecutionDeps } from "../interaction/edit-controller.js";

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe("chapter-replace 不清除批注边车（1800 审查轮）", () => {
  it("plan/intent 交接物被清，user-brief 与 annotations.json 幸存", async () => {
    const root = await mkdtemp(join(tmpdir(), "inkos-ann-survive-"));
    roots.push(root);
    const state = new StateManager(root);
    const now = "2026-12-07T00:00:00.000Z";
    await state.saveBookConfig("b1", {
      id: "b1", title: "t", genre: "general", platform: "other", status: "active",
      targetChapters: 2, chapterWordCount: 1000, language: "zh", createdAt: now, updatedAt: now,
    } as Parameters<StateManager["saveBookConfig"]>[1]);
    await state.saveChapterIndex("b1", [{
      number: 1, title: "风起", status: "drafted", wordCount: 3,
      createdAt: now, updatedAt: now, auditIssues: [], lengthWarnings: [],
    } as Parameters<StateManager["saveChapterIndex"]>[1][number]]);
    const bookDir = state.bookDir("b1");
    await mkdir(join(bookDir, "chapters"), { recursive: true });
    await writeFile(join(bookDir, "chapters", "0001_风起.md"), "# 第1章\n\n一二三");
    const runtimeDir = join(bookDir, "story", "runtime");
    await mkdir(runtimeDir, { recursive: true });
    await writeFile(join(runtimeDir, "chapter-0001.context.json"), "{}");
    await writeFile(join(runtimeDir, "chapter-0001.trace.json"), "{}");
    await writeFile(join(runtimeDir, "chapter-0001.plan.md"), "plan");
    await writeFile(join(runtimeDir, "chapter-0001.user-brief.md"), "brief");
    await writeFile(
      join(runtimeDir, "chapter-0001.annotations.json"),
      JSON.stringify({ version: 1, revision: 2, chapter: 1, items: [{ id: "a-000001" }] }),
    );
    // R103 批二/1802：候选边车同族幸存（作者可见评审状态；正文变化由采纳
    // 路由 basedOnHash 409 守卫兜底）。
    await writeFile(
      join(runtimeDir, "chapter-0001.annotation-candidates.json"),
      JSON.stringify({
        version: 1, revision: 1, chapter: 1, basedOnHash: "0123456789abcdef",
        createdAt: now, blocks: [],
      }),
    );

    const deps: EditExecutionDeps = {
      bookDir: (bookId) => state.bookDir(bookId),
      loadChapterIndex: (bookId) => state.loadChapterIndex(bookId),
      saveChapterIndex: (bookId, index) => state.saveChapterIndex(bookId, index),
    };
    await executeEditTransaction(deps, {
      kind: "chapter-replace", bookId: "b1", chapterNumber: 1,
      fullText: "# 第1章 风起\n\n新稿正文。", versionSource: "manual",
    });

    // 写作交接物照常清除。
    expect(existsSync(join(runtimeDir, "chapter-0001.context.json"))).toBe(false);
    expect(existsSync(join(runtimeDir, "chapter-0001.trace.json"))).toBe(false);
    expect(existsSync(join(runtimeDir, "chapter-0001.plan.md"))).toBe(false);
    // 作者持久数据幸存。
    expect(existsSync(join(runtimeDir, "chapter-0001.user-brief.md"))).toBe(true);
    expect(existsSync(join(runtimeDir, "chapter-0001.annotations.json"))).toBe(true);
    expect(existsSync(join(runtimeDir, "chapter-0001.annotation-candidates.json"))).toBe(true);
  });
});
