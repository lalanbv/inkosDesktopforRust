/**
 * 定稿重开影响清单（R104 批一/1805 号，深化三 §3.2 + 深化四 §5.3 启发档）。
 *
 * 对「已定稿（approved）章」发起修订/重写/重开/回滚/整章替换之前，确定性计算
 * 下游波及：实体差集为第零道门（纯润色零条目直接放行），差集非空=高影响，
 * 对每个下游章按五类依据判定——事实（来源章或生效区间）、伏笔（起始/推进章）、
 * 信息差（登记章且新稿关键词命中）、章摘要（列命中差集实体）、检索命中
 * （调用方注入）。输出按章聚合、每条带原因码与证据，进共享 golden
 * `__tests__/golden/impact-vectors.json`（双端同读；Rust 镜像
 * `engine-rs/src/utils/impact_analysis.rs`）。
 *
 * 纯函数：输入全是内存对象，不做任何 I/O；检索命中由调用方注入
 * （施工图「检索命中由调用方注入」原样）。边车读写面（notices/已替换定稿
 * 标签）只提供文件名与宽松解析，I/O 由路由层执行。
 */

import { join } from "node:path";

export interface ImpactEntityRef {
  readonly name: string;
  readonly aliases: ReadonlyArray<string>;
}

export interface ImpactFact {
  readonly subject: string;
  readonly predicate: string;
  readonly object: string;
  readonly validFromChapter: number;
  readonly validUntilChapter: number | null;
  readonly sourceChapter: number;
}

export interface ImpactHookRecord {
  readonly hookId: string;
  readonly startChapter: number;
  readonly lastAdvancedChapter: number;
}

export interface ImpactInfoGapRef {
  readonly id: string;
  readonly registeredAt: number;
  readonly keywords: ReadonlyArray<string>;
}

export interface ImpactSummaryRow {
  readonly chapter: number;
  readonly characters: string;
  readonly hookActivity: string;
  readonly events: string;
}

export interface ImpactSearchHit {
  readonly chapter: number;
  readonly matches: ReadonlyArray<string>;
}

export type ImpactReasonCode = "fact" | "hook" | "info-gap" | "summary" | "search-hit";

export interface ImpactReason {
  readonly code: ImpactReasonCode;
  readonly evidence: string;
}

export interface ImpactEntry {
  readonly chapter: number;
  readonly reasons: ReadonlyArray<ImpactReason>;
}

export interface ImpactEntityDelta {
  readonly added: ReadonlyArray<string>;
  readonly removed: ReadonlyArray<string>;
}

export interface ImpactAnalysisResult {
  /** 实体差集非空（改名/死亡/新增/解除关系）——确认框的判定面。 */
  readonly highImpact: boolean;
  readonly entityDelta: ImpactEntityDelta;
  /** 按章升序；差集为空时恒空表。 */
  readonly entries: ReadonlyArray<ImpactEntry>;
  /** R104 批二/1807 号：精确档——来源章=被改章且记录指纹≠新稿指纹的派生物
   * （已过期，待重审/重同步）。独立于差集门（纯润色一字之变同样使指纹失配）；
   * 输入未提供 derivatives/新稿指纹时恒空表。按 kind→identity 固定序。 */
  readonly staleDerivatives: ReadonlyArray<ImpactStaleDerivative>;
}

export type ImpactDerivativeKind = "fact" | "hook" | "summary" | "info-gap" | "roster";

export interface ImpactDerivativeRef {
  readonly kind: ImpactDerivativeKind;
  readonly sourceChapter: number;
  /** 写入当时来源章 contentFingerprint（存量记录缺=落启发档，不参与精确档）。 */
  readonly sourceFingerprint?: string;
  /** 身份标识（hookId/gap id/实体规范名/事实 SPO 空格连/摘要章号串）。 */
  readonly identity: string;
}

export interface ImpactStaleDerivative {
  readonly kind: ImpactDerivativeKind;
  readonly identity: string;
  readonly sourceChapter: number;
}

export interface ImpactAnalysisInput {
  readonly chapterNumber: number;
  readonly oldContent: string;
  readonly newContent: string;
  readonly entities: ReadonlyArray<ImpactEntityRef>;
  readonly facts: ReadonlyArray<ImpactFact>;
  readonly hooks: ReadonlyArray<ImpactHookRecord>;
  readonly infoGaps: ReadonlyArray<ImpactInfoGapRef>;
  readonly summaries: ReadonlyArray<ImpactSummaryRow>;
  readonly searchHits?: ReadonlyArray<ImpactSearchHit>;
  /** R104 批二/1807 号精确档：派生记录指纹表（调用方从结构化状态/md 读出注入）。 */
  readonly derivatives?: ReadonlyArray<ImpactDerivativeRef>;
  /** 被改章新稿的 contentFingerprint（精确档失配比对基准）。 */
  readonly derivativeCurrentFingerprint?: string;
}

/** 内容命中名册实体：规范名或任一别名子串命中即计该规范名；输出唯一、码点序。 */
export function entityHitNames(content: string, entities: ReadonlyArray<ImpactEntityRef>): string[] {
  const hits = new Set<string>();
  for (const entity of entities) {
    const name = entity.name;
    if (!name) continue;
    if (content.includes(name)) {
      hits.add(name);
      continue;
    }
    for (const alias of entity.aliases) {
      if (alias && content.includes(alias)) {
        hits.add(name);
        break;
      }
    }
  }
  return [...hits].sort();
}

function factCoveredByChapter(fact: ImpactFact, chapter: number): boolean {
  if (fact.sourceChapter === chapter) return true;
  if (fact.validFromChapter > chapter) return false;
  return fact.validUntilChapter === null || chapter <= fact.validUntilChapter;
}

const REASON_ORDER: ReadonlyArray<ImpactReasonCode> = ["fact", "hook", "info-gap", "summary", "search-hit"];

// 精确档 staleDerivatives 的固定类别序（1807 号）。
const REASON_KIND_ORDER: ReadonlyArray<ImpactDerivativeKind> = ["fact", "hook", "summary", "info-gap", "roster"];

/**
 * 事实生效区间的下游展开枚举上限（1806 审查轮 D1）：作者手改/损坏的
 * current_state.md 可写入任意大 validUntil（parseInteger 只回纯数字串的
 * parseInt）——无上限枚举会挂死预览与保存事务的 best-effort 拦截。跨度
 * 超限的区间只枚举前 IMPACT_FACT_SPAN_LIMIT 章（与「无上界事实不逐章展开」
 * 同策略：判定域=有依据归属的章）。双端常量同值（Rust IMPACT_FACT_SPAN_LIMIT）。
 */
export const IMPACT_FACT_SPAN_LIMIT = 512;

/**
 * 影响清单计算（确定性，无 LLM）。
 *
 * 第零道门：实体差集为空（纯润色）→ 零条目直接放行。差集非空 → 对每个
 * 下游章按五类依据判定；命中章聚合为 entry，reasons 按固定类别序。
 */
export function computeImpactAnalysis(input: ImpactAnalysisInput): ImpactAnalysisResult {
  // 精确档（独立于差集门）：来源章=被改章且记录指纹≠新稿指纹 → 已过期。
  // 纯润色一字之变同样使指纹失配——「派生物仍标新鲜」即漏报。
  const staleDerivatives: ImpactStaleDerivative[] = [];
  if (input.derivativeCurrentFingerprint) {
    for (const derivative of input.derivatives ?? []) {
      if (derivative.sourceChapter !== input.chapterNumber) continue;
      if (!derivative.sourceFingerprint) continue;
      if (derivative.sourceFingerprint === input.derivativeCurrentFingerprint) continue;
      staleDerivatives.push({
        kind: derivative.kind,
        identity: derivative.identity,
        sourceChapter: derivative.sourceChapter,
      });
    }
    staleDerivatives.sort((left, right) =>
      REASON_KIND_ORDER.indexOf(left.kind) - REASON_KIND_ORDER.indexOf(right.kind)
      || (left.identity < right.identity ? -1 : left.identity > right.identity ? 1 : 0),
    );
  }

  const oldHits = entityHitNames(input.oldContent, input.entities);
  const newHits = entityHitNames(input.newContent, input.entities);
  const added = newHits.filter((name) => !oldHits.includes(name));
  const removed = oldHits.filter((name) => !newHits.includes(name));
  const deltaNames = [...added, ...removed];

  if (deltaNames.length === 0) {
    return { highImpact: false, entityDelta: { added: [], removed: [] }, entries: [], staleDerivatives };
  }

  const entries: ImpactEntry[] = [];
  const downstreamChapters = new Set<number>();
  for (const fact of input.facts) {
    if (fact.sourceChapter > input.chapterNumber) downstreamChapters.add(fact.sourceChapter);
    // 有限生效区间与下游的交集逐章入域（判定域=有依据归属的章，防百章
    // 全书无上界事实全量展开的噪声；无上界事实仅在已入域的章上生效）。
    // 跨度超 IMPACT_FACT_SPAN_LIMIT 截断（1806 审查轮 D1：损坏大区间防御）。
    if (fact.validUntilChapter !== null) {
      const from = Math.max(fact.validFromChapter, input.chapterNumber + 1);
      const until = Math.min(fact.validUntilChapter, from + IMPACT_FACT_SPAN_LIMIT - 1);
      for (let c = from; c <= until; c += 1) {
        downstreamChapters.add(c);
      }
    }
  }
  for (const hook of input.hooks) {
    if (hook.startChapter > input.chapterNumber) downstreamChapters.add(hook.startChapter);
    if (hook.lastAdvancedChapter > input.chapterNumber) downstreamChapters.add(hook.lastAdvancedChapter);
  }
  for (const gap of input.infoGaps) {
    if (gap.registeredAt > input.chapterNumber) downstreamChapters.add(gap.registeredAt);
  }
  for (const summary of input.summaries) {
    if (summary.chapter > input.chapterNumber) downstreamChapters.add(summary.chapter);
  }
  for (const hit of input.searchHits ?? []) {
    if (hit.chapter > input.chapterNumber) downstreamChapters.add(hit.chapter);
  }

  const matchesDeltaEntity = (text: string): string | null => {
    for (const name of deltaNames) {
      if (text.includes(name)) return name;
    }
    return null;
  };

  for (const chapter of [...downstreamChapters].sort((a, b) => a - b)) {
    const reasons: ImpactReason[] = [];

    for (const fact of input.facts) {
      // 施工图第 2 点原文：事实按「来源章或生效区间落在此章」章归属判定，
      // 不筛差集实体（改章波及的事实主体可以不是差集实体——差集只做
      // 第零道门与高影响标志）。
      if (!factCoveredByChapter(fact, chapter)) continue;
      reasons.push({ code: "fact", evidence: `${fact.subject} ${fact.predicate} ${fact.object}` });
    }
    for (const hook of input.hooks) {
      if (hook.startChapter <= 0) continue;
      if (hook.startChapter !== chapter && hook.lastAdvancedChapter !== chapter) continue;
      reasons.push({ code: "hook", evidence: hook.hookId });
    }
    for (const gap of input.infoGaps) {
      if (gap.registeredAt !== chapter) continue;
      const keyword = gap.keywords.find((candidate) => candidate && input.newContent.includes(candidate));
      if (!keyword) continue;
      reasons.push({ code: "info-gap", evidence: keyword });
    }
    for (const summary of input.summaries) {
      if (summary.chapter !== chapter) continue;
      const columns = [summary.characters, summary.hookActivity, summary.events];
      let evidence: string | null = null;
      for (const column of columns) {
        const hit = matchesDeltaEntity(column);
        if (hit !== null) {
          evidence = hit;
          break;
        }
      }
      if (evidence !== null) reasons.push({ code: "summary", evidence });
    }
    for (const hit of input.searchHits ?? []) {
      if (hit.chapter !== chapter || hit.matches.length === 0) continue;
      reasons.push({ code: "search-hit", evidence: hit.matches.join(", ") });
    }

    if (reasons.length === 0) continue;
    reasons.sort((a, b) => REASON_ORDER.indexOf(a.code) - REASON_ORDER.indexOf(b.code));
    entries.push({ chapter, reasons });
  }

  return { highImpact: true, entityDelta: { added, removed }, entries, staleDerivatives };
}

// ── 未处理清单边车（书级，无章前缀——结构操作不跟走） ──────────────────

export interface ImpactNotice {
  readonly sourceChapter: number;
  readonly createdAt: string;
  readonly highImpact: boolean;
  readonly entityDelta: ImpactEntityDelta;
  readonly entries: ReadonlyArray<ImpactEntry>;
  /** R104 批二/1807 号：精确档过期派生物（重审/重同步后自动消项的依据）。 */
  readonly staleDerivatives: ReadonlyArray<ImpactStaleDerivative>;
}

export interface ImpactNoticeFile {
  version: 1;
  notices: ImpactNotice[];
}

export const IMPACT_NOTICES_FILE_NAME = "impact-notices.json";

export function impactNoticesRelativePath(): string {
  return join("story", "runtime", IMPACT_NOTICES_FILE_NAME);
}

/** 宽松读：坏 JSON/缺键/形态不符兜默认空表（作者手改容错，与批注边车同族）。 */
export function parseImpactNoticesFile(text: string): ImpactNoticeFile {
  const fallback: ImpactNoticeFile = { version: 1, notices: [] };
  try {
    const raw = JSON.parse(text) as { version?: unknown; notices?: unknown };
    if (!raw || typeof raw !== "object" || !Array.isArray(raw.notices)) return fallback;
    const notices: ImpactNotice[] = [];
    for (const item of raw.notices) {
      if (!item || typeof item !== "object") continue;
      const record = item as Partial<ImpactNotice>;
      if (typeof record.sourceChapter !== "number" || !Number.isInteger(record.sourceChapter)) continue;
      notices.push({
        sourceChapter: record.sourceChapter,
        createdAt: typeof record.createdAt === "string" ? record.createdAt : "",
        highImpact: record.highImpact === true,
        entityDelta: {
          // 元素级 filter（1806 审查轮 D2 对齐：非字符串元素滤除——宽松读
          // 的值最终进 UI 渲染面，双端同构滤除比原样保留稳）。
          added: Array.isArray(record.entityDelta?.added)
            ? record.entityDelta.added.filter((item): item is string => typeof item === "string")
            : [],
          removed: Array.isArray(record.entityDelta?.removed)
            ? record.entityDelta.removed.filter((item): item is string => typeof item === "string")
            : [],
        },
        entries: Array.isArray(record.entries) ? record.entries : [],
        staleDerivatives: Array.isArray(record.staleDerivatives) ? record.staleDerivatives : [],
      });
    }
    return { version: 1, notices };
  } catch {
    return fallback;
  }
}

/** 同章重改覆盖旧通知（upsert 按 sourceChapter），其余章保持原序。 */
export function upsertImpactNotice(file: ImpactNoticeFile, notice: ImpactNotice): ImpactNoticeFile {
  const notices = file.notices.some((item) => item.sourceChapter === notice.sourceChapter)
    ? file.notices.map((item) => (item.sourceChapter === notice.sourceChapter ? notice : item))
    : [...file.notices, notice];
  return { version: 1, notices };
}

/** 「已知悉」：移除单章（指定 sourceChapter）或全部；返回移除数。 */
export function acknowledgeImpactNotices(
  file: ImpactNoticeFile,
  sourceChapter?: number,
): { file: ImpactNoticeFile; acknowledged: number } {
  if (sourceChapter === undefined) {
    return { file: { version: 1, notices: [] }, acknowledged: file.notices.length };
  }
  const notices = file.notices.filter((item) => item.sourceChapter !== sourceChapter);
  return { file: { version: 1, notices }, acknowledged: file.notices.length - notices.length };
}

// ── 「已被替换的定稿」标签边车（按章族，结构操作整族跟走） ─────────────

export interface ApprovedSupersededFile {
  version: 1;
  chapter: number;
  versionIds: string[];
}

export const approvedSupersededFileName = (chapter: number): string =>
  `chapter-${String(chapter).padStart(4, "0")}.approved-superseded.json`;

export function approvedSupersededRelativePath(chapter: number): string {
  return join("story", "runtime", approvedSupersededFileName(chapter));
}

/** 宽松读：坏 JSON/缺键/形态不符兜默认空表。 */
export function parseApprovedSupersededFile(text: string, chapter: number): ApprovedSupersededFile {
  try {
    const raw = JSON.parse(text) as { version?: unknown; chapter?: unknown; versionIds?: unknown };
    if (!raw || typeof raw !== "object" || !Array.isArray(raw.versionIds)) {
      return { version: 1, chapter, versionIds: [] };
    }
    return {
      version: 1,
      chapter: typeof raw.chapter === "number" ? raw.chapter : chapter,
      versionIds: raw.versionIds.filter((id): id is string => typeof id === "string"),
    };
  } catch {
    return { version: 1, chapter, versionIds: [] };
  }
}

/** 去重追加被替换定稿的版本 id（重复替换同版本幂等）。 */
export function appendApprovedSupersededVersion(
  file: ApprovedSupersededFile,
  versionId: string,
): ApprovedSupersededFile {
  if (file.versionIds.includes(versionId)) return file;
  return { version: 1, chapter: file.chapter, versionIds: [...file.versionIds, versionId] };
}
