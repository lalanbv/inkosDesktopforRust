/**
 * R96 批一（1740 号）：出稿正文段化——纯文本按空行分段 → `<p>` HTML
 * （Paged.js 切页输入面；markdown 全渲染批二接导出管线，本段化覆盖
 * 纯正文出稿语义）。行内 `**bold**`/`*italic*` 不展开（出稿批一范围=
 * 段落结构与分页；富文本面随批二评估）。
 *
 * R96 批三（1743 号）扩脚注：`chapterToOutdraftHtml`——剥 `[^id]:` 定义行
 * → 段化正文 → 行内 `[^id]` 引用替换为上标锚链接（按首次出现序号）→ 文末
 * `<section class="footnotes">` 区块（样式 FOOTNOTE_CSS 由面板注入）。
 */
import {
  collectFootnoteRefs,
  extractFootnoteDefs,
  footnoteNumbering,
  renderFootnoteRefs,
  renderFootnotesSection,
} from "@actalk/inkos-core/state/footnotes";

/** 文本节点转义（& < >）——任何用户数据拼进 HTML 字符串前都必须先过这里。 */
export function escapeHtmlText(text: string): string {
  return text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

/** 单段转 HTML（内部换行用 <br> 保留诗行/歌词形态）。 */
function paragraphToHtml(paragraph: string): string {
  const lines = paragraph
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  if (lines.length === 0) return "";
  const escaped = lines.map(escapeHtmlText).join("<br>");
  return `<p>${escaped}</p>`;
}

/** 纯文本 → 段落 HTML（空行分段；连续非空行合并为一段）。 */
export function paragraphsToHtml(text: string): string {
  const paragraphs = text
    .split(/\n\s*\n/)
    .map((paragraph) => paragraph.trim())
    .filter((paragraph) => paragraph.length > 0);
  return paragraphs.map(paragraphToHtml).join("");
}

/**
 * 章文本 → 出稿 HTML（含脚注；无脚注时区块为空串不出节点）。
 * `idPrefix` 用于整书多章去重（如 `"ch-2-"`，防多章 `fn-1` ID 碰撞）。
 */
export function chapterToOutdraftHtml(text: string, idPrefix = ""): string {
  const { body, defs } = extractFootnoteDefs(text);
  const numbering = footnoteNumbering(collectFootnoteRefs(body), defs);
  const paragraphs = body
    .split(/\n\s*\n/)
    .map((paragraph) => paragraph.trim())
    .filter((paragraph) => paragraph.length > 0)
    .map((paragraph) => renderFootnoteRefs(paragraphToHtml(paragraph), numbering, idPrefix))
    .join("");
  return paragraphs + renderFootnotesSection(defs, numbering, idPrefix);
}
