#!/usr/bin/env node
// 工作树一键供给（scripts/dev-worktree.mjs）的真文件测试（node 直跑；夹具落
// 临时目录伪造主树 node_modules 形态）。
//   node scripts/dev-worktree.test.mjs
// R78 件二/1758 号：逐项软链清单形态（@scope 真目录递归一层、workspace 内部
// 包指本树、普通项指主树绝对路径）、core 相对软链形态、双 target 与快照软链
// 计划面、verifySupply 对断链报障。
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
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
function makeMainPkgNodeModules(mainRoot, pkg, { withWorkspaceCore = false, withWorkspaceStudio = false } = {}) {
  const nodeModules = join(mainRoot, "packages", pkg, "node_modules");
  mkdirSync(nodeModules, { recursive: true });
  // 包级 .bin（pnpm 垫片目录；主树形态恒有）。
  mkdirSync(join(nodeModules, ".bin"), { recursive: true });
  // 普通 workspace 内部包软链（@actalk/inkos-core → packages/core）。
  if (withWorkspaceCore) {
    // packages/core 真目录本体必须存在——悬空软链的 realpath 会抛，
    // planSupplyEntries 落「普通项」分支（主树形态亦然）。
    mkdirSync(join(mainRoot, "packages", "core"), { recursive: true });
    mkdirSync(join(nodeModules, "@actalk"), { recursive: true });
    symlinkSync(join(mainRoot, "packages", "core"), join(nodeModules, "@actalk", "inkos-core"));
  }
  // 非 core 的 workspace 内部包（@actalk/inkos-studio → packages/studio；主树 cli 的真实形态）。
  if (withWorkspaceStudio) {
    mkdirSync(join(mainRoot, "packages", "studio"), { recursive: true });
    mkdirSync(join(nodeModules, "@actalk"), { recursive: true });
    symlinkSync(join(mainRoot, "packages", "studio"), join(nodeModules, "@actalk", "inkos-studio"));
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
  // R107/1826 号：非 core 的 workspace 内部包须指向同位目录（首版恒返回 core）。
  assert.equal(coreLinkTargetFor("studio"), "../../../studio");
  console.log("✓ coreLinkTargetFor：相对软链随 workspace 目录（core 缺省值不变）");
}

function testBuildPlan() {
  const mainRoot = fixtureRoot();
  // 主树的 gitignore 输入：产品引擎快照目录（主树形态恒有；旧基线可能没有）。
  mkdirSync(join(mainRoot, "src-tauri", "engine-rust"), { recursive: true });
  makeMainPkgNodeModules(mainRoot, "core");
  makeMainPkgNodeModules(mainRoot, "studio", { withWorkspaceCore: true });
  makeMainPkgNodeModules(mainRoot, "cli", { withWorkspaceCore: true, withWorkspaceStudio: true });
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
  // R107/1826 号：产品引擎快照 engine-rust 同在 tauri resources——1758 号首版漏供，
  // src-tauri crate 在工作树里 build.rs 即倒（resource path `engine-rust` doesn't exist）。
  const engineRustLink = steps.find((s) => s.kind === "symlink" && s.link === join(wt, "src-tauri", "engine-rust"));
  assert.ok(engineRustLink, "src-tauri/engine-rust 快照软链在计划中");
  assert.equal(engineRustLink.target, join(mainRoot, "src-tauri", "engine-rust"));
  // workspace 内部包折算：studio 与 cli 的 @actalk/inkos-core 都指本树（相对软链）。
  for (const pkg of ["studio", "cli"]) {
    const link = steps.find((s) => s.kind === "symlink" && s.link === join(wt, "packages", pkg, "node_modules", "@actalk", "inkos-core"));
    assert.ok(link, `${pkg} 的 inkos-core 供给步骤在位`);
    assert.equal(link.target, "../../../core");
  }
  // R107/1826 号：非 core 的 workspace 内部包折算到**同位**目录——首版恒折算到
  // core，cli 的 @actalk/inkos-studio 在工作树里解析成 core。
  const studioLink = steps.find((s) => s.kind === "symlink" && s.link === join(wt, "packages", "cli", "node_modules", "@actalk", "inkos-studio"));
  assert.ok(studioLink, "cli 的 inkos-studio 供给步骤在计划中");
  assert.equal(studioLink.target, "../../../studio");
  assert.ok(studioLink.note.includes("packages/studio"), "备注与实际目标一致");
  // R107/1826 号：包级 .bin 整目录软链——首版跳过 .bin，工作树里 tsc/vitest/tsx
  // 全部 command not found（预构建步与 typecheck / 测试都起不来）。
  for (const pkg of ["core", "studio", "cli"]) {
    const binLink = steps.find((s) => s.kind === "symlink" && s.link === join(wt, "packages", pkg, "node_modules", ".bin"));
    assert.ok(binLink, `${pkg} 的 .bin 供给步骤在计划中`);
    assert.equal(binLink.target, join(mainRoot, "packages", pkg, "node_modules", ".bin"));
  }
  // 主树没有 .bin 时不供给（不造悬空链）；别的包照常供给。
  rmSync(join(mainRoot, "packages", "core", "node_modules", ".bin"), { recursive: true });
  const { wt: wt3, steps: withoutBin } = buildPlan({ name: "probe3", baseDir, mainRoot, build: false });
  const binLinkOf = (wt, pkg) => withoutBin.find((s) => s.kind === "symlink" && s.link === join(wt, "packages", pkg, "node_modules", ".bin"));
  assert.equal(binLinkOf(wt3, "core"), undefined, "主树无 .bin 的包不供给");
  assert.ok(binLinkOf(wt3, "studio"), "主树有 .bin 的包照常供给");
  // 主树没有 engine-rust（旧基线）时不供给（不造悬空链）。
  rmSync(join(mainRoot, "src-tauri", "engine-rust"), { recursive: true });
  const { wt: wt4, steps: withoutEngineRust } = buildPlan({ name: "probe4", baseDir, mainRoot, build: false });
  assert.equal(
    withoutEngineRust.find((s) => s.kind === "symlink" && s.link === join(wt4, "src-tauri", "engine-rust")),
    undefined,
    "主树无 engine-rust 时不供给",
  );
  // --no-build 形态：无 build 步。
  const { steps: noBuild } = buildPlan({ name: "probe2", baseDir, mainRoot, build: false });
  assert.ok(!noBuild.some((s) => s.kind === "build"));
  // R107/1826 号（第四处缺口）：预构建须含 cli——`desktop-package-engine.sh`
  // （清扫前置组装）发现 packages/cli/dist/index.js 缺失会自己 pnpm install，
  // 在根 node_modules 软链主树的工作树里等于改写主树的 pnpm 状态。
  const built = steps.filter((s) => s.kind === "build").map((s) => s.pkg);
  assert.deepEqual(built, ["@actalk/inkos-core", "@actalk/inkos-studio", "@actalk/inkos"], "预构建含 cli，且排在 core/studio 之后");
  console.log("✓ buildPlan：worktree/双 target/快照软链/workspace 折算/预构建含 cli/--no-build");
}

function testVerifySupplyReportsMissingBuiltArtifacts() {
  const wt = fixtureRoot();
  // 不带 built：不核产物（--no-build 形态与既有夹具不受影响）。
  assert.deepEqual(
    verifySupply(wt).filter((p) => p.includes("预构建产物缺失")),
    [],
    "未要求预构建的形态不核产物",
  );
  // 预构建形态：三件产物缺失逐个报障，cli 那条点明后果。
  const missing = verifySupply(wt, { built: true }).filter((p) => p.includes("预构建产物缺失"));
  assert.equal(missing.length, 3, `三件产物缺失须各报一条：${JSON.stringify(missing)}`);
  assert.ok(missing.some((p) => p.includes("packages/cli/dist/index.js") && p.includes("pnpm install")), "cli 缺失须点明会触发 pnpm install");
  // 补齐三件：不再报。
  for (const [pkg, file] of [["core", "dist/index.js"], ["studio", "dist/index.html"], ["cli", "dist/index.js"]]) {
    mkdirSync(join(wt, "packages", pkg, "dist"), { recursive: true });
    writeFileSync(join(wt, "packages", pkg, file), "x");
  }
  assert.deepEqual(
    verifySupply(wt, { built: true }).filter((p) => p.includes("预构建产物缺失")),
    [],
    "三件产物齐备后不再报",
  );
  console.log("✓ verifySupply：预构建产物缺失报障（cli 缺失=会在工作树里触发 pnpm install）");
}

function testVerifySupplyReportsBrokenEngineRustLink() {
  const wt = fixtureRoot();
  mkdirSync(join(wt, "src-tauri"), { recursive: true });
  // 未供给（主树旧基线没有这个目录）时不报障。
  assert.ok(!verifySupply(wt).some((p) => p.includes("engine-rust")), "未供给的 engine-rust 不报");
  // 断链形态（主树快照目录已不在而工作树链未重建）。
  symlinkSync(join(wt, "gone", "engine-rust"), join(wt, "src-tauri", "engine-rust"));
  const problems = verifySupply(wt).filter((p) => p.includes("engine-rust"));
  assert.equal(problems.length, 1, `engine-rust 断链须报障：${JSON.stringify(verifySupply(wt))}`);
  console.log("✓ verifySupply：产品引擎快照 engine-rust 断链报障（未供给时不报）");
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

function testVerifySupplyReportsMisdirectedWorkspaceLink() {
  const wt = fixtureRoot();
  for (const dir of ["core", "studio"]) mkdirSync(join(wt, "packages", dir), { recursive: true });
  const scope = join(wt, "packages", "cli", "node_modules", "@actalk");
  mkdirSync(scope, { recursive: true });
  const link = join(scope, "inkos-studio");
  // 只看「workspace 内部包错位」这一类报障——自检首段的其余可解析性要求另有夹具。
  const misdirected = () => verifySupply(wt).filter((p) => p.includes("软链错位"));
  // 错链（1758 号首版形态）：指到 core——可解析，旧自检放行。
  symlinkSync("../../../core", link);
  const problems = misdirected();
  assert.equal(problems.length, 1, `错链须报障：${JSON.stringify(verifySupply(wt))}`);
  assert.ok(problems[0].includes("inkos-studio") && problems[0].includes("packages/studio"), problems[0]);
  rmSync(link);
  // 正确形态：指本工作树 packages/studio——不再报障。
  symlinkSync("../../../studio", link);
  assert.deepEqual(misdirected(), []);
  console.log("✓ verifySupply：workspace 内部包错链报障（指同位目录后放行）");
}

function testVerifySupplyReportsBrokenPackageBinLink() {
  const wt = fixtureRoot();
  mkdirSync(join(wt, "packages", "studio", "node_modules"), { recursive: true });
  // 断链形态的包级 .bin（主树 .bin 已不在而工作树链未重建）。
  symlinkSync(join(wt, "gone", ".bin"), join(wt, "packages", "studio", "node_modules", ".bin"));
  const problems = verifySupply(wt).filter((p) => p.includes(".bin"));
  assert.equal(problems.length, 1, `.bin 断链须报障：${JSON.stringify(verifySupply(wt))}`);
  // 没有 .bin 的包不报障（主树无 .bin 时工作树不供给）。
  assert.ok(!verifySupply(wt).some((p) => p.includes(".bin") && p.includes(join("packages", "cli"))), "未供给 .bin 的包不报障");
  console.log("✓ verifySupply：包级 .bin 断链报障（未供给的包不报）");
}

function testSupplyLedgerIsIgnored() {
  // R107/1826 号（第五处）：供给台账是脚本写在工作树根的本机清单（含绝对路径）——
  // 不被 .gitignore 匹配时每个工作树都多一个未跟踪文件，git add -A 即入库。
  const repoRoot = fileURLToPath(new URL("..", import.meta.url));
  const ledger = ".dev-worktree-supply.json";
  const result = spawnSync("git", ["-C", repoRoot, "check-ignore", "-q", "--no-index", ledger], {
    encoding: "utf8",
  });
  assert.equal(
    result.status,
    0,
    `供给台账 ${ledger} 须被仓库 .gitignore 忽略（git check-ignore status=${result.status}）`,
  );
  console.log("✓ 供给台账被仓库 .gitignore 忽略（git check-ignore）");
}

testPlanSupplyEntries();
testCoreLinkTargetFor();
testBuildPlan();
testVerifySupplyReportsBrokenLink();
testVerifySupplyReportsMisdirectedWorkspaceLink();
testVerifySupplyReportsBrokenPackageBinLink();
testVerifySupplyReportsBrokenEngineRustLink();
testVerifySupplyReportsMissingBuiltArtifacts();
testSupplyLedgerIsIgnored();
console.log("[dev-worktree.test] 全部通过");
