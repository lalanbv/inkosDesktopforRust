#!/usr/bin/env node
// 第三方许可证清单生成（scripts/generate-licenses.mjs）的纯函数测试
// （node 直跑；临时目录夹具）。
//   node scripts/generate-licenses.test.mjs
// R78 件四/1759 号：npm 聚合三形态（@scope/普通/许可缺省 UNKNOWN）、
// 合成排序稳定、新鲜度三态（缺清单红/旧于锁红/新鲜绿）。
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkFreshness, collectNpmLicenses, renderLicensesMarkdown } from "./generate-licenses.mjs";

const roots = [];
process.on("exit", () => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

function fixtureStore() {
  const root = mkdtempSync(join(tmpdir(), "generate-licenses-test-"));
  roots.push(root);
  const store = join(root, "node_modules", ".pnpm");
  const addPkg = (entry, pkgDirName, manifest) => {
    const dir = join(store, entry, "node_modules", pkgDirName);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "package.json"), JSON.stringify(manifest));
  };
  addPkg("@scope+lib@2.1.0", "@scope/lib", { name: "@scope/lib", version: "2.1.0", license: "MIT" });
  addPkg("dotenv@16.4.5", "dotenv", { name: "dotenv", version: "16.4.5", license: "BSD-2-Clause" });
  addPkg("khroma@2.1.0", "khroma", { name: "khroma", version: "2.1.0" }); // 无 license 字段 → UNKNOWN
  return { root, store };
}

function testCollectNpmLicenses() {
  const { store } = fixtureStore();
  const { rows, missingStore } = collectNpmLicenses(store);
  assert.equal(missingStore, false);
  assert.equal(rows.length, 3);
  const byName = new Map(rows.map((row) => [row.name, row]));
  assert.equal(byName.get("@scope/lib").license, "MIT");
  assert.equal(byName.get("khroma").license, "UNKNOWN");
  assert.equal(byName.get("dotenv").license, "BSD-2-Clause");
  console.log("✓ collectNpmLicenses：@scope/普通/许可缺省 UNKNOWN 三形态");
}

function testMissingStore() {
  const { missingStore, rows } = collectNpmLicenses(join(tmpdir(), "no-such-store-dir"));
  assert.equal(missingStore, true);
  assert.deepEqual(rows, []);
  console.log("✓ collectNpmLicenses：store 缺失 = missingStore 显式（不静默当空）");
}

function testRenderSortStable() {
  const markdown = renderLicensesMarkdown({
    npmRows: [
      { source: "npm", name: "zlib-pkg", version: "1.0.0", license: "Zlib", homepage: "" },
      { source: "npm", name: "alpha", version: "2.0.0", license: "MIT", homepage: "" },
      { source: "npm", name: "alpha", version: "1.0.0", license: "MIT", homepage: "" },
    ],
    cargoSection: "| crate | 版本 | 许可证 |\n| --- | --- | --- |\n| demo | 1.0 | MIT |",
    generatedAtIso: "2026-12-03T00:00:00.000Z",
    toolVersions: "cargo-about 0.9.3",
  });
  // 只取 npm 表数据行（Rust 段与表头/分隔行排除）。
  const npmSection = markdown.slice(0, markdown.indexOf("## Rust crates"));
  const tableRows = npmSection.split("\n").filter((line) => /^\| (?!-)/.test(line) && !line.includes(" 包 |"));
  // 码点序稳定：alpha 1.0.0 < alpha 2.0.0 < zlib-pkg。
  assert.deepEqual(tableRows, [
    "| alpha | 1.0.0 | MIT |",
    "| alpha | 2.0.0 | MIT |",
    "| zlib-pkg | 1.0.0 | Zlib |",
  ]);
  assert.ok(markdown.includes("## Rust crates（cargo-about）"));
  assert.ok(markdown.includes("cargo-about 0.9.3"));
  console.log("✓ renderLicensesMarkdown：码点序稳定排序 + cargo 段合成");
}

function testCheckFreshnessThreeStates() {
  const root = mkdtempSync(join(tmpdir(), "generate-licenses-fresh-"));
  roots.push(root);
  mkdirSync(join(root, "docs"), { recursive: true });
  mkdirSync(join(root, "engine-rs"), { recursive: true });
  const mtime = new Map();
  const stat = (p) => {
    const key = p.slice(root.length);
    if (!mtime.has(key)) mtime.set(key, 1_000);
    return mtime.get(key);
  };
  // ① 缺清单红。
  const missing = checkFreshness({ output: join(root, "docs", "L.md"), locks: [join(root, "Cargo.lock"), join(root, "P.lock")], stat });
  assert.equal(missing.ok, false);
  assert.ok(missing.reason.includes("清单不存在"));
  // ② 旧于锁红（任一把锁晚于清单；锁文件本体必须真实存在——exists 走真实 fs）。
  writeFileSync(join(root, "docs", "L.md"), "x");
  writeFileSync(join(root, "Cargo.lock"), "lock");
  writeFileSync(join(root, "P.lock"), "lock");
  mtime.set("/docs/L.md", 100);
  mtime.set("/Cargo.lock", 200);
  mtime.set("/P.lock", 100);
  const stale = checkFreshness({ output: join(root, "docs", "L.md"), locks: [join(root, "Cargo.lock"), join(root, "P.lock")], stat });
  assert.equal(stale.ok, false);
  assert.ok(stale.reason.includes("早于锁文件"));
  // ③ 新鲜绿（清单 ≥ 全部锁——含恰等边界：854 号「断言宽度≥变异形状」，
  //    >=/> 边界反转变异在此咬合）。
  mtime.set("/docs/L.md", 400);
  writeFileSync(join(root, "Q.lock"), "lock");
  mtime.set("/Q.lock", 400);
  const fresh = checkFreshness({ output: join(root, "docs", "L.md"), locks: [join(root, "Cargo.lock"), join(root, "P.lock"), join(root, "Q.lock")], stat });
  assert.equal(fresh.ok, true);
  console.log("✓ checkFreshness：缺清单红/旧于锁红/新鲜绿三态（含恰等边界）");
}

testCollectNpmLicenses();
testMissingStore();
testRenderSortStable();
testCheckFreshnessThreeStates();
console.log("[generate-licenses.test] 全部通过");
