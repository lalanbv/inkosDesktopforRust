/**
 * R87/1760 号：聊天轮次检查点——「回到本轮之前」回退计划纯函数（批一数据面；
 * Rust 镜像 = engine-rs/src/utils/turn_rollback.rs，共享 golden
 * turn-rollback-vectors.json 双端同读锁定）。
 *
 * 施工图（v13 §3.3 R87）：每个会写文件的聊天轮次，开始前记「本轮将触碰的
 * 文件」，结束后记「实际改动」；界面提供「回到本轮之前」。批一钉回退计划的
 * 确定性内核：轮边界切分 + 被撤销轮的写类工具触碰面推导。轮判定真源=
 * mutationKindOf（registry MutationKind 镜像，见 mutation-kind.ts）。
 *
 * 触碰文件推导口径（尽力推导、保守计数）：
 * - args 的 `path` / `file` 键（字符串）= 文件级触碰；
 * - args 的 `bookId` 键 = `books/<bookId>/` 目录级触碰（精确章路径不可知）；
 * - 未知突变工具（表外名）只计 hasMutatingTools，不产文件（不猜）；
 * - 清单去重保序（首现序），未知突变不计文件但保留警示位（`unknownMutation`
 *   标志供端点面决定是否降级为「仅回退对话」）。
 */

export interface RollbackTurnMessage {
  readonly role: string;
  readonly toolExecutions?: ReadonlyArray<{
    readonly tool: string;
    readonly args?: unknown;
    readonly result?: unknown;
  }>;
}

export interface TurnRollbackPlan {
  /** 保留的消息数（目标轮起点之前）。 */
  readonly keepMessageCount: number;
  /** 撤销的消息数（目标轮起点到末尾）。 */
  readonly rolledBackMessageCount: number;
  /** 被撤销轮写类工具的触碰面（文件/目录级，去重保序）。 */
  readonly touchedFiles: string[];
  /** 被撤销轮含未知突变工具（表外名）——触碰面不完整，端点面应降级处理。 */
  readonly hasUnknownMutation: boolean;
  /** 被撤销轮是否含任何突变（写类）工具——false=纯对话轮，无需文件回退。 */
  readonly hasMutatingTools: boolean;
}

/** 轮起点判定：user 消息即一轮的锚（chat 面 user→assistant 应答一问一答）。 */
function isTurnStart(message: RollbackTurnMessage): boolean {
  return message.role === "user";
}

/** 单工具触碰面推导（尽力推导、不猜：已知键直取，其余不计）。 */
function touchedFilesOfTool(tool: string, args: unknown): string[] {
  if (!args || typeof args !== "object" || Array.isArray(args)) return [];
  const record = args as Record<string, unknown>;
  const files: string[] = [];
  for (const key of ["path", "file"]) {
    const value = record[key];
    if (typeof value === "string" && value.length > 0) files.push(value);
  }
  const bookId = record["bookId"];
  if (typeof bookId === "string" && bookId.length > 0) {
    files.push(`books/${bookId}/`);
  }
  return files;
}

/**
 * 回退计划：`turnIndex`（0 基）指「回退到第 turnIndex 轮之前」（撤销该轮及其
 * 后全部轮次）。目标轮不存在（越界/负）返回 null——端点面应 404 而非静默空计划。
 */
export function turnRollbackPlan(
  messages: ReadonlyArray<RollbackTurnMessage>,
  turnIndex: number,
  kindOf: (tool: string) => string | null = () => null,
): TurnRollbackPlan | null {
  if (!Number.isInteger(turnIndex) || turnIndex < 0) return null;
  const userStarts: number[] = [];
  for (const [index, message] of messages.entries()) {
    if (isTurnStart(message)) userStarts.push(index);
  }
  if (turnIndex >= userStarts.length) return null;
  const cutAt = userStarts[turnIndex]!;
  const touched: string[] = [];
  let hasUnknownMutation = false;
  let hasMutatingTools = false;
  for (const message of messages.slice(cutAt)) {
    // 1761/1762 号复验补同构防御：toolExecutions 非数组、execution 非对象、
    // tool 非字符串均为损坏会话数据——跳过不抛（Rust as_array/get("tool")
    // 同构），且不置 hasUnknownMutation（缺名元素非「未知工具」而是无记录）。
    const executions = Array.isArray(message.toolExecutions) ? message.toolExecutions : [];
    for (const execution of executions) {
      const tool = (execution as { tool?: unknown } | null | undefined)?.tool;
      if (typeof tool !== "string") continue;
      const kind = kindOf(tool);
      if (kind === null) {
        if (!hasUnknownMutation) hasUnknownMutation = true;
        continue;
      }
      if (kind === "ReadOnly") continue;
      hasMutatingTools = true;
      for (const file of touchedFilesOfTool(tool, execution?.args)) {
        if (!touched.includes(file)) touched.push(file);
      }
    }
  }
  return {
    keepMessageCount: cutAt,
    rolledBackMessageCount: messages.length - cutAt,
    touchedFiles: touched,
    hasUnknownMutation,
    hasMutatingTools,
  };
}
