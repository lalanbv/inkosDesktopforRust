/**
 * R122 批一/1837 号：state-projection-form golden 重生成（生产渲染器派生，
 * 不手打）。渲染器形态变更（投影表加列/改头）后重跑本脚本刷新
 * expectedMarkdown 三字段；parse 向量不自动改（预期面人工核对）。
 *
 * 用法：node scripts/regenerate-state-projection-form.mjs
 */
import { readFileSync, writeFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const here = join(dirname(fileURLToPath(import.meta.url)), "..");
const goldenPath = join(
  here,
  "packages",
  "core",
  "src",
  "__tests__",
  "golden",
  "state-projection-form.json",
);
const { renderCurrentStateProjection } = await import(
  join(here, "packages", "core", "src", "state", "state-projections.js")
);

const vectors = JSON.parse(readFileSync(goldenPath, "utf8"));
const { state } = vectors.render;
vectors.render.zhFull = renderCurrentStateProjection(state, "zh", { includeExpired: true });
vectors.render.zhActive = renderCurrentStateProjection(state, "zh");
vectors.render.enFull = renderCurrentStateProjection(state, "en", { includeExpired: true });
writeFileSync(goldenPath, `${JSON.stringify(vectors, null, 2)}\n`, "utf-8");
const round = JSON.parse(readFileSync(goldenPath, "utf8"));
for (const key of ["zhFull", "zhActive", "enFull"]) {
  if (round.render[key] !== vectors.render[key]) throw new Error(`round-trip mismatch: ${key}`);
}
console.log("[state-projection-form] expectedMarkdown 三字段已按生产渲染器重生成");
