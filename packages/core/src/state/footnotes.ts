/**
 * R96 批三（1743 号）：脚注支持——纯文本脚注语法解析与出稿渲染，纯函数
 * 双端单源（Rust utils/footnotes.rs 镜像；共享 golden
 * footnote-vectors.json 双端同读字节钉）。
 *
 * 语法（作者面，最小集）：
 * - 行内引用：`[^id]`（id 为不含空格/方括号的串）
 * - 定义行：`[^id]: 脚注内容`（行首；通常集中章末）
 *
 * 出稿渲染：引用 → `<sup class="fnref"><a href="#fn-{id}">序号</a></sup>`；
 * 定义 → `<section class="footnotes"><ol>…</ol></section>`（Paged.js 分页
 * 页盒内正常流动）。序号=按引用首次出现顺序重排（阅读序），非 id 字典序。
 */

export interface FootnoteDef {
  readonly id: string;
  readonly content: string;
}

export interface FootnoteRenderResult {
  /** 去掉定义行后的正文（引用已替换为上标链接的形态由 renderFootnoteRefs 承接）。 */
  readonly body: string;
  /** 定义清单（按引用首次出现顺序；未被引用的定义仍按 id 出现在文末）。 */
  readonly defs: ReadonlyArray<FootnoteDef>;
}

const REF_PATTERN = /\[\^([^\]\s]+)\]/g;
const DEF_PATTERN = /^\[\^([^\]\s]+)\]:\s*(.*)$/;

/** 是否脚注定义行（`[^id]: 内容`）。 */
export function isFootnoteDefLine(line: string): boolean {
  return DEF_PATTERN.test(line);
}

/** 解析定义行 → (id, content)；非定义行返回 null。 */
export function parseFootnoteDefLine(line: string): FootnoteDef | null {
  const match = line.match(DEF_PATTERN);
  if (!match) return null;
  return { id: match[1], content: match[2].trim() };
}

/**
 * 从纯文本抽出脚注定义（行级），返回剥定义后的正文与定义清单。
 * 定义行通常集中章末；剥离后正文不再含 `[^id]:` 行。
 */
export function extractFootnoteDefs(text: string): FootnoteRenderResult {
  const defs: FootnoteDef[] = [];
  const bodyLines: string[] = [];
  for (const line of text.split("\n")) {
    const def = parseFootnoteDefLine(line);
    if (def) {
      defs.push(def);
    } else {
      bodyLines.push(line);
    }
  }
  return { body: bodyLines.join("\n").trimEnd(), defs };
}

/** 正文里的行内引用 id 按首次出现顺序（去重）。 */
export function collectFootnoteRefs(text: string): ReadonlyArray<string> {
  const seen: string[] = [];
  for (const match of text.matchAll(REF_PATTERN)) {
    const id = match[1];
    if (!seen.includes(id)) seen.push(id);
  }
  return seen;
}

/**
 * 出稿序号映射：引用首次出现顺序为主序（序号 1..n）；未被引用的定义
 * 按定义顺序追加殿后。返回 id → 序号（1 起）。
 */
export function footnoteNumbering(
  refOrder: ReadonlyArray<string>,
  defs: ReadonlyArray<FootnoteDef>,
): ReadonlyMap<string, number> {
  const numbering = new Map<string, number>();
  let next = 1;
  for (const id of refOrder) {
    if (!numbering.has(id)) numbering.set(id, next++);
  }
  for (const def of defs) {
    if (!numbering.has(def.id)) numbering.set(def.id, next++);
  }
  return numbering;
}

/**
 * 行内引用 → 上标链接（`<sup class="fnref"><a href="#fn-{id}">{n}</a></sup>`）。
 * 内容已由调用方转义的形态：本函数在**转义后**的文本上替换 `[^id]` 字面量。
 */
export function renderFootnoteRefs(
  escapedText: string,
  numbering: ReadonlyMap<string, number>,
): string {
  return escapedText.replace(REF_PATTERN, (_whole, id: string) => {
    const n = numbering.get(id);
    if (n === undefined) return `[^${id}]`;
    return `<sup class="fnref"><a href="#fn-${id}">${n}</a></sup>`;
  });
}

function escapeHtmlText(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
}

/** 脚注区块 HTML（文末；`id="fn-{id}"` 供引用锚跳转；定义正文转义防注入）。 */
export function renderFootnotesSection(
  defs: ReadonlyArray<FootnoteDef>,
  numbering: ReadonlyMap<string, number>,
): string {
  if (defs.length === 0) return "";
  const items = defs
    .map((def) => {
      const n = numbering.get(def.id) ?? 0;
      return `<li id="fn-${def.id}">${n}. ${escapeHtmlText(def.content)}</li>`;
    })
    .join("");
  return `<section class="footnotes"><hr /><ol>${items}</ol></section>`;
}

/** 脚注样式（字号缩小+引用上标+定义区顶分隔线）。 */
export const FOOTNOTE_CSS =
  'sup.fnref{font-size:.75em}sup.fnref a{text-decoration:none;color:inherit}section.footnotes{font-size:.85em;margin-top:1.5em}section.footnotes hr{border:none;border-top:1px solid #999;margin:0 0 .5em}section.footnotes ol{margin:0;padding-left:1.5em}\n';

/**
 * 字体内嵌钩子（R96 批三：Noto CJK 候选）：生成 `@font-face` CSS 规则，
 * 供出稿预览注入用户本地/打包字体源；本仓不打包 ~20MB 字体二进制进 git，
 * 消费面按配置路径注入。
 */
export function buildFontFaceCss(family: string, srcUrl: string): string {
  const safeFamily = family.replaceAll('"', "");
  const safeSrc = srcUrl.replaceAll(")", "");
  return `@font-face{font-family:"${safeFamily}";src:url(${safeSrc})}`;
}
