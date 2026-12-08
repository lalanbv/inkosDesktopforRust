//! 伏笔健康度分析（hook-health）。
//!
//! 移植自 `packages/core/src/utils/hook-health.ts`（192 行）。检查活跃伏笔的债务压力：
//! - 活跃数超 maxActiveHooks 上限
//! - 已进入压力区（stale/overdue/readyToResolve）但本章未推进/回收/延后
//! - 连续 noAdvanceWindow 章无真实推进
//! - newHookBurstThreshold 个新伏笔但无回收
//!
//! 全部产出 [`AuditIssue`]（warning 级）。

use std::collections::HashSet;

use crate::agents::continuity::{AuditIssue, AuditSeverity};
use crate::models::runtime_state::{HookPayoffTiming, HookRecord, HookStatus, RuntimeStateDelta};
use crate::utils::hook_governance::{
    classify_hook_disposition, collect_stale_hook_debt, HookDisposition,
};
use crate::utils::hook_lifecycle::{describe_hook_lifecycle, HookLifecycleDescription};
use crate::utils::hook_payoff_chapter::{
    assess_expected_payoff_chapter, detect_duplicate_hook_plantings, DuplicatePlantingHookInput,
    DuplicatePlantingReason, ExpectedPayoffAssessment, ExpectedPayoffStatus,
};
use crate::utils::hook_policy::HOOK_HEALTH_DEFAULTS;
use crate::utils::language::WritingLanguage;

/// hook 健康度分析输入。对齐 TS `analyzeHookHealth` 的 params。
pub struct HookHealthParams<'a> {
    pub language: WritingLanguage,
    pub chapter_number: u32,
    pub target_chapters: Option<u32>,
    pub hooks: &'a [HookRecord],
    pub delta: Option<&'a RuntimeStateDelta>,
    pub existing_hook_ids: Option<&'a [String]>,
    pub max_active_hooks: Option<u32>,
    pub stale_after_chapters: Option<u32>,
    pub no_advance_window: Option<u32>,
    pub new_hook_burst_threshold: Option<u32>,
}

/// 分析伏笔健康度，产出 warning 级 [`AuditIssue`] 列表。对齐 TS `analyzeHookHealth`。
pub fn analyze_hook_health(params: &HookHealthParams<'_>) -> Vec<AuditIssue> {
    let defaults = HOOK_HEALTH_DEFAULTS;
    let max_active_hooks = params.max_active_hooks.unwrap_or(defaults.max_active_hooks);
    let stale_after = params
        .stale_after_chapters
        .unwrap_or(defaults.stale_after_chapters);
    let no_advance_window = params
        .no_advance_window
        .unwrap_or(defaults.no_advance_window);
    let new_hook_burst = params
        .new_hook_burst_threshold
        .unwrap_or(defaults.new_hook_burst_threshold);

    let mut issues: Vec<AuditIssue> = Vec::new();

    // 活跃伏笔：非 resolved/deferred/superseded（805 号：已撤回前提非活跃债务）。
    let active_hooks: Vec<&HookRecord> = params
        .hooks
        .iter()
        .filter(|h| {
            let st = hook_status_str(h.status);
            let normalized = crate::utils::hook_lifecycle::normalize_stored_hook_status(st);
            !matches!(
                normalized,
                HookStatus::Resolved | HookStatus::Deferred | HookStatus::Superseded
            )
        })
        .collect();

    let lifecycle_entries: Vec<(&HookRecord, HookLifecycleDescription)> = active_hooks
        .iter()
        .map(|hook| {
            let lc = describe_hook_lifecycle(
                hook.payoff_timing.map(payoff_timing_str),
                Some(&hook.expected_payoff),
                Some(&hook.notes),
                hook.start_chapter,
                hook.last_advanced_chapter,
                hook_status_str(hook.status),
                params.chapter_number,
                params.target_chapters,
            );
            (*hook, lc)
        })
        .collect();

    // 上限警告。
    if active_hooks.len() as u32 > max_active_hooks {
        issues.push(warning(
            params.language,
            if params.language == WritingLanguage::En {
                format!(
                    "There are {} active hooks, above the recommended cap of {}.",
                    active_hooks.len(),
                    max_active_hooks
                )
            } else {
                format!(
                    "当前有 {} 个活跃伏笔，已经高于建议上限 {} 个。",
                    active_hooks.len(),
                    max_active_hooks
                )
            },
            if params.language == WritingLanguage::En {
                "Prefer advancing, resolving, or deferring existing debt before opening more hooks."
                    .to_string()
            } else {
                "优先推进、回收或延后已有伏笔，再继续开新伏笔。".to_string()
            },
        ));
    }

    // 压力区伏笔。
    let stale_hook_ids: HashSet<String> = collect_stale_hook_debt(
        &active_hooks.iter().copied().cloned().collect::<Vec<_>>(),
        params.chapter_number,
        params.target_chapters,
        Some(stale_after),
    )
    .iter()
    .map(|h| h.hook_id.clone())
    .collect();

    let pressured: Vec<(&HookRecord, &HookLifecycleDescription)> = lifecycle_entries
        .iter()
        .filter(|(hook, lc)| {
            stale_hook_ids.contains(&hook.hook_id) || lc.ready_to_resolve || lc.overdue
        })
        .map(|(h, lc)| (*h, lc))
        .collect();

    let unresolved: Vec<(&HookRecord, &HookLifecycleDescription)> = pressured
        .iter()
        .filter(|(hook, _)| {
            if let Some(delta) = params.delta {
                let disp = classify_hook_disposition(&hook.hook_id, delta);
                disp == HookDisposition::None || disp == HookDisposition::Mention
            } else {
                true
            }
        })
        .copied()
        .collect();

    if !unresolved.is_empty() {
        issues.push(warning(
            params.language,
            build_pressure_description(params.language, &unresolved, params.delta.is_some()),
            if params.language == WritingLanguage::En {
                "Move one pressured hook with a real payoff, escalation, or explicit defer before opening adjacent debt.".to_string()
            } else {
                "先让一个已进入压力区的伏笔发生真实推进、回收或明确延后，再继续扩展同类债务。".to_string()
            },
        ));
    } else if let Some(_window) = params.no_advance_window {
        // 无压力区未处理时，检查连续无推进。
        if !active_hooks.is_empty() {
            let latest_real_advance = active_hooks
                .iter()
                .map(|h| h.last_advanced_chapter)
                .max()
                .unwrap_or(0);
            let gap = params.chapter_number.saturating_sub(latest_real_advance);
            if gap >= no_advance_window {
                issues.push(warning(
                    params.language,
                    if params.language == WritingLanguage::En {
                        format!("No real hook advancement has landed for {gap} chapters.")
                    } else {
                        format!("已经连续 {gap} 章没有真实伏笔推进。")
                    },
                    if params.language == WritingLanguage::En {
                        "Schedule one old hook for real movement instead of opening parallel restatements.".to_string()
                    } else {
                        "下一章优先让一个旧伏笔发生真实推进，而不是继续平行重述。".to_string()
                    },
                ));
            }
        }
    }

    // 新伏笔爆发但无回收。
    if let Some(delta) = params.delta {
        let existing: HashSet<&str> = params
            .existing_hook_ids
            .map(|ids| ids.iter().map(|s| s.as_str()).collect())
            .unwrap_or_default();
        let resulting: HashSet<&str> = params.hooks.iter().map(|h| h.hook_id.as_str()).collect();
        let new_count = delta
            .hook_ops
            .upsert
            .iter()
            .filter(|h| {
                !existing.contains(h.hook_id.as_str()) && resulting.contains(h.hook_id.as_str())
            })
            .count();
        if new_count as u32 >= new_hook_burst && delta.hook_ops.resolve.is_empty() {
            issues.push(warning(
                params.language,
                if params.language == WritingLanguage::En {
                    format!("Opened {new_count} new hooks without resolving any older debt.")
                } else {
                    format!("本章新开了 {new_count} 个伏笔，但没有回收任何旧债。")
                },
                if params.language == WritingLanguage::En {
                    "Keep the hook table from ballooning by pairing new openings with old payoffs."
                        .to_string()
                } else {
                    "控制伏笔膨胀，新开伏笔时尽量配套回收旧伏笔。".to_string()
                },
            ));
        }
    }

    // R119/1819 号：预计回收章已到/已过而未回收告警（与既有半衰/压力区告警并列，
    // 恒为 warning 建议，未回收线索属写作决策不自动算错误）。
    let overdue_expected: Vec<(&HookRecord, ExpectedPayoffAssessment)> = active_hooks
        .iter()
        .filter(|hook| {
            if let Some(delta) = params.delta {
                let disp = classify_hook_disposition(&hook.hook_id, delta);
                !matches!(disp, HookDisposition::Resolve | HookDisposition::Defer)
            } else {
                true
            }
        })
        .filter_map(|hook| {
            let assessment = assess_expected_payoff_chapter(
                hook_status_str(hook.status),
                hook.expected_payoff_chapter,
                params.chapter_number,
            )?;
            matches!(
                assessment.status,
                ExpectedPayoffStatus::Due | ExpectedPayoffStatus::Overdue
            )
            .then_some((*hook, assessment))
        })
        .collect();

    if !overdue_expected.is_empty() {
        issues.push(warning(
            params.language,
            build_expected_payoff_overdue_description(params.language, &overdue_expected),
            if params.language == WritingLanguage::En {
                "Schedule a payoff, update expectedPayoffChapter, or explicitly defer the hook."
                    .to_string()
            } else {
                "请在后续章节安排回收、更新预计回收章号，或显式延后该伏笔。".to_string()
            },
        ));
    }

    issues
}

/// R119/1819 号（v19 §4 可选增补）：同章重复埋设伏笔检查（可选 warning 建议，不自动判错）。
pub fn analyze_duplicate_hook_plantings(
    hooks: &[HookRecord],
    language: WritingLanguage,
) -> Vec<AuditIssue> {
    let inputs: Vec<DuplicatePlantingHookInput<'_>> = hooks
        .iter()
        .map(|h| DuplicatePlantingHookInput {
            hook_id: h.hook_id.as_str(),
            start_chapter: h.start_chapter,
            status: hook_status_str(h.status),
            expected_payoff: h.expected_payoff.as_str(),
            notes: h.notes.as_str(),
        })
        .collect();
    let dups = detect_duplicate_hook_plantings(&inputs);
    if dups.is_empty() {
        return Vec::new();
    }
    let en = language == WritingLanguage::En;
    dups.into_iter()
        .map(|dup| {
            let reason = match dup.reason {
                DuplicatePlantingReason::SameNormalizedPayoff => {
                    if en {
                        "same expected payoff"
                    } else {
                        "预期回收描述重复"
                    }
                }
                DuplicatePlantingReason::SameNormalizedNotes => {
                    if en {
                        "same notes"
                    } else {
                        "伏笔备注重复"
                    }
                }
            };
            warning(
                language,
                if en {
                    format!(
                        "Possible duplicate hook planting in chapter {}: {} and {} ({reason}).",
                        dup.start_chapter, dup.first_hook_id, dup.duplicate_hook_id
                    )
                } else {
                    format!(
                        "第 {} 章存在疑似重复埋设的伏笔：{} 与 {}（{reason}）。",
                        dup.start_chapter, dup.first_hook_id, dup.duplicate_hook_id
                    )
                },
                if en {
                    "Consider merging duplicate threads into one canonical hook, or keep both if intentional."
                        .to_string()
                } else {
                    "建议将重复线索合并为同一伏笔，如系有意呼应可忽略。".to_string()
                },
            )
        })
        .collect()
}

fn build_expected_payoff_overdue_description(
    language: WritingLanguage,
    entries: &[(&HookRecord, ExpectedPayoffAssessment)],
) -> String {
    let en = language == WritingLanguage::En;
    let joiner = if en { ", " } else { "、" };
    let summarized: Vec<String> = entries
        .iter()
        .take(3)
        .map(|(hook, assessment)| {
            if en {
                if assessment.overdue_by > 0 {
                    format!(
                        "{} (expected ch. {}, overdue by {})",
                        hook.hook_id, assessment.expected_chapter, assessment.overdue_by
                    )
                } else {
                    format!(
                        "{} (expected ch. {}, due this chapter)",
                        hook.hook_id, assessment.expected_chapter
                    )
                }
            } else if assessment.overdue_by > 0 {
                format!(
                    "{}（预计第 {} 章回收，已过期 {} 章）",
                    hook.hook_id, assessment.expected_chapter, assessment.overdue_by
                )
            } else {
                format!(
                    "{}（预计第 {} 章回收，本章到期）",
                    hook.hook_id, assessment.expected_chapter
                )
            }
        })
        .collect();
    let suffix = if entries.len() > summarized.len() {
        let more = entries.len() - summarized.len();
        if en {
            format!(", +{more} more")
        } else {
            format!("，另有 {more} 条")
        }
    } else {
        String::new()
    };
    let list = summarized.join(joiner);
    if en {
        format!(
            "Hooks have reached or passed their expected payoff chapter without resolution: {list}{suffix}."
        )
    } else {
        format!("以下伏笔已到达或超过预计回收章号仍未回收：{list}{suffix}。")
    }
}

/// 压力区描述（top3 摘要 + 剩余计数）。对齐 TS `buildPressureDescription`。
fn build_pressure_description(
    language: WritingLanguage,
    entries: &[(&HookRecord, &HookLifecycleDescription)],
    mentions_current_chapter: bool,
) -> String {
    let en = language == WritingLanguage::En;
    let joiner = if en { ", " } else { "、" };
    let summarized: Vec<String> = entries
        .iter()
        .take(3)
        .map(|(hook, lc)| {
            let timing =
                crate::utils::hook_lifecycle::localize_hook_payoff_timing(lc.timing, language);
            let pressure = localize_pressure_label(lc, language);
            if en {
                format!("{} ({}, {})", hook.hook_id, timing, pressure)
            } else {
                format!("{}（{}，{}）", hook.hook_id, timing, pressure)
            }
        })
        .collect();
    let suffix = if entries.len() > summarized.len() {
        let more = entries.len() - summarized.len();
        if en {
            format!(", +{more} more")
        } else {
            format!("，另有 {more} 条")
        }
    } else {
        String::new()
    };
    let list = summarized.join(joiner);
    if en {
        if mentions_current_chapter {
            format!("Hooks are already under payoff pressure but this chapter left them untouched: {list}{suffix}.")
        } else {
            format!(
                "Hooks are already under payoff pressure without recent movement: {list}{suffix}."
            )
        }
    } else if mentions_current_chapter {
        format!("这些伏笔已经进入回收/推进压力，但本章没有真正处理：{list}{suffix}。")
    } else {
        format!("这些伏笔已经进入回收/推进压力，但近期没有真实推进：{list}{suffix}。")
    }
}

/// 压力标签本地化。对齐 TS `localizePressureLabel`。
fn localize_pressure_label(
    lc: &HookLifecycleDescription,
    language: WritingLanguage,
) -> &'static str {
    if lc.overdue {
        return if language == WritingLanguage::En {
            "overdue"
        } else {
            "已逾期"
        };
    }
    if lc.ready_to_resolve {
        return if language == WritingLanguage::En {
            "ready to pay off"
        } else {
            "可回收"
        };
    }
    if language == WritingLanguage::En {
        "stale"
    } else {
        "陈旧"
    }
}

fn warning(language: WritingLanguage, description: String, suggestion: String) -> AuditIssue {
    AuditIssue {
        severity: AuditSeverity::Warning,
        category: if language == WritingLanguage::En {
            "Hook Debt"
        } else {
            "伏笔债务"
        }
        .to_string(),
        description,
        suggestion,
        repair_scope: None,
    }
}

/// HookStatus 枚举 → 静态 serde 名（零堆分配）。
const fn hook_status_str(status: HookStatus) -> &'static str {
    match status {
        HookStatus::Open => "open",
        HookStatus::Progressing => "progressing",
        HookStatus::Deferred => "deferred",
        HookStatus::Resolved => "resolved",
        HookStatus::Superseded => "superseded",
    }
}

/// HookPayoffTiming 枚举 → 静态 serde 名（零堆分配）。
const fn payoff_timing_str(timing: HookPayoffTiming) -> &'static str {
    match timing {
        HookPayoffTiming::Immediate => "immediate",
        HookPayoffTiming::NearTerm => "near-term",
        HookPayoffTiming::MidArc => "mid-arc",
        HookPayoffTiming::SlowBurn => "slow-burn",
        HookPayoffTiming::Endgame => "endgame",
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::models::runtime_state::{HookOps, HookStatus};

    fn hook(id: &str, start: u32, last_adv: u32, timing: Option<HookPayoffTiming>) -> HookRecord {
        HookRecord {
            kind: None,
            hook_id: id.into(),
            start_chapter: start,
            hook_type: "mystery".into(),
            status: HookStatus::Open,
            status_raw: String::new(),
            last_advanced_chapter: last_adv,
            expected_payoff: "Reveal the hidden truth".into(),
            expected_payoff_chapter: None,
            payoff_timing: timing,
            notes: "Still unresolved".into(),
            depends_on: None,
            pays_off_in_arc: None,
            core_hook: None,
            half_life_chapters: None,
            advanced_count: None,
            promoted: None,
            source_fingerprint: None,
        }
    }

    fn params<'a>(
        language: WritingLanguage,
        chapter: u32,
        hooks: &'a [HookRecord],
    ) -> HookHealthParams<'a> {
        HookHealthParams {
            language,
            chapter_number: chapter,
            target_chapters: Some(40),
            hooks,
            delta: None,
            existing_hook_ids: None,
            max_active_hooks: None,
            stale_after_chapters: None,
            no_advance_window: None,
            new_hook_burst_threshold: None,
        }
    }

    #[test]
    fn no_issues_when_few_active_hooks() {
        // 新埋伏笔（start=lastAdv=chapter=2），age 小，不在压力区。
        let hooks = vec![hook("h001", 2, 2, Some(HookPayoffTiming::MidArc))];
        let issues = analyze_hook_health(&params(WritingLanguage::Zh, 2, &hooks));
        assert!(issues.is_empty(), "{issues:?}");
    }

    // R119/1819 号：预计回收章已到/已过而未回收 → warning（终态/延后不告警）。
    #[test]
    fn warns_when_expected_payoff_chapter_reached_without_resolution() {
        let mut overdue = hook("h001", 2, 4, Some(HookPayoffTiming::MidArc));
        overdue.expected_payoff_chapter = Some(8);
        let mut due = hook("h002", 2, 4, Some(HookPayoffTiming::NearTerm));
        due.expected_payoff_chapter = Some(10);
        let issues = analyze_hook_health(&params(WritingLanguage::Zh, 11, &[overdue, due]));
        let hit = issues.iter().find(|i| {
            i.description.contains("预计第 8 章回收") && i.description.contains("预计第 10 章回收")
        });
        assert!(hit.is_some(), "{issues:?}");

        // resolved 终态不告警。
        let mut done = hook("h003", 2, 4, Some(HookPayoffTiming::MidArc));
        done.expected_payoff_chapter = Some(8);
        done.status = HookStatus::Resolved;
        let issues = analyze_hook_health(&params(WritingLanguage::Zh, 20, &[done]));
        assert!(
            issues
                .iter()
                .all(|i| !i.description.contains("预计第 8 章回收")),
            "{issues:?}"
        );

        // 未来章号不告警。
        let mut future = hook("h004", 2, 4, Some(HookPayoffTiming::SlowBurn));
        future.expected_payoff_chapter = Some(30);
        let issues = analyze_hook_health(&params(WritingLanguage::Zh, 11, &[future]));
        assert!(
            issues
                .iter()
                .all(|i| !i.description.contains("预计第 30 章回收")),
            "{issues:?}"
        );
    }

    // R119/1819 号：同章重复埋设可选告警（同 payoff 同构命中、终态不参与）。
    #[test]
    fn duplicate_planting_analysis_flags_same_chapter_same_payoff() {
        let mut a = hook("h-a", 3, 3, None);
        a.expected_payoff = "揭开玉佩里的前朝密诏".into();
        let mut b = hook("h-b", 3, 3, None);
        b.expected_payoff = "揭开玉佩里的前朝密诏！".into();
        let mut done = hook("h-done", 3, 3, None);
        done.expected_payoff = "揭开玉佩里的前朝密诏".into();
        done.status = HookStatus::Resolved;

        let issues = analyze_duplicate_hook_plantings(&[a, b, done], WritingLanguage::Zh);
        assert_eq!(issues.len(), 1, "{issues:?}");
        assert!(issues[0].description.contains("h-a"));
        assert!(issues[0].description.contains("h-b"));
        assert!(issues[0].description.contains("第 3 章"));
    }

    #[test]
    fn warns_when_active_hooks_exceed_cap() {
        // 13 个活跃 > max 12。
        let hooks: Vec<HookRecord> = (1..=13)
            .map(|i| hook(&format!("h{i:03}"), 1, 1, Some(HookPayoffTiming::SlowBurn)))
            .collect();
        let issues = analyze_hook_health(&params(WritingLanguage::Zh, 5, &hooks));
        assert!(issues
            .iter()
            .any(|i| i.description.contains("高于建议上限")));
    }

    #[test]
    fn warns_when_no_advance_for_long_window() {
        // 1 个活跃 hook，lastAdvanced=1，当前 10 → gap=9 >= noAdvanceWindow(5)。
        let hooks = vec![hook("h001", 1, 1, Some(HookPayoffTiming::SlowBurn))];
        let mut p = params(WritingLanguage::Zh, 10, &hooks);
        p.no_advance_window = Some(5);
        let issues = analyze_hook_health(&p);
        assert!(issues
            .iter()
            .any(|i| i.description.contains("连续 9 章没有真实伏笔推进")));
    }

    #[test]
    fn english_language_emits_english_messages() {
        let hooks: Vec<HookRecord> = (1..=13)
            .map(|i| hook(&format!("h{i:03}"), 1, 1, Some(HookPayoffTiming::SlowBurn)))
            .collect();
        let issues = analyze_hook_health(&params(WritingLanguage::En, 5, &hooks));
        assert!(issues
            .iter()
            .any(|i| i.description.contains("above the recommended cap")));
        assert!(issues.iter().all(|i| i.category == "Hook Debt"));
    }

    #[test]
    fn new_hook_burst_without_resolve_warns() {
        // delta 含 2 个 upsert 新 hook，无 resolve。
        let existing: Vec<HookRecord> = vec![hook("h001", 1, 1, Some(HookPayoffTiming::MidArc))];
        // resulting hooks 含 h001 + h002 + h003（新）。
        let mut resulting = existing.clone();
        resulting.push(hook("h002", 5, 5, Some(HookPayoffTiming::MidArc)));
        resulting.push(hook("h003", 5, 5, Some(HookPayoffTiming::MidArc)));
        let upsert_new = vec![
            hook("h002", 5, 5, Some(HookPayoffTiming::MidArc)),
            hook("h003", 5, 5, Some(HookPayoffTiming::MidArc)),
        ];
        let delta = RuntimeStateDelta {
            chapter: 5,
            current_state_patch: None,
            hook_ops: HookOps {
                upsert: upsert_new,
                mention: vec![],
                resolve: vec![],
                defer: vec![],
            },
            new_hook_candidates: vec![],
            chapter_summary: None,
            notes: vec![],
        };
        let existing_ids = vec!["h001".to_string()];
        let p = HookHealthParams {
            language: WritingLanguage::Zh,
            chapter_number: 5,
            target_chapters: Some(40),
            hooks: &resulting,
            delta: Some(&delta),
            existing_hook_ids: Some(&existing_ids),
            max_active_hooks: None,
            stale_after_chapters: None,
            no_advance_window: None,
            new_hook_burst_threshold: None,
        };
        let issues = analyze_hook_health(&p);
        assert!(issues.iter().any(|i| i
            .description
            .contains("本章新开了 2 个伏笔，但没有回收任何旧债")));
    }

    #[test]
    fn resolved_and_deferred_hooks_excluded_from_active() {
        let mut h_resolved = hook("h001", 1, 1, Some(HookPayoffTiming::MidArc));
        h_resolved.status = HookStatus::Resolved;
        let mut h_deferred = hook("h002", 1, 1, Some(HookPayoffTiming::MidArc));
        h_deferred.status = HookStatus::Deferred;
        let hooks = vec![h_resolved, h_deferred];
        // 全部非活跃 → 无 issue（活跃数为 0）。
        let issues = analyze_hook_health(&params(WritingLanguage::Zh, 5, &hooks));
        assert!(issues.is_empty(), "{issues:?}");
    }

    #[test]
    fn pressure_description_truncates_to_three_with_suffix() {
        // 构造 4 个 overdue hook（lastAdvanced=1, chapter=20, slow-burn overdue_age=12）。
        let hooks: Vec<HookRecord> = (1..=4)
            .map(|i| hook(&format!("h{i:03}"), 1, 1, Some(HookPayoffTiming::SlowBurn)))
            .collect();
        let lifecycle_pairs: Vec<(&HookRecord, HookLifecycleDescription)> = hooks
            .iter()
            .map(|h| {
                let lc = describe_hook_lifecycle(
                    Some("slow-burn"),
                    Some(&h.expected_payoff),
                    Some(&h.notes),
                    h.start_chapter,
                    h.last_advanced_chapter,
                    "open",
                    20,
                    Some(40),
                );
                (h, lc)
            })
            .collect();
        let unresolved: Vec<(&HookRecord, &HookLifecycleDescription)> =
            lifecycle_pairs.iter().map(|(h, lc)| (*h, lc)).collect();
        let desc = build_pressure_description(WritingLanguage::Zh, &unresolved, false);
        assert!(desc.contains("另有 1 条"), "应显示剩余计数: {desc}");
        assert!(desc.contains("h001"));
    }
}
