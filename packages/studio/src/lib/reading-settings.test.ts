import { describe, expect, it } from "vitest";
import { TYPOGRAPHY_TOKENS } from "@actalk/inkos-core/state/typography";
import {
  buildReadingSurfaceStyle,
  DEFAULT_READING_SETTINGS,
  normalizeReadingSettings,
  READING_SETTINGS_STORAGE_KEY,
  READING_THEME_PALETTES,
  readStoredReadingSettings,
  writeStoredReadingSettings,
} from "./reading-settings";

function makeMemoryStorage(initial: Record<string, string> = {}) {
  const map = new Map<string, string>(Object.entries(initial));
  return {
    getItem: (key: string) => map.get(key) ?? null,
    setItem: (key: string, value: string) => {
      map.set(key, value);
    },
    removeItem: (key: string) => {
      map.delete(key);
    },
  };
}

describe("reading-settings（R72 批二/1718 号）", () => {
  it("默认值直接派生自共享排版令牌 TYPOGRAPHY_TOKENS", () => {
    expect(DEFAULT_READING_SETTINGS.fontSize).toBe(TYPOGRAPHY_TOKENS.readingFontSize);
    expect(DEFAULT_READING_SETTINGS.pageWidth).toBe(TYPOGRAPHY_TOKENS.readingPageWidth);
    expect(DEFAULT_READING_SETTINGS.lineHeight).toBe(TYPOGRAPHY_TOKENS.lineHeight);
    expect(DEFAULT_READING_SETTINGS.paragraphSpacing).toBe(0.8);
    expect(DEFAULT_READING_SETTINGS.paragraphIndent).toBe(true);
    expect(DEFAULT_READING_SETTINGS.fontFamily).toBe("serif");
    expect(DEFAULT_READING_SETTINGS.theme).toBe("default");
    expect(DEFAULT_READING_SETTINGS.brightness).toBe(100);
  });

  it("normalizeReadingSettings 对越界/非有限数/非法枚举安全钳制与回退", () => {
    expect(normalizeReadingSettings(null)).toEqual(DEFAULT_READING_SETTINGS);
    expect(normalizeReadingSettings("broken")).toEqual(DEFAULT_READING_SETTINGS);
    expect(normalizeReadingSettings([])).toEqual(DEFAULT_READING_SETTINGS);

    expect(
      normalizeReadingSettings({
        fontSize: 999,
        fontFamily: "comic-sans",
        lineHeight: 0.5,
        paragraphSpacing: Number.NaN,
        paragraphIndent: "yes",
        pageWidth: 100,
        theme: "neon",
        brightness: 10,
      }),
    ).toEqual({
      fontSize: 28,
      fontFamily: "serif",
      lineHeight: 1.4,
      paragraphSpacing: 0.8,
      paragraphIndent: true,
      pageWidth: 520,
      theme: "default",
      brightness: 70,
    });

    expect(
      normalizeReadingSettings({
        fontSize: 16.4,
        fontFamily: "sans",
        lineHeight: 2.16,
        paragraphSpacing: 1.24,
        paragraphIndent: false,
        pageWidth: 880,
        theme: "sepia",
        brightness: 85,
      }),
    ).toEqual({
      fontSize: 16,
      fontFamily: "sans",
      lineHeight: 2.2,
      paragraphSpacing: 1.2,
      paragraphIndent: false,
      pageWidth: 880,
      theme: "sepia",
      brightness: 85,
    });
  });

  it("read/writeStoredReadingSettings 持久化往返 + 畸形 JSON/抛错容错", () => {
    expect(readStoredReadingSettings(null)).toEqual(DEFAULT_READING_SETTINGS);
    const broken = makeMemoryStorage({ [READING_SETTINGS_STORAGE_KEY]: "{not-json" });
    expect(readStoredReadingSettings(broken)).toEqual(DEFAULT_READING_SETTINGS);

    const storage = makeMemoryStorage();
    const custom = { ...DEFAULT_READING_SETTINGS, fontSize: 22, theme: "dark" as const, paragraphIndent: false };
    writeStoredReadingSettings(storage, custom);
    expect(readStoredReadingSettings(storage)).toEqual(custom);

    const throwing = {
      setItem: () => {
        throw new Error("QuotaExceededError");
      },
    };
    expect(() => writeStoredReadingSettings(throwing, custom)).not.toThrow();
  });

  it("buildReadingSurfaceStyle 正确投影三主题色板、缩进与亮度滤镜", () => {
    const def = buildReadingSurfaceStyle(DEFAULT_READING_SETTINGS);
    expect(def["--reader-font-size"]).toBe("18px");
    expect(def["--reader-font-family"]).toBe("var(--font-serif)");
    expect(def["--reader-line-height"]).toBe("1.9");
    expect(def["--reader-para-spacing"]).toBe("0.8em");
    expect(def["--reader-para-indent"]).toBe(TYPOGRAPHY_TOKENS.paragraphIndent);
    expect(def["--reader-max-width"]).toBe("720px");
    expect(def["--reader-bg"]).toBe(READING_THEME_PALETTES.default.bg);
    expect(def["--reader-fg"]).toBe(READING_THEME_PALETTES.default.fg);
    expect(def.filter).toBeUndefined();

    const sepia = buildReadingSurfaceStyle({
      ...DEFAULT_READING_SETTINGS,
      theme: "sepia",
      fontFamily: "sans",
      paragraphIndent: false,
      brightness: 85,
    });
    expect(sepia["--reader-bg"]).toBe(READING_THEME_PALETTES.sepia.bg);
    expect(sepia["--reader-fg"]).toBe(READING_THEME_PALETTES.sepia.fg);
    expect(sepia["--reader-font-family"]).toBe("var(--font-sans)");
    expect(sepia["--reader-para-indent"]).toBe("0");
    expect(sepia.filter).toBe("brightness(85%)");

    const dark = buildReadingSurfaceStyle({
      ...DEFAULT_READING_SETTINGS,
      theme: "dark",
      fontFamily: "mono",
    });
    expect(dark["--reader-bg"]).toBe(READING_THEME_PALETTES.dark.bg);
    expect(dark["--reader-fg"]).toBe(READING_THEME_PALETTES.dark.fg);
    expect(dark["--reader-font-family"]).toBe("var(--font-mono)");
    expect(dark.filter).toBeUndefined();
  });
});
