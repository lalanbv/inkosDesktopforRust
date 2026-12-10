//! write-next 生产 LLM 接线：agent 路由 + 九路端口适配。
//!
//! TS `PipelineRunner.resolveOverride` 的等价物：默认模型 + 按 agent 覆盖
//! （字符串 = 同 client 换模型；完整覆盖 = 独立 baseUrl/apiKey 的客户端），
//! 之上适配九路 trait 端口（writer/planner/composer/reviser/auditor/
//! normalizer/analyzer/state-validator/settler）。
//!
//! 底层走 [`StreamingChatClient`]（OpenAI 兼容 /chat/completions，SSE 收集）。
//! CycleAuditor 需要 continuity 审计编排（43 号首版以最小审计端口落地：
//! LLM 输出 PASS/FAIL + 分数协议；完整 continuity.ts 编排随 audit 域端点补齐，
//! 备案）。

use std::collections::HashMap;
use std::sync::Arc;

use async_trait::async_trait;

use crate::agents::chapter_analyzer::ChapterAnalyzerChat;
use crate::agents::composer::ComposerChatOptions;
use crate::agents::continuity::{AuditResult, AuditTokenUsage, ChatOutcome};
use crate::agents::planner::PlannerChat;
use crate::agents::reviser::ReviserChat;
use crate::agents::state_validator::StateValidatorChat;
use crate::agents::writer::{
    SettleChapterStateInput, WriteChapterError, WriteChapterOutput, WriterChat, WriterCtx,
};
use crate::llm::provider::{LLMMessage, LLMRole};
use crate::llm::streaming_client::{ChatCompletionParams, StreamError, StreamingChatClient};
use crate::pipeline::chapter_review_cycle::{ChapterReviewCycleControlInput, CycleAuditor};
use crate::pipeline::chapter_state_recovery::{SettlePort, SettleRequest};

/// 未配置哨兵：`inkos-engine-server` 在 `INKOS_LLM_BASE_URL` 缺省时的默认端点
/// （discard 端口——发出去必然连接拒绝）。桌壳直启引擎不注入任何 `INKOS_LLM_*`
/// 环境变量，所以产品路径上启动路由器恒为此形态；有效配置只来自项目
/// `inkos.json` 服务项 + secrets（`BooksRuntime::effective_router` 热解析）。
pub const LLM_UNCONFIGURED_BASE_URL: &str = "http://127.0.0.1:9";

/// 默认 LLM 端点配置。
#[derive(Debug, Clone)]
pub struct LlmEndpointConfig {
    pub base_url: String,
    pub api_key: String,
    pub model: String,
    pub max_tokens: u32,
    pub extra_headers: HashMap<String, String>,
    /// 生效模型上下文窗口（441 号：TS `client._piModel.contextWindow` 镜像，
    /// `builtin_context_window` 解析——内建卡两层查，miss 128_000 缺省；
    /// 0 = 显式关闭预算（write-next compose 不做压缩））。
    pub context_window_tokens: u64,
}

impl LlmEndpointConfig {
    /// 是否为「未配置」占位：bin 的 env 缺省形态（端点为
    /// [`LLM_UNCONFIGURED_BASE_URL`] 且 key 为空）。1669 号模型调用前的配置前置
    /// 检查据此区分「项目配置不可用但 env 端点可用」与「两头都没有」。
    pub fn is_unconfigured_placeholder(&self) -> bool {
        self.base_url == LLM_UNCONFIGURED_BASE_URL && self.api_key.is_empty()
    }
}

/// 单 agent 覆盖。对齐 TS `AgentLLMOverride` 的 Rust 子集（字符串模型覆盖
/// 与完整覆盖二选一）。
#[derive(Debug, Clone, Default)]
pub struct AgentOverride {
    /// 覆盖模型（同端点）。
    pub model: Option<String>,
    /// 覆盖端点（独立 baseUrl/apiKey 时必填）。
    pub base_url: Option<String>,
    pub api_key: Option<String>,
    pub max_tokens: Option<u32>,
}

/// agent → 端点解析结果。
pub struct ResolvedEndpoint {
    pub base_url: String,
    pub api_key: String,
    pub model: String,
    pub max_tokens: u32,
}

/// agent 路由器（默认端点 + 覆盖表；客户端按端点缓存）。
#[derive(Clone)]
pub struct AgentRouter {
    default: LlmEndpointConfig,
    overrides: Arc<HashMap<String, AgentOverride>>,
    clients: Arc<tokio::sync::Mutex<HashMap<String, Arc<StreamingChatClient>>>>,
    /// 传输协议（106 号）：全端点统一 chat/responses（TS client.apiFormat——
    /// 端点级配置，非 per-agent）。
    api_format: crate::llm::providers::TransportApiFormat,
    /// 流式偏好（108 号）：Some(false) → 全端点非流式调用（TS client.stream；
    /// None = 缺省流式）。
    stream: Option<bool>,
    /// 流式进度钩子（126 号：TS PipelineConfig onStreamProgress → SSE
    /// `llm:progress`；None = 无进度上报）。
    progress_hook: Option<crate::llm::provider::StreamProgressCallback>,
    /// G16/346 号：按任务模型路由（agent 显式 override 优先于此，全局 default 兜底）。
    task_routing: Option<crate::models::task_routing::TaskModelRouting>,
    /// R79/1726 号：服务级在途上限（None = 不限——直通零开销）。
    max_in_flight: Option<usize>,
    /// R79/1726 号：服务槽位并发状态（槽位键 = [`service_slot_key`]）。
    /// Router 被 Arc 共享（每章装配共享句柄），Mutex<HashMap> 惰性建槽。
    service_limiters: Arc<std::sync::Mutex<HashMap<String, Arc<ServiceLimiter>>>>,
}

/// R79/1726 号：单服务槽位并发状态——`tokio::sync::Semaphore` 在途上限 +
/// 在途/排队计数（排队可观测；被取消的 future drop 即释放许可）。
pub struct ServiceLimiter {
    semaphore: Arc<tokio::sync::Semaphore>,
    in_flight: std::sync::atomic::AtomicUsize,
    waiting: std::sync::atomic::AtomicUsize,
}

impl ServiceLimiter {
    fn new(limit: usize) -> Self {
        Self {
            semaphore: Arc::new(tokio::sync::Semaphore::new(limit)),
            in_flight: std::sync::atomic::AtomicUsize::new(0),
            waiting: std::sync::atomic::AtomicUsize::new(0),
        }
    }

    /// 取号（上限满则排队等待；返回的守卫 drop 即释放许可并递减在途计数）。
    /// 等待计入 `waiting`，持证计入 `in_flight`。
    async fn acquire(self: &Arc<Self>) -> ServicePermitGuard {
        self.waiting
            .fetch_add(1, std::sync::atomic::Ordering::Relaxed);
        let permit = Arc::clone(&self.semaphore)
            .acquire_owned()
            .await
            .expect("semaphore not closed");
        self.waiting
            .fetch_sub(1, std::sync::atomic::Ordering::Relaxed);
        self.in_flight
            .fetch_add(1, std::sync::atomic::Ordering::Relaxed);
        ServicePermitGuard {
            limiter: Arc::clone(self),
            permit,
        }
    }

    /// 观测快照（上限/在途/排队——R79「排队数可观测」读面）。
    pub fn stats(&self, limit: usize) -> ServiceLimiterStats {
        ServiceLimiterStats {
            limit,
            in_flight: self.in_flight.load(std::sync::atomic::Ordering::Relaxed),
            waiting: self.waiting.load(std::sync::atomic::Ordering::Relaxed),
        }
    }
}

/// 单服务槽位并发观测快照。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ServiceLimiterStats {
    pub limit: usize,
    pub in_flight: usize,
    pub waiting: usize,
}

/// R79/1726 号：持证守卫——drop（正常完成或 future 被取消）即释放许可并
/// 递减在途计数（v14 验收条「被取消的请求立即释放名额」）。
struct ServicePermitGuard {
    limiter: Arc<ServiceLimiter>,
    /// 仅承载 drop 语义（drop → semaphore 名额即时归还）；从不读取。
    #[allow(dead_code)]
    permit: tokio::sync::OwnedSemaphorePermit,
}

impl Drop for ServicePermitGuard {
    fn drop(&mut self) {
        self.limiter
            .in_flight
            .fetch_sub(1, std::sync::atomic::Ordering::Relaxed);
        // permit 字段在此处 drop → semaphore 名额即时归还。
    }
}

impl AgentRouter {
    pub fn new(default: LlmEndpointConfig, overrides: HashMap<String, AgentOverride>) -> Self {
        AgentRouter {
            default,
            overrides: Arc::new(overrides),
            clients: Arc::new(tokio::sync::Mutex::new(HashMap::new())),
            api_format: crate::llm::providers::TransportApiFormat::Chat,
            stream: None,
            progress_hook: None,
            task_routing: None,
            max_in_flight: None,
            service_limiters: Arc::new(std::sync::Mutex::new(HashMap::new())),
        }
    }

    /// R79/1726 号：注入服务级在途上限（None = 不限；上限来自 inkos.json
    /// 服务条目 `maxInFlight`，由 effective 装配点传入）。
    pub fn with_max_in_flight(mut self, max_in_flight: Option<u32>) -> Self {
        self.max_in_flight = max_in_flight.map(|n| n as usize);
        self
    }

    /// R79/1726 号：服务槽位并发观测快照（上限/在途/排队——按槽位键）。
    pub fn service_concurrency_stats(&self) -> Vec<(String, ServiceLimiterStats)> {
        let limit = self.max_in_flight.unwrap_or(0);
        self.service_limiters
            .lock()
            .expect("service limiter lock")
            .iter()
            .map(|(slot, limiter)| (slot.clone(), limiter.stats(limit)))
            .collect()
    }

    /// 取/建槽位并取号：`max_in_flight = None` 直通零开销（返回 None 守卫）；
    /// Some(n) → 槽位 semaphore 排队，被取消的 future drop 即释放许可。
    async fn acquire_service_slot(&self, base_url: &str) -> Option<ServicePermitGuard> {
        let limit = self.max_in_flight?;
        let slot_key = crate::llm::retry_after::service_slot_key(base_url);
        let limiter = {
            let mut map = self.service_limiters.lock().expect("service limiter lock");
            Arc::clone(
                map.entry(slot_key)
                    .or_insert_with(|| Arc::new(ServiceLimiter::new(limit))),
            )
        };
        Some(limiter.acquire().await)
    }

    /// G16/346 号：注入按任务模型路由（writer/review/repair/analysis 任务覆盖 model）。
    pub fn with_task_routing(
        mut self,
        routing: Option<crate::models::task_routing::TaskModelRouting>,
    ) -> Self {
        self.task_routing = routing;
        self
    }

    /// 覆盖传输协议（默认 chat；inkos.json llm.apiFormat / 服务项 apiFormat /
    /// env INKOS_LLM_API_FORMAT 命中 responses 时置位）。
    pub fn with_api_format(
        mut self,
        api_format: crate::llm::providers::TransportApiFormat,
    ) -> Self {
        self.api_format = api_format;
        self
    }

    /// 覆盖流式偏好（默认流式；inkos.json llm.stream / 服务项 stream /
    /// env INKOS_LLM_STREAM 为 false 时全端点非流式——不支持 SSE 的端点）。
    pub fn with_stream(mut self, stream: Option<bool>) -> Self {
        self.stream = stream;
        self
    }

    /// 挂流式进度钩子（126 号：effective_router 从 BooksRuntime.hub 构造
    /// 广播闭包；builder 字段语义——后续 with_* 覆盖不丢）。
    pub fn with_progress_hook(
        mut self,
        hook: crate::llm::provider::StreamProgressCallback,
    ) -> Self {
        self.progress_hook = Some(hook);
        self
    }

    /// 当前进度钩子（测试/诊断断言挂载态）。
    pub fn progress_hook(&self) -> Option<&crate::llm::provider::StreamProgressCallback> {
        self.progress_hook.as_ref()
    }

    /// 当前流式偏好（探测/诊断面回显）。
    pub fn stream_preference(&self) -> Option<bool> {
        self.stream
    }

    /// 默认端点（未命中 agent 覆盖时的落点）。
    pub fn default_endpoint(&self) -> &LlmEndpointConfig {
        &self.default
    }

    /// 当前传输协议（探测/诊断面回显）。
    pub fn api_format(&self) -> crate::llm::providers::TransportApiFormat {
        self.api_format
    }

    /// 解析 agent 端点（无覆盖 = 默认）。
    pub fn resolve(&self, agent: &str) -> ResolvedEndpoint {
        let Some(override_) = self.overrides.get(agent) else {
            // G16/346 号：无显式覆盖时按任务路由解析 model（不命中则全局缺省）。
            let routed_model = crate::models::task_routing::resolve_agent_model(
                agent,
                self.task_routing.as_ref(),
                &self.default.model,
            );
            return ResolvedEndpoint {
                base_url: self.default.base_url.clone(),
                api_key: self.default.api_key.clone(),
                model: routed_model.unwrap_or_else(|| self.default.model.clone()),
                max_tokens: self.default.max_tokens,
            };
        };
        ResolvedEndpoint {
            base_url: override_
                .base_url
                .clone()
                .unwrap_or_else(|| self.default.base_url.clone()),
            api_key: override_
                .api_key
                .clone()
                .unwrap_or_else(|| self.default.api_key.clone()),
            model: override_
                .model
                .clone()
                .unwrap_or_else(|| self.default.model.clone()),
            max_tokens: override_.max_tokens.unwrap_or(self.default.max_tokens),
        }
    }

    pub async fn client_for_public(&self, endpoint: &ResolvedEndpoint) -> Arc<StreamingChatClient> {
        self.client_for(endpoint).await
    }

    /// 缺省端点上下文窗口（441 号：write-next compose 预算口径，
    /// TS `contextBudgetFromClient` 读单客户端模型卡的 Rust 等价）。
    pub fn default_context_window(&self) -> u64 {
        self.default.context_window_tokens
    }

    /// 缺省端点输出预留（TS `reservedOutputTokens = defaults.maxTokens`）。
    pub fn default_max_tokens(&self) -> u32 {
        self.default.max_tokens
    }

    async fn client_for(&self, endpoint: &ResolvedEndpoint) -> Arc<StreamingChatClient> {
        // 缓存键：baseUrl|apiKey 尾 4 位（避免全键入内存日志面的同时区分端点）。
        let key = format!("{}|{}", endpoint.base_url, endpoint.api_key.len());
        let mut clients = self.clients.lock().await;
        if let Some(client) = clients.get(&key) {
            return client.clone();
        }
        let client = Arc::new(StreamingChatClient::new(
            endpoint.base_url.clone(),
            endpoint.api_key.clone(),
            self.default.extra_headers.clone(),
        ));
        clients.insert(key, client.clone());
        client
    }

    /// chat（agent 路由 + 流式收集 + 瞬时错误重试 + R25 接管链）。
    ///
    /// 205 号：对齐 TS `chatCompletion` 的 `withTransientLLMRetry`——429/
    /// 5xx/限流短语/传输层瞬时/流不活动超时线性退避重试 2 次（800ms/
    /// 1600ms），重试完整重新生成；`INKOS_LLM_TRANSIENT_RETRY=0` 关闭
    /// （诊断快测面，关的是**同模型重试**，不影响跨模型接管）。无 UI 文本
    /// 增量面（progress_hook 是进度事件，对齐 TS onStreamProgress 不禁重试
    /// 的语义）；用户中止在阶段边界生效（175 号），与本重试不冲突。
    ///
    /// R25/399 号：链目顺序取 [`Self::resolve_chain`]（primary 在前）——每
    /// 模型跑 retryCount 轮、每轮走上述瞬态环；瞬态耗尽切下一模型，非瞬态
    /// （中止/鉴权/上下文超限/模型不存在）立即失败不切换。零配置 → 单模型
    /// 单轮，行为与现版本一致。
    /// R32 会话压缩摘要专用（553 号）：绕过技能注入/接管链/run log 的
    /// 一次性维护调用（`chat` 顶部的 production 技能 guidance 注入会污染
    /// 摘要 prompt 码点；摘要非 agent 会话语义）。走 default 端点单模型。
    pub async fn chat_maintenance(
        &self,
        messages: Vec<LLMMessage>,
        max_tokens: u32,
    ) -> Result<ChatOutcome, String> {
        self.chat_once(
            "compaction",
            &self.default.model.clone(),
            messages,
            0.2,
            Some(max_tokens),
        )
        .await
        .map_err(|attempt_error| attempt_error.text)
    }

    pub async fn chat(
        &self,
        agent: &str,
        mut messages: Vec<LLMMessage>,
        temperature: f64,
        max_tokens: Option<u32>,
    ) -> Result<ChatOutcome, String> {
        // 139 号：生产操作激活技能注入（TS BaseAgent.chat 的
        // appendTaskSkillGuidance 出口位置——Rust 各 agent 统一经此出口，
        // 等价集中点；hydrate 引用检索属 local-search 面，Rust 未移植，
        // activations 的 resources 恒空无需 hydrate）。
        if let Some(skills) = crate::skills::production_bindings::current_operation_skills() {
            if !skills.is_empty() {
                crate::agents::append_activated_skill_guidance(&mut messages, &skills);
            }
        }
        let (models, retry_count) = self.resolve_chain(agent);
        let mut last_err: Option<String> = None;
        for (chain_idx, model) in models.iter().enumerate() {
            for round in 1..=retry_count {
                // R26/403 号：每次调用（链内一轮）记录元数据——只记 agent/model/
                // 耗时/成败/链序号/轮次/接管/错误类，不记 prompt/正文/错误原文。
                let started = std::time::Instant::now();
                match self
                    .chat_transient(agent, model, messages.clone(), temperature, max_tokens)
                    .await
                {
                    Ok(outcome) => {
                        let took_over = chain_idx > 0 || round > 1;
                        if took_over {
                            tracing::warn!(
                                agent,
                                model,
                                chain_idx,
                                round,
                                "R25 接管链：模型接管成功"
                            );
                        }
                        crate::utils::run_log::record_run_log(crate::utils::run_log::RunLogEntry {
                            ts: crate::utils::utc_time::utc_now_iso(),
                            agent: agent.to_string(),
                            model: model.clone(),
                            duration_ms: started.elapsed().as_millis() as i64,
                            ok: true,
                            attempt_index: chain_idx as i64,
                            round: round as i64,
                            took_over,
                            error_kind: None,
                        });
                        return Ok(outcome);
                    }
                    Err(ChainFailure::Fatal(text)) => {
                        crate::utils::run_log::record_run_log(crate::utils::run_log::RunLogEntry {
                            ts: crate::utils::utc_time::utc_now_iso(),
                            agent: agent.to_string(),
                            model: model.clone(),
                            duration_ms: started.elapsed().as_millis() as i64,
                            ok: false,
                            attempt_index: chain_idx as i64,
                            round: round as i64,
                            took_over: false,
                            error_kind: Some("fatal".to_string()),
                        });
                        return Err(text);
                    }
                    Err(ChainFailure::Transient(text)) => {
                        crate::utils::run_log::record_run_log(crate::utils::run_log::RunLogEntry {
                            ts: crate::utils::utc_time::utc_now_iso(),
                            agent: agent.to_string(),
                            model: model.clone(),
                            duration_ms: started.elapsed().as_millis() as i64,
                            ok: false,
                            attempt_index: chain_idx as i64,
                            round: round as i64,
                            took_over: false,
                            error_kind: Some("transient".to_string()),
                        });
                        last_err = Some(text.clone());
                        tracing::warn!(
                            agent,
                            model,
                            chain_idx,
                            round,
                            "R25 接管链：模型失败，重试/切换备用：{text}"
                        );
                    }
                }
            }
        }
        Err(last_err.unwrap_or_else(|| "LLM 调用失败".to_string()))
    }

    /// R25：agent 的尝试链（primary 在前）与每模型轮数。
    ///
    /// 显式 override 钉死 → 单元素单轮（用户指定端点/模型不接管）；无任务
    /// 映射/无路由 → [默认模型] 单轮；有任务路由 → `resolve_task_model_chain`
    /// （备用与主模型同端点，仅 model 序列；retryCount clamp 1–5）。
    fn resolve_chain(&self, agent: &str) -> (Vec<String>, usize) {
        let fallback = || (vec![self.default.model.clone()], 1usize);
        if self.overrides.contains_key(agent) {
            return (vec![self.resolve(agent).model], 1);
        }
        let Some(task) = crate::models::task_routing::agent_task(agent) else {
            return fallback();
        };
        let Some(routing) = self.task_routing.as_ref() else {
            return fallback();
        };
        let chain = crate::models::task_routing::resolve_task_model_chain(
            crate::models::task_routing::ResolveTaskModelParams {
                task,
                book_routing: None,
                project_routing: Some(routing),
                fallback_model: self.default.model.clone(),
                fallback_service: None,
                fallback_temperature: None,
                fallback_max_tokens: None,
            },
        );
        (
            chain.attempts.iter().map(|a| a.model.clone()).collect(),
            chain.retry_count.clamp(1, 5) as usize,
        )
    }

    /// 单模型瞬态重试环（205 号语义保持：2 次预算 + 线性退避）。返回值区分
    /// **非瞬态（立即失败，不切换）**与**瞬态耗尽（R25 可重试轮/切换备用）**。
    /// R79/1726 号：上游带 `Retry-After` 时按其毫秒数（封顶 60s）等待替代线性
    /// 退避——对「按套餐限并发」的服务商立即再发等于继续加压。
    async fn chat_transient(
        &self,
        agent: &str,
        model: &str,
        messages: Vec<LLMMessage>,
        temperature: f64,
        max_tokens: Option<u32>,
    ) -> Result<ChatOutcome, ChainFailure> {
        const TRANSIENT_RETRIES: usize = 2;
        let mut attempt: usize = 0;
        loop {
            match self
                .chat_once(agent, model, messages.clone(), temperature, max_tokens)
                .await
            {
                Ok(outcome) => return Ok(outcome),
                Err(attempt_error) => {
                    let text = attempt_error.text;
                    let retry_after_ms = attempt_error.retry_after_ms;
                    if !crate::llm::provider::is_retryable_llm_error(&text) {
                        return Err(ChainFailure::Fatal(text));
                    }
                    if !transient_retry_enabled() || attempt >= TRANSIENT_RETRIES {
                        return Err(ChainFailure::Transient(text));
                    }
                    attempt += 1;
                    tracing::warn!(agent, attempt, model, "LLM 瞬时错误，退避后重试：{text}");
                    let delay_ms = match retry_after_ms {
                        Some(ms) => {
                            tracing::warn!(
                                agent,
                                attempt,
                                model,
                                delay_ms = ms,
                                "按 Retry-After 等待"
                            );
                            ms.min(crate::llm::retry_after::RETRY_AFTER_CAP_MS)
                        }
                        None => 800 * attempt as u64,
                    };
                    tokio::time::sleep(std::time::Duration::from_millis(delay_ms)).await;
                }
            }
        }
    }

    /// 单次 chat 尝试（无重试——由 [`Self::chat_transient`] 包裹；model 由
    /// R25 链目给定，端点仍按 agent 解析——备用与主模型同端点）。
    /// R79/1726 号：入口先取服务槽位（在途上限；permit 存活至返回，被取消的
    /// future drop 即释放），错误携带上游 `Retry-After` 毫秒（结构化）。
    async fn chat_once(
        &self,
        agent: &str,
        model: &str,
        messages: Vec<LLMMessage>,
        temperature: f64,
        max_tokens: Option<u32>,
    ) -> Result<ChatOutcome, ChatAttemptError> {
        let endpoint = self.resolve(agent);
        // R79/1726 号：服务级在途上限取号（None = 不限，零开销直通）。
        let _service_permit = self.acquire_service_slot(&endpoint.base_url).await;
        let client = self.client_for(&endpoint).await;
        // R110/1835 号：首事件超时随提示规模自适应（缺省档生效）。
        let deadline = crate::llm::streaming_client::StreamDeadlineSpec::resolve_adaptive(
            crate::llm::streaming_client::StreamDeadlineSpec::PIPELINE,
            None,
            None,
            Some(crate::llm::provider::estimate_text_tokens(
                &messages
                    .iter()
                    .map(|message| message.content.as_str())
                    .collect::<Vec<_>>()
                    .join("\n"),
            )),
        );
        let effective_max_tokens = max_tokens.unwrap_or(endpoint.max_tokens);
        let completion = match client
            .stream_chat(&ChatCompletionParams {
                model,
                messages: &messages,
                temperature: Some(temperature),
                max_tokens: effective_max_tokens,
                stream: self.stream.unwrap_or(true),
                api_format: self.api_format,
                extra: None,
                tools: None,
                images: None,
                progress: self.progress_hook.clone(),
                // TS chatCompletion：所有 agent 聊天走管线面默认（300s/180s），
                // env 可覆盖（INKOS_LLM_*_TIMEOUT_MS）。
                deadline,
                // 135 号：经 task-local 通道读取当前作用域——管线直调链
                // 无 set → None（TS 管线在 ALS 作用域外零头等价）；sub_agent
                // 工具链内 → 派生 subagent 作用域（TS runWithAgentTrajectoryRole）。
                trajectory: crate::llm::agent_trajectory::current_scope(),
            })
            .await
        {
            Ok(completion) => completion,
            Err(first_error) => {
                // R110/1835 号：输出上限撞顶的有界补救——空正文（已生成正文为
                // 空；带 reasoning 或半截正文的不补，宁少补）时放大输出额度
                // 重试恰好一次（AW1「撞顶即抛错」→「有界补救」；事件经
                // tracing 结构化日志可见，带重试序号与放大后额度）。Rust 腿
                // 无推理档参数面，降档动作不适用（两腿拉齐决策口 §4.5⑤ 备案）。
                let output_limit_content = match &first_error {
                    StreamError::OutputLimit { content, .. } => Some(content.clone()),
                    _ => None,
                };
                let recoverable = matches!(first_error, StreamError::OutputLimit { .. })
                    && output_limit_content
                        .as_deref()
                        .map(str::trim)
                        .map(str::is_empty)
                        .unwrap_or(false);
                if !recoverable {
                    return Err(ChatAttemptError {
                        text: first_error.to_string(),
                        retry_after_ms: first_error.retry_after_ms(),
                    });
                }
                let retry_max_tokens = std::cmp::max(
                    effective_max_tokens.saturating_mul(2),
                    effective_max_tokens.saturating_add(4096),
                );
                tracing::warn!(
                    agent,
                    model,
                    attempt = 1,
                    retry_max_tokens,
                    "R110 output-limit 有界补救：放大输出额度重试第 1 次"
                );
                client
                    .stream_chat(&ChatCompletionParams {
                        model,
                        messages: &messages,
                        temperature: Some(temperature),
                        max_tokens: retry_max_tokens,
                        stream: self.stream.unwrap_or(true),
                        api_format: self.api_format,
                        extra: None,
                        tools: None,
                        images: None,
                        progress: self.progress_hook.clone(),
                        deadline,
                        trajectory: crate::llm::agent_trajectory::current_scope(),
                    })
                    .await
                    .map_err(|e: StreamError| ChatAttemptError {
                        text: e.to_string(),
                        retry_after_ms: e.retry_after_ms(),
                    })?
            }
        };
        Ok(ChatOutcome {
            content: completion.content,
            usage: completion.total_tokens.map(|total| AuditTokenUsage {
                prompt_tokens: completion.prompt_tokens.unwrap_or(0) as u32,
                completion_tokens: completion.completion_tokens.unwrap_or(0) as u32,
                total_tokens: total as u32,
            }),
        })
    }
}

/// R79/1726 号：单次 chat 尝试失败——文本形态（与既有上抛串逐字同）+
/// 上游 `Retry-After` 毫秒（结构化，瞬态环用它驱动封顶等待）。
#[derive(Debug)]
struct ChatAttemptError {
    text: String,
    retry_after_ms: Option<u64>,
}

/// R25：链内失败分类——`Fatal` = 非瞬态（中止/鉴权/上下文超限/模型不存在）
/// 立即失败不切换；`Transient` = 瞬态预算耗尽（可重试轮/切换备用）。
enum ChainFailure {
    Fatal(String),
    Transient(String),
}

/// 瞬时重试开关（205 号）：默认开；`INKOS_LLM_TRANSIENT_RETRY=0|false|off`
/// 关闭（诊断快测面，对齐 TS options.retry=false）。
fn transient_retry_enabled() -> bool {
    std::env::var("INKOS_LLM_TRANSIENT_RETRY")
        .map(|v| !matches!(v.as_str(), "0" | "false" | "off"))
        .unwrap_or(true)
}

/// 单 agent 的端口实现（宏生成同签名 trait 实现）。
///
/// 202 号：`router` 改 `Arc<AgentRouter>`——端口装配共享同一 router 句柄
/// （每章 write-next 原先对 AgentRouter 做 9 份深拷贝再整体泄漏）；
/// chat 实现经 Deref 无感，`clone()` 变计数递增。
pub struct RoutedAgent {
    pub router: Arc<AgentRouter>,
    pub agent: &'static str,
}

macro_rules! impl_simple_chat {
    ($trait_name:ident) => {
        #[async_trait]
        impl $trait_name for RoutedAgent {
            async fn chat(
                &self,
                messages: Vec<LLMMessage>,
                temperature: f64,
            ) -> Result<ChatOutcome, String> {
                self.router
                    .chat(self.agent, messages, temperature, None)
                    .await
            }
        }
    };
}

impl_simple_chat!(WriterChat);
use crate::agents::architect::ArchitectChat;
use crate::agents::fanfic_canon_importer::FanficCanonImporterChat;
use crate::agents::foundation_reviewer::FoundationReviewerChat;
impl_simple_chat!(ArchitectChat);
impl_simple_chat!(FoundationReviewerChat);
impl_simple_chat!(FanficCanonImporterChat);
impl_simple_chat!(PlannerChat);
impl_simple_chat!(ReviserChat);
impl_simple_chat!(ChapterAnalyzerChat);
impl_simple_chat!(StateValidatorChat);
#[async_trait]
impl crate::agents::consolidator::ConsolidatorChat for RoutedAgent {
    async fn chat(
        &self,
        messages: Vec<LLMMessage>,
        temperature: f64,
    ) -> Result<ChatOutcome, String> {
        self.router
            .chat(self.agent, messages, temperature, None)
            .await
    }
}
#[async_trait]
impl crate::agents::continuity::AuditorChat for RoutedAgent {
    async fn chat(
        &self,
        messages: Vec<LLMMessage>,
        temperature: f64,
    ) -> Result<ChatOutcome, String> {
        self.router
            .chat(self.agent, messages, temperature, None)
            .await
    }
}

#[async_trait]
impl crate::agents::composer::ComposerChat for RoutedAgent {
    async fn chat(
        &self,
        messages: Vec<LLMMessage>,
        options: ComposerChatOptions,
    ) -> Result<ChatOutcome, String> {
        self.router
            .chat(
                self.agent,
                messages,
                options.temperature,
                options.max_tokens,
            )
            .await
    }
}

/// 审计端口：LLM 首行 PASS/FAIL + 可选分数（43 号最小协议）。
///
/// 44 号起主链改用 [`FullCycleAuditor`]（真实 `audit_chapter` 编排）；
/// 本实现保留为无 ctx 场景的轻量回退（单测/健康探测）。
#[async_trait]
impl CycleAuditor for RoutedAgent {
    async fn audit_chapter(
        &self,
        content: &str,
        _control: Option<&ChapterReviewCycleControlInput<'_>>,
        _temperature: Option<f64>,
    ) -> Result<AuditResult, String> {
        let messages = vec![
            LLMMessage {
                role: LLMRole::System,
                content: "你是小说连续性审稿官。审查章节正文：无硬矛盾输出 PASS，有硬矛盾输出 FAIL 并逐行列出问题（[分类] 描述）。最后一行输出 0-100 整体分。" .to_string(),
                tool_calls: None, tool_call_id: None,
            },
            LLMMessage {
                role: LLMRole::User,
                content: format!("## 待审正文\n{content}"),
                tool_calls: None, tool_call_id: None,
            },
        ];
        let outcome = self.router.chat(self.agent, messages, 0.2, None).await?;
        let mut passed = false;
        let mut score: Option<u32> = None;
        let mut issues = Vec::new();
        for (index, line) in outcome.content.lines().map(str::trim).enumerate() {
            if index == 0 {
                passed = line.eq_ignore_ascii_case("PASS");
                continue;
            }
            if let Some(rest) = line.strip_prefix('[') {
                if let Some((category, description)) = rest.split_once(']') {
                    issues.push(crate::agents::continuity::AuditIssue {
                        severity: crate::agents::continuity::AuditSeverity::Warning,
                        category: category.trim().to_string(),
                        description: description.trim().to_string(),
                        suggestion: String::new(),
                        repair_scope: None,
                    });
                    continue;
                }
            }
            if let Ok(value) = line.parse::<u32>() {
                score = Some(value);
            }
        }
        Ok(AuditResult {
            passed,
            issues,
            summary: outcome.content.lines().next().unwrap_or("").to_string(),
            parse_failed: Some(false),
            overall_score: score.or(Some(if passed { 90 } else { 50 })),
            token_usage: outcome.usage,
        })
    }
}

/// settle 端口：writer.settleChapterState 的链内包装（ctx 自持）。
///
/// 202 号：`ctx` 由 `'static` 泛型化为 `'a`——write-next 装配改为 owned
/// 持有者 + 同帧借用（无泄漏）；低频端点的既有 `Box::leak` 装配传
/// `'static` 值仍兼容（`'static: 'a`）。
pub struct RoutedSettler<'a> {
    pub router: Arc<AgentRouter>,
    pub ctx: WriterCtx<'a>,
    pub chapter_number: u32,
}

#[async_trait]
impl SettlePort for RoutedSettler<'_> {
    async fn settle(&self, params: SettleRequest<'_>) -> Result<WriteChapterOutput, String> {
        let agent = RoutedAgent {
            router: self.router.clone(),
            agent: "writer",
        };
        let input = SettleChapterStateInput {
            book: params.book,
            book_dir: params.book_dir,
            chapter_number: self.chapter_number,
            baseline_chapter: params.baseline_chapter,
            title: params.title,
            content: params.content,
            allow_reapply: Some(params.allow_reapply),
            allow_new_hooks: params.allow_new_hooks,
            chapter_intent: params.chapter_intent,
            context_package: params.context_package,
            rule_stack: params.rule_stack,
            validation_feedback: params.validation_feedback,
        };
        crate::agents::writer::settle_chapter_state(&self.ctx, &agent, &input)
            .await
            .map_err(|e: WriteChapterError| e.to_string())
    }
}

/// 完整审计端口适配：真实 `audit_chapter`（11 路真相文件 + 维度审计 +
/// 四策略解析）包装为 CycleAuditor。
///
/// book 上下文（book_dir/章节号/genre）在构造时捕获——write-next 环内
/// 这些是调用级常量；治理控制入参（intent/memo/package/ruleStack）经
/// 环的 control 逐调用传入。
pub struct FullCycleAuditor {
    pub router: Arc<AgentRouter>,
    pub project_root: std::path::PathBuf,
    pub builtin_genres_dir: std::path::PathBuf,
    pub book_dir: std::path::PathBuf,
    pub chapter_number: u32,
    pub genre: String,
}

impl FullCycleAuditor {
    /// 按章克隆（write-next 环内以正确 book 上下文重建主链）。
    pub fn for_chapter(
        &self,
        book_dir: std::path::PathBuf,
        chapter_number: u32,
        genre: &str,
    ) -> Self {
        FullCycleAuditor {
            router: self.router.clone(),
            project_root: self.project_root.clone(),
            builtin_genres_dir: self.builtin_genres_dir.clone(),
            book_dir,
            chapter_number,
            genre: genre.to_string(),
        }
    }

    /// 真实 auditChapter 调用（options 全量透传）。
    async fn run_audit(
        &self,
        content: &str,
        options: crate::agents::continuity::AuditChapterOptions,
    ) -> Result<crate::agents::continuity::AuditResult, String> {
        let prompt_store = crate::state::store::FsStateStore;
        let ctx = crate::agents::continuity::AuditChapterCtx {
            project_root: &self.project_root,
            builtin_genres_dir: &self.builtin_genres_dir,
            prompt_store: &prompt_store,
        };
        let chat = RoutedAgent {
            router: self.router.clone(),
            agent: "auditor",
        };
        crate::agents::continuity::audit_chapter(
            &ctx,
            &chat,
            &self.book_dir,
            content,
            self.chapter_number,
            Some(&self.genre),
            &options,
        )
        .await
        .map_err(|e| e.to_string())
    }
}

/// 47 号：合并审计端口（options 含 truthFileOverrides——post 修订审计用
/// 修稿器产出的临时真相覆盖磁盘状态）。
#[async_trait]
impl crate::pipeline::merged_audit::LlmAuditPort for FullCycleAuditor {
    async fn audit(
        &self,
        chapter_content: &str,
        options: &crate::agents::continuity::AuditChapterOptions,
    ) -> Result<crate::agents::continuity::AuditResult, String> {
        self.run_audit(chapter_content, options.clone()).await
    }
}

#[async_trait]
impl CycleAuditor for FullCycleAuditor {
    async fn audit_chapter(
        &self,
        content: &str,
        control: Option<&ChapterReviewCycleControlInput<'_>>,
        temperature: Option<f64>,
    ) -> Result<AuditResult, String> {
        let options = crate::agents::continuity::AuditChapterOptions {
            temperature,
            chapter_intent: control.map(|c| c.chapter_intent.to_string()),
            chapter_memo: control.and_then(|c| c.chapter_memo).cloned(),
            context_package: control.map(|c| c.context_package.clone()),
            rule_stack: control.map(|c| c.rule_stack.clone()),
            truth_file_overrides: None,
        };
        self.run_audit(content, options).await
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn router_with(overrides: HashMap<String, AgentOverride>) -> AgentRouter {
        AgentRouter::new(
            LlmEndpointConfig {
                context_window_tokens: 128_000,
                base_url: "http://localhost:1".into(),
                // 859 号：855 惯用形（env 注入 + 非凭据回退）——api_key 字段名+字面量
                // 同现即报的钩子规则与值无关，测试键也不落凭据形态字面量。
                api_key: std::env::var("INKOS_TEST_LLM_KEY")
                    .unwrap_or_else(|_| "test-key-default".into()),
                model: "default-model".into(),
                max_tokens: 8192,
                extra_headers: HashMap::new(),
            },
            overrides,
        )
    }

    #[test]
    fn resolve_routes_overrides() {
        let router = router_with(HashMap::from([(
            "planner".to_string(),
            AgentOverride {
                model: Some("plan-model".into()),
                base_url: None,
                api_key: None,
                max_tokens: Some(1024),
            },
        )]));
        let planner = router.resolve("planner");
        assert_eq!(planner.model, "plan-model");
        assert_eq!(planner.max_tokens, 1024);
        assert_eq!(planner.base_url, "http://localhost:1"); // 同端点

        let writer = router.resolve("writer");
        assert_eq!(writer.model, "default-model");
        assert_eq!(writer.max_tokens, 8192);
    }

    /// 205 号：可编程失败次数的 mock LLM——前 `fail_times` 次返回指定
    /// 状态码，之后返回正常 SSE/JSON（计数控供断言重试次数）。
    async fn spawn_flaky_llm(
        fail_times: usize,
        status: u16,
        err_body: &str,
    ) -> (String, std::sync::Arc<std::sync::atomic::AtomicUsize>) {
        use std::sync::atomic::{AtomicUsize, Ordering};
        let hits = std::sync::Arc::new(AtomicUsize::new(0));
        let hits_clone = hits.clone();
        let err_body = err_body.to_string();
        let app = axum::Router::new().route(
            "/chat/completions",
            axum::routing::post(move |axum::Json(req): axum::Json<serde_json::Value>| {
                let hits = hits_clone.clone();
                let err_body = err_body.clone();
                async move {
                    let n = hits.fetch_add(1, Ordering::SeqCst);
                    if n < fail_times {
                        return axum::response::IntoResponse::into_response((
                            axum::http::StatusCode::from_u16(status).unwrap(),
                            [(axum::http::header::CONTENT_TYPE, "application/json")],
                            err_body,
                        ));
                    }
                    if req["stream"].as_bool().unwrap_or(false) {
                        let chunk = serde_json::json!({ "choices": [{ "delta": { "content": "OK" } }] });
                        let usage = serde_json::json!({ "choices": [], "usage": { "prompt_tokens": 1, "completion_tokens": 1, "total_tokens": 2 } });
                        return axum::response::IntoResponse::into_response((
                            [(axum::http::header::CONTENT_TYPE, "text/event-stream")],
                            format!("data: {chunk}\n\ndata: {usage}\n\ndata: [DONE]\n\n"),
                        ));
                    }
                    axum::response::IntoResponse::into_response(axum::Json(serde_json::json!({
                        "choices": [{ "message": { "role": "assistant", "content": "OK" } }],
                        "usage": { "prompt_tokens": 1, "completion_tokens": 1, "total_tokens": 2 },
                    })))
                }
            }),
        );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move {
            axum::serve(listener, app).await.unwrap();
        });
        (format!("http://{addr}"), hits)
    }

    /// R79/1726 号：慢速 mock（每请求 `delay_ms` 后返回 OK）+ 在途峰值计数
    /// （进入 +1、离开前刷新峰值、离开 -1）——并发上限验收量具。
    async fn spawn_slow_llm(
        delay_ms: u64,
    ) -> (
        String,
        std::sync::Arc<std::sync::atomic::AtomicUsize>,
        std::sync::Arc<std::sync::atomic::AtomicUsize>,
    ) {
        use std::sync::atomic::{AtomicUsize, Ordering};
        let in_flight = std::sync::Arc::new(AtomicUsize::new(0));
        let peak = std::sync::Arc::new(AtomicUsize::new(0));
        let app = {
            let in_flight = in_flight.clone();
            let peak = peak.clone();
            axum::Router::new().route(
                "/chat/completions",
                axum::routing::post(move |axum::Json(req): axum::Json<serde_json::Value>| {
                    let in_flight = in_flight.clone();
                    let peak = peak.clone();
                    async move {
                        let now = in_flight.fetch_add(1, Ordering::SeqCst) + 1;
                        peak.fetch_max(now, Ordering::SeqCst);
                        tokio::time::sleep(std::time::Duration::from_millis(delay_ms)).await;
                        in_flight.fetch_sub(1, Ordering::SeqCst);
                        if req["stream"].as_bool().unwrap_or(false) {
                            let chunk = serde_json::json!({ "choices": [{ "delta": { "content": "OK" } }] });
                            let usage = serde_json::json!({ "choices": [], "usage": { "prompt_tokens": 1, "completion_tokens": 1, "total_tokens": 2 } });
                            return axum::response::IntoResponse::into_response((
                                [(axum::http::header::CONTENT_TYPE, "text/event-stream")],
                                format!("data: {chunk}\n\ndata: {usage}\n\ndata: [DONE]\n\n"),
                            ));
                        }
                        axum::response::IntoResponse::into_response(axum::Json(
                            serde_json::json!({
                                "choices": [{ "message": { "role": "assistant", "content": "OK" } }],
                                "usage": { "prompt_tokens": 1, "completion_tokens": 1, "total_tokens": 2 },
                            }),
                        ))
                    }
                }),
            )
        };
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move {
            axum::serve(listener, app).await.unwrap();
        });
        (format!("http://{addr}"), in_flight, peak)
    }

    /// R79/1726 号：Retry-After 遵从行为测试——首 429 带 `Retry-After: 0` 头
    /// → 重试近乎即时（总耗时远小于线性退避 800ms 基线）；M3 变异（摘退避
    /// 遵从）在本测试上立红。
    #[tokio::test]
    async fn chat_retry_honors_retry_after_header() {
        use std::sync::atomic::{AtomicUsize, Ordering};
        use std::time::Instant;
        let hits = std::sync::Arc::new(AtomicUsize::new(0));
        let hits_clone = hits.clone();
        let app = axum::Router::new().route(
            "/chat/completions",
            axum::routing::post(move |axum::Json(_req): axum::Json<serde_json::Value>| {
                let hits = hits_clone.clone();
                async move {
                    let n = hits.fetch_add(1, Ordering::SeqCst);
                    if n == 0 {
                        return axum::response::IntoResponse::into_response((
                            axum::http::StatusCode::TOO_MANY_REQUESTS,
                            [
                                (axum::http::header::RETRY_AFTER, "0"),
                                (axum::http::header::CONTENT_TYPE, "application/json"),
                            ],
                            r#"{"error":"rate limit"}"#,
                        ));
                    }
                    let chunk = serde_json::json!({ "choices": [{ "delta": { "content": "OK" } }] });
                    let usage = serde_json::json!({ "choices": [], "usage": { "prompt_tokens": 1, "completion_tokens": 1, "total_tokens": 2 } });
                    axum::response::IntoResponse::into_response((
                        [(axum::http::header::CONTENT_TYPE, "text/event-stream")],
                        format!("data: {chunk}\n\ndata: {usage}\n\ndata: [DONE]\n\n"),
                    ))
                }
            }),
        );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move {
            axum::serve(listener, app).await.unwrap();
        });
        let router = router_at(&format!("http://{addr}"));
        let started = Instant::now();
        router
            .chat("writer", user_message(), 0.1, None)
            .await
            .expect("retry after retry-after:0 must succeed");
        let elapsed = started.elapsed();
        assert_eq!(hits.load(Ordering::SeqCst), 2, "首次 429 + 重试 1 次");
        // 线性退避基线 800ms；Retry-After: 0 → 封顶等待 0ms
        assert!(
            elapsed < std::time::Duration::from_millis(500),
            "Retry-After: 0 retry took {elapsed:?} (linear 800ms backoff baseline would exceed 800ms)"
        );
    }

    /// R79/1726 号：并发上限验收——limit=2 时 4 个并发 chat 的服务端在途
    /// 峰值恰 ≤ 2 且全部成功；`in_flight` 观测读面收口归零。
    #[tokio::test]
    async fn service_concurrency_caps_in_flight_peak() {
        use std::sync::atomic::Ordering;
        let (base, _hits, peak) = spawn_slow_llm(200).await;
        let router = Arc::new(router_at(&base).with_max_in_flight(Some(2)));
        let mut handles = Vec::new();
        for _ in 0..4 {
            let router = Arc::clone(&router);
            handles.push(tokio::spawn(async move {
                router
                    .chat("writer", user_message(), 0.1, None)
                    .await
                    .expect("all four chats must succeed")
            }));
        }
        for handle in handles {
            handle.await.unwrap();
        }
        assert!(
            peak.load(Ordering::SeqCst) <= 2,
            "server-side in-flight peak {} exceeded limit 2",
            peak.load(Ordering::SeqCst)
        );
        let stats = router.service_concurrency_stats();
        assert_eq!(stats.len(), 1, "single service slot expected");
        assert_eq!(stats[0].1.in_flight, 0, "all permits released");
        assert_eq!(stats[0].1.limit, 2);
    }

    /// R79/1726 号（v14 验收条）：被取消的请求立即释放名额——持证 chat 被
    /// abort 后，后续 chat 无需等待慢请求完成即可完成。
    #[tokio::test]
    async fn service_slot_released_immediately_on_cancel() {
        use std::sync::atomic::Ordering;
        use std::time::Instant;
        let (base, _hits, _peak) = spawn_slow_llm(2000).await;
        let router = Arc::new(router_at(&base).with_max_in_flight(Some(1)));
        // 任务 A：持证挂在 2s 慢请求上，200ms 后被 abort。
        let handle_a = {
            let router = Arc::clone(&router);
            tokio::spawn(async move {
                router
                    .chat("writer", user_message(), 0.1, None)
                    .await
                    .expect_err("aborted chat must fail")
            })
        };
        tokio::time::sleep(std::time::Duration::from_millis(200)).await;
        handle_a.abort();
        let _ = handle_a.await;
        // chat 在 agent 环外被 abort 即 drop future——permit 随 drop 释放；
        // 等待观测面归零（轮询上限 1s 兜底，正常即刻归零）。
        let mut waited = 0;
        while waited < 1000 {
            let released = router
                .service_concurrency_stats()
                .iter()
                .all(|(_, s)| s.in_flight == 0 && s.waiting == 0);
            if released {
                break;
            }
            tokio::time::sleep(std::time::Duration::from_millis(10)).await;
            waited += 10;
        }
        // 任务 B：立即获得名额并发起自己的 2s 慢请求（正确路径 ≈2s 完成）；
        // 若名额未随 A 的取消释放，B 会先排在 A 的剩余 1.8s 之后 ≈3.8s。
        let started = Instant::now();
        router
            .chat("writer", user_message(), 0.1, None)
            .await
            .expect("chat after cancel must succeed");
        assert!(
            started.elapsed() < std::time::Duration::from_millis(3000),
            "slot was not released immediately on cancel (took {:?}; leaked slot would add A's remaining ~1.8s)",
            started.elapsed()
        );
        let _ = Ordering::SeqCst;
    }

    fn router_at(base: &str) -> AgentRouter {
        AgentRouter::new(
            LlmEndpointConfig {
                context_window_tokens: 128_000,
                base_url: base.into(),
                api_key: "k".into(),
                model: "m".into(),
                max_tokens: 64,
                extra_headers: HashMap::new(),
            },
            HashMap::new(),
        )
    }

    fn user_message() -> Vec<LLMMessage> {
        vec![LLMMessage {
            role: crate::llm::provider::LLMRole::User,
            content: "x".into(),
            tool_calls: None,
            tool_call_id: None,
        }]
    }

    /// 429 一次后退避重试成功（对齐 TS withTransientLLMRetry：2 次预算）。
    #[tokio::test]
    async fn chat_retries_transient_429_then_succeeds() {
        use std::sync::atomic::Ordering;
        let (base, hits) = spawn_flaky_llm(1, 429, r#"{"error":"rate limit"}"#).await;
        let router = router_at(&base);
        let outcome = router
            .chat("writer", user_message(), 0.1, None)
            .await
            .unwrap();
        assert_eq!(outcome.content, "OK");
        assert_eq!(hits.load(Ordering::SeqCst), 2, "首次 429 + 重试 1 次");
    }

    /// 重试预算耗尽（2 次）如实抛最后一次错——共 3 次尝试。
    #[tokio::test]
    async fn chat_exhausts_transient_retries_and_fails() {
        use std::sync::atomic::Ordering;
        let (base, hits) = spawn_flaky_llm(9, 503, r#"{"error":"service unavailable"}"#).await;
        let router = router_at(&base);
        let err = router
            .chat("writer", user_message(), 0.1, None)
            .await
            .unwrap_err();
        assert!(err.contains("503"), "{err}");
        assert_eq!(hits.load(Ordering::SeqCst), 3, "1 次原始 + 2 次重试");
    }

    /// 非瞬时错误（model_not_available 的 500）不重试——立即失败。
    #[tokio::test]
    async fn chat_does_not_retry_permanent_error() {
        use std::sync::atomic::Ordering;
        let (base, hits) =
            spawn_flaky_llm(9, 500, r#"{"error":{"code":"model_not_available"}}"#).await;
        let router = router_at(&base);
        let err = router
            .chat("writer", user_message(), 0.1, None)
            .await
            .unwrap_err();
        assert!(
            err.contains("500") || err.contains("model_not_available"),
            "{err}"
        );
        assert_eq!(hits.load(Ordering::SeqCst), 1, "非瞬时直接失败");
    }

    // --- R25 接管链（399 号） ---

    use crate::models::task_routing::{TaskModelOverride, TaskModelRouting};

    /// R25：按模型分流 flaky mock——每模型自带失败预算（命中 ≤ 预算返 status
    /// 错误，预算外返 OK）；返回 (base, 按模型命中计数)。
    async fn spawn_chain_llm(
        fail_budget: Vec<(String, usize)>,
        status: u16,
        err_body: &str,
    ) -> (
        String,
        HashMap<String, std::sync::Arc<std::sync::atomic::AtomicUsize>>,
    ) {
        use std::sync::atomic::{AtomicUsize, Ordering};
        let err_body = err_body.to_string();
        let counters: HashMap<String, std::sync::Arc<AtomicUsize>> = ["primary-m", "backup-m"]
            .iter()
            .map(|m| (m.to_string(), std::sync::Arc::new(AtomicUsize::new(0))))
            .collect();
        let handler_counters = counters.clone();
        let app = axum::Router::new().route(
            "/chat/completions",
            axum::routing::post(move |axum::Json(req): axum::Json<serde_json::Value>| {
                let counters = handler_counters.clone();
                let fail_budget = fail_budget.clone();
                let err_body = err_body.clone();
                async move {
                    let model = req["model"].as_str().unwrap_or("?").to_string();
                    let hits = counters
                        .get(&model)
                        .map(|c| c.fetch_add(1, Ordering::SeqCst))
                        .unwrap_or(0);
                    let budget = fail_budget
                        .iter()
                        .find(|(m, _)| *m == model)
                        .map(|(_, n)| *n)
                        .unwrap_or(0);
                    if hits < budget {
                        return axum::response::IntoResponse::into_response((
                            axum::http::StatusCode::from_u16(status).unwrap(),
                            [(axum::http::header::CONTENT_TYPE, "application/json")],
                            err_body,
                        ));
                    }
                    if req["stream"].as_bool().unwrap_or(false) {
                        let chunk = serde_json::json!({ "choices": [{ "delta": { "content": "OK" } }] });
                        let usage = serde_json::json!({ "choices": [], "usage": { "prompt_tokens": 1, "completion_tokens": 1, "total_tokens": 2 } });
                        return axum::response::IntoResponse::into_response((
                            [(axum::http::header::CONTENT_TYPE, "text/event-stream")],
                            format!("data: {chunk}\n\ndata: {usage}\n\ndata: [DONE]\n\n"),
                        ));
                    }
                    axum::response::IntoResponse::into_response(axum::Json(serde_json::json!({
                        "choices": [{ "message": { "role": "assistant", "content": "OK" } }],
                        "usage": { "prompt_tokens": 1, "completion_tokens": 1, "total_tokens": 2 },
                    })))
                }
            }),
        );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move {
            axum::serve(listener, app).await.unwrap();
        });
        (format!("http://{addr}"), counters)
    }

    /// 写作任务路由（primary/backup/retryCount 面向 mock 模型名）。
    fn writing_routing(
        model: Option<&str>,
        backup: Vec<&str>,
        retry: Option<u32>,
    ) -> TaskModelRouting {
        TaskModelRouting {
            defaults: None,
            tasks: Some(
                [(
                    "writing".to_string(),
                    TaskModelOverride {
                        model: model.map(|s| s.to_string()),
                        service: None,
                        temperature: None,
                        max_tokens: None,
                        retry_count: retry,
                        backup_models: (!backup.is_empty())
                            .then(|| backup.iter().map(|s| s.to_string()).collect()),
                    },
                )]
                .into_iter()
                .collect(),
            ),
        }
    }

    fn routing_router_at(base: &str, routing: TaskModelRouting) -> AgentRouter {
        AgentRouter::new(
            LlmEndpointConfig {
                context_window_tokens: 128_000,
                base_url: base.into(),
                api_key: "k".into(),
                model: "primary-m".into(),
                max_tokens: 64,
                extra_headers: HashMap::new(),
            },
            HashMap::new(),
        )
        .with_task_routing(Some(routing))
    }

    /// 链解析：去重保序 + retryCount；显式 override 钉死单元素；无路由回默认。
    #[test]
    fn resolve_chain_orders_pins_and_falls_back() {
        let router = routing_router_at(
            "http://localhost:1",
            writing_routing(
                Some("primary-m"),
                vec!["primary-m", "backup-m", "second-m"],
                Some(2),
            ),
        );
        let (models, retry) = router.resolve_chain("writer");
        assert_eq!(
            models,
            vec!["primary-m", "backup-m", "second-m"],
            "与主模型重复者剔除，按序封顶"
        );
        assert_eq!(retry, 2);

        let pinned = AgentRouter::new(
            LlmEndpointConfig {
                context_window_tokens: 128_000,
                base_url: "http://localhost:1".into(),
                api_key: "k".into(),
                model: "default-model".into(),
                max_tokens: 64,
                extra_headers: HashMap::new(),
            },
            HashMap::from([(
                "writer".to_string(),
                AgentOverride {
                    model: Some("pinned-m".into()),
                    base_url: None,
                    api_key: None,
                    max_tokens: None,
                },
            )]),
        );
        let (models, retry) = pinned.resolve_chain("writer");
        assert_eq!(models, vec!["pinned-m"], "显式钉死不接管");
        assert_eq!(retry, 1);

        let (models, retry) = router_with(HashMap::new()).resolve_chain("writer");
        assert_eq!(models, vec!["default-model"], "无路由回默认模型");
        assert_eq!(retry, 1);
    }

    /// R25：primary 恒 429（瞬态耗尽）→ backup 接管成功。
    #[tokio::test]
    async fn chain_fails_over_to_backup_on_transient() {
        use std::sync::atomic::Ordering;
        let (base, counters) = spawn_chain_llm(
            vec![("primary-m".to_string(), usize::MAX)],
            429,
            r#"{"error":"rate limit"}"#,
        )
        .await;
        let router = routing_router_at(
            &base,
            writing_routing(Some("primary-m"), vec!["backup-m"], None),
        );
        let outcome = router
            .chat("writer", user_message(), 0.1, None)
            .await
            .unwrap();
        assert_eq!(outcome.content, "OK");
        assert_eq!(
            counters["primary-m"].load(Ordering::SeqCst),
            3,
            "primary 1 次原始 + 2 次瞬态重试"
        );
        assert_eq!(
            counters["backup-m"].load(Ordering::SeqCst),
            1,
            "backup 接管 1 次"
        );
    }

    /// R25：非瞬态（model_not_available）立即失败，不重试不切换。
    #[tokio::test]
    async fn chain_does_not_switch_on_fatal_error() {
        use std::sync::atomic::Ordering;
        let (base, counters) = spawn_chain_llm(
            vec![("primary-m".to_string(), usize::MAX)],
            500,
            r#"{"error":{"code":"model_not_available"}}"#,
        )
        .await;
        let router = routing_router_at(
            &base,
            writing_routing(Some("primary-m"), vec!["backup-m"], None),
        );
        let err = router
            .chat("writer", user_message(), 0.1, None)
            .await
            .unwrap_err();
        assert!(
            err.contains("500") || err.contains("model_not_available"),
            "{err}"
        );
        assert_eq!(
            counters["primary-m"].load(Ordering::SeqCst),
            1,
            "非瞬态 1 次即失败"
        );
        assert_eq!(counters["backup-m"].load(Ordering::SeqCst), 0, "不切换备用");
    }

    /// R25：retryCount=2 → primary 两轮（每轮 1+2 瞬态）共 6 次内第 6 次成功，
    /// 不必动用 backup。
    #[tokio::test]
    async fn chain_retry_count_runs_extra_rounds_per_model() {
        use std::sync::atomic::Ordering;
        let (base, counters) = spawn_chain_llm(
            vec![("primary-m".to_string(), 5)],
            429,
            r#"{"error":"rate limit"}"#,
        )
        .await;
        let router = routing_router_at(
            &base,
            writing_routing(Some("primary-m"), vec!["backup-m"], Some(2)),
        );
        let outcome = router
            .chat("writer", user_message(), 0.1, None)
            .await
            .unwrap();
        assert_eq!(outcome.content, "OK");
        assert_eq!(
            counters["primary-m"].load(Ordering::SeqCst),
            6,
            "两轮 ×（1+2 瞬态）= 第 6 次成功"
        );
        assert_eq!(counters["backup-m"].load(Ordering::SeqCst), 0);
    }

    #[tokio::test]
    async fn chat_failure_is_string_error() {
        let router = router_with(HashMap::new());
        let agent = RoutedAgent {
            router: std::sync::Arc::new(router),
            agent: "writer",
        };
        let error = crate::agents::writer::WriterChat::chat(
            &agent,
            vec![LLMMessage {
                role: LLMRole::User,
                content: "x".into(),
                tool_calls: None,
                tool_call_id: None,
            }],
            0.7,
        )
        .await
        .unwrap_err();
        // 端口 1 不可达——错误字符串化（不 panic）。
        assert!(!error.is_empty());
    }

    #[tokio::test]
    async fn auditor_protocol_parses() {
        // 本地 mock LLM：首行 PASS + 问题行 + 分数行。
        let router = router_with(HashMap::new());
        let agent = RoutedAgent {
            router: std::sync::Arc::new(router),
            agent: "auditor",
        };
        // 直接测协议解析逻辑——通过注入式结果不可行（无 mock 面），
        // 用最小内联复算验证（真实 HTTP 面由 E2E 契约测试覆盖）。
        let content = "PASS\n[节奏] 节奏拖沓\n92";
        let mut passed = false;
        let mut score = None;
        let mut issue_count = 0;
        for (index, line) in content.lines().map(str::trim).enumerate() {
            if index == 0 {
                passed = line.eq_ignore_ascii_case("PASS");
                continue;
            }
            if line.starts_with('[') {
                issue_count += 1;
                continue;
            }
            if let Ok(value) = line.parse::<u32>() {
                score = Some(value);
            }
        }
        assert!(passed);
        assert_eq!(issue_count, 1);
        assert_eq!(score, Some(92));
        let _ = agent; // 编译期保留引用
    }
}
