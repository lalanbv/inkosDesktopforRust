//! books 域同步端点批量挂载（/plan、/settle、/draft、/revise/:chapter）。
//!
//! 契约来源 `packages/studio/src/api/server.ts`：
//! - `POST /books/:id/plan`（L3579）：**同步**，body `{context?}` →
//!   `{bookId, chapterNumber, intentPath, goal, conflicts: []}`（TS
//!   planChapter 的 PlanChapterResult 形状）
//! - `POST /books/:id/settle`：Node 侧无此端点（Node 走 /repair-state）；
//!   Rust 侧补齐——body `{chapter, title, content, allowReapply?}` →
//!   同步结算，返回落盘摘要
//! - `POST /books/:id/draft`（L3532）：**fire-and-forget**，body
//!   `{wordCount?, context?}` → `{status:"drafting", bookId}` + SSE
//!   draft:start/complete/error；复用 write-next manual 模式（写完即停 =
//!   draft 语义，变更记录备案）
//! - `POST /books/:id/revise/:chapter`（L5604）：**同步**，body
//!   `{mode?, brief?}`（默认 spot-fix）；章节缺失 404；SSE
//!   revise:start/complete/error；返回 ReviseOutput JSON

use std::collections::HashMap;
use std::sync::Arc;

use async_trait::async_trait;
use axum::extract::{Path, State};
use axum::http::StatusCode;
use axum::response::IntoResponse;
use axum::Json;
use serde::{Deserialize, Serialize};

use crate::agents::continuity::{AuditChapterOptions, TruthFileOverrides};
use crate::agents::reviser::{revise_chapter, ReviseMode, ReviseOptions};
use crate::llm::agent_router::{AgentRouter, RoutedAgent};
use crate::pipeline::merged_audit::{
    evaluate_merged_audit, restore_actionable_audit_if_lost, MergedAuditEvaluation, RevisionGate,
};
use crate::pipeline::persisted_governed_plan::relative_to_book_dir;
use crate::pipeline::write_next::{
    write_next_chapter, ChapterReviewMode, WriteNextAgents, WriteNextConfig, WriteNextCtx,
};
use crate::server::sse::BroadcastHub;
use crate::server::task_store::attachment_disposition;
use crate::state::manager::StateManager;
use crate::state::store::FsStateStore;

/// 端点运行时（与 AuditRuntime 同款装配面）。
#[derive(Clone)]
pub struct BooksRuntime {
    pub hub: Arc<BroadcastHub>,
    pub state: Arc<StateManager>,
    pub router: Arc<AgentRouter>,
    pub builtin_genres_dir: std::path::PathBuf,
    /// 修订门控（TS config.revisionGate，默认 strict；bin 经 INKOS_REVISION_GATE 注入）。
    pub revision_gate: RevisionGate,
}

// ── 109 号：非 agent 面运行时配置装配 ─────────────────────────────

/// 有效 router 缓存条目：键 = (inkos.json mtime, secrets.json mtime, 启动
/// router 指纹)——配置写入或启动态变化即失效。
struct EffectiveRouterEntry {
    key: (
        Option<std::time::SystemTime>,
        Option<std::time::SystemTime>,
        usize,
    ),
    router: Arc<AgentRouter>,
}

fn effective_router_cache(
) -> &'static std::sync::Mutex<HashMap<std::path::PathBuf, EffectiveRouterEntry>> {
    static CACHE: std::sync::OnceLock<
        std::sync::Mutex<HashMap<std::path::PathBuf, EffectiveRouterEntry>>,
    > = std::sync::OnceLock::new();
    CACHE.get_or_init(|| std::sync::Mutex::new(HashMap::new()))
}

fn mtime_of(path: &std::path::Path) -> Option<std::time::SystemTime> {
    std::fs::metadata(path)
        .ok()
        .and_then(|meta| meta.modified().ok())
}

tokio::task_local! {
    /// 1670 号：本次请求**显式选定**的模型路由器（`/agent` 的 service / model
    /// 覆盖）。确认式生产动作经 [`BooksRuntime::effective_router`] 取路由器；作用域
    /// 内它优先于项目配置——97 号「命中即以 per-request router 覆盖本次请求的全部
    /// 代理」（TS pipelineClient）。此前项目配置可用时 `effective_router` 返回的是
    /// 项目默认路由器，界面选定被静默忽略（项目默认与选定一致时看不出差异）。
    static REQUEST_ROUTER: Arc<AgentRouter>;
}

/// 在「显式选定路由器」的作用域内执行 `task`。
pub async fn with_request_router<F: std::future::Future<Output = R>, R>(
    router: Arc<AgentRouter>,
    task: F,
) -> R {
    REQUEST_ROUTER.scope(router, task).await
}

impl BooksRuntime {
    /// 运行时有效 router（109 号，62 号备案升级件）：inkos.json 服务项选择 +
    /// secrets key + transport（apiFormat/stream）→ AgentRouter——TS 每次用
    /// 配置时 `loadProjectConfig(consumer:"studio")` 热解析的 Rust 等价
    /// （studio 模式 env 忽略、服务项镜像、transport 默认链均已由
    /// `resolve_effective_llm_studio` 承担）。配置不可用（无 baseUrl/model/
    /// key 且非免 key 端点）回退启动 router；mtime + 启动态指纹缓存。
    /// 本次请求显式选定了路由器时（[`with_request_router`]）直接返回它。
    pub async fn effective_router(&self) -> Arc<AgentRouter> {
        if let Ok(router) = REQUEST_ROUTER.try_with(Arc::clone) {
            return router;
        }
        let root = self.state.project_root().to_path_buf();
        let key = (
            mtime_of(&root.join("inkos.json")),
            mtime_of(&root.join(".inkos").join("secrets.json")),
            std::sync::Arc::as_ptr(&self.router) as usize,
        );
        {
            let cache = effective_router_cache()
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            if let Some(entry) = cache.get(&root) {
                if entry.key == key {
                    return entry.router.clone();
                }
            }
        }
        let router = match resolve_project_llm(&root).await {
            ProjectLlmState::Usable(project) => {
                Arc::new(build_project_router(&root, project, self.hub.clone()).await)
            }
            // 配置不可用回退启动 router（Missing = 无配置文件 / 无 llm 对象）。
            ProjectLlmState::Missing | ProjectLlmState::Unusable => self.router.clone(),
        };
        effective_router_cache()
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .insert(
                root,
                EffectiveRouterEntry {
                    key,
                    router: router.clone(),
                },
            );
        router
    }

    /// 1669 号：启动路由器是否为「未配置」占位（bin 的 env 缺省——discard 端点
    /// + 空 key）。桌壳直启不注入 `INKOS_LLM_*`，产品路径上恒为 true。
    pub fn startup_router_unconfigured(&self) -> bool {
        self.router.default_endpoint().is_unconfigured_placeholder()
    }

    /// 1669 号：模型调用前的 LLM 配置前置检查（与 TS 腿同码的 400
    /// `LLM_CONFIG_ERROR` 信封的数据源）。项目配置可用，或启动路由器自带
    /// 可用端点（env 配置的引擎）→ `Ok(())`；两头都没有 → `Err(message)`
    /// （message 为 UI 文案表逐字锚文本，勿改写）。
    pub async fn require_llm_config(&self) -> Result<(), String> {
        crate::server::llm_config_guard::LlmConfigGuard::new(
            self.state.project_root(),
            self.router.clone(),
        )
        .check()
        .await
    }
}

/// 项目级生效 LLM 端点（109 号热解析的配置半段）。1669 号从
/// `effective_router` 拆出——路由器构造与配置前置检查共用**同一份**可用性
/// 判定，不各写一遍条件。
pub(crate) struct ProjectLlm {
    base_url: String,
    api_key: String,
    model: String,
    api_format: crate::llm::providers::TransportApiFormat,
    stream: Option<bool>,
    context_window_tokens: u64,
    /// R79/1726 号：生效服务条目的在途上限（缺省 None = 不限）。
    max_in_flight: Option<u32>,
}

pub(crate) enum ProjectLlmState {
    Usable(ProjectLlm),
    /// 无 inkos.json，或配置里没有 llm 对象。
    Missing,
    /// 有配置但不可用：无 baseUrl / model / key，且非免 key 端点。
    Unusable,
}

/// inkos.json 服务项选择 + secrets key + transport（apiFormat/stream）的
/// 有效端点——studio 模式 env 忽略、服务项镜像、transport 默认链均由
/// `resolve_effective_llm_studio` 承担。
pub(crate) async fn resolve_project_llm(root: &std::path::Path) -> ProjectLlmState {
    let Some(config) = crate::server::project_config_routes::load_raw_config(root).await else {
        return ProjectLlmState::Missing;
    };
    let Some(llm) = config
        .get("llm")
        .and_then(serde_json::Value::as_object)
        .cloned()
    else {
        return ProjectLlmState::Missing;
    };
    let effective = crate::server::service_routes::resolve_effective_llm_studio(root, &llm).await;
    let base_url = effective
        .get("baseUrl")
        .and_then(serde_json::Value::as_str)
        .unwrap_or_default()
        .to_string();
    let model = effective
        .get("model")
        .and_then(serde_json::Value::as_str)
        .unwrap_or_default()
        .to_string();
    let api_key = effective
        .get("apiKey")
        .and_then(serde_json::Value::as_str)
        .unwrap_or_default()
        .to_string();
    let key_optional = crate::utils::llm_endpoint_auth::is_api_key_optional_for_endpoint(
        effective
            .get("provider")
            .and_then(serde_json::Value::as_str)
            .unwrap_or("openai"),
        Some(&base_url),
    );
    if base_url.is_empty() || model.is_empty() || (api_key.is_empty() && !key_optional) {
        return ProjectLlmState::Unusable;
    }
    let api_format = match effective
        .get("apiFormat")
        .and_then(serde_json::Value::as_str)
    {
        Some("responses") => crate::llm::providers::TransportApiFormat::Responses,
        _ => crate::llm::providers::TransportApiFormat::Chat,
    };
    // 441 号：生效模型卡窗口（resolve_effective_llm_studio 注入；缺项按 TS
    // 128k 缺省口径兜底）。
    let context_window_tokens = effective
        .get("contextWindowTokens")
        .and_then(serde_json::Value::as_u64)
        .unwrap_or_else(|| {
            crate::llm::lookup::builtin_context_window(
                effective
                    .get("service")
                    .and_then(serde_json::Value::as_str)
                    .unwrap_or("custom"),
                &model,
            )
        });
    ProjectLlmState::Usable(ProjectLlm {
        base_url,
        api_key,
        model,
        api_format,
        stream: effective.get("stream").and_then(serde_json::Value::as_bool),
        context_window_tokens,
        // R79/1726 号：生效服务条目的 maxInFlight（服务名匹配镜像条目；
        // 缺省 None = 不限）。
        max_in_flight: llm
            .get("services")
            .and_then(serde_json::Value::as_array)
            .and_then(|entries| {
                let service_name = effective
                    .get("service")
                    .and_then(serde_json::Value::as_str)?;
                entries
                    .iter()
                    .find(|entry| {
                        entry.get("service").and_then(serde_json::Value::as_str)
                            == Some(service_name)
                    })
                    .and_then(|entry| entry.get("maxInFlight"))
                    .and_then(serde_json::Value::as_u64)
                    .and_then(|v| u32::try_from(v).ok())
            }),
    })
}

async fn build_project_router(
    root: &std::path::Path,
    project: ProjectLlm,
    hub: Arc<BroadcastHub>,
) -> AgentRouter {
    // G16/346 号：项目级任务路由（.inkos/task-routing.json，缺省不注入）。
    let task_routing = tokio::fs::read_to_string(root.join(".inkos").join("task-routing.json"))
        .await
        .ok()
        .and_then(|raw| serde_json::from_str(&raw).ok());
    // 126 号：流式进度钩子——llm:progress 广播。R109/1796 号：router 按项目
    // 缓存、跨任务共享，归属不能内嵌——发射时向 task-local 归属回查
    // （write-next/draft 任务在 scoped 作用域内跑链）：有归属 → 载荷带
    // sessionId（伪会话 `book:{id}:write`，与 TS 书面同形）+ 喂 tracker。
    AgentRouter::new(
        crate::llm::agent_router::LlmEndpointConfig {
            base_url: project.base_url,
            api_key: project.api_key,
            model: project.model.clone(),
            max_tokens: 8192,
            extra_headers: HashMap::new(),
            context_window_tokens: project.context_window_tokens,
        },
        HashMap::new(),
    )
    .with_api_format(project.api_format)
    .with_stream(project.stream)
    .with_task_routing(task_routing)
    .with_max_in_flight(project.max_in_flight)
    .with_progress_hook({
        Arc::new(move |progress: &crate::llm::provider::StreamProgress| {
            let mut payload =
                serde_json::to_value(progress).unwrap_or_else(|_| serde_json::json!({}));
            if let Some(attribution) = crate::server::task_progress::current_attribution() {
                if let Some(session_id) = &attribution.session_id {
                    if let Some(map) = payload.as_object_mut() {
                        map.insert("sessionId".into(), serde_json::json!(session_id));
                    }
                }
                if let Ok(mut tracker_state) = attribution.tracker.lock() {
                    tracker_state.on_progress(progress.total_chars);
                }
            }
            hub.broadcast("llm:progress", &payload);
        })
    })
}

// ── POST /api/v1/books/:id/plan ─────────────────────────────────

#[derive(Debug, Default, Deserialize)]
pub struct PlanBody {
    #[serde(default)]
    pub context: Option<String>,
}

/// TS `PlanChapterResult` 形状。
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PlanChapterResult {
    pub book_id: String,
    pub chapter_number: u32,
    pub intent_path: String,
    pub goal: String,
    pub conflicts: Vec<String>,
}

/// id 路径安全校验（`session::is_safe_book_id` 路径安全子集；ops_routes 同形）。
/// 1444 号：books 面 8 入口对称补缺——TS 腿 `normalizeApiBookId`/`isSafeBookId`
/// 早已 400 INVALID_BOOK_ID（server.ts:408），genre 面 632 先例同族。
pub(crate) fn book_id_is_unsafe(id: &str) -> bool {
    !crate::interaction::session::is_safe_book_id(id)
}

/// ApiError 400 响应（onError 形状逐字，对齐 TS INVALID_BOOK_ID）。
fn invalid_book_id_response(id: &str) -> (StatusCode, Json<serde_json::Value>) {
    (
        StatusCode::BAD_REQUEST,
        Json(
            serde_json::json!({ "error": { "code": "INVALID_BOOK_ID", "message": format!("Invalid book ID: \"{id}\"") } }),
        ),
    )
}

pub async fn plan(
    State(runtime): State<BooksRuntime>,
    Path(book_id): Path<String>,
    body: crate::server::OptionalJson<PlanBody>,
) -> impl IntoResponse {
    if book_id_is_unsafe(&book_id) {
        return invalid_book_id_response(&book_id);
    }
    let body = body.unwrap_or_default();
    match run_plan(&runtime, &book_id, body.context.as_deref()).await {
        Ok(result) => (
            StatusCode::OK,
            Json(serde_json::to_value(&result).unwrap_or_default()),
        ),
        Err(error) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(serde_json::json!({ "error": error.to_string() })),
        ),
    }
}

async fn run_plan(
    runtime: &BooksRuntime,
    book_id: &str,
    context: Option<&str>,
) -> Result<PlanChapterResult, crate::pipeline::write_next::WriteNextError> {
    runtime
        .state
        .ensure_control_documents(book_id, None)
        .await?;
    let book = runtime.state.load_book_config(book_id).await?;
    let book_dir = runtime.state.book_dir(book_id);
    let chapter_number = runtime.state.get_next_chapter_number(book_id).await?;

    let planner = RoutedAgent {
        router: runtime.effective_router().await,
        agent: "planner",
    };
    let plan = crate::agents::planner::plan_chapter(
        &planner,
        &crate::agents::planner::PlanChapterInput {
            book_language: book.language.as_deref().unwrap_or("zh"),
            book_dir: &book_dir,
            chapter_number,
            external_context: context,
            chapter_word_count: 3000,
            book_writing: book.writing.as_ref(),
        },
    )
    .await?;

    // 持久化（对齐 runner resolveGovernedPlan：plan.md 供后续 compose/write 复用）。
    let _ = crate::pipeline::persisted_governed_plan::save_persisted_plan(&book_dir, &plan).await;

    Ok(PlanChapterResult {
        book_id: book_id.to_string(),
        chapter_number,
        intent_path: relative_to_book_dir(&book_dir, &plan.runtime_path),
        goal: plan.intent.goal.clone(),
        conflicts: Vec::new(),
    })
}

// ── POST /api/v1/books/:id/settle（Rust 侧补齐端点）──────────────

#[derive(Debug, Deserialize)]
pub struct SettleBody {
    pub chapter: u32,
    pub title: String,
    pub content: String,
    #[serde(default)]
    pub allow_reapply: Option<bool>,
}

/// settle 落盘摘要（标题 + 字数 + 真相文件确认）。
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SettleResult {
    pub chapter_number: u32,
    pub title: String,
    pub word_count: u32,
    pub updated_state: String,
    pub updated_hooks: String,
}

pub async fn settle(
    State(runtime): State<BooksRuntime>,
    Path(book_id): Path<String>,
    Json(body): Json<SettleBody>,
) -> impl IntoResponse {
    if book_id_is_unsafe(&book_id) {
        return invalid_book_id_response(&book_id);
    }
    match run_settle(&runtime, &book_id, &body).await {
        Ok(result) => (
            StatusCode::OK,
            Json(serde_json::to_value(&result).unwrap_or_default()),
        ),
        Err(error) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(serde_json::json!({ "error": error })),
        ),
    }
}

async fn run_settle(
    runtime: &BooksRuntime,
    book_id: &str,
    body: &SettleBody,
) -> Result<SettleResult, String> {
    let book = runtime
        .state
        .load_book_config(book_id)
        .await
        .map_err(|e| e.to_string())?;
    let book_dir = runtime.state.book_dir(book_id);

    let writer = RoutedAgent {
        router: runtime.effective_router().await,
        agent: "writer",
    };
    let ctx_ports = AgentCtxPorts::new(runtime);
    let output = crate::agents::writer::settle_chapter_state(
        &ctx_ports.writer_ctx(),
        &writer,
        &crate::agents::writer::SettleChapterStateInput {
            book: &book,
            book_dir: &book_dir,
            chapter_number: body.chapter,
            baseline_chapter: None,
            title: &body.title,
            content: &body.content,
            allow_reapply: body.allow_reapply,
            allow_new_hooks: None,
            chapter_intent: None,
            context_package: None,
            rule_stack: None,
            validation_feedback: None,
        },
    )
    .await
    .map_err(|e| e.to_string())?;

    Ok(SettleResult {
        chapter_number: body.chapter,
        title: body.title.clone(),
        word_count: output.word_count,
        updated_state: output.updated_state,
        updated_hooks: output.updated_hooks,
    })
}

// ── POST /api/v1/books/:id/draft（fire-and-forget）──────────────

#[derive(Debug, Default, Deserialize)]
pub struct DraftBody {
    #[serde(rename = "wordCount", default)]
    pub word_count: Option<u32>,
    #[serde(default)]
    pub context: Option<String>,
}

#[derive(Debug, Serialize)]
pub struct DraftResponse {
    pub status: &'static str,
    #[serde(rename = "bookId")]
    pub book_id: String,
}

pub async fn draft(
    State(runtime): State<BooksRuntime>,
    Path(book_id): Path<String>,
    body: crate::server::OptionalJson<DraftBody>,
) -> axum::response::Response {
    if book_id_is_unsafe(&book_id) {
        return invalid_book_id_response(&book_id).into_response();
    }
    let body = body.unwrap_or_default();
    runtime
        .hub
        .broadcast("draft:start", &serde_json::json!({ "bookId": book_id }));

    let task_runtime = runtime.clone();
    let task_book_id = book_id.clone();
    tokio::spawn(async move {
        // R109/1796 号：draft 同书面 tracker + 归属（draft 无 sessionId 体——
        // 归属仅喂 tracker，载荷不带 sessionId）。
        let tracker = Arc::new(std::sync::Mutex::new(
            crate::server::task_progress::TaskSignalTracker::started_now(),
        ));
        // draft 语义 = 写完即停（manual 审核模式），结算照走。
        let result = crate::server::task_progress::scoped(
            None,
            tracker.clone(),
            run_draft(&task_runtime, &task_book_id, &body),
        )
        .await;
        match result {
            Ok(outcome) => {
                task_runtime.hub.broadcast(
                    "draft:complete",
                    &serde_json::json!({
                        "bookId": task_book_id,
                        "chapterNumber": outcome.chapter_number,
                        "title": outcome.title,
                        "wordCount": outcome.word_count,
                    }),
                );
            }
            Err(error) => {
                let message = error.to_string();
                // R109/1797 号：终态原因分类（与 write-next 同判同向量）。
                let end_reason = crate::server::task_progress::classify_abort_reason(&message);
                let diagnostics = tracker
                    .lock()
                    .map(|tracker_state| {
                        serde_json::to_value(tracker_state.diagnostics(end_reason))
                            .unwrap_or_else(|_| serde_json::json!({}))
                    })
                    .unwrap_or_else(|_| serde_json::json!({}));
                task_runtime.hub.broadcast(
                    "draft:error",
                    &serde_json::json!({
                        "bookId": task_book_id,
                        "error": message,
                        "diagnostics": diagnostics,
                    }),
                );
            }
        }
    });

    (
        StatusCode::OK,
        Json(DraftResponse {
            status: "drafting",
            book_id,
        }),
    )
        .into_response()
}

async fn run_draft(
    runtime: &BooksRuntime,
    book_id: &str,
    body: &DraftBody,
) -> Result<
    crate::pipeline::write_next::ChapterPipelineResult,
    crate::pipeline::write_next::WriteNextError,
> {
    crate::write_next_assembly!(runtime, agents, ctx);
    // 530 号：写作链 craft 激活（longWriting 绑定 ∩ 可用技能），链内全部
    // AgentRouter::chat 出口注入——对齐 TS server 装配 activatedSkills 透传。
    let available = crate::skills::external_loader::load_available_agent_skills(
        runtime.state.project_root(),
        &crate::server::skill_routes::env_skill_dirs_public(),
        crate::server::skill_routes::home_dir_public().as_deref(),
    )
    .await;
    let activations =
        crate::skills::production_bindings::writing_chain_activations(&available.skills);
    crate::skills::production_bindings::scope_operation_skills(activations, async {
        write_next_chapter(
            &runtime.state,
            &agents,
            &ctx,
            &WriteNextConfig {
                chapter_review_mode: ChapterReviewMode::Manual,
                ..write_next_config_with_events(runtime).await
            },
            book_id,
            body.word_count,
            None,
            body.context.as_deref(),
        )
        .await
    })
    .await
}

// ── POST /api/v1/books/:id/revise/:chapter（同步）────────────────

#[derive(Debug, Default, Deserialize)]
pub struct ReviseBody {
    #[serde(default)]
    pub mode: Option<String>,
    #[serde(default)]
    pub brief: Option<String>,
}

pub async fn revise(
    State(runtime): State<BooksRuntime>,
    Path((book_id, chapter)): Path<(String, String)>,
    body: crate::server::OptionalJson<ReviseBody>,
) -> impl IntoResponse {
    let body = body.unwrap_or_default();
    let Ok(chapter_number) = chapter.parse::<u32>() else {
        return (
            StatusCode::BAD_REQUEST,
            Json(serde_json::json!({ "error": format!("invalid chapter number: {chapter}") })),
        );
    };

    runtime.hub.broadcast(
        "revise:start",
        &serde_json::json!({ "bookId": book_id, "chapter": chapter_number }),
    );

    match run_revise_chain(
        &runtime,
        &book_id,
        chapter_number,
        &body,
        resolve_effective_revision_gate(&runtime, &book_id).await,
    )
    .await
    {
        Ok(result) => {
            runtime.hub.broadcast(
                "revise:complete",
                &serde_json::json!({ "bookId": book_id, "chapter": chapter_number }),
            );
            (
                StatusCode::OK,
                Json(serde_json::to_value(&result).unwrap_or_default()),
            )
        }
        Err(error) => {
            let message = error.message().to_string();
            let status = if error.is_not_found() {
                StatusCode::NOT_FOUND
            } else {
                StatusCode::INTERNAL_SERVER_ERROR
            };
            runtime.hub.broadcast(
                "revise:error",
                &serde_json::json!({ "bookId": book_id, "error": message }),
            );
            (status, Json(serde_json::json!({ "error": message })))
        }
    }
}

// ── POST /api/v1/books/:id/rewrite/:chapter（51 号） ──────────────

/// 定点重写：reviseDraft 的 rework 变体——`revisionGate=always`（修稿结果
/// 恒采纳，不因变差拒绝），不回滚下游章（下游仅标 needs-revision 提示重审，
/// 与 revise 链一致）。brief 有键则先落盘 user-brief（server.ts L5994）。
pub async fn rewrite(
    State(runtime): State<BooksRuntime>,
    Path((book_id, chapter)): Path<(String, String)>,
    body: crate::server::OptionalJson<serde_json::Value>,
) -> impl IntoResponse {
    let parsed = body.into_inner().unwrap_or_else(|| serde_json::json!({}));
    let broadcast_error = |runtime: &BooksRuntime, book_id: &str, message: String| {
        runtime.hub.broadcast(
            "rewrite:error",
            &serde_json::json!({ "bookId": book_id, "error": message }),
        );
        (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(serde_json::json!({ "error": message })),
        )
    };
    // TS parseInt：NaN → 链内 find 无命中；负数/0 → reviseDraft 前置守卫。
    // rewrite 端点统一 500（server.ts L6019 catch 无 404 分支）。
    let chapter_number = match chapter.parse::<i64>() {
        Ok(number) if number >= 1 => number as u32,
        Ok(_) => {
            let message = format!("No chapters to revise for \"{book_id}\"");
            return broadcast_error(&runtime, &book_id, message);
        }
        Err(_) => {
            let message = "Chapter NaN not found in index".to_string();
            return broadcast_error(&runtime, &book_id, message);
        }
    };
    runtime.hub.broadcast(
        "rewrite:start",
        &serde_json::json!({ "bookId": book_id, "chapter": chapter_number }),
    );

    // hasOwnProperty("brief") → saveChapterUserBrief(brief ?? "")：
    // 字符串落盘（trim；空串删文件）、null 同空串、其他类型按 TS TypeError → 500。
    if let Some(brief) = parsed.get("brief") {
        let value = match brief {
            serde_json::Value::String(s) => s.as_str(),
            serde_json::Value::Null => "",
            _ => {
                let message = "brief must be a string".to_string();
                return broadcast_error(&runtime, &book_id, message);
            }
        };
        let book_dir = runtime
            .state
            .book_dir(&book_id)
            .to_string_lossy()
            .into_owned();
        if let Err(error) = crate::state::chapter_workspace::save_chapter_user_brief(
            &FsStateStore,
            &book_dir,
            chapter_number,
            value,
        )
        .await
        {
            return broadcast_error(&runtime, &book_id, error.to_string());
        }
    }

    let chain_body = ReviseBody {
        mode: Some("rework".to_string()),
        brief: parsed
            .get("brief")
            .and_then(serde_json::Value::as_str)
            .map(str::to_string),
    };
    match run_revise_chain(
        &runtime,
        &book_id,
        chapter_number,
        &chain_body,
        RevisionGate::Always,
    )
    .await
    {
        Ok(result) => {
            runtime.hub.broadcast(
                "rewrite:complete",
                &serde_json::json!({
                    "bookId": book_id,
                    "chapterNumber": result.chapter_number,
                    "wordCount": result.word_count,
                    "status": result.status,
                }),
            );
            (
                StatusCode::OK,
                Json(serde_json::json!({
                    "status": "complete",
                    "bookId": book_id,
                    "chapter": chapter_number,
                    "result": result,
                })),
            )
        }
        Err(error) => {
            let message = error.message().to_string();
            broadcast_error(&runtime, &book_id, message)
        }
    }
}

// ---- 47 号：/revise 审核环全量（merged audit + revisionGate 三档 + 索引回写） ----

use crate::agents::consolidator::consolidate as run_consolidate;
use crate::agents::state_validator::validate as validate_state;
use crate::llm::agent_router::FullCycleAuditor;
use crate::pipeline::chapter_state_recovery::{
    retry_settlement_after_validation_failure, SettlePort, SettleRequest, SettlementRetryParams,
    ValidatePort,
};

/// revise 链错误：NotFound 对齐 Node 404（缺章），Internal 对齐 500。
/// 88 号提 pub(crate)：sub_agent reviser 聊天面复用链错误文本。
pub(crate) enum ReviseChainError {
    NotFound(String),
    Internal(String),
}

impl ReviseChainError {
    pub(crate) fn is_not_found(&self) -> bool {
        matches!(self, ReviseChainError::NotFound(_))
    }

    pub(crate) fn message(&self) -> &str {
        match self {
            ReviseChainError::NotFound(m) | ReviseChainError::Internal(m) => m,
        }
    }
}

impl From<String> for ReviseChainError {
    fn from(message: String) -> Self {
        ReviseChainError::Internal(message)
    }
}

/// 门控计数（revisionDiagnostics.before/after）。
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GateCounts {
    pub blocking_count: usize,
    pub critical_count: usize,
    pub ai_tell_count: usize,
}

fn gate_counts(eval: &MergedAuditEvaluation) -> GateCounts {
    GateCounts {
        blocking_count: eval.blocking_count,
        critical_count: eval.critical_count,
        ai_tell_count: eval.ai_tell_count,
    }
}

/// 修订拒绝时的剩余问题（前 6 条 warning/critical）。
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RemainingIssue {
    pub severity: String,
    pub category: String,
    pub description: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub suggestion: Option<String>,
}

fn severity_string(severity: crate::agents::continuity::AuditSeverity) -> String {
    match severity {
        crate::agents::continuity::AuditSeverity::Critical => "critical".to_string(),
        crate::agents::continuity::AuditSeverity::Warning => "warning".to_string(),
        crate::agents::continuity::AuditSeverity::Info => "info".to_string(),
    }
}

/// 修订链结果（对齐 TS ReviseResult 的核心面）。
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ReviseChainResult {
    pub chapter_number: u32,
    pub word_count: u32,
    pub fixed_issues: Vec<String>,
    pub applied: bool,
    pub status: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub skipped_reason: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub revision_diagnostics: Option<RevisionDiagnostics>,
    /// 修订后正文（applied 时存在）。
    #[serde(skip_serializing_if = "Option::is_none")]
    pub revised_content: Option<String>,
}

/// 门控诊断（TS reviseDraft 拒绝分支的 revisionDiagnostics）。
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RevisionDiagnostics {
    pub standard: &'static str,
    pub before: GateCounts,
    pub after: GateCounts,
    pub remaining_issues: Vec<RemainingIssue>,
}

/// /revise 审核环主链：pre merged-audit → 修稿 → post merged-audit（temp 0 +
/// 修稿真相覆盖）→ restore → revisionGate 三档门控 → 落盘 + 索引回写。
/// `gate` 由端点注入（revise 用 runtime 配置；rewrite 强制 Always）。
/// 88 号提 pub(crate)：sub_agent reviser 聊天面复用（gate 用 runtime 配置，
/// 对齐 TS sub_agent → pipeline.reviseDraft 的 config.revisionGate ?? strict）。
/// 生效修订门槛（116 号）：book.writing.revisionGate ?? inkos.json
/// writing.revisionGate ?? runtime（bin env / 缺省 strict）——TS
/// buildPipelineConfig 的 revisionGate 解析链（book 覆盖 project，112 号备案 2 闭合）。
pub(crate) async fn resolve_effective_revision_gate(
    runtime: &BooksRuntime,
    book_id: &str,
) -> RevisionGate {
    let project_gate =
        crate::server::project_config_routes::load_raw_config(runtime.state.project_root())
            .await
            .and_then(|config| config.get("writing").cloned())
            .and_then(|writing| {
                writing
                    .get("revisionGate")
                    .and_then(serde_json::Value::as_str)
                    .and_then(|value| {
                        serde_json::from_value::<crate::models::book::RevisionGateVal>(
                            serde_json::json!(value),
                        )
                        .ok()
                    })
            });
    let book_writing = runtime
        .state
        .load_book_config(book_id)
        .await
        .ok()
        .and_then(|book| book.writing);
    match crate::models::book::resolve_revision_gate(book_writing.as_ref(), project_gate) {
        crate::models::book::RevisionGateVal::Lenient => RevisionGate::Lenient,
        crate::models::book::RevisionGateVal::Always => RevisionGate::Always,
        crate::models::book::RevisionGateVal::Strict => RevisionGate::Strict,
    }
}

/// R64/1700 号：读 bookRules.sensitiveWords 自定义词表（book_rules.json 的
/// sensitiveWords 节；缺失/损坏/空 → None=仅内置词表）。与 TS rules-reader
/// 同文件同节（TS BookRulesSchema 已同步该键）。
async fn read_sensitive_custom_words(book_dir: &std::path::Path) -> Option<Vec<String>> {
    let path = book_dir.join("story").join("book_rules.json");
    let raw = tokio::fs::read_to_string(&path).await.ok()?;
    let parsed: serde_json::Value = serde_json::from_str(&raw).ok()?;
    let words = parsed.get("sensitiveWords")?.as_array()?;
    let list: Vec<String> = words
        .iter()
        .filter_map(|word| word.as_str().map(String::from))
        .collect();
    if list.is_empty() {
        None
    } else {
        Some(list)
    }
}

pub(crate) async fn run_revise_chain(
    runtime: &BooksRuntime,
    book_id: &str,
    chapter_number: u32,
    body: &ReviseBody,
    gate: RevisionGate,
) -> Result<ReviseChainResult, ReviseChainError> {
    let internal = |e: String| ReviseChainError::Internal(e);
    let book = runtime
        .state
        .load_book_config(book_id)
        .await
        .map_err(|e| internal(e.to_string()))?;
    let book_dir = runtime.state.book_dir(book_id);
    let language = match book.language.as_deref() {
        Some("en") => crate::utils::language::WritingLanguage::En,
        _ => crate::utils::language::WritingLanguage::Zh,
    };

    // 章节正文（缺文件 → Node 404 "Chapter not found"）。687 号数值等值定位。
    let chapters_dir = book_dir.join("chapters");
    let file_name =
        crate::state::chapter_filename::resolve_chapter_file(&chapters_dir, chapter_number)
            .await
            .ok_or_else(|| ReviseChainError::NotFound("Chapter not found".to_string()))?;
    let raw = tokio::fs::read_to_string(chapters_dir.join(&file_name))
        .await
        .map_err(|_| ReviseChainError::NotFound("Chapter not found".to_string()))?;
    let content = strip_title_line(&raw);

    // 索引（标题/最新章判定/回写）。
    let index = runtime
        .state
        .load_chapter_index(book_id)
        .await
        .map_err(|e| internal(e.to_string()))?;
    let chapter_meta = index
        .iter()
        .find(|m| m.number == chapter_number)
        .ok_or_else(|| internal(format!("Chapter {chapter_number} not found in index")))?;
    let chapter_title = chapter_meta.title.clone();
    let latest = index
        .iter()
        .map(|m| m.number)
        .max()
        .unwrap_or(chapter_number);
    let is_latest = chapter_number == latest;

    let mode = match body.mode.as_deref() {
        Some("polish") => ReviseMode::Polish,
        Some("rewrite") => ReviseMode::Rewrite,
        Some("rework") => ReviseMode::Rework,
        Some("anti-detect") => ReviseMode::AntiDetect,
        _ => ReviseMode::SpotFix,
    };
    let explicit_revision = body
        .brief
        .as_deref()
        .map(str::trim)
        .is_some_and(|b| !b.is_empty())
        || mode == ReviseMode::Rewrite
        || mode == ReviseMode::Rework;

    let counting_mode = crate::utils::length_metrics::resolve_length_counting_mode(language);
    let unchanged_result = |word_count: u32,
                            skipped_reason: String,
                            diagnostics: Option<RevisionDiagnostics>|
     -> ReviseChainResult {
        ReviseChainResult {
            chapter_number,
            word_count,
            fixed_issues: Vec::new(),
            applied: false,
            status: "unchanged",
            skipped_reason: Some(skipped_reason),
            revision_diagnostics: diagnostics,
            revised_content: None,
        }
    };

    // pre merged-audit（四源合并）。
    let auditor = FullCycleAuditor {
        router: runtime.effective_router().await,
        project_root: runtime.state.project_root().to_path_buf(),
        builtin_genres_dir: runtime.builtin_genres_dir.clone(),
        book_dir: book_dir.clone(),
        chapter_number,
        genre: book.genre.clone(),
    };
    // R64/1700 号：接线 bookRules.sensitiveWords 自定义词表（缺失/空=仅内置）。
    let custom_sensitive_words = read_sensitive_custom_words(&book_dir).await;
    let pre = evaluate_merged_audit(
        &auditor,
        &book_dir,
        &content,
        chapter_number,
        language,
        &AuditChapterOptions::default(),
        custom_sensitive_words.as_deref(),
    )
    .await
    .map_err(internal)?;

    // 无阻塞问题且无显式修订请求 → unchanged（Node 逐字文案）。
    if pre.blocking_count == 0 && pre.ai_tell_count == 0 && !explicit_revision {
        return Ok(unchanged_result(
            crate::utils::length_metrics::count_chapter_length(&content, counting_mode),
            "No warning, critical, or AI-tell issues to fix.".to_string(),
            None,
        ));
    }

    // 修稿（以 pre 合并审计问题驱动）。
    let reviser = RoutedAgent {
        router: runtime.effective_router().await,
        agent: "reviser",
    };
    let reviser_ports = AgentCtxPorts::new(runtime);
    let revise_output = revise_chapter(
        &reviser,
        &reviser_ports.reviser_ctx(),
        &book_dir,
        &content,
        chapter_number,
        &pre.audit_result.issues,
        mode,
        Some(&book.genre),
        &ReviseOptions {
            chapter_intent: None,
            chapter_memo: None,
            chapter_intent_data: None,
            context_package: None,
            rule_stack: None,
            length_spec: None,
        },
    )
    .await
    .map_err(|e| internal(e.to_string()))?;
    if revise_output.revised_content.is_empty() {
        return Err(internal("Reviser returned empty content".to_string()));
    }

    // 131 号合并同步：reviser 契约瘦身（updated_* 标签移除）——修订后的
    // 真相覆盖改由结算器产出（TS reviseDraft 新链：revise → settle → 覆盖审计）。
    let settler_agent = RoutedAgent {
        router: runtime.effective_router().await,
        agent: "writer",
    };
    let settled = crate::agents::writer::settle_chapter_state(
        &crate::agents::writer::WriterCtx {
            project_root: runtime.state.project_root(),
            builtin_genres_dir: &runtime.builtin_genres_dir,
            prompt_store: &crate::state::store::FS_STATE_STORE,
            state_store: &crate::state::store::FS_STATE_STORE,
        },
        &settler_agent,
        &crate::agents::writer::SettleChapterStateInput {
            book: &book,
            book_dir: &book_dir,
            chapter_number,
            baseline_chapter: Some(chapter_number.saturating_sub(1)),
            title: &chapter_title,
            content: &revise_output.revised_content,
            allow_reapply: None,
            allow_new_hooks: None,
            chapter_intent: None,
            context_package: None,
            rule_stack: None,
            validation_feedback: None,
        },
    )
    .await
    .map_err(|e| internal(e.to_string()))?;

    // 132 号：TS reviseDraft 校验环——settle 产物与章前快照做矛盾校验；
    // 失败（!passed || repairRequired）走仅重试结算层；degraded 保持原章
    // （真相未动）。快照缺失则拒绝修订（TS "Cannot revise chapter N
    // safely" 逐字）。
    let baseline = chapter_number.saturating_sub(1);
    let baseline_snapshot_dir = book_dir
        .join("story")
        .join("snapshots")
        .join(baseline.to_string());
    let read_baseline = |file: &str| tokio::fs::read_to_string(baseline_snapshot_dir.join(file));
    let (baseline_state_raw, baseline_hooks_raw) = tokio::join!(
        read_baseline("current_state.md"),
        read_baseline("pending_hooks.md")
    );
    let baseline_state = baseline_state_raw.map_err(|e| {
        internal(format!(
            "Cannot revise chapter {chapter_number} safely: baseline snapshot {baseline} is unavailable ({e})"
        ))
    })?;
    let baseline_hooks = baseline_hooks_raw.map_err(|e| {
        internal(format!(
            "Cannot revise chapter {chapter_number} safely: baseline snapshot {baseline} is unavailable ({e})"
        ))
    })?;

    let mut settled = settled;
    let validator_chat = RoutedAgent {
        router: runtime.effective_router().await,
        agent: "state-validator",
    };
    let state_validation = crate::agents::state_validator::validate(
        &validator_chat,
        &crate::agents::state_validator::ValidateParams {
            chapter_content: &revise_output.revised_content,
            chapter_number,
            old_state: &baseline_state,
            new_state: &settled.updated_state,
            old_hooks: &baseline_hooks,
            new_hooks: &settled.updated_hooks,
            language,
            authority_context: None,
        },
    )
    .await
    .map_err(|e| internal(e.to_string()))?;
    if !state_validation.passed || state_validation.repair_required {
        let retry_ports = AgentCtxPorts::new(runtime);
        let retry_settler = crate::llm::agent_router::RoutedSettler {
            router: runtime.effective_router().await,
            ctx: retry_ports.writer_ctx(),
            chapter_number,
        };
        let retry_validator = RoutedValidator {
            router: runtime.effective_router().await,
        };
        let recovery = retry_settlement_after_validation_failure(SettlementRetryParams {
            writer: &retry_settler,
            validator: &retry_validator,
            book: &book,
            book_dir: &book_dir,
            chapter_number,
            baseline_chapter: Some(baseline),
            allow_new_hooks: None,
            title: &chapter_title,
            content: &revise_output.revised_content,
            control: None,
            old_state: &baseline_state,
            old_hooks: &baseline_hooks,
            original_validation: &state_validation,
            language,
            log_warn: &|zh, en| tracing::warn!(target: "revise", "{zh} / {en}"),
        })
        .await
        .map_err(|e| internal(e.to_string()))?;
        match recovery {
            crate::pipeline::chapter_state_recovery::SettlementRetryResult::Degraded { issues } => {
                let remaining_issues: Vec<RemainingIssue> = issues
                    .iter()
                    .map(|issue| RemainingIssue {
                        severity: severity_string(issue.severity),
                        category: issue.category.clone(),
                        description: issue.description.clone(),
                        suggestion: (!issue.suggestion.is_empty())
                            .then(|| issue.suggestion.clone()),
                    })
                    .collect();
                return Ok(unchanged_result(
                    crate::utils::length_metrics::count_chapter_length(&content, counting_mode),
                    "Revision kept the original chapter because state settlement did not validate after retry."
                        .to_string(),
                    Some(RevisionDiagnostics {
                        standard:
                            "Revision text and derived story state must both validate before any file is replaced.",
                        before: gate_counts(&pre),
                        after: gate_counts(&pre),
                        remaining_issues,
                    }),
                ));
            }
            crate::pipeline::chapter_state_recovery::SettlementRetryResult::Recovered {
                output,
                validation,
            } => {
                settled = *output;
                // 复验结果用于链内决策（TS 后续不读——repairRequired 链
                // 已收敛）；显式消费避免未读赋值。
                let _ = validation;
            }
        }
    }

    let post_options = AuditChapterOptions {
        temperature: Some(0.0),
        truth_file_overrides: Some(TruthFileOverrides {
            current_state: (!settled.updated_state.is_empty())
                .then(|| settled.updated_state.clone()),
            ledger: (!settled.updated_ledger.is_empty()).then(|| settled.updated_ledger.clone()),
            hooks: (!settled.updated_hooks.is_empty()).then(|| settled.updated_hooks.clone()),
        }),
        ..Default::default()
    };
    let post = evaluate_merged_audit(
        &auditor,
        &book_dir,
        &revise_output.revised_content,
        chapter_number,
        language,
        &post_options,
        custom_sensitive_words.as_deref(),
    )
    .await
    .map_err(internal)?;
    let effective_post = restore_actionable_audit_if_lost(&pre, &post);

    // 三档门控（strict/lenient/always；rewrite 端点注入 Always）。
    if !gate.should_apply(&pre, &effective_post) {
        let remaining_issues: Vec<RemainingIssue> = effective_post
            .revision_blocking_issues
            .iter()
            .filter(|issue| {
                matches!(
                    issue.severity,
                    crate::agents::continuity::AuditSeverity::Warning
                        | crate::agents::continuity::AuditSeverity::Critical
                )
            })
            .take(6)
            .map(|issue| RemainingIssue {
                severity: severity_string(issue.severity),
                category: issue.category.clone(),
                description: issue.description.clone(),
                suggestion: (!issue.suggestion.is_empty()).then(|| issue.suggestion.clone()),
            })
            .collect();
        return Ok(unchanged_result(
            crate::utils::length_metrics::count_chapter_length(&content, counting_mode),
            format!(
                "Manual revision kept original chapter: before blocking={}, critical={}, aiTell={}; after blocking={}, critical={}, aiTell={}.",
                pre.blocking_count,
                pre.critical_count,
                pre.ai_tell_count,
                effective_post.blocking_count,
                effective_post.critical_count,
                effective_post.ai_tell_count,
            ),
            Some(RevisionDiagnostics {
                standard: gate.standard(),
                before: gate_counts(&pre),
                after: gate_counts(&effective_post),
                remaining_issues,
            }),
        ));
    }

    // 落盘：章节文件（标准标题重构，对齐 TS reviseHeading）。
    let revised_word_count = crate::utils::length_metrics::count_chapter_length(
        &revise_output.revised_content,
        counting_mode,
    );
    let heading = if language == crate::utils::language::WritingLanguage::En {
        format!("# Chapter {chapter_number}: {chapter_title}")
    } else {
        format!("# 第{chapter_number}章 {chapter_title}")
    };
    let revised_full = format!("{heading}\n\n{}", revise_output.revised_content);
    crate::utils::atomic_file_set::write_file_atomic(&chapters_dir.join(&file_name), &revised_full)
        .await
        .map_err(|e| internal(e.to_string()))?;

    // 仅最新章拥有当前真相（Node 语义；ledger 回写 47 号补齐）。131 号：
    // 真相来源改结算器输出（reviser 契约瘦身）。
    if is_latest {
        let story_dir = book_dir.join("story");
        if !settled.updated_state.is_empty() {
            let _ = crate::utils::atomic_file_set::write_file_atomic(
                &story_dir.join("current_state.md"),
                &settled.updated_state,
            )
            .await;
        }
        if !settled.updated_ledger.is_empty() {
            let _ = crate::utils::atomic_file_set::write_file_atomic(
                &story_dir.join("particle_ledger.md"),
                &settled.updated_ledger,
            )
            .await;
        }
        if !settled.updated_hooks.is_empty() {
            let _ = crate::utils::atomic_file_set::write_file_atomic(
                &story_dir.join("pending_hooks.md"),
                &settled.updated_hooks,
            )
            .await;
        }
    }

    // 索引回写：目标章状态/字数/审计问题；下游章 R104 批一/1805 号起改写
    // 2.0 观测形态（与 TS 修订链逐字同形同文 `upstream-revision` 观测），
    // 旧 status=needs-revision 只读兼容——读面仍认，新写不再降级状态位；
    // audit_issues 里的旧提示串仍然清掉（历史遗留不重演）。
    let passed = effective_post.audit_result.passed;
    let downstream_notice_text = if language == crate::utils::language::WritingLanguage::En {
        format!(
            "Chapter {chapter_number} changed; re-review this downstream chapter for continuity."
        )
    } else {
        format!("第{chapter_number}章已重写，请重新检查本章与前文的连续性。")
    };
    let now = crate::utils::utc_time::utc_now_iso();
    let mut updated_index = index.clone();
    for slot in updated_index.iter_mut() {
        if slot.number == chapter_number {
            slot.status = if passed {
                crate::models::chapter::ChapterStatus::ReadyForReview
            } else {
                crate::models::chapter::ChapterStatus::AuditFailed
            };
            slot.word_count = revised_word_count;
            slot.updated_at = now.clone();
            slot.audit_issues = effective_post
                .audit_result
                .issues
                .iter()
                .map(|issue| {
                    format!(
                        "[{}] {}",
                        severity_string(issue.severity),
                        issue.description
                    )
                })
                .collect();
        } else if slot.number > chapter_number {
            slot.updated_at = now.clone();
            slot.observations
                .retain(|observation| observation.code != "upstream-revision");
            slot.observations
                .push(crate::models::observation::Observation {
                    code: "upstream-revision".to_string(),
                    summary: downstream_notice_text.clone(),
                    review_question: None,
                    evidence: Vec::new(),
                    category: None,
                    assessment: None,
                    scope: None,
                    target_hash: None,
                    target: None,
                    source_refs: None,
                });
            slot.audit_issues.retain(|issue| {
                !issue.contains("re-review this downstream chapter")
                    && !issue.contains("请重新检查本章与前文")
            });
        }
    }
    runtime
        .state
        .save_chapter_index(book_id, &updated_index)
        .await
        .map_err(|e| internal(e.to_string()))?;

    // R104 批一/1805 号：修订链入口拦截——旧稿 vs 修订终稿差集落未处理
    // 清单边车（best-effort）。坐标系与 TS 同构：双侧剥标题正文
    // （strip_title_line / revised_content），标题跨腿不参与命中。
    crate::interaction::edit_controller::record_chapter_impact(
        &book_dir,
        i64::from(chapter_number),
        &content,
        &revise_output.revised_content,
        &index,
        &now,
    )
    .await;

    Ok(ReviseChainResult {
        chapter_number,
        word_count: revised_word_count,
        fixed_issues: revise_output.fixed_issues,
        applied: true,
        status: if passed {
            "ready-for-review"
        } else {
            "audit-failed"
        },
        skipped_reason: None,
        revision_diagnostics: None,
        revised_content: Some(revise_output.revised_content),
    })
}

fn strip_title_line(raw: &str) -> String {
    // TS readChapterContent：跳过标题行取首个非空行起。
    let lines: Vec<&str> = raw.split('\n').collect();
    if lines.len() < 2 {
        return raw.trim().to_string();
    }
    let content_start = lines[1..]
        .iter()
        .position(|l| !l.trim().is_empty())
        .map(|i| i + 1)
        .unwrap_or(1);
    lines[content_start..].join("\n").trim().to_string()
}

// ── POST /api/v1/books/:id/compose ──────────────────────────────

#[derive(Debug, Default, Deserialize)]
pub struct ComposeBody {
    #[serde(default)]
    pub context: Option<String>,
}

/// TS `ComposeChapterResult` 形状。
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ComposeChapterResult {
    pub book_id: String,
    pub chapter_number: u32,
    pub intent_path: String,
    pub goal: String,
    pub conflicts: Vec<String>,
    pub context_path: String,
    pub rule_stack_path: String,
    pub trace_path: String,
}

pub async fn compose(
    State(runtime): State<BooksRuntime>,
    Path(book_id): Path<String>,
    body: crate::server::OptionalJson<ComposeBody>,
) -> impl IntoResponse {
    if book_id_is_unsafe(&book_id) {
        return invalid_book_id_response(&book_id);
    }
    let body = body.unwrap_or_default();
    match run_compose(&runtime, &book_id, body.context.as_deref()).await {
        Ok(result) => (
            StatusCode::OK,
            Json(serde_json::to_value(&result).unwrap_or_default()),
        ),
        Err(error) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(serde_json::json!({ "error": error })),
        ),
    }
}

async fn run_compose(
    runtime: &BooksRuntime,
    book_id: &str,
    context: Option<&str>,
) -> Result<ComposeChapterResult, String> {
    runtime
        .state
        .ensure_control_documents(book_id, None)
        .await
        .map_err(|e| e.to_string())?;
    let book = runtime
        .state
        .load_book_config(book_id)
        .await
        .map_err(|e| e.to_string())?;
    let book_dir = runtime.state.book_dir(book_id);
    let chapter_number = runtime
        .state
        .get_next_chapter_number(book_id)
        .await
        .map_err(|e| e.to_string())?;

    // plan（持久化复用：无新上下文跳过 planner LLM）。
    let plan = match crate::pipeline::persisted_governed_plan::load_persisted_plan(
        &book_dir,
        chapter_number,
    )
    .await
    {
        Some(plan) if context.map(str::trim).unwrap_or("").is_empty() => plan,
        _ => {
            let planner = RoutedAgent {
                router: runtime.effective_router().await,
                agent: "planner",
            };
            let plan = crate::agents::planner::plan_chapter(
                &planner,
                &crate::agents::planner::PlanChapterInput {
                    book_language: book.language.as_deref().unwrap_or("zh"),
                    book_dir: &book_dir,
                    chapter_number,
                    external_context: context,
                    chapter_word_count: 3000,
                    book_writing: book.writing.as_ref(),
                },
            )
            .await
            .map_err(|e| e.to_string())?;
            crate::pipeline::persisted_governed_plan::save_persisted_plan(&book_dir, &plan)
                .await
                .map_err(|e| e.to_string())?;
            plan
        }
    };

    // compose（35 号编排；outline 选段走 LLM 端口）。
    let composer = RoutedAgent {
        router: runtime.effective_router().await,
        agent: "composer",
    };
    // 441 号：上下文预算（与 write-next 同口径——生效模型卡窗口 + 输出预留）。
    let context_budget = {
        let router = composer.router.clone();
        (router.default_context_window() > 0).then(|| crate::agents::composer::ContextBudget {
            context_window_tokens: router.default_context_window(),
            reserved_output_tokens: router.default_max_tokens() as u64,
        })
    };
    let selector = crate::agents::composer::LlmOutlineSelector { chat: &composer };
    let compiler = crate::agents::composer::LlmContextCompiler { chat: &composer };
    // 216 号：引用选段注入（与 write-next 链同款）。
    let reference_selector = crate::agents::composer::LlmReferenceSelector { chat: &composer };
    let reference_provider = crate::references::ProductionReferenceContextProvider {
        project_root: runtime.state.project_root(),
        book_id,
        selector: &reference_selector,
    };
    // 244 号：记忆语义精简器。
    let memory_selector = crate::agents::composer::LlmMemorySelector { chat: &composer };
    // R20/390 号：书挂 series_id 时解析系列正典文件（缺失零打扰）。
    let series_canon_file = book.series_id.as_ref().map(|series_id| {
        runtime
            .state
            .project_root()
            .join(".inkos")
            .join("series")
            .join(format!("{series_id}.json"))
    });
    // 963 号：写法绑定读项目级档案池（与 write-next 链同款）。
    let style_profiles_dir = runtime
        .state
        .project_root()
        .join(".inkos")
        .join("style-profiles");
    // 126 号：context:compression 广播（与 write-next 链同款）。
    let compression_hub = runtime.hub.clone();
    let on_context_compression: crate::agents::composer::CompressionCallback = std::sync::Arc::new(
        move |event: &crate::models::context_compression::ContextCompressionEvent| {
            compression_hub.broadcast(
                "context:compression",
                &serde_json::to_value(event).unwrap_or_else(|_| serde_json::json!({})),
            );
        },
    );
    let composed = crate::agents::composer::compose_governed_chapter(
        &crate::agents::composer::ComposeChapterInput {
            book_language: book.language.as_deref(),
            book_dir: &book_dir,
            chapter_number,
            plan: &plan,
            context_budget,
            compiler: Some(&compiler),
            outline_section_selector: Some(&selector),
            reference_context_provider: Some(&reference_provider),
            memory_semantic_selector: Some(&memory_selector),
            on_context_compression: Some(on_context_compression),
            series_canon_file: series_canon_file.as_deref(),
            style_profiles_dir: Some(&style_profiles_dir),
            // R110 批二/1844 号：档位随书级配置（writing.contextDepth）。
            context_depth: book
                .writing
                .as_ref()
                .and_then(|w| w.context_depth.as_deref()),
        },
    )
    .await
    .map_err(|e| e.to_string())?;

    Ok(ComposeChapterResult {
        book_id: book_id.to_string(),
        chapter_number,
        intent_path: relative_to_book_dir(&book_dir, &plan.runtime_path),
        goal: plan.intent.goal.clone(),
        conflicts: Vec::new(),
        context_path: relative_to_book_dir(&book_dir, &composed.context_path),
        rule_stack_path: relative_to_book_dir(&book_dir, &composed.rule_stack_path),
        trace_path: relative_to_book_dir(&book_dir, &composed.trace_path),
    })
}

// ── POST /api/v1/books/:id/consolidate ──────────────────────────

pub async fn consolidate_endpoint(
    State(runtime): State<BooksRuntime>,
    Path(book_id): Path<String>,
) -> impl IntoResponse {
    if book_id_is_unsafe(&book_id) {
        return invalid_book_id_response(&book_id);
    }
    let book_dir = runtime.state.book_dir(&book_id.clone());
    let consolidator = RoutedAgent {
        router: runtime.effective_router().await,
        agent: "consolidator",
    };
    match run_consolidate(&consolidator, &book_dir).await {
        Ok(result) => {
            runtime.hub.broadcast(
                "consolidate:complete",
                &serde_json::json!({ "bookId": book_id, "archivedVolumes": result.archived_volumes }),
            );
            (
                StatusCode::OK,
                Json(serde_json::to_value(&result).unwrap_or_default()),
            )
        }
        Err(error) => {
            let message = error.to_string();
            runtime.hub.broadcast(
                "consolidate:error",
                &serde_json::json!({ "bookId": book_id, "error": message }),
            );
            (
                StatusCode::INTERNAL_SERVER_ERROR,
                Json(serde_json::json!({ "error": message })),
            )
        }
    }
}

// ── POST /api/v1/books/:id/repair-state/:chapter ────────────────

/// validator 端口适配（RoutedAgent → ValidatePort）。
struct RoutedValidator {
    router: Arc<AgentRouter>,
}

#[async_trait]
impl ValidatePort for RoutedValidator {
    async fn validate(
        &self,
        params: crate::pipeline::chapter_state_recovery::ValidateRequest<'_>,
    ) -> Result<crate::agents::state_validator::ValidationResult, String> {
        let chat = RoutedAgent {
            router: self.router.clone(),
            agent: "state-validator",
        };
        validate_state(
            &chat,
            &crate::agents::state_validator::ValidateParams {
                chapter_content: params.content,
                chapter_number: params.chapter_number,
                old_state: params.old_state,
                new_state: params.new_state,
                old_hooks: params.old_hooks,
                new_hooks: params.new_hooks,
                language: params.language,
                authority_context: params.authority_context,
            },
        )
        .await
        .map_err(|e| e.to_string())
    }
}

/// settle 端口（真实 writer.settleChapterState）。
struct RepairSettle {
    router: Arc<AgentRouter>,
    project_root: std::path::PathBuf,
    builtin_genres_dir: std::path::PathBuf,
    chapter_number: u32,
}

#[async_trait]
impl crate::pipeline::chapter_state_recovery::SettlePort for RepairSettle {
    async fn settle(
        &self,
        params: SettleRequest<'_>,
    ) -> Result<crate::agents::writer::WriteChapterOutput, String> {
        let writer = RoutedAgent {
            router: self.router.clone(),
            agent: "writer",
        };
        let ports = AgentCtxPorts {
            project_root: self.project_root.clone(),
            builtin_genres_dir: self.builtin_genres_dir.clone(),
        };
        crate::agents::writer::settle_chapter_state(
            &ports.writer_ctx(),
            &writer,
            &crate::agents::writer::SettleChapterStateInput {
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
            },
        )
        .await
        .map_err(|e| e.to_string())
    }
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RepairStateResult {
    pub chapter_number: u32,
    pub title: String,
    pub status: &'static str,
    pub passed: bool,
    pub summary: String,
}

pub async fn repair_state(
    State(runtime): State<BooksRuntime>,
    Path((book_id, chapter)): Path<(String, String)>,
) -> impl IntoResponse {
    let Ok(chapter_number) = chapter.parse::<u32>() else {
        return (
            StatusCode::BAD_REQUEST,
            Json(serde_json::json!({ "error": format!("invalid chapter number: {chapter}") })),
        );
    };
    match run_repair_state(&runtime, &book_id, chapter_number).await {
        Ok(result) => {
            runtime.hub.broadcast(
                "repair-state:complete",
                &serde_json::json!({ "bookId": book_id, "chapter": chapter_number }),
            );
            (
                StatusCode::OK,
                Json(serde_json::to_value(&result).unwrap_or_default()),
            )
        }
        Err(error) => {
            let message = error.to_string();
            runtime.hub.broadcast(
                "repair-state:error",
                &serde_json::json!({ "bookId": book_id, "chapter": chapter_number, "error": message }),
            );
            (
                StatusCode::INTERNAL_SERVER_ERROR,
                Json(serde_json::json!({ "error": message })),
            )
        }
    }
}

async fn run_repair_state(
    runtime: &BooksRuntime,
    book_id: &str,
    chapter_number: u32,
) -> Result<RepairStateResult, String> {
    let book = runtime
        .state
        .load_book_config(book_id)
        .await
        .map_err(|e| e.to_string())?;
    let book_dir = runtime.state.book_dir(book_id);
    let index = runtime
        .state
        .load_chapter_index(book_id)
        .await
        .map_err(|e| e.to_string())?;
    if index.is_empty() {
        return Err(format!(
            "Book \"{book_id}\" has no persisted chapters to repair."
        ));
    }
    let target = chapter_number;
    let Some(target_meta) = index.iter().find(|m| m.number == target) else {
        return Err(format!("Chapter {target} not found in \"{book_id}\"."));
    };
    let latest = index.iter().map(|m| m.number).max().unwrap_or(target);
    if target_meta.status != crate::models::chapter::ChapterStatus::StateDegraded {
        return Err(format!("Chapter {target} is not state-degraded."));
    }
    if target != latest {
        return Err(format!(
            "Only the latest state-degraded chapter can be repaired safely (latest is {latest})."
        ));
    }

    // 章节正文。687 号数值等值定位（TS findChapterFileByNumber 镜像）。
    let chapters_dir = book_dir.join("chapters");
    let file_name = crate::state::chapter_filename::resolve_chapter_file(&chapters_dir, target)
        .await
        .ok_or_else(|| "Chapter not found".to_string())?;
    let raw = tokio::fs::read_to_string(chapters_dir.join(file_name))
        .await
        .map_err(|e| e.to_string())?;
    let content = strip_title_line(&raw);

    let story_dir = book_dir.join("story");
    let old_state = tokio::fs::read_to_string(story_dir.join("current_state.md"))
        .await
        .unwrap_or_default();
    let old_hooks = tokio::fs::read_to_string(story_dir.join("pending_hooks.md"))
        .await
        .unwrap_or_default();

    let language = match book.language.as_deref() {
        Some("en") => crate::utils::language::WritingLanguage::En,
        _ => crate::utils::language::WritingLanguage::Zh,
    };

    let settler = RepairSettle {
        router: runtime.effective_router().await.clone(),
        project_root: runtime.state.project_root().to_path_buf(),
        builtin_genres_dir: runtime.builtin_genres_dir.clone(),
        chapter_number: target,
    };
    let validator = RoutedValidator {
        router: runtime.effective_router().await.clone(),
    };

    // settle → validate → 失败重试链。
    let repaired = settler
        .settle(SettleRequest {
            book: &book,
            book_dir: &book_dir,
            title: &target_meta.title,
            content: &content,
            allow_reapply: true,
            allow_new_hooks: None,
            baseline_chapter: None,
            chapter_intent: None,
            context_package: None,
            rule_stack: None,
            validation_feedback: None,
        })
        .await
        .map_err(|e| e.to_string())?;
    let validation = validator
        .validate(crate::pipeline::chapter_state_recovery::ValidateRequest {
            content: &content,
            chapter_number: target,
            old_state: &old_state,
            new_state: &repaired.updated_state,
            old_hooks: &old_hooks,
            new_hooks: &repaired.updated_hooks,
            language,
            authority_context: None,
        })
        .await
        .map_err(|e| e.to_string())?;

    let (repaired, validation) = if !validation.passed {
        let recovery = retry_settlement_after_validation_failure(SettlementRetryParams {
            writer: &settler,
            validator: &validator,
            book: &book,
            book_dir: &book_dir,
            chapter_number: target,
            baseline_chapter: None,
            allow_new_hooks: None,
            title: &target_meta.title,
            content: &content,
            control: None,
            old_state: &old_state,
            old_hooks: &old_hooks,
            original_validation: &validation,
            language,
            log_warn: &|zh, en| tracing::warn!(target: "repair-state", "{zh} / {en}"),
        })
        .await
        .map_err(|e| e.to_string())?;
        match recovery {
            crate::pipeline::chapter_state_recovery::SettlementRetryResult::Recovered {
                output,
                validation,
            } => (*output, validation),
            crate::pipeline::chapter_state_recovery::SettlementRetryResult::Degraded { issues } => {
                return Err(issues
                    .first()
                    .map(|i| i.description.clone())
                    .unwrap_or_else(|| {
                        format!("State repair still failed for chapter {target}.")
                    }));
            }
        }
    } else {
        (repaired, validation)
    };
    if !validation.passed {
        return Err(format!("State repair still failed for chapter {target}."));
    }

    // 真相回写 + 快照。
    if repaired.updated_state != "(状态卡未更新)" {
        let _ = crate::utils::atomic_file_set::write_file_atomic(
            &story_dir.join("current_state.md"),
            &repaired.updated_state,
        )
        .await;
    }
    if repaired.updated_hooks != "(伏笔池未更新)" {
        let _ = crate::utils::atomic_file_set::write_file_atomic(
            &story_dir.join("pending_hooks.md"),
            &repaired.updated_hooks,
        )
        .await;
    }
    let _ = runtime.state.snapshot_state(book_id, target).await;

    // 索引状态回翻（降级 → 基础状态，注入问题清除）。
    let base_status =
        crate::pipeline::chapter_state_recovery::resolve_state_degraded_base_status(target_meta);
    let injected: std::collections::HashSet<String> =
        crate::pipeline::chapter_state_recovery::parse_state_degraded_review_note(
            target_meta.review_note.as_deref(),
        )
        .map(|note| note.injected_issues.into_iter().collect())
        .unwrap_or_default();
    let mut updated_index = index.clone();
    if let Some(slot) = updated_index.iter_mut().find(|m| m.number == target) {
        slot.status = match base_status {
            "audit-failed" => crate::models::chapter::ChapterStatus::AuditFailed,
            _ => crate::models::chapter::ChapterStatus::ReadyForReview,
        };
        slot.updated_at = crate::utils::utc_time::utc_now_iso();
        slot.audit_issues = target_meta
            .audit_issues
            .iter()
            .filter(|issue| !injected.contains(*issue))
            .cloned()
            .collect();
        slot.review_note = None;
    }
    runtime
        .state
        .save_chapter_index(book_id, &updated_index)
        .await
        .map_err(|e| e.to_string())?;

    let status: &'static str = if base_status == "audit-failed" {
        "audit-failed"
    } else {
        "ready-for-review"
    };
    Ok(RepairStateResult {
        chapter_number: target,
        title: target_meta.title.clone(),
        status,
        passed: status != "audit-failed",
        summary: if status != "audit-failed" {
            "state repaired".to_string()
        } else {
            "state repaired but chapter still needs review".to_string()
        },
    })
}

// ── POST /api/v1/books/:id/resync/:chapter（51 号）───────────────

/// resync 审计结果（TS ChapterPipelineResult.auditResult 的 resync 形状：
/// issues 恒空，summary 描述工件同步结果）。
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ResyncAuditResult {
    pub passed: bool,
    pub issues: Vec<String>,
    pub summary: String,
}

/// resync 结果（对齐 TS `ChapterPipelineResult` 的 resync 形状）。
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ResyncResult {
    pub chapter_number: u32,
    pub title: String,
    pub word_count: u32,
    pub audit_result: ResyncAuditResult,
    pub revised: bool,
    pub status: &'static str,
    pub length_warnings: Vec<String>,
    pub length_telemetry: Option<crate::models::length_governance::LengthTelemetry>,
    pub token_usage: Option<crate::models::chapter::TokenUsage>,
}

pub async fn resync(
    State(runtime): State<BooksRuntime>,
    Path((book_id, chapter)): Path<(String, String)>,
    body: crate::server::OptionalJson<ReviseBody>,
) -> impl IntoResponse {
    // TS parseInt NaN → findIndex 无命中 → 500 逐字文案；body（externalContext）
    // 仅进 governed 输入（暂缓件），此处容忍解析。
    let _ = body;
    let chapter_number = match chapter.parse::<i64>() {
        Ok(number) if number >= 1 => number as u32,
        _ => {
            let display = if chapter.parse::<i64>().is_ok() {
                chapter.clone()
            } else {
                "NaN".to_string()
            };
            return (
                StatusCode::INTERNAL_SERVER_ERROR,
                Json(
                    serde_json::json!({ "error": format!("Chapter {display} not found in \"{book_id}\".") }),
                ),
            );
        }
    };
    match run_resync_chain(&runtime, &book_id, chapter_number, None).await {
        Ok(result) => {
            // 815 号：审计段——TS /resync/:chapter 走 `resyncChapterStateAndAudit`
            //（resync + reviewChapter 更新索引观察），rust 此前只同步不审计：导入章
            //（如夹具 ch1）无 review_metrics 行，quality-trend /trend/points 少一个
            // 趋势点（双腿长度 2 vs 1 实锤）。审计失败按 TS 语义传播（500）。
            // 交互编辑工具（book_edit_tools）复用的 run_resync_chain 链内不加——
            // TS 对偶 _resyncChapterArtifactsLocked 本就不审计。
            match record_resync_audit(&runtime, &book_id, chapter_number).await {
                Ok(()) => {
                    // R104 批二/1807 号：状态重同步=作者确认下游派生已对齐——
                    // 未处理清单对应条目自动消项（持久化；best-effort 不谎报）。
                    let book_dir = runtime.state.book_dir(&book_id);
                    let notices_raw = tokio::fs::read_to_string(
                        book_dir
                            .join("story")
                            .join("runtime")
                            .join(crate::utils::impact_analysis::IMPACT_NOTICES_FILE_NAME),
                    )
                    .await
                    .unwrap_or_default();
                    let file =
                        crate::utils::impact_analysis::parse_impact_notices_file(&notices_raw);
                    let (next, acknowledged) =
                        crate::utils::impact_analysis::acknowledge_impact_notices(
                            &file,
                            Some(i64::from(chapter_number)),
                        );
                    let mut acknowledged_count = acknowledged;
                    if acknowledged > 0 {
                        let path = book_dir
                            .join("story")
                            .join("runtime")
                            .join(crate::utils::impact_analysis::IMPACT_NOTICES_FILE_NAME);
                        let serialized = format!(
                            "{}\n",
                            serde_json::to_string_pretty(&next)
                                .unwrap_or_else(|_| "{}".to_string())
                        );
                        if tokio::fs::write(&path, serialized).await.is_err() {
                            acknowledged_count = 0;
                        }
                    }
                    let mut payload = serde_json::to_value(&result).unwrap_or_default();
                    payload["acknowledgedImpactNotices"] = serde_json::json!(acknowledged_count);
                    (StatusCode::OK, Json(payload))
                }
                Err(message) => (
                    StatusCode::INTERNAL_SERVER_ERROR,
                    Json(serde_json::json!({ "error": message })),
                ),
            }
        }
        Err(message) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(serde_json::json!({ "error": message })),
        ),
    }
}

/// 815 号：resync 后对目标章跑审稿并沉淀 review_metrics（TS `reviewChapter` 对偶）。
/// 无正文的章优雅跳过；审计失败向上传播（与 TS resyncChapterStateAndAudit 一致）。
async fn record_resync_audit(
    runtime: &BooksRuntime,
    book_id: &str,
    chapter_number: u32,
) -> Result<(), String> {
    let book_dir = runtime.state.book_dir(book_id);
    let chapters_dir = book_dir.join("chapters");
    let Ok(mut entries) = tokio::fs::read_dir(&chapters_dir).await else {
        return Ok(());
    };
    let mut content: Option<String> = None;
    while let Ok(Some(entry)) = entries.next_entry().await {
        let name = entry.file_name().to_string_lossy().into_owned();
        if crate::state::manager::leading_number(&name) == Some(chapter_number) {
            content = tokio::fs::read_to_string(chapters_dir.join(&name))
                .await
                .ok();
            break;
        }
    }
    let Some(content) = content else {
        return Ok(());
    };
    // 与 write-next 审核环/审计路由同一端口（FullCycleAuditor → 真实 audit_chapter 编排，
    // 645 号 JSON 契约）；勿用 RoutedAgent 文本审稿（PASS/FAIL 行协议——mock 返回 JSON 契约
    // 时无 PASS 行→passed=false、分值回落 50，815 号活体实锤 ch1 50/false 假阴性）。
    let genre = runtime
        .state
        .load_book_config(book_id)
        .await
        .map(|book| book.genre)
        .unwrap_or_default();
    let auditor = FullCycleAuditor {
        router: runtime.effective_router().await,
        project_root: runtime.state.project_root().to_path_buf(),
        builtin_genres_dir: runtime.builtin_genres_dir.clone(),
        book_dir: book_dir.clone(),
        chapter_number,
        genre,
    };
    let audit = crate::pipeline::chapter_review_cycle::CycleAuditor::audit_chapter(
        &auditor, &content, None, None,
    )
    .await
    .map_err(|error| format!("resync audit failed for chapter {chapter_number}: {error}"))?;
    crate::pipeline::write_next::record_chapter_review_metric(&book_dir, chapter_number, &audit)
        .await;
    Ok(())
}

/// 章节工件重建（TS `_resyncChapterArtifactsLocked`）：从已编辑正文重跑
/// settle → validate →（失败重试）→ 章节与全量真相落盘 → 快照 → 索引回写。
/// 与 repair-state 的差异：不限 state-degraded（任意状态可同步）、非降级
/// 章直接置 ready-for-review、落盘走 saveChapter + saveNewTruthFiles 全量面。
pub(crate) async fn run_resync_chain(
    runtime: &BooksRuntime,
    book_id: &str,
    chapter_number: u32,
    allow_new_hooks: Option<bool>,
) -> Result<ResyncResult, String> {
    let book = runtime
        .state
        .load_book_config(book_id)
        .await
        .map_err(|e| e.to_string())?;
    let book_dir = runtime.state.book_dir(book_id);
    let index = runtime
        .state
        .load_chapter_index(book_id)
        .await
        .map_err(|e| e.to_string())?;
    if index.is_empty() {
        return Err(format!(
            "Book \"{book_id}\" has no persisted chapters to sync."
        ));
    }
    let Some(target_meta) = index.iter().find(|m| m.number == chapter_number) else {
        return Err(format!(
            "Chapter {chapter_number} not found in \"{book_id}\"."
        ));
    };
    let latest = index
        .iter()
        .map(|m| m.number)
        .max()
        .unwrap_or(chapter_number);
    if chapter_number != latest {
        return Err(format!(
            "Only the latest persisted chapter can be synced safely (latest is {latest})."
        ));
    }

    // 章节正文（去标题行）+ 旧真相。687 号数值等值定位。
    let chapters_dir = book_dir.join("chapters");
    let matched =
        crate::state::chapter_filename::resolve_chapter_file(&chapters_dir, chapter_number).await;
    let file_name = matched.ok_or_else(|| "Chapter not found".to_string())?;
    let raw = tokio::fs::read_to_string(chapters_dir.join(&file_name))
        .await
        .map_err(|e| e.to_string())?;
    let content = strip_title_line(&raw);

    let story_dir = book_dir.join("story");
    let old_state = tokio::fs::read_to_string(story_dir.join("current_state.md"))
        .await
        .unwrap_or_default();
    let old_hooks = tokio::fs::read_to_string(story_dir.join("pending_hooks.md"))
        .await
        .unwrap_or_default();

    // 语言：book.language ?? genre.language。
    let parsed_genre = crate::agents::rules_reader::read_genre_profile(
        runtime.state.project_root(),
        &book.genre,
        &runtime.builtin_genres_dir,
    )
    .await
    .map_err(|e| e.to_string())?;
    let language = match book.language.as_deref() {
        Some("en") => crate::utils::language::WritingLanguage::En,
        Some(_) => crate::utils::language::WritingLanguage::Zh,
        None if parsed_genre.profile.language == "en" => {
            crate::utils::language::WritingLanguage::En
        }
        None => crate::utils::language::WritingLanguage::Zh,
    };

    // settle → validate → 失败重试链（复用 repair-state 端口装配）。
    let settler = RepairSettle {
        router: runtime.effective_router().await.clone(),
        project_root: runtime.state.project_root().to_path_buf(),
        builtin_genres_dir: runtime.builtin_genres_dir.clone(),
        chapter_number,
    };
    let validator = RoutedValidator {
        router: runtime.effective_router().await.clone(),
    };
    let mut synced_output = settler
        .settle(SettleRequest {
            book: &book,
            book_dir: &book_dir,
            title: &target_meta.title,
            content: &content,
            allow_reapply: true,
            allow_new_hooks,
            baseline_chapter: None,
            chapter_intent: None,
            context_package: None,
            rule_stack: None,
            validation_feedback: None,
        })
        .await
        .map_err(|e| e.to_string())?;
    let mut validation = validator
        .validate(crate::pipeline::chapter_state_recovery::ValidateRequest {
            content: &content,
            chapter_number,
            old_state: &old_state,
            new_state: &synced_output.updated_state,
            old_hooks: &old_hooks,
            new_hooks: &synced_output.updated_hooks,
            language,
            authority_context: None,
        })
        .await
        .map_err(|e| e.to_string())?;
    if !validation.passed {
        let recovery = retry_settlement_after_validation_failure(SettlementRetryParams {
            writer: &settler,
            validator: &validator,
            book: &book,
            book_dir: &book_dir,
            chapter_number,
            baseline_chapter: None,
            allow_new_hooks,
            title: &target_meta.title,
            content: &content,
            control: None,
            old_state: &old_state,
            old_hooks: &old_hooks,
            original_validation: &validation,
            language,
            log_warn: &|zh, en| tracing::warn!(target: "resync", "{zh} / {en}"),
        })
        .await
        .map_err(|e| e.to_string())?;
        match recovery {
            crate::pipeline::chapter_state_recovery::SettlementRetryResult::Recovered {
                output,
                validation: recovered,
            } => {
                synced_output = *output;
                validation = recovered;
            }
            crate::pipeline::chapter_state_recovery::SettlementRetryResult::Degraded { issues } => {
                return Err(issues
                    .first()
                    .map(|i| i.description.clone())
                    .unwrap_or_else(|| {
                        format!("Chapter sync still failed for chapter {chapter_number}.")
                    }));
            }
        }
    }
    if !validation.passed {
        return Err(format!(
            "Chapter sync still failed for chapter {chapter_number}."
        ));
    }

    // 章节与全量真相落盘（saveChapter + saveNewTruthFiles，对齐 TS 调用序）。
    let ctx_ports = AgentCtxPorts::new(runtime);
    crate::agents::writer::save_chapter(
        &ctx_ports.writer_ctx(),
        &book_dir,
        &synced_output,
        parsed_genre.profile.numerical_system,
        language,
    )
    .await
    .map_err(|e| e.to_string())?;
    crate::agents::writer::save_new_truth_files(&book_dir, &synced_output, language)
        .await
        .map_err(|e| e.to_string())?;
    let _ = runtime.state.snapshot_state(book_id, chapter_number).await;

    // 索引回写：state-degraded → 基础状态 + 剥注入问题；否则直接 ready-for-review。
    let mut updated_index = index.clone();
    let final_status: &'static str;
    if let Some(slot) = updated_index
        .iter_mut()
        .find(|m| m.number == chapter_number)
    {
        if target_meta.status == crate::models::chapter::ChapterStatus::StateDegraded {
            let base = crate::pipeline::chapter_state_recovery::resolve_state_degraded_base_status(
                target_meta,
            );
            let injected: std::collections::HashSet<String> =
                crate::pipeline::chapter_state_recovery::parse_state_degraded_review_note(
                    target_meta.review_note.as_deref(),
                )
                .map(|note| note.injected_issues.into_iter().collect())
                .unwrap_or_default();
            slot.status = if base == "audit-failed" {
                crate::models::chapter::ChapterStatus::AuditFailed
            } else {
                crate::models::chapter::ChapterStatus::ReadyForReview
            };
            slot.audit_issues = target_meta
                .audit_issues
                .iter()
                .filter(|issue| !injected.contains(*issue))
                .cloned()
                .collect();
            slot.review_note = None;
            final_status = if base == "audit-failed" {
                "audit-failed"
            } else {
                "ready-for-review"
            };
        } else {
            slot.status = crate::models::chapter::ChapterStatus::ReadyForReview;
            final_status = "ready-for-review";
        }
        slot.updated_at = crate::utils::utc_time::utc_now_iso();
    } else {
        final_status = "ready-for-review";
    }
    runtime
        .state
        .save_chapter_index(book_id, &updated_index)
        .await
        .map_err(|e| e.to_string())?;

    Ok(ResyncResult {
        chapter_number,
        title: target_meta.title.clone(),
        word_count: target_meta.word_count,
        audit_result: ResyncAuditResult {
            passed: final_status != "audit-failed",
            issues: Vec::new(),
            summary: if final_status == "audit-failed" {
                "chapter truth/state resynced from edited body, but chapter still needs audit fixes"
                    .to_string()
            } else {
                "chapter truth/state resynced from edited body".to_string()
            },
        },
        revised: false,
        status: final_status,
        length_warnings: target_meta.length_warnings.clone(),
        length_telemetry: target_meta.length_telemetry.clone(),
        token_usage: target_meta.token_usage.clone(),
    })
}

// ── GET /api/v1/books/:id/analytics（47 号）──────────────────────

pub async fn analytics(
    State(runtime): State<BooksRuntime>,
    Path(book_id): Path<String>,
) -> axum::response::Response {
    if book_id_is_unsafe(&book_id) {
        return invalid_book_id_response(&book_id).into_response();
    }
    // TS 契约：loadChapterIndex 缺书不抛错（返回 []）→ 200 空统计；
    // 意外错误才 404（`Book "id" not found`）。
    match runtime.state.load_chapter_index(&book_id).await {
        Ok(index) => {
            let chapters: Vec<crate::utils::analytics::AnalyticsChapter> = index
                .iter()
                .map(crate::utils::analytics::AnalyticsChapter::from_meta)
                .collect();
            // 1778 号 0GC：typed 直序列化（此前 to_value Value 树物化 + axum 再
            // 序列化=双重序列化；键序 camelCase 声明序 vs 旧 BTreeMap 排序——
            // JSON 键序无语义，消费方全走解析后比对）。
            let data = crate::utils::analytics::compute_analytics(&book_id, &chapters);
            (StatusCode::OK, Json(data)).into_response()
        }
        Err(_) => (
            StatusCode::NOT_FOUND,
            Json(serde_json::json!({ "error": format!("Book \"{book_id}\" not found") })),
        )
            .into_response(),
    }
}

// ── GET /api/v1/books/:id/eval（47 号）────────────────────────────

#[derive(Debug, Default, Deserialize)]
pub struct EvalQuery {
    #[serde(default)]
    pub chapters: Option<String>,
}

pub async fn eval(
    State(runtime): State<BooksRuntime>,
    Path(book_id): Path<String>,
    axum::extract::Query(query): axum::extract::Query<EvalQuery>,
) -> impl IntoResponse {
    if book_id_is_unsafe(&book_id) {
        return invalid_book_id_response(&book_id);
    }
    match crate::utils::book_eval::evaluate_book_quality(
        &runtime.state,
        &book_id,
        query.chapters.as_deref(),
    )
    .await
    {
        Ok(report) => (
            StatusCode::OK,
            Json(serde_json::to_value(&report).unwrap_or_default()),
        ),
        Err(error) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(serde_json::json!({ "error": error })),
        ),
    }
}

// ── POST /api/v1/books/:id/check（R64 批二/1703 号）───────────────
// 独立内容检查端点：v1 = sensitive 维度（纯规则分析，无 LLM——不挂
// guarded_post 守卫；validate_post_write 全量维度移植留批三）。
// TS 契约镜像：packages/studio/src/api/server.ts 同路径同响应体
// （packages/core 复活的 analyzeSensitiveWords 与 Rust 本模块逐字同构）。

#[derive(Debug, Default, Deserialize)]
pub struct CheckBody {
    #[serde(default)]
    pub content: Option<String>,
    #[serde(default)]
    pub language: Option<String>,
    /// R89/1752 号：显式传布尔 `true` 开启中文成语误写与专名同音/形近检查（缺省关闭保旧契约）。
    #[serde(rename = "includeChineseChecks", default)]
    pub include_chinese_checks: Option<serde_json::Value>,
    /// R89/1752 号：可选专名表；缺省或非数组时回退读本书 `story/entity_roster.md`。
    #[serde(rename = "entityNames", default)]
    pub entity_names: Option<serde_json::Value>,
}

/// R89/1752 号：读取本书 `story/entity_roster.md` 专名列表（缺文件/不可读→空表；原序去重）。
/// 镜像 TS `readBookEntityNames`。
async fn read_book_entity_names(book_dir: &std::path::Path) -> Vec<String> {
    let raw = match tokio::fs::read_to_string(book_dir.join("story").join("entity_roster.md")).await
    {
        Ok(text) => text,
        Err(_) => return Vec::new(),
    };
    let mut seen = std::collections::HashSet::new();
    let mut names = Vec::new();
    for entry in crate::utils::entity_roster::parse_entity_roster(&raw) {
        if !entry.name.is_empty() && seen.insert(entry.name.clone()) {
            names.push(entry.name);
        }
    }
    names
}

/// 端点与 golden 差分共用装配：`SensitiveWordResult` → 响应 payload
/// （ok=无 critical 命中；matches 为 found 全量明细）。两腿逐字段对齐。
pub fn sensitive_check_payload(
    result: &crate::agents::sensitive_words::SensitiveWordResult,
) -> serde_json::Value {
    let ok = !result
        .issues
        .iter()
        .any(|issue| issue.severity == crate::agents::continuity::AuditSeverity::Critical);
    serde_json::json!({
        "ok": ok,
        "issues": result.issues,
        "matches": result.found,
    })
}

pub async fn check(
    State(runtime): State<BooksRuntime>,
    Path(book_id): Path<String>,
    body: crate::server::OptionalJson<CheckBody>,
) -> impl IntoResponse {
    if book_id_is_unsafe(&book_id) {
        return invalid_book_id_response(&book_id).into_response();
    }
    let body = body.unwrap_or_default();
    // 校验先于存在性判定（fork 惯例——workspace brief 1668 同序；TS 腿同序）。
    let Some(content) = body.content else {
        return (
            StatusCode::BAD_REQUEST,
            Json(serde_json::json!({ "error": "content is required" })),
        )
            .into_response();
    };
    let book = match runtime.state.load_book_config(&book_id).await {
        Ok(book) => book,
        Err(_) => {
            return (
                StatusCode::NOT_FOUND,
                Json(serde_json::json!({
                    "error": format!("Book \"{book_id}\" not found")
                })),
            )
                .into_response();
        }
    };
    // 语言：请求覆盖 > book.json language 字段（"en" → En，否则 Zh）。
    let language = match body.language.as_deref().or(book.language.as_deref()) {
        Some("en") => crate::utils::language::WritingLanguage::En,
        _ => crate::utils::language::WritingLanguage::Zh,
    };
    let book_dir = runtime.state.book_dir(&book_id);
    let custom = read_sensitive_custom_words(&book_dir).await;
    let result = crate::agents::sensitive_words::analyze_sensitive_words(
        &content,
        custom.as_deref(),
        language,
    );
    let mut payload = sensitive_check_payload(&result);
    if matches!(
        body.include_chinese_checks,
        Some(serde_json::Value::Bool(true))
    ) {
        let entity_names: Vec<String> = match body.entity_names {
            Some(serde_json::Value::Array(items)) => items
                .into_iter()
                .filter_map(|v| v.as_str().map(str::to_string))
                .collect(),
            _ => read_book_entity_names(&book_dir).await,
        };
        let entity_refs: Vec<&str> = entity_names.iter().map(String::as_str).collect();
        let chinese_hits =
            crate::utils::chinese_text::run_chinese_text_checks(&content, &entity_refs);
        if let Some(obj) = payload.as_object_mut() {
            obj.insert(
                "chineseHits".to_string(),
                serde_json::to_value(&chinese_hits).unwrap_or(serde_json::Value::Array(Vec::new())),
            );
        }
    }
    (StatusCode::OK, Json(payload)).into_response()
}

// ── GET /api/v1/books/:id/export（47 号）──────────────────────────
// 685 号：attachment_disposition 收敛到 task_store 共享实现（books/film 两份
// 本地副本与 TS attachmentDisposition 三处同形），本模块经 use 引入。
#[derive(Debug, Default, Deserialize)]
pub struct ExportQuery {
    #[serde(default)]
    pub format: Option<String>,
    #[serde(rename = "approvedOnly", default)]
    pub approved_only: Option<String>,
    /// R50/1645 号：章节勾选子集 CSV（Scrivener Compile 语义；缺省=全部）。
    #[serde(default)]
    pub chapters: Option<String>,
    /// R84 批二/1749 号：可选写入生成合成内容元数据（仅严格 `"true"` 时开启）。
    #[serde(rename = "includeAiDisclosure", default)]
    pub include_ai_disclosure: Option<String>,
}

pub async fn export(
    State(runtime): State<BooksRuntime>,
    Path(book_id): Path<String>,
    axum::extract::Query(query): axum::extract::Query<ExportQuery>,
) -> axum::response::Response {
    if book_id_is_unsafe(&book_id) {
        return invalid_book_id_response(&book_id).into_response();
    }
    let format = crate::interaction::export_artifact::ExportFormat::parse(query.format.as_deref());
    let approved_only = query.approved_only.as_deref() == Some("true");
    let include_ai_disclosure = query.include_ai_disclosure.as_deref() == Some("true");
    // R50/1645 号：chapters CSV → 勾选子集（非法段忽略；缺省=全部）。
    let chapter_filter: Option<Vec<u32>> = query.chapters.as_deref().map(|raw| {
        raw.split(',')
            .filter_map(|segment| segment.trim().parse::<u32>().ok())
            .filter(|&n| n > 0)
            .collect::<Vec<u32>>()
    });
    match crate::interaction::export_artifact::build_export_artifact_with_disclosure(
        &runtime.state,
        &book_id,
        format,
        approved_only,
        None,
        chapter_filter.as_deref(),
        include_ai_disclosure,
    )
    .await
    {
        Ok(artifact) => {
            let mut response = (StatusCode::OK, artifact.payload).into_response();
            let headers = response.headers_mut();
            if let Ok(value) = axum::http::HeaderValue::from_str(&artifact.content_type) {
                headers.insert(axum::http::header::CONTENT_TYPE, value);
            }
            // 684 号：Content-Disposition 走 RFC 6266/5987 合成（TS
            // attachmentDisposition 逐字镜像）——非 ASCII 书名裸拼会产生
            // obs-text 头值（非可见 ASCII，严格客户端拒收），合成值恒 ASCII。
            let disposition = attachment_disposition(&artifact.file_name);
            if let Ok(value) = axum::http::HeaderValue::from_str(&disposition) {
                headers.insert(axum::http::header::CONTENT_DISPOSITION, value);
            }
            if let Some(ref companion_json) = artifact.companion_disclosure_json {
                use base64::Engine as _;
                let encoded =
                    base64::engine::general_purpose::STANDARD.encode(companion_json.as_bytes());
                if let Ok(value) = axum::http::HeaderValue::from_str(&encoded) {
                    headers.insert(
                        axum::http::header::HeaderName::from_static("x-inkos-ai-disclosure"),
                        value,
                    );
                }
                headers.insert(
                    axum::http::header::ACCESS_CONTROL_EXPOSE_HEADERS,
                    axum::http::HeaderValue::from_static(
                        "Content-Disposition, X-Inkos-Ai-Disclosure",
                    ),
                );
            }
            response
        }
        // 1681 号：源一致性校验拒绝 → 409（响应体三键与 TS 8856 行同形：
        // {error, code, details}——details 为四类细节对象）。
        Err(crate::interaction::export_artifact::ExportError::SourceMismatch(m)) => (
            StatusCode::CONFLICT,
            Json(serde_json::json!({
                "error": m.message(),
                "code": "CHAPTER_EXPORT_SOURCE_MISMATCH",
                "details": m.details_value(),
            })),
        )
            .into_response(),
        Err(_) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(serde_json::json!({ "error": "Export failed" })),
        )
            .into_response(),
    }
}

// ── 共享装配 ─────────────────────────────────────────────────────

/// write-next 事件化配置（126/127 号）：from_project 基础上挂 SSE 广播回调
/// （context:compression + log——books 面不带 sessionId，TS 同面 pipeline 无
/// sessionIdForSSE）。bin runner 与 run_draft/draft 等内部写面共用。
pub async fn write_next_config_with_events(runtime: &BooksRuntime) -> WriteNextConfig {
    with_event_broadcasts(
        WriteNextConfig::from_project(runtime.state.project_root()).await,
        &runtime.hub,
        runtime.state.project_root(),
    )
}

/// 事件广播装配（127 号抽出）：任意 hub（write-next 路由运行时 / 测试）可复用。
/// 237 号：`on_log` 在 SSE 广播之外同步落盘 inkos.log（TS fileSink 三通道
/// 对应面——此前阶段日志仅广播不落盘，LogViewer 缺常规阶段叙事）。
/// R109/1796 号：归属 task-local 命中时 log/compression 载荷带 sessionId、
/// log 喂 tracker 阶段叙事（配置闭包可能跨任务共享——bin runner 装配一次，
/// 不能内嵌任务状态）。
pub fn with_event_broadcasts(
    config: WriteNextConfig,
    hub: &crate::server::sse::BroadcastHub,
    project_root: &std::path::Path,
) -> WriteNextConfig {
    let compression_hub = hub.clone();
    let log_hub = hub.clone();
    let log_root = project_root.to_path_buf();
    WriteNextConfig {
        on_context_compression: Some(std::sync::Arc::new(
            move |event: &crate::models::context_compression::ContextCompressionEvent| {
                let mut payload =
                    serde_json::to_value(event).unwrap_or_else(|_| serde_json::json!({}));
                if let Some(attribution) = crate::server::task_progress::current_attribution() {
                    if let (Some(session_id), Some(map)) =
                        (&attribution.session_id, payload.as_object_mut())
                    {
                        map.insert("sessionId".into(), serde_json::json!(session_id));
                    }
                    if let Ok(mut tracker_state) = attribution.tracker.lock() {
                        tracker_state.on_compression();
                    }
                }
                compression_hub.broadcast("context:compression", &payload);
            },
        )),
        on_log: Some(std::sync::Arc::new(move |level: &str, message: &str| {
            // TS scopedSseSink 负载：{level, tag, message}（+ 会话/执行标记——
            // R109/1796 号归属命中时带 sessionId，与 TS 书面同形）。
            let mut payload =
                serde_json::json!({ "level": level, "tag": "studio", "message": message });
            if let Some(attribution) = crate::server::task_progress::current_attribution() {
                if let Some(session_id) = &attribution.session_id {
                    if let Some(map) = payload.as_object_mut() {
                        map.insert("sessionId".into(), serde_json::json!(session_id));
                    }
                }
                if let Ok(mut tracker_state) = attribution.tracker.lock() {
                    tracker_state.on_phase(message);
                }
            }
            log_hub.broadcast("log", &payload);
            crate::utils::log_file::append_log_event(&log_root, level, "studio", message);
        })),
        ..config
    }
}

/// write-next agents 装配的拥有型持有者（202 号）：取代 `Box::leak`
/// 'static 泄漏装配（旧形态每章泄漏 9 个端口对象 + 9 份 AgentRouter 深拷贝）。
/// router 共享单一 [`Arc`]；settle 端口的 WriterCtx 依赖以 owned 字段持有，
/// [`Self::settler`] 借用它们构造端口（结构体不能自引用——依赖与端口分置）。
pub struct WriteNextAgentPorts {
    router: std::sync::Arc<AgentRouter>,
    writer: RoutedAgent,
    planner: RoutedAgent,
    composer: RoutedAgent,
    reviser: RoutedAgent,
    auditor: RoutedAgent,
    analyzer: RoutedAgent,
    state_validator: RoutedAgent,
    settle_project_root: std::path::PathBuf,
    settle_builtin_genres_dir: std::path::PathBuf,
    settle_prompt_store: FsStateStore,
    settle_state_store: FsStateStore,
}

impl WriteNextAgentPorts {
    pub async fn build(runtime: &BooksRuntime) -> Self {
        let effective = runtime.effective_router().await;
        let routed = |agent: &'static str| RoutedAgent {
            router: effective.clone(),
            agent,
        };
        Self {
            writer: routed("writer"),
            planner: routed("planner"),
            composer: routed("composer"),
            reviser: routed("reviser"),
            auditor: routed("auditor"),
            analyzer: routed("chapter-analyzer"),
            state_validator: routed("state-validator"),
            router: effective,
            settle_project_root: runtime.state.project_root().to_path_buf(),
            settle_builtin_genres_dir: runtime.builtin_genres_dir.clone(),
            settle_prompt_store: FsStateStore,
            settle_state_store: FsStateStore,
        }
    }

    /// settle 端口（chapter_number 由管线按章重绑；借用 self 的依赖字段——
    /// 须与 [`Self::agents`] 同一调用帧使用）。
    pub fn settler(&self, chapter_number: u32) -> crate::llm::agent_router::RoutedSettler<'_> {
        crate::llm::agent_router::RoutedSettler {
            router: self.router.clone(),
            ctx: crate::agents::writer::WriterCtx {
                project_root: &self.settle_project_root,
                builtin_genres_dir: &self.settle_builtin_genres_dir,
                prompt_store: &self.settle_prompt_store,
                state_store: &self.settle_state_store,
            },
            chapter_number,
        }
    }

    /// agents 聚合视图（settler 为同帧临时值）。
    pub fn agents<'a>(
        &'a self,
        settler: &'a crate::llm::agent_router::RoutedSettler<'a>,
    ) -> WriteNextAgents<'a> {
        WriteNextAgents {
            writer: &self.writer,
            planner: &self.planner,
            composer: &self.composer,
            reviser: &self.reviser,
            auditor: &self.auditor,
            full_auditor: None,
            analyzer: &self.analyzer,
            state_validator: &self.state_validator,
            settler,
        }
    }
}

/// write-next 环境依赖的拥有型持有者（202 号，同 [`WriteNextAgentPorts`]
/// 取代泄漏装配）。189 号的节拍提取端口以 owned 字段持有（开关默认关，
/// 关闭时端口不会被调用）。
pub struct WriteNextPorts {
    project_root: std::path::PathBuf,
    builtin_genres_dir: std::path::PathBuf,
    store: FsStateStore,
    timeline_beats: crate::agents::timeline_settler::RouterTimelineBeatsChat,
    /// 441 号：write-next compose 上下文预算（TS contextBudgetFromClient
    /// 镜像——生效模型卡窗口 + 输出预留；窗口恒 >0，故恒 Some）。
    context_budget: Option<crate::agents::composer::ContextBudget>,
}

impl WriteNextPorts {
    pub async fn build(runtime: &BooksRuntime) -> Self {
        let router = runtime.effective_router().await;
        let context_budget =
            (router.default_context_window() > 0).then(|| crate::agents::composer::ContextBudget {
                context_window_tokens: router.default_context_window(),
                reserved_output_tokens: router.default_max_tokens() as u64,
            });
        Self {
            project_root: runtime.state.project_root().to_path_buf(),
            builtin_genres_dir: runtime.builtin_genres_dir.clone(),
            store: FsStateStore,
            timeline_beats: crate::agents::timeline_settler::RouterTimelineBeatsChat { router },
            context_budget,
        }
    }

    pub fn ctx(&self) -> WriteNextCtx<'_> {
        WriteNextCtx {
            project_root: &self.project_root,
            builtin_genres_dir: &self.builtin_genres_dir,
            prompt_store: &self.store,
            state_store: &self.store,
            context_budget: self.context_budget,
            notify: None,
            timeline_beats: Some(&self.timeline_beats),
        }
    }
}

/// write-next 全套装配（202 号）：owned 持有者 + 同帧借用展开。调用点：
/// `crate::write_next_assembly!(runtime, agents, ctx);`——宏展开引入的
/// 持有者变量活到当前函数块结束，`agents`/`ctx` 借用它们，随帧整体 drop
/// （零泄漏；旧 `build_write_next_ctx`/`build_write_next_agents` 泄漏装配
/// 已删除）。
#[macro_export]
macro_rules! write_next_assembly {
    ($runtime:expr, $agents:ident, $ctx:ident) => {
        let agent_ports = $crate::server::books_routes::WriteNextAgentPorts::build($runtime).await;
        let ports = $crate::server::books_routes::WriteNextPorts::build($runtime).await;
        let settler = agent_ports.settler(0);
        let mut $agents = agent_ports.agents(&settler);
        // 987 号：全周期审计器统一装配（Auto 审核面消费 645 JSON 契约）。
        // `WriteNextAgentPorts::agents()` 缺省 full_auditor=None（01f2e259 起），
        // 审核环回退 RoutedAgent 文本协议审稿（PASS/FAIL 行协议，agent_router
        // RoutedAgent::audit_chapter）——与审计路由/resync（815 号 FullCycleAuditor）
        // 及 bin 装配层（123 号「full_auditor 挂有效 router 不降级」）同实体
        // 多端口错配：815 号教训「CycleAuditor 两实现 错配即假阴性」，walkthrough
        // 活体实锤 UI 写作链 JSON 契约响应下恒 50 分假阴性（audit-failed）。
        // book_dir/chapter_number/genre 为占位——write_next_chapter 内
        // for_chapter 按章重绑（与 bin 手写展开同构）。
        $agents.full_auditor =
            Some($crate::llm::agent_router::FullCycleAuditor {
                router: $runtime.effective_router().await,
                project_root: $runtime.state.project_root().to_path_buf(),
                builtin_genres_dir: $runtime.builtin_genres_dir.clone(),
                book_dir: $runtime.state.project_root().join("books"),
                chapter_number: 0,
                genre: String::new(),
            });
        let $ctx = ports.ctx();
        let _ = (&agent_ports, &ports, &settler);
    };
}

/// 低频端点 ctx 的 owned 装配持有者（203 号）：路径 owned 持有、store 走
/// 全局静态（ZST），`writer_ctx()`/`reviser_ctx()` 借用视图随帧 drop——
/// 取代 plan/revise/resync/repair 等端点的 `Box::leak` 'static 装配。
pub struct AgentCtxPorts {
    project_root: std::path::PathBuf,
    builtin_genres_dir: std::path::PathBuf,
}

impl AgentCtxPorts {
    pub fn new(runtime: &BooksRuntime) -> Self {
        Self {
            project_root: runtime.state.project_root().to_path_buf(),
            builtin_genres_dir: runtime.builtin_genres_dir.clone(),
        }
    }

    pub fn writer_ctx(&self) -> crate::agents::writer::WriterCtx<'_> {
        crate::agents::writer::WriterCtx {
            project_root: &self.project_root,
            builtin_genres_dir: &self.builtin_genres_dir,
            prompt_store: &crate::state::store::FS_STATE_STORE,
            state_store: &crate::state::store::FS_STATE_STORE,
        }
    }

    pub fn reviser_ctx(&self) -> crate::agents::reviser::ReviserCtx<'_> {
        crate::agents::reviser::ReviserCtx {
            project_root: &self.project_root,
            builtin_genres_dir: &self.builtin_genres_dir,
            prompt_store: &crate::state::store::FS_STATE_STORE,
        }
    }

    /// 章节分析 ctx（204 号：book_create 回放链复用本持有者的路径字段）。
    pub fn analyzer_ctx(&self) -> crate::agents::chapter_analyzer::ChapterAnalyzerCtx<'_> {
        crate::agents::chapter_analyzer::ChapterAnalyzerCtx {
            project_root: &self.project_root,
            builtin_genres_dir: &self.builtin_genres_dir,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::llm::agent_router::LlmEndpointConfig;
    use tower::util::ServiceExt;

    fn runtime_for(root: &std::path::Path) -> BooksRuntime {
        BooksRuntime {
            hub: Arc::new(BroadcastHub::new()),
            state: Arc::new(StateManager::new(root)),
            router: Arc::new(AgentRouter::new(
                LlmEndpointConfig {
                    context_window_tokens: 128_000,
                    base_url: "http://127.0.0.1:9".into(),
                    api_key: "k".into(),
                    model: "m".into(),
                    max_tokens: 1024,
                    extra_headers: Default::default(),
                },
                Default::default(),
            )),
            builtin_genres_dir: root.to_path_buf(),
            revision_gate: RevisionGate::default(),
        }
    }

    /// 189 号：生产装配必须挂上节拍提取端口（开关打开即生效；管线内仍有
    /// 书籍级开关把关，端口缺失 = 静默不沉淀）。
    #[tokio::test]
    async fn write_next_ctx_installs_timeline_beats_port() {
        let dir = tempfile::tempdir().unwrap();
        let runtime = runtime_for(dir.path());
        let ports = WriteNextPorts::build(&runtime).await;
        let ctx = ports.ctx();
        assert!(ctx.timeline_beats.is_some());
    }

    /// 441 号：write-next compose 预算接线——ctx 携带生效窗口与输出预留
    /// （TS contextBudgetFromClient 镜像；移植遗漏前恒 None = 压缩死分支）。
    #[tokio::test]
    async fn write_next_ctx_carries_context_budget() {
        let dir = tempfile::tempdir().unwrap();
        let runtime = runtime_for(dir.path());
        let ports = WriteNextPorts::build(&runtime).await;
        let ctx = ports.ctx();
        let budget = ctx.context_budget.expect("budget must be wired (441)");
        assert_eq!(budget.context_window_tokens, 128_000);
        assert_eq!(budget.reserved_output_tokens, 1024);
    }

    /// 987 号：write_next_assembly! 统一装配全周期审计器——full_auditor 必为
    /// Some（缺省 None 时审核环回退 RoutedAgent 文本协议审稿：PASS/FAIL 行
    /// 协议在 645 JSON 契约响应下恒 passed=false+分值回落 50 = 假阴性
    /// audit-failed，与审计路由/resync/bin 装配层同实体多端口错配——815 号
    /// 「CycleAuditor 两实现 错配即假阴性」教训）。占位形态与 bin 手写展开
    /// 同构：for_chapter 在 write_next_chapter 内按章重绑。
    #[tokio::test]
    async fn write_next_assembly_fills_full_auditor() {
        let dir = tempfile::tempdir().unwrap();
        let runtime = runtime_for(dir.path());
        crate::write_next_assembly!(&runtime, agents, ctx);
        let full = agents
            .full_auditor
            .expect("full_auditor must be wired by assembly (987)");
        assert_eq!(full.chapter_number, 0, "占位章号（for_chapter 按章重绑）");
        let _ = &ctx;
    }

    fn fixture(root: &std::path::Path) {
        let book = root.join("books").join("b1");
        std::fs::create_dir_all(book.join("chapters")).unwrap();
        std::fs::write(
            book.join("book.json"),
            r#"{"id":"b1","title":"t","platform":"other","genre":"other","status":"active","targetChapters":10,"chapterWordCount":3000,"language":"zh","createdAt":"","updatedAt":""}"#,
        )
        .unwrap();
        std::fs::write(
            book.join("chapters").join("0001_风起.md"),
            "# 第1章 风起\n\n林动睁开双眼，灵气顺着经脉游走。",
        )
        .unwrap();
    }

    fn app(runtime: BooksRuntime) -> axum::Router {
        axum::Router::new()
            .route("/api/v1/books/{id}/plan", axum::routing::post(plan))
            .route("/api/v1/books/{id}/settle", axum::routing::post(settle))
            .route("/api/v1/books/{id}/draft", axum::routing::post(draft))
            .route(
                "/api/v1/books/{id}/revise/{chapter}",
                axum::routing::post(revise),
            )
            .route(
                "/api/v1/books/{id}/repair-state/{chapter}",
                axum::routing::post(repair_state),
            )
            .route(
                "/api/v1/books/{id}/analytics",
                axum::routing::get(analytics),
            )
            .route("/api/v1/books/{id}/eval", axum::routing::get(eval))
            .route("/api/v1/books/{id}/export", axum::routing::get(export))
            .route("/api/v1/books/{id}/check", axum::routing::post(check))
            .with_state(runtime)
    }

    fn post(uri: &str, body: &str) -> axum::http::Request<axum::body::Body> {
        axum::http::Request::builder()
            .method("POST")
            .uri(uri)
            .header("content-type", "application/json")
            .body(axum::body::Body::from(body.to_string()))
            .unwrap()
    }

    #[tokio::test]
    async fn plan_unreachable_llm_returns_500() {
        let dir = tempfile::tempdir().unwrap();
        fixture(dir.path());
        let runtime = runtime_for(dir.path());
        let response = app(runtime)
            .oneshot(post("/api/v1/books/b1/plan", "{}"))
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::INTERNAL_SERVER_ERROR);
        let body = axum::body::to_bytes(response.into_body(), 4096)
            .await
            .unwrap();
        let parsed: serde_json::Value = serde_json::from_slice(&body).unwrap();
        assert!(parsed["error"].as_str().unwrap().contains("chat"));
    }

    #[tokio::test]
    async fn settle_rejects_path_traversal_book_id() {
        let dir = tempfile::tempdir().unwrap();
        fixture(dir.path());
        let runtime = runtime_for(dir.path());
        // 1444 号：books 面对称缺口必红锁——`..%2F` 穿越 id 恰红 400
        // INVALID_BOOK_ID（genre 632 先例同族；TS 腿 server.ts:408 同码）。
        let response = app(runtime)
            .oneshot(post("/api/v1/books/..%2F..%2Fescape/plan", "{}"))
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::BAD_REQUEST);
        let body = axum::body::to_bytes(response.into_body(), 4096)
            .await
            .unwrap();
        let payload: serde_json::Value = serde_json::from_slice(&body).unwrap();
        assert_eq!(payload["error"]["code"], "INVALID_BOOK_ID");
    }

    // ── POST /api/v1/books/:id/check（R64 批二/1703 号）──────────────

    async fn check_body(response: axum::response::Response) -> serde_json::Value {
        let body = axum::body::to_bytes(response.into_body(), 65536)
            .await
            .unwrap();
        serde_json::from_slice(&body).unwrap()
    }

    /// 命中面+ok 语义：政治词 block→critical ⇒ ok=false；matches 全量明细
    /// 带 severity 字面 block；issue 形态含恒 null repairScope（镜像 serde）。
    #[tokio::test]
    async fn check_reports_sensitive_hits_and_ok_semantics() {
        let dir = tempfile::tempdir().unwrap();
        fixture(dir.path());
        let runtime = runtime_for(dir.path());
        let response = app(runtime)
            .oneshot(post(
                "/api/v1/books/b1/check",
                r#"{"content":"他私下议论文革的旧事。"}"#,
            ))
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::OK);
        let payload = check_body(response).await;
        assert_eq!(payload["ok"], false);
        assert_eq!(payload["issues"][0]["severity"], "critical");
        assert_eq!(payload["issues"][0]["category"], "敏感词");
        assert_eq!(payload["issues"][0]["repairScope"], serde_json::Value::Null);
        assert_eq!(payload["matches"][0]["word"], "文革");
        assert_eq!(payload["matches"][0]["count"], 1);
        assert_eq!(payload["matches"][0]["severity"], "block");
    }

    /// warn 级命中（色情表）不置 ok=false。
    #[tokio::test]
    async fn check_warn_only_hits_keep_ok_true() {
        let dir = tempfile::tempdir().unwrap();
        fixture(dir.path());
        let runtime = runtime_for(dir.path());
        let response = app(runtime)
            .oneshot(post(
                "/api/v1/books/b1/check",
                r#"{"content":"墙上题着淫荡的诗句。"}"#,
            ))
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::OK);
        let payload = check_body(response).await;
        assert_eq!(payload["ok"], true);
        assert_eq!(payload["issues"][0]["severity"], "warning");
        assert_eq!(payload["matches"][0]["severity"], "warn");
    }

    /// 缺 content → 400；请求体整体缺失同样 400（TS 腿 catch({}) 同语义）；
    /// 无书+缺 content 也 400（校验先于存在性，workspace brief 1668 同序）。
    #[tokio::test]
    async fn check_requires_content() {
        let dir = tempfile::tempdir().unwrap();
        fixture(dir.path());
        for body in ["{}", "", r#"{"language":"zh"}"#] {
            let runtime = runtime_for(dir.path());
            let response = app(runtime)
                .oneshot(post("/api/v1/books/b1/check", body))
                .await
                .unwrap();
            assert_eq!(response.status(), StatusCode::BAD_REQUEST);
            let payload = check_body(response).await;
            assert_eq!(payload["error"], "content is required");
        }
        {
            let runtime = runtime_for(dir.path());
            let response = app(runtime)
                .oneshot(post("/api/v1/books/ghost/check", "{}"))
                .await
                .unwrap();
            assert_eq!(response.status(), StatusCode::BAD_REQUEST);
            let payload = check_body(response).await;
            assert_eq!(payload["error"], "content is required");
        }
    }

    /// 穿越 id → 400 INVALID_BOOK_ID（books 面统一守卫）。
    #[tokio::test]
    async fn check_rejects_path_traversal_book_id() {
        let dir = tempfile::tempdir().unwrap();
        fixture(dir.path());
        let runtime = runtime_for(dir.path());
        let response = app(runtime)
            .oneshot(post(
                "/api/v1/books/..%2F..%2Fescape/check",
                r#"{"content":"文革"}"#,
            ))
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::BAD_REQUEST);
        let payload = check_body(response).await;
        assert_eq!(payload["error"]["code"], "INVALID_BOOK_ID");
    }

    /// 不存在的书 → 404 `Book "<id>" not found`（analytics 同码）。
    #[tokio::test]
    async fn check_missing_book_returns_404() {
        let dir = tempfile::tempdir().unwrap();
        fixture(dir.path());
        let runtime = runtime_for(dir.path());
        let response = app(runtime)
            .oneshot(post("/api/v1/books/ghost/check", r#"{"content":"正文"}"#))
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::NOT_FOUND);
        let payload = check_body(response).await;
        assert_eq!(payload["error"], "Book \"ghost\" not found");
    }

    /// book_rules.json 的 sensitiveWords（1700 号数据节）端点咬合：命中 →
    /// 自定义词 issue（warning）+found 明细；无规则文件 → 不命中 ok=true。
    #[tokio::test]
    async fn check_uses_custom_words_from_book_rules() {
        let dir = tempfile::tempdir().unwrap();
        fixture(dir.path());
        let book = dir.path().join("books").join("b1");
        std::fs::create_dir_all(book.join("story")).unwrap();
        std::fs::write(
            book.join("story").join("book_rules.json"),
            r#"{"sensitiveWords":["灵气紊乱"]}"#,
        )
        .unwrap();
        let content = r#"{"content":"他的灵气紊乱了，随后离开。"}"#;
        {
            let runtime = runtime_for(dir.path());
            let response = app(runtime)
                .oneshot(post("/api/v1/books/b1/check", content))
                .await
                .unwrap();
            assert_eq!(response.status(), StatusCode::OK);
            let payload = check_body(response).await;
            assert_eq!(
                payload["issues"][0]["description"],
                "检测到自定义敏感词：\"灵气紊乱\"×1"
            );
            assert_eq!(payload["issues"][0]["severity"], "warning");
            assert_eq!(payload["matches"][0]["word"], "灵气紊乱");
        }
        {
            // 摘规则文件 → 内置词表不含该词 ⇒ 不命中（1700 号 wired 测试同向量）。
            std::fs::remove_file(book.join("story").join("book_rules.json")).unwrap();
            let runtime = runtime_for(dir.path());
            let response = app(runtime)
                .oneshot(post("/api/v1/books/b1/check", content))
                .await
                .unwrap();
            let payload = check_body(response).await;
            assert_eq!(payload["ok"], true);
            assert_eq!(payload["issues"], serde_json::json!([]));
            assert_eq!(payload["matches"], serde_json::json!([]));
        }
    }

    /// R89/1752 号：includeChineseChecks 缺省关闭不附 chineseHits；显式 true 时返回
    /// 成语误写+专名同音/形近命中（支持自动读 story/entity_roster.md 或显式 entityNames），
    /// 命中恒 warning 且不置 ok=false。
    #[tokio::test]
    async fn check_chinese_text_optional_and_roster_fallback() {
        let dir = tempfile::tempdir().unwrap();
        fixture(dir.path());
        let book = dir.path().join("books").join("b1");
        std::fs::create_dir_all(book.join("story")).unwrap();
        std::fs::write(
            book.join("story").join("entity_roster.md"),
            "## entity-1\n- name: 林动\n- kind: person\n- registeredAt: 1700000000\n",
        )
        .unwrap();

        // 缺省关闭：不返回 chineseHits 键（旧契约零变化）。
        {
            let runtime = runtime_for(dir.path());
            let response = app(runtime)
                .oneshot(post(
                    "/api/v1/books/b1/check",
                    r#"{"content":"灵动做事一意一意，林云在旁沉默。"}"#,
                ))
                .await
                .unwrap();
            assert_eq!(response.status(), StatusCode::OK);
            let payload = check_body(response).await;
            assert!(payload.get("chineseHits").is_none());
        }

        // 开启且省略 entityNames：自动读 story/entity_roster.md，恒 warning 不置 ok=false。
        {
            let runtime = runtime_for(dir.path());
            let response = app(runtime)
                .oneshot(post(
                    "/api/v1/books/b1/check",
                    r#"{"content":"灵动做事一意一意，林云在旁沉默。","includeChineseChecks":true}"#,
                ))
                .await
                .unwrap();
            assert_eq!(response.status(), StatusCode::OK);
            let payload = check_body(response).await;
            assert_eq!(payload["ok"], true);
            assert_eq!(
                payload["chineseHits"],
                serde_json::json!([
                    {
                        "kind": "idiom",
                        "fragment": "一意一意",
                        "expected": "一心一意",
                        "start": 4,
                        "end": 8,
                        "severity": "warning"
                    },
                    {
                        "kind": "entity_homophone",
                        "fragment": "灵动",
                        "expected": "林动",
                        "start": 0,
                        "end": 2,
                        "severity": "warning"
                    },
                    {
                        "kind": "entity_shape",
                        "fragment": "林云",
                        "expected": "林动",
                        "start": 9,
                        "end": 11,
                        "severity": "warning"
                    }
                ])
            );
        }

        // 开启且显式传 entityNames：以请求列表为准。
        {
            let runtime = runtime_for(dir.path());
            let response = app(runtime)
                .oneshot(post(
                    "/api/v1/books/b1/check",
                    r#"{"content":"灵动在山门前止步，清风拂面。","includeChineseChecks":true,"entityNames":["青峰"]}"#,
                ))
                .await
                .unwrap();
            assert_eq!(response.status(), StatusCode::OK);
            let payload = check_body(response).await;
            assert_eq!(payload["ok"], true);
            assert_eq!(
                payload["chineseHits"],
                serde_json::json!([
                    {
                        "kind": "entity_homophone",
                        "fragment": "清风",
                        "expected": "青峰",
                        "start": 9,
                        "end": 11,
                        "severity": "warning"
                    }
                ])
            );
        }
    }

    /// 语言判定三态：请求 "en" 覆盖 > book.json "en" > 缺省 zh。
    #[tokio::test]
    async fn check_language_request_override_then_book_json() {
        let dir = tempfile::tempdir().unwrap();
        fixture(dir.path());
        let book = dir.path().join("books").join("b1");
        // (a) 请求 "en" 覆盖 book.json zh → 英文文案。
        {
            let runtime = runtime_for(dir.path());
            let response = app(runtime)
                .oneshot(post(
                    "/api/v1/books/b1/check",
                    r#"{"content":"他提到了文革。","language":"en"}"#,
                ))
                .await
                .unwrap();
            let payload = check_body(response).await;
            assert_eq!(payload["issues"][0]["category"], "Sensitive terms");
            assert!(payload["issues"][0]["description"]
                .as_str()
                .unwrap()
                .starts_with("Detected political sensitive terms"));
        }
        // (b) book.json language "en"、请求不带 language → 英文文案。
        {
            std::fs::write(
                book.join("book.json"),
                r#"{"id":"b1","title":"t","platform":"other","genre":"other","status":"active","targetChapters":10,"chapterWordCount":3000,"language":"en","createdAt":"","updatedAt":""}"#,
            )
            .unwrap();
            let runtime = runtime_for(dir.path());
            let response = app(runtime)
                .oneshot(post(
                    "/api/v1/books/b1/check",
                    r#"{"content":"他提到了文革。"}"#,
                ))
                .await
                .unwrap();
            let payload = check_body(response).await;
            assert_eq!(payload["issues"][0]["category"], "Sensitive terms");
        }
        // (c) 请求 "zh" 覆盖 book.json en → 中文文案（请求覆盖优先生效）。
        {
            let runtime = runtime_for(dir.path());
            let response = app(runtime)
                .oneshot(post(
                    "/api/v1/books/b1/check",
                    r#"{"content":"他提到了文革。","language":"zh"}"#,
                ))
                .await
                .unwrap();
            let payload = check_body(response).await;
            assert_eq!(payload["issues"][0]["category"], "敏感词");
        }
    }

    #[tokio::test]
    async fn draft_returns_drafting_immediately_and_errors_via_sse() {
        let dir = tempfile::tempdir().unwrap();
        fixture(dir.path());
        let runtime = runtime_for(dir.path());
        let hub = runtime.hub.clone();
        let mut subscriber = hub.subscribe();
        let response = app(runtime)
            .oneshot(post("/api/v1/books/b1/draft", "{}"))
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::OK);
        let body = axum::body::to_bytes(response.into_body(), 4096)
            .await
            .unwrap()
            .to_vec();
        #[derive(Deserialize)]
        struct TestDto {
            status: String,
            #[serde(rename = "bookId")]
            book_id: String,
        }
        let parsed: TestDto = serde_json::from_slice(&body).unwrap();
        assert_eq!(parsed.status, "drafting");
        assert_eq!(parsed.book_id, "b1");

        assert_eq!(subscriber.recv().await.unwrap().event, "draft:start");
        let second = tokio::time::timeout(std::time::Duration::from_secs(10), subscriber.recv())
            .await
            .expect("draft:error 应到达")
            .unwrap();
        assert_eq!(second.event, "draft:error");
    }

    #[tokio::test]
    async fn settle_missing_book_returns_500() {
        let dir = tempfile::tempdir().unwrap();
        let runtime = runtime_for(dir.path());
        let response = app(runtime)
            .oneshot(post(
                "/api/v1/books/missing/settle",
                r#"{"chapter":1,"title":"t","content":"c"}"#,
            ))
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::INTERNAL_SERVER_ERROR);
    }

    #[tokio::test]
    async fn revise_missing_chapter_returns_404_with_node_message() {
        let dir = tempfile::tempdir().unwrap();
        fixture(dir.path());
        let runtime = runtime_for(dir.path());
        let response = app(runtime)
            .oneshot(post("/api/v1/books/b1/revise/9", "{}"))
            .await
            .unwrap();
        // Node 契约：缺章 404 {"error": "Chapter not found"}。
        assert_eq!(response.status(), StatusCode::NOT_FOUND);
        let body = axum::body::to_bytes(response.into_body(), 4096)
            .await
            .unwrap();
        let parsed: serde_json::Value = serde_json::from_slice(&body).unwrap();
        assert_eq!(parsed["error"], "Chapter not found");
    }

    #[tokio::test]
    async fn analytics_missing_book_returns_empty_stats_not_404() {
        // TS 怪癖：loadChapterIndex 缺书返回 [] → 200 空统计（404 分支不可达）。
        let dir = tempfile::tempdir().unwrap();
        let runtime = runtime_for(dir.path());
        let response = app(runtime)
            .oneshot(
                axum::http::Request::builder()
                    .uri("/api/v1/books/ghost/analytics")
                    .body(axum::body::Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::OK);
        let body = axum::body::to_bytes(response.into_body(), 8192)
            .await
            .unwrap();
        let parsed: serde_json::Value = serde_json::from_slice(&body).unwrap();
        assert_eq!(parsed["totalChapters"], 0);
        assert_eq!(parsed["auditPassRate"], 100);
    }

    #[tokio::test]
    async fn export_without_chapters_returns_500_export_failed() {
        let dir = tempfile::tempdir().unwrap();
        let runtime = runtime_for(dir.path());
        let response = app(runtime)
            .oneshot(
                axum::http::Request::builder()
                    .uri("/api/v1/books/ghost/export?format=txt")
                    .body(axum::body::Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::INTERNAL_SERVER_ERROR);
        let body = axum::body::to_bytes(response.into_body(), 4096)
            .await
            .unwrap();
        let parsed: serde_json::Value = serde_json::from_slice(&body).unwrap();
        assert_eq!(parsed["error"], "Export failed");
    }

    /// 1681 号：源一致性拒绝——索引列 2 章、盘上缺第 2 章的书，GET /export 回
    /// 409 + CHAPTER_EXPORT_SOURCE_MISMATCH + details（TS server.ts 8856 行同形；
    /// 修前该请求 200 导出仅第 1 章的残本=静默数据丢失）。
    #[tokio::test]
    async fn export_source_mismatch_returns_409_with_code_and_details() {
        let dir = tempfile::tempdir().unwrap();
        fixture(dir.path());
        let runtime = runtime_for(dir.path());
        let now = "2026-01-01T00:00:00.000Z";
        let meta = |number: u32| crate::models::chapter::ChapterMeta {
            number,
            title: format!("第{number}章"),
            status: serde_json::from_value::<crate::models::chapter::ChapterStatus>(
                serde_json::json!("approved"),
            )
            .unwrap(),
            word_count: 10,
            created_at: now.into(),
            updated_at: now.into(),
            audit_issues: Vec::new(),
            volume_id: None,
            length_warnings: Vec::new(),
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
        runtime
            .state
            .save_chapter_index("b1", &[meta(1), meta(2)])
            .await
            .unwrap();
        let response = app(runtime)
            .oneshot(
                axum::http::Request::builder()
                    .uri("/api/v1/books/b1/export?format=txt")
                    .body(axum::body::Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::CONFLICT);
        let body = axum::body::to_bytes(response.into_body(), 8192)
            .await
            .unwrap();
        let parsed: serde_json::Value = serde_json::from_slice(&body).unwrap();
        assert_eq!(parsed["code"], "CHAPTER_EXPORT_SOURCE_MISMATCH");
        assert!(
            parsed["error"]
                .as_str()
                .unwrap()
                .starts_with("Chapter index and source files differ:"),
            "error={}",
            parsed["error"]
        );
        assert_eq!(
            parsed["details"]["missingChapterNumbers"],
            serde_json::json!([2])
        );
    }

    #[tokio::test]
    async fn export_cjk_book_emits_rfc5987_content_disposition() {
        // 684 号：非 ASCII 书名裸拼头值时 from_str 会放行 obs-text（raw UTF-8
        // 字节），但值非可见 ASCII（to_str 失败，严格客户端拒收/下载名乱码）——
        // RFC 5987 合成后值域恒 ASCII。期望值与 TS attachmentDisposition 同
        // 向量（"雾港手记" 连续非 ASCII 段折叠为单 `_` 兜底名；filename* 为
        // encodeURIComponent 逐字节镜像）。
        let dir = tempfile::tempdir().unwrap();
        let book = dir.path().join("books").join("雾港手记");
        std::fs::create_dir_all(book.join("chapters")).unwrap();
        std::fs::write(
            book.join("book.json"),
            r#"{"id":"雾港手记","title":"雾港手记","platform":"other","genre":"other","status":"active","targetChapters":10,"chapterWordCount":3000,"language":"zh","createdAt":"","updatedAt":""}"#,
        )
        .unwrap();
        std::fs::write(
            book.join("chapters").join("0001_风起.md"),
            "# 第1章 风起\n\n林动睁开双眼。",
        )
        .unwrap();
        let runtime = runtime_for(dir.path());
        let response = app(runtime)
            .oneshot(
                axum::http::Request::builder()
                    .uri("/api/v1/books/%E9%9B%BE%E6%B8%AF%E6%89%8B%E8%AE%B0/export?format=txt")
                    .body(axum::body::Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::OK);
        let disposition = response
            .headers()
            .get(axum::http::header::CONTENT_DISPOSITION)
            .expect("Content-Disposition 必须在场（中文书名不得静默丢头）")
            .to_str()
            .expect("头值必须恒 ASCII")
            .to_string();
        assert_eq!(
            disposition,
            "attachment; filename=\"_.txt\"; filename*=UTF-8''%E9%9B%BE%E6%B8%AF%E6%89%8B%E8%AE%B0.txt"
        );
    }

    #[tokio::test]
    async fn revise_invalid_chapter_returns_400() {
        let dir = tempfile::tempdir().unwrap();
        let runtime = runtime_for(dir.path());
        let response = app(runtime)
            .oneshot(post("/api/v1/books/b1/revise/abc", "{}"))
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::BAD_REQUEST);
    }

    #[tokio::test]
    async fn repair_state_requires_degraded_chapter() {
        let dir = tempfile::tempdir().unwrap();
        fixture(dir.path());
        let runtime = runtime_for(dir.path());
        let response = app(runtime)
            .oneshot(post("/api/v1/books/b1/repair-state/1", "{}"))
            .await
            .unwrap();
        // 索引无该章（fixture 不建索引）→ not found 类 500。
        assert_eq!(response.status(), StatusCode::INTERNAL_SERVER_ERROR);
    }
}
