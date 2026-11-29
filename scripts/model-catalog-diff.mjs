#!/usr/bin/env node
/**
 * R81（1727 号）：模型卡数据外源化守卫——开发期对照脚本（**不进运行时**）。
 *
 * 数据源：OpenRouter 公开模型目录（免鉴权）的**带日期瘦身快照**
 * （`scripts/fixtures/model-catalog/openrouter-snapshot.json`，`--fetch` 现场拉取
 * 派生，勿手改；门禁腿离线读快照跑）。
 *
 * 对照范围：**官方原生端点八家**（VENDOR_MAP）——聚合/网关型端点
 * （githubCopilot/bailian/infiniai/siliconcloud 等）的 contextWindowTokens 是
 * 网关限值语义，与 OR 上游原生窗口天然不同，不对照（输出为「无法对照」计数，
 * 按施工图风险对策「目录覆盖不到的如实列为无法对照」）。
 *
 * 三类对照：
 * - contextMismatch（红，可基线豁免）：匹配到目录且窗口 ≠ OR `context_length`。
 * - missingInCatalog（红，可基线豁免）：该厂商在目录有模型但本仓 id 匹配不到
 *   （目录下架/改名）。
 * - notInPreset（**仅提示**，不进退出码）：目录该厂商有而预设未收录的新模型。
 *
 * 匹配规则：OR id 剥 vendor 前缀与 `:variant` 段后 === 本仓 id（大小写敏感；
 * 日期后缀变体不自动匹配——避免 `gemini-2.5-flash` 误配 `…-flash-lite`）。
 *
 * 基线 `scripts/model-catalog-baseline.json`（**只许收缩**，值级锚定）：
 * - contextMismatch 条目 `{ repo, catalog, reason }`：双锚——本仓值 ≠ 基线.repo
 *   （有人改了窗口值未走裁决）或 OR 当前值 ≠ 基线.catalog（上游变了需重裁）任一
 *   成立即红。改一个窗口值即红=必红夹具本体。
 * - missingInCatalog 条目 `{ reason }`：目录重新出现该 id 即基线过期红。
 *
 * 退出码：0 全清；1 有未登记差异/基线过期；4 无快照（先 `--fetch`）。
 */
import { readdirSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = join(here, "..");
const ENDPOINTS_DIR = join(repoRoot, "packages", "core", "src", "llm", "providers", "endpoints");
const SNAPSHOT_PATH = join(repoRoot, "scripts", "fixtures", "model-catalog", "openrouter-snapshot.json");
const BASELINE_PATH = join(repoRoot, "scripts", "model-catalog-baseline.json");

/** 官方原生端点 → OpenRouter vendor 前缀（其余 endpoint = 无法对照，跳过）。 */
const VENDOR_MAP = {
  google: "google/",
  openai: "openai/",
  anthropic: "anthropic/",
  mistral: "mistralai/",
  xai: "x-ai/",
  deepseek: "deepseek/",
  moonshot: "moonshotai/",
  minimax: "minimax/",
};

async function fetchSnapshot() {
  const response = await fetch("https://openrouter.ai/api/v1/models");
  if (!response.ok) {
    console.error(`[model-catalog] 拉取失败：HTTP ${response.status}`);
    process.exit(4);
  }
  const raw = await response.json();
  const list = Array.isArray(raw?.data) ? raw.data : [];
  const slim = list.map((m) => ({ id: m.id, name: m.name, context_length: m.context_length }));
  const doc = {
    _comment:
      "R81/1727：OpenRouter 公开模型目录快照（scripts/model-catalog-diff.mjs --fetch 现场派生，勿手改；离线门禁腿读本文件）。",
    source: "https://openrouter.ai/api/v1/models",
    fetchedAt: new Date().toISOString().slice(0, 10),
    count: slim.length,
    models: slim,
  };
  writeFileSync(SNAPSHOT_PATH, `${JSON.stringify(doc, null, 2)}\n`);
  console.log(`[model-catalog] 快照已更新：${slim.length} 个模型 → scripts/fixtures/model-catalog/openrouter-snapshot.json`);
}

function loadSnapshot() {
  if (!existsSync(SNAPSHOT_PATH)) {
    console.error("[model-catalog] 快照缺失——先跑 `node scripts/model-catalog-diff.mjs --fetch` 拉取（外网）。");
    process.exit(4);
  }
  const doc = JSON.parse(readFileSync(SNAPSHOT_PATH, "utf-8"));
  const byTail = new Map();
  for (const m of doc.models ?? []) {
    const tail = m.id.split("/").slice(1).join("/").split(":")[0];
    if (!byTail.has(tail)) byTail.set(tail, { id: m.id, context_length: m.context_length });
  }
  return { doc, byTail };
}

/** 解析 endpoint 文件：首个 `id: "…"` 为 endpoint id；models 条目（正则容忍数字分隔符 `_`）。 */
function parseEndpointFile(path) {
  const src = readFileSync(path, "utf-8");
  const idMatch = src.match(/\n  id: "([^"]+)"/);
  if (!idMatch) return null;
  const endpointId = idMatch[1];
  const models = [];
  const entryRe =
    /\{ id: "([^"]+)", maxOutput: ([\d_]+), contextWindowTokens: ([\d_]+)/g;
  let m;
  while ((m = entryRe.exec(src))) {
    models.push({ id: m[1], contextWindowTokens: Number(m[3].replaceAll("_", "")) });
  }
  return { endpointId, models };
}

async function main() {
  if (process.argv.includes("--fetch")) {
    await fetchSnapshot();
  }
  const writeBaseline = process.argv.includes("--write-baseline");
  if (writeBaseline) {
    runOffline({ writeBaseline: true });
    return;
  }
  runOffline();
}

function runOffline(options = {}) {
  let writeBaselineSkeletonAfterRun = options.writeBaseline === true;
  const { doc, byTail } = loadSnapshot();
  const baseline = existsSync(BASELINE_PATH)
    ? JSON.parse(readFileSync(BASELINE_PATH, "utf-8"))
    : { _comment: "R81/1727：模型卡对照基线——已裁决差异（值级锚定，只许收缩）。", contextMismatch: {}, missingInCatalog: {} };
  const baselineContext = baseline.contextMismatch ?? {};
  const baselineMissing = baseline.missingInCatalog ?? {};

  const files = readdirSync(ENDPOINTS_DIR).filter((f) => f.endsWith(".ts") && f !== "custom.ts");
  const contextMismatch = [];
  const missingInCatalog = [];
  const skipped = [];
  const baselineContextHit = new Set();
  const baselineMissingHit = new Set();
  const infoLines = [];

  for (const file of files) {
    const parsed = parseEndpointFile(join(ENDPOINTS_DIR, file));
    if (!parsed) continue;
    const { endpointId, models } = parsed;
    const vendorPrefix = VENDOR_MAP[endpointId];
    if (!vendorPrefix) {
      skipped.push(`${file}（${endpointId}）`);
      continue;
    }
    // 目录尾段按小写建索引（与运行时 lookupModel 的大小写不敏感比对同语义；
    // minimax 预设的 MiniMax-M3 ↔ 目录 minimax-m3 即此形态）。
    const catalogForVendor = new Map();
    for (const m of doc.models ?? []) {
      if (m.id.startsWith(vendorPrefix)) {
        const tail = m.id.split("/").slice(1).join("/").split(":")[0];
        if (!catalogForVendor.has(tail.toLowerCase())) {
          catalogForVendor.set(tail.toLowerCase(), { tail, context_length: m.context_length });
        }
      }
    }
    const matchedCatalogTails = new Set();

    for (const model of models) {
      const catalogEntry = catalogForVendor.get(model.id.toLowerCase());
      const key = `${endpointId}:${model.id}`;
      if (!catalogEntry) {
        // R79 基线命中 = 已裁决（目录下架仍服务存量）；未命中 = 未登记红。
        const baselineEntry = baselineMissing[key];
        if (baselineEntry !== undefined) {
          baselineMissingHit.add(key);
          continue;
        }
        missingInCatalog.push({ endpointId, file, modelId: model.id, repoValue: model.contextWindowTokens });
        continue;
      }
      const catalogLength = catalogEntry.context_length;
      matchedCatalogTails.add(catalogEntry.tail.toLowerCase());
      matchedCatalogTails.add(model.id.toLowerCase());
      if (catalogLength === model.contextWindowTokens) {
        if (baselineContext[key] !== undefined) baselineContextHit.add(key);
        continue;
      }
      const entry = baselineContext[key];
      if (entry) {
        baselineContextHit.add(key);
        // 值级锚定：repo 值被改动或上游 catalog 变了 → 基线失效红
        if (entry.repo !== model.contextWindowTokens) {
          contextMismatch.push({
            endpointId, file, modelId: model.id,
            repoValue: model.contextWindowTokens, catalogValue: catalogLength,
            note: `基线失效：本仓值 ${model.contextWindowTokens} ≠ 基线裁决值 ${entry.repo}（窗口值被改动未走裁决）`,
          });
        } else if (entry.catalog !== catalogLength) {
          contextMismatch.push({
            endpointId, file, modelId: model.id,
            repoValue: model.contextWindowTokens, catalogValue: catalogLength,
            note: `基线失效：OR 目录值 ${catalogLength} ≠ 基线锚定值 ${entry.catalog}（上游更新，需重新裁决）`,
          });
        }
        continue;
      }
      contextMismatch.push({
        endpointId, file, modelId: model.id,
        repoValue: model.contextWindowTokens, catalogValue: catalogLength,
      });
    }

    // notInPreset（仅提示）：目录该厂商有而预设未收录（剥 variant 段后）
    let infoCount = 0;
    for (const [lowerTail, { tail, context_length }] of catalogForVendor) {
      if (matchedCatalogTails.has(lowerTail)) continue;
      infoCount += 1;
      if (infoCount <= 10) {
        infoLines.push(`[info]   - ${endpointId}: ${vendorPrefix}${tail} (${context_length})`);
      }
    }
    if (infoCount > 0) {
      console.log(`[info] ${endpointId}：目录有 ${infoCount} 个预设未收录的模型（仅提示，随窗口轮人工评估）：`);
      for (const line of infoLines.splice(-Math.min(infoCount, 10))) console.log(line);
    }
  }

  // 基线只许收缩：基线条目在本轮对照中完全未命中 → 过期红
  const staleBaseline = [];
  for (const key of Object.keys(baselineContext)) {
    if (!baselineContextHit.has(key)) staleBaseline.push(`contextMismatch: ${key}`);
  }
  for (const key of Object.keys(baselineMissing)) {
    if (!baselineMissingHit.has(key)) staleBaseline.push(`missingInCatalog: ${key}`);
  }

  // ── 汇总输出 ──
  console.log(`[model-catalog] 快照 ${doc.fetchedAt}（${doc.count} 模型）；官方原生端点对照=${Object.keys(VENDOR_MAP).join(",")}；无法对照（跳过）=${skipped.length} 个 endpoint`);
  console.log(`[model-catalog] contextMismatch 未登记=${contextMismatch.filter((d) => !d.note).length} 基线失效=${contextMismatch.filter((d) => d.note).length} missingInCatalog 未登记=${missingInCatalog.length} 基线过期=${staleBaseline.length}`);

  let failed = false;
  const unregisteredContext = contextMismatch.filter((d) => !d.note);
  if (unregisteredContext.length > 0) {
    failed = true;
    console.log(`[model-catalog] ✗ 窗口值与目录不一致（${unregisteredContext.length}，登记基线或对齐修正）：`);
    for (const d of unregisteredContext.slice(0, 40)) {
      console.log(`  - ${d.endpointId}/${d.modelId}: repo=${d.repoValue} catalog=${d.catalogValue}`);
    }
  }
  for (const d of contextMismatch.filter((x) => x.note)) {
    failed = true;
    console.log(`[model-catalog] ✗ ${d.note}（${d.endpointId}/${d.modelId}: repo=${d.repoValue} catalog=${d.catalogValue}）`);
  }
  if (missingInCatalog.length > 0) {
    failed = true;
    console.log(`[model-catalog] ✗ 预设模型在目录查不到（${missingInCatalog.length}，登记基线或清理预设）：`);
    for (const d of missingInCatalog.slice(0, 40)) {
      console.log(`  - ${d.endpointId}/${d.modelId}`);
    }
  }
  if (staleBaseline.length > 0) {
    failed = true;
    console.log(`[model-catalog] ✗ 基线过期（只许收缩——以下条目已不再命中，请删除）：`);
    for (const line of staleBaseline) console.log(`  - ${line}`);
  }

  if (writeBaselineSkeletonAfterRun) {
    writeBaselineSkeleton(contextMismatch, missingInCatalog);
    process.exit(0);
  }
  if (failed) process.exit(1);
  console.log("[model-catalog] ✓ 对照全清（差异均在基线内且值级锚定有效）");
}

/** --write-baseline：把当前全部未登记差异写成基线骨架（reason 统一待逐条补记）。 */
function writeBaselineSkeleton(contextMismatch, missingInCatalog) {
  const baseline = {
    _comment:
      "R81/1727：模型卡对照基线——已裁决差异（值级锚定，只许收缩）。contextMismatch 条目 {repo, catalog, reason}：本仓值或 OR 值任一漂移即红；missingInCatalog 条目 {reason}：目录重新出现该 id 即红。只许删除条目（收缩），不许新增（新增走对照红→裁决→登记）。",
    contextMismatch: {},
    missingInCatalog: {},
  };
  for (const d of contextMismatch) {
    baseline.contextMismatch[`${d.endpointId}:${d.modelId}`] = {
      repo: d.repoValue,
      catalog: d.catalogValue,
      reason: "OR 展示口径与本仓窗口口径的已知差；待官方文档逐条核证后决定对齐或保留（1727 号初始裁决=锁定现状）",
    };
  }
  for (const d of missingInCatalog) {
    baseline.missingInCatalog[`${d.endpointId}:${d.modelId}`] = {
      reason: "目录已下架/改名；预设保留服务存量配置（1727 号初始裁决=保留）",
    };
  }
  writeFileSync(BASELINE_PATH, `${JSON.stringify(baseline, null, 2)}\n`);
  console.log(
    `[model-catalog] 基线已写：contextMismatch=${Object.keys(baseline.contextMismatch).length} missingInCatalog=${Object.keys(baseline.missingInCatalog).length} → scripts/model-catalog-baseline.json`,
  );
}

main().catch((error) => {
  console.error(`[model-catalog] 未预期失败：${error?.stack ?? error}`);
  process.exit(1);
});
