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
                payoff: Option<HookPayoffTiming>,
                depends_on: Option<Vec<String>>,
                pays_off_in_arc: Option<String>,
                core_hook: Option<bool>,
                half_life: Option<u32>,
                advanced: Option<u32>,
                promoted: Option<bool>| HookRecord {
        hook_id: String::new(),
        start_chapter: 0,
        hook_type: String::new(),
        status: HookStatus::Open,
        kind,
        status_raw: String::new(),
        last_advanced_chapter: 0,
        expected_payoff: String::new(),
        payoff_timing: payoff,
        notes: String::new(),
        depends_on,
        pays_off_in_arc,
        core_hook,
        half_life_chapters: half_life,
        advanced_count: advanced,
        promoted,
    };
    let minimal = base(None, None, None, None, None, None, None, None);
    let maximal = base(
        Some(HookKind::Promise),
        Some(HookPayoffTiming::Immediate),
        Some(vec![String::new()]),
        Some(String::new()),
        Some(true),
        Some(0),
        Some(0),
        Some(true),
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
    let base = |until: Option<u32>| CurrentStateFact {
        subject: String::new(),
        predicate: String::new(),
        object: String::new(),
        valid_from_chapter: 0,
        valid_until_chapter: until,
        source_chapter: 0,
    };
    (base(None), base(Some(0)))
}

fn probe_current_state_state() -> (CurrentStateState, CurrentStateState) {
    let minimal = CurrentStateState::default();
    let maximal = CurrentStateState::default();
    (minimal, maximal)
}

/// 登记表（配对名 ↔ Rust 类型；**新增配对必须在此登记，未登记=TS 侧红**）。
/// 首批=1704 手工表七 schema（迁移一致性验收对象）。
pub fn registry() -> Vec<SchemaParityEntry> {
    let (m_min, m_max) = probe_state_manifest();
    let (h_min, h_max) = probe_hook_record();
    let (hs_min, hs_max) = probe_hooks_state();
    let (r_min, r_max) = probe_chapter_summary_row();
    let (rs_min, rs_max) = probe_chapter_summaries_state();
    let (f_min, f_max) = probe_current_state_fact();
    let (st_min, st_max) = probe_current_state_state();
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
