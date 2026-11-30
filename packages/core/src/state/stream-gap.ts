/**
 * R93（1734 号）：流式事件序号与缺口告知——纯函数双端单源。
 *
 * 施工图 v14 §3.5「纯函数双端：序号分配与缺口计算；共享 golden」。语义：
 * - 服务端每帧带单调 `id:`；连接建立发 `stream:anchor {seq}`（当前号）
 * - Rust 腿积压（慢消费者被广播通道丢帧）发 `stream:gap {skipped}` 后继续
 * - 客户端对 anchor（或 gap 帧）与本端已见号做缺口计算：非首连且差值 > 0
 *   即「事件流曾中断」，任务卡日志区显示一行（已按快照对齐——重连时
 *   task:snapshot/session replay 已对齐状态，缺口只影响增量事件）
 * - 不做服务端重放、不下发 `retry:`、不引入基于 fetch 的事件流库
 */

export interface StreamGapDecision {
  /** 本地缺失的帧数（0 = 无缺口）。 */
  readonly missed: number;
  /** 首次连接（本端从未见过任何帧）——不做缺口提示。 */
  readonly isFirstConnect: boolean;
}

/**
 * 从 SSE 帧的 `lastEventId` 解析序号（非数字/空串 → 0——浏览器对无 id 帧
 * 恒给空串）。Rust/服务端只发数字 id。
 */
export function parseEventSeq(lastEventId: string): number {
  if (!lastEventId) return 0;
  const value = Number(lastEventId);
  return Number.isFinite(value) && value > 0 ? Math.floor(value) : 0;
}

/**
 * 缺口计算：本端已见号 vs 服务端公告号（anchor.seq 或 gap 后的当前号）。
 * - 首连（localSeen <= 0）：状态由 task:snapshot / session replay 对齐，
 *   不提示缺口。
 * - announcedSeq > localSeen：missed = 差值（服务端重放不补——只告知）。
 * - announcedSeq <= localSeen：无缺口（重复帧/旧连接回放）。
 */
export function decideStreamGap(localSeen: number, announcedSeq: number): StreamGapDecision {
  if (localSeen <= 0) {
    return { missed: 0, isFirstConnect: true };
  }
  const missed = announcedSeq > localSeen ? announcedSeq - localSeen : 0;
  return { missed, isFirstConnect: false };
}

/**
 * 服务端重启判定（1745 号）：序号是**进程内**单调——公告号小于本端已见号
 * 只能是计数器归零（引擎重启 / sidecar 重拉）。此时本端已见号是上一个进程
 * 的纪元，必须重置基线；不重置的话 `max(已见, 已公告)` 一直停在旧值，直到新
 * 进程的序号超过它之前，真实缺口全部判不出来。
 */
export function isServerSeqReset(localSeen: number, announcedSeq: number): boolean {
  return localSeen > 0 && announcedSeq > 0 && announcedSeq < localSeen;
}

/** 任务卡日志区一行文案（i18n 守卫台账外豁免面：core 数据文案单源）。 */
export const STREAM_GAP_MESSAGE = "事件流曾中断，已按快照对齐";

/** 带丢弃条数的完整日志行（skipped<=0 时省略括注）。 */
export function streamGapLogLine(skipped: number): string {
  return skipped > 0 ? STREAM_GAP_MESSAGE + "（丢弃 " + skipped + " 条）" : STREAM_GAP_MESSAGE;
}
