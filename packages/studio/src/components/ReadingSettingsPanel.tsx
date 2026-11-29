import { useEffect } from "react";
import { RotateCcw, X } from "lucide-react";
import { usePreferencesStore } from "../store/preferences";
import {
  READING_FONT_FAMILIES,
  READING_FONT_SIZE_BOUNDS,
  READING_LINE_HEIGHT_BOUNDS,
  READING_PARAGRAPH_SPACING_BOUNDS,
  READING_PAGE_WIDTH_BOUNDS,
  READING_BRIGHTNESS_BOUNDS,
  READING_THEMES,
  type ReadingFontFamily,
  type ReadingTheme,
} from "../lib/reading-settings";
import type { TFunction } from "../hooks/use-i18n";

/**
 * R72 批二（1718 号）：阅读设置面板——Koodo 9 项验收表的 Studio 落地面
 * （字号/字体族/行高/段间距/首行缩进/页面宽度/主题/亮度，其中主题三档
 * 覆盖背景色与文字色）。即时生效并经 preferences store 写 localStorage；
 * 默认值派生自共享排版令牌（lib/reading-settings.ts）。
 *
 * 纸面（打印）由 print.css !important 压制阅读主题/亮度/字号泄漏——纸面
 * 版式恒为令牌 canonical 形态。
 */
export function ReadingSettingsPanel({ t, onClose }: { t: TFunction; onClose: () => void }) {
  const settings = usePreferencesStore((state) => state.readingSettings);
  const update = usePreferencesStore((state) => state.updateReadingSettings);
  const reset = usePreferencesStore((state) => state.resetReadingSettings);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [onClose]);

  const rangeRow = (
    label: string,
    testId: string,
    value: number,
    bounds: { readonly min: number; readonly max: number; readonly step: number },
    display: string,
    onInput: (next: number) => void,
  ) => (
    <div className="space-y-1.5">
      <div className="flex items-center justify-between">
        <span className="text-xs font-bold text-muted-foreground">{label}</span>
        <span data-testid={`${testId}-value`} className="text-xs font-bold text-foreground/80 tabular-nums">
          {display}
        </span>
      </div>
      <input
        type="range"
        data-testid={testId}
        min={bounds.min}
        max={bounds.max}
        step={bounds.step}
        value={value}
        onChange={(e) => onInput(Number(e.target.value))}
        className="w-full accent-primary cursor-pointer"
      />
    </div>
  );

  const segmentedRow = <K extends string>(
    label: string,
    options: readonly K[],
    current: K,
    labelOf: (option: K) => string,
    onSelect: (next: K) => void,
  ) => (
    <div className="space-y-1.5">
      <span className="text-xs font-bold text-muted-foreground">{label}</span>
      <div className="grid grid-cols-3 gap-1.5">
        {options.map((option) => (
          <button
            key={option}
            type="button"
            aria-pressed={option === current}
            data-testid={`reading-option-${option}`}
            onClick={() => onSelect(option)}
            className={`px-2 py-1.5 text-xs font-bold rounded-lg border transition-colors ${
              option === current
                ? "bg-primary/10 text-primary border-primary/40"
                : "bg-secondary/50 text-muted-foreground hover:text-foreground border-border/50"
            }`}
          >
            {labelOf(option)}
          </button>
        ))}
      </div>
    </div>
  );

  return (
    <div
      data-testid="reading-settings-panel"
      role="dialog"
      aria-label={t("reader.settings")}
      className="absolute right-0 top-full mt-2 z-50 w-80 p-4 rounded-2xl border border-border/60 bg-popover text-popover-foreground shadow-2xl space-y-4 print:hidden"
    >
      <div className="flex items-center justify-between">
        <span className="text-sm font-bold text-foreground">{t("reader.settings")}</span>
        <button
          type="button"
          onClick={onClose}
          aria-label={t("reader.settings.close")}
          data-testid="reading-settings-close"
          className="p-1 rounded-lg hover:bg-secondary text-muted-foreground transition-colors"
        >
          <X size={14} />
        </button>
      </div>

      {rangeRow(
        t("reader.settings.fontSize"),
        "reading-font-size",
        settings.fontSize,
        READING_FONT_SIZE_BOUNDS,
        `${settings.fontSize}px`,
        (fontSize) => update({ fontSize }),
      )}

      {segmentedRow<ReadingFontFamily>(
        t("reader.settings.fontFamily"),
        READING_FONT_FAMILIES,
        settings.fontFamily,
        (option) => t(`reader.settings.fontFamily.${option}` as const),
        (fontFamily) => update({ fontFamily }),
      )}

      {rangeRow(
        t("reader.settings.lineHeight"),
        "reading-line-height",
        settings.lineHeight,
        READING_LINE_HEIGHT_BOUNDS,
        settings.lineHeight.toFixed(1),
        (lineHeight) => update({ lineHeight }),
      )}

      {rangeRow(
        t("reader.settings.paragraphSpacing"),
        "reading-para-spacing",
        settings.paragraphSpacing,
        READING_PARAGRAPH_SPACING_BOUNDS,
        `${settings.paragraphSpacing.toFixed(1)}em`,
        (paragraphSpacing) => update({ paragraphSpacing }),
      )}

      {segmentedRow<ReadingTheme>(
        t("reader.settings.theme"),
        READING_THEMES,
        settings.theme,
        (option) => t(`reader.settings.theme.${option}` as const),
        (theme) => update({ theme }),
      )}

      {rangeRow(
        t("reader.settings.pageWidth"),
        "reading-page-width",
        settings.pageWidth,
        READING_PAGE_WIDTH_BOUNDS,
        `${settings.pageWidth}px`,
        (pageWidth) => update({ pageWidth }),
      )}

      {rangeRow(
        t("reader.settings.brightness"),
        "reading-brightness",
        settings.brightness,
        READING_BRIGHTNESS_BOUNDS,
        `${settings.brightness}%`,
        (brightness) => update({ brightness }),
      )}

      <div className="flex items-center justify-between pt-1 border-t border-border/40">
        <label className="flex items-center gap-2 text-xs font-bold text-muted-foreground cursor-pointer">
          <input
            type="checkbox"
            data-testid="reading-para-indent"
            checked={settings.paragraphIndent}
            onChange={(e) => update({ paragraphIndent: e.target.checked })}
            className="accent-primary"
          />
          {t("reader.settings.paragraphIndent")}
        </label>
        <button
          type="button"
          onClick={reset}
          data-testid="reading-reset"
          className="flex items-center gap-1.5 px-2.5 py-1.5 text-xs font-bold rounded-lg bg-secondary/60 text-muted-foreground hover:text-foreground transition-colors"
        >
          <RotateCcw size={12} />
          {t("reader.settings.reset")}
        </button>
      </div>
    </div>
  );
}
