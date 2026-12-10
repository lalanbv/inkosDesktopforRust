//! Story markdown 工具（解析子集）。
//!
//! 移植自 `packages/core/src/utils/story-markdown.ts`（346 行）。本模块含：
//! - [`normalize_hook_id`]：hook id 规范化（hook-arbiter 依赖）
//! - **解析子集**（state-bootstrap 依赖）：[`parse_markdown_table_rows`] /
//!   [`parse_chapter_summaries_markdown`] / [`parse_pending_hooks_markdown`] /
//!   [`parse_current_state_facts`] 及其辅助函数
//!
//! 渲染函数：[`render_hook_snapshot`]（governed-working-set 内联快照）+
//! [`render_summary_snapshot`]（planner 意图 markdown 的摘要快照）。
//!
//! ## 移植纪律
//! 所有解析逻辑须与 TS **逐字一致**——markdown 表格行/单元格切分、章节号严格解析（防止
//! 「第141号文明」被误读为章节号）、Phase 7 元数据（depends_on/core_hook/half_life/promoted）
//! 的多形态（7/8/11/12/13 列）行解析均为 load-bearing，state-bootstrap 直接消费产出填充持久化状态。

use regex::Regex;
use std::fmt::Write as _;
use std::sync::OnceLock;

use crate::models::runtime_state::{HookRecord, HookStatus};
use crate::state::memory_db::{NewFact, StoredSummary};
use crate::utils::hook_lifecycle::{localize_hook_payoff_timing, resolve_hook_payoff_timing};

fn unwrap_re() -> &'static Regex {
    // 七种 markdown 包装，按 TS 顺序迭代剥离（[text](url) / ** / __ / * / _ / ` / ~~）。
    // anchored ^...$，非贪婪。TS 用 /u，Rust regex 默认 Unicode，等价。
    static R: OnceLock<Regex> = OnceLock::new();
    R.get_or_init(|| {
        Regex::new(
            r"^(?s)\[(.+?)\]\([^)]+\)$|^\*\*(.+)\*\*$|^__(.+)__$|^\*(.+)\*$|^_(.+)_$|^`(.+)`$|^~~(.+)~~$",
        )
        .expect("normalize_hook_id unwrap regex")
    })
}

fn dash_collapse_re() -> &'static Regex {
    static R: OnceLock<Regex> = OnceLock::new();
    R.get_or_init(|| Regex::new(r"-{2,}").expect("dash collapse regex"))
}

fn dash_trim_re() -> &'static Regex {
    static R: OnceLock<Regex> = OnceLock::new();
    R.get_or_init(|| Regex::new(r"^-+|-+$").expect("dash trim regex"))
}

fn has_keepable_char_re() -> &'static Regex {
    // TS: /[a-z0-9一-鿿]/iu —— i flag 使 a-z 匹配大写；Rust 用显式 a-zA-Z。
    // 一-鿿 即 CJK 统一汉字基本区。
    static R: OnceLock<Regex> = OnceLock::new();
    R.get_or_init(|| Regex::new(r"[a-zA-Z0-9\x{4e00}-\x{9fff}]").expect("keepable char regex"))
}

/// 规范化 hook id：迭代剥离 markdown 包装 → dash 归一 → 去首尾 dash →
/// 若不含字母/数字/CJK 则返回空串。
///
/// 对齐 TS `normalizeHookId(value: string | undefined): string`。
pub fn normalize_hook_id(value: Option<&str>) -> String {
    let mut normalized = value.unwrap_or("").trim().to_string();
    if normalized.is_empty() {
        return String::new();
    }

    // 迭代剥离直到稳定（与 TS while 循环等价）。
    loop {
        if let Some(caps) = unwrap_re().captures(&normalized) {
            // 七个捕获组对应七种包装，取首个匹配的非空内组。
            let unwrapped = caps.iter().skip(1).flatten().map(|m| m.as_str()).next();
            if let Some(inner) = unwrapped {
                let next = inner.trim().to_string();
                if next == normalized || next.is_empty() {
                    break;
                }
                normalized = next;
                continue;
            }
        }
        break;
    }

    normalized = dash_collapse_re().replace_all(&normalized, "-").to_string();
    normalized = dash_trim_re().replace_all(&normalized, "").to_string();
    normalized = normalized.trim().to_string();

    if has_keepable_char_re().is_match(&normalized) {
        normalized
    } else {
        String::new()
    }
}

// =============================================================================
// 解析子集（state-bootstrap 依赖）
// =============================================================================

fn digits_re() -> &'static Regex {
    static R: OnceLock<Regex> = OnceLock::new();
    R.get_or_init(|| Regex::new(r"\d+").expect("digits regex"))
}

fn strict_integer_re() -> &'static Regex {
    static R: OnceLock<Regex> = OnceLock::new();
    R.get_or_init(|| Regex::new(r"^\d+$").expect("strict integer regex"))
}

fn chapter_summary_first_col_re() -> &'static Regex {
    static R: OnceLock<Regex> = OnceLock::new();
    R.get_or_init(|| Regex::new(r"^\d+$").expect("chapter summary first col regex"))
}

fn current_chapter_label_re() -> &'static Regex {
    // TS: /^(当前章节|current chapter)$/i
    static R: OnceLock<Regex> = OnceLock::new();
    R.get_or_init(|| {
        Regex::new(r"(?i)^(当前章节|current chapter)$").expect("current chapter label regex")
    })
}

fn protagonist_label_re() -> &'static Regex {
    // TS inferFactSubject 的 6 个 protagonist label（i flag）。
    static R: OnceLock<Regex> = OnceLock::new();
    R.get_or_init(|| {
        Regex::new(r"(?i)^(当前位置|current location|主角状态|protagonist state|当前目标|current goal|当前限制|current constraint|当前敌我|current alliances|current relationships|当前冲突|current conflict)$")
            .expect("protagonist label regex")
    })
}

fn true_cell_re() -> &'static Regex {
    // TS parseBooleanCell: /^(true|yes|y|是|核心|core|1|✓|✔)$/
    static R: OnceLock<Regex> = OnceLock::new();
    R.get_or_init(|| Regex::new(r"^(true|yes|y|是|核心|core|1|✓|✔)$").expect("true cell regex"))
}

fn optional_true_re() -> &'static Regex {
    // TS parseOptionalBooleanCell true 分支。
    static R: OnceLock<Regex> = OnceLock::new();
    R.get_or_init(|| {
        Regex::new(r"^(true|yes|y|是|核心|core|1|✓|✔|promoted|已升级)$")
            .expect("optional true regex")
    })
}

fn optional_false_re() -> &'static Regex {
    // TS parseOptionalBooleanCell false 分支。
    static R: OnceLock<Regex> = OnceLock::new();
    R.get_or_init(|| {
        Regex::new(r"^(false|no|n|否|未升级|seed|0|✗|✘)$").expect("optional false regex")
    })
}

fn depends_on_split_re() -> &'static Regex {
    // TS parseDependsOn: split /[,，、\/]+/
    static R: OnceLock<Regex> = OnceLock::new();
    R.get_or_init(|| Regex::new(r"[,，、/]+").expect("depends_on split regex"))
}

fn depends_on_wrap_re() -> &'static Regex {
    // TS: replace(/^[\[\(]\s*/, "").replace(/\s*[\]\)]$/, "")
    static R: OnceLock<Regex> = OnceLock::new();
    R.get_or_init(|| Regex::new(r"^[\[\(]\s*").expect("depends_on open wrap regex"))
}

fn depends_on_close_wrap_re() -> &'static Regex {
    static R: OnceLock<Regex> = OnceLock::new();
    R.get_or_init(|| Regex::new(r"\s*[\]\)]$").expect("depends_on close wrap regex"))
}

/// 解析 markdown 表格的所有数据行（每个 cell 已 trim）。
///
/// 对齐 TS `parseMarkdownTableRows`：split 行 → trim → `|` 开头 → 排除分隔线（含 `---`）
/// → split `|` 取 `slice(1, -1)`（去首尾空段）→ trim → 排除全空行。
pub fn parse_markdown_table_rows(markdown: &str) -> Vec<Vec<String>> {
    markdown
        .lines()
        .map(|line| line.trim())
        .filter(|line| line.starts_with('|'))
        .filter(|line| !line.contains("---"))
        .filter_map(|line| {
            // JS split(/(?<!\\)\|/).slice(1, -1)：去首段（`|` 前空串）与尾段（末 `|` 后空串）。
            // 812 号：感知转义——渲染器把单元格内竖线转成 `\|`，此前按每个 `|` 朴素拆分
            //（拆分先于还原）会把含竖线的 notes 多拆出一列；转义竖线不作分隔，还原见下。
            let segs: Vec<&str> = split_table_row_escaped(line);
            if segs.len() < 2 {
                return None;
            }
            // 去首；若末段为空（行以 `|` 结尾）则一并去尾，等价 slice(1, -1)。
            let mid = if segs.last().map(|s| s.is_empty()).unwrap_or(false) {
                &segs[1..segs.len().saturating_sub(1)]
            } else {
                &segs[1..]
            };
            // 811 号：单元格回读还原（TS restoreTableCell 同款）——渲染器把换行转 <br>
            // 保住表格行，解析器此前原样回传，多行 notes（805 撤回语义「既有+换行+依据」）
            // 经 md 往返（resync 台账导入）以 <br> 字面落回 state。渲染产什么解析就还原什么。
            let cells: Vec<String> = mid.iter().map(|s| restore_table_cell(s.trim())).collect();
            if cells.iter().any(|c| !c.is_empty()) {
                Some(cells)
            } else {
                None
            }
        })
        .collect()
}

// 811/812 号：拆分感知转义 + 单元格回读还原；816 号收敛到 utils::markdown_table 单一真源
//（与渲染侧 write_escaped_table_cell 成对，TS utils/markdown-table.ts 同集）。
// 1775 号 0GC：渲染侧改直写形态后，escape_table_cell 仅测试模块消费。
use crate::utils::markdown_table::{restore_table_cell, split_table_row_escaped};

/// 解析章节摘要 markdown 表格 → [`StoredSummary`] 列表。
/// 对齐 TS `parseChapterSummariesMarkdown`：首列须为纯数字（章节号）。
pub fn parse_chapter_summaries_markdown(markdown: &str) -> Vec<StoredSummary> {
    parse_markdown_table_rows(markdown)
        .into_iter()
        .filter(|row| {
            row.first()
                .is_some_and(|c| chapter_summary_first_col_re().is_match(c))
        })
        .map(|row| StoredSummary {
            chapter: row[0].parse::<i64>().unwrap_or(0),
            title: row.get(1).cloned().unwrap_or_default(),
            characters: row.get(2).cloned().unwrap_or_default(),
            events: row.get(3).cloned().unwrap_or_default(),
            state_changes: row.get(4).cloned().unwrap_or_default(),
            hook_activity: row.get(5).cloned().unwrap_or_default(),
            mood: row.get(6).cloned().unwrap_or_default(),
            chapter_type: row.get(7).cloned().unwrap_or_default(),
            // R2/358 号：8 列旧表（无张力列）→ None；10 列新表解析并 clamp。
            conflict_level: parse_tension_cell(row.get(8)),
            reveal_level: parse_tension_cell(row.get(9)),
            // md 表格解析回落：无指纹面（结构化行才携带）。
            source_fingerprint: None,
        })
        .collect()
}

/// 张力列单元格 → 1–10 分；空/非纯数字 → `None`（对齐 TS `parseTensionCell`）。
fn parse_tension_cell(cell: Option<&String>) -> Option<i64> {
    let raw = cell?;
    if !raw.chars().all(|c| c.is_ascii_digit()) || raw.is_empty() {
        return None;
    }
    Some(raw.parse::<i64>().ok()?.clamp(1, 10))
}

/// 解析 pending hooks markdown → [`HookRecord`] 列表（含 Phase 7 元数据）。
///
/// 对齐 TS `parsePendingHooksMarkdown`：优先表格路径（过滤 hook_id 表头、空 id 行），
/// fallback 到 bullet 列表（`- xxx` → notes-only hook，id=`hook-N`）。
pub fn parse_pending_hooks_markdown(markdown: &str) -> Vec<HookRecord> {
    let all_rows = parse_markdown_table_rows(markdown);
    // R119/1819 号：按表头第 8 列识别 TS 2.0 8 列形态（notes 在列 6、expected_payoff_chapter 在列 7），
    // 与旧 Phase 5/6 的 8 列（payoff_timing 在列 6、notes 在列 7）零歧义分流。
    let is_v2_eight_col_with_payoff_chapter = all_rows
        .iter()
        .find(|row| {
            row.first()
                .is_some_and(|c| c.eq_ignore_ascii_case("hook_id"))
        })
        .is_some_and(|header| {
            header.len() == 8
                && crate::utils::hook_payoff_chapter::is_expected_payoff_chapter_header(
                    header[7].as_str(),
                )
        });
    let table_rows: Vec<Vec<String>> = all_rows
        .into_iter()
        .filter(|row| {
            row.first()
                .map(|c| !c.eq_ignore_ascii_case("hook_id"))
                .unwrap_or(true)
        })
        .filter(|row| {
            row.first()
                .is_some_and(|c| !normalize_hook_id(Some(c)).is_empty())
        })
        .collect();

    if !table_rows.is_empty() {
        return table_rows
            .into_iter()
            .map(|row| parse_pending_hook_row(&row, is_v2_eight_col_with_payoff_chapter))
            .collect();
    }

    // bullet fallback：notes-only。
    markdown
        .lines()
        .map(|line| line.trim())
        .filter(|line| line.starts_with('-'))
        .map(|line| {
            line.replacen("- ", "", 1)
                .replacen('-', "", 1)
                .trim()
                .to_string()
        })
        .filter(|line| !line.is_empty())
        .enumerate()
        .map(|(index, notes)| HookRecord {
            kind: None,
            hook_id: format!("hook-{}", index + 1),
            start_chapter: 0,
            hook_type: "unspecified".to_string(),
            status: HookStatus::Open,
            status_raw: String::new(),
            last_advanced_chapter: 0,
            expected_payoff: String::new(),
            expected_payoff_chapter: None,
            payoff_timing: None,
            notes,
            depends_on: None,
            pays_off_in_arc: None,
            core_hook: None,
            half_life_chapters: None,
            advanced_count: None,
            promoted: None,
            source_fingerprint: None,
        })
        .collect()
}

/// 渲染 hook 快照表（无标题行，空表 → `- none`）。
///
/// 对齐 TS `renderHookSnapshot`（governed-working-set 的结算工作集渲染）。
/// 与 [`crate::state::projections::render_hooks_projection`] 的差异：无 `# 伏笔池`
/// 标题、无诊断标注、无排序（保持传入顺序）、无尾随空行——它是嵌入 prompt 的
/// 内联片段，不是独立真相文件。
pub fn render_hook_snapshot(
    hooks: &[HookRecord],
    language: crate::utils::language::WritingLanguage,
) -> String {
    if hooks.is_empty() {
        return "- none".to_string();
    }

    let en = language == crate::utils::language::WritingLanguage::En;
    // R119/1819 号：仅当存在任意伏笔带 expected_payoff_chapter 时追加第 15 列
    // 「预计回收章 / expected_payoff_chapter」，存量无该字段保持 14 列逐字节零回归。
    let has_payoff_chapter = hooks
        .iter()
        .any(|h| h.expected_payoff_chapter.is_some_and(|c| c >= 1));
    let headers: [&str; 2] = if en {
        if has_payoff_chapter {
            [
                "| hook_id | start_chapter | type | status | last_advanced | expected_payoff | payoff_timing | depends_on | pays_off_in_arc | core_hook | half_life | promoted | notes | kind | expected_payoff_chapter |",
                "| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |",
            ]
        } else {
            [
                "| hook_id | start_chapter | type | status | last_advanced | expected_payoff | payoff_timing | depends_on | pays_off_in_arc | core_hook | half_life | promoted | notes | kind |",
                "| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |",
            ]
        }
    } else if has_payoff_chapter {
        [
            "| hook_id | 起始章节 | 类型 | 状态 | 最近推进 | 预期回收 | 回收节奏 | 上游依赖 | 回收卷 | 核心 | 半衰期 | 升级 | 备注 | 分类 | 预计回收章 |",
            "| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |",
        ]
    } else {
        [
            "| hook_id | 起始章节 | 类型 | 状态 | 最近推进 | 预期回收 | 回收节奏 | 上游依赖 | 回收卷 | 核心 | 半衰期 | 升级 | 备注 | 分类 |",
            "| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |",
        ]
    };

    // 719 号 0GC：单缓冲直写（711 号 resolve_duplicate_title 同法）——此前
    // 每行 14 格 clone/to_string → escaped Vec<String> → join → format 四段
    // 中间分配；改为 String::with_capacity 直写，单元格写时探测转义（无 '|'
    // 零分配路径）。表头为静态串直接 push_str。
    use std::fmt::Write as _;

    fn push_escaped_cell(out: &mut String, value: &str) {
        let trimmed = value.trim();
        if !trimmed.contains('|') {
            out.push_str(trimmed);
            return;
        }
        let mut first = true;
        for part in trimmed.split('|') {
            if !first {
                out.push_str("\\|");
            }
            out.push_str(part);
            first = false;
        }
    }

    let mut out = String::with_capacity(320 + hooks.len() * 224);
    out.push_str(headers[0]);
    out.push('\n');
    out.push_str(headers[1]);
    for hook in hooks {
        let timing = resolve_hook_payoff_timing(
            hook.payoff_timing.map(hook_payoff_timing_str),
            Some(&hook.expected_payoff),
            Some(&hook.notes),
        );
        out.push_str("\n| ");
        push_escaped_cell(&mut out, &hook.hook_id);
        out.push_str(" | ");
        let _ = write!(out, "{}", hook.start_chapter);
        out.push_str(" | ");
        push_escaped_cell(&mut out, &hook.hook_type);
        out.push_str(" | ");
        push_escaped_cell(
            &mut out,
            crate::utils::hook_lifecycle::hook_status_text(hook),
        );
        out.push_str(" | ");
        let _ = write!(out, "{}", hook.last_advanced_chapter);
        out.push_str(" | ");
        push_escaped_cell(&mut out, &hook.expected_payoff);
        out.push_str(" | ");
        push_escaped_cell(&mut out, localize_hook_payoff_timing(timing, language));
        out.push_str(" | ");
        // 1775 号 0GC：四格改为零分配直写（原 4 个 helper 各返 String 分配一次）。
        let depends_empty = hook.depends_on.as_ref().is_none_or(|ids| ids.is_empty());
        if depends_empty {
            push_escaped_cell(&mut out, if en { "none" } else { "无" });
        } else {
            let ids = hook.depends_on.as_deref().unwrap_or_default();
            let mut depends =
                String::with_capacity(ids.iter().map(String::len).sum::<usize>() + 2 * ids.len());
            depends.push('[');
            for (i, id) in ids.iter().enumerate() {
                if i > 0 {
                    depends.push_str(", ");
                }
                depends.push_str(id);
            }
            depends.push(']');
            push_escaped_cell(&mut out, &depends);
        }
        out.push_str(" | ");
        push_escaped_cell(
            &mut out,
            hook.pays_off_in_arc.as_deref().unwrap_or_default(),
        );
        out.push_str(" | ");
        push_escaped_cell(
            &mut out,
            if hook.core_hook == Some(true) {
                if en {
                    "true"
                } else {
                    "是"
                }
            } else if en {
                "false"
            } else {
                "否"
            },
        );
        out.push_str(" | ");
        match hook.half_life_chapters {
            Some(v) if v > 0 => {
                let _ = write!(out, "{}", v);
            }
            _ => {}
        }
        out.push_str(" | ");
        match hook.promoted {
            None => {}
            Some(v) => push_escaped_cell(
                &mut out,
                if en {
                    if v {
                        "true"
                    } else {
                        "false"
                    }
                } else if v {
                    "是"
                } else {
                    "否"
                },
            ),
        }
        out.push_str(" | ");
        push_escaped_cell(&mut out, &hook.notes);
        out.push_str(" | ");
        // R23/393 号：第 14 列 kind（规范 id，无 kind 空单元格）。
        push_escaped_cell(
            &mut out,
            hook.kind
                .map(crate::utils::hook_kind::hook_kind_id)
                .unwrap_or_default(),
        );
        // R119/1819 号：第 15 列 expected_payoff_chapter（原位直写，0 allocs）。
        if has_payoff_chapter {
            out.push_str(" | ");
            if let Some(ch) = hook.expected_payoff_chapter.filter(|&c| c >= 1) {
                let _ = write!(out, "{ch}");
            }
        }
        out.push_str(" |");
    }
    out
}

/// 渲染章节摘要快照表（空表 → `- none`）。
///
/// 对齐 TS `renderSummarySnapshot`：10 列固定表头（zh/en 双语，R2/358 号起
/// 增冲突强度/揭示强度两列），单元格 `escapeTableCell`（`|` 转义 + trim），
/// 无标题行、无尾随空行。缺分渲染空单元格，保持旧表消费者无感。
/// 1775 号 0GC：`escape_table_cell` 直写形态（消除 10 格 to_string/clone +
/// escaped Vec + join 中间分配），转义面与 [`escape_table_cell`] 单源一致。
pub fn render_summary_snapshot(
    summaries: &[StoredSummary],
    language: crate::utils::language::WritingLanguage,
) -> String {
    use crate::utils::markdown_table::write_escaped_table_cell;

    if summaries.is_empty() {
        return "- none".to_string();
    }

    let en = language == crate::utils::language::WritingLanguage::En;
    let mut out = String::with_capacity(280 + summaries.len() * 176);
    out.push_str(if en {
        "| chapter | title | characters | events | stateChanges | hookActivity | mood | chapterType | conflict | reveal |"
    } else {
        "| 章节 | 标题 | 出场人物 | 关键事件 | 状态变化 | 伏笔动态 | 情绪基调 | 章节类型 | 冲突强度 | 揭示强度 |"
    });
    out.push('\n');
    out.push_str("| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |");
    for summary in summaries {
        out.push_str("\n| ");
        let _ = write!(out, "{}", summary.chapter);
        out.push_str(" | ");
        write_escaped_table_cell(&mut out, &summary.title);
        out.push_str(" | ");
        write_escaped_table_cell(&mut out, &summary.characters);
        out.push_str(" | ");
        write_escaped_table_cell(&mut out, &summary.events);
        out.push_str(" | ");
        write_escaped_table_cell(&mut out, &summary.state_changes);
        out.push_str(" | ");
        write_escaped_table_cell(&mut out, &summary.hook_activity);
        out.push_str(" | ");
        write_escaped_table_cell(&mut out, &summary.mood);
        out.push_str(" | ");
        write_escaped_table_cell(&mut out, &summary.chapter_type);
        out.push_str(" | ");
        if let Some(v) = summary.conflict_level {
            let _ = write!(out, "{}", v);
        }
        out.push_str(" | ");
        if let Some(v) = summary.reveal_level {
            let _ = write!(out, "{}", v);
        }
        out.push_str(" |");
    }
    out
}

fn hook_payoff_timing_str(t: crate::models::runtime_state::HookPayoffTiming) -> &'static str {
    use crate::models::runtime_state::HookPayoffTiming;
    match t {
        HookPayoffTiming::Immediate => "immediate",
        HookPayoffTiming::NearTerm => "near-term",
        HookPayoffTiming::MidArc => "mid-arc",
        HookPayoffTiming::SlowBurn => "slow-burn",
        HookPayoffTiming::Endgame => "endgame",
    }
}

// 1775 号 0GC：render_depends_on_cell / render_core_hook_cell / render_half_life_cell /
// render_promoted_cell 四个返 String 的 helper 随快照直写化退役（语义并入
// render_hook_snapshot 行内直写，与 projections.rs 同族）。

// 表格单元格转义（fork 格式台账/摘要渲染）：812 号补换行→<br>；816 号起走
// utils::markdown_table::escape_table_cell 单一真源（见上方 use）。

/// 解析 current_state markdown → [`NewFact`] 列表。
///
/// 对齐 TS `parseCurrentStateFacts`：优先识别 SPO 事实表（R65 1b——TS 2.0 投影
/// 形态，上游 7e60e13f；此前恢复面只有槽位解析器，读自家/跨腿 2.0 md 会把表头
/// 当数据行、SPO 错位），其次 1.x「字段|值」槽位表格（识别「当前章节」行定
/// stateChapter，其余 label/value 行 → fact），fallback 到 bullet 列表（note_N）。
pub fn parse_current_state_facts(markdown: &str, fallback_chapter: i64) -> Vec<NewFact> {
    let table_rows = parse_markdown_table_rows(markdown);

    // R65 1b：SPO 表优先。章节行是 `> 当前章节: N` 引用行（非表格行）；列布局按
    // 表头第 5 列判定（六列=失效章节在 index 4、来源章节在 index 5；五列=上游
    // 原形态无失效章列——失配布局会把来源章误读成失效章，golden SPO5 向量咬出过）。
    let spo_header_index = table_rows
        .iter()
        .position(|row| is_spo_state_table_header_row(row));
    if let Some(header_index) = spo_header_index {
        let chapter_from_quote = parse_current_chapter_from_quote_line(markdown);
        let chapter_from_table = table_rows
            .iter()
            .find(|row| row.first().is_some_and(|c| is_current_chapter_label(c)))
            .and_then(|row| row.get(1))
            .map(|v| parse_integer(Some(v)))
            .unwrap_or(0);
        let state_chapter = if chapter_from_quote > 0 {
            chapter_from_quote
        } else if chapter_from_table != 0 {
            chapter_from_table
        } else {
            fallback_chapter
        };
        let has_until_column =
            is_spo_valid_until_header(table_rows[header_index].get(4).map(|s| s.as_str()));
        // R122 批一/1837 号：第 7 列「标记」——author 行带 declared_by（md 重建
        // 面保真：作者声明不因 JSON 损坏重建而回落结算事实）。
        let has_marker_column = table_rows[header_index]
            .iter()
            .any(|cell| cell.trim() == "标记" || cell.trim() == "Marker");

        return table_rows
            .iter()
            .skip(header_index + 1)
            .filter(|row| !is_spo_state_table_header_row(row))
            .filter_map(|row| {
                let subject = row.first().map(|s| s.trim()).unwrap_or("");
                let predicate = row.get(1).map(|s| s.trim()).unwrap_or("");
                let object = row.get(2).map(|s| s.trim()).unwrap_or("");
                if subject.is_empty() || predicate.is_empty() || object.is_empty() {
                    return None;
                }
                let valid_from_chapter = parse_integer(row.get(3).map(|s| s.as_str())).max(0);
                let valid_from_chapter = if valid_from_chapter > 0 {
                    valid_from_chapter
                } else {
                    state_chapter
                };
                let until_cell = if has_until_column {
                    parse_integer(row.get(4).map(|s| s.as_str()))
                } else {
                    0
                };
                let source_cell = parse_integer(
                    row.get(if has_until_column { 5 } else { 4 })
                        .map(|s| s.as_str()),
                );
                let declared_by = if has_marker_column {
                    let index = if has_until_column { 6 } else { 5 };
                    row.get(index)
                        .map(|s| s.trim().eq_ignore_ascii_case("author"))
                        .unwrap_or(false)
                } else {
                    false
                };
                Some(NewFact {
                    subject: subject.to_string(),
                    predicate: predicate.to_string(),
                    object: object.to_string(),
                    valid_from_chapter,
                    valid_until_chapter: if until_cell > 0 {
                        Some(until_cell)
                    } else {
                        None
                    },
                    source_chapter: if source_cell > 0 {
                        source_cell
                    } else {
                        valid_from_chapter
                    },
                    declared_by: if declared_by {
                        Some("author".into())
                    } else {
                        None
                    },
                    // md 解析回落：无指纹面（结构化行才携带）。
                    source_fingerprint: None,
                })
            })
            .collect();
    }

    let field_value_rows: Vec<&Vec<String>> = table_rows
        .iter()
        .filter(|row| row.len() >= 2)
        .filter(|row| !is_state_table_header_row(row))
        .collect();

    if !field_value_rows.is_empty() {
        let state_chapter = field_value_rows
            .iter()
            .find(|row| row.first().is_some_and(|c| is_current_chapter_label(c)))
            .and_then(|row| row.get(1))
            .map(|v| parse_integer(Some(v)))
            .filter(|v| *v != 0)
            .unwrap_or(fallback_chapter);

        return field_value_rows
            .iter()
            .filter(|row| row.first().is_some_and(|c| !is_current_chapter_label(c)))
            .filter_map(|row| {
                let label = row.first().map(|s| s.trim()).unwrap_or("");
                let value = row.get(1).map(|s| s.trim()).unwrap_or("");
                if label.is_empty() || value.is_empty() {
                    return None;
                }
                Some(NewFact {
                    subject: infer_fact_subject(label),
                    predicate: label.to_string(),
                    object: value.to_string(),
                    valid_from_chapter: state_chapter,
                    valid_until_chapter: None,
                    source_chapter: state_chapter,
                    declared_by: None,
                    source_fingerprint: None,
                })
            })
            .collect();
    }

    // bullet fallback：predicate=note_N，subject=current_state。
    let bullet_facts: Vec<String> = markdown
        .lines()
        .map(|line| line.trim())
        .filter(|line| line.starts_with('-'))
        .map(|line| {
            line.replacen("- ", "", 1)
                .replacen('-', "", 1)
                .trim()
                .to_string()
        })
        .filter(|line| !line.is_empty())
        .collect();

    bullet_facts
        .into_iter()
        .enumerate()
        .map(|(index, object)| NewFact {
            subject: "current_state".to_string(),
            predicate: format!("note_{}", index + 1),
            object,
            valid_from_chapter: fallback_chapter,
            valid_until_chapter: None,
            source_chapter: fallback_chapter,
            declared_by: None,
            source_fingerprint: None,
        })
        .collect()
}

/// 判定是否为状态表表头行（「字段|值」/「field|value」）。对齐 TS `isStateTableHeaderRow`。
pub fn is_state_table_header_row(row: &[String]) -> bool {
    let first = row
        .first()
        .map(|s| s.trim().to_lowercase())
        .unwrap_or_default();
    let second = row
        .get(1)
        .map(|s| s.trim().to_lowercase())
        .unwrap_or_default();
    (first == "字段" && second == "值") || (first == "field" && second == "value")
}

/// R65 1b：SPO 事实表表头判定（TS 2.0 投影形态，上游 7e60e13f，zh/en 两语，
/// 六列/五列同首三键）。对齐 TS `isSpoStateTableHeaderRow`；渲染器
/// `render_current_state_projection` 逐字对齐。
pub fn is_spo_state_table_header_row(row: &[String]) -> bool {
    let first = row
        .first()
        .map(|s| s.trim().to_lowercase())
        .unwrap_or_default();
    let second = row
        .get(1)
        .map(|s| s.trim().to_lowercase())
        .unwrap_or_default();
    let third = row
        .get(2)
        .map(|s| s.trim().to_lowercase())
        .unwrap_or_default();
    (first == "主体" && second == "关系 / 属性" && third == "当前事实")
        || (first == "subject" && second == "predicate" && third == "object")
}

/// SPO 表头第 5 列是否失效章节列（六列布局判定）。对齐 TS `isSpoValidUntilHeader`。
fn is_spo_valid_until_header(cell: Option<&str>) -> bool {
    let normalized = cell.map(|s| s.trim().to_lowercase()).unwrap_or_default();
    normalized == "失效章节" || normalized == "valid until"
}

/// SPO 投影的当前章节行：`> 当前章节: N` 引用行（非表格行）。缺失返回 0。
/// 对齐 TS `parseCurrentChapterFromQuoteLine`。
pub fn parse_current_chapter_from_quote_line(markdown: &str) -> i64 {
    static QUOTE_RE: std::sync::OnceLock<regex::Regex> = std::sync::OnceLock::new();
    let re = QUOTE_RE.get_or_init(|| {
        regex::Regex::new(r"^>\s*(?:当前章节|current chapter)\s*:\s*(\d+)\s*$").unwrap()
    });
    markdown
        .lines()
        .find_map(|line| {
            re.captures(line.trim())
                .and_then(|caps| caps[1].parse::<i64>().ok())
        })
        .unwrap_or(0)
}

/// 判定是否为「当前章节」label。对齐 TS `isCurrentChapterLabel`。
pub fn is_current_chapter_label(label: &str) -> bool {
    current_chapter_label_re().is_match(label.trim())
}

/// 由 label 推断 fact subject（protagonist 系列 → "protagonist"，其余 → "current_state"）。
/// 对齐 TS `inferFactSubject`。
pub fn infer_fact_subject(label: &str) -> String {
    if protagonist_label_re().is_match(label.trim()) {
        "protagonist".to_string()
    } else {
        "current_state".to_string()
    }
}

/// 宽松整数解析（提取首个数字序列）。对齐 TS `parseInteger`；空/无数字 → 0。
pub fn parse_integer(value: Option<&str>) -> i64 {
    let Some(v) = value else { return 0 };
    if v.trim().is_empty() {
        return 0;
    }
    digits_re()
        .find(v)
        .and_then(|m| m.as_str().parse::<i64>().ok())
        .unwrap_or(0)
}

/// 严格章节号解析：normalizeHookId 后须为纯数字，否则 0。
/// 防止「第141号文明」被误读为章节号。对齐 TS `parseStrictChapterInteger`。
fn parse_strict_chapter_integer(value: Option<&str>) -> u32 {
    let Some(v) = value else { return 0 };
    let stripped = normalize_hook_id(Some(v));
    if strict_integer_re().is_match(&stripped) {
        stripped.parse::<u32>().unwrap_or(0)
    } else {
        0
    }
}

/// 解析 pending hook 表格行为 [`HookRecord`]（含 Phase 7 元数据 + R119 第 15 列/2.0 8 列形态）。
///
/// 对齐 TS `parsePendingHookRow`：按列数分 7（legacy）/8（TS 2.0 + R119 或 Phase5-6）/11（Phase7 compact）
/// /12（+half_life）/13（+promoted）/14（R23 +kind）/15（R119 +expected_payoff_chapter）形态；
/// payoff_timing 经 [`normalize_hook_payoff_timing`](crate::utils::hook_lifecycle::normalize_hook_payoff_timing) 规范化。
fn parse_pending_hook_row(row: &[String], is_v2_eight_col_with_payoff_chapter: bool) -> HookRecord {
    use crate::utils::hook_lifecycle::normalize_hook_payoff_timing;
    use crate::utils::hook_payoff_chapter::parse_expected_payoff_chapter_cell;

    let cell = |idx: usize| row.get(idx).cloned().unwrap_or_default();
    if is_v2_eight_col_with_payoff_chapter && row.len() == 8 {
        let status_cell = cell(3);
        let status = parse_hook_status(status_cell.clone());
        return HookRecord {
            kind: None,
            hook_id: normalize_hook_id(row.first().map(|s| s.as_str())),
            start_chapter: parse_strict_chapter_integer(row.get(1).map(|s| s.as_str())),
            hook_type: cell(2),
            status,
            status_raw: status_cell,
            last_advanced_chapter: parse_strict_chapter_integer(row.get(4).map(|s| s.as_str())),
            expected_payoff: cell(5),
            expected_payoff_chapter: parse_expected_payoff_chapter_cell(
                row.get(7).map(|s| s.as_str()).unwrap_or_default(),
            ),
            payoff_timing: None,
            notes: cell(6),
            depends_on: None,
            pays_off_in_arc: None,
            core_hook: None,
            half_life_chapters: None,
            advanced_count: None,
            promoted: None,
            source_fingerprint: None,
        };
    }

    let r119_payoff_chapter = row.len() >= 15;
    let phase8_kind = row.len() >= 14;
    let phase7_promoted = row.len() >= 13;
    let phase7_half_life = row.len() == 12;
    let phase7_compact = row.len() == 11;
    let phase7 = phase7_promoted || phase7_half_life || phase7_compact;
    let legacy_shape = row.len() < 8;

    let payoff_timing = if legacy_shape {
        None
    } else {
        normalize_hook_payoff_timing(row.get(6).map(|s| s.as_str()))
    };

    // notes 列随形态变化（trailing columns 可能含 stale/blocked 诊断列，parser 跳过到 notes）。
    let notes = if phase7_promoted {
        row.get(12).cloned().unwrap_or_default()
    } else if phase7_half_life {
        row.get(11).cloned().unwrap_or_default()
    } else if phase7_compact {
        row.get(10).cloned().unwrap_or_default()
    } else if legacy_shape {
        row.get(6).cloned().unwrap_or_default()
    } else {
        row.get(7).cloned().unwrap_or_default()
    };

    let status_cell = cell(3);
    let status = parse_hook_status(status_cell.clone());

    let mut record = HookRecord {
        kind: None,
        hook_id: normalize_hook_id(row.first().map(|s| s.as_str())),
        start_chapter: parse_strict_chapter_integer(row.get(1).map(|s| s.as_str())),
        hook_type: cell(2),
        status,
        status_raw: status_cell,
        last_advanced_chapter: parse_strict_chapter_integer(row.get(4).map(|s| s.as_str())),
        expected_payoff: cell(5),
        expected_payoff_chapter: None,
        payoff_timing,
        notes,
        depends_on: None,
        pays_off_in_arc: None,
        core_hook: None,
        half_life_chapters: None,
        advanced_count: None,
        promoted: None,
        source_fingerprint: None,
    };

    if !phase7 {
        return record;
    }

    record.depends_on = Some(parse_depends_on(&cell(7)));
    record.pays_off_in_arc = Some(cell(8).trim().to_string());
    record.core_hook = Some(parse_boolean_cell(row.get(9).map(|s| s.as_str())));
    if phase7_half_life || phase7_promoted {
        record.half_life_chapters = parse_optional_int(row.get(10).map(|s| s.as_str()));
    }
    if phase7_promoted {
        record.promoted = parse_optional_boolean_cell(row.get(11).map(|s| s.as_str()));
    }
    // R23/393 号：第 14 列 kind（别名表归一化，词表外文本 → None 不臆测）。
    if phase8_kind {
        record.kind = crate::utils::hook_kind::normalize_hook_kind(cell(13).trim());
    }
    // R119/1819 号：第 15 列 expected_payoff_chapter（正整数，空或非法 → None）。
    if r119_payoff_chapter {
        record.expected_payoff_chapter =
            parse_expected_payoff_chapter_cell(row.get(14).map(|s| s.as_str()).unwrap_or_default());
    }
    record
}

/// 把状态单元格解析为 [`HookStatus`]。
/// 523 号：对齐 TS `HOOK_STATUS_ALIASES`（hook-lifecycle.ts）全量别名表——
/// 此前仅收少量词，"pressured"/"advanced"/"confirmed"/"dormant" 等被回退 open，
/// 落盘伏笔池状态与 TS 分叉（差分器工件面实证：fixture 的 H03=pressured
/// 在 TS 侧 progressing、Rust 侧 open）。未命中回退 Open（TS 同语义）。
fn parse_hook_status(cell: String) -> HookStatus {
    let lower = cell.trim().to_lowercase();
    if lower.is_empty() {
        return HookStatus::Open;
    }
    match lower.as_str() {
        // progressing 组（TS 全表 + Rust 既有 ongoing）
        "progressing" | "advanced" | "progress" | "active" | "pressured" | "confirmed"
        | "confirmed_hit" | "confirmed-hit" | "confirmed hit" | "命中" | "已确认命中"
        | "已推进" | "推进" | "进行中" | "持续推进" | "重大推进" | "ongoing" | "推进中" => {
            HookStatus::Progressing
        }
        // deferred 组（TS 全表）
        "deferred" | "defer" | "paused" | "hold" | "dormant" | "sleeping" | "inactive"
        | "unplanted" | "unseeded" | "not_started" | "not-started" | "not started"
        | "not_active" | "not-active" | "not active" | "搁置" | "延后" | "延期" | "暂缓"
        | "休眠" | "未激活" | "未开启" | "待开启" | "未启动" | "待启动" | "未推进" | "尚未推进"
        | "待推进" => HookStatus::Deferred,
        // resolved 组（TS 全表 + Rust 既有 complete/completed/已关闭）
        "resolved" | "closed" | "done" | "paid_off" | "paid-off" | "paid off" | "complete"
        | "completed" | "已回收" | "回收" | "完成" | "已解决" | "已兑现" | "兑现" | "已关闭" => {
            HookStatus::Resolved
        }
        // superseded 组（805 号：撤回终态，与 TS HOOK_STATUS_ALIASES superseded 组同集；
        // 不识别则 md 往返把已撤回前提复活为 open）
        "superseded" | "withdrawn" | "已撤回" | "撤回" => HookStatus::Superseded,
        // open 组（TS 全表）
        "open" | "pending" | "seeded" | "planted" | "待定" | "未回收" | "已埋" | "已种下"
        | "已铺垫" => HookStatus::Open,
        _ => HookStatus::Open,
    }
}

/// 解析 depends_on 单元格（`[H01, H02]` / `H01,H02` / `H01/H02` / `none`/`-`/`无` → 空）。
/// 对齐 TS `parseDependsOn`：剥离方括号 → split 分隔符 → 逐项 normalizeHookId → 去空。
fn parse_depends_on(cell: &str) -> Vec<String> {
    let trimmed = cell.trim();
    if trimmed.is_empty() {
        return Vec::new();
    }
    let lower = trimmed.to_lowercase();
    if lower == "none" || lower == "n/a" || lower == "-" || trimmed == "无" {
        return Vec::new();
    }
    let stripped = depends_on_wrap_re().replace_all(trimmed, "").into_owned();
    let stripped = depends_on_close_wrap_re()
        .replace_all(stripped.as_str(), "")
        .into_owned();
    depends_on_split_re()
        .split(stripped.as_str())
        .map(|item| normalize_hook_id(Some(item)))
        .filter(|item| !item.is_empty())
        .collect()
}

/// 解析布尔单元格（空→false；命中 true 模式→true）。对齐 TS `parseBooleanCell`。
fn parse_boolean_cell(cell: Option<&str>) -> bool {
    let normalized = cell.unwrap_or("").trim().to_lowercase();
    if normalized.is_empty() {
        return false;
    }
    true_cell_re().is_match(&normalized)
}

/// 解析可选布尔单元格（空→None；true/false 模式分别→Some(true/false)；未识别→None）。
/// 对齐 TS `parseOptionalBooleanCell`。
fn parse_optional_boolean_cell(cell: Option<&str>) -> Option<bool> {
    let normalized = cell.unwrap_or("").trim();
    if normalized.is_empty() {
        return None;
    }
    let lower = normalized.to_lowercase();
    if optional_true_re().is_match(&lower) {
        Some(true)
    } else if optional_false_re().is_match(&lower) {
        Some(false)
    } else {
        None
    }
}

/// 解析可选正整数单元格（空/非数字/≤0 → None）。对齐 TS `parseOptionalInt`。
fn parse_optional_int(cell: Option<&str>) -> Option<u32> {
    let normalized = cell.unwrap_or("").trim();
    if normalized.is_empty() {
        return None;
    }
    let m = digits_re().find(normalized)?;
    let value: u32 = m.as_str().parse().ok()?;
    if value > 0 {
        Some(value)
    } else {
        None
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::models::runtime_state::HookPayoffTiming;

    #[test]
    fn parse_current_state_facts_spo6_restores_valid_until() {
        // R65 1b：SPO 六列表（TS 2.0 投影形态）——失效章恢复、引用行定章节、
        // 活跃行 until=null。fork 恢复面此前读不了该形态（表头当数据行、SPO 错位）。
        let md = concat!(
            "# 当前状态\n\n> 当前章节: 6\n\n",
            "| 主体 | 关系 / 属性 | 当前事实 | 生效章节 | 失效章节 | 来源章节 |\n",
            "| --- | --- | --- | --- | --- | --- |\n",
            "| protagonist | 当前位置 | 山洞 | 3 | 5 | 3 |\n",
            "| protagonist | 当前位置 | 河埠码头 | 6 |  | 6 |\n",
        );
        let facts = parse_current_state_facts(md, 99);
        assert_eq!(facts.len(), 2, "{facts:?}");
        let expired = facts.iter().find(|f| f.object == "山洞").expect("失效行");
        assert_eq!(expired.valid_from_chapter, 3);
        assert_eq!(expired.valid_until_chapter, Some(5));
        assert_eq!(expired.source_chapter, 3);
        let active = facts
            .iter()
            .find(|f| f.object == "河埠码头")
            .expect("活跃行");
        assert_eq!(active.valid_from_chapter, 6);
        assert_eq!(active.valid_until_chapter, None);
    }

    #[test]
    fn parse_current_state_facts_spo5_keeps_until_null() {
        // 上游 7e60e13f 原形态五列无失效章列——index 4 是来源章节，布局失配会把
        // 来源章误读成失效章（共享 golden SPO5 向量咬出的列位 bug 回归锁）。
        let md = concat!(
            "# Current State\n\n> Current chapter: 9\n\n",
            "| Subject | Predicate | Object | Valid from | Source chapter |\n",
            "| --- | --- | --- | --- | --- |\n",
            "| protagonist | Current Goal | Track the mentor debt. | 7 | 7 |\n",
        );
        let facts = parse_current_state_facts(md, 99);
        assert_eq!(facts.len(), 1, "{facts:?}");
        assert_eq!(facts[0].valid_from_chapter, 7);
        assert_eq!(facts[0].valid_until_chapter, None, "五列无失效章列");
        assert_eq!(facts[0].source_chapter, 7);
    }

    #[test]
    fn parse_current_state_facts_quote_line_chapter_overrides_fallback() {
        let md = "> 当前章节: 12\n\n| 主体 | 关系 / 属性 | 当前事实 | 生效章节 | 失效章节 | 来源章节 |\n| --- | --- | --- | --- | --- | --- |\n| s | p | o |  |  |  |\n";
        let facts = parse_current_state_facts(md, 7);
        assert_eq!(facts.len(), 1);
        assert_eq!(facts[0].valid_from_chapter, 12, "章节列缺失回落引用行章节");
    }

    #[test]
    fn parse_current_state_facts_slot_legacy_unchanged() {
        // 1.x 槽位表兼容行为不变锁（contract-diff search 夹具同形态）。
        let md = "| 字段 | 值 |\n|---|---|\n| 当前章节 | 5 |\n| 当前位置 | 碎镜崖 |\n";
        let facts = parse_current_state_facts(md, 99);
        assert_eq!(facts.len(), 1, "{facts:?}");
        assert_eq!(facts[0].subject, "protagonist");
        assert_eq!(facts[0].predicate, "当前位置");
        assert_eq!(facts[0].object, "碎镜崖");
        assert_eq!(facts[0].valid_from_chapter, 5);
        assert_eq!(facts[0].valid_until_chapter, None);
    }

    #[test]
    fn none_returns_empty() {
        assert_eq!(normalize_hook_id(None), "");
    }

    #[test]
    fn empty_returns_empty() {
        assert_eq!(normalize_hook_id(Some("")), "");
        assert_eq!(normalize_hook_id(Some("   ")), "");
    }

    #[test]
    fn strips_markdown_link_wrapper() {
        // [text](url) → text
        assert_eq!(
            normalize_hook_id(Some("[anonymous-source](./hooks.md#h01)")),
            "anonymous-source"
        );
    }

    #[test]
    fn strips_bold_italics_code_strikethrough() {
        assert_eq!(normalize_hook_id(Some("**bold**")), "bold");
        assert_eq!(normalize_hook_id(Some("__strong__")), "strong");
        assert_eq!(normalize_hook_id(Some("*italics*")), "italics");
        assert_eq!(normalize_hook_id(Some("_em_")), "em");
        assert_eq!(normalize_hook_id(Some("`code`")), "code");
        assert_eq!(normalize_hook_id(Some("~~strike~~")), "strike");
    }

    #[test]
    fn collapses_repeated_dashes_and_trims_edges() {
        assert_eq!(normalize_hook_id(Some("a---b")), "a-b");
        assert_eq!(normalize_hook_id(Some("---a---")), "a");
        assert_eq!(normalize_hook_id(Some("a--b--c")), "a-b-c");
    }

    #[test]
    fn returns_empty_when_no_keepable_chars() {
        // 纯标点/空格不含字母数字 CJK → 空。
        assert_eq!(normalize_hook_id(Some("---***")), "");
        assert_eq!(normalize_hook_id(Some("。。。")), "");
    }

    #[test]
    fn preserves_chinese() {
        assert_eq!(normalize_hook_id(Some("伏笔-01")), "伏笔-01");
        assert_eq!(normalize_hook_id(Some("**伏笔**")), "伏笔");
    }

    #[test]
    fn iterates_until_stable_for_nested_wrappers() {
        // 嵌套：[**text**](url) → 先剥 link → **text** → 再剥 bold → text
        assert_eq!(normalize_hook_id(Some("[**nested**](./x.md)")), "nested");
    }

    // --- 解析子集 ---------------------------------------------------------------

    #[test]
    fn parse_markdown_table_rows_handles_trailing_pipe() {
        let md = "| 章节号 | 标题 |\n|---|---|\n| 1 | 初遇 |\n| 2 | 决意 |";
        let rows = parse_markdown_table_rows(md);
        // 表头行 + 2 数据行（分隔线被过滤）。
        assert_eq!(rows.len(), 3);
        assert_eq!(rows[0], vec!["章节号".to_string(), "标题".to_string()]);
        assert_eq!(rows[1], vec!["1".to_string(), "初遇".to_string()]);
    }

    #[test]
    fn parse_markdown_table_rows_drops_empty_and_separator_rows() {
        let md = "| a | b |\n|---|---|\n|  |  |\n| x | y |";
        let rows = parse_markdown_table_rows(md);
        // 全空行被过滤；分隔线（含 ---）被过滤。
        assert_eq!(rows.len(), 2);
        assert_eq!(rows[1], vec!["x".to_string(), "y".to_string()]);
    }

    #[test]
    fn parse_chapter_summaries_markdown_filters_non_numeric_first_col() {
        let md = "| 章节号 | 标题 |\n|---|---|\n| 1 | t1 |\n| note | t2 |\n| 3 | t3 |";
        let summaries = parse_chapter_summaries_markdown(md);
        let chapters: Vec<i64> = summaries.iter().map(|s| s.chapter).collect();
        assert_eq!(chapters, vec![1, 3]);
        assert_eq!(summaries[0].title, "t1");
    }

    #[test]
    fn parse_chapter_summaries_markdown_maps_all_columns() {
        let md = "| 5 | 标题 | 角色 | 事件 | 状态变化 | 伏笔活动 | 心情 | 章节类型 |";
        let s = &parse_chapter_summaries_markdown(md)[0];
        assert_eq!(s.chapter, 5);
        assert_eq!(s.title, "标题");
        assert_eq!(s.characters, "角色");
        assert_eq!(s.events, "事件");
        assert_eq!(s.state_changes, "状态变化");
        assert_eq!(s.hook_activity, "伏笔活动");
        assert_eq!(s.mood, "心情");
        assert_eq!(s.chapter_type, "章节类型");
    }

    #[test]
    fn parse_pending_hooks_markdown_table_8_col_shape() {
        // 8 列（Phase 5/6）：id, ch, type, status, last_adv, expected, timing, notes
        let md = "| hook_id | ch | type | status | last_adv | expected | timing | notes |\n|---|---|---|---|---|---|---|---|\n| mentor-debt | 1 | relationship | open | 3 | Reveal the debt | mid-arc | unresolved |";
        let hooks = parse_pending_hooks_markdown(md);
        assert_eq!(hooks.len(), 1);
        let h = &hooks[0];
        assert_eq!(h.hook_id, "mentor-debt");
        assert_eq!(h.start_chapter, 1);
        assert_eq!(h.hook_type, "relationship");
        assert_eq!(h.status, HookStatus::Open);
        assert_eq!(h.last_advanced_chapter, 3);
        assert_eq!(h.expected_payoff, "Reveal the debt");
        assert_eq!(h.payoff_timing, Some(HookPayoffTiming::MidArc));
        assert_eq!(h.notes, "unresolved");
        // 非 phase7 行无元数据。
        assert_eq!(h.depends_on, None);
    }

    #[test]
    fn parse_pending_hooks_markdown_phase7_promoted_13_col() {
        // 13 列（Phase 7 hotfix 2）：id,ch,type,status,last_adv,expected,timing,
        //   depends_on,pays_off_in_arc,core_hook,half_life,promoted,notes
        let md = "| h01 | 1 | mystery | open | 5 | payoff | mid-arc | h02 | arc1 | ✓ | 30 | promoted | unresolved |";
        let h = &parse_pending_hooks_markdown(md)[0];
        assert_eq!(h.depends_on.as_deref(), Some(&["h02".to_string()][..]));
        assert_eq!(h.pays_off_in_arc.as_deref(), Some("arc1"));
        assert_eq!(h.core_hook, Some(true));
        assert_eq!(h.half_life_chapters, Some(30));
        assert_eq!(h.promoted, Some(true));
        // notes 是第 13 列（index 12）。
        assert_eq!(h.notes, "unresolved");
    }

    #[test]
    fn parse_pending_hooks_markdown_ts2_v2_eight_col_payoff_chapter() {
        // R119/1819 号：TS 2.0 8 列形态（表头第 8 列 = 预计回收章）——notes 在列 6、
        // expected_payoff_chapter 在列 7；与 Phase5/6 的 8 列（timing 在列 6）零歧义分流。
        let md = "| hook_id | start_chapter | type | status | last_advanced_chapter | expected_payoff | notes | expected_payoff_chapter |\n\
                  | --- | --- | --- | --- | --- | --- | --- | --- |\n\
                  | mentor-debt | 1 | relationship | open | 3 | Reveal the debt | unresolved | 18 |\n\
                  | no-plan | 2 | plot | open | 2 |  | 无计划 |  |";
        let hooks = parse_pending_hooks_markdown(md);
        assert_eq!(hooks.len(), 2);
        let h0 = &hooks[0];
        assert_eq!(h0.hook_id, "mentor-debt");
        assert_eq!(h0.notes, "unresolved");
        assert_eq!(h0.expected_payoff_chapter, Some(18));
        assert_eq!(h0.payoff_timing, None);
        let h1 = &hooks[1];
        assert_eq!(h1.expected_payoff_chapter, None);
        assert_eq!(h1.notes, "无计划");
    }

    #[test]
    fn parse_pending_hooks_markdown_phase5_eight_col_unaffected_by_header_guard() {
        // Phase5/6 的 8 列（第 8 列 notes，第 7 列 timing）不被 R119 表头守卫误判——
        // notes 仍取 index 7、payoff_timing 照常归一化、无 expected_payoff_chapter。
        let md = "| h01 | 1 | mystery | open | 5 | payoff | mid-arc | unresolved |";
        let h = &parse_pending_hooks_markdown(md)[0];
        assert_eq!(h.notes, "unresolved");
        assert_eq!(h.payoff_timing, Some(HookPayoffTiming::MidArc));
        assert_eq!(h.expected_payoff_chapter, None);
    }

    #[test]
    fn parse_pending_hooks_markdown_r119_15_col_payoff_chapter() {
        // R119/1819 号：15 列形态（Phase7 全形 + kind + expected_payoff_chapter）。
        let md = "| h01 | 1 | mystery | open | 5 | payoff | mid-arc | h02 | arc1 | ✓ | 30 | promoted | unresolved | suspense | 12 |";
        let h = &parse_pending_hooks_markdown(md)[0];
        assert_eq!(
            h.kind,
            Some(crate::models::runtime_state::HookKind::Suspense)
        );
        assert_eq!(h.expected_payoff_chapter, Some(12));
        // 非法/空第 15 列 → None（不臆测）。
        let md_bad = "| h01 | 1 | mystery | open | 5 | payoff | mid-arc | h02 | arc1 | ✓ | 30 | promoted | unresolved | suspense | 8-10 |";
        let h_bad = &parse_pending_hooks_markdown(md_bad)[0];
        assert_eq!(h_bad.expected_payoff_chapter, None);
    }

    #[test]
    fn render_hook_snapshot_r119_round_trips_payoff_chapter() {
        // R119/1819 号：15 列渲染 → 解析往返保真；无键伏笔渲染 14 列零回归。
        use crate::utils::language::WritingLanguage;
        let mk = |plan: Option<u32>| HookRecord {
            kind: Some(crate::models::runtime_state::HookKind::Suspense),
            hook_id: "h01".into(),
            start_chapter: 1,
            hook_type: "mystery".into(),
            status: HookStatus::Progressing,
            status_raw: String::new(),
            last_advanced_chapter: 5,
            expected_payoff: "payoff".into(),
            expected_payoff_chapter: plan,
            payoff_timing: Some(HookPayoffTiming::MidArc),
            notes: "unresolved".into(),
            depends_on: Some(vec!["h02".into()]),
            pays_off_in_arc: Some("arc1".into()),
            core_hook: Some(true),
            half_life_chapters: Some(30),
            advanced_count: None,
            promoted: Some(true),
            source_fingerprint: None,
        };

        let md = crate::utils::story_markdown::render_hook_snapshot(
            &[mk(Some(12)), mk(None)],
            WritingLanguage::Zh,
        );
        let lines: Vec<&str> = md.lines().collect();
        // 15 列表头 + 两条数据行（含 | --- | 分隔共 4 行）。
        assert!(lines[0].contains("预计回收章"));
        let parsed = parse_pending_hooks_markdown(&md);
        assert_eq!(parsed.len(), 2);
        assert_eq!(parsed[0].expected_payoff_chapter, Some(12));
        assert_eq!(parsed[1].expected_payoff_chapter, None);
        assert_eq!(
            parsed[0].kind,
            Some(crate::models::runtime_state::HookKind::Suspense)
        );
        assert_eq!(parsed[0].notes, "unresolved");

        // 全部无键 → 14 列零回归（无「预计回收章」列）。
        let md14 =
            crate::utils::story_markdown::render_hook_snapshot(&[mk(None)], WritingLanguage::Zh);
        assert!(!md14.contains("预计回收章"));
        let parsed14 = parse_pending_hooks_markdown(&md14);
        assert_eq!(parsed14[0].expected_payoff_chapter, None);
    }

    #[test]
    fn parse_pending_hooks_markdown_strips_markdown_id() {
        // hook id 含 markdown 包装 → normalize。
        let md = "| **bold-id** | 1 | mystery | open | 1 | x | mid-arc | n |";
        let h = &parse_pending_hooks_markdown(md)[0];
        assert_eq!(h.hook_id, "bold-id");
    }

    #[test]
    fn parse_pending_hooks_markdown_bullet_fallback() {
        // 无表格 → bullet 列表，notes-only，id=hook-N。
        let md = "- 第一条线索\n- 第二条线索";
        let hooks = parse_pending_hooks_markdown(md);
        assert_eq!(hooks.len(), 2);
        assert_eq!(hooks[0].hook_id, "hook-1");
        assert_eq!(hooks[0].notes, "第一条线索");
        assert_eq!(hooks[1].hook_id, "hook-2");
        assert_eq!(hooks[1].hook_type, "unspecified");
    }

    #[test]
    fn parse_pending_hooks_markdown_ignores_empty_id_rows() {
        // 首列经 normalize 为空（纯标点）→ 过滤。
        let md = "| --- | 1 | mystery | open | 1 | x | mid-arc | n |";
        let hooks = parse_pending_hooks_markdown(md);
        assert!(hooks.is_empty(), "空 id 行应被过滤");
    }

    #[test]
    fn parse_current_state_facts_table_with_chapter_row() {
        let md = "| 字段 | 值 |\n|---|---|\n| 当前章节 | 7 |\n| 当前位置 | 森林 |";
        let facts = parse_current_state_facts(md, 99);
        // 「当前章节」行用于定 stateChapter，本身不产 fact；「字段|值」表头被过滤。
        assert_eq!(facts.len(), 1);
        let f = &facts[0];
        assert_eq!(f.subject, "protagonist");
        assert_eq!(f.predicate, "当前位置");
        assert_eq!(f.object, "森林");
        assert_eq!(f.valid_from_chapter, 7);
        assert_eq!(f.source_chapter, 7);
    }

    #[test]
    fn parse_current_state_facts_falls_back_chapter_when_missing() {
        // 无「当前章节」行 → 用 fallback_chapter。
        let md = "| 当前目标 | 找到圣杯 |";
        let f = &parse_current_state_facts(md, 12)[0];
        assert_eq!(f.valid_from_chapter, 12);
    }

    #[test]
    fn parse_current_state_facts_bullet_fallback() {
        let md = "- 一条笔记\n- 另一条笔记";
        let facts = parse_current_state_facts(md, 3);
        assert_eq!(facts.len(), 2);
        assert_eq!(facts[0].predicate, "note_1");
        assert_eq!(facts[0].subject, "current_state");
        assert_eq!(facts[0].object, "一条笔记");
        assert_eq!(facts[1].predicate, "note_2");
    }

    #[test]
    fn parse_current_state_facts_skips_empty_label_or_value() {
        let md = "|  | 有值 |\n| 有标签 |  |";
        let facts = parse_current_state_facts(md, 1);
        assert!(facts.is_empty(), "空 label 或空 value 的行应跳过");
    }

    #[test]
    fn is_state_table_header_row_recognizes_zh_and_en() {
        assert!(is_state_table_header_row(&[
            "字段".to_string(),
            "值".to_string()
        ]));
        assert!(is_state_table_header_row(&[
            "field".to_string(),
            "value".to_string()
        ]));
        assert!(!is_state_table_header_row(&[
            "章节号".to_string(),
            "标题".to_string()
        ]));
    }

    #[test]
    fn is_current_chapter_label_case_insensitive() {
        assert!(is_current_chapter_label("当前章节"));
        assert!(is_current_chapter_label("Current Chapter"));
        assert!(is_current_chapter_label("  current chapter  "));
        assert!(!is_current_chapter_label("章节"));
    }

    #[test]
    fn infer_fact_subject_maps_known_labels_to_protagonist() {
        assert_eq!(infer_fact_subject("当前位置"), "protagonist");
        assert_eq!(infer_fact_subject("current goal"), "protagonist");
        assert_eq!(infer_fact_subject("当前冲突"), "protagonist");
        assert_eq!(infer_fact_subject("其它标签"), "current_state");
    }

    #[test]
    fn parse_integer_extracts_first_digit_run() {
        assert_eq!(parse_integer(Some("42")), 42);
        assert_eq!(parse_integer(Some("第7章")), 7);
        assert_eq!(parse_integer(Some("abc")), 0);
        assert_eq!(parse_integer(None), 0);
        assert_eq!(parse_integer(Some("  ")), 0);
    }

    #[test]
    fn parse_strict_chapter_integer_rejects_narrative_numbers() {
        // 「第141号文明」不应被误读为 141（normalizeHookId 不改变它，非纯数字 → 0）。
        assert_eq!(parse_strict_chapter_integer(Some("12")), 12);
        assert_eq!(parse_strict_chapter_integer(Some("第141号文明")), 0);
        assert_eq!(parse_strict_chapter_integer(Some("12章")), 0);
        assert_eq!(parse_strict_chapter_integer(None), 0);
    }

    #[test]
    fn parse_depends_on_handles_brackets_and_separators() {
        assert_eq!(
            parse_depends_on("[H01, H02]"),
            vec!["H01".to_string(), "H02".to_string()]
        );
        assert_eq!(
            parse_depends_on("H01/H02"),
            vec!["H01".to_string(), "H02".to_string()]
        );
        assert_eq!(
            parse_depends_on("H01、H02"),
            vec!["H01".to_string(), "H02".to_string()]
        );
        assert_eq!(parse_depends_on("none"), Vec::<String>::new());
        assert_eq!(parse_depends_on("无"), Vec::<String>::new());
        assert_eq!(parse_depends_on("-"), Vec::<String>::new());
        assert_eq!(parse_depends_on(""), Vec::<String>::new());
    }

    #[test]
    fn parse_optional_int_rejects_zero_and_non_numeric() {
        assert_eq!(parse_optional_int(Some("30")), Some(30));
        assert_eq!(parse_optional_int(Some("0")), None);
        assert_eq!(parse_optional_int(Some("abc")), None);
        assert_eq!(parse_optional_int(Some("")), None);
        assert_eq!(parse_optional_int(None), None);
    }

    #[test]
    fn parse_optional_boolean_cell_recognizes_promoted_vocab() {
        assert_eq!(parse_optional_boolean_cell(Some("promoted")), Some(true));
        assert_eq!(parse_optional_boolean_cell(Some("已升级")), Some(true));
        assert_eq!(parse_optional_boolean_cell(Some("seed")), Some(false));
        assert_eq!(parse_optional_boolean_cell(Some("未升级")), Some(false));
        assert_eq!(parse_optional_boolean_cell(Some("")), None);
        assert_eq!(parse_optional_boolean_cell(Some("???")), None);
    }

    #[test]
    fn parse_hook_status_normalizes_aliases() {
        assert_eq!(parse_hook_status("open".to_string()), HookStatus::Open);
        assert_eq!(
            parse_hook_status("Progressing".to_string()),
            HookStatus::Progressing
        );
        assert_eq!(
            parse_hook_status("deferred".to_string()),
            HookStatus::Deferred
        );
        assert_eq!(
            parse_hook_status("已解决".to_string()),
            HookStatus::Resolved
        );
        assert_eq!(
            parse_hook_status("closed".to_string()),
            HookStatus::Resolved
        );
        assert_eq!(parse_hook_status("".to_string()), HookStatus::Open);
        assert_eq!(parse_hook_status("unknown".to_string()), HookStatus::Open);
        // 805 号：撤回终态（md 往返不得把已撤回前提复活为 open）
        assert_eq!(
            parse_hook_status("superseded".to_string()),
            HookStatus::Superseded
        );
        assert_eq!(
            parse_hook_status("Withdrawn".to_string()),
            HookStatus::Superseded
        );
        assert_eq!(
            parse_hook_status("已撤回".to_string()),
            HookStatus::Superseded
        );
    }

    /// 811 号：单元格回读还原 `<br>` 三形态（忽略大小写）→ 换行；与渲染侧转义成对。
    #[test]
    fn parse_markdown_table_rows_restores_br_to_newline() {
        let md = "| a | b |\n| --- | --- |\n| 既有。<br>依据。 | x<BR/>y<br />z |\n";
        let rows = parse_markdown_table_rows(md);
        assert_eq!(
            rows,
            vec![
                vec!["a".to_string(), "b".to_string()],
                vec!["既有。\n依据。".to_string(), "x\ny\nz".to_string()]
            ]
        );
        // 普通单元格不受影响
        assert_eq!(
            parse_markdown_table_rows("| plain |\n")[0],
            vec!["plain".to_string()]
        );
    }

    /// 812 号：`\|` 不作分隔且还原为竖线（与渲染侧转义成对）——含竖线 notes 不再错位拆列。
    #[test]
    fn parse_markdown_table_rows_keeps_escaped_pipes() {
        let rows =
            parse_markdown_table_rows("| a\\|b | c |\n| --- | --- |\n| 备注含\\|竖线 | 1 |\n");
        assert_eq!(
            rows,
            vec![
                vec!["a|b".to_string(), "c".to_string()],
                vec!["备注含|竖线".to_string(), "1".to_string()],
            ]
        );
        // 未转义竖线仍正常分隔（非转义形态不受影响）。
        assert_eq!(
            parse_markdown_table_rows("| a | b |\n"),
            vec![vec!["a".to_string(), "b".to_string()]]
        );
    }
}
