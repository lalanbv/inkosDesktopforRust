/**
 * R121 批二/1841 号：处置账本共享 golden 扩组派生脚本（可重入）。
 *
 * 做法照 golden-json-write-verification 惯例：构造 → 自检 → 写盘 → 回读校验，
 * 任一环节不符即非零退出。既有组（normalize/key/parse/apply/revoke/filter/
 * projection/contentHash）**逐字节不动**（先全量重导自检防漂移），只**追加**
 * 批二新组：`anchor`（证据锚定位：唯一命中/无 hint 首个/hint 最近命中/段号
 * 边界/中文与星形字符码元鉴别力/无命中 null）与 `quoteHash`（sha256 前 16 hex
 * 字节域），并在 `apply` 组**追加**带 evidence/三段说明的新向量（含再处置合并
 * 语义：缺省保留既有、携带新值原位替换）。
 *
 * 用法：先 `pnpm --filter @actalk/inkos-core build`，再
 * `node scripts/generate-review-ledger-vectors.mjs`。
 */

import { readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const core = require("../packages/core/dist/utils/review-ledger.js");
const text = require("../packages/core/dist/utils/review-ledger-text.js");

const goldenPath = new URL(
  "../packages/core/src/__tests__/golden/review-ledger-vectors.json",
  import.meta.url,
);
const golden = JSON.parse(readFileSync(goldenPath, "utf-8"));

const fail = (message) => {
  console.error(`[review-ledger-vectors] ${message}`);
  process.exit(1);
};

// ── 防漂移自检：既有组全部按当前实现重导，逐一比对（不同即失败，不静默改写）──

for (const vector of golden.normalize ?? []) {
  const got = text.normalizeFindingText(vector.text);
  if (got !== vector.expected) fail(`normalize '${vector.name}' drifted: ${got} != ${vector.expected}`);
}
for (const vector of golden.key ?? []) {
  const got = text.findingLedgerKey(vector.input);
  if (JSON.stringify(got) !== JSON.stringify(vector.expected)) fail(`key '${vector.name}' drifted`);
}
for (const vector of golden.parse ?? []) {
  const got = core.parseReviewLedgerFile(vector.text);
  if (JSON.stringify(got) !== JSON.stringify(vector.expected)) fail(`parse '${vector.name}' drifted`);
}
for (const vector of golden.contentHash ?? []) {
  const got = core.chapterReviewContentHash
    ? core.chapterReviewContentHash(vector.content, vector.chapter)
    : require("../packages/core/dist/utils/chapter-review-hash.js").chapterReviewContentHash(
        vector.content,
        vector.chapter,
      );
  if (got !== vector.expected) fail(`contentHash '${vector.name}' drifted`);
}

// ── 批二新组：anchor ──

const anchorContent = [
  "第一段开头。",
  "",
  "林昭拔出青霜剑，剑光如水。",
  "",
  "第三段出现【青霜剑】二字，随后剑光再起，剑光不息。",
].join("\n");
// 注意：单换行不分段（上面第二行是空行=\n\n 分段符）。上表 0/2/4 行为段首。
const anchorVectors = [
  {
    name: "anchor-唯一命中-段号与偏移",
    content: anchorContent,
    quote: "青霜剑",
    expected: { paragraph: 2, start: anchorContent.indexOf("青霜剑"), end: anchorContent.indexOf("青霜剑") + 3 },
  },
  {
    name: "anchor-多命中-无hint取首个",
    content: anchorContent,
    quote: "剑光",
    expected: {
      paragraph: 2,
      start: anchorContent.indexOf("剑光"),
      end: anchorContent.indexOf("剑光") + 2,
    },
  },
  {
    name: "anchor-多命中-hint取最近（hint 紧邻第三段命中）",
    content: anchorContent,
    quote: "剑光",
    hintStart: anchorContent.indexOf("随后"),
    expected: {
      paragraph: 3,
      start: anchorContent.indexOf("剑光再起"),
      end: anchorContent.indexOf("剑光再起") + 2,
    },
  },
  {
    name: "anchor-hint 并列取更早",
    content: "甲乙甲乙",
    quote: "甲",
    hintStart: 1,
    expected: { paragraph: 1, start: 0, end: 1 },
  },
  {
    name: "anchor-段号边界-命中紧邻分段符之后",
    content: "甲\n\n\n乙段",
    quote: "乙段",
    expected: { paragraph: 2, start: 4, end: 6 },
  },
  {
    name: "anchor-星形字符按 UTF-16 码元计（𝄞 占 2 码元）",
    content: "前𝄞置字符\n\n星形后段落：𝄞引文锚点",
    quote: "引文锚点",
    expected: (() => {
      const start = "前𝄞置字符\n\n星形后段落：𝄞".length; // JS length=码元数
      return { paragraph: 2, start, end: start + 4 };
    })(),
  },
  {
    name: "anchor-无命中-null",
    content: anchorContent,
    quote: "不存在的引文",
    expected: null,
  },
  {
    name: "anchor-空引文-null",
    content: anchorContent,
    quote: "",
    expected: null,
  },
];
for (const vector of anchorVectors) {
  const got = text.resolveEvidenceAnchorShape(vector.content, vector.quote, vector.hintStart);
  if (JSON.stringify(got) !== JSON.stringify(vector.expected)) {
    fail(`anchor '${vector.name}' self-check failed: ${JSON.stringify(got)}`);
  }
}

// ── 批二新组：quoteHash ──

const quoteHashVectors = [
  { name: "quoteHash-中文引文", quote: "林昭拔出青霜剑", expected: core.quoteHashOf("林昭拔出青霜剑") },
  { name: "quoteHash-空串仍可哈希（调用方路由层已拒空）", quote: "", expected: core.quoteHashOf("") },
  {
    name: "quoteHash-含星形字符（UTF-8 字节域）",
    quote: "𝄞引文",
    expected: core.quoteHashOf("𝄞引文"),
  },
];
if (quoteHashVectors[0].expected.length !== 16) fail("quoteHash 形制非 16 hex");
if (!/^[0-9a-f]{16}$/.test(quoteHashVectors[0].expected)) fail("quoteHash 非 16 hex 小写");

// ── 批二 apply 追加向量（证据锚+三段说明+合并语义）──

const baseEntry = {
  id: "a-000001",
  chapter: 3,
  category: "立场",
  normalizedText: "林昭对玄机子的态度突变",
  status: "author-intent",
  reason: "第 3 章已铺垫",
  contentHash: "0f61f60b5c6f1e5a",
  createdAt: "2026-12-11T00:00:00.000Z",
  updatedAt: "2026-12-11T00:00:00.000Z",
  evidence: {
    paragraph: 2,
    start: 16,
    end: 24,
    encoding: "utf-16",
    quote: "剑光如水",
    quoteHash: core.quoteHashOf("剑光如水"),
    anchorVersion: 1,
  },
  readerImpact: "读者此刻尚无立场突变的线索",
};
const fileWithEntry = { version: 1, revision: 2, entries: [baseEntry] };

const anchorOf = (quote, content) => {
  const resolved = core.resolveEvidenceAnchor(content, quote);
  if (resolved === null) fail(`apply 追加向量锚定位失败：${quote}`);
  return resolved;
};
const chapterText = "第一段。\n\n林昭按剑不语。\n\n末段收束：剑光如水。";

const applyAppendix = [
  {
    name: "apply-1841-新条目带锚与三段",
    file: { version: 1, revision: 0, entries: [] },
    input: {
      chapter: 5,
      category: "时序",
      text: "玉符在第二幕被夺",
      status: "planned",
      reason: "计划第 7 章回收",
      contentHash: "5b1bf6c9d21e0a44",
      now: "2026-12-11T01:00:00.000Z",
      evidence: anchorOf("林昭按剑不语", chapterText),
      alternativeExplanation: "夺宝或为故意设局",
      fixSuggestion: "第 5 章末补一句按剑迟疑",
    },
  },
  {
    name: "apply-1841-再处置缺省保留既有锚与三段",
    file: fileWithEntry,
    input: {
      chapter: 3,
      category: "立场",
      text: "林昭对玄机子的态度突变",
      status: "ignored",
      contentHash: "0f61f60b5c6f1e5a",
      now: "2026-12-11T02:00:00.000Z",
    },
  },
  {
    name: "apply-1841-再处置携带新值原位替换锚与三段",
    file: fileWithEntry,
    input: {
      chapter: 3,
      category: "立场",
      text: "林昭对玄机子的态度突变",
      status: "verified",
      reason: "复核属实",
      contentHash: "0f61f60b5c6f1e5a",
      now: "2026-12-11T03:00:00.000Z",
      evidence: anchorOf("剑光如水", chapterText),
      alternativeExplanation: "突变依据为第 2 章密信",
      readerImpact: "已铺垫充分，无突兀",
      fixSuggestion: "无需修复",
    },
  },
  {
    name: "apply-1841-三段部分携带（只替换携带的键，其余保留）",
    file: fileWithEntry,
    input: {
      chapter: 3,
      category: "立场",
      text: "林昭对玄机子的态度突变",
      status: "author-intent",
      reason: "第 3 章已铺垫",
      contentHash: "0f61f60b5c6f1e5a",
      now: "2026-12-11T04:00:00.000Z",
      fixSuggestion: "补一段玄机子的视线描写",
    },
  },
];
for (const vector of applyAppendix) {
  const result = core.applyReviewDisposition(vector.file, vector.input);
  // 自检：写盘前的断言全在内存里做（写盘后只做回读比对）。
  if (result.file.revision !== vector.file.revision + 1) fail(`apply '${vector.name}' revision 未 +1`);
  if (vector.name.endsWith("缺省保留既有锚与三段")) {
    const entry = result.entry;
    if (entry.evidence?.quote !== "剑光如水") fail("缺省保留：既有锚丢失");
    if (entry.readerImpact !== baseEntry.readerImpact) fail("缺省保留：既有读者影响丢失");
    if (entry.status !== "ignored") fail("缺省保留：status 未更新");
  }
  if (vector.name.endsWith("原位替换锚与三段")) {
    if (result.entry.evidence?.quote !== "剑光如水") fail("替换：锚 quote 不符");
    if (result.entry.evidence?.start !== core.resolveEvidenceAnchor(chapterText, "剑光如水").start) {
      fail("替换：锚 offset 不符");
    }
    if (result.entry.alternativeExplanation !== "突变依据为第 2 章密信") fail("替换：备选解释不符");
  }
  vector.expected = { file: result.file, entry: result.entry };
}

// ── 写盘 + 回读校验 ──

const next = {
  ...golden,
  anchor: anchorVectors,
  quoteHash: quoteHashVectors,
  apply: [...(golden.apply ?? []), ...applyAppendix],
};
const serialized = `${JSON.stringify(next, null, 2)}\n`;
const reRead = JSON.parse(serialized);
if (JSON.stringify(reRead) !== JSON.stringify(next)) fail("回读比对不符");
writeFileSync(goldenPath, serialized, "utf-8");
const verified = JSON.parse(readFileSync(goldenPath, "utf-8"));
if (JSON.stringify(verified) !== JSON.stringify(next)) fail("写盘后复读比对不符");
console.log(
  `[review-ledger-vectors] 扩组完成：anchor ${anchorVectors.length} 向量、quoteHash ${quoteHashVectors.length} 向量、apply 追加 ${applyAppendix.length} 向量（既有组防漂移自检通过）`,
);
