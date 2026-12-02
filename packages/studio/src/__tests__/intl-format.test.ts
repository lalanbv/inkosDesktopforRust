// R73/1756 号：展示层本地化格式化 golden 锁（intl-format-vectors.json 单端
// 同读；Node 内置 full-icu 固定环境——跨 ICU 版本漂移=重取基线既定纪律）。
// 1684 跨腿排序守卫照旧绿（引擎层码点序不动；compareForDisplay 仅限展示层）。
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  compareForDisplay,
  displayLocaleOf,
  formatCompactWords,
  formatDateTimeForDisplay,
  formatListForDisplay,
  formatRelativeTime,
} from "../lib/intl-format.js";

const goldenPath = join(__dirname, "golden", "intl-format-vectors.json");
const golden = JSON.parse(readFileSync(goldenPath, "utf-8")) as {
  lists: Array<{ lang: "zh" | "en" | "ja"; items: string[]; expected: string }>;
  compactWords: Array<{ lang: "zh" | "en" | "ja"; count: number; expected: string }>;
  relativeTime: {
    nowMs: number;
    vectors: Array<{ lang: "zh" | "en" | "ja"; timestamp: number; expected: string }>;
  };
  dateTime: Array<{ lang: "zh" | "en" | "ja"; timestamp: number; expected: string }>;
  displaySort: {
    sample: string[];
    zhExpected: string[];
    enExpected: string[];
    numericZh: { input: string[]; expected: string[] };
  };
};

describe("intl-format（R73/1756 号展示层本地化）", () => {
  it("displayLocaleOf：zh 显式 CN（拼音序 Collator 语义明确）", () => {
    expect(displayLocaleOf("zh")).toBe("zh-CN");
    expect(displayLocaleOf("en")).toBe("en");
    expect(displayLocaleOf("ja")).toBe("ja-JP");
  });

  it("列表连接：zh 顿号与「和」、en 序列逗号（golden 逐向量）", () => {
    for (const vector of golden.lists) {
      expect(formatListForDisplay(vector.items, vector.lang), JSON.stringify(vector)).toBe(vector.expected);
    }
  });

  it("字数紧凑计数：zh 万单位 / en K-M 单位（golden 逐向量）", () => {
    for (const vector of golden.compactWords) {
      expect(formatCompactWords(vector.count, vector.lang), JSON.stringify(vector)).toBe(vector.expected);
    }
  });

  it("相对时间：此刻/分钟/小时/天档（固定时钟 golden 逐向量）", () => {
    for (const vector of golden.relativeTime.vectors) {
      expect(
        formatRelativeTime(vector.timestamp, golden.relativeTime.nowMs, vector.lang),
        JSON.stringify(vector),
      ).toBe(vector.expected);
    }
    // 30 天外封顶落日期时间（相对值失去直觉价值）。
    const thirtyOneDaysBefore = golden.relativeTime.nowMs - 31 * 86_400_000;
    expect(formatRelativeTime(thirtyOneDaysBefore, golden.relativeTime.nowMs, "zh")).toBe(
      formatDateTimeForDisplay(thirtyOneDaysBefore, "zh"),
    );
  });

  it("日期时间：medium + short（golden 逐向量）", () => {
    for (const vector of golden.dateTime) {
      expect(formatDateTimeForDisplay(vector.timestamp, vector.lang), JSON.stringify(vector)).toBe(vector.expected);
    }
  });

  it("展示比较器：中英文界面下混合样本各自固定序 + numeric 数字序", () => {
    expect([...golden.displaySort.sample].sort((a, b) => compareForDisplay(a, b, "zh"))).toEqual(golden.displaySort.zhExpected);
    expect([...golden.displaySort.sample].sort((a, b) => compareForDisplay(a, b, "en"))).toEqual(golden.displaySort.enExpected);
    expect([...golden.displaySort.numericZh.input].sort((a, b) => compareForDisplay(a, b, "zh"))).toEqual(golden.displaySort.numericZh.expected);
  });
});
