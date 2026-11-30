/**
 * R96 批三（1743 号）+ 1744 号深度加固：脚注支持与出稿 HTML 结构校验——纯函数
 * 双端单源（Rust utils/footnotes.rs 逐值同构；共享 golden
 * footnote-vectors.json 双端同读字节钉）。
 *
 * 语法（作者面，最小集）：
 * - 行内引用：`[^id]`（合法 id：非空、不含空白/控制字符与 `[]<>"'&#`）
 * - 定义行：`[^id]: 脚注内容`（行首；重复 id 保首条定义防 HTML ID 碰撞）
 *
 * 出稿渲染：
 * - 序号：仅已定义的脚注参与编号，按引用首次出现顺序 1..k，未引用定义殿后；
 *   未定义引用保持字面 `[^id]`，绝不产出悬空锚点。
 * - 支持可选 `idPrefix`（整书模式传 `ch-${number}-` 防多章 `fn-1` 碰撞）。
 * - 文末区块按序号升序排列，内容与属性均转义防 XSS。
 */

export interface FootnoteDef {
  readonly id: string;
  readonly content: string;
}

export interface FootnoteRenderResult {
  /** 去掉定义行后的正文（引用已替换为上标链接的形态由 renderFootnoteRefs 承接）。 */
  readonly body: string;
  /** 定义清单（重复 id 去重保首条）。 */
  readonly defs: ReadonlyArray<FootnoteDef>;
}

function isControlChar(code: number): boolean {
  return code <= 0x1f || (code >= 0x7f && code <= 0x9f);
}

/** 合法脚注 ID：非空、不含空白/控制字符与 HTML/锚点保留字符 `[]<>"'&#`。 */
export function isValidFootnoteId(id: string): boolean {
  if (id.length === 0) return false;
  for (const ch of id) {
    const code = ch.charCodeAt(0);
    if (
      isControlChar(code) ||
      /\s/.test(ch) ||
      ch === "[" ||
      ch === "]" ||
      ch === "<" ||
      ch === ">" ||
      ch === '"' ||
      ch === "'" ||
      ch === "&" ||
      ch === "#"
    ) {
      return false;
    }
  }
  return true;
}

/** 解析定义行 → (id, content)；非定义行或非法 id 返回 null。 */
export function parseFootnoteDefLine(line: string): FootnoteDef | null {
  const clean = line.endsWith("\r") ? line.slice(0, -1) : line;
  if (!clean.startsWith("[^")) return null;
  const close = clean.indexOf("]:", 2);
  if (close === -1) return null;
  const id = clean.slice(2, close);
  if (!isValidFootnoteId(id)) return null;
  const content = clean.slice(close + 2).trim();
  return { id, content };
}

/** 是否脚注定义行（`[^id]: 内容`）。 */
export function isFootnoteDefLine(line: string): boolean {
  return parseFootnoteDefLine(line) !== null;
}

/**
 * 从纯文本抽出脚注定义（行级），返回剥定义后的正文与定义清单。
 * 兼容 CRLF；重复 id 保留首次定义（防重复 HTML id 碰撞）。
 */
export function extractFootnoteDefs(text: string): FootnoteRenderResult {
  const defs: FootnoteDef[] = [];
  const seenIds = new Set<string>();
  const bodyLines: string[] = [];
  for (const rawLine of text.split("\n")) {
    const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
    const def = parseFootnoteDefLine(line);
    if (def) {
      if (!seenIds.has(def.id)) {
        seenIds.add(def.id);
        defs.push(def);
      }
    } else {
      bodyLines.push(line);
    }
  }
  return { body: bodyLines.join("\n").trimEnd(), defs };
}

/** 扫描正文中紧邻 `[^` 起点的合法 `[^id]` 结束下标（`]` 的位置），不合法返回 -1。 */
function findFootnoteRefEnd(text: string, openIndex: number): number {
  const close = text.indexOf("]", openIndex + 2);
  if (close === -1) return -1;
  const candidate = text.slice(openIndex + 2, close);
  return isValidFootnoteId(candidate) ? close : -1;
}

/** 正文里的合法行内引用 id 按首次出现顺序（去重）。 */
export function collectFootnoteRefs(text: string): ReadonlyArray<string> {
  const seen: string[] = [];
  const seenSet = new Set<string>();
  let i = 0;
  while (i + 3 < text.length) {
    if (text[i] === "[" && text[i + 1] === "^") {
      const end = findFootnoteRefEnd(text, i);
      if (end !== -1) {
        const id = text.slice(i + 2, end);
        if (!seenSet.has(id)) {
          seenSet.add(id);
          seen.push(id);
        }
        i = end + 1;
        continue;
      }
    }
    i += 1;
  }
  return seen;
}

/**
 * 出稿序号映射：只为已定义（存在于 `defs`）的脚注分配序号——引用首次出现序 1..k，
 * 未被引用的定义按定义顺序追加殿后。未定义引用不进映射，渲染时保持字面不产悬空锚。
 */
export function footnoteNumbering(
  refOrder: ReadonlyArray<string>,
  defs: ReadonlyArray<FootnoteDef>,
): ReadonlyMap<string, number> {
  const definedIds = new Set(defs.map((def) => def.id));
  const numbering = new Map<string, number>();
  let next = 1;
  for (const id of refOrder) {
    if (definedIds.has(id) && !numbering.has(id)) {
      numbering.set(id, next++);
    }
  }
  for (const def of defs) {
    if (!numbering.has(def.id)) {
      numbering.set(def.id, next++);
    }
  }
  return numbering;
}

function escapeHtmlText(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

/**
 * 行内引用 → 上标链接（`<sup class="fnref"><a href="#fn-{prefix}{id}">{n}</a></sup>`）。
 * 在已转义文本上替换 `[^id]` 字面量；未定义或不在编号表中的引用保持字面。
 * `idPrefix` 用于整书多章去重（如 `"ch-2-"`）。
 */
export function renderFootnoteRefs(
  escapedText: string,
  numbering: ReadonlyMap<string, number>,
  idPrefix = "",
): string {
  const safePrefix = escapeHtmlText(idPrefix);
  let out = "";
  let cursor = 0;
  let i = 0;
  while (i + 3 < escapedText.length) {
    if (escapedText[i] === "[" && escapedText[i + 1] === "^") {
      const end = findFootnoteRefEnd(escapedText, i);
      if (end !== -1) {
        const id = escapedText.slice(i + 2, end);
        const n = numbering.get(id);
        if (n !== undefined) {
          out += escapedText.slice(cursor, i);
          out += `<sup class="fnref"><a href="#fn-${safePrefix}${escapeHtmlText(id)}">${n}</a></sup>`;
          cursor = end + 1;
          i = end + 1;
          continue;
        }
      }
    }
    i += 1;
  }
  out += escapedText.slice(cursor);
  return out;
}

/**
 * 脚注区块 HTML（文末；按序号升序排列、`id="fn-{prefix}{id}"` 供引用锚跳转；
 * 定义正文与属性转义防 XSS）。
 */
export function renderFootnotesSection(
  defs: ReadonlyArray<FootnoteDef>,
  numbering: ReadonlyMap<string, number>,
  idPrefix = "",
): string {
  if (defs.length === 0) return "";
  const safePrefix = escapeHtmlText(idPrefix);
  const ordered = [...defs].sort((a, b) => {
    const na = numbering.get(a.id) ?? Number.MAX_SAFE_INTEGER;
    const nb = numbering.get(b.id) ?? Number.MAX_SAFE_INTEGER;
    return na - nb;
  });
  const items = ordered
    .map((def) => {
      const n = numbering.get(def.id) ?? 0;
      return `<li id="fn-${safePrefix}${escapeHtmlText(def.id)}">${n}. ${escapeHtmlText(def.content)}</li>`;
    })
    .join("");
  return `<section class="footnotes"><hr /><ol>${items}</ol></section>`;
}

/** 脚注样式（字号缩小+引用上标+定义区顶分隔线+无默认序标防双编号）。 */
export const FOOTNOTE_CSS =
  'sup.fnref{font-size:.75em}sup.fnref a{text-decoration:none;color:inherit}section.footnotes{font-size:.85em;margin-top:1.5em}section.footnotes hr{border:none;border-top:1px solid #999;margin:0 0 .5em}section.footnotes ol{list-style:none;margin:0;padding-left:1.5em}\n';

/**
 * 字体内嵌钩子（R96 批三/1744 注入加固）：生成 `@font-face` CSS 规则，
 * 剥离一切可逃出 CSS 字符串/url/声明块的字符（`" \ \r \n ; { }` 与 src 的 `( ) ' 空白`）。
 */
export function buildFontFaceCss(family: string, srcUrl: string): string {
  const safeFamily = family.replace(/["\\\r\n;{}]/g, "");
  const safeSrc = srcUrl.replace(/[()'"\\\r\n;{}\s]/g, "");
  return `@font-face{font-family:"${safeFamily}";src:url(${safeSrc})}`;
}

function isAttrBoundary(html: string, idx: number): boolean {
  if (idx === 0) return false;
  const prev = html[idx - 1];
  return prev === " " || prev === "\t" || prev === "\n" || prev === "\r";
}

/**
 * 出稿 HTML 结构校验（R96 批三/1744 双端补全与重复 ID 校验）：
 * - 非空；
 * - 禁止重复 `id="..."`（防多章脚注/章锚碰撞）；
 * - 内部锚 `href="#..."` 必须有对应 `id="..."`（TOC 与脚注自洽）。
 * 返回问题列表（空 = 完整自洽；与 Rust `validate_outdraft_html` 逐项同文）。
 */
export function validateOutdraftHtml(html: string): string[] {
  const problems: string[] = [];
  if (html.trim().length === 0) {
    problems.push("outdraft HTML is empty");
    return problems;
  }
  const ids = new Map<string, number>();
  const duplicateReported = new Set<string>();
  let pos = 0;
  while (pos < html.length) {
    const idx = html.indexOf('id="', pos);
    if (idx === -1) break;
    if (!isAttrBoundary(html, idx)) {
      pos = idx + 4;
      continue;
    }
    const end = html.indexOf('"', idx + 4);
    if (end === -1) break;
    const id = html.slice(idx + 4, end);
    const count = (ids.get(id) ?? 0) + 1;
    ids.set(id, count);
    if (count === 2 && !duplicateReported.has(id)) {
      duplicateReported.add(id);
      problems.push(`duplicate id: ${id}`);
    }
    pos = end + 1;
  }
  pos = 0;
  while (pos < html.length) {
    const idx = html.indexOf('href="#', pos);
    if (idx === -1) break;
    if (!isAttrBoundary(html, idx)) {
      pos = idx + 7;
      continue;
    }
    const end = html.indexOf('"', idx + 7);
    if (end === -1) break;
    const target = html.slice(idx + 7, end);
    if (!ids.has(target)) {
      problems.push(`dangling anchor target: #${target}`);
    }
    pos = end + 1;
  }
  return problems;
}
