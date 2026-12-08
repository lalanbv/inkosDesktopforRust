import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  PAGE_PROGRESS_FACETS,
  PageContextSchema,
  STUDIO_PAGE_IDS,
  formatPageContextHeader,
  normalizePageContext,
} from "../utils/page-context.js";

const here = dirname(fileURLToPath(import.meta.url));
const golden = JSON.parse(
  readFileSync(join(here, "golden", "page-context-vectors.json"), "utf-8"),
) as {
  pageIds: string[];
  progressFacets: string[];
  allPageBaseHeaders: Array<{ pageId: string; zh: string; en: string }>;
  validCases: Array<{
    name: string;
    input: unknown;
    expected: unknown;
    headerZh?: string;
    headerEn?: string;
  }>;
  invalidCases: Array<{ name: string; input: unknown }>;
};

describe("R117 page-context shared golden vectors", () => {
  it("keeps 28-page closed set and 7-facet closed set aligned with golden", () => {
    expect([...STUDIO_PAGE_IDS]).toEqual(golden.pageIds);
    expect(STUDIO_PAGE_IDS).toHaveLength(28);
    expect([...PAGE_PROGRESS_FACETS]).toEqual(golden.progressFacets);
    expect(PAGE_PROGRESS_FACETS).toHaveLength(7);
  });

  it("formats all 28 page base headers identically in zh and en", () => {
    expect(golden.allPageBaseHeaders).toHaveLength(28);
    for (const item of golden.allPageBaseHeaders) {
      const normalized = normalizePageContext({ pageId: item.pageId });
      expect(normalized).toEqual({ pageId: item.pageId });
      expect(formatPageContextHeader(normalized!, "zh")).toBe(item.zh);
      expect(formatPageContextHeader(normalized!, "en")).toBe(item.en);
    }
  });

  it("normalizes and formats all valid golden vectors", () => {
    for (const entry of golden.validCases) {
      const normalized = normalizePageContext(entry.input);
      if (entry.expected === null) {
        expect(normalized, entry.name).toBeUndefined();
        continue;
      }
      expect(normalized, entry.name).toEqual(entry.expected);
      expect(PageContextSchema.safeParse(normalized).success, `${entry.name} schema`).toBe(true);
      expect(formatPageContextHeader(normalized!, "zh"), `${entry.name} zh`).toBe(entry.headerZh);
      expect(formatPageContextHeader(normalized!, "en"), `${entry.name} en`).toBe(entry.headerEn);
    }
  });

  it("rejects all invalid golden vectors", () => {
    expect(normalizePageContext(undefined)).toBeUndefined();
    for (const entry of golden.invalidCases) {
      expect(() => normalizePageContext(entry.input), entry.name).toThrow();
    }
  });

  it("handles locale language tags, -0 normalization, and 32-item facet boundary (1817 G5)", () => {
    const normalized = normalizePageContext({
      pageId: "book",
      progress: {
        totalChapters: -0,
        completedFacets: Array.from({ length: 32 }, () => "bible"),
      },
    });
    expect(normalized).toEqual({
      pageId: "book",
      progress: { totalChapters: 0, completedFacets: ["bible"] },
    });
    expect(Object.is(normalized!.progress!.totalChapters, 0)).toBe(true);
    expect(formatPageContextHeader(normalized!, "en-US")).toBe(
      "[Page Context] Current page: Book Workspace (pageId=book) | Progress: 0 chapters (completed: world bible)",
    );
    expect(formatPageContextHeader(normalized!, "EN_GB")).toBe(
      "[Page Context] Current page: Book Workspace (pageId=book) | Progress: 0 chapters (completed: world bible)",
    );
    expect(formatPageContextHeader(normalized!, "zh-CN")).toBe(
      "[页面上下文] 当前页面：书籍工作区（pageId=book）｜当前进度：0 章（已完成：世界观设定）",
    );
  });
});
