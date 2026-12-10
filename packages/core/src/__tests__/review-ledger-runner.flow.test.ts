import { it, expect, vi } from "vitest";
import { mkdtemp, mkdir, rm, writeFile, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createWorkManifest, saveWorkManifest } from "../harness/work-store.js";
import { StateManager } from "../state/manager.js";
import { PipelineRunner } from "../pipeline/runner.js";
import { ComposerAgent } from "../agents/composer.js";
import { ContinuityAuditor } from "../agents/continuity.js";
import { chapterReviewContentHash } from "../utils/chapter-review-hash.js";
import { REVIEW_LEDGER_FILE_NAME } from "../utils/review-ledger.js";
import type { AuditResult } from "../agents/continuity.js";

/**
 * R121 批一/1830 号：reviewChapter 复跑先过处置账本再上报的接线面
 * （runner.ts 过滤调用点在位——纯函数面由 golden-review-ledger 对拍）。
 * 账本命中抑制态处置且指纹未变 → 不再上报；正文改动后（指纹已变）处置不
 * 自动套用，观察恢复上报。账本是读面（接线零额外写盘）。
 */
it("suppresses ledgered findings on rerun and reports them again once the prose changes", async () => {
  const root = await mkdtemp(join(tmpdir(), "inkos-review-ledger-runner-"));
  const now = new Date().toISOString();
  try {
    const bookId = "ledgered";
    const state = new StateManager(root);
    await saveWorkManifest(root, createWorkManifest({ id: bookId, title: "Ledgered", profileId: "longform-novel", language: "en" }));
    await state.saveBookConfig(bookId, { id: bookId, title: "Ledgered", genre: "general", platform: "other", status: "active", targetChapters: 1, chapterWordCount: 1000, language: "en", createdAt: now, updatedAt: now });
    const bookDir = state.bookDir(bookId);
    await mkdir(join(bookDir, "story/outline"), { recursive: true });
    await mkdir(join(bookDir, "chapters"), { recursive: true });
    await writeFile(join(bookDir, "story/outline/story_frame.md"), "A witness leaves.");
    await writeFile(join(bookDir, "story/outline/volume_map.md"), "One scene.");
    await writeFile(join(bookDir, "story/book_rules.md"), "# Rules\n");
    const prose = "The curator locks the gallery at dusk.\n\nThe ledger watches.";
    await writeFile(join(bookDir, "chapters/0001_Ledgered.md"), `# Chapter 1: Ledgered\n\n${prose}`);
    await state.saveChapterIndex(bookId, [{ number: 1, title: "Ledgered", provenance: "imported", wordCount: 12, createdAt: now, updatedAt: now }]);

    // 账本预置：a-000001 命中面（指纹=当前章），写入面用处置链产生保证形态。
    const { applyReviewDisposition, parseReviewLedgerFile, defaultReviewLedgerFile } = await import("../utils/review-ledger.js");
    const currentHash = chapterReviewContentHash(`# Chapter 1: Ledgered\n\n${prose}`, 1);
    const { file } = applyReviewDisposition(defaultReviewLedgerFile(), {
      chapter: 1,
      category: "quality",
      text: "Clarify the departure.",
      status: "ignored",
      reason: "作者有意保留",
      contentHash: currentHash,
      now,
    });
    const ledgerPath = join(bookDir, "story", "runtime", REVIEW_LEDGER_FILE_NAME);
    await mkdir(join(bookDir, "story", "runtime"), { recursive: true });
    await writeFile(ledgerPath, `${JSON.stringify(file, null, 2)}\n`);

    vi.spyOn(ComposerAgent.prototype, "selectTaskContext").mockResolvedValue({ chapter: 1, selectedContext: [] });
    const audit = vi.spyOn(ContinuityAuditor.prototype, "auditChapter").mockImplementation(async () => ({
      observations: [
        { code: "DEPARTURE", summary: "Clarify the departure.", category: "quality", assessment: "issue", evidence: [], sourceRefs: [{ sourceId: "chapter-1", quote: "The curator locks the gallery at dusk." }] },
        { code: "UNRELATED", summary: "An unrelated open question.", category: "quality", assessment: "issue", evidence: [], sourceRefs: [{ sourceId: "chapter-1", quote: "The ledger watches." }] },
      ],
      summary: "Reviewed.",
    }) as unknown as Promise<AuditResult>);

    const pipeline = new PipelineRunner({ projectRoot: root, client: {} as never, model: "fixture" });
    const review = await pipeline.reviewChapter(bookId, 1);
    // 命中 ignored 处置（指纹未变）→ 吞；未命中 → 照常上报。
    expect(review.observations.map(o => o.code)).toEqual(["UNRELATED"]);
    expect((await state.loadChapterIndex(bookId))[0]!.observations?.map(o => o.code)).toEqual(["UNRELATED"]);

    // 改稿：指纹变 → 处置不再自动套用（DEPARTURE 恢复上报；账本文件零写入——stale 读面派生）。
    const revised = "The curator locks the gallery at midnight.\n\nThe ledger watches.";
    await writeFile(join(bookDir, "chapters/0001_Ledgered.md"), `# Chapter 1: Ledgered\n\n${revised}`);
    const reviewAfterEdit = await pipeline.reviewChapter(bookId, 1);
    expect(reviewAfterEdit.observations.map(o => o.code)).toEqual(["DEPARTURE", "UNRELATED"]);
    const ledgerOnDisk = parseReviewLedgerFile(await readFile(ledgerPath, "utf-8"));
    expect(ledgerOnDisk.entries).toHaveLength(1);
    expect(ledgerOnDisk.revision).toBe(1);
    expect(audit).toHaveBeenCalledTimes(2);
  } finally {
    vi.restoreAllMocks();
    await rm(root, { recursive: true, force: true });
  }
}, 20000);
