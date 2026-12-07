/**
 * R103 批一（1799 号）：正文批注——锚定四级重定位纯函数与按章边车记录形态。
 *
 * 与 engine-rs/src/utils/annotations.rs 逐值同构，共享 golden
 * packages/studio/src/__tests__/golden/annotation-anchor-vectors.json
 * 双端 include_str 同读。
 *
 * - 存储：按章边车 story/runtime/chapter-NNNN.annotations.json（与上下文
 *   边车同目录族——章合并/重排事务的产物重编号按 chapter-NNNN.* 前缀整族
 *   跟走，批注边车零额外接线即随章移号；不进 chapters/——三种章名并存
 *   的教训 1678 号）。书级单文件不用：批注带引文，量会涨；冲突域应当与
 *   章保存基线同粒度。
 * - 锚定：引文锚（quote + prefix/suffix）为主、位置锚（UTF-16 start/end）
 *   为辅（W3C Web Annotation 数据模型的引文锚语义）。重定位四级判定序：
 *   精确命中 → 前后文窗口内位移命中 → 模糊命中 → 失锚。
 *   失锚不清除（批注仍可读可复制），由读取面把 status 标为 missing。
 * - 基线：basedOnHash 复用 R91 的 editorBaselineHash（FNV-1a 64 hex，
 *   保存基线 409 同族同源——同族才能直接比较，深化四 §4.2）。
 * - 偏移单位：全部 UTF-16 码元（textarea.selectionStart 契约同语义）。
 */

import { editorBaselineHash } from "../state/editor-draft.js";

export { editorBaselineHash };

/** 批注条目状态（存储态两值；「已失锚」是读取面按锚定位派生的呈现态）。 */
export type AnnotationStatus = "pending" | "resolved";

/** 锚定位四级判定结果。 */
export type AnchorStatus = "exact" | "shifted" | "fuzzy" | "missing";

/** 锚点：引文 + 前后文 + 创建时的位置（UTF-16，位置为辅）。 */
export interface AnnotationAnchor {
  readonly quote: string;
  readonly prefix: string;
  readonly suffix: string;
  readonly start: number;
  readonly end: number;
}

/** 批注回复（R103 批三/1803 号：批注内递增编号 r-NNNNNN；作者追加讨论）。 */
export interface AnnotationReply {
  readonly id: string;
  readonly content: string;
  readonly createdAt: string;
}

/** 单条批注（按章边车 items 的存储形态）。 */
export interface AnnotationItem {
  readonly id: string;
  readonly status: AnnotationStatus;
  readonly content: string;
  readonly anchor: AnnotationAnchor;
  /** 建批注时正文（编辑器所见）的基线指纹；不等于当前盘上正文指纹即为针对旧稿。 */
  readonly basedOnHash: string;
  readonly createdAt: string;
  readonly resolvedAt: string | null;
  /** 解决方式（manual=人工；adopted=批二统一修改候选块被采纳）。 */
  readonly resolution: { readonly mode: "manual" | "adopted" } | null;
  /** 回复列表（批三/1803；批一落盘文件无此键——解析层补默认空表）。 */
  readonly replies: ReadonlyArray<AnnotationReply>;
}

/** 按章边车文件形态。 */
export interface AnnotationFile {
  readonly version: 1;
  /** 每次成功写操作 +1（并发控制：写请求可带 expectedRevision，不符 409）。 */
  readonly revision: number;
  readonly chapter: number;
  readonly items: ReadonlyArray<AnnotationItem>;
}

/** 读取面锚定位结果（status + 重定位后的 UTF-16 区间；missing 回传原区间）。 */
export interface AnchorLocation {
  readonly status: AnchorStatus;
  readonly start: number;
  readonly end: number;
}

// ── 常量（共享向量 constants 同值锁死）─────────────────────────

/** 位移命中：prefix 取尾部的码元数。 */
export const ANCHOR_PREFIX_TAIL = 24;
/** 位移命中：suffix 取头部的码元数（与 PREFIX_TAIL 同值，分开命名便于向量逐项引用）。 */
export const ANCHOR_SUFFIX_HEAD = 24;
/** 模糊命中：quote 取头部的码元数。 */
export const ANCHOR_FUZZY_HEAD = 12;

/** 单章批注条数上限（POST 超限 400）。 */
export const MAX_ANNOTATIONS_PER_CHAPTER = 500;
/** 批注内容上限（码元；与竞品单条 2000 字同量级，深化四 §4.3）。 */
export const MAX_ANNOTATION_CONTENT = 2000;
/** 引文上限（码元）。 */
export const MAX_ANNOTATION_QUOTE = 5000;
/** 前后文上限（码元；前端划选时各截 200，服务端上限放宽到 500）。 */
export const MAX_ANNOTATION_CONTEXT = 500;

// ── 路径与编号 ──────────────────────────────────────────────

/** 边车文件名（与上下文边车同族前缀 chapter-NNNN.）。 */
export function annotationsFileName(chapterNumber: number): string {
  const padded = String(chapterNumber).padStart(4, "0");
  return "chapter-" + padded + ".annotations.json";
}

/** 相对 bookDir 的边车路径。 */
export function annotationsRelativePath(chapterNumber: number): string {
  const parts = ["story", "runtime", annotationsFileName(chapterNumber)];
  return parts.join("/");
}

/** 批注回收站边车文件名（R103 批三/1803；同族前缀 chapter-NNNN.，重编号整族跟走）。 */
export function annotationTrashFileName(chapterNumber: number): string {
  const padded = String(chapterNumber).padStart(4, "0");
  return "chapter-" + padded + ".annotation-trash.json";
}

/** 相对 bookDir 的批注回收站边车路径。 */
export function annotationTrashRelativePath(chapterNumber: number): string {
  const parts = ["story", "runtime", annotationTrashFileName(chapterNumber)];
  return parts.join("/");
}

/** 下一个批注编号：现有 a-NNNNNN 的最大数字 +1（空表/无合法编号则 a-000001）。 */
export function nextAnnotationId(items: ReadonlyArray<{ readonly id: string }>): string {
  let max = 0;
  for (const item of items) {
    const match = item.id.match(/^a-(\d{1,})$/u);
    if (!match) continue;
    const value = Number.parseInt(match[1]!, 10);
    if (Number.isSafeInteger(value) && value > max) max = value;
  }
  const padded = String(max + 1).padStart(6, "0");
  return "a-" + padded;
}

/** 下一个回复编号：该批注现有 r-NNNNNN 的最大数字 +1（批注内递增）。 */
export function nextReplyId(replies: ReadonlyArray<{ readonly id: string }>): string {
  let max = 0;
  for (const reply of replies) {
    const match = reply.id.match(/^r-(\d{1,})$/u);
    if (!match) continue;
    const value = Number.parseInt(match[1]!, 10);
    if (Number.isSafeInteger(value) && value > max) max = value;
  }
  const padded = String(max + 1).padStart(6, "0");
  return "r-" + padded;
}

// ── 逐码元公共前后缀（UTF-16 逐码元比较，双端同构）──────────

function commonPrefixLength(a: string, b: string): number {
  const limit = Math.min(a.length, b.length);
  let i = 0;
  while (i < limit && a.charCodeAt(i) === b.charCodeAt(i)) i += 1;
  return i;
}

function commonSuffixLength(a: string, b: string): number {
  const limit = Math.min(a.length, b.length);
  let i = 0;
  while (i < limit && a.charCodeAt(a.length - 1 - i) === b.charCodeAt(b.length - 1 - i)) i += 1;
  return i;
}

/** 子串全部命中位置（首个起逐个推进；空 needle 恒空集）。 */
function allIndexOf(haystack: string, needle: string): number[] {
  const hits: number[] = [];
  if (needle.length === 0 || needle.length > haystack.length) return hits;
  let from = 0;
  for (;;) {
    const hit = haystack.indexOf(needle, from);
    if (hit < 0) break;
    hits.push(hit);
    from = hit + 1;
  }
  return hits;
}

// ── 四级重定位（判定序：exact → shifted → fuzzy → missing）────

/**
 * 锚重定位：对当前正文判定批注锚的新区间。
 *
 * 1. exact：quote 在正文中出现——anchor.start 在正文范围内时取距它最近
 *    的命中（平手取更早者），越界时取首个命中。
 * 2. shifted（前后文窗口回退）：quote 不在正文中时，prefix 尾部 / suffix
 *    头部窗口定位「prefix 结束 → suffix 开始」的最小空隙窗口；窗口与
 *    quote 的公共前后缀之和达到引文长度（两端还在、中段被改/被插的位移
 *    形态）即命中，区间取整窗。
 * 3. fuzzy：前后文也失败时，quote 头部 FUZZY_HEAD 码元在正文中恰一次
 *    命中才命中（模糊是最后防线，宁缺勿错）。**allowFuzzy=false（批三
 *    /1803 模糊重定位可选）时跳过本级直接失锚**——严格呈现面用。
 * 4. missing：全部失败——回传原区间，呈现「已失锚」（批注不清除）。
 */
export function locateAnchor(
  content: string,
  anchor: AnnotationAnchor,
  options?: { readonly allowFuzzy?: boolean },
): AnchorLocation {
  const allowFuzzy = options?.allowFuzzy ?? true;
  const quote = anchor.quote;
  if (quote.length === 0 || quote.length > content.length) {
    return { status: "missing", start: anchor.start, end: anchor.end };
  }

  // 1. exact：start 在正文范围内取最近命中，越界取首个。
  const exactHits = allIndexOf(content, quote);
  if (exactHits.length > 0) {
    let hit = exactHits[0]!;
    if (anchor.start >= 0 && anchor.start <= content.length) {
      let best = Math.abs(hit - anchor.start);
      for (const candidate of exactHits) {
        const distance = Math.abs(candidate - anchor.start);
        if (distance < best) {
          best = distance;
          hit = candidate;
        }
      }
    }
    return { status: "exact", start: hit, end: hit + quote.length };
  }

  // 2. shifted：prefix 尾部 + suffix 头部的最小空隙窗口，公共前后缀覆盖引文。
  const prefixTail = anchor.prefix.slice(-ANCHOR_PREFIX_TAIL);
  const suffixHead = anchor.suffix.slice(0, ANCHOR_SUFFIX_HEAD);
  if (prefixTail.length > 0 && suffixHead.length > 0) {
    const prefixHits = allIndexOf(content, prefixTail);
    const suffixHits = allIndexOf(content, suffixHead);
    let bestPi = -1;
    let bestSi = -1;
    let bestGap = Number.POSITIVE_INFINITY;
    for (const pi of prefixHits) {
      const windowStart = pi + prefixTail.length;
      for (const si of suffixHits) {
        if (si < windowStart) continue;
        const gap = si - windowStart;
        if (gap < bestGap) {
          bestGap = gap;
          bestPi = pi;
          bestSi = si;
        }
      }
    }
    if (bestPi >= 0) {
      const windowStart = bestPi + prefixTail.length;
      const window = content.slice(windowStart, bestSi);
      // 位移命中两臂：①窗口首尾无缀合空隙（covered 覆盖整条引文，中段零
      // 改动）；②引文首尾各 ≥4 码元仍与窗口两端吻合（长引文中段被改写——
      // 中文 4 字已有足够特异性，且窗口本身由 prefix/suffix 夹出）。
      const headHit = commonPrefixLength(window, quote);
      const tailHit = commonSuffixLength(window, quote);
      if (headHit + tailHit >= quote.length || (headHit >= 4 && tailHit >= 4)) {
        return { status: "shifted", start: windowStart, end: bestSi };
      }
    }
  }

  // 3. fuzzy：引文头部恰一次命中（最后防线，宁缺勿错；严格面 allowFuzzy=false 跳过）。
  if (!allowFuzzy) {
    return { status: "missing", start: anchor.start, end: anchor.end };
  }
  const fuzzyHead = quote.slice(0, ANCHOR_FUZZY_HEAD);
  const fuzzyHits = allIndexOf(content, fuzzyHead);
  if (fuzzyHits.length === 1) {
    const start = fuzzyHits[0]!;
    const end = Math.min(start + quote.length, content.length);
    return { status: "fuzzy", start, end };
  }

  // 4. missing
  return { status: "missing", start: anchor.start, end: anchor.end };
}

/** 读取面视图条目：存储条目 + 锚定位派生 + 针对旧稿标记。 */
export interface AnnotationView extends AnnotationItem {
  readonly location: AnchorLocation;
  /** basedOnHash 不等于当前正文指纹（批注针对的稿与盘上不一致）。 */
  readonly stale: boolean;
}

/** 批注清单视图：逐条重定位 + stale 派生 + stale 计数（options 透传 locateAnchor——批三 strictAnchors 面）。 */
export function annotateView(
  content: string,
  file: AnnotationFile,
  options?: { readonly allowFuzzy?: boolean },
): { readonly items: ReadonlyArray<AnnotationView>; readonly staleCount: number } {
  const currentHash = editorBaselineHash(content);
  let staleCount = 0;
  const items = file.items.map((item) => {
    const stale = item.basedOnHash !== currentHash;
    if (stale) staleCount += 1;
    return { ...item, location: locateAnchor(content, item.anchor, options), stale };
  });
  return { items, staleCount };
}

// ── 宽松读（1799 审查轮 A：与 Rust serde 严格形态+兜底同语义）────

/**
 * 按章边车宽松读：JSON 解析失败或**任何必需键形态不符**时兜默认空表
 * （与 Rust `serde_json::from_str::<AnnotationFile>().unwrap_or_else(默认)`
 * 同语义——此前 TS 侧只兜解析异常，形态错误（items 非数组/条目缺 anchor）
 * 会把 TypeError 一路送进 GET 变 500，而 Rust 侧兜住=跨腿不对称）。
 * version/chapter 只查类型不查值（与 Rust u32 同宽，向前兼容）。
 */
export function parseAnnotationsFile(text: string, chapter: number): AnnotationFile {
  const fallback = (): AnnotationFile => ({ version: 1, revision: 0, chapter, items: [] });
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
  if (!Array.isArray(file.items)) return fallback();
  for (const raw of file.items) {
    if (!isWellFormedAnnotationItem(raw)) return fallback();
  }
  // 批三/1803：批一落盘文件无 replies 键——条目守卫通过后补默认空表（与
  // Rust serde(default) 同语义；对象是本次 JSON.parse 新产，原地补全安全）。
  for (const raw of file.items) {
    const item = raw as Record<string, unknown>;
    if (!Array.isArray(item.replies)) item.replies = [];
  }
  return parsed as AnnotationFile;
}

/** 条目形态守卫（与 Rust AnnotationItem serde 必需键同集；多余键容忍；
 * replies 键缺省容忍——补默认在 parseAnnotationsFile 统一做）。 */
function isWellFormedAnnotationItem(raw: unknown): boolean {
  if (typeof raw !== "object" || raw === null) return false;
  const item = raw as Record<string, unknown>;
  if (typeof item.id !== "string" || typeof item.content !== "string") return false;
  if (item.status !== "pending" && item.status !== "resolved") return false;
  if (typeof item.basedOnHash !== "string" || typeof item.createdAt !== "string") return false;
  if (item.resolvedAt !== null && typeof item.resolvedAt !== "string") return false;
  if (item.resolution !== null && !isWellFormedResolution(item.resolution)) return false;
  if (item.replies !== undefined && !isWellFormedReplies(item.replies)) return false;
  return isWellFormedAnchor(item.anchor);
}

/** 回复列表形态守卫（批三/1803；replies 键存在时必须全条目合格）。 */
function isWellFormedReplies(raw: unknown): boolean {
  if (!Array.isArray(raw)) return false;
  for (const reply of raw) {
    if (typeof reply !== "object" || reply === null || Array.isArray(reply)) return false;
    const entry = reply as Record<string, unknown>;
    if (typeof entry.id !== "string" || typeof entry.content !== "string") return false;
    if (typeof entry.createdAt !== "string") return false;
  }
  return true;
}

function isWellFormedResolution(raw: unknown): boolean {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return false;
  return typeof (raw as Record<string, unknown>).mode === "string";
}

function isWellFormedAnchor(raw: unknown): boolean {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return false;
  const anchor = raw as Record<string, unknown>;
  // start/end 与 Rust u32 同严格度：负数/浮点/非安全整数整文件兜默认
  // （1801 审查轮 E——此前只查 typeof number，负值锚过守卫后与 Rust
  // 「解析失败兜默认」行为分叉）。
  return (
    typeof anchor.quote === "string"
    && typeof anchor.prefix === "string"
    && typeof anchor.suffix === "string"
    && isU32Like(anchor.start)
    && isU32Like(anchor.end)
  );
}

/** u32 同宽整数守卫（批二候选块 findStart/findEnd 复用；批一锚数值同源）。 */
export function isU32Like(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 && value <= 0xffffffff;
}

// ── 写入校验（POST/PATCH 共用；错误消息双端同文）─────────────

/** 校验失败原因（message 双端同文；由向量/集成测试锁死）。 */
export function validateAnnotationInput(input: {
  readonly content: string;
  readonly quote: string;
  readonly prefix: string;
  readonly suffix: string;
}): string | null {
  if (input.content.length === 0) return "annotation content must not be empty";
  if (input.content.length > MAX_ANNOTATION_CONTENT) {
    const limit = String(MAX_ANNOTATION_CONTENT);
    return "annotation content exceeds " + limit + " code units";
  }
  if (input.quote.length === 0) return "annotation quote must not be empty";
  if (input.quote.length > MAX_ANNOTATION_QUOTE) {
    const limit = String(MAX_ANNOTATION_QUOTE);
    return "annotation quote exceeds " + limit + " code units";
  }
  if (input.prefix.length > MAX_ANNOTATION_CONTEXT) {
    const limit = String(MAX_ANNOTATION_CONTEXT);
    return "annotation prefix exceeds " + limit + " code units";
  }
  if (input.suffix.length > MAX_ANNOTATION_CONTEXT) {
    const limit = String(MAX_ANNOTATION_CONTEXT);
    return "annotation suffix exceeds " + limit + " code units";
  }
  return null;
}

/** 回复写入校验（批三/1803；错误消息双端同文；上限同批注内容 2000）。 */
export function validateAnnotationReplyInput(content: string): string | null {
  if (content.length === 0) return "annotation reply must not be empty";
  if (content.length > MAX_ANNOTATION_CONTENT) {
    const limit = String(MAX_ANNOTATION_CONTENT);
    return "annotation reply exceeds " + limit + " code units";
  }
  return null;
}

// ── 批注回收站（R103 批三/1803；R60 惯用形：删除迁入，恢复不覆盖）────

/** 回收站条目：完整批注 + 删除时刻。 */
export interface AnnotationTrashEntry {
  readonly item: AnnotationItem;
  readonly trashedAt: string;
}

/** 批注回收站边车文件形态。 */
export interface AnnotationTrashFile {
  readonly version: 1;
  readonly revision: number;
  readonly chapter: number;
  readonly items: ReadonlyArray<AnnotationTrashEntry>;
}

/**
 * 批注回收站边车宽松读：JSON 解析失败或任何必需键形态不符统一兜默认空表
 * （与 parseAnnotationsFile 同族语义；缺 replies 的条目补默认空表）。
 */
export function parseAnnotationTrashFile(text: string, chapter: number): AnnotationTrashFile {
  const fallback = (): AnnotationTrashFile => ({ version: 1, revision: 0, chapter, items: [] });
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
  if (!Array.isArray(file.items)) return fallback();
  for (const raw of file.items) {
    if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return fallback();
    const entry = raw as Record<string, unknown>;
    if (typeof entry.trashedAt !== "string") return fallback();
    if (!isWellFormedAnnotationItem(entry.item)) return fallback();
  }
  for (const raw of file.items) {
    const item = (raw as Record<string, unknown>).item as Record<string, unknown>;
    if (!Array.isArray(item.replies)) item.replies = [];
  }
  return parsed as AnnotationTrashFile;
}
