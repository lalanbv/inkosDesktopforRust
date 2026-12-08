/**
 * R119（1819 号）：伏笔预计回收章号（`expectedPayoffChapter`）纯函数与边界守卫。
 *
 * 浏览器安全（零 `node:*` 依赖），供 packages/core、packages/studio 服务端与前端伏笔池视图共用；
 * 与 `engine-rs/src/utils/hook_payoff_chapter.rs` 逐例同构，共享 golden：
 * `packages/core/src/__tests__/golden/hook-payoff-chapter-vectors.json`。
 *
 * 设计边界：
 * - `expectedPayoffChapter` 是计划回收章号（正整数），**不改变**既有五档 `payoffTiming` 与半衰章数；
 * - 未回收的伏笔是写作决策，过期/重复埋设告警恒为建议（warning），不自动判错；
 * - 写入前范围夹紧仅用于模型/外部新提交值，不回写篡改既有伏笔的历史计划（否则过期告警永不触发）。
 */

export const MAX_EXPECTED_PAYOFF_CHAPTER = 100_000;
export const EXPECTED_PAYOFF_CHAPTER_HEADER_ZH = "预计回收章";
export const EXPECTED_PAYOFF_CHAPTER_HEADER_EN = "expected_payoff_chapter";

export type PayoffChapterClampReason = "below_current" | "above_target" | "above_max";

export interface ClampedExpectedPayoffChapter {
  readonly value?: number;
  readonly clampReason?: PayoffChapterClampReason;
}

export type ExpectedPayoffStatus = "upcoming" | "due" | "overdue";

export interface ExpectedPayoffAssessment {
  readonly expectedChapter: number;
  readonly status: ExpectedPayoffStatus;
  readonly overdueBy: number;
}

export interface DuplicateHookPlanting {
  readonly firstHookId: string;
  readonly duplicateHookId: string;
  readonly startChapter: number;
  readonly reason: "same_normalized_payoff" | "same_normalized_notes";
}

export interface DuplicatePlantingHookInput {
  readonly hookId: string;
  readonly startChapter: number;
  readonly status: string;
  readonly expectedPayoff: string;
  readonly notes: string;
}

const TERMINAL_OR_PAUSED_STATUSES = new Set([
  "resolved",
  "closed",
  "done",
  "paid_off",
  "paid-off",
  "paid off",
  "complete",
  "completed",
  "已回收",
  "回收",
  "完成",
  "已解决",
  "已兑现",
  "兑现",
  "已关闭",
  "superseded",
  "withdrawn",
  "已撤回",
  "撤回",
  "deferred",
  "defer",
  "paused",
  "hold",
  "dormant",
  "sleeping",
  "inactive",
  "搁置",
  "延后",
  "延期",
  "暂缓",
  "休眠",
  "未激活",
]);

const TERMINAL_ONLY_STATUSES = new Set([
  "resolved",
  "closed",
  "done",
  "paid_off",
  "paid-off",
  "paid off",
  "complete",
  "completed",
  "已回收",
  "回收",
  "完成",
  "已解决",
  "已兑现",
  "兑现",
  "已关闭",
  "superseded",
  "withdrawn",
  "已撤回",
  "撤回",
]);

function normalizeStatusToken(status: string): string {
  const trimmed = status.trim();
  if (!trimmed) return "";
  // Rust 投影表状态格可能附诊断后缀，如 "open (stale)" / "progressing (过期)"
  const parenIdx = trimmed.indexOf(" (");
  const head = parenIdx >= 0 ? trimmed.slice(0, parenIdx).trim() : trimmed;
  return head.toLowerCase();
}

export function isTerminalOrPausedHookStatus(status: string): boolean {
  return TERMINAL_OR_PAUSED_STATUSES.has(normalizeStatusToken(status));
}

function isTerminalHookStatus(status: string): boolean {
  return TERMINAL_ONLY_STATUSES.has(normalizeStatusToken(status));
}

/**
 * 解析 Markdown 表格单元格里的预计回收章号。
 * 接受纯正整数（如 `"8"`）或常见手改单章号文案（如 `"第 8 章"` / `"Ch. 8"` / `"Chapter 8"`）；
 * 拒收 0、负数、区间（`"8-10"`）、超上界（> 100000）与任意非章号文本。
 */
export function parseExpectedPayoffChapterCell(raw: string | undefined | null): number | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;

  let digits: string | undefined;
  if (/^\d+$/.test(trimmed)) {
    digits = trimmed;
  } else {
    const zh = trimmed.match(/^第\s*(\d+)\s*章$/);
    if (zh) {
      digits = zh[1];
    } else {
      const en = trimmed.match(/^(?:ch\.?|chapter)\s*(\d+)$/i);
      if (en) digits = en[1];
    }
  }
  if (!digits || digits.length > 7) return undefined;
  const value = Number.parseInt(digits, 10);
  if (!Number.isSafeInteger(value) || value < 1 || value > MAX_EXPECTED_PAYOFF_CHAPTER) {
    return undefined;
  }
  return value;
}

/**
 * 写入前范围夹紧（不拒绝整条记录）：
 * - 早于当前章（含 `<= 0`）夹到 `max(1, currentChapter)`，告警 `"below_current"`；
 * - 超出目标总章数夹到 `max(minChapter, min(targetChapters, MAX))`，告警 `"above_target"`；
 * - 无目标总章数但超出绝对上限 `MAX_EXPECTED_PAYOFF_CHAPTER` 夹到上限，告警 `"above_max"`；
 * - 缺失或非整数输入返回 `{ value: undefined }`（静默忽略，不中断写入）。
 */
export function clampExpectedPayoffChapter(
  raw: unknown,
  currentChapter: number,
  targetChapters?: number | null,
): ClampedExpectedPayoffChapter {
  if (typeof raw !== "number" || !Number.isFinite(raw) || !Number.isSafeInteger(raw)) {
    return {};
  }
  const normalizedCurrent =
    Number.isSafeInteger(currentChapter) && currentChapter >= 1 ? currentChapter : 1;
  const hasValidTarget =
    typeof targetChapters === "number"
    && Number.isSafeInteger(targetChapters)
    && targetChapters >= 1;
  const effectiveMax = hasValidTarget
    ? Math.max(normalizedCurrent, Math.min(targetChapters, MAX_EXPECTED_PAYOFF_CHAPTER))
    : MAX_EXPECTED_PAYOFF_CHAPTER;

  if (raw < normalizedCurrent) {
    return { value: normalizedCurrent, clampReason: "below_current" };
  }
  if (raw > effectiveMax) {
    const clampReason: PayoffChapterClampReason =
      hasValidTarget && targetChapters <= MAX_EXPECTED_PAYOFF_CHAPTER
        ? "above_target"
        : "above_max";
    return { value: effectiveMax, clampReason };
  }
  return { value: raw };
}

/**
 * 评估活跃伏笔预计回收章号的到期/逾期状态：
 * - 终态（resolved/superseded）或延后态（deferred）返回 `undefined`；
 * - 无有效预计回收章号返回 `undefined`；
 * - `currentChapter < expected` → `"upcoming"`；
 * - `currentChapter === expected` → `"due"`（`overdueBy = 0`）；
 * - `currentChapter > expected` → `"overdue"`（`overdueBy = currentChapter - expected`）。
 */
export function assessExpectedPayoffChapter(params: {
  readonly status: string;
  readonly expectedPayoffChapter?: number | null;
  readonly currentChapter: number;
}): ExpectedPayoffAssessment | undefined {
  if (isTerminalOrPausedHookStatus(params.status)) return undefined;
  const expected = params.expectedPayoffChapter;
  if (
    typeof expected !== "number"
    || !Number.isSafeInteger(expected)
    || expected < 1
    || expected > MAX_EXPECTED_PAYOFF_CHAPTER
  ) {
    return undefined;
  }
  const current =
    Number.isSafeInteger(params.currentChapter) && params.currentChapter >= 0
      ? params.currentChapter
      : 0;
  if (current < expected) {
    return { expectedChapter: expected, status: "upcoming", overdueBy: 0 };
  }
  if (current === expected) {
    return { expectedChapter: expected, status: "due", overdueBy: 0 };
  }
  return {
    expectedChapter: expected,
    status: "overdue",
    overdueBy: current - expected,
  };
}

export function isExpectedPayoffOverdue(params: {
  readonly status: string;
  readonly expectedPayoffChapter?: number | null;
  readonly currentChapter: number;
}): boolean {
  const assessment = assessExpectedPayoffChapter(params);
  return assessment !== undefined && (assessment.status === "due" || assessment.status === "overdue");
}

export function formatExpectedPayoffChapterLabel(
  chapter: number,
  language: "zh" | "en",
  assessment?: ExpectedPayoffAssessment,
): string {
  const en = language === "en";
  if (assessment && assessment.status === "overdue") {
    return en
      ? `Expected payoff Ch. ${chapter} (overdue by ${assessment.overdueBy} ch.)`
      : `预计第 ${chapter} 章回收（已过期 ${assessment.overdueBy} 章）`;
  }
  if (assessment && assessment.status === "due") {
    return en
      ? `Expected payoff Ch. ${chapter} (due this chapter)`
      : `预计第 ${chapter} 章回收（本章到期）`;
  }
  return en ? `Expected payoff Ch. ${chapter}` : `预计第 ${chapter} 章回收`;
}

export function isExpectedPayoffChapterHeader(cell: string | undefined | null): boolean {
  if (typeof cell !== "string") return false;
  const trimmed = cell.trim();
  return (
    trimmed === EXPECTED_PAYOFF_CHAPTER_HEADER_ZH
    || trimmed.toLowerCase() === EXPECTED_PAYOFF_CHAPTER_HEADER_EN
  );
}

function normalizePlantingFingerprint(text: string): string {
  // 去掉空白与常见中英文标点，转 ASCII 小写，用于同章重复埋设识别。
  let out = "";
  for (const ch of text) {
    if (/\s/u.test(ch)) continue;
    if (/[\p{P}\p{S}]/u.test(ch)) continue;
    out += ch.toLowerCase();
  }
  return out;
}

const MIN_DUPLICATE_PLANTING_FINGERPRINT_CHARS = 6;

function compareCodePoint(a: string, b: string): number {
  if (a === b) return 0;
  return a < b ? -1 : 1;
}

/**
 * 可选「重复埋设」检测（v19 深化三 §4 参照）：
 * 在同一章（`startChapter >= 1`）内对非终态伏笔检查是否出现两条不同 `hookId`
 * 但预期回收描述或备注完全同构（去空白标点后 >= 6 字符）的记录。
 * 仅作可选 warning，不自动判错。
 */
export function detectDuplicateHookPlantings(
  hooks: ReadonlyArray<DuplicatePlantingHookInput>,
): DuplicateHookPlanting[] {
  const active = hooks
    .filter((h) => h.startChapter >= 1 && !isTerminalHookStatus(h.status))
    .sort(
      (a, b) => a.startChapter - b.startChapter || compareCodePoint(a.hookId, b.hookId),
    );

  const seenPayoff = new Map<string, string>();
  const seenNotes = new Map<string, string>();
  const seenPairs = new Set<string>();
  const results: DuplicateHookPlanting[] = [];

  for (const hook of active) {
    const payoffNorm = normalizePlantingFingerprint(hook.expectedPayoff);
    if (payoffNorm.length >= MIN_DUPLICATE_PLANTING_FINGERPRINT_CHARS) {
      const key = `${hook.startChapter}\0${payoffNorm}`;
      const existingId = seenPayoff.get(key);
      if (existingId !== undefined && existingId !== hook.hookId) {
        const pairKey = `${hook.startChapter}\0${existingId}\0${hook.hookId}`;
        if (!seenPairs.has(pairKey)) {
          seenPairs.add(pairKey);
          results.push({
            firstHookId: existingId,
            duplicateHookId: hook.hookId,
            startChapter: hook.startChapter,
            reason: "same_normalized_payoff",
          });
        }
      } else if (existingId === undefined) {
        seenPayoff.set(key, hook.hookId);
      }
    }

    const notesNorm = normalizePlantingFingerprint(hook.notes);
    if (notesNorm.length >= MIN_DUPLICATE_PLANTING_FINGERPRINT_CHARS) {
      const key = `${hook.startChapter}\0${notesNorm}`;
      const existingId = seenNotes.get(key);
      if (existingId !== undefined && existingId !== hook.hookId) {
        const pairKey = `${hook.startChapter}\0${existingId}\0${hook.hookId}`;
        if (!seenPairs.has(pairKey)) {
          seenPairs.add(pairKey);
          results.push({
            firstHookId: existingId,
            duplicateHookId: hook.hookId,
            startChapter: hook.startChapter,
            reason: "same_normalized_notes",
          });
        }
      } else if (existingId === undefined) {
        seenNotes.set(key, hook.hookId);
      }
    }
  }

  return results;
}
