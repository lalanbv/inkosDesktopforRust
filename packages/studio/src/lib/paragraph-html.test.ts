import { describe, expect, it } from "vitest";
import {
  chapterToOutdraftHtml,
  paragraphsToHtml,
} from "./paragraph-html";
import { FOOTNOTE_CSS } from "@actalk/inkos-core/state/footnotes";

/**
 * R96 批一（1740 号）：出稿正文段化纯函数——空行分段/连续行合并/
 * HTML 转义（注入防线）。
 */
describe("paragraphsToHtml（R96 批一/1740 号）", () => {
  it("空行分段为 <p> 序列", () => {
    expect(paragraphsToHtml("第一段。\n\n第二段。")).toBe(
      "<p>第一段。</p><p>第二段。</p>",
    );
  });

  it("连续非空行合并为一段（<br> 保留诗行形态）", () => {
    expect(paragraphsToHtml("诗行一。\n诗行二。")).toBe(
      "<p>诗行一。<br>诗行二。</p>",
    );
  });

  it("HTML 特殊字符转义（注入防线）", () => {
    expect(paragraphsToHtml("<script>alert(1)</script>")).toBe(
      "<p>&lt;script&gt;alert(1)&lt;/script&gt;</p>",
    );
  });

  it("空文本/纯空行 → 空 HTML", () => {
    expect(paragraphsToHtml("")).toBe("");
    expect(paragraphsToHtml("\n\n  \n\n")).toBe("");
  });

  it("首尾空白段被裁剪", () => {
    expect(paragraphsToHtml("  段首有空白。  \n\n\t第二段。\t")).toBe(
      "<p>段首有空白。</p><p>第二段。</p>",
    );
  });

  it("转义次序：& 最先（不双重转义实体）", () => {
    expect(paragraphsToHtml("a &amp; b")).toBe("<p>a &amp;amp; b</p>");
  });

  it("chapterToOutdraftHtml：脚注引用上标+文末区块+FOOTNOTE_CSS 在位（R96 批三/1743）", () => {
    const input = "正文一[^1]。\n\n[^1]: 首条脚注";
    const html = chapterToOutdraftHtml(input);
    expect(html).toContain('<sup class="fnref"><a href="#fn-1">1</a></sup>');
    expect(html).toContain(
      '<section class="footnotes"><hr /><ol><li id="fn-1">1. 首条脚注</li></ol></section>',
    );
    expect(html).not.toContain("[^1]:");
    // FOOTNOTE_CSS 契约常量在位（面板注入消费）
    expect(FOOTNOTE_CSS).toContain("sup.fnref");
  });

  it("chapterToOutdraftHtml 支持多章前缀隔离（1744）", () => {
    const html = chapterToOutdraftHtml("正文[^1]。\n\n[^1]: 注", "ch-2-");
    expect(html).toContain('href="#fn-ch-2-1"');
    expect(html).toContain('id="fn-ch-2-1"');
  });
});
