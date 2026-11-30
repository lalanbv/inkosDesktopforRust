import { test, expect, type Locator, type Page } from "@playwright/test";

// 出稿预览（R96 批一/1740 号）真引擎面：jsdom 无布局引擎，单测只能断言
// 「传了什么」（mock previewer 回声室）；本规格在真 Chromium 里让 Paged.js
// 真分页，断言「渲染出了什么」——A5 开本、页码盒、页眉盒（命名串
// chapter-title）、章首页隐藏页眉、章题与正文同页、不叠层。
//
// 1745 号真浏览器复验咬出并同号修复（详见 OutdraftPreview.tsx 文件头）：
// ① 样式字符串被 Paged.js 当 URL 抓取=样式从未生效（页面停在引擎默认
//    Letter/1in、页码页眉全空）；② 页眉 content 是带引号的字符串字面量；
// ③ chapter-start 命名页没有元素承载；④ 重跑叠层；⑤ 章题裸拼=存储型 XSS。
// 全部用 page.route 桩接口，不依赖磁盘数据。

const PX_PER_MM = 96 / 25.4;

// 敌意标题：带 onerror 的标签 + 引号 + &（转义三件套都踩到）。
const HOSTILE_TITLE = `<img src=x onerror="window.__r96=1"> & "引号"`;
// 30 段长正文：A5 开本下必跨页（页码/页眉的多页语义才可观测）。
const BODY = Array.from({ length: 30 }, (_, index) =>
  `第${index + 1}段：墨迹未干，灯下长街人声渐远，${"山雨欲来风满楼，".repeat(6)}`,
).join("\n\n");

/**
 * Paged.js 把页边距内容挂在 `.pagedjs_margin-content::after`——innerText 读
 * 不到伪元素；取计算样式的伪元素 content（字符串字面量 / none / counter(…)）。
 */
const marginContent = (page: Locator, where: "top" | "bottom"): Promise<string> =>
  page
    .locator(`.pagedjs_margin-${where}-center .pagedjs_margin-content`)
    .evaluate((element) => getComputedStyle(element, "::after").content);

/** 页边距内容盒尺寸：content:none=零高；页码/页眉=有渲染面积。 */
const marginBoxHeight = (page: Locator, where: "top" | "bottom"): Promise<number> =>
  page
    .locator(`.pagedjs_margin-${where}-center .pagedjs_margin-content`)
    .evaluate((element) => element.getBoundingClientRect().height);

/** 计算样式里的 CSS 字符串字面量 → 文本（"…" → …，还原 \" \\ 转义）。 */
function cssStringToText(content: string): string {
  if (!content.startsWith('"') || !content.endsWith('"')) return content;
  return content.slice(1, -1).replace(/\\(["\\])/g, "$1");
}

// 页眉断言用普通章题：Paged.js 0.4.3 `cleanPseudoContent` 会剥掉命名串值
// 首尾的 ASCII 引号/撇号/空格（上游固有处理，中文弯引号不受影响）——章题恰以
// ASCII `"`/`'` 结尾时页眉会丢掉该字符，属已知上游限制，不在此钉死其行为。
const PLAIN_TITLE = "第二章 灯下";

async function stubProject(page: Page, title: string) {
  await page.route("**/api/v1/project", (route) =>
    route.fulfill({ json: { language: "zh", languageExplicit: true } }));
  await page.route("**/api/v1/books", (route) =>
    route.fulfill({ json: { books: [{ id: "b1", title: "山河志" }] } }));
  await page.route("**/api/v1/interactive-films", (route) => route.fulfill({ json: { films: [] } }));
  await page.route("**/api/v1/daemon", (route) => route.fulfill({ json: { running: false } }));
  await page.route("**/api/v1/books/b1", (route) =>
    route.fulfill({ json: { book: { id: "b1" }, chapters: [{ number: 1, title: "启程" }], nextChapter: 2 } }));
  await page.route("**/api/v1/books/b1/chapters/1", (route) =>
    route.fulfill({
      json: { chapterNumber: 1, filename: "c1.md", content: `# ${title}\n\n${BODY}` },
    }));
}

async function openReaderAndOutdraft(page: Page, title: string) {
  await page.goto("/#/book/b1");
  // ⌘P 直达章节（与 reader-split / focus-mode 用例同路径）
  await page.keyboard.press(process.platform === "darwin" ? "Meta+p" : "Control+p");
  const input = page.locator('[data-slot="command-input"]');
  await expect(input).toBeVisible({ timeout: 10_000 });
  await page.keyboard.type("启程");
  await expect(page.getByRole("option", { name: /启程/ })).toBeVisible({ timeout: 10_000 });
  await page.keyboard.press("Enter");
  await expect(page.locator("article p").first()).toBeVisible({ timeout: 15_000 });

  // 懒挂载：未点开前不挂预览组件（不加载分页引擎）
  const toggle = page.locator('[data-testid="reader-outdraft"]');
  await expect(toggle).toBeVisible();
  await expect(page.locator('[data-testid="outdraft-preview"]')).toHaveCount(0);
  await toggle.click();
  const preview = page.locator('[data-testid="outdraft-preview"]');
  await expect(preview).toBeVisible();
  // 真分页完成的可观测信号=页数徽标（引擎空转时徽标不渲染——必红语义组件面）
  await expect(preview.locator('[data-testid="outdraft-page-count"]')).toBeVisible({ timeout: 45_000 });
  return preview;
}

test("真 Chromium：A5 分页、页码逐页递增、页眉=章题、章首页隐藏页眉且章题与正文同页", async ({ page }) => {
  await stubProject(page, PLAIN_TITLE);
  const preview = await openReaderAndOutdraft(page, PLAIN_TITLE);

  const pages = preview.locator(".pagedjs_page");
  const pageCount = await pages.count();
  expect(pageCount, "30 段长正文在 A5 开本下须跨页").toBeGreaterThan(1);
  // 容器里只有一棵页树（重跑叠层=页盒数成倍出现；真 Chromium 实测形态）
  expect(
    await preview.locator('[data-testid="outdraft-container"] > .pagedjs_pages').count(),
    "预览不得叠层",
  ).toBe(1);
  // 徽标页数=真实页盒数（防「引擎空转报 0 页」与「徽标与渲染面脱节」）
  await expect(preview.locator('[data-testid="outdraft-page-count"]')).toHaveText(
    new RegExp(`^${pageCount}\\s`),
  );

  // 开本=出稿令牌 A5（148×210mm）。引擎默认 Letter（816×1056）=PAGE_CSS 没被
  // 采纳的形态（1745 号咬出：样式字符串实参被当 URL 抓取）。
  const firstPageSize = await pages.first().evaluate((element) => {
    const rect = element.getBoundingClientRect();
    return { width: rect.width, height: rect.height };
  });
  expect(Math.abs(firstPageSize.width - 148 * PX_PER_MM), `页宽须为 A5：${JSON.stringify(firstPageSize)}`).toBeLessThan(2);
  expect(Math.abs(firstPageSize.height - 210 * PX_PER_MM), `页高须为 A5：${JSON.stringify(firstPageSize)}`).toBeLessThan(2);

  // 页码：@bottom-center{content:counter(page)} → 每页页脚盒挂 counter(page)
  // 且有渲染面积；逐页裁剪图两两不同=页号确实逐页递增（同一位数字形相同）。
  const pageNumberClips: Buffer[] = [];
  for (let index = 0; index < pageCount; index += 1) {
    const page_ = pages.nth(index);
    expect(await marginContent(page_, "bottom"), `第 ${index + 1} 页页脚内容`).toBe("counter(page)");
    expect(await marginBoxHeight(page_, "bottom"), `第 ${index + 1} 页页脚盒须有渲染面积`).toBeGreaterThan(0);
    pageNumberClips.push(await page_.locator(".pagedjs_margin-bottom-center").screenshot());
  }
  for (let i = 0; i < pageNumberClips.length; i += 1) {
    for (let j = i + 1; j < pageNumberClips.length; j += 1) {
      expect(pageNumberClips[i]!.equals(pageNumberClips[j]!), `第 ${i + 1}/${j + 1} 页页码裁剪图不得相同`).toBe(false);
    }
  }

  // 页眉：@top-center 内容=命名串 chapter-title（章题 string-set 取值源）。
  // 第 1 页（章首页，hideHeaderOnChapterStart）content:none 且盒高 0；
  // 其余页=章题文本本身（字面量 "string(…)" / 空盒都是缺陷形态）。
  expect(await marginContent(pages.nth(0), "top"), "章首页页眉须隐藏").toBe("none");
  expect(await marginBoxHeight(pages.nth(0), "top"), "章首页页眉盒须无渲染面积").toBe(0);
  for (let index = 1; index < pageCount; index += 1) {
    const header = cssStringToText(await marginContent(pages.nth(index), "top"));
    expect(header, `第 ${index + 1} 页页眉须是章题文本`).toBe(PLAIN_TITLE);
    expect(await marginBoxHeight(pages.nth(index), "top")).toBeGreaterThan(0);
  }

  // 章题与正文同页：页名落在章容器上（落在 h1 上=Paged.js 在章题后强制分页、
  // 章题独占一页——真 Chromium 实测首页正文段落=0）。
  expect(await pages.nth(0).locator(".pagedjs_area p").count(), "章首页须有正文").toBeGreaterThan(0);
  await expect(pages.nth(0).locator(".pagedjs_area h1.chapter-title")).toHaveCount(1);
  // 命名页运行段首页标记只在第 1 页（标记挂在页盒自身，故用单选择器直接匹配，
  // 不能 pages.locator(子选择器)——那只搜后代、页盒自身必漏）
  expect(await preview.locator(".pagedjs_page.pagedjs_chapter-start_first_page").count()).toBe(1);
});

test("真 Chromium：含标签的章题以文本进入分页内容，不产生元素、不执行脚本", async ({ page }) => {
  await stubProject(page, HOSTILE_TITLE);
  const preview = await openReaderAndOutdraft(page, HOSTILE_TITLE);

  // 分页流里的章题：恰一处（跨页不重复），文本=原字符串，无任何子元素。
  const titles = preview.locator(".pagedjs_page h1.chapter-title");
  await expect(titles).toHaveCount(1);
  await expect(titles.first()).toHaveText(HOSTILE_TITLE);
  expect(await titles.first().locator("*").count(), "章题内不得出现子元素").toBe(0);
  // 整个分页输出面没有 img（敌意标题若裸拼，此处会出现带 onerror 的 img）
  expect(await preview.locator(".pagedjs_page img").count()).toBe(0);
  // 脚本未执行（img 加载失败触发的 onerror 是本向量的执行点）
  const executed = await page.evaluate(() => (window as unknown as { __r96?: number }).__r96);
  expect(executed, "敌意标题的 onerror 不得执行").toBeUndefined();
  // 正文照常进入分页输出
  await expect(preview.locator(".pagedjs_page p").first()).toContainText("第1段：墨迹未干");
});
