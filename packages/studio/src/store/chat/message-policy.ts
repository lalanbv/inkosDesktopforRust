import type { ChatActionSource, ChatRequestedIntent } from "./types";
import { isConfirmedProductionAction } from "../../shared/confirmed-production";

const READ_ONLY_TOOLS = new Set(["read", "grep", "ls"]);

export function shouldRefreshSidebarForTool(toolName: string): boolean {
  return !READ_ONLY_TOOLS.has(toolName);
}

export function isConfirmedProductionSend(
  actionSource: ChatActionSource,
  requestedIntent: ChatRequestedIntent | undefined,
): boolean {
  return isConfirmedProductionAction(actionSource, requestedIntent);
}

/**
 * R109 批三/1797 号：失败卡「从上一检查点继续」的再派发白名单（闭集保守）。
 * 只收**恢复语义内建在能力自身**的意图——重发即从耐久检查点续作：
 * - write_next：durable 链下一未写章就是检查点（794 号 startChapterNumber 语义）；
 * - revise/rewrite 同族按章重入（版本链保底）；
 * - short_run：retryStages 增量重试；
 * - draft_structure：地基「补全或恢复」语义（WORK_NOT_READY 恢复面）；
 * - generate_cover：覆盖写幂等。
 * 创建类（spinoff/fanfic/script/storyboard/film/translation/continuation）
 * 重发可能复制工件、状态机类（play_start/select_branch）重发可能破坏状态
 * ——一律不进白名单，失败卡不出现该按钮。
 */
const RESUME_SAFE_PRODUCTION_INTENTS: ReadonlySet<ChatRequestedIntent> = new Set([
  "write_next",
  "short_run",
  "draft_structure",
  "generate_cover",
]);

export function isResumeSafeProductionIntent(
  requestedIntent: ChatRequestedIntent | undefined,
): boolean {
  return !!requestedIntent && RESUME_SAFE_PRODUCTION_INTENTS.has(requestedIntent);
}
