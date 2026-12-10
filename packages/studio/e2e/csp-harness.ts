import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { Page } from "@playwright/test";

/**
 * R76/1832 号：壳内容安全策略的 e2e 评估装置。
 *
 * 壳面 CSP 在 tauri.conf.json（生产由 Tauri 注入；devCsp 仅 tauri dev 生效）。
 * Playwright e2e 跑的是浏览器 + vite dev 形态——壳策略不会作用到它。本装置
 * 把 **release 形状的 CSP**（从 tauri.conf.json 派生，单一事实源）以 meta 形态
 * 注入每个文档，并挂 `securitypolicyviolation` 采集器，让 e2e 成为施工图
 * 「设显式策略→采集违例→按来源修→零违例断言」的评估与验收面。
 *
 * 形状处理：
 * - theme-boot 内联脚本（1824 构建期注入、data-inkos-theme-boot 标记）是合法
 *   应用内联脚本——注入 meta 时把它的 sha256 加进 script-src（同 Tauri 生产
 *   形态对自身注入脚本加哈希的行为）。
 * - vite dev 专属违例（HMR 客户端 /@vite/、依赖预构建 /node_modules/.vite/、
 *   /@fs/ 的脚本面与 ws:// 连接）按指纹归类 devOnly，不进零违例断言——生产
 *   构建不含这些面；生产形态的内联白名单由 check-shell-csp --dist 审计钉住。
 */

// csp-harness.ts 位于 packages/studio/e2e/ 下——仓根为其上三级。
const REPO_ROOT = resolve(fileURLToPath(new URL("../../..", import.meta.url)));
const TAURI_CONF = resolve(REPO_ROOT, "src-tauri", "tauri.conf.json");

export interface CspViolationRecord {
  readonly directive: string;
  readonly blocked: string;
  readonly sourceFile: string;
  readonly sample: string;
  readonly line: number;
  readonly devOnly: boolean;
}

/** 对象/字符串两种 Csp 形态 → meta content 字符串。 */
export function cspDirectiveString(csp: unknown): string {
  if (typeof csp === "string") return csp;
  const map = csp as Record<string, string | string[]>;
  return Object.entries(map)
    .map(([directive, value]) => `${directive} ${Array.isArray(value) ? value.join(" ") : value}`)
    .join("; ");
}

/** 从 tauri.conf.json 派生 release 形状 CSP（单一事实源，不手写镜像）。 */
export function loadReleaseCspText(): string {
  const config = JSON.parse(readFileSync(TAURI_CONF, "utf-8")) as {
    app?: { security?: { csp?: unknown } };
  };
  const csp = config.app?.security?.csp;
  if (!csp) throw new Error("tauri.conf.json 的 app.security.csp 为空——R76 策略面缺失");
  return cspDirectiveString(csp);
}

/**
 * e2e 评估形状：conf 的 devCsp（tauri dev 同款）。
 *
 * release 形状直接注入 vite dev 形态会杀页面——React refresh preamble 是内联
 * module，被 `script-src 'self'` 拦截后 refresh 运行时缺失，React 渲染即崩
 * （#root 恒空）。devCsp 是「dev 与 release 分开」的官方形态：script/connect
 * 面放宽 dev server 源与 inline，img/font/default 与 release 同严——外源脚本、
 * 跨源资源、未知内联、被拦 API 仍咬得出。release 形状的等价钉面 =
 * `check-shell-csp --dist` 的内联白名单审计（生产构建产物）+ 真壳走查 7.x。
 */
export function loadEvaluationCspText(): string {
  const config = JSON.parse(readFileSync(TAURI_CONF, "utf-8")) as {
    app?: { security?: { devCsp?: unknown } };
  };
  const devCsp = config.app?.security?.devCsp;
  if (!devCsp) throw new Error("tauri.conf.json 的 app.security.devCsp 为空——R76 dev 形态缺失");
  return cspDirectiveString(devCsp);
}

/** sha256-base64（CSP hash 形态）。 */
function cspHash(source: string): string {
  return `'sha256-${createHash("sha256").update(source, "utf8").digest("base64")}'`;
}

/** dev 专属指纹：vite dev 客户端链在生产构建里不存在。 */
function isDevOnlyViolation(record: {
  directive: string;
  sourceFile: string;
  blocked: string;
}): boolean {
  if (record.blocked.startsWith("ws://") || record.blocked.startsWith("wss://")) return true;
  const markers = ["/@vite/", "/node_modules/.vite/", "/@fs/"];
  if (markers.some((marker) => record.sourceFile.includes(marker))) return true;
  // dev server 自身派发的脚本源（localhost 同端口）在生产是打包产物（'self'）。
  if (record.sourceFile.includes("localhost") && record.sourceFile.includes("src/main.tsx")) {
    return true;
  }
  return false;
}

/**
 * 在每个文档注入 release 形状 meta CSP（theme-boot 内联脚本 hash 白名单），
 * 并安装违例采集器到 `window.__inkosCspViolations`。
 */
export async function installCspProbe(page: Page): Promise<void> {
  const evaluationCsp = loadEvaluationCspText();
  await page.addInitScript(() => {
    const records: unknown[] = [];
    (window as unknown as { __inkosCspViolations: unknown[] }).__inkosCspViolations = records;
    document.addEventListener("securitypolicyviolation", (event) => {
      records.push({
        directive: event.violatedDirective,
        blocked: String(event.blockedURL || ""),
        sourceFile: event.sourceFile || "",
        sample: (event.sample || "").slice(0, 200),
        line: event.lineNumber ?? -1,
      });
    });
  });
  await page.route("**/*", async (route) => {
    // 只代理主文档（HTML）：API JSON / SSE 长流 / 静态资源全部直连——
    // route.fetch 会等完整响应体，SSE（text/event-stream）永不结束会挂到
    // 测试结束（"route.fetch: Test ended" 实录）。
    if (route.request().resourceType() !== "document") {
      await route.continue();
      return;
    }
    const response = await route.fetch();
    const contentType = response.headers()["content-type"] ?? "";
    if (!contentType.includes("text/html")) {
      await route.fulfill({ response });
      return;
    }
    let html = await response.text();
    // 文档自身全部内联脚本的 hash 白名单。必须全量 hash：CSP 规范规定同一指令
    // 里有 hash/nonce 源时浏览器忽略 'unsafe-inline'——只给 theme-boot 加 hash
    // 会让 devCsp 的 'unsafe-inline' 失效，React refresh preamble（内联 module）
    // 被拦，dev 形态整页崩（E1/E2 二分实证：加 hash root=0、不加 root=36897）。
    // hash 白名单按当前文档内容计算＝「本页内联全可信」——评估目标是外源脚本/
    // 跨源资源/连接面违例；内联防线的生产等价物 = check-shell-csp --dist 的
    // inline 白名单审计（dist 里只许 data-inkos-theme-boot 一枚）+ 真壳走查 7.x。
    const hashes: string[] = [];
    for (const match of html.matchAll(/<script\b[^>]*>((?:(?!<\/script>)[\s\S])*)<\/script>/g)) {
      if (match[1]?.trim()) hashes.push(cspHash(match[1]));
    }
    let cspText = evaluationCsp;
    if (hashes.length > 0) {
      const hashList = [...new Set(hashes)].join(" ");
      cspText = cspText.replace(/script-src ([^;]*)/, (whole: string, sources: string) =>
        sources.includes(hashList) ? whole : `script-src ${sources} ${hashList}`);
    }
    // 策略以 **响应头** 注入（Tauri 生产同形态）：HeadlessChrome 159 实证
    // meta-CSP 的 securitypolicyviolation 事件对动态插入元素不上报（script/img
    // 探针双双空 records）——响应头 CSP 的事件派发是标准路径。
    await route.fulfill({
      response,
      headers: {
        ...response.headers(),
        "content-security-policy": cspText,
      },
      body: html,
    });
  });
}

/** 读取本页采集到的违例，并归类 dev 专属。 */
export async function readCspViolations(page: Page): Promise<CspViolationRecord[]> {
  const raw = (await page.evaluate(() =>
    JSON.stringify((window as unknown as { __inkosCspViolations?: unknown[] }).__inkosCspViolations ?? []),
  )) as string;
  const parsed = JSON.parse(raw) as Array<Omit<CspViolationRecord, "devOnly">>;
  return parsed.map((record) => ({ ...record, devOnly: isDevOnlyViolation(record) }));
}

/**
 * 检测器活性探针（847/848 纪律：检测器须喂必红用例）：向页面注入一个必然被
 * CSP 拦截的跨源脚本，验证采集链路活着。返回该探针违例是否被捕获。
 */
export async function probeViolationCapture(page: Page): Promise<boolean> {
  // 探针用 img 面（img-src 白名单外源）。HeadlessChrome 159 实证两点：
  // ①meta-CSP 不派发 securitypolicyviolation（script/img 探针空 records）——
  //   策略必须以响应头注入（Tauri 生产同形态）；
  // ②响应头 CSP 的违例事件里 blockedURL 可能为空串——探针命中按「img-src
  //   违例增量」判定（页面自身在 devCsp 下 img-src 零违例——书架 spec 钉）。
  const baseline = (await readCspViolations(page)).filter(
    (record) => record.directive === "img-src",
  ).length;
  await page.evaluate(() => {
    const image = document.createElement("img");
    image.src = "https://csp-probe.invalid/inkos-probe.png";
    document.head.appendChild(image);
  });
  // CSP 违例报告是浏览器排队的异步任务——立即读取会空手而归，短轮询等派发。
  for (let waited = 0; waited < 3000; waited += 300) {
    await page.waitForTimeout(300);
    const current = (await readCspViolations(page)).filter(
      (record) => record.directive === "img-src",
    ).length;
    if (current > baseline) {
      return true;
    }
  }
  return false;
}
