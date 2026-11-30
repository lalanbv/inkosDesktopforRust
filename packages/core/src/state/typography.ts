// R72/1715 批一 + 1718 批二：排版令牌单源（v12 §2.5 修订原文「打印样式表与
// EPUB 样式改为消费 R72 的排版令牌」）。真源=本常量；转输件=__tests__/golden/
// typography-tokens.json（tokens 段由 core freshness 测试钉定 JSON==本常量；
// epubStyleCssCanonical 字段由 engine-rs golden_typography_tokens 测试钉定
// Rust EPUB_STYLE_CSS==canonical 字节）。消费面：两腿 EPUB 样式生成器
// （buildEpubStyleCss——输出字节=canonical，跨腿逐字节相同）；print.css 与
// index.css UI 字体栈与阅读视图回退（studio typography-tokens.test.ts 值钉定）；
// 阅读设置面板（R72 批二——readingFontSize / readingPageWidth 随 Koodo 9 项
// 验收表落地，默认设置直接派生自本真源）。EPUB 与打印令牌值维持 1711 既有形态
// 零行为变化（由既有 golden-export 与 Rust export 腿内测试咬住）。

export interface TypographyHeadingTokens {
  readonly level: 1 | 2 | 3;
  readonly fontSize: string;
  readonly margin: string;
}

export interface TypographyTokens {
  /** 正文 CJK 回退栈（EPUB body font-family；W6/U17 缺口收敛面） */
  readonly fontFamilyBody: string;
  /** 打印面正文字号（EPUB 不设字号——随阅读器字号缩放） */
  readonly bodyFontSize: string;
  /** 屏幕阅读视图默认字号（px；R72 批二阅读设置默认真源） */
  readonly readingFontSize: number;
  /** 屏幕阅读视图默认页面宽度（px；R72 批二页面宽度令牌） */
  readonly readingPageWidth: number;
  readonly lineHeight: number;
  readonly paragraphIndent: string;
  /** 段间距（canonical `.8em` 形态——字节钉定不写 `0.8em`） */
  readonly paragraphSpacing: string;
  /** EPUB 标题层级（模板恰消费 h1–h3 三级） */
  readonly headings: readonly [
    TypographyHeadingTokens,
    TypographyHeadingTokens,
    TypographyHeadingTokens,
  ];
  /** UI 字体栈（index.css :root 变量；④字体栈补 CJK 回退——serif/sans 增
   *  CJK 名，mono 不动：CJK 等宽无通用共识栈） */
  readonly uiFontStacks: {
    readonly serif: string;
    readonly sans: string;
    readonly mono: string;
  };
}

export const TYPOGRAPHY_TOKENS: TypographyTokens = {
  fontFamilyBody: '"Songti SC","Noto Serif CJK SC","SimSun",serif',
  bodyFontSize: "12pt",
  readingFontSize: 18,
  readingPageWidth: 720,
  lineHeight: 1.9,
  paragraphIndent: "2em",
  paragraphSpacing: ".8em",
  headings: [
    { level: 1, fontSize: "1.5em", margin: "1.2em 0 .8em" },
    { level: 2, fontSize: "1.3em", margin: "1.1em 0 .7em" },
    { level: 3, fontSize: "1.15em", margin: "1em 0 .6em" },
  ],
  uiFontStacks: {
    serif: "'Instrument Serif', Georgia, 'Songti SC', 'Noto Serif CJK SC', 'SimSun', serif",
    sans: "'DM Sans', system-ui, 'PingFang SC', 'Hiragino Sans GB', 'Microsoft YaHei', sans-serif",
    mono: "'JetBrains Mono', monospace",
  },
};

/**
 * R96 批一（1740 号）：出稿令牌——整书/单章排版出稿的页盒参数（真源，
 * 与阅读令牌同文件单源）。消费面：buildPageCss（Paged.js @page 规则文本，
 * 双端同构字节钉定）；出稿预览组件（OutdraftPreview）。schema 锁定形态沿
 * R72 golden 字节钉（typography-tokens.json exportDraftTokens/
 * pageCssCanonical 段双端同读），不另建 zod schema（施工图「出稿令牌
 * schema」=锁定面语义，golden 字节钉比 schema 对拍更直接——批二若接入
 * 配置面再升 zod+schemars 对拍）。
 */
export interface ExportDraftTokens {
  /** 开本（Paged.js @page size；A5=148×210mm 阅读出稿常用开本） */
  readonly pageSize: string;
  /** 页边距（页码/页眉落 Paged.js 页边距盒） */
  readonly margin: string;
  /** 页眉模板（@top-center 内容；{chapter} 占位=当前章题） */
  readonly headerTemplate: string;
  /** 章首页隐藏页眉（章首页样式：章起始页只留页码） */
  readonly hideHeaderOnChapterStart: boolean;
  /** 孤行阈值（CSS widows——块末最少保留行数） */
  readonly widows: number;
  /** 寡行阈值（CSS orphans——块首最少保留行数） */
  readonly orphans: number;
}

export const EXPORT_DRAFT_TOKENS: ExportDraftTokens = {
  pageSize: "A5",
  margin: "18mm 15mm",
  headerTemplate: "{chapter}",
  hideHeaderOnChapterStart: true,
  widows: 2,
  orphans: 2,
};

/**
 * 两腿同模板（engine-rs golden_typography_tokens 持同款生成器）——输出字节=
 * 共享 canonical 字段，漂移即红。EPUB 产物结构两腿不同形（1711 定线），此处
 * 只钉 style.css 条目内容。
 */
export function buildEpubStyleCss(t: TypographyTokens): string {
  const body = `body{font-family:${t.fontFamilyBody};line-height:${t.lineHeight}}`;
  const p = `p{text-indent:${t.paragraphIndent};margin:0 0 ${t.paragraphSpacing} 0}`;
  const headings = t.headings
    .map((h) => `h${h.level}{font-size:${h.fontSize};margin:${h.margin}}`)
    .join("");
  return `${body}${p}${headings}\n`;
}

export const EPUB_STYLE_CSS = buildEpubStyleCss(TYPOGRAPHY_TOKENS);

/**
 * 页眉模板 → CSS `content` 值（R96 批一；双端同构——engine-rs
 * utils/export_draft.rs `header_content_value` 同款，共享 golden
 * headerContentVectors 双端同读钉定）。`{chapter}` 占位=命名串取值
 * `string(chapter-title)`（章题 `string-set` 源）；占位外的字面文本转 CSS
 * 字符串（转义面=JSON.stringify，与 Rust 镜像逐字节同构）；模板为空=
 * `none`。
 *
 * 1745 号勘误：旧形态把整段包进引号——`content:"string(content(chapter-
 * title))"` 是合法的字符串字面量，页眉会原样显示这串文字而不是章题；且
 * 命名串取值的参数位置写成了 `content(chapter-title)`（该参数是标识符）。
 * 两处错误被 mock previewer 测试（只断言注入面）与双端同构字节钉一起放行。
 */
export function headerContentValue(template: string): string {
  const parts: string[] = [];
  template.split("{chapter}").forEach((literal, index) => {
    if (index > 0) parts.push("string(chapter-title)");
    if (literal.length > 0) parts.push(JSON.stringify(literal));
  });
  return parts.length === 0 ? "none" : parts.join(" ");
}

/**
 * 出稿 @page CSS 生成（R96 批一；双端同构——engine-rs utils/export_draft.rs
 * 持同款生成器，输出字节=共享 canonical 字段，漂移即红）。
 *
 * Paged.js 约定：@page 页边距盒计数器（counter(page)）由引擎展开；章首
 * 页隐藏页眉只留页码——命名页 `chapter-start` 由章容器规则
 * `.outdraft-chapter,.chapter{page:chapter-start}`（OutdraftPreview 帧面规则）
 * 承载，`:first` 取每个命名页运行段的首页（Paged.js selectorsForPage 对
 * 「命名页+:first」生成 `.pagedjs_<name>_first_page`，由 addPageAttributes
 * 加在该运行段的首页上）。页名须落在章容器而不是章题上：Paged.js
 * needsPageBreak 按命名页语义实现——相邻节点页名一变即强制分页，页名落在
 * h1 上会让章题独占一页（真 Chromium 实测首页正文段落=0）。
 */
export function buildPageCss(t: ExportDraftTokens): string {
  const headerRule = t.hideHeaderOnChapterStart
    ? `@page chapter-start:first{@top-center{content:none}}`
    : "";
  return [
    `@page{size:${t.pageSize};margin:${t.margin};`,
    `@top-center{content:${headerContentValue(t.headerTemplate)}}`,
    `@bottom-center{content:counter(page)}}`,
    headerRule,
    `p{widows:${t.widows};orphans:${t.orphans}}`,
  ].join("") + "\n";
}

export const PAGE_CSS = buildPageCss(EXPORT_DRAFT_TOKENS);
