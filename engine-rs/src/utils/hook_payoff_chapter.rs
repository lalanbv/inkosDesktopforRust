//! R119（1819 号）：伏笔预计回收章号（`expectedPayoffChapter`）纯函数与边界守卫（0GC）。
//!
//! 与 `packages/core/src/utils/hook-payoff-chapter.ts` 逐例同构，共享 golden：
//! `packages/core/src/__tests__/golden/hook-payoff-chapter-vectors.json`。
//!
//! 性能设计：
//! - 范围夹紧 [`clamp_expected_payoff_chapter`]、状态过滤 [`is_terminal_or_paused_hook_status`]、
//!   到期/逾期评估 [`assess_expected_payoff_chapter`]、单元格解析 [`parse_expected_payoff_chapter_cell`]
//!   与原位抬头写入 [`write_expected_payoff_chapter_label`] 全部为 **0 堆分配（0 allocs）**，
//!   结构体全部 `Copy` 栈值。

use std::collections::{HashMap, HashSet};
use std::fmt::Write as _;

use crate::utils::language::WritingLanguage;

pub const MAX_EXPECTED_PAYOFF_CHAPTER: u32 = 100_000;
pub const EXPECTED_PAYOFF_CHAPTER_HEADER_ZH: &str = "预计回收章";
pub const EXPECTED_PAYOFF_CHAPTER_HEADER_EN: &str = "expected_payoff_chapter";

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PayoffChapterClampReason {
    BelowCurrent,
    AboveTarget,
    AboveMax,
}

impl PayoffChapterClampReason {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::BelowCurrent => "below_current",
            Self::AboveTarget => "above_target",
            Self::AboveMax => "above_max",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub struct ClampedExpectedPayoffChapter {
    pub value: Option<u32>,
    pub clamp_reason: Option<PayoffChapterClampReason>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ExpectedPayoffStatus {
    Upcoming,
    Due,
    Overdue,
}

impl ExpectedPayoffStatus {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Upcoming => "upcoming",
            Self::Due => "due",
            Self::Overdue => "overdue",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ExpectedPayoffAssessment {
    pub expected_chapter: u32,
    pub status: ExpectedPayoffStatus,
    pub overdue_by: u32,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DuplicatePlantingReason {
    SameNormalizedPayoff,
    SameNormalizedNotes,
}

impl DuplicatePlantingReason {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::SameNormalizedPayoff => "same_normalized_payoff",
            Self::SameNormalizedNotes => "same_normalized_notes",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DuplicateHookPlanting {
    pub first_hook_id: String,
    pub duplicate_hook_id: String,
    pub start_chapter: u32,
    pub reason: DuplicatePlantingReason,
}

/// 零分配归一化状态前缀（去掉投影表状态格附带的 ` (...)` 诊断后缀）。
#[inline]
fn status_head(status: &str) -> &str {
    let trimmed = status.trim();
    match trimmed.find(" (") {
        Some(idx) => trimmed[..idx].trim(),
        None => trimmed,
    }
}

#[inline]
fn eq_ignore_ascii_any(s: &str, candidates: &[&str]) -> bool {
    candidates.iter().any(|c| s.eq_ignore_ascii_case(c))
}

#[inline]
fn is_terminal_only_status(status: &str) -> bool {
    let head = status_head(status);
    if head.is_empty() {
        return false;
    }
    eq_ignore_ascii_any(
        head,
        &[
            "resolved",
            "closed",
            "done",
            "paid_off",
            "paid-off",
            "paid off",
            "complete",
            "completed",
            "superseded",
            "withdrawn",
        ],
    ) || matches!(
        head,
        "已回收" | "回收" | "完成" | "已解决" | "已兑现" | "兑现" | "已关闭" | "已撤回" | "撤回"
    )
}

/// 零分配判断状态是否为终态（resolved/superseded）或延后态（deferred）。
#[inline]
pub fn is_terminal_or_paused_hook_status(status: &str) -> bool {
    if is_terminal_only_status(status) {
        return true;
    }
    let head = status_head(status);
    if head.is_empty() {
        return false;
    }
    eq_ignore_ascii_any(
        head,
        &[
            "deferred", "defer", "paused", "hold", "dormant", "sleeping", "inactive",
        ],
    ) || matches!(head, "搁置" | "延后" | "延期" | "暂缓" | "休眠" | "未激活")
}

/// 零分配判断表头单元格是否为「预计回收章」列。
#[inline]
pub fn is_expected_payoff_chapter_header(cell: &str) -> bool {
    let trimmed = cell.trim();
    trimmed == EXPECTED_PAYOFF_CHAPTER_HEADER_ZH
        || trimmed.eq_ignore_ascii_case(EXPECTED_PAYOFF_CHAPTER_HEADER_EN)
}

/// 零分配解析 Markdown 表格单元格中的预计回收章号。
/// 对齐 TS `parseExpectedPayoffChapterCell`。
pub fn parse_expected_payoff_chapter_cell(raw: &str) -> Option<u32> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }

    let digits = if trimmed.bytes().all(|b| b.is_ascii_digit()) {
        trimmed
    } else if let Some(rest) = trimmed
        .strip_prefix('第')
        .and_then(|s| s.strip_suffix('章'))
    {
        let inner = rest.trim();
        if inner.is_empty() || !inner.bytes().all(|b| b.is_ascii_digit()) {
            return None;
        }
        inner
    } else {
        // R119/1820 审查轮（F2）：对齐 TS `/^(?:ch\.?|chapter)\s*(\d+)$/i`——`ch\.?`
        // 允许裸 `ch` 后零空白（"ch8"），1819 轮误加的空白守卫与 TS 分叉且注释假称
        // 一致；`&trimmed[2..]` 的 char boundary 安全性由「前 2 字节已判 ASCII 'ch'」
        // 保证（index 2 必为边界）。
        let rest = if trimmed.len() >= 7 && trimmed.as_bytes()[..7].eq_ignore_ascii_case(b"chapter")
        {
            &trimmed[7..]
        } else if trimmed.len() >= 3 && trimmed.as_bytes()[..3].eq_ignore_ascii_case(b"ch.") {
            &trimmed[3..]
        } else if trimmed.len() >= 2 && trimmed.as_bytes()[..2].eq_ignore_ascii_case(b"ch") {
            &trimmed[2..]
        } else {
            return None;
        };
        let inner = rest.trim();
        if inner.is_empty() || !inner.bytes().all(|b| b.is_ascii_digit()) {
            return None;
        }
        inner
    };

    if digits.len() > 7 {
        return None;
    }
    let value = digits.parse::<u32>().ok()?;
    (1..=MAX_EXPECTED_PAYOFF_CHAPTER)
        .contains(&value)
        .then_some(value)
}

/// 零分配写入前范围夹紧（不拒绝整条记录）。对齐 TS `clampExpectedPayoffChapter`。
#[inline]
pub fn clamp_expected_payoff_chapter(
    raw: Option<i64>,
    current_chapter: u32,
    target_chapters: Option<u32>,
) -> ClampedExpectedPayoffChapter {
    let Some(raw_val) = raw else {
        return ClampedExpectedPayoffChapter::default();
    };
    let normalized_current = current_chapter.max(1);
    let has_valid_target = target_chapters.is_some_and(|t| t >= 1);
    let effective_max = match target_chapters {
        Some(target) if target >= 1 => target
            .min(MAX_EXPECTED_PAYOFF_CHAPTER)
            .max(normalized_current),
        _ => MAX_EXPECTED_PAYOFF_CHAPTER,
    };

    if raw_val < i64::from(normalized_current) {
        return ClampedExpectedPayoffChapter {
            value: Some(normalized_current),
            clamp_reason: Some(PayoffChapterClampReason::BelowCurrent),
        };
    }
    if raw_val > i64::from(effective_max) {
        let clamp_reason = if has_valid_target
            && target_chapters.is_some_and(|t| t <= MAX_EXPECTED_PAYOFF_CHAPTER)
        {
            PayoffChapterClampReason::AboveTarget
        } else {
            PayoffChapterClampReason::AboveMax
        };
        return ClampedExpectedPayoffChapter {
            value: Some(effective_max),
            clamp_reason: Some(clamp_reason),
        };
    }
    ClampedExpectedPayoffChapter {
        value: Some(raw_val as u32),
        clamp_reason: None,
    }
}

/// 零分配评估活跃伏笔预计回收章号的到期/逾期状态。对齐 TS `assessExpectedPayoffChapter`。
#[inline]
pub fn assess_expected_payoff_chapter(
    status: &str,
    expected_payoff_chapter: Option<u32>,
    current_chapter: u32,
) -> Option<ExpectedPayoffAssessment> {
    if is_terminal_or_paused_hook_status(status) {
        return None;
    }
    let expected = expected_payoff_chapter?;
    if !(1..=MAX_EXPECTED_PAYOFF_CHAPTER).contains(&expected) {
        return None;
    }
    if current_chapter < expected {
        Some(ExpectedPayoffAssessment {
            expected_chapter: expected,
            status: ExpectedPayoffStatus::Upcoming,
            overdue_by: 0,
        })
    } else if current_chapter == expected {
        Some(ExpectedPayoffAssessment {
            expected_chapter: expected,
            status: ExpectedPayoffStatus::Due,
            overdue_by: 0,
        })
    } else {
        Some(ExpectedPayoffAssessment {
            expected_chapter: expected,
            status: ExpectedPayoffStatus::Overdue,
            overdue_by: current_chapter - expected,
        })
    }
}

#[inline]
pub fn is_expected_payoff_overdue(
    status: &str,
    expected_payoff_chapter: Option<u32>,
    current_chapter: u32,
) -> bool {
    matches!(
        assess_expected_payoff_chapter(status, expected_payoff_chapter, current_chapter),
        Some(ExpectedPayoffAssessment {
            status: ExpectedPayoffStatus::Due | ExpectedPayoffStatus::Overdue,
            ..
        })
    )
}

/// 原位直写双语预计回收章号展示文案（0 allocs，复用调用方缓冲）。
pub fn write_expected_payoff_chapter_label(
    out: &mut String,
    chapter: u32,
    language: WritingLanguage,
    assessment: Option<ExpectedPayoffAssessment>,
) {
    let en = language == WritingLanguage::En;
    match assessment {
        Some(a) if a.status == ExpectedPayoffStatus::Overdue => {
            if en {
                let _ = write!(
                    out,
                    "Expected payoff Ch. {chapter} (overdue by {} ch.)",
                    a.overdue_by
                );
            } else {
                let _ = write!(out, "预计第 {chapter} 章回收（已过期 {} 章）", a.overdue_by);
            }
        }
        Some(a) if a.status == ExpectedPayoffStatus::Due => {
            if en {
                let _ = write!(out, "Expected payoff Ch. {chapter} (due this chapter)");
            } else {
                let _ = write!(out, "预计第 {chapter} 章回收（本章到期）");
            }
        }
        _ => {
            if en {
                let _ = write!(out, "Expected payoff Ch. {chapter}");
            } else {
                let _ = write!(out, "预计第 {chapter} 章回收");
            }
        }
    }
}

pub fn format_expected_payoff_chapter_label(
    chapter: u32,
    language: WritingLanguage,
    assessment: Option<ExpectedPayoffAssessment>,
) -> String {
    let mut out = String::with_capacity(64);
    write_expected_payoff_chapter_label(&mut out, chapter, language, assessment);
    out
}

const MIN_DUPLICATE_PLANTING_FINGERPRINT_CHARS: usize = 6;

/// R119/1820 审查轮（F3）：`[\p{P}\p{S}]` 精判回退——1819 轮手列清单必然不全
/// （箭头 `→`、`↑`、`℃`、U+2010‑2015 各式连字符等 `\p{S}` 成员漏判会让含符号
/// 备注的重复埋设判定与 TS 分叉）。regex crate 原生支持 Unicode `\p{P}`/`\p{S}`。
fn unicode_punct_or_symbol_re() -> &'static regex::Regex {
    static R: std::sync::OnceLock<regex::Regex> = std::sync::OnceLock::new();
    R.get_or_init(|| regex::Regex::new(r"[\p{P}\p{S}]").expect("punct/symbol regex"))
}

#[inline]
fn is_unicode_punct_or_symbol(c: char) -> bool {
    // 0GC 快路径：ASCII 标点与高频中文标点/符号先判（重复埋设检测为池级低频路径，
    // 未命中再走单字符 regex 精判——判定结果与 JS `/[\p{P}\p{S}]/u` 完全同构）。
    if c.is_ascii() {
        return c.is_ascii_punctuation();
    }
    matches!(
        c,
        '，' | '。'
            | '、'
            | '；'
            | '：'
            | '？'
            | '！'
            | '“'
            | '”'
            | '‘'
            | '’'
            | '（'
            | '）'
            | '【'
            | '】'
            | '《'
            | '》'
            | '〈'
            | '〉'
            | '—'
            | '…'
            | '·'
            | '～'
            | '￥'
            | '×'
            | '÷'
            | '±'
            | '§'
            | '°'
            | '「'
            | '」'
            | '『'
            | '』'
            | '〔'
            | '〕'
            | '－'
            | '＿'
            | '＋'
            | '＝'
            | '｜'
            | '／'
            | '＼'
            | '＠'
            | '＃'
            | '％'
            | '＆'
            | '＊'
            | '．'
    ) || unicode_punct_or_symbol_re().is_match(c.encode_utf8(&mut [0u8; 4]))
}

fn normalize_planting_fingerprint(text: &str) -> (String, usize) {
    let mut out = String::with_capacity(text.len());
    let mut count = 0usize;
    for ch in text.chars() {
        if ch.is_whitespace() || is_unicode_punct_or_symbol(ch) {
            continue;
        }
        for lc in ch.to_lowercase() {
            out.push(lc);
            count += 1;
        }
    }
    (out, count)
}

pub struct DuplicatePlantingHookInput<'a> {
    pub hook_id: &'a str,
    pub start_chapter: u32,
    pub status: &'a str,
    pub expected_payoff: &'a str,
    pub notes: &'a str,
}

/// 可选「重复埋设」检测（v19 深化三 §4 参照）。对齐 TS `detectDuplicateHookPlantings`。
pub fn detect_duplicate_hook_plantings(
    hooks: &[DuplicatePlantingHookInput<'_>],
) -> Vec<DuplicateHookPlanting> {
    let mut active: Vec<&DuplicatePlantingHookInput<'_>> = hooks
        .iter()
        .filter(|h| h.start_chapter >= 1 && !is_terminal_only_status(h.status))
        .collect();
    active.sort_by(|a, b| {
        a.start_chapter
            .cmp(&b.start_chapter)
            .then_with(|| a.hook_id.cmp(b.hook_id))
    });

    let mut seen_payoff: HashMap<(u32, String), &str> = HashMap::new();
    let mut seen_notes: HashMap<(u32, String), &str> = HashMap::new();
    let mut seen_pairs: HashSet<(u32, &str, &str)> = HashSet::new();
    let mut results = Vec::new();

    for hook in active {
        let (payoff_norm, payoff_chars) = normalize_planting_fingerprint(hook.expected_payoff);
        if payoff_chars >= MIN_DUPLICATE_PLANTING_FINGERPRINT_CHARS {
            let key = (hook.start_chapter, payoff_norm);
            if let Some(&existing_id) = seen_payoff.get(&key) {
                if existing_id != hook.hook_id
                    && seen_pairs.insert((hook.start_chapter, existing_id, hook.hook_id))
                {
                    results.push(DuplicateHookPlanting {
                        first_hook_id: existing_id.to_string(),
                        duplicate_hook_id: hook.hook_id.to_string(),
                        start_chapter: hook.start_chapter,
                        reason: DuplicatePlantingReason::SameNormalizedPayoff,
                    });
                }
            } else {
                seen_payoff.insert(key, hook.hook_id);
            }
        }

        let (notes_norm, notes_chars) = normalize_planting_fingerprint(hook.notes);
        if notes_chars >= MIN_DUPLICATE_PLANTING_FINGERPRINT_CHARS {
            let key = (hook.start_chapter, notes_norm);
            if let Some(&existing_id) = seen_notes.get(&key) {
                if existing_id != hook.hook_id
                    && seen_pairs.insert((hook.start_chapter, existing_id, hook.hook_id))
                {
                    results.push(DuplicateHookPlanting {
                        first_hook_id: existing_id.to_string(),
                        duplicate_hook_id: hook.hook_id.to_string(),
                        start_chapter: hook.start_chapter,
                        reason: DuplicatePlantingReason::SameNormalizedNotes,
                    });
                }
            } else {
                seen_notes.insert(key, hook.hook_id);
            }
        }
    }

    results
}

#[cfg(test)]
mod tests {
    use super::*;

    const VECTORS: &str = include_str!(
        "../../../packages/core/src/__tests__/golden/hook-payoff-chapter-vectors.json"
    );

    #[test]
    fn golden_vectors_match_rust_implementation() {
        let v: serde_json::Value = serde_json::from_str(VECTORS).expect("golden json parses");

        for case in v["parseCell"].as_array().unwrap() {
            let raw = case["input"].as_str().unwrap_or("");
            let expected = case["expected"].as_u64().map(|n| n as u32);
            assert_eq!(
                parse_expected_payoff_chapter_cell(raw),
                expected,
                "parseCell failed for {case}"
            );
        }

        for case in v["clamp"].as_array().unwrap() {
            let raw = case["raw"].as_i64();
            let current = case["currentChapter"].as_u64().unwrap() as u32;
            let target = case["targetChapters"].as_u64().map(|n| n as u32);
            let got = clamp_expected_payoff_chapter(raw, current, target);
            let exp_val = case["expectedValue"].as_u64().map(|n| n as u32);
            let exp_reason = case["expectedReason"].as_str();
            assert_eq!(got.value, exp_val, "clamp value failed for {case}");
            assert_eq!(
                got.clamp_reason.map(PayoffChapterClampReason::as_str),
                exp_reason,
                "clamp reason failed for {case}"
            );
        }

        for case in v["assess"].as_array().unwrap() {
            let status = case["status"].as_str().unwrap();
            let expected_ch = case["expectedPayoffChapter"].as_u64().map(|n| n as u32);
            let current = case["currentChapter"].as_u64().unwrap() as u32;
            let got = assess_expected_payoff_chapter(status, expected_ch, current);
            if case["expected"].is_null() {
                assert!(
                    got.is_none(),
                    "assess expected None for {case}, got {got:?}"
                );
            } else {
                let got = got.unwrap_or_else(|| panic!("assess expected Some for {case}"));
                assert_eq!(
                    got.expected_chapter,
                    case["expected"]["expectedChapter"].as_u64().unwrap() as u32
                );
                assert_eq!(
                    got.status.as_str(),
                    case["expected"]["status"].as_str().unwrap()
                );
                assert_eq!(
                    got.overdue_by,
                    case["expected"]["overdueBy"].as_u64().unwrap() as u32
                );
                if let Some(exp_zh) = case["expectedLabelZh"].as_str() {
                    assert_eq!(
                        format_expected_payoff_chapter_label(
                            got.expected_chapter,
                            WritingLanguage::Zh,
                            Some(got)
                        ),
                        exp_zh
                    );
                }
                if let Some(exp_en) = case["expectedLabelEn"].as_str() {
                    assert_eq!(
                        format_expected_payoff_chapter_label(
                            got.expected_chapter,
                            WritingLanguage::En,
                            Some(got)
                        ),
                        exp_en
                    );
                }
            }
        }

        for case in v["duplicatePlantings"].as_array().unwrap() {
            let hooks_arr = case["hooks"].as_array().unwrap();
            let inputs: Vec<DuplicatePlantingHookInput<'_>> = hooks_arr
                .iter()
                .map(|h| DuplicatePlantingHookInput {
                    hook_id: h["hookId"].as_str().unwrap(),
                    start_chapter: h["startChapter"].as_u64().unwrap() as u32,
                    status: h["status"].as_str().unwrap(),
                    expected_payoff: h["expectedPayoff"].as_str().unwrap(),
                    notes: h["notes"].as_str().unwrap(),
                })
                .collect();
            let got = detect_duplicate_hook_plantings(&inputs);
            let exp_arr = case["expected"].as_array().unwrap();
            assert_eq!(got.len(), exp_arr.len(), "dup count failed for {case}");
            for (g, e) in got.iter().zip(exp_arr.iter()) {
                assert_eq!(g.first_hook_id, e["firstHookId"].as_str().unwrap());
                assert_eq!(g.duplicate_hook_id, e["duplicateHookId"].as_str().unwrap());
                assert_eq!(g.start_chapter, e["startChapter"].as_u64().unwrap() as u32);
                assert_eq!(g.reason.as_str(), e["reason"].as_str().unwrap());
            }
        }
    }
}
