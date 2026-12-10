import {
  authorPrecedenceFacts,
  isFactActiveAt,
  type ChapterSummariesState,
  type CurrentStateState,
  type HooksState,
} from "../models/runtime-state.js";
// 816 号：单元格转义单一真源（曾与 story-markdown 物理拷贝两处，810/811/812 各修一处后收敛）。
import { escapeTableCell } from "../utils/markdown-table.js";
// 1684 号：跨腿排序口径统一码点序（Rust `String::cmp` 字节序同口径；localeCompare
// 是 ICU 序，连 ASCII 大小写都与码点序不同）。
import { compareByCodePoint } from "../utils/chapter-files.js";
import {
  EXPECTED_PAYOFF_CHAPTER_HEADER_EN,
  EXPECTED_PAYOFF_CHAPTER_HEADER_ZH,
} from "../utils/hook-payoff-chapter.js";

export function renderHooksProjection(
  state: HooksState,
  language: "zh" | "en" = "zh",
  options?: { readonly currentChapter?: number },
): string {
  void options;
  const title = language === "en" ? "# Pending Hooks" : "# 伏笔池";
  // R119/1819 号：仅当存在任意伏笔带 expectedPayoffChapter 时追加第 8 列
  // 「预计回收章 / expected_payoff_chapter」，存量无该字段时保持 7 列逐字节零回归。
  const hasPayoffChapter = state.hooks.some(
    (hook) => typeof hook.expectedPayoffChapter === "number" && hook.expectedPayoffChapter >= 1,
  );
  const headers = language === "en"
    ? hasPayoffChapter
      ? [
        `| hook_id | start_chapter | type | status | last_advanced_chapter | expected_payoff | notes | ${EXPECTED_PAYOFF_CHAPTER_HEADER_EN} |`,
        "| --- | --- | --- | --- | --- | --- | --- | --- |",
      ]
      : [
        "| hook_id | start_chapter | type | status | last_advanced_chapter | expected_payoff | notes |",
        "| --- | --- | --- | --- | --- | --- | --- |",
      ]
    : hasPayoffChapter
      ? [
        `| hook_id | 起始章节 | 类型 | 状态 | 最近推进 | 预期回收 | 备注 | ${EXPECTED_PAYOFF_CHAPTER_HEADER_ZH} |`,
        "| --- | --- | --- | --- | --- | --- | --- | --- |",
      ]
      : [
        "| hook_id | 起始章节 | 类型 | 状态 | 最近推进 | 预期回收 | 备注 |",
        "| --- | --- | --- | --- | --- | --- | --- |",
      ];

  const rows = [...state.hooks]
    .sort((left, right) => (
      left.startChapter - right.startChapter
      || left.lastAdvancedChapter - right.lastAdvancedChapter
      || left.hookId.localeCompare(right.hookId)
    ))
    .map((hook) => {
      const cells = [
        hook.hookId,
        hook.startChapter,
        hook.type,
        hook.status,
        hook.lastAdvancedChapter,
        hook.expectedPayoff,
        hook.notes,
        ...(hasPayoffChapter
          ? [hook.expectedPayoffChapter !== undefined ? String(hook.expectedPayoffChapter) : ""]
          : []),
      ];
      return `| ${cells.map(escapeTableCell).join(" | ")} |`;
    });

  return [title, "", ...headers, ...rows, ""].join("\n");
}

export function renderChapterSummariesProjection(
  state: ChapterSummariesState,
  language: "zh" | "en" = "zh",
): string {
  const title = language === "en" ? "# Chapter Summaries" : "# 章节摘要";
  // 796 号：末尾增冲突强度/揭示强度两列（R2/359 号 rust 镜像；缺分渲染空
  // 单元格保持旧表消费者无感）——此前 8 列硬编码=tension-curve 派生面的
  // 双腿分歧源（rust 10 列 vs TS 8 列，contract-diff 活体捕获）。
  const headers = language === "en"
    ? [
      "| Chapter | Title | Characters | Key Events | State Changes | Hook Activity | Mood | Chapter Type | Conflict | Reveal |",
      "| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |",
    ]
    : [
      "| 章节 | 标题 | 出场人物 | 关键事件 | 状态变化 | 伏笔动态 | 情绪基调 | 章节类型 | 冲突强度 | 揭示强度 |",
      "| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |",
    ];

  const rows = [...state.rows]
    .sort((left, right) => left.chapter - right.chapter)
    .map((summary) => `| ${
      [
        summary.chapter,
        summary.title,
        summary.characters,
        summary.events,
        summary.stateChanges,
        summary.hookActivity,
        summary.mood,
        summary.chapterType,
        summary.conflictLevel !== undefined ? String(summary.conflictLevel) : "",
        summary.revealLevel !== undefined ? String(summary.revealLevel) : "",
      ].map(escapeTableCell).join(" | ")
    } |`);

  return [title, "", ...headers, ...rows, ""].join("\n");
}

/**
 * R65 1b（消费点②）：事实表带「失效章节」列——表结构公开生效章—失效章区间。
 *
 * 双模式（`includeExpired`）：
 * - 默认（active-only，上游 7e60e13f 语义）：只渲染当前有效事实——LLM 上下文面
 *   （forecast/真相校验）沿用此模式，与 1701 号「写作上下文只含有效事实」定线一致。
 * - `includeExpired: true`（结构化状态文档面，runtime-state-store 写盘/重投影）：
 *   渲染全量事实，失效行带失效章实值——1699 号「保留历史供查证」在 md 层成立，
 *   且 JSON 损坏走 bootstrap 从 md 重建时历史无损（此前活跃过滤会把恢复链的历史
 *   全部洗掉）。
 *
 * 排序：码点序三键（1684 号收编——此前 localeCompare 是 ICU 序，与 Rust 腿
 * `String::cmp` 字节序在 ASCII 大小写即分叉）。
 */
export function renderCurrentStateProjection(
  state: CurrentStateState,
  language: "zh" | "en" = "zh",
  options?: { readonly includeExpired?: boolean },
): string {
  const title = language === "en" ? "# Current State" : "# 当前状态";
  const chapterLabel = language === "en" ? "Current chapter" : "当前章节";
  const headers = language === "en"
    ? [
        "| Subject | Predicate | Object | Valid from | Valid until | Source chapter | Marker |",
        "| --- | --- | --- | --- | --- | --- | --- |",
      ]
    : [
        "| 主体 | 关系 / 属性 | 当前事实 | 生效章节 | 失效章节 | 来源章节 | 标记 |",
        "| --- | --- | --- | --- | --- | --- | --- |",
      ];
  // R122 批一/1837 号：作者声明优先——活跃视图下同主谓并存的模型推断被作
  // 者声明压制（作者正典优先于模型推断）。includeExpired（存档全量渲染）
  // 不压制：历史行是既成事实，作者优先只作用于「当前有效」面。
  const activeFacts = state.facts.filter(
    (fact) => options?.includeExpired === true || isFactActiveAt(fact, state.chapter),
  );
  const facts = (options?.includeExpired === true
    ? activeFacts
    : authorPrecedenceFacts(activeFacts, state.chapter)
  )
    .sort((left, right) => (
      compareByCodePoint(left.subject, right.subject)
      || compareByCodePoint(left.predicate, right.predicate)
      || compareByCodePoint(left.object, right.object)
    ))
    .map((fact) => `| ${[
      fact.subject,
      fact.predicate,
      fact.object,
      fact.validFromChapter,
      // 失效章节：活跃事实空单元格（未失效），失效行实值（R65 1b 消费点②）。
      fact.validUntilChapter ?? "",
      fact.sourceChapter,
      // R122 批一/1837 号：作者声明标记（md 重建面保真——JSON 损坏走 bootstrap
      // 重建时作者声明不回落结算事实）。结算行为空单元格。
      fact.declaredBy === "author" ? "author" : "",
    ].map(escapeTableCell).join(" | ")} |`);

  return [
    title,
    "",
    `> ${chapterLabel}: ${state.chapter}`,
    "",
    ...headers,
    ...facts,
    "",
  ].join("\n");
}
