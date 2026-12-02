#!/usr/bin/env node
// 第三方许可证清单生成（R78 件四/1759 号）：cargo-about 生成 crate 清单 +
// npm 依赖许可聚合（零新增依赖——直读 node_modules/.pnpm store 的
// package.json），合成 `docs/THIRD_PARTY_LICENSES.md` 入库。
//
//   node scripts/generate-licenses.mjs            # 全量生成
//   node scripts/generate-licenses.mjs --check    # 只校验清单与锁文件新鲜度
//
// 发版脚本（release-check.mjs）断言：清单存在且 mtime 不早于两把锁文件
// （Cargo.lock / pnpm-lock.yaml）——依赖树变了清单没重生成即红。
//
// 判定纪律：npm 面许可字段缺失 = `UNKNOWN` 显式标注（不猜、不吞）；清单
// 表按 (源, 名字) 码点序稳定排序（diff 面最小化）。

import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const root = process.cwd();
const OUTPUT = join(root, "docs", "THIRD_PARTY_LICENSES.md");
const CARGO_LOCK = join(root, "engine-rs", "Cargo.lock");
const PNPM_LOCK = join(root, "pnpm-lock.yaml");

/** npm 面：遍历 .pnpm store 读每包 package.json 的 name/version/license。 */
export function collectNpmLicenses(storeDir, opts = {}) {
  const readDir = opts.readdir ?? ((p) => readdirSync(p));
  const readText = opts.readText ?? ((p) => readFileSync(p, "utf-8"));
  const exists = opts.exists ?? existsSync;
  const rows = new Map();
  let entries;
  try {
    entries = readDir(storeDir).filter((n) => !n.startsWith("."));
  } catch {
    return { rows: [], missingStore: true };
  }
  for (const entry of entries) {
    // 条目形态 `<name>+<scope-part>@<ver>_<peerhash>` 或 `pkg@ver`——不猜名，
    // 直读 store 内 node_modules/<真实目录>/package.json。
    const innerRoot = join(storeDir, entry, "node_modules");
    let inner;
    try {
      inner = readDir(innerRoot);
    } catch {
      continue;
    }
    for (const pkgDir of inner) {
      // @scope 命名空间目录递归一层（store 内层形态 node_modules/@scope/<pkg>）。
      const pkgDirs = pkgDir.startsWith("@")
        ? readDir(join(innerRoot, pkgDir)).map((name) => `${pkgDir}/${name}`)
        : [pkgDir];
      for (const dir of pkgDirs) {
        const manifestPath = join(innerRoot, dir, "package.json");
        if (!exists(manifestPath)) continue;
        let manifest;
        try {
          manifest = JSON.parse(readText(manifestPath));
        } catch {
          continue;
        }
        if (!manifest || typeof manifest.name !== "string" || typeof manifest.version !== "string") continue;
        const key = `${manifest.name}@${manifest.version}`;
        if (rows.has(key)) continue;
        rows.set(key, {
          source: "npm",
          name: manifest.name,
          version: manifest.version,
          license: typeof manifest.license === "string" && manifest.license.trim() ? manifest.license.trim() : "UNKNOWN",
          homepage: typeof manifest.homepage === "string" ? manifest.homepage : "",
        });
      }
    }
  }
  return { rows: [...rows.values()], missingStore: false };
}

/** cargo 面：cargo-about generate（engine-rs/licenses.hbs 模板驱动，stdout=markdown 段）。 */
export function collectCargoLicenses({ cargoAboutBin = "cargo-about", root: workspaceRoot = join(root, "engine-rs"), template = "licenses.hbs", exec = (cmd, args, cwd) => execFileSync(cmd, args, { cwd, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 }) } = {}) {
  const output = exec(cargoAboutBin, ["generate", template], workspaceRoot);
  return { output };
}

/** 合成 markdown（行按 (source,name,version) 码点序稳定排序）。 */
export function renderLicensesMarkdown({ npmRows, cargoSection, generatedAtIso, toolVersions }) {
  const lines = [];
  lines.push("# 第三方许可证清单（THIRD PARTY LICENSES）");
  lines.push("");
  lines.push(`> 由 \`scripts/generate-licenses.mjs\` 生成于 ${generatedAtIso}（${toolVersions}）。`);
  lines.push("> 依赖树变更后必须重生成——发版脚本断言本清单 mtime 不早于 Cargo.lock 与 pnpm-lock.yaml。");
  lines.push("");
  const sortedNpm = [...npmRows].sort((a, b) =>
    a.source === b.source ? (a.name === b.name ? (a.version < b.version ? -1 : 1) : a.name < b.name ? -1 : 1) : a.source < b.source ? -1 : 1,
  );
  lines.push(`## npm 依赖（${sortedNpm.length} 包）`);
  lines.push("");
  lines.push("| 包 | 版本 | 许可证 |");
  lines.push("| --- | --- | --- |");
  for (const row of sortedNpm) {
    lines.push(`| ${row.name} | ${row.version} | ${row.license} |`);
  }
  lines.push("");
  lines.push("## Rust crates（cargo-about）");
  lines.push("");
  lines.push(cargoSection.trim());
  lines.push("");
  return lines.join("\n") + "\n";
}

/** 新鲜度校验：清单存在且 mtime 不早于两把锁文件。 */
export function checkFreshness({ output = OUTPUT, locks = [CARGO_LOCK, PNPM_LOCK], now = Date.now, stat = (p) => statSync(p).mtimeMs, exists = existsSync } = {}) {
  if (!exists(output)) return { ok: false, reason: `清单不存在（先跑 node scripts/generate-licenses.mjs）：${output}` };
  const licensesMtime = stat(output);
  for (const lock of locks) {
    if (!exists(lock)) return { ok: false, reason: `锁文件不存在：${lock}` };
    if (stat(lock) > licensesMtime) {
      return { ok: false, reason: `清单早于锁文件 ${lock}——依赖树已变，重跑 node scripts/generate-licenses.mjs` };
    }
  }
  void now;
  return { ok: true };
}

function main(argv) {
  if (argv.includes("--check")) {
    const result = checkFreshness();
    if (!result.ok) {
      console.error(`[generate-licenses] ✗ ${result.reason}`);
      process.exit(1);
    }
    console.log("[generate-licenses] ✓ 清单存在且不早于两把锁文件");
    return;
  }
  // cargo 面（cargo-about 需模板与 about.toml；缺工具时如实报错）。
  let cargoSection;
  try {
    const { output } = collectCargoLicenses();
    cargoSection = output;
  } catch (error) {
    console.error("[generate-licenses] ✗ cargo-about 生成失败（cargo install cargo-about 安装后重试）");
    console.error(String(error.message ?? error).slice(0, 400));
    process.exit(3);
  }
  const npm = collectNpmLicenses(join(root, "node_modules", ".pnpm"));
  if (npm.missingStore) {
    console.error("[generate-licenses] ✗ node_modules/.pnpm 不在位——先 pnpm install");
    process.exit(3);
  }
  const cargoAboutVersion = (() => {
    try {
      return execFileSync("cargo-about", ["--version"], { encoding: "utf8" }).trim();
    } catch {
      return "cargo-about ?";
    }
  })();
  const markdown = renderLicensesMarkdown({
    npmRows: npm.rows,
    cargoSection,
    generatedAtIso: new Date().toISOString(),
    toolVersions: `cargo-about ${cargoAboutVersion.replace(/^cargo-about\s*/, "")}`,
  });
  writeFileSync(OUTPUT, markdown);
  console.log(`[generate-licenses] ✓ 写入 ${OUTPUT}（npm ${npm.rows.length} 包 + cargo-about 段）`);
}

const invoked = process.argv[1] ? process.argv[1].replace(/\\/g, "/").endsWith("generate-licenses.mjs") : false;
if (invoked) main(process.argv.slice(2));
