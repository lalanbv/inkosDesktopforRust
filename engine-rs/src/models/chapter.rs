//! 章节模型。
//!
//! 移植自 `packages/core/src/models/chapter.ts`（42 行）。依赖已移植的 [`LengthTelemetry`]。

use super::length_governance::{LengthCountingMode, LengthTelemetry};
use super::observation::Observation;
use serde::{Deserialize, Serialize};
#[cfg(feature = "export-bindings")]
use ts_rs::TS;

/// 章节状态机（14 态）。逐字对齐 TS `ChapterStatusSchema` 运行时行为。
/// 注：与 `models::placeholders::ChapterStatus`（PoC 占位 6 态）不同——本类型是真实业务态。
/// `needs-revision` 为 TS reviseDraft 对下游章的运行时强转写入（union 未声明，47 号补齐）。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "export-bindings", derive(TS))]
#[cfg_attr(
    feature = "export-bindings",
    ts(
        export,
        type = "\"card-generated\" | \"drafting\" | \"drafted\" | \"auditing\" | \"audit-passed\" | \"audit-failed\" | \"state-degraded\" | \"revising\" | \"ready-for-review\" | \"approved\" | \"rejected\" | \"published\" | \"imported\" | \"needs-revision\""
    )
)]
pub enum ChapterStatus {
    #[serde(rename = "card-generated")]
    CardGenerated,
    #[serde(rename = "drafting")]
    Drafting,
    #[serde(rename = "drafted")]
    Drafted,
    #[serde(rename = "auditing")]
    Auditing,
    #[serde(rename = "audit-passed")]
    AuditPassed,
    #[serde(rename = "audit-failed")]
    AuditFailed,
    #[serde(rename = "state-degraded")]
    StateDegraded,
    #[serde(rename = "revising")]
    Revising,
    #[serde(rename = "ready-for-review")]
    ReadyForReview,
    #[serde(rename = "approved")]
    Approved,
    #[serde(rename = "rejected")]
    Rejected,
    #[serde(rename = "published")]
    Published,
    #[serde(rename = "imported")]
    Imported,
    #[serde(rename = "needs-revision")]
    NeedsRevision,
}

/// token 用量（移植自 TS ChapterMeta 的 tokenUsage 子对象）。
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "export-bindings", derive(TS))]
#[cfg_attr(feature = "export-bindings", ts(export))]
#[serde(rename_all = "camelCase")]
pub struct TokenUsage {
    #[serde(default)]
    pub prompt_tokens: u32,
    #[serde(default)]
    pub completion_tokens: u32,
    #[serde(default)]
    pub total_tokens: u32,
}

/// TS `ChapterMetaSchema.provenance`：生成来源（persist=generated、导入=imported、
/// 人工编辑=edited——`chapter-persistence.ts:38`、`runner.ts:2122/1457` 的字面）。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "export-bindings", derive(TS))]
#[cfg_attr(
    feature = "export-bindings",
    ts(export, type = "\"generated\" | \"imported\" | \"edited\"")
)]
pub enum ChapterProvenance {
    #[serde(rename = "generated")]
    Generated,
    #[serde(rename = "imported")]
    Imported,
    #[serde(rename = "edited")]
    Edited,
}

/// `pendingStateProjection.status` 的字面单值（TS `z.literal("degraded")`）。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "export-bindings", derive(TS))]
#[cfg_attr(feature = "export-bindings", ts(export, type = "\"degraded\""))]
#[cfg_attr(feature = "schema-export", derive(schemars::JsonSchema))]
pub enum StateProjectionDegraded {
    #[serde(rename = "degraded")]
    Degraded,
}

/// `pendingStateProjection.missingStages` 的字面单值
/// （TS `z.array(z.literal("state-projection")).length(1)`——长度约束 zod 侧
/// 校验，serde 面只钉键型）。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "export-bindings", derive(TS))]
#[cfg_attr(feature = "export-bindings", ts(export, type = "\"state-projection\""))]
#[cfg_attr(feature = "schema-export", derive(schemars::JsonSchema))]
pub enum StateProjectionStage {
    #[serde(rename = "state-projection")]
    StateProjection,
}

/// 上游 2.0 状态投影降级标记（TS `ChapterMetaSchema.pendingStateProjection`
/// strict 对象的精确互逆镜像；`deny_unknown_fields` 对齐 zod `.strict()`——
/// 881 号纪律）。缺省不落键 = 健康态零漂移。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "export-bindings", derive(TS))]
#[cfg_attr(feature = "export-bindings", ts(export))]
#[cfg_attr(feature = "schema-export", derive(schemars::JsonSchema))]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct PendingStateProjection {
    pub status: StateProjectionDegraded,
    pub last_applied_chapter: u32,
    pub missing_stages: Vec<StateProjectionStage>,
    pub code: String,
}

/// 章索引 `lengthSpec` 键的形状 = TS `LengthSpecSchema`（target+countingMode+
/// 可选显式边界，strict）。**与 Rust 工作型 `length_governance::LengthSpec`
/// （soft/hard 区间）形状不同**——TS schema 是上游 min/max 形态，本类型只做
/// 索引键镜像（回写保真），不进提示装配。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "export-bindings", derive(TS))]
#[cfg_attr(feature = "export-bindings", ts(export))]
#[cfg_attr(feature = "schema-export", derive(schemars::JsonSchema))]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct ChapterLengthSpec {
    pub target: u32,
    pub counting_mode: LengthCountingMode,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub min_chapter_length: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub max_chapter_length: Option<u32>,
}

/// TS schema 的 `status` 是 optional（`persistChapterArtifacts` 的行不带
/// status）。Rust 侧缺省取索引重建行的同一默认（`chapter_meta_from_file`
/// 的 `ReadyForReview`）——解析成功与走重建给同一个状态位，且保住行上其余
/// 键（重建行会丢 R115 四键与审计元数据）。
fn default_chapter_status() -> ChapterStatus {
    ChapterStatus::ReadyForReview
}

/// 章节元数据。逐字对齐 TS `ChapterMetaSchema`（default 字段用 #[serde(default)]）。
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[cfg_attr(feature = "export-bindings", derive(TS))]
#[cfg_attr(feature = "export-bindings", ts(export))]
#[serde(rename_all = "camelCase")]
pub struct ChapterMeta {
    pub number: u32,
    pub title: String,
    #[serde(default = "default_chapter_status")]
    pub status: ChapterStatus,
    #[serde(default)]
    pub word_count: u32,
    pub created_at: String,
    pub updated_at: String,
    #[serde(default)]
    pub audit_issues: Vec<String>,
    #[serde(default)]
    pub length_warnings: Vec<String>,
    /// R49/1644 号：卷归属（book.json.writing.volumes 的卷 id；键缺省=
    /// 未分组归「正文」默认卷）。组织面键，不进装配注入。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub volume_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub review_note: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub detection_score: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub detection_provider: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub detected_at: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub length_telemetry: Option<LengthTelemetry>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub token_usage: Option<TokenUsage>,
    // ── R115 四键：Node 腿写、Rust 腿读后回写须逐字保留（792 号「读宽容、
    // 写保留」的写侧兑现）。空/None 不落键，与 TS 保守写口径、重建行不发一致。
    /// 审改流观测（修订落盘段 `upstream-revision`、人工保存 `manual-edit-review`）。
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub observations: Vec<Observation>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub provenance: Option<ChapterProvenance>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pending_state_projection: Option<PendingStateProjection>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub length_spec: Option<ChapterLengthSpec>,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn status_roundtrips() {
        for s in [
            ChapterStatus::Drafting,
            ChapterStatus::AuditPassed,
            ChapterStatus::ReadyForReview,
            ChapterStatus::Imported,
        ] {
            let j = serde_json::to_string(&s).unwrap();
            let back: ChapterStatus = serde_json::from_str(&j).unwrap();
            assert_eq!(s, back);
        }
        assert_eq!(
            serde_json::to_string(&ChapterStatus::CardGenerated).unwrap(),
            "\"card-generated\""
        );
    }

    #[test]
    fn meta_serializes_camel_case_with_defaults() {
        let m = ChapterMeta {
            number: 1,
            title: "觉醒".into(),
            status: ChapterStatus::Drafted,
            word_count: 0,
            created_at: "2026-01-01T00:00:00Z".into(),
            updated_at: "2026-01-01T00:00:00Z".into(),
            audit_issues: vec![],
            volume_id: None,
            length_warnings: vec![],
            review_note: None,
            detection_score: None,
            detection_provider: None,
            detected_at: None,
            length_telemetry: None,
            token_usage: None,
            observations: Vec::new(),
            provenance: None,
            pending_state_projection: None,
            length_spec: None,
        };
        let v = serde_json::to_value(&m).unwrap();
        assert_eq!(v["number"], 1);
        assert_eq!(v["wordCount"], 0);
        assert_eq!(v["status"], "drafted");
        assert!(v.get("reviewNote").is_none()); // skip_serializing_if
                                                // R115 四键：空/None 不落键（重建行不发、TS 保守写口径同形）。
        assert!(v.get("observations").is_none());
        assert!(v.get("provenance").is_none());
        assert!(v.get("pendingStateProjection").is_none());
        assert!(v.get("lengthSpec").is_none());
    }

    #[test]
    fn meta_with_full_fields() {
        let m = ChapterMeta {
            number: 2,
            title: "x".into(),
            status: ChapterStatus::Approved,
            word_count: 3000,
            created_at: "t".into(),
            updated_at: "t".into(),
            audit_issues: vec!["a".into()],
            volume_id: None,
            length_warnings: vec![],
            review_note: Some("note".into()),
            detection_score: Some(0.5),
            detection_provider: Some("p".into()),
            detected_at: Some("t2".into()),
            length_telemetry: None,
            token_usage: Some(TokenUsage {
                prompt_tokens: 100,
                completion_tokens: 50,
                total_tokens: 150,
            }),
            observations: vec![Observation {
                code: "manual-edit-review".into(),
                summary: "人工改动待重审".into(),
                review_question: None,
                evidence: vec![],
                category: None,
                assessment: None,
                scope: None,
                target_hash: None,
                target: None,
                source_refs: None,
            }],
            provenance: Some(ChapterProvenance::Edited),
            pending_state_projection: Some(PendingStateProjection {
                status: StateProjectionDegraded::Degraded,
                last_applied_chapter: 3,
                missing_stages: vec![StateProjectionStage::StateProjection],
                code: "STATE_PROJECTION_SOURCE_CHANGED".into(),
            }),
            length_spec: Some(ChapterLengthSpec {
                target: 3000,
                counting_mode: LengthCountingMode::ZhChars,
                min_chapter_length: Some(1200),
                max_chapter_length: Some(6000),
            }),
        };
        let v = serde_json::to_value(&m).unwrap();
        assert_eq!(v["tokenUsage"]["totalTokens"], 150);
        assert_eq!(v["detectionScore"], 0.5);
        assert_eq!(v["provenance"], "edited");
        assert_eq!(v["observations"][0]["code"], "manual-edit-review");
        assert_eq!(
            v["pendingStateProjection"]["missingStages"][0],
            "state-projection"
        );
        assert_eq!(v["lengthSpec"]["countingMode"], "zh_chars");
    }

    /// R115：Node 腿写的行（四键在场、无 status）→ Rust 解析 → 再序列化，
    /// 四键逐字保留；status 缺省取重建行的同一默认。
    #[test]
    fn node_written_row_roundtrips_with_r115_keys() {
        let raw = r#"{"number":1,"title":"风起","wordCount":18,"createdAt":"2026-08-17T00:00:00.000Z","updatedAt":"2026-08-17T00:00:00.000Z","observations":[{"code":"upstream-revision","summary":"第 2 章已修订，本章待重审。","evidence":[]}],"provenance":"edited","pendingStateProjection":{"status":"degraded","lastAppliedChapter":3,"missingStages":["state-projection"],"code":"STATE_PROJECTION_SOURCE_CHANGED"},"lengthSpec":{"target":3000,"countingMode":"zh_chars","minChapterLength":1200,"maxChapterLength":6000}}"#;
        let parsed: ChapterMeta = serde_json::from_str(raw).unwrap();
        assert_eq!(parsed.status, ChapterStatus::ReadyForReview);
        assert_eq!(parsed.provenance, Some(ChapterProvenance::Edited));
        assert_eq!(parsed.observations.len(), 1);
        assert_eq!(
            parsed.pending_state_projection.as_ref().unwrap().code,
            "STATE_PROJECTION_SOURCE_CHANGED"
        );
        assert_eq!(parsed.length_spec.as_ref().unwrap().target, 3000);
        let back: ChapterMeta =
            serde_json::from_str(&serde_json::to_string(&parsed).unwrap()).unwrap();
        assert_eq!(parsed, back);
        let v = serde_json::to_value(&parsed).unwrap();
        assert_eq!(v["observations"][0]["code"], "upstream-revision");
        assert_eq!(v["provenance"], "edited");
        assert_eq!(
            v["pendingStateProjection"]["missingStages"][0],
            "state-projection"
        );
        assert_eq!(v["lengthSpec"]["minChapterLength"], 1200);
        // strict 对齐：未知键拒绝（与 TS `.strict()` 精确互逆的键面，读面按
        // serde 默认忽略——TS strict 拒收走 ZodError→重建，两侧策略差异见
        // 变更记录）。
        let mutated: Result<ChapterMeta, _> = serde_json::from_str(
            &raw.replace("\"title\":\"风起\"", "\"title\":\"风起\",\"ghostKey\":1"),
        );
        assert!(mutated.is_ok());
    }
}
