//! R67/1712：版本保留计划纯函数（dry-run 语义——只算不删）。
//!
//! 策略=三参数并集（v11 施工图）：每章最近 N 份全留 + 旧版按日聚合（同 UTC 日
//! 只留该日最后一份）+ 每章硬上限（保留总数 ≤ max）。两条不变量（负路径测试钉死）：
//! ①每章至少保留最近 K 份（min_keep_per_chapter）；②每章最近一笔 structure 存档
//! 永不清除（R61 撤销依赖它）。
//!
//! 确定性：组内排序 created_at（ISO 字典序=时间序，Rust 字节序对 ASCII 与 TS
//! 码点序一致——1684 收敛口径）升序、tie 按 id 升序；输出 keep_ids 新→旧、
//! delete_ids 旧→新、章节号升序。
//!
//! 镜像：`packages/core/src/state/version-prune.ts`（shared golden
//! `packages/core/src/__tests__/golden/version-prune-vectors.json` 双端同读，
//! tests/golden_version_prune_diff.rs 消费）。端点：
//! GET /api/v1/books/:id/versions/stats 与 POST …/versions/prune（首版
//! **只报告不清理**——prune 恒 dry-run、executed:false，存量书零行为变化）。

use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};

/// 结构事务存档源——R61 撤销依赖的「最近一笔 structure 永不清除」。
const STRUCTURE_SOURCE: &str = "structure";

/// 端点/调用方的原始参数面：`None` = 缺席或非整数（对齐 TS `Number(undefined)`
/// → NaN → `Number.isInteger` false 的路径；错误消息三段与 TS 逐字同文）。
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct VersionPruneParams {
    pub keep_recent: Option<i64>,
    pub max_per_chapter: Option<i64>,
    pub min_keep_per_chapter: Option<i64>,
}

/// 参数错误（两腿同文；端点层 400）。对齐 TS `VersionPruneParamsError`。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct VersionPruneParamsError(pub String);

/// 校验通过后的参数（usize 域，纯函数内部用）。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct ValidatedParams {
    keep_recent: usize,
    max_per_chapter: usize,
    min_keep_per_chapter: usize,
}

impl VersionPruneParams {
    /// 校验顺序与 TS validateParams 一致（min → keep → max）——三个全缺时
    /// 落 minKeep 消息，与 TS NaN 首撞同位。
    fn validate(&self) -> Result<ValidatedParams, VersionPruneParamsError> {
        let as_usize = |value: Option<i64>, message: &str| {
            value
                .filter(|v| *v >= 0)
                .map(|v| v as usize)
                .ok_or_else(|| VersionPruneParamsError(message.to_string()))
        };
        let min_keep_per_chapter = as_usize(
            self.min_keep_per_chapter,
            "Invalid prune params: minKeepPerChapter must be an integer >= 1",
        )?;
        if min_keep_per_chapter < 1 {
            return Err(VersionPruneParamsError(
                "Invalid prune params: minKeepPerChapter must be an integer >= 1".to_string(),
            ));
        }
        let keep_recent = as_usize(
            self.keep_recent,
            "Invalid prune params: keepRecent must be an integer >= 0",
        )?;
        let max_per_chapter = as_usize(
            self.max_per_chapter,
            // max 的域错误只有「< min」一种（负数已由 as_usize 兜住）。
            "Invalid prune params: maxPerChapter must be an integer >= minKeepPerChapter",
        )?;
        if max_per_chapter < min_keep_per_chapter {
            return Err(VersionPruneParamsError(
                "Invalid prune params: maxPerChapter must be an integer >= minKeepPerChapter"
                    .to_string(),
            ));
        }
        Ok(ValidatedParams {
            keep_recent,
            max_per_chapter,
            min_keep_per_chapter,
        })
    }
}

/// 版本清单条目（借视图——调用方从 [`crate::state::chapter_workspace::ChapterVersion`]
/// 或 JSON 向量映射，零拷贝）。`source` 为 id 片段形态（`as_id_segment`）。
#[derive(Debug, Clone, Copy)]
pub struct VersionPruneInput<'a> {
    pub chapter_number: u32,
    pub id: &'a str,
    pub source: &'a str,
    /// ISO8601 UTC（list_chapter_versions 同源）。
    pub created_at: &'a str,
    pub character_count: usize,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct VersionPrunePlanChapter {
    pub chapter_number: u32,
    /// 保留清单（新→旧）。
    pub keep_ids: Vec<String>,
    /// 将删清单（旧→新；首版 dry-run 不执行）。
    pub delete_ids: Vec<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct VersionPruneTotals {
    pub keep_count: usize,
    pub delete_count: usize,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct VersionPrunePlan {
    pub chapters: Vec<VersionPrunePlanChapter>,
    pub totals: VersionPruneTotals,
}

/// 版本保留计划（纯函数、确定性）。
///
/// 输入可为任意顺序（函数内部排序）；同一版本清单+参数 ⇒ 同一计划。
pub fn version_prune_plan(
    versions: &[VersionPruneInput<'_>],
    params: &VersionPruneParams,
) -> Result<VersionPrunePlan, VersionPruneParamsError> {
    let validated = params.validate()?;

    let mut by_chapter: BTreeMap<u32, Vec<&VersionPruneInput>> = BTreeMap::new();
    for version in versions {
        by_chapter
            .entry(version.chapter_number)
            .or_default()
            .push(version);
    }

    let mut chapters = Vec::with_capacity(by_chapter.len());
    let mut totals = VersionPruneTotals {
        keep_count: 0,
        delete_count: 0,
    };

    for (chapter_number, mut bucket) in by_chapter {
        // asc：created_at 字典序升序，tie 按 id 升序（id 含 13 位毫秒前缀——同
        // created_at 的 tie 由 id 全串码点决出，golden tie-break 例钉死）。
        bucket.sort_by(|a, b| a.created_at.cmp(b.created_at).then_with(|| a.id.cmp(b.id)));
        let total = bucket.len();

        // 受保护面：最近 keep_recent 份（asc 尾部）；不变量下限 min_keep 份；
        // 最近一笔 structure。
        let recent_cut = total.saturating_sub(validated.keep_recent);
        let floor_cut = total.saturating_sub(validated.min_keep_per_chapter);
        let recent_protected: HashSet<&str> = bucket[recent_cut.min(total)..]
            .iter()
            .map(|v| v.id)
            .collect();
        let floor_protected: HashSet<&str> = bucket[floor_cut.min(total)..]
            .iter()
            .map(|v| v.id)
            .collect();
        let structure_protected: HashSet<&str> = bucket
            .iter()
            .rev()
            .find(|v| v.source == STRUCTURE_SOURCE)
            .map(|v| HashSet::from([v.id]))
            .unwrap_or_default();

        let mut keep: BTreeSet<&str> = BTreeSet::new();
        keep.extend(recent_protected.iter().copied());
        keep.extend(floor_protected.iter().copied());
        keep.extend(structure_protected.iter().copied());

        // 旧版按日聚合：非最近 N 份里，同 UTC 日只留该日最后一份（asc 序最大者）。
        // day = created_at 前 10 字节（YYYY-MM-DD，ISO ASCII——get 越界回退全串，
        // 对齐 TS slice(0, 10) 的短串行为）。
        let mut daily_keeper: HashMap<&str, &VersionPruneInput> = HashMap::new();
        for version in bucket
            .iter()
            .take(total.saturating_sub(validated.keep_recent))
        {
            let day = version.created_at.get(..10).unwrap_or(version.created_at);
            let current = daily_keeper.get(day);
            let wins = match current {
                None => true,
                Some(current) => {
                    version.created_at > current.created_at
                        || (version.created_at == current.created_at && version.id > current.id)
                }
            };
            if wins {
                daily_keeper.insert(day, version);
            }
        }
        let daily_keepers: HashSet<&str> = daily_keeper.values().map(|v| v.id).collect();
        keep.extend(daily_keepers.iter().copied());

        // 硬上限：保留总数 > max → 从最旧的非受保护版本开始删。
        // 候选删除序 = asc 序中非 (floor|structure) 的 keeper，最旧优先。
        let mut delete_ids: Vec<String> = Vec::new();
        if keep.len() > validated.max_per_chapter {
            for version in bucket.iter() {
                if keep.len() <= validated.max_per_chapter {
                    break;
                }
                if keep.contains(version.id)
                    && !floor_protected.contains(version.id)
                    && !structure_protected.contains(version.id)
                {
                    keep.remove(version.id);
                    delete_ids.push(version.id.to_string());
                }
            }
        }

        // 非保留且未显式入 delete 的（每日聚合淘汰者）——按 asc 序补入 delete_ids。
        for version in bucket.iter() {
            if !keep.contains(version.id) && !delete_ids.iter().any(|id| id == version.id) {
                delete_ids.push(version.id.to_string());
            }
        }
        delete_ids.sort();

        let mut keep_ids: Vec<String> = bucket
            .iter()
            .filter(|v| keep.contains(v.id))
            .map(|v| v.id.to_string())
            .collect();
        keep_ids.reverse();
        totals.keep_count += keep_ids.len();
        totals.delete_count += delete_ids.len();
        chapters.push(VersionPrunePlanChapter {
            chapter_number,
            keep_ids,
            delete_ids,
        });
    }

    Ok(VersionPrunePlan { chapters, totals })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::state::chapter_workspace::millis_to_iso;

    /// 与 TS 单测同构的版本构造助手：id 嵌毫秒+source+uuid（合版本 id 正则）。
    fn v(
        chapter_number: u32,
        day: u64,
        source: &'static str,
        seq: u64,
    ) -> (String, VersionPruneInput<'static>) {
        let ms = 1_767_225_600_000 + (day - 1) * 86_400_000 + seq * 1000;
        // 'static：leak 两个短串换借用简洁性（测试面一次性分配，量级恒定）。
        let id: &'static str =
            Box::leak(format!("{ms}_{source}_00000000-0000-4000-8000-{seq:012}").into_boxed_str());
        let created_at: &'static str = Box::leak(
            millis_to_iso(ms.try_into().unwrap())
                .unwrap()
                .into_boxed_str(),
        );
        (
            id.to_string(),
            VersionPruneInput {
                chapter_number,
                id,
                source,
                created_at,
                character_count: (100 + seq) as usize,
            },
        )
    }

    fn p(
        keep_recent: usize,
        max_per_chapter: usize,
        min_keep_per_chapter: usize,
    ) -> VersionPruneParams {
        VersionPruneParams {
            keep_recent: Some(keep_recent as i64),
            max_per_chapter: Some(max_per_chapter as i64),
            min_keep_per_chapter: Some(min_keep_per_chapter as i64),
        }
    }

    fn plan_of(versions: &[VersionPruneInput], params: &VersionPruneParams) -> VersionPrunePlan {
        version_prune_plan(versions, params).unwrap()
    }

    #[test]
    fn daily_aggregation_keeps_last_per_day() {
        let (id1, v1) = v(1, 1, "manual", 1);
        let (_id2, v2) = v(1, 1, "agent", 2);
        let (_id3, v3) = v(1, 1, "manual", 3);
        let (_id4, v4) = v(1, 2, "revision", 1);
        let plan = plan_of(&[v1, v2, v3, v4], &p(2, 4, 1));
        assert_eq!(plan.chapters.len(), 1);
        assert_eq!(plan.chapters[0].delete_ids, vec![id1]);
        assert_eq!(plan.chapters[0].keep_ids.len(), 3);
        assert_eq!(
            plan.totals,
            VersionPruneTotals {
                keep_count: 3,
                delete_count: 1
            }
        );
    }

    #[test]
    fn structure_invariant_never_deleted() {
        // structure 是第 1 日最早的版本（聚合淘汰区首位）——仍须保留。
        let (structure_id, s1) = v(1, 1, "structure", 1);
        let (_m2, m2) = v(1, 1, "manual", 2);
        let (_a3, a3) = v(1, 1, "agent", 3);
        let (_d2a, d2a) = v(1, 2, "manual", 1);
        let (_d2b, d2b) = v(1, 2, "manual", 2);
        let plan = plan_of(&[s1, m2, a3, d2a, d2b], &p(2, 4, 1));
        let chapter = &plan.chapters[0];
        assert!(!chapter.delete_ids.contains(&structure_id));
        assert!(chapter.keep_ids.contains(&structure_id));
    }

    #[test]
    fn floor_invariant_protects_recent_k_when_keep_recent_zero() {
        let (id1, v1) = v(1, 1, "manual", 1);
        let (_id2, v2) = v(1, 1, "agent", 2);
        let (_id3, v3) = v(1, 2, "manual", 3);
        let plan = plan_of(&[v1, v2, v3], &p(0, 4, 2));
        let chapter = &plan.chapters[0];
        assert_eq!(chapter.delete_ids, vec![id1]);
        assert_eq!(chapter.keep_ids.len(), 2);
    }

    #[test]
    fn hard_cap_deletes_oldest_unprotected_first() {
        let (_d1s1, d1s1) = v(1, 1, "manual", 1);
        let (d1s2, d1s2v) = v(1, 1, "agent", 2);
        let (_d2s1, d2s1) = v(1, 2, "manual", 1);
        let (_d2s2, d2s2v) = v(1, 2, "agent", 2);
        let (_d3s1, d3s1) = v(1, 3, "manual", 1);
        let (_d3s2, d3s2v) = v(1, 3, "agent", 2);
        let plan = plan_of(&[d1s1, d1s2v, d2s1, d2s2v, d3s1, d3s2v], &p(2, 3, 1));
        let chapter = &plan.chapters[0];
        // 与 golden hard-cap 例同水位：cap 从最旧非受保护 keeper（d1s2）开删；
        // 聚合淘汰者（d1s1/d2s1）补入 delete。
        assert_eq!(
            chapter.delete_ids,
            vec![d1s1.id.to_string(), d1s2, d2s1.id.to_string()]
        );
        assert_eq!(chapter.keep_ids.len(), 3);
    }

    #[test]
    fn hard_cap_never_crosses_structure_invariant() {
        let (structure_id, s1) = v(1, 1, "structure", 1);
        let (_m2, m2) = v(1, 1, "manual", 2);
        let (_a3, a3) = v(1, 1, "agent", 3);
        let (_m4, m4) = v(1, 1, "manual", 4);
        let plan = plan_of(&[s1, m2, a3, m4], &p(1, 1, 1));
        let chapter = &plan.chapters[0];
        assert!(!chapter.delete_ids.contains(&structure_id));
        assert!(chapter.keep_ids.contains(&structure_id));
    }

    #[test]
    fn deterministic_against_input_order() {
        let (_a, a) = v(1, 2, "manual", 1);
        let (_b, b) = v(1, 1, "manual", 2);
        let (_c, c) = v(1, 1, "manual", 1);
        let (_d, d) = v(1, 2, "agent", 1);
        let asc = plan_of(&[a, b, c, d], &p(2, 4, 1));
        let shuffled = plan_of(&[c, a, d, b], &p(2, 4, 1));
        assert_eq!(asc, shuffled);
    }

    #[test]
    fn multi_chapter_ascending_and_totals() {
        let (_c2a, c2a) = v(2, 1, "manual", 1);
        let (_c2b, c2b) = v(2, 1, "manual", 2);
        let (_c1a, c1a) = v(1, 1, "manual", 1);
        let (_c1b, c1b) = v(1, 1, "agent", 2);
        let plan = plan_of(&[c2a, c2b, c1a, c1b], &p(1, 4, 1));
        let numbers: Vec<u32> = plan.chapters.iter().map(|c| c.chapter_number).collect();
        assert_eq!(numbers, vec![1, 2]);
        assert_eq!(
            plan.totals,
            VersionPruneTotals {
                keep_count: 4,
                delete_count: 0
            }
        );
    }

    #[test]
    fn param_errors_match_ts_messages_verbatim() {
        let empty: [VersionPruneInput<'static>; 0] = [];
        let message = version_prune_plan(&empty, &p(1, 4, 0)).unwrap_err().0;
        assert_eq!(
            message,
            "Invalid prune params: minKeepPerChapter must be an integer >= 1"
        );
        let negative_keep = VersionPruneParams {
            keep_recent: Some(-1),
            max_per_chapter: Some(4),
            min_keep_per_chapter: Some(1),
        };
        let message = version_prune_plan(&empty, &negative_keep).unwrap_err().0;
        assert_eq!(
            message,
            "Invalid prune params: keepRecent must be an integer >= 0"
        );
        let message = version_prune_plan(&empty, &p(1, 0, 1)).unwrap_err().0;
        assert_eq!(
            message,
            "Invalid prune params: maxPerChapter must be an integer >= minKeepPerChapter"
        );
        // None（缺席/非整数）= TS NaN 同路径：三全缺落 minKeep 消息（校验顺序同位）。
        let message = version_prune_plan(&empty, &VersionPruneParams::default())
            .unwrap_err()
            .0;
        assert_eq!(
            message,
            "Invalid prune params: minKeepPerChapter must be an integer >= 1"
        );
    }

    #[test]
    fn empty_list_yields_empty_plan() {
        let plan = plan_of(&[], &p(2, 4, 1));
        assert_eq!(
            plan,
            VersionPrunePlan {
                chapters: Vec::new(),
                totals: VersionPruneTotals {
                    keep_count: 0,
                    delete_count: 0
                },
            }
        );
    }
}
