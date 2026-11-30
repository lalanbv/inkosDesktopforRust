import { useEffect, useRef, useState } from "react";
import { PAGE_CSS } from "@actalk/inkos-core/state/typography";
import type { TFunction } from "../hooks/use-i18n";

/**
 * R96 批一（1740 号）：单章出稿分页预览——Paged.js（MIT）把章节内容切进
 * @page 页盒，页码（counter(page)）与页眉（string(chapter-title) 页边距
 * 盒）由 PAGE_CSS（出稿令牌真源派生）承担。施工图「批一=单章分页预览+
 * 页码页眉+出稿令牌（验证平台约束下的可行性）」。
 *
 * 引擎可注入（jsdom 无布局引擎——测试用 mock previewer 断言契约面）；
 * 生产走动态 import("pagedjs")（代码分割：重依赖不进首屏 chunk）。
 * 必红语义（施工图）：去掉分页引擎=页码与页眉消失（preview 不注入 CSS
 * 时预览面无页盒标记，测试断言红）。
 */

export interface PagedPreviewerLike {
  preview(
    content: string,
    styles: string[],
    renderTo: HTMLElement,
  ): Promise<{ pages: ReadonlyArray<unknown> }>;
}

export interface OutdraftPreviewProps {
  readonly chapterTitle: string;
  /** 章节正文 HTML（Paged.js 切页的输入面；整书模式=多 section 拼接+TOC） */
  readonly html: string;
  /** 引擎注入（测试 mock；缺省=动态加载 pagedjs Previewer） */
  readonly previewer?: PagedPreviewerLike;
  /** i18n（1004 守卫：React 组件面走 t() 键，键登记 hooks/use-i18n.ts） */
  readonly t: TFunction;
  /** 追加样式（R96 批二：整书 TOC 页码回填 CSS / 脚注样式） */
  readonly extraCss?: string;
  /**
   * 是否用单章容器 `<section class="outdraft-chapter chapter-start"><h1 class="chapter-title">...</h1>`
   * 包裹 `html`（默认 true=单章预览；整书模式 html 已含 TOC 与章 section，传 false 防双层包裹与页眉污染）。
   */
  readonly wrapChapter?: boolean;
}

/** 帧面配套规则：章题 string-set（PAGE_CSS 的 string(chapter-title) 引用源）。 */
export const CHAPTER_TITLE_STRING_SET_RULE = "h1.chapter-title{string-set:chapter-title content(text)}";

function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

export function OutdraftPreview({
  chapterTitle,
  html,
  previewer,
  t,
  extraCss,
  wrapChapter = true,
}: OutdraftPreviewProps) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const [pageCount, setPageCount] = useState<number | null>(null);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    let cancelled = false;
    const container = containerRef.current;
    if (!container) return;
    setFailed(false);
    setPageCount(null);
    container.innerHTML = "";
    const run = async (): Promise<void> => {
      try {
        const styles = [PAGE_CSS, CHAPTER_TITLE_STRING_SET_RULE, ...(extraCss ? [extraCss] : [])];
        const body = wrapChapter
          ? `<section class="outdraft-chapter chapter-start"><h1 class="chapter-title">${escapeHtml(chapterTitle)}</h1>${html}</section>`
          : html;
        let engine: PagedPreviewerLike;
        if (previewer) {
          engine = previewer;
        } else {
          const mod = (await import("pagedjs")) as {
            Previewer: new () => PagedPreviewerLike;
          };
          engine = new mod.Previewer();
        }
        if (cancelled) return;
        container.innerHTML = "";
        const result = await engine.preview(body, styles, container);
        if (cancelled) return;
        // R96 必红语义组件面：空数组=引擎未真正分页（页码与页眉消失形态）
        // → 不渲染页数徽标（防「0 页」假绿）。
        setPageCount(result.pages.length > 0 ? result.pages.length : null);
      } catch {
        if (!cancelled) setFailed(true);
      }
    };
    void run();
    return () => {
      cancelled = true;
    };
  }, [chapterTitle, html, previewer, extraCss, wrapChapter]);

  return (
    <div className="space-y-2" data-testid="outdraft-preview">
      <div className="flex items-center justify-between text-xs text-muted-foreground">
        <span>{t("reader.outdraftHint")}</span>
        {pageCount !== null && (
          <span data-testid="outdraft-page-count">
            {pageCount} {t("reader.outdraftPageUnit")}
          </span>
        )}
        {failed && <span className="text-destructive">{t("reader.outdraftFailed")}</span>}
      </div>
      <div
        ref={containerRef}
        className="rounded-lg border bg-background p-4"
        data-testid="outdraft-container"
      />
    </div>
  );
}
