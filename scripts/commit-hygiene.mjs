#!/usr/bin/env node
// 提交净化守卫（R78 件三/1757 号）：提交前对**暂存面**做软链与产物目录检测，
// 命中即拒绝——把 1703 号「提交净化核查必须 diff --name-only 扫软链（`target/`
// 尾斜杠 ignore 只匹配目录、专用 target 软链无尾斜杠形态照样被卷进提交）」
// 与 1741/1735 号「worktree 供给面软链须人工核对」的人工步骤机械化。
//
// 判据（全部基于路径段，非子串——`x-target/foo.ts` 合法、`target/foo.ts` 命中）：
// - **产物路径段**：`target` / `node_modules` / `dist` 任一路径段，或
//   `src-tauri/engine-rust` 段对（桌壳打包快照生成物，gitignore 看不到漂移）；
// - **软链入库**：暂存路径在 worktree 中存在且为符号链接（lstat）——本仓
//   git ls-files 零入仓软链（1757 号实查），白名单空集，命中即红；删除暂存
//   （路径已不存在）不误报。
//
//   node scripts/commit-hygiene.mjs            # 全量暂存面扫描 + 必红自检
//   node scripts/commit-hygiene.mjs --self-check-only  # 只跑必红自检（毫秒级）
//
// 检测器不在门禁链里=不存在（1641 号教训）：本脚本经 `commit-hygiene` /
// `commit-hygiene:test` 双入口入 gate:ts 常驻腿。pre-commit hook 集成备案
// （.git/hooks 不入库，装-hook 形态随 dev-worktree 轮一并裁决）。

import { execFileSync } from "node:child_process";
import { lstatSync, mkdtempSync, mkdirSync, symlinkSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

const root = process.cwd();

/** 产物路径段黑名单（路径段精确匹配）。 */
const ARTIFACT_SEGMENTS = new Set(["target", "node_modules", "dist"]);
/** 产物段对（连续两段命中即产物生成物；桌壳打包快照）。 */
const ARTIFACT_SEGMENT_PAIRS = [["src-tauri", "engine-rust"]];

/**
 * 单路径净化判定：返回非 null 的拒绝原因（净=null）。
 * opts.fsRoot / opts.lstat 供自检夹具注入（真实判定与夹具同一路径）。
 */
export function hygieneVerdict(relPath, opts = {}) {
  const segments = relPath.split("/");
  for (let i = 0; i < segments.length; i += 1) {
    if (ARTIFACT_SEGMENTS.has(segments[i])) {
      return `产物目录路径段「${segments[i]}」（${relPath}）`;
    }
    for (const [head, tail] of ARTIFACT_SEGMENT_PAIRS) {
      if (segments[i] === head && segments[i + 1] === tail) {
        return `打包快照生成物段对「${head}/${tail}」（${relPath}）`;
      }
    }
  }
  // 软链入库判定：暂存路径须在 worktree 中存在（删除暂存=D 状态路径不误报）。
  const fsRoot = opts.fsRoot ?? root;
  const lstat = opts.lstat ?? ((p) => {
    try {
      return lstatSync(p);
    } catch {
      return null;
    }
  });
  const stat = lstat(join(fsRoot, relPath));
  if (stat?.isSymbolicLink()) {
    return `符号链接入库（${relPath} → 软链不入库；worktree 供给面走 dev-worktree 脚本）`;
  }
  return null;
}

/** 读暂存面路径清单（-z 免引号转义）。 */
function stagedPaths() {
  const raw = execFileSync("git", ["diff", "--cached", "--name-only", "-z"], {
    cwd: root,
    encoding: "utf8",
    maxBuffer: 8 * 1024 * 1024,
  });
  return raw.split("\0").filter(Boolean);
}

// ── 必红自检：内联夹具走与真扫描同一条 hygieneVerdict 路径，毫秒级离线。
// 任一不符=检测器退化，本次所有绿灯结论作废（码 1）。
function runSelfCheck() {
  const cases = [
    { name: "净源码路径→绿", path: "packages/core/src/index.ts", ok: (v) => v === null },
    { name: "target 段→红", path: "engine-rs/target/debug/foo.rs", ok: (v) => v !== null && v.includes("target") },
    { name: "无尾斜杠 target 软链形态→红（1703 号）", path: "engine-rs/target", ok: (v) => v !== null },
    { name: "node_modules 段→红", path: "packages/studio/node_modules/.bin/vitest", ok: (v) => v !== null },
    { name: "dist 段→红", path: "packages/core/dist/index.js", ok: (v) => v !== null },
    { name: "src-tauri/engine-rust 段对→红", path: "src-tauri/engine-rust/static/index.html", ok: (v) => v !== null },
    { name: "合法近邻不误报（x-target 段名前缀）", path: "src/utils/x-target/index.ts", ok: (v) => v === null },
    { name: "合法近邻不误报（target-x 段名后缀）", path: "src/utils/target-x/index.ts", ok: (v) => v === null },
    { name: "软链入库→红（tmp 真实符号链接，非产物路径）", symlink: { dir: ".dev", link: "local-tools" }, path: ".dev/local-tools", ok: (v) => v !== null && v.includes("符号链接") },
  ];
  console.log(`[commit-hygiene] == 必红自检（${cases.length} 夹具） ==`);
  let failed = false;
  let tmpRoot = null;
  try {
    for (const c of cases) {
      let fsRoot;
      if (c.symlink) {
        tmpRoot = mkdtempSync(join(tmpdir(), "commit-hygiene-fixture-"));
        mkdirSync(join(tmpRoot, c.symlink.dir), { recursive: true });
        // 目标不存在也照判（软链本身即违规；悬空软链同样拒）。
        symlinkSync(join(tmpdir(), "nonexistent-target"), join(tmpRoot, c.symlink.dir, c.symlink.link));
        fsRoot = tmpRoot;
      }
      const verdict = hygieneVerdict(c.path, fsRoot ? { fsRoot } : {});
      if (c.ok(verdict)) {
        console.log(`[commit-hygiene]   ✓ ${c.name}`);
      } else {
        console.error(`[commit-hygiene]   ✗ ${c.name}——verdict=${verdict}，检测器退化，本次绿灯结论作废`);
        failed = true;
      }
    }
  } finally {
    if (tmpRoot) rmSync(tmpRoot, { recursive: true, force: true });
  }
  if (failed) process.exit(1);
}

const args = process.argv.slice(2);
if (args.includes("--self-check-only")) {
  runSelfCheck();
  process.exit(0);
}

let paths;
try {
  paths = stagedPaths();
} catch (error) {
  console.error("[commit-hygiene] ✗ git diff --cached 读取失败", error.message);
  process.exit(3);
}

const verdicts = [];
for (const path of paths) {
  const verdict = hygieneVerdict(path);
  if (verdict) verdicts.push([path, verdict]);
}

if (verdicts.length > 0) {
  console.error(`[commit-hygiene] ✗ 暂存面命中 ${verdicts.length} 处，拒绝提交：`);
  for (const [path, verdict] of verdicts) {
    console.error(`[commit-hygiene]   ✗ ${verdict}`);
  }
  console.error("[commit-hygiene] （git restore --staged <path> 摘除后重提；产物与软链不入库）");
  process.exit(1);
}
console.log(`[commit-hygiene] ✓ 暂存面 ${paths.length} 个路径全部净化（0 产物段 / 0 软链）`);
runSelfCheck();
