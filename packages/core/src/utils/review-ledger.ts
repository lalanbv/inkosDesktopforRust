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

import { join } from "node:path";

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
  findingLedgerKey,
  normalizeFindingText,
  UNCATEGORIZED_FINDING_CATEGORY,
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
}

export interface ApplyDispositionResult {
  readonly file: ReviewLedgerFile;
  readonly entry: ReviewLedgerEntry;
}

/** 处置（upsert）：同键原位改处置（id/createdAt 不变），否则新条目；revision+1。 */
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
