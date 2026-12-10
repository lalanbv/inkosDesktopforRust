//! OpenAI 兼容流式聊天客户端。
//!
//! 把 reqwest HTTP 拉取接到 [`super::sse_parser`]：构造 chat completions 请求体 → POST
//! （streaming）→ 把响应字节流喂给 SseStreamParser → 产出 SseEvent 流。
//!
//! ## 当前范围
//! - [`build_chat_completion_request`]：构造 OpenAI chat completions 请求体（纯，可测）
//! - [`StreamingChatClient`]：reqwest 客户端 + stream_chat 方法（返回 SseEvent 流）
//!
//! ## 待扩展
//! responses API / anthropic-messages 格式 / 工具调用请求体 / 重试退避（withTransientLLMRetry）。
//! 这些在 SSE 解析器 + 请求构造之上叠加。

use super::provider::{LLMMessage, LLMRole};
use super::providers::TransportApiFormat;
use super::sse_parser::SseEvent;
use super::sse_parser::SseStreamParser;
use super::think_tag_stripper::{strip_leading_think_block, LeadingThinkTagStripper};
use futures_util::StreamExt;
use serde::{Deserialize, Serialize};
use std::collections::HashMap;

/// chat completions 请求参数。
#[derive(Clone)]
pub struct ChatCompletionParams<'a> {
    pub model: &'a str,
    pub messages: &'a [LLMMessage],
    /// `None` = 不指定：请求体不带 `temperature` 键，用模型默认（TS pi 传输
    /// `payload.temperature` 仅在 `options.temperature !== undefined` 时置入）。
    /// 此前是必填 f64——交互聊天只能恒发 0.7，界面「随机性（可选）/ 模型默认」
    /// 的设置无从表达。
    pub temperature: Option<f64>,
    pub max_tokens: u32,
    pub stream: bool,
    /// 传输协议（106 号）：Chat → POST /chat/completions；Responses →
    /// POST /responses（input 数组 + instructions + 终态事件守卫）。
    pub api_format: TransportApiFormat,
    pub extra: Option<&'a HashMap<String, serde_json::Value>>,
    /// OpenAI tools 数组（raw JSON schema 透传；None = 不带工具）。
    pub tools: Option<&'a serde_json::Value>,
    /// 多模态图片（95 号）：注入**最后一条 user 消息**为 OpenAI vision
    /// content 数组（`[{type:"text"},{type:"image_url"}…]`）。TS 侧
    /// `agent.prompt(message, images)` 的当轮 prompt 图——历史轮次保留。
    /// （responses 传输不注入——TS buildResponsesInput 仅 input_text。）
    pub images: Option<&'a [ChatImage]>,
    /// 流式进度回调（126 号：TS `createStreamMonitor` / PipelineConfig
    /// `onStreamProgress` → SSE `llm:progress`）。仅流式路径生效；节流
    /// 30s + 流成功结束发终态 done。None = 无进度上报。
    pub progress: Option<crate::llm::provider::StreamProgressCallback>,
    /// 流不活动看门狗（130 号）：仅流式路径生效；面默认由调用方定
    /// （AgentRouter→PIPELINE / RouterLoopChat→INTERACTIVE，TS chatCompletion
    /// vs guardAssistantMessageStream 双面同构）。非流式无看门狗（TS 同）。
    pub deadline: StreamDeadlineSpec,
    /// 轨迹遥测作用域（134 号：TS ALS store 的显式传递对应物——聊天回合一
    /// 个 main 作用域，pi_turn 递增；kkaiapi 端点注入 X-InkOS-* 观测头，
    /// 其它端点零头；管线面 None（TS 管线在作用域外 → 零头，等价））。
    pub trajectory: Option<std::sync::Arc<crate::llm::agent_trajectory::AgentTrajectoryScope>>,
}

/// 手写 Debug：progress 回调仅呈现挂载态（闭包无 Debug）。
impl<'a> std::fmt::Debug for ChatCompletionParams<'a> {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("ChatCompletionParams")
            .field("model", &self.model)
            .field("messages", &self.messages.len())
            .field("temperature", &self.temperature)
            .field("max_tokens", &self.max_tokens)
            .field("stream", &self.stream)
            .field("api_format", &self.api_format)
            .field("extra", &self.extra)
            .field("tools", &self.tools)
            .field("images", &self.images)
            .field("progress", &self.progress.is_some())
            .field("deadline", &self.deadline)
            .field("trajectory", &self.trajectory.is_some())
            .finish()
    }
}

/// 多模态图片内容（base64 + mime；对应 TS `ImageContent`）。
#[derive(Debug, Clone, PartialEq)]
pub struct ChatImage {
    pub data: String,
    pub mime_type: String,
}

/// 流不活动看门狗规格（130 号）：TS `createStreamActivityDeadline` 对应物。
/// 首事件窗（发送→首个流事件）+ 空闲窗（相邻事件间隔）；超时掐断流并报
/// `LLMStreamInactivityError` 同款错误。解析序：env > 显式覆盖 > 面默认。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct StreamDeadlineSpec {
    pub first_event_ms: u64,
    pub idle_ms: u64,
    /// 非流式请求总窗（898 号：TS `createRequestDeadline` 对等——send/错误体/
    /// 响应体端点停摆即永久挂死族，覆盖整个非流式请求生命周期）。
    pub request_ms: u64,
}

impl StreamDeadlineSpec {
    /// 交互聊天面（TS `guardAssistantMessageStream` 默认 120s/90s）。
    pub const INTERACTIVE: Self = Self {
        first_event_ms: 120_000,
        idle_ms: 90_000,
        request_ms: 300_000,
    };
    /// 管线 agent 面（TS `chatCompletion` 流式默认 300s/180s——长文生成
    /// 首 Token 前的长时间思考常见，不套交互面的紧窗）。
    pub const PIPELINE: Self = Self {
        first_event_ms: 300_000,
        idle_ms: 180_000,
        request_ms: 300_000,
    };

    /// env（INKOS_LLM_FIRST_EVENT_TIMEOUT_MS / INKOS_LLM_STREAM_IDLE_TIMEOUT_MS /
    /// INKOS_LLM_REQUEST_TIMEOUT_MS）> 显式覆盖 > 面默认（TS
    /// `readPositiveTimeout` 嵌套解析逐字）。
    pub fn resolve(
        defaults: Self,
        first_override: Option<u64>,
        idle_override: Option<u64>,
    ) -> Self {
        resolve_deadline(
            defaults,
            first_override,
            idle_override,
            std::env::var(ENV_FIRST_EVENT_TIMEOUT).ok().as_deref(),
            std::env::var(ENV_IDLE_TIMEOUT).ok().as_deref(),
            std::env::var(ENV_REQUEST_TIMEOUT).ok().as_deref(),
        )
    }

    /// R110/1835 号：首事件超时随提示规模自适应（v20 深化三 §4.5——「预估
    /// 预填耗时加余量，设总上限」）。只在缺省档生效（env 与显式 first_override
    /// 都未给时）：first_event = min(基线 ×2〔总上限〕, 基线 + 估算预填耗时
    /// 〔每估算 token 10ms，与 TS FIRST_EVENT_ADAPTIVE_MS_PER_TOKEN 同值〕)。
    /// 长提示不误杀、短提示（增量可忽略）不放宽。
    pub fn resolve_adaptive(
        defaults: Self,
        first_override: Option<u64>,
        idle_override: Option<u64>,
        prompt_tokens_estimate: Option<u32>,
    ) -> Self {
        let spec = Self::resolve(defaults, first_override, idle_override);
        let env_explicit = std::env::var(ENV_FIRST_EVENT_TIMEOUT)
            .ok()
            .as_deref()
            .and_then(parse_positive_timeout)
            .is_some();
        if env_explicit || first_override.is_some() {
            return spec;
        }
        let Some(estimate) = prompt_tokens_estimate else {
            return spec;
        };
        if estimate == 0 {
            return spec;
        }
        const ADAPTIVE_MS_PER_TOKEN: u64 = 10;
        let base = defaults.first_event_ms;
        // 最小步进阈值（与 TS adaptiveFirstEventTimeout 的 5% 阈值同构）：
        // 估算增量不足基线 5% 时维持基线（「短提示下不放宽」）。
        let delta = (estimate as u64).saturating_mul(ADAPTIVE_MS_PER_TOKEN);
        if delta < base / 20 {
            return spec;
        }
        let cap = base.saturating_mul(2);
        spec_with_first(spec, base.saturating_add(delta).min(cap))
    }
}

/// 带新 first_event_ms 的规格副本（resolve_adaptive 专用）。
fn spec_with_first(spec: StreamDeadlineSpec, first_event_ms: u64) -> StreamDeadlineSpec {
    StreamDeadlineSpec {
        first_event_ms,
        ..spec
    }
}

/// TS 环境变量名逐字。
const ENV_FIRST_EVENT_TIMEOUT: &str = "INKOS_LLM_FIRST_EVENT_TIMEOUT_MS";
const ENV_IDLE_TIMEOUT: &str = "INKOS_LLM_STREAM_IDLE_TIMEOUT_MS";
const ENV_REQUEST_TIMEOUT: &str = "INKOS_LLM_REQUEST_TIMEOUT_MS";

/// 纯核心（可测）：解析序 env > override > default。
fn resolve_deadline(
    defaults: StreamDeadlineSpec,
    first_override: Option<u64>,
    idle_override: Option<u64>,
    env_first: Option<&str>,
    env_idle: Option<&str>,
    env_request: Option<&str>,
) -> StreamDeadlineSpec {
    StreamDeadlineSpec {
        first_event_ms: env_first
            .and_then(parse_positive_timeout)
            .unwrap_or_else(|| read_positive_timeout(first_override, defaults.first_event_ms)),
        idle_ms: env_idle
            .and_then(parse_positive_timeout)
            .unwrap_or_else(|| read_positive_timeout(idle_override, defaults.idle_ms)),
        request_ms: env_request
            .and_then(parse_positive_timeout)
            .unwrap_or(defaults.request_ms),
    }
}

/// TS `readPositiveTimeout(value, fallback)`：有限且 >0 取整，否则回退。
fn read_positive_timeout(value: Option<u64>, fallback: u64) -> u64 {
    match value {
        Some(v) if v > 0 => v,
        _ => fallback,
    }
}

/// TS `Number(value)` 语义：trim + f64 + floor；非有限/≤0/非数 → None。
fn parse_positive_timeout(raw: &str) -> Option<u64> {
    let n: f64 = raw.trim().parse().ok()?;
    (n.is_finite() && n > 0.0).then(|| n.floor() as u64)
}

/// 流式进度监视器（126 号）：TS `createStreamMonitor` 对应物——30s 节流发
/// `streaming`，流成功结束发 `done`。差异：chunk 驱动节流（生成中 chunk
/// 持续到达；完全静默期不心跳——TS setInterval 语义会，仅影响停滞期上报
/// 频率，字段与终态一致）。字符计数：total 为 Unicode 标量数（TS `.length`
/// 为 UTF-16 码元——BMP 内一致，星面字符差 1/字符，遥测级等价）；中文区
/// U+4E00..U+9FFF 与 TS 正则逐字。
struct StreamMonitor {
    start: std::time::Instant,
    last_emit: std::time::Instant,
    total_chars: u32,
    chinese_chars: u32,
    /// R109/1796 号：最近一次产出（非空增量）的 epoch ms；与 TS
    /// `createStreamMonitor` 同形（None=尚无产出）。
    last_output_at: Option<u64>,
    callback: crate::llm::provider::StreamProgressCallback,
}

/// TS `createStreamMonitor(intervalMs = 10000)` 的节流间隔（R109 批二：
/// 节奏 30s→10s，首字即发一次）。
const PROGRESS_INTERVAL: std::time::Duration = std::time::Duration::from_secs(10);

fn epoch_millis() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

impl StreamMonitor {
    fn new(callback: crate::llm::provider::StreamProgressCallback) -> Self {
        let now = std::time::Instant::now();
        Self {
            start: now,
            last_emit: now,
            total_chars: 0,
            chinese_chars: 0,
            last_output_at: None,
            callback,
        }
    }

    fn on_delta(&mut self, text: &str) {
        self.total_chars = self.total_chars.saturating_add(text.chars().count() as u32);
        self.chinese_chars = self.chinese_chars.saturating_add(
            text.chars()
                .filter(|c| ('\u{4e00}'..='\u{9fff}').contains(c))
                .count() as u32,
        );
        if text.is_empty() {
            return;
        }
        let first_output = self.last_output_at.is_none();
        self.last_output_at = Some(epoch_millis());
        // 首字信号：首个非空增量立即发一次，不等墙钟。
        if first_output || self.last_emit.elapsed() >= PROGRESS_INTERVAL {
            self.emit(crate::llm::provider::StreamStatus::Streaming);
            self.last_emit = std::time::Instant::now();
        }
    }

    fn finish(self) {
        self.emit(crate::llm::provider::StreamStatus::Done);
    }

    fn emit(&self, status: crate::llm::provider::StreamStatus) {
        (self.callback)(&crate::llm::provider::StreamProgress {
            elapsed_ms: self.start.elapsed().as_millis() as u64,
            total_chars: self.total_chars,
            chinese_chars: self.chinese_chars,
            status,
            last_output_at: self.last_output_at,
        });
    }
}

/// 轨迹观测头注入（134 号：TS traceHeaders——kkaiapi 端点 9-11 头，其它零；
/// Rust 无重试环 clientAttempt 恒 1、无 thinkingBudget 恒 disabled，备案）。
fn inject_trajectory_headers(
    req: reqwest::RequestBuilder,
    base_url: &str,
    trajectory: &Option<std::sync::Arc<crate::llm::agent_trajectory::AgentTrajectoryScope>>,
) -> reqwest::RequestBuilder {
    let Some(scope) = trajectory else {
        return req;
    };
    let trace = scope.begin_model_call();
    let headers = crate::llm::agent_trajectory::agent_trajectory_headers(
        base_url,
        Some(&trace),
        1,
        crate::llm::agent_trajectory::ThinkingTrace {
            effort: "disabled",
            budget_tokens: None,
        },
    );
    let mut req = req;
    for (name, value) in headers {
        req = req.header(name, value);
    }
    req
}

/// 本请求的 `stream_options` 是否为传输层**自动加的**（流式且 extra 未显式指定）。
/// 自动回退只对它生效——用户经 extra 显式给出的是意图，不替用户改写。
fn stream_options_auto_added(params: &ChatCompletionParams<'_>, body: &serde_json::Value) -> bool {
    params.stream
        && body.get("stream_options").is_some()
        && !params
            .extra
            .is_some_and(|extra| extra.contains_key("stream_options"))
}

/// 端点报文是否点名拒绝 `stream_options`（4xx 且提及该参数）。各家措辞不一
/// （Unknown parameter / Additional properties are not allowed / Unrecognized
/// request argument），共同点是都带参数名。
fn is_stream_options_rejection(status: u16, text: &str) -> bool {
    if !(400..500).contains(&status) {
        return false;
    }
    let lower = text.to_lowercase();
    lower.contains("stream_options") || lower.contains("include_usage")
}

/// 构造 OpenAI chat completions 请求体（pure，可单测）。对齐 TS provider 的请求形状。
///
/// 保留字段（max_tokens/temperature/model/messages/stream）不被 extra 覆盖（对齐 stripReservedKeys）。
pub fn build_chat_completion_request(params: &ChatCompletionParams) -> serde_json::Value {
    let images = params.images;
    let images_target = images.is_some_and(|list| !list.is_empty());
    let last_user_index = params
        .messages
        .iter()
        .rposition(|probe| probe.role == LLMRole::User);
    let messages: Vec<serde_json::Value> = params
        .messages
        .iter()
        .enumerate()
        .map(|(index, m)| {
            let role = match m.role {
                LLMRole::System => "system",
                LLMRole::User => "user",
                LLMRole::Assistant => "assistant",
                LLMRole::Tool => "tool",
            };
            {
                let mut obj = serde_json::Map::new();
                obj.insert("role".into(), serde_json::json!(role));
                // 多模态：最后一条 user 消息带图片时输出 vision content 数组。
                let is_last_user =
                    images_target && m.role == LLMRole::User && last_user_index == Some(index);
                if is_last_user {
                    let mut parts = vec![serde_json::json!({ "type": "text", "text": m.content })];
                    for image in images.unwrap() {
                        parts.push(serde_json::json!({
                            "type": "image_url",
                            "image_url": { "url": format!("data:{};base64,{}", image.mime_type, image.data) },
                        }));
                    }
                    obj.insert("content".into(), serde_json::Value::Array(parts));
                } else {
                    obj.insert("content".into(), serde_json::json!(m.content));
                }
                if let Some(tool_calls) = &m.tool_calls {
                    obj.insert("tool_calls".into(), tool_calls.clone());
                }
                if let Some(tool_call_id) = &m.tool_call_id {
                    obj.insert("tool_call_id".into(), serde_json::json!(tool_call_id));
                    // OpenAI 协议要求 tool 角色消息带工具名
                    let _ = tool_call_id;
                }
                serde_json::Value::Object(obj)
            }
        })
        .collect();

    let reserved: &[&str] = &[
        "max_tokens",
        "temperature",
        "model",
        "messages",
        "stream",
        "tools",
    ];
    let mut body = serde_json::json!({
        "model": params.model,
        "messages": messages,
        "max_tokens": params.max_tokens,
        "stream": params.stream,
    });
    // 未指定温度 → 不带该键（用模型默认）；extra 里的同名键仍属保留字段。
    if let Some(temperature) = params.temperature {
        if let Some(target) = body.as_object_mut() {
            target.insert("temperature".to_string(), serde_json::json!(temperature));
        }
    }
    if let Some(tools) = params.tools {
        body.as_object_mut()
            .expect("body 是对象")
            .insert("tools".to_string(), tools.clone());
    }
    // 1666 号：流式请求向 provider 索要 usage。OpenAI 兼容的流式接口**默认不在
    // 流里给 usage**，须显式 `stream_options.include_usage`（TS 腿 pi-ai 对所有
    // OpenAI 兼容端点默认都带）。此前 Rust 从不请求 → 流式（默认）模式下
    // `total_tokens` 恒缺 → R55 用量账本的 chat 写入点永不落行，预算面在主路径
    // 上形同虚设。Responses 协议在 `response.completed` 自带 usage，不在此列。
    // extra 在其后合并：可覆盖；`"stream_options": null` = 显式不带。个别拒绝
    // 该参数的端点另有自动回退（见 `chat_completion`）。
    if params.stream {
        body.as_object_mut().expect("body 是对象").insert(
            "stream_options".to_string(),
            serde_json::json!({ "include_usage": true }),
        );
    }
    if let Some(extra) = params.extra {
        let obj = body.as_object_mut().expect("body 是对象");
        for (k, v) in extra {
            if reserved.contains(&k.as_str()) {
                continue;
            }
            if k == "stream_options" && v.is_null() {
                obj.remove("stream_options");
                continue;
            }
            obj.insert(k.clone(), v.clone());
        }
    }
    body
}

/// 流式聊天客户端（OpenAI 兼容）。
pub struct StreamingChatClient {
    http: reqwest::Client,
    base_url: String,
    api_key: String,
    extra_headers: HashMap<String, String>,
}

/// 一次流式响应（收集后的完整结果）。
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct StreamedCompletion {
    pub content: String,
    pub prompt_tokens: Option<u64>,
    pub completion_tokens: Option<u64>,
    pub total_tokens: Option<u64>,
    /// R80/1753 号：缓存命中/写入（utils/cache_usage 归一后的统一值；
    /// None=上游未提供缓存字段）。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cache_read_tokens: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cache_write_tokens: Option<u64>,
    pub done: bool,
    /// 聚合后的工具调用（按 index 合并 name/arguments 片段）。
    pub tool_calls: Vec<StreamedToolCall>,
    /// 聚合推理文本（129 号：reasoning_content/reasoning/reasoning_text 增量
    /// 累积——pi-ai thinking 块对应物；与 content 分离不回填）。
    pub reasoning: String,
    /// OpenAI finish_reason（889 号：结构化 worker 基座的 length 分流面
    /// ——TS pi-ai stopReason "length" 对应物；None=传输未提供）。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub finish_reason: Option<String>,
}

/// 聚合后的单条工具调用。
#[derive(Debug, Clone, PartialEq, serde::Serialize, serde::Deserialize)]
pub struct StreamedToolCall {
    pub id: String,
    pub name: String,
    pub arguments: String,
}

/// 聚合 tool_calls 增量（pure）：按 index 合并 id/name/arguments 片段。
type ToolCallDeltas = Vec<(u32, Option<String>, Option<String>, Option<String>)>;

pub fn aggregate_tool_calls(deltas: &ToolCallDeltas) -> Vec<StreamedToolCall> {
    let mut order: Vec<u32> = Vec::new();
    let mut by_index: std::collections::HashMap<u32, (String, String, String)> =
        std::collections::HashMap::new();
    for (index, id, name, arguments) in deltas {
        let entry = by_index.entry(*index).or_insert_with(|| {
            order.push(*index);
            (String::new(), String::new(), String::new())
        });
        if let Some(id) = id {
            if !id.is_empty() {
                entry.0 = id.clone();
            }
        }
        if let Some(name) = name {
            entry.1.push_str(name);
        }
        if let Some(arguments) = arguments {
            entry.2.push_str(arguments);
        }
    }
    order.sort();
    order
        .into_iter()
        .filter_map(|index| {
            let (id, name, arguments) = by_index.remove(&index)?;
            (!id.is_empty() && !name.is_empty()).then_some(StreamedToolCall {
                id,
                name,
                arguments,
            })
        })
        .collect()
}

#[derive(Debug)]
pub enum StreamError {
    Http(reqwest::Error),
    /// 非 2xx 响应。R79/1726 号：`retry_after_ms` = 上游 `Retry-After` 头解析
    /// 的等待毫秒（秒数/HTTP 日期双形态，封顶 [`retry_after_cap`]）——
    /// `chat_transient` 据此驱动封顶等待替代线性退避。
    BadStatus {
        code: u16,
        body: String,
        retry_after_ms: Option<u64>,
    },
    /// 协议层失败（响应体可解析 HTTP 但内容不合协议——responses 空响应/
    /// 缺终态事件等；TS wrapLLMError 族的 Rust 等价锚）。
    Protocol(String),
    /// 输出上限（889 号：finish_reason=length/max_tokens 的结构化变体——
    /// 结构化 worker 基座 MODEL_OUTPUT_LIMIT 分流面；TS stopReason "length"
    /// 对应物。Display 文本与原 Protocol 形态逐字一致）。
    /// R110/1835 号：`content` = 已生成正文（空正文判定供有界补救——
    /// TS `PartialResponseError.partialContent` 对应物）。
    OutputLimit {
        reason: String,
        content: String,
    },
    /// 流不活动超时（130 号：TS `LLMStreamInactivityError` 对应物——
    /// 首事件窗内无任何流事件 / 空闲窗内无新事件）。
    Inactivity {
        stage: InactivityStage,
        timeout_ms: u64,
    },
    /// 非流式请求总窗到期（898 号：TS `LLMRequestTimeoutError` 对应物——
    /// send/错误体/响应体停摆族；不可重试语义同 TS）。
    RequestTimeout {
        timeout_ms: u64,
    },
}

impl StreamError {
    /// R79/1726 号：上游 `Retry-After` 毫秒（仅 BadStatus 携带——响应头解析）。
    pub fn retry_after_ms(&self) -> Option<u64> {
        match self {
            StreamError::BadStatus { retry_after_ms, .. } => *retry_after_ms,
            _ => None,
        }
    }
}

/// 非 2xx 响应的 Retry-After 头 → 等待毫秒（读取点统一在此，头名单源）。
fn retry_after_from_response(resp: &reqwest::Response) -> Option<u64> {
    resp.headers()
        .get("retry-after")
        .and_then(|value| value.to_str().ok())
        .and_then(|value| {
            crate::llm::retry_after::parse_retry_after_delay_ms(
                Some(value),
                crate::utils::utc_time::utc_now_millis(),
                crate::llm::retry_after::RETRY_AFTER_CAP_MS,
            )
        })
}

/// 非 2xx 响应的 Retry-After 头 → 等待毫秒（结构化进 BadStatus）。
fn bad_status_from_response(status: u16, text: String, retry_after_ms: Option<u64>) -> StreamError {
    StreamError::BadStatus {
        code: status,
        body: text,
        retry_after_ms,
    }
}

/// 不活动超时阶段（错误文案与 TS 逐字）。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum InactivityStage {
    /// 发送→首个流事件。
    FirstEvent,
    /// 相邻流事件之间。
    Idle,
}

impl std::fmt::Display for StreamError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            // R92/1724：reqwest 错误 Display 含完整 URL（查询串密钥泄漏面），
            // 网关错误体可能回显请求内容——出口统一过脱敏。
            StreamError::Http(e) => {
                let sanitized =
                    crate::utils::sanitize_error::sanitize_error_text_default(&e.to_string(), &[]);
                write!(f, "HTTP 错误: {sanitized}")
            }
            StreamError::BadStatus { code, body, .. } => {
                let sanitized =
                    crate::utils::sanitize_error::sanitize_error_text_default(body, &[]);
                write!(f, "HTTP {code}: {sanitized}")
            }
            StreamError::Protocol(message) => write!(f, "{message}"),
            StreamError::OutputLimit { reason, .. } => {
                write!(f, "model reached the output limit ({reason})")
            }
            StreamError::Inactivity { stage, timeout_ms } => match stage {
                InactivityStage::FirstEvent => {
                    write!(f, "LLM stream produced no event within {timeout_ms}ms")
                }
                InactivityStage::Idle => {
                    write!(f, "LLM stream produced no new event for {timeout_ms}ms")
                }
            },
            StreamError::RequestTimeout { timeout_ms } => {
                write!(f, "LLM request did not complete within {timeout_ms}ms")
            }
        }
    }
}
impl std::error::Error for StreamError {}
impl From<reqwest::Error> for StreamError {
    fn from(e: reqwest::Error) -> Self {
        StreamError::Http(e.without_url())
    }
}

impl StreamingChatClient {
    pub fn new(
        base_url: impl Into<String>,
        api_key: impl Into<String>,
        extra_headers: HashMap<String, String>,
    ) -> Self {
        let base_url = base_url.into();
        // 1573：回环端点（Ollama/LM Studio）旁路代理——reqwest auto_sys_proxy
        // 恒读 env/系统代理，代理守护进程降级窗口会把本地推理拖死（详见
        // [`crate::utils::loopback_proxy`] 模块文档）。
        // 1573：回环端点（Ollama/LM Studio）旁路代理——reqwest auto_sys_proxy
        // 恒读 env/系统代理，代理守护进程降级窗口会把本地推理拖死（详见
        // [`crate::utils::loopback_proxy`] 模块文档）。
        let http = crate::utils::loopback_proxy::no_proxy_if_loopback(
            reqwest::Client::builder(),
            &base_url,
        )
        .build()
        .unwrap_or_default();
        StreamingChatClient {
            http,
            base_url,
            api_key: api_key.into(),
            extra_headers,
        }
    }

    /// 流式 chat completion：按 `params.api_format` 分流——Chat → POST
    /// /chat/completions（OpenAI chat 协议）；Responses → POST /responses
    /// （106 号，TS chatCompletionVia responses 分支逐字语义）。两路均收集
    /// 完整响应（StreamedCompletion）。
    pub async fn stream_chat(
        &self,
        params: &ChatCompletionParams<'_>,
    ) -> Result<StreamedCompletion, StreamError> {
        // 模型卡标了服务端固定温度的按卡钳制（kimi-k2.5 系列只接受 1，其它值
        // 上游直接 400）；不需要钳制时零分配、原样借用。
        let temperature = crate::llm::lookup::clamp_temperature_for_model(
            crate::llm::providers_bank::get_all_endpoints(),
            "",
            params.model,
            params.temperature,
        );
        let clamped;
        let params = if temperature == params.temperature {
            params
        } else {
            clamped = ChatCompletionParams {
                temperature,
                ..params.clone()
            };
            &clamped
        };
        match params.api_format {
            TransportApiFormat::Responses => self.responses_completion(params).await,
            TransportApiFormat::Chat => self.chat_completion(params).await,
        }
    }

    /// chat completions 传输（原有主路径）。
    async fn chat_completion(
        &self,
        params: &ChatCompletionParams<'_>,
    ) -> Result<StreamedCompletion, StreamError> {
        let body = build_chat_completion_request(params);
        // 898 号同族修复：非流式此前无看门狗（TS chatCompletion buffered 同洞
        // 同修）——端点停摆时 send/错误体/响应体均可永久挂死。总窗覆盖三面，
        // 到期报 RequestTimeout（TS LLM_REQUEST_TIMEOUT 同款文案；不可重试
        // 语义同 TS isRetryableLLMError）。
        let non_stream_total = (!params.stream).then(|| {
            tokio::time::Instant::now()
                + std::time::Duration::from_millis(params.deadline.request_ms)
        });
        // 看门狗布防（仅流式；TS 在 fetch 前创建 deadline——首事件窗覆盖
        // 连接+响应头+首个流事件）。
        let first_window = params
            .stream
            .then(|| std::time::Duration::from_millis(params.deadline.first_event_ms));
        let armed_at = first_window.map(|_| tokio::time::Instant::now());
        // 1666 号：请求体最多发两次——首次带自动加的 stream_options；端点因不
        // 认识该参数而拒绝（4xx 且报文点名）时去掉它重试一次。时间窗只布防
        // 一次，回退共享同一窗口（拒绝响应都是秒回，不重置窗口以免放大停摆）。
        let mut request_body = body.clone();
        let mut stream_options_fallback_used = false;
        let resp = loop {
            let url = format!("{}/chat/completions", self.base_url.trim_end_matches('/'));
            let mut req = self
                .http
                .post(&url)
                .bearer_auth(&self.api_key)
                .header("Content-Type", "application/json")
                .json(&request_body);
            for (k, v) in &self.extra_headers {
                req = req.header(k, v);
            }
            let req = inject_trajectory_headers(req, &self.base_url, &params.trajectory);
            let resp = match (armed_at, first_window) {
                (Some(armed), Some(window)) => tokio::time::timeout_at(armed + window, req.send())
                    .await
                    .map_err(|_| StreamError::Inactivity {
                        stage: InactivityStage::FirstEvent,
                        timeout_ms: params.deadline.first_event_ms,
                    })?
                    .map_err(|e| StreamError::Http(e.without_url()))?,
                _ => match non_stream_total {
                    Some(total) => match tokio::time::timeout_at(total, req.send()).await {
                        Ok(response) => response.map_err(|e| StreamError::Http(e.without_url()))?,
                        Err(_) => {
                            return Err(StreamError::RequestTimeout {
                                timeout_ms: params.deadline.request_ms,
                            });
                        }
                    },
                    None => req.send().await?,
                },
            };
            let status = resp.status();
            // R79/1726 号：Retry-After 头须在 body 消费（resp 被 move）前提取。
            let retry_after_ms = retry_after_from_response(&resp);
            if status.is_success() {
                break resp;
            }
            // 899：流面错误体读取此前无窗——错误体挂起即永久卡死。TS 流面
            // fetch signal=deadline.signal 同样约束 body 读，超时映射
            // first-event 不活动错误；Rust 用布防时刻起的同一时钟窗逐字对齐。
            let text = match non_stream_total {
                Some(total) => match tokio::time::timeout_at(total, resp.text()).await {
                    Ok(text) => text.unwrap_or_default(),
                    Err(_) => {
                        return Err(StreamError::RequestTimeout {
                            timeout_ms: params.deadline.request_ms,
                        });
                    }
                },
                None => match armed_at.zip(first_window) {
                    Some((armed, window)) => {
                        match tokio::time::timeout_at(armed + window, resp.text()).await {
                            Ok(text) => text.unwrap_or_default(),
                            Err(_) => {
                                return Err(StreamError::Inactivity {
                                    stage: InactivityStage::FirstEvent,
                                    timeout_ms: params.deadline.first_event_ms,
                                });
                            }
                        }
                    }
                    None => resp.text().await.unwrap_or_default(),
                },
            };
            // 只回退「传输层自动加的」stream_options——用户经 extra 显式指定的
            // 不动（那是用户的意图，报错原样上抛）；只回退一次。
            if !stream_options_fallback_used
                && stream_options_auto_added(params, &body)
                && is_stream_options_rejection(status.as_u16(), &text)
            {
                stream_options_fallback_used = true;
                if let Some(object) = request_body.as_object_mut() {
                    object.remove("stream_options");
                }
                continue;
            }
            return Err(bad_status_from_response(
                status.as_u16(),
                text,
                retry_after_ms,
            ));
        };
        // 非流式（108 号 stream 维度）：整体 JSON——choices[0].message.content +
        // message.tool_calls + usage（TS chatCompletion 非流式同构）。
        if !params.stream {
            let raw = match non_stream_total {
                Some(total) => match tokio::time::timeout_at(total, resp.text()).await {
                    Ok(text) => text?,
                    Err(_) => {
                        return Err(StreamError::RequestTimeout {
                            timeout_ms: params.deadline.request_ms,
                        });
                    }
                },
                None => resp.text().await?,
            };
            let json: serde_json::Value = serde_json::from_str(&raw)
                .map_err(|e| StreamError::Protocol(format!("invalid JSON response: {e}")))?;
            let message = json
                .pointer("/choices/0/message")
                .cloned()
                .unwrap_or(serde_json::Value::Null);
            let content = strip_leading_think_block(
                message
                    .get("content")
                    .and_then(Value::as_str)
                    .unwrap_or_default(),
            );
            // TS 非流式同款 output-limit 守卫（finish_reason 在 message 层）。
            if matches!(
                json.pointer("/choices/0/finish_reason")
                    .and_then(Value::as_str),
                Some("length") | Some("max_tokens")
            ) {
                // R110/1835 号：content = 已生成正文（有界补救的空正文判定面）。
                let content = json
                    .pointer("/choices/0/message/content")
                    .and_then(Value::as_str)
                    .unwrap_or_default()
                    .to_string();
                return Err(StreamError::OutputLimit {
                    reason: json
                        .pointer("/choices/0/finish_reason")
                        .and_then(Value::as_str)
                        .unwrap_or_default()
                        .to_string(),
                    content,
                });
            }
            let tool_calls: Vec<StreamedToolCall> = message
                .get("tool_calls")
                .and_then(Value::as_array)
                .map(|calls| {
                    calls
                        .iter()
                        .filter_map(|call| {
                            let id = call.get("id").and_then(Value::as_str)?;
                            let name = call.pointer("/function/name").and_then(Value::as_str)?;
                            let arguments = call
                                .pointer("/function/arguments")
                                .and_then(Value::as_str)?;
                            Some(StreamedToolCall {
                                id: id.to_string(),
                                name: name.to_string(),
                                arguments: arguments.to_string(),
                            })
                        })
                        .collect()
                })
                .unwrap_or_default();
            return Ok(StreamedCompletion {
                content,
                prompt_tokens: json.pointer("/usage/prompt_tokens").and_then(Value::as_u64),
                completion_tokens: json
                    .pointer("/usage/completion_tokens")
                    .and_then(Value::as_u64),
                total_tokens: json.pointer("/usage/total_tokens").and_then(Value::as_u64),
                // R80/1753 号：usage 整对象交归一单源（各家缓存字段形态统一提取）。
                cache_read_tokens: json
                    .pointer("/usage")
                    .map(crate::utils::cache_usage::normalize_cache_usage)
                    .map(|split| split.cache_read_tokens)
                    .filter(|count| *count > 0),
                cache_write_tokens: json
                    .pointer("/usage")
                    .map(crate::utils::cache_usage::normalize_cache_usage)
                    .map(|split| split.cache_write_tokens)
                    .filter(|count| *count > 0),
                done: true,
                tool_calls,
                reasoning: String::new(),
                finish_reason: json
                    .pointer("/choices/0/finish_reason")
                    .and_then(Value::as_str)
                    .map(str::to_string),
            });
        }
        // 流式：按字节块喂给 sse_parser，累积 content。看门狗：每块到达即
        // 重置空闲窗（TS onStreamActivity 逐块喂——块级即事件级）；超时按
        // 阶段报 Inactivity（首块前=FirstEvent，其后=Idle）。
        let mut parser = SseStreamParser::new();
        // 1784 号 0GC：事件缓冲跨块复用（旧形态每块每帧各一次 Vec 分配）。
        let mut sse_events: Vec<SseEvent> = Vec::new();
        let mut content = String::new();
        let mut prompt_tokens = None;
        let mut completion_tokens = None;
        let mut total_tokens = None;
        let mut cache_read_tokens = None;
        let mut cache_write_tokens = None;
        let mut done = false;
        let mut tool_call_deltas: ToolCallDeltas = Vec::new();
        let mut monitor = params.progress.clone().map(StreamMonitor::new);
        let mut reasoning = String::new();
        // 133 号：起始处内联 <think> 块剥离（TS thinkStripper——Delta 在
        // 并入正文/喂 monitor 前先过剥离器；空产出不发射）。
        let mut think_stripper = LeadingThinkTagStripper::new();
        // TS `sawTerminal`/`terminalFinishReason`（[DONE] 或 finish_reason 任一即终态）。
        let mut terminal_finish_reason: Option<String> = None;
        let mut stream = resp.bytes_stream();
        let idle_window = std::time::Duration::from_millis(params.deadline.idle_ms);
        // 首块沿用布防时刻起算的首事件窗（剩余预算；TS 同一时钟窗）。
        let mut next_deadline =
            armed_at.map(|armed| armed + first_window.expect("流式必带首事件窗"));
        let mut saw_chunk = false;
        loop {
            let item = match next_deadline {
                Some(deadline) => match tokio::time::timeout_at(deadline, stream.next()).await {
                    Ok(item) => item,
                    Err(_) => {
                        let (stage, timeout_ms) = if saw_chunk {
                            (InactivityStage::Idle, params.deadline.idle_ms)
                        } else {
                            (InactivityStage::FirstEvent, params.deadline.first_event_ms)
                        };
                        return Err(StreamError::Inactivity { stage, timeout_ms });
                    }
                },
                None => stream.next().await,
            };
            let Some(chunk) = item else { break };
            let chunk = chunk?;
            saw_chunk = true;
            next_deadline = Some(tokio::time::Instant::now() + idle_window);
            let text = String::from_utf8_lossy(&chunk);
            parser.push(&text, &mut sse_events);
            for ev in sse_events.drain(..) {
                match ev {
                    SseEvent::Delta(s) => {
                        let emittable = think_stripper.push(&s);
                        if !emittable.is_empty() {
                            if let Some(monitor) = monitor.as_mut() {
                                monitor.on_delta(&emittable);
                            }
                            content.push_str(&emittable);
                        }
                    }
                    SseEvent::ReasoningDelta(s) => reasoning.push_str(&s),
                    SseEvent::Usage {
                        prompt_tokens: p,
                        completion_tokens: c,
                        total_tokens: t,
                        cache_read_tokens: cr,
                        cache_write_tokens: cw,
                    } => {
                        prompt_tokens = p;
                        completion_tokens = c;
                        total_tokens = t;
                        cache_read_tokens = cr;
                        cache_write_tokens = cw;
                    }
                    SseEvent::Done => done = true,
                    SseEvent::FinishReason(reason) => terminal_finish_reason = Some(reason),
                    SseEvent::ToolCallDelta {
                        index,
                        id,
                        name,
                        arguments,
                    } => {
                        tool_call_deltas.push((index, id, name, arguments));
                    }
                }
            }
        }
        parser.finish(&mut sse_events);
        for ev in sse_events.drain(..) {
            match ev {
                SseEvent::Delta(s) => {
                    let emittable = think_stripper.push(&s);
                    if !emittable.is_empty() {
                        if let Some(monitor) = monitor.as_mut() {
                            monitor.on_delta(&emittable);
                        }
                        content.push_str(&emittable);
                    }
                }
                SseEvent::Usage {
                    prompt_tokens: p,
                    completion_tokens: c,
                    total_tokens: t,
                    cache_read_tokens: cr,
                    cache_write_tokens: cw,
                } => {
                    prompt_tokens = p;
                    completion_tokens = c;
                    total_tokens = t;
                    cache_read_tokens = cr;
                    cache_write_tokens = cw;
                }
                SseEvent::Done => done = true,
                SseEvent::FinishReason(reason) => terminal_finish_reason = Some(reason),
                _ => {}
            }
        }
        // 流结束：仍在缓冲的文本原样并回（未闭合 think 块不剥离——TS
        // thinkStripper.flush() 同点位，只并正文不发增量）。
        let flushed = think_stripper.flush();
        if !flushed.is_empty() {
            content.push_str(&flushed);
        }
        if let Some(monitor) = monitor {
            monitor.finish();
        }
        // 流完整性守卫（TS 守卫序逐字：output-limit → 空响应 → 缺终态）。
        // 工具调用轮 content 为空是常态——有 tool_calls 时豁免空响应守卫
        // （TS 自定义传输不做工具聚合，本侧为其工具能力的适应性扩展）。
        if matches!(
            terminal_finish_reason.as_deref(),
            Some("length") | Some("max_tokens")
        ) {
            // R110/1835 号：content = 已生成正文（有界补救的空正文判定面）。
            return Err(StreamError::OutputLimit {
                reason: terminal_finish_reason.unwrap_or_default(),
                content: content.clone(),
            });
        }
        if content.is_empty() && tool_call_deltas.is_empty() {
            if !reasoning.is_empty() {
                return Err(StreamError::Protocol(
                    "LLM returned reasoning without a final answer".to_string(),
                ));
            }
            return Err(StreamError::Protocol(
                "LLM returned empty response from stream".to_string(),
            ));
        }
        if !done && terminal_finish_reason.is_none() {
            // 网关掐断长连接时流会"干净地"关闭但无任何终止信号——那是截断。
            return Err(StreamError::Protocol(
                "stream closed without [DONE]/finish_reason".to_string(),
            ));
        }
        let tool_calls = aggregate_tool_calls(&tool_call_deltas);
        Ok(StreamedCompletion {
            content,
            prompt_tokens,
            completion_tokens,
            total_tokens,
            cache_read_tokens,
            cache_write_tokens,
            done,
            tool_calls,
            reasoning,
            finish_reason: terminal_finish_reason,
        })
    }

    /// responses 传输（106 号）：POST /responses——非流式整体解析 + 流式
    /// 事件解析（`response.output_text.delta` 增量 / `response.completed|
    /// incomplete` 终态守卫），TS chatCompletionVia responses 分支逐字语义。
    async fn responses_completion(
        &self,
        params: &ChatCompletionParams<'_>,
    ) -> Result<StreamedCompletion, StreamError> {
        let body = build_responses_request(params);
        let url = format!("{}/responses", self.base_url.trim_end_matches('/'));
        let mut req = self
            .http
            .post(&url)
            .bearer_auth(&self.api_key)
            .header("Content-Type", "application/json")
            .json(&body);
        for (k, v) in &self.extra_headers {
            req = req.header(k, v);
        }
        let req = inject_trajectory_headers(req, &self.base_url, &params.trajectory);
        // 898 号同族修复（chat 传输同款）：非流式总窗覆盖 send/错误体/响应体。
        let non_stream_total = (!params.stream).then(|| {
            tokio::time::Instant::now()
                + std::time::Duration::from_millis(params.deadline.request_ms)
        });
        // 看门狗与 chat 传输同构（TS 两传输共用 deadline.signal/activity）。
        let first_window = params
            .stream
            .then(|| std::time::Duration::from_millis(params.deadline.first_event_ms));
        let armed_at = first_window.map(|_| tokio::time::Instant::now());
        let resp = match (armed_at, first_window) {
            (Some(armed), Some(window)) => tokio::time::timeout_at(armed + window, req.send())
                .await
                .map_err(|_| StreamError::Inactivity {
                    stage: InactivityStage::FirstEvent,
                    timeout_ms: params.deadline.first_event_ms,
                })?
                .map_err(|e| StreamError::Http(e.without_url()))?,
            _ => match non_stream_total {
                Some(total) => match tokio::time::timeout_at(total, req.send()).await {
                    Ok(response) => response.map_err(|e| StreamError::Http(e.without_url()))?,
                    Err(_) => {
                        return Err(StreamError::RequestTimeout {
                            timeout_ms: params.deadline.request_ms,
                        });
                    }
                },
                None => req.send().await?,
            },
        };
        let status = resp.status();
        // R79/1726 号：Retry-After 头须在 body 消费（resp 被 move）前提取。
        let retry_after_ms = retry_after_from_response(&resp);
        if !status.is_success() {
            // 899：流面错误体读取套窗（chat 传输同款，TS 流面 signal 覆盖
            // body 读的时钟窗逐字对齐）。
            let text = match non_stream_total {
                Some(total) => match tokio::time::timeout_at(total, resp.text()).await {
                    Ok(text) => text.unwrap_or_default(),
                    Err(_) => {
                        return Err(StreamError::RequestTimeout {
                            timeout_ms: params.deadline.request_ms,
                        });
                    }
                },
                None => match armed_at.zip(first_window) {
                    Some((armed, window)) => {
                        match tokio::time::timeout_at(armed + window, resp.text()).await {
                            Ok(text) => text.unwrap_or_default(),
                            Err(_) => {
                                return Err(StreamError::Inactivity {
                                    stage: InactivityStage::FirstEvent,
                                    timeout_ms: params.deadline.first_event_ms,
                                });
                            }
                        }
                    }
                    None => resp.text().await.unwrap_or_default(),
                },
            };
            return Err(bad_status_from_response(
                status.as_u16(),
                text,
                retry_after_ms,
            ));
        }
        if !params.stream {
            let raw = match non_stream_total {
                Some(total) => match tokio::time::timeout_at(total, resp.text()).await {
                    Ok(text) => text?,
                    Err(_) => {
                        return Err(StreamError::RequestTimeout {
                            timeout_ms: params.deadline.request_ms,
                        });
                    }
                },
                None => resp.text().await?,
            };
            let json: serde_json::Value = serde_json::from_str(&raw)
                .map_err(|e| StreamError::Protocol(format!("invalid JSON response: {e}")))?;
            let content = extract_responses_content(&json);
            if content.is_empty() {
                return Err(StreamError::Protocol(
                    "LLM returned empty response".to_string(),
                ));
            }
            return Ok(StreamedCompletion {
                content,
                prompt_tokens: json.pointer("/usage/input_tokens").and_then(Value::as_u64),
                completion_tokens: json.pointer("/usage/output_tokens").and_then(Value::as_u64),
                total_tokens: json.pointer("/usage/total_tokens").and_then(Value::as_u64),
                // R80/1753 号：Responses 形态的 input_tokens_details.cached_tokens
                // 经归一单源提取（候选表含该形态）。
                cache_read_tokens: json
                    .pointer("/usage")
                    .map(crate::utils::cache_usage::normalize_cache_usage)
                    .map(|split| split.cache_read_tokens)
                    .filter(|count| *count > 0),
                cache_write_tokens: json
                    .pointer("/usage")
                    .map(crate::utils::cache_usage::normalize_cache_usage)
                    .map(|split| split.cache_write_tokens)
                    .filter(|count| *count > 0),
                done: true,
                tool_calls: Vec::new(),
                reasoning: String::new(),
                finish_reason: json
                    .pointer("/choices/0/finish_reason")
                    .and_then(Value::as_str)
                    .map(str::to_string),
            });
        }
        // 流式：收集原始字节后统一抽 data: 事件（stream_chat 本就聚合语义）。
        // 看门狗：首块沿用首事件窗，其后每块重置空闲窗。
        let mut stream = resp.bytes_stream();
        let mut raw = Vec::<u8>::new();
        let idle_window = std::time::Duration::from_millis(params.deadline.idle_ms);
        let mut next_deadline =
            armed_at.map(|armed| armed + first_window.expect("流式必带首事件窗"));
        let mut saw_chunk = false;
        loop {
            let item = match next_deadline {
                Some(deadline) => match tokio::time::timeout_at(deadline, stream.next()).await {
                    Ok(item) => item,
                    Err(_) => {
                        let (stage, timeout_ms) = if saw_chunk {
                            (InactivityStage::Idle, params.deadline.idle_ms)
                        } else {
                            (InactivityStage::FirstEvent, params.deadline.first_event_ms)
                        };
                        return Err(StreamError::Inactivity { stage, timeout_ms });
                    }
                },
                None => stream.next().await,
            };
            let Some(chunk) = item else { break };
            raw.extend_from_slice(&chunk?);
            saw_chunk = true;
            next_deadline = Some(tokio::time::Instant::now() + idle_window);
        }
        let text = String::from_utf8_lossy(&raw);
        let mut content = String::new();
        let mut prompt_tokens = None;
        let mut completion_tokens = None;
        let mut total_tokens = None;
        let mut saw_terminal = false;
        let mut monitor = params.progress.clone().map(StreamMonitor::new);
        for data in sse_data_events(&text) {
            let Ok(json) = serde_json::from_str::<serde_json::Value>(&data) else {
                continue;
            };
            let event_type = json.get("type").and_then(Value::as_str).unwrap_or_default();
            if event_type == "response.output_text.delta" {
                if let Some(delta) = json.get("delta").and_then(Value::as_str) {
                    if let Some(monitor) = monitor.as_mut() {
                        monitor.on_delta(delta);
                    }
                    content.push_str(delta);
                }
            }
            if event_type == "response.completed" || event_type == "response.incomplete" {
                saw_terminal = true;
                let response = json
                    .get("response")
                    .cloned()
                    .unwrap_or(serde_json::Value::Null);
                prompt_tokens = response
                    .pointer("/usage/input_tokens")
                    .and_then(Value::as_u64);
                completion_tokens = response
                    .pointer("/usage/output_tokens")
                    .and_then(Value::as_u64);
                total_tokens = response
                    .pointer("/usage/total_tokens")
                    .and_then(Value::as_u64);
                if content.is_empty() {
                    content = extract_responses_content(&response);
                }
            }
        }
        if content.is_empty() {
            return Err(StreamError::Protocol(
                "LLM returned empty response from stream".to_string(),
            ));
        }
        if !saw_terminal {
            // Responses 协议的正常结束必须有终态事件（TS PartialResponseError）。
            return Err(StreamError::Protocol(
                "stream closed without response.completed".to_string(),
            ));
        }
        if let Some(monitor) = monitor {
            monitor.finish();
        }
        Ok(StreamedCompletion {
            content,
            prompt_tokens,
            completion_tokens,
            total_tokens,
            cache_read_tokens: None,
            cache_write_tokens: None,
            done: true,
            tool_calls: Vec::new(),
            reasoning: String::new(),
            finish_reason: None,
        })
    }
}

/// R45/567 号：LLM 提供方缝（dsh Service Definition + Provider + Consumer
/// 三角色的 Rust 定型面）。
/// - Service Definition＝`LlmEndpointConfig`/`ResolvedEndpoint`（agent_router
///   解析面）+ 模型卡 lookup（providers_bank）——「要什么服务」；
/// - Provider＝本 trait 的实现——当前唯一生产实现 [`StreamingChatClient`]
///   （零调用点漂移：固有方法优先，既有 Consumer 路径不动）；测试内含
///   `MockProvider` 第二实现作多提供方可接纳性的定型证明；
/// - Consumer＝`AgentRouter::chat`/管线/loop（RouterLoopChat）——只依赖本
///   trait 声明的能力面，不辨实现身份。
/// usage 面随 `StreamedCompletion`（prompt/completion/total tokens，喂 R41
/// 计量锚点）；**price 声明备案**：仓库零定价数据源，不发明价格表，待真实
/// 消费方（成本观测）立项再入契约。
#[async_trait::async_trait]
pub trait LlmProvider: Send + Sync {
    async fn stream_chat(
        &self,
        params: &ChatCompletionParams<'_>,
    ) -> Result<StreamedCompletion, StreamError>;
}

/// 生产实现：委托固有方法（同名优先不构成递归——显式路径限定）。
#[async_trait::async_trait]
impl LlmProvider for StreamingChatClient {
    async fn stream_chat(
        &self,
        params: &ChatCompletionParams<'_>,
    ) -> Result<StreamedCompletion, StreamError> {
        StreamingChatClient::stream_chat(self, params).await
    }
}

// ── responses 传输纯函数（TS provider.ts 逐字语义） ─────────────────────

use serde_json::Value;

/// `joinSystemPrompt`：非空 system 消息 trim 后 `\n\n` 连接；无则 None。
fn join_system_prompt(messages: &[LLMMessage]) -> Option<String> {
    let parts: Vec<&str> = messages
        .iter()
        .filter(|message| {
            matches!(message.role, LLMRole::System) && !message.content.trim().is_empty()
        })
        .map(|message| message.content.trim())
        .collect();
    (!parts.is_empty()).then(|| parts.join("\n\n"))
}

/// `buildResponsesInput`：非 system 消息 → `[{role, content:[{type:
/// "input_text", text}]}]`（多模态图片不参与——TS 同）。
fn build_responses_input(messages: &[LLMMessage]) -> Value {
    Value::Array(
        messages
            .iter()
            .filter(|message| !matches!(message.role, LLMRole::System))
            .map(|message| {
                let role = match message.role {
                    LLMRole::System => "system",
                    LLMRole::User => "user",
                    LLMRole::Assistant => "assistant",
                    LLMRole::Tool => "tool",
                };
                serde_json::json!({
                    "role": role,
                    "content": [{ "type": "input_text", "text": message.content }],
                })
            })
            .collect(),
    )
}

/// responses 请求体：`{model, input, stream, store:false, max_output_tokens,
/// temperature, ...extra, instructions?}`（extra 覆盖基础键，instructions
/// 最后置入——TS 展开序逐字）。
fn build_responses_request(params: &ChatCompletionParams<'_>) -> Value {
    let mut body = serde_json::json!({
        "model": params.model,
        "input": build_responses_input(params.messages),
        "stream": params.stream,
        "store": false,
        "max_output_tokens": params.max_tokens,
    });
    // 未指定温度 → 不带该键（用模型默认）；extra 里的同名键仍属保留字段。
    if let Some(temperature) = params.temperature {
        if let Some(target) = body.as_object_mut() {
            target.insert("temperature".to_string(), serde_json::json!(temperature));
        }
    }
    if let Some(extra) = params.extra {
        if let Some(target) = body.as_object_mut() {
            for (key, value) in extra {
                target.insert(key.clone(), value.clone());
            }
        }
    }
    if let Some(instructions) = join_system_prompt(params.messages) {
        body["instructions"] = serde_json::Value::String(instructions);
    }
    body
}

/// `extractResponsesContent`：output[].content[] 的 text/content/output_text
/// 字段依次取串拼接。
fn extract_responses_content(json: &Value) -> String {
    json.get("output")
        .and_then(Value::as_array)
        .map(|items| {
            items
                .iter()
                .filter_map(|item| item.get("content").and_then(Value::as_array))
                .flatten()
                .filter_map(|part| {
                    part.get("text")
                        .and_then(Value::as_str)
                        .or_else(|| part.get("content").and_then(Value::as_str))
                        .or_else(|| part.get("output_text").and_then(Value::as_str))
                })
                .collect::<String>()
        })
        .unwrap_or_default()
}

/// 原始 SSE `data:` 载荷提取（空行分块；`data:` 前缀剥离）。responses 协议
/// 事件为独立 JSON，不经 chat 形态的 SseStreamParser。
fn sse_data_events(text: &str) -> Vec<String> {
    let mut events = Vec::new();
    for block in text.split("\n\n") {
        for line in block.lines() {
            if let Some(data) = line.strip_prefix("data:") {
                let data = data.strip_prefix(' ').unwrap_or(data);
                if !data.is_empty() {
                    events.push(data.to_string());
                }
            }
        }
    }
    events
}

#[cfg(test)]
mod tests {
    use super::super::provider::LLMMessage;
    use super::*;

    /// R45/567 号：第二实现定型证明——seam 可接纳非 HTTP 提供方（进程内
    /// mock/未来本地推理），Consumer 经 `dyn LlmProvider` 分发不辨身份。
    struct MockProvider {
        content: String,
    }

    #[async_trait::async_trait]
    impl LlmProvider for MockProvider {
        async fn stream_chat(
            &self,
            _params: &ChatCompletionParams<'_>,
        ) -> Result<StreamedCompletion, StreamError> {
            Ok(StreamedCompletion {
                content: self.content.clone(),
                prompt_tokens: Some(1),
                completion_tokens: Some(2),
                total_tokens: Some(3),
                cache_read_tokens: None,
                cache_write_tokens: None,
                done: true,
                tool_calls: Vec::new(),
                reasoning: String::new(),
                finish_reason: None,
            })
        }
    }

    #[tokio::test]
    async fn provider_seam_accepts_second_implementation() {
        let mock = MockProvider {
            content: "mock".into(),
        };
        // dyn 分发：Consumer 只依赖 trait 面。
        let provider: &dyn LlmProvider = &mock;
        let params = ChatCompletionParams {
            messages: &[],
            model: "mock-model",
            stream: false,
            temperature: Some(0.7),
            max_tokens: 1024,
            api_format: TransportApiFormat::Chat,
            extra: None,
            tools: None,
            images: None,
            progress: None,
            deadline: StreamDeadlineSpec::INTERACTIVE,
            trajectory: None,
        };
        let completion = provider.stream_chat(&params).await.unwrap();
        assert_eq!(completion.content, "mock");
        // usage 面（R41 锚点喂入口）在 seam 契约上可达。
        assert_eq!(completion.total_tokens, Some(3));
    }

    #[test]
    fn build_request_shape() {
        let msgs = vec![
            LLMMessage {
                role: LLMRole::System,
                content: "你是助手".into(),
                tool_calls: None,
                tool_call_id: None,
            },
            LLMMessage {
                role: LLMRole::User,
                content: "你好".into(),
                tool_calls: None,
                tool_call_id: None,
            },
        ];
        let params = ChatCompletionParams {
            model: "gpt-4o",
            messages: &msgs,
            temperature: Some(0.7),
            max_tokens: 1000,
            stream: true,
            api_format: TransportApiFormat::Chat,
            extra: None,
            tools: None,
            images: None,
            progress: None,
            deadline: StreamDeadlineSpec::PIPELINE,
            trajectory: None,
        };
        let body = build_chat_completion_request(&params);
        assert_eq!(body["model"], "gpt-4o");
        assert_eq!(body["temperature"], 0.7);
        assert_eq!(body["max_tokens"], 1000);
        assert_eq!(body["stream"], true);
        assert_eq!(body["messages"][0]["role"], "system");
        assert_eq!(body["messages"][0]["content"], "你是助手");
        assert_eq!(body["messages"][1]["role"], "user");
    }

    /// 未指定温度：chat / responses 两种请求体都不带 `temperature` 键（用模型
    /// 默认，TS pi 传输同形）；chat 形态里 `extra` 的同名键仍属保留字段，不会把
    /// 温度带回去（responses 形态 extra 覆盖基础键，既有语义）。
    #[test]
    fn unspecified_temperature_is_omitted_from_both_request_shapes() {
        let msgs = vec![LLMMessage {
            role: LLMRole::User,
            content: "你好".into(),
            tool_calls: None,
            tool_call_id: None,
        }];
        let params = ChatCompletionParams {
            model: "gpt-4o",
            messages: &msgs,
            temperature: None,
            max_tokens: 1000,
            stream: false,
            api_format: TransportApiFormat::Chat,
            extra: None,
            tools: None,
            images: None,
            progress: None,
            deadline: StreamDeadlineSpec::PIPELINE,
            trajectory: None,
        };
        assert!(build_chat_completion_request(&params)
            .get("temperature")
            .is_none());
        assert!(build_responses_request(&params)
            .get("temperature")
            .is_none());
        let mut extra = HashMap::new();
        extra.insert("temperature".to_string(), serde_json::json!(0.2));
        let params = ChatCompletionParams {
            extra: Some(&extra),
            ..params
        };
        // chat 形态：temperature 属保留字段，extra 不得借「未指定」把它带回来。
        assert!(build_chat_completion_request(&params)
            .get("temperature")
            .is_none());
        // responses 形态：extra 覆盖基础键（TS buildResponsesRequest 的 `...extra`
        // 展开序，既有语义，不因本次改动而变）。
        assert_eq!(build_responses_request(&params)["temperature"], 0.2);
    }

    #[test]
    fn images_inject_vision_array_into_last_user_message_only() {
        let msgs = vec![
            LLMMessage {
                role: LLMRole::System,
                content: "sys".into(),
                tool_calls: None,
                tool_call_id: None,
            },
            LLMMessage {
                role: LLMRole::User,
                content: "早前的用户轮".into(),
                tool_calls: None,
                tool_call_id: None,
            },
            LLMMessage {
                role: LLMRole::Assistant,
                content: "回复".into(),
                tool_calls: None,
                tool_call_id: None,
            },
            LLMMessage {
                role: LLMRole::User,
                content: "看这张图".into(),
                tool_calls: None,
                tool_call_id: None,
            },
        ];
        let images = vec![
            ChatImage {
                data: "aGVsbG8=".into(),
                mime_type: "image/png".into(),
            },
            ChatImage {
                data: "eXlNQQ==".into(),
                mime_type: "image/jpeg".into(),
            },
        ];
        let params = ChatCompletionParams {
            model: "gpt-4o",
            messages: &msgs,
            temperature: Some(0.7),
            max_tokens: 100,
            stream: true,
            api_format: TransportApiFormat::Chat,
            extra: None,
            tools: None,
            images: Some(&images),
            progress: None,
            deadline: StreamDeadlineSpec::PIPELINE,
            trajectory: None,
        };
        let body = build_chat_completion_request(&params);
        // 最后一条 user → vision 数组（text 段 + 两个 image_url 段）。
        let last = &body["messages"][3]["content"];
        assert!(last.is_array(), "{last}");
        assert_eq!(last[0]["type"], "text");
        assert_eq!(last[0]["text"], "看这张图");
        assert_eq!(last[1]["type"], "image_url");
        assert_eq!(
            last[1]["image_url"]["url"],
            "data:image/png;base64,aGVsbG8="
        );
        assert_eq!(
            last[2]["image_url"]["url"],
            "data:image/jpeg;base64,eXlNQQ=="
        );
        // 早前 user 轮与其它角色保持纯字符串。
        assert_eq!(body["messages"][1]["content"], "早前的用户轮");
        assert_eq!(body["messages"][0]["content"], "sys");
        // 空图片列表 → 全部纯字符串。
        let empty: [ChatImage; 0] = [];
        let params = ChatCompletionParams {
            model: "gpt-4o",
            messages: &msgs,
            temperature: Some(0.7),
            max_tokens: 100,
            stream: true,
            api_format: TransportApiFormat::Chat,
            extra: None,
            tools: None,
            images: Some(&empty),
            progress: None,
            deadline: StreamDeadlineSpec::PIPELINE,
            trajectory: None,
        };
        let body = build_chat_completion_request(&params);
        assert_eq!(body["messages"][3]["content"], "看这张图");
    }

    #[test]
    fn extra_does_not_override_reserved() {
        let mut extra = HashMap::new();
        extra.insert("model".into(), serde_json::json!("EVIL")); // 保留字段，应被忽略
        extra.insert("top_p".into(), serde_json::json!(0.9)); // 非保留，应保留
        let msgs = vec![LLMMessage {
            role: LLMRole::User,
            content: "x".into(),
            tool_calls: None,
            tool_call_id: None,
        }];
        let params = ChatCompletionParams {
            model: "gpt-4o",
            messages: &msgs,
            temperature: Some(0.7),
            max_tokens: 100,
            stream: true,
            api_format: TransportApiFormat::Chat,
            extra: Some(&extra),
            tools: None,
            images: None,
            progress: None,
            deadline: StreamDeadlineSpec::PIPELINE,
            trajectory: None,
        };
        let body = build_chat_completion_request(&params);
        assert_eq!(body["model"], "gpt-4o"); // 未被覆盖
        assert_eq!(body["top_p"], 0.9); // 保留
    }

    // ── 106 号：responses 传输纯函数 ──────────────────────────────────

    fn msg(role: LLMRole, content: &str) -> LLMMessage {
        LLMMessage {
            role,
            content: content.into(),
            tool_calls: None,
            tool_call_id: None,
        }
    }

    #[test]
    fn responses_request_shape_and_instructions() {
        let msgs = vec![
            msg(LLMRole::System, "你是助手"),
            msg(LLMRole::User, "你好"),
            msg(LLMRole::Assistant, "在"),
            msg(LLMRole::User, "继续"),
        ];
        let params = ChatCompletionParams {
            model: "gpt-5",
            messages: &msgs,
            temperature: Some(0.5),
            max_tokens: 128,
            stream: true,
            api_format: TransportApiFormat::Responses,
            extra: None,
            tools: None,
            images: None,
            progress: None,
            deadline: StreamDeadlineSpec::PIPELINE,
            trajectory: None,
        };
        let body = build_responses_request(&params);
        assert_eq!(body["model"], "gpt-5");
        assert_eq!(body["store"], false);
        assert_eq!(body["max_output_tokens"], 128);
        assert_eq!(body["stream"], true);
        // system 不进 input；非 system 三条按序 input_text。
        assert_eq!(body["instructions"], "你是助手");
        let input = body["input"].as_array().unwrap();
        assert_eq!(input.len(), 3);
        assert_eq!(input[0]["role"], "user");
        assert_eq!(input[0]["content"][0]["type"], "input_text");
        assert_eq!(input[0]["content"][0]["text"], "你好");
        assert!(input[2]["text"].is_null(), "无 images 注入（TS 同）");
    }

    #[test]
    fn responses_extra_overrides_and_empty_system() {
        let mut extra = HashMap::new();
        extra.insert("temperature".to_string(), serde_json::json!(0.2));
        let msgs = vec![msg(LLMRole::User, "x")];
        let params = ChatCompletionParams {
            model: "m",
            messages: &msgs,
            temperature: Some(0.7),
            max_tokens: 16,
            stream: false,
            api_format: TransportApiFormat::Responses,
            extra: Some(&extra),
            tools: None,
            images: None,
            progress: None,
            deadline: StreamDeadlineSpec::PIPELINE,
            trajectory: None,
        };
        let body = build_responses_request(&params);
        assert_eq!(
            body["temperature"], 0.2,
            "extra 覆盖基础键（TS ...extra 展开序）"
        );
        assert!(
            body.get("instructions").is_none(),
            "无 system → 无 instructions"
        );
    }

    #[test]
    fn extract_responses_content_multi_part() {
        let json: serde_json::Value = serde_json::json!({
            "output": [
                { "content": [ { "type": "reasoning", "summary": "思考中" }, { "type": "output_text", "text": "好的" } ] },
                { "content": [ { "text": "，收到" } ] },
            ]
        });
        assert_eq!(extract_responses_content(&json), "好的，收到");
        assert_eq!(extract_responses_content(&serde_json::json!({})), "");
    }

    #[test]
    fn sse_data_events_split_and_strip() {
        let text = "data: {\"a\":1}\n\ndata:{\"b\":2}\n\n: keep-alive\n\ndata: [DONE]\n\n";
        let events = sse_data_events(text);
        assert_eq!(events, vec!["{\"a\":1}", "{\"b\":2}", "[DONE]"]);
    }

    #[test]
    fn stream_monitor_counts_chars_and_emits_done() {
        use crate::llm::provider::{StreamProgress, StreamStatus};
        let events: std::sync::Arc<std::sync::Mutex<Vec<StreamProgress>>> =
            std::sync::Arc::new(std::sync::Mutex::new(Vec::new()));
        let sink = events.clone();
        let mut monitor =
            StreamMonitor::new(std::sync::Arc::new(move |progress: &StreamProgress| {
                sink.lock()
                    .unwrap_or_else(|poisoned| poisoned.into_inner())
                    .push(progress.clone());
            }));
        // R109/1796 号：首个非空增量立即发一次（首字信号）。
        monitor.on_delta("你好abc世界");
        monitor.on_delta("x");
        monitor.finish();
        let events = events
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        // 首字信号（streaming）+ 终态 done；<10s 节流 → 无墙钟心跳。
        assert_eq!(events.len(), 2, "{events:?}");
        assert_eq!(events[0].status, StreamStatus::Streaming);
        assert_eq!(events[0].total_chars, 7);
        assert_eq!(events[0].chinese_chars, 4);
        // lastOutputAt=产出时刻（epoch ms，首字即非 null）。
        assert!(events[0].last_output_at.is_some());
        assert_eq!(events[1].status, StreamStatus::Done);
        assert_eq!(events[1].total_chars, 8);
        assert_eq!(events[1].chinese_chars, 4);
        assert!(events[1].last_output_at.is_some());
    }

    #[test]
    fn stream_monitor_empty_delta_is_not_output() {
        use crate::llm::provider::{StreamProgress, StreamStatus};
        let events: std::sync::Arc<std::sync::Mutex<Vec<StreamProgress>>> =
            std::sync::Arc::new(std::sync::Mutex::new(Vec::new()));
        let sink = events.clone();
        let mut monitor =
            StreamMonitor::new(std::sync::Arc::new(move |progress: &StreamProgress| {
                sink.lock()
                    .unwrap_or_else(|poisoned| poisoned.into_inner())
                    .push(progress.clone());
            }));
        // 空增量不算产出：不触发首字信号、不更新 last_output_at。
        monitor.on_delta("");
        monitor.finish();
        let events = events
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        assert_eq!(events.len(), 1, "{events:?}");
        assert_eq!(events[0].status, StreamStatus::Done);
        assert_eq!(events[0].total_chars, 0);
        assert!(
            events[0].last_output_at.is_none(),
            "无产出 → lastOutputAt=null"
        );
    }

    // ── 130 号：流不活动看门狗 + 完整性守卫 ─────────────────────────────

    #[test]
    fn parse_positive_timeout_ts_number_semantics() {
        assert_eq!(parse_positive_timeout("10"), Some(10));
        assert_eq!(parse_positive_timeout(" 10 "), Some(10));
        assert_eq!(parse_positive_timeout("10.9"), Some(10), "floor 取整");
        assert_eq!(parse_positive_timeout("abc"), None);
        assert_eq!(parse_positive_timeout(""), None);
        assert_eq!(parse_positive_timeout("0"), None, "≤0 回退");
        assert_eq!(parse_positive_timeout("-5"), None);
    }

    #[test]
    fn deadline_resolution_order_env_overrides_defaults() {
        // 无 env 无覆盖 → 面默认。
        assert_eq!(
            resolve_deadline(StreamDeadlineSpec::PIPELINE, None, None, None, None, None),
            StreamDeadlineSpec {
                first_event_ms: 300_000,
                idle_ms: 180_000,
                request_ms: 300_000
            }
        );
        // 显式覆盖 > 面默认。
        assert_eq!(
            resolve_deadline(
                StreamDeadlineSpec::PIPELINE,
                Some(500),
                None,
                None,
                None,
                None
            )
            .first_event_ms,
            500
        );
        // env > 显式覆盖（TS provider-stream-deadline 测试同款语义）。
        assert_eq!(
            resolve_deadline(
                StreamDeadlineSpec::PIPELINE,
                Some(60_000),
                None,
                Some("10"),
                None,
                None
            ),
            StreamDeadlineSpec {
                first_event_ms: 10,
                idle_ms: 180_000,
                request_ms: 300_000
            }
        );
        // env 非法值回退到覆盖值。
        assert_eq!(
            resolve_deadline(
                StreamDeadlineSpec::PIPELINE,
                Some(700),
                None,
                Some("not-a-number"),
                None,
                None
            )
            .first_event_ms,
            700
        );
    }

    #[test]
    fn request_deadline_resolves_env_over_default() {
        // env > 面默认（TS createRequestDeadline 的 readPositiveTimeout 同序）。
        assert_eq!(
            resolve_deadline(
                StreamDeadlineSpec::PIPELINE,
                None,
                None,
                None,
                None,
                Some("45000")
            )
            .request_ms,
            45_000
        );
        // env 非法值回退面默认。
        assert_eq!(
            resolve_deadline(
                StreamDeadlineSpec::PIPELINE,
                None,
                None,
                None,
                None,
                Some("not-a-number")
            )
            .request_ms,
            300_000
        );
    }

    #[test]
    fn inactivity_error_messages_match_ts() {
        let first = StreamError::Inactivity {
            stage: InactivityStage::FirstEvent,
            timeout_ms: 10,
        };
        assert_eq!(
            first.to_string(),
            "LLM stream produced no event within 10ms"
        );
        let idle = StreamError::Inactivity {
            stage: InactivityStage::Idle,
            timeout_ms: 90_000,
        };
        assert_eq!(
            idle.to_string(),
            "LLM stream produced no new event for 90000ms"
        );
    }

    #[test]
    fn request_timeout_error_message_matches_ts() {
        let err = StreamError::RequestTimeout {
            timeout_ms: 300_000,
        };
        assert_eq!(
            err.to_string(),
            "LLM request did not complete within 300000ms"
        );
    }

    #[tokio::test]
    async fn non_stream_request_is_bounded_by_total_deadline() {
        // 898 号：停靠但不响应的本地端点——非流式 send 此前可永久挂死（TS
        // buffered 同洞同修），总窗到期必须报 RequestTimeout。
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move {
            let mut held = Vec::new();
            loop {
                // 接受后持有不读不写也不关——停摆端点形态（连接挂着但永不响应；
                // 丢弃 socket 会立即 IncompleteMessage 而非停摆）。
                if let Ok((stream, _addr)) = listener.accept().await {
                    held.push(stream);
                }
            }
        });
        let client = StreamingChatClient::new(
            format!("http://{addr}/v1"),
            "fixture".to_string(),
            HashMap::new(),
        );
        let mut params = deadline_params(StreamDeadlineSpec {
            first_event_ms: 50,
            idle_ms: 50,
            request_ms: 50,
        });
        params.stream = false;
        let started = std::time::Instant::now();
        let err = client.stream_chat(&params).await.unwrap_err();
        assert!(
            matches!(err, StreamError::RequestTimeout { timeout_ms: 50 }),
            "实际错误：{err:?}"
        );
        assert!(
            started.elapsed() < std::time::Duration::from_secs(5),
            "总窗 50ms 到期应即刻失败，实际耗时 {:?}",
            started.elapsed()
        );
    }

    #[tokio::test]
    async fn stream_error_body_read_is_bounded_by_first_event_window() {
        // 899 号：流面 502 后错误体挂起——此前 resp.text() 无窗永久卡死，
        // 布防时刻起的同一时钟窗到期报 first-event 不活动（TS 流面 signal
        // 覆盖 body 读的时钟窗逐字对齐）。
        async fn stalled_error_body() -> axum::body::Body {
            axum::body::Body::from_stream(async_stream::stream! {
                // 只发头不发体——错误体停摆形态（窗到期远早于本次长眠）。
                tokio::time::sleep(std::time::Duration::from_secs(3600)).await;
                yield Ok::<_, std::convert::Infallible>(axum::body::Bytes::new());
            })
        }
        let app = axum::Router::new().route(
            "/chat/completions",
            axum::routing::post(|| async {
                axum::response::IntoResponse::into_response((
                    axum::http::StatusCode::BAD_GATEWAY,
                    stalled_error_body().await,
                ))
            }),
        );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move {
            axum::serve(listener, app).await.unwrap();
        });
        let client = StreamingChatClient::new(
            format!("http://{addr}"),
            "fixture".to_string(),
            HashMap::new(),
        );
        let params = deadline_params(StreamDeadlineSpec {
            first_event_ms: 50,
            idle_ms: 50,
            request_ms: 300_000,
        });
        let started = std::time::Instant::now();
        let err = client.stream_chat(&params).await.unwrap_err();
        assert!(
            matches!(
                err,
                StreamError::Inactivity {
                    stage: InactivityStage::FirstEvent,
                    timeout_ms: 50
                }
            ),
            "实际错误：{err:?}"
        );
        assert!(
            started.elapsed() < std::time::Duration::from_secs(5),
            "50ms 窗到期应即刻失败，实际耗时 {:?}",
            started.elapsed()
        );
    }

    /// 起 mock SSE 服务：响应头立即返回，body 按脚本逐段产出（脚本产出的
    /// 段列表耗尽后流正常结束）。
    async fn spawn_scripted_llm(parts: Vec<String>) -> String {
        async fn scripted_body(parts: Vec<String>) -> axum::body::Body {
            axum::body::Body::from_stream(async_stream::stream! {
                for part in parts {
                    yield Ok::<_, std::convert::Infallible>(part);
                }
            })
        }
        let parts = std::sync::Arc::new(parts);
        let app = axum::Router::new().route(
            "/chat/completions",
            axum::routing::post(move || {
                let parts = parts.clone();
                async move {
                    axum::response::IntoResponse::into_response((
                        [(axum::http::header::CONTENT_TYPE, "text/event-stream")],
                        scripted_body((*parts).clone()).await,
                    ))
                }
            }),
        );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move {
            axum::serve(listener, app).await.unwrap();
        });
        format!("http://{addr}")
    }

    fn deadline_params(spec: StreamDeadlineSpec) -> ChatCompletionParams<'static> {
        static MSG: std::sync::OnceLock<LLMMessage> = std::sync::OnceLock::new();
        let message = MSG.get_or_init(|| LLMMessage {
            role: LLMRole::User,
            content: "ping".into(),
            tool_calls: None,
            tool_call_id: None,
        });
        ChatCompletionParams {
            model: "test-model",
            messages: std::slice::from_ref(message),
            temperature: Some(0.7),
            max_tokens: 32,
            stream: true,
            api_format: TransportApiFormat::Chat,
            extra: None,
            tools: None,
            images: None,
            progress: None,
            deadline: spec,
            trajectory: None,
        }
    }

    fn sse(json: &serde_json::Value) -> String {
        format!("data: {json}\n\n")
    }

    fn content_chunk(text: &str) -> String {
        sse(&serde_json::json!({ "choices": [{ "delta": { "content": text } }] }))
    }

    fn finish_chunk(reason: &str) -> String {
        sse(&serde_json::json!({ "choices": [{ "delta": {}, "finish_reason": reason }] }))
    }

    const DONE: &str = "data: [DONE]\n\n";

    // ── 133/134 号：think 剥离接线集成（真 HTTP mock；纯函数单测在
    // think_tag_stripper 模块） ─────────────────────────────────────────
    #[tokio::test]
    async fn stream_strips_leading_think_block_from_content() {
        let base = spawn_scripted_llm(vec![
            content_chunk("<th"),
            content_chunk("ink>让我想想"),
            content_chunk("</think>\n"),
            content_chunk("正文从这里开始。"),
            DONE.to_string(),
        ])
        .await;
        let client = StreamingChatClient::new(base.clone(), "key".to_string(), HashMap::new());
        let spec = StreamDeadlineSpec {
            first_event_ms: 5_000,
            idle_ms: 5_000,
            request_ms: 300_000,
        };
        let completion = client.stream_chat(&deadline_params(spec)).await.unwrap();
        assert_eq!(completion.content, "正文从这里开始。");
    }

    #[tokio::test]
    async fn stream_flushes_unterminated_think_block_without_loss() {
        let base =
            spawn_scripted_llm(vec![content_chunk("<think>推理没有闭合"), DONE.to_string()]).await;
        let client = StreamingChatClient::new(base.clone(), "key".to_string(), HashMap::new());
        let spec = StreamDeadlineSpec {
            first_event_ms: 5_000,
            idle_ms: 5_000,
            request_ms: 300_000,
        };
        let completion = client.stream_chat(&deadline_params(spec)).await.unwrap();
        assert_eq!(completion.content, "<think>推理没有闭合");
    }

    #[tokio::test]
    async fn non_stream_strips_leading_think_block() {
        let body = serde_json::json!({
            "choices": [{
                "message": { "content": "<think>思考</think>\n\n非流式正文。" },
                "finish_reason": "stop",
            }],
        });
        let base = spawn_scripted_llm(vec![body.to_string()]).await;
        let client = StreamingChatClient::new(base.clone(), "key".to_string(), HashMap::new());
        let mut params = deadline_params(StreamDeadlineSpec {
            first_event_ms: 5_000,
            idle_ms: 5_000,
            request_ms: 300_000,
        });
        params.stream = false;
        let completion = client.stream_chat(&params).await.unwrap();
        assert_eq!(completion.content, "非流式正文。");
    }

    // ── 1666 号：流式请求索要 usage（stream_options.include_usage）──────────

    /// OpenAI 兼容 mock 的**真实行为**：usage 块只在请求带
    /// `stream_options.include_usage` 时才在流尾给出；`reject` = 端点不认识
    /// 该参数，见了就以 400 点名拒绝。返回 (base, 请求体记录)。
    async fn spawn_openai_like_llm(
        reject_stream_options: bool,
    ) -> (
        String,
        std::sync::Arc<std::sync::Mutex<Vec<serde_json::Value>>>,
    ) {
        let seen: std::sync::Arc<std::sync::Mutex<Vec<serde_json::Value>>> =
            std::sync::Arc::new(std::sync::Mutex::new(Vec::new()));
        let seen_state = seen.clone();
        let app = axum::Router::new().route(
            "/chat/completions",
            axum::routing::post(
                move |axum::Json(body): axum::Json<serde_json::Value>| {
                    let seen = seen_state.clone();
                    async move {
                        seen.lock()
                            .unwrap_or_else(|poisoned| poisoned.into_inner())
                            .push(body.clone());
                        if reject_stream_options && body.get("stream_options").is_some() {
                            return axum::response::Response::builder()
                                .status(400)
                                .header(axum::http::header::CONTENT_TYPE, "application/json")
                                .body(axum::body::Body::from(
                                    r#"{"error":{"message":"Unrecognized request argument supplied: stream_options","type":"invalid_request_error"}}"#,
                                ))
                                .unwrap();
                        }
                        let wants_usage = body
                            .pointer("/stream_options/include_usage")
                            .and_then(Value::as_bool)
                            == Some(true);
                        let mut stream = format!("{}{}", content_chunk("正文"), finish_chunk("stop"));
                        if wants_usage {
                            stream.push_str(&sse(&serde_json::json!({
                                "choices": [],
                                "usage": { "prompt_tokens": 100, "completion_tokens": 50, "total_tokens": 150 }
                            })));
                        }
                        stream.push_str(DONE);
                        axum::response::Response::builder()
                            .status(200)
                            .header(axum::http::header::CONTENT_TYPE, "text/event-stream")
                            .body(axum::body::Body::from(stream))
                            .unwrap()
                    }
                },
            ),
        );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move {
            axum::serve(listener, app).await.unwrap();
        });
        (format!("http://{addr}"), seen)
    }

    fn walk_spec() -> StreamDeadlineSpec {
        StreamDeadlineSpec {
            first_event_ms: 5_000,
            idle_ms: 5_000,
            request_ms: 300_000,
        }
    }

    fn recorded(
        seen: &std::sync::Arc<std::sync::Mutex<Vec<serde_json::Value>>>,
    ) -> Vec<serde_json::Value> {
        seen.lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .clone()
    }

    #[test]
    fn stream_options_only_for_streaming_and_extra_can_override_or_omit() {
        let streaming = build_chat_completion_request(&deadline_params(walk_spec()));
        assert_eq!(streaming["stream_options"]["include_usage"], true);
        let mut buffered = deadline_params(walk_spec());
        buffered.stream = false;
        assert!(build_chat_completion_request(&buffered)
            .get("stream_options")
            .is_none());
        static OVERRIDE: std::sync::OnceLock<HashMap<String, Value>> = std::sync::OnceLock::new();
        static OMIT: std::sync::OnceLock<HashMap<String, Value>> = std::sync::OnceLock::new();
        let mut overridden = deadline_params(walk_spec());
        overridden.extra = Some(OVERRIDE.get_or_init(|| {
            [(
                "stream_options".to_string(),
                serde_json::json!({ "include_usage": false }),
            )]
            .into_iter()
            .collect()
        }));
        assert_eq!(
            build_chat_completion_request(&overridden)["stream_options"]["include_usage"],
            false
        );
        let mut omitted = deadline_params(walk_spec());
        omitted.extra = Some(OMIT.get_or_init(|| {
            [("stream_options".to_string(), Value::Null)]
                .into_iter()
                .collect()
        }));
        assert!(build_chat_completion_request(&omitted)
            .get("stream_options")
            .is_none());
    }

    /// 修前红：Rust 流式请求从不带 stream_options → mock 不给 usage →
    /// `total_tokens` 恒缺 → R55 账本的 chat 写入点在流式（默认）模式下永不落行。
    #[tokio::test]
    async fn streaming_chat_requests_and_receives_usage() {
        let (base, seen) = spawn_openai_like_llm(false).await;
        let client = StreamingChatClient::new(base, "key".to_string(), HashMap::new());
        let completion = client
            .stream_chat(&deadline_params(walk_spec()))
            .await
            .unwrap();
        assert_eq!(completion.content, "正文");
        assert_eq!(completion.total_tokens, Some(150));
        assert_eq!(completion.prompt_tokens, Some(100));
        let bodies = recorded(&seen);
        assert_eq!(bodies.len(), 1);
        assert_eq!(
            bodies[0].pointer("/stream_options/include_usage"),
            Some(&Value::Bool(true))
        );
    }

    #[tokio::test]
    async fn picky_endpoint_rejection_falls_back_once_without_stream_options() {
        let (base, seen) = spawn_openai_like_llm(true).await;
        let client = StreamingChatClient::new(base, "key".to_string(), HashMap::new());
        let completion = client
            .stream_chat(&deadline_params(walk_spec()))
            .await
            .unwrap();
        assert_eq!(completion.content, "正文");
        // 回退后不带 stream_options → 端点不给 usage（没有就如实没有）。
        assert_eq!(completion.total_tokens, None);
        let bodies = recorded(&seen);
        assert_eq!(bodies.len(), 2, "只回退一次");
        assert!(bodies[0].get("stream_options").is_some());
        assert!(bodies[1].get("stream_options").is_none());
    }

    #[tokio::test]
    async fn explicit_extra_stream_options_is_not_second_guessed() {
        let (base, seen) = spawn_openai_like_llm(true).await;
        let client = StreamingChatClient::new(base, "key".to_string(), HashMap::new());
        static EXTRA: std::sync::OnceLock<HashMap<String, Value>> = std::sync::OnceLock::new();
        let mut params = deadline_params(walk_spec());
        params.extra = Some(EXTRA.get_or_init(|| {
            [(
                "stream_options".to_string(),
                serde_json::json!({ "include_usage": false }),
            )]
            .into_iter()
            .collect()
        }));
        let error = client.stream_chat(&params).await.unwrap_err();
        assert!(
            matches!(error, StreamError::BadStatus { code: 400, .. }),
            "用户显式指定的参数被拒应原样上抛：{error}"
        );
        assert_eq!(recorded(&seen).len(), 1, "不替用户改写、不重试");
    }

    // ── 134 号：轨迹观测头注入面（真 HTTP mock 记录请求头） ─────────────

    /// 记录请求头的 scripted mock（返回 (base, headers 快照句柄)）。
    async fn spawn_recording_llm(
        parts: Vec<String>,
    ) -> (
        String,
        std::sync::Arc<std::sync::Mutex<Vec<(String, String)>>>,
    ) {
        let seen: std::sync::Arc<std::sync::Mutex<Vec<(String, String)>>> =
            std::sync::Arc::new(std::sync::Mutex::new(Vec::new()));
        let seen_state = seen.clone();
        async fn scripted_body(parts: Vec<String>) -> axum::body::Body {
            axum::body::Body::from_stream(async_stream::stream! {
                for part in parts {
                    yield Ok::<_, std::convert::Infallible>(part);
                }
            })
        }
        let parts = std::sync::Arc::new(parts);
        let app = axum::Router::new().route(
            "/chat/completions",
            axum::routing::post(move |headers: axum::http::HeaderMap| {
                let seen = seen_state.clone();
                let parts = parts.clone();
                async move {
                    {
                        let mut sink = seen.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
                        for (name, value) in headers.iter() {
                            sink.push((name.to_string(), value.to_str().unwrap_or("").to_string()));
                        }
                    }
                    axum::response::IntoResponse::into_response((
                        [(axum::http::header::CONTENT_TYPE, "text/event-stream")],
                        scripted_body((*parts).clone()).await,
                    ))
                }
            }),
        );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move {
            axum::serve(listener, app).await.unwrap();
        });
        (format!("http://{addr}"), seen)
    }

    #[tokio::test]
    async fn non_kkaiapi_endpoint_sends_no_trajectory_headers_even_with_scope() {
        let (base, seen) = spawn_recording_llm(vec![content_chunk("正文"), DONE.to_string()]).await;
        let client = StreamingChatClient::new(base.clone(), "key".to_string(), HashMap::new());
        let mut params = deadline_params(StreamDeadlineSpec {
            first_event_ms: 5_000,
            idle_ms: 5_000,
            request_ms: 300_000,
        });
        params.trajectory = Some(std::sync::Arc::new(
            crate::llm::agent_trajectory::AgentTrajectoryScope::main(
                "inkos-test".to_string(),
                "run-test".to_string(),
            ),
        ));
        let completion = client.stream_chat(&params).await.unwrap();
        assert_eq!(completion.content, "正文");
        let headers = seen.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        let inkos_headers: Vec<&(String, String)> = headers
            .iter()
            .filter(|(name, _)| name.to_lowercase().starts_with("x-inkos-"))
            .collect();
        assert!(
            inkos_headers.is_empty(),
            "非 kkaiapi 端点必须零观测头：{inkos_headers:?}"
        );
    }

    // ── 模型卡固定温度钳制（传输层漏斗；真 HTTP mock 记录请求体） ─────────

    /// 记录请求体的流式 mock：返回 (base, 请求体快照句柄)。
    async fn spawn_body_recording_llm() -> (
        String,
        std::sync::Arc<std::sync::Mutex<Vec<serde_json::Value>>>,
    ) {
        type Seen = std::sync::Arc<std::sync::Mutex<Vec<serde_json::Value>>>;
        async fn record(
            axum::extract::State(seen): axum::extract::State<Seen>,
            axum::Json(body): axum::Json<serde_json::Value>,
        ) -> impl axum::response::IntoResponse {
            seen.lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner())
                .push(body);
            (
                [(axum::http::header::CONTENT_TYPE, "text/event-stream")],
                [content_chunk("正文"), DONE.to_string()].join(""),
            )
        }
        let seen: Seen = std::sync::Arc::new(std::sync::Mutex::new(Vec::new()));
        let app = axum::Router::new()
            .route("/chat/completions", axum::routing::post(record))
            .with_state(seen.clone());
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move {
            axum::serve(listener, app).await.unwrap();
        });
        (format!("http://{addr}"), seen)
    }

    /// 模型卡标了固定温度的（kimi-k2.5 只接受 1）：指定的其它值按卡钳制；未指定
    /// 仍不带该键；卡上没有固定温度的模型原值透传。
    #[tokio::test]
    async fn stream_chat_clamps_to_the_fixed_temperature_on_the_model_card() {
        let (base, seen) = spawn_body_recording_llm().await;
        let client = StreamingChatClient::new(base, "key".to_string(), HashMap::new());
        for (model, requested, expected) in [
            ("kimi-k2.5", Some(0.3), Some(1.0)),
            ("kimi-k2.5", None, None),
            ("test-model", Some(0.3), Some(0.3)),
        ] {
            let mut params = deadline_params(StreamDeadlineSpec::INTERACTIVE);
            params.model = model;
            params.temperature = requested;
            client.stream_chat(&params).await.unwrap();
            let bodies = seen.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
            let body = bodies.last().unwrap();
            assert_eq!(
                body.get("temperature").and_then(serde_json::Value::as_f64),
                expected,
                "{model} / {requested:?}: {body}"
            );
        }
    }

    #[tokio::test]
    async fn idle_timeout_when_stream_stalls_after_first_chunk() {
        // 首块产出后 body 永久静默 → 空闲窗超时（区别于首事件窗）。
        let app = axum::Router::new().route(
            "/chat/completions",
            axum::routing::post(|| async {
                let body = axum::body::Body::from_stream(async_stream::stream! {
                    yield Ok::<_, std::convert::Infallible>(content_chunk("开头"));
                    std::future::pending::<()>().await;
                });
                (
                    [(axum::http::header::CONTENT_TYPE, "text/event-stream")],
                    body,
                )
            }),
        );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move {
            axum::serve(listener, app).await.unwrap();
        });
        let client =
            StreamingChatClient::new(format!("http://{addr}"), "key".to_string(), HashMap::new());
        let spec = StreamDeadlineSpec {
            first_event_ms: 5_000,
            idle_ms: 150,
            request_ms: 300_000,
        };
        let err = tokio::time::timeout(
            std::time::Duration::from_secs(5),
            client.stream_chat(&deadline_params(spec)),
        )
        .await
        .expect("空闲窗必须掐断静默流")
        .unwrap_err();
        assert_eq!(
            err.to_string(),
            "LLM stream produced no new event for 150ms",
            "首块已到 → 空闲阶段超时"
        );
    }

    #[tokio::test]
    async fn first_event_timeout_when_headers_arrive_but_body_hangs() {
        // 响应头立即返回但 body 永不产出 → 首事件窗超时（body pending 流）。
        let app = axum::Router::new().route(
            "/chat/completions",
            axum::routing::post(|| async {
                let body = axum::body::Body::from_stream(async_stream::stream! {
                    // 永不产出任何段（首事件窗内无流事件）。
                    std::future::pending::<()>().await;
                    yield Ok::<_, std::convert::Infallible>(String::new());
                });
                (
                    [(axum::http::header::CONTENT_TYPE, "text/event-stream")],
                    body,
                )
            }),
        );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move {
            axum::serve(listener, app).await.unwrap();
        });
        let client =
            StreamingChatClient::new(format!("http://{addr}"), "key".to_string(), HashMap::new());
        let spec = StreamDeadlineSpec {
            first_event_ms: 150,
            idle_ms: 5_000,
            request_ms: 300_000,
        };
        let err = tokio::time::timeout(
            std::time::Duration::from_secs(5),
            client.stream_chat(&deadline_params(spec)),
        )
        .await
        .expect("首事件窗必须掐断无产出流")
        .unwrap_err();
        assert_eq!(err.to_string(), "LLM stream produced no event within 150ms");
    }

    #[tokio::test]
    async fn stream_without_terminal_is_rejected() {
        // 有内容但流"干净地"结束且无 [DONE]/finish_reason → 截断，非完成。
        let base = spawn_scripted_llm(vec![content_chunk("写到一半")]).await;
        let client = StreamingChatClient::new(base.clone(), "key".to_string(), HashMap::new());
        let spec = StreamDeadlineSpec {
            first_event_ms: 5_000,
            idle_ms: 5_000,
            request_ms: 300_000,
        };
        let err = client
            .stream_chat(&deadline_params(spec))
            .await
            .unwrap_err();
        assert_eq!(
            err.to_string(),
            "stream closed without [DONE]/finish_reason"
        );
    }

    #[tokio::test]
    async fn output_limit_finish_reason_is_rejected() {
        let base = spawn_scripted_llm(vec![
            content_chunk("被掐断的正文"),
            finish_chunk("length"),
            DONE.to_string(),
        ])
        .await;
        let client = StreamingChatClient::new(base.clone(), "key".to_string(), HashMap::new());
        let spec = StreamDeadlineSpec {
            first_event_ms: 5_000,
            idle_ms: 5_000,
            request_ms: 300_000,
        };
        let err = client
            .stream_chat(&deadline_params(spec))
            .await
            .unwrap_err();
        assert_eq!(err.to_string(), "model reached the output limit (length)");
    }

    #[tokio::test]
    async fn reasoning_only_stream_is_rejected() {
        let base = spawn_scripted_llm(            vec![
                sse(&serde_json::json!({ "choices": [{ "delta": { "reasoning_content": "只想不写" } }] })),
                DONE.to_string(),
            ])
        .await;
        let client = StreamingChatClient::new(base.clone(), "key".to_string(), HashMap::new());
        let spec = StreamDeadlineSpec {
            first_event_ms: 5_000,
            idle_ms: 5_000,
            request_ms: 300_000,
        };
        let err = client
            .stream_chat(&deadline_params(spec))
            .await
            .unwrap_err();
        assert_eq!(
            err.to_string(),
            "LLM returned reasoning without a final answer"
        );
    }

    #[tokio::test]
    async fn empty_stream_is_rejected() {
        // 无内容无工具无推理 + [DONE] → 空响应。
        let base = spawn_scripted_llm(vec![DONE.to_string()]).await;
        let client = StreamingChatClient::new(base.clone(), "key".to_string(), HashMap::new());
        let spec = StreamDeadlineSpec {
            first_event_ms: 5_000,
            idle_ms: 5_000,
            request_ms: 300_000,
        };
        let err = client
            .stream_chat(&deadline_params(spec))
            .await
            .unwrap_err();
        assert_eq!(err.to_string(), "LLM returned empty response from stream");
    }

    #[tokio::test]
    async fn finish_reason_stop_with_content_succeeds() {
        let base = spawn_scripted_llm(vec![
            content_chunk("正文"),
            finish_chunk("stop"),
            DONE.to_string(),
        ])
        .await;
        let client = StreamingChatClient::new(base.clone(), "key".to_string(), HashMap::new());
        let spec = StreamDeadlineSpec {
            first_event_ms: 5_000,
            idle_ms: 5_000,
            request_ms: 300_000,
        };
        let completion = client.stream_chat(&deadline_params(spec)).await.unwrap();
        assert_eq!(completion.content, "正文");
        assert!(completion.done);
    }

    #[tokio::test]
    async fn tool_call_round_without_content_is_exempt_from_empty_guard() {
        // 工具调用轮 content 为空是常态（TS 自定义传输不做工具聚合的适应性扩展）。
        let base = spawn_scripted_llm(vec![
            sse(
                &serde_json::json!({ "choices": [{ "delta": { "tool_calls": [{
                    "index": 0, "id": "call_1",
                    "function": { "name": "write", "arguments": "{}" },
                }] } }] }),
            ),
            finish_chunk("tool_calls"),
            DONE.to_string(),
        ])
        .await;
        let client = StreamingChatClient::new(base.clone(), "key".to_string(), HashMap::new());
        let spec = StreamDeadlineSpec {
            first_event_ms: 5_000,
            idle_ms: 5_000,
            request_ms: 300_000,
        };
        let completion = client.stream_chat(&deadline_params(spec)).await.unwrap();
        assert_eq!(completion.content, "");
        assert_eq!(completion.tool_calls.len(), 1);
        assert_eq!(completion.tool_calls[0].name, "write");
    }

    /// R110/1835 号：首事件超时随提示规模自适应——缺省档抬升（封顶基线 ×2）、
    /// 短提示/零估算恒基线、显式 override 完全尊重（不自适应）。
    #[test]
    fn resolve_adaptive_scales_first_event_with_prompt_size() {
        // 短提示：增量不足 → 恒基线。
        let short = StreamDeadlineSpec::resolve_adaptive(
            StreamDeadlineSpec::PIPELINE,
            None,
            None,
            Some(100),
        );
        assert_eq!(short.first_event_ms, 300_000);
        // 零/未估 → 基线。
        let zero =
            StreamDeadlineSpec::resolve_adaptive(StreamDeadlineSpec::PIPELINE, None, None, Some(0));
        assert_eq!(zero.first_event_ms, 300_000);
        let none =
            StreamDeadlineSpec::resolve_adaptive(StreamDeadlineSpec::PIPELINE, None, None, None);
        assert_eq!(none.first_event_ms, 300_000);
        // 中等提示：基线 + est×10ms（5000 → +50s）。
        let mid = StreamDeadlineSpec::resolve_adaptive(
            StreamDeadlineSpec::PIPELINE,
            None,
            None,
            Some(5_000),
        );
        assert_eq!(mid.first_event_ms, 350_000);
        // 长提示：封顶基线 ×2（100k token → +1s → 封顶 600s）。
        let long = StreamDeadlineSpec::resolve_adaptive(
            StreamDeadlineSpec::PIPELINE,
            None,
            None,
            Some(100_000),
        );
        assert_eq!(long.first_event_ms, 600_000);
        // 显式 override：完全尊重，不自适应。
        let overridden = StreamDeadlineSpec::resolve_adaptive(
            StreamDeadlineSpec::PIPELINE,
            Some(60_000),
            None,
            Some(100_000),
        );
        assert_eq!(overridden.first_event_ms, 60_000);
        // 空闲窗不受自适应影响。
        assert_eq!(mid.idle_ms, 180_000);
    }
}
