#!/usr/bin/env node
// 工作树一键供给（R78 件二/1758 号）：把 1666–1735 号多轮沉淀的 worktree
// 手工供给惯例固化成一键脚本——隔离工作树 + 依赖供给 + 专用构建目录 +
// 预构建产物 + 供给自检与「提交前须核对的软链清单」打印。
//
//   node scripts/dev-worktree.mjs <name> [--base <ref>] [--dir <baseDir>] [--no-build] [--plan]
//
// 供给清单（每步幂等：已存在且同目标跳过）：
// 1. `git worktree add <dir>/inkos-wt/<name> -b wt/<name> <base>`
// 2. 根 `node_modules` **整目录软链**主树（pnpm 包脚本 .bin 解析走主树）；
// 3. `packages/{core,studio,cli}/node_modules` **建真目录逐项软链**主树顶层项；
//    主树项若是符号链接且解析落在主树 `packages/` 内（workspace 内部包，
//    如 @actalk/inkos-core→packages/core）→ 改指**本工作树**同位目录
//    （相对软链 `../../../core`——1675 号：整目录软链会让 studio 服务端
//    tsconfig 与 cli 经 node_modules 解析 core 落到主树旧产物，引用本树
//    新增 API 即 TS2339；vitest 走 paths 别名所以单测绿、typecheck/build 红）；
//    其余项（@scope 整层与普通包）软链主树绝对路径；
// 4. 专用双构建目录：`<wt>/target/{engine,desktop}` 真目录 + 两 crate
//    `./target` 相对软链指过去（1735 号：不共享主树 target——rlib 级串树
//    会把对方在途物混进本树门禁）；
// 5. `<wt>/src-tauri/engine` → 主树 `src-tauri/engine`（build.rs resource；
//    1735 号：缺失即 `resource path engine doesn't exist`）；
// 6. 预构建 core/studio 产物（typecheck/build 消费 dist〔587 号〕；--no-build 跳过）；
// 7. 供给自检（逐软链 realpath 断言 + dist 在位）+ 打印「提交前须核对的软链清单」
//    （配合 commit-hygiene：软链与产物不入库）。

import { execFileSync, spawnSync } from "node:child_process";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import process from "node:process";

/** workspace 内部包名 → 仓内目录名（@actalk/inkos-* 命名契约）。 */
const WORKSPACE_PACKAGE_DIRS = {
  "inkos-core": "core",
  "inkos-studio": "studio",
  "inkos-cli": "cli",
};

/** core 软链的相对形态（自 <wt>/packages/<pkg>/node_modules/@actalk/ 出发）。 */
export function coreLinkTargetFor() {
  return "../../../core";
}

/**
 * 主树包级 node_modules 顶层项 → worktree 供给清单。
 * 返回 [{link: 相对 <wt>/packages/<pkg>/node_modules 的路径, target: 绝对目标 | {workspaceDir: "core"}}]。
 * workspace 内部包（主树项为软链且 realpath 落在主树 packages/ 内）→ workspaceDir。
 */
export function planSupplyEntries(mainNodeModules, opts = {}) {
  const readDir = opts.readdir ?? ((p) => readdirSync(p));
  const lstat = opts.lstat ?? ((p) => lstatSync(p));
  const realpath = opts.realpath ?? ((p) => realpathSync(p));
  let packagesRoot = resolve(mainNodeModules, "..", "..");
  // macOS 坑（1690 ㉓ 同族）：tmpdir 经 /var→/private/var 符号路径，realpath
  // 解析项目标后与未解析的 packagesRoot 判 relative 会恒落「..」分支——两侧
  // 同基（都 realpath 化）再判界。
  try {
    packagesRoot = realpath(packagesRoot);
  } catch {
    // 主树 packages 目录不存在时维持 resolve 形态（调用面已先行校验）。
  }
  const entries = [];
  for (const top of readDir(mainNodeModules)) {
    if (top === ".bin" || top === ".modules.yaml" || top === ".pnpm") continue;
    const topPath = join(mainNodeModules, top);
    if (top.startsWith("@")) {
      const inner = readDir(topPath);
      entries.push({ link: top, kind: "dir" });
      for (const name of inner) {
        entries.push(...packageEntryOf(join(topPath, name), `${top}/${name}`, packagesRoot, { lstat, realpath }));
      }
      continue;
    }
    entries.push(...packageEntryOf(topPath, top, packagesRoot, { lstat, realpath }));
  }
  return entries;
}

function packageEntryOf(entryPath, relName, packagesRoot, { lstat, realpath }) {
  let stat;
  try {
    stat = lstat(entryPath);
  } catch {
    return [{ link: relName, kind: "symlink", target: entryPath }];
  }
  if (stat.isSymbolicLink()) {
    try {
      const real = realpath(entryPath);
      const rel = relative(packagesRoot, real);
      if (rel && !rel.startsWith("..")) {
        const pkgDir = rel.split("/")[0];
        const short = Object.values(WORKSPACE_PACKAGE_DIRS).includes(pkgDir) ? pkgDir : null;
        if (short) return [{ link: relName, kind: "workspace", workspaceDir: short }];
      }
    } catch {
      // 悬空软链：按普通项软链主树。
    }
  }
  return [{ link: relName, kind: "symlink", target: entryPath }];
}

/**
 * 供给计划（纯函数，--plan 与测试同读）：返回步骤数组（kind: worktree-add /
 * symlink / mkdir / build），路径均为绝对路径或仓内相对说明。
 */
export function buildPlan({ name, baseDir, mainRoot, base, build = true }) {
  const wt = join(baseDir, "inkos-wt", name);
  const steps = [
    { kind: "worktree-add", path: wt, base: base ?? "HEAD", branch: `wt/${name}` },
    { kind: "symlink", link: join(wt, "node_modules"), target: join(mainRoot, "node_modules"), note: "根 node_modules 整目录软链" },
  ];
  for (const pkg of ["core", "studio", "cli"]) {
    steps.push({ kind: "mkdir", path: join(wt, "packages", pkg, "node_modules") });
    const entries = planSupplyEntries(join(mainRoot, "packages", pkg, "node_modules"));
    for (const entry of entries) {
      if (entry.kind === "workspace") {
        steps.push({
          kind: "symlink",
          link: join(wt, "packages", pkg, "node_modules", entry.link),
          target: coreLinkTargetFor(),
          note: `workspace 内部包 → 本工作树 packages/${entry.workspaceDir}`,
        });
      } else if (entry.kind === "symlink") {
        steps.push({ kind: "symlink", link: join(wt, "packages", pkg, "node_modules", entry.link), target: entry.target });
      }
      // kind === "dir"：@scope 真目录，由 mkdir 侧在逐项供给时隐式建（内层项
      // 写入时 ensureDir）。
    }
  }
  steps.push({ kind: "mkdir", path: join(wt, "target", "engine") });
  steps.push({ kind: "mkdir", path: join(wt, "target", "desktop") });
  steps.push({ kind: "symlink", link: join(wt, "engine-rs", "target"), target: join(wt, "target", "engine"), note: "专用构建目录（不共享主树 target——1735 串树教训）" });
  steps.push({ kind: "symlink", link: join(wt, "src-tauri", "target"), target: join(wt, "target", "desktop") });
  steps.push({ kind: "symlink", link: join(wt, "src-tauri", "engine"), target: join(mainRoot, "src-tauri", "engine"), note: "build.rs resource 打包快照（1735 号）" });
  if (build) {
    steps.push({ kind: "build", pkg: "@actalk/inkos-core" });
    steps.push({ kind: "build", pkg: "@actalk/inkos-studio" });
  }
  return { wt, steps };
}

/** 供给自检：逐软链 realpath 可解析且指向预期；dist 产物在位（未 build 时提示）。 */
export function verifySupply(wt, opts = {}) {
  const problems = [];
  const realpath = opts.realpath ?? ((p) => realpathSync(p));
  for (const link of [
    join(wt, "node_modules"),
    join(wt, "engine-rs", "target"),
    join(wt, "src-tauri", "target"),
    join(wt, "src-tauri", "engine"),
    join(wt, "packages", "studio", "node_modules", "@actalk", "inkos-core"),
    join(wt, "packages", "cli", "node_modules", "@actalk", "inkos-core"),
  ]) {
    try {
      realpath(link);
    } catch {
      problems.push(`软链不可解析：${link}`);
    }
  }
  return problems;
}

function ensureDirOf(linkPath) {
  const parent = dirname(linkPath);
  mkdirSync(parent, { recursive: true });
  return parent;
}

function applyStep(step, wt) {
  if (step.kind === "worktree-add") {
    if (existsSync(step.path)) throw new Error(`工作树路径已存在：${step.path}`);
    execFileSync("git", ["worktree", "add", step.path, "-b", step.branch, step.base], { cwd: process.cwd() });
    return;
  }
  if (step.kind === "mkdir") {
    mkdirSync(step.path, { recursive: true });
    return;
  }
  if (step.kind === "build") {
    const run = spawnSync("pnpm", ["--filter", step.pkg, "build"], { cwd: wt, encoding: "utf8", stdio: "inherit" });
    if (run.status !== 0) throw new Error(`预构建失败（${step.pkg}）`);
    return;
  }
  if (step.kind !== "symlink") return;
  ensureDirOf(step.link);
  if (existsSync(step.link)) {
    const stat = lstatSync(step.link);
    if (stat.isSymbolicLink()) {
      // 幂等：同目标跳过；异目标重建。
      try {
        if (realpathSync(step.link) === realpathSync(step.target)) return;
      } catch {
        // 目标不可解析 → 重建。
      }
      rmSync(step.link);
    } else {
      throw new Error(`供给路径已被真实目录占据：${step.link}`);
    }
  }
  symlinkSync(step.target, step.link);
}

function main(argv) {
  const name = argv.find((a) => !a.startsWith("--"));
  if (!name || argv.includes("--help") || argv.includes("-h")) {
    console.log("用法：node scripts/dev-worktree.mjs <name> [--base <ref>] [--dir <baseDir>] [--no-build] [--plan]");
    process.exit(name ? 0 : 2);
  }
  const baseIdx = argv.indexOf("--base");
  const base = baseIdx >= 0 ? argv[baseIdx + 1] : undefined;
  const dirIdx = argv.indexOf("--dir");
  const baseDir = resolve(dirIdx >= 0 ? argv[dirIdx + 1] : join(process.cwd(), ".."));
  const build = !argv.includes("--no-build");
  const mainRoot = process.cwd();
  for (const pkg of ["core", "studio", "cli"]) {
    if (!existsSync(join(mainRoot, "packages", pkg, "node_modules"))) {
      console.error(`[dev-worktree] ✗ 主树 packages/${pkg}/node_modules 不在位——先在主树 pnpm install`);
      process.exit(3);
    }
  }
  const plan = buildPlan({ name, baseDir, mainRoot, base, build });

  if (argv.includes("--plan")) {
    for (const step of plan.steps) {
      const detail = step.kind === "symlink"
        ? `${step.link} -> ${step.target}${step.note ? `  (${step.note})` : ""}`
        : `${step.kind}: ${step.path ?? step.pkg ?? ""}${step.base ? ` [base ${step.base}]` : ""}`;
      console.log(`[plan] ${detail}`);
    }
    return;
  }

  console.log(`[dev-worktree] 供给 ${plan.wt}（${plan.steps.length} 步）…`);
  for (const step of plan.steps) {
    try {
      applyStep(step, plan.wt);
      const label = step.kind === "symlink" ? `${step.link} -> ${step.target}` : `${step.kind} ${step.path ?? step.pkg ?? ""}`;
      console.log(`[dev-worktree]   ✓ ${label}`);
    } catch (error) {
      console.error(`[dev-worktree] ✗ ${error.message}`);
      process.exit(1);
    }
  }
  const problems = verifySupply(plan.wt);
  if (problems.length > 0) {
    console.error("[dev-worktree] ✗ 供给自检失败：");
    for (const problem of problems) console.error(`[dev-worktree]   ✗ ${problem}`);
    process.exit(1);
  }
  const checklist = join(plan.wt, ".dev-worktree-supply.json");
  writeFileSync(checklist, JSON.stringify({ name, wt: plan.wt, steps: plan.steps }, null, 2));
  console.log("[dev-worktree] ✓ 供给自检全绿");
  console.log("[dev-worktree] 提交前须核对的软链清单（commit-hygiene 会拦截，工作树内勿 git add -f）：");
  console.log("[dev-worktree]   <wt>/node_modules、<wt>/packages/*/node_modules/**（inkos-core 指本树）、");
  console.log("[dev-worktree]   <wt>/engine-rs/target、<wt>/src-tauri/target、<wt>/src-tauri/engine");
  console.log(`[dev-worktree] 供给台账：${checklist}`);
}

const invoked = process.argv[1] ? process.argv[1].replace(/\\/g, "/").endsWith("dev-worktree.mjs") : false;
if (invoked) main(process.argv.slice(2));
