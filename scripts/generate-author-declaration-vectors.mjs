/**
 * R122 批一/1837 号：作者声明向量 golden 构造器（跑一次写盘；双腿测试同读
 * `author-declaration-vectors.json`，勿手写）。
 *
 * 用法：node scripts/generate-author-declaration-vectors.mjs
 */
import { mkdirSync, writeFileSync, readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const out = join(root, "packages", "core", "src", "__tests__", "golden", "author-declaration-vectors.json");

const fact = (subject, predicate, object, validFrom, validUntil, sourceChapter, declaredBy) => ({
  subject,
  predicate,
  object,
  validFromChapter: validFrom,
  validUntilChapter: validUntil,
  sourceChapter,
  ...(declaredBy === undefined ? {} : { declaredBy }),
});

const vectors = [
  {
    name: "declare-未来章生效",
    chapter: 10,
    facts: [fact("林昭", "佩剑", "青霜剑", 1, null, 1)],
    declaration: { subject: "林昭", "predicate": "师承", object: "玄机子", action: "declare", effectiveChapter: 20 },
    expectedFacts: [
      fact("林昭", "佩剑", "青霜剑", 1, null, 1),
      fact("林昭", "师承", "玄机子", 20, null, 10, "author"),
    ],
    expectAt10: ["林昭|佩剑|青霜剑"],
    expectAt20: ["林昭|佩剑|青霜剑", "林昭|师承|玄机子"],
  },
  {
    name: "replace-关断开放事实到前一章",
    chapter: 25,
    facts: [fact("林昭", "佩剑", "青霜剑", 1, null, 1)],
    declaration: { subject: "林昭", "predicate": "佩剑", object: "赤霄剑", action: "replace", effectiveChapter: 26 },
    expectedFacts: [
      fact("林昭", "佩剑", "赤霄剑", 26, null, 25, "author"),
      fact("林昭", "佩剑", "青霜剑", 1, 25, 1),
    ],
  },
  {
    name: "expire-含当日有效",
    chapter: 30,
    facts: [fact("沈青梧", "身份", "影卫首领", 3, null, 3)],
    declaration: { subject: "沈青梧", "predicate": "身份", object: "影卫首领", action: "expire", effectiveChapter: 31 },
    expectedFacts: [fact("沈青梧", "身份", "影卫首领", 3, 31, 3)],
    expectAt31: ["沈青梧|身份|影卫首领"],
    expectAt32: [],
  },
  {
    name: "replace-连带关断作者旧声明",
    chapter: 40,
    facts: [
      fact("林昭", "师承", "玄机子", 20, null, 10, "author"),
      fact("林昭", "师承", "玄机子", 2, null, 2),
    ],
    declaration: { subject: "林昭", "predicate": "师承", object: "枯山大师", action: "replace", effectiveChapter: 41 },
    expectedFacts: [
      fact("林昭", "师承", "枯山大师", 41, null, 40, "author"),
      fact("林昭", "师承", "玄机子", 2, 40, 2),
      fact("林昭", "师承", "玄机子", 20, 40, 10, "author"),
    ],
  },
];

const precedence = [
  {
    name: "同主谓同章并存-作者压制模型",
    chapter: 20,
    facts: [
      fact("林昭", "师承", "玄机子", 20, null, 10, "author"),
      fact("林昭", "师承", "玄机子", 20, null, 20),
    ],
    expected: ["林昭|师承|玄机子|author"],
  },
  {
    name: "无作者声明-模型推断不受影响",
    chapter: 5,
    facts: [fact("林昭", "佩剑", "青霜剑", 1, null, 1)],
    expected: ["林昭|佩剑|青霜剑|none"],
  },
];

const golden = { version: 1, vectors, precedence };
mkdirSync(dirname(out), { recursive: true });
writeFileSync(out, `${JSON.stringify(golden, null, 2)}\n`, "utf-8");
const round = JSON.parse(readFileSync(out, "utf-8"));
if (round.version !== 1 || round.vectors.length !== vectors.length || round.precedence.length !== precedence.length) {
  throw new Error("golden round-trip mismatch");
}
console.log(`[author-declaration-golden] 写入 ${out}（vectors ${vectors.length} / precedence ${precedence.length}，回读校验通过）`);
