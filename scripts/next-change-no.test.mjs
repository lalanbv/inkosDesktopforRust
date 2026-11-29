#!/usr/bin/env node
/**
 * next-change-no.mjs 逐功能测试装置（1718 号轮；1717 号四缺陷修复的回归面）。
 *
 * 合成夹具仓库控全部变量（活体数据咬不到的边界）：两棵文档根×两代档名×
 * 两代提交标题×当日守卫×R 段表×下一号计算。自建临时 git 仓库、跑完即清、
 * 前后 tmp 目录计数对账（1669 号伪清理钩子教训）。
 *
 * 日期特性的决定性测试（量具保真）：给被测工具注入 TZ 环境变量，取一个
 * 「日历日 ≠ UTC 日」的时区（UTC-12 或 UTC+14 二者必有其一，全小时覆盖），
 * 正解=认进程时区；UTC 突变体/默认时区突变体必 miss 该日目录。任意时刻
 * 运行都有判别力，不依赖「今天恰逢两地异日」。
 *
 * 运行：pnpm change-no:test（或 node scripts/next-change-no.test.mjs）
 *   argv[2] = 被测工具路径覆盖（默认仓内 next-change-no.mjs）——供必红
 *   变异使用：对工具副本做单点变异后跑本装置，必须红且红在对应特性上
 *   （变异存活=断言没咬住，与门禁同纪律）。
 *
 * 不在 gate:ts 门禁链：被测对象是取号核查工具（非产品面），运行时机=
 * 取号纪律触发或手工；改动工具本身时必跑本装置。
 * 退出码：0=全过；1=任一特性红。与被测工具不同，本装置是门禁语义。
 */

import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const toolPath = process.argv[2] ?? join(dirname(fileURLToPath(import.meta.url)), "next-change-no.mjs");
if (!existsSync(toolPath)) {
  console.error(`被测工具不存在：${toolPath}`);
  process.exit(1);
}

// ── 日期三口径（本地默认 / UTC / 注入时区）─────────────────────────────
const pad = (n) => String(n).padStart(2, "0");
const utcToday = new Date().toISOString().slice(0, 10).replaceAll("-", "");
const dateInTz = (tz) =>
  new Intl.DateTimeFormat("en-CA", { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit" })
    .format(new Date())
    .replaceAll("-", "");
const defaultToday = dateInTz(Intl.DateTimeFormat().resolvedOptions().timeZone);
// POSIX 反号：Etc/GMT+12=UTC-12、Etc/GMT-14=UTC+14；任一时刻至少一个 ≠ UTC 日
// （UTC 时 <12 → UTC-12 落前一日；≥10 → UTC+14 落次日——两区间覆盖 24 小时）。
const shiftTz = ["Etc/GMT+12", "Etc/GMT-14"].find((tz) => dateInTz(tz) !== utcToday);
if (!shiftTz) dieEarly("找不到日历日≠UTC 的注入时区（小时覆盖论证失效）——装置缺陷");

// ── 夹具仓库 ────────────────────────────────────────────────────────────
const tmpRoot = tmpdir();
const prefix = "ncn-test-";
const countFixtureDirs = () => readdirSync(tmpRoot).filter((n) => n.startsWith(prefix)).length;
const baseline = countFixtureDirs();
const fixture = mkdtempSync(join(tmpRoot, prefix));
const results = [];
const check = (id, name, ok, detail = "") => {
  results.push({ id, name, ok, detail });
  console.log(`${ok ? "✓" : "✗"} [${id}] ${name}${ok ? "" : ` —— ${detail}`}`);
};
function dieEarly(msg) {
  console.error(msg);
  process.exit(1);
}
const die = (msg) => {
  console.error(msg);
  rmSync(fixture, { recursive: true, force: true });
  process.exit(1);
};
const git = (...args) =>
  execFileSync("git", ["-c", "user.email=t@t.invalid", "-c", "user.name=test", ...args], {
    cwd: fixture,
    encoding: "utf8",
  });
const write = (rel, content = "") => {
  const p = join(fixture, rel);
  mkdirSync(dirname(p), { recursive: true });
  writeFileSync(p, content);
};
const runTool = (env) => {
  const run = spawnSync("node", [toolPath], { cwd: fixture, encoding: "utf8", env: { ...process.env, ...env } });
  if (run.status !== 0) die(`工具异常退出 ${run.status}：${run.stderr}`);
  return run.stdout;
};
const line = (out, needle) => out.split("\n").find((l) => l.includes(needle)) ?? "（缺行）";

try {
  git("init", "-q");
  // 提交标题五形态：旧惯例编号 / 新惯例编号 / 无编号 / 句中"NNNN——"不认 / 五位溢出不认。
  write("seed.txt", "c1");
  git("add", "seed.txt");
  git("commit", "-q", "-m", "feat: 旧惯例编号标题（998号）R53 相关");
  write("seed.txt", "c2");
  git("commit", "-qam", "fix(engine-rs,core): 999——R67 版本保留与 R72 排版");
  write("seed.txt", "c3");
  git("commit", "-qam", "chore: 常规杂项不带编号");
  write("seed.txt", "c4");
  git("commit", "-qam", "docs(x): 说明文字含 1234—— 句中破折号不认");
  write("seed.txt", "c5");
  git("commit", "-qam", "feat(x): 99999——五位溢出不认");

  // 文档根两棵×档名两代（全部未提交=并行会话落档形态）：
  //   根树旧命名 100_/102_ + docs 树新命名 100号(跨树同号)/101号/110号 + 默认今日 120号。
  write(join("变更记录文档", "20260101", "100_旧甲.md"));
  write(join("变更记录文档", "20260102", "102_旧乙.md"));
  write(join("docs", "变更记录文档", "20260101", "100号-跨树同号.md"));
  write(join("docs", "变更记录文档", "20260102", "101号-新甲.md"));
  write(join("docs", "变更记录文档", "20260103", "110号-新乙.md"));
  write(join("docs", "变更记录文档", defaultToday, "120号-今日档.md"));
  // 异日目录语料（只进目录列举不进号集，使计数断言与日期无关）：
  //   UTC 日目录（docs 树）与注入时区日目录（根树，测无前缀列举形态）。
  write(join("docs", "变更记录文档", utcToday, "utc日标记.md"));
  write(join("变更记录文档", dateInTz(shiftTz), "tz日标记.md"));

  // ── 被测：默认环境跑一遍（F1/F2/F3/F4b/F5/F6）+ 注入时区跑一遍（F4a）──
  const out = runTool({});
  const tzOut = runTool({ TZ: shiftTz });

  // F1 两树并集：5 个号（100 双树同号计一枚）。
  check("F1", "两棵文档根并集计数（根树 NNN_ + docs 树 NNN号-，跨树同号计一枚）",
    out.includes("变更记录目录：5 个号"), line(out, "变更记录目录"));

  // F2 git log 双标题惯例：恰 2 个编号（旧 998 + 新 999；句中/五位不认）。
  check("F2", "git log 标题双惯例（旧（NNN号）+新 type(scope): NNNN——，句中破折号/五位溢出不认）",
    out.includes("git log：2 个"), line(out, "git log"));

  // F3 下一号=max(号集∪committed)+1 = max(120,999)+1。
  check("F3", "下一可用号计算（两源并集取最大+1）", out.includes("下一可用专项号：1000"), line(out, "下一可用"));

  // F4a 决定性日期测试：注入 TZ 后正解=列注入时区日目录，且 UTC 目录与
  // 默认时区目录（凡日历日≠注入日者）都不得出现。
  {
    const shiftDate = dateInTz(shiftTz);
    const todayLine = line(tzOut, "当日目录");
    const expectList = todayLine.includes(`${shiftDate}/tz日标记.md`);
    const wrong = [
      utcToday !== shiftDate && todayLine.includes("utc日标记.md") && `UTC 目录误列`,
      defaultToday !== shiftDate && todayLine.includes("120号-今日档.md") && `默认时区目录误列`,
    ].filter(Boolean);
    check("F4a", `注入 TZ=${shiftTz}（日历日 ${shiftDate}≠UTC ${utcToday}）认进程时区`,
      expectList && wrong.length === 0, `注入日在列=${expectList} 误列=[${wrong.join("，")}] 行=${todayLine}`);
  }

  // F4b 默认环境：本地日目录在列且带 docs/ 树前缀；UTC≠本地时 UTC 目录不列。
  {
    const todayLine = line(out, "当日目录");
    const expectList = todayLine.includes(`docs/${defaultToday}/120号-今日档.md`);
    const utcWrong = utcToday !== defaultToday && todayLine.includes("utc日标记.md");
    check("F4b", `默认环境当日目录=本地日 ${defaultToday}+docs/ 前缀`, expectList && !utcWrong,
      `本地日在列=${expectList} UTC误列=${utcWrong} 行=${todayLine}`);
  }

  // F5 并行会话守卫：未提交落档 120 进号集（docOnly 警告含 120）。
  const warnLine = line(out, "仅在目录、未在 git log");
  check("F5", "未提交落档进号集+双源差集警告", warnLine.includes("120"), warnLine);

  // F6 R 段占用表：新惯例行 R67/R72=999 + 旧惯例行 R53=998。
  const rLine = line(out, "R 段占用");
  check("F6", "R 段占用表（两代标题行都提取）",
    rLine.includes("R67=999") && rLine.includes("R72=999") && rLine.includes("R53=998"), rLine);
} catch (err) {
  die(`夹具构建/执行异常：${err.message}`);
} finally {
  rmSync(fixture, { recursive: true, force: true });
  const after = countFixtureDirs();
  if (after !== baseline) {
    results.push({ id: "F0", name: "tmp 清理对账", ok: false, detail: `残存 ${after - baseline} 个夹具目录` });
    console.error(`✗ [F0] tmp 清理对账 —— 残存 ${after - baseline} 个 ${prefix}* 目录`);
  }
}

const failed = results.filter((r) => !r.ok);
console.log(`── 逐功能 ${results.length - failed.length}/${results.length} 通过 ──`);
process.exit(failed.length > 0 ? 1 : 0);
