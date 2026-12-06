#!/usr/bin/env node
/**
 * R120 批一（1791 号）：pi 运行时防回退守卫——弃用包名单与同族多链检测。
 *
 * 背景（v19 专题 §3，A 级证据）：pi 双包 548 号（R30）已迁移 @mariozechner→
 * @earendil-works 并出清旧包，688 号上游 2.0 合并「代码取 2.0 侧」把迁移整体
 * 铺回——合并前旧作用域引用 0、合并后 29、现在 41 个文件，旧作用域两包
 * （registry 弃用终版 0.73.1，2026-05-07）与新作用域 1.6.0 双链并存七周无守卫。
 * 这是合并漏保真一族的依赖作用域形态；守卫先于批二迁移落地。
 *
 * 检测面（三处出现点 + 一个家族面）：
 *   1. manifests：根与 packages 下各包的 package.json 的 dependencies/devDependencies/
 *      optionalDependencies/peerDependencies/overrides/pnpm.overrides 六段键名。
 *   2. 锁文件 importers 段：各 importer 的依赖键名（抓「改清单忘 install」漂移）。
 *   3. 锁文件 packages/snapshots 段：弃用包 name@version 条目（含 deprecated 标记）。
 *   4. 家族链数：pi-agent-core / pi-ai / pi-telemetry 三族在锁文件的
 *      scope@version 去重集合——任一族超过基线登记=装了两份。
 *
 * 基线 scripts/deprecated-deps-baseline.json（值级锚定，与实际严格相等）：
 *   - 实际 ⊄ 基线（新出现点/新版本/链数上升）→ 红；
 *   - 基线 ⊄ 实际（批二迁移收缩后忘刷新）→ 红（基线过期）；
 *   - 刷新=手动 `node scripts/audit-deprecated-deps.mjs --update`（唯一合法收缩通道，
 *     model-catalog-baseline 同型）。批二迁移后基线须收缩到全空。
 *
 * 自检（每次运行先跑，走同一解析/比对路径——847 号「检测器活着」惯例）：
 *   必红夹具 scripts/fixtures/audit-deprecated-deps/{fixture-package.json,
 *   fixture-lock.yaml} 必须各咬出预期 findings；空基线 vs 非空实际、空实际 vs
 *   非空基线两向必须判红。自检不过=检测器退化，先于真实扫描作废（exit 2）。
 *
 * 退出码：0 全清；1 有 findings；2 自检失败（检测器退化）；4 基线缺失（先 --update）。
 * 静态 ~0.2s 零依赖零联网，--fast 亦跑（gate:ts 常驻腿）。
 */
import { readFileSync, writeFileSync, existsSync, readdirSync, statSync } from "node:fs";
import { join, dirname, relative } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = join(here, "..");
const BASELINE_PATH = join(repoRoot, "scripts", "deprecated-deps-baseline.json");
const FIXTURE_MANIFEST = join(repoRoot, "scripts", "fixtures", "audit-deprecated-deps", "fixture-package.json");
const FIXTURE_LOCK = join(repoRoot, "scripts", "fixtures", "audit-deprecated-deps", "fixture-lock.yaml");

// 弃用名单：registry 原文（v19 专题 §3.1）——「please use @earendil-works/pi-*
// instead going forward」，最后一版 0.73.1 发布于 2026-05-07。批二迁移后此名单
// 保持不变：名单=弃用事实（registry 状态），基线=本仓出现面（迁移进度）。
const DEPRECATED_NAMES = ["@mariozechner/pi-agent-core", "@mariozechner/pi-ai"];
// 家族面：按去 scope 包名聚合锁文件多链（「同一家族不得装两份」）。
const FAMILY_NAMES = ["pi-agent-core", "pi-ai", "pi-telemetry"];

const MANIFEST_SECTIONS = [
  "dependencies",
  "devDependencies",
  "optionalDependencies",
  "peerDependencies",
  "overrides",
];

/** 解析单个 package.json：返回弃用包出现点 [{ name, section }]。 */
export function scanManifest(rawText, relPath) {
  const doc = JSON.parse(rawText);
  const found = [];
  const collect = (section, obj) => {
    if (!obj || typeof obj !== "object") return;
    for (const key of Object.keys(obj)) {
      // overrides 键允许 name@range 选择器形态（"undici@7" 同型），前缀匹配。
      for (const dep of DEPRECATED_NAMES) {
        if (key === dep || key.startsWith(`${dep}@`)) {
          found.push({ name: dep, section, where: relPath });
        }
      }
    }
  };
  for (const section of MANIFEST_SECTIONS) collect(section, doc[section]);
  collect("pnpm.overrides", doc?.pnpm?.overrides);
  return found;
}

/**
 * 行级解析 pnpm-lock.yaml（零依赖，route-parity 同型的文本扫描）：
 * 返回 { lockImporters: {importer: names[]}, lockPackages: [name@version],
 *        familyVersions: {family: [scope@version]} }。
 * - importers 段：importer 键 2 空格缩进（如 `  packages/core:`），依赖键 6 空格
 *   （段内的 dependencies:/devDependencies: 是 4 空格子节标题，不会误当 importer）；
 * - packages/snapshots 段：条目键 2 空格缩进 `name@version[(peers)...]:`，
 *   版本捕获到首个 `(` 前（两段去重后同 scope@version 只计一次）。
 * 锁文件条目自带的 `deprecated:` 标记是 registry 事实的派生面，弃用名单才是
 * 真源（registry 原文维护），不重复解析标记。
 */
export function scanLock(rawText) {
  const lockImporters = {};
  const lockPackages = new Set();
  const familyVersions = {};
  for (const f of FAMILY_NAMES) familyVersions[f] = new Set();

  let section = null;
  let importer = null;
  for (const line of rawText.split("\n")) {
    const sectionMatch = line.match(/^([a-zA-Z]+):\s*$/);
    if (sectionMatch) {
      section = sectionMatch[1];
      importer = null;
      continue;
    }
    if (!section) continue;

    if (section === "importers") {
      // importer 键：2 空格、不带 @version 尾。
      const imp = line.match(/^ {2}(\S[^:]*):\s*$/);
      if (imp) {
        importer = imp[1].replace(/^['"]|['"]$/g, "");
        continue;
      }
      const dep = line.match(/^ {6}'?([^':]+)'?:\s*$/);
      if (dep && importer) {
        const name = dep[1];
        if (DEPRECATED_NAMES.includes(name)) {
          (lockImporters[importer] ??= []).push(name);
        }
      }
      continue;
    }

    if (section === "packages" || section === "snapshots") {
      // 条目键：2 空格 `'name@version(peers)':`。
      const key = line.match(/^ {2}'?([^' :]+)':?\s*$/);
      if (key) {
        const m = key[1].match(/^((?:@[a-z0-9.-]+\/)?[a-z0-9][a-z0-9.-]*)@([0-9][^(:]*)/);
        if (m) {
          const [, name, version] = m;
          const family = FAMILY_NAMES.find((f) => name === f || name.endsWith(`/${f}`));
          if (family) familyVersions[family].add(`${name}@${version}`);
          if (DEPRECATED_NAMES.includes(name)) {
            lockPackages.add(`${name}@${version}`);
          }
        }
      }
    }
  }
  const sortedFamilies = {};
  for (const f of FAMILY_NAMES) sortedFamilies[f] = [...familyVersions[f]].sort();
  return {
    lockImporters: Object.fromEntries(Object.entries(lockImporters).map(([k, v]) => [k, [...v].sort()])),
    lockPackages: [...lockPackages].sort(),
    familyVersions: sortedFamilies,
  };
}

/** 汇总实际扫描面 → 与基线同构的 actual 对象。 */
export function collectActual() {
  const manifests = {};
  const rootPkg = "package.json";
  const manifestPaths = [rootPkg];
  const packagesDir = join(repoRoot, "packages");
  for (const name of readdirSync(packagesDir)) {
    const p = join(packagesDir, name, "package.json");
    if (statSync(join(packagesDir, name)).isDirectory() && existsSync(p)) {
      manifestPaths.push(relative(repoRoot, p));
    }
  }
  for (const rel of manifestPaths) {
    const found = scanManifest(readFileSync(join(repoRoot, rel), "utf-8"), rel);
    const names = [...new Set(found.map((f) => f.name))].sort();
    if (names.length > 0) manifests[rel] = names;
  }
  const lock = scanLock(readFileSync(join(repoRoot, "pnpm-lock.yaml"), "utf-8"));
  return { manifests, ...lock };
}

/** 严格相等比对（值级锚定，双向红）。返回 findings 字符串数组。 */
export function compareWithBaseline(actual, baseline) {
  const findings = [];
  // 归一化：实际面允许只含部分维度（scanLock 单独喂入时无 manifests），
  // 缺省维度按空集比对——空 vs 非空照常咬红，不因缺字段崩。
  const aManifests = actual.manifests ?? {};
  const bManifests = baseline.manifests ?? {};
  const aImporters = actual.lockImporters ?? {};
  const bImporters = baseline.lockImporters ?? {};
  const aLockPackages = actual.lockPackages ?? [];
  const bLockPackages = baseline.lockPackages ?? [];
  const aFamilies = actual.familyVersions ?? {};
  const bFamilies = baseline.familyVersions ?? {};

  const manifestKeys = new Set([...Object.keys(aManifests), ...Object.keys(bManifests)]);
  for (const key of [...manifestKeys].sort()) {
    const a = aManifests[key];
    const b = bManifests[key];
    if (a && !b) {
      findings.push(`新出现弃用包声明 ${a.join("、")} @ ${key}（基线无此出现点）`);
    } else if (!a && b) {
      findings.push(`基线过期 @ ${key}：${b.join("、")} 已不在清单（跑 --update 收缩）`);
    } else if (JSON.stringify(a) !== JSON.stringify(b)) {
      findings.push(`弃用包声明漂移 @ ${key}：实际 [${a?.join("、")}] ≠ 基线 [${b?.join("、")}]`);
    }
  }
  const importerKeys = new Set([...Object.keys(aImporters), ...Object.keys(bImporters)]);
  for (const key of [...importerKeys].sort()) {
    const a = aImporters[key];
    const b = bImporters[key];
    if (a && !b) {
      findings.push(`锁文件 importer 出现弃用包 ${a.join("、")} @ ${key}（基线无此出现点）`);
    } else if (!a && b) {
      findings.push(`基线过期 @ 锁文件 ${key}：${b.join("、")} 已不在（跑 --update 收缩）`);
    } else if (JSON.stringify(a) !== JSON.stringify(b)) {
      findings.push(`锁文件 importer 漂移 @ ${key}：实际 [${a?.join("、")}] ≠ 基线 [${b?.join("、")}]`);
    }
  }
  for (const key of [...new Set([...aLockPackages, ...bLockPackages])].sort()) {
    const inA = aLockPackages.includes(key);
    const inB = bLockPackages.includes(key);
    if (inA && !inB) findings.push(`锁文件新增弃用包条目 ${key}（基线未登记）`);
    if (!inA && inB) findings.push(`基线过期：锁文件条目 ${key} 已不存在（跑 --update 收缩）`);
  }
  const families = new Set([...Object.keys(aFamilies), ...Object.keys(bFamilies)]);
  for (const family of [...families].sort()) {
    const a = aFamilies[family] ?? [];
    const b = bFamilies[family] ?? [];
    if (JSON.stringify(a) !== JSON.stringify(b)) {
      findings.push(`家族 ${family} 链集合漂移：实际 [${a.join("、") || "空"}] ≠ 基线 [${b.join("、") || "空"}]（装两份即红）`);
    }
  }
  return findings;
}

function writeBaseline(actual) {
  const doc = {
    _comment:
      "R120 批一（1791 号）：pi 运行时防回退守卫基线——值级锚定，与实际严格相等（双向红）。" +
      "只许经 `node scripts/audit-deprecated-deps.mjs --update` 从实际扫描面刷新（model-catalog-baseline 同型）。" +
      "批二作用域迁移后此基线须收缩到全空；任何新增出现点/链数上升=红。",
    manifests: actual.manifests,
    lockImporters: actual.lockImporters,
    lockPackages: actual.lockPackages,
    familyVersions: actual.familyVersions,
  };
  writeFileSync(BASELINE_PATH, `${JSON.stringify(doc, null, 2)}\n`);
  console.log(`[deprecated-deps] 基线已刷新 → scripts/deprecated-deps-baseline.json`);
}

// ───────────────────────── 自检（走同一解析/比对路径） ─────────────────────────

function failSelfCheck(msg) {
  console.error(`[deprecated-deps] ✗ 自检失败（检测器退化）：${msg}`);
  process.exit(2);
}

function assertHas(findings, needle, label) {
  if (!findings.some((f) => f.includes(needle))) {
    failSelfCheck(`${label} 未咬出含「${needle}」的 finding；实际输出：${JSON.stringify(findings)}`);
  }
}

function runSelfChecks() {
  const emptyBaseline = { manifests: {}, lockImporters: {}, lockPackages: [], familyVersions: {} };

  // ① 必红夹具一：manifest 声明两种形态（dependencies + overrides 键）。
  const mFound = scanManifest(readFileSync(FIXTURE_MANIFEST, "utf-8"), "fixture-package.json");
  if (mFound.length !== 2) failSelfCheck(`夹具 manifest 预期 2 处出现点，实得 ${mFound.length}`);
  const mFindings = compareWithBaseline(
    { manifests: { "fixture-package.json": [...new Set(mFound.map((f) => f.name))].sort() }, lockImporters: {}, lockPackages: [], familyVersions: {} },
    emptyBaseline,
  );
  assertHas(mFindings, "新出现弃用包声明", "夹具 manifest");

  // ② 必红夹具二：锁文件三段（importer 键 / packages 条目+deprecated 标记 /
  // snapshots 峰后缀键）+ pi-ai 两链并存（家族面必红=「装两份」真实形态）；
  // pi-agent-core packages+snapshots 两段同版本去重后必须只计 1。
  const lockActual = scanLock(readFileSync(FIXTURE_LOCK, "utf-8"));
  if (lockActual.lockPackages.length !== 2) {
    failSelfCheck(`夹具锁文件预期 2 条弃用条目，实得 ${JSON.stringify(lockActual.lockPackages)}`);
  }
  if (lockActual.familyVersions["pi-ai"].length !== 2) {
    failSelfCheck(`夹具锁文件预期 pi-ai 两链，实得 ${JSON.stringify(lockActual.familyVersions["pi-ai"])}`);
  }
  if (lockActual.familyVersions["pi-agent-core"].length !== 1) {
    failSelfCheck(`夹具锁文件 pi-agent-core 两段同版本应去重为 1，实得 ${JSON.stringify(lockActual.familyVersions["pi-agent-core"])}`);
  }
  const lockFindings = compareWithBaseline(lockActual, emptyBaseline);
  assertHas(lockFindings, "锁文件新增弃用包条目", "夹具锁文件");
  assertHas(lockFindings, "家族 pi-ai 链集合漂移", "夹具锁文件家族面");
  assertHas(lockFindings, "锁文件 importer 出现弃用包", "夹具锁文件 importer 面");

  // ③ 两向必红：空基线 vs 非空实际（新出现点）已由 ①② 咬；此处咬反方向
  // ——基线有而实际无=基线过期（批二收缩后忘刷新也必须红）。
  const staleFindings = compareWithBaseline(
    { manifests: {}, lockImporters: {}, lockPackages: [], familyVersions: {} },
    { manifests: {}, lockImporters: {}, lockPackages: ["@mariozechner/pi-ai@0.73.1"], familyVersions: {} },
  );
  assertHas(staleFindings, "基线过期：锁文件条目", "空实际 vs 非空基线");
}

// ───────────────────────────────── main ─────────────────────────────────

const args = process.argv.slice(2);
const wantsUpdate = args.includes("--update");

runSelfChecks();
console.log("[deprecated-deps] 自检 3/3 过（检测器活）");

const actual = collectActual();
if (wantsUpdate) {
  writeBaseline(actual);
  process.exit(0);
}

if (!existsSync(BASELINE_PATH)) {
  console.error(`[deprecated-deps] 基线缺失：${BASELINE_PATH}——先跑 --update 从实际扫描面生成。`);
  process.exit(4);
}

const baseline = JSON.parse(readFileSync(BASELINE_PATH, "utf-8"));
const findings = compareWithBaseline(actual, baseline);
if (findings.length > 0) {
  console.error(`[deprecated-deps] ✗ ${findings.length} 项 findings：`);
  for (const f of findings) console.error(`  - ${f}`);
  console.error("[deprecated-deps] 处置：新增出现点=迁移回退（先查合并面）；基线过期=跑 --update 收缩。");
  process.exit(1);
}
console.log(
  `[deprecated-deps] ✓ 全清：manifest 出现点 ${Object.keys(actual.manifests).length} 处 / 锁文件弃用条目 ${actual.lockPackages.length} 条 / 家族链 ${Object.entries(actual.familyVersions).map(([k, v]) => `${k}:${v.length}`).join("、")}（=基线）`,
);
