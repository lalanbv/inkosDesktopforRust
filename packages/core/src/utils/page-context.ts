import { z } from "zod";

/**
 * R117（1816 号）：助手页面上下文闭集契约与系统提示抬头纯函数。
 *
 * 浏览器安全（仅依赖 zod，零 node:* 导入），双端共用：
 * - TS 服务端（server.ts / agent-session.ts）与 Rust 引擎（engine-rs/src/utils/page_context.rs）
 *   逐值同构，并由共享 golden `page-context-vectors.json` 与 R68 `schema-parity` 机械锁死；
 * - Studio 前端经子路径 `@actalk/inkos-core/utils/page-context` 直接导入，与 `HashRoute["page"]`
 *   双向编译期全等绑定（新增页面漏配即 TS 编译错）。
 *
 * 刻意不接受任何自由文本（不含选区正文、标题或自定义备注）：选区即时操作走 R103 指令通道。
 */

export const STUDIO_PAGE_IDS = [
  "dashboard",
  "chat",
  "book",
  "book-settings",
  "book-timeline",
  "genres",
  "book-create",
  "work",
  "work-chat",
  "services",
  "onboarding",
  "project-settings",
  "service-detail",
  "chapter",
  "analytics",
  "truth",
  "daemon",
  "logs",
  "style",
  "translation",
  "import",
  "radar",
  "doctor",
  "play",
  "film",
  "flow",
  "film-author",
  "film-studio",
] as const;

export type StudioPageId = (typeof STUDIO_PAGE_IDS)[number];

export const PAGE_PROGRESS_FACETS = [
  "bible",
  "outline",
  "characters",
  "chapters",
  "audit",
  "truth",
  "cover",
] as const;

export type PageProgressFacet = (typeof PAGE_PROGRESS_FACETS)[number];

export const MAX_PAGE_CHAPTER_NUMBER = 100_000;
export const MAX_PAGE_ANCHOR_LINE = 1_000_000;
export const MAX_PAGE_PROGRESS_FACETS_INPUT = 32;

export const StudioPageIdSchema = z.enum(STUDIO_PAGE_IDS);
export const PageProgressFacetSchema = z.enum(PAGE_PROGRESS_FACETS);

export const PageAnchorSchema = z
  .object({
    fromLine: z.number().int().min(1).max(MAX_PAGE_ANCHOR_LINE),
    toLine: z.number().int().min(1).max(MAX_PAGE_ANCHOR_LINE),
  })
  .strict();

export const PageProgressSummarySchema = z
  .object({
    totalChapters: z.number().int().min(0).max(MAX_PAGE_CHAPTER_NUMBER),
    completedFacets: z.array(PageProgressFacetSchema).optional(),
  })
  .strict();

export const PageContextSchema = z
  .object({
    pageId: StudioPageIdSchema,
    chapterNumber: z.number().int().min(1).max(MAX_PAGE_CHAPTER_NUMBER).optional(),
    anchor: PageAnchorSchema.optional(),
    progress: PageProgressSummarySchema.optional(),
  })
  .strict();

export type PageAnchor = z.infer<typeof PageAnchorSchema>;
export type PageProgressSummary = z.infer<typeof PageProgressSummarySchema>;
export type PageContext = z.infer<typeof PageContextSchema>;

const STUDIO_PAGE_ID_SET: ReadonlySet<string> = new Set(STUDIO_PAGE_IDS);
const PAGE_PROGRESS_FACET_INDEX: ReadonlyMap<string, number> = new Map(
  PAGE_PROGRESS_FACETS.map((facet, index) => [facet, index]),
);

const PAGE_LABELS: Readonly<Record<StudioPageId, { readonly zh: string; readonly en: string }>> = {
  dashboard: { zh: "工作台", en: "Dashboard" },
  chat: { zh: "自由对话", en: "General Chat" },
  book: { zh: "书籍工作区", en: "Book Workspace" },
  "book-settings": { zh: "书籍设置", en: "Book Settings" },
  "book-timeline": { zh: "故事时间线", en: "Book Timeline" },
  genres: { zh: "题材管理", en: "Genre Manager" },
  "book-create": { zh: "新建书籍", en: "Create Book" },
  work: { zh: "作品总览", en: "Work Inspector" },
  "work-chat": { zh: "作品对话", en: "Work Chat" },
  services: { zh: "模型服务", en: "Model Services" },
  onboarding: { zh: "新手向导", en: "Onboarding Wizard" },
  "project-settings": { zh: "项目设置", en: "Project Settings" },
  "service-detail": { zh: "服务详情", en: "Service Detail" },
  chapter: { zh: "章节阅读与编辑", en: "Chapter Editor" },
  analytics: { zh: "数据分析", en: "Analytics" },
  truth: { zh: "设定与真相文件", en: "Truth Files" },
  daemon: { zh: "守护进程", en: "Daemon Control" },
  logs: { zh: "运行日志", en: "Log Viewer" },
  style: { zh: "文风管理", en: "Style Manager" },
  translation: { zh: "翻译管理", en: "Translation Manager" },
  import: { zh: "导入中心", en: "Import Manager" },
  radar: { zh: "热点雷达", en: "Market Radar" },
  doctor: { zh: "环境诊断", en: "Environment Doctor" },
  play: { zh: "互动世界游玩", en: "Interactive World" },
  film: { zh: "互动影游树", en: "Interactive Film Graph" },
  flow: { zh: "流程视图", en: "Flow View" },
  "film-author": { zh: "互动影游创作", en: "Interactive Film Authoring" },
  "film-studio": { zh: "影游制作工坊", en: "Interactive Film Studio" },
};

const PROGRESS_FACET_LABELS: Readonly<Record<PageProgressFacet, { readonly zh: string; readonly en: string }>> = {
  bible: { zh: "世界观设定", en: "world bible" },
  outline: { zh: "大纲", en: "outline" },
  characters: { zh: "角色卡", en: "characters" },
  chapters: { zh: "正文", en: "chapters" },
  audit: { zh: "审稿", en: "audit" },
  truth: { zh: "真相文件", en: "truth files" },
  cover: { zh: "封面", en: "cover" },
};

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function parseSafeBoundedInt(value: unknown, field: string, min: number, max: number): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < min || value > max) {
    throw new Error(`${field} must be an integer between ${min} and ${max}`);
  }
  // 消除 JS `-0`（JSON.parse("-0.0") 会产出 -0，Object.is(-0, 0) 为 false）
  return value === 0 ? 0 : value;
}

function isEnglishLanguage(language: string): boolean {
  const normalized = language.trim().toLowerCase();
  return normalized === "en" || normalized.startsWith("en-") || normalized.startsWith("en_");
}

/**
 * 归一化并严格校验 `pageContext`（与 Rust `normalize_page_context` 逐边界同构）：
 * - `undefined` / `null` → `undefined`（合法缺省，零回归）；
 * - 拒绝非对象、未知键、表外 `pageId`、非安全整数、越界值、`fromLine > toLine`；
 * - `progress.completedFacets` 去重并按 `PAGE_PROGRESS_FACETS` 规范序稳定排列，空数组归一化省略。
 */
export function normalizePageContext(value: unknown): PageContext | undefined {
  if (value === undefined || value === null) return undefined;
  if (!isPlainObject(value)) {
    throw new Error("pageContext must be an object");
  }

  for (const key of Object.keys(value)) {
    if (key !== "pageId" && key !== "chapterNumber" && key !== "anchor" && key !== "progress") {
      throw new Error(`Unknown pageContext field: ${key}`);
    }
  }

  const rawPageId = value.pageId;
  if (typeof rawPageId !== "string" || !STUDIO_PAGE_ID_SET.has(rawPageId)) {
    throw new Error(`Invalid pageContext.pageId: ${String(rawPageId)}`);
  }
  const pageId = rawPageId as StudioPageId;

  let chapterNumber: number | undefined;
  if (value.chapterNumber !== undefined && value.chapterNumber !== null) {
    chapterNumber = parseSafeBoundedInt(
      value.chapterNumber,
      "pageContext.chapterNumber",
      1,
      MAX_PAGE_CHAPTER_NUMBER,
    );
  }

  let anchor: PageAnchor | undefined;
  if (value.anchor !== undefined && value.anchor !== null) {
    if (!isPlainObject(value.anchor)) {
      throw new Error("pageContext.anchor must be an object");
    }
    for (const key of Object.keys(value.anchor)) {
      if (key !== "fromLine" && key !== "toLine") {
        throw new Error(`Unknown pageContext.anchor field: ${key}`);
      }
    }
    const fromLine = parseSafeBoundedInt(
      value.anchor.fromLine,
      "pageContext.anchor.fromLine",
      1,
      MAX_PAGE_ANCHOR_LINE,
    );
    const toLine = parseSafeBoundedInt(
      value.anchor.toLine,
      "pageContext.anchor.toLine",
      1,
      MAX_PAGE_ANCHOR_LINE,
    );
    if (fromLine > toLine) {
      throw new Error("pageContext.anchor.fromLine must be <= toLine");
    }
    anchor = { fromLine, toLine };
  }

  let progress: PageProgressSummary | undefined;
  if (value.progress !== undefined && value.progress !== null) {
    if (!isPlainObject(value.progress)) {
      throw new Error("pageContext.progress must be an object");
    }
    for (const key of Object.keys(value.progress)) {
      if (key !== "totalChapters" && key !== "completedFacets") {
        throw new Error(`Unknown pageContext.progress field: ${key}`);
      }
    }
    const totalChapters = parseSafeBoundedInt(
      value.progress.totalChapters,
      "pageContext.progress.totalChapters",
      0,
      MAX_PAGE_CHAPTER_NUMBER,
    );
    let completedFacets: PageProgressFacet[] | undefined;
    if (value.progress.completedFacets !== undefined && value.progress.completedFacets !== null) {
      if (!Array.isArray(value.progress.completedFacets)) {
        throw new Error("pageContext.progress.completedFacets must be an array");
      }
      if (value.progress.completedFacets.length > MAX_PAGE_PROGRESS_FACETS_INPUT) {
        throw new Error(
          `pageContext.progress.completedFacets exceeds maximum length ${MAX_PAGE_PROGRESS_FACETS_INPUT}`,
        );
      }
      let mask = 0;
      for (const item of value.progress.completedFacets) {
        if (typeof item !== "string") {
          throw new Error(`Invalid pageContext.progress.completedFacets item: ${String(item)}`);
        }
        const bit = PAGE_PROGRESS_FACET_INDEX.get(item);
        if (bit === undefined) {
          throw new Error(`Invalid pageContext.progress.completedFacets item: ${item}`);
        }
        mask |= 1 << bit;
      }
      if (mask !== 0) {
        completedFacets = [];
        for (let index = 0; index < PAGE_PROGRESS_FACETS.length; index++) {
          if ((mask & (1 << index)) !== 0) {
            completedFacets.push(PAGE_PROGRESS_FACETS[index]!);
          }
        }
      }
    }
    progress = completedFacets ? { totalChapters, completedFacets } : { totalChapters };
  }

  return {
    pageId,
    ...(chapterNumber !== undefined ? { chapterNumber } : {}),
    ...(anchor !== undefined ? { anchor } : {}),
    ...(progress !== undefined ? { progress } : {}),
  };
}

/**
 * 格式化系统提示可变尾部的单行页面上下文抬头（与 Rust `write_page_context_header` 逐字同构）。
 * 放在系统提示末尾，不动 R80 稳定前缀；仅含闭集页面名/ID 与结构化数字摘要，零自由文本。
 */
export function formatPageContextHeader(context: PageContext, language: string): string {
  const isZh = !isEnglishLanguage(language);
  const label = PAGE_LABELS[context.pageId];
  let out = isZh
    ? `[页面上下文] 当前页面：${label.zh}（pageId=${context.pageId}）`
    : `[Page Context] Current page: ${label.en} (pageId=${context.pageId})`;

  if (context.chapterNumber !== undefined) {
    out += isZh
      ? `｜当前章节：第 ${context.chapterNumber} 章`
      : ` | Chapter: #${context.chapterNumber}`;
  }

  if (context.anchor !== undefined) {
    const { fromLine, toLine } = context.anchor;
    if (fromLine === toLine) {
      out += isZh ? `｜焦点行：第 ${fromLine} 行` : ` | Focus lines: L${fromLine}`;
    } else {
      out += isZh ? `｜焦点行：第 ${fromLine}–${toLine} 行` : ` | Focus lines: L${fromLine}-L${toLine}`;
    }
  }

  if (context.progress !== undefined) {
    const facets = context.progress.completedFacets;
    if (facets && facets.length > 0) {
      const sep = isZh ? "、" : ", ";
      const facetText = facets
        .map((facet) => (isZh ? PROGRESS_FACET_LABELS[facet].zh : PROGRESS_FACET_LABELS[facet].en))
        .join(sep);
      out += isZh
        ? `｜当前进度：${context.progress.totalChapters} 章（已完成：${facetText}）`
        : ` | Progress: ${context.progress.totalChapters} chapters (completed: ${facetText})`;
    } else {
      out += isZh
        ? `｜当前进度：${context.progress.totalChapters} 章`
        : ` | Progress: ${context.progress.totalChapters} chapters`;
    }
  }

  return out;
}
