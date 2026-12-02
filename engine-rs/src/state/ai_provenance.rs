//! R84 批一（1745 号）：AI 参与度报告估算与合规元数据构造——TS
//! `packages/core/src/state/ai-provenance.ts` 逐值同构；共享 golden
//! `ai-provenance-vectors.json` 双端同读字节钉。
//!
//! 归因口径（对齐 `ChapterVersionSource` 全部六变体）：
//! - AI 来源：`Agent` / `Revision` / `Regeneration`
//! - 人工来源：`Manual`
//! - 中性来源：`Restore` / `Structure`（不计入人机分子分母）
//!
//! 所有比率采用 `u128` 整数半向上舍入至万分位（4 位小数），零浮点跨端漂移；
//! 序列化时 `0.0` / `1.0` 输出整数 `0` / `1` 对齐 JS `JSON.stringify` 形态。

use serde::{Deserialize, Serialize, Serializer};

use crate::state::chapter_workspace::ChapterVersionSource;

/// 口径标识常量（与 TS `AI_PROVENANCE_METHODOLOGY` 逐字节同文）。
pub const AI_PROVENANCE_METHODOLOGY: &str = "version-source-attribution-v1";

/// 估算口径免责说明（与 TS `AI_PROVENANCE_DISCLAIMER` 逐字节同文）。
pub const AI_PROVENANCE_DISCLAIMER: &str =
    "Estimated from chapter version source metadata; informational only and not legal advice.";

/// 单章 AI 参与度归类。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ChapterAiClassification {
    HumanOnly,
    AiAssisted,
    AiGenerated,
    Unknown,
}

/// 书级合规披露标签（对应《人工智能生成合成内容标识办法》与 GB 45438-2025 要素）。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum AiDisclosureLabel {
    HumanOnly,
    AiAssisted,
    AiGenerated,
    Unattributed,
}

/// 来源分桶（借视图零分配）。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum VersionSourceBucket {
    Ai,
    Manual,
    Neutral,
}

/// 单章输入（纯借视图，零正文拷贝）。
#[derive(Debug, Clone)]
pub struct ChapterProvenanceInput<'a> {
    pub number: u32,
    pub title: &'a str,
    pub word_count: usize,
    pub sources: &'a [ChapterVersionSource],
}

fn serialize_opt_ratio<S>(value: &Option<f64>, serializer: S) -> Result<S::Ok, S::Error>
where
    S: Serializer,
{
    match *value {
        None => serializer.serialize_none(),
        Some(0.0) => serializer.serialize_u64(0),
        Some(1.0) => serializer.serialize_u64(1),
        Some(v) => serializer.serialize_f64(v),
    }
}

/// 单章估算明细（键面与 TS `ChapterAiProvenance` 逐键对齐）。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ChapterAiProvenance {
    pub number: u32,
    pub title: String,
    pub word_count: usize,
    pub ai_events: usize,
    pub manual_events: usize,
    pub neutral_events: usize,
    pub classification: ChapterAiClassification,
    #[serde(serialize_with = "serialize_opt_ratio")]
    pub ai_ratio: Option<f64>,
}

/// 全书汇总统计（键面与 TS `AiProvenanceSummary` 逐键对齐）。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AiProvenanceSummary {
    pub total_chapters: usize,
    pub attributed_chapters: usize,
    pub human_only_chapters: usize,
    pub ai_assisted_chapters: usize,
    pub ai_generated_chapters: usize,
    pub unknown_chapters: usize,
    pub ai_version_events: usize,
    pub manual_version_events: usize,
    pub neutral_version_events: usize,
    #[serde(serialize_with = "serialize_opt_ratio")]
    pub estimated_ai_ratio: Option<f64>,
    #[serde(serialize_with = "serialize_opt_ratio")]
    pub estimated_ai_word_ratio: Option<f64>,
}

/// 书级 AI 参与度完整报告（双腿 `GET /api/v1/books/:id/ai-provenance` 响应体）。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AiProvenanceReport {
    pub book_title: String,
    pub methodology: String,
    pub disclaimer: String,
    pub disclosure_label: AiDisclosureLabel,
    pub summary: AiProvenanceSummary,
    pub chapters: Vec<ChapterAiProvenance>,
}

/// 国标/办法要素级合规元数据载荷（供 R84 批二导出装配直接消费）。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AiDisclosureMetadata {
    pub label: AiDisclosureLabel,
    pub content_producer: String,
    pub produce_id: String,
    #[serde(serialize_with = "serialize_opt_ratio")]
    pub estimated_ai_ratio: Option<f64>,
    #[serde(serialize_with = "serialize_opt_ratio")]
    pub estimated_ai_word_ratio: Option<f64>,
    pub chapter_count: usize,
    pub methodology: String,
}

/// 来源归属判定（全覆盖六变体）。
pub fn classify_version_source(source: ChapterVersionSource) -> VersionSourceBucket {
    match source {
        ChapterVersionSource::Agent
        | ChapterVersionSource::Revision
        | ChapterVersionSource::Regeneration => VersionSourceBucket::Ai,
        ChapterVersionSource::Manual => VersionSourceBucket::Manual,
        ChapterVersionSource::Restore | ChapterVersionSource::Structure => {
            VersionSourceBucket::Neutral
        }
    }
}

/// 整数半向上舍入至万分位（0..=10000），与 TS `ratioToBasisPoints` 逐位同构。
fn ratio_to_basis_points(numerator: u128, denominator: u128) -> u64 {
    let scaled = numerator * 10_000;
    ((scaled * 2 + denominator) / (denominator * 2)) as u64
}

fn basis_points_to_ratio(bp: u64) -> f64 {
    (bp as f64) / 10_000.0
}

/// 构建全书与分章 AI 参与度报告（按章号升序输出）。
pub fn build_ai_provenance_report(
    book_title: &str,
    inputs: &[ChapterProvenanceInput<'_>],
) -> AiProvenanceReport {
    let mut order: Vec<usize> = (0..inputs.len()).collect();
    order.sort_by_key(|&idx| inputs[idx].number);

    let mut human_only_chapters = 0usize;
    let mut ai_assisted_chapters = 0usize;
    let mut ai_generated_chapters = 0usize;
    let mut unknown_chapters = 0usize;
    let mut ai_version_events = 0usize;
    let mut manual_version_events = 0usize;
    let mut neutral_version_events = 0usize;
    let mut weighted_ai_word_bp: u128 = 0;
    let mut attributed_words: u128 = 0;

    let mut chapters = Vec::with_capacity(inputs.len());
    for idx in order {
        let input = &inputs[idx];
        let mut ai_events = 0usize;
        let mut manual_events = 0usize;
        let mut neutral_events = 0usize;
        for &source in input.sources {
            match classify_version_source(source) {
                VersionSourceBucket::Ai => ai_events += 1,
                VersionSourceBucket::Manual => manual_events += 1,
                VersionSourceBucket::Neutral => neutral_events += 1,
            }
        }
        ai_version_events += ai_events;
        manual_version_events += manual_events;
        neutral_version_events += neutral_events;

        let attributed = ai_events + manual_events;
        let (classification, ai_ratio) = if attributed == 0 {
            unknown_chapters += 1;
            (ChapterAiClassification::Unknown, None)
        } else if ai_events == 0 {
            human_only_chapters += 1;
            if input.word_count > 0 {
                attributed_words += input.word_count as u128;
            }
            (ChapterAiClassification::HumanOnly, Some(0.0))
        } else if manual_events == 0 {
            ai_generated_chapters += 1;
            if input.word_count > 0 {
                let w = input.word_count as u128;
                attributed_words += w;
                weighted_ai_word_bp += w * 10_000;
            }
            (ChapterAiClassification::AiGenerated, Some(1.0))
        } else {
            let bp = ratio_to_basis_points(ai_events as u128, attributed as u128);
            ai_assisted_chapters += 1;
            if input.word_count > 0 {
                let w = input.word_count as u128;
                attributed_words += w;
                weighted_ai_word_bp += w * (bp as u128);
            }
            (
                ChapterAiClassification::AiAssisted,
                Some(basis_points_to_ratio(bp)),
            )
        };

        chapters.push(ChapterAiProvenance {
            number: input.number,
            title: input.title.to_string(),
            word_count: input.word_count,
            ai_events,
            manual_events,
            neutral_events,
            classification,
            ai_ratio,
        });
    }

    let attributed_chapters = human_only_chapters + ai_assisted_chapters + ai_generated_chapters;
    let total_attributed_events = ai_version_events + manual_version_events;
    let estimated_ai_ratio = if total_attributed_events == 0 {
        None
    } else {
        Some(basis_points_to_ratio(ratio_to_basis_points(
            ai_version_events as u128,
            total_attributed_events as u128,
        )))
    };
    let estimated_ai_word_ratio = if attributed_words == 0 {
        None
    } else {
        Some(basis_points_to_ratio(ratio_to_basis_points(
            weighted_ai_word_bp,
            attributed_words * 10_000,
        )))
    };

    let disclosure_label = if attributed_chapters == 0 {
        AiDisclosureLabel::Unattributed
    } else if ai_version_events == 0 {
        AiDisclosureLabel::HumanOnly
    } else if manual_version_events == 0 {
        AiDisclosureLabel::AiGenerated
    } else {
        AiDisclosureLabel::AiAssisted
    };

    AiProvenanceReport {
        book_title: book_title.to_string(),
        methodology: AI_PROVENANCE_METHODOLOGY.to_string(),
        disclaimer: AI_PROVENANCE_DISCLAIMER.to_string(),
        disclosure_label,
        summary: AiProvenanceSummary {
            total_chapters: chapters.len(),
            attributed_chapters,
            human_only_chapters,
            ai_assisted_chapters,
            ai_generated_chapters,
            unknown_chapters,
            ai_version_events,
            manual_version_events,
            neutral_version_events,
            estimated_ai_ratio,
            estimated_ai_word_ratio,
        },
        chapters,
    }
}

/// 构造导出隐式/显式合规元数据载荷（与 TS `buildAiDisclosureMetadata` 同构）。
pub fn build_ai_disclosure_metadata(
    report: &AiProvenanceReport,
    content_producer: &str,
    produce_id: &str,
) -> AiDisclosureMetadata {
    AiDisclosureMetadata {
        label: report.disclosure_label,
        content_producer: content_producer.trim().to_string(),
        produce_id: produce_id.trim().to_string(),
        estimated_ai_ratio: report.summary.estimated_ai_ratio,
        estimated_ai_word_ratio: report.summary.estimated_ai_word_ratio,
        chapter_count: report.summary.total_chapters,
        methodology: report.methodology.clone(),
    }
}

impl AiDisclosureLabel {
    pub fn as_str(self) -> &'static str {
        match self {
            AiDisclosureLabel::HumanOnly => "human_only",
            AiDisclosureLabel::AiAssisted => "ai_assisted",
            AiDisclosureLabel::AiGenerated => "ai_generated",
            AiDisclosureLabel::Unattributed => "unattributed",
        }
    }

    fn from_str(raw: &str) -> Option<Self> {
        Some(match raw {
            "human_only" => AiDisclosureLabel::HumanOnly,
            "ai_assisted" => AiDisclosureLabel::AiAssisted,
            "ai_generated" => AiDisclosureLabel::AiGenerated,
            "unattributed" => AiDisclosureLabel::Unattributed,
            _ => return None,
        })
    }
}

fn push_escaped_xml_five(out: &mut String, value: &str) {
    for ch in value.chars() {
        match ch {
            '&' => out.push_str("&amp;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            '"' => out.push_str("&quot;"),
            '\'' => out.push_str("&apos;"),
            other => out.push(other),
        }
    }
}

fn format_ratio_scalar(value: Option<f64>) -> String {
    match value {
        None => "null".to_string(),
        Some(0.0) => "0".to_string(),
        Some(1.0) => "1".to_string(),
        Some(v) => format!("{v}"),
    }
}

fn format_json_string_scalar(value: &str) -> String {
    let cleaned = value.replace('\r', "").replace('\n', " ");
    serde_json::to_string(&cleaned).unwrap_or_else(|_| "\"\"".to_string())
}

/// R84 批二（1749 号）：Markdown 头部 YAML frontmatter（与 TS 逐字节同构）。
pub fn format_ai_disclosure_markdown_frontmatter(meta: &AiDisclosureMetadata) -> String {
    format!(
        "---\nai_disclosure_label: {}\nai_content_producer: {}\nai_produce_id: {}\nai_estimated_ratio: {}\nai_estimated_word_ratio: {}\nai_chapter_count: {}\nai_methodology: {}\n---\n\n",
        meta.label.as_str(),
        format_json_string_scalar(&meta.content_producer),
        format_json_string_scalar(&meta.produce_id),
        format_ratio_scalar(meta.estimated_ai_ratio),
        format_ratio_scalar(meta.estimated_ai_word_ratio),
        meta.chapter_count,
        meta.methodology,
    )
}

fn parse_optional_ratio_scalar(raw: &str) -> Option<Option<f64>> {
    let trimmed = raw.trim();
    if trimmed == "null" {
        return Some(None);
    }
    let value: f64 = trimmed.parse().ok()?;
    if !value.is_finite() || !(0.0..=1.0).contains(&value) {
        return None;
    }
    Some(Some(value))
}

fn parse_yaml_string_scalar(raw: &str) -> String {
    let trimmed = raw.trim();
    if trimmed.starts_with('"') && trimmed.ends_with('"') {
        if let Ok(parsed) = serde_json::from_str::<String>(trimmed) {
            return parsed;
        }
    }
    trimmed.to_string()
}

/// 读回 Markdown 头部 AI 合规 frontmatter；缺失或不完整返回 None（与 TS 同构）。
pub fn parse_ai_disclosure_markdown_frontmatter(markdown: &str) -> Option<AiDisclosureMetadata> {
    let normalized = markdown.replace("\r\n", "\n");
    let rest = normalized.strip_prefix("---\n")?;
    let close_idx = rest.find("\n---\n")?;
    let block = &rest[..close_idx];
    let mut fields = std::collections::HashMap::new();
    for line in block.split('\n') {
        if let Some((k, v)) = line.split_once(':') {
            fields.insert(k.trim(), v.trim());
        }
    }
    let label = AiDisclosureLabel::from_str(fields.get("ai_disclosure_label").copied()?)?;
    let producer = fields.get("ai_content_producer").copied()?;
    let produce_id = fields.get("ai_produce_id").copied()?;
    let ratio_raw = fields.get("ai_estimated_ratio").copied()?;
    let word_ratio_raw = fields.get("ai_estimated_word_ratio").copied()?;
    let count_raw = fields.get("ai_chapter_count").copied()?;
    let methodology = fields.get("ai_methodology").copied()?;
    if methodology != AI_PROVENANCE_METHODOLOGY {
        return None;
    }
    let estimated_ai_ratio = parse_optional_ratio_scalar(ratio_raw)?;
    let estimated_ai_word_ratio = parse_optional_ratio_scalar(word_ratio_raw)?;
    let chapter_count: usize = count_raw.parse().ok()?;
    Some(AiDisclosureMetadata {
        label,
        content_producer: parse_yaml_string_scalar(producer),
        produce_id: parse_yaml_string_scalar(produce_id),
        estimated_ai_ratio,
        estimated_ai_word_ratio,
        chapter_count,
        methodology: methodology.to_string(),
    })
}

/// R84 批二（1749 号）：EPUB 3 OPF `<metadata>` 隐式标识片段（与 TS 逐字节同文）。
pub fn format_ai_disclosure_epub_meta_xml(meta: &AiDisclosureMetadata) -> String {
    let ratio = format_ratio_scalar(meta.estimated_ai_ratio);
    let word_ratio = format_ratio_scalar(meta.estimated_ai_word_ratio);
    let count = meta.chapter_count.to_string();
    let entries = [
        ("inkos:ai-disclosure-label", meta.label.as_str()),
        ("inkos:ai-content-producer", meta.content_producer.as_str()),
        ("inkos:ai-produce-id", meta.produce_id.as_str()),
        ("inkos:ai-estimated-ratio", ratio.as_str()),
        ("inkos:ai-estimated-word-ratio", word_ratio.as_str()),
        ("inkos:ai-chapter-count", count.as_str()),
        ("inkos:ai-methodology", meta.methodology.as_str()),
    ];
    let mut out = String::with_capacity(
        384 + meta.content_producer.len() + meta.produce_id.len() + meta.methodology.len(),
    );
    for (prop, value) in entries {
        out.push_str("    <meta property=\"");
        out.push_str(prop);
        out.push_str("\">");
        push_escaped_xml_five(&mut out, value);
        out.push_str("</meta>\n");
    }
    out
}

const OOXML_CUSTOM_PROPS_FMTID: &str = "{D5CDD505-2E9C-101B-9397-08002B2CF9AE}";

/// R84 批二（1749 号）：DOCX OOXML 自定义属性部件 `docProps/custom.xml`（与 TS 逐字节同文）。
pub fn format_ai_disclosure_docx_custom_xml(meta: &AiDisclosureMetadata) -> String {
    use std::fmt::Write as _;

    let ratio = format_ratio_scalar(meta.estimated_ai_ratio);
    let word_ratio = format_ratio_scalar(meta.estimated_ai_word_ratio);
    let count = meta.chapter_count.to_string();
    let entries = [
        ("inkos:aiDisclosureLabel", meta.label.as_str()),
        ("inkos:aiContentProducer", meta.content_producer.as_str()),
        ("inkos:aiProduceId", meta.produce_id.as_str()),
        ("inkos:aiEstimatedRatio", ratio.as_str()),
        ("inkos:aiEstimatedWordRatio", word_ratio.as_str()),
        ("inkos:aiChapterCount", count.as_str()),
        ("inkos:aiMethodology", meta.methodology.as_str()),
    ];
    let mut out = String::with_capacity(
        1024 + meta.content_producer.len() + meta.produce_id.len() + meta.methodology.len(),
    );
    out.push_str("<?xml version=\"1.0\" encoding=\"UTF-8\" standalone=\"yes\"?><Properties xmlns=\"http://schemas.openxmlformats.org/officeDocument/2006/custom-properties\" xmlns:vt=\"http://schemas.openxmlformats.org/officeDocument/2006/docPropsVTypes\">");
    for (idx, (name, value)) in entries.iter().enumerate() {
        let _ = write!(
            out,
            "<property fmtid=\"{OOXML_CUSTOM_PROPS_FMTID}\" pid=\"{}\" name=\"{name}\"><vt:lpwstr>",
            idx + 2,
        );
        push_escaped_xml_five(&mut out, value);
        out.push_str("</vt:lpwstr></property>");
    }
    out.push_str("</Properties>");
    out
}

/// R84 批二（1749 号）：TXT 伴随清单 & md-zip 独立清单 JSON（固定键序 + 2 空格缩进 + 尾换行，
/// 与 TS `JSON.stringify(meta, null, 2) + "\n"` 逐字节同文）。
pub fn format_ai_disclosure_companion_json(meta: &AiDisclosureMetadata) -> String {
    format!(
        "{{\n  \"label\": {},\n  \"contentProducer\": {},\n  \"produceId\": {},\n  \"estimatedAiRatio\": {},\n  \"estimatedAiWordRatio\": {},\n  \"chapterCount\": {},\n  \"methodology\": {}\n}}\n",
        serde_json::to_string(meta.label.as_str()).unwrap_or_else(|_| "\"\"".to_string()),
        serde_json::to_string(&meta.content_producer).unwrap_or_else(|_| "\"\"".to_string()),
        serde_json::to_string(&meta.produce_id).unwrap_or_else(|_| "\"\"".to_string()),
        format_ratio_scalar(meta.estimated_ai_ratio),
        format_ratio_scalar(meta.estimated_ai_word_ratio),
        meta.chapter_count,
        serde_json::to_string(&meta.methodology).unwrap_or_else(|_| "\"\"".to_string()),
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::Value;

    const GOLDEN: &str =
        include_str!("../../../packages/core/src/__tests__/golden/ai-provenance-vectors.json");

    fn parse_source(raw: &str) -> ChapterVersionSource {
        match raw {
            "manual" => ChapterVersionSource::Manual,
            "agent" => ChapterVersionSource::Agent,
            "revision" => ChapterVersionSource::Revision,
            "regeneration" => ChapterVersionSource::Regeneration,
            "restore" => ChapterVersionSource::Restore,
            "structure" => ChapterVersionSource::Structure,
            other => panic!("unknown ChapterVersionSource in golden: {other}"),
        }
    }

    #[test]
    fn golden_locks_ai_provenance_and_disclosure_metadata() {
        let golden: Value = serde_json::from_str(GOLDEN).expect("valid golden json");
        let vectors = golden["vectors"].as_array().expect("vectors array");
        assert!(vectors.len() >= 6, "向量地板不得缩水");

        for vector in vectors {
            let name = vector["name"].as_str().expect("name");
            let book_title = vector["bookTitle"].as_str().expect("bookTitle");
            let raw_chapters = vector["chapters"].as_array().expect("chapters");

            let owned: Vec<(u32, String, usize, Vec<ChapterVersionSource>)> = raw_chapters
                .iter()
                .map(|c| {
                    let sources = c["sources"]
                        .as_array()
                        .expect("sources")
                        .iter()
                        .map(|s| parse_source(s.as_str().expect("source str")))
                        .collect();
                    (
                        c["number"].as_u64().expect("number") as u32,
                        c["title"].as_str().expect("title").to_string(),
                        c["wordCount"].as_u64().expect("wordCount") as usize,
                        sources,
                    )
                })
                .collect();
            let inputs: Vec<ChapterProvenanceInput<'_>> = owned
                .iter()
                .map(
                    |(number, title, word_count, sources)| ChapterProvenanceInput {
                        number: *number,
                        title: title.as_str(),
                        word_count: *word_count,
                        sources: sources.as_slice(),
                    },
                )
                .collect();

            let report = build_ai_provenance_report(book_title, &inputs);
            let actual_report = serde_json::to_value(&report).expect("serialize report");
            assert_eq!(
                actual_report, vector["expectedReport"],
                "report 漂移: {name}"
            );

            let meta = build_ai_disclosure_metadata(
                &report,
                vector["disclosureInput"]["contentProducer"]
                    .as_str()
                    .expect("contentProducer"),
                vector["disclosureInput"]["produceId"]
                    .as_str()
                    .expect("produceId"),
            );
            let actual_meta = serde_json::to_value(&meta).expect("serialize meta");
            assert_eq!(
                actual_meta, vector["expectedMetadata"],
                "metadata 漂移: {name}"
            );
        }

        let export_vectors = golden["exportSerializationVectors"]
            .as_array()
            .expect("exportSerializationVectors");
        assert!(export_vectors.len() >= 2, "导出序列化向量地板不得缩水");
        for vector in export_vectors {
            let name = vector["name"].as_str().expect("name");
            let meta: AiDisclosureMetadata =
                serde_json::from_value(vector["metadata"].clone()).expect("metadata");
            let md = format_ai_disclosure_markdown_frontmatter(&meta);
            assert_eq!(
                md,
                vector["markdownFrontmatter"].as_str().unwrap(),
                "md frontmatter 漂移: {name}"
            );
            assert_eq!(
                parse_ai_disclosure_markdown_frontmatter(&format!("{md}# 标题\n\n正文")),
                Some(meta.clone()),
                "md roundtrip 漂移: {name}"
            );
            assert_eq!(
                format_ai_disclosure_epub_meta_xml(&meta),
                vector["epubMetaXml"].as_str().unwrap(),
                "epub meta 漂移: {name}"
            );
            assert_eq!(
                format_ai_disclosure_docx_custom_xml(&meta),
                vector["docxCustomXml"].as_str().unwrap(),
                "docx custom xml 漂移: {name}"
            );
            assert_eq!(
                format_ai_disclosure_companion_json(&meta),
                vector["companionJson"].as_str().unwrap(),
                "companion json 漂移: {name}"
            );
        }
        assert!(parse_ai_disclosure_markdown_frontmatter("# 无头部正文").is_none());
    }
}
