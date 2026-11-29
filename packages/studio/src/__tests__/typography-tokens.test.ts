import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

/**
 * R72/1715 批一：排版令牌消费面钉定——print.css 与 index.css 是 CSS 静态
 * 文件，不能运行时读 JSON：值钉定（每个令牌位逐字断言，令牌或样式表任一
 * 漂移即红，提示双向同步）。真源=core state/typography.ts，转输件=共享
 * golden typography-tokens.json（core/engine-rs freshness 各守其面）。
 */
describe("typography tokens 消费面钉定（print.css / index.css）", () => {
  const here = dirname(fileURLToPath(import.meta.url));
  const repoRoot = join(here, "..", "..", "..", "..");
  const file = JSON.parse(
    readFileSync(
      join(repoRoot, "packages", "core", "src", "__tests__", "golden", "typography-tokens.json"),
      "utf-8",
    ),
  ) as {
    tokens: {
      bodyFontSize: string;
      lineHeight: number;
      paragraphIndent: string;
      paragraphSpacing: string;
      uiFontStacks: { readonly serif: string; readonly sans: string; readonly mono: string };
    };
  };
  const tokens = file.tokens;
  const printCss = readFileSync(join(repoRoot, "packages", "studio", "src", "print.css"), "utf-8");
  const indexCss = readFileSync(join(repoRoot, "packages", "studio", "src", "index.css"), "utf-8");

  it("print.css 段版式令牌逐字在位（字号/行高/缩进/段距）", () => {
    expect(printCss).toContain(`text-indent: ${tokens.paragraphIndent};`);
    expect(printCss).toContain(`line-height: ${tokens.lineHeight} !important;`);
    expect(printCss).toContain(`font-size: ${tokens.bodyFontSize} !important;`);
    expect(printCss).toContain(`margin-bottom: ${tokens.paragraphSpacing} !important;`);
  });

  it("print.css 渐进增强属性与 Safari 版本注在位（W6 清单）", () => {
    expect(printCss).toContain("line-break: strict;");
    expect(printCss).toContain("text-autospace: normal;");
    // 版本注随属性同在（验收：每个排印属性注明 Safari 支持版本）。
    expect(printCss).toMatch(/line-break: strict[^]*?Safari 8/);
    expect(printCss).toMatch(/text-autospace[^]*?Safari 18\.4/);
    // 施工图负清单：两禁写属性保持不作为声明出现（注释里的禁写说明不带冒号）。
    expect(printCss).not.toContain("hanging-punctuation:");
    expect(printCss).not.toContain("text-spacing-trim:");
  });

  it("index.css UI 字体栈==令牌 uiFontStacks（含 CJK 回退）", () => {
    const extract = (name: string): string => {
      const match = indexCss.match(new RegExp(`--font-${name}: (.+?);`));
      expect(match, `--font-${name} 在位`).toBeTruthy();
      return match![1]!;
    };
    expect(extract("serif")).toBe(tokens.uiFontStacks.serif);
    expect(extract("sans")).toBe(tokens.uiFontStacks.sans);
    expect(extract("mono")).toBe(tokens.uiFontStacks.mono);
    // CJK 回退确实接入（④的缺口本体：拉丁栈缺中文字形）。
    expect(tokens.uiFontStacks.serif).toContain("'Songti SC'");
    expect(tokens.uiFontStacks.sans).toContain("'PingFang SC'");
  });
});
