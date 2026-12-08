import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  assessExpectedPayoffChapter,
  clampExpectedPayoffChapter,
  detectDuplicateHookPlantings,
  formatExpectedPayoffChapterLabel,
  parseExpectedPayoffChapterCell,
  type DuplicatePlantingHookInput,
} from "../utils/hook-payoff-chapter.js";

const here = dirname(fileURLToPath(import.meta.url));
const golden = JSON.parse(
  readFileSync(join(here, "golden", "hook-payoff-chapter-vectors.json"), "utf-8"),
) as {
  parseCell: Array<{ input: string; expected: number | null }>;
  clamp: Array<{
    raw: number | null;
    currentChapter: number;
    targetChapters: number | null;
    expectedValue: number | null;
    expectedReason: string | null;
  }>;
  assess: Array<{
    status: string;
    expectedPayoffChapter: number | null;
    currentChapter: number;
    expected: { expectedChapter: number; status: string; overdueBy: number } | null;
    expectedLabelZh?: string;
    expectedLabelEn?: string;
  }>;
  duplicatePlantings: Array<{
    name: string;
    hooks: DuplicatePlantingHookInput[];
    expected: Array<{
      firstHookId: string;
      duplicateHookId: string;
      startChapter: number;
      reason: string;
    }>;
  }>;
};

describe("R119 hook expectedPayoffChapter pure helpers (golden)", () => {
  it("parses expectedPayoffChapter markdown cells across all golden vectors", () => {
    for (const c of golden.parseCell) {
      expect(parseExpectedPayoffChapterCell(c.input), `input=${JSON.stringify(c.input)}`).toBe(
        c.expected ?? undefined,
      );
    }
  });

  it("clamps expectedPayoffChapter to valid range with warnings without rejecting", () => {
    for (const c of golden.clamp) {
      const got = clampExpectedPayoffChapter(
        c.raw ?? undefined,
        c.currentChapter,
        c.targetChapters ?? undefined,
      );
      expect(got.value, `case=${JSON.stringify(c)}`).toBe(c.expectedValue ?? undefined);
      expect(got.clampReason, `case=${JSON.stringify(c)}`).toBe(c.expectedReason ?? undefined);
    }
    // Non-integer / NaN / string ignored safely
    expect(clampExpectedPayoffChapter(3.5, 5, 100)).toEqual({});
    expect(clampExpectedPayoffChapter(Number.NaN, 5, 100)).toEqual({});
    expect(clampExpectedPayoffChapter("8", 5, 100)).toEqual({});
  });

  it("assesses upcoming/due/overdue status and renders bilingual labels", () => {
    for (const c of golden.assess) {
      const got = assessExpectedPayoffChapter({
        status: c.status,
        expectedPayoffChapter: c.expectedPayoffChapter ?? undefined,
        currentChapter: c.currentChapter,
      });
      if (c.expected === null) {
        expect(got, `case=${JSON.stringify(c)}`).toBeUndefined();
      } else {
        expect(got, `case=${JSON.stringify(c)}`).toEqual(c.expected);
        if (c.expectedLabelZh) {
          expect(formatExpectedPayoffChapterLabel(got!.expectedChapter, "zh", got)).toBe(
            c.expectedLabelZh,
          );
        }
        if (c.expectedLabelEn) {
          expect(formatExpectedPayoffChapterLabel(got!.expectedChapter, "en", got)).toBe(
            c.expectedLabelEn,
          );
        }
      }
    }
  });

  it("detects optional same-chapter duplicate plantings deterministically", () => {
    for (const c of golden.duplicatePlantings) {
      expect(detectDuplicateHookPlantings(c.hooks), c.name).toEqual(c.expected);
    }
  });
});
