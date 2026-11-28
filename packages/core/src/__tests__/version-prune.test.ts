/**
 * R67/1712：版本保留计划纯函数单元面（不变量负路径+确定性+参数校验同文）。
 *
 * shared golden 差分见同目录 golden/version-prune-vectors.json（engine-rs
 * tests/golden_version_prune_diff.rs 同读——期望值由 TS 生产函数派生）。
 */
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  versionPrunePlan,
  VersionPruneParamsError,
  type VersionPruneInput,
} from "../state/version-prune.js";

const P = {
  keepRecent: 2,
  maxPerChapter: 4,
  minKeepPerChapter: 1,
};

/** 版本构造助手：createdAt=2026-01-D{T}T10:00:00.000Z；id 嵌毫秒+source+uuid。 */
function v(
  chapterNumber: number,
  day: number,
  source: string,
  seq: number,
): VersionPruneInput {
  const ms = 1767225600000 + (day - 1) * 86400000 + seq * 1000; // 2026-01-01T00:00:00Z 起
  const id = `${ms}_${source}_00000000-0000-4000-8000-${String(seq).padStart(12, "0")}`;
  const createdAt = new Date(ms).toISOString();
  return { chapterNumber, id, source, createdAt, characterCount: 100 + seq };
}

describe("versionPrunePlan（R67 纯函数单元面）", () => {
  it("旧版按日聚合：同 UTC 日只留该日最后一份，最近 N 份全留", () => {
    // 第 1 日 3 份（seq1/2/3）、第 2 日 1 份 → keepRecent=2 保护 day2+seq3；
    // 候选=seq1/seq2 同日 D1 → keeper=seq2（该日最后一份）→ delete=[seq1]。
    const plan = versionPrunePlan(
      [v(1, 1, "manual", 1), v(1, 1, "agent", 2), v(1, 1, "manual", 3), v(1, 2, "revision", 1)],
      P,
    );
    expect(plan.chapters).toHaveLength(1);
    expect(plan.chapters[0]!.deleteIds).toEqual([v(1, 1, "manual", 1).id]);
    expect(plan.chapters[0]!.keepIds).toHaveLength(3);
    expect(plan.totals).toEqual({ keepCount: 3, deleteCount: 1 });
  });

  it("不变量②：最近一笔 structure 永不进 deleteIds（即使在每日聚合淘汰区）", () => {
    // structure 是第 1 日最早的版本（聚合淘汰区首位）——仍须保留。
    const plan = versionPrunePlan(
      [v(1, 1, "structure", 1), v(1, 1, "manual", 2), v(1, 1, "agent", 3), v(1, 2, "manual", 1), v(1, 2, "manual", 2)],
      P,
    );
    const chapter = plan.chapters[0]!;
    expect(chapter.deleteIds).not.toContain(
      v(1, 1, "structure", 1).id,
    );
    expect(chapter.keepIds).toContain(v(1, 1, "structure", 1).id);
  });

  it("不变量①：keepRecent=0 时 minKeepPerChapter 仍保护最近 K 份", () => {
    const plan = versionPrunePlan(
      [v(1, 1, "manual", 1), v(1, 1, "agent", 2), v(1, 2, "manual", 3)],
      { keepRecent: 0, maxPerChapter: 4, minKeepPerChapter: 2 },
    );
    const chapter = plan.chapters[0]!;
    expect(chapter.keepIds).toContain(v(1, 2, "manual", 3).id);
    expect(chapter.keepIds).toContain(v(1, 1, "agent", 2).id);
    expect(chapter.deleteIds).toEqual([v(1, 1, "manual", 1).id]);
  });

  it("不变量①决定性位：floor 保护面须超出每日聚合 keeper 面（量具保真）", () => {
    // day2 两份：floor(minKeep=2) 保护 {d2s3,d2s4}；若无 floor，聚合只留
    // day2 keeper=d2s4、d2s3 被淘汰——期望 delete=[]（floor 在咬）。
    const plan = versionPrunePlan(
      [v(1, 1, "manual", 1), v(1, 2, "manual", 3), v(1, 2, "agent", 4)],
      { keepRecent: 0, maxPerChapter: 4, minKeepPerChapter: 2 },
    );
    const chapter = plan.chapters[0]!;
    expect(chapter.deleteIds).toEqual([]);
    expect(chapter.keepIds).toHaveLength(3);
    expect(chapter.keepIds).toContain(v(1, 2, "manual", 3).id);
  });

  it("硬上限：保留超 max 从最旧的非受保护版本开始删", () => {
    // 5 份不同日、keepRecent=2、max=4 → 聚合后 keep 可能已 ≤max；压成同日看 cap。
    // 3 日各 2 份（6 份）keepRecent=2 → 最近 2 保护；3 日各留最后一份 → keep=4；
    // max=3 → 从最旧删 1 份（第 1 日 keeper）。
    const versions = [
      v(1, 1, "manual", 1), v(1, 1, "agent", 2),
      v(1, 2, "manual", 1), v(1, 2, "agent", 2),
      v(1, 3, "manual", 1), v(1, 3, "agent", 2),
    ];
    const plan = versionPrunePlan(versions, {
      keepRecent: 2,
      maxPerChapter: 3,
      minKeepPerChapter: 1,
    });
    const chapter = plan.chapters[0]!;
    expect(chapter.keepIds).toHaveLength(3);
    // 第 3 日两份是 keepRecent 全留；第 2 日 keeper 保留；第 1 日 keeper 被删。
    expect(chapter.keepIds).toContain(v(1, 2, "agent", 2).id);
    expect(chapter.deleteIds).toContain(v(1, 1, "agent", 2).id);
  });

  it("硬上限永不越过不变量：structure/floor 受保护者跳过删除", () => {
    // 4 份同日、keepRecent=1、max=1、minKeep=1、最旧是 structure →
    // daily keeper=最后一份（protected_recent）；keep=1 已 ≤max；
    // structure 因 floor 之外但 protected → 不在 delete。
    const versions = [
      v(1, 1, "structure", 1),
      v(1, 1, "manual", 2),
      v(1, 1, "agent", 3),
      v(1, 1, "manual", 4),
    ];
    const plan = versionPrunePlan(versions, {
      keepRecent: 1,
      maxPerChapter: 1,
      minKeepPerChapter: 1,
    });
    const chapter = plan.chapters[0]!;
    expect(chapter.deleteIds).not.toContain(v(1, 1, "structure", 1).id);
    expect(chapter.keepIds).toContain(v(1, 1, "structure", 1).id);
  });

  it("确定性：输入乱序与升序产出同一计划", () => {
    const versions = [v(1, 2, "manual", 1), v(1, 1, "manual", 2), v(1, 1, "manual", 1), v(1, 2, "agent", 1)];
    const shuffled = [versions[2]!, versions[0]!, versions[3]!, versions[1]!];
    expect(versionPrunePlan(shuffled, P)).toEqual(versionPrunePlan(versions, P));
  });

  it("多章分组：章节号升序、totals 跨章累计", () => {
    const plan = versionPrunePlan(
      [
        v(2, 1, "manual", 1), v(2, 1, "manual", 2),
        v(1, 1, "manual", 1), v(1, 1, "agent", 2),
      ],
      { keepRecent: 1, maxPerChapter: 4, minKeepPerChapter: 1 },
    );
    expect(plan.chapters.map((c) => c.chapterNumber)).toEqual([1, 2]);
    // 每章 2 份同日：keepRecent=1 保护末份，候选区唯一份=该日 keeper 全留
    // → 每章 keep=2、无 delete；totals=跨章累计 4/0。
    expect(plan.totals.keepCount).toBe(4);
    expect(plan.totals.deleteCount).toBe(0);
  });

  it("参数校验三例（错误消息两腿同文）", () => {
    expect(() => versionPrunePlan([], { keepRecent: 1, maxPerChapter: 4, minKeepPerChapter: 0 }))
      .toThrow("Invalid prune params: minKeepPerChapter must be an integer >= 1");
    expect(() => versionPrunePlan([], { keepRecent: -1, maxPerChapter: 4, minKeepPerChapter: 1 }))
      .toThrow("Invalid prune params: keepRecent must be an integer >= 0");
    expect(() => versionPrunePlan([], { keepRecent: 1, maxPerChapter: 0, minKeepPerChapter: 1 }))
      .toThrow("Invalid prune params: maxPerChapter must be an integer >= minKeepPerChapter");
  });

  it("空清单 → 空计划（存量书零行为变化面）", () => {
    expect(versionPrunePlan([], P)).toEqual({ chapters: [], totals: { keepCount: 0, deleteCount: 0 } });
  });
});

/**
 * 共享 golden 差分（214 号惯例）：期望值由 TS 生产函数派生进
 * golden/version-prune-vectors.json；engine-rs tests/golden_version_prune_diff.rs
 * 读同一文件逐例断言。本段自证文件与当前生产同源——生产语义一改这里先红，
 * 提示重派生并同步 Rust；Rust 漂移在 engine-rs 侧红。
 */
describe("versionPrunePlan 共享 golden 向量（engine-rs 同读）", () => {
  const here = dirname(fileURLToPath(import.meta.url));
  const vectors = JSON.parse(
    readFileSync(join(here, "golden", "version-prune-vectors.json"), "utf-8"),
  ) as {
    cases: ReadonlyArray<{
      name: string;
      params: { keepRecent: number; maxPerChapter: number; minKeepPerChapter: number };
      versions: VersionPruneInput[];
      expected?: unknown;
      expectedError?: string;
    }>;
  };

  for (const tc of vectors.cases) {
    it(tc.name, () => {
      if (tc.expectedError !== undefined) {
        try {
          versionPrunePlan(tc.versions, tc.params);
          expect.unreachable(`${tc.name}: 应抛参数错误`);
        } catch (error) {
          expect(error).toBeInstanceOf(VersionPruneParamsError);
          // 逐字同文（Rust 侧同串比对——子串匹配会放过消息漂移）。
          expect(error instanceof Error ? error.message : String(error)).toBe(tc.expectedError);
        }
        return;
      }
      expect(versionPrunePlan(tc.versions, tc.params)).toEqual(tc.expected);
    });
  }
});
