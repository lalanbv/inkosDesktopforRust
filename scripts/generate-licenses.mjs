#!/usr/bin/env node
// 第三方许可证清单生成（R78 件四/1759 号）：cargo-about 生成 crate 清单 +
// npm 依赖许可聚合（零新增依赖——直读 node_modules/.pnpm store 的
// package.json），合成 `docs/THIRD_PARTY_LICENSES.md` 入库。
//
//   node scripts/generate-licenses.mjs            # 全量生成
//   node scripts/generate-licenses.mjs --check    # 只校验清单指纹与锁文件一致
//
// 发版脚本（release-check.mjs）断言：清单存在且头部指纹行与两把锁文件
// （Cargo.lock / pnpm-lock.yaml）的 sha256 一致——依赖树变了清单没重生成即红。
// 1761 号复验改判据：mtime 先后顺序在全新 clone/worktree（git 检出序不定）
// 随机红，且归档/重排不动内容也误报——改**内容寻址指纹**（对齐 R72
// typography-tokens freshness 惯例），mtime 完全无关。
//
// 判定纪律：npm 面许可字段缺失 = `UNKNOWN` 显式标注（不猜、不吞）；清单
// 表按 (源, 名字) 码点序稳定排序（diff 面最小化）。

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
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
export function renderLicensesMarkdown({ npmRows, cargoSection, generatedAtIso, toolVersions, lockFingerprints }) {
  const lines = [];
  lines.push("# 第三方许可证清单（THIRD PARTY LICENSES）");
  lines.push("");
  lines.push(`> 由 \`scripts/generate-licenses.mjs\` 生成于 ${generatedAtIso}（${toolVersions}）。`);
  lines.push("> 依赖树变更后必须重生成——发版脚本断言本清单指纹头与 Cargo.lock / pnpm-lock.yaml 内容（sha256）一致。");
  if (lockFingerprints) {
    lines.push(renderFingerprintLine(lockFingerprints));
  }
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

/** 锁文件内容指纹（sha256 hex；与清单头指纹行配对）。 */
export function lockFingerprintOf(content) {
  return createHash("sha256").update(content, "utf8").digest("hex");
}

/** 清单头指纹行（checkFreshness 用同一正则读回）。 */
export function renderFingerprintLine({ cargoLockHash, pnpmLockHash }) {
  return `<!-- inkos:licenses-fingerprint cargo-lock=${cargoLockHash} pnpm-lock=${pnpmLockHash} -->`;
}

const FINGERPRINT_RE = /<!--\s*inkos:licenses-fingerprint\s+cargo-lock=([0-9a-f]{64})\s+pnpm-lock=([0-9a-f]{64})\s*-->/;

/**
 * 新鲜度校验（1761 号复验改内容指纹单源；release-check `checkLicensesFresh`
 * 薄委托同函数）：清单存在、带指纹头、且指纹与两把锁文件的 sha256 逐对一致。
 * 返回 { ok, problems }（problems 空串数组=通过；判定与红因文案单源，
 * release-check 与 --check 消费同一数组，杜绝解析器两处镜像漂移）。
 */
export function checkFreshness({ output = OUTPUT, cargoLock = CARGO_LOCK, pnpmLock = PNPM_LOCK, read = (p) => readFileSync(p, "utf-8"), hash = lockFingerprintOf, exists = existsSync } = {}) {
  if (!exists(output)) {
    return { ok: false, problems: [`第三方许可证清单不存在（先跑 node scripts/generate-licenses.mjs）：${output}`] };
  }
  let manifestText;
  try {
    manifestText = read(output);
  } catch {
    return { ok: false, problems: [`第三方许可证清单不可读：${output}`] };
  }
  const fingerprint = FINGERPRINT_RE.exec(manifestText);
  if (!fingerprint) {
    return { ok: false, problems: ["第三方许可证清单缺指纹头（旧格式清单）——重跑 node scripts/generate-licenses.mjs"] };
  }
  const problems = [];
  for (const [name, path, recorded] of [
    ["Cargo.lock", cargoLock, fingerprint[1]],
    ["pnpm-lock.yaml", pnpmLock, fingerprint[2]],
  ]) {
    if (!exists(path)) {
      return { ok: false, problems: [`锁文件不存在：${path}`] };
    }
    let actual;
    try {
      actual = hash(read(path));
    } catch {
      return { ok: false, problems: [`锁文件不可读：${path}`] };
    }
    if (actual !== recorded) {
      problems.push(`第三方许可证清单指纹与 ${name} 不符——依赖树已变，重跑 node scripts/generate-licenses.mjs`);
    }
  }
  return problems.length > 0 ? { ok: false, problems } : { ok: true, problems: [] };
}

function main(argv) {
  if (argv.includes("--check")) {
    const result = checkFreshness();
    if (!result.ok) {
      for (const problem of result.problems) {
        console.error(`[generate-licenses] ✗ ${problem}`);
      }
      process.exit(1);
    }
    console.log("[generate-licenses] ✓ 清单指纹与两把锁文件一致");
    return;
  }
  // 生成前提：两把锁在位（指纹行的数据源；缺失时如实报错不猜）。
  for (const lock of [CARGO_LOCK, PNPM_LOCK]) {
    if (!existsSync(lock)) {
      console.error(`[generate-licenses] ✗ 锁文件不存在（先 pnpm install / cargo 生成）：${lock}`);
      process.exit(3);
    }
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
    lockFingerprints: {
      cargoLockHash: lockFingerprintOf(readFileSync(CARGO_LOCK, "utf-8")),
      pnpmLockHash: lockFingerprintOf(readFileSync(PNPM_LOCK, "utf-8")),
    },
  });
  writeFileSync(OUTPUT, markdown);
  console.log(`[generate-licenses] ✓ 写入 ${OUTPUT}（npm ${npm.rows.length} 包 + cargo-about 段 + 指纹头）`);
}

const invoked = process.argv[1] ? process.argv[1].replace(/\\/g, "/").endsWith("generate-licenses.mjs") : false;
if (invoked) main(process.argv.slice(2));
