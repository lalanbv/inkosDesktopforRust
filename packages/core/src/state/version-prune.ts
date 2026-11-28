/**
 * R67/1712：版本保留计划纯函数（dry-run 语义——只算不删）。
 *
 * 策略=三参数并集（v11 施工图）：每章最近 N 份全留 + 旧版按日聚合（同 UTC 日
 * 只留该日最后一份）+ 每章硬上限（保留总数 ≤ max）。两条不变量（负路径测试钉死）：
 * ①每章至少保留最近 K 份（minKeepPerChapter）；②每章最近一笔 structure 存档
 * 永不清除（R61 撤销依赖它）。
 *
 * 确定性：组内排序 createdAt（ISO 字典序=时间序）升序、tie 按 id 码点升序
 * （1684 收敛口径）；输出 keepIds 新→旧、deleteIds 旧→新、章节号升序。
 *
 * 镜像：engine-rs/src/state/version_prune.rs（shared golden
 * `__tests__/golden/version-prune-vectors.json` 双端同读）。端点：
 * GET /api/v1/books/:id/versions/stats 与 POST …/versions/prune（首版
 * **只报告不清理**——prune 恒 dry-run、executed:false，存量书零行为变化）。
 */

export interface VersionPruneInput {
  readonly chapterNumber: number;
  /** 版本 id：`{13位毫秒}_{manual|agent|revision|regeneration|restore|structure}_{uuid}`。 */
  readonly id: string;
  readonly source: string;
  /** ISO8601 UTC（list_chapter_versions 同源）。 */
  readonly createdAt: string;
  readonly characterCount: number;
}

export interface VersionPruneParams {
  /** 每章最近 N 份全留。 */
  readonly keepRecent: number;
  /** 每章硬上限：计划执行后保留总数 ≤ max。 */
  readonly maxPerChapter: number;
  /** 不变量下限：每章至少保留最近 K 份（≥1）。 */
  readonly minKeepPerChapter: number;
}

export interface VersionPrunePlanChapter {
  readonly chapterNumber: number;
  /** 保留清单（新→旧）。 */
  readonly keepIds: readonly string[];
  /** 将删清单（旧→新；首版 dry-run 不执行）。 */
  readonly deleteIds: readonly string[];
}

export interface VersionPrunePlan {
  readonly chapters: readonly VersionPrunePlanChapter[];
  readonly totals: { readonly keepCount: number; readonly deleteCount: number };
}

/** 参数错误（两腿同文；端点层 400）。 */
export class VersionPruneParamsError extends Error {}

function validateParams(params: VersionPruneParams): void {
  if (!Number.isInteger(params.minKeepPerChapter) || params.minKeepPerChapter < 1) {
    throw new VersionPruneParamsError(
      "Invalid prune params: minKeepPerChapter must be an integer >= 1",
    );
  }
  if (!Number.isInteger(params.keepRecent) || params.keepRecent < 0) {
    throw new VersionPruneParamsError(
      "Invalid prune params: keepRecent must be an integer >= 0",
    );
  }
  if (!Number.isInteger(params.maxPerChapter) || params.maxPerChapter < params.minKeepPerChapter) {
    throw new VersionPruneParamsError(
      "Invalid prune params: maxPerChapter must be an integer >= minKeepPerChapter",
    );
  }
}

/** 结构事务存档源——R61 撤销依赖的「最近一笔 structure 永不清除」。 */
const STRUCTURE_SOURCE = "structure";

/** 码点比较（1684 收敛口径——tie-break 与跨腿一致）。 */
function compareByCodePoint(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/**
 * 版本保留计划（纯函数、确定性）。
 *
 * 输入可为任意顺序（函数内部排序）；同一版本清单+参数 ⇒ 同一计划。
 */
export function versionPrunePlan(
  versions: readonly VersionPruneInput[],
  params: VersionPruneParams,
): VersionPrunePlan {
  validateParams(params);

  const byChapter = new Map<number, VersionPruneInput[]>();
  for (const version of versions) {
    const bucket = byChapter.get(version.chapterNumber);
    if (bucket) {
      bucket.push(version);
    } else {
      byChapter.set(version.chapterNumber, [version]);
    }
  }

  const chapters: VersionPrunePlanChapter[] = [];
  let keepCount = 0;
  let deleteCount = 0;

  const sortedChapters = [...byChapter.keys()].sort((a, b) => a - b);
  for (const chapterNumber of sortedChapters) {
    const bucket = byChapter.get(chapterNumber)!;
    const asc = [...bucket].sort((a, b) => {
      if (a.createdAt !== b.createdAt) return compareByCodePoint(a.createdAt, b.createdAt);
      return compareByCodePoint(a.id, b.id);
    });
    const total = asc.length;

    // 受保护面：最近 keepRecent 份（asc 尾部）；不变量下限 minKeep 份；
    // 最近一笔 structure。
    const recentProtected = new Set(asc.slice(Math.max(0, total - params.keepRecent)).map((v) => v.id));
    const floorProtected = new Set(asc.slice(Math.max(0, total - params.minKeepPerChapter)).map((v) => v.id));
    const lastStructure = [...asc].reverse().find((v) => v.source === STRUCTURE_SOURCE);
    const structureProtected = new Set(lastStructure ? [lastStructure.id] : []);

    const keep = new Set<string>([...recentProtected, ...floorProtected, ...structureProtected]);

    // 旧版按日聚合：非最近 N 份里，同 UTC 日只留该日最后一份（asc 序最大者）。
    const dailyKeeper = new Map<string, VersionPruneInput>();
    const dailyCandidates = asc.slice(0, Math.max(0, total - params.keepRecent));
    for (const version of dailyCandidates) {
      const day = version.createdAt.slice(0, 10);
      const current = dailyKeeper.get(day);
      if (
        !current ||
        compareByCodePoint(version.createdAt, current.createdAt) > 0 ||
        (version.createdAt === current.createdAt && compareByCodePoint(version.id, current.id) > 0)
      ) {
        dailyKeeper.set(day, version);
      }
    }
    for (const keeper of dailyKeeper.values()) {
      keep.add(keeper.id);
    }

    // 硬上限：保留总数 > max → 从最旧的非受保护版本开始删。
    // 候选删除序 = asc 序中非 (floor|structure) 的 keeper，最旧优先。
    const deleteIds: string[] = [];
    if (keep.size > params.maxPerChapter) {
      const removable = asc.filter(
        (v) => keep.has(v.id) && !floorProtected.has(v.id) && !structureProtected.has(v.id),
      );
      for (const victim of removable) {
        if (keep.size <= params.maxPerChapter) break;
        keep.delete(victim.id);
        deleteIds.push(victim.id);
      }
    }

    // 非保留且未显式入 delete 的（每日聚合淘汰者）——按 asc 序补入 deleteIds。
    for (const version of asc) {
      if (!keep.has(version.id) && !deleteIds.includes(version.id)) {
        deleteIds.push(version.id);
      }
    }
    deleteIds.sort(compareByCodePoint);

    const keepIds = asc
      .filter((v) => keep.has(v.id))
      .map((v) => v.id)
      .reverse();
    chapters.push({ chapterNumber, keepIds, deleteIds });
    keepCount += keepIds.length;
    deleteCount += deleteIds.length;
  }

  return { chapters, totals: { keepCount, deleteCount } };
}
