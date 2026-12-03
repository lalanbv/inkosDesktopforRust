import { test, expect, type Page } from "@playwright/test";

// 1766 号真 Chromium 模拟真人走查：1762 号落地的会话深链恢复
// （#/book/:id/session/:sessionId；work-chat 同型）——ChatPage
// requestedSessionId 恢复三段契约：
// ① 归属校验：深链会话的 bookId/workId 必须等于路由作品，错书深链出告警
//    「所选会话不属于这部作品。」且不渲染异作品消息；
// ② 恢复完成后 sessionMatchesRoute 翻转，「正在打开所选会话…」占位退场，
//    目标会话消息面渲染；
// ③ loadSessionDetail 快照直取（1766 号接线）：恢复期 ChatPage 自取的
//    SessionResponse 原样喂入 store——同会话详情端点恰 1 次 GET（修复前
//    快照被实现丢弃、同一详情拉取两次）。
// 桩模式（service-usage-walkthrough 同形）：Playwright 路由 LIFO——兜底桩
// 必须最先注册，否则反压具体端点桩（1753/1761 课）。

const BOOK = "deeplink-book";
const SESSION = "1783099000014-deeplink";

const SESSION_DETAIL = {
  session: {
    sessionId: SESSION,
    bookId: BOOK,
    sessionKind: "book",
    title: "深链会话",
    head: 4,
    branchCount: 1,
    messages: [
      { role: "user", content: "深链恢复的第一问", timestamp: 1 },
      { role: "assistant", content: "深链恢复的第一答", timestamp: 2 },
    ],
  },
};

async function stubRoutes(page: Page, sessionDetail: Record<string, unknown>) {
  await page.route("**/api/v1/**", (route) => route.fulfill({ json: {} }));
  await page.route("**/api/v1/books", (route) => route.fulfill({ json: { books: [] } }));
  // 书详情（侧栏读 data.chapters / truth 读 data.files——catch-all {} 缺键即崩）。
  await page.route("**/api/v1/books/*", (route) => route.fulfill({ json: { chapters: [] } }));
  await page.route("**/api/v1/books/*/truth", (route) => route.fulfill({ json: { files: [] } }));
  await page.route("**/api/v1/skills", (route) => route.fulfill({ json: { skills: [] } }));
  // 项目配置显式声明语言——languageExplicit 缺失会弹全屏首访语言门挡住路由主体。
  await page.route("**/api/v1/project", (route) =>
    route.fulfill({ json: { language: "zh", languageExplicit: true } }));
  await page.route(`**/api/v1/sessions?bookId=${encodeURIComponent(BOOK)}`, (route) =>
    route.fulfill({
      json: { sessions: [{ sessionId: SESSION, title: "深链会话", bookId: BOOK, sessionKind: "book" }] },
    }));
  await page.route(`**/api/v1/sessions/${SESSION}`, (route) =>
    route.fulfill({ json: sessionDetail }));
}

test("真 Chromium：书会话深链恢复目标会话且详情端点恰一次 GET（快照直取）", async ({ page }) => {
  let sessionGetCount = 0;
  page.on("request", (event) => {
    if (event.url().endsWith(`/api/v1/sessions/${SESSION}`) && event.method() === "GET") {
      sessionGetCount += 1;
    }
  });
  await stubRoutes(page, SESSION_DETAIL);

  await page.goto(`/#/book/${BOOK}/session/${SESSION}`);
  await expect(page.getByText("深链恢复的第一问")).toBeVisible({ timeout: 15_000 });
  await expect(page.getByText("深链恢复的第一答")).toBeVisible();
  // 恢复占位已退场（sessionMatchesRoute 翻转）。
  await expect(page.getByText("正在打开所选会话…")).toHaveCount(0);
  // 快照直取：恢复期 ChatPage 自取的快照直接喂 loadSessionDetail——每轮恢复
  // 恰 1 次 GET。dev 服务 StrictMode 双跑 effects（main.tsx）→ 恢复 effect
  // 两轮 = 恰 2 次；快照接线前同场景为 4 次（每轮 2 次）——该差由必红变异
  // M8 钉死（摘接线 → 本断言红）。
  expect(sessionGetCount).toBe(2);
});

test("真 Chromium：跨作品深链拒绝渲染并出归属告警", async ({ page }) => {
  await stubRoutes(page, {
    ...SESSION_DETAIL,
    session: { ...SESSION_DETAIL.session, bookId: "some-other-book" },
  });

  await page.goto(`/#/book/${BOOK}/session/${SESSION}`);
  await expect(page.getByText("所选会话不属于这部作品。")).toBeVisible({ timeout: 15_000 });
  await expect(page.getByText("深链恢复的第一问")).toHaveCount(0);
});
