/**
 * 审校发现的处置账本（R121 批一/1830 号，v20 深化三 §3.1）。
 *
 * 按书边车 `story/runtime/review-ledger.json`（与 R104 未处理清单同族）。审查
 * 问题结构本身无编号无状态、复跑重复上报（AW5/AW8/AX5 立项证据）——账本把
 * 「类别＋锚位置＋规范化文本」三元键映射到处置状态，复跑时命中已处置项的不再
 * 上报；处置时的正文指纹与复跑指纹不同则该处置标「待确认」（stale，读面派生，
 * 磁盘零写入）且不再自动套用。「已核实」仍列出。
 *
 * 纯函数：输入全是内存对象，不做任何 I/O；边车相对路径/宽松解析/原子写由路由
 * 层执行（仿 impact-notices，作者手改容错）。共享 golden
 * `__tests__/golden/review-ledger-vectors.json`（TS 实现实跑派生，Rust 镜像
 * `engine-rs/src/utils/review_ledger.rs` 同读对拍）。
 *
 * 批一锚位置=章号（批二做证据锚规范化：段落号/起止偏移/偏移编码/引文哈希/锚
 * 版本，与 R103 批注锚同码元语义）；状态闭集五种，批一写入面只出四种处置态，
 * candidate（候选）保留在闭集里供宽容读与批二产生点。
 */

import { createHash } from "node:crypto";
import { join } from "node:path";
import {
  EVIDENCE_ANCHOR_ENCODING,
  EVIDENCE_ANCHOR_VERSION,
  resolveEvidenceAnchorShape,
  type EvidenceAnchorShape,
} from "./review-ledger-text.js";

export const REVIEW_LEDGER_VERSION = 1;
export const REVIEW_LEDGER_FILE_NAME = "review-ledger.json";

export function reviewLedgerRelativePath(): string {
  return join("story", "runtime", REVIEW_LEDGER_FILE_NAME);
}

/** 处置状态闭集（kebab-case；对齐 Rust ReviewLedgerStatus）。 */
export const REVIEW_LEDGER_STATUSES = [
  "candidate",
  "verified",
  "author-intent",
  "planned",
  "ignored",
] as const;
export type ReviewLedgerStatus = (typeof REVIEW_LEDGER_STATUSES)[number];

/**
 * 用户可设置的处置目标态（candidate 不是处置目标——候选是账本内部初始态）。
 */
export const REVIEW_DISPOSITION_STATUSES = [
  "verified",
  "author-intent",
  "planned",
  "ignored",
] as const;
export type ReviewDispositionStatus = Exclude<ReviewLedgerStatus, "candidate">;

/** 复跑时不再上报的处置态（「已核实」例外：仍列出）。 */
const SUPPRESSING_STATUSES: ReadonlySet<ReviewLedgerStatus> = new Set([
  "author-intent",
  "planned",
  "ignored",
]);

/**
 * 证据锚（R121 批二/1841 号）：引文在章正文中的规范化定位。偏移编码固定
 * UTF-16 码元（与 R103 批注锚同码元域）；quoteHash=引文 sha256 前 16 hex；
 * 锚版本首版恒 1。段落号语义见 `resolveEvidenceAnchorShape`。
 */
export interface EvidenceAnchor {
  readonly paragraph: number;
  readonly start: number;
  readonly end: number;
  readonly encoding: "utf-16";
  readonly quote: string;
  readonly quoteHash: string;
  readonly anchorVersion: number;
}

/** 三段说明（模型供给；缺省=未给，程序不代拟——读面显示，磁盘零派生）。 */
export interface ThreePartExplanations {
  readonly alternativeExplanation?: string;
  readonly readerImpact?: string;
  readonly fixSuggestion?: string;
}

export interface ReviewLedgerEntry {
  /** 账本条目号（"a-000001" 递增；撤销后号不复用）。 */
  readonly id: string;
  /** 键之一：锚位置（批一=章号，正整数）。 */
  readonly chapter: number;
  /** 键之一：类别。 */
  readonly category: string;
  /** 键之一：规范化文本。 */
  readonly normalizedText: string;
  readonly status: ReviewLedgerStatus;
  /** 处置理由（作者输入，可选）。 */
  readonly reason?: string;
  /** 处置时的正文指纹（与复跑指纹比对判 stale）。 */
  readonly contentHash: string;
  readonly createdAt: string;
  readonly updatedAt: string;
  /** 证据锚（批二；处置携带引文时由服务端定位落盘）。 */
  readonly evidence?: EvidenceAnchor;
  /** 三段说明（批二；模型/处置载荷供给，缺省=未给）。 */
  readonly alternativeExplanation?: string;
  /** 三段说明（批二）。 */
  readonly readerImpact?: string;
  /** 三段说明（批二）。 */
  readonly fixSuggestion?: string;
}

export interface ReviewLedgerFile {
  readonly version: number;
  /** 整文件修订号（处置/撤销 +1；缺失=0）。409 并发控制依据。 */
  readonly revision: number;
  readonly entries: ReadonlyArray<ReviewLedgerEntry>;
}

/** 宽松读默认空账本。 */
export function defaultReviewLedgerFile(): ReviewLedgerFile {
  return { version: REVIEW_LEDGER_VERSION, revision: 0, entries: [] };
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

/**
 * 引文哈希：sha256 前 16 hex（与 R104 sourceFingerprint / 章正文指纹同形制——
 * 前 16 hex 截断；UTF-8 字节域，Rust 镜像 sha256 同截断，golden `quoteHash`
 * 组逐字节对拍）。
 */
export function quoteHashOf(quote: string): string {
  return createHash("sha256").update(quote, "utf-8").digest("hex").slice(0, 16);
}

const QUOTE_HASH_PATTERN = /^[0-9a-f]{16}$/;

/**
 * 宽松读锚校验（parse 层）：evidence 对象任一子键形态不符→null（整锚丢弃，
 * 条目无锚也成立——锚是辅助面非键）。子键判据=段落号正整数/起止偏移非负整数
 * 且 start≤end/encoding 恒 "utf-16"/quote 非空/quoteHash 16 hex 小写/
 * anchorVersion 正整数。
 */
export function parseEvidenceAnchor(value: unknown): EvidenceAnchor | null {
  if (!isPlainObject(value)) return null;
  const raw = value as Record<string, unknown>;
  const paragraph = raw.paragraph;
  const start = raw.start;
  const end = raw.end;
  if (typeof paragraph !== "number" || !Number.isInteger(paragraph) || paragraph < 1) return null;
  if (typeof start !== "number" || !Number.isInteger(start) || start < 0) return null;
  if (typeof end !== "number" || !Number.isInteger(end) || end < start) return null;
  if (raw.encoding !== EVIDENCE_ANCHOR_ENCODING) return null;
  if (!isNonEmptyString(raw.quote)) return null;
  if (typeof raw.quoteHash !== "string" || !QUOTE_HASH_PATTERN.test(raw.quoteHash)) return null;
  const version = raw.anchorVersion;
  if (typeof version !== "number" || !Number.isInteger(version) || version < 1) return null;
  return {
    paragraph,
    start,
    end,
    encoding: EVIDENCE_ANCHOR_ENCODING,
    quote: raw.quote,
    quoteHash: raw.quoteHash,
    anchorVersion: version,
  };
}

/**
 * 证据锚规范化（批二）：章正文+引文 → 落账本形态（shape=段落号/起止偏移，
 * 包装补编码/引文哈希/锚版本）。找不到→null（路由层转 400，宁可无锚不臆测）。
 * 纯文本定位面在浏览器安全子路径 `resolveEvidenceAnchorShape`。
 */
export function resolveEvidenceAnchor(
  content: string,
  quote: string,
  hintStart?: number,
): EvidenceAnchor | null {
  const shape: EvidenceAnchorShape | null = resolveEvidenceAnchorShape(content, quote, hintStart);
  if (shape === null) return null;
  return {
    ...shape,
    encoding: EVIDENCE_ANCHOR_ENCODING,
    quote,
    quoteHash: quoteHashOf(quote),
    anchorVersion: EVIDENCE_ANCHOR_VERSION,
  };
}

/**
 * 宽松读：坏 JSON/缺键/形态不符兜默认空表；条目逐条校验，坏条目跳过，未知键
 * 忽略（作者手改容错，与批注/影响清单边车同族）。
 */
export function parseReviewLedgerFile(text: string): ReviewLedgerFile {
  const fallback = defaultReviewLedgerFile();
  try {
    const raw = JSON.parse(text) as { version?: unknown; revision?: unknown; entries?: unknown };
    if (!isPlainObject(raw) || !Array.isArray(raw.entries)) return fallback;
    const entries: ReviewLedgerEntry[] = [];
    for (const item of raw.entries) {
      if (!isPlainObject(item)) continue;
      const id: unknown = item.id;
      const chapter: unknown = item.chapter;
      const category: unknown = item.category;
      const normalizedText: unknown = item.normalizedText;
      const status: unknown = item.status;
      const contentHash: unknown = item.contentHash;
      const createdAt: unknown = item.createdAt;
      const updatedAt: unknown = item.updatedAt;
      if (!isNonEmptyString(id)) continue;
      if (typeof chapter !== "number" || !Number.isInteger(chapter) || chapter < 1) continue;
      if (!isNonEmptyString(category)) continue;
      if (!isNonEmptyString(normalizedText)) continue;
      if (
        typeof status !== "string" ||
        !(REVIEW_LEDGER_STATUSES as readonly string[]).includes(status)
      ) {
        continue;
      }
      if (!isNonEmptyString(contentHash)) continue;
      if (!isNonEmptyString(createdAt) || !isNonEmptyString(updatedAt)) continue;
      // 证据锚（批二）：整对象作为校验单元——任一子键形态不符→整锚丢弃（锚是
      // 辅助面非键，条目无锚也成立，宁缺毋滥）。子键校验见 parseEvidenceAnchor。
      const anchor = parseEvidenceAnchor(item.evidence);
      const entry: ReviewLedgerEntry = {
        id,
        chapter,
        category,
        normalizedText,
        status: status as ReviewLedgerStatus,
        contentHash,
        createdAt,
        updatedAt,
        ...(isNonEmptyString(item.reason) ? { reason: item.reason } : {}),
        ...(anchor !== null ? { evidence: anchor } : {}),
        ...(isNonEmptyString(item.alternativeExplanation) ? { alternativeExplanation: item.alternativeExplanation } : {}),
        ...(isNonEmptyString(item.readerImpact) ? { readerImpact: item.readerImpact } : {}),
        ...(isNonEmptyString(item.fixSuggestion) ? { fixSuggestion: item.fixSuggestion } : {}),
      };
      entries.push(entry);
    }
    const revision =
      typeof raw.revision === "number" && Number.isInteger(raw.revision) && raw.revision >= 0
        ? raw.revision
        : 0;
    const version =
      typeof raw.version === "number" && Number.isInteger(raw.version) && raw.version > 0
        ? raw.version
        : REVIEW_LEDGER_VERSION;
    return { version, revision, entries };
  } catch {
    return fallback;
  }
}

/**
 * 规范化发现项文本：trim + 连续空白折叠为单空格。空白集与 JS `\s` 对齐（含
 * 全角空格 U+3000 与 BOM；Rust 对偶手写同集谓词——`char::is_whitespace` 不含
 * U+FEFF，需补齐）。
 */
import { findingLedgerKey, type FindingLedgerKey } from "./review-ledger-text.js";
export {
  EVIDENCE_ANCHOR_ENCODING,
  EVIDENCE_ANCHOR_VERSION,
  findingLedgerKey,
  normalizeFindingText,
  resolveEvidenceAnchorShape,
  UNCATEGORIZED_FINDING_CATEGORY,
  type EvidenceAnchorShape,
  type FindingLedgerKey,
} from "./review-ledger-text.js";

function entryMatchesKey(entry: ReviewLedgerEntry, key: FindingLedgerKey): boolean {
  return (
    entry.chapter === key.chapter &&
    entry.category === key.category &&
    entry.normalizedText === key.normalizedText
  );
}

/** 下一条目号：现有 "a-%06d" 最大号 +1（撤销后号不复用；非此形态从 1 起）。 */
export function nextLedgerEntryId(entries: ReadonlyArray<ReviewLedgerEntry>): string {
  let max = 0;
  for (const entry of entries) {
    if (entry.id.length === 8 && entry.id.startsWith("a-") && /^\d{6}$/.test(entry.id.slice(2))) {
      max = Math.max(max, Number.parseInt(entry.id.slice(2), 10));
    }
  }
  return `a-${String(max + 1).padStart(6, "0")}`;
}

export interface ApplyDispositionInput {
  readonly chapter: number;
  readonly category?: string;
  readonly text: string;
  readonly status: ReviewDispositionStatus;
  /** 处置理由（作者输入，可选；缺省标「未给」，程序不代拟）。 */
  readonly reason?: string;
  /** 处置时的正文指纹（调用方算好传入；纯函数不 I/O）。 */
  readonly contentHash: string;
  /** ISO 时间戳（调用方传，纯函数不取时钟）。 */
  readonly now: string;
  /** 证据锚（批二；服务端定位好传入，纯函数不 I/O；缺省=保留既有锚）。 */
  readonly evidence?: EvidenceAnchor;
  /** 三段说明·备选解释（批二；缺省=保留既有）。 */
  readonly alternativeExplanation?: string;
  /** 三段说明·读者影响（批二；缺省=保留既有）。 */
  readonly readerImpact?: string;
  /** 三段说明·修复建议（批二；缺省=保留既有）。 */
  readonly fixSuggestion?: string;
}

export interface ApplyDispositionResult {
  readonly file: ReviewLedgerFile;
  readonly entry: ReviewLedgerEntry;
}

/** 处置（upsert）：同键原位改处置（id/createdAt 不变），否则新条目；revision+1。
 * 批二合并语义：reason/evidence/三段说明缺省=保留既有（与新值同幂等），携带
 * 新值=原位替换（锚反映当前引文、说明反映当前处置载荷）。 */
export function applyReviewDisposition(
  file: ReviewLedgerFile,
  input: ApplyDispositionInput,
): ApplyDispositionResult {
  const key = findingLedgerKey(input);
  const existing = file.entries.find((entry) => entryMatchesKey(entry, key));
  const nextEntry: ReviewLedgerEntry = existing
    ? {
        ...existing,
        status: input.status,
        contentHash: input.contentHash,
        updatedAt: input.now,
        ...(input.reason === undefined
          ? existing.reason === undefined
            ? {}
            : { reason: existing.reason }
          : { reason: input.reason }),
        ...(input.evidence === undefined
          ? existing.evidence === undefined
            ? {}
            : { evidence: existing.evidence }
          : { evidence: input.evidence }),
        ...(input.alternativeExplanation === undefined
          ? existing.alternativeExplanation === undefined
            ? {}
            : { alternativeExplanation: existing.alternativeExplanation }
          : { alternativeExplanation: input.alternativeExplanation }),
        ...(input.readerImpact === undefined
          ? existing.readerImpact === undefined
            ? {}
            : { readerImpact: existing.readerImpact }
          : { readerImpact: input.readerImpact }),
        ...(input.fixSuggestion === undefined
          ? existing.fixSuggestion === undefined
            ? {}
            : { fixSuggestion: existing.fixSuggestion }
          : { fixSuggestion: input.fixSuggestion }),
      }
    : {
        id: nextLedgerEntryId(file.entries),
        chapter: key.chapter,
        category: key.category,
        normalizedText: key.normalizedText,
        status: input.status,
        contentHash: input.contentHash,
        createdAt: input.now,
        updatedAt: input.now,
        ...(input.reason === undefined ? {} : { reason: input.reason }),
        ...(input.evidence === undefined ? {} : { evidence: input.evidence }),
        ...(input.alternativeExplanation === undefined ? {} : { alternativeExplanation: input.alternativeExplanation }),
        ...(input.readerImpact === undefined ? {} : { readerImpact: input.readerImpact }),
        ...(input.fixSuggestion === undefined ? {} : { fixSuggestion: input.fixSuggestion }),
      };
  const entries = existing
    ? file.entries.map((entry) => (entry.id === existing.id ? nextEntry : entry))
    : [...file.entries, nextEntry];
  return {
    file: { version: file.version, revision: file.revision + 1, entries },
    entry: nextEntry,
  };
}

export interface RevokeDispositionResult {
  readonly file: ReviewLedgerFile;
  readonly removed: boolean;
}

/** 撤销：按条目号删除；找不到不动 revision（removed:false）。 */
export function revokeReviewDisposition(
  file: ReviewLedgerFile,
  input: { readonly id: string },
): RevokeDispositionResult {
  const entries = file.entries.filter((entry) => entry.id !== input.id);
  if (entries.length === file.entries.length) {
    return { file, removed: false };
  }
  return {
    file: { version: file.version, revision: file.revision + 1, entries },
    removed: true,
  };
}

export interface LedgerFinding {
  readonly category?: string;
  readonly text: string;
}

export interface ReportedFinding {
  /** 输入 findings 里的下标（与调用方数组同序对齐）。 */
  readonly index: number;
  /** 命中「已核实」处置时带标记（仍列出）。 */
  readonly disposition?: ReviewLedgerStatus;
}

export interface FilteredFindings {
  /** 照常上报的下标（含「已核实」带标记）。 */
  readonly reported: ReadonlyArray<ReportedFinding>;
  /** 被吞掉的键明细（对跑断言与诊断面）。 */
  readonly swallowed: ReadonlyArray<FindingLedgerKey>;
  /** 待确认（stale）处置条目号：指纹已变，处置不再自动套用。 */
  readonly staleEntryIds: ReadonlyArray<string>;
}

/**
 * 复跑过滤（批一核心纯函数）：键三元（章号+类别+规范化文本）全相等才命中
 * （风险二对策：宁可少吞）；命中抑制态处置且指纹未变→吞；指纹已变→照常上报
 * 且处置标 stale；「已核实」→仍列出带标记；「候选」与未命中→照常上报。
 */
export function filterFindingsByLedger(
  findings: ReadonlyArray<LedgerFinding>,
  entries: ReadonlyArray<ReviewLedgerEntry>,
  chapter: number,
  contentHash: string,
): FilteredFindings {
  const reported: ReportedFinding[] = [];
  const swallowed: FindingLedgerKey[] = [];
  const staleIds = new Set<string>();
  for (const [index, finding] of findings.entries()) {
    const key = findingLedgerKey({ chapter, category: finding.category, text: finding.text });
    const entry = entries.find((candidate) => entryMatchesKey(candidate, key));
    if (entry === undefined) {
      reported.push({ index });
      continue;
    }
    if (entry.contentHash !== contentHash) {
      staleIds.add(entry.id);
      reported.push({ index });
      continue;
    }
    if (SUPPRESSING_STATUSES.has(entry.status)) {
      swallowed.push(key);
      continue;
    }
    reported.push(entry.status === "verified" ? { index, disposition: entry.status } : { index });
  }
  return { reported, swallowed, staleEntryIds: [...staleIds] };
}

/** 带派生 stale 标记的账本条目投影（GET 读面；磁盘零写入）。 */
export type ReviewLedgerEntryView = ReviewLedgerEntry & { readonly stale: boolean };

/**
 * stale 派生：处置指纹≠当前同章指纹 → true；当前正文读不到（map 缺章）→
 * 不判定（false，不臆测）。
 */
export function projectLedgerEntries(
  entries: ReadonlyArray<ReviewLedgerEntry>,
  contentHashByChapter: ReadonlyMap<number, string>,
): ReadonlyArray<ReviewLedgerEntryView> {
  return entries.map((entry) => {
    const current = contentHashByChapter.get(entry.chapter);
    return { ...entry, stale: current !== undefined && current !== entry.contentHash };
  });
}
