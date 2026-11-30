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
 *
 * 1745 号收敛备案（同号同域撞车——双方独立复验同族缺陷，本文件=两侧合
 * 并形态）：本会话真 Chromium 复验咬出的引擎适配与生命周期面 + 并行会话
 * F2/F6 的结构面（wrapChapter 防整书双层包裹、转义加宽 &quot;/&#39;）。
 * 真引擎面由 e2e/reader-outdraft.spec.ts 钉定，mock 只能证明「传了什么」：
 *  ① 样式从未生效：Paged.js `Polisher.add` 把字符串实参一律当样式表 URL
 *     去 fetch，CSS 文本传字符串=被当网址请求（开发服务器回 SPA 首页），
 *     页面停在引擎默认 Letter/1in、页码页眉全空。CSS 文本须经
 *     toPagedStylesheets 以 { href: text } 单键对象传入。
 *  ② 重跑叠层：每次 preview 都往容器追加一棵新页树，被取代/被取消的运行
 *     完成后输出照样落盘（StrictMode 双跑必现；布局中途 destroy 摘不掉
 *     仍在追加的树），且每次运行往 <head> 泄漏一份 <style>。故每轮起跑
 *     replaceChildren 无条件清容器 + 结束/被取代/卸载都 destroy。
 *  ③ 章首页隐藏页眉：`@page chapter-start:first`（PAGE_CSS）取每个命名页
 *     运行段的首页=章首页（不带 `:first` 会把整章每一页页眉全隐藏）；
 *     命名页承载由帧面规则 CHAPTER_TITLE_STRING_SET_RULE 落在章容器上
 *     （落在章题 h1 上=Paged.js 在章题后强制分页、章题独占一页）。
 *  ④ 章节标题来自章节文件首行 `# ` 标题（用户/导入内容）——拼进 HTML
 *     字符串前必须转义（正文 html 已由 paragraphsToHtml 转义，标题此前
 *     裸拼=存储型 XSS：桌面 WebView 拥有完整 Tauri IPC 权限且未启用 CSP）。
 *  ⑤ 输入快速变化合并重排（预览开着打字=每键一次整章分页）。
 */

/** 注入引擎的契约面：styles=CSS 文本数组（调用方与测试只认文本，不暴露 Paged.js 实参形态）。 */
export interface PagedPreviewerLike {
  preview(
    content: string,
    styles: string[],
    renderTo: HTMLElement,
  ): Promise<{ pages: ReadonlyArray<unknown>; destroy?: () => void }>;
}

/**
 * Paged.js 0.4.3 `Polisher.add(...items)`：字符串=item 的样式表 URL（request
 * 抓取）；对象=取其（最后一个）键为 href、值直接当 CSS 文本——故每个对象
 * 只放一个键。href 只用于解析相对地址，取稳定伪 URL。
 */
export function toPagedStylesheets(cssTexts: ReadonlyArray<string>): ReadonlyArray<Record<string, string>> {
  return cssTexts.map((text, index) => ({ [`inkos://outdraft/${index}.css`]: text }));
}

/** 输入快速变化时合并重排（预览开着打字=每键一次整章分页）。 */
export const REPAINT_DEBOUNCE_MS = 300;

/**
 * 帧面配套规则：章题 string-set（PAGE_CSS 的 string(chapter-title) 取值源）+
 * 章容器承载命名页 `chapter-start`（PAGE_CSS 的 `@page chapter-start:first`
 * 作用于每个命名页运行段的首页=章首页：页眉隐藏；Paged.js 同时把 page 声明
 * 改写为强制分页——整书模式各章起新页由此成立）。
 *
 * 页名必须落在章容器（单章 section.outdraft-chapter / 整书 section.chapter），
 * 不能落在章题 h1：Paged.js needsPageBreak 按命名页语义实现——相邻节点页名
 * 一变即强制分页，页名落在 h1 上=章题后强制分页、章题独占一页（真 Chromium
 * 实测首页正文段落=0）。
 */
export const CHAPTER_TITLE_STRING_SET_RULE =
  "h1.chapter-title{string-set:chapter-title content(text)}.outdraft-chapter,.chapter{page:chapter-start}";

export interface OutdraftPreviewProps {
  readonly chapterTitle: string;
  /** 章节正文 HTML（Paged.js 切页的输入面；整书模式=多 section 拼接+TOC） */
  readonly html: string;
  /** 引擎注入（测试 mock；缺省=动态加载 pagedjs Previewer） */
  readonly previewer?: PagedPreviewerLike;
  /** i18n（1004 守卫：React 组件面走 t() 键，键登记 hooks/use-i18n.ts） */
  readonly t: TFunction;
  /** 追加样式（R96 批二：整书 TOC 页码回填 CSS / 批三脚注样式） */
  readonly extraCss?: string;
  /**
   * 是否用单章容器 `<section class="outdraft-chapter chapter-start"><h1 class="chapter-title">…</h1>`
   * 包裹 `html`（默认 true=单章预览；整书模式 html 已含 TOC 与章 section，
   * 传 false 防双层包裹与页眉污染——1745 号并行会话 F2）。
   */
  readonly wrapChapter?: boolean;
}

/** 标题转义（& < > " ' 全量——标题落 h1 文本位，引号转义防属性位复用）。 */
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
    const container = containerRef.current;
    if (!container) return;
    let disposed = false;
    let active: { destroy?: () => void } | null = null;
    let timer: ReturnType<typeof setTimeout> | null = null;

    // 当前展示中的渲染产物：释放其全局资源（<head> 里的样式表、页模板）。
    const releaseActive = (): void => {
      active?.destroy?.();
      active = null;
    };

    // 依赖一变即重建 effect（旧闭包 disposed=true）——每个闭包只调度一次
    // run，取代/卸载两态统一由 disposed 承接（1745 号变异实证 runId 计数
    // 恒等于初值，纯冗余，已清除）。
    const run = async (): Promise<void> => {
      timer = null;
      releaseActive();
      // 旧页一并清掉：每次 preview 都追加一棵新页树，不清=叠层。
      container.replaceChildren();
      setFailed(false);
      try {
        // 1745 号：章节标题来自书的章节索引（用户/导入内容）——拼进 HTML
        // 字符串前必须转义（见文件头 ④）；整书模式不双层包裹（wrapChapter）。
        const body = wrapChapter
          ? `<section class="outdraft-chapter chapter-start"><h1 class="chapter-title">${escapeHtml(chapterTitle)}</h1>${html}</section>`
          : html;
        const styles = [PAGE_CSS, CHAPTER_TITLE_STRING_SET_RULE, ...(extraCss ? [extraCss] : [])];
        let result: { pages: ReadonlyArray<unknown>; destroy?: () => void };
        if (previewer) {
          result = await previewer.preview(body, styles, container);
        } else {
          const engine = new (await import("pagedjs")).Previewer();
          result = await engine.preview(body, toPagedStylesheets(styles), container);
          result.destroy = () => {
            engine.chunker?.destroy();
            engine.polisher?.destroy();
          };
        }
        if (disposed) {
          // 本轮已被更新的运行取代或组件已卸载：产物不展示，立即释放。
          result.destroy?.();
          return;
        }
        active = result;
        // R96 必红语义组件面：空数组=引擎未真正分页（页码与页眉消失形态）
        // → 不渲染页数徽标（防「0 页」假绿）。
        setPageCount(result.pages.length > 0 ? result.pages.length : null);
      } catch {
        if (!disposed) setFailed(true);
      }
    };

    timer = setTimeout(() => {
      void run();
    }, REPAINT_DEBOUNCE_MS);

    return () => {
      disposed = true;
      if (timer !== null) clearTimeout(timer);
      releaseActive();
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
