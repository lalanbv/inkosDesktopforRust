import type { CSSProperties } from "react";
import { TYPOGRAPHY_TOKENS } from "@actalk/inkos-core/state/typography";

/**
 * R72 批二（1718 号）：阅读视图排版设置纯函数模块。
 *
 * 对标 Koodo 9 项验收表（字号、字体族、行高、段间距、背景/文字主题、页面宽度、
 * 亮度、首行缩进）。默认值直接派生自共享排版令牌真源 `TYPOGRAPHY_TOKENS`
 * （`@actalk/inkos-core/state/typography` 浏览器安全子路径），保证阅读视图与
 * 打印/EPUB 共享同一排版基准。持久化先落浏览器 localStorage，书级覆盖沿 v11 观察。
 */

export const READING_SETTINGS_STORAGE_KEY = "inkos:studio:reading-settings";

export type ReadingFontFamily = "serif" | "sans" | "mono";
export type ReadingTheme = "default" | "sepia" | "dark";

export interface ReadingSettings {
  /** 正文字号（px，14–28） */
  readonly fontSize: number;
  /** 正文字体族（映射 index.css --font-* 变量，serif/sans 均带 CJK 回退栈） */
  readonly fontFamily: ReadingFontFamily;
  /** 行高倍数（1.4–2.4） */
  readonly lineHeight: number;
  /** 段间距（em，0.4–2.0） */
  readonly paragraphSpacing: number;
  /** 是否首行缩进（开启时使用令牌 paragraphIndent=2em，关闭为 0） */
  readonly paragraphIndent: boolean;
  /** 阅读栏最大宽度（px，520–1040） */
  readonly pageWidth: number;
  /** 阅读纸面主题（default 跟随应用主题；sepia 护眼米黄；dark 深夜暗色） */
  readonly theme: ReadingTheme;
  /** 纸面亮度百分比（70–100；100 时不施加 filter 零合成层开销） */
  readonly brightness: number;
}

export const READING_FONT_SIZE_BOUNDS = { min: 14, max: 28, step: 1 } as const;
export const READING_LINE_HEIGHT_BOUNDS = { min: 1.4, max: 2.4, step: 0.1 } as const;
export const READING_PARAGRAPH_SPACING_BOUNDS = { min: 0.4, max: 2.0, step: 0.1 } as const;
export const READING_PAGE_WIDTH_BOUNDS = { min: 520, max: 1040, step: 40 } as const;
export const READING_BRIGHTNESS_BOUNDS = { min: 70, max: 100, step: 5 } as const;

export const READING_FONT_FAMILIES: readonly ReadingFontFamily[] = ["serif", "sans", "mono"];
export const READING_THEMES: readonly ReadingTheme[] = ["default", "sepia", "dark"];

/** 从令牌字符串（如 ".8em"）解析默认数值，解析失败回退 0.8。 */
function parseEmToken(raw: string, fallback: number): number {
  const match = raw.trim().match(/^([0-9]*\.?[0-9]+)em$/);
  if (!match) return fallback;
  const parsed = Number(match[1]);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

export const DEFAULT_READING_SETTINGS: ReadingSettings = {
  fontSize: TYPOGRAPHY_TOKENS.readingFontSize,
  fontFamily: "serif",
  lineHeight: TYPOGRAPHY_TOKENS.lineHeight,
  paragraphSpacing: parseEmToken(TYPOGRAPHY_TOKENS.paragraphSpacing, 0.8),
  paragraphIndent: true,
  pageWidth: TYPOGRAPHY_TOKENS.readingPageWidth,
  theme: "default",
  brightness: 100,
};

/** 字体族到 CSS 变量的映射（消费 index.css 中的 CJK 回退字体栈）。 */
export const READING_FONT_FAMILY_VAR: Record<ReadingFontFamily, string> = {
  serif: "var(--font-serif)",
  sans: "var(--font-sans)",
  mono: "var(--font-mono)",
};

export interface ReadingThemePalette {
  readonly bg: string;
  readonly fg: string;
  readonly muted: string;
  readonly border: string;
}

/**
 * 三主题纸面色板：
 * - default：继承应用浅/深语义变量（不破坏既有纸面观感）
 * - sepia：低眩光暖米黄纸底 + 暖深褐墨字（对比度 > 9:1，WCAG AAA）
 * - dark：低蓝光深炭纸底 + 柔和灰白字（对比度 > 11:1，WCAG AAA）
 */
export const READING_THEME_PALETTES: Record<ReadingTheme, ReadingThemePalette> = {
  default: {
    bg: "var(--card)",
    fg: "var(--foreground)",
    muted: "var(--muted-foreground)",
    border: "var(--border)",
  },
  sepia: {
    bg: "#f6f0e2",
    fg: "#3b2f22",
    muted: "#766552",
    border: "#e2d6be",
  },
  dark: {
    bg: "#181a1f",
    fg: "#d8dce3",
    muted: "#959ca8",
    border: "#2c313a",
  },
};

function clampRounded(
  value: unknown,
  bounds: { readonly min: number; readonly max: number; readonly step: number },
  fallback: number,
  decimals: number,
): number {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    return fallback;
  }
  const clamped = Math.min(bounds.max, Math.max(bounds.min, value));
  if (decimals === 0) {
    return Math.round(clamped);
  }
  const factor = 10 ** decimals;
  return Math.round(clamped * factor) / factor;
}

/**
 * 容错归一化：任何缺失、类型错、越界、NaN/Infinity 或非法枚举都会安全钳制/回退，
 * 保证损坏的 localStorage 不会令阅读器崩溃或产生非法 CSS。
 */
export function normalizeReadingSettings(raw: unknown): ReadingSettings {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return { ...DEFAULT_READING_SETTINGS };
  }
  const input = raw as Record<string, unknown>;
  const fontFamily = READING_FONT_FAMILIES.includes(input.fontFamily as ReadingFontFamily)
    ? (input.fontFamily as ReadingFontFamily)
    : DEFAULT_READING_SETTINGS.fontFamily;
  const theme = READING_THEMES.includes(input.theme as ReadingTheme)
    ? (input.theme as ReadingTheme)
    : DEFAULT_READING_SETTINGS.theme;
  const paragraphIndent =
    typeof input.paragraphIndent === "boolean"
      ? input.paragraphIndent
      : DEFAULT_READING_SETTINGS.paragraphIndent;

  return {
    fontSize: clampRounded(input.fontSize, READING_FONT_SIZE_BOUNDS, DEFAULT_READING_SETTINGS.fontSize, 0),
    fontFamily,
    lineHeight: clampRounded(input.lineHeight, READING_LINE_HEIGHT_BOUNDS, DEFAULT_READING_SETTINGS.lineHeight, 1),
    paragraphSpacing: clampRounded(
      input.paragraphSpacing,
      READING_PARAGRAPH_SPACING_BOUNDS,
      DEFAULT_READING_SETTINGS.paragraphSpacing,
      1,
    ),
    paragraphIndent,
    pageWidth: clampRounded(input.pageWidth, READING_PAGE_WIDTH_BOUNDS, DEFAULT_READING_SETTINGS.pageWidth, 0),
    theme,
    brightness: clampRounded(input.brightness, READING_BRIGHTNESS_BOUNDS, DEFAULT_READING_SETTINGS.brightness, 0),
  };
}

export interface ReadingStorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

export function readStoredReadingSettings(
  storage: Pick<ReadingStorageLike, "getItem"> | null | undefined,
): ReadingSettings {
  const raw = storage?.getItem(READING_SETTINGS_STORAGE_KEY);
  if (!raw) return { ...DEFAULT_READING_SETTINGS };
  try {
    return normalizeReadingSettings(JSON.parse(raw));
  } catch {
    return { ...DEFAULT_READING_SETTINGS };
  }
}

export function writeStoredReadingSettings(
  storage: Pick<ReadingStorageLike, "setItem"> | null | undefined,
  settings: ReadingSettings,
): void {
  try {
    storage?.setItem(READING_SETTINGS_STORAGE_KEY, JSON.stringify(settings));
  } catch {
    // 隐私模式或配额满：静默降级为会话内生效，不阻断阅读。
  }
}

export type ReadingSurfaceStyle = CSSProperties & {
  readonly "--reader-font-size": string;
  readonly "--reader-font-family": string;
  readonly "--reader-line-height": string;
  readonly "--reader-para-spacing": string;
  readonly "--reader-para-indent": string;
  readonly "--reader-max-width": string;
  readonly "--reader-bg": string;
  readonly "--reader-fg": string;
  readonly "--reader-muted": string;
  readonly "--reader-border": string;
};

/**
 * 将阅读设置投影为纸面容器内联 CSS 变量与可选亮度滤镜。
 * - brightness === 100 时省略 filter 属性，避免创建多余 GPU 合成层。
 * - 首行缩进开启时直接消费令牌 `TYPOGRAPHY_TOKENS.paragraphIndent`（2em）。
 */
export function buildReadingSurfaceStyle(settings: ReadingSettings): ReadingSurfaceStyle {
  const palette = READING_THEME_PALETTES[settings.theme];
  const base: ReadingSurfaceStyle = {
    "--reader-font-size": `${settings.fontSize}px`,
    "--reader-font-family": READING_FONT_FAMILY_VAR[settings.fontFamily],
    "--reader-line-height": String(settings.lineHeight),
    "--reader-para-spacing": `${settings.paragraphSpacing}em`,
    "--reader-para-indent": settings.paragraphIndent ? TYPOGRAPHY_TOKENS.paragraphIndent : "0",
    "--reader-max-width": `${settings.pageWidth}px`,
    "--reader-bg": palette.bg,
    "--reader-fg": palette.fg,
    "--reader-muted": palette.muted,
    "--reader-border": palette.border,
  };
  if (settings.brightness < 100) {
    return { ...base, filter: `brightness(${settings.brightness}%)` };
  }
  return base;
}
