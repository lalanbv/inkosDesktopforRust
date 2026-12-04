//! transcript → BookSession 重建（derive 子集）。
//!
//! 移植自 `packages/core/src/interaction/session-transcript-restore.ts`（886 行）
//! 的**会话端点消费面**：committedMessageEvents / messageEventsToInteractionMessages
//! （含工具执行卡还原与中文标签表）/ deriveBookSessionFromTranscript / legacy 迁移。
//! agent 消息重放面（68 号）：restoreAgentMessagesFromTranscript 本体（历史
//! 工具摘要 + text-only 对话 + boundary）。cleanRestored / adaptRestored 为
//! pi-agent 块模型的适配层——Rust agent loop 为 OpenAI 文本形态，历史本就
//! text-only，无需该层（偏差备案见 68 号记录）。

use std::borrow::Cow;
use std::collections::{HashMap, HashSet};
use std::path::Path;

use serde_json::{json, Value};

use crate::interaction::session::BookSession;
use crate::interaction::session_transcript::{
    active_chain_events, append_transcript_events, legacy_book_session_path,
    read_transcript_events, transcript_head, TranscriptEvent,
};

fn is_object(value: &Value) -> bool {
    value.is_object()
}

/// 零分配借用消息 `content` 块切片（1774 号：原返 `Vec<&Value>` 每条助手消息分配 3 次）。
fn content_blocks(message: &Value) -> &[Value] {
    message
        .get("content")
        .and_then(Value::as_array)
        .map(Vec::as_slice)
        .unwrap_or(&[])
}

/// 零分配检查正文内容 trim 后是否非空（等价 `!text_from_content(c).trim().is_empty()`）。
fn has_non_empty_text(content: &Value) -> bool {
    if let Some(text) = content.as_str() {
        return !text.trim().is_empty();
    }
    let Some(blocks) = content.as_array() else {
        return false;
    };
    blocks.iter().any(|block| {
        block.get("type").and_then(Value::as_str) == Some("text")
            && block
                .get("text")
                .and_then(Value::as_str)
                .is_some_and(|text| !text.trim().is_empty())
    })
}

fn text_from_content(content: &Value) -> String {
    if let Some(text) = content.as_str() {
        return text.to_string();
    }
    let Some(blocks) = content.as_array() else {
        return String::new();
    };
    let mut total_len = 0usize;
    for block in blocks {
        if block.get("type").and_then(Value::as_str) == Some("text") {
            if let Some(text) = block.get("text").and_then(Value::as_str) {
                total_len += text.len();
            }
        }
    }
    if total_len == 0 {
        return String::new();
    }
    let mut out = String::with_capacity(total_len);
    for block in blocks {
        if block.get("type").and_then(Value::as_str) == Some("text") {
            if let Some(text) = block.get("text").and_then(Value::as_str) {
                out.push_str(text);
            }
        }
    }
    out
}

/// 单次分配提取并 trim 正文（避免 `text_from_content().trim().to_string()` 双重分配）。
fn text_from_content_trimmed(content: &Value) -> String {
    if let Some(text) = content.as_str() {
        let trimmed = text.trim();
        return if trimmed.is_empty() {
            String::new()
        } else {
            trimmed.to_string()
        };
    }
    let Some(blocks) = content.as_array() else {
        return String::new();
    };
    let mut count = 0usize;
    let mut first: Option<&str> = None;
    let mut total_len = 0usize;
    for block in blocks {
        if block.get("type").and_then(Value::as_str) == Some("text") {
            if let Some(text) = block.get("text").and_then(Value::as_str) {
                if count == 0 {
                    first = Some(text);
                }
                count += 1;
                total_len += text.len();
            }
        }
    }
    if total_len == 0 {
        return String::new();
    }
    if count == 1 {
        let trimmed = first.unwrap_or("").trim();
        return if trimmed.is_empty() {
            String::new()
        } else {
            trimmed.to_string()
        };
    }
    let mut out = String::with_capacity(total_len);
    for block in blocks {
        if block.get("type").and_then(Value::as_str) == Some("text") {
            if let Some(text) = block.get("text").and_then(Value::as_str) {
                out.push_str(text);
            }
        }
    }
    let trimmed_end = out.trim_end().len();
    out.truncate(trimmed_end);
    let leading = out.len() - out.trim_start().len();
    if leading > 0 {
        out.drain(..leading);
    }
    out
}

fn thinking_from_content(content: &Value) -> Option<String> {
    let blocks = content.as_array()?;
    let mut total_len = 0usize;
    for block in blocks {
        if block.get("type").and_then(Value::as_str) == Some("thinking") {
            if let Some(text) = block.get("thinking").and_then(Value::as_str) {
                total_len += text.len();
            }
        }
    }
    if total_len == 0 {
        return None;
    }
    let mut out = String::with_capacity(total_len);
    for block in blocks {
        if block.get("type").and_then(Value::as_str) == Some("thinking") {
            if let Some(text) = block.get("thinking").and_then(Value::as_str) {
                out.push_str(text);
            }
        }
    }
    Some(out)
}

/// 零中间 Vec 拼接思考段落（1774 号：消除原 `pending_thinking.clone()` + `Vec<String>` + 逐项 `.trim().to_string()`）。
fn join_thinking_strs<'a>(parts: impl IntoIterator<Item = &'a str>) -> Option<String> {
    let mut out: Option<String> = None;
    for part in parts {
        let trimmed = part.trim();
        if trimmed.is_empty() {
            continue;
        }
        match out.as_mut() {
            None => out = Some(trimmed.to_string()),
            Some(buf) => {
                buf.push_str("\n\n---\n\n");
                buf.push_str(trimmed);
            }
        }
    }
    out
}

fn has_tool_call_content(message: &Value) -> bool {
    content_blocks(message).iter().any(|block| {
        is_object(block)
            && block.get("type").and_then(Value::as_str) == Some("toolCall")
            && block.get("id").and_then(Value::as_str).is_some()
    })
}

/// 2.0 会话协议工具（收尾 / 交付源绑定）：调用块只走模型面，不进作者可见的
/// 工具卡（TS `rememberToolCalls` 同款排除）。
fn is_protocol_tool(name: &str) -> bool {
    matches!(name, "finish_turn" | "bind_delivery_sources")
}

/// 2.0 沉浸场景（互动叙事回合）结果以独立卡还原：`details.presentation`。
fn is_completed_immersive_scene(execution: &Value) -> bool {
    execution["status"] == "completed"
        && execution["details"].is_object()
        && execution["details"]["presentation"] == "immersive-scene"
}

/// 2.0 带附件用户输入的作者可见正文（TS `messageEventToInteractionMessage`
/// 同形：正文 / 空行 / 附件标题 / 逐条 `- 文件名`）。
fn user_input_content(user_input: &Value) -> String {
    let text = user_input
        .get("text")
        .and_then(Value::as_str)
        .unwrap_or_default();
    let label = if user_input.get("language").and_then(Value::as_str) == Some("en") {
        "Attachments:"
    } else {
        "附件："
    };
    let attachments = user_input.get("attachments").and_then(Value::as_array);
    let extra_len: usize = attachments
        .map(|items| {
            items
                .iter()
                .map(|a| {
                    3 + a
                        .get("filename")
                        .and_then(Value::as_str)
                        .map_or(0, str::len)
                })
                .sum()
        })
        .unwrap_or(0);
    let mut out = String::with_capacity(text.len() + 2 + label.len() + extra_len);
    out.push_str(text);
    out.push_str("\n\n");
    out.push_str(label);
    if let Some(attachments) = attachments {
        for attachment in attachments {
            out.push_str("\n- ");
            out.push_str(
                attachment
                    .get("filename")
                    .and_then(Value::as_str)
                    .unwrap_or_default(),
            );
        }
    }
    out
}

/// message 事件（宽松引用形态——借用事件字段）。
struct MessageRef<'a> {
    request_id: &'a str,
    role: &'a str,
    timestamp: u64,
    tool_call_id: Option<&'a str>,
    legacy_thinking: Option<&'a str>,
    legacy_tool_executions: Option<&'a Vec<Value>>,
    /// 2.0 收尾协议（`finish_turn`）下作者可见的答复：正文块为空，答复在
    /// `display.completion.message`（TS `messageEventToInteractionMessage` 同序）。
    completion: Option<&'a Value>,
    /// 2.0 带附件的用户输入（`display.userInput`：正文 + 语言 + 附件清单）。
    user_input: Option<&'a Value>,
    message: &'a Value,
}

fn as_message_ref<'a>(event: &'a TranscriptEvent) -> Option<MessageRef<'a>> {
    match event {
        // 876 号：上游 2.0 `visibility: "model"` 为仅模型可见消息——UI 恢复剔除
        // （TS visibleMessageEvents 同语义）。本函数只服务 UI 消息投影
        // （message_events_to_interaction_messages），模型恢复路径不经此处。
        TranscriptEvent::Message { visibility, .. } if visibility.as_deref() == Some("model") => {
            None
        }
        TranscriptEvent::Message {
            request_id,
            role,
            timestamp,
            tool_call_id,
            display,
            message,
            ..
        } => Some(MessageRef {
            request_id,
            role,
            timestamp: *timestamp,
            tool_call_id: tool_call_id.as_deref(),
            legacy_thinking: display.as_ref().and_then(|d| d.thinking.as_deref()),
            legacy_tool_executions: display.as_ref().map(|d| &d.tool_executions),
            completion: display.as_deref().and_then(|d| d.completion.as_ref()),
            user_input: display.as_deref().and_then(|d| d.user_input.as_ref()),
            message,
        }),
        _ => None,
    }
}

/// `committedMessageEvents`：仅取 request_committed（含 kind 过滤）的 message 事件。
///
/// 入参是事件**引用**切片（`active_chain_events` 的产出形态）。此前收自有切片：
/// 会话读面与模型回放都得先把整条 active 链深克隆一遍才能调用——1671 号基准
/// 实测 200 轮会话这次克隆占读面分配的六成（12,847 / 21,553 次）。
pub fn committed_message_events<'e>(
    events: &[&'e TranscriptEvent],
    session_kind: Option<&str>,
) -> Vec<&'e TranscriptEvent> {
    // 1774 号：session_kind 为 None（会话读面 99% 场景）时跳过构建 request_kinds HashMap。
    let request_kinds: HashMap<&'e str, Option<&'e str>> = if session_kind.is_some() {
        events
            .iter()
            .copied()
            .filter_map(|event| match event {
                TranscriptEvent::RequestStarted {
                    request_id,
                    session_kind,
                    ..
                } => Some((request_id.as_str(), session_kind.map(|k| k.as_str()))),
                _ => None,
            })
            .collect()
    } else {
        HashMap::new()
    };
    let mut committed: HashSet<&'e str> = HashSet::with_capacity(events.len() / 5 + 1);
    for event in events.iter().copied() {
        if let TranscriptEvent::RequestCommitted { request_id, .. } = event {
            let id = request_id.as_str();
            let matches = match session_kind.zip(request_kinds.get(id).copied().flatten()) {
                // 请求未声明 kind（legacy）→ 视为匹配任意过滤 kind
                None => true,
                Some((kind, event_kind)) => event_kind == kind,
            };
            if matches {
                committed.insert(id);
            }
        }
    }
    let mut messages: Vec<&'e TranscriptEvent> = Vec::with_capacity(events.len() / 2 + 1);
    for event in events.iter().copied() {
        if matches!(event, TranscriptEvent::Message { .. })
            && event
                .message_request_id()
                .is_some_and(|id| committed.contains(id))
        {
            messages.push(event);
        }
    }
    messages.sort_by_key(|event| event.seq());
    messages
}

trait MessageRequestId {
    fn message_request_id(&self) -> Option<&str>;
}

impl MessageRequestId for TranscriptEvent {
    fn message_request_id(&self) -> Option<&str> {
        match self {
            TranscriptEvent::Message { request_id, .. } => Some(request_id.as_str()),
            _ => None,
        }
    }
}

/// 工具/agent 标签表（restore.ts 中文标签逐字）。
fn agent_label(agent: &str) -> &str {
    match agent {
        "architect" => "建书",
        "writer" => "写作",
        "auditor" => "审计",
        "reviser" => "修订",
        "exporter" => "导出",
        other => other,
    }
}

fn tool_label(tool: &str) -> &str {
    match tool {
        "read" => "读取文件",
        "edit" => "编辑文件",
        "grep" => "搜索",
        "ls" => "列目录",
        "propose_action" => "确认动作",
        "short_fiction_run" => "短篇生产",
        "generate_cover" => "生成封面",
        "play_edit" => "编辑互动世界",
        "play_start" => "启动互动世界",
        "play_revise" => "重做互动回合",
        "play_step" => "推进互动世界",
        "create_narrative_forecast" => "剧情多线推演",
        "get_narrative_forecast" => "核验剧情推演",
        "select_narrative_branch" => "采用候选分支",
        // 2.0 动作授权工具（`能力域__动作` 剥离前缀后的动作段）。
        "create_book" => "创建长篇",
        "revise_foundation" => "重建设定",
        "write_chapters" => "写作章节",
        "review_chapter" => "审查章节",
        "revise_chapter" => "修订章节",
        "export_book" => "导出作品",
        other => other,
    }
}

const EXPIRED_SKILL_RESULT_TEXT: &str = "Skill instructions expired after their original turn.";

/// 调用配对表的行：id 与工具名借用事件里的串；args 优先 `Cow::Borrowed` 零拷贝借用
/// 事件内 `Value::Object`（1774 号：免去入表时整棵 JSON 对象深克隆，仅在配对产出时拷贝）。
struct RestoredToolCall<'a> {
    #[allow(dead_code)]
    id: &'a str,
    tool: &'a str,
    args: Option<Cow<'a, Value>>,
    timestamp: u64,
}

fn object_args<'a>(value: Option<&'a Value>) -> Option<Cow<'a, Value>> {
    let value = value?;
    if value.is_object() {
        return Some(Cow::Borrowed(value));
    }
    let text = value.as_str()?;
    if text.trim().is_empty() {
        return None;
    }
    let parsed: Value = serde_json::from_str(text).ok()?;
    parsed.is_object().then_some(Cow::Owned(parsed))
}

/// `messageEventsToInteractionMessages`：工具执行卡聚合 + thinking 合并 + play 卡独立。
pub fn message_events_to_interaction_messages<'a>(events: &[&'a TranscriptEvent]) -> Vec<Value> {
    let mut messages: Vec<Value> = Vec::with_capacity(events.len() / 2 + 1);
    // 调用配对表：键与行内字符串/对象均借用事件（请求 id + 调用 id → 调用块）。
    let mut tool_calls: HashMap<(&'a str, &'a str), RestoredToolCall<'a>> = HashMap::new();
    // use_skill 调用轮的 thinking 不还原（restore.ts requestIdsUsingSkill）；
    // 1774 号：无 use_skill 时 HashSet 保持 0 容量零堆分配。
    let mut skill_request_ids: HashSet<&'a str> = HashSet::new();
    for event in events.iter().copied() {
        let Some(reference) = as_message_ref(event) else {
            continue;
        };
        if reference.role != "assistant" {
            continue;
        }
        if content_blocks(reference.message).iter().any(|block| {
            block.get("type").and_then(Value::as_str) == Some("toolCall")
                && block.get("name").and_then(Value::as_str) == Some("use_skill")
        }) {
            skill_request_ids.insert(reference.request_id);
        }
    }

    let mut pending_tool_executions: Vec<Value> = Vec::new();
    let mut pending_thinking: Vec<String> = Vec::new();
    let mut active_request_id: Option<&str> = None;

    // 独立卡判定：fork 写入的互动叙事工具（play_* 完成）与 2.0 写入的沉浸场景
    // （`details.presentation`）——两形态的结果卡都不挂到前文助手消息上。
    let has_completed_play_tool = |executions: &[Value]| {
        executions.iter().any(|execution| {
            (execution["status"] == "completed"
                && ["play_start", "play_step", "play_revise"]
                    .iter()
                    .any(|tool| execution["tool"] == *tool))
                || is_completed_immersive_scene(execution)
        })
    };

    for event in events.iter().copied() {
        let Some(reference) = as_message_ref(event) else {
            continue;
        };
        if active_request_id != Some(reference.request_id) {
            active_request_id = Some(reference.request_id);
            pending_tool_executions.clear();
            pending_thinking.clear();
        }

        if reference.role == "assistant" && is_object(reference.message) {
            // 记住 toolCall 块（供 toolResult 配对）
            for block in content_blocks(reference.message) {
                if block.get("type").and_then(Value::as_str) != Some("toolCall") {
                    continue;
                }
                let Some(id) = block.get("id").and_then(Value::as_str) else {
                    continue;
                };
                if id.is_empty() {
                    continue;
                }
                let tool = block
                    .get("name")
                    .and_then(Value::as_str)
                    .filter(|n| !n.is_empty())
                    .unwrap_or("tool");
                if is_protocol_tool(tool) {
                    continue;
                }
                let args = object_args(block.get("arguments"));
                tool_calls.insert(
                    (reference.request_id, id),
                    RestoredToolCall {
                        id,
                        tool,
                        args,
                        timestamp: reference.timestamp,
                    },
                );
            }

            let is_skill_request =
                !skill_request_ids.is_empty() && skill_request_ids.contains(reference.request_id);
            let msg_content = reference.message.get("content").unwrap_or(&Value::Null);
            let current_thinking = if is_skill_request {
                None
            } else {
                thinking_from_content(msg_content)
            };
            let has_text = has_non_empty_text(msg_content);
            let legacy_tool_executions = reference.legacy_tool_executions;
            let has_legacy_display = current_thinking.is_some()
                || reference.completion.is_some()
                || (!is_skill_request && reference.legacy_thinking.is_some())
                || legacy_tool_executions
                    .map(|execs| !execs.is_empty())
                    .unwrap_or(false);
            if !pending_tool_executions.is_empty()
                && !has_completed_play_tool(&pending_tool_executions)
                && !has_text
                && current_thinking.is_none()
                && !has_tool_call_content(reference.message)
                && !has_legacy_display
            {
                // 空收尾 assistant 消息只闭合模型轮；非 play 工具结果保持 pending 挂到前文
                continue;
            }

            // 2.0 收尾协议：`display.completion.message` 是作者可见答复，优先于
            // 正文块（该形态正文恒空）。
            let completion_message = reference
                .completion
                .and_then(|completion| completion.get("message"))
                .and_then(Value::as_str);
            let suppress_text = has_completed_play_tool(&pending_tool_executions);
            // 1774 号：单次提取正文并直接移入目标（content 或 suppressed thinking），零 clone。
            let (content, suppressed_text): (String, Option<Cow<'_, str>>) =
                match completion_message {
                    Some(message) => (
                        message.to_string(),
                        suppress_text.then_some(Cow::Borrowed(message)),
                    ),
                    None if suppress_text => (
                        String::new(),
                        Some(Cow::Owned(text_from_content(msg_content))),
                    ),
                    None => (text_from_content(msg_content), None),
                };
            let thinking = if is_skill_request
                || (pending_thinking.is_empty()
                    && current_thinking.is_none()
                    && reference.legacy_thinking.is_none()
                    && suppressed_text.is_none())
            {
                None
            } else {
                join_thinking_strs(
                    pending_thinking
                        .iter()
                        .map(String::as_str)
                        .chain(current_thinking.as_deref())
                        .chain(reference.legacy_thinking)
                        .chain(suppressed_text.as_deref()),
                )
            };
            // 工具卡直接移入消息（1671 号：此前先 clone 一份、`json!` 再深克隆
            // 一份）。能走到这里的分支里 pending 非空 ⇔ 消息必然发出（下方两处早退
            // 都以 `!has_tools` 为条件），移走不影响「空收尾保持 pending」的语义。
            let tool_executions: Option<Vec<Value>> = if !pending_tool_executions.is_empty() {
                Some(std::mem::take(&mut pending_tool_executions))
            } else {
                legacy_tool_executions.cloned()
            };
            let has_tools = tool_executions
                .as_ref()
                .map(|t| !t.is_empty())
                .unwrap_or(false);
            if content.is_empty() && thinking.is_none() && !has_tools {
                if has_tool_call_content(reference.message) {
                    if let Some(thought) = current_thinking {
                        pending_thinking.push(thought);
                    }
                }
                continue;
            }
            if content.is_empty() && !has_tools {
                continue;
            }
            // 消息对象手工装配：正文 / 思考 / 工具卡移入，不经 `json!` 克隆。
            let mut message = serde_json::Map::new();
            message.insert("role".into(), Value::String("assistant".into()));
            message.insert("content".into(), Value::String(content));
            message.insert("timestamp".into(), Value::from(reference.timestamp));
            let obj = &mut message;
            if let Some(thinking) = thinking {
                obj.insert("thinking".into(), Value::String(thinking));
            }
            if has_tools {
                obj.insert(
                    "toolExecutions".into(),
                    Value::Array(tool_executions.unwrap_or_default()),
                );
            }
            messages.push(Value::Object(message));
            pending_tool_executions.clear();
            pending_thinking.clear();
            continue;
        }

        if reference.role == "toolResult" {
            let raw = reference.message;
            if !is_object(raw) {
                continue;
            }
            let tool_call_id = raw
                .get("toolCallId")
                .and_then(Value::as_str)
                .or(reference.tool_call_id)
                .unwrap_or("");
            if tool_call_id.is_empty() {
                continue;
            }
            let call = tool_calls.get(&(reference.request_id, tool_call_id));
            let tool = raw
                .get("toolName")
                .and_then(Value::as_str)
                .filter(|t| !t.is_empty())
                .or_else(|| call.map(|c| c.tool))
                .unwrap_or("tool");
            // 2.0 动作授权工具名 `能力域__动作` 取动作段（fork 自有工具名无前缀，
            // 原样接管；TS `toolExecutionFromResult` 同款剥离）。整段借用事件里的
            // 串，不复制。
            let action = match tool.find("__") {
                Some(index) => &tool[index + 2..],
                None => tool,
            };
            let args_ref = call.and_then(|c| c.args.as_deref());
            let agent = if action == "sub_agent" {
                args_ref
                    .and_then(|a| a.get("agent"))
                    .and_then(Value::as_str)
            } else {
                None
            };
            let text = text_from_content_trimmed(raw.get("content").unwrap_or(&Value::Null));
            let is_error = raw.get("isError") == Some(&Value::Bool(true));
            let expired_skill = action == "use_skill";
            let label = if action == "sub_agent" {
                agent.map(agent_label).unwrap_or("sub_agent")
            } else {
                tool_label(action)
            };
            let mut obj = serde_json::Map::new();
            obj.insert("id".into(), Value::String(tool_call_id.to_string()));
            obj.insert("tool".into(), Value::String(action.to_string()));
            obj.insert(
                "status".into(),
                Value::String(if is_error { "error" } else { "completed" }.into()),
            );
            obj.insert(
                "startedAt".into(),
                Value::from(call.map(|c| c.timestamp).unwrap_or(reference.timestamp)),
            );
            obj.insert("completedAt".into(), Value::from(reference.timestamp));
            obj.insert("label".into(), Value::String(label.to_string()));
            if let Some(agent) = agent {
                obj.insert("agent".into(), Value::String(agent.to_string()));
            }
            if let Some(args) = args_ref {
                obj.insert("args".into(), args.clone());
            }
            // 读面不二次截断：结果上限由写入点定（fork 写入 ≤2000/错误 ≤500；
            // 2.0 写入由各工具自定）。此前读面再裁 200/500 且无省略号——重载后的
            // 历史比同轮实时流（≤2000）短，与 Node 腿（不裁）读同一份 transcript
            // 也不同长（TS `toolExecutionFromResult` 同口径）。
            if is_error {
                let error = if text.is_empty() {
                    "Tool execution failed".to_string()
                } else {
                    text
                };
                obj.insert("error".into(), Value::String(error));
            } else if expired_skill {
                obj.insert(
                    "result".into(),
                    Value::String(EXPIRED_SKILL_RESULT_TEXT.to_string()),
                );
                obj.insert("details".into(), json!({ "kind": "skill_expired" }));
            } else {
                if !text.is_empty() {
                    obj.insert("result".into(), Value::String(text));
                }
                if let Some(details) = raw.get("details") {
                    obj.insert("details".into(), details.clone());
                }
            }
            pending_tool_executions.push(Value::Object(obj));
            continue;
        }

        // user / system
        pending_tool_executions.clear();
        pending_thinking.clear();
        if reference.role != "user" && reference.role != "system" {
            continue;
        }
        // 2.0 带附件输入以 `display.userInput` 为作者可见正文（附件清单随文）。
        let content = if reference.role == "user" {
            match reference.user_input {
                Some(user_input) => user_input_content(user_input),
                None => text_from_content(reference.message.get("content").unwrap_or(&Value::Null)),
            }
        } else {
            text_from_content(reference.message.get("content").unwrap_or(&Value::Null))
        };
        if !content.is_empty() {
            let mut msg = serde_json::Map::new();
            msg.insert("role".into(), Value::String(reference.role.to_string()));
            msg.insert("content".into(), Value::String(content));
            msg.insert("timestamp".into(), Value::from(reference.timestamp));
            messages.push(Value::Object(msg));
        }
    }

    // 尾部 pending 工具卡挂到最后一条 assistant 消息
    if !pending_tool_executions.is_empty() {
        let thinking = join_thinking_strs(pending_thinking.iter().map(String::as_str));
        let timestamp = pending_tool_executions
            .iter()
            .map(|execution| {
                execution["completedAt"]
                    .as_u64()
                    .unwrap_or(0)
                    .max(execution["startedAt"].as_u64().unwrap_or(0))
            })
            .max()
            .unwrap_or(0);
        let attach_to_last = messages
            .last()
            .is_some_and(|last| last["role"] == "assistant");
        if attach_to_last {
            let obj = messages.last_mut().unwrap().as_object_mut().unwrap();
            if let Some(thinking) = thinking {
                let merged = join_thinking_strs(
                    obj.get("thinking")
                        .and_then(Value::as_str)
                        .into_iter()
                        .chain(std::iter::once(thinking.as_str())),
                );
                if let Some(merged) = merged {
                    obj.insert("thinking".into(), Value::String(merged));
                }
            }
            if let Some(Value::Array(tools)) = obj.get_mut("toolExecutions") {
                tools.extend(pending_tool_executions);
            } else {
                obj.insert(
                    "toolExecutions".into(),
                    Value::Array(pending_tool_executions),
                );
            }
        } else {
            let mut obj = serde_json::Map::new();
            obj.insert("role".into(), Value::String("assistant".into()));
            obj.insert("content".into(), Value::String(String::new()));
            if let Some(thinking) = thinking {
                obj.insert("thinking".into(), Value::String(thinking));
            }
            obj.insert(
                "toolExecutions".into(),
                Value::Array(pending_tool_executions),
            );
            obj.insert("timestamp".into(), Value::from(timestamp));
            messages.push(Value::Object(obj));
        }
    }

    messages
}

/// `firstUserMessageTitle`（restore 版）：首条 user 消息裁 ≤20 字单行。
fn first_user_message_title(messages: &[Value]) -> Option<String> {
    for message in messages {
        if message.get("role").and_then(Value::as_str) != Some("user") {
            continue;
        }
        let content = message.get("content").and_then(Value::as_str).unwrap_or("");
        let one_line = collapse_whitespace(content.trim());
        if one_line.is_empty() {
            return None;
        }
        return Some(truncate_with_ellipsis(&one_line, 20));
    }
    None
}

fn collapse_whitespace(value: &str) -> String {
    value.split_whitespace().collect::<Vec<_>>().join(" ")
}

/// `slice(0, 20) + "…"`（UTF-16 码元计数）。
fn truncate_with_ellipsis(value: &str, max_units: usize) -> String {
    if value.encode_utf16().count() <= max_units {
        return value.to_string();
    }
    let mut units = 0usize;
    let mut out = String::new();
    for ch in value.chars() {
        let ch_units = ch.len_utf16();
        if units + ch_units > max_units {
            break;
        }
        out.push(ch);
        units += ch_units;
    }
    format!("{out}…")
}

/// `deriveBookSessionFromTranscript`：事件流 → BookSession（元数据折叠 + 消息重建）。
pub async fn derive_book_session_from_transcript(
    project_root: &Path,
    session_id: &str,
) -> Option<BookSession> {
    let events = read_transcript_events(project_root, session_id).await;
    if events.is_empty() {
        return None;
    }

    let created = events
        .iter()
        .find(|event| matches!(event, TranscriptEvent::SessionCreated { .. }));
    let (mut book_id, mut session_kind, mut play_mode, mut title, created_at, mut updated_at) =
        match created {
            Some(TranscriptEvent::SessionCreated {
                book_id,
                session_kind,
                play_mode,
                title,
                created_at,
                updated_at,
                ..
            }) => (
                book_id.clone(),
                *session_kind,
                *play_mode,
                title.clone(),
                *created_at,
                *updated_at,
            ),
            _ => {
                // TS：createdAt = events[0]?.timestamp ?? Date.now()；
                // updatedAt 初始 = events[last].timestamp ?? createdAt（后续与活动时间取最大）
                let now = crate::interaction::session::utc_now_ms();
                let created_at = events.first().map(other_timestamp).unwrap_or(now);
                let updated_at = events.last().map(other_timestamp).unwrap_or(created_at);
                (None, None, None, None, created_at, updated_at)
            }
        };

    // latestActivityTimestamp：session_created/metadata_updated 的 updatedAt 与全部 timestamp 取最大
    let mut latest = updated_at;
    for event in &events {
        let activity = match event {
            TranscriptEvent::SessionCreated { updated_at, .. }
            | TranscriptEvent::SessionMetadataUpdated { updated_at, .. } => *updated_at,
            other => other_timestamp(other),
        };
        latest = latest.max(activity);
    }
    updated_at = updated_at.max(latest);

    for event in &events {
        if let TranscriptEvent::SessionMetadataUpdated {
            book_id: event_book_id,
            session_kind: event_kind,
            play_mode: event_play_mode,
            title: event_title,
            updated_at: event_updated_at,
            ..
        } = event
        {
            if let Some(book) = event_book_id {
                book_id = Some(book.clone());
            }
            if let Some(kind) = event_kind {
                session_kind = Some(*kind);
            }
            if let Some(mode) = event_play_mode {
                play_mode = Some(*mode);
            }
            if let Some(event_title) = event_title {
                title = Some(event_title.clone());
            }
            updated_at = updated_at.max(*event_updated_at);
        }
    }

    // R36 树化（636 号）：对话消息取 active 路径（元数据保持全局扫描）。链是
    // 引用向量，直接交给已提交过滤（1671 号：此前深克隆整条链）。
    let chain = active_chain_events(&events);
    let committed = committed_message_events(&chain, None);
    let messages = message_events_to_interaction_messages(&committed);
    if title.is_none() {
        title = first_user_message_title(&messages);
    }

    Some(BookSession {
        session_id: session_id.to_string(),
        book_id,
        session_kind,
        play_mode,
        title,
        messages,
        // head/branchCount 随 derive 透出（GET 详情与列表共用，恒带键对齐
        // TS）；branch_moved 不入链，计数按全事件流。
        head: transcript_head(events.iter()),
        branch_count: events
            .iter()
            .filter(|event| matches!(event, TranscriptEvent::BranchMoved { .. }))
            .count() as u64,
        created_at,
        updated_at,
    })
}

fn other_timestamp(event: &TranscriptEvent) -> u64 {
    match event {
        TranscriptEvent::SessionCreated { timestamp, .. }
        | TranscriptEvent::SessionMetadataUpdated { timestamp, .. }
        | TranscriptEvent::RequestStarted { timestamp, .. }
        | TranscriptEvent::RequestCommitted { timestamp, .. }
        | TranscriptEvent::RequestFailed { timestamp, .. }
        | TranscriptEvent::Message { timestamp, .. }
        | TranscriptEvent::Compaction { timestamp, .. }
        | TranscriptEvent::BranchMoved { timestamp, .. }
        | TranscriptEvent::RequestDelivery { timestamp, .. } => *timestamp,
    }
}

/// 旧版 `.json` 会话读取（zod parse 宽松等价：结构不符 → None）。
pub async fn read_legacy_book_session(
    project_root: &Path,
    session_id: &str,
) -> Option<BookSession> {
    let raw = tokio::fs::read_to_string(legacy_book_session_path(project_root, session_id))
        .await
        .ok()?;
    serde_json::from_str::<BookSession>(&raw).ok()
}

/// `migrateLegacyBookSessionToTranscript`：旧消息 → session_created + request 事件。
pub async fn migrate_legacy_book_session_to_transcript(project_root: &Path, session: &BookSession) {
    append_transcript_events(project_root, &session.session_id, |events, next_seq| {
        if !events.is_empty() {
            return Vec::new();
        }
        let mut seq = next_seq + 2; // session_created + request_started
        let request_id = format!("legacy-{}", uuid::Uuid::new_v4());
        let mut transcript_events = Vec::new();
        let mut parent_uuid: Option<String> = None;
        for legacy_message in &session.messages {
            let uuid = uuid::Uuid::new_v4().to_string();
            let role = legacy_message.get("role").and_then(Value::as_str).unwrap_or("user");
            let timestamp = legacy_message
                .get("timestamp")
                .and_then(Value::as_u64)
                .unwrap_or(crate::interaction::session::utc_now_ms());
            let message = if role == "assistant" {
                json!({
                    "role": "assistant",
                    "content": [{ "type": "text", "text": legacy_message.get("content").and_then(Value::as_str).unwrap_or("") }],
                    "api": "anthropic-messages",
                    "provider": "legacy",
                    "model": "unknown",
                    "usage": { "input": 0, "output": 0, "cacheRead": 0, "cacheWrite": 0, "totalTokens": 0,
                               "cost": { "input": 0, "output": 0, "cacheRead": 0, "cacheWrite": 0, "total": 0 } },
                    "stopReason": "stop",
                    "timestamp": timestamp,
                })
            } else {
                json!({
                    "role": role,
                    "content": legacy_message.get("content").and_then(Value::as_str).unwrap_or(""),
                    "timestamp": timestamp,
                })
            };
            transcript_events.push(TranscriptEvent::Message {
                parent_seq: None,
                version: 1,
                session_id: session.session_id.clone(),
                request_id: request_id.clone(),
                uuid: uuid.clone(),
                parent_uuid: parent_uuid.clone(),
                seq,
                timestamp,
                role: role.to_string(),
                pi_turn_index: None,
                tool_call_id: None,
                source_tool_assistant_uuid: None,
                display: None,
                visibility: None,
                message,
            });
            parent_uuid = Some(uuid);
            seq += 1;
        }
        let mut out = vec![
            TranscriptEvent::SessionCreated {
                parent_seq: None,
                version: 1,
                session_id: session.session_id.clone(),
                seq: next_seq,
                timestamp: session.created_at,
                book_id: session.book_id.clone(),
                session_kind: session.session_kind,
                play_mode: session.play_mode,
                title: session.title.clone(),
                created_at: session.created_at,
                updated_at: session.updated_at,
            },
            TranscriptEvent::RequestStarted {
                parent_seq: None,
                version: 1,
                session_id: session.session_id.clone(),
                seq: next_seq + 1,
                timestamp: session.updated_at,
                request_id: request_id.clone(),
                session_kind: session.session_kind,
                input: String::new(),
            },
        ];
        out.extend(transcript_events);
        out.push(TranscriptEvent::RequestCommitted {
            parent_seq: None,
            version: 1,
            session_id: session.session_id.clone(),
            seq,
            timestamp: crate::interaction::session::utc_now_ms(),
            request_id,
        });
        out
    })
    .await;
}

// ── agent 消息重放（68 号：restore.ts 后半） ─────────────────────

use crate::llm::provider::{LLMMessage, LLMRole};

const MAX_RESTORED_DIALOGUE_MESSAGES: usize = 12;
const MAX_RESTORED_TOOL_SUMMARY_ITEMS: usize = 8;

pub const RESTORED_HISTORY_BOUNDARY_ZH: &str = "[已完成的历史上下文]\n以上是已经完成并提交的历史上下文，只能用于回忆，不代表当前轮已经执行了动作。\n当前轮必须优先遵循用户接下来输入的最新指令；如果最新输入是提问、讨论或确认，直接回答，不要因为历史工具结果跳过判断或继续执行旧动作。";
pub const RESTORED_HISTORY_BOUNDARY_EN: &str = "[Completed history context]\nThe messages above are completed and committed history. Use them only as memory; they do not mean any action has already run in the current turn.\nFor the current turn, prioritize the next user instruction. If it is a question, discussion, or confirmation, answer directly instead of continuing an old tool action.";

fn system_llm_message(content: String, timestamp: u64) -> LLMMessage {
    let _ = timestamp;
    LLMMessage {
        role: LLMRole::System,
        content,
        tool_calls: None,
        tool_call_id: None,
    }
}

/// event.message 为 object 判定 + 取值。
fn event_message(event: &TranscriptEvent) -> Option<&Value> {
    match event {
        TranscriptEvent::Message { message, .. } if message.is_object() => Some(message),
        _ => None,
    }
}

/// `buildHistoricalToolSummary`：全部已提交轮的工具动作摘要（system 消息，
/// 最近 8 条；行格式 `- {tool}:{agent} {status} — {180 截断文本}`）。
fn build_historical_tool_summary(
    events: &[&TranscriptEvent],
    session_kind: Option<&str>,
) -> Option<LLMMessage> {
    let request_kinds: HashMap<&str, Option<&str>> = events
        .iter()
        .filter_map(|event| match event {
            TranscriptEvent::RequestStarted {
                request_id,
                session_kind,
                ..
            } => Some((request_id.as_str(), session_kind.map(|k| k.as_str()))),
            _ => None,
        })
        .collect();
    let committed = committed_message_events(events, session_kind);

    // assistant toolCall 块 → "{requestId}\0{id}" 索引（tool 名 + agent 参数）。
    let mut calls: HashMap<String, (String, Option<String>)> = HashMap::new();
    let mut summaries: Vec<(u64, String)> = Vec::new();
    let mut latest_timestamp = 0u64;

    for event in &committed {
        let (request_id, role, timestamp) = match event {
            TranscriptEvent::Message {
                request_id,
                role,
                timestamp,
                ..
            } => (request_id.as_str(), role.as_str(), *timestamp),
            _ => continue,
        };
        // TS 摘要循环对 kind 不匹配（含 legacy 无 kind）一律跳过——与
        // committedMessageEvents 的 legacy 放行相反，逐字对齐。
        let request_kind = request_kinds.get(request_id).copied().flatten();
        if session_kind.is_some() && request_kind != session_kind {
            continue;
        }
        let Some(raw) = event_message(event) else {
            continue;
        };

        if role == "assistant" {
            for block in content_blocks(raw) {
                if block.get("type").and_then(Value::as_str) != Some("toolCall") {
                    continue;
                }
                let Some(id) = block
                    .get("id")
                    .and_then(Value::as_str)
                    .filter(|s| !s.is_empty())
                else {
                    continue;
                };
                let tool = block
                    .get("name")
                    .and_then(Value::as_str)
                    .filter(|s| !s.is_empty())
                    .unwrap_or("tool");
                let agent = block
                    .get("arguments")
                    .and_then(|args| args.get("agent"))
                    .and_then(Value::as_str)
                    .map(String::from);
                calls.insert(format!("{request_id}\0{id}"), (tool.to_string(), agent));
            }
            continue;
        }
        if role != "toolResult" {
            continue;
        }
        let tool_call_id = raw
            .get("toolCallId")
            .and_then(Value::as_str)
            .map(str::to_string)
            .or_else(|| match event {
                TranscriptEvent::Message { tool_call_id, .. } => tool_call_id.clone(),
                _ => None,
            })
            .unwrap_or_default();
        let call = calls.get(&format!("{request_id}\0{tool_call_id}"));
        let tool = raw
            .get("toolName")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
            .map(str::to_string)
            .or_else(|| call.map(|(tool, _)| tool.clone()))
            .unwrap_or_else(|| "tool".to_string());
        let agent = call.and_then(|(_, agent)| agent.clone());
        let status = if raw.get("isError") == Some(&Value::Bool(true)) {
            "failed"
        } else {
            "completed"
        };
        let text = if tool == "use_skill" {
            "expired; instructions are not active for later turns".to_string()
        } else {
            // `\s+` → " " 折叠 + trim（JS 正则 \s 含全角空格；Rust 按空白折叠）。
            let folded: String = text_from_content(raw.get("content").unwrap_or(&Value::Null))
                .split_whitespace()
                .collect::<Vec<_>>()
                .join(" ");
            truncate_utf16_ellipsis(&folded, 180)
        };
        let line = format!(
            "- {tool}{agent_part} {status}{trimmed_part}",
            agent_part = agent
                .as_deref()
                .map(|a| format!(":{a}"))
                .unwrap_or_default(),
            trimmed_part = if text.is_empty() {
                String::new()
            } else {
                format!(" — {text}")
            },
        );
        summaries.push((timestamp, line));
        latest_timestamp = latest_timestamp.max(timestamp);
    }

    if summaries.is_empty() {
        return None;
    }
    let latest: Vec<String> = summaries
        .iter()
        .rev()
        .take(MAX_RESTORED_TOOL_SUMMARY_ITEMS)
        .rev()
        .map(|(_, line)| line.clone())
        .collect();
    let mut content = String::from("[历史状态摘要]\n以下是已经完成的历史工具动作摘要，只说明当前状态；不是当前用户的新指令，也不表示本轮已经执行。");
    for line in latest {
        content.push('\n');
        content.push_str(&line);
    }
    Some(system_llm_message(content, latest_timestamp))
}

/// `text.slice(0, 180) + "..."`（UTF-16 码元计数，超长补省略号）。
fn truncate_utf16_ellipsis(text: &str, limit: usize) -> String {
    if text.encode_utf16().count() <= limit {
        return text.to_string();
    }
    let mut out = String::new();
    let mut units = 0usize;
    for ch in text.chars() {
        let ch_units = ch.len_utf16();
        if units + ch_units > limit {
            break;
        }
        out.push(ch);
        units += ch_units;
    }
    out.push_str("...");
    out
}

/// `textOnlyAgentMessage`：user/system 取纯文本；assistant 取非空文本块拼接。
fn text_only_agent_message(event: &TranscriptEvent) -> Option<LLMMessage> {
    let (role, timestamp, raw) = match event {
        TranscriptEvent::Message {
            role,
            timestamp,
            message,
            ..
        } => (role.as_str(), *timestamp, message),
        _ => return None,
    };
    if role == "toolResult" {
        return None;
    }
    if role == "user" || role == "system" {
        let content = text_from_content(raw.get("content").unwrap_or(&Value::Null));
        return (!content.trim().is_empty()).then(|| LLMMessage {
            role: if role == "user" {
                LLMRole::User
            } else {
                LLMRole::System
            },
            content,
            tool_calls: None,
            tool_call_id: None,
        });
    }
    if role == "assistant" {
        let texts: Vec<&str> = content_blocks(raw)
            .iter()
            .filter(|block| block.get("type").and_then(Value::as_str) == Some("text"))
            .filter_map(|block| {
                block
                    .get("text")
                    .and_then(Value::as_str)
                    .filter(|text| !text.trim().is_empty())
            })
            .collect();
        if texts.is_empty() {
            return None;
        }
        return Some(LLMMessage {
            role: LLMRole::Assistant,
            content: texts.join("\n"),
            tool_calls: None,
            tool_call_id: None,
        });
    }
    let _ = timestamp;
    None
}

/// 带 toolCall/toolResult 活动的请求 id 集（`requestIdsWithToolActivity`）。
fn request_ids_with_tool_activity<'e>(events: &[&'e TranscriptEvent]) -> HashSet<&'e str> {
    let mut ids = HashSet::new();
    for event in events {
        let (request_id, role) = match event {
            TranscriptEvent::Message {
                request_id, role, ..
            } => (request_id.as_str(), role.as_str()),
            _ => continue,
        };
        if role == "toolResult" {
            ids.insert(request_id);
            continue;
        }
        if let Some(raw) = event_message(event) {
            if content_blocks(raw)
                .iter()
                .any(|block| block.get("type").and_then(Value::as_str) == Some("toolCall"))
            {
                ids.insert(request_id);
            }
        }
    }
    ids
}

/// 恢复对话扫描（R32a，553 号）：committed 消息 + 平行 uuid + 压缩窗口。
/// 窗口应用语义与 TS `restoreCommittedDialogueScan` 同构：取 seq 最大的
/// compaction 事件，对话只回放 `first_kept_uuid` 起（含）的 committed 消息；
/// 定位 uuid 找不到（损坏/跨版本清理）时忽略该 compaction 的安全网一致。
pub struct CommittedDialogueScan<'a> {
    pub messages: Vec<LLMMessage>,
    pub uuids: Vec<String>,
    pub active_compaction: Option<TranscriptEvent>,
    /// 窗口化后的事件流（工具历史摘要基于它，避免复述已压缩掉的旧动作）——
    /// 入参事件的引用，不克隆。
    pub windowed_events: Vec<&'a TranscriptEvent>,
}

pub fn restore_committed_dialogue_scan<'a>(
    raw_events: &'a [TranscriptEvent],
    session_kind: Option<&str>,
) -> CommittedDialogueScan<'a> {
    // R36 树化（636 号）：入口先做 active 链过滤——恢复只看 root→head 路径上
    // 的事件，弃用分支整体剪除；纯 legacy 文件过滤退化为全量（零行为变更）。
    // compaction 随链生效：分支各自的压缩边界互不污染（546 施工图 §3.4）。
    // 链与窗口化都是引用（1671 号：此前把整条链与窗口化结果各深克隆一遍）。
    let chain = active_chain_events(raw_events);
    let events: &[&TranscriptEvent] = &chain;
    let mut active_compaction: Option<&'a TranscriptEvent> = None;
    for event in events.iter().copied() {
        if matches!(event, TranscriptEvent::Compaction { .. }) {
            active_compaction = Some(event);
        }
    }

    let mut committed = committed_message_events(events, session_kind);
    if let Some(TranscriptEvent::Compaction {
        first_kept_uuid, ..
    }) = active_compaction
    {
        let kept_index = first_kept_uuid.as_deref().and_then(|target| {
            committed
                .iter()
                .position(|event| event.message_uuid() == Some(target))
        });
        match kept_index {
            Some(index) => {
                // 原地丢弃 [0..index)（split_off 语义相反：保留前缀返回尾部）。
                committed.drain(..index);
            }
            // firstKeptUuid=null → 无保留段（全部窗口化掉）。
            None if first_kept_uuid.is_none() => committed.clear(),
            // 坏 uuid 安全网：忽略该 compaction，全量恢复。
            None => active_compaction = None,
        }
    }

    let windowed_events: Vec<&TranscriptEvent> = events
        .iter()
        .copied()
        .filter(|event| {
            !matches!(event, TranscriptEvent::Message { .. })
                || committed.iter().any(|kept| std::ptr::eq(*kept, *event))
        })
        .collect();

    let tool_request_ids = request_ids_with_tool_activity(&committed);
    let request_kinds: HashMap<&str, Option<&str>> = events
        .iter()
        .copied()
        .filter_map(|event| match event {
            TranscriptEvent::RequestStarted {
                request_id,
                session_kind,
                ..
            } => Some((request_id.as_str(), session_kind.map(|k| k.as_str()))),
            _ => None,
        })
        .collect();

    let mut pairs: Vec<(LLMMessage, String)> = Vec::new();
    for event in committed {
        let request_id = event.message_request_id().unwrap_or("");
        if tool_request_ids.contains(request_id) {
            // legacy（请求无 kind）轮的 user 原话保留。
            let is_legacy_user = session_kind.is_some()
                && request_kinds.get(request_id).copied().flatten().is_none()
                && matches!(event, TranscriptEvent::Message { role, .. } if role == "user");
            if !is_legacy_user {
                continue;
            }
        }
        if let (Some(message), Some(uuid)) = (text_only_agent_message(event), event.message_uuid())
        {
            pairs.push((message, uuid.to_string()));
        }
    }

    let (messages, uuids): (Vec<LLMMessage>, Vec<String>) = pairs.into_iter().unzip();
    CommittedDialogueScan {
        messages,
        uuids,
        active_compaction: active_compaction.cloned(),
        windowed_events,
    }
}

/// `restoreAgentMessagesFromTranscript`：`[压缩摘要?] + [工具摘要?] + 最近 12
/// 条 text-only 对话`。带工具活动的轮次不回放（历史工具语义已折叠进摘要；
/// legacy 无 kind 轮的 user 原话保留为对话记忆）。R32a：压缩条目在场时对话
/// 从 firstKeptUuid 起，头部注入压缩摘要 system 消息。
pub async fn restore_agent_messages_from_transcript(
    project_root: &Path,
    session_id: &str,
    session_kind: Option<&str>,
) -> Vec<LLMMessage> {
    let events = read_transcript_events(project_root, session_id).await;
    restore_agent_messages_from_transcript_sync(&events, session_kind)
}

/// 同步变体（事件已在手；挂接压缩后复扫免二次 IO）。
pub fn restore_agent_messages_from_transcript_sync(
    events: &[TranscriptEvent],
    session_kind: Option<&str>,
) -> Vec<LLMMessage> {
    let scan = restore_committed_dialogue_scan(events, session_kind);
    let summary = build_historical_tool_summary(&scan.windowed_events, session_kind);
    let mut dialogue = scan.messages;
    if dialogue.len() > MAX_RESTORED_DIALOGUE_MESSAGES {
        dialogue.drain(..dialogue.len() - MAX_RESTORED_DIALOGUE_MESSAGES);
    }

    let mut out = Vec::new();
    if let Some(TranscriptEvent::Compaction {
        summary: compaction_summary,
        timestamp,
        ..
    }) = scan.active_compaction
    {
        out.push(system_llm_message(
            format!(
                "[历史对话摘要]\n以下是更早对话的结构化摘要（会话压缩生成）；它概述此前进展，不是当前用户的新指令。\n{compaction_summary}"
            ),
            timestamp,
        ));
    }
    if let Some(summary) = summary {
        out.push(summary);
    }
    out.extend(dialogue);
    out
}

/// `appendRestoredHistoryBoundary`：历史尾部追加边界 system 消息（语言区分）。
pub fn append_restored_history_boundary(
    messages: Vec<LLMMessage>,
    language: &str,
) -> Vec<LLMMessage> {
    if messages.is_empty() {
        return messages;
    }
    let mut out = messages;
    out.push(system_llm_message(
        if language == "en" {
            RESTORED_HISTORY_BOUNDARY_EN.to_string()
        } else {
            RESTORED_HISTORY_BOUNDARY_ZH.to_string()
        },
        0,
    ));
    out
}

#[cfg(test)]
mod restore_agent_tests {
    use super::*;
    use crate::interaction::session_transcript::TranscriptEvent;

    /// 事件向量 → 引用切片（`build_historical_tool_summary` 的入参形态）。
    fn refs(events: &[TranscriptEvent]) -> Vec<&TranscriptEvent> {
        events.iter().collect()
    }

    fn msg_event(seq: u64, request_id: &str, role: &str, message: Value) -> TranscriptEvent {
        TranscriptEvent::Message {
            parent_seq: None,
            version: 1,
            session_id: "s".into(),
            request_id: request_id.into(),
            uuid: format!("u{seq}"),
            parent_uuid: None,
            seq,
            timestamp: 1000 + seq,
            role: role.into(),
            pi_turn_index: None,
            tool_call_id: None,
            source_tool_assistant_uuid: None,
            display: None,
            visibility: None,
            message,
        }
    }

    fn started(seq: u64, request_id: &str, kind: Option<&str>) -> TranscriptEvent {
        TranscriptEvent::RequestStarted {
            parent_seq: None,
            version: 1,
            session_id: "s".into(),
            seq,
            timestamp: 1000 + seq,
            request_id: request_id.into(),
            session_kind: kind.and_then(crate::interaction::session::SessionKind::parse),
            input: String::new(),
        }
    }

    fn committed(seq: u64, request_id: &str) -> TranscriptEvent {
        TranscriptEvent::RequestCommitted {
            parent_seq: None,
            version: 1,
            session_id: "s".into(),
            seq,
            timestamp: 1000 + seq,
            request_id: request_id.into(),
        }
    }

    /// 工具轮（user + assistant toolCall + toolResult）+ 对话轮（user + assistant）。
    fn fixture_events() -> Vec<TranscriptEvent> {
        vec![
            started(1, "r1", Some("chat")),
            msg_event(
                2,
                "r1",
                "user",
                json!({ "role": "user", "content": "看看设定文件" }),
            ),
            msg_event(
                3,
                "r1",
                "assistant",
                json!({
                    "role": "assistant",
                    "content": [
                        { "type": "toolCall", "id": "tc1", "name": "read", "arguments": { "path": "note.md" } },
                    ],
                }),
            ),
            msg_event(
                4,
                "r1",
                "toolResult",
                json!({
                    "role": "toolResult",
                    "toolCallId": "tc1",
                    "toolName": "read",
                    "content": [{ "type": "text", "text": "主角名叫林动。" }],
                }),
            ),
            committed(5, "r1"),
            started(6, "r2", Some("chat")),
            msg_event(
                7,
                "r2",
                "user",
                json!({ "role": "user", "content": "主角叫什么？" }),
            ),
            msg_event(
                8,
                "r2",
                "assistant",
                json!({
                    "role": "assistant",
                    "content": [{ "type": "text", "text": "主角名叫林动。" }],
                }),
            ),
            committed(9, "r2"),
        ]
    }

    #[test]
    fn tool_summary_folds_tool_activity_into_system_message() {
        let events = fixture_events();
        let summary = build_historical_tool_summary(&refs(&events), Some("chat")).unwrap();
        assert_eq!(summary.role, LLMRole::System);
        assert!(
            summary.content.starts_with("[历史状态摘要]"),
            "content: {}",
            summary.content
        );
        assert!(
            summary
                .content
                .contains("- read completed — 主角名叫林动。"),
            "content: {}",
            summary.content
        );
    }

    #[test]
    fn dialogue_replays_text_only_turns_and_drops_tool_turns() {
        let events = fixture_events();
        let restored = restore_agent_messages_from_transcript_sync(&events, Some("chat"));
        // summary（system）+ r2 user + r2 assistant；r1 工具轮不回放（user 也
        // 不保留——非 legacy，request_started 带 kind）。
        assert_eq!(restored.len(), 3);
        assert_eq!(restored[0].role, LLMRole::System);
        assert_eq!(restored[1].role, LLMRole::User);
        assert_eq!(restored[1].content, "主角叫什么？");
        assert_eq!(restored[2].role, LLMRole::Assistant);
        assert_eq!(restored[2].content, "主角名叫林动。");
    }

    #[test]
    fn legacy_user_words_survive_from_tool_turns() {
        let events = fixture_events();
        let mut events = events;
        // r1 改为 legacy（request_started 无 kind）：其 user 原话保留。
        events[0] = started(1, "r1", None);
        let restored = restore_agent_messages_from_transcript_sync(&events, Some("chat"));
        let user_texts: Vec<&str> = restored
            .iter()
            .filter(|m| m.role == LLMRole::User)
            .map(|m| m.content.as_str())
            .collect();
        assert!(
            user_texts.contains(&"看看设定文件"),
            "users: {user_texts:?}"
        );
    }

    #[test]
    fn kind_mismatched_turns_are_excluded() {
        let events = fixture_events();
        let mut events = events;
        // r2 标为 book kind：按 chat 过滤时被排除（committed 过滤语义）。
        events[5] = started(6, "r2", Some("book"));
        let restored = restore_agent_messages_from_transcript_sync(&events, Some("chat"));
        // 仅剩 summary（r1 的 toolResult 在摘要循环被 kind 过滤跳过？——
        // r1 是 chat：summary 有 read 行）。
        assert!(!restored.is_empty());
        assert!(!restored.iter().any(|m| m.content == "主角叫什么？"));
    }

    fn compaction_event(seq: u64, summary: &str, first_kept: Option<&str>) -> TranscriptEvent {
        TranscriptEvent::Compaction {
            parent_seq: None,
            version: 1,
            session_id: "s".into(),
            seq,
            timestamp: 2000,
            request_id: "cmp".into(),
            summary: summary.into(),
            first_kept_uuid: first_kept.map(|s| s.to_string()),
            tokens_before: 24_000,
            trigger: "threshold".into(),
        }
    }

    #[test]
    fn r32_compaction_window_applies_from_first_kept_uuid() {
        let mut events = Vec::new();
        let mut seq = 1u64;
        for i in 0..3 {
            let request_id = format!("r{i}");
            let start = seq;
            events.push(started(start, &request_id, Some("chat")));
            events.push(msg_event(
                start + 1,
                &request_id,
                "user",
                json!({ "role": "user", "content": format!("问{i}") }),
            ));
            events.push(msg_event(start + 2, &request_id, "assistant", json!({ "role": "assistant", "content": [{ "type": "text", "text": format!("答{i}") }] })));
            events.push(committed(start + 3, &request_id));
            seq += 4;
        }
        events.push(compaction_event(seq, "早期摘要", Some("u10")));
        let restored = restore_agent_messages_from_transcript_sync(&events, Some("chat"));
        // 头部压缩摘要 system + 保留段（u6=问2 起）。
        assert_eq!(restored.len(), 3);
        assert!(matches!(restored[0].role, LLMRole::System));
        assert!(restored[0].content.contains("[历史对话摘要]"));
        assert!(restored[0].content.contains("早期摘要"));
        assert_eq!(restored[1].content, "问2");
        assert_eq!(restored[2].content, "答2");
    }

    #[test]
    fn r32_compaction_null_kept_uuid_clears_dialogue() {
        let mut events = Vec::new();
        let start = 1;
        events.push(started(start, "r0", Some("chat")));
        events.push(msg_event(
            start + 1,
            "r0",
            "user",
            json!({ "role": "user", "content": "问0" }),
        ));
        events.push(committed(start + 2, "r0"));
        events.push(compaction_event(10, "全部摘要", None));
        let restored = restore_agent_messages_from_transcript_sync(&events, Some("chat"));
        assert_eq!(restored.len(), 1);
        assert!(restored[0].content.contains("全部摘要"));
    }

    #[test]
    fn r32_compaction_broken_uuid_falls_back_to_full_restore() {
        let mut events = Vec::new();
        let start = 1;
        events.push(started(start, "r0", Some("chat")));
        events.push(msg_event(
            start + 1,
            "r0",
            "user",
            json!({ "role": "user", "content": "问0" }),
        ));
        events.push(committed(start + 2, "r0"));
        events.push(compaction_event(10, "坏锚摘要", Some("missing-uuid")));
        let restored = restore_agent_messages_from_transcript_sync(&events, Some("chat"));
        // 安全网：忽略该 compaction，全量恢复。
        assert_eq!(restored.len(), 1);
        assert_eq!(restored[0].content, "问0");
        assert!(!restored[0].content.contains("坏锚摘要"));
    }

    #[test]
    fn dialogue_caps_at_twelve_and_summary_at_eight() {
        let mut events = Vec::new();
        let mut seq = 1u64;
        // 20 轮纯对话 → dialogue 截最近 12 条。
        for i in 0..20 {
            let request_id = format!("d{i}");
            let s = seq;
            events.push(started(s, &request_id, Some("chat")));
            events.push(msg_event(
                s + 1,
                &request_id,
                "user",
                json!({ "role": "user", "content": format!("问{i}") }),
            ));
            events.push(msg_event(s + 2, &request_id, "assistant", json!({ "role": "assistant", "content": [{ "type": "text", "text": format!("答{i}") }] })));
            events.push(committed(s + 3, &request_id));
            seq += 4;
        }
        let restored = restore_agent_messages_from_transcript_sync(&events, None);
        // 12 条上限是消息级（非轮级）：40 条消息截最近 12 → 从第 14 轮 user 起。
        assert_eq!(restored.len(), 12);
        assert_eq!(restored[0].content, "问14");
        assert_eq!(restored[11].content, "答19");

        // 10 个工具结果 → 摘要截最近 8 条。
        let mut tool_events = vec![started(1, "rt", Some("chat"))];
        let mut tseq = 2u64;
        for i in 0..10 {
            tool_events.push(msg_event(tseq, "rt", "assistant", json!({
                "role": "assistant",
                "content": [{ "type": "toolCall", "id": format!("c{i}"), "name": "grep", "arguments": {} }],
            })));
            tool_events.push(msg_event(
                tseq + 1,
                "rt",
                "toolResult",
                json!({
                    "role": "toolResult",
                    "toolCallId": format!("c{i}"),
                    "content": [{ "type": "text", "text": format!("结果{i}") }],
                }),
            ));
            tseq += 2;
        }
        tool_events.push(committed(tseq, "rt"));
        let summary = build_historical_tool_summary(&refs(&tool_events), None).unwrap();
        let lines: Vec<&str> = summary.content.lines().skip(2).collect();
        assert_eq!(lines.len(), 8);
        assert!(lines.last().unwrap().contains("结果9"), "lines: {lines:?}");
    }

    #[test]
    fn tool_summary_text_folds_whitespace_and_truncates_utf16() {
        let events = vec![
            started(1, "r1", Some("chat")),
            msg_event(
                2,
                "r1",
                "assistant",
                json!({
                    "role": "assistant",
                    "content": [{ "type": "toolCall", "id": "t1", "name": "grep", "arguments": {} }],
                }),
            ),
            msg_event(
                3,
                "r1",
                "toolResult",
                json!({
                    "role": "toolResult",
                    "toolCallId": "t1",
                    "toolName": "grep",
                    "content": [{ "type": "text", "text": format!("{}长文本", "词 ".repeat(200)) }],
                }),
            ),
            committed(4, "r1"),
        ];
        let summary = build_historical_tool_summary(&refs(&events), None).unwrap();
        let line = summary.content.lines().nth(2).unwrap();
        assert!(line.contains("..."), "line: {line}");
        assert!(line.encode_utf16().count() < 260, "line 应被截断: {line}");
    }

    #[test]
    fn use_skill_result_uses_expired_placeholder() {
        let events = vec![
            started(1, "r1", Some("chat")),
            msg_event(
                2,
                "r1",
                "assistant",
                json!({
                    "role": "assistant",
                    "content": [{ "type": "toolCall", "id": "t1", "name": "use_skill", "arguments": {} }],
                }),
            ),
            msg_event(
                3,
                "r1",
                "toolResult",
                json!({
                    "role": "toolResult",
                    "toolCallId": "t1",
                    "toolName": "use_skill",
                    "content": [{ "type": "text", "text": "# 技能全文指令" }],
                }),
            ),
            committed(4, "r1"),
        ];
        let summary = build_historical_tool_summary(&refs(&events), None).unwrap();
        assert!(
            summary
                .content
                .contains("expired; instructions are not active for later turns"),
            "content: {}",
            summary.content
        );
        assert!(!summary.content.contains("技能全文指令"));
    }

    #[test]
    fn boundary_appends_only_when_non_empty() {
        assert!(append_restored_history_boundary(Vec::new(), "zh").is_empty());
        let messages = vec![LLMMessage {
            role: LLMRole::User,
            content: "早".into(),
            tool_calls: None,
            tool_call_id: None,
        }];
        let zh = append_restored_history_boundary(messages.clone(), "zh");
        assert_eq!(zh.len(), 2);
        assert!(zh[1].content.starts_with("[已完成的历史上下文]"));
        let en = append_restored_history_boundary(messages, "en");
        assert!(en[1].content.starts_with("[Completed history context]"));
    }

    #[test]
    fn text_and_thinking_helpers_preserve_trim_and_multiblock_semantics() {
        assert!(!has_non_empty_text(&json!("   \n\t  ")));
        assert!(has_non_empty_text(&json!("  hi  ")));
        assert!(!has_non_empty_text(&json!([
            { "type": "text", "text": "  " },
            { "type": "thinking", "thinking": "abc" }
        ])));
        assert!(has_non_empty_text(&json!([
            { "type": "text", "text": "  " },
            { "type": "text", "text": " ok " }
        ])));

        let multi = json!([
            { "type": "text", "text": "  甲" },
            { "type": "thinking", "thinking": "忽略" },
            { "type": "text", "text": "乙  \n" }
        ]);
        assert_eq!(text_from_content(&multi), "  甲乙  \n");
        assert_eq!(text_from_content_trimmed(&multi), "甲乙");
        assert_eq!(text_from_content_trimmed(&json!("  单串 \t")), "单串");
        assert_eq!(text_from_content_trimmed(&json!("   ")), "");
        assert_eq!(thinking_from_content(&multi).as_deref(), Some("忽略"));
        assert_eq!(
            join_thinking_strs(["  ", " 第一段 ", "", "第二段\n"]).as_deref(),
            Some("第一段\n\n---\n\n第二段")
        );
        assert_eq!(join_thinking_strs(["", "   \n"]), None);
    }

    #[test]
    fn user_input_content_formats_zh_and_en_attachments() {
        let zh = json!({
            "text": "正文",
            "language": "zh",
            "attachments": [{ "filename": "a.md" }, { "filename": "b.txt" }]
        });
        assert_eq!(user_input_content(&zh), "正文\n\n附件：\n- a.md\n- b.txt");

        let en = json!({
            "text": "Body",
            "language": "en",
            "attachments": [{ "filename": "notes.md" }]
        });
        assert_eq!(user_input_content(&en), "Body\n\nAttachments:\n- notes.md");
    }

    #[test]
    fn committed_message_events_respects_session_kind_and_none() {
        let events = vec![
            started(1, "r1", Some("chat")),
            msg_event(2, "r1", "user", json!({ "role": "user", "content": "hi" })),
            committed(3, "r1"),
            started(4, "r2", Some("play")),
            msg_event(5, "r2", "user", json!({ "role": "user", "content": "go" })),
            committed(6, "r2"),
        ];
        let all = committed_message_events(&refs(&events), None);
        assert_eq!(all.len(), 2);
        let chat_only = committed_message_events(&refs(&events), Some("chat"));
        assert_eq!(chat_only.len(), 1);
        assert_eq!(chat_only[0].seq(), 2);
        let play_only = committed_message_events(&refs(&events), Some("play"));
        assert_eq!(play_only.len(), 1);
        assert_eq!(play_only[0].seq(), 5);
    }

    // 注意：测试内不得定义与生产同名的本地 helper——本地项优先于 `use super::*`
    // glob 导入，会静默遮蔽生产实现（R32a 压缩用例曾因此全走旧逻辑，553 号）。
}
