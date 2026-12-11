//! R68：JSON Schema 单源导出（feature = `schema-export`）。
//!
//! serde 结构 → schemars（draft 2020-12）+ **probe 序列化面**（minimal/maximal
//! 两实例），推导三列矩阵（always/conditional/never——与 1704 手工表同形）落盘
//! 到 `packages/core/src/__tests__/golden/schema-parity/<Type>.json`，供 TS 腿
//! `schema-parity.test.ts` 与 zod→JSON Schema（zod-to-json-schema）机械对拍。
//!
//! 三列推导机理（probe 而非纯 schemars——schemars 不知道 skip_serializing_if）：
//! - minimal：全部 Option=None、标量取零值 → 序列化在场的键 = always（含
//!   Option-无-skip 的 null 恒产出，如 CurrentStateFact.validUntilChapter）；
//! - maximal：全部 Option=Some(填充) → 在场键 − minimal 在场键 = conditional
//!   （Option+skip_serializing_if）；
//! - 两头都不在场（schema properties 有、两实例都无）= never 候选
//!   （skip_serializing，如 HookRecord.statusRaw）。
//! **自强制登记**：struct 新增字段而不更新本文件 probe 构造 → 它落到 never 候选
//! → 字段并非真 skip → TS 侧交叉规则红 → 先登记再落库。
//!
//! 运行形态：
//! - `cargo test -p inkos-engine --lib schema_export`（默认无 feature 不编译本模块）
//! - `cargo test --features schema-export --lib schema_export`：新生成面与已入库
//!   golden 逐字节比对（新鲜度门；`INKOS_SCHEMA_EXPORT_WRITE=1` 环境变量 =
//!   重导出写盘，登记新字段/新对时用）。
//! - `pnpm verify:engine-bindings` 扩展腿一并跑（R68 起）。

use serde::Serialize;
use serde_json::Value;

/// 单类型导出信封（落盘形态，TS 腿同读）。
#[derive(Debug)]
pub struct SchemaParityEntry {
    /// 配对名（与 TS zod schema 的登记名一致；手工配对表在此唯一登记点）。
    pub name: &'static str,
    /// Rust 类型全路径（溯源用）。
    pub rust_type: &'static str,
    pub json_schema: Value,
    pub probe_minimal_keys: Vec<String>,
    pub probe_maximal_keys: Vec<String>,
    pub columns: Columns,
}

/// rust 三列（与 1704 手工表 `rust` 列同形，键名升序码点序）。
#[derive(Debug, serde::Serialize, serde::Deserialize, PartialEq)]
pub struct Columns {
    pub always: Vec<String>,
    pub conditional: Vec<String>,
    pub never: Vec<String>,
}

/// 未确知键策略列（`additionalProperties:false` ↔ `deny_unknown_fields`）。
#[derive(Debug, serde::Serialize, serde::Deserialize, PartialEq)]
pub struct UnknownKeys {
    /// "deny"（additionalProperties:false，等价 serde deny_unknown_fields）
    /// 或 "ignore"（serde 默认）。
    pub policy: &'static str,
}

fn serialized_keys<T: Serialize>(probe: &T) -> Vec<String> {
    let value = serde_json::to_value(probe).expect("probe 序列化不应失败");
    let mut keys: Vec<String> = value
        .as_object()
        .expect("probe 顶层应为 object")
        .keys()
        .cloned()
        .collect();
    keys.sort();
    keys
}

fn schema_property_keys(schema: &Value) -> Vec<String> {
    let mut keys: Vec<String> = schema["properties"]
        .as_object()
        .expect("schema 顶层应为 object（配对对象型）")
        .keys()
        .cloned()
        .collect();
    keys.sort();
    keys
}

/// schema 面是否容 null（type 数组含 "null" 或 anyOf 含 {"type":"null"}；
/// `$ref`/纯类型按不容处理——本仓 always-null 键只有 CurrentStateFact 一直接 anyOf）。
pub fn schema_allows_null(schema: &Value) -> bool {
    match schema {
        Value::Array(arms) => arms.iter().any(schema_allows_null),
        Value::Object(map) => {
            if map.get("type").and_then(Value::as_str) == Some("null") {
                return true;
            }
            if let Some(Value::Array(types)) = map.get("type") {
                if types.iter().any(|t| t.as_str() == Some("null")) {
                    return true;
                }
            }
            if let Some(arms) = map.get("anyOf") {
                if schema_allows_null(arms) {
                    return true;
                }
            }
            false
        }
        _ => false,
    }
}

/// 每键 null 容许面（TS 侧对照 zod `.nullable()`）。
pub fn nullable_keys(schema: &Value) -> Vec<String> {
    schema_property_keys(schema)
        .into_iter()
        .filter(|k| schema_allows_null(&schema["properties"][k]))
        .collect()
}

fn derive_columns(schema: &Value, minimal_keys: &[String], maximal_keys: &[String]) -> Columns {
    let props = schema_property_keys(schema);
    let mut always: Vec<String> = minimal_keys.to_vec();
    let mut conditional: Vec<String> = maximal_keys
        .iter()
        .filter(|k| !minimal_keys.contains(k))
        .cloned()
        .collect();
    let mut never: Vec<String> = props
        .iter()
        .filter(|k| !minimal_keys.contains(k) && !maximal_keys.contains(k))
        .cloned()
        .collect();
    always.sort();
    conditional.sort();
    never.sort();
    Columns {
        always,
        conditional,
        never,
    }
}

fn unknown_keys_policy(schema: &Value) -> UnknownKeys {
    let policy = if schema.get("additionalProperties") == Some(&Value::Bool(false)) {
        "deny"
    } else {
        "ignore"
    };
    UnknownKeys { policy }
}

/// golden 落盘目录（跨 crate 相对路径——TS golden 是唯一事实源）。
pub fn golden_dir() -> std::path::PathBuf {
    std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("../packages/core/src/__tests__/golden/schema-parity")
}

/// 信封落盘形态（TS 腿同读同构）。
pub fn envelope_to_value(entry: &SchemaParityEntry) -> Value {
    serde_json::json!({
        "name": entry.name,
        "rustType": entry.rust_type,
        "unknownKeys": entry.columns_unknown_keys().policy,
        "jsonSchema": entry.json_schema,
        "probeMinimalKeys": entry.probe_minimal_keys,
        "probeMaximalKeys": entry.probe_maximal_keys,
        "columns": entry.columns,
        "nullableKeys": entry.nullable_keys(),
    })
}

impl SchemaParityEntry {
    fn columns_unknown_keys(&self) -> UnknownKeys {
        unknown_keys_policy(&self.json_schema)
    }

    fn nullable_keys(&self) -> Vec<String> {
        nullable_keys(&self.json_schema)
    }
}

fn entry<T: Serialize + schemars::JsonSchema>(
    name: &'static str,
    rust_type: &'static str,
    minimal: &T,
    maximal: &T,
) -> SchemaParityEntry {
    let schema = serde_json::to_value(schemars::schema_for!(T)).expect("schema 序列化不应失败");
    let minimal_keys = serialized_keys(minimal);
    let maximal_keys = serialized_keys(maximal);
    let columns = derive_columns(&schema, &minimal_keys, &maximal_keys);
    SchemaParityEntry {
        name,
        rust_type,
        json_schema: schema,
        probe_minimal_keys: minimal_keys,
        probe_maximal_keys: maximal_keys,
        columns,
    }
}

// —— probe 构造（首批评对：1704 手工表七 schema 的 Rust 类型面）——————

use crate::models::runtime_state::{
    ChapterSummariesState, ChapterSummaryRow, CurrentStateFact, CurrentStateState, HookKind,
    HookPayoffTiming, HookRecord, HookStatus, HooksState, StateManifest,
};

// R115/1794 号：章索引键面三对（见 registry 内注释）。
use crate::models::chapter::{
    ChapterLengthSpec, PendingStateProjection, StateProjectionDegraded, StateProjectionStage,
};
use crate::models::length_governance::LengthCountingMode;
use crate::models::observation::{
    Observation, ObservationAssessment, ObservationCategory, ObservationSourceRef,
    ObservationTarget,
};

fn probe_observation() -> (Observation, Observation) {
    let minimal = Observation {
        code: String::new(),
        summary: String::new(),
        review_question: None,
        evidence: Vec::new(),
        category: None,
        assessment: None,
        scope: None,
        target_hash: None,
        target: None,
        source_refs: None,
    };
    let maximal = Observation {
        code: "code".into(),
        summary: "summary".into(),
        review_question: Some("question".into()),
        evidence: vec!["evidence".into()],
        category: Some(ObservationCategory::Execution),
        assessment: Some(ObservationAssessment::Issue),
        scope: Some("scope".into()),
        target_hash: Some("hash".into()),
        target: Some(ObservationTarget {
            work_id: "work".into(),
            artifact_id: "artifact".into(),
            revision_id: "revision".into(),
        }),
        source_refs: Some(vec![ObservationSourceRef {
            source_id: "source".into(),
            quote: "quote".into(),
        }]),
    };
    (minimal, maximal)
}

fn probe_pending_state_projection() -> (PendingStateProjection, PendingStateProjection) {
    let minimal = PendingStateProjection {
        status: StateProjectionDegraded::Degraded,
        last_applied_chapter: 0,
        missing_stages: Vec::new(),
        code: String::new(),
    };
    let maximal = PendingStateProjection {
        last_applied_chapter: 3,
        missing_stages: vec![StateProjectionStage::StateProjection],
        code: "STATE_PROJECTION_SOURCE_CHANGED".into(),
        ..minimal.clone()
    };
    (minimal, maximal)
}

fn probe_chapter_length_spec() -> (ChapterLengthSpec, ChapterLengthSpec) {
    let minimal = ChapterLengthSpec {
        target: 0,
        counting_mode: LengthCountingMode::ZhChars,
        min_chapter_length: None,
        max_chapter_length: None,
    };
    let maximal = ChapterLengthSpec {
        target: 3000,
        counting_mode: LengthCountingMode::EnWords,
        min_chapter_length: Some(1200),
        max_chapter_length: Some(6000),
    };
    (minimal, maximal)
}

fn probe_state_manifest() -> (StateManifest, StateManifest) {
    let minimal = StateManifest {
        schema_version: 2,
        language: String::new(),
        last_applied_chapter: 0,
        projection_version: 1,
        migration_warnings: Vec::new(),
    };
    let maximal = StateManifest {
        migration_warnings: vec![String::new()],
        ..minimal.clone()
    };
    (minimal, maximal)
}

fn probe_hook_record() -> (HookRecord, HookRecord) {
    // 注意：HookRecord 无 Default（手写 Deserialize 面）；minimal/maximal
    // 全字段手写——新字段漏配 → schema properties 多出且两头 probe 都不在场
    // → 落 never 候选 → TS 交叉规则红（自强制登记）。
    let base = |kind: Option<HookKind>,
                expected_payoff_chapter: Option<u32>,
                payoff: Option<HookPayoffTiming>,
                depends_on: Option<Vec<String>>,
                pays_off_in_arc: Option<String>,
                core_hook: Option<bool>,
                half_life: Option<u32>,
                advanced: Option<u32>,
                promoted: Option<bool>,
                source_fingerprint: Option<String>| HookRecord {
        hook_id: String::new(),
        start_chapter: 0,
        hook_type: String::new(),
        status: HookStatus::Open,
        kind,
        status_raw: String::new(),
        last_advanced_chapter: 0,
        expected_payoff: String::new(),
        expected_payoff_chapter,
        payoff_timing: payoff,
        notes: String::new(),
        depends_on,
        pays_off_in_arc,
        core_hook,
        half_life_chapters: half_life,
        advanced_count: advanced,
        promoted,
        // 1807 批二：probe maximal 须携带新 optional 键（schema 键面守卫）。
        source_fingerprint: source_fingerprint,
    };
    let minimal = base(None, None, None, None, None, None, None, None, None, None);
    let maximal = base(
        Some(HookKind::Promise),
        Some(12),
        Some(HookPayoffTiming::Immediate),
        Some(vec![String::new()]),
        Some(String::new()),
        Some(true),
        Some(0),
        Some(0),
        Some(true),
        Some("0123456789abcdef".into()),
    );
    (minimal, maximal)
}

fn probe_hooks_state() -> (HooksState, HooksState) {
    let minimal = HooksState::default();
    let maximal = HooksState::default();
    (minimal, maximal)
}

fn probe_chapter_summary_row() -> (ChapterSummaryRow, ChapterSummaryRow) {
    let minimal = ChapterSummaryRow::default();
    let maximal = ChapterSummaryRow {
        conflict_level: Some(1),
        reveal_level: Some(1),
        source_fingerprint: Some("0123456789abcdef".into()),
        ..ChapterSummaryRow::default()
    };
    (minimal, maximal)
}

fn probe_chapter_summaries_state() -> (ChapterSummariesState, ChapterSummariesState) {
    let minimal = ChapterSummariesState::default();
    let maximal = ChapterSummariesState::default();
    (minimal, maximal)
}

fn probe_current_state_fact() -> (CurrentStateFact, CurrentStateFact) {
    let base = |until: Option<u32>,
                source_fingerprint: Option<String>,
                declared_by: Option<String>| CurrentStateFact {
        subject: String::new(),
        predicate: String::new(),
        object: String::new(),
        valid_from_chapter: 0,
        valid_until_chapter: until,
        source_chapter: 0,
        source_fingerprint,
        declared_by,
    };
    (
        base(None, None, None),
        base(
            Some(0),
            Some("0123456789abcdef".into()),
            Some("author".into()),
        ),
    )
}

fn probe_current_state_state() -> (CurrentStateState, CurrentStateState) {
    let minimal = CurrentStateState::default();
    let maximal = CurrentStateState::default();
    (minimal, maximal)
}

// —— R68 批二（1710）：bookRules/bookConfig/projectConfig/llmConfig 四对 ——

use crate::models::book::{BookConfig, BookWritingConfig};
use crate::models::book_rules::BookRules;
use crate::models::project::{
    DaemonConfig, DetectionConfig, FoundationConfig, LLMConfig, LLMCoverConfig, LLMServiceEntry,
    ProjectConfig, WritingConfig,
};
use crate::models::quality_governance::GovernanceConfig;
use crate::utils::best_of_n::BestOfNConfig;

fn probe_book_rules() -> (BookRules, BookRules) {
    let minimal = BookRules::default();
    let maximal = BookRules {
        protagonist: Some(Default::default()),
        genre_lock: Some(Default::default()),
        narrative_person: Some(crate::models::book_rules::NarrativePerson::First),
        numerical_system_overrides: Some(Default::default()),
        era_constraints: Some(Default::default()),
        // skip_on_empty 键（Vec 非空才产出）：maximal 必须非空，否则落 never
        // 候选（probe 漏配即错位——自强制登记机制对 probe 自身的咬合实证）。
        sensitive_words: vec![String::new()],
        fanfic_mode: Some(crate::models::book::FanficMode::Canon),
        ..BookRules::default()
    };
    (minimal, maximal)
}

fn probe_book_writing_config() -> BookWritingConfig {
    BookWritingConfig {
        review_mode: None,
        revision_gate: None,
        auto_timeline_beats: None,
        scene_beats: None,
        volumes: None,
        context_depth: None,
    }
}

fn probe_book_config() -> (BookConfig, BookConfig) {
    // 全部 Option 逐键参数化（漏填即落 never 候选——probe 自强制咬合）。
    let base = |target_words: Option<u32>,
                deadline: Option<String>,
                language: Option<String>,
                min_chapter_length: Option<u32>,
                max_chapter_length: Option<u32>,
                parent_book_id: Option<String>,
                series_id: Option<String>,
                fanfic_mode: Option<crate::models::book::FanficMode>,
                series: Option<crate::models::book::BookSeries>,
                writing: Option<BookWritingConfig>,
                governance: Option<GovernanceConfig>| BookConfig {
        id: String::new(),
        title: String::new(),
        platform: crate::models::book::Platform::Other,
        genre: String::new(),
        status: crate::models::book::BookStatus::Incubating,
        target_chapters: 0,
        chapter_word_count: 0,
        target_words,
        deadline,
        language,
        min_chapter_length,
        max_chapter_length,
        created_at: String::new(),
        updated_at: String::new(),
        parent_book_id,
        series_id,
        fanfic_mode,
        series,
        writing,
        governance,
    };
    let minimal = base(
        None, None, None, None, None, None, None, None, None, None, None,
    );
    let maximal = base(
        Some(0),
        Some(String::new()),
        Some(String::new()),
        Some(0),
        Some(0),
        Some(String::new()),
        Some(String::new()),
        Some(crate::models::book::FanficMode::Canon),
        Some(crate::models::book::BookSeries {
            name: String::new(),
            order: 0,
        }),
        Some(probe_book_writing_config()),
        Some(GovernanceConfig {
            policy: None,
            best_of_n: Some(BestOfNConfig::default()),
            ..Default::default()
        }),
    );
    (minimal, maximal)
}

fn probe_llm_service_entry() -> LLMServiceEntry {
    LLMServiceEntry {
        service: String::new(),
        name: None,
        base_url: None,
        temperature: None,
        api_format: None,
        stream: None,
        max_in_flight: None,
    }
}

fn probe_llm_cover_config() -> LLMCoverConfig {
    LLMCoverConfig {
        service: crate::models::project::CoverService::Openai,
        model: String::new(),
        base_url: None,
    }
}

fn probe_llm_config() -> (LLMConfig, LLMConfig) {
    let base = |proxy_url: Option<String>,
                extra: Option<std::collections::HashMap<String, serde_json::Value>>,
                headers: Option<std::collections::HashMap<String, String>>,
                services: Option<Vec<LLMServiceEntry>>,
                default_model: Option<String>,
                cover: Option<LLMCoverConfig>| LLMConfig {
        provider: crate::models::project::LlmProvider::Custom,
        service: String::new(),
        config_source: crate::models::project::LlmConfigSource::Env,
        base_url: String::new(),
        api_key: String::new(),
        model: String::new(),
        proxy_url,
        temperature: 0.0,
        thinking_budget: 0,
        extra,
        headers,
        api_format: crate::models::project::LlmApiFormat::Chat,
        stream: true,
        services,
        default_model,
        cover,
    };
    let minimal = base(None, None, None, None, None, None);
    let maximal = base(
        Some(String::new()),
        Some(std::collections::HashMap::new()),
        Some(std::collections::HashMap::new()),
        Some(vec![probe_llm_service_entry()]),
        Some(String::new()),
        Some(probe_llm_cover_config()),
    );
    (minimal, maximal)
}

fn probe_project_config() -> (ProjectConfig, ProjectConfig) {
    let base = |detection: Option<DetectionConfig>,
                trash: Option<crate::models::project::TrashConfig>,
                backup: Option<crate::models::project::BackupConfig>,
                model_overrides: Option<
        std::collections::HashMap<String, crate::models::project::ModelOverrideValue>,
    >|
     -> ProjectConfig {
        let (llm_min, _) = probe_llm_config();
        ProjectConfig {
            name: String::new(),
            version: String::new(),
            language: String::new(),
            llm: llm_min,
            notify: Vec::new(),
            detection,
            foundation: FoundationConfig { review_retries: 0 },
            writing: WritingConfig {
                review_retries: 0,
                review_mode: crate::models::book::ChapterReviewModeVal::Auto,
                revision_gate: crate::models::book::RevisionGateVal::Strict,
            },
            trash,
            backup,
            research_search: crate::models::project::ResearchSearchConfig {
                enabled: false,
                provider: crate::models::project::ResearchProvider::Tavily,
                base_url: None,
                api_key: Some(String::new()),
                api_key_env: Some(String::new()),
            },
            model_overrides,
            daemon: DaemonConfig {
                schedule: crate::models::project::DaemonSchedule {
                    radar_cron: String::new(),
                    write_cron: String::new(),
                },
                max_concurrent_books: 1,
                chapters_per_cycle: 1,
                retry_delay_ms: 0,
                cooldown_after_chapter_ms: 0,
                max_chapters_per_day: 1,
                quality_gates: crate::models::project::QualityGates {
                    max_audit_retries: 0,
                    pause_after_consecutive_failures: 0,
                    retry_temperature_step: 0.0,
                },
            },
        }
    };
    let minimal = base(None, None, None, None);
    let maximal = base(
        Some(DetectionConfig {
            provider: crate::models::project::DetectionProvider::Custom,
            api_url: String::new(),
            api_key_env: String::new(),
            threshold: 0.0,
            enabled: false,
            auto_rewrite: false,
            max_retries: 0,
            protected_names: Vec::new(),
        }),
        Some(crate::models::project::TrashConfig::default()),
        Some(crate::models::project::BackupConfig {
            directory: Some(String::new()),
            keep_per_book: Some(2),
            // R123 批二/1840 号：intervalHours 进 maximal probe（conditional 键位）。
            interval_hours: Some(24),
        }),
        Some(std::collections::HashMap::from([(
            String::new(),
            crate::models::project::ModelOverrideValue::Str(String::new()),
        )])),
    );
    (minimal, maximal)
}

fn probe_page_anchor() -> (
    crate::utils::page_context::PageAnchor,
    crate::utils::page_context::PageAnchor,
) {
    let sample = crate::utils::page_context::PageAnchor {
        from_line: 1,
        to_line: 1,
    };
    (sample, sample)
}

fn probe_page_progress_summary() -> (
    crate::utils::page_context::PageProgressSummary,
    crate::utils::page_context::PageProgressSummary,
) {
    let minimal = crate::utils::page_context::PageProgressSummary {
        total_chapters: 0,
        completed_facets: None,
    };
    let maximal = crate::utils::page_context::PageProgressSummary {
        total_chapters: 1,
        completed_facets: Some(crate::utils::page_context::CompletedFacets::from_slice(&[
            crate::utils::page_context::PageProgressFacet::Bible,
        ])),
    };
    (minimal, maximal)
}

fn probe_page_context() -> (
    crate::utils::page_context::PageContext,
    crate::utils::page_context::PageContext,
) {
    let minimal = crate::utils::page_context::PageContext {
        page_id: crate::utils::page_context::StudioPageId::Book,
        chapter_number: None,
        anchor: None,
        progress: None,
    };
    let (_, anchor_max) = probe_page_anchor();
    let (_, progress_max) = probe_page_progress_summary();
    let maximal = crate::utils::page_context::PageContext {
        page_id: crate::utils::page_context::StudioPageId::Chapter,
        chapter_number: Some(1),
        anchor: Some(anchor_max),
        progress: Some(progress_max),
    };
    (minimal, maximal)
}

/// 登记表（配对名 ↔ Rust 类型；**新增配对必须在此登记，未登记=TS 侧红**）。
/// 首批=1704 手工表七 schema（迁移一致性验收对象）；批二=bookRules/
/// bookConfig/projectConfig/llmConfig 四对（无手工表——交叉规则+快照守卫）。
pub fn registry() -> Vec<SchemaParityEntry> {
    let (m_min, m_max) = probe_state_manifest();
    let (h_min, h_max) = probe_hook_record();
    let (hs_min, hs_max) = probe_hooks_state();
    let (r_min, r_max) = probe_chapter_summary_row();
    let (rs_min, rs_max) = probe_chapter_summaries_state();
    let (f_min, f_max) = probe_current_state_fact();
    let (st_min, st_max) = probe_current_state_state();
    let (br_min, br_max) = probe_book_rules();
    let (bc_min, bc_max) = probe_book_config();
    let (pc_min, pc_max) = probe_project_config();
    let (llm_min, llm_max) = probe_llm_config();
    let (obs_min, obs_max) = probe_observation();
    let (psp_min, psp_max) = probe_pending_state_projection();
    let (cls_min, cls_max) = probe_chapter_length_spec();
    let (pa_min, pa_max) = probe_page_anchor();
    let (pps_min, pps_max) = probe_page_progress_summary();
    let (pctx_min, pctx_max) = probe_page_context();
    vec![
        entry::<StateManifest>(
            "manifest",
            "inkos_engine::models::runtime_state::StateManifest",
            &m_min,
            &m_max,
        ),
        entry::<HookRecord>(
            "hookRecord",
            "inkos_engine::models::runtime_state::HookRecord",
            &h_min,
            &h_max,
        ),
        entry::<HooksState>(
            "hooksState",
            "inkos_engine::models::runtime_state::HooksState",
            &hs_min,
            &hs_max,
        ),
        entry::<ChapterSummaryRow>(
            "chapterSummaryRow",
            "inkos_engine::models::runtime_state::ChapterSummaryRow",
            &r_min,
            &r_max,
        ),
        entry::<ChapterSummariesState>(
            "chapterSummariesState",
            "inkos_engine::models::runtime_state::ChapterSummariesState",
            &rs_min,
            &rs_max,
        ),
        entry::<CurrentStateFact>(
            "currentStateFact",
            "inkos_engine::models::runtime_state::CurrentStateFact",
            &f_min,
            &f_max,
        ),
        entry::<CurrentStateState>(
            "currentStateState",
            "inkos_engine::models::runtime_state::CurrentStateState",
            &st_min,
            &st_max,
        ),
        entry::<BookRules>(
            "bookRules",
            "inkos_engine::models::book_rules::BookRules",
            &br_min,
            &br_max,
        ),
        entry::<BookConfig>(
            "bookConfig",
            "inkos_engine::models::book::BookConfig",
            &bc_min,
            &bc_max,
        ),
        entry::<ProjectConfig>(
            "projectConfig",
            "inkos_engine::models::project::ProjectConfig",
            &pc_min,
            &pc_max,
        ),
        entry::<LLMConfig>(
            "llmConfig",
            "inkos_engine::models::project::LLMConfig",
            &llm_min,
            &llm_max,
        ),
        // R115/1794 号：章索引四键的内部结构对拍（observation / pendingStateProjection
        // 的 TS 面 = `ObservationSchema` 与 `ChapterMetaSchema` 抽出的
        // `PendingStateProjectionSchema`；lengthSpec 的 TS 面 = `LengthSpecSchema`，
        // 即上游 min/max 形态——与 Rust 工作型 LengthSpec 的 soft/hard 形状刻意不同，
        // 镜像类型是 `ChapterLengthSpec`）。`ChapterMeta` 顶层不进本表：它有四个
        // TS schema 没有的键（reviewNote/detectionScore/detectionProvider/detectedAt，
        // 1794 号已在 TS 侧补成 optional）且未知键策略两侧不同（serde 忽略 vs zod
        // strict），登记策略差异要动只许收缩的 baseline——留键面全对拍轮处置。
        entry::<Observation>(
            "observation",
            "inkos_engine::models::observation::Observation",
            &obs_min,
            &obs_max,
        ),
        entry::<PendingStateProjection>(
            "pendingStateProjection",
            "inkos_engine::models::chapter::PendingStateProjection",
            &psp_min,
            &psp_max,
        ),
        entry::<ChapterLengthSpec>(
            "chapterLengthSpec",
            "inkos_engine::models::chapter::ChapterLengthSpec",
            &cls_min,
            &cls_max,
        ),
        // R117/1816 号：助手页面上下文闭集契约三对（deny_unknown_fields ↔ zod strict，零豁免）。
        entry::<crate::utils::page_context::PageAnchor>(
            "pageAnchor",
            "inkos_engine::utils::page_context::PageAnchor",
            &pa_min,
            &pa_max,
        ),
        entry::<crate::utils::page_context::PageProgressSummary>(
            "pageProgressSummary",
            "inkos_engine::utils::page_context::PageProgressSummary",
            &pps_min,
            &pps_max,
        ),
        entry::<crate::utils::page_context::PageContext>(
            "pageContext",
            "inkos_engine::utils::page_context::PageContext",
            &pctx_min,
            &pctx_max,
        ),
    ]
}

/// 全量重导出（`INKOS_SCHEMA_EXPORT_WRITE=1` 下由测试调用）。
pub fn write_all(entries: &[SchemaParityEntry]) -> std::io::Result<()> {
    let dir = golden_dir();
    std::fs::create_dir_all(&dir)?;
    for entry in entries {
        let path = dir.join(format!("{}.json", entry.name));
        crate::utils::atomic_file_set::write_file_atomic_sync(
            &path,
            &serde_json::to_string_pretty(&envelope_to_value(entry))
                .expect("信封序列化不应失败")
                .into_bytes(),
        )?;
    }
    Ok(())
}

#[cfg(all(test, feature = "schema-export"))]
mod tests {
    use super::*;

    /// 新鲜度门：probe/schema 面与已入库 golden 逐字节一致（漂移=serde 面
    /// 改了没重导出）。`INKOS_SCHEMA_EXPORT_WRITE=1` = 重导出写盘（登记面）。
    #[test]
    fn exported_schema_parity_files_fresh() {
        let entries = registry();
        if std::env::var("INKOS_SCHEMA_EXPORT_WRITE").as_deref() == Ok("1") {
            write_all(&entries).expect("写盘失败");
            eprintln!(
                "[schema-export] 已重导出 {} 份到 {:?}",
                entries.len(),
                golden_dir()
            );
            return;
        }
        for entry in &entries {
            let path = golden_dir().join(format!("{}.json", entry.name));
            let committed = std::fs::read_to_string(&path).unwrap_or_else(|e| {
                panic!(
                    "缺 {}（{e}）——跑 INKOS_SCHEMA_EXPORT_WRITE=1 cargo test --features schema-export --lib schema_export 重导出",
                    path.display()
                )
            });
            let committed: Value = serde_json::from_str(&committed)
                .unwrap_or_else(|e| panic!("{} 非法 JSON：{e}", path.display()));
            assert_eq!(
                committed,
                envelope_to_value(entry),
                "{} 与当前 serde 面漂移——重导出并复查矩阵/手工表",
                entry.name
            );
        }
    }

    /// 自检：三列推导与手工表的机械不变量（rust 面自洽——always∪conditional
    /// 恰为 maximal 在场面、never 恰为两头缺席）。
    #[test]
    fn columns_partition_schema_properties() {
        for entry in registry() {
            let props = schema_property_keys(&entry.json_schema);
            let surface: Vec<&String> = entry
                .columns
                .always
                .iter()
                .chain(entry.columns.conditional.iter())
                .collect();
            for key in &props {
                let in_surface = surface.contains(&key);
                let in_never = entry.columns.never.contains(key);
                assert!(
                    in_surface ^ in_never,
                    "{}: 键 {key} 必须恰在（always∪conditional）与 never 之一",
                    entry.name
                );
            }
        }
    }
}
