//! 状态投影渲染（hooks/summaries/currentState → markdown）。
//!
//! 移植自 `packages/core/src/state/state-projections.ts`（255 行，纯函数）。
//! 依赖：[`render_hook_diagnostic_marker`]（hook-stale-detection）+
//! [`resolve_hook_payoff_timing`]/[`localize_hook_payoff_timing`]（hook-lifecycle）+ 模型。

use crate::models::runtime_state::{
    ChapterSummariesState, CurrentStateFact, CurrentStateState, HooksState,
};
use crate::utils::hook_lifecycle::{localize_hook_payoff_timing, resolve_hook_payoff_timing};
use crate::utils::hook_stale_detection::{compute_hook_diagnostics, render_hook_diagnostic_marker};
use crate::utils::language::WritingLanguage;

// 表格单元格转义：810 号补换行→<br>（撤回 notes 多行截行实锤，TS 7e60e13f 对偶）；
// 816 号收敛到 utils::markdown_table 单一真源（此前 5 处物理拷贝各自漂移）。
use crate::utils::markdown_table::escape_table_cell;

// ---- hooks 投影 ----

pub fn render_hooks_projection(
    state: &HooksState,
    language: WritingLanguage,
    current_chapter: Option<u32>,
) -> String {
    let en = language == WritingLanguage::En;
    let title = if en { "# Pending Hooks" } else { "# 伏笔池" };
    // R23/407 号：第 14 列 kind——406 号走查发现 settle 落盘投影丢分类列
    // （TS 落盘走 renderHookSnapshot 已含第 14 列），补齐双端一致。
    let headers = if en {
        [
            "| hook_id | start_chapter | type | status | last_advanced_chapter | expected_payoff | payoff_timing | depends_on | pays_off_in_arc | core_hook | half_life | promoted | notes | kind |",
            "| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |",
        ]
    } else {
        [
            "| hook_id | 起始章节 | 类型 | 状态 | 最近推进 | 预期回收 | 回收节奏 | 上游依赖 | 回收卷 | 核心 | 半衰期 | 升级 | 备注 | 分类 |",
            "| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |",
        ]
    };

    let diagnostics = current_chapter.map(|c| compute_hook_diagnostics(&state.hooks, c));

    let mut sorted: Vec<_> = state.hooks.iter().collect();
    sorted.sort_by(|a, b| {
        a.start_chapter
            .cmp(&b.start_chapter)
            .then_with(|| a.last_advanced_chapter.cmp(&b.last_advanced_chapter))
            .then_with(|| a.hook_id.cmp(&b.hook_id))
    });

    let mut rows: Vec<String> = Vec::new();
    for hook in sorted {
        let marker = diagnostics
            .as_ref()
            .and_then(|d| d.get(&hook.hook_id))
            .map(|diag| render_hook_diagnostic_marker(diag, language))
            .unwrap_or_default();
        let status_str = hook_status_str(hook.status);
        let status_cell = if marker.is_empty() {
            status_str.to_string()
        } else {
            format!("{} ({})", status_str, marker)
        };

        let timing = resolve_hook_payoff_timing(
            hook.payoff_timing.map(|t| match t {
                crate::models::runtime_state::HookPayoffTiming::Immediate => "immediate",
                crate::models::runtime_state::HookPayoffTiming::NearTerm => "near-term",
                crate::models::runtime_state::HookPayoffTiming::MidArc => "mid-arc",
                crate::models::runtime_state::HookPayoffTiming::SlowBurn => "slow-burn",
                crate::models::runtime_state::HookPayoffTiming::Endgame => "endgame",
            }),
            Some(&hook.expected_payoff),
            Some(&hook.notes),
        );
        let timing_label = localize_hook_payoff_timing(timing, language);

        let cells = [
            hook.hook_id.clone(),
            hook.start_chapter.to_string(),
            hook.hook_type.clone(),
            status_cell,
            hook.last_advanced_chapter.to_string(),
            hook.expected_payoff.clone(),
            timing_label.to_string(),
            render_depends_on_cell(hook.depends_on.as_deref(), language).to_string(),
            hook.pays_off_in_arc.clone().unwrap_or_default(),
            render_core_hook_cell(hook.core_hook == Some(true), language).to_string(),
            render_half_life_cell(hook.half_life_chapters).to_string(),
            render_promoted_cell(hook.promoted, language).to_string(),
            hook.notes.clone(),
            // R23/407 号：第 14 列 kind（规范 id，无 kind 空单元格）。
            hook.kind
                .map(crate::utils::hook_kind::hook_kind_id)
                .unwrap_or_default()
                .to_string(),
        ];
        let escaped: Vec<String> = cells.iter().map(|c| escape_table_cell(c)).collect();
        rows.push(format!("| {} |", escaped.join(" | ")));
    }

    let mut out = vec![title.to_string(), String::new()];
    out.extend(headers.iter().map(|s| s.to_string()));
    out.extend(rows);
    out.push(String::new());
    out.join("\n")
}

fn hook_status_str(s: crate::models::runtime_state::HookStatus) -> &'static str {
    use crate::models::runtime_state::HookStatus;
    match s {
        HookStatus::Open => "open",
        HookStatus::Progressing => "progressing",
        HookStatus::Deferred => "deferred",
        HookStatus::Resolved => "resolved",
        HookStatus::Superseded => "superseded",
    }
}

fn render_depends_on_cell(ids: Option<&[String]>, language: WritingLanguage) -> String {
    let empty = language == WritingLanguage::En;
    match ids {
        None | Some([]) => if empty { "none" } else { "无" }.to_string(),
        Some(list) => format!("[{}]", list.join(", ")),
    }
}

fn render_core_hook_cell(is_core: bool, language: WritingLanguage) -> String {
    if language == WritingLanguage::En {
        if is_core { "true" } else { "false" }.into()
    } else if is_core {
        "是".into()
    } else {
        "否".into()
    }
}

fn render_half_life_cell(value: Option<u32>) -> String {
    match value {
        Some(v) if v > 0 => v.to_string(),
        _ => String::new(),
    }
}

fn render_promoted_cell(value: Option<bool>, language: WritingLanguage) -> String {
    match value {
        None => String::new(),
        Some(v) => {
            if language == WritingLanguage::En {
                if v { "true" } else { "false" }.into()
            } else if v {
                "是".into()
            } else {
                "否".into()
            }
        }
    }
}

// ---- chapter summaries 投影 ----

pub fn render_chapter_summaries_projection(
    state: &ChapterSummariesState,
    language: WritingLanguage,
) -> String {
    let en = language == WritingLanguage::En;
    let title = if en {
        "# Chapter Summaries"
    } else {
        "# 章节摘要"
    };
    // R2/359 号：末尾增冲突强度/揭示强度两列；缺分（旧章/旧书）渲染空单元格。
    let headers = if en {
        [
            "| Chapter | Title | Characters | Key Events | State Changes | Hook Activity | Mood | Chapter Type | Conflict | Reveal |",
            "| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |",
        ]
    } else {
        [
            "| 章节 | 标题 | 出场人物 | 关键事件 | 状态变化 | 伏笔动态 | 情绪基调 | 章节类型 | 冲突强度 | 揭示强度 |",
            "| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |",
        ]
    };

    let mut sorted: Vec<_> = state.rows.iter().collect();
    sorted.sort_by_key(|a| a.chapter);

    let rows: Vec<String> = sorted
        .iter()
        .map(|s| {
            let cells = [
                s.chapter.to_string(),
                s.title.clone(),
                s.characters.clone(),
                s.events.clone(),
                s.state_changes.clone(),
                s.hook_activity.clone(),
                s.mood.clone(),
                s.chapter_type.clone(),
                s.conflict_level.map(|v| v.to_string()).unwrap_or_default(),
                s.reveal_level.map(|v| v.to_string()).unwrap_or_default(),
            ];
            let escaped: Vec<String> = cells.iter().map(|c| escape_table_cell(c)).collect();
            format!("| {} |", escaped.join(" | "))
        })
        .collect();

    let mut out = vec![title.to_string(), String::new()];
    out.extend(headers.iter().map(|s| s.to_string()));
    out.extend(rows);
    out.push(String::new());
    out.join("\n")
}

// ---- current state 投影 ----

/// SPO 事实表投影（TS 2.0 形态，上游 7e60e13f；R65 1b 收敛——此前本函数是 1.x
/// 「字段|值」槽位表忠实移植，与 TS 腿落盘形态分裂，且 fork 恢复面（TS bootstrap
/// 与本仓 state_bootstrap 的 md 重建）读不了 TS 2.0 写出的 SPO md=表头当数据行、
/// SPO 错位）。1.x 槽位/additional 渲染逻辑随形态收敛退役（槽位语义由解析面
/// legacy 兼容承载，恢复后进结构化状态统一走 SPO 投影）。
///
/// `include_expired`（R65 1b 消费点②「生效章—失效章展示」）：
/// - `false`（active-only，上游语义）：只渲染当前有效事实——LLM 上下文面
///   （forecast）沿用，与 1701 号「写作上下文只含有效事实」定线一致；
/// - `true`（状态文档面，runtime_state_store 落盘/重投影）：渲染全量，失效行带
///   失效章实值——1699 号「保留历史」在 md 层成立，JSON 损坏走 bootstrap 从 md
///   重建时历史无损（此前活跃过滤会把恢复链的历史全部洗掉）。
///
/// 排序：`String::cmp` 字节序 == Unicode 码点序，与 TS `compareByCodePoint`
/// 三键同口径（1684 号；此前 TS 侧是 localeCompare=ICU 序，连 ASCII 大小写都
/// 与码点序不同，随形态收敛一并收编）。
pub fn render_current_state_projection(
    state: &CurrentStateState,
    language: WritingLanguage,
    include_expired: bool,
) -> String {
    let en = language == WritingLanguage::En;
    let (title, header, label_chapter) = if en {
        (
            "# Current State",
            "| Subject | Predicate | Object | Valid from | Valid until | Source chapter |",
            "Current chapter",
        )
    } else {
        (
            "# 当前状态",
            "| 主体 | 关系 / 属性 | 当前事实 | 生效章节 | 失效章节 | 来源章节 |",
            "当前章节",
        )
    };

    let mut facts: Vec<&CurrentStateFact> = state
        .facts
        .iter()
        // active-only 模式按有效期过滤（上游 `validUntil === null || >= chapter`
        // 语义；判定单源 `CurrentStateFact::is_active_at`，1699 号）。
        .filter(|f| include_expired || f.is_active_at(state.chapter))
        .collect();
    facts.sort_by(|a, b| {
        a.subject
            .cmp(&b.subject)
            .then_with(|| a.predicate.cmp(&b.predicate))
            .then_with(|| a.object.cmp(&b.object))
    });

    let mut lines: Vec<String> = vec![
        title.into(),
        String::new(),
        format!("> {label_chapter}: {}", state.chapter),
        String::new(),
        header.into(),
        "| --- | --- | --- | --- | --- | --- |".into(),
    ];
    for fact in facts {
        // 失效章节列：活跃事实空单元格（未失效），失效行实值（消费点②）。
        // 单 format! 直拼（分配预算基准 projections_current_state_100 在位：
        // cells 数组+escaped Vec+join 的写法单次 1519 超预算 1412，直拼省掉
        // 每行 4 次中间分配逼近 escape floor）。
        lines.push(format!(
            "| {} | {} | {} | {} | {} | {} |",
            escape_table_cell(&fact.subject),
            escape_table_cell(&fact.predicate),
            escape_table_cell(&fact.object),
            escape_table_cell(&fact.valid_from_chapter.to_string()),
            escape_table_cell(
                &fact
                    .valid_until_chapter
                    .map(|until| until.to_string())
                    .unwrap_or_default(),
            ),
            escape_table_cell(&fact.source_chapter.to_string()),
        ));
    }
    lines.push(String::new());
    lines.join("\n")
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::models::runtime_state::{ChapterSummaryRow, HookRecord, HookStatus, HooksState};

    fn hook(id: &str) -> HookRecord {
        HookRecord {
            kind: None,
            hook_id: id.into(),
            start_chapter: 1,
            hook_type: "plot".into(),
            status: HookStatus::Open,
            status_raw: String::new(),
            last_advanced_chapter: 0,
            expected_payoff: "soon".into(),
            payoff_timing: None,
            notes: String::new(),
            depends_on: None,
            pays_off_in_arc: None,
            core_hook: None,
            half_life_chapters: None,
            advanced_count: None,
            promoted: None,
        }
    }

    #[test]
    fn hooks_projection_zh_headers() {
        let state = HooksState {
            hooks: vec![hook("h1")],
        };
        let md = render_hooks_projection(&state, WritingLanguage::Zh, None);
        assert!(md.contains("# 伏笔池"));
        assert!(md.contains("| 起始章节 |"));
        assert!(md.contains("h1"));
    }

    #[test]
    fn hooks_projection_emits_kind_column() {
        // R23/407 号：settle 落盘投影必须保住第 14 列分类（此前 13 列丢 kind）。
        use crate::models::runtime_state::HookKind;
        let mut seeded = hook("H01");
        seeded.kind = Some(HookKind::Suspense);
        let md = render_hooks_projection(
            &HooksState {
                hooks: vec![seeded],
            },
            WritingLanguage::Zh,
            None,
        );
        assert!(md.contains("| hook_id | 起始章节 | 类型 | 状态 | 最近推进 | 预期回收 | 回收节奏 | 上游依赖 | 回收卷 | 核心 | 半衰期 | 升级 | 备注 | 分类 |"));
        assert!(md.contains(
            "| H01 | 1 | plot | open | 0 | soon | 近期 | 无 |  | 否 |  |  |  | suspense |"
        ));
        // 无 kind：第 14 列输出空单元格（列数保持 14）。
        let bare = render_hooks_projection(
            &HooksState {
                hooks: vec![hook("h2")],
            },
            WritingLanguage::Zh,
            None,
        );
        let row = bare.lines().find(|l| l.contains("h2")).unwrap();
        assert_eq!(row.split('|').count(), 16); // 14 cells + 首尾空段
    }

    #[test]
    fn hooks_projection_en_with_diagnostics() {
        let state = HooksState {
            hooks: vec![hook("h1")],
        };
        let md = render_hooks_projection(&state, WritingLanguage::En, Some(50));
        // distance 49 > halfLife 30 → stale marker
        assert!(md.contains("stale"));
    }

    #[test]
    fn chapter_summaries_projection_sorted() {
        let state = ChapterSummariesState {
            rows: vec![
                ChapterSummaryRow {
                    chapter: 5,
                    title: "five".into(),
                    ..Default::default()
                },
                ChapterSummaryRow {
                    chapter: 2,
                    title: "two".into(),
                    ..Default::default()
                },
            ],
        };
        let md = render_chapter_summaries_projection(&state, WritingLanguage::Zh);
        let two_pos = md.find("two").unwrap();
        let five_pos = md.find("five").unwrap();
        assert!(two_pos < five_pos); // 升序
    }

    #[test]
    fn current_state_renders_spo_six_columns_with_codepoint_order() {
        // R65 1b：SPO 六列表（TS 2.0 形态收敛）+ 码点序（Zebra U+005A < apple
        // U+0061；旧 localeCompare 面若残留会把 apple 排前）。note_1 不再走
        // additional 分段（槽位/additional 形态退役）。
        let state = CurrentStateState {
            chapter: 7,
            facts: vec![
                CurrentStateFact {
                    subject: "p".into(),
                    predicate: "当前位置".into(),
                    object: "图书馆".into(),
                    valid_from_chapter: 1,
                    valid_until_chapter: None,
                    source_chapter: 1,
                },
                CurrentStateFact {
                    subject: "apple".into(),
                    predicate: "盟友".into(),
                    object: "商会".into(),
                    valid_from_chapter: 1,
                    valid_until_chapter: None,
                    source_chapter: 1,
                },
                CurrentStateFact {
                    subject: "Zebra".into(),
                    predicate: "盟友".into(),
                    object: "镖师".into(),
                    valid_from_chapter: 1,
                    valid_until_chapter: None,
                    source_chapter: 1,
                },
            ],
        };
        let md = render_current_state_projection(&state, WritingLanguage::Zh, true);
        assert!(md.contains("| 主体 | 关系 / 属性 | 当前事实 | 生效章节 | 失效章节 | 来源章节 |"));
        assert!(md.contains("> 当前章节: 7"));
        let zebra = md.find("| Zebra |").expect("Zebra row");
        let apple = md.find("| apple |").expect("apple row");
        assert!(zebra < apple, "码点序 Zebra 在 apple 前：{md}");
        assert!(md.contains("图书馆"));
    }

    #[test]
    fn current_state_projection_filters_expired_facts() {
        // R65 1b 双模式：active-only（上游语义）失效行不渲染；include_expired
        // （状态文档面）失效行带失效章实值渲染——恢复链历史无损的形态基础。
        let state = CurrentStateState {
            chapter: 7,
            facts: vec![
                CurrentStateFact {
                    subject: "protagonist".into(),
                    predicate: "当前位置".into(),
                    object: "旧位置".into(),
                    valid_from_chapter: 1,
                    valid_until_chapter: Some(5), // 已失效（5 < 7）
                    source_chapter: 1,
                },
                CurrentStateFact {
                    subject: "protagonist".into(),
                    predicate: "当前位置".into(),
                    object: "新位置".into(),
                    valid_from_chapter: 6,
                    valid_until_chapter: None,
                    source_chapter: 6,
                },
            ],
        };
        let active_only = render_current_state_projection(&state, WritingLanguage::Zh, false);
        assert!(active_only.contains("新位置"));
        assert!(
            !active_only.contains("旧位置"),
            "失效行不得渲染：{active_only}"
        );
        let full = render_current_state_projection(&state, WritingLanguage::Zh, true);
        assert!(full.contains("旧位置"), "全量模式失效行必须渲染：{full}");
        assert!(
            full.contains("| 1 | 5 | 1 |"),
            "失效章实值（消费点②）：{full}"
        );
        // 边界：失效章等于当前章仍有效（>= 语义，共享 golden activeAt 同表）。
        let boundary = CurrentStateState {
            chapter: 5,
            facts: vec![CurrentStateFact {
                subject: "protagonist".into(),
                predicate: "当前位置".into(),
                object: "恰值位置".into(),
                valid_from_chapter: 1,
                valid_until_chapter: Some(5),
                source_chapter: 1,
            }],
        };
        let bd = render_current_state_projection(&boundary, WritingLanguage::Zh, false);
        assert!(bd.contains("恰值位置"), "失效章=当前章仍有效：{bd}");
    }

    #[test]
    fn escape_table_cell_pipes() {
        assert_eq!(escape_table_cell("a|b"), "a\\|b");
        // 810 号：换行 → <br>（TS escapeTableCell 同款），单元格不得把表格行截断。
        assert_eq!(
            escape_table_cell("既有。\n撤回依据。"),
            "既有。<br>撤回依据。"
        );
        assert_eq!(escape_table_cell("a\r\nb"), "a<br>b");
    }

    /// 810 号：撤回 notes（既有 + 换行 + 依据）渲染后仍是单行，回读台账时 kind 不丢
    /// （get_promises kind enrich 的回读路径；差分器 /timeline/3/kind 分叉回归锁）。
    #[test]
    fn hooks_projection_keeps_multiline_notes_on_one_row_and_round_trips_kind() {
        use crate::models::runtime_state::{HookKind, HookStatus};
        let mut withdrawn = hook("H03");
        withdrawn.kind = Some(HookKind::Artifact);
        withdrawn.status = HookStatus::Superseded;
        withdrawn.notes = "母亲留下的碎镜在镜界发光。\n作者修订撤回：碎镜线并入 H01|H04。".into();
        let md = render_hooks_projection(
            &HooksState {
                hooks: vec![withdrawn],
            },
            WritingLanguage::Zh,
            None,
        );
        let rows: Vec<&str> = md.lines().filter(|l| l.contains("H03")).collect();
        assert_eq!(rows.len(), 1, "多行 notes 必须渲染为单行：{md}");
        assert!(rows[0].contains("<br>"), "{}", rows[0]);
        assert!(rows[0].contains("| superseded |"), "{}", rows[0]);
        let parsed = crate::utils::story_markdown::parse_pending_hooks_markdown(&md);
        let h03 = parsed
            .iter()
            .find(|h| h.hook_id == "H03")
            .expect("H03 回读");
        assert_eq!(h03.kind, Some(HookKind::Artifact));
        assert_eq!(h03.status, HookStatus::Superseded);
        // 811/812 号：换行经 <br>、竖线经 \| 往返无损（渲染转义 ↔ 解析还原成对）。
        assert_eq!(
            h03.notes,
            "母亲留下的碎镜在镜界发光。\n作者修订撤回：碎镜线并入 H01|H04。"
        );
    }
}
