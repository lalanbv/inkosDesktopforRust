#!/usr/bin/env node
// 第三方许可证清单生成（scripts/generate-licenses.mjs）的纯函数测试
// （node 直跑；临时目录夹具）。
//   node scripts/generate-licenses.test.mjs
// R78 件四/1759 号：npm 聚合三形态（@scope/普通/许可缺省 UNKNOWN）、
// 合成排序稳定、新鲜度指纹四态（缺清单红/缺指纹头红/双锁不匹配各自独立红/新鲜绿）。
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkFreshness, collectNpmLicenses, lockFingerprintOf, renderFingerprintLine, renderLicensesMarkdown } from "./generate-licenses.mjs";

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
  // 指纹头：传入 lockFingerprints 时清单带指纹行（checkFreshness 读回判定
  // 的数据源）；缺省不插行（旧测试夹具兼容）。
  const withFingerprint = renderLicensesMarkdown({
    npmRows: [],
    cargoSection: "| demo | 1.0 | MIT |",
    generatedAtIso: "2026-12-03T00:00:00.000Z",
    toolVersions: "cargo-about 0.9.3",
    lockFingerprints: { cargoLockHash: "a".repeat(64), pnpmLockHash: "b".repeat(64) },
  });
  assert.ok(
    withFingerprint.includes(renderFingerprintLine({ cargoLockHash: "a".repeat(64), pnpmLockHash: "b".repeat(64) })),
    "清单须带指纹头行",
  );
  assert.ok(!markdown.includes("inkos:licenses-fingerprint"), "缺省不插指纹行");
  console.log("✓ renderLicensesMarkdown：码点序稳定排序 + cargo 段合成 + 指纹头行");
}

function testCheckFreshnessThreeStates() {
  const root = mkdtempSync(join(tmpdir(), "generate-licenses-fresh-"));
  roots.push(root);
  mkdirSync(join(root, "docs"), { recursive: true });
  mkdirSync(join(root, "engine-rs"), { recursive: true });
  const manifestPath = join(root, "docs", "L.md");
  const cargoLock = join(root, "Cargo.lock");
  const pnpmLock = join(root, "P.lock");
  const writeManifest = (cargoLockHash, pnpmLockHash) =>
    writeFileSync(manifestPath, `# L\n\n${renderFingerprintLine({ cargoLockHash, pnpmLockHash })}\n`);
  // ① 缺清单红。
  const missing = checkFreshness({ output: manifestPath, cargoLock, pnpmLock });
  assert.equal(missing.ok, false);
  assert.ok(missing.problems[0].includes("清单不存在"));
  // ② 旧格式清单（无指纹头）红——mtime 判据时代的合法形态现在必须重生成。
  writeFileSync(manifestPath, "x");
  writeFileSync(cargoLock, "cargo-v1");
  writeFileSync(pnpmLock, "pnpm-v1");
  const noHeader = checkFreshness({ output: manifestPath, cargoLock, pnpmLock });
  assert.equal(noHeader.ok, false);
  assert.ok(noHeader.problems[0].includes("缺指纹头"));
  // ③ 指纹不匹配红（Cargo.lock 内容已变；两把锁各自独立判定）。
  writeManifest(lockFingerprintOf("cargo-v0"), lockFingerprintOf("pnpm-v1"));
  const stale = checkFreshness({ output: manifestPath, cargoLock, pnpmLock });
  assert.equal(stale.ok, false);
  assert.equal(stale.problems.length, 1);
  assert.ok(stale.problems[0].includes("指纹与 Cargo.lock 不符"));
  // ④ 锁内容变但清单同步重生成=新鲜绿（真实 sha256 hash 路径）。
  writeManifest(lockFingerprintOf("cargo-v1"), lockFingerprintOf("pnpm-v1"));
  const fresh = checkFreshness({ output: manifestPath, cargoLock, pnpmLock });
  assert.equal(fresh.ok, true);
  assert.deepEqual(fresh.problems, []);
  // ⑤ 两把锁各自独立：第二把不匹配时第一条仍红 + 第一条恢复后仍报第二条
  //    （854 号「断言宽度≥变异形状」——单数漏配与双数漏配都咬）。
  writeManifest(lockFingerprintOf("cargo-v1"), lockFingerprintOf("pnpm-v0"));
  const pnpmStale = checkFreshness({ output: manifestPath, cargoLock, pnpmLock });
  assert.equal(pnpmStale.ok, false);
  assert.ok(pnpmStale.problems[0].includes("指纹与 pnpm-lock.yaml 不符"));
  console.log("✓ checkFreshness：缺清单红/缺指纹头红/双锁指纹不匹配各自独立红/新鲜绿");
}

testCollectNpmLicenses();
testMissingStore();
testRenderSortStable();
testCheckFreshnessThreeStates();
console.log("[generate-licenses.test] 全部通过");
