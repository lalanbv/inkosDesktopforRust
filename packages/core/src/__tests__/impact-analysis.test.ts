import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import {
  acknowledgeImpactNotices,
  computeImpactAnalysis,
  entityHitNames,
  parseApprovedSupersededFile,
  parseImpactNoticesFile,
  type ImpactAnalysisInput,
} from "../utils/impact-analysis.js";

const goldenRoot = join(fileURLToPath(new URL(".", import.meta.url)), "golden");
const vectors = JSON.parse(readFileSync(join(goldenRoot, "impact-vectors.json"), "utf-8")) as {
  compute: ReadonlyArray<{ name: string; input: ImpactAnalysisInput; expected: unknown }>;
};

describe("impact analysis shared vectors", () => {
  for (const vector of vectors.compute) {
    it(vector.name, () => {
      expect(computeImpactAnalysis(vector.input)).toEqual(vector.expected);
    });
  }
});

describe("entityHitNames", () => {
  it("matches canonical names via aliases and dedupes in codepoint order", () => {
    const entities = [
      { name: "林动", aliases: ["林少爷"] },
      { name: "应欢欢", aliases: [] },
    ];
    expect(entityHitNames("林少爷与应欢欢同行", entities)).toEqual(["应欢欢", "林动"]);
    expect(entityHitNames("无人出场", entities)).toEqual([]);
  });

  it("ignores empty names and blank aliases", () => {
    expect(entityHitNames("任意文本", [{ name: "", aliases: ["", " "] }])).toEqual([]);
  });

  it("sorts ASCII mixed-case names by codepoint", () => {
    const entities = [
      { name: "alice", aliases: [] },
      { name: "Alice", aliases: [] },
    ];
    expect(entityHitNames("alice and Alice", entities)).toEqual(["Alice", "alice"]);
  });
});

describe("impact review-round fixes（1806 审查轮）", () => {
  const entities = [{ name: "甲", aliases: [] }, { name: "乙", aliases: [] }];

  it("fact 区间跨度截断：损坏大 validUntil 只枚举前 IMPACT_FACT_SPAN_LIMIT 章", () => {
    // 作者手改 current_state.md 可写入任意大 validUntil（parseInteger 只回
    // 纯数字 parseInt）——无上限枚举会挂死预览与保存事务（1806 D1）。
    const input: ImpactAnalysisInput = {
      chapterNumber: 3,
      oldContent: "甲立于门前。",
      newContent: "乙立于门前。",
      entities,
      facts: [
        { subject: "乙", predicate: "镇守", object: "北关", validFromChapter: 2, validUntilChapter: 1_000_000_000, sourceChapter: 2 },
      ],
      hooks: [],
      infoGaps: [],
      summaries: [],
      searchHits: [],
    };
    const result = computeImpactAnalysis(input);
    expect(result.highImpact).toBe(true);
    // 期望硬编码（不引用被测常量——断言随常量漂移=变异咬不住的自证陷阱，
    // V4 变异实证）。
    expect(result.entries).toHaveLength(512);
    expect(result.entries[0]?.chapter).toBe(4);
    expect(result.entries.at(-1)?.chapter).toBe(515);
    for (const entry of result.entries) {
      expect(entry.reasons).toEqual([{ code: "fact", evidence: "乙 镇守 北关" }]);
    }
  });

  it("parseImpactNoticesFile 逐条宽松：坏条目跳过、好条目保留、非字符串元素滤除", () => {
    const parsed = parseImpactNoticesFile(
      JSON.stringify({
        notices: [
          {
            sourceChapter: 3,
            createdAt: "2026-12-08T00:00:00.000Z",
            highImpact: true,
            entityDelta: { added: ["乙", 42, null], removed: ["甲"] },
            entries: [{ chapter: 5, reasons: [{ code: "fact", evidence: "乙 持有 佩剑" }] }],
          },
          { sourceChapter: "3" },
          3,
          { sourceChapter: 5.5 },
          null,
        ],
      }),
    );
    expect(parsed.version).toBe(1);
    expect(parsed.notices).toHaveLength(1);
    const notice = parsed.notices[0]!;
    expect(notice.sourceChapter).toBe(3);
    expect(notice.entityDelta.added).toEqual(["乙"]);
    expect(notice.entityDelta.removed).toEqual(["甲"]);
    expect(notice.entries).toHaveLength(1);

    // 坏 JSON 与缺 notices 键兜默认空表。
    expect(parseImpactNoticesFile("not json").notices).toEqual([]);
    expect(parseImpactNoticesFile("{}").notices).toEqual([]);
  });

  it("parseApprovedSupersededFile 元素级宽松：versionIds 滤除非字符串、chapter 兜入参", () => {
    const parsed = parseApprovedSupersededFile(
      JSON.stringify({ version: 1, chapter: "3", versionIds: ["v1", 42, null, "v2"] }),
      3,
    );
    expect(parsed.chapter).toBe(3);
    expect(parsed.versionIds).toEqual(["v1", "v2"]);
    expect(parseApprovedSupersededFile("{broken", 7).versionIds).toEqual([]);
  });

  it("acknowledge 单章移除只影响目标章（回归守卫）", () => {
    const file = parseImpactNoticesFile(
      JSON.stringify({
        notices: [
          { sourceChapter: 3, highImpact: true, entityDelta: { added: [], removed: [] }, entries: [] },
          { sourceChapter: 8, highImpact: true, entityDelta: { added: [], removed: [] }, entries: [] },
        ],
      }),
    );
    const { file: next, acknowledged } = acknowledgeImpactNotices(file, 3);
    expect(acknowledged).toBe(1);
    expect(next.notices.map((item) => item.sourceChapter)).toEqual([8]);
  });
});
