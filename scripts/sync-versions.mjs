#!/usr/bin/env node
// R97（1739 号）：版本单一真源同步——根 package.json 为唯一真源，把壳的
// 两处（src-tauri/tauri.conf.json 的 version、src-tauri/Cargo.toml 的
// [package] version）同步到同一版本。幂等：已一致时零写入。
//
// 1745 号审查修复：
// - 根目录解析走 fileURLToPath（旧 `new URL(..).pathname` 不还原百分号编码，
//   仓库路径含空格/中文时 ENOENT——门禁 check-versions 腿随之假红；Windows 上
//   还会得到 `/C:/…`）。
// - 源版本严格 semver（旧 `/^\d+\.\d+\.\d+/` 只卡前缀：`2.0.0.1`/`2.0.00`/
//   `2.0.0garbage` 都被接受并写进两处壳文件）。
// - 只写内容确实变化的文件（旧形态仅 Cargo.toml 过期时也重写已一致的
//   tauri.conf.json——mtime 变、构建缓存失效）；保序写回保留 CRLF 行尾
//   （旧形态把 CRLF 文件整体改成 LF）。
// - Cargo.toml 只改 `[package]` 表内的首个 version 键（旧行首锚定正则命中
//   文件里第一个行首 `version =`——[package] 之前若还有别的表就会改错）。
// - 未知参数直接报错退出（不再静默忽略）。
// - 可导入：仅作为主模块直接执行时才跑 CLI（旧形态 import 即执行、
//   `process.exit` 把导入方进程带走）；主模块判定两侧 realpath 对齐（见
//   isMainModule 注释——首轮写法经符号链接路径调用时静默不执行）。
//
// 用法：node scripts/sync-versions.mjs [--check]
//   --check  只校验不一致即 exit 1（发版检查与门禁用），不写盘。
// 退出码：0 一致/已同步；1 不一致（--check）或版本非法；2 参数错误。
import { readFileSync, realpathSync, writeFileSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";
import { join } from "node:path";
import process from "node:process";

/** 严格 semver（无前导零；允许预发布/构建元数据）。 */
const SEMVER_STRICT =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*)(?:\.(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*))*))?(?:\+([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?$/;

const root = fileURLToPath(new URL("..", import.meta.url));

export function isValidVersion(value) {
  return typeof value === "string" && SEMVER_STRICT.test(value);
}

/** 读取三处版本（不写盘）。 */
export function readVersions(rootDir) {
  const pkgPath = join(rootDir, "package.json");
  const confPath = join(rootDir, "src-tauri", "tauri.conf.json");
  const cargoPath = join(rootDir, "src-tauri", "Cargo.toml");
  const pkgRaw = readFileSync(pkgPath, "utf-8");
  const confRaw = readFileSync(confPath, "utf-8");
  const cargoRaw = readFileSync(cargoPath, "utf-8");
  const version = JSON.parse(pkgRaw).version;
  const confVersion = JSON.parse(confRaw).version;
  const cargoVersion = packageVersionOf(cargoRaw);
  return { pkgPath, confPath, cargoPath, version, confVersion, cargoVersion, confRaw, cargoRaw };
}

/** Cargo.toml `[package]` 表内的首个 `version = "…"`（其他表的 version 键不参与）。 */
export function packageVersionOf(cargoRaw) {
  const line = packageVersionLine(cargoRaw);
  return line ? line.match(/^version\s*=\s*"([^"]*)"/)?.[1] ?? null : null;
}

function packageVersionLine(cargoRaw) {
  let inPackage = false;
  for (const line of cargoRaw.split(/\r?\n/)) {
    const table = line.match(/^\s*\[([^\]]+)\]\s*(?:#.*)?$/);
    if (table) {
      inPackage = table[1] === "package";
      continue;
    }
    if (inPackage && /^version\s*=/.test(line)) return line;
  }
  return null;
}

/** tauri.conf.json 写回文本：保序 2 空格缩进 + 尾换行，行尾跟随原文件。 */
export function renderTauriConf(confRaw, conf) {
  const eol = confRaw.includes("\r\n") ? "\r\n" : "\n";
  return JSON.stringify(conf, null, 2).replace(/\n/g, eol) + eol;
}

/** Cargo.toml 写回文本：只替换 `[package]` 表内首个 version 键的值。 */
export function renderCargoToml(cargoRaw, version) {
  const lines = cargoRaw.split(/(?<=\n)/);
  let inPackage = false;
  let replaced = false;
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    const table = line.match(/^\s*\[([^\]]+)\]\s*(?:#.*)?(\r?\n)?$/);
    if (table) {
      inPackage = table[1] === "package";
      continue;
    }
    if (inPackage && !replaced && /^version\s*=/.test(line)) {
      lines[index] = line.replace(/^(\s*version\s*=\s*)"[^"]*"/, `$1"${version}"`);
      replaced = true;
    }
  }
  if (!replaced) {
    throw new Error("Cargo.toml 的 [package] 表内未找到 version 键");
  }
  return lines.join("");
}

/** 同步计划（纯函数）：不一致清单 + 两份目标文本（内容无变化时为 null）。 */
export function planVersionSync({ version, confVersion, cargoVersion, confRaw, cargoRaw }) {
  const mismatches = [];
  if (confVersion !== version) {
    mismatches.push(`src-tauri/tauri.conf.json: ${confVersion} ≠ ${version}`);
  }
  if (cargoVersion !== version) {
    mismatches.push(`src-tauri/Cargo.toml: ${cargoVersion} ≠ ${version}`);
  }
  let confOut = null;
  let cargoOut = null;
  if (confVersion !== version) {
    const conf = JSON.parse(confRaw);
    conf.version = version;
    confOut = renderTauriConf(confRaw, conf);
  }
  if (cargoVersion !== version) {
    cargoOut = renderCargoToml(cargoRaw, version);
  }
  return { mismatches, confOut, cargoOut };
}

function parseArgs(argv) {
  const options = { checkOnly: false };
  for (const arg of argv) {
    if (arg === "--check") {
      options.checkOnly = true;
      continue;
    }
    throw new Error(`未知参数: ${arg}（可用：--check）`);
  }
  return options;
}

// 直接执行才跑 CLI（被测试 import 时不触发）。两侧都 realpath 化：Node ESM
// loader 对 import.meta.url 做符号链接解析（/tmp→/private/tmp、/var→/private/var
// 等），argv[1] 不做——不 realpath 对齐则经符号链接路径调用时守卫恒假、CLI
// 静默退出 0（1745 号变异验证咬出：与 web-server.mjs invokedDirectly 同形）。
function isMainModule() {
  if (!process.argv[1]) return false;
  try {
    return pathToFileURL(realpathSync(process.argv[1])).href === import.meta.url;
  } catch {
    return false;
  }
}

/** rootDir/errorLog/log 可注入（单测用临时根目录夹具走完整 CLI 路径）。 */
export function main(
  argv = process.argv.slice(2),
  { rootDir = root, errorLog = console.error, log = console.log } = {},
) {
  let options;
  try {
    options = parseArgs(argv);
  } catch (error) {
    errorLog(`[sync-versions] ${error.message}`);
    return 2;
  }
  let state;
  try {
    state = readVersions(rootDir);
  } catch (error) {
    errorLog(`[sync-versions] 读取版本文件失败: ${error.message}`);
    return 1;
  }
  const { version } = state;
  if (!isValidVersion(version)) {
    errorLog(`[sync-versions] 根 package.json 版本非法（须为严格 semver）: ${version}`);
    return 1;
  }
  const plan = planVersionSync(state);
  if (plan.mismatches.length === 0) {
    log(`[sync-versions] 三处版本一致: ${version}`);
    return 0;
  }
  if (options.checkOnly) {
    errorLog(`[sync-versions] 版本不一致（--check）:\n  ${plan.mismatches.join("\n  ")}`);
    return 1;
  }
  try {
    if (plan.confOut !== null) writeFileSync(state.confPath, plan.confOut, "utf-8");
    if (plan.cargoOut !== null) writeFileSync(state.cargoPath, plan.cargoOut, "utf-8");
  } catch (error) {
    errorLog(`[sync-versions] 写入失败: ${error.message}`);
    return 1;
  }
  log(
    `[sync-versions] 已同步壳版本 → ${version}（${plan.mismatches.length} 处；重跑 --check 核验；Cargo.toml 版本变更后 cargo check 会更新 Cargo.lock）`,
  );
  return 0;
}

if (isMainModule()) {
  process.exitCode = main();
}
