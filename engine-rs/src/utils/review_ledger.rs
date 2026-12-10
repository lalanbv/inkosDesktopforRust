//! 审校发现的处置账本（R121 批一/1830 号，v20 深化三 §3.1）。
//!
//! 按书边车 `story/runtime/review-ledger.json`（与 R104 未处理清单同族）。审查
//! 问题结构无编号无状态、复跑重复上报——账本把「类别＋锚位置＋规范化文本」
//! 三元键映射到处置状态：复跑命中已处置项的不再上报；「已核实」仍列出；处置
//! 时的正文指纹与复跑指纹不同则该处置标「待确认」（stale，读面派生）且不再自
//! 动套用。
//!
//! 纯函数：输入全是内存对象，不做任何 I/O；边车相对路径/宽松解析/原子写由路由
//! 层执行。共享 golden `packages/core/src/__tests__/golden/review-ledger-vectors.json`
//! （TS 实现实跑派生，本模块同读对拍；[`chapter_review_content_hash`] 与 TS
//! `chapterReviewContentHash` 逐字节同构，hash 向量直接咬）。
//!
//! 批一锚位置=章号；状态闭集五种，写入面只出四种处置态，candidate 保留在闭集
//! 里供宽容读与批二产生点。

use serde::Serialize;
use serde_json::Value;
use std::collections::HashMap;
use std::path::{Path, PathBuf};

pub const REVIEW_LEDGER_VERSION: u64 = 1;
pub const REVIEW_LEDGER_FILE_NAME: &str = "review-ledger.json";

pub fn review_ledger_relative_path() -> PathBuf {
    Path::new("story")
        .join("runtime")
        .join(REVIEW_LEDGER_FILE_NAME)
}

/// 处置状态闭集（kebab-case；对齐 TS `ReviewLedgerStatus`）。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, serde::Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum ReviewLedgerStatus {
    Candidate,
    Verified,
    AuthorIntent,
    Planned,
    Ignored,
}

/// 用户可设置的处置目标态（candidate 不是处置目标）。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, serde::Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum ReviewDispositionStatus {
    Verified,
    AuthorIntent,
    Planned,
    Ignored,
}

impl From<ReviewDispositionStatus> for ReviewLedgerStatus {
    fn from(value: ReviewDispositionStatus) -> Self {
        match value {
            ReviewDispositionStatus::Verified => ReviewLedgerStatus::Verified,
            ReviewDispositionStatus::AuthorIntent => ReviewLedgerStatus::AuthorIntent,
            ReviewDispositionStatus::Planned => ReviewLedgerStatus::Planned,
            ReviewDispositionStatus::Ignored => ReviewLedgerStatus::Ignored,
        }
    }
}

/// 复跑时不再上报的处置态（「已核实」例外：仍列出）。
fn is_suppressing(status: ReviewLedgerStatus) -> bool {
    matches!(
        status,
        ReviewLedgerStatus::AuthorIntent
            | ReviewLedgerStatus::Planned
            | ReviewLedgerStatus::Ignored
    )
}

/// 发现项类别缺省类（TS Observation.category 可选；宁可少吞不臆测归类）。
pub const UNCATEGORIZED_FINDING_CATEGORY: &str = "uncategorized";

/// 证据锚（R121 批二/1841 号）：引文在章正文中的规范化定位。偏移编码固定
/// UTF-16 码元（与 R103 批注锚同码元域）；quote_hash=引文 sha256 前 16 hex；
/// 锚版本首版恒 1。段落号语义见 [`resolve_evidence_anchor_shape`]。
#[derive(Debug, Clone, PartialEq, Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EvidenceAnchor {
    pub paragraph: u32,
    pub start: u32,
    pub end: u32,
    pub encoding: String,
    pub quote: String,
    pub quote_hash: String,
    pub anchor_version: u32,
}

/// 账本条目。字段面与 TS `ReviewLedgerEntry` 同构（camelCase 序列化）。
#[derive(Debug, Clone, PartialEq, Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReviewLedgerEntry {
    pub id: String,
    /// 键之一：锚位置（批一=章号，正整数）。
    pub chapter: u32,
    /// 键之一：类别。
    pub category: String,
    /// 键之一：规范化文本。
    pub normalized_text: String,
    pub status: ReviewLedgerStatus,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
    /// 处置时的正文指纹（与复跑指纹比对判 stale）。
    pub content_hash: String,
    pub created_at: String,
    pub updated_at: String,
    /// 证据锚（批二；处置携带引文时由服务端定位落盘）。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub evidence: Option<EvidenceAnchor>,
    /// 三段说明·备选解释（批二；缺省=未给）。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub alternative_explanation: Option<String>,
    /// 三段说明·读者影响（批二）。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reader_impact: Option<String>,
    /// 三段说明·修复建议（批二）。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub fix_suggestion: Option<String>,
}

/// 账本文件。revision 为整文件修订号（处置/撤销 +1；409 并发控制依据）。
#[derive(Debug, Clone, PartialEq, Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReviewLedgerFile {
    pub version: u64,
    pub revision: u64,
    pub entries: Vec<ReviewLedgerEntry>,
}

/// 宽松读默认空账本。
pub fn default_review_ledger_file() -> ReviewLedgerFile {
    ReviewLedgerFile {
        version: REVIEW_LEDGER_VERSION,
        revision: 0,
        entries: Vec::new(),
    }
}

/// 发现项键三元：类别＋锚位置＋规范化文本（以锚位置为主）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FindingLedgerKey {
    pub chapter: u32,
    pub category: String,
    pub normalized_text: String,
}

/// 发现项（管线原始形态提取后的键级输入）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LedgerFinding {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub category: Option<String>,
    pub text: String,
}

/**
 * 宽松读：坏 JSON/缺键/形态不符兜默认空表；条目逐条校验，坏条目跳过，未知键
 * 忽略（作者手改容错，与批注/影响清单边车同族）。键名 camelCase 手写校验。
 */
pub fn parse_review_ledger_file(text: &str) -> ReviewLedgerFile {
    let Ok(raw) = serde_json::from_str::<Value>(text) else {
        return default_review_ledger_file();
    };
    let Some(entries_raw) = raw.get("entries").and_then(Value::as_array) else {
        return default_review_ledger_file();
    };
    let mut entries: Vec<ReviewLedgerEntry> = Vec::new();
    for item in entries_raw {
        let Some(item) = item.as_object() else {
            continue;
        };
        let Some(id) = non_empty_str(item.get("id")) else {
            continue;
        };
        let Some(chapter) = item.get("chapter").and_then(Value::as_u64) else {
            continue;
        };
        if chapter == 0 || chapter > u32::MAX as u64 {
            continue;
        }
        let Some(category) = non_empty_str(item.get("category")) else {
            continue;
        };
        let Some(normalized_text) = non_empty_str(item.get("normalizedText")) else {
            continue;
        };
        let Some(status) = item
            .get("status")
            .and_then(Value::as_str)
            .and_then(|value| {
                serde_json::from_str::<ReviewLedgerStatus>(&format!("\"{value}\"")).ok()
            })
        else {
            continue;
        };
        let Some(content_hash) = non_empty_str(item.get("contentHash")) else {
            continue;
        };
        let Some(created_at) = non_empty_str(item.get("createdAt")) else {
            continue;
        };
        let Some(updated_at) = non_empty_str(item.get("updatedAt")) else {
            continue;
        };
        entries.push(ReviewLedgerEntry {
            id,
            chapter: chapter as u32,
            category,
            normalized_text,
            status,
            reason: non_empty_str(item.get("reason")),
            content_hash,
            created_at,
            updated_at,
            evidence: parse_evidence_anchor(item.get("evidence")),
            alternative_explanation: non_empty_str(item.get("alternativeExplanation")),
            reader_impact: non_empty_str(item.get("readerImpact")),
            fix_suggestion: non_empty_str(item.get("fixSuggestion")),
        });
    }
    let revision = match raw.get("revision").and_then(Value::as_i64) {
        Some(value) if value >= 0 => value as u64,
        _ => 0,
    };
    let version = match raw.get("version").and_then(Value::as_i64) {
        Some(value) if value > 0 => value as u64,
        _ => REVIEW_LEDGER_VERSION,
    };
    ReviewLedgerFile {
        version,
        revision,
        entries,
    }
}

/// 非空字符串取值（parse 层共用）。
fn non_empty_str(value: Option<&Value>) -> Option<String> {
    value
        .and_then(Value::as_str)
        .filter(|text| !text.is_empty())
        .map(str::to_string)
}

// ── R121 批二/1841 号：证据锚规范化（TS review-ledger-text.ts / review-ledger.ts 镜像）──

pub const EVIDENCE_ANCHOR_ENCODING: &str = "utf-16";
pub const EVIDENCE_ANCHOR_VERSION: u32 = 1;

/// 锚定位形态（段落号+起止偏移，UTF-16 码元域）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct EvidenceAnchorShape {
    pub paragraph: u32,
    pub start: u32,
    pub end: u32,
}

/**
 * 证据锚定位（纯函数；TS `resolveEvidenceAnchorShape` 同构）。
 *
 * 偏移与 hint 都在 **UTF-16 码元域**（TS 字符串下标语义）——Rust 侧把 content/
 * quote 先 `encode_utf16()` 再在同域定位；命中判定照 R103 批注锚 exact 档：
 * 有 hint 取距 hint 最近的命中（并列取更早），无 hint 取首个；找不到→None。
 * 段号分段符=连续换行 ≥2 的非重叠贪婪 run，run 完全位于命中之前（末下标+1
 * ≤ start）才计数——与 JS `\n{2,}` 全量匹配语义一致。共享 golden `anchor`
 * 组逐项对拍（含中英混排与星形字符的码元鉴别力向量）。
 */
pub fn resolve_evidence_anchor_shape(
    content: &str,
    quote: &str,
    hint_start: Option<usize>,
) -> Option<EvidenceAnchorShape> {
    let content_units: Vec<u16> = content.encode_utf16().collect();
    let quote_units: Vec<u16> = quote.encode_utf16().collect();
    if quote_units.is_empty() || quote_units.len() > content_units.len() {
        return None;
    }
    let hits: Vec<usize> = (0..=content_units.len() - quote_units.len())
        .filter(|&index| content_units[index..index + quote_units.len()] == quote_units[..])
        .collect();
    let hit = match hint_start {
        Some(hint) => hits
            .iter()
            .copied()
            .min_by_key(|&candidate| (candidate.abs_diff(hint), candidate))?,
        None => *hits.first()?,
    };
    let end = hit + quote_units.len();
    // 非重叠贪婪扫描连续换行 run（≥2），run 末下标+1 ≤ hit 才计数（JS match
    // 完全位于命中之前的语义；run 后从末尾继续=贪婪不重叠）。
    let mut paragraph: u32 = 1;
    let mut index = 0usize;
    while index < content_units.len() {
        if content_units[index] != 0x0A {
            index += 1;
            continue;
        }
        let mut run_end = index;
        while run_end + 1 < content_units.len() && content_units[run_end + 1] == 0x0A {
            run_end += 1;
        }
        if run_end > index && run_end < hit {
            paragraph += 1;
        }
        index = run_end + 1;
    }
    Some(EvidenceAnchorShape {
        paragraph,
        start: u32::try_from(hit).ok()?,
        end: u32::try_from(end).ok()?,
    })
}

/// 引文哈希：sha256 前 16 hex（UTF-8 字节域；TS `quoteHashOf` 逐字节同构）。
pub fn quote_hash_of(quote: &str) -> String {
    use sha2::{Digest, Sha256};
    let mut hasher = Sha256::new();
    hasher.update(quote.as_bytes());
    let digest = hasher.finalize();
    let hex: String = digest.iter().map(|byte| format!("{byte:02x}")).collect();
    hex[..16].to_string()
}

/// 宽松读锚校验（parse 层）：evidence 对象任一子键形态不符→None（整锚丢弃，
/// 条目无锚也成立——锚是辅助面非键）。
pub fn parse_evidence_anchor(value: Option<&Value>) -> Option<EvidenceAnchor> {
    let raw = value?.as_object()?;
    let paragraph = raw.get("paragraph")?.as_u64()?;
    if paragraph == 0 {
        return None;
    }
    let start = raw.get("start")?.as_u64()?;
    let end = raw.get("end")?.as_u64()?;
    if end < start {
        return None;
    }
    if raw.get("encoding")?.as_str()? != EVIDENCE_ANCHOR_ENCODING {
        return None;
    }
    let quote = non_empty_str(raw.get("quote"))?;
    let quote_hash = raw.get("quoteHash")?.as_str()?;
    if quote_hash.len() != 16
        || !quote_hash
            .bytes()
            .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
    {
        return None;
    }
    let anchor_version = raw.get("anchorVersion")?.as_u64()?;
    if anchor_version == 0 {
        return None;
    }
    Some(EvidenceAnchor {
        paragraph: u32::try_from(paragraph).ok()?,
        start: u32::try_from(start).ok()?,
        end: u32::try_from(end).ok()?,
        encoding: EVIDENCE_ANCHOR_ENCODING.to_string(),
        quote,
        quote_hash: quote_hash.to_string(),
        anchor_version: u32::try_from(anchor_version).ok()?,
    })
}

/// 证据锚规范化（批二）：章正文+引文 → 落账本形态。找不到→None（路由层转 400）。
pub fn resolve_evidence_anchor(
    content: &str,
    quote: &str,
    hint_start: Option<usize>,
) -> Option<EvidenceAnchor> {
    let shape = resolve_evidence_anchor_shape(content, quote, hint_start)?;
    Some(EvidenceAnchor {
        paragraph: shape.paragraph,
        start: shape.start,
        end: shape.end,
        encoding: EVIDENCE_ANCHOR_ENCODING.to_string(),
        quote: quote.to_string(),
        quote_hash: quote_hash_of(quote),
        anchor_version: EVIDENCE_ANCHOR_VERSION,
    })
}

/// JS `\s` 集谓词（White_Space ∪ U+FEFF；`char::is_whitespace` 不含 U+FEFF）。
fn is_js_whitespace(c: char) -> bool {
    c.is_whitespace() || c == '\u{FEFF}'
}

/// 规范化发现项文本：JS trim + 连续空白折叠为单空格（对齐 `normalizeFindingText`）。
pub fn normalize_finding_text(text: &str) -> String {
    let trimmed = text.trim_matches(is_js_whitespace);
    let mut out = String::new();
    let mut in_ws = false;
    for c in trimmed.chars() {
        if is_js_whitespace(c) {
            in_ws = true;
        } else {
            if in_ws {
                out.push(' ');
                in_ws = false;
            }
            out.push(c);
        }
    }
    out
}

/// 键三元（类别空白串归 uncategorized——保守，宁可少吞）。
pub fn finding_ledger_key(chapter: u32, category: Option<&str>, text: &str) -> FindingLedgerKey {
    let trimmed_category = normalize_finding_text(category.unwrap_or(""));
    FindingLedgerKey {
        chapter,
        category: if trimmed_category.is_empty() {
            UNCATEGORIZED_FINDING_CATEGORY.to_string()
        } else {
            trimmed_category
        },
        normalized_text: normalize_finding_text(text),
    }
}

fn entry_matches_key(entry: &ReviewLedgerEntry, key: &FindingLedgerKey) -> bool {
    entry.chapter == key.chapter
        && entry.category == key.category
        && entry.normalized_text == key.normalized_text
}

/// 下一条目号：现有 "a-%06d" 最大号 +1（撤销后号不复用；非此形态从 1 起）。
pub fn next_ledger_entry_id(entries: &[ReviewLedgerEntry]) -> String {
    let mut max: u32 = 0;
    for entry in entries {
        if entry.id.len() == 8
            && entry.id.starts_with("a-")
            && entry.id[2..].bytes().all(|byte| byte.is_ascii_digit())
        {
            if let Ok(value) = entry.id[2..].parse::<u32>() {
                max = max.max(value);
            }
        }
    }
    format!("a-{:06}", max.saturating_add(1))
}

/// 处置输入（contentHash/now 由调用方算好传入；纯函数不 I/O 不取时钟）。
/// 批二：evidence/三段说明缺省=保留既有，携带新值=原位替换（TS 同语义）。
#[derive(Debug, Clone)]
pub struct ApplyDispositionInput<'a> {
    pub chapter: u32,
    pub category: Option<&'a str>,
    pub text: &'a str,
    pub status: ReviewDispositionStatus,
    pub reason: Option<&'a str>,
    pub content_hash: &'a str,
    pub now: &'a str,
    pub evidence: Option<EvidenceAnchor>,
    pub alternative_explanation: Option<&'a str>,
    pub reader_impact: Option<&'a str>,
    pub fix_suggestion: Option<&'a str>,
}

/// 处置（upsert）：同键原位改处置（id/createdAt 不变），否则新条目；revision+1。
pub fn apply_review_disposition(
    file: &ReviewLedgerFile,
    input: &ApplyDispositionInput<'_>,
) -> (ReviewLedgerFile, ReviewLedgerEntry) {
    let key = finding_ledger_key(input.chapter, input.category, input.text);
    let existing = file
        .entries
        .iter()
        .find(|entry| entry_matches_key(entry, &key));
    let next_entry = match existing {
        Some(entry) => {
            let mut next = entry.clone();
            next.status = input.status.into();
            next.content_hash = input.content_hash.to_string();
            next.updated_at = input.now.to_string();
            if let Some(reason) = input.reason {
                next.reason = Some(reason.to_string());
            }
            if let Some(evidence) = &input.evidence {
                next.evidence = Some(evidence.clone());
            }
            if let Some(explanation) = input.alternative_explanation {
                next.alternative_explanation = Some(explanation.to_string());
            }
            if let Some(impact) = input.reader_impact {
                next.reader_impact = Some(impact.to_string());
            }
            if let Some(suggestion) = input.fix_suggestion {
                next.fix_suggestion = Some(suggestion.to_string());
            }
            next
        }
        None => ReviewLedgerEntry {
            id: next_ledger_entry_id(&file.entries),
            chapter: key.chapter,
            category: key.category.clone(),
            normalized_text: key.normalized_text.clone(),
            status: input.status.into(),
            reason: input.reason.map(str::to_string),
            content_hash: input.content_hash.to_string(),
            created_at: input.now.to_string(),
            updated_at: input.now.to_string(),
            evidence: input.evidence.clone(),
            alternative_explanation: input.alternative_explanation.map(str::to_string),
            reader_impact: input.reader_impact.map(str::to_string),
            fix_suggestion: input.fix_suggestion.map(str::to_string),
        },
    };
    let mut entries = file.entries.clone();
    match existing {
        Some(entry) => {
            let index = entries.iter().position(|item| item.id == entry.id);
            if let Some(index) = index {
                entries[index] = next_entry.clone();
            }
        }
        None => entries.push(next_entry.clone()),
    }
    (
        ReviewLedgerFile {
            version: file.version,
            revision: file.revision + 1,
            entries,
        },
        next_entry,
    )
}

/// 撤销：按条目号删除；找不到不动 revision（removed:false）。
pub fn revoke_review_disposition(file: &ReviewLedgerFile, id: &str) -> (ReviewLedgerFile, bool) {
    let before = file.entries.len();
    let entries: Vec<ReviewLedgerEntry> = file
        .entries
        .iter()
        .filter(|entry| entry.id != id)
        .cloned()
        .collect();
    if entries.len() == before {
        return (file.clone(), false);
    }
    (
        ReviewLedgerFile {
            version: file.version,
            revision: file.revision + 1,
            entries,
        },
        true,
    )
}

/// 照常上报的下标（含「已核实」带标记）。
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ReportedFinding {
    pub index: usize,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub disposition: Option<ReviewLedgerStatus>,
}

/// 复跑过滤结果（上报下标/被吞键明细/stale 处置条目号）。
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FilteredFindings {
    pub reported: Vec<ReportedFinding>,
    pub swallowed: Vec<FindingLedgerKey>,
    pub stale_entry_ids: Vec<String>,
}

/// 复跑过滤（批一核心纯函数）：键三元全相等才命中（宁可少吞）；命中抑制态处置
/// 且指纹未变→吞；指纹已变→照常上报且处置标 stale；「已核实」→仍列出带标记；
/// 「候选」与未命中→照常上报。
pub fn filter_findings_by_ledger(
    findings: &[LedgerFinding],
    entries: &[ReviewLedgerEntry],
    chapter: u32,
    content_hash: &str,
) -> FilteredFindings {
    let mut reported: Vec<ReportedFinding> = Vec::new();
    let mut swallowed: Vec<FindingLedgerKey> = Vec::new();
    let mut stale_ids: Vec<String> = Vec::new();
    for (index, finding) in findings.iter().enumerate() {
        let key = finding_ledger_key(chapter, finding.category.as_deref(), &finding.text);
        let entry = entries
            .iter()
            .find(|candidate| entry_matches_key(candidate, &key));
        let Some(entry) = entry else {
            reported.push(ReportedFinding {
                index,
                disposition: None,
            });
            continue;
        };
        if entry.content_hash != content_hash {
            if !stale_ids.contains(&entry.id) {
                stale_ids.push(entry.id.clone());
            }
            reported.push(ReportedFinding {
                index,
                disposition: None,
            });
            continue;
        }
        if is_suppressing(entry.status) {
            swallowed.push(key);
            continue;
        }
        let disposition = if entry.status == ReviewLedgerStatus::Verified {
            Some(entry.status)
        } else {
            None
        };
        reported.push(ReportedFinding { index, disposition });
    }
    FilteredFindings {
        reported,
        swallowed,
        stale_entry_ids: stale_ids,
    }
}

/// 带派生 stale 标记的账本条目投影（GET 读面；磁盘零写入）。
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct ReviewLedgerEntryView {
    #[serde(flatten)]
    pub entry: ReviewLedgerEntry,
    pub stale: bool,
}

/// stale 派生：处置指纹≠当前同章指纹 → true；正文读不到（map 缺章）→ 不判定。
pub fn project_ledger_entries(
    entries: &[ReviewLedgerEntry],
    content_hash_by_chapter: &HashMap<u32, String>,
) -> Vec<ReviewLedgerEntryView> {
    entries
        .iter()
        .map(|entry| {
            let current = content_hash_by_chapter.get(&entry.chapter);
            ReviewLedgerEntryView {
                entry: entry.clone(),
                stale: matches!(current, Some(hash) if *hash != entry.content_hash),
            }
        })
        .collect()
}

/// 章文档标题壳（zh、空标题；对齐 TS `chapterDocumentHeading`）。
fn chapter_document_heading(number: u32) -> String {
    format!("# 第{number}章 ")
}

/// 编号标题壳之后的正文体（对齐 TS `chapterDocumentBody`：反复吃「空行+编号
/// 标题行+空行」前缀块；无标题壳时返回原文）。标题判定=字面恒等或编号匹配。
pub fn chapter_document_body(content: &str, number: u32) -> String {
    let heading = chapter_document_heading(number);
    let lines = crate::utils::source_text::split_source_lines(content);
    let mut cursor = 0usize;
    let mut body_start = 0usize;
    while cursor < lines.len() {
        while cursor < lines.len() && lines[cursor].trim_matches(is_js_whitespace).is_empty() {
            cursor += 1;
        }
        let line = lines
            .get(cursor)
            .map(|raw| raw.trim_matches(is_js_whitespace));
        let is_heading = match line {
            None => false,
            Some(line) => {
                line == heading
                    || crate::utils::chapter_splitter::read_chapter_heading(line)
                        .map(|(found, _, _)| found == number)
                        .unwrap_or(false)
            }
        };
        if !is_heading {
            break;
        }
        cursor += 1;
        while cursor < lines.len() && lines[cursor].trim_matches(is_js_whitespace).is_empty() {
            cursor += 1;
        }
        body_start = cursor;
    }
    if body_start > 0 {
        lines[body_start..].concat()
    } else {
        content.to_string()
    }
}

/// 处置/复跑用章正文指纹（对齐 TS `chapterReviewContentHash` 逐字节：
/// "sha256:"+hex(sha256(章文档体 JS-trim))）。
pub fn chapter_review_content_hash(content: &str, chapter_number: u32) -> String {
    use sha2::{Digest, Sha256};
    let body = chapter_document_body(content, chapter_number);
    let trimmed = body.trim_matches(is_js_whitespace);
    let digest = Sha256::digest(trimmed.as_bytes());
    let mut hex = String::with_capacity(digest.len() * 2);
    for byte in digest {
        hex.push_str(&format!("{byte:02x}"));
    }
    format!("sha256:{hex}")
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 共享 golden（TS 实现实跑派生；本模块对拍——含 contentHash 组，两腿指纹
    /// 逐字节同构的咬合点）。
    fn vectors() -> &'static Value {
        static VECTORS: std::sync::OnceLock<Value> = std::sync::OnceLock::new();
        VECTORS.get_or_init(|| {
            serde_json::from_str(include_str!(
                "../../../packages/core/src/__tests__/golden/review-ledger-vectors.json"
            ))
            .expect("共享 golden 合法 JSON")
        })
    }

    fn file_from(value: &Value) -> ReviewLedgerFile {
        serde_json::from_value(value.clone()).expect("账本文件形态合法")
    }

    fn canon(value: Value) -> Value {
        // 与 TS 对拍同口径：序列化往返消除字段序噪声。
        serde_json::from_value::<Value>(value).expect("往返合法")
    }

    #[test]
    fn golden_normalize_and_key_match() {
        for case in vectors()
            .get("normalize")
            .and_then(Value::as_array)
            .expect("normalize 组")
        {
            let name = case.get("name").and_then(Value::as_str).expect("name");
            let text = case.get("text").and_then(Value::as_str).expect("text");
            let expected = case
                .get("expected")
                .and_then(Value::as_str)
                .expect("expected");
            assert_eq!(
                normalize_finding_text(text),
                expected,
                "normalize '{name}' drifted"
            );
        }
        for case in vectors()
            .get("key")
            .and_then(Value::as_array)
            .expect("key 组")
        {
            let name = case.get("name").and_then(Value::as_str).expect("name");
            let input = case.get("input").expect("input");
            let expected = case.get("expected").expect("expected");
            let got = finding_ledger_key(
                input
                    .get("chapter")
                    .and_then(Value::as_u64)
                    .expect("chapter") as u32,
                input.get("category").and_then(Value::as_str),
                input.get("text").and_then(Value::as_str).expect("text"),
            );
            assert_eq!(
                canon(serde_json::to_value(&got).expect("serialize")),
                canon(expected.clone()),
                "key '{name}' drifted"
            );
        }
    }

    #[test]
    fn golden_parse_matches() {
        for case in vectors()
            .get("parse")
            .and_then(Value::as_array)
            .expect("parse 组")
        {
            let name = case.get("name").and_then(Value::as_str).expect("name");
            let text = case.get("text").and_then(Value::as_str).expect("text");
            let got = parse_review_ledger_file(text);
            assert_eq!(
                canon(serde_json::to_value(&got).expect("serialize")),
                canon(case.get("expected").cloned().expect("expected")),
                "parse '{name}' drifted"
            );
        }
    }

    #[test]
    fn golden_apply_and_revoke_match() {
        for case in vectors()
            .get("apply")
            .and_then(Value::as_array)
            .expect("apply 组")
        {
            let name = case.get("name").and_then(Value::as_str).expect("name");
            let file = file_from(case.get("file").expect("file"));
            let input = case.get("input").expect("input");
            let status = serde_json::from_value::<ReviewDispositionStatus>(
                input.get("status").cloned().expect("status"),
            )
            .expect("处置态合法");
            let now = input.get("now").and_then(Value::as_str).expect("now");
            let (next, entry) = apply_review_disposition(
                &file,
                &ApplyDispositionInput {
                    chapter: input
                        .get("chapter")
                        .and_then(Value::as_u64)
                        .expect("chapter") as u32,
                    category: input.get("category").and_then(Value::as_str),
                    text: input.get("text").and_then(Value::as_str).expect("text"),
                    status,
                    reason: input.get("reason").and_then(Value::as_str),
                    content_hash: input
                        .get("contentHash")
                        .and_then(Value::as_str)
                        .expect("contentHash"),
                    now,
                    evidence: parse_evidence_anchor(input.get("evidence")),
                    alternative_explanation: input
                        .get("alternativeExplanation")
                        .and_then(Value::as_str),
                    reader_impact: input.get("readerImpact").and_then(Value::as_str),
                    fix_suggestion: input.get("fixSuggestion").and_then(Value::as_str),
                },
            );
            let expected = case.get("expected").expect("expected");
            assert_eq!(
                canon(serde_json::to_value(&next).expect("serialize")),
                canon(expected.get("file").cloned().expect("file")),
                "apply '{name}' file drifted"
            );
            assert_eq!(
                canon(serde_json::to_value(&entry).expect("serialize")),
                canon(expected.get("entry").cloned().expect("entry")),
                "apply '{name}' entry drifted"
            );
        }
        for case in vectors()
            .get("revoke")
            .and_then(Value::as_array)
            .expect("revoke 组")
        {
            let name = case.get("name").and_then(Value::as_str).expect("name");
            let file = file_from(case.get("file").expect("file"));
            let id = case.get("id").and_then(Value::as_str).expect("id");
            let (next, removed) = revoke_review_disposition(&file, id);
            let expected = case.get("expected").expect("expected");
            assert_eq!(
                canon(serde_json::to_value(&next).expect("serialize")),
                canon(expected.get("file").cloned().expect("file")),
                "revoke '{name}' file drifted"
            );
            assert_eq!(
                removed,
                expected
                    .get("removed")
                    .and_then(Value::as_bool)
                    .expect("removed"),
                "revoke '{name}' removed drifted"
            );
        }
    }

    #[test]
    fn golden_filter_matches() {
        for case in vectors()
            .get("filter")
            .and_then(Value::as_array)
            .expect("filter 组")
        {
            let name = case.get("name").and_then(Value::as_str).expect("name");
            let entries: Vec<ReviewLedgerEntry> =
                serde_json::from_value(case.get("entries").cloned().expect("entries"))
                    .expect("账本条目形态合法");
            let findings: Vec<LedgerFinding> =
                serde_json::from_value(case.get("findings").cloned().expect("findings"))
                    .expect("发现项形态合法");
            let got = filter_findings_by_ledger(
                &findings,
                &entries,
                case.get("chapter")
                    .and_then(Value::as_u64)
                    .expect("chapter") as u32,
                case.get("contentHash")
                    .and_then(Value::as_str)
                    .expect("contentHash"),
            );
            assert_eq!(
                canon(serde_json::to_value(&got).expect("serialize")),
                canon(case.get("expected").cloned().expect("expected")),
                "filter '{name}' drifted"
            );
        }
    }

    #[test]
    fn golden_projection_matches() {
        for case in vectors()
            .get("projection")
            .and_then(Value::as_array)
            .expect("projection 组")
        {
            let name = case.get("name").and_then(Value::as_str).expect("name");
            let entries: Vec<ReviewLedgerEntry> =
                serde_json::from_value(case.get("entries").cloned().expect("entries"))
                    .expect("账本条目形态合法");
            let mut map = HashMap::new();
            for pair in case
                .get("contentHashByChapter")
                .and_then(Value::as_array)
                .expect("map")
            {
                let chapter = pair.get(0).and_then(Value::as_u64).expect("chapter") as u32;
                let hash = pair.get(1).and_then(Value::as_str).expect("hash");
                map.insert(chapter, hash.to_string());
            }
            let got = project_ledger_entries(&entries, &map);
            assert_eq!(
                canon(serde_json::to_value(&got).expect("serialize")),
                canon(case.get("expected").cloned().expect("expected")),
                "projection '{name}' drifted"
            );
        }
    }

    #[test]
    fn golden_content_hash_matches() {
        // 两腿章正文指纹逐字节同构的咬合点：TS 派生的 hash 直接字符串对拍。
        for case in vectors()
            .get("contentHash")
            .and_then(Value::as_array)
            .expect("hash 组")
        {
            let name = case.get("name").and_then(Value::as_str).expect("name");
            let got = chapter_review_content_hash(
                case.get("content")
                    .and_then(Value::as_str)
                    .expect("content"),
                case.get("chapter")
                    .and_then(Value::as_u64)
                    .expect("chapter") as u32,
            );
            assert_eq!(
                got,
                case.get("expected")
                    .and_then(Value::as_str)
                    .expect("expected"),
                "contentHash '{name}' drifted"
            );
        }
    }

    #[test]
    fn golden_evidence_anchor_shape_matches() {
        // 批二/1841：锚定位两腿同构咬合点——段落号与 UTF-16 码元偏移逐项对拍
        //（含中文与星形字符的码元鉴别力向量；Rust 侧 hint/offset 全在码元域）。
        for case in vectors()
            .get("anchor")
            .and_then(Value::as_array)
            .expect("anchor 组")
        {
            let name = case.get("name").and_then(Value::as_str).expect("name");
            let got = resolve_evidence_anchor_shape(
                case.get("content")
                    .and_then(Value::as_str)
                    .expect("content"),
                case.get("quote").and_then(Value::as_str).expect("quote"),
                case.get("hintStart")
                    .and_then(Value::as_u64)
                    .map(|value| value as usize),
            );
            let expected = case.get("expected").expect("expected");
            match got {
                None => assert!(
                    expected.is_null(),
                    "anchor '{name}' drifted: got None, expected {expected}"
                ),
                Some(shape) => {
                    let paragraph = expected
                        .get("paragraph")
                        .and_then(Value::as_u64)
                        .expect("paragraph");
                    let start = expected
                        .get("start")
                        .and_then(Value::as_u64)
                        .expect("start");
                    let end = expected.get("end").and_then(Value::as_u64).expect("end");
                    assert_eq!(
                        (
                            u64::from(shape.paragraph),
                            u64::from(shape.start),
                            u64::from(shape.end)
                        ),
                        (paragraph, start, end),
                        "anchor '{name}' drifted"
                    );
                }
            }
        }
    }

    #[test]
    fn golden_quote_hash_matches() {
        // 批二/1841：引文哈希逐字节对拍（sha256 前 16 hex，UTF-8 字节域）。
        for case in vectors()
            .get("quoteHash")
            .and_then(Value::as_array)
            .expect("quoteHash 组")
        {
            let name = case.get("name").and_then(Value::as_str).expect("name");
            let got = quote_hash_of(case.get("quote").and_then(Value::as_str).expect("quote"));
            assert_eq!(
                got,
                case.get("expected")
                    .and_then(Value::as_str)
                    .expect("expected"),
                "quoteHash '{name}' drifted"
            );
        }
    }

    #[test]
    fn evidence_anchor_parse_rejects_malformed_units() {
        // 宽松读锚校验（整锚丢弃语义；TS parseEvidenceAnchor 同判据）。
        use serde_json::json;
        let valid = json!({
            "paragraph": 2, "start": 16, "end": 24, "encoding": "utf-16",
            "quote": "剑光如水", "quoteHash": quote_hash_of("剑光如水"), "anchorVersion": 1
        });
        assert!(parse_evidence_anchor(Some(&valid)).is_some());
        let mut broken = valid.clone();
        broken["encoding"] = json!("utf-8");
        assert!(parse_evidence_anchor(Some(&broken)).is_none());
        let mut broken = valid.clone();
        broken["end"] = json!(15);
        assert!(parse_evidence_anchor(Some(&broken)).is_none());
        let mut broken = valid.clone();
        broken["quoteHash"] = json!("TOO-SHORT");
        assert!(parse_evidence_anchor(Some(&broken)).is_none());
        let mut broken = valid.clone();
        broken["paragraph"] = json!(0);
        assert!(parse_evidence_anchor(Some(&broken)).is_none());
        assert!(parse_evidence_anchor(None).is_none());
    }
}
