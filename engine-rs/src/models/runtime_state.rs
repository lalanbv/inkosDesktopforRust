//! 运行时状态模型（增量 delta + hook/summary/fact 持久化结构）。
//!
//! 移植自 `packages/core/src/models/runtime-state.ts`（144 行，纯类型）。

use serde::{Deserialize, Serialize};
#[cfg(feature = "export-bindings")]
use ts_rs::TS;

/// 状态清单（schemaVersion 固定 2）。
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[cfg_attr(feature = "export-bindings", derive(TS))]
#[cfg_attr(feature = "export-bindings", ts(export))]
#[cfg_attr(feature = "schema-export", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct StateManifest {
    pub schema_version: u32, // z.literal(2)
    pub language: String,    // zh | en
    pub last_applied_chapter: u32,
    pub projection_version: u32,
    #[serde(default)]
    pub migration_warnings: Vec<String>,
}

/// 伏笔状态。对齐 TS `"open" | "progressing" | "deferred" | "resolved" | "superseded"`。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "export-bindings", derive(TS))]
#[cfg_attr(feature = "schema-export", derive(schemars::JsonSchema))]
#[cfg_attr(
    feature = "export-bindings",
    ts(
        export,
        type = "\"open\" | \"progressing\" | \"deferred\" | \"resolved\" | \"superseded\""
    )
)]
pub enum HookStatus {
    #[serde(rename = "progressing")]
    Progressing,
    #[serde(rename = "deferred")]
    Deferred,
    #[serde(rename = "resolved")]
    Resolved,
    /// 805 号：显式撤回终态（对齐 TS harness v2 撤回生命周期）——前提被作者批准的
    /// 设定/修订明确撤回，记录保留原内容+撤回依据供历史查证，不再是活跃正典或未来承诺；
    /// 终态不可变（后续 upsert 忽略、resolve/defer 拒绝），且不得撤回 resolved 历史。
    #[serde(rename = "superseded")]
    Superseded,
    /// 默认变体；反序列化未知值（如 "pressured"、"near_payoff"）落入此处，
    /// 原文由 [`HookRecord::status_raw`] 保留。
    #[serde(rename = "open", other)]
    Open,
}

/// 伏笔回收节奏。对齐 TS 5 值枚举。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "export-bindings", derive(TS))]
#[cfg_attr(feature = "schema-export", derive(schemars::JsonSchema))]
#[cfg_attr(
    feature = "export-bindings",
    ts(
        export,
        type = "\"immediate\" | \"near-term\" | \"mid-arc\" | \"slow-burn\" | \"endgame\""
    )
)]
pub enum HookPayoffTiming {
    #[serde(rename = "immediate")]
    Immediate,
    #[serde(rename = "near-term")]
    NearTerm,
    #[serde(rename = "mid-arc")]
    MidArc,
    #[serde(rename = "slow-burn")]
    SlowBurn,
    #[serde(rename = "endgame")]
    Endgame,
}

/// R23/393 号：伏笔类型规范分类（≤7 类不做数量战，对标蛙趣 8 类伏笔
/// 生命周期的取精版）。可选字段——存量 hook 无 kind 完全兼容（零迁移）；
/// 新 hook 由 settler/architect 产出到 `hook_kind.rs` 别名表归一化。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "export-bindings", derive(TS))]
#[cfg_attr(feature = "export-bindings", ts(export))]
#[cfg_attr(feature = "schema-export", derive(schemars::JsonSchema))]
#[serde(rename_all = "lowercase")]
pub enum HookKind {
    Promise,
    Suspense,
    Crisis,
    Artifact,
    Information,
    Emotion,
    Worldview,
}

/// 伏笔记录（持久化行）。
///
/// `Deserialize` 为手写实现：status 原文（"pressured" 等非枚举值）归一化进枚举的
/// 同时保留到 `status_raw`，判定链仍可读原文（见字段注释）。
#[derive(Debug, Clone, Serialize, PartialEq)]
#[cfg_attr(feature = "export-bindings", derive(TS))]
#[cfg_attr(feature = "export-bindings", ts(export))]
#[cfg_attr(feature = "schema-export", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct HookRecord {
    pub hook_id: String,
    pub start_chapter: u32,
    #[serde(rename = "type")]
    pub hook_type: String,
    pub status: HookStatus,
    /// R23/393 号：规范类型分类（可选；存量无 kind 兼容，零迁移）。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub kind: Option<HookKind>,
    /// 原始状态串（markdown/DB 单元格里的原文，如 "pressured"、"near_payoff"）。
    ///
    /// TS `StoredHook.status` 是 string，`recycleThreshold` / `isRecycleTerminalStatus`
    /// 等回收判定直接吃原文；Rust 侧 `status` 归一化为 4 值枚举会丢掉这些非枚举值，
    /// 因此用本字段保留原文，判定链经 [`crate::utils::hook_lifecycle::hook_status_text`]
    /// 读取（空串时回退枚举规范名）。526 号：完全不序列化——TS StoredHook 无此键，
    /// 原文只在内存判定链流转；反序列化走 default 空串（可由 status 重导出）。
    #[serde(default, skip_serializing)]
    pub status_raw: String,
    pub last_advanced_chapter: u32,
    #[serde(default)]
    pub expected_payoff: String,
    /// R119/1819 号：计划预计回收章号（正整数，可选；存量无键兼容，不改变 payoffTiming 与半衰章数）。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub expected_payoff_chapter: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub payoff_timing: Option<HookPayoffTiming>,
    #[serde(default)]
    pub notes: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub depends_on: Option<Vec<String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub pays_off_in_arc: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub core_hook: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub half_life_chapters: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub advanced_count: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub promoted: Option<bool>,
    /// R104 批二/1807 号：精确档来源指纹（写入/推进当时来源章 contentFingerprint；
    /// 存量无键兼容=落回启发档）。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source_fingerprint: Option<String>,
}

impl<'de> Deserialize<'de> for HookRecord {
    fn deserialize<D: serde::Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        // TS zod `HookStatusSchema` 是严格枚举——非规范 status（"pressured" 等）会让
        // 整个 HooksState 解析失败、回退 markdown。Rust 侧选择更宽容的超集：归一化进
        // 枚举 + 原文存 status_raw，判定链（回收阈值/终态）仍能吃到原文语义。
        #[derive(serde::Deserialize)]
        #[serde(rename_all = "camelCase")]
        struct Raw {
            hook_id: String,
            start_chapter: u32,
            #[serde(rename = "type")]
            hook_type: String,
            status: String,
            #[serde(default)]
            kind: Option<HookKind>,
            #[serde(default)]
            status_raw: Option<String>,
            last_advanced_chapter: u32,
            #[serde(default)]
            expected_payoff: String,
            #[serde(default)]
            expected_payoff_chapter: Option<u32>,
            #[serde(default)]
            payoff_timing: Option<HookPayoffTiming>,
            #[serde(default)]
            notes: String,
            #[serde(default)]
            depends_on: Option<Vec<String>>,
            #[serde(default)]
            pays_off_in_arc: Option<String>,
            #[serde(default)]
            core_hook: Option<bool>,
            #[serde(default)]
            half_life_chapters: Option<u32>,
            #[serde(default)]
            advanced_count: Option<u32>,
            #[serde(default)]
            promoted: Option<bool>,
            #[serde(default)]
            source_fingerprint: Option<String>,
        }

        let raw = Raw::deserialize(deserializer)?;
        let status = crate::utils::hook_lifecycle::normalize_stored_hook_status(&raw.status);
        let canonical = crate::utils::hook_lifecycle::hook_status_canonical(status);
        // 显式 statusRaw 优先（自产输出回读）；status 为规范名时留空保持序列化形状稳定；
        // 非规范原文（别名/未知值）保留进 status_raw。
        let status_raw = match raw.status_raw {
            Some(explicit) => explicit,
            None if raw.status == canonical => String::new(),
            None => raw.status,
        };

        Ok(HookRecord {
            hook_id: raw.hook_id,
            start_chapter: raw.start_chapter,
            hook_type: raw.hook_type,
            status,
            kind: raw.kind,
            status_raw,
            last_advanced_chapter: raw.last_advanced_chapter,
            expected_payoff: raw.expected_payoff,
            expected_payoff_chapter: raw.expected_payoff_chapter.filter(|&ch| ch >= 1),
            payoff_timing: raw.payoff_timing,
            notes: raw.notes,
            depends_on: raw.depends_on,
            pays_off_in_arc: raw.pays_off_in_arc,
            core_hook: raw.core_hook,
            half_life_chapters: raw.half_life_chapters,
            advanced_count: raw.advanced_count,
            promoted: raw.promoted,
            source_fingerprint: raw.source_fingerprint,
        })
    }
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
#[cfg_attr(feature = "export-bindings", derive(TS))]
#[cfg_attr(feature = "export-bindings", ts(export))]
#[cfg_attr(feature = "schema-export", derive(schemars::JsonSchema))]
pub struct HooksState {
    #[serde(default)]
    pub hooks: Vec<HookRecord>,
}

/// 章节摘要行（持久化；比 chapter_cadence 的输入行字段更全）。
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
#[cfg_attr(feature = "export-bindings", derive(TS))]
#[cfg_attr(feature = "export-bindings", ts(export))]
#[cfg_attr(feature = "schema-export", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase", default)]
pub struct ChapterSummaryRow {
    pub chapter: u32,
    pub title: String,
    pub characters: String,
    pub events: String,
    pub state_changes: String,
    pub hook_activity: String,
    pub mood: String,
    pub chapter_type: String,
    /// R2/359 号：张力评分（1–10）。writer 从 settle 输出的 TENSION_METRICS
    /// 节解析后程序化注入——不进 LLM 的 delta JSON 模板，缺省 None 不渲染
    /// （skip_serializing_if 对齐 TS undefined 丢键语义）。
    #[serde(skip_serializing_if = "Option::is_none")]
    pub conflict_level: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reveal_level: Option<u32>,
    /// R104 批二/1807 号：精确档来源指纹（结算落行当时来源章指纹；存量无键兼容）。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source_fingerprint: Option<String>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
#[cfg_attr(feature = "export-bindings", derive(TS))]
#[cfg_attr(feature = "export-bindings", ts(export))]
#[cfg_attr(feature = "schema-export", derive(schemars::JsonSchema))]
pub struct ChapterSummariesState {
    #[serde(default)]
    pub rows: Vec<ChapterSummaryRow>,
}

/// 当前状态事实（SPO 三元组 + 章节有效性）。
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[cfg_attr(feature = "export-bindings", derive(TS))]
#[cfg_attr(feature = "export-bindings", ts(export))]
#[cfg_attr(feature = "schema-export", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct CurrentStateFact {
    pub subject: String,
    pub predicate: String,
    pub object: String,
    pub valid_from_chapter: u32,
    pub valid_until_chapter: Option<u32>, // nullable
    pub source_chapter: u32,
    /// R104 批二/1807 号：精确档来源指纹（结算应用当时来源章指纹；存量无键兼容）。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source_fingerprint: Option<String>,
}

impl CurrentStateFact {
    /// 事实在 `chapter` 是否有效：未失效或失效章等于当前章仍有效（`>=`）。
    ///
    /// R65 第一步：有效期判定单一真源——投影过滤（`state/projections.rs`）与
    /// reducer 失效写入（`state/reducer.rs`）共用本判定，语义与 TS
    /// `isFactActiveAt` 逐字对齐（`validUntil === null || validUntil >= chapter`）。
    /// 边界向量共享 golden：`golden/state-fact-validity.json` 的 `activeAt` 表。
    pub fn is_active_at(&self, chapter: u32) -> bool {
        self.valid_until_chapter
            .is_none_or(|until| until >= chapter)
    }
}

/// As-of 查询：`chapter` 章有效的事实（R65 第二步 `facts_at↔factsAt`）。
///
/// 失效端沿用 [`CurrentStateFact::is_active_at`] 单源判定（失效章等于当前章
/// 仍有效），生效端要求 `valid_from_chapter <= chapter`（未来事实未生效）。
/// 语义由共享 golden `golden/state-facts-asof.json` 两腿同读锁定；TS 镜像
/// `factsAt`（`packages/core/src/models/runtime-state.ts`）。装配消费点：
/// 修订与重写较早章节时的上下文装配按目标章截断（`memory_retrieval.rs`
/// 的 `select_relevant_facts`——检索候选下标对齐约束下在同语义内联过滤）。
pub fn facts_at(facts: &[CurrentStateFact], chapter: u32) -> Vec<&CurrentStateFact> {
    facts
        .iter()
        .filter(|fact| fact.valid_from_chapter <= chapter && fact.is_active_at(chapter))
        .collect()
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
#[cfg_attr(feature = "export-bindings", derive(TS))]
#[cfg_attr(feature = "export-bindings", ts(export))]
#[cfg_attr(feature = "schema-export", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct CurrentStateState {
    pub chapter: u32,
    #[serde(default)]
    pub facts: Vec<CurrentStateFact>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
#[cfg_attr(feature = "export-bindings", derive(TS))]
#[cfg_attr(feature = "export-bindings", ts(export))]
#[serde(rename_all = "camelCase")]
pub struct CurrentStatePatch {
    #[serde(skip_serializing_if = "Option::is_none", rename = "currentLocation")]
    pub current_location: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none", rename = "protagonistState")]
    pub protagonist_state: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none", rename = "currentGoal")]
    pub current_goal: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none", rename = "currentConstraint")]
    pub current_constraint: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none", rename = "currentAlliances")]
    pub current_alliances: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none", rename = "currentConflict")]
    pub current_conflict: Option<String>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
#[cfg_attr(feature = "export-bindings", derive(TS))]
#[cfg_attr(feature = "export-bindings", ts(export))]
pub struct HookOps {
    #[serde(default)]
    pub upsert: Vec<HookRecord>,
    #[serde(default)]
    pub mention: Vec<String>,
    #[serde(default)]
    pub resolve: Vec<String>,
    #[serde(default)]
    pub defer: Vec<String>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
#[cfg_attr(feature = "export-bindings", derive(TS))]
#[cfg_attr(feature = "export-bindings", ts(export))]
#[serde(rename_all = "camelCase")]
pub struct NewHookCandidate {
    #[serde(rename = "type")]
    pub hook_type: String,
    /// R23/394 号：候选可带规范类型（LLM 词表输出，宿主边界归一化）。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub kind: Option<HookKind>,
    #[serde(default)]
    pub expected_payoff: String,
    /// R119/1819 号：新伏笔候选可携带计划预计回收章号。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub expected_payoff_chapter: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub payoff_timing: Option<HookPayoffTiming>,
    #[serde(default)]
    pub notes: String,
}

/// 章节状态增量（architect/consolidator 产出，应用到持久化状态）。
/// 777 号：subplot/emotionalArc/characterMatrix 三面 ops 死字段清偿——
/// 自 fork 引入以来无任何 apply 消费端（三面面板真实更新走 settler
/// UPDATED_* TAG 全量替换路径），且模型每章被索要并镜像产出空数组纯属
/// token 浪费；旧输出中的同名键由 serde 未知键忽略语义向前兼容
///（settler_delta_parser 回归锁）。
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
#[cfg_attr(feature = "export-bindings", derive(TS))]
#[cfg_attr(feature = "export-bindings", ts(export))]
#[serde(rename_all = "camelCase")]
pub struct RuntimeStateDelta {
    pub chapter: u32,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub current_state_patch: Option<CurrentStatePatch>,
    #[serde(default)]
    pub hook_ops: HookOps,
    #[serde(default)]
    pub new_hook_candidates: Vec<NewHookCandidate>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub chapter_summary: Option<ChapterSummaryRow>,
    #[serde(default)]
    pub notes: Vec<String>,
}
