#!/usr/bin/env node
// 工作树一键供给（scripts/dev-worktree.mjs）的真文件测试（node 直跑；夹具落
// 临时目录伪造主树 node_modules 形态）。
//   node scripts/dev-worktree.test.mjs
// R78 件二/1758 号：逐项软链清单形态（@scope 真目录递归一层、workspace 内部
// 包指本树、普通项指主树绝对路径）、core 相对软链形态、双 target 与快照软链
// 计划面、verifySupply 对断链报障。
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  buildPlan,
  coreLinkTargetFor,
  planSupplyEntries,
  verifySupply,
} from "./dev-worktree.mjs";

const roots = [];
function fixtureRoot() {
  const root = mkdtempSync(join(tmpdir(), "dev-worktree-test-"));
  roots.push(root);
  return root;
}
afterAll();

function afterAll() {
  process.on("exit", () => {
    for (const root of roots) rmSync(root, { recursive: true, force: true });
  });
}

/** 伪造主树 packages/<pkg>/node_modules：@scope 真目录内层软链 + 普通真目录 + 普通软链。 */
function makeMainPkgNodeModules(mainRoot, pkg, { withWorkspaceCore = false } = {}) {
  const nodeModules = join(mainRoot, "packages", pkg, "node_modules");
  mkdirSync(nodeModules, { recursive: true });
  // 普通 workspace 内部包软链（@actalk/inkos-core → packages/core）。
  if (withWorkspaceCore) {
    // packages/core 真目录本体必须存在——悬空软链的 realpath 会抛，
    // planSupplyEntries 落「普通项」分支（主树形态亦然）。
    mkdirSync(join(mainRoot, "packages", "core"), { recursive: true });
    mkdirSync(join(nodeModules, "@actalk"), { recursive: true });
    symlinkSync(join(mainRoot, "packages", "core"), join(nodeModules, "@actalk", "inkos-core"));
  }
  // @scope 普通包（真目录形态，pnpm 布局）。
  mkdirSync(join(nodeModules, "@scope", "lib"), { recursive: true });
  writeFileSync(join(nodeModules, "@scope", "lib", "index.js"), "x");
  // 普通包真目录。
  mkdirSync(join(nodeModules, "dotenv"), { recursive: true });
  // 普通软链（指向 packages 外）。
  symlinkSync(join(tmpdir(), "somewhere-else"), join(nodeModules, "linked-tool"));
  return nodeModules;
}

function testPlanSupplyEntries() {
  const mainRoot = fixtureRoot();
  makeMainPkgNodeModules(mainRoot, "studio", { withWorkspaceCore: true });
  const entries = planSupplyEntries(join(mainRoot, "packages", "studio", "node_modules"));
  const byLink = new Map(entries.map((entry) => [entry.link, entry]));
  // workspace 内部包 → workspace 形态（后续 buildPlan 折算成相对软链指本树）。
  assert.equal(byLink.get("@actalk/inkos-core").kind, "workspace");
  assert.equal(byLink.get("@actalk/inkos-core").workspaceDir, "core");
  // @scope 真目录 + 内层普通项（指向主树绝对路径）。
  assert.equal(byLink.get("@scope").kind, "dir");
  assert.equal(byLink.get("@scope/lib").kind, "symlink");
  assert.equal(byLink.get("@scope/lib").target, join(mainRoot, "packages", "studio", "node_modules", "@scope", "lib"));
  // 普通真目录项。
  assert.equal(byLink.get("dotenv").kind, "symlink");
  assert.equal(byLink.get("dotenv").target, join(mainRoot, "packages", "studio", "node_modules", "dotenv"));
  // 普通软链（目标在 packages 外）→ 主树绝对路径形态。
  assert.equal(byLink.get("linked-tool").kind, "symlink");
  // .pnpm/.bin/.modules.yaml 不进清单。
  assert.ok(![...byLink.keys()].some((k) => k === ".pnpm" || k === ".bin" || k === ".modules.yaml"));
  console.log("✓ planSupplyEntries：workspace/普通/@scope 三形态与排除面");
}

function testCoreLinkTargetFor() {
  assert.equal(coreLinkTargetFor(), "../../../core");
  console.log("✓ coreLinkTargetFor：相对软链 ../../../core（1675 号同值）");
}

function testBuildPlan() {
  const mainRoot = fixtureRoot();
  makeMainPkgNodeModules(mainRoot, "core");
  makeMainPkgNodeModules(mainRoot, "studio", { withWorkspaceCore: true });
  makeMainPkgNodeModules(mainRoot, "cli", { withWorkspaceCore: true });
  const baseDir = fixtureRoot();
  const { wt, steps } = buildPlan({ name: "probe", baseDir, mainRoot, base: "HEAD", build: true });
  assert.equal(wt, join(baseDir, "inkos-wt", "probe"));
  const kinds = steps.map((s) => s.kind);
  assert.equal(kinds[0], "worktree-add");
  assert.ok(kinds.includes("mkdir"));
  assert.ok(kinds.includes("build"));
  assert.equal(kinds[kinds.length - 1], "build");
  // 双 target 专用目录 + 两 crate ./target 相对目标。
  const targetLinks = steps.filter((s) => s.kind === "symlink" && (s.link.endsWith("engine-rs/target") || s.link.endsWith("src-tauri/target")));
  assert.equal(targetLinks.length, 2);
  assert.ok(targetLinks.every((s) => s.target.includes(join("target", "engine")) || s.target.includes(join("target", "desktop"))));
  // 快照软链。
  const engineLink = steps.find((s) => s.kind === "symlink" && s.link.endsWith(join("src-tauri", "engine")));
  assert.ok(engineLink, "src-tauri/engine 快照软链在计划中");
  // workspace 内部包折算：studio 与 cli 的 @actalk/inkos-core 都指本树（相对软链）。
  for (const pkg of ["studio", "cli"]) {
    const link = steps.find((s) => s.kind === "symlink" && s.link === join(wt, "packages", pkg, "node_modules", "@actalk", "inkos-core"));
    assert.ok(link, `${pkg} 的 inkos-core 供给步骤在位`);
    assert.equal(link.target, "../../../core");
  }
  // --no-build 形态：无 build 步。
  const { steps: noBuild } = buildPlan({ name: "probe2", baseDir, mainRoot, build: false });
  assert.ok(!noBuild.some((s) => s.kind === "build"));
  console.log("✓ buildPlan：worktree/双 target/快照软链/workspace 折算/--no-build");
}

function testVerifySupplyReportsBrokenLink() {
  const wt = fixtureRoot();
  mkdirSync(join(wt, "packages"), { recursive: true });
  // 断链：指向不存在目标。
  symlinkSync(join(wt, "missing-target"), join(wt, "node_modules"));
  const problems = verifySupply(wt);
  assert.ok(problems.length >= 1);
  assert.ok(problems.some((p) => p.includes("node_modules")));
  console.log("✓ verifySupply：断链报障（供给自检退化即红）");
}

testPlanSupplyEntries();
testCoreLinkTargetFor();
testBuildPlan();
testVerifySupplyReportsBrokenLink();
console.log("[dev-worktree.test] 全部通过");
