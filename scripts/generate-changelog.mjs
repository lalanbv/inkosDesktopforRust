#!/usr/bin/env node
/**
 * R90（1728 号）：变更日志生成——从上一个发版标签起按提交类型分组，
 * 写入 CHANGELOG.md 的「未发布」段（保留既有内容）。
 *
 * 零外部依赖（沿 next-change-no.mjs 的 git log 解析惯例）：施工图原文为
 * git-cliff，本仓裁决用自写解析器——①本机未装 git-cliff 且无集中发版脚本
 * 可挂；②本仓提交标题自有惯例 `type(scope): NNNN——标题`（含中文长破折号
 * 与专项编号），git-cliff 需整套自定义 cliff.toml 才能识别，配置成本≈自写
 * 解析器；③发版操作手册（docs/RELEASE_RUNBOOK.md）记入手动执行步骤。
 *
 * 提交标题双形态：
 * - 现行 `type(scope): NNNN——标题`（type ∈ feat/fix/perf/refactor/test/
 *   docs/scripts/build/chore…，scope 可缺省）
 * - 旧式 `任意文字（NNNN 号）标题`
 *
 * 用法：`node scripts/generate-changelog.mjs [--from v1.8.0] [--to HEAD]`
 * 缺省 from = 语义化版本最末 tag（git describe 兜底排序）。
 */
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { join } from "node:path";

const repoRoot = join(import.meta.dirname, "..");
const CHANGELOG_PATH = join(repoRoot, "CHANGELOG.md");

function argOf(name, fallback) {
  const index = process.argv.indexOf(name);
  return index >= 0 ? process.argv[index + 1] : fallback;
}

function gitLog(from, to) {
  // --no-merges：合并提交不入账（fork 仓同步上游的 merge 噪声）。
  return execFileSync(
    "git",
    ["log", `${from}..${to}`, "--no-merges", "--pretty=format:%h%x09%s", "--reverse"],
    { encoding: "utf-8", maxBuffer: 32 * 1024 * 1024 },
  ).trim();
}

function latestSemverTag() {
  const tags = execFileSync("git", ["tag", "--list"], { encoding: "utf-8" })
    .split("\n")
    .map((t) => t.trim())
    .filter((t) => /^v\d+\.\d+\.\d+$/.test(t));
  if (tags.length === 0) throw new Error("仓库没有任何 v*.*.* 标签");
  const sorted = tags.sort((a, b) => {
    const [aMaj, aMin, aPat] = a.slice(1).split(".").map(Number);
    const [bMaj, bMin, bPat] = b.slice(1).split(".").map(Number);
    return aMaj - bMaj || aMin - bMin || aPat - bPat;
  });
  return sorted[sorted.length - 1];
}

/** 标题 → { type, entry }；双形态解析，未识别归 other。 */
function parseSubject(subject) {
  // 现行形态：type(scope): NNNN——标题（scope 可缺省；——为中文长破折号）。
  const modern = subject.match(
    /^([a-z]+)(?:\([^)]*\))?:\s*(\d{3,4})——\s*(.+)$/u,
  );
  if (modern) {
    return { type: modern[1].toLowerCase(), entry: `${modern[2]} ${modern[3].trim()}` };
  }
  // 旧式形态：`任意（NNNN 号）标题`——编号与「号」紧邻。
  const legacy = subject.match(/^(.*?)[（(](\d{3,4})\s*号[)）]\s*(.*)$/u);
  if (legacy) {
    const head = legacy[1].trim();
    const tail = legacy[3].trim();
    const lower = subject.toLowerCase();
    let type = "other";
    for (const [needle, value] of [
      ["fix", "fix"], ["feat", "feat"], ["docs", "docs"], ["test", "test"],
      ["perf", "perf"], ["refactor", "refactor"], ["audit", "test"],
      ["审查", "test"], ["勘误", "docs"], ["追记", "docs"],
    ]) {
      if (lower.includes(needle)) { type = value; break; }
    }
    return { type, entry: `${legacy[2]} ${tail || head}`.trim() };
  }
  return { type: "other", entry: subject };
}

const TYPE_SECTIONS = [
  ["feat", "新增能力"],
  ["perf", "性能"],
  ["fix", "缺陷修复"],
  ["refactor", "重构"],
  ["test", "测试与审查"],
  ["docs", "文档"],
  ["scripts", "工程与脚本"],
  ["build", "构建与依赖"],
  ["chore", "杂项"],
  ["other", "其他"],
];

function main() {
  const from = argOf("--from", latestSemverTag());
  const to = argOf("--to", "HEAD");
  console.log(`[changelog] 范围 ${from}..${to}`);

  const raw = gitLog(from, to);
  if (!raw) {
    console.log("[changelog] 范围内无提交——不更新 CHANGELOG.md。");
    return;
  }
  const grouped = new Map(TYPE_SECTIONS.map(([type]) => [type, []]));
  for (const line of raw.split("\n")) {
    const [hash, subject] = line.split("\t");
    if (!hash || !subject) continue;
    const { type, entry } = parseSubject(subject);
    grouped.get(type).push(`- ${entry}（\`${hash}\`）`);
  }

  const sections = [];
  for (const [type, title] of TYPE_SECTIONS) {
    const rows = grouped.get(type);
    if (rows.length === 0) continue;
    sections.push(`### ${title}\n\n${rows.join("\n")}`);
  }
  const unreleased = `## 未发布（自 ${from}）\n\n${sections.join("\n\n")}`;

  const header = `# 变更日志（CHANGELOG）\n\n> 由 \`node scripts/generate-changelog.mjs\` 从发版标签起生成「未发布」段；\n> 正式发版时把「未发布」改写为版本号与日期。本文件除未发布段外可人工编辑。\n\n`;
  const existing = existsSync(CHANGELOG_PATH)
    ? readFileSync(CHANGELOG_PATH, "utf-8")
    : "";
  const body = existing || header;
  // 未发布段置顶。索引起点操作（regex lookahead 在「既有英文 Unreleased 段」
  // 边界上曾产生双段插入——首跑实证），逻辑：
  // - 已有「## 未发布」→ 从该行起替换到下一个 "\n## " 顶层段之前；
  // - 没有 → 插到第一个 "\n## " 顶层段之前（保留既有头部与历史段）。
  const start = body.indexOf("## 未发布");
  let next;
  if (start >= 0) {
    const restFromStart = body.slice(start);
    const endOffset = restFromStart.slice(1).indexOf("\n## ");
    const end = endOffset === -1 ? body.length : start + 1 + endOffset;
    next = `${body.slice(0, start)}${unreleased}\n${body.slice(end)}`;
  } else {
    const firstSection = body.indexOf("\n## ");
    next = firstSection === -1
      ? `${body}${body.endsWith("\n") ? "" : "\n"}${unreleased}\n`
      : `${body.slice(0, firstSection)}\n${unreleased}\n${body.slice(firstSection)}`;
  }
  writeFileSync(CHANGELOG_PATH, next);
  const total = Array.from(grouped.values()).reduce((sum, rows) => sum + rows.length, 0);
  console.log(`[changelog] 已写入 CHANGELOG.md 未发布段：${total} 条（自 ${from}）`);
}

main();
