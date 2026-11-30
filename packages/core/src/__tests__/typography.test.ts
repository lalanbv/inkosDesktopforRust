import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { EPUB_STYLE_CSS } from "../interaction/export-artifact.js";
import {
  buildEpubStyleCss,
  buildPageCss,
  EXPORT_DRAFT_TOKENS,
  PAGE_CSS,
  TYPOGRAPHY_TOKENS,
} from "../state/typography.js";

/**
 * R72/1715 批一：排版令牌单源 freshness——本段自证转输件
 * golden/typography-tokens.json 与 TS 真源（TYPOGRAPHY_TOKENS/buildEpubStyleCss）
 * 同源：令牌一改这里先红，提示重派生并同步 engine-rs；Rust 常量漂移在
 * engine-rs tests/golden_typography_tokens.rs 侧红（==canonical 字节）。
 * 消费面：两腿 EPUB 样式生成器（canonical 逐字节）、print.css/index.css
 * （studio typography-tokens.test.ts 值钉定）、阅读设置面板（批二）。
 */
describe("typography tokens 共享 golden freshness（engine-rs 同读）", () => {
  const here = dirname(fileURLToPath(import.meta.url));
  const file = JSON.parse(
    readFileSync(join(here, "golden", "typography-tokens.json"), "utf-8"),
  ) as {
    tokens: typeof TYPOGRAPHY_TOKENS;
    epubStyleCssCanonical: string;
    exportDraftTokens: typeof EXPORT_DRAFT_TOKENS;
    pageCssCanonical: string;
  };

  it("转输件 tokens==TS 真源（令牌漂移即红）", () => {
    expect(file.tokens).toEqual(TYPOGRAPHY_TOKENS);
    expect(file.tokens.readingFontSize).toBe(18);
    expect(file.tokens.readingPageWidth).toBe(720);
  });

  it("canonical==生成器输出==EPUB_STYLE_CSS（字节钉定）", () => {
    expect(file.epubStyleCssCanonical).toBe(EPUB_STYLE_CSS);
    expect(buildEpubStyleCss(TYPOGRAPHY_TOKENS)).toBe(EPUB_STYLE_CSS);
  });

  it("出稿令牌 freshness==TS 真源（R96 批一/1740）", () => {
    expect(file.exportDraftTokens).toEqual(EXPORT_DRAFT_TOKENS);
  });

  it("出稿 pageCss canonical==生成器输出==PAGE_CSS（字节钉定）", () => {
    expect(file.pageCssCanonical).toBe(PAGE_CSS);
    expect(buildPageCss(EXPORT_DRAFT_TOKENS)).toBe(PAGE_CSS);
    // 字节形态：@page 开本/边距、无引号 string(chapter-title)、命名页绑定、孤寡阈值（1744 修正）。
    expect(PAGE_CSS.startsWith("@page{size:A5;margin:18mm 15mm;")).toBe(true);
    expect(PAGE_CSS).toContain("@top-center{content:string(chapter-title)}");
    expect(PAGE_CSS).not.toContain('"string(');
    expect(PAGE_CSS).not.toContain("string(content(");
    expect(PAGE_CSS).toContain("@bottom-center{content:counter(page)}");
    expect(PAGE_CSS).toContain(
      ".chapter-start{page:chapter-start}@page chapter-start{@top-center{content:none}}",
    );
    expect(PAGE_CSS).toContain("p{widows:2;orphans:2}");
    expect(PAGE_CSS.endsWith("\n")).toBe(true);
  });

  it("buildPageCss 支持静态前后缀模板、特殊字符转义与关停章首隐藏（1744）", () => {
    const custom = buildPageCss({
      ...EXPORT_DRAFT_TOKENS,
      headerTemplate: '卷一 "甲" \\ {chapter} · 校稿',
      hideHeaderOnChapterStart: false,
    });
    expect(custom).toContain(
      '@top-center{content:"卷一 \\"甲\\" \\\\ " string(chapter-title) " · 校稿"}',
    );
    expect(custom).not.toContain("chapter-start");
    const emptyHeader = buildPageCss({
      ...EXPORT_DRAFT_TOKENS,
      headerTemplate: "",
    });
    expect(emptyHeader).toContain('@top-center{content:""}');
  });

  it("EPUB 样式字节形态：尾随换行+CJK 栈/行高/缩进/三级标题在位", () => {
    expect(EPUB_STYLE_CSS.endsWith("\n")).toBe(true);
    expect(EPUB_STYLE_CSS).toContain('font-family:"Songti SC","Noto Serif CJK SC","SimSun",serif');
    expect(EPUB_STYLE_CSS).toContain("line-height:1.9");
    expect(EPUB_STYLE_CSS).toContain("text-indent:2em");
    for (const level of [1, 2, 3]) {
      expect(EPUB_STYLE_CSS).toContain(`h${level}{font-size:`);
    }
  });
});
