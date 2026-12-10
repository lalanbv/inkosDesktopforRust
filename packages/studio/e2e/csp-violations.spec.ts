import { test, expect } from "@playwright/test";
import { installCspProbe, probeViolationCapture, readCspViolations } from "./csp-harness";

/**
 * R76/1832 号：内容安全策略违例验收（v12 深化三「e2e 断言零违例」）。
 *
 * 评估形状=conf 的 devCsp（tauri dev 同款；release 形状直接注入 dev 形态会
 * 杀 React refresh preamble——见 csp-harness.ts 头注）。每个核心页注入
 * devCsp meta（theme-boot 内联脚本 hash 白名单）后采集 securitypolicyviolation：
 * - vite dev 专属违例（/@vite/ 预构建链、HMR ws）归类 devOnly 不计——生产
 *   构建不含这些面；生产形态的内联白名单由 check-shell-csp --dist 审计钉住。
 * - 其余违例零容忍：外源脚本、跨源资源、未知内联、被拦 API 在 devCsp 下仍咬。
 * 另有一条检测器活性探针（必红自检纪律）：人为注入必拦脚本，采集链路必须
 * 能捕获——采集器静默恒绿被夹具锁死。
 */
const CORE_ROUTES = [
  { route: "/#/", name: "书架" },
  { route: "/#/book/b1", name: "书详情" },
  { route: "/#/import", name: "导入" },
  { route: "/#/services/deepseek", name: "服务页" },
];

for (const { route, name } of CORE_ROUTES) {
  test(`@csp ${name}（${route}）在评估形状 CSP（devCsp 派生）下零违例`, async ({ page }) => {
    await installCspProbe(page);
    await page.goto(route);
    await expect(page.locator("#root")).not.toBeEmpty({ timeout: 30_000 });
    // 给异步渲染（SSE/懒加载）留出违例浮出窗口。
    await page.waitForTimeout(2_000);
    const violations = await readCspViolations(page);
    const production = violations.filter((record) => !record.devOnly);
    expect(
      production,
      `${name} 出现生产面 CSP 违例（release 形状下被拦）：${JSON.stringify(violations, null, 2)}`,
    ).toEqual([]);
  });
}

test("@csp 检测器活性：人为注入的必拦脚本必须被采集（防静默恒绿）", async ({ page }) => {
  const consoleErrors: string[] = [];
  page.on("console", (message) => {
    if (message.type() === "error") consoleErrors.push(message.text().slice(0, 200));
  });
  await installCspProbe(page);
  await page.goto("/#/");
  await expect(page.locator("#root")).not.toBeEmpty({ timeout: 30_000 });
  const captured = await probeViolationCapture(page);
  const all = await page.evaluate(() =>
    JSON.stringify((window as unknown as { __inkosCspViolations?: unknown[] }).__inkosCspViolations ?? []),
  );
  console.log("PROBE_CAPTURED=", captured);
  console.log("PROBE_RECORDS=", all.slice(0, 1200));
  console.log("PROBE_CONSOLE=", JSON.stringify(consoleErrors.slice(0, 8), null, 1));
  expect(captured).toBe(true);
});
