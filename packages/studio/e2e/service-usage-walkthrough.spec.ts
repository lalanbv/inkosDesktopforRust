import { test, expect, type Page } from "@playwright/test";

// R80 批二（1755 号）真 Chromium 模拟真人端到端：服务详情页「用量与缓存」节——
// jsdom 交互测只覆盖渲染面回声；本规格走真路由深链（#/services/:id）与真
// budget-status 响应，验证 ① 本服务行匹配渲染（42% 命中率/当日用量/缓存写入
// 徽标缺省隐藏）；② 无匹配行整节隐藏（零打扰）；③ 余额等账本-only 行（
// includeUnbudgeted 展开）不误配到其它服务详情页。

const LEDGER_ONLY_ROW = {
  serviceKey: "api.ledger-only.example",
  daily: 10,
  monthly: 10,
  ratio: 0,
  level: "ok" as const,
  confirmRequired: false,
  promptTokens: 40,
  cacheReadTokens: 0,
  cacheWriteTokens: 0,
  cacheHitRatio: 0,
};

async function stubServiceRoutes(page: Page, statuses: ReadonlyArray<unknown>) {
  // Playwright 路由 LIFO（后注册优先）：兜底桩必须**最先**注册，
  // 否则会反压后面注册的具体端点桩（首轮实测 catch-all 拦掉 budget-status）。
  await page.route("**/api/v1/**", (route) => route.fulfill({ json: {} }));
  await page.route("**/api/v1/services", (route) =>
    route.fulfill({
      json: {
        services: [
          { service: "openrouter", label: "OpenRouter", connected: false },
          { service: "deepseek", label: "DeepSeek", connected: false },
        ],
      },
    }));
  await page.route("**/api/v1/services/config", (route) =>
    route.fulfill({
      json: {
        services: [
          { service: "openrouter", baseUrl: "https://openrouter.ai/api/v1" },
          { service: "deepseek", baseUrl: "https://api.deepseek.com/v1" },
        ],
      },
    }));
  await page.route("**/api/v1/usage/budget-status**", (route) =>
    route.fulfill({
      json: {
        statuses,
        todayKey: "2026-12-03",
      },
    }));
  // 项目配置显式声明语言——languageExplicit 缺失会弹全屏首访语言门挡住路由主体。
  await page.route("**/api/v1/project", (route) =>
    route.fulfill({ json: { language: "zh", languageExplicit: true } }));
}

test("真 Chromium：服务详情页用量与缓存节渲染 42% 命中率与当日用量", async ({ page }) => {
  await stubServiceRoutes(page, [
    LEDGER_ONLY_ROW,
    {
      serviceKey: "openrouter",
      daily: 8500,
      monthly: 8500,
      ratio: 0.2,
      level: "ok",
      confirmRequired: false,
      promptTokens: 1200,
      cacheReadTokens: 504,
      cacheWriteTokens: 30,
      cacheHitRatio: 0.42,
    },
  ]);

  await page.goto("/#/services/openrouter");
  await expect(page.getByTestId("service-usage-section")).toBeVisible({ timeout: 15_000 });
  await page.locator('[data-testid="service-usage-section"] summary').click();
  await expect(page.getByTestId("usage-cache-hit-ratio")).toHaveText("42%");
  await expect(page.getByTestId("usage-daily")).toHaveText("8,500");
  await expect(page.getByTestId("usage-monthly")).toHaveText("8,500");
  // 缓存写入行在 cacheWriteTokens>0 时显示。
  await expect(page.getByTestId("service-usage-section")).toContainText("缓存写入");
  // 账本-only 行不串染到本服务详情（匹配键=serviceId 全等）。
  await expect(page.getByTestId("service-usage-section")).not.toContainText("api.ledger-only.example");
});

test("真 Chromium：无匹配账本行时用量节整节隐藏（零打扰）", async ({ page }) => {
  await stubServiceRoutes(page, [
    { ...LEDGER_ONLY_ROW },
    {
      serviceKey: "openrouter",
      daily: 0,
      monthly: 0,
      ratio: 0,
      level: "ok",
      confirmRequired: false,
      promptTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      cacheHitRatio: 0,
    },
  ]);

  await page.goto("/#/services/deepseek");
  await expect(page.getByText("先点“测试连接”拉取最新列表")).toBeVisible({ timeout: 15_000 });
  // deepseek 无账本行（openrouter 行 promptTokens=0 也不展示）→ 整节隐藏。
  await expect(page.getByTestId("service-usage-section")).toHaveCount(0);
});
