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
//    包级 `node_modules/.bin` **整目录软链**主树（R107/1826 号：包脚本经 PATH
//    调 tsc/vitest/tsx——首版跳过 .bin，工作树里构建与测试全部起不来）；
// 4. 专用双构建目录：`<wt>/target/{engine,desktop}` 真目录 + 两 crate
//    `./target` 相对软链指过去（1735 号：不共享主树 target——rlib 级串树
//    会把对方在途物混进本树门禁）；
// 5. `<wt>/src-tauri/engine` → 主树 `src-tauri/engine`（build.rs resource；
//    1735 号：缺失即 `resource path engine doesn't exist`）、
//    `<wt>/src-tauri/engine-rust` → 主树同目录（产品引擎快照，同在 resources；
//    R107/1826 号：首版漏供，src-tauri crate 在工作树里 build.rs 即倒）；
// 6. 预构建 core/studio/cli 产物（typecheck/build 消费 dist〔587 号〕；--no-build 跳过）。
//    cli 也在其中（R107/1826 号第四处缺口）：`desktop-package-engine.sh`——
//    `cargo:ignored-sweep` 的前置组装——发现 `packages/cli/dist/index.js` 缺失会
//    **自己跑 `pnpm install`**；工作树的根 node_modules 是指向主树的软链，这一步
//    会把**主树**的 pnpm 状态改写成工作树路径（删工作树后主树提示从头重装——
//    1822 号追记与 1826 号各中招一次）。多建一个 cli，组装脚本走「跳过构建」分支；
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

/**
 * workspace 内部包软链的相对形态（自 <wt>/packages/<pkg>/node_modules/@actalk/ 出发
 * 指向本工作树同位目录）。R107/1826 号：带 workspaceDir——1758 号首版无参恒返回
 * `../../../core`，非 core 的 workspace 包（cli 的 @actalk/inkos-studio）被链到了
 * core（主树里它指 packages/studio）；日志备注却写着「→ 本工作树 packages/studio」。
 */
export function coreLinkTargetFor(workspaceDir = "core") {
  return `../../../${workspaceDir}`;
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
    // R107/1826 号：包级 .bin 整目录软链。1758 号首版只逐项软链顶层包、跳过
    // `.bin`——工作树里包脚本经 PATH 调 `tsc` / `vitest` / `tsx` 一律
    // `command not found`（脚本自己的预构建步与 typecheck / 测试全部跑不起来）。
    // pnpm 垫片按 `$0` 所在目录向上找同名包（`$basedir/../typescript/bin/tsc`），
    // 上级的包已逐项软链在位，整目录软链即可用。
    const mainBin = join(mainRoot, "packages", pkg, "node_modules", ".bin");
    if (existsSync(mainBin)) {
      steps.push({
        kind: "symlink",
        link: join(wt, "packages", pkg, "node_modules", ".bin"),
        target: mainBin,
        note: "包级 .bin 整目录软链（包脚本经 PATH 调 tsc/vitest/tsx）",
      });
    }
    const entries = planSupplyEntries(join(mainRoot, "packages", pkg, "node_modules"));
    for (const entry of entries) {
      if (entry.kind === "workspace") {
        steps.push({
          kind: "symlink",
          link: join(wt, "packages", pkg, "node_modules", entry.link),
          target: coreLinkTargetFor(entry.workspaceDir),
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
  steps.push({
    kind: "symlink",
    link: join(wt, "src-tauri", "engine"),
    target: join(mainRoot, "src-tauri", "engine"),
    note: "build.rs resource 打包快照（1735 号）",
  });
  // R107/1826 号：产品引擎快照 `engine-rust` 同在 tauri.conf.json 的 resources 里
  // （164 号切 Rust 引擎后加入）。1758 号首版只供 `engine`——工作树里 src-tauri
  // crate 的 cargo build / clippy / test 一律在 build.rs 倒在
  // 「resource path `engine-rust` doesn't exist」，桌面壳三条门禁在工作树里跑不了。
  // 主树没有这个目录（旧基线）时不供给，不造悬空链。`gen/` 由 tauri_build 自己
  // 生成，不需要供给。
  const mainEngineRust = join(mainRoot, "src-tauri", "engine-rust");
  if (existsSync(mainEngineRust)) {
    steps.push({
      kind: "symlink",
      link: join(wt, "src-tauri", "engine-rust"),
      target: mainEngineRust,
      note: "build.rs resource 产品引擎快照",
    });
  }
  if (build) {
    steps.push({ kind: "build", pkg: "@actalk/inkos-core" });
    steps.push({ kind: "build", pkg: "@actalk/inkos-studio" });
    // 见文件头第 6 条：cli dist 缺失会让清扫前置的组装脚本在工作树里 pnpm install。
    steps.push({ kind: "build", pkg: "@actalk/inkos" });
  }
  return { wt, steps };
}

/** 预构建形态必须自给的三件产物（组装脚本 `desktop-package-engine.sh` 的探针口径）。 */
const BUILT_ARTIFACTS = [
  ["core", "dist/index.js"],
  ["studio", "dist/index.html"],
  ["cli", "dist/index.js"],
];

/** 供给自检：逐软链 realpath 可解析且指向预期；`opts.built` 为真时另核预构建产物在位。 */
export function verifySupply(wt, opts = {}) {
  const problems = [];
  const realpath = opts.realpath ?? ((p) => realpathSync(p));
  const lstat = opts.lstat ?? ((p) => lstatSync(p));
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
  // R107/1826 号：workspace 内部包软链须指向**本工作树同位**目录。1758 号首版
  // 的自检只核 inkos-core「可解析」——错链到 core 的 inkos-studio 照样可解析，
  // 自检看不见这类错位。主树没有这条依赖时工作树也不供给，故不存在即跳过。
  const workspaceDirs = Object.values(WORKSPACE_PACKAGE_DIRS);
  for (const pkg of workspaceDirs) {
    for (const dir of workspaceDirs) {
      const link = join(wt, "packages", pkg, "node_modules", "@actalk", `inkos-${dir}`);
      try {
        lstat(link);
      } catch {
        continue;
      }
      const expected = join(wt, "packages", dir);
      let actual;
      let expectedReal;
      try {
        actual = realpath(link);
        expectedReal = realpath(expected);
      } catch {
        problems.push(`软链不可解析：${link}`);
        continue;
      }
      if (actual !== expectedReal) {
        problems.push(`workspace 内部包软链错位：${link} → ${actual}（应为本工作树 packages/${dir}）`);
      }
    }
  }
  // 包级 .bin 整目录软链：主树有才供给，故不存在即跳过；存在则必须可解析。
  for (const pkg of workspaceDirs) {
    const binLink = join(wt, "packages", pkg, "node_modules", ".bin");
    try {
      lstat(binLink);
    } catch {
      continue;
    }
    try {
      realpath(binLink);
    } catch {
      problems.push(`软链不可解析：${binLink}`);
    }
  }
  // R107/1826 号：产品引擎快照 `engine-rust`——主树有才供给，故不存在即跳过；
  // 存在则必须可解析（断链时 src-tauri crate 在 build.rs 才倒，离供给环节很远）。
  const engineRustLink = join(wt, "src-tauri", "engine-rust");
  if (lstatOrNull(lstat, engineRustLink)) {
    try {
      realpath(engineRustLink);
    } catch {
      problems.push(`软链不可解析：${engineRustLink}`);
    }
  }
  // R107/1826 号：预构建形态下三件产物必须自给——尤其 cli dist，缺了它清扫前置的
  // 组装脚本就会在工作树里 `pnpm install`（见文件头第 6 条）。--no-build 形态不核。
  if (opts.built) {
    for (const [pkg, file] of BUILT_ARTIFACTS) {
      if (!existsSync(join(wt, "packages", pkg, file))) {
        problems.push(`预构建产物缺失：packages/${pkg}/${file}（清扫前置的组装脚本会因此在工作树里触发 pnpm install）`);
      }
    }
  }
  return problems;
}

function lstatOrNull(lstat, path) {
  try {
    lstat(path);
    return true;
  } catch {
    return false;
  }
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
  const problems = verifySupply(plan.wt, { built: build });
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
  console.log("[dev-worktree]   <wt>/engine-rs/target、<wt>/src-tauri/target、<wt>/src-tauri/engine、<wt>/src-tauri/engine-rust");
  // 1826 号：台账含本机绝对路径，由仓库 .gitignore 忽略（dev-worktree.test 钉住）。
  console.log(`[dev-worktree] 供给台账（已忽略，不入库）：${checklist}`);
}

const invoked = process.argv[1] ? process.argv[1].replace(/\\/g, "/").endsWith("dev-worktree.mjs") : false;
if (invoked) main(process.argv.slice(2));
