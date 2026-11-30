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
    }
}
