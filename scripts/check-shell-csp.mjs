// R76/1832 号：壳内容安全策略断言（v12 深化三「发布打包脚本加断言『策略非空』」）。
//
// 断言面（src-tauri/tauri.conf.json）：
//   1. app.security.csp 非空（csp: null = 缺口原状）；
//   2. script-src 在位且锁 'self'（首版只锁脚本源——kindling 形状）；
//   3. connect-src 放行 IPC 两源（Tauri 2 invoke 的标准源）与回环任意端口
//      （引擎地址=回环+动态端口，v20 §3.4 本仓特有点）；
//   4. devCsp 在位且比 csp 宽（dev 与 release 策略分开——v12 风险对策）。
//
// 必红自检（847/848 纪律：检测器须喂必红用例防静默恒绿）：--self-check 用
// 临时副本构造四种坏形态（csp null / 摘 script-src / 摘 IPC 源 / 摘 devCsp），
// 逐一必须红。
//
// 消费面：scripts/desktop-build-inkos.sh 尾部（壳构建链）；独立跑
// `node scripts/check-shell-csp.mjs`。
import { readFileSync, mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const CONF_PATH = resolve(
  new URL("..", import.meta.url).pathname,
  "src-tauri",
  "tauri.conf.json",
);

function checkConfig(config) {
  const failures = [];
  const security = config?.app?.security;
  const csp = security?.csp;
  if (!csp || (typeof csp !== "object" && typeof csp !== "string")) {
    failures.push("app.security.csp 缺失或为 null（壳处于无策略状态）");
    return failures;
  }
  const cspText = typeof csp === "string" ? csp : JSON.stringify(csp);
  const directiveOf = (name) => {
    if (typeof csp === "string") {
      const match = csp.match(new RegExp(`(?:^|;)${name}\\s+([^;]*)`, "i"));
      return match ? match[1].trim() : "";
    }
    const value = csp[name];
    return Array.isArray(value) ? value.join(" ") : typeof value === "string" ? value : "";
  };
  const scriptSrc = directiveOf("script-src");
  if (!scriptSrc) failures.push("script-src 指令缺失（首版范围：至少锁脚本来源）");
  else if (!scriptSrc.includes("'self'")) failures.push(`script-src 未锁 'self'：${scriptSrc}`);
  const connectSrc = directiveOf("connect-src");
  for (const required of ["ipc:", "http://ipc.localhost"]) {
    if (!connectSrc.includes(required)) {
      failures.push(`connect-src 缺 IPC 源 ${required}（缺失即 invoke 被拦）`);
    }
  }
  if (!connectSrc.includes("127.0.0.1:*") && !connectSrc.includes("localhost:*")) {
    failures.push("connect-src 未放行本机回环任意端口（引擎地址=回环+动态端口）");
  }
  const devCsp = security?.devCsp;
  if (!devCsp || (typeof devCsp !== "object" && typeof devCsp !== "string")) {
    failures.push("app.security.devCsp 缺失（dev 与 release 策略须分开——v12 风险对策）");
  } else {
    const devText = typeof devCsp === "string" ? devCsp : JSON.stringify(devCsp);
    if (devText === cspText) failures.push("devCsp 与 csp 完全相同（dev 形态须更宽以容热更新）");
  }
  return failures;
}

function runCheck(path) {
  let config;
  try {
    config = JSON.parse(readFileSync(path, "utf-8"));
  } catch (error) {
    return [`配置不可解析：${error.message}`];
  }
  return checkConfig(config);
}

const args = process.argv.slice(2);
if (args.includes("--self-check")) {
  const base = JSON.parse(readFileSync(CONF_PATH, "utf-8"));
  const bad = (mutate) => {
    const clone = JSON.parse(JSON.stringify(base));
    mutate(clone);
    return clone;
  };
  const cases = [
    ["csp=null", bad((clone) => { clone.app.security.csp = null; })],
    ["摘 script-src", bad((clone) => { delete clone.app.security.csp["script-src"]; })],
    ["摘 IPC 源", bad((clone) => { clone.app.security.csp["connect-src"] = "'self'"; })],
    ["摘 devCsp", bad((clone) => { delete clone.app.security.devCsp; })],
  ];
  let failed = false;
  for (const [name, config] of cases) {
    const dir = mkdtempSync(join(tmpdir(), "csp-self-check-"));
    const path = join(dir, "tauri.conf.json");
    writeFileSync(path, JSON.stringify(config), "utf-8");
    const failures = runCheck(path);
    rmSync(dir, { recursive: true, force: true });
    if (failures.length === 0) {
      console.error(`[check-shell-csp] ✗ 必红自检失败：坏形态「${name}」未被检出`);
      failed = true;
    } else {
      console.log(`[check-shell-csp] ✓ 坏形态「${name}」被检出（${failures.length} 条）`);
    }
  }
  process.exit(failed ? 1 : 0);
}

const failures = runCheck(CONF_PATH);

// --dist <path>：studio 构建产物的内联脚本白名单审计（生产形态零违例的等价
// 钉面——e2e 跑 dev 形态无法区分 dev/生产内联，本审计在真实 dist 上断言
// inline script 白名单只含 data-inkos-theme-boot 一枚）。
const distIdx = args.indexOf("--dist");
if (distIdx >= 0 && args[distIdx + 1]) {
  const distHtml = readFileSync(args[distIdx + 1], "utf-8");
  const inlineScripts = [
    ...distHtml.matchAll(/<script(\s[^>]*)?>/g),
  ]
    .filter((match) => !(match[1] ?? "").includes("src="));
  const unmarked = inlineScripts.filter(
    (match) => !(match[1] ?? "").includes("data-inkos-theme-boot"),
  );
  if (unmarked.length > 0) {
    failures.push(
      `dist/index.html 存在 ${unmarked.length} 枚无白名单标记的内联脚本（script-src 'self' 下必然违例；内联须走构建期插件并带 data-inkos-theme-boot 标记或改外链）`,
    );
  }
}

if (failures.length > 0) {
  console.error("[check-shell-csp] ✗ 壳内容安全策略断言失败：");
  for (const failure of failures) console.error(`  - ${failure}`);
  process.exit(1);
}
console.log("[check-shell-csp] ✓ 壳内容安全策略在位（csp 非空 / script-src 锁 self / IPC+回环源 / devCsp 分开）");
