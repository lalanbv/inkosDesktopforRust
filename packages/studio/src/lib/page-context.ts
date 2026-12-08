import {
  MAX_PAGE_ANCHOR_LINE,
  MAX_PAGE_CHAPTER_NUMBER,
  PAGE_PROGRESS_FACETS,
  type PageAnchor,
  type PageContext,
  type PageProgressFacet,
  type PageProgressSummary,
  type StudioPageId,
} from "@actalk/inkos-core/utils/page-context";
import type { HashRoute } from "../hooks/use-hash-route";
import { roleFromPath } from "./truth-display";

// R117（1816 号）：编译期双向全等断言——HashRoute["page"] 增删任意页面而未同步
// core 闭集 STUDIO_PAGE_IDS 时，直接触发 TS2322 编译错，杜绝手抄漂移。
type AssertExact<A, B> = [Exclude<A, B>] extends [never]
  ? [Exclude<B, A>] extends [never]
    ? true
    : never
  : never;

const _HASH_ROUTE_PAGE_ID_PARITY: AssertExact<HashRoute["page"], StudioPageId> = true;
void _HASH_ROUTE_PAGE_ID_PARITY;

export type ChatSurfaceMode =
  | "book"
  | "work"
  | "book-create"
  | "project-chat"
  | "interactive-film-authoring";

export function resolveChatModePageId(mode?: ChatSurfaceMode): StudioPageId {
  switch (mode) {
    case "book":
      return "book";
    case "work":
      return "work-chat";
    case "book-create":
      return "book-create";
    case "interactive-film-authoring":
      return "film-author";
    case "project-chat":
    default:
      return "chat";
  }
}

export interface BookProgressDerivationInput {
  readonly chaptersWritten?: number | null;
  readonly hasBible?: boolean;
  readonly hasOutline?: boolean;
  readonly hasCharacters?: boolean;
  readonly hasAuditedChapter?: boolean;
  readonly hasTruth?: boolean;
  readonly hasCover?: boolean;
}

/**
 * 纯函数派生可选书籍进度摘要（不发额外请求；合法性边界与双端 schema 对齐）。
 */
export function deriveBookProgressSummary(
  input: BookProgressDerivationInput | null | undefined,
): PageProgressSummary | undefined {
  if (!input) return undefined;
  const totalChapters = input.chaptersWritten;
  if (
    typeof totalChapters !== "number"
    || !Number.isSafeInteger(totalChapters)
    || totalChapters < 0
    || totalChapters > MAX_PAGE_CHAPTER_NUMBER
  ) {
    return undefined;
  }
  const completedFacets: PageProgressFacet[] = [];
  if (input.hasBible) completedFacets.push("bible");
  if (input.hasOutline) completedFacets.push("outline");
  if (input.hasCharacters) completedFacets.push("characters");
  if (totalChapters > 0) completedFacets.push("chapters");
  if (input.hasAuditedChapter) completedFacets.push("audit");
  if (input.hasTruth) completedFacets.push("truth");
  if (input.hasCover) completedFacets.push("cover");
  return completedFacets.length > 0
    ? { totalChapters, completedFacets }
    : { totalChapters };
}

export interface BookApiChapterSummary {
  readonly number?: number;
  readonly status?: string;
}

export interface BookApiTruthFileSummary {
  readonly name: string;
  readonly size?: number;
}

const BIBLE_TRUTH_FILES = new Set(["story_bible.md", "outline/story_frame.md"]);
const OUTLINE_TRUTH_FILES = new Set([
  "outline/volume_map.md",
  "volume_outline.md",
  "book_outline.md",
  "chapter_outline.md",
]);
const CORE_TRUTH_FILES = new Set([
  "current_state.md",
  "pending_hooks.md",
  "chapter_summaries.md",
]);

function isNonEmptyTruthFile(file: BookApiTruthFileSummary): boolean {
  return file.size === undefined || file.size > 0;
}

/**
 * 1817 号（R117 审查 G3）：从 `/books/:id` 与 `/books/:id/truth` 派生真实进度摘要。
 * 独立于三栏 ContextDock 是否展开运行，确保三栏与侧栏形态产出逐字相同的 completedFacets。
 */
export function deriveBookProgressFromApi(input: {
  readonly chapters?: ReadonlyArray<BookApiChapterSummary> | null;
  readonly truthFiles?: ReadonlyArray<BookApiTruthFileSummary> | null;
  readonly fallbackChaptersWritten?: number | null;
  readonly hasCover?: boolean;
}): PageProgressSummary | undefined {
  const chapters = Array.isArray(input.chapters) ? input.chapters : undefined;
  const truthFiles = Array.isArray(input.truthFiles) ? input.truthFiles : [];
  const chaptersWritten = chapters ? chapters.length : input.fallbackChaptersWritten;

  let hasBible = false;
  let hasOutline = false;
  let hasCharacters = false;
  let hasTruth = false;
  for (const file of truthFiles) {
    if (!file || typeof file.name !== "string" || !isNonEmptyTruthFile(file)) continue;
    if (BIBLE_TRUTH_FILES.has(file.name)) hasBible = true;
    if (OUTLINE_TRUTH_FILES.has(file.name)) hasOutline = true;
    if (file.name === "character_matrix.md" || roleFromPath(file.name) !== null) {
      hasCharacters = true;
    }
    if (CORE_TRUTH_FILES.has(file.name)) hasTruth = true;
  }

  const hasAuditedChapter = Boolean(
    chapters?.some((ch) => ch?.status === "approved" || ch?.status === "audited"),
  );

  return deriveBookProgressSummary({
    chaptersWritten,
    hasBible,
    hasOutline,
    hasCharacters,
    hasAuditedChapter,
    hasTruth,
    hasCover: input.hasCover,
  });
}

/**
 * 1817 号（R117 审查 G1）+ 1818 号（H2 删章悬空章号防护）：
 * 校验侧栏打开的章号归属与存在性，既杜绝切书瞬间将书 A 章号串染到书 B，
 * 又在已知该书真实章节集合时拦截已被删除/回滚的悬空章号。
 */
export function resolveFocusedChapterForBook(input: {
  readonly activeBookId?: string | null;
  readonly artifactBookId?: string | null;
  readonly artifactChapter?: number | null;
  readonly existingChapterNumbers?: ReadonlySet<number> | null;
}): number | null {
  if (!input.activeBookId) return null;
  if (input.artifactBookId !== null && input.artifactBookId !== undefined && input.artifactBookId !== input.activeBookId) {
    return null;
  }
  const chapter = input.artifactChapter ?? null;
  if (chapter === null) return null;
  if (input.existingChapterNumbers && !input.existingChapterNumbers.has(chapter)) {
    return null;
  }
  return chapter;
}

export interface StudioPageContextInput {
  readonly route?: HashRoute | null;
  readonly fallbackPageId?: StudioPageId;
  /** 聚焦章号（路由 chapter 页自带章号优先，其次 ContextDock / BookSidebar 打开的 artifactChapter）。 */
  readonly focusedChapterNumber?: number | null;
  /** 可选正文行范围锚点（1-based，非法输入安全忽略）。 */
  readonly anchor?: PageAnchor | null;
  /** 可选书籍进度摘要（总章数 + 已完成面）。 */
  readonly progress?: PageProgressSummary | null;
}

function validBoundedInt(value: unknown, min: number, max: number): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= min && value <= max
    ? value
    : undefined;
}

/**
 * 统一构造发往 `POST /api/v1/agent` 的闭集 `pageContext`。
 *
 * 与承载形态（三栏并列 ContextDock 或侧栏抽屉 BookSidebarToggle）完全解耦：
 * 相同语义上下文在两种布局下产出逐字相同的 `PageContext` 与系统提示抬头。
 */
export function buildStudioPageContext(input: StudioPageContextInput): PageContext {
  const pageId: StudioPageId = input.route?.page ?? input.fallbackPageId ?? "chat";

  const routeChapter = input.route?.page === "chapter" ? input.route.chapterNumber : undefined;
  const chapterNumber = validBoundedInt(
    routeChapter ?? input.focusedChapterNumber,
    1,
    MAX_PAGE_CHAPTER_NUMBER,
  );

  let anchor: PageAnchor | undefined;
  if (input.anchor) {
    const fromLine = validBoundedInt(input.anchor.fromLine, 1, MAX_PAGE_ANCHOR_LINE);
    const toLine = validBoundedInt(input.anchor.toLine, 1, MAX_PAGE_ANCHOR_LINE);
    if (fromLine !== undefined && toLine !== undefined && fromLine <= toLine) {
      anchor = { fromLine, toLine };
    }
  }

  let progress: PageProgressSummary | undefined;
  if (input.progress) {
    const totalChapters = validBoundedInt(
      input.progress.totalChapters,
      0,
      MAX_PAGE_CHAPTER_NUMBER,
    );
    if (totalChapters !== undefined) {
      const rawFacets = input.progress.completedFacets;
      if (rawFacets && rawFacets.length > 0) {
        const seen = new Set(rawFacets);
        const canonical = PAGE_PROGRESS_FACETS.filter((facet) => seen.has(facet));
        progress = canonical.length > 0
          ? { totalChapters, completedFacets: canonical }
          : { totalChapters };
      } else {
        progress = { totalChapters };
      }
    }
  }

  return {
    pageId,
    ...(chapterNumber !== undefined ? { chapterNumber } : {}),
    ...(anchor !== undefined ? { anchor } : {}),
    ...(progress !== undefined ? { progress } : {}),
  };
}
