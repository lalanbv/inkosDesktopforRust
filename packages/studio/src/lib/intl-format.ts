/**
 * R73/1756 号：展示层本地化格式统一（v12 深化三 R73；纯 Studio 展示层，
 * 无回退腿、不产生引擎镜像——引擎层码点序不动〔1684 定线〕）。
 *
 * 四类格式化 + 展示比较器，全部以界面当前语言（AppLanguage）生成，单源
 * `Intl`（Node 22 内置 full-icu / WKWebView 系统 ICU）：
 * - `formatListForDisplay`：列表连接（zh 顿号与「和」、en 序列逗号）；
 * - `formatCompactWords`：字数紧凑计数（zh「1.2万」、en "12K"）；
 * - `formatRelativeTime`：相对时间（分钟/小时/天，封顶 30 天外落日期时间）；
 * - `formatDateTimeForDisplay`：日期时间（medium + short）；
 * - `compareForDisplay`：`Intl.Collator`（numeric 排序）供用户可见列表。
 *
 * **判定口径**（施工图「逐个判定」）：排序结果**不落盘、不进引擎请求、
 * 不进归档字节面**的才是展示层——导出/备份包等字节产物继续走码点序
 * （`compareByCodePoint`，1684 定线；tar-write 备份包 1756 号裁定改码点序）。
 * golden `intl-format-vectors.json` 锁「同环境各自固定」（Node ICU 固定；
 * 跨 ICU 版本漂移=重取基线既定纪律，与 bench 同款，不算行为回归）。
 */
import type { AppLanguage } from "./app-language.js";

/** AppLanguage → Intl locale（zh 显式 CN——拼音序 Collator 语义明确）。 */
export function displayLocaleOf(lang: AppLanguage): string {
  switch (lang) {
    case "zh":
      return "zh-CN";
    case "ja":
      return "ja-JP";
    case "en":
      return "en";
  }
}

/** 列表连接：空数组 ""、单项原值、多项走 Intl.ListFormat conjunction。 */
export function formatListForDisplay(items: ReadonlyArray<string>, lang: AppLanguage): string {
  if (items.length === 0) return "";
  if (items.length === 1) return items[0]!;
  const formatter = new Intl.ListFormat(displayLocaleOf(lang), { type: "conjunction" });
  return formatter.format([...items]);
}

/** 字数紧凑计数：Intl compact 一位小数（zh「1.2万」、en "12K"；<1000 原数）。 */
export function formatCompactWords(count: number, lang: AppLanguage): string {
  if (!Number.isFinite(count)) return "0";
  const formatter = new Intl.NumberFormat(displayLocaleOf(lang), {
    notation: "compact",
    maximumFractionDigits: 1,
  });
  return formatter.format(count);
}

/**
 * 相对时间：分钟/小时/天三档（与既有手写档位一致），30 天外封顶落日期时间
 * （相对值失去直觉价值）。nowMs 入参（测试固定时钟；生产传 Date.now()）。
 */
export function formatRelativeTime(timestamp: number, nowMs: number, lang: AppLanguage): string {
  const formatter = new Intl.RelativeTimeFormat(displayLocaleOf(lang), { numeric: "auto" });
  const diffMinutes = Math.floor((nowMs - timestamp) / 60_000);
  if (diffMinutes < 1) return formatter.format(0, "minute");
  if (diffMinutes < 60) return formatter.format(-diffMinutes, "minute");
  const diffHours = Math.floor(diffMinutes / 60);
  if (diffHours < 24) return formatter.format(-diffHours, "hour");
  const diffDays = Math.floor(diffHours / 24);
  if (diffDays < 30) return formatter.format(-diffDays, "day");
  return formatDateTimeForDisplay(timestamp, lang);
}

/** 日期时间（medium 日期 + short 时间）。 */
export function formatDateTimeForDisplay(timestamp: number, lang: AppLanguage): string {
  const formatter = new Intl.DateTimeFormat(displayLocaleOf(lang), {
    dateStyle: "medium",
    timeStyle: "short",
  });
  return formatter.format(timestamp);
}

/**
 * 展示层比较器：`Intl.Collator` + numeric（"章 2" < "章 10" 数字序）。
 * **仅限用户可见列表**——写入、指纹、归档、跨腿数据面继续码点序（1684 定线）。
 */
export function compareForDisplay(a: string, b: string, lang: AppLanguage): number {
  const collator = new Intl.Collator(displayLocaleOf(lang), { numeric: true });
  return collator.compare(a, b);
}
