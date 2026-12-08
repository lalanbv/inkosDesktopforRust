import { describe, expect, it } from "vitest";
import {
  STUDIO_PAGE_IDS,
  formatPageContextHeader,
} from "@actalk/inkos-core/utils/page-context";
import { PAGE_SPEC, type HashRoute } from "../hooks/use-hash-route";
import {
  buildStudioPageContext,
  deriveBookProgressSummary,
  resolveChatModePageId,
} from "./page-context";

describe("R117 Studio page-context derivation", () => {
  it("matches PAGE_SPEC 28 routes exhaustively without hand-copied drift", () => {
    expect(Object.keys(PAGE_SPEC).sort()).toEqual([...STUDIO_PAGE_IDS].sort());
    expect(STUDIO_PAGE_IDS).toHaveLength(28);
  });

  it("maps chat modes to exact closed-set pageIds", () => {
    expect(resolveChatModePageId("book")).toBe("book");
    expect(resolveChatModePageId("work")).toBe("work-chat");
    expect(resolveChatModePageId("book-create")).toBe("book-create");
    expect(resolveChatModePageId("project-chat")).toBe("chat");
    expect(resolveChatModePageId("interactive-film-authoring")).toBe("film-author");
    expect(resolveChatModePageId(undefined)).toBe("chat");
  });

  it("produces byte-identical context and headers across three-column ContextDock and sidebar drawer layouts", () => {
    const route: HashRoute = { page: "book", bookId: "b1" };
    const progress = deriveBookProgressSummary({
      chaptersWritten: 14,
      hasBible: true,
      hasCharacters: true,
    });
    // 三栏并列（ContextDock 展开查看第 5 章）与侧栏抽屉（BookSidebarToggle 查看第 5 章）
    // 消费完全相同的语义源（route + store.artifactChapter + progress）。
    const threeColumnCtx = buildStudioPageContext({
      route,
      focusedChapterNumber: 5,
      progress,
    });
    const sidebarDrawerCtx = buildStudioPageContext({
      route,
      focusedChapterNumber: 5,
      progress,
    });
    expect(threeColumnCtx).toEqual(sidebarDrawerCtx);
    expect(formatPageContextHeader(threeColumnCtx, "zh")).toBe(
      formatPageContextHeader(sidebarDrawerCtx, "zh"),
    );
    expect(formatPageContextHeader(threeColumnCtx, "en")).toBe(
      formatPageContextHeader(sidebarDrawerCtx, "en"),
    );
    expect(formatPageContextHeader(threeColumnCtx, "zh")).toBe(
      "[页面上下文] 当前页面：书籍工作区（pageId=book）｜当前章节：第 5 章｜当前进度：14 章（已完成：世界观设定、角色卡、正文）",
    );
  });

  it("prioritizes chapter route number over focusedChapterNumber and drops invalid fields safely", () => {
    const ctx = buildStudioPageContext({
      route: { page: "chapter", bookId: "b1", chapterNumber: 9 },
      focusedChapterNumber: 3,
      anchor: { fromLine: 20, toLine: 10 }, // reversed -> ignored safely
      progress: { totalChapters: -1, completedFacets: ["bible"] }, // negative -> ignored safely
    });
    expect(ctx).toEqual({ pageId: "chapter", chapterNumber: 9 });

    const withValidAnchor = buildStudioPageContext({
      route: { page: "chapter", bookId: "b1", chapterNumber: 9 },
      anchor: { fromLine: 12, toLine: 18 },
      progress: { totalChapters: 9, completedFacets: ["chapters", "bible", "chapters"] },
    });
    expect(withValidAnchor).toEqual({
      pageId: "chapter",
      chapterNumber: 9,
      anchor: { fromLine: 12, toLine: 18 },
      progress: { totalChapters: 9, completedFacets: ["bible", "chapters"] },
    });
  });
});
