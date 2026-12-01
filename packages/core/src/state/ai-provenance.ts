/**
 * R84 批一（1745 号）：AI 参与度报告估算与合规元数据构造——纯函数双端单源
 * （Rust `engine-rs/src/state/ai_provenance.rs` 逐值同构；共享 golden
 * `ai-provenance-vectors.json` 双端同读字节钉）。
 *
 * 浏览器安全约束：零 `node:*` 导入，供 Studio 面板直接通过子路径
 * `@actalk/inkos-core/state/ai-provenance` 导入。
 *
 * 口径与合规边界（对齐 v13 深化三 §3 R84）：
 * - 依据既有 `ChapterVersionSource` 六变体估算：
 *   AI 创作来源 = `agent` / `revision` / `regeneration`；
 *   人工来源 = `manual`；
 *   中性操作来源 = `restore` / `structure`（不计入人机分子分母）。
 * - 所有比率采用整数半向上舍入至万分位（4 位小数，`0.0000..=1.0000`），
 *   消除 JS IEEE-754 与 Rust 浮点中间态边界漂移。
 * - 估算值仅供作者自查与主动声明参考，不构成法律意见。
 */
import type { ChapterVersionSource } from "./chapter-workspace.js";

/** 单章 AI 参与度归类。 */
export type ChapterAiClassification =
  | "human_only"
  | "ai_assisted"
  | "ai_generated"
  | "unknown";

/** 书级合规披露标签（对应《人工智能生成合成内容标识办法》与 GB 45438-2025 要素）。 */
export type AiDisclosureLabel =
  | "human_only"
  | "ai_assisted"
  | "ai_generated"
  | "unattributed";

/** 单章输入（零盘面耦合，由端点或测试装配）。 */
export interface ChapterProvenanceInput {
  readonly number: number;
  readonly title: string;
  readonly wordCount: number;
  readonly sources: ReadonlyArray<ChapterVersionSource>;
}

/** 单章估算明细。 */
export interface ChapterAiProvenance {
  readonly number: number;
  readonly title: string;
  readonly wordCount: number;
  readonly aiEvents: number;
  readonly manualEvents: number;
  readonly neutralEvents: number;
  readonly classification: ChapterAiClassification;
  /** AI 事件占可归因事件（ai + manual）比例（4 位小数）；无可归因事件时为 null。 */
  readonly aiRatio: number | null;
}

/** 全书汇总统计。 */
export interface AiProvenanceSummary {
  readonly totalChapters: number;
  readonly attributedChapters: number;
  readonly humanOnlyChapters: number;
  readonly aiAssistedChapters: number;
  readonly aiGeneratedChapters: number;
  readonly unknownChapters: number;
  readonly aiVersionEvents: number;
  readonly manualVersionEvents: number;
  readonly neutralVersionEvents: number;
  /** 按全书可归因版本事件数估算的 AI 参与比例（4 位小数），无事件时为 null。 */
  readonly estimatedAiRatio: number | null;
  /** 按已归因章字数加权估算的 AI 参与比例（4 位小数），已归因总字数为 0 时为 null。 */
  readonly estimatedAiWordRatio: number | null;
}

/** 书级 AI 参与度完整报告（双腿 GET /api/v1/books/:id/ai-provenance 响应体）。 */
export interface AiProvenanceReport {
  readonly bookTitle: string;
  readonly methodology: "version-source-attribution-v1";
  readonly disclaimer: string;
  readonly disclosureLabel: AiDisclosureLabel;
  readonly summary: AiProvenanceSummary;
  readonly chapters: ReadonlyArray<ChapterAiProvenance>;
}

/** 国标/办法要素级合规元数据载荷（供 R84 批二导出装配直接消费）。 */
export interface AiDisclosureMetadata {
  readonly label: AiDisclosureLabel;
  readonly contentProducer: string;
  readonly produceId: string;
  readonly estimatedAiRatio: number | null;
  readonly estimatedAiWordRatio: number | null;
  readonly chapterCount: number;
  readonly methodology: "version-source-attribution-v1";
}

export const AI_PROVENANCE_METHODOLOGY = "version-source-attribution-v1" as const;

export const AI_PROVENANCE_DISCLAIMER =
  "Estimated from chapter version source metadata; informational only and not legal advice.";

/** 来源归属判定：AI / 人工 / 中性（全覆盖六变体）。 */
export function classifyVersionSource(
  source: ChapterVersionSource,
): "ai" | "manual" | "neutral" {
  switch (source) {
    case "agent":
    case "revision":
    case "regeneration":
      return "ai";
    case "manual":
      return "manual";
    case "restore":
    case "structure":
      return "neutral";
  }
}

/**
 * 整数半向上舍入至万分位（basis points，0..=10000），双端无浮点漂移。
 * 约束：numerator >= 0, denominator > 0, numerator <= denominator。
 */
function ratioToBasisPoints(numerator: bigint, denominator: bigint): number {
  const scaled = numerator * 10000n;
  const bp = (scaled * 2n + denominator) / (denominator * 2n);
  return Number(bp);
}

function basisPointsToRatio(bp: number): number {
  return bp / 10000;
}

/** 构建全书与分章 AI 参与度报告（按章号升序输出，不修改调用方数组）。 */
export function buildAiProvenanceReport(
  bookTitle: string,
  inputs: ReadonlyArray<ChapterProvenanceInput>,
): AiProvenanceReport {
  const sorted = [...inputs].sort((a, b) => a.number - b.number);
  let humanOnlyChapters = 0;
  let aiAssistedChapters = 0;
  let aiGeneratedChapters = 0;
  let unknownChapters = 0;
  let aiVersionEvents = 0;
  let manualVersionEvents = 0;
  let neutralVersionEvents = 0;
  let weightedAiWordBp = 0n;
  let attributedWords = 0n;

  const chapters: ChapterAiProvenance[] = sorted.map((input) => {
    let aiEvents = 0;
    let manualEvents = 0;
    let neutralEvents = 0;
    for (const source of input.sources) {
      const bucket = classifyVersionSource(source);
      if (bucket === "ai") aiEvents += 1;
      else if (bucket === "manual") manualEvents += 1;
      else neutralEvents += 1;
    }
    aiVersionEvents += aiEvents;
    manualVersionEvents += manualEvents;
    neutralVersionEvents += neutralEvents;

    const attributed = aiEvents + manualEvents;
    let classification: ChapterAiClassification;
    let aiRatio: number | null;
    if (attributed === 0) {
      classification = "unknown";
      aiRatio = null;
      unknownChapters += 1;
    } else if (aiEvents === 0) {
      classification = "human_only";
      aiRatio = 0;
      humanOnlyChapters += 1;
      if (input.wordCount > 0) {
        attributedWords += BigInt(input.wordCount);
      }
    } else if (manualEvents === 0) {
      classification = "ai_generated";
      aiRatio = 1;
      aiGeneratedChapters += 1;
      if (input.wordCount > 0) {
        const w = BigInt(input.wordCount);
        attributedWords += w;
        weightedAiWordBp += w * 10000n;
      }
    } else {
      classification = "ai_assisted";
      const bp = ratioToBasisPoints(BigInt(aiEvents), BigInt(attributed));
      aiRatio = basisPointsToRatio(bp);
      aiAssistedChapters += 1;
      if (input.wordCount > 0) {
        const w = BigInt(input.wordCount);
        attributedWords += w;
        weightedAiWordBp += w * BigInt(bp);
      }
    }

    return {
      number: input.number,
      title: input.title,
      wordCount: input.wordCount,
      aiEvents,
      manualEvents,
      neutralEvents,
      classification,
      aiRatio,
    };
  });

  const attributedChapters = humanOnlyChapters + aiAssistedChapters + aiGeneratedChapters;
  const totalAttributedEvents = aiVersionEvents + manualVersionEvents;
  const estimatedAiRatio =
    totalAttributedEvents === 0
      ? null
      : basisPointsToRatio(
          ratioToBasisPoints(BigInt(aiVersionEvents), BigInt(totalAttributedEvents)),
        );
  const estimatedAiWordRatio =
    attributedWords === 0n
      ? null
      : basisPointsToRatio(
          ratioToBasisPoints(weightedAiWordBp, attributedWords * 10000n),
        );

  let disclosureLabel: AiDisclosureLabel;
  if (attributedChapters === 0) {
    disclosureLabel = "unattributed";
  } else if (aiVersionEvents === 0) {
    disclosureLabel = "human_only";
  } else if (manualVersionEvents === 0) {
    disclosureLabel = "ai_generated";
  } else {
    disclosureLabel = "ai_assisted";
  }

  return {
    bookTitle,
    methodology: AI_PROVENANCE_METHODOLOGY,
    disclaimer: AI_PROVENANCE_DISCLAIMER,
    disclosureLabel,
    summary: {
      totalChapters: chapters.length,
      attributedChapters,
      humanOnlyChapters,
      aiAssistedChapters,
      aiGeneratedChapters,
      unknownChapters,
      aiVersionEvents,
      manualVersionEvents,
      neutralVersionEvents,
      estimatedAiRatio,
      estimatedAiWordRatio,
    },
    chapters,
  };
}

/** 构造导出隐式/显式合规元数据载荷（R84 批二导出消费）。 */
export function buildAiDisclosureMetadata(
  report: AiProvenanceReport,
  contentProducer: string,
  produceId: string,
): AiDisclosureMetadata {
  return {
    label: report.disclosureLabel,
    contentProducer: contentProducer.trim(),
    produceId: produceId.trim(),
    estimatedAiRatio: report.summary.estimatedAiRatio,
    estimatedAiWordRatio: report.summary.estimatedAiWordRatio,
    chapterCount: report.summary.totalChapters,
    methodology: report.methodology,
  };
}

function escapeXmlFive(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&apos;");
}

function formatRatioScalar(value: number | null): string {
  if (value === null) return "null";
  if (value === 0) return "0";
  if (value === 1) return "1";
  return String(value);
}

function formatJsonStringScalar(value: string): string {
  return JSON.stringify(value.replaceAll("\r", "").replaceAll("\n", " "));
}

/**
 * R84 批二（1749 号）：Markdown 头部 YAML frontmatter（写入与读回双端同构）。
 * 字符串值用 JSON 双引号安全转义（YAML 1.2 为 JSON 超集），防冒号/换行注入。
 */
export function formatAiDisclosureMarkdownFrontmatter(
  meta: AiDisclosureMetadata,
): string {
  return [
    "---",
    `ai_disclosure_label: ${meta.label}`,
    `ai_content_producer: ${formatJsonStringScalar(meta.contentProducer)}`,
    `ai_produce_id: ${formatJsonStringScalar(meta.produceId)}`,
    `ai_estimated_ratio: ${formatRatioScalar(meta.estimatedAiRatio)}`,
    `ai_estimated_word_ratio: ${formatRatioScalar(meta.estimatedAiWordRatio)}`,
    `ai_chapter_count: ${meta.chapterCount}`,
    `ai_methodology: ${meta.methodology}`,
    "---",
    "",
    "",
  ].join("\n");
}

function parseOptionalRatioScalar(raw: string): number | null | undefined {
  const trimmed = raw.trim();
  if (trimmed === "null") return null;
  const num = Number(trimmed);
  if (!Number.isFinite(num) || num < 0 || num > 1) return undefined;
  return num;
}

function parseYamlStringScalar(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.startsWith('"') && trimmed.endsWith('"')) {
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (typeof parsed === "string") return parsed;
    } catch {
      // fall through
    }
  }
  return trimmed;
}

/** 读回 Markdown 头部 AI 合规 frontmatter；缺失或不完整返回 null。 */
export function parseAiDisclosureMarkdownFrontmatter(
  markdown: string,
): AiDisclosureMetadata | null {
  const normalized = markdown.replaceAll("\r\n", "\n");
  if (!normalized.startsWith("---\n")) return null;
  const closeIdx = normalized.indexOf("\n---\n", 4);
  if (closeIdx === -1) return null;
  const block = normalized.slice(4, closeIdx);
  const fields = new Map<string, string>();
  for (const line of block.split("\n")) {
    const colon = line.indexOf(":");
    if (colon === -1) continue;
    fields.set(line.slice(0, colon).trim(), line.slice(colon + 1).trim());
  }
  const label = fields.get("ai_disclosure_label");
  if (
    label !== "human_only" &&
    label !== "ai_assisted" &&
    label !== "ai_generated" &&
    label !== "unattributed"
  ) {
    return null;
  }
  const producer = fields.get("ai_content_producer");
  const produceId = fields.get("ai_produce_id");
  const ratioRaw = fields.get("ai_estimated_ratio");
  const wordRatioRaw = fields.get("ai_estimated_word_ratio");
  const countRaw = fields.get("ai_chapter_count");
  const methodology = fields.get("ai_methodology");
  if (
    producer === undefined ||
    produceId === undefined ||
    ratioRaw === undefined ||
    wordRatioRaw === undefined ||
    countRaw === undefined ||
    methodology !== AI_PROVENANCE_METHODOLOGY
  ) {
    return null;
  }
  const estimatedAiRatio = parseOptionalRatioScalar(ratioRaw);
  const estimatedAiWordRatio = parseOptionalRatioScalar(wordRatioRaw);
  const chapterCount = Number(countRaw);
  if (
    estimatedAiRatio === undefined ||
    estimatedAiWordRatio === undefined ||
    !Number.isInteger(chapterCount) ||
    chapterCount < 0
  ) {
    return null;
  }
  return {
    label,
    contentProducer: parseYamlStringScalar(producer),
    produceId: parseYamlStringScalar(produceId),
    estimatedAiRatio,
    estimatedAiWordRatio,
    chapterCount,
    methodology,
  };
}

/**
 * R84 批二（1749 号）：EPUB 3 OPF `<metadata>` 内嵌隐式标识片段
 * （`property="inkos:ai-*"` 命名空间，与 Rust `format_ai_disclosure_epub_meta_xml` 逐字节同文）。
 */
export function formatAiDisclosureEpubMetaXml(meta: AiDisclosureMetadata): string {
  const entries: ReadonlyArray<readonly [string, string]> = [
    ["inkos:ai-disclosure-label", meta.label],
    ["inkos:ai-content-producer", meta.contentProducer],
    ["inkos:ai-produce-id", meta.produceId],
    ["inkos:ai-estimated-ratio", formatRatioScalar(meta.estimatedAiRatio)],
    ["inkos:ai-estimated-word-ratio", formatRatioScalar(meta.estimatedAiWordRatio)],
    ["inkos:ai-chapter-count", String(meta.chapterCount)],
    ["inkos:ai-methodology", meta.methodology],
  ];
  return (
    entries
      .map(
        ([prop, value]) =>
          `    <meta property="${prop}">${escapeXmlFive(value)}</meta>`,
      )
      .join("\n") + "\n"
  );
}

const OOXML_CUSTOM_PROPS_FMTID = "{D5CDD505-2E9C-101B-9397-08002B2CF9AE}";

/**
 * R84 批二（1749 号）：DOCX OOXML 自定义属性部件 `docProps/custom.xml`
 * （ECMA-376 Part 2，与 Rust `format_ai_disclosure_docx_custom_xml` 逐字节同文）。
 */
export function formatAiDisclosureDocxCustomXml(meta: AiDisclosureMetadata): string {
  const entries: ReadonlyArray<readonly [string, string]> = [
    ["inkos:aiDisclosureLabel", meta.label],
    ["inkos:aiContentProducer", meta.contentProducer],
    ["inkos:aiProduceId", meta.produceId],
    ["inkos:aiEstimatedRatio", formatRatioScalar(meta.estimatedAiRatio)],
    ["inkos:aiEstimatedWordRatio", formatRatioScalar(meta.estimatedAiWordRatio)],
    ["inkos:aiChapterCount", String(meta.chapterCount)],
    ["inkos:aiMethodology", meta.methodology],
  ];
  const body = entries
    .map(
      ([name, value], index) =>
        `<property fmtid="${OOXML_CUSTOM_PROPS_FMTID}" pid="${index + 2}" name="${name}"><vt:lpwstr>${escapeXmlFive(value)}</vt:lpwstr></property>`,
    )
    .join("");
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Properties xmlns="http://schemas.openxmlformats.org/officeDocument/2006/custom-properties" xmlns:vt="http://schemas.openxmlformats.org/officeDocument/2006/docPropsVTypes">${body}</Properties>`;
}

/**
 * R84 批二（1749 号）：TXT 伴随清单 & md-zip 独立清单 JSON（固定键序 + 2 空格缩进 + 尾换行，
 * 与 Rust `format_ai_disclosure_companion_json` 逐字节同文）。
 */
export function formatAiDisclosureCompanionJson(meta: AiDisclosureMetadata): string {
  return `${JSON.stringify(meta, null, 2)}\n`;
}
