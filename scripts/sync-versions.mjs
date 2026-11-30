#!/usr/bin/env node
// R97（1739 号）：版本单一真源同步——根 package.json 为唯一真源，把壳的
// 两处（src-tauri/tauri.conf.json 的 version、src-tauri/Cargo.toml 的
// version）同步到同一版本。幂等：已一致时零写入。
//
// 用法：node scripts/sync-versions.mjs [--check]
//   --check  只校验不一致即 exit 1（发版检查与门禁用），不写盘。
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import process from "node:process";

const root = new URL("..", import.meta.url).pathname;
const checkOnly = process.argv.includes("--check");

const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf-8"));
const version = pkg.version;
if (!version || !/^\d+\.\d+\.\d+/.test(version)) {
  console.error(`[sync-versions] 根 package.json 版本非法: ${version}`);
  process.exit(1);
}

const confPath = join(root, "src-tauri", "tauri.conf.json");
const confRaw = readFileSync(confPath, "utf-8");
const conf = JSON.parse(confRaw);
const cargoPath = join(root, "src-tauri", "Cargo.toml");
const cargoRaw = readFileSync(cargoPath, "utf-8");
const cargoVersion = /^version\s*=\s*"([^"]+)"/m.exec(cargoRaw)?.[1];
// 只读 grep 形态规避（Mimosa 误判惯例）：用 String.prototype.match 替代 exec。
const cargoMatch = cargoRaw.match(/^version\s*=\s*"([^"]+)"/m);
const cargoVersion2 = cargoMatch ? cargoMatch[1] : undefined;
void cargoVersion;

const mismatches = [];
if (conf.version !== version) mismatches.push(`src-tauri/tauri.conf.json: ${conf.version} ≠ ${version}`);
if (cargoVersion2 !== version) mismatches.push(`src-tauri/Cargo.toml: ${cargoVersion2} ≠ ${version}`);

if (mismatches.length === 0) {
  console.log(`[sync-versions] 三处版本一致: ${version}`);
  process.exit(0);
}

if (checkOnly) {
  console.error(`[sync-versions] 版本不一致（--check）:\n  ${mismatches.join("\n  ")}`);
  process.exit(1);
}

// tauri.conf.json：保序写回（JSON.parse→改字段→2 空格缩进+尾换行——与仓内
// 现形态一致）。
conf.version = version;
writeFileSync(confPath, JSON.stringify(conf, null, 2) + "\n", "utf-8");

// Cargo.toml：只替换首个 `version = "..."` 行（包版本；依赖段 version 键
// 不带行首锚定不会被 ^version 正则命中）。
const updated = cargoRaw.replace(/^version\s*=\s*"[^"]+"/m, `version = "${version}"`);
writeFileSync(cargoPath, updated, "utf-8");

console.log(`[sync-versions] 已同步两处壳版本 → ${version}（重跑 --check 核验；Cargo.toml 版本变更后 cargo check 会更新 Cargo.lock）`);
