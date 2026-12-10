// 715 号：类型源适配——StoredHook→promise-ledger / StoredSummary→memory-db-readonly
// / Fact→CurrentStateFact（runtime-state 同构，parseCurrentStateFacts 不消费 id 字段）。
import type { StoredHook } from "./promise-ledger.js";
// 816 号：单元格转义/还原/拆分单一真源（曾与 state-projections 物理拷贝两处）。
import { escapeTableCell, restoreTableCell, splitTableRowEscaped } from "./markdown-table.js";
import type { StoredSummary } from "../state/memory-db-readonly.js";
import type { CurrentStateFact as Fact } from "../models/runtime-state.js";
import {
  localizeHookPayoffTiming,
  normalizeStoredHookStatus,
  normalizeHookPayoffTiming,
  resolveHookPayoffTiming,
} from "./hook-lifecycle.js";
import { normalizeHookKind } from "./hook-kind.js";
import {
  EXPECTED_PAYOFF_CHAPTER_HEADER_EN,
  EXPECTED_PAYOFF_CHAPTER_HEADER_ZH,
  isExpectedPayoffChapterHeader,
  parseExpectedPayoffChapterCell,
} from "./hook-payoff-chapter.js";

export function renderSummarySnapshot(
  summaries: ReadonlyArray<StoredSummary>,
  language: "zh" | "en" = "zh",
): string {
  if (summaries.length === 0) return "- none";

  const headers = language === "en"
    ? [
      "| chapter | title | characters | events | stateChanges | hookActivity | mood | chapterType | conflict | reveal |",
      "| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |",
    ]
    : [
      "| 章节 | 标题 | 出场人物 | 关键事件 | 状态变化 | 伏笔动态 | 情绪基调 | 章节类型 | 冲突强度 | 揭示强度 |",
      "| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |",
    ];

  return [
    ...headers,
    ...summaries.map((summary) => [
      summary.chapter,
      summary.title,
      summary.characters,
      summary.events,
      summary.stateChanges,
      summary.hookActivity,
      summary.mood,
      summary.chapterType,
      renderTensionCell(summary.conflictLevel),
      renderTensionCell(summary.revealLevel),
    ].map(escapeTableCell).join(" | ")).map((row) => `| ${row} |`),
  ].join("\n");
}

/** 张力列（R2/358 号）：缺分渲染空单元格，保持旧表消费者无感。 */
function renderTensionCell(value: number | undefined): string {
  return typeof value === "number" ? String(value) : "";
}

export function renderHookSnapshot(
  hooks: ReadonlyArray<StoredHook>,
  language: "zh" | "en" = "zh",
): string {
  if (hooks.length === 0) return "- none";

  // R119/1819 号：仅当存在任意伏笔带 expectedPayoffChapter 时追加第 15 列
  // 「预计回收章 / expected_payoff_chapter」，存量无该字段时保持 14 列逐字节零回归。
  const hasPayoffChapter = hooks.some(
    (hook) => typeof hook.expectedPayoffChapter === "number" && hook.expectedPayoffChapter >= 1,
  );

  const headers = language === "en"
    ? hasPayoffChapter
      ? [
        `| hook_id | start_chapter | type | status | last_advanced | expected_payoff | payoff_timing | depends_on | pays_off_in_arc | core_hook | half_life | promoted | notes | kind | ${EXPECTED_PAYOFF_CHAPTER_HEADER_EN} |`,
        "| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |",
      ]
      : [
        "| hook_id | start_chapter | type | status | last_advanced | expected_payoff | payoff_timing | depends_on | pays_off_in_arc | core_hook | half_life | promoted | notes | kind |",
        "| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |",
      ]
    : hasPayoffChapter
      ? [
        `| hook_id | 起始章节 | 类型 | 状态 | 最近推进 | 预期回收 | 回收节奏 | 上游依赖 | 回收卷 | 核心 | 半衰期 | 升级 | 备注 | 分类 | ${EXPECTED_PAYOFF_CHAPTER_HEADER_ZH} |`,
        "| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |",
      ]
      : [
        "| hook_id | 起始章节 | 类型 | 状态 | 最近推进 | 预期回收 | 回收节奏 | 上游依赖 | 回收卷 | 核心 | 半衰期 | 升级 | 备注 | 分类 |",
        "| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |",
      ];

  return [
    ...headers,
    ...hooks.map((hook) => [
      hook.hookId,
      hook.startChapter,
      hook.type,
      hook.status,
      hook.lastAdvancedChapter,
      hook.expectedPayoff,
      localizeHookPayoffTiming(resolveHookPayoffTiming(hook), language),
      renderDependsOnCell(hook.dependsOn ?? [], language),
      hook.paysOffInArc ?? "",
      renderCoreHookCell(hook.coreHook === true, language),
      renderHalfLifeCell(hook.halfLifeChapters),
      renderPromotedCell(hook.promoted, language),
      hook.notes,
      // R23/394 号：第 14 列 kind（规范 id，无 kind 空单元格）。
      hook.kind ?? "",
      ...(hasPayoffChapter
        ? [hook.expectedPayoffChapter !== undefined ? String(hook.expectedPayoffChapter) : ""]
        : []),
    ].map((cell) => escapeTableCell(String(cell))).join(" | ")).map((row) => `| ${row} |`),
  ].join("\n");
}

function renderHalfLifeCell(value: number | undefined): string {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) return "";
  return String(Math.trunc(value));
}

function renderPromotedCell(value: boolean | undefined, language: "zh" | "en"): string {
  if (value === undefined) return "";
  if (language === "en") return value ? "true" : "false";
  return value ? "是" : "否";
}

function renderDependsOnCell(ids: ReadonlyArray<string>, language: "zh" | "en"): string {
  if (ids.length === 0) return language === "en" ? "none" : "无";
  return `[${ids.join(", ")}]`;
}

function renderCoreHookCell(isCore: boolean, language: "zh" | "en"): string {
  if (language === "en") return isCore ? "true" : "false";
  return isCore ? "是" : "否";
}

export function parseChapterSummariesMarkdown(markdown: string): StoredSummary[] {
  const rows = parseMarkdownTableRows(markdown)
    .filter((row) => /^\d+$/.test(row[0] ?? ""));

  return rows.map((row) => ({
    chapter: parseInt(row[0]!, 10),
    title: row[1] ?? "",
    characters: row[2] ?? "",
    events: row[3] ?? "",
    stateChanges: row[4] ?? "",
    hookActivity: row[5] ?? "",
    mood: row[6] ?? "",
    chapterType: row[7] ?? "",
    // R2/358 号：8 列旧表（无张力列）→ undefined；10 列新表解析并 clamp。
    conflictLevel: parseTensionCell(row[8]),
    revealLevel: parseTensionCell(row[9]),
  }));
}

function parseTensionCell(cell: string | undefined): number | undefined {
  if (cell === undefined || !/^\d+$/.test(cell)) return undefined;
  return Math.min(10, Math.max(1, parseInt(cell, 10)));
}

export function parsePendingHooksMarkdown(markdown: string): StoredHook[] {
  const allRows = parseMarkdownTableRows(markdown);
  const headerRow = allRows.find((row) => (row[0] ?? "").toLowerCase() === "hook_id");
  // R119/1819 号：按表头第 8 列识别 TS 2.0 8 列形态（notes 在列 6、expected_payoff_chapter 在列 7），
  // 与旧 Phase 5/6 的 8 列（payoff_timing 在列 6、notes 在列 7）零歧义分流。
  const isV2EightColWithPayoffChapter = Boolean(
    headerRow && headerRow.length === 8 && isExpectedPayoffChapterHeader(headerRow[7]),
  );
  const tableRows = allRows.filter((row) => (row[0] ?? "").toLowerCase() !== "hook_id");

  if (tableRows.length > 0) {
    return tableRows
      .filter((row) => normalizeHookId(row[0]).length > 0)
      .map((row) => parsePendingHookRow(row, isV2EightColWithPayoffChapter));
  }

  return markdown
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.startsWith("-"))
    .map((line) => line.replace(/^-\s*/, ""))
    .filter(Boolean)
    .map((line, index) => ({
      hookId: `hook-${index + 1}`,
      startChapter: 0,
      type: "unspecified",
      status: "open",
      lastAdvancedChapter: 0,
      expectedPayoff: "",
      payoffTiming: undefined,
      notes: line,
    }));
}

export function parseCurrentStateFacts(
  markdown: string,
  fallbackChapter: number,
): Fact[] {
  const tableRows = parseMarkdownTableRows(markdown);

  // R65 1b：SPO 事实表（TS 2.0 投影形态，上游 7e60e13f）优先识别——此前恢复面
  // 只有 1.x 槽位解析器，读自家 2.0 md 会把表头当数据行、SPO 错位（fork 恢复
  // 缺口：788 号 bootstrap 与跨腿恢复都走此面）。失效章节空单元格 → null（活跃）。
  const spoHeaderIndex = tableRows.findIndex(isSpoStateTableHeaderRow);
  if (spoHeaderIndex !== -1) {
    // SPO 形态的章节行是 `> 当前章节: N` 引用行（非表格行）；宽容起见
    // 引用行缺失时回落到表格行「当前章节」再到 fallback。
    const chapterFromQuote = parseCurrentChapterFromQuoteLine(markdown);
    const chapterFromTable = tableRows.find((row) => isCurrentChapterLabel(row[0] ?? ""));
    const stateChapter =
      chapterFromQuote
      || parseInteger(chapterFromTable?.[1])
      || fallbackChapter;

    // 列布局按表头第 5 列判定：六列=失效章节在 index 4、来源章节在 index 5；
    // 五列（上游 7e60e13f 原形态）无失效章列——index 4 是来源章节，失配的
    // 布局会把来源章误读成失效章（golden SPO5 向量当场咬出过）。
    // R122 批一/1837 号：第 7 列「标记」——author 行带 declaredBy（md 重建
    // 面保真：作者声明不因 JSON 损坏重建而回落结算事实）。
    const hasUntilColumn = isSpoValidUntilHeader(tableRows[spoHeaderIndex]?.[4] ?? "");
    const hasMarkerColumn = (tableRows[spoHeaderIndex] ?? []).some(
      (cell) => cell.trim() === "标记" || cell.trim() === "Marker",
    );

    return tableRows
      .slice(spoHeaderIndex + 1)
      .filter((row) => !isSpoStateTableHeaderRow(row))
      .flatMap((row): Fact[] => {
        const subject = (row[0] ?? "").trim();
        const predicate = (row[1] ?? "").trim();
        const object = (row[2] ?? "").trim();
        if (!subject || !predicate || !object) return [];
        const validFromChapter = parseInteger(row[3]) || stateChapter;
        const validUntilChapter = hasUntilColumn ? (parseInteger(row[4]) || null) : null;
        const sourceCell = parseInteger(row[hasUntilColumn ? 5 : 4]);
        const declaredBy = hasMarkerColumn
          && (row[hasUntilColumn ? 6 : 5] ?? "").trim().toLowerCase() === "author"
          ? "author"
          : undefined;

        return [{
          subject,
          predicate,
          object,
          validFromChapter,
          validUntilChapter,
          sourceChapter: sourceCell || validFromChapter,
          ...(declaredBy === undefined ? {} : { declaredBy }),
        }];
      });
  }

  const fieldValueRows = tableRows
    .filter((row) => row.length >= 2)
    .filter((row) => !isStateTableHeaderRow(row));

  if (fieldValueRows.length > 0) {
    const chapterFromTable = fieldValueRows.find((row) => isCurrentChapterLabel(row[0] ?? ""));
    const stateChapter = parseInteger(chapterFromTable?.[1]) || fallbackChapter;

    return fieldValueRows
      .filter((row) => !isCurrentChapterLabel(row[0] ?? ""))
      .flatMap((row): Fact[] => {
        const label = (row[0] ?? "").trim();
        const value = (row[1] ?? "").trim();
        if (!label || !value) return [];

        return [{
          subject: inferFactSubject(label),
          predicate: label,
          object: value,
          validFromChapter: stateChapter,
          validUntilChapter: null,
          sourceChapter: stateChapter,
        }];
      });
  }

  const bulletFacts = markdown
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.startsWith("-"))
    .map((line) => line.replace(/^-\s*/, ""))
    .filter(Boolean);

  return bulletFacts.map((line, index) => ({
    subject: "current_state",
    predicate: `note_${index + 1}`,
    object: line,
    validFromChapter: fallbackChapter,
    validUntilChapter: null,
    sourceChapter: fallbackChapter,
  }));
}

export function parseMarkdownTableRows(markdown: string): string[][] {
  return markdown
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.startsWith("|"))
    .filter((line) => !line.includes("---"))
    // 812 号：感知转义的拆分——渲染器把单元格内竖线转成 `\|`，拆分器此前按每个 `|` 朴素
    // 拆分（拆分先于还原），含竖线的 notes 会多拆出一列。转义竖线跳过分隔，
    // 再在 restoreTableCell 还原为 `|`（Rust parse_markdown_table_rows 同口径）。
    // 816 号：拆分/还原收敛到 utils/markdown-table 单一真源（此前物理拷贝两处）。
    .map((line) => splitTableRowEscaped(line).slice(1, -1).map((cell) => restoreTableCell(cell.trim())))
    .filter((cells) => cells.some(Boolean));
}

export function isStateTableHeaderRow(row: ReadonlyArray<string>): boolean {
  const first = (row[0] ?? "").trim().toLowerCase();
  const second = (row[1] ?? "").trim().toLowerCase();
  return (first === "字段" && second === "值") || (first === "field" && second === "value");
}

/** R65 1b：TS 2.0 SPO 事实表表头（上游 7e60e13f 形态，zh/en 两语，六列/五列
 * 同首三键）。渲染器 `renderCurrentStateProjection` 逐字对齐。 */
export function isSpoStateTableHeaderRow(row: ReadonlyArray<string>): boolean {
  const first = (row[0] ?? "").trim().toLowerCase();
  const second = (row[1] ?? "").trim().toLowerCase();
  const third = (row[2] ?? "").trim().toLowerCase();
  return (first === "主体" && second === "关系 / 属性" && third === "当前事实")
    || (first === "subject" && second === "predicate" && third === "object");
}

/** SPO 表头第 5 列是否失效章节列（六列布局判定）。 */
function isSpoValidUntilHeader(cell: string): boolean {
  const normalized = cell.trim().toLowerCase();
  return normalized === "失效章节" || normalized === "valid until";
}

/** SPO 投影的当前章节行：`> 当前章节: N` 引用行（非表格行）。缺失返回 0。 */
export function parseCurrentChapterFromQuoteLine(markdown: string): number {
  const match = markdown
    .split("\n")
    .map((line) => /^>\s*(?:当前章节|current chapter)\s*:\s*(\d+)\s*$/iu.exec(line.trim()))
    .find(Boolean);
  return match ? parseInt(match[1]!, 10) : 0;
}

export function isCurrentChapterLabel(label: string): boolean {
  return /^(当前章节|current chapter)$/i.test(label.trim());
}

export function inferFactSubject(label: string): string {
  if (/^(当前位置|current location)$/i.test(label)) return "protagonist";
  if (/^(主角状态|protagonist state)$/i.test(label)) return "protagonist";
  if (/^(当前目标|current goal)$/i.test(label)) return "protagonist";
  if (/^(当前限制|current constraint)$/i.test(label)) return "protagonist";
  if (/^(当前敌我|current alliances|current relationships)$/i.test(label)) return "protagonist";
  if (/^(当前冲突|current conflict)$/i.test(label)) return "protagonist";
  return "current_state";
}

export function parseInteger(value: string | undefined): number {
  if (!value) return 0;
  const match = value.match(/\d+/);
  return match ? parseInt(match[0], 10) : 0;
}

/**
 * Strict integer parse — only accepts cells that are purely numeric
 * (after stripping markdown formatting). Returns 0 for cells containing
 * prose like "第141号文明" to prevent narrative numbers from being
 * mistaken for chapter/progress values.
 */
function parseStrictChapterInteger(value: string | undefined): number {
  if (!value) return 0;
  const stripped = normalizeHookId(value);
  return /^\d+$/.test(stripped) ? parseInt(stripped, 10) : 0;
}

export function normalizeHookId(value: string | undefined): string {
  let normalized = (value ?? "").trim();
  let previous = "";
  while (normalized && normalized !== previous) {
    previous = normalized;
    normalized = normalized
      .replace(/^\[(.+?)\]\([^)]+\)$/u, "$1")
      .replace(/^\*\*(.+)\*\*$/u, "$1")
      .replace(/^__(.+)__$/u, "$1")
      .replace(/^\*(.+)\*$/u, "$1")
      .replace(/^_(.+)_$/u, "$1")
      .replace(/^`(.+)`$/u, "$1")
      .replace(/^~~(.+)~~$/u, "$1")
      .trim();
  }
  normalized = normalized
    .replace(/-{2,}/g, "-")
    .replace(/^-+|-+$/g, "")
    .trim();
  return /[a-z0-9\u4e00-\u9fff]/iu.test(normalized) ? normalized : "";
}

function parsePendingHookRow(
  row: ReadonlyArray<string | undefined>,
  isV2EightColWithPayoffChapter = false,
): StoredHook {
  // Row shapes by length:
  //   7 (legacy pre-timing): id, ch, type, status, last_adv, expected, notes
  //   8 (TS 2.0 + R119):     id, ch, type, status, last_adv, expected, notes, expected_payoff_chapter（表头判定）
  //   8 (Phase 5/6):         id, ch, type, status, last_adv, expected, timing, notes
  //  11 (Phase 7 ledger):    ... + depends_on, pays_off_in_arc, core_hook, notes
  //  12 (Phase 7 hotfix 1):  ... + depends_on, pays_off_in_arc, core_hook, half_life, notes
  //  13 (Phase 7 hotfix 2):  ... + depends_on, pays_off_in_arc, core_hook, half_life, promoted, notes
  //  14 (R23/393):           ... + kind（规范分类；词表外文本 → undefined 不臆测）
  //  15 (R119/1819):         ... + expected_payoff_chapter（正整数预计回收章号）
  //  additional trailing columns (e.g. stale/blocked diagnostic columns) are
  //  allowed — the parser skips past them to the notes column.
  if (isV2EightColWithPayoffChapter && row.length === 8) {
    const expectedPayoffChapter = parseExpectedPayoffChapterCell(row[7]);
    return {
      hookId: normalizeHookId(row[0]),
      startChapter: parseStrictChapterInteger(row[1]),
      type: row[2] ?? "",
      status: normalizeStoredHookStatus(row[3] ?? "open"),
      lastAdvancedChapter: parseStrictChapterInteger(row[4]),
      expectedPayoff: row[5] ?? "",
      ...(expectedPayoffChapter !== undefined ? { expectedPayoffChapter } : {}),
      payoffTiming: undefined,
      notes: row[6] ?? "",
    };
  }
  const r119PayoffChapter = row.length >= 15;
  const phase8Kind = row.length >= 14;
  const phase7Promoted = row.length >= 13;
  const phase7HalfLife = row.length === 12;
  const phase7Compact = row.length === 11;
  const phase7 = phase7Promoted || phase7HalfLife || phase7Compact;
  const legacyShape = row.length < 8;
  const payoffTiming = legacyShape ? undefined : normalizeHookPayoffTiming(row[6]);
  const notes = phase7Promoted
    ? (row[12] ?? "")
    : phase7HalfLife
      ? (row[11] ?? "")
      : phase7Compact
        ? (row[10] ?? "")
        : legacyShape
          ? (row[6] ?? "")
          : (row[7] ?? "");

  const base = {
    hookId: normalizeHookId(row[0]),
    startChapter: parseStrictChapterInteger(row[1]),
    type: row[2] ?? "",
    status: normalizeStoredHookStatus(row[3] ?? "open"),
    lastAdvancedChapter: parseStrictChapterInteger(row[4]),
    expectedPayoff: row[5] ?? "",
    payoffTiming,
    notes,
  };

  if (!phase7) return base;

  const phase7Meta = {
    ...base,
    dependsOn: parseDependsOn(row[7] ?? ""),
    paysOffInArc: (row[8] ?? "").trim(),
    coreHook: parseBooleanCell(row[9]),
    halfLifeChapters: (phase7HalfLife || phase7Promoted) ? parseOptionalInt(row[10]) : undefined,
    promoted: phase7Promoted ? parseOptionalBooleanCell(row[11]) : undefined,
  };
  // R23/394 号：第 14 列 kind（别名表归一化）。
  // R119/1819 号：第 15 列 expected_payoff_chapter（正整数，空或非法 → 省略）。
  if (phase8Kind) {
    const expectedPayoffChapter = r119PayoffChapter
      ? parseExpectedPayoffChapterCell(row[14])
      : undefined;
    return {
      ...phase7Meta,
      kind: normalizeHookKind((row[13] ?? "").trim()),
      ...(expectedPayoffChapter !== undefined ? { expectedPayoffChapter } : {}),
    };
  }
  return phase7Meta;
}

function parseOptionalBooleanCell(cell: string | undefined): boolean | undefined {
  const normalized = (cell ?? "").trim();
  if (!normalized) return undefined;
  const lower = normalized.toLowerCase();
  if (/^(true|yes|y|是|核心|core|1|✓|✔|promoted|已升级)$/.test(lower)) return true;
  if (/^(false|no|n|否|未升级|seed|0|✗|✘)$/.test(lower)) return false;
  return undefined;
}

function parseDependsOn(cell: string): ReadonlyArray<string> {
  const trimmed = cell.trim();
  if (!trimmed) return [];
  const lower = trimmed.toLowerCase();
  if (lower === "none" || lower === "n/a" || lower === "-" || trimmed === "无") return [];

  // Accept [H01, H02] or H01, H02 or H01/H02.
  const stripped = trimmed.replace(/^[\[\(]\s*/, "").replace(/\s*[\]\)]$/, "");
  return stripped
    .split(/[,，、\/]+/)
    .map((item) => normalizeHookId(item))
    .filter((item) => item.length > 0);
}

function parseBooleanCell(cell: string | undefined): boolean {
  const normalized = (cell ?? "").trim().toLowerCase();
  if (!normalized) return false;
  return /^(true|yes|y|是|核心|core|1|✓|✔)$/.test(normalized);
}

function parseOptionalInt(cell: string | undefined): number | undefined {
  const normalized = (cell ?? "").trim();
  if (!normalized) return undefined;
  const match = normalized.match(/\d+/);
  if (!match) return undefined;
  const value = parseInt(match[0], 10);
  return Number.isFinite(value) && value > 0 ? value : undefined;
}

