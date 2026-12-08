import { describe, expect, it } from "vitest";
import {
  STUDIO_PAGE_IDS,
  formatPageContextHeader,
} from "@actalk/inkos-core/utils/page-context";
import { PAGE_SPEC, type HashRoute } from "../hooks/use-hash-route";
import {
  buildStudioPageContext,
  deriveBookProgressFromApi,
  deriveBookProgressSummary,
  resolveChatModePageId,
  resolveFocusedChapterForBook,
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

  it("isolates focused chapter across books (1817 G1)", () => {
    expect(
      resolveFocusedChapterForBook({
        activeBookId: "b2",
        artifactBookId: "b1",
        artifactChapter: 5,
      }),
    ).toBeNull();
    expect(
      resolveFocusedChapterForBook({
        activeBookId: "b1",
        artifactBookId: "b1",
        artifactChapter: 5,
      }),
    ).toBe(5);
    expect(
      resolveFocusedChapterForBook({
        activeBookId: "b1",
        artifactBookId: null,
        artifactChapter: 3,
      }),
    ).toBe(3);
    expect(
      resolveFocusedChapterForBook({
        activeBookId: undefined,
        artifactBookId: "b1",
        artifactChapter: 3,
      }),
    ).toBeNull();
    // 1818 H2：删章/回滚后悬空章号不得发往模型
    expect(
      resolveFocusedChapterForBook({
        activeBookId: "b1",
        artifactBookId: "b1",
        artifactChapter: 2,
        existingChapterNumbers: new Set([1]),
      }),
    ).toBeNull();
    expect(
      resolveFocusedChapterForBook({
        activeBookId: "b1",
        artifactBookId: "b1",
        artifactChapter: 2,
        existingChapterNumbers: new Set([1, 2]),
      }),
    ).toBe(2);
  });

  it("derives real progress facets from /books/:id and /books/:id/truth ignoring zero-byte placeholders (1817 G3)", () => {
    const derived = deriveBookProgressFromApi({
      chapters: [{ status: "approved" }, { status: "drafted" }],
      truthFiles: [
        { name: "story_bible.md", size: 120 },
        { name: "outline/volume_map.md", size: 0 }, // 空文件不计完成
        { name: "roles/主要角色/林动.md", size: 88 },
        { name: "current_state.md", size: 64 },
      ],
    });
    expect(derived).toEqual({
      totalChapters: 2,
      completedFacets: ["bible", "characters", "chapters", "audit", "truth"],
    });

    const fallbackOnly = deriveBookProgressFromApi({
      chapters: null,
      truthFiles: [{ name: "outline/story_frame.md", size: 40 }],
      fallbackChaptersWritten: 0,
    });
    expect(fallbackOnly).toEqual({
      totalChapters: 0,
      completedFacets: ["bible"],
    });
  });
});
