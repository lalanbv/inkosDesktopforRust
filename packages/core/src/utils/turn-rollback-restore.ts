/**
 * R87 批三/1765 号：轮回退的文件字节面还原执行计划（纯函数、确定性；
 * Rust 镜像 = engine-rs/src/utils/turn_rollback_restore.rs，共享 golden
 * turn-rollback-restore-vectors.json 双端同读锁定）。
 *
 * 批一 turnRollbackPlan 回答「撤销哪些消息、触碰面是什么」；本函数回答
 * 「每个被撤销的章编辑取哪条版本写回」。版本链真源 = 章版本链
 * `books/<id>/chapters/.versions/<NNNN>/<13位毫秒>_<source>_<uuid>.md`
 * （chapter-workspace 的 archiveChapterVersion——replace/patch 每次编辑
 * 恰存一档「改前内容」，链 append-only、与 R61 结构撤销共享同一底座）。
 *
 * 「本轮之前」判定 = 链长计数（零墙钟依赖、与 1760「从 transcript 推导
 * 不猜」同族）：被撤销轮范围内（turnIndex 起到链尾）对该章的白名单编辑
 * （replace_chapter_text / patch_chapter_text）共 N 次 → 每次编辑恰插一档
 * 「改前内容」→ 链顶 N 档全是本轮产物 → 还原目标 = 链（createdAt 降序）
 * 中第 N 条（1 基，即 0 基 `chain[N-1]`）= 本轮之前的版本。链长 ≥ N 即可
 * 还原（恰等 = 本轮之前的版本恰是链尾最后一档，合法）。
 *
 * 非章文件降级策略（不猜、不静默）：
 * - 链空（本轮新增章，如 import_chapters——导入无「改前版本」）→ skip
 *   `no-versions`；
 * - 链不足 N 条（历史版本被 prune 清理）→ skip `version-pruned`；
 * - 白名单外的突变工具（delete_latest_chapter 走 .trash 复合回滚、
 *   write_truth_file 真值文件无版本链、sub_agent/generate_cover 等）由
 *   端点层不喂入本函数——执行面显式 400/降级备案，不走 guess。
 *
 * 与 R61 结构撤销互不干扰：本计划只**读**链、把选中版本写回章文件本体；
 * 消费方（端点执行层）不得调用 archiveChapterVersion（不插新档——链长
 * 不变是 R61「最近一笔 structure 永不清除」判定面的前提），也不触碰
 * structure-ops 日志 / chapters/.trash / story/snapshots。
 */

export interface TurnRollbackRestoreChapter {
  /** 作品 id（已由端点层补全 activeBookId 后的显式值）。 */
  readonly bookId: string;
  readonly chapterNumber: number;
  /** 被撤销轮范围内对该章的白名单编辑次数（≥1 整数）。 */
  readonly editCount: number;
}

export interface TurnRollbackRestoreAction {
  readonly bookId: string;
  readonly chapterNumber: number;
  readonly action: "restore" | "skip";
  /** restore：链（createdAt 降序）中第 editCount 条（0 基）的版本 id。 */
  readonly versionId?: string;
  /** skip 原因：`no-versions`（链空=本轮新增章）/ `version-pruned`（链不足）。 */
  readonly reason?: string;
}

export interface TurnRollbackRestorePlan {
  readonly actions: ReadonlyArray<TurnRollbackRestoreAction>;
  readonly restoreCount: number;
  readonly skipCount: number;
}

/** 参数错误（双端同文；端点层 400）。 */
export class TurnRollbackRestoreParamsError extends Error {}

/** 版本链键（`${bookId}:${4位补零章号}`——双端一致聚合键）。 */
export function chapterVersionChainKey(bookId: string, chapterNumber: number): string {
  return `${bookId}:${String(chapterNumber).padStart(4, "0")}`;
}

/**
 * 还原执行计划。输入=端点层聚合好的每章编辑计数 + 各章版本链（降序投影，
 * listChapterVersions 结果的 `{id}` 列）。同章重复输入 = 聚合遗漏，显式
 * 拒绝（防静默双算）；editCount 非 ≥1 整数 = 参数错误。
 */
export function turnRollbackRestorePlan(input: {
  readonly editedChapters: ReadonlyArray<TurnRollbackRestoreChapter>;
  readonly chains: Readonly<Record<string, ReadonlyArray<{ readonly id: string }>>>;
}): TurnRollbackRestorePlan {
  const seen = new Set<string>();
  for (const chapter of input.editedChapters) {
    if (typeof chapter.bookId !== "string" || chapter.bookId.length === 0) {
      throw new TurnRollbackRestoreParamsError("bookId must be a non-empty string");
    }
    if (!Number.isInteger(chapter.chapterNumber) || chapter.chapterNumber < 1) {
      throw new TurnRollbackRestoreParamsError(
        `Invalid chapterNumber: ${String(chapter.chapterNumber)} (must be an integer >= 1)`,
      );
    }
    if (!Number.isInteger(chapter.editCount) || chapter.editCount < 1) {
      throw new TurnRollbackRestoreParamsError(
        `Invalid editCount for chapter ${chapter.chapterNumber}: ${String(chapter.editCount)} (must be an integer >= 1)`,
      );
    }
    const key = chapterVersionChainKey(chapter.bookId, chapter.chapterNumber);
    if (seen.has(key)) {
      throw new TurnRollbackRestoreParamsError(`Duplicate edited chapter: ${key}`);
    }
    seen.add(key);
  }
  const actions: TurnRollbackRestoreAction[] = [];
  let restoreCount = 0;
  let skipCount = 0;
  for (const chapter of input.editedChapters) {
    const key = chapterVersionChainKey(chapter.bookId, chapter.chapterNumber);
    const chain = input.chains[key];
    if (!chain || chain.length === 0) {
      actions.push({ bookId: chapter.bookId, chapterNumber: chapter.chapterNumber, action: "skip", reason: "no-versions" });
      skipCount += 1;
      continue;
    }
    if (chain.length < chapter.editCount) {
      actions.push({ bookId: chapter.bookId, chapterNumber: chapter.chapterNumber, action: "skip", reason: "version-pruned" });
      skipCount += 1;
      continue;
    }
    const versionId = chain[chapter.editCount - 1]!.id;
    actions.push({ bookId: chapter.bookId, chapterNumber: chapter.chapterNumber, action: "restore", versionId });
    restoreCount += 1;
  }
  return { actions, restoreCount, skipCount };
}
