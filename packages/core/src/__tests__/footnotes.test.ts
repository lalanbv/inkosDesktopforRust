import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  buildFontFaceCss,
  collectFootnoteRefs,
  extractFootnoteDefs,
  FOOTNOTE_CSS,
  footnoteNumbering,
  isValidFootnoteId,
  parseFootnoteDefLine,
  renderFootnoteRefs,
  renderFootnotesSection,
  validateOutdraftHtml,
} from "../state/footnotes.js";

/**
 * R96 批三（1743 号）+ 1744 号加固：脚注解析/渲染/前缀/字体注入防线/结构校验
 * ——共享 golden 双端同读（Rust utils/footnotes.rs include_str! 同文件逐值断言）。
 */
describe("脚注 golden（R96 批三/1743 + 1744 加固）", () => {
  const here = dirname(fileURLToPath(import.meta.url));
  const golden = JSON.parse(
    readFileSync(join(here, "golden", "footnote-vectors.json"), "utf-8"),
  ) as {
    vectors: ReadonlyArray<{
      name: string;
      input: string;
      body: string;
      defs: ReadonlyArray<{ id: string; content: string }>;
      refOrder: ReadonlyArray<string>;
      numbering: Record<string, number>;
      renderedBody: string;
      section: string;
    }>;
    prefixedVectors: ReadonlyArray<{
      name: string;
      prefix: string;
      input: string;
      renderedBody: string;
      section: string;
    }>;
    footnoteCssCanonical: string;
    fontFaceCssVectors: ReadonlyArray<{
      family: string;
      src: string;
      expected: string;
    }>;
    validateVectors: ReadonlyArray<{
      name: string;
      html: string;
      problems: ReadonlyArray<string>;
    }>;
  };

  it("向量逐值：剥定义/引用序/序号映射/渲染（含未知引用字面与 XSS 防线）", () => {
    for (const vector of golden.vectors) {
      const extracted = extractFootnoteDefs(vector.input);
      expect(extracted.body, `body 漂移: ${vector.name}`).toBe(vector.body);
      expect(extracted.defs, `defs 漂移: ${vector.name}`).toEqual(vector.defs);

      const refOrder = collectFootnoteRefs(extracted.body);
      expect([...refOrder], `refOrder 漂移: ${vector.name}`).toEqual([...vector.refOrder]);

      const numbering = footnoteNumbering(refOrder, extracted.defs);
      expect(
        Object.fromEntries(numbering),
        `numbering 漂移: ${vector.name}`,
      ).toEqual(vector.numbering);

      const rendered = renderFootnoteRefs(extracted.body, numbering);
      expect(rendered, `renderedBody 漂移: ${vector.name}`).toBe(vector.renderedBody);

      const section = renderFootnotesSection(extracted.defs, numbering);
      expect(section, `section 漂移: ${vector.name}`).toBe(vector.section);
    }
  });

  it("多章前缀隔离向量（1744：防整书多章 fn-1 ID 碰撞）", () => {
    for (const vector of golden.prefixedVectors) {
      const extracted = extractFootnoteDefs(vector.input);
      const refOrder = collectFootnoteRefs(extracted.body);
      const numbering = footnoteNumbering(refOrder, extracted.defs);
      expect(
        renderFootnoteRefs(extracted.body, numbering, vector.prefix),
        `prefixed renderedBody: ${vector.name}`,
      ).toBe(vector.renderedBody);
      expect(
        renderFootnotesSection(extracted.defs, numbering, vector.prefix),
        `prefixed section: ${vector.name}`,
      ).toBe(vector.section);
    }
  });

  it("FOOTNOTE_CSS==canonical（字节钉定）", () => {
    expect(FOOTNOTE_CSS).toBe(golden.footnoteCssCanonical);
  });

  it("buildFontFaceCss 字体钩子向量（含反斜杠/花括号/分号/换行注入防线）", () => {
    for (const vector of golden.fontFaceCssVectors) {
      expect(buildFontFaceCss(vector.family, vector.src)).toBe(vector.expected);
    }
  });

  it("validateOutdraftHtml 共享 golden 向量（含重复 ID 与 data-testid 边界守卫）", () => {
    for (const vector of golden.validateVectors) {
      expect(
        validateOutdraftHtml(vector.html),
        `validate: ${vector.name}`,
      ).toEqual([...vector.problems]);
    }
  });
});

describe("脚注辅助（TS 面）", () => {
  it("parseFootnoteDefLine 非定义行/非法 id 返回 null", () => {
    expect(parseFootnoteDefLine("普通正文")).toBeNull();
    expect(parseFootnoteDefLine("[^1]: 定义")).toEqual({ id: "1", content: "定义" });
    expect(parseFootnoteDefLine("[^1]:")).toEqual({ id: "1", content: "" });
    expect(parseFootnoteDefLine('[^a"b]: 恶意')).toBeNull();
    expect(parseFootnoteDefLine("[^a\u3000b]: 全角空白")).toBeNull();
    expect(isValidFootnoteId("注一")).toBe(true);
    expect(isValidFootnoteId("a<b")).toBe(false);
  });
});
