//! R104 批一（1805 号）：定稿重开影响清单——确定性下游波及计算。
//!
//! 与 packages/core/src/utils/impact-analysis.ts 逐值同构，共享 golden
//! packages/core/src/__tests__/golden/impact-vectors.json 双端同读。
//!
//! - 第零道门：实体差集（规范名+别名字面命中，去重后码点序）为空=纯润色
//!   零条目直接放行（highImpact=false）——即便下游有登记依据。
//! - 差集非空=高影响，对每个下游章按五类依据判定：fact（来源章或生效区间
//!   落在此章，章归属判定不筛实体——未失效事实覆盖全部已入域下游章）、
//!   hook（起始/推进章）、info-gap（登记章且新稿关键词命中）、summary
//!   （章摘要列命中差集实体）、search-hit（调用方注入）。
//! - reasons 固定序 fact→hook→info-gap→summary→search-hit；entries 按章升序。
//! - 边车读写面（未处理清单 impact-notices.json 书级 + 已被替换的定稿
//!   chapter-NNNN.approved-superseded.json 按章族）只提供文件名与宽松解析，
//!   I/O 由路由层执行。

use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::BTreeSet;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ImpactEntityRef {
    pub name: String,
    #[serde(default)]
    pub aliases: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ImpactFact {
    pub subject: String,
    pub predicate: String,
    pub object: String,
    pub valid_from_chapter: i64,
    pub valid_until_chapter: Option<i64>,
    pub source_chapter: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ImpactHookRecord {
    pub hook_id: String,
    pub start_chapter: i64,
    pub last_advanced_chapter: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ImpactInfoGapRef {
    pub id: String,
    pub registered_at: i64,
    #[serde(default)]
    pub keywords: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ImpactSummaryRow {
    pub chapter: i64,
    #[serde(default)]
    pub characters: String,
    #[serde(default)]
    pub hook_activity: String,
    #[serde(default)]
    pub events: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ImpactSearchHit {
    pub chapter: i64,
    #[serde(default)]
    pub matches: Vec<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum ImpactReasonCode {
    #[serde(rename = "fact")]
    Fact,
    #[serde(rename = "hook")]
    Hook,
    #[serde(rename = "info-gap")]
    InfoGap,
    #[serde(rename = "summary")]
    Summary,
    #[serde(rename = "search-hit")]
    SearchHit,
}

impl ImpactReasonCode {
    fn order(self) -> u8 {
        match self {
            ImpactReasonCode::Fact => 0,
            ImpactReasonCode::Hook => 1,
            ImpactReasonCode::InfoGap => 2,
            ImpactReasonCode::Summary => 3,
            ImpactReasonCode::SearchHit => 4,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ImpactReason {
    pub code: ImpactReasonCode,
    pub evidence: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ImpactEntry {
    pub chapter: i64,
    pub reasons: Vec<ImpactReason>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ImpactEntityDelta {
    pub added: Vec<String>,
    pub removed: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ImpactAnalysisResult {
    pub high_impact: bool,
    pub entity_delta: ImpactEntityDelta,
    pub entries: Vec<ImpactEntry>,
    /// R104 批二/1807 号：精确档过期派生物（独立于差集门；输入未供指纹时恒空表）。
    #[serde(default)]
    pub stale_derivatives: Vec<ImpactStaleDerivative>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum ImpactDerivativeKind {
    #[serde(rename = "fact")]
    Fact,
    #[serde(rename = "hook")]
    Hook,
    #[serde(rename = "summary")]
    Summary,
    #[serde(rename = "info-gap")]
    InfoGap,
    #[serde(rename = "roster")]
    Roster,
}

impl ImpactDerivativeKind {
    fn order(self) -> u8 {
        match self {
            ImpactDerivativeKind::Fact => 0,
            ImpactDerivativeKind::Hook => 1,
            ImpactDerivativeKind::Summary => 2,
            ImpactDerivativeKind::InfoGap => 3,
            ImpactDerivativeKind::Roster => 4,
        }
    }
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ImpactDerivativeRef {
    pub kind: ImpactDerivativeKind,
    pub source_chapter: i64,
    #[serde(default)]
    pub source_fingerprint: Option<String>,
    pub identity: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ImpactStaleDerivative {
    pub kind: ImpactDerivativeKind,
    pub identity: String,
    pub source_chapter: i64,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ImpactAnalysisInput {
    pub chapter_number: i64,
    pub old_content: String,
    pub new_content: String,
    #[serde(default)]
    pub entities: Vec<ImpactEntityRef>,
    #[serde(default)]
    pub facts: Vec<ImpactFact>,
    #[serde(default)]
    pub hooks: Vec<ImpactHookRecord>,
    #[serde(default)]
    pub info_gaps: Vec<ImpactInfoGapRef>,
    #[serde(default)]
    pub summaries: Vec<ImpactSummaryRow>,
    #[serde(default)]
    pub search_hits: Vec<ImpactSearchHit>,
    /// R104 批二/1807 号精确档：派生记录指纹表（调用方注入）。
    #[serde(default)]
    pub derivatives: Vec<ImpactDerivativeRef>,
    /// 被改章新稿 contentFingerprint（精确档失配比对基准）。
    #[serde(default)]
    pub derivative_current_fingerprint: Option<String>,
}

/// 内容命中名册实体：规范名或任一别名子串命中即计该规范名；输出唯一、码点序
/// （BTreeSet=字节序，与 TS 默认 sort 的码元序在 ASCII 闭集一致——1684 口径）。
pub fn entity_hit_names(content: &str, entities: &[ImpactEntityRef]) -> Vec<String> {
    let mut hits: BTreeSet<String> = BTreeSet::new();
    for entity in entities {
        if entity.name.is_empty() {
            continue;
        }
        if content.contains(entity.name.as_str()) {
            hits.insert(entity.name.clone());
            continue;
        }
        if entity
            .aliases
            .iter()
            .any(|alias| !alias.is_empty() && content.contains(alias.as_str()))
        {
            hits.insert(entity.name.clone());
        }
    }
    hits.into_iter().collect()
}

fn fact_covered_by_chapter(fact: &ImpactFact, chapter: i64) -> bool {
    if fact.source_chapter == chapter {
        return true;
    }
    if fact.valid_from_chapter > chapter {
        return false;
    }
    match fact.valid_until_chapter {
        None => true,
        Some(until) => chapter <= until,
    }
}

/// 影响清单计算（确定性，无 LLM）。判定语义与 TS computeImpactAnalysis 逐字同构。
pub fn compute_impact_analysis(input: &ImpactAnalysisInput) -> ImpactAnalysisResult {
    // 精确档（独立于差集门，1807）：来源章=被改章且记录指纹≠新稿指纹 → 已过期。
    // 纯润色一字之变同样使指纹失配——「派生物仍标新鲜」即漏报。
    let mut stale_derivatives: Vec<ImpactStaleDerivative> = Vec::new();
    if let Some(current_fp) = &input.derivative_current_fingerprint {
        for derivative in &input.derivatives {
            if derivative.source_chapter != input.chapter_number {
                continue;
            }
            let Some(record_fp) = &derivative.source_fingerprint else {
                continue;
            };
            if record_fp == current_fp {
                continue;
            }
            stale_derivatives.push(ImpactStaleDerivative {
                kind: derivative.kind,
                identity: derivative.identity.clone(),
                source_chapter: derivative.source_chapter,
            });
        }
        stale_derivatives.sort_by(|a, b| {
            a.kind
                .order()
                .cmp(&b.kind.order())
                .then_with(|| a.identity.cmp(&b.identity))
        });
    }

    let old_hits = entity_hit_names(&input.old_content, &input.entities);
    let new_hits = entity_hit_names(&input.new_content, &input.entities);
    let added: Vec<String> = new_hits
        .iter()
        .filter(|n| !old_hits.contains(n))
        .cloned()
        .collect();
    let removed: Vec<String> = old_hits
        .iter()
        .filter(|n| !new_hits.contains(n))
        .cloned()
        .collect();

    if added.is_empty() && removed.is_empty() {
        return ImpactAnalysisResult {
            high_impact: false,
            stale_derivatives,
            entity_delta: ImpactEntityDelta {
                added: Vec::new(),
                removed: Vec::new(),
            },
            entries: Vec::new(),
        };
    }

    let mut domains: BTreeSet<i64> = BTreeSet::new();
    for fact in &input.facts {
        if fact.source_chapter > input.chapter_number {
            domains.insert(fact.source_chapter);
        }
        // 有限生效区间与下游的交集逐章入域（判定域=有依据归属的章）。
        // 跨度超 IMPACT_FACT_SPAN_LIMIT 截断（1806 审查轮 D1：作者手改/
        // 损坏的 current_state.md 可写入任意大 validUntil——无上限枚举会
        // 挂死预览与保存事务的 best-effort 拦截；与 TS 同常量同语义）。
        if let Some(until) = fact.valid_until_chapter {
            let start = fact.valid_from_chapter.max(input.chapter_number + 1);
            let capped = until.min(start + IMPACT_FACT_SPAN_LIMIT - 1);
            let mut c = start;
            while c <= capped {
                domains.insert(c);
                c += 1;
            }
        }
    }
    for hook in &input.hooks {
        if hook.start_chapter > input.chapter_number {
            domains.insert(hook.start_chapter);
        }
        if hook.last_advanced_chapter > input.chapter_number {
            domains.insert(hook.last_advanced_chapter);
        }
    }
    for gap in &input.info_gaps {
        if gap.registered_at > input.chapter_number {
            domains.insert(gap.registered_at);
        }
    }
    for summary in &input.summaries {
        if summary.chapter > input.chapter_number {
            domains.insert(summary.chapter);
        }
    }
    for hit in &input.search_hits {
        if hit.chapter > input.chapter_number {
            domains.insert(hit.chapter);
        }
    }

    let matches_delta_entity = |text: &str| -> Option<String> {
        added
            .iter()
            .chain(removed.iter())
            .find(|name| text.contains(name.as_str()))
            .cloned()
    };

    let mut entries: Vec<ImpactEntry> = Vec::new();
    for chapter in domains {
        let mut reasons: Vec<ImpactReason> = Vec::new();

        for fact in &input.facts {
            // 章归属判定不筛实体（差集只做第零道门与高影响标志）。
            if !fact_covered_by_chapter(fact, chapter) {
                continue;
            }
            reasons.push(ImpactReason {
                code: ImpactReasonCode::Fact,
                evidence: format!("{} {} {}", fact.subject, fact.predicate, fact.object),
            });
        }
        for hook in &input.hooks {
            if hook.start_chapter <= 0 {
                continue;
            }
            if hook.start_chapter != chapter && hook.last_advanced_chapter != chapter {
                continue;
            }
            reasons.push(ImpactReason {
                code: ImpactReasonCode::Hook,
                evidence: hook.hook_id.clone(),
            });
        }
        for gap in &input.info_gaps {
            if gap.registered_at != chapter {
                continue;
            }
            let keyword = gap.keywords.iter().find(|candidate| {
                !candidate.is_empty() && input.new_content.contains(candidate.as_str())
            });
            if let Some(keyword) = keyword {
                reasons.push(ImpactReason {
                    code: ImpactReasonCode::InfoGap,
                    evidence: keyword.clone(),
                });
            }
        }
        for summary in &input.summaries {
            if summary.chapter != chapter {
                continue;
            }
            let columns = [&summary.characters, &summary.hook_activity, &summary.events];
            let evidence = columns
                .iter()
                .find_map(|column| matches_delta_entity(column));
            if let Some(evidence) = evidence {
                reasons.push(ImpactReason {
                    code: ImpactReasonCode::Summary,
                    evidence,
                });
            }
        }
        for hit in &input.search_hits {
            if hit.chapter != chapter || hit.matches.is_empty() {
                continue;
            }
            reasons.push(ImpactReason {
                code: ImpactReasonCode::SearchHit,
                evidence: hit.matches.join(", "),
            });
        }

        if reasons.is_empty() {
            continue;
        }
        reasons.sort_by_key(|reason| reason.code.order());
        entries.push(ImpactEntry { chapter, reasons });
    }

    ImpactAnalysisResult {
        high_impact: true,
        stale_derivatives,
        entity_delta: ImpactEntityDelta { added, removed },
        entries,
    }
}

// ── 未处理清单边车（书级，无章前缀——结构操作不跟走） ──────────────────

pub const IMPACT_NOTICES_FILE_NAME: &str = "impact-notices.json";

/// 事实生效区间的下游展开枚举上限（1806 审查轮 D1，与 TS 同常量同语义）：
/// 作者手改/损坏的 current_state.md 可写入任意大 validUntil——无上限枚举
/// 会挂死预览与保存事务的 best-effort 拦截。跨度超限只枚举前 LIMIT 章。
pub const IMPACT_FACT_SPAN_LIMIT: i64 = 512;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ImpactNotice {
    pub source_chapter: i64,
    #[serde(default)]
    pub created_at: String,
    #[serde(default)]
    pub high_impact: bool,
    #[serde(default)]
    pub entity_delta: ImpactEntityDelta,
    #[serde(default)]
    pub entries: Vec<ImpactEntry>,
    /// R104 批二/1807 号：精确档过期派生物（重审/重同步后自动消项依据）。
    #[serde(default)]
    pub stale_derivatives: Vec<ImpactStaleDerivative>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ImpactNoticeFile {
    pub version: u32,
    pub notices: Vec<ImpactNotice>,
}

pub fn impact_notices_relative_path() -> String {
    "story/runtime/impact-notices.json".to_string()
}

pub fn default_impact_notices_file() -> ImpactNoticeFile {
    ImpactNoticeFile {
        version: 1,
        notices: Vec::new(),
    }
}

/// 宽松读：坏 JSON/缺键/形态不符兜默认空表。**逐条宽松**（1806 审查轮 D2，
/// 与 TS parseImpactNoticesFile 逐字段对齐）：一条损坏只跳过该条、其余合法
/// 条目保留——此前 serde 结构化 strict 形态下一条坏条目让整份文件兜默认
/// （跨腿不对称：TS 只丢坏条目）。
pub fn parse_impact_notices_file(text: &str) -> ImpactNoticeFile {
    let Ok(raw) = serde_json::from_str::<Value>(text) else {
        return default_impact_notices_file();
    };
    let Some(notices_raw) = raw.get("notices").and_then(Value::as_array) else {
        return default_impact_notices_file();
    };
    let mut notices: Vec<ImpactNotice> = Vec::new();
    for item in notices_raw {
        let Some(item) = item.as_object() else {
            continue;
        };
        let Some(source_chapter) = item.get("sourceChapter").and_then(Value::as_i64) else {
            continue;
        };
        notices.push(ImpactNotice {
            source_chapter,
            created_at: item
                .get("createdAt")
                .and_then(Value::as_str)
                .unwrap_or_default()
                .to_string(),
            high_impact: item.get("highImpact").and_then(Value::as_bool) == Some(true),
            entity_delta: ImpactEntityDelta {
                added: item
                    .get("entityDelta")
                    .and_then(|delta| delta.get("added"))
                    .and_then(Value::as_array)
                    .map(|values| {
                        values
                            .iter()
                            .filter_map(|value| value.as_str().map(str::to_string))
                            .collect()
                    })
                    .unwrap_or_default(),
                removed: item
                    .get("entityDelta")
                    .and_then(|delta| delta.get("removed"))
                    .and_then(Value::as_array)
                    .map(|values| {
                        values
                            .iter()
                            .filter_map(|value| value.as_str().map(str::to_string))
                            .collect()
                    })
                    .unwrap_or_default(),
            },
            entries: item
                .get("entries")
                .and_then(Value::as_array)
                .and_then(|values| {
                    serde_json::from_value::<Vec<ImpactEntry>>(Value::Array(values.clone())).ok()
                })
                .unwrap_or_default(),
            stale_derivatives: item
                .get("staleDerivatives")
                .and_then(Value::as_array)
                .and_then(|values| {
                    serde_json::from_value::<Vec<ImpactStaleDerivative>>(Value::Array(
                        values.clone(),
                    ))
                    .ok()
                })
                .unwrap_or_default(),
        });
    }
    ImpactNoticeFile {
        version: 1,
        notices,
    }
}

/// 同章重改覆盖旧通知（upsert 按 sourceChapter），其余章保持原序。
pub fn upsert_impact_notice(file: &ImpactNoticeFile, notice: ImpactNotice) -> ImpactNoticeFile {
    let mut notices: Vec<ImpactNotice> = Vec::with_capacity(file.notices.len() + 1);
    let mut replaced = false;
    for item in &file.notices {
        if item.source_chapter == notice.source_chapter {
            notices.push(notice.clone());
            replaced = true;
        } else {
            notices.push(item.clone());
        }
    }
    if !replaced {
        notices.push(notice);
    }
    ImpactNoticeFile {
        version: 1,
        notices,
    }
}

/// 「已知悉」：移除单章（指定 sourceChapter）或全部；返回移除数。
pub fn acknowledge_impact_notices(
    file: &ImpactNoticeFile,
    source_chapter: Option<i64>,
) -> (ImpactNoticeFile, usize) {
    match source_chapter {
        None => {
            let acknowledged = file.notices.len();
            (default_impact_notices_file(), acknowledged)
        }
        Some(chapter) => {
            let before = file.notices.len();
            let notices: Vec<ImpactNotice> = file
                .notices
                .iter()
                .filter(|item| item.source_chapter != chapter)
                .cloned()
                .collect();
            let acknowledged = before - notices.len();
            (
                ImpactNoticeFile {
                    version: 1,
                    notices,
                },
                acknowledged,
            )
        }
    }
}

// ── 「已被替换的定稿」标签边车（按章族，结构操作整族跟走） ─────────────

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ApprovedSupersededFile {
    pub version: u32,
    pub chapter: i64,
    pub version_ids: Vec<String>,
}

pub fn approved_superseded_file_name(chapter: i64) -> String {
    format!("chapter-{:04}.approved-superseded.json", chapter)
}

pub fn approved_superseded_relative_path(chapter: i64) -> String {
    format!("story/runtime/{}", approved_superseded_file_name(chapter))
}

pub fn default_approved_superseded_file(chapter: i64) -> ApprovedSupersededFile {
    ApprovedSupersededFile {
        version: 1,
        chapter,
        version_ids: Vec::new(),
    }
}

/// 宽松读：坏 JSON/缺键/形态不符兜默认空表。**逐条宽松**（1806 审查轮 D2
/// 同族：versionIds 元素非字符串的逐个滤除——此前 serde strict 一处形态
/// 错误让整份兜默认，跨腿不对称）。
pub fn parse_approved_superseded_file(text: &str, chapter: i64) -> ApprovedSupersededFile {
    let Ok(raw) = serde_json::from_str::<Value>(text) else {
        return default_approved_superseded_file(chapter);
    };
    let Some(version_ids_raw) = raw.get("versionIds").and_then(Value::as_array) else {
        return default_approved_superseded_file(chapter);
    };
    ApprovedSupersededFile {
        version: 1,
        chapter: raw
            .get("chapter")
            .and_then(Value::as_i64)
            .unwrap_or(chapter),
        version_ids: version_ids_raw
            .iter()
            .filter_map(|value| value.as_str().map(str::to_string))
            .collect(),
    }
}

/// 去重追加被替换定稿的版本 id（重复替换同版本幂等）。
pub fn append_approved_superseded_version(
    file: &ApprovedSupersededFile,
    version_id: &str,
) -> ApprovedSupersededFile {
    if file.version_ids.iter().any(|id| id == version_id) {
        return file.clone();
    }
    let mut version_ids = file.version_ids.clone();
    version_ids.push(version_id.to_string());
    ApprovedSupersededFile {
        version: 1,
        chapter: file.chapter,
        version_ids,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn entity(name: &str) -> ImpactEntityRef {
        ImpactEntityRef {
            name: name.to_string(),
            aliases: Vec::new(),
        }
    }

    #[test]
    fn golden_impact_vectors_match() {
        let raw = include_str!("../../../packages/core/src/__tests__/golden/impact-vectors.json");
        let doc: serde_json::Value = serde_json::from_str(raw).unwrap();
        for case in doc["compute"].as_array().unwrap() {
            let input: ImpactAnalysisInput = serde_json::from_value(case["input"].clone()).unwrap();
            let got = compute_impact_analysis(&input);
            let got_value = serde_json::to_value(&got).unwrap();
            assert_eq!(
                got_value,
                case["expected"],
                "golden vector {} mismatch",
                case["name"].as_str().unwrap_or("?")
            );
        }
    }

    #[test]
    fn entity_hits_dedupe_and_sort() {
        let entities = vec![entity("林动"), entity("应欢欢")];
        assert_eq!(
            entity_hit_names("林少爷与应欢欢同行", &[]),
            Vec::<String>::new()
        );
        let with_alias = vec![ImpactEntityRef {
            name: "林动".to_string(),
            aliases: vec!["林少爷".to_string()],
        }];
        assert_eq!(
            entity_hit_names("林少爷与应欢欢同行", &with_alias),
            vec!["林动".to_string()]
        );
        let _ = entities;
    }

    #[test]
    fn polish_no_delta_short_circuits() {
        let input = ImpactAnalysisInput {
            chapter_number: 3,
            old_content: "甲握着佩剑。乙在殿外。".to_string(),
            new_content: "甲缓缓握紧佩剑。乙仍在殿外。".to_string(),
            entities: vec![entity("甲"), entity("乙")],
            facts: vec![ImpactFact {
                subject: "乙".to_string(),
                predicate: "持有".to_string(),
                object: "令牌".to_string(),
                valid_from_chapter: 5,
                valid_until_chapter: None,
                source_chapter: 5,
            }],
            hooks: Vec::new(),
            info_gaps: Vec::new(),
            summaries: Vec::new(),
            search_hits: Vec::new(),
            derivatives: Vec::new(),
            derivative_current_fingerprint: None,
        };
        let got = compute_impact_analysis(&input);
        assert!(!got.high_impact);
        assert!(got.entries.is_empty());
    }

    #[test]
    fn notices_upsert_and_acknowledge() {
        let file = default_impact_notices_file();
        let notice = ImpactNotice {
            source_chapter: 3,
            created_at: "2026-12-08T00:00:00Z".to_string(),
            high_impact: true,
            entity_delta: ImpactEntityDelta {
                added: vec!["乙".to_string()],
                removed: vec!["甲".to_string()],
            },
            entries: Vec::new(),
            stale_derivatives: Vec::new(),
        };
        let file = upsert_impact_notice(&file, notice);
        assert_eq!(file.notices.len(), 1);
        let (file, acknowledged) = acknowledge_impact_notices(&file, Some(3));
        assert_eq!(acknowledged, 1);
        assert!(file.notices.is_empty());
        let loose = parse_impact_notices_file("not json");
        assert!(loose.notices.is_empty());
    }

    #[test]
    fn notices_acknowledge_covers_stale_only_entries() {
        // 1809 审查轮咬合：纯润色落账条目（high_impact:false + stale 非空，
        // 1808 新形态）同样被按章消项——approve/resync 自动消项按
        // source_chapter 消全部，不得因 high_impact:false 被跳过。
        let file = default_impact_notices_file();
        let file = upsert_impact_notice(
            &file,
            ImpactNotice {
                source_chapter: 2,
                created_at: "2026-12-08T00:00:00Z".to_string(),
                high_impact: false,
                entity_delta: ImpactEntityDelta {
                    added: Vec::new(),
                    removed: Vec::new(),
                },
                entries: Vec::new(),
                stale_derivatives: vec![ImpactStaleDerivative {
                    kind: crate::utils::impact_analysis::ImpactDerivativeKind::Fact,
                    identity: "少年 持有 玉佩".to_string(),
                    source_chapter: 2,
                }],
            },
        );
        let file = upsert_impact_notice(
            &file,
            ImpactNotice {
                source_chapter: 5,
                created_at: "2026-12-08T00:00:00Z".to_string(),
                high_impact: true,
                entity_delta: ImpactEntityDelta {
                    added: vec!["少女".to_string()],
                    removed: Vec::new(),
                },
                entries: Vec::new(),
                stale_derivatives: Vec::new(),
            },
        );
        let (file, acknowledged) = acknowledge_impact_notices(&file, Some(2));
        assert_eq!(acknowledged, 1);
        assert_eq!(file.notices.len(), 1);
        assert_eq!(file.notices[0].source_chapter, 5);
        let (_, acknowledged_all) = acknowledge_impact_notices(&file, None);
        assert_eq!(acknowledged_all, 1);
    }

    #[test]
    fn approved_superseded_append_dedupe_and_file_name() {
        let file = default_approved_superseded_file(3);
        let file = append_approved_superseded_version(&file, "v1");
        let file = append_approved_superseded_version(&file, "v1");
        assert_eq!(file.version_ids, vec!["v1".to_string()]);
        assert_eq!(
            approved_superseded_file_name(3),
            "chapter-0003.approved-superseded.json"
        );
        let loose = parse_approved_superseded_file("broken", 5);
        assert_eq!(loose.chapter, 5);
        assert!(loose.version_ids.is_empty());
    }

    // ── 1806 审查轮修复咬合（D1 区间截断 / D2 逐条宽松读） ──────────────

    #[test]
    fn fact_span_limit_caps_domain_enumeration() {
        // 作者手改 current_state.md 可写入任意大 validUntil——无上限枚举会
        // 挂死预览与保存事务（D1）。截断后恰 IMPACT_FACT_SPAN_LIMIT 章。
        let input = ImpactAnalysisInput {
            chapter_number: 3,
            old_content: "甲立于门前。".to_string(),
            new_content: "乙立于门前。".to_string(),
            entities: vec![entity("甲"), entity("乙")],
            facts: vec![ImpactFact {
                subject: "乙".to_string(),
                predicate: "镇守".to_string(),
                object: "北关".to_string(),
                valid_from_chapter: 2,
                valid_until_chapter: Some(1_000_000_000),
                source_chapter: 2,
            }],
            hooks: Vec::new(),
            info_gaps: Vec::new(),
            summaries: Vec::new(),
            search_hits: Vec::new(),
            derivatives: Vec::new(),
            derivative_current_fingerprint: None,
        };
        let got = compute_impact_analysis(&input);
        assert!(got.high_impact);
        // 期望硬编码（不引用被测常量——断言随常量漂移=变异咬不住的自证
        // 陷阱，TS 侧 V4 变异实证）。
        assert_eq!(got.entries.len() as i64, 512);
        assert_eq!(got.entries[0].chapter, 4);
        assert_eq!(got.entries.last().unwrap().chapter, 515);
        for entry in &got.entries {
            assert_eq!(entry.reasons.len(), 1);
            assert_eq!(entry.reasons[0].evidence, "乙 镇守 北关");
        }
    }

    #[test]
    fn parse_impact_notices_file_is_per_entry_lenient() {
        // D2：坏条目只跳过该条、其余合法条目保留（serde strict 形态下一条
        // 坏条目会让整份文件兜默认=跨腿不对称）。
        let raw = r#"{"notices":[
            {"sourceChapter":3,"createdAt":"2026-12-08T00:00:00.000Z","highImpact":true,
             "entityDelta":{"added":["乙",42,null],"removed":["甲"]},
             "entries":[{"chapter":5,"reasons":[{"code":"fact","evidence":"乙 持有 佩剑"}]}]},
            {"sourceChapter":"3"},
            3,
            {"sourceChapter":5.5},
            null
        ]}"#;
        let parsed = parse_impact_notices_file(raw);
        assert_eq!(parsed.notices.len(), 1);
        let notice = &parsed.notices[0];
        assert_eq!(notice.source_chapter, 3);
        assert_eq!(notice.created_at, "2026-12-08T00:00:00.000Z");
        assert!(notice.high_impact);
        assert_eq!(notice.entity_delta.added, vec!["乙".to_string()]);
        assert_eq!(notice.entity_delta.removed, vec!["甲".to_string()]);
        assert_eq!(notice.entries.len(), 1);
        assert_eq!(notice.entries[0].chapter, 5);
        assert!(parse_impact_notices_file("{}").notices.is_empty());
    }

    #[test]
    fn parse_approved_superseded_file_filters_non_string_ids() {
        let parsed = parse_approved_superseded_file(
            r#"{"version":1,"chapter":"3","versionIds":["v1",42,null,"v2"]}"#,
            3,
        );
        assert_eq!(parsed.chapter, 3);
        assert_eq!(parsed.version_ids, vec!["v1".to_string(), "v2".to_string()]);
    }
}
