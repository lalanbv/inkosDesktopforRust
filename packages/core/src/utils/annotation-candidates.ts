/**
 * R103 批二（1802 号）：批注统一修改——修改报告解析校验与候选留存形态。
 *
 * 与 engine-rs/src/utils/annotation_candidates.rs 逐值同构，共享 golden
 * packages/studio/src/__tests__/golden/annotation-candidates-vectors.json
 * 双端 include_str 同读。
 *
 * - 修改报告：LLM 对「正文 + 该章未决批注清单」产出的定点修改块列表。
 *   **回链规则**：每块必须引用本章一条未决批注的编号（annotationId），
 *   引用未知/非未决编号 = 整份报告失败不落盘（深化四 §4.3）。
 * - 块定位：findStart/findEnd（UTF-16 码元，含标题行的盘上正文坐标——与
 *   批一锚点同坐标系）必须逐字命中正文，否则整份报告失败。宁缺勿错：
 *   位置由模型给出、服务端逐字校验，校验不过全部拒绝。
 * - 候选留存：按章边车 story/runtime/chapter-NNNN.annotation-candidates.json
 *   （与批注边车同族前缀——章合并/重排产物重编号整族跟走；章替换事务的
 *   clear 保留名单同样补该后缀：候选是作者可见的评审状态，静默删除与
 *   1800 号「保存删光批注」同类）。basedOnHash 记生成时正文指纹
 *   （editorBaselineHash，与保存基线同族）；逐块采纳走服务端路由，
 *   盘上正文指纹 ≠ basedOnHash → 409 ANNOTATION_CANDIDATE_BASELINE_CONFLICT。
 * - 采纳语义：块被采纳 = 正文 find 区间替换为 replace（chapter-replace
 *   事务，versionSource=revision）+ 对应批注转已解决
 *   （resolution.mode="adopted"）+ 候选块标 adopted，三写同书锁内完成。
 */

import { editorBaselineHash } from "../state/editor-draft.js";
import { isU32Like } from "./annotations.js";

export { editorBaselineHash };

/** 一次统一修改处理的未决批注上限（超出 400 拒绝，不静默截断）。 */
export const MAX_ANNOTATIONS_PER_REVISE = 100;
/** 修改报告块 summary 上限（码元）。 */
export const MAX_CANDIDATE_SUMMARY = 200;
/** 修改报告块 find 上限（码元）。 */
export const MAX_CANDIDATE_FIND = 5000;
/** 修改报告块 replace 上限（码元）。 */
export const MAX_CANDIDATE_REPLACE = 5000;

/** 候选块状态（存储态三值：待采纳/已采纳/已忽略）。 */
export type AnnotationCandidateStatus = "pending" | "adopted" | "dismissed";

/** 候选块（按章边车 blocks 的存储形态；块身份 = 批注编号）。 */
export interface AnnotationCandidateBlock {
  readonly annotationId: string;
  readonly summary: string;
  readonly find: string;
  readonly replace: string;
  readonly findStart: number;
  readonly findEnd: number;
  readonly status: AnnotationCandidateStatus;
}

/** 按章候选边车文件形态。 */
export interface AnnotationCandidatesFile {
  readonly version: 1;
  /** 每次成功写操作 +1（生成覆盖/采纳/忽略）。 */
  readonly revision: number;
  readonly chapter: number;
  /** 生成时正文的基线指纹；采纳前盘上正文指纹必须与之相等（409 守卫）。 */
  readonly basedOnHash: string;
  readonly createdAt: string;
  readonly blocks: ReadonlyArray<AnnotationCandidateBlock>;
}

/** 校验通过的修改报告块（报告解析产物；find 已逐字核实）。 */
export interface ModificationReportBlock {
  readonly annotationId: string;
  readonly summary: string;
  readonly find: string;
  readonly replace: string;
  readonly findStart: number;
  readonly findEnd: number;
}

// ── 路径 ────────────────────────────────────────────────────

/** 候选边车文件名（与批注/上下文边车同族前缀 chapter-NNNN.）。 */
export function candidatesFileName(chapterNumber: number): string {
  const padded = String(chapterNumber).padStart(4, "0");
  return "chapter-" + padded + ".annotation-candidates.json";
}

/** 相对 bookDir 的候选边车路径。 */
export function candidatesRelativePath(chapterNumber: number): string {
  const parts = ["story", "runtime", candidatesFileName(chapterNumber)];
  return parts.join("/");
}

// ── 报告提取与解析（回链校验；错误消息双端同文）─────────────

/**
 * 宽松提取：优先取首段 ``` 围栏（语言标记可有可无，围栏可在前导说明文字
 * 之后），无围栏取原文。与 eval-judge/scene-beats 的提取惯用形同族；
 * Rust 侧扫描式实现逐语义同构（共享向量 fenced-with-prose 用例锁死）。
 */
export function stripReportFence(text: string): string {
  const trimmed = text.trim();
  const fenced = trimmed.match(/```(?:[a-zA-Z0-9]*)?\s*([\s\S]*?)\s*```/iu);
  return (fenced?.[1] ?? trimmed).trim();
}

/** 报告解析结果：ok=false 时 error 为双端同文的失败原因（整份拒绝）。 */
export type ParseModificationReportResult =
  | { readonly ok: true; readonly blocks: ReadonlyArray<ModificationReportBlock> }
  | { readonly ok: false; readonly error: string };

/**
 * 修改报告解析与校验：**回链规则**在此执行——任一块引用本章未决批注之外
 * 的编号、或 find 未逐字命中正文，整份报告失败（缺回链视为失败不落盘）。
 * 通过的块按 (findStart, annotationId) 升序输出（annotationId 为 ASCII，
 * 码点序与字节序同序——1684 跨腿排序口径）。
 */
export function parseModificationReport(
  raw: string,
  content: string,
  pending: ReadonlyArray<{ readonly id: string }>,
): ParseModificationReportResult {
  const text = stripReportFence(raw);
  let parsed: unknown;
  try {
    parsed = JSON.parse(text) as unknown;
  } catch {
    return { ok: false, error: "modification report is not valid JSON" };
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return { ok: false, error: "modification report is missing blocks array" };
  }
  const blocksValue = (parsed as Record<string, unknown>).blocks;
  if (!Array.isArray(blocksValue)) {
    return { ok: false, error: "modification report is missing blocks array" };
  }
  const pendingIds = new Set(pending.map((annotation) => annotation.id));
  const seen = new Set<string>();
  const blocks: ModificationReportBlock[] = [];
  for (const [index, rawBlock] of blocksValue.entries()) {
    if (typeof rawBlock !== "object" || rawBlock === null || Array.isArray(rawBlock)) {
      return { ok: false, error: `modification report block ${index} is malformed` };
    }
    const block = rawBlock as Record<string, unknown>;
    const annotationId = block.annotationId;
    const summary = block.summary;
    const find = block.find;
    const replace = block.replace;
    const findStart = block.findStart;
    const findEnd = block.findEnd;
    if (
      typeof annotationId !== "string"
      || typeof summary !== "string"
      || typeof find !== "string"
      || typeof replace !== "string"
      || !isU32Like(findStart)
      || !isU32Like(findEnd)
    ) {
      return { ok: false, error: `modification report block ${index} is malformed` };
    }
    if (!pendingIds.has(annotationId)) {
      return { ok: false, error: `modification report block references unknown annotation: ${annotationId}` };
    }
    if (seen.has(annotationId)) {
      return { ok: false, error: `modification report block ${annotationId} duplicates annotation` };
    }
    seen.add(annotationId);
    if (summary.length === 0) {
      return { ok: false, error: `modification report block ${annotationId} summary must not be empty` };
    }
    if (summary.length > MAX_CANDIDATE_SUMMARY) {
      const limit = String(MAX_CANDIDATE_SUMMARY);
      return { ok: false, error: `modification report block ${annotationId} summary exceeds ${limit} code units` };
    }
    if (find.length === 0) {
      return { ok: false, error: `modification report block ${annotationId} find must not be empty` };
    }
    if (find.length > MAX_CANDIDATE_FIND) {
      const limit = String(MAX_CANDIDATE_FIND);
      return { ok: false, error: `modification report block ${annotationId} find exceeds ${limit} code units` };
    }
    if (replace.length > MAX_CANDIDATE_REPLACE) {
      const limit = String(MAX_CANDIDATE_REPLACE);
      return { ok: false, error: `modification report block ${annotationId} replace exceeds ${limit} code units` };
    }
    if (find === replace) {
      return { ok: false, error: `modification report block ${annotationId} find is identical to replace` };
    }
    if (findStart >= findEnd || findEnd > content.length) {
      return { ok: false, error: `modification report block ${annotationId} range is invalid` };
    }
    if (content.slice(findStart, findEnd) !== find) {
      return { ok: false, error: `modification report block ${annotationId} find does not match chapter content at given range` };
    }
    blocks.push({ annotationId, summary, find, replace, findStart, findEnd });
  }
  blocks.sort((a, b) => (a.findStart - b.findStart) || (a.annotationId < b.annotationId ? -1 : a.annotationId > b.annotationId ? 1 : 0));
  return { ok: true, blocks };
}

/**
 * 候选块正文应用：find 区间替换为 replace（盲替换——采纳路由已在书锁内
 * 逐字核实 slice(findStart, findEnd) === find 之后才调用）。
 */
export function applyCandidateBlock(
  content: string,
  block: {
    readonly findStart: number;
    readonly findEnd: number;
    readonly replace: string;
  },
): string {
  return content.slice(0, block.findStart) + block.replace + content.slice(block.findEnd);
}

// ── 候选边车宽松读（与 parseAnnotationsFile 同语义）──────────

/**
 * 候选边车宽松读：JSON 解析失败或任何必需键形态不符统一兜默认空表
 * （与 Rust serde unwrap_or_else 同语义——损坏不硬拒）。version/chapter
 * 只查类型不查值（向前兼容）。
 */
export function parseCandidatesFile(text: string, chapter: number): AnnotationCandidatesFile {
  const fallback = (): AnnotationCandidatesFile => ({
    version: 1,
    revision: 0,
    chapter,
    basedOnHash: "",
    createdAt: "",
    blocks: [],
  });
  let parsed: unknown;
  try {
    parsed = JSON.parse(text) as unknown;
  } catch {
    return fallback();
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return fallback();
  const file = parsed as Record<string, unknown>;
  if (typeof file.version !== "number" || typeof file.revision !== "number") return fallback();
  if (typeof file.chapter !== "number") return fallback();
  if (typeof file.basedOnHash !== "string" || typeof file.createdAt !== "string") return fallback();
  if (!Array.isArray(file.blocks)) return fallback();
  for (const raw of file.blocks) {
    if (!isWellFormedCandidateBlock(raw)) return fallback();
  }
  return parsed as AnnotationCandidatesFile;
}

function isWellFormedCandidateBlock(raw: unknown): boolean {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return false;
  const block = raw as Record<string, unknown>;
  if (typeof block.annotationId !== "string") return false;
  if (typeof block.summary !== "string") return false;
  if (typeof block.find !== "string") return false;
  if (typeof block.replace !== "string") return false;
  if (!isU32Like(block.findStart) || !isU32Like(block.findEnd)) return false;
  return (
    block.status === "pending" || block.status === "adopted" || block.status === "dismissed"
  );
}
