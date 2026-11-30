import { describe, expect, it } from "vitest";
import { paragraphsToHtml } from "./paragraph-html";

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
});
