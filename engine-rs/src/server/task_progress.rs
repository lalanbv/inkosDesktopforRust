//! 长任务进度信号跟踪与终态诊断（R109 批二 / 1796 号）。
//!
//! 两件事：
//! 1. [`TaskSignalTracker`]——任务层信号账本：任务侧把「进度事件 / 日志 /
//!    文本增量」喂给它，终态时产出 [`TaskDiagnostics`]（九字段，两腿同形，
//!    共享 golden `task-progress-diagnostics.json` 双端逐字同读）。
//! 2. [`progress_attribution`]——tokio task-local 归属：write-next / draft
//!    任务在跑链前挂上（伪会话 sessionId + tracker），项目级缓存 router 的
//!    进度钩子与事件广播闭包（books 面 router 按 mtime 缓存、跨任务共享，
//!    不能按任务内嵌状态）在发射时向它查询 sessionId 与 tracker。
//!
//! 判据表与客户端派生在 studio `lib/task-progress.ts` 单源（1795 号）；本
//! 模块只做服务端账本，不重复判据。

use std::sync::{Arc, Mutex};

use serde::{Deserialize, Serialize};
#[cfg(feature = "export-bindings")]
use ts_rs::TS;

/// 任务终态诊断（九字段两腿同形；命名=1788 深化四 §3.3 批二的字段表）。
/// `*_ms` 均为相对 `started_at` 的毫秒；无对应事件时为 null。
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[cfg_attr(feature = "export-bindings", derive(TS))]
#[cfg_attr(feature = "export-bindings", ts(export))]
#[serde(rename_all = "camelCase")]
pub struct TaskDiagnostics {
    pub started_at: u64,
    pub elapsed_ms: u64,
    pub first_response_ms: Option<u64>,
    pub last_response_ms: Option<u64>,
    pub last_output_ms: Option<u64>,
    pub phase: Option<String>,
    pub end_reason: String,
    pub visible_events: u32,
    pub reasoning_events: u32,
}

/// 任务层信号账本。馈入点：进度事件（[`Self::on_progress`]）、文本/思考
/// 增量（[`Self::on_visible_delta`] / [`Self::on_reasoning_delta`]）、阶段
/// 叙事（[`Self::on_phase`]）。输出：终态 [`TaskDiagnostics`]。
#[derive(Debug)]
pub struct TaskSignalTracker {
    started_at_ms: u64,
    first_response_at_ms: Option<u64>,
    last_response_at_ms: Option<u64>,
    first_output_at_ms: Option<u64>,
    last_output_at_ms: Option<u64>,
    observed_chars: u32,
    visible_events: u32,
    reasoning_events: u32,
    phase: Option<String>,
}

fn epoch_millis() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

const PHASE_MAX_CHARS: usize = 200;

impl TaskSignalTracker {
    pub fn started_now() -> Self {
        Self {
            started_at_ms: epoch_millis(),
            first_response_at_ms: None,
            last_response_at_ms: None,
            first_output_at_ms: None,
            last_output_at_ms: None,
            observed_chars: 0,
            visible_events: 0,
            reasoning_events: 0,
            phase: None,
        }
    }

    /// 任意信号（进度/日志/增量）到达：首末响应时刻锚。
    fn note_response(&mut self, now_ms: u64) {
        if self.first_response_at_ms.is_none() {
            self.first_response_at_ms = Some(now_ms.saturating_sub(self.started_at_ms));
        }
        self.last_response_at_ms = Some(now_ms.saturating_sub(self.started_at_ms));
    }

    /// `llm:progress` 事件：`totalChars` 比已观测值大 → 可见输出事件
    /// （判据表同款：等值遥测不计）。响应锚恒记（墙钟事件也是响应证据）。
    pub fn on_progress(&mut self, total_chars: u32) {
        let now = epoch_millis();
        self.note_response(now);
        if total_chars > self.observed_chars {
            self.observed_chars = total_chars;
            self.visible_events = self.visible_events.saturating_add(1);
            if self.first_output_at_ms.is_none() {
                self.first_output_at_ms = Some(now.saturating_sub(self.started_at_ms));
            }
            self.last_output_at_ms = Some(now.saturating_sub(self.started_at_ms));
        }
    }

    /// 文本增量（draft:delta 等）。
    pub fn on_visible_delta(&mut self) {
        let now = epoch_millis();
        self.note_response(now);
        self.visible_events = self.visible_events.saturating_add(1);
        if self.first_output_at_ms.is_none() {
            self.first_output_at_ms = Some(now.saturating_sub(self.started_at_ms));
        }
        self.last_output_at_ms = Some(now.saturating_sub(self.started_at_ms));
    }

    /// 思考增量（thinking:delta 等）。
    pub fn on_reasoning_delta(&mut self) {
        let now = epoch_millis();
        self.note_response(now);
        self.reasoning_events = self.reasoning_events.saturating_add(1);
    }

    /// 上下文压缩事件（恒有效信号，非输出）。
    pub fn on_compression(&mut self) {
        self.note_response(epoch_millis());
    }

    /// 阶段叙事（log 消息，截断 200 字符——只做展示，不进判据）。
    pub fn on_phase(&mut self, message: &str) {
        self.note_response(epoch_millis());
        let trimmed = message.trim();
        if trimmed.is_empty() {
            return;
        }
        let mut end = PHASE_MAX_CHARS;
        while !trimmed.is_char_boundary(end) {
            end -= 1;
        }
        self.phase = Some(trimmed[..end].to_string());
    }

    /// 终态诊断。`end_reason`：`error` / `stopped` / `aborted`（调用方按
    /// 错误文本定性——write-stopped 文案 → stopped，abort 句柄 → aborted）。
    pub fn diagnostics(&self, end_reason: &str) -> TaskDiagnostics {
        let elapsed_ms = epoch_millis().saturating_sub(self.started_at_ms);
        TaskDiagnostics {
            started_at: self.started_at_ms,
            elapsed_ms,
            first_response_ms: self.first_response_at_ms,
            last_response_ms: self.last_response_at_ms,
            last_output_ms: self.last_output_at_ms,
            phase: self.phase.clone(),
            end_reason: end_reason.to_string(),
            visible_events: self.visible_events,
            reasoning_events: self.reasoning_events,
        }
    }

    /// 运行中的最近信号时刻（epoch ms）——快照 `lastSignalAt` 的来源。
    pub fn last_signal_at_ms(&self) -> Option<u64> {
        self.last_response_at_ms
            .map(|offset| self.started_at_ms + offset)
    }
}

/// 共享句柄（归属 task-local 与路由钩子之间传递）。
pub type SharedTracker = Arc<Mutex<TaskSignalTracker>>;

/// 终态原因分类（R109 批三 / 1797 号）：错误文本 → 结构化原因，任务终态
/// diagnostics.endReason 的取值面。判序与短语与 TS `classifyAbortReason`
/// 同判（共享向量 `abort-reason-vectors.json` 双端同读）；Inactivity 短语
/// 与 [`crate::llm::streaming_client::StreamError`] Display 逐字同文
/// （TS `LLMStreamInactivityError` 同形）。
pub fn classify_abort_reason(message: &str) -> &'static str {
    // stopped 三形：649/1005 号 EN 新形 / zh 旧形 / abort 遗留（TS
    // isWriteStoppedMessage 同判面）。
    if message.contains("Writing stopped at your request.")
        || message.contains("写作已按您的要求停止。")
        || message.contains("Operation aborted")
    {
        return "stopped";
    }
    if message.contains("produced no event within") {
        return "first-event-timeout";
    }
    if message.contains("produced no new event for") {
        return "output-interrupted";
    }
    "error"
}

/// 任务归属：伪会话 sessionId（`book:{id}:write` / 聊天会话 id）+ tracker。
#[derive(Clone)]
pub struct ProgressAttribution {
    pub session_id: Option<String>,
    pub tracker: SharedTracker,
}

tokio::task_local! {
    static PROGRESS_ATTRIBUTION: Option<ProgressAttribution>;
}

/// 当前任务是否挂了归属（钩子侧快速通道）。
pub fn current_attribution() -> Option<ProgressAttribution> {
    PROGRESS_ATTRIBUTION
        .try_with(|attribution| attribution.clone())
        .ok()
        .flatten()
}

/// 在归属作用域内跑任务链（路由钩子发射时按任务-local 查询）。
pub async fn scoped<T>(
    session_id: Option<String>,
    tracker: SharedTracker,
    future: impl std::future::Future<Output = T>,
) -> T {
    let attribution = Some(ProgressAttribution {
        session_id,
        tracker,
    });
    PROGRESS_ATTRIBUTION.scope(attribution, future).await
}

/// 同步形态的归属作用域（bench/钩子级发射体计量用）。
pub fn scoped_sync<T>(attribution: Option<ProgressAttribution>, body: impl FnOnce() -> T) -> T {
    PROGRESS_ATTRIBUTION.sync_scope(attribution, body)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn progress_growth_counts_visible_and_anchors_output() {
        let mut tracker = TaskSignalTracker::started_now();
        tracker.on_progress(0);
        // 等值遥测：不是可见输出事件。
        assert_eq!(tracker.visible_events, 0);
        tracker.on_progress(12);
        assert_eq!(tracker.visible_events, 1);
        assert!(tracker.first_output_at_ms.is_some());
        assert!(tracker.last_output_at_ms.is_some());
        // 响应锚恒记（含等值事件）。
        assert!(tracker.first_response_at_ms.is_some());
    }

    #[test]
    fn diagnostics_shape_matches_shared_fields() {
        let mut tracker = TaskSignalTracker::started_now();
        tracker.on_phase("规划章节…");
        tracker.on_progress(42);
        tracker.on_reasoning_delta();
        let diagnostics = tracker.diagnostics("error");
        let json = serde_json::to_value(&diagnostics).unwrap();
        let object = json.as_object().unwrap();
        // 九字段恰等（两腿同形；共享 golden 逐字同读另有测试）。serde_json
        // Map 默认键序化——排序后比对键集。
        let mut keys: Vec<&str> = object.keys().map(String::as_str).collect();
        keys.sort_unstable();
        let mut expected = [
            "startedAt",
            "elapsedMs",
            "firstResponseMs",
            "lastResponseMs",
            "lastOutputMs",
            "phase",
            "endReason",
            "visibleEvents",
            "reasoningEvents",
        ];
        expected.sort_unstable();
        assert_eq!(keys, expected);
        assert_eq!(diagnostics.end_reason, "error");
        assert_eq!(object["phase"], "规划章节…");
        assert_eq!(object["visibleEvents"], 1);
        assert_eq!(object["reasoningEvents"], 1);
    }

    #[test]
    fn empty_before_any_signal() {
        let tracker = TaskSignalTracker::started_now();
        let diagnostics = tracker.diagnostics("aborted");
        assert_eq!(diagnostics.first_response_ms, None);
        assert_eq!(diagnostics.last_output_ms, None);
        assert_eq!(diagnostics.phase, None);
        assert_eq!(tracker.last_signal_at_ms(), None);
    }

    #[test]
    fn phase_truncated_on_char_boundary() {
        let mut tracker = TaskSignalTracker::started_now();
        let long = "中".repeat(500);
        tracker.on_phase(&long);
        let phase = tracker.phase.clone().unwrap();
        assert!(phase.chars().count() <= 200);
        assert!(phase.is_char_boundary(phase.len()));
    }
}
