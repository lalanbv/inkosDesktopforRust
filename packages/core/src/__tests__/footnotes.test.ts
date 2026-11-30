import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  collectFootnoteRefs,
  extractFootnoteDefs,
  buildFontFaceCss,
  FOOTNOTE_CSS,
  footnoteNumbering,
  parseFootnoteDefLine,
  renderFootnoteRefs,
  renderFootnotesSection,
} from "../state/footnotes.js";

/**
 * R96 批三（1743 号）：脚注解析与出稿渲染——共享 golden 双端同读
 * （Rust utils/footnotes.rs include_str! 同文件逐值断言）。
 */
describe("脚注 golden（R96 批三/1743 号）", () => {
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
    footnoteCssCanonical: string;
    fontFaceCssVectors: ReadonlyArray<{
      family: string;
      src: string;
      expected: string;
    }>;
  };

  it("向量逐值：剥定义/引用序/序号映射/渲染", () => {
    for (const vector of golden.vectors) {
      const extracted = extractFootnoteDefs(vector.input);
      expect(extracted.body, `body 漂移: ${vector.name}`).toBe(vector.body);
      expect(extracted.defs, `defs 漂移: ${vector.name}`).toEqual(vector.defs);

      const refOrder = collectFootnoteRefs(vector.body);
      expect([...refOrder], `refOrder 漂移: ${vector.name}`).toEqual([...vector.refOrder]);

      const numbering = footnoteNumbering(refOrder, extracted.defs);
      expect(
        Object.fromEntries(numbering),
        `numbering 漂移: ${vector.name}`,
      ).toEqual(vector.numbering);

      const rendered = renderFootnoteRefs(vector.body, numbering);
      expect(rendered, `renderedBody 漂移: ${vector.name}`).toBe(vector.renderedBody);

      const section = renderFootnotesSection(extracted.defs, numbering);
      expect(section, `section 漂移: ${vector.name}`).toBe(vector.section);
    }
  });

  it("FOOTNOTE_CSS==canonical（字节钉定）", () => {
    expect(FOOTNOTE_CSS).toBe(golden.footnoteCssCanonical);
  });

  it("buildFontFaceCss 字体钩子向量", () => {
    for (const vector of golden.fontFaceCssVectors) {
      expect(buildFontFaceCss(vector.family, vector.src)).toBe(vector.expected);
    }
    // 家族名引号剥离防 CSS 注入（闭合引号被移除后无法逃出字符串）
    const evil = buildFontFaceCss('Evil"; x', "f.woff2");
    expect(evil).toBe('@font-face{font-family:"Evil; x";src:url(f.woff2)}');
  });
});

describe("脚注辅助（TS 面）", () => {
  it("parseFootnoteDefLine 非定义行返回 null", () => {
    expect(parseFootnoteDefLine("普通正文")).toBeNull();
    expect(parseFootnoteDefLine("[^1]: 定义")).toEqual({ id: "1", content: "定义" });
    expect(parseFootnoteDefLine("[^1]:")).toEqual({ id: "1", content: "" });
  });
});
