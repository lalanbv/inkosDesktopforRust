//! OpenAI 兼容 SSE 流式块解析器。
//!
//! 流式 LLM 客户端的核心纯函数：解析 `data: {json}\n\n` 行 + `[DONE]` 终止符，
//! 从 choices[].delta.content 累积文本。不依赖 pi-ai/providers bank，可独立测试。
//!
//! ## 移植要点
//! - 容错：跨 chunk 的不完整 data 行缓冲（push 可分片调用）
//! - 跳过非 data 行（event:/comment/空行）
//! - `[DONE]` 终止；其余 data 行解析 JSON，取 choices`[0]`.delta.content（含 tool_calls 增量）
//!
//! ## 1784 号 0GC
//! 事件直写调用方复用缓冲（push/finish 带 `events` 参数）+ 头指针扫描单次
//! 出队（旧逐帧 `drain` 为 O(n²) 搬移）+ choices 首元素 seq visitor（免每帧
//! Vec）。分配 371→128 / 488→130（full/chunked 64B，详见 benches/hot_paths）。
//!
//! ## 待移植（需 reqwest + pi-ai）
//! createLLMClient 的 HTTP 拉取 + piModel 构造 + 多格式（responses/anthropic-messages）。

use serde::Deserialize;
use serde_json::Value;

/// 单个 SSE data 块解析结果。
#[derive(Debug, Clone, PartialEq)]
pub enum SseEvent {
    /// 文本增量
    Delta(String),
    /// 推理增量（129 号：pi-ai 同款 reasoning_content | reasoning |
    /// reasoning_text 首个非空字段——thinking 块的流式载体）。
    ReasoningDelta(String),
    /// 工具调用增量（index, tool_call id, name 片段, arguments 片段）
    ToolCallDelta {
        index: u32,
        id: Option<String>,
        name: Option<String>,
        arguments: Option<String>,
    },
    /// 用量（通常在末帧）。R80/1753 号：缓存命中/写入经 utils/cache_usage
    /// 归一（各家形态→统一；None=上游未提供缓存字段）。
    Usage {
        prompt_tokens: Option<u64>,
        completion_tokens: Option<u64>,
        total_tokens: Option<u64>,
        cache_read_tokens: Option<u64>,
        cache_write_tokens: Option<u64>,
    },
    /// choices`[0]`.finish_reason 非空（终态信号之一；可与 delta 同帧——
    /// TS `stream closed without [DONE]/finish_reason` 守卫的数据源）。
    FinishReason(String),
    /// 流结束（`[DONE]`）
    Done,
}

/// 增量 SSE 解析器：跨 chunk 缓冲不完整行。
pub struct SseStreamParser {
    pending: String,
}

impl SseStreamParser {
    pub fn new() -> Self {
        SseStreamParser {
            pending: String::new(),
        }
    }

    /// 送入一段原始字节（文本），把解析出的事件追加进调用方复用的 events
    /// 缓冲（可能为零个，表示仍在缓冲）。1784 号 0GC：事件缓冲跨 push 复用
    /// 加头指针扫描——旧形态每帧一次块级结果 Vec、每 push 一次事件 Vec，
    /// 且逐帧 `drain(..end)` 把剩余缓冲反复前移（O(n²) 搬移）。
    pub fn push(&mut self, chunk: &str, events: &mut Vec<SseEvent>) {
        self.pending.push_str(chunk);
        let mut head = 0;
        loop {
            // SSE 事件以空行（\n\n 或 \r\n\r\n）分隔（先 \n\n 后 \r\n\r\n
            // 的搜索序与旧形态逐字节一致）
            let window = &self.pending[head..];
            let split_at = window.find("\n\n").or_else(|| window.find("\r\n\r\n"));
            let Some(end_rel) = split_at else { break };
            let sep_len = if window[end_rel..].starts_with("\r\n\r\n") {
                4
            } else {
                2
            };
            let end_abs = head + end_rel + sep_len;
            // 627 号：在借用切片上解析（事件持有 owned String，借用即止）。
            parse_sse_block(&self.pending[head..end_abs], events);
            head = end_abs;
        }
        // 消费完的头段一次性出队（每 push 至多一次前移搬移）
        if head > 0 {
            self.pending.drain(..head);
        }
    }

    /// 流结束：刷新剩余缓冲（最后一帧可能无尾随空行）。
    pub fn finish(&mut self, events: &mut Vec<SseEvent>) {
        if !self.pending.is_empty() {
            parse_sse_block(&self.pending, events);
            self.pending.clear();
        }
    }
}

impl Default for SseStreamParser {
    fn default() -> Self {
        Self::new()
    }
}

/// 解析单个 SSE 块（一个或多个 `data:` 行 + 可能的 event/id 行）。
/// 取最后一个 data 行作为 payload（OpenAI 兼容每块单 data 行）。
/// 事件直写调用方缓冲：delta 增量与 finish_reason/usage 可同帧共存（TS 逐项
/// 处理语义——单事件模型无法表达 content+finish_reason 同帧）。
fn parse_sse_block(block: &str, events: &mut Vec<SseEvent>) {
    let mut data_payload: Option<&str> = None;
    for line in block.lines() {
        if let Some(rest) = line
            .strip_prefix("data:")
            .or_else(|| line.strip_prefix("data "))
        {
            let trimmed = rest.trim();
            if trimmed.is_empty() {
                continue;
            }
            data_payload = Some(trimmed);
        }
        // event:/id:/comment 行忽略
    }
    let Some(payload) = data_payload else {
        return;
    };
    if payload == "[DONE]" {
        events.push(SseEvent::Done);
        return;
    }
    // 627 号：直接类型化解析（一次 serde 解析、零 Value DOM）。旧形态
    // `from_str::<Value>` + `value.clone()` + `from_value` = 每帧两次解析
    // 加整棵 DOM 深拷贝；畸形/形态不符载荷 parse 失败 → 跳过，语义与旧
    // `unwrap_or(空 chunk)` 逐例等价。
    let Ok(chunk) = serde_json::from_str::<OpenAiChunk>(payload) else {
        return;
    };
    parse_openai_chunk(chunk, events);
}

#[derive(Debug, Deserialize)]
struct OpenAiChunk {
    #[serde(default)]
    choices: FirstChoice,
    #[serde(default)]
    usage: Option<OpenAiUsage>,
}

/// choices 字段只取首元素（OpenAI 兼容流每块单 choice，TS 语义即 `[0]`）。
/// 1784 号 0GC：自定义 Deserialize 走 seq visitor——首元素照常解析、其余
/// 元素 `IgnoredAny` 跳过，免去每帧一次 choices Vec 分配。null/非数组/元素
/// 类型不符仍走 serde `invalid_type` 报错 → 整帧跳过（与旧 Vec 形态逐例
/// 等价，含顶层 seq 形态载荷的报错路径）。
#[derive(Debug, Default)]
struct FirstChoice(OpenAiChoice);

impl<'de> Deserialize<'de> for FirstChoice {
    fn deserialize<D: serde::Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        struct FirstChoiceVisitor;

        impl<'de> serde::de::Visitor<'de> for FirstChoiceVisitor {
            type Value = FirstChoice;

            fn expecting(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
                formatter.write_str("choices 数组")
            }

            fn visit_seq<A: serde::de::SeqAccess<'de>>(
                self,
                mut seq: A,
            ) -> Result<FirstChoice, A::Error> {
                let choice = seq
                    .next_element::<OpenAiChoice>()?
                    .unwrap_or(OpenAiChoice::default());
                // 其余元素忽略（旧 Vec 形态同样只消费 first）
                while seq.next_element::<serde::de::IgnoredAny>()?.is_some() {}
                Ok(FirstChoice(choice))
            }
        }

        deserializer.deserialize_seq(FirstChoiceVisitor)
    }
}

#[derive(Debug, Default, Deserialize)]
struct OpenAiChoice {
    #[serde(default)]
    delta: Delta,
    #[serde(default)]
    finish_reason: Option<String>,
}

#[derive(Debug, Default, Deserialize)]
struct Delta {
    #[serde(default)]
    content: Option<String>,
    // pi-ai reasoningFields 同款三字段（llama.cpp reasoning_content / 其它
    // OpenAI 兼容 reasoning / reasoning_text），首个非空者生效（防重复）。
    #[serde(default)]
    reasoning_content: Option<String>,
    #[serde(default)]
    reasoning: Option<String>,
    #[serde(default)]
    reasoning_text: Option<String>,
    #[serde(default)]
    tool_calls: Vec<ToolCallDeltaRaw>,
}

#[derive(Debug, Deserialize)]
struct ToolCallDeltaRaw {
    index: u32,
    #[serde(default)]
    id: Option<String>,
    #[serde(default)]
    function: Option<ToolCallFunctionRaw>,
}

#[derive(Debug, Default, Deserialize)]
struct ToolCallFunctionRaw {
    #[serde(default)]
    name: Option<String>,
    #[serde(default)]
    arguments: Option<String>,
}

#[derive(Debug, Deserialize)]
struct OpenAiUsage {
    #[serde(default)]
    prompt_tokens: Option<u64>,
    #[serde(default)]
    completion_tokens: Option<u64>,
    #[serde(default)]
    total_tokens: Option<u64>,
    /// R80/1753 号：flatten 捕获全部剩余键（值已是解析产物，零重复解析成本）
    /// → 整对象交 utils/cache_usage 归一（各家缓存字段形态单源）。
    #[serde(flatten)]
    rest: serde_json::Map<String, serde_json::Value>,
}

fn parse_openai_chunk(chunk: OpenAiChunk, events: &mut Vec<SseEvent>) {
    // TS 逐项处理语义：delta 增量 / finish_reason 终态 / usage 可同帧共存
    // 627 号：消费式解构（事件直接 move 解析产物，免 content/reasoning/
    // finish_reason 的逐字段 clone——分配已发生在 serde 解析，不重复付）。
    let OpenAiChunk {
        choices: FirstChoice(choice),
        usage,
    } = chunk;
    {
        let OpenAiChoice {
            delta:
                Delta {
                    content,
                    reasoning_content,
                    reasoning,
                    reasoning_text,
                    tool_calls,
                },
            finish_reason,
        } = choice;
        if let Some(content) = content.filter(|text| !text.is_empty()) {
            events.push(SseEvent::Delta(content));
        }
        let reasoning = [reasoning_content, reasoning, reasoning_text]
            .into_iter()
            .flatten()
            .find(|text| !text.is_empty());
        if let Some(reasoning) = reasoning {
            events.push(SseEvent::ReasoningDelta(reasoning));
        }
        if let Some(tc) = tool_calls.first() {
            events.push(SseEvent::ToolCallDelta {
                index: tc.index,
                id: tc.id.clone(),
                name: tc.function.as_ref().and_then(|f| f.name.clone()),
                arguments: tc.function.as_ref().and_then(|f| f.arguments.clone()),
            });
        }
        if let Some(reason) = finish_reason.filter(|reason| !reason.is_empty()) {
            events.push(SseEvent::FinishReason(reason));
        }
    }
    if let Some(usage) = usage {
        // R80/1753 号：剩余键（flatten 捕获）交归一单源——OpenAI/DeepSeek/
        // Gemini/Anthropic 形态的缓存命中与写入统一提取。
        let rest = Value::Object(usage.rest);
        let cache_split = crate::utils::cache_usage::normalize_cache_usage(&rest);
        events.push(SseEvent::Usage {
            prompt_tokens: usage.prompt_tokens,
            completion_tokens: usage.completion_tokens,
            total_tokens: usage.total_tokens,
            cache_read_tokens: (cache_split.cache_read_tokens > 0)
                .then_some(cache_split.cache_read_tokens),
            cache_write_tokens: (cache_split.cache_write_tokens > 0)
                .then_some(cache_split.cache_write_tokens),
        });
    }
}

/// 便捷：把完整 SSE 文本一次性解析为所有事件。
pub fn parse_sse_stream(text: &str) -> Vec<SseEvent> {
    let mut parser = SseStreamParser::new();
    let mut events = Vec::new();
    parser.push(text, &mut events);
    parser.finish(&mut events);
    events
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_content_deltas() {
        let stream = "data: {\"choices\":[{\"delta\":{\"content\":\"你好\"}}]}\n\ndata: {\"choices\":[{\"delta\":{\"content\":\"世界\"}}]}\n\n";
        let events = parse_sse_stream(stream);
        let text: String = events
            .iter()
            .filter_map(|e| {
                if let SseEvent::Delta(s) = e {
                    Some(s.clone())
                } else {
                    None
                }
            })
            .collect();
        assert_eq!(text, "你好世界");
    }

    #[test]
    fn done_terminator() {
        let stream = "data: {\"choices\":[{\"delta\":{\"content\":\"x\"}}]}\n\ndata: [DONE]\n\n";
        let events = parse_sse_stream(stream);
        assert!(events.iter().any(|e| matches!(e, SseEvent::Done)));
    }

    #[test]
    fn reasoning_delta_first_non_empty_field_wins() {
        // reasoning_content 优先（llama.cpp 形态）。
        let events = parse_sse_stream(
            "data: {\"choices\":[{\"delta\":{\"reasoning_content\":\"让我想想\"}}]}\n\n",
        );
        assert_eq!(
            events,
            vec![SseEvent::ReasoningDelta("让我想想".to_string())]
        );
        // 无 reasoning_content 时 reasoning 兜底；两者同帧不重复（pi-ai 防重复语义）。
        let events =
            parse_sse_stream("data: {\"choices\":[{\"delta\":{\"reasoning\":\"B\"}}]}\n\n");
        assert_eq!(events, vec![SseEvent::ReasoningDelta("B".to_string())]);
        // content 与 reasoning 同帧：双双产出（pi-ai 双分支语义——content 块与
        // thinking 块独立累积；130 号 Vec 化后不再互相遮蔽）。
        let events = parse_sse_stream(
            "data: {\"choices\":[{\"delta\":{\"content\":\"正文\",\"reasoning_content\":\"思考\"}}]}\n\n",
        );
        assert_eq!(
            events,
            vec![
                SseEvent::Delta("正文".to_string()),
                SseEvent::ReasoningDelta("思考".to_string()),
            ]
        );
    }

    #[test]
    fn finish_reason_shares_frame_with_delta() {
        // 终态信号与增量同帧：两个事件都要产出（TS 逐项处理语义）。
        let events = parse_sse_stream(
            "data: {\"choices\":[{\"delta\":{\"content\":\"收尾\"},\"finish_reason\":\"stop\"}]}\n\n",
        );
        assert_eq!(
            events,
            vec![
                SseEvent::Delta("收尾".to_string()),
                SseEvent::FinishReason("stop".to_string()),
            ]
        );
        // 空帧（无 delta 无 finish_reason 无 usage）→ 零事件（原空占位移除）。
        let events = parse_sse_stream("data: {\"choices\":[{\"delta\":{}}]}\n\n");
        assert!(events.is_empty());
    }

    #[test]
    fn tool_call_delta() {
        let stream = "data: {\"choices\":[{\"delta\":{\"tool_calls\":[{\"index\":0,\"id\":\"call_1\",\"function\":{\"name\":\"write\",\"arguments\":\"{\\\"x\\\":\"}}]}}]}\n\n";
        let events = parse_sse_stream(stream);
        assert!(
            matches!(events.first(), Some(SseEvent::ToolCallDelta { index: 0, id, name, arguments }) if id.as_deref() == Some("call_1") && name.as_deref() == Some("write") && arguments.is_some())
        );
    }

    #[test]
    fn usage_frame() {
        let stream = "data: {\"choices\":[],\"usage\":{\"prompt_tokens\":10,\"completion_tokens\":5,\"total_tokens\":15}}\n\n";
        let events = parse_sse_stream(stream);
        assert!(matches!(
            events.first(),
            Some(SseEvent::Usage {
                prompt_tokens: Some(10),
                completion_tokens: Some(5),
                total_tokens: Some(15),
                cache_read_tokens: None,
                cache_write_tokens: None,
            })
        ));
    }

    /// R80/1753 号：缓存字段经归一单源提取——OpenAI 嵌套形态与 DeepSeek 平铺
    /// 形态各锁一帧；无缓存字段帧 None；缓存写只认 Anthropic 形态。
    #[test]
    fn usage_frame_cache_fields_normalized() {
        // OpenAI chat completions 嵌套形态。
        let events = parse_sse_stream(
            "data: {\"choices\":[],\"usage\":{\"prompt_tokens\":1200,\"completion_tokens\":300,\"total_tokens\":1500,\"prompt_tokens_details\":{\"cached_tokens\":1024}}}\n\n",
        );
        assert!(matches!(
            events.first(),
            Some(SseEvent::Usage {
                cache_read_tokens: Some(1024),
                cache_write_tokens: None,
                ..
            })
        ));
        // DeepSeek 平铺形态 + Anthropic 写缓存形态（一帧双家字段不现实，
        // 分帧各验读写两侧）。
        let events = parse_sse_stream(
            "data: {\"choices\":[],\"usage\":{\"prompt_tokens\":10240,\"prompt_cache_hit_tokens\":2048,\"prompt_cache_miss_tokens\":8192,\"completion_tokens\":400,\"total_tokens\":10640}}\n\n",
        );
        assert!(matches!(
            events.first(),
            Some(SseEvent::Usage {
                cache_read_tokens: Some(2048),
                cache_write_tokens: None,
                ..
            })
        ));
        let events = parse_sse_stream(
            "data: {\"choices\":[],\"usage\":{\"input_tokens\":5000,\"output_tokens\":400,\"cache_read_input_tokens\":4096,\"cache_creation_input_tokens\":1025}}\n\n",
        );
        assert!(matches!(
            events.first(),
            Some(SseEvent::Usage {
                cache_read_tokens: Some(4096),
                cache_write_tokens: Some(1025),
                ..
            })
        ));
        // 无缓存字段 → None（None=上游未提供，与命中 0 值区分）。
        let events = parse_sse_stream(
            "data: {\"choices\":[],\"usage\":{\"prompt_tokens\":10,\"completion_tokens\":5,\"total_tokens\":15}}\n\n",
        );
        assert!(matches!(
            events.first(),
            Some(SseEvent::Usage {
                cache_read_tokens: None,
                cache_write_tokens: None,
                ..
            })
        ));
    }

    #[test]
    fn incremental_chunks_buffer() {
        let mut p = SseStreamParser::new();
        let mut events = Vec::new();
        // 跨 chunk 的不完整行（1784 号：事件直写调用方复用缓冲）
        p.push(
            "data: {\"choices\":[{\"delta\":{\"content\":\"a\"}}",
            &mut events,
        );
        assert!(events.is_empty());
        p.push("]}\n\n", &mut events);
        assert_eq!(events.len(), 1);
    }

    #[test]
    fn skips_non_data_lines() {
        let stream =
            ": comment\nevent: ping\ndata: {\"choices\":[{\"delta\":{\"content\":\"ok\"}}]}\n\n";
        let events = parse_sse_stream(stream);
        assert!(events
            .iter()
            .any(|e| matches!(e, SseEvent::Delta(s) if s == "ok")));
    }

    #[test]
    fn finish_flushes_last_frame() {
        let mut p = SseStreamParser::new();
        let mut events = Vec::new();
        p.push(
            "data: {\"choices\":[{\"delta\":{\"content\":\"end\"}}]}",
            &mut events,
        ); // 无尾随 \n\n
        p.finish(&mut events);
        assert!(events
            .iter()
            .any(|e| matches!(e, SseEvent::Delta(s) if s == "end")));
    }

    /// 1784 号（头指针扫描重写回归锁定）：\r\n\r\n 分隔符劈在 chunk 边界上
    /// 时仍要正确断帧——4 字节分隔符跨 3 次 push 到齐。
    #[test]
    fn crlf_separator_split_across_chunks() {
        let frame = "data: {\"choices\":[{\"delta\":{\"content\":\"甲\"}}]}\r\n\r\n";
        let mut p = SseStreamParser::new();
        let mut events = Vec::new();
        for (i, chunk) in frame.char_indices() {
            let start = i;
            let end = (start + chunk.len_utf8()).min(frame.len());
            p.push(&frame[start..end], &mut events);
        }
        p.finish(&mut events);
        assert!(
            events
                .iter()
                .any(|e| matches!(e, SseEvent::Delta(s) if s == "甲")),
            "CRLF 分隔符跨 chunk 切分后 Delta 丢失：{events:?}"
        );
        assert_eq!(events.len(), 1, "重复事件=分隔符误判：{events:?}");
    }

    #[test]
    fn crlf_separators() {
        let stream = "data: {\"choices\":[{\"delta\":{\"content\":\"a\"}}]}\r\n\r\ndata: {\"choices\":[{\"delta\":{\"content\":\"b\"}}]}\r\n\r\n";
        let text: String = parse_sse_stream(stream)
            .iter()
            .filter_map(|e| {
                if let SseEvent::Delta(s) = e {
                    Some(s.clone())
                } else {
                    None
                }
            })
            .collect();
        assert_eq!(text, "ab");
    }

    #[test]
    fn malformed_or_mismatched_payloads_are_skipped() {
        // 627 号：类型化解析后形态不符载荷仍整帧跳过（旧 from_value
        // unwrap_or 空 chunk 的等价语义——非法 JSON/非对象/字段类型不符）。
        // 非法 JSON。
        assert!(parse_sse_stream("data: {not json}\n\n").is_empty());
        // 合法 JSON 但非对象。
        assert!(parse_sse_stream("data: [1,2,3]\n\n").is_empty());
        assert!(parse_sse_stream("data: \"ok\"\n\n").is_empty());
        assert!(parse_sse_stream("data: 42\n\n").is_empty());
        // 对象但字段类型不符（choices 非数组、usage 非对象）→ 整帧跳过。
        assert!(parse_sse_stream("data: {\"choices\": 5}\n\n").is_empty());
        assert!(
            parse_sse_stream("data: {\"choices\":[],\"usage\":{\"prompt_tokens\":\"x\"}}\n\n")
                .is_empty()
        );
        // 跳过不影响后续正常帧。
        let events = parse_sse_stream(
            "data: [1,2,3]\n\ndata: {\"choices\":[{\"delta\":{\"content\":\"好\"}}]}\n\n",
        );
        assert_eq!(events, vec![SseEvent::Delta("好".to_string())]);
    }
}
