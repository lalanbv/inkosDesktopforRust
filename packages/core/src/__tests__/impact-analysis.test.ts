import { describe, expect, it } from "vitest";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  acknowledgeImpactNotices,
  computeImpactAnalysis,
  entityHitNames,
  parseApprovedSupersededFile,
  parseImpactNoticesFile,
  type ImpactAnalysisInput,
} from "../utils/impact-analysis.js";
import { computeChapterImpactPreview, recordChapterImpact } from "../interaction/edit-controller.js";
import { contentFingerprint } from "../state/chapter-structure.js";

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

  it("acknowledge 按章消项不筛 highImpact——1808 的 stale-only 条目（highImpact:false）同样被消", () => {
    // R104 批三/1809 审查轮咬合：纯润色落账条目（highImpact:false + stale
    // 非空）是 1808 新形态——approve/resync 自动消项按 sourceChapter 消全部，
    // 不得因 highImpact:false 被跳过（若回退成只消高影响条目，本断言红）。
    const file = parseImpactNoticesFile(
      JSON.stringify({
        notices: [
          {
            sourceChapter: 2,
            highImpact: false,
            entityDelta: { added: [], removed: [] },
            entries: [],
            staleDerivatives: [{ kind: "fact", identity: "少年 持有 玉佩", sourceChapter: 2 }],
          },
          { sourceChapter: 5, highImpact: true, entityDelta: { added: ["少女"], removed: [] }, entries: [] },
        ],
      }),
    );
    const { file: next, acknowledged } = acknowledgeImpactNotices(file, 2);
    expect(acknowledged).toBe(1);
    expect(next.notices.map((item) => item.sourceChapter)).toEqual([5]);
    // 全部消项同样计数 stale-only 条目。
    const all = acknowledgeImpactNotices(file, undefined);
    expect(all.acknowledged).toBe(2);
  });
});

// ── R104 批三/1808 号：preview 组装面（差集空不吞 stale）───────────────
// 批二时 computeChapterImpactPreview 在差集空时早退返回 null——纯润色一字
// 之变的过期派生物被吞（只活在纯函数 golden 向量里）；变异（恢复差集空
// 早退）由「纯润色不再吞过期派生物」恰目标咬住。
describe("computeChapterImpactPreview 组装面（R104 批三/1808）", () => {
  function writeBook(root: string, fingerprint: string): void {
    mkdirSync(join(root, "chapters"), { recursive: true });
    mkdirSync(join(root, "story", "state"), { recursive: true });
    writeFileSync(join(root, "chapters", "0002_云涌.md"), "# 第2章 云涌\n\n少年握紧了拳。");
    writeFileSync(
      join(root, "story", "entity_roster.md"),
      "# 实体名册（Entity Roster）\n\n## entity-1\n- name: 少年\n- aliases:\n- kind: character\n- registeredAt: 1\n\n## entity-2\n- name: 少女\n- aliases:\n- kind: character\n- registeredAt: 2\n",
    );
    writeFileSync(
      join(root, "story", "state", "manifest.json"),
      // manifest/current 双 0：Rust 读取面 bootstrap 快路径要求 lastApplied ==
      // 章文件连续前缀（夹具只有章 2 → 0），两腿夹具保持同形（同 json 串）。
      JSON.stringify({ schemaVersion: 2, language: "zh", lastAppliedChapter: 0, projectionVersion: 1, migrationWarnings: [] }),
    );
    writeFileSync(
      join(root, "story", "state", "current_state.json"),
      JSON.stringify({
        chapter: 0,
        facts: [{
          subject: "少年", predicate: "持有", object: "玉佩",
          validFromChapter: 1, validUntilChapter: null, sourceChapter: 2,
          sourceFingerprint: fingerprint,
        }],
      }),
    );
    writeFileSync(join(root, "story", "state", "hooks.json"), JSON.stringify({ hooks: [] }));
    writeFileSync(join(root, "story", "state", "chapter_summaries.json"), JSON.stringify({ rows: [] }));
  }

  it("纯润色一字之变不再吞过期派生物", async () => {
    const root = mkdtempSync(join(tmpdir(), "inkos-impact-preview-stale-"));
    try {
      writeBook(root, "aaaaaaaaaaaaaaaa");
      const newContent = "# 第2章 云涌\n\n少年攥紧了拳。";
      const result = await computeChapterImpactPreview(root, 2, "# 第2章 云涌\n\n少年握紧了拳。", newContent, []);
      // 期望硬编码（1806 断言自证陷阱纪律）：差集空但精确档非空——组装面
      // 必须把 stale 送出（返回非 null）。
      expect(result).not.toBeNull();
      expect(result?.highImpact).toBe(false);
      expect(result?.entries).toEqual([]);
      expect(result?.entityDelta).toEqual({ added: [], removed: [] });
      expect(result?.staleDerivatives).toEqual([
        { kind: "fact", identity: "少年 持有 玉佩", sourceChapter: 2 },
      ]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("指纹相同（已重结算）维持零条目放行", async () => {
    const root = mkdtempSync(join(tmpdir(), "inkos-impact-preview-fresh-"));
    try {
      const newContent = "# 第2章 云涌\n\n少年攥紧了拳。";
      writeBook(root, contentFingerprint(newContent));
      const result = await computeChapterImpactPreview(root, 2, "# 第2章 云涌\n\n少年握紧了拳。", newContent, []);
      expect(result).toBeNull();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("差集非空路径不回归（高影响照常带 stale）", async () => {
    const root = mkdtempSync(join(tmpdir(), "inkos-impact-preview-delta-"));
    try {
      writeBook(root, "aaaaaaaaaaaaaaaa");
      const result = await computeChapterImpactPreview(
        root, 2, "# 第2章 云涌\n\n少年握紧了拳。", "# 第2章 云涌\n\n少女握紧了拳。", [],
      );
      expect(result?.highImpact).toBe(true);
      expect(result?.entityDelta).toEqual({ added: ["少女"], removed: ["少年"] });
      // 来源章=被改章的过期事实照常随高影响结果携带。
      expect(result?.staleDerivatives).toEqual([
        { kind: "fact", identity: "少年 持有 玉佩", sourceChapter: 2 },
      ]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("recordChapterImpact 差集空+stale 非空同样落未处理清单", async () => {
    const root = mkdtempSync(join(tmpdir(), "inkos-impact-record-stale-"));
    try {
      writeBook(root, "aaaaaaaaaaaaaaaa");
      await recordChapterImpact(root, 2, "# 第2章 云涌\n\n少年握紧了拳。", "# 第2章 云涌\n\n少年攥紧了拳。", []);
      const raw = readFileSync(join(root, "story", "runtime", "impact-notices.json"), "utf-8");
      const file = parseImpactNoticesFile(raw);
      expect(file.notices).toHaveLength(1);
      expect(file.notices[0]?.sourceChapter).toBe(2);
      // 纯润色落账条目 highImpact=false（批二形态早退根本不落账——变异面）。
      expect(file.notices[0]?.highImpact).toBe(false);
      expect(file.notices[0]?.staleDerivatives).toEqual([
        { kind: "fact", identity: "少年 持有 玉佩", sourceChapter: 2 },
      ]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
