//! HTTP 服务（strangler 切换面）。
//!
//! 用 axum 挂载已移植的 engine-rs 函数为 `/api/v1/*` 端点，与 Node sidecar 同契约，
//! 前端无感切换。当前提供 utility 端点（由已移植 utils 驱动）；业务端点随 state/llm
//! 层就绪逐个接入。
//!
//! 设计：
//! - 所有 handler 接收 `axum::Json`，返回 `Result<Json<T>, StatusCode>`（错误统一 400/500）
//! - 路由集中导出 [`router`]，供 Tauri 命令或独立 bin 复用
//! - 测试用 `tower::ServiceExt::oneshot` 不绑端口

pub mod agent_production;
pub mod agent_route;
pub mod audit_route;
pub mod backup_routes;
pub mod book_backup_routes;
pub mod book_create_routes;
pub mod books_routes;
pub mod books_state_routes;
pub mod diagnostics_routes;
pub mod fanfic_routes;
pub mod genre_routes;
pub mod interactive_film_routes;
pub mod llm_config_guard;
pub mod loopback_guard;
pub mod ops_routes;
pub mod parent_watchdog;
pub mod play_routes;
pub mod project_config_routes;
pub mod project_files_routes;
pub mod search_routes;
pub mod segment_guard;
pub mod series_backfill_routes;
pub mod service_routes;
pub mod session_routes;
pub mod short_capability_route;
pub mod skill_routes;
pub mod sse;
pub mod static_routes;
pub mod style_routes;
pub mod task_progress;
pub mod task_store;
pub mod translation_routes;
pub mod trash_routes;
pub mod upload_common;
pub mod work_routes;
pub mod write_next_route;

pub use write_next_route::{WriteNextRunner, WriteNextRuntime};

use crate::models::length_governance::LengthCountingMode;
use crate::server::llm_config_guard::guarded_post;
use crate::utils::{
    context_filter::{cap_context_block, ContextCapOptions},
    derive_book_id_from_title,
    length_metrics::count_chapter_length,
};
use axum::{
    extract::State,
    http::StatusCode,
    response::IntoResponse,
    routing::{delete, get, patch, post, put},
    Json, Router,
};
use serde::{Deserialize, Serialize};

/// 共享应用状态（暂仅版本；后续接 ProjectManager / LLM client 句柄）。
#[derive(Clone, Default)]
pub struct AppState {
    pub version: String,
}

// ── 大载荷读取上限（273 号）─────────────────────────────────────
//
// axum 默认 2MB 请求体上限只约束 `Bytes`/`String`/`Json` 等**提取器**
//（axum-core：提取器走 limited body）；手工 `to_bytes(req.into_body(), n)`
// 不受限。TS 端（Hono）对 body 无统一上限、由各端点业务上限兜底——
// 此处读取上限 = TS 业务上限按 base64 膨胀（×4/3）取整；TS 无上限者给
// 64MB 安全上界（loopback 守卫已限定本机）。
/// 整本文本端点（导入/风格/同人 sourceText / agent 会话）——TS 无上限。
pub(crate) const BODY_CAP_LARGE_TEXT: usize = 64 * 1024 * 1024;
/// 翻译源上传——TS 解码上限 80MB，base64 膨胀后 ≥107MB。
pub(crate) const BODY_CAP_TRANSLATION_UPLOAD: usize = 128 * 1024 * 1024;
/// 正典上传——TS 解码上限 18MB，膨胀后 24MB。
pub(crate) const BODY_CAP_CANON_UPLOAD: usize = 32 * 1024 * 1024;
/// Skill 文件夹导入——TS 总限 8MB，膨胀后 ~10.7MB。
pub(crate) const BODY_CAP_SKILL_IMPORT: usize = 16 * 1024 * 1024;

/// 大载荷端点专用读取：`Bytes` 提取器会被 axum 默认 2MB 截断（413 纯文本），
/// 改走手工 `to_bytes` + 显式上限。超限返回 413，由调用方按各自错误形态包装。
pub(crate) async fn read_body_capped(
    req: axum::extract::Request,
    max: usize,
) -> Result<axum::body::Bytes, StatusCode> {
    axum::body::to_bytes(req.into_body(), max)
        .await
        .map_err(|_| StatusCode::PAYLOAD_TOO_LARGE)
}

// ── 请求/响应 DTO ───────────────────────────────────────────────

#[derive(Debug, Deserialize)]
pub struct DeriveBookIdRequest {
    pub title: String,
}
#[derive(Debug, Serialize)]
pub struct BookIdResponse {
    pub id: String,
}

#[derive(Debug, Deserialize)]
pub struct CountLengthRequest {
    pub content: String,
    pub mode: String, // "zh_chars" | "en_words"
}
#[derive(Debug, Serialize)]
pub struct CountLengthResponse {
    pub count: u32,
}

#[derive(Debug, Deserialize)]
pub struct CapContextRequest {
    pub content: String,
    pub label: String,
    #[serde(rename = "maxChars")]
    pub max_chars: usize,
    #[serde(rename = "headRatio", default)]
    pub head_ratio: Option<f64>,
}
#[derive(Debug, Serialize)]
pub struct CapContextResponse {
    pub content: String,
}

#[derive(Debug, Serialize)]
pub struct HealthResponse {
    pub ok: bool,
    pub version: String,
    /// 后端标识（170 号 W-C1）：诊断面交叉核验「声明后端 vs 实际应答」。
    /// 加法字段——Node sidecar 无 `/api/v1/health`（Rust 超集端点，62 号），
    /// 不存在契约破坏面。
    pub backend: String,
}

// ── Handlers ────────────────────────────────────────────────────

async fn health(State(state): State<AppState>) -> Json<HealthResponse> {
    Json(HealthResponse {
        ok: true,
        version: state.version,
        backend: "rust-engine".to_string(),
    })
}

/// 工具目录单条投影（debug 面）。
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DebugToolEntry {
    pub name: String,
    pub description: String,
    /// 参数 schema 的规范化 sha256（serde_json BTreeMap 键序即规范化序；
    /// 双端目录机械对照用——差分器 tool-catalog 维度数据源）。
    pub parameters_sha256: String,
    /// R39 全目录过三段管线标记（恒 true——分发单点 execute_routed/run_pipeline
    /// 内无旁路）。加法字段 Rust 超集（health backend 先例），TS 端点不投影，
    /// 差分器三键对照不受影响。
    pub pipeline: bool,
}

/// `GET /api/v1/debug/tools`（Rust 超集只读端点，health 62 号同位）：书会话有效
/// 工具目录投影（555 号）——全表按名称去重、保声明序首个（与 `find()` 分发
/// 语义同构：read/ls/grep 书层先查、遮蔽项目层同款），35 注册 → 32 唯一名。
/// 名称/描述/参数哈希；哈希面 = serde_json BTreeMap 键序规范化 sha256。
/// loopback CORS 已由全局守卫限定本机（与 health 同级）。
async fn debug_tools() -> Json<Vec<DebugToolEntry>> {
    use sha2::{Digest, Sha256};
    use std::collections::HashSet;
    let mut seen: HashSet<&'static str> = HashSet::new();
    Json(
        crate::interaction::registry::ToolRegistry::global()
            .all()
            .filter(|def| seen.insert(def.name()))
            .map(|def| {
                let parameters = def.parameters();
                let mut hasher = Sha256::new();
                hasher.update(serde_json::to_string(&parameters).unwrap_or_default());
                DebugToolEntry {
                    name: def.name().to_string(),
                    description: def.description(),
                    parameters_sha256: format!("{:x}", hasher.finalize()),
                    pipeline: true,
                }
            })
            .collect(),
    )
}

async fn derive_book_id(
    Json(req): Json<DeriveBookIdRequest>,
) -> Result<Json<BookIdResponse>, (StatusCode, String)> {
    if req.title.trim().is_empty() {
        return Err((StatusCode::BAD_REQUEST, "title 不能为空".into()));
    }
    Ok(Json(BookIdResponse {
        id: derive_book_id_from_title(&req.title),
    }))
}

async fn count_length(
    req: axum::extract::Request,
) -> Result<Json<CountLengthResponse>, (StatusCode, String)> {
    // 273 号：`Json` 提取器 2MB 上限会截断整稿统计；改手工读（TS c.req.json() 无上限）。
    let body = read_body_capped(req, BODY_CAP_LARGE_TEXT)
        .await
        .map_err(|s| (s, "request body too large".to_string()))?;
    let req: CountLengthRequest = serde_json::from_slice(&body)
        .map_err(|e| (StatusCode::BAD_REQUEST, format!("invalid JSON body: {e}")))?;
    let mode = match req.mode.as_str() {
        "zh_chars" => LengthCountingMode::ZhChars,
        "en_words" => LengthCountingMode::EnWords,
        other => {
            return Err((
                StatusCode::BAD_REQUEST,
                format!("未知 mode: {other}（期望 zh_chars/en_words）"),
            ))
        }
    };
    Ok(Json(CountLengthResponse {
        count: count_chapter_length(&req.content, mode),
    }))
}

async fn cap_context(
    req: axum::extract::Request,
) -> Result<Json<CapContextResponse>, (StatusCode, String)> {
    let body = read_body_capped(req, BODY_CAP_LARGE_TEXT)
        .await
        .map_err(|s| (s, "request body too large".to_string()))?;
    let req: CapContextRequest = serde_json::from_slice(&body)
        .map_err(|e| (StatusCode::BAD_REQUEST, format!("invalid JSON body: {e}")))?;
    let opts = ContextCapOptions {
        label: req.label.as_str(),
        max_chars: req.max_chars,
        head_ratio: req.head_ratio,
    };
    Ok(Json(CapContextResponse {
        content: cap_context_block(&req.content, opts),
    }))
}

/// 回环 Origin 反射 CORS 层（173 号 W-A4a 收紧；原 125 号为 Hono `cors()`
/// 默认参 `Allow-Origin: *` 等价层）。allow_origin 判定与回环守卫同规则
/// （共享 [`loopback_guard::origin_is_allowed`]）：回环主机 Origin（端口
/// 不限）或 `INKOS_ENGINE_ALLOWED_ORIGINS` 白名单命中 → ACAO **反射请求
/// Origin**；其余（远端、`null`、无 Origin）→ 不发 ACAO。守卫仍在更外层
/// 403 远端 Origin，本层保证守卫被 `INKOS_ENGINE_LOOPBACK_GUARD=0` 关闭
/// 时 `*` 放大面也不复活。方法族 GET/HEAD/PUT/POST/DELETE/PATCH；头镜像
/// 请求的 `Access-Control-Request-Headers`；无 credentials / 无 expose /
/// 无 max-age；preflight 短路 200（tower-http 对不允许的 preflight 也回
/// 200、仅缺 ACAO——浏览器以无 ACAO 拒绝，与 Hono 204 无 ACAO 同效）。
pub fn sidecar_cors_layer() -> tower_http::cors::CorsLayer {
    sidecar_cors_layer_with_extras(loopback_guard::env_extra_origins())
}

/// [`sidecar_cors_layer`] 的显式白名单形态（供测试/嵌入装配；bin 走 env 版）。
pub fn sidecar_cors_layer_with_extras(extra_origins: Vec<String>) -> tower_http::cors::CorsLayer {
    use axum::http::Method;
    tower_http::cors::CorsLayer::new()
        .allow_origin(tower_http::cors::AllowOrigin::predicate(
            move |origin, _| {
                loopback_guard::origin_is_allowed(origin.to_str().unwrap_or(""), &extra_origins)
            },
        ))
        .allow_methods([
            Method::GET,
            Method::HEAD,
            Method::PUT,
            Method::POST,
            Method::DELETE,
            Method::PATCH,
        ])
        .allow_headers(tower_http::cors::AllowHeaders::mirror_request())
}

/// 构造路由（供 Tauri 命令 / 独立 bin 复用）。已挂请求关联号（最外层）。
pub fn router(state: AppState) -> Router {
    with_request_id(base_routes(state))
}

/// 基础工具路由（**内部件，未挂关联号**）：utility 端点 + no-store。
/// 关联号层由各公开组合出口在全部路由注册完之后统一收尾——见
/// [`with_request_id`]。
fn base_routes(state: AppState) -> Router {
    Router::new()
        .route("/api/v1/health", get(health))
        .route("/api/v1/debug/tools", get(debug_tools))
        // R41/563 号：会话末轮 token 计量快照（内存观测面，无状态依赖）。
        .route("/api/v1/context-meter", get(agent_route::get_context_meter))
        .route("/api/v1/utils/derive-book-id", post(derive_book_id))
        .route("/api/v1/utils/count-length", post(count_length))
        .route("/api/v1/utils/cap-context", post(cap_context))
        .with_state(state)
        .layer(axum::middleware::from_fn(api_no_store))
}

// ── X-Request-Id 请求关联号（R94 批二/1732 号；挂载面勘误 1737 号）──
//
// 生成/透传 + 响应头回显 + 异常请求日志行（施工图 R94 §3.3「请求关联号」
// 面；TS 腿 server.ts 同语义镜像）。
//
// - **透传裁决**：请求头 `X-Request-Id` 为非空且 ≤128 字符可见 ASCII
//   （0x21..=0x7E）时原样透传，否则生成 uuid v4——控制字符/超长值回显进
//   日志是注入面（CRLF 进日志 = 日志伪造）。
// - **异常日志行**：非 2xx/3xx 一行 warn，统一字段 = 时间（tracing 自带）
//   /级别/部件（target）/请求关联号/method/path/status/duration_ms——
//   三份日志（壳 tracing / 引擎 diag / 渲染进程 JSONL）按关联号归并时间线
//   （docs/TROUBLESHOOTING「日志合并时间线（lnav）」节）。200 面不记访问
//   日志：轮询噪声 + SSE 长连接恒 200 会把 duration 误报成天级。
// - **分配面**：透传路径零分配（HeaderValue/Uri/Method 克隆均为引用计数或
//   标量复制；method/uri 暂存不做 `to_string`，只有失败面才格式化）；生成
//   路径恰一次分配（响应头值必须自持 36 字节 UUID 文本——栈上编码后一次
//   构造，不落中间 String）。
const REQUEST_ID_MAX_CHARS: usize = 128;

/// 关联号头名（编译期解析，免每请求解析字面量）。
static X_REQUEST_ID: axum::http::header::HeaderName =
    axum::http::header::HeaderName::from_static("x-request-id");

/// 挂请求关联号层。**必须在全部路由注册完之后调用**：axum `Router::layer`
/// 只覆盖调用时已存在的路由，之后追加的 `.route`/`.merge` 不带该中间件
/// （axum 0.7 `Router::layer` 文档原文）。1737 号活体实证：1732 把它挂在
/// base `router()` 上时，生产组合里 books 域/events/未路由 404/回环守卫 403
/// 全部无关联号、失败日志行也一条不写（旧测试只打 `/api/v1/health` 故恒绿）。
/// 现行规则：**每个公开组合出口在自身最外层收尾恰好一次**（`router`/
/// `router_with_runtime`/`router_full`/`router_books`/生产出口
/// `static_routes::router_books_with_static`），内部件（`base_routes`/
/// `runtime_routes`/`books_domain_router`）恒不挂——重复挂载会给同一失败
/// 请求写两行日志。
fn with_request_id(router: Router) -> Router {
    router.layer(axum::middleware::from_fn(request_id_middleware))
}

fn is_valid_request_id(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= REQUEST_ID_MAX_CHARS
        && value.bytes().all(|byte| (0x21..=0x7e).contains(&byte))
}

async fn request_id_middleware(
    req: axum::extract::Request,
    next: axum::middleware::Next,
) -> axum::response::Response {
    let request_id = req
        .headers()
        .get(&X_REQUEST_ID)
        .filter(|value| value.to_str().is_ok_and(is_valid_request_id))
        .cloned()
        .unwrap_or_else(|| {
            let mut buffer = [0u8; 36];
            let text = uuid::Uuid::new_v4()
                .as_hyphenated()
                .encode_lower(&mut buffer);
            // UUID v4 连字符文本恒为合法头值（hex + '-'）。
            axum::http::HeaderValue::from_str(text).expect("uuid text is a valid header value")
        });
    // method/uri 以克隆暂存（零分配），供失败面日志行使用。
    let method = req.method().clone();
    let uri = req.uri().clone();
    let started = std::time::Instant::now();
    let mut response = next.run(req).await;
    let status = response.status();
    if !(status.is_success() || status.is_redirection()) {
        // 关联号取文本零分配（to_str 借用）；透传/生成两路恒为可见 ASCII，
        // Err 分支不可达，仅满足类型。
        tracing::warn!(
            target: "request_log",
            request_id = %request_id.to_str().unwrap_or("<invalid>"),
            method = %method,
            path = %uri.path(),
            status = status.as_u16(),
            duration_ms = started.elapsed().as_millis() as u64,
            "request failed"
        );
    }
    response.headers_mut().insert(&X_REQUEST_ID, request_id);
    response
}

/// utility + SSE + write-next（**内部件，未挂关联号**——出口收尾）。
/// `startup_router` = `Some` 时 write-next 挂 LLM 配置守卫（1669 号）：
/// `WriteNextRuntime` 不持有启动路由器，只有组合到 books 域时才知道「项目
/// 配置不可用时回退的端点」是否也未配置——故守卫在组合层加。
fn runtime_routes(
    state: AppState,
    hub: std::sync::Arc<sse::BroadcastHub>,
    write_next: write_next_route::WriteNextRuntime,
    startup_router: Option<std::sync::Arc<crate::llm::agent_router::AgentRouter>>,
) -> Router {
    let write_next_handler = post(write_next_route::write_next);
    let write_next_handler = match startup_router {
        Some(router) => llm_config_guard::llm_guarded(
            write_next_handler,
            llm_config_guard::LlmConfigGuard::new(&write_next.project_root, router),
        ),
        None => write_next_handler,
    };
    base_routes(state)
        // SSE 快照对账用引擎项目根（前端 EventSource 只传 sessionId；
        // write-next 运行时持有同一根——检查点落盘面与恢复面同源）。
        .route(
            "/api/v1/events",
            get(sse::events_handler).with_state(sse::EventsState {
                hub,
                project_root: write_next.project_root.clone(),
            }),
        )
        .route(
            "/api/v1/books/{id}/write-next",
            write_next_handler.with_state(write_next),
        )
}

/// 带运行时句柄的组合路由（utility + SSE + write-next）。已挂请求关联号。
pub fn router_with_runtime(
    state: AppState,
    hub: std::sync::Arc<sse::BroadcastHub>,
    write_next: write_next_route::WriteNextRuntime,
) -> Router {
    with_request_id(runtime_routes(state, hub, write_next, None))
}

/// audit 路由（守卫在 `audit_chapter` 处理器内——它持有启动路由器）。
fn audit_route(audit: audit_route::AuditRuntime) -> Router {
    Router::new().route(
        "/api/v1/books/{id}/audit/{chapter}",
        post(audit_route::audit_chapter).with_state(audit),
    )
}

/// 完整组合路由（utility + SSE + write-next + audit）。已挂请求关联号。
pub fn router_full(
    state: AppState,
    hub: std::sync::Arc<sse::BroadcastHub>,
    write_next: write_next_route::WriteNextRuntime,
    audit: audit_route::AuditRuntime,
) -> Router {
    with_request_id(runtime_routes(state, hub, write_next, None).merge(audit_route(audit)))
}

/// books 域全量组合路由（+ plan/settle/draft/revise）。已挂请求关联号
/// （最外层——segment_guard 的穿越拒收 400 同样回显并留失败日志行）。
pub fn router_books(
    state: AppState,
    hub: std::sync::Arc<sse::BroadcastHub>,
    write_next: write_next_route::WriteNextRuntime,
    audit: audit_route::AuditRuntime,
    books: books_routes::BooksRuntime,
) -> Router {
    with_request_id(books_domain_router(state, hub, write_next, audit, books))
}

/// books 域全量路由（**内部件，未挂关联号**）：`router_books` 与生产出口
/// `static_routes::router_books_with_static` 各自在最外层收尾一次。
fn books_domain_router(
    state: AppState,
    hub: std::sync::Arc<sse::BroadcastHub>,
    write_next: write_next_route::WriteNextRuntime,
    audit: audit_route::AuditRuntime,
    books: books_routes::BooksRuntime,
) -> Router {
    // 1669/1670 号：模型调用面统一挂 LLM 配置守卫——未配置时同步回 400
    // LLM_CONFIG_ERROR，而不是等后台任务/传输层以 500 暴露连接拒绝。
    // 守哪些面由逐处理器取证确定（见 `tests/llm_config_guard_contract.rs`
    // 的全清单与「不该守」负面清单）。
    runtime_routes(state, hub, write_next, Some(books.router.clone()))
        .merge(audit_route(audit))
        .route(
            "/api/v1/books/{id}/plan",
            guarded_post(books_routes::plan, &books),
        )
        .route(
            "/api/v1/books/{id}/settle",
            guarded_post(books_routes::settle, &books),
        )
        .route(
            "/api/v1/books/{id}/draft",
            guarded_post(books_routes::draft, &books),
        )
        .route(
            "/api/v1/books/{id}/revise/{chapter}",
            guarded_post(books_routes::revise, &books),
        )
        .route(
            "/api/v1/books/{id}/rewrite/{chapter}",
            guarded_post(books_routes::rewrite, &books),
        )
        .route(
            "/api/v1/books/{id}/resync/{chapter}",
            guarded_post(books_routes::resync, &books),
        )
        .route(
            "/api/v1/books/{id}/compose",
            guarded_post(books_routes::compose, &books),
        )
        .route(
            "/api/v1/books/{id}/consolidate",
            guarded_post(books_routes::consolidate_endpoint, &books),
        )
        .route(
            "/api/v1/books/{id}/repair-state/{chapter}",
            guarded_post(books_routes::repair_state, &books),
        )
        .route(
            "/api/v1/books/{id}/analytics",
            get(books_routes::analytics).with_state(books.clone()),
        )
        .route(
            "/api/v1/books/{id}/eval",
            get(books_routes::eval).with_state(books.clone()),
        )
        // R64 批二/1703 号：独立检查端点（v1=sensitive 维度，纯规则分析
        // 无 LLM——不挂 guarded_post 守卫，与 TS 腿同契约）。
        .route(
            "/api/v1/books/{id}/check",
            post(books_routes::check).with_state(books.clone()),
        )
        .route(
            "/api/v1/books/{id}/export",
            get(books_routes::export).with_state(books.clone()),
        )
        // R96 批二/1741 号：出稿清单（整书/按卷出稿结构面——章序列+卷分组+章题，
        // 与 TS /api/v1/books/:id/export-manifest 同契约，受 route-parity 守卫约束）。
        .route(
            "/api/v1/books/{id}/export-manifest",
            get(books_state_routes::export_manifest).with_state(books.clone()),
        )
        // R84 批一/1745 号：AI 参与度报告（书级与章级版本来源估算，
        // 与 TS /api/v1/books/:id/ai-provenance 同契约，受 route-parity 守卫约束）。
        .route(
            "/api/v1/books/{id}/ai-provenance",
            get(books_state_routes::ai_provenance).with_state(books.clone()),
        )
        // 443 号：R18 备份双端点移植（386 备案随 164 号默认引擎切换失效后翻案）。
        .route(
            "/api/v1/backup/export",
            get(backup_routes::export).with_state(books.clone()),
        )
        // R123 批一/1833 号：每书备份到用户目录（手动备份+轮换+恢复；与 TS
        // /api/v1/books/:id/backup{,-restore} 与 /books/:id/backups 同契约，
        // 受 route-parity 守卫约束）。
        .route(
            "/api/v1/books/{id}/backup",
            post(book_backup_routes::backup).with_state(books.clone()),
        )
        .route(
            "/api/v1/books/{id}/backups",
            get(book_backup_routes::backups).with_state(books.clone()),
        )
        .route(
            "/api/v1/books/{id}/backup-restore",
            post(book_backup_routes::backup_restore).with_state(books.clone()),
        )
        // R122 批一/1837 号：作者声明的时序事实（与 TS /books/:id/state/facts
        // 与 /books/:id/state/declare 同契约）。
        .route(
            "/api/v1/books/{id}/state/facts",
            get(books_state_routes::state_facts).with_state(books.clone()),
        )
        .route(
            "/api/v1/books/{id}/state/declare",
            post(books_state_routes::state_declare).with_state(books.clone()),
        )
        // R123 批二/1840 号：定时备份设置（项目配置 backup 段读写；TS
        // /api/v1/project/backup-settings 同契约，受 route-parity 守卫约束）。
        .route(
            "/api/v1/project/backup-settings",
            get(book_backup_routes::get_backup_settings)
                .put(book_backup_routes::put_backup_settings)
                .with_state(books.clone()),
        )
        .route(
            "/api/v1/backup/import",
            post(backup_routes::import)
                .layer(axum::extract::DefaultBodyLimit::max(512 * 1024 * 1024))
                .with_state(books.clone()),
        )
        // 954 号：快照回滚用户可执行闭环（列举 + 服务端回滚执行）。
        .route(
            "/api/v1/backup/snapshots",
            get(backup_routes::snapshots).with_state(books.clone()),
        )
        .route(
            "/api/v1/backup/rollback",
            post(backup_routes::rollback).with_state(books.clone()),
        )
        // 48 号：状态端点组（列表/详情/更新/删除 + 章节读 + approve/reject +
        // truth 文件 + chapter-review-mode）。
        .route(
            "/api/v1/books",
            get(books_state_routes::list_books).with_state(books.clone()),
        )
        .route(
            "/api/v1/books/{id}/timeline",
            get(books_state_routes::get_timeline)
                .put(books_state_routes::put_timeline)
                .with_state(books.clone()),
        )
        .route(
            "/api/v1/books/{id}/series-backfill/extract",
            guarded_post(series_backfill_routes::extract, &books),
        )
        .route(
            "/api/v1/books/{id}/series-backfill/apply",
            post(series_backfill_routes::apply).with_state(books.clone()),
        )
        .route(
            "/api/v1/books/{id}/series-backfill/existing",
            get(series_backfill_routes::existing).with_state(books.clone()),
        )
        .route(
            "/api/v1/books/{id}",
            get(books_state_routes::book_detail)
                .put(books_state_routes::update_book)
                .delete(books_state_routes::delete_book)
                .with_state(books.clone()),
        )
        .route(
            "/api/v1/books/{id}/chapters/{num}",
            get(books_state_routes::read_chapter)
                .put(books_state_routes::put_chapter)
                .delete(books_state_routes::delete_chapter)
                .with_state(books.clone()),
        )
        .route(
            "/api/v1/books/{id}/chapters/{num}/approve",
            post(books_state_routes::approve_chapter).with_state(books.clone()),
        )
        // R103 批一/1799 号：正文批注（按章边车 CRUD；TS 腿 server.ts 同契约）。
        .route(
            "/api/v1/books/{id}/chapters/{num}/annotations",
            get(books_state_routes::get_annotations)
                .post(books_state_routes::create_annotation)
                .with_state(books.clone()),
        )
        .route(
            "/api/v1/books/{id}/chapters/{num}/annotations/{annotationId}",
            patch(books_state_routes::update_annotation)
                .delete(books_state_routes::delete_annotation)
                .with_state(books.clone()),
        )
        // R103 批三/1803：批注回复 + 回收站（R60 惯用形；TS 同契约）。
        .route(
            "/api/v1/books/{id}/chapters/{num}/annotations/{annotationId}/replies",
            post(books_state_routes::create_annotation_reply).with_state(books.clone()),
        )
        .route(
            "/api/v1/books/{id}/chapters/{num}/annotations/{annotationId}/replies/{replyId}",
            delete(books_state_routes::delete_annotation_reply).with_state(books.clone()),
        )
        .route(
            "/api/v1/books/{id}/chapters/{num}/annotations/trash",
            get(books_state_routes::get_annotation_trash).with_state(books.clone()),
        )
        .route(
            "/api/v1/books/{id}/chapters/{num}/annotations/trash/purge",
            post(books_state_routes::purge_annotation_trash).with_state(books.clone()),
        )
        .route(
            "/api/v1/books/{id}/chapters/{num}/annotations/trash/{annotationId}/restore",
            post(books_state_routes::restore_annotation_from_trash).with_state(books.clone()),
        )
        .route(
            "/api/v1/books/{id}/chapters/{num}/annotations/trash/{annotationId}",
            delete(books_state_routes::delete_trashed_annotation).with_state(books.clone()),
        )
        // R104 批一/1805 号：定稿重开影响清单（TS 同契约——预览只读 +
        // 未处理清单 + 「已知悉」消项；入口拦截落盘在 chapter-replace 事务内）。
        .route(
            "/api/v1/books/{id}/chapters/{num}/impact-preview",
            post(books_state_routes::post_impact_preview).with_state(books.clone()),
        )
        .route(
            "/api/v1/books/{id}/impact-notices",
            get(books_state_routes::get_impact_notices).with_state(books.clone()),
        )
        .route(
            "/api/v1/books/{id}/impact-notices/acknowledge",
            post(books_state_routes::post_impact_notices_acknowledge).with_state(books.clone()),
        )
        // R121 批一/1830 号：审校发现的处置账本（列表/处置/撤销/复跑过滤；TS 同契约）。
        .route(
            "/api/v1/books/{id}/review-ledger",
            get(books_state_routes::get_review_ledger).with_state(books.clone()),
        )
        .route(
            "/api/v1/books/{id}/review-ledger/dispositions",
            post(books_state_routes::post_review_ledger_dispositions).with_state(books.clone()),
        )
        .route(
            "/api/v1/books/{id}/review-ledger/revoke",
            post(books_state_routes::post_review_ledger_revoke).with_state(books.clone()),
        )
        .route(
            "/api/v1/books/{id}/review-ledger/filter",
            post(books_state_routes::post_review_ledger_filter).with_state(books.clone()),
        )
        // R103 批二/1802 号：批注统一修改（候选留存 + 逐块采纳；TS 同契约）。
        .route(
            "/api/v1/books/{id}/chapters/{num}/annotations/revise",
            post(books_state_routes::revise_annotations).with_state(books.clone()),
        )
        .route(
            "/api/v1/books/{id}/chapters/{num}/annotations/candidates",
            get(books_state_routes::get_annotation_candidates).with_state(books.clone()),
        )
        .route(
            "/api/v1/books/{id}/chapters/{num}/annotations/candidates/{annotationId}/adopt",
            post(books_state_routes::adopt_annotation_candidate).with_state(books.clone()),
        )
        .route(
            "/api/v1/books/{id}/chapters/{num}/annotations/candidates/{annotationId}/dismiss",
            post(books_state_routes::dismiss_annotation_candidate).with_state(books.clone()),
        )
        .route(
            "/api/v1/books/{id}/chapters/{num}/reject",
            post(books_state_routes::reject_chapter).with_state(books.clone()),
        )
        // 49 号：编辑事务域（workspace / brief / 版本读恢复）。
        .route(
            "/api/v1/books/{id}/chapters/{num}/workspace",
            get(books_state_routes::chapter_workspace).with_state(books.clone()),
        )
        .route(
            "/api/v1/books/{id}/chapters/{num}/workspace/brief",
            put(books_state_routes::put_workspace_brief).with_state(books.clone()),
        )
        .route(
            "/api/v1/books/{id}/chapters/{num}/versions/{versionId}",
            get(books_state_routes::get_chapter_version).with_state(books.clone()),
        )
        .route(
            "/api/v1/books/{id}/chapters/{num}/versions/{versionId}/restore",
            post(books_state_routes::restore_chapter_version).with_state(books.clone()),
        )
        // R67/1712 号：版本保留统计与清理计划（首版恒 dry-run 只报告不清理）。
        .route(
            "/api/v1/books/{id}/versions/stats",
            get(books_state_routes::versions_stats).with_state(books.clone()),
        )
        .route(
            "/api/v1/books/{id}/versions/prune",
            post(books_state_routes::versions_prune).with_state(books.clone()),
        )
        // R48a/1641 号：章节结构操作三事务（staging 两相原子 + revision 乐观并发）。
        .route(
            "/api/v1/books/{id}/chapters/{num}/split",
            post(books_state_routes::split_chapter_route).with_state(books.clone()),
        )
        .route(
            "/api/v1/books/{id}/chapters/{num}/merge",
            post(books_state_routes::merge_chapter_route).with_state(books.clone()),
        )
        .route(
            "/api/v1/books/{id}/chapters/reorder",
            post(books_state_routes::reorder_chapters_route).with_state(books.clone()),
        )
        // R61 批二/1688 号：撤销上一笔结构事务。
        .route(
            "/api/v1/books/{id}/chapters/structure/undo",
            get(books_state_routes::get_chapter_structure_undo).with_state(books.clone()),
        )
        .route(
            "/api/v1/books/{id}/chapters/structure/undo",
            post(books_state_routes::undo_chapter_structure_route).with_state(books.clone()),
        )
        // R49/1644 号：卷/幕元数据面（组织面非上下文层）。
        .route(
            "/api/v1/books/{id}/volumes",
            get(books_state_routes::get_volumes)
                .put(books_state_routes::put_volumes)
                .with_state(books.clone()),
        )
        .route(
            "/api/v1/books/{id}/chapters/{num}/volume",
            put(books_state_routes::put_chapter_volume).with_state(books.clone()),
        )
        // 50 号：交互运行时子集（export-save 落盘变体 + LLM 灵感卡）。
        .route(
            "/api/v1/books/{id}/export-save",
            post(books_state_routes::export_save).with_state(books.clone()),
        )
        .route(
            "/api/v1/books/{id}/chapters/{num}/workspace/inspiration",
            guarded_post(books_state_routes::post_workspace_inspiration, &books),
        )
        // 52 号：检测域（全章扫描 / 历史统计 / 单章检测，纯规则无 LLM）。
        .route(
            "/api/v1/books/{id}/detect-all",
            post(books_state_routes::detect_all).with_state(books.clone()),
        )
        .route(
            "/api/v1/books/{id}/detect/stats",
            get(books_state_routes::detect_stats).with_state(books.clone()),
        )
        .route(
            "/api/v1/books/{id}/detect/{chapter}",
            post(books_state_routes::detect_chapter).with_state(books.clone()),
        )
        .route(
            "/api/v1/books/{id}/truth",
            get(books_state_routes::truth_list).with_state(books.clone()),
        )
        .route(
            "/api/v1/books/{id}/truth/{*file}",
            get(books_state_routes::truth_file)
                .put(books_state_routes::write_truth_file)
                .with_state(books.clone()),
        )
        // R47/1640 号：全局搜索面（chapters/entity/hook/truth 四轴）。
        .route(
            "/api/v1/books/{id}/search",
            get(search_routes::get_search).with_state(books.clone()),
        )
        // 53 号：创建状态（磁盘判定分支）。
        .route(
            "/api/v1/books/{id}/create-status",
            get(books_state_routes::create_status).with_state(books.clone()),
        )
        // 53 号：genres 域（列表/详情/创建/编辑/删除/内置复制）。
        .route(
            "/api/v1/genres",
            get(genre_routes::list_genres).with_state(books.clone()),
        )
        .route(
            "/api/v1/genres/create",
            post(genre_routes::create_genre).with_state(books.clone()),
        )
        .route(
            "/api/v1/genres/{id}",
            get(genre_routes::genre_detail)
                .put(genre_routes::update_genre)
                .delete(genre_routes::delete_genre)
                .with_state(books.clone()),
        )
        .route(
            "/api/v1/genres/{id}/copy",
            post(genre_routes::copy_genre).with_state(books.clone()),
        )
        // 54 号：project 配置域（inkos.json 轻量键值读写面）。input-governance-mode
        // 已随 686 号移除（TS 上游 e7c04465 删除该面与 legacy 管线分支，双端对齐）。
        .route(
            "/api/v1/project",
            get(project_config_routes::get_project)
                .put(project_config_routes::put_project)
                .with_state(books.clone()),
        )
        .route(
            "/api/v1/project/detection",
            get(project_config_routes::get_detection)
                .put(project_config_routes::put_detection)
                .with_state(books.clone()),
        )
        .route(
            "/api/v1/project/model-overrides",
            get(project_config_routes::get_model_overrides)
                .put(project_config_routes::put_model_overrides)
                .with_state(books.clone()),
        )
        .route(
            "/api/v1/project/default-model",
            get(project_config_routes::get_default_model)
                .put(project_config_routes::put_default_model)
                .with_state(books.clone()),
        )
        .route(
            "/api/v1/project/research-search",
            get(project_config_routes::get_research_search)
                .put(project_config_routes::put_research_search)
                .with_state(books.clone()),
        )
        .route(
            "/api/v1/project/chapter-review-mode",
            get(project_config_routes::get_chapter_review_mode)
                .put(project_config_routes::put_chapter_review_mode)
                .with_state(books.clone()),
        )
        // R51/1654 号：应用级日目标字数（写作目标面板服务端正典键）。
        .route(
            "/api/v1/project/writing-goal",
            get(project_config_routes::get_writing_goal)
                .put(project_config_routes::put_writing_goal)
                .with_state(books.clone()),
        )
        // R60 第三批/1685 号：回收站保留期（启动清扫与界面倒计时共用）。
        .route(
            "/api/v1/project/trash-retention",
            get(project_config_routes::get_trash_retention)
                .put(project_config_routes::put_trash_retention)
                .with_state(books.clone()),
        )
        .route(
            "/api/v1/project/notify",
            get(project_config_routes::get_notify)
                .put(project_config_routes::put_notify)
                .with_state(books.clone()),
        )
        .route(
            "/api/v1/project/language",
            post(project_config_routes::post_language).with_state(books.clone()),
        )
        // 55 号：风格与导入域（指纹/文风向导/正典导入/番外正典读）。
        // 58 号：创建与导入链（staging 原子创建 + 章节导入回放）。
        // R118/1812 号：不落盘书名候选端点（走 effective_router + 组合层 LLM 配置守卫）。
        .route(
            "/api/v1/books/title-candidates",
            guarded_post(book_create_routes::generate_title_candidates, &books),
        )
        .route(
            "/api/v1/books/create",
            guarded_post(book_create_routes::create_book, &books),
        )
        .route(
            "/api/v1/books/{id}/import/chapters",
            guarded_post(book_create_routes::import_chapters_endpoint, &books),
        )
        // 273 号：正典上传与 canon-file 导入（UI ImportManager 调用面）。
        .route(
            "/api/v1/import/canon/upload",
            post(style_routes::upload_canon).with_state(books.clone()),
        )
        .route(
            "/api/v1/books/{id}/import/canon-file",
            guarded_post(style_routes::import_canon_file, &books),
        )
        // 59 号：同人/番外/仿写创建域。
        .route(
            "/api/v1/fanfic/init",
            guarded_post(fanfic_routes::fanfic_init, &books),
        )
        .route(
            "/api/v1/books/{id}/fanfic/refresh",
            guarded_post(fanfic_routes::fanfic_refresh, &books),
        )
        .route(
            "/api/v1/spinoff/init",
            guarded_post(fanfic_routes::spinoff_init, &books),
        )
        .route(
            "/api/v1/imitation/init",
            guarded_post(fanfic_routes::imitation_init, &books),
        )
        .route(
            "/api/v1/style/analyze",
            guarded_post(style_routes::style_analyze, &books),
        )
        .route(
            "/api/v1/books/{id}/style/import",
            guarded_post(style_routes::style_import, &books),
        )
        .route(
            "/api/v1/books/{id}/import/canon",
            guarded_post(style_routes::import_canon_endpoint, &books),
        )
        .route(
            "/api/v1/books/{id}/fanfic",
            get(style_routes::fanfic_show).with_state(books.clone()),
        )
        .route(
            "/api/v1/books/{id}/chapter-review-mode",
            get(books_state_routes::get_review_mode)
                .put(books_state_routes::put_review_mode)
                .with_state(books.clone()),
        )
        .route(
            "/api/v1/books/{id}/best-of-n",
            get(books_state_routes::get_best_of_n)
                .put(books_state_routes::put_best_of_n)
                .with_state(books.clone()),
        )
        .route(
            "/api/v1/books/{id}/series-id",
            get(books_state_routes::get_series_id)
                .put(books_state_routes::put_series_id)
                .with_state(books.clone()),
        )
        .route(
            "/api/v1/books/{id}/codex",
            get(books_state_routes::get_codex)
                .put(books_state_routes::put_codex)
                .with_state(books.clone()),
        )
        // R21/391 号：Context Lens——上下文装配透明回放（纯读）。
        .route(
            "/api/v1/books/{id}/context-lens",
            get(books_state_routes::get_context_lens_chapters).with_state(books.clone()),
        )
        .route(
            "/api/v1/books/{id}/context-lens/{chapter}",
            get(books_state_routes::get_context_lens).with_state(books.clone()),
        )
        // 189 号：时间线节拍自动沉淀开关（书籍级，默认关）。
        .route(
            "/api/v1/books/{id}/timeline-auto-beats",
            get(books_state_routes::get_timeline_auto_beats)
                .put(books_state_routes::put_timeline_auto_beats)
                .with_state(books.clone()),
        )
        // 60 号：skills / prompt-packs 轻域。
        .route(
            "/api/v1/skills",
            get(skill_routes::list_skills).with_state(books.clone()),
        )
        // 768 号决策①A：信任管理（静态段注册在 :skillId 参数路由之前）。
        .route(
            "/api/v1/skills/trust",
            get(skill_routes::list_skill_trust)
                .post(skill_routes::add_skill_trust)
                .delete(skill_routes::remove_skill_trust)
                .with_state(books.clone()),
        )
        .route(
            "/api/v1/skills/import",
            post(skill_routes::import_skill).with_state(books.clone()),
        )
        // 884/885 号：skill 文档编辑器读写面（M2 补 PUT 写面）。
        .route(
            "/api/v1/skills/{skillId}/documents",
            get(skill_routes::list_skill_documents)
                .put(skill_routes::put_skill_documents)
                .with_state(books.clone()),
        )
        .route(
            "/api/v1/skills/{skillId}",
            axum::routing::delete(skill_routes::delete_skill).with_state(books.clone()),
        )
        // 884 号 M1b：work 域 L1 读写面（881 设计 §一）——works/episodes/profiles
        // GET 全域 + adopt（episode 最小环）。
        .route(
            "/api/v1/works",
            get(work_routes::list_works).with_state(books.clone()),
        )
        .route(
            "/api/v1/works/{id}",
            get(work_routes::get_work).with_state(books.clone()),
        )
        .route(
            "/api/v1/works/{id}/artifacts",
            get(work_routes::list_work_artifacts).with_state(books.clone()),
        )
        .route(
            "/api/v1/works/{id}/artifacts/{artifactId}/revisions/{revisionId}",
            get(work_routes::get_artifact_revision).with_state(books.clone()),
        )
        .route(
            "/api/v1/works/{id}/artifacts/{artifactId}/revisions/{revisionId}/adopt",
            post(work_routes::post_adopt_work_revision).with_state(books.clone()),
        )
        .route(
            "/api/v1/works/{id}/capabilities/short-fiction/{actionId}",
            guarded_post(short_capability_route::post_short_capability_action, &books),
        )
        .route(
            "/api/v1/episodes",
            get(work_routes::list_episodes).with_state(books.clone()),
        )
        .route(
            "/api/v1/episodes/{id}",
            get(work_routes::get_episode).with_state(books.clone()),
        )
        .route(
            "/api/v1/profiles",
            get(work_routes::list_profiles)
                .post(work_routes::post_profile)
                .with_state(books.clone()),
        )
        .route(
            "/api/v1/profiles/{id}",
            put(work_routes::put_profile).with_state(books.clone()),
        )
        .route(
            "/api/v1/prompt-packs",
            get(skill_routes::list_prompt_packs).with_state(books.clone()),
        )
        .route(
            "/api/v1/prompt-packs/{promptId}",
            put(skill_routes::put_prompt_pack)
                .delete(skill_routes::delete_prompt_pack)
                .with_state(books.clone()),
        )
        // R54/1658 号：prompt 覆盖版本历史与回滚。
        .route(
            "/api/v1/prompt-packs/{promptId}/versions",
            get(skill_routes::get_prompt_pack_versions).with_state(books.clone()),
        )
        .route(
            "/api/v1/prompt-packs/{promptId}/versions/restore",
            axum::routing::post(skill_routes::restore_prompt_pack_version)
                .with_state(books.clone()),
        )
        // 63 号：services / cover 域。
        .route(
            "/api/v1/services",
            get(service_routes::list_services).with_state(books.clone()),
        )
        .route(
            "/api/v1/usage/budget-status",
            get(service_routes::get_usage_budget_status).with_state(books.clone()),
        )
        .route(
            "/api/v1/services/config",
            get(service_routes::get_services_config)
                .put(service_routes::put_services_config)
                .with_state(books.clone()),
        )
        .route(
            "/api/v1/services/config/import-env",
            post(service_routes::import_env_config).with_state(books.clone()),
        )
        .route(
            "/api/v1/services/models",
            get(service_routes::list_services_models).with_state(books.clone()),
        )
        .route(
            "/api/v1/services/models/custom",
            get(service_routes::list_custom_services_models).with_state(books.clone()),
        )
        .route(
            "/api/v1/services/{service}/models",
            get(service_routes::list_service_models).with_state(books.clone()),
        )
        .route(
            "/api/v1/services/{service}/secret",
            get(service_routes::get_service_secret)
                .put(service_routes::put_service_secret)
                .with_state(books.clone()),
        )
        .route(
            "/api/v1/services/{service}/test",
            post(service_routes::test_service).with_state(books.clone()),
        )
        .route(
            "/api/v1/services/{service}",
            axum::routing::delete(service_routes::delete_service).with_state(books.clone()),
        )
        .route(
            "/api/v1/cover/config",
            get(service_routes::get_cover_config)
                .put(service_routes::put_cover_config)
                .with_state(books.clone()),
        )
        .route(
            "/api/v1/cover/secret/{service}",
            get(service_routes::get_cover_secret)
                .put(service_routes::put_cover_secret)
                .with_state(books.clone()),
        )
        // 65 号：交互 agent 端点（直通聊天主路径；工具面随 66 号）。
        .route(
            "/api/v1/agent",
            post(agent_route::post_agent).with_state(books.clone()),
        )
        // 64 号：sessions / interaction 会话域。
        .route(
            "/api/v1/interaction/session",
            get(session_routes::get_interaction_session).with_state(books.clone()),
        )
        .route(
            "/api/v1/sessions",
            get(session_routes::list_sessions)
                .post(session_routes::create_session)
                .with_state(books.clone()),
        )
        .route(
            "/api/v1/sessions/{sessionId}/play-mode",
            put(session_routes::put_session_play_mode).with_state(books.clone()),
        )
        .route(
            "/api/v1/sessions/{sessionId}/abort",
            post(session_routes::abort_session).with_state(books.clone()),
        )
        .route(
            // R36 会话树化（636 号）：分支 head 指针移动（append-only）
            "/api/v1/sessions/{sessionId}/branch",
            post(session_routes::branch_session).with_state(books.clone()),
        )
        .route(
            // R87 批二（1760 数据面 + 1762 端点接线）：聊天轮次检查点回退
            // （TS 对偶路由同轮落地，1695 两腿成对纪律）
            "/api/v1/sessions/{sessionId}/rollback-turn",
            post(session_routes::rollback_turn_session).with_state(books.clone()),
        )
        .route(
            // R36 分支点读面（638 号）：分支切换器数据源
            "/api/v1/sessions/{sessionId}/branches",
            get(session_routes::session_branch_points).with_state(books.clone()),
        )
        .route(
            "/api/v1/sessions/{sessionId}",
            get(session_routes::get_session)
                .put(session_routes::rename_session)
                .delete(session_routes::delete_session)
                .with_state(books.clone()),
        )
        // 61 号：project 文件浏览面（通配多段路径）。
        .route(
            "/api/v1/project/files/{*file}",
            get(project_files_routes::get_project_file).with_state(books.clone()),
        )
        .route(
            "/api/v1/project/artifacts/{*file}",
            get(project_files_routes::get_project_artifact)
                .put(project_files_routes::put_project_artifact)
                .with_state(books.clone()),
        )
        // 69 号：interactive-films / projects 域（故事图谱 + 三种导出 + tar.gz）。
        .route(
            "/api/v1/interactive-films",
            get(interactive_film_routes::list_interactive_films).with_state(books.clone()),
        )
        .route(
            "/api/v1/projects/{id}/story-graph/delta",
            post(interactive_film_routes::post_story_graph_delta).with_state(books.clone()),
        )
        .route(
            "/api/v1/projects/{id}/story-graph",
            get(interactive_film_routes::get_story_graph).with_state(books.clone()),
        )
        .route(
            "/api/v1/projects/{id}/export",
            get(interactive_film_routes::get_project_export).with_state(books.clone()),
        )
        .route(
            "/api/v1/projects/{id}/story-graph/validation",
            get(interactive_film_routes::get_story_graph_validation).with_state(books.clone()),
        )
        .route(
            "/api/v1/projects/{id}/story-graph/analysis",
            get(interactive_film_routes::get_story_graph_analysis).with_state(books.clone()),
        )
        .route(
            "/api/v1/projects/{id}/export/json",
            get(interactive_film_routes::get_export_json).with_state(books.clone()),
        )
        .route(
            "/api/v1/projects/{id}/export/ink",
            get(interactive_film_routes::get_export_ink).with_state(books.clone()),
        )
        .route(
            "/api/v1/projects/{id}/export/html",
            get(interactive_film_routes::get_export_html).with_state(books.clone()),
        )
        .route(
            "/api/v1/projects/{id}/nodes/{nodeId}/image",
            post(interactive_film_routes::post_node_image).with_state(books.clone()),
        )
        // 70 号：translations 域（翻译工作流六端点）。
        .route(
            "/api/v1/translations",
            get(translation_routes::list_translations).with_state(books.clone()),
        )
        .route(
            "/api/v1/translations/upload",
            post(translation_routes::upload_translation).with_state(books.clone()),
        )
        .route(
            "/api/v1/translations/create",
            post(translation_routes::create_translation).with_state(books.clone()),
        )
        .route(
            "/api/v1/translations/{id}",
            get(translation_routes::get_translation_detail).with_state(books.clone()),
        )
        .route(
            "/api/v1/translations/{id}/run",
            guarded_post(translation_routes::run_translation, &books),
        )
        .route(
            "/api/v1/translations/{id}/export",
            post(translation_routes::export_translation).with_state(books.clone()),
        )
        // 971 号 P5：段落修订 HTTP 面（TS 修订走代理工具；Rust 自有扩展同错误码面）。
        .route(
            "/api/v1/translations/{id}/revise",
            guarded_post(translation_routes::revise_translation, &books),
        )
        // 71 号：play 域（互动世界游玩面）。
        .route(
            "/api/v1/play/runs/{worldId}/{runId}",
            get(play_routes::get_play_run).with_state(books.clone()),
        )
        .route(
            "/api/v1/play/runs/{worldId}/{runId}/image-settings",
            put(play_routes::put_play_image_settings).with_state(books.clone()),
        )
        .route(
            "/api/v1/play/runs/{worldId}/{runId}/generate-image",
            post(play_routes::post_play_generate_image).with_state(books.clone()),
        )
        .route(
            "/api/v1/play/runs/{worldId}/{runId}/images/{file}",
            get(play_routes::get_play_image).with_state(books.clone()),
        )
        // 72 号：运维面（daemon / logs / doctor / radar）+ 架构稿修订。
        .route(
            "/api/v1/daemon",
            get(ops_routes::get_daemon).with_state(books.clone()),
        )
        .route(
            "/api/v1/daemon/start",
            guarded_post(ops_routes::post_daemon_start, &books),
        )
        .route(
            "/api/v1/daemon/stop",
            post(ops_routes::post_daemon_stop).with_state(books.clone()),
        )
        .route(
            "/api/v1/logs",
            get(ops_routes::get_logs).with_state(books.clone()),
        )
        .route(
            "/api/v1/doctor",
            get(ops_routes::get_doctor).with_state(books.clone()),
        )
        .route(
            "/api/v1/radar/scan",
            guarded_post(ops_routes::post_radar_scan, &books),
        )
        // G14a/335 号：选后再析——免费扫榜 + 勾选范围分析。
        .route(
            "/api/v1/radar/rankings",
            post(ops_routes::post_radar_rankings).with_state(books.clone()),
        )
        .route(
            "/api/v1/radar/analyze",
            guarded_post(ops_routes::post_radar_analyze, &books),
        )
        .route(
            "/api/v1/radar/history",
            get(ops_routes::get_radar_history).with_state(books.clone()),
        )
        // R26/403 号：调用级运行遥测（进程内环形缓冲纯读投影）。
        .route("/api/v1/run-log", get(ops_routes::get_run_log))
        // R13/411 号：写作数据行面（前端 aggregateWritingStats 聚合）。
        .route(
            "/api/v1/writing-stats-rows",
            get(ops_routes::get_writing_stats_rows).with_state(books.clone()),
        )
        // R51/1653 号：日产出账本行面（前端 writing-goal 纯函数聚合）。
        .route(
            "/api/v1/writing-log-rows",
            get(ops_routes::get_writing_log_rows).with_state(books.clone()),
        )
        .route(
            "/api/v1/books/{id}/quality-debts",
            get(ops_routes::get_quality_debts).with_state(books.clone()),
        )
        .route(
            "/api/v1/books/{id}/tension-curve",
            get(ops_routes::get_tension_curve).with_state(books.clone()),
        )
        .route(
            "/api/v1/books/{id}/quality-trend",
            get(ops_routes::get_quality_trend).with_state(books.clone()),
        )
        // R4/363 号：三库资产（种子兜底 + CRUD + 便携包导入导出）。
        .route(
            "/api/v1/asset-library/{kind}",
            get(ops_routes::get_asset_library).with_state(books.clone()),
        )
        .route(
            "/api/v1/asset-library/{kind}/assets",
            put(ops_routes::put_asset_library_asset).with_state(books.clone()),
        )
        .route(
            "/api/v1/asset-library/{kind}/assets/{id}",
            delete(ops_routes::delete_asset_library_asset).with_state(books.clone()),
        )
        .route(
            "/api/v1/asset-library/{kind}/export",
            get(ops_routes::export_asset_library).with_state(books.clone()),
        )
        .route(
            "/api/v1/asset-library/{kind}/import",
            post(ops_routes::import_asset_library).with_state(books.clone()),
        )
        .route(
            "/api/v1/asset-library/{kind}/import-preview",
            post(ops_routes::preview_asset_library_import).with_state(books.clone()),
        )
        .route(
            "/api/v1/books/{id}/adopt-library-assets",
            post(ops_routes::adopt_library_assets).with_state(books.clone()),
        )
        // R20/390 号：系列正典共享（.inkos/series/{seriesId}.json）。
        .route(
            "/api/v1/series/{seriesId}/canon",
            get(ops_routes::get_series_canon)
                .put(ops_routes::put_series_canon)
                .with_state(books.clone()),
        )
        // R5/366 号：书级反AI规则 + G13 经验条目。
        .route(
            "/api/v1/books/{id}/anti-ai-rules",
            get(ops_routes::get_anti_ai_rules).with_state(books.clone()),
        )
        .route(
            "/api/v1/books/{id}/anti-ai-rules",
            put(ops_routes::put_anti_ai_rules).with_state(books.clone()),
        )
        .route(
            "/api/v1/books/{id}/experience",
            get(ops_routes::get_experience_entries).with_state(books.clone()),
        )
        .route(
            "/api/v1/books/{id}/experience",
            put(ops_routes::put_experience_entries).with_state(books.clone()),
        )
        .route(
            "/api/v1/books/{id}/experience/{entryId}",
            delete(ops_routes::delete_experience_entry).with_state(books.clone()),
        )
        .route(
            "/api/v1/books/{id}/promises",
            get(ops_routes::get_promises).with_state(books.clone()),
        )
        // G1/412 号补注册：混合召回（召回测试面板消费；函数已在 349 号实现但路由漏挂）。
        .route(
            "/api/v1/books/{id}/hybrid-search",
            post(ops_routes::post_hybrid_search).with_state(books.clone()),
        )
        // G5/351 号：统一拆书面。
        .route(
            "/api/v1/books/{id}/deconstruct",
            post(ops_routes::post_deconstruct).with_state(books.clone()),
        )
        // G7b/343 号：名册候选确认卡 + 三选写回。
        .route(
            "/api/v1/books/{id}/roster-candidates",
            get(ops_routes::get_roster_candidates).with_state(books.clone()),
        )
        .route(
            "/api/v1/books/{id}/roster/confirm",
            post(ops_routes::post_roster_confirm).with_state(books.clone()),
        )
        // G16/346 号：项目级任务路由读写。
        .route(
            "/api/v1/task-routing",
            get(ops_routes::get_task_routing).with_state(books.clone()),
        )
        .route(
            "/api/v1/task-routing",
            put(ops_routes::put_task_routing).with_state(books.clone()),
        )
        // G6/354 号：方向候选批量生成（灵感卡 → LLM）。
        .route(
            "/api/v1/director/directions",
            guarded_post(ops_routes::post_direction_candidates, &books),
        )
        // G6/353 号：导演会话读写（含 G9 续跑建议）。
        .route(
            "/api/v1/books/{id}/director",
            get(ops_routes::get_director).with_state(books.clone()),
        )
        .route(
            "/api/v1/books/{id}/director",
            put(ops_routes::put_director).with_state(books.clone()),
        )
        // G4/340 号：写法档案池 + 书级绑定。
        .route(
            "/api/v1/style-profiles",
            get(ops_routes::list_style_profiles).with_state(books.clone()),
        )
        .route(
            "/api/v1/style-profiles",
            post(ops_routes::save_style_profile).with_state(books.clone()),
        )
        .route(
            "/api/v1/books/{id}/style-binding",
            get(ops_routes::get_style_binding).with_state(books.clone()),
        )
        .route(
            "/api/v1/books/{id}/style-binding",
            put(ops_routes::save_style_binding).with_state(books.clone()),
        )
        .route(
            "/api/v1/books/{id}/foundation/revise",
            guarded_post(book_create_routes::revise_foundation, &books),
        )
        // R60/1679 号：回收站的列出 / 恢复 / 清空（此前只进不出）。六条路由与错误码和
        // Node 腿 server.ts 同口径；`/api/v1/books/:id/trash*` 在下面的路径段守卫之内。
        .route(
            "/api/v1/trash/books",
            get(trash_routes::list_book_trash).with_state(books.clone()),
        )
        .route(
            "/api/v1/trash/books/restore",
            post(trash_routes::restore_trashed_book).with_state(books.clone()),
        )
        .route(
            "/api/v1/trash/books/purge",
            post(trash_routes::purge_trashed_book).with_state(books.clone()),
        )
        .route(
            "/api/v1/books/{id}/trash",
            get(trash_routes::list_chapter_trash_route).with_state(books.clone()),
        )
        .route(
            "/api/v1/books/{id}/trash/restore",
            post(trash_routes::restore_trashed_chapter).with_state(books.clone()),
        )
        .route(
            "/api/v1/books/{id}/trash/purge",
            post(trash_routes::purge_trashed_chapter).with_state(books.clone()),
        )
        // R94 批一/1731 号：渲染进程诊断端点（双腿同路径；壳 cmd_r94 与浏览器
        // 回退腿共同上游——信封投影+脱敏+1MiB 轮转见 diagnostics_routes）。
        .route(
            "/api/v1/diagnostics/renderer",
            post(diagnostics_routes::post_renderer_diagnostic).with_state(books.clone()),
        )
        // 路径段守卫（201 号）：books/projects 的 id 段 percent-decode 后统一过
        // is_safe_book_id，拦 `..%2F` 注入穿越——对齐 Node 侧
        // `/api/v1/books/:id*` 中间件，补齐默认引擎的文件面纵深。
        .layer(axum::middleware::from_fn(segment_guard::guard))
        // 445 号：API 响应统一 no-store——读取/遥测面（run-log 等）响应缺
        // 缓存头时浏览器启发式缓存会把跨会话陈旧响应当新鲜用
        // （RunLogPanel 间歇消失实测机制）。
        .layer(axum::middleware::from_fn(api_no_store))
}

/// API 响应统一 `Cache-Control: no-store`（445 号）。
async fn api_no_store(
    req: axum::extract::Request,
    next: axum::middleware::Next,
) -> axum::response::Response {
    let mut response = next.run(req).await;
    response.headers_mut().insert(
        axum::http::header::CACHE_CONTROL,
        axum::http::HeaderValue::from_static("no-store"),
    );
    response
}

/// 启动 HTTP 服务（绑 127.0.0.1:port）。供独立 bin 调用。
pub async fn serve(port: u16, state: AppState) -> Result<(), std::io::Error> {
    let listener = tokio::net::TcpListener::bind(("127.0.0.1", port)).await?;
    tracing::info!("engine-rs HTTP 服务监听 127.0.0.1:{port}");
    axum::serve(listener, router(state)).await
}

// IntoResponse 兼容层（保留以备 handler 返回 Result<Json, AppError> 扩展）
#[allow(dead_code)]
fn _ensure_into_response_impl<T: IntoResponse>() {}

/// 宽容可选 JSON 提取器（1767 号升 axum 0.8 语义对齐）：
/// axum 0.8 将 `Option<Json<T>>` 改为 `OptionalFromRequest`——请求带
/// `content-type: application/json` 但 body 为空/畸形时直接 400 纯文本
/// rejection，破坏 TS `c.req.json().catch(() => ({}))`（及无局部 catch 时
/// 500 固定文案）与 axum 0.7 `Option<Json<T>>` 的语义。本提取器委托
/// `Json::<T>::from_request` 并吞掉解析 rejection 返回 `None`，零额外分配，
/// 确保全仓 15 个处理器与 TS 腿逐形态同构。
pub struct OptionalJson<T>(pub Option<T>);

impl<T> OptionalJson<T> {
    pub fn into_inner(self) -> Option<T> {
        self.0
    }

    pub fn unwrap_or_default(self) -> T
    where
        T: Default,
    {
        self.0.unwrap_or_default()
    }
}

impl<S, T> axum::extract::FromRequest<S> for OptionalJson<T>
where
    S: Send + Sync,
    T: serde::de::DeserializeOwned,
{
    type Rejection = std::convert::Infallible;

    async fn from_request(req: axum::extract::Request, state: &S) -> Result<Self, Self::Rejection> {
        Ok(Self(
            Json::<T>::from_request(req, state)
                .await
                .ok()
                .map(|Json(value)| value),
        ))
    }
}

/// 单测二进制的分配探针（1737 号；仅 lib 单测构建链接）：**按线程布防**——
/// 只统计「布防线程」上的分配，并行跑的其他测试线程不计入（bench 的全局
/// 布防探针要靠多轮取最小值滤别的线程，单测里那样不稳）。布防位是 const
/// 初始化的 thread_local（无析构，分配器内访问安全）；未布防时每次分配只多
/// 一次 TLS 读。
#[cfg(test)]
mod test_alloc_probe {
    use std::alloc::{GlobalAlloc, Layout, System};
    use std::cell::Cell;
    use std::sync::atomic::{AtomicUsize, Ordering};

    static ALLOCS: AtomicUsize = AtomicUsize::new(0);

    thread_local! {
        static ARMED: Cell<bool> = const { Cell::new(false) };
    }

    pub struct Probe;

    fn count() {
        if ARMED.try_with(Cell::get).unwrap_or(false) {
            ALLOCS.fetch_add(1, Ordering::Relaxed);
        }
    }

    // SAFETY: 全部原样转发给系统分配器；计数不参与任何分配决策。
    unsafe impl GlobalAlloc for Probe {
        unsafe fn alloc(&self, layout: Layout) -> *mut u8 {
            count();
            System.alloc(layout)
        }
        unsafe fn dealloc(&self, ptr: *mut u8, layout: Layout) {
            System.dealloc(ptr, layout)
        }
        unsafe fn realloc(&self, ptr: *mut u8, layout: Layout, new_size: usize) -> *mut u8 {
            count();
            System.realloc(ptr, layout, new_size)
        }
        unsafe fn alloc_zeroed(&self, layout: Layout) -> *mut u8 {
            count();
            System.alloc_zeroed(layout)
        }
    }

    /// 在本线程布防期间运行 `body`，返回其结果与期间**本线程**的分配次数。
    pub fn measure<R>(body: impl FnOnce() -> R) -> (R, usize) {
        let before = ALLOCS.load(Ordering::Relaxed);
        ARMED.with(|armed| armed.set(true));
        let result = body();
        ARMED.with(|armed| armed.set(false));
        let allocations = ALLOCS.load(Ordering::Relaxed) - before;
        (result, allocations)
    }
}

#[cfg(test)]
#[global_allocator]
static TEST_ALLOCATOR: test_alloc_probe::Probe = test_alloc_probe::Probe;

/// lib 单测二进制的 `request_log` 行捕获面（1737 号）：进程级**最小**订阅器。
///
/// 为什么不用线程作用域 `with_default`：tracing 的 callsite interest 是进程级
/// 缓存——某个 callsite 首次注册时若当前线程无订阅器且无全局默认，interest
/// 被缓存成 `Never`（全局生效），此后任何线程的作用域订阅器都收不到。并行
/// 测试里只要别的用例先打到失败请求，捕获就恒为空（实测 0 行）。
///
/// 本订阅器只对 `target == "request_log"` 的事件落缓冲（`Interest::always`），
/// 其余 callsite 一律回 `Interest::sometimes`——继续由各线程当前订阅器裁决，
/// 仓内既有 `with_default` 测试（log_file / diag_log）零影响、无级别提示。
/// 进程内全局默认只能装一次：lib 单测二进制内不得再装全局订阅器。
#[cfg(test)]
mod test_request_log_capture {
    use std::sync::{Arc, Mutex, OnceLock};

    type Lines = Arc<Mutex<Vec<String>>>;

    #[derive(Debug)]
    struct RequestLogCapture {
        lines: Lines,
    }

    impl tracing::Subscriber for RequestLogCapture {
        fn enabled(&self, metadata: &tracing::Metadata<'_>) -> bool {
            metadata.target() == "request_log"
        }

        fn new_span(&self, _attributes: &tracing::span::Attributes<'_>) -> tracing::span::Id {
            tracing::span::Id::from_u64(1)
        }

        fn record(&self, _span: &tracing::span::Id, _values: &tracing::span::Record<'_>) {}

        fn record_follows_from(&self, _span: &tracing::span::Id, _follows: &tracing::span::Id) {}

        fn event(&self, event: &tracing::Event<'_>) {
            if event.metadata().target() != "request_log" {
                return;
            }
            struct Fields(Vec<String>);
            impl tracing::field::Visit for Fields {
                fn record_str(&mut self, field: &tracing::field::Field, value: &str) {
                    if field.name() == "message" {
                        self.0.push(value.to_string());
                    } else {
                        self.0.push(format!("{}={value}", field.name()));
                    }
                }
                fn record_debug(
                    &mut self,
                    field: &tracing::field::Field,
                    value: &dyn std::fmt::Debug,
                ) {
                    // 事件消息按原文落（`dyn Debug` 不可 downcast；字面量消息的
                    // Debug 形态带一对双引号，剥掉后与 tracing fmt 行为一致）。
                    if field.name() == "message" {
                        let text = format!("{value:?}");
                        self.0.push(text.trim_matches('"').to_string());
                        return;
                    }
                    self.0.push(format!("{}={value:?}", field.name()));
                }
            }
            let mut fields = Fields(Vec::new());
            event.record(&mut fields);
            self.lines.lock().unwrap().push(fields.0.join(" "));
        }

        fn enter(&self, _span: &tracing::span::Id) {}

        fn exit(&self, _span: &tracing::span::Id) {}

        fn register_callsite(
            &self,
            metadata: &'static tracing::Metadata<'static>,
        ) -> tracing::subscriber::Interest {
            if metadata.target() == "request_log" {
                tracing::subscriber::Interest::always()
            } else {
                tracing::subscriber::Interest::sometimes()
            }
        }
    }

    /// 装全局默认（幂等）并返回行缓冲。安装本身会触发全部已注册 callsite 的
    /// interest 重建——先前被别的线程缓存成 Never 的 `request_log` callsite
    /// 随之翻回 Always，故调用时机不影响捕获。
    pub fn install() -> Lines {
        static LINES: OnceLock<Lines> = OnceLock::new();
        LINES.get_or_init(|| {
            let lines: Lines = Arc::new(Mutex::new(Vec::new()));
            if let Err(error) = tracing::subscriber::set_global_default(RequestLogCapture {
                lines: lines.clone(),
            }) {
                panic!("lib 单测二进制的全局 tracing 订阅器被占用，request_log 捕获不可用: {error}");
            }
            lines
        })
        .clone()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::body::Body;
    use axum::http::{Method, Request};
    use tower::ServiceExt;

    fn app() -> Router {
        router(AppState {
            version: "0.0.1-test".into(),
        })
    }

    async fn body_string(body: axum::body::Body) -> String {
        let bytes = axum::body::to_bytes(body, usize::MAX).await.unwrap();
        String::from_utf8(bytes.to_vec()).unwrap()
    }

    // ── R94 批二/1732 号：X-Request-Id 关联号中间件 ────────────────

    #[test]
    fn request_id_validity_allows_visible_ascii_only() {
        assert!(is_valid_request_id("abc-123"));
        assert!(is_valid_request_id("01890c1e-6f2e-7d40-9f31-9a4a2f4f4f10"));
        assert!(!is_valid_request_id(""), "空串必须回退生成");
        assert!(
            !is_valid_request_id(&"x".repeat(129)),
            "超 128 必须回退生成"
        );
        assert!(
            !is_valid_request_id("bad\r\nid"),
            "CRLF 进日志是日志伪造注入面"
        );
        assert!(!is_valid_request_id("空 格"), "非可见 ASCII 回退生成");
    }

    #[tokio::test]
    async fn request_id_generated_when_missing_and_echoed() {
        let response = app()
            .oneshot(
                Request::builder()
                    .uri("/api/v1/health")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(response.status(), 200);
        let value = response
            .headers()
            .get("x-request-id")
            .and_then(|v| v.to_str().ok())
            .unwrap_or_default();
        assert!(!value.is_empty(), "缺头必须生成并回显");
        assert!(is_valid_request_id(value));
    }

    #[tokio::test]
    async fn request_id_passthrough_valid_and_regenerated_for_invalid() {
        // 合法透传原值
        let response = app()
            .oneshot(
                Request::builder()
                    .uri("/api/v1/health")
                    .header("x-request-id", "trace-abc-123")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(
            response
                .headers()
                .get("x-request-id")
                .and_then(|v| v.to_str().ok()),
            Some("trace-abc-123"),
            "合法头必须原样透传回显",
        );
        // 非法形态 → 生成新值（≠传入值）。CRLF 形态在 http crate 构造期即拒
        //（InvalidHeaderValue，进不了中间件）——注入面由 validity 纯函数测试
        // 钉住；此处用「含空格」「超长」两种能真实进到中间件的非法形态。
        let response = app()
            .oneshot(
                Request::builder()
                    .uri("/api/v1/health")
                    .header("x-request-id", "bad id with spaces")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        let echoed = response
            .headers()
            .get("x-request-id")
            .and_then(|v| v.to_str().ok())
            .unwrap_or_default();
        assert_ne!(echoed, "bad id with spaces");
        assert!(is_valid_request_id(echoed), "生成值必须自体合法");

        let response = app()
            .oneshot(
                Request::builder()
                    .uri("/api/v1/health")
                    .header("x-request-id", "x".repeat(200))
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        let echoed = response
            .headers()
            .get("x-request-id")
            .and_then(|v| v.to_str().ok())
            .unwrap_or_default();
        assert_ne!(echoed, "x".repeat(200), "超长头必须回退生成");
    }

    #[tokio::test]
    async fn request_id_echoed_on_404_and_logs_failure_line() {
        // 404 面（layer 外层覆盖）同样回显关联号——排障时未知路径可查。
        let response = app()
            .oneshot(
                Request::builder()
                    .uri("/api/v1/definitely-not-a-route")
                    .header("x-request-id", "lookup-me-404")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(response.status(), 404);
        assert_eq!(
            response
                .headers()
                .get("x-request-id")
                .and_then(|v| v.to_str().ok()),
            Some("lookup-me-404"),
        );
    }

    // ── 1737 号：关联号挂载面勘误——覆盖面必须在**组合出口**上钉 ──────────
    //
    // 1732 的四个测试只打 `router()`（5 个工具端点），对「books 域 / events /
    // 未路由 404 / 回环守卫 403 有没有关联号」零覆盖——axum `Router::layer`
    // 只覆盖调用时已存在的路由：挂在 base `router()` 上的中间件罩不住之后
    // 追加的路由，生产组合里全部缺失却恒绿。以下用例全部经公开组合出口。

    use crate::llm::agent_router::{AgentRouter, LlmEndpointConfig};
    use crate::server::audit_route::AuditRuntime;
    use crate::server::books_routes::BooksRuntime;
    use crate::server::loopback_guard::LoopbackGuardConfig;
    use crate::state::manager::StateManager;

    fn request_id_of(response: &axum::response::Response) -> Option<String> {
        response
            .headers()
            .get("x-request-id")
            .and_then(|v| v.to_str().ok())
            .map(str::to_string)
    }

    /// books 域全量运行时夹具（与 project_config_routes 测试同构；LLM 端点
    /// 指向不可达回环口——本组只打读面，零模型调用）。
    fn books_parts(
        root: &std::path::Path,
    ) -> (
        std::sync::Arc<sse::BroadcastHub>,
        WriteNextRuntime,
        AuditRuntime,
        BooksRuntime,
    ) {
        let hub = std::sync::Arc::new(sse::BroadcastHub::new());
        let state = std::sync::Arc::new(StateManager::new(root.to_path_buf()));
        let endpoint = LlmEndpointConfig {
            context_window_tokens: 128_000,
            base_url: "http://127.0.0.1:9".to_string(),
            api_key: String::new(),
            model: "default".to_string(),
            max_tokens: 8192,
            extra_headers: Default::default(),
        };
        let books = BooksRuntime {
            hub: hub.clone(),
            state,
            router: std::sync::Arc::new(AgentRouter::new(endpoint, Default::default())),
            builtin_genres_dir: std::path::PathBuf::from("assets/genres"),
            revision_gate: crate::pipeline::merged_audit::RevisionGate::default(),
        };
        let audit = AuditRuntime {
            hub: hub.clone(),
            state: books.state.clone(),
            router: books.router.clone(),
            builtin_genres_dir: books.builtin_genres_dir.clone(),
        };
        let runner: WriteNextRunner =
            std::sync::Arc::new(|_, _, _, _, _, _| Box::pin(async { Err("unused".to_string()) }));
        let write_next = WriteNextRuntime {
            hub: books.hub.clone(),
            state: books.state.clone(),
            runner,
            project_root: root.to_path_buf(),
        };
        (hub, write_next, audit, books)
    }

    fn test_state() -> AppState {
        AppState {
            version: "0.0.1-test".into(),
        }
    }

    async fn get_with_request_id(
        app: &Router,
        uri: &str,
        request_id: Option<&str>,
    ) -> axum::response::Response {
        let mut builder = Request::builder().uri(uri);
        if let Some(id) = request_id {
            builder = builder.header("x-request-id", id);
        }
        app.clone()
            .oneshot(builder.body(Body::empty()).unwrap())
            .await
            .unwrap()
    }

    /// 经 `router_books` 出口：books 域 200 / books 域 404 / 未路由 404 全部
    /// 回显关联号（1732 时全部缺失）。
    #[tokio::test]
    async fn request_id_covers_books_domain_via_router_books_exit() {
        let root = tempfile::tempdir().unwrap();
        let (hub, write_next, audit, books) = books_parts(root.path());
        let app = router_books(test_state(), hub, write_next, audit, books);

        let response = get_with_request_id(&app, "/api/v1/books", Some("books-trace-1")).await;
        assert_eq!(response.status(), 200);
        assert_eq!(
            request_id_of(&response).as_deref(),
            Some("books-trace-1"),
            "books 域路由必须原样透传关联号"
        );
        let response = get_with_request_id(&app, "/api/v1/books", None).await;
        let generated = request_id_of(&response).expect("books 域缺头必须生成并回显");
        assert!(
            is_valid_request_id(&generated),
            "生成值自体合法: {generated}"
        );

        for uri in [
            "/api/v1/books/does-not-exist",
            "/api/v1/definitely-not-a-route",
        ] {
            let response = get_with_request_id(&app, uri, Some("books-404")).await;
            assert_eq!(response.status(), 404, "{uri}");
            assert_eq!(
                request_id_of(&response).as_deref(),
                Some("books-404"),
                "{uri}：失败面同样回显"
            );
        }
    }

    /// 经 `router_books` 出口：SSE 流（`/api/v1/events`，1734 号起连接建立即写
    /// `ping` + `stream:anchor`）——响应头在流体建立时返回、不随流保持；关联号
    /// 在头部即回显，中间件不改变流式响应形态与缓存头，流照常出首帧。
    /// 此前仅以真二进制探针为证（1737 号记录 ⑦），本测把引擎腿 SSE 轴钉进自动化。
    #[tokio::test]
    async fn request_id_covers_sse_events_stream_via_router_books_exit() {
        let root = tempfile::tempdir().unwrap();
        let (hub, write_next, audit, books) = books_parts(root.path());
        let app = router_books(test_state(), hub, write_next, audit, books);

        let response = get_with_request_id(&app, "/api/v1/events", Some("sse-trace")).await;
        assert_eq!(response.status(), 200);
        assert_eq!(
            response
                .headers()
                .get("content-type")
                .and_then(|v| v.to_str().ok()),
            Some("text/event-stream"),
            "中间件不得改变流式响应形态"
        );
        assert_eq!(
            response
                .headers()
                .get("cache-control")
                .and_then(|v| v.to_str().ok()),
            Some("no-store"),
            "SSE 响应沿 api_no_store 统一 no-store（Sse 自设的 no-cache 被覆盖）"
        );
        assert_eq!(
            request_id_of(&response).as_deref(),
            Some("sse-trace"),
            "SSE 面须回显关联号"
        );
        // 流照常出首帧（ping 先行），读到即丢弃——连接随之结束，oneshot 不挂。
        let mut stream = response.into_body().into_data_stream();
        use futures_util::StreamExt;
        let first = tokio::time::timeout(std::time::Duration::from_secs(5), stream.next())
            .await
            .expect("SSE 首帧 5s 内到达")
            .expect("SSE 流未产出任何帧")
            .expect("SSE 帧读取失败");
        let text = String::from_utf8_lossy(&first[..]);
        assert!(text.contains("event: ping"), "首帧应为 ping：{text}");
        drop(stream);
    }

    /// 失败日志行：经生产出口同一失败请求**恰一行**且字段齐全；回环守卫 403
    /// 同样留行；成功面零行。
    ///
    /// 捕获面见 `test_request_log_capture`（进程级最小订阅器——线程作用域
    /// `with_default` 在并行测试里不可靠：tracing 的 callsite interest 是进程级
    /// 缓存，别的测试线程先命中同一 callsite 且当时无订阅器 → 缓存成 Never，
    /// 此后任何线程的作用域订阅器都收不到）。
    #[tokio::test]
    async fn request_failure_logs_exactly_one_line_through_production_exit() {
        let lines = test_request_log_capture::install();

        let root = tempfile::tempdir().unwrap();
        let (hub, write_next, audit, books) = books_parts(root.path());
        // 生产出口（与 bin 同一调用；无静态面——静态面另有专测）。
        let app = static_routes::router_books_with_static(
            test_state(),
            hub,
            write_next,
            audit,
            books,
            None,
            LoopbackGuardConfig::default(),
        );

        // books 域 404
        let response =
            get_with_request_id(&app, "/api/v1/books/does-not-exist", Some("once-only-42")).await;
        assert_eq!(response.status(), 404);
        assert_eq!(request_id_of(&response).as_deref(), Some("once-only-42"));
        // base 工具端点 400（钉「base 路由在组合出口里不被重复挂载」）
        let response = app
            .clone()
            .oneshot(
                Request::builder()
                    .method(Method::POST)
                    .uri("/api/v1/utils/count-length")
                    .header("content-type", "application/json")
                    .header("x-request-id", "base-once-7")
                    .body(Body::from("not-json"))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(response.status(), 400);
        assert_eq!(request_id_of(&response).as_deref(), Some("base-once-7"));
        // 回环守卫 403 拒收面：关联号在守卫之外才罩得住
        let response = app
            .clone()
            .oneshot(
                Request::builder()
                    .uri("/api/v1/books")
                    .header("origin", "http://evil.example")
                    .header("x-request-id", "guard-403")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(response.status(), 403);
        assert_eq!(request_id_of(&response).as_deref(), Some("guard-403"));
        // 成功面：不记访问日志
        let response = get_with_request_id(&app, "/api/v1/books", Some("quiet-200")).await;
        assert_eq!(response.status(), 200);

        let lines = lines.lock().unwrap().clone();
        for (marker, expected_path, expected_status) in [
            ("once-only-42", "/api/v1/books/does-not-exist", 404u16),
            ("base-once-7", "/api/v1/utils/count-length", 400),
            ("guard-403", "/api/v1/books", 403),
        ] {
            let mine: Vec<&String> = lines.iter().filter(|l| l.contains(marker)).collect();
            assert_eq!(
                mine.len(),
                1,
                "{marker}：同一失败请求恰一行（重复挂载=两行）。全部捕获行: {lines:?}"
            );
            let line = mine[0];
            assert!(
                line.starts_with("request failed "),
                "{marker}：事件名须为 request failed: {line}"
            );
            for field in [
                &format!("request_id={marker}"),
                "method=",
                &format!("path={expected_path}"),
                &format!("status={expected_status}"),
                "duration_ms=",
            ] {
                assert!(
                    line.contains(field),
                    "{marker}：日志行缺字段 {field:?}: {line}"
                );
            }
        }
        assert!(
            lines.iter().all(|l| !l.contains("quiet-200")),
            "成功面零访问日志行: {lines:?}"
        );
    }

    /// 经生产出口 + 静态面：静态资源 / SPA 回退接管的未路由 API 404 / 页面
    /// 路径全部回显（静态面在 `router_books` 之后合并，必须被最外层罩住）。
    #[tokio::test]
    async fn request_id_covers_static_face_and_spa_fallback() {
        let root = tempfile::tempdir().unwrap();
        let static_dir = tempfile::tempdir().unwrap();
        std::fs::write(
            static_dir.path().join("index.html"),
            "<!doctype html><title>t</title>",
        )
        .unwrap();
        let (hub, write_next, audit, books) = books_parts(root.path());
        let app = static_routes::router_books_with_static(
            test_state(),
            hub,
            write_next,
            audit,
            books,
            Some(static_dir.path().to_path_buf()),
            LoopbackGuardConfig::default(),
        );
        for (uri, expected_status, marker) in [
            ("/", 200u16, "index-1"),
            ("/api/v1/definitely-not-a-route", 404, "spa-404"),
            ("/some/page", 200, "spa-page"),
        ] {
            let response = get_with_request_id(&app, uri, Some(marker)).await;
            assert_eq!(response.status(), expected_status, "{uri}");
            assert_eq!(request_id_of(&response).as_deref(), Some(marker), "{uri}");
        }
    }

    /// 1737 号：分配面契约——透传路径相对「同结构基线」零新增分配；生成路径
    /// 恰多一次（响应头值自持 36 字节 UUID 文本）。基线 = 同一中间件去掉
    /// 「取号」后的全部成本（同结构、同样做一次 x-request-id 头插入），两路都
    /// 在单线程运行时上按**本线程**分配计数比较，路由/handler 自身噪声抵消。
    ///
    /// 请求头值按**网络路径形态**构造（共享缓冲切片 = hyper 解析产物的形态）：
    /// bytes 1.12 无内联形态，`HeaderValue::from_str` 这类 Vec 来源的首次克隆
    /// 会做一次共享提升分配——那是 `Request::builder` 夹具的形态，不是线上请求。
    #[test]
    fn request_id_middleware_allocation_profile() {
        use axum::middleware::Next;

        async fn baseline_insert(
            req: axum::extract::Request,
            next: Next,
        ) -> axum::response::Response {
            let mut response = next.run(req).await;
            response.headers_mut().insert(
                &X_REQUEST_ID,
                axum::http::HeaderValue::from_static("baseline-id"),
            );
            response
        }
        // 最小服务用 fallback 而非注册根路径：route-parity 守卫按文本扫本文件
        // 的路由注册（路径字面量，注释里的同形文本同样会被抓），测试专用的
        // 根路径会被当成 Rust 独有路由。
        let plain = || Router::new().fallback(|| async { "ok" });
        let baseline = plain().layer(axum::middleware::from_fn(baseline_insert));
        let real = with_request_id(plain());

        let runtime = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap();
        let send = |app: &Router, request_id: Option<&'static str>| {
            let mut builder = Request::builder().uri("/");
            if let Some(id) = request_id {
                builder = builder.header(
                    "x-request-id",
                    axum::http::HeaderValue::from_maybe_shared(axum::body::Bytes::from_static(
                        id.as_bytes(),
                    ))
                    .expect("visible ASCII request id"),
                );
            }
            runtime.block_on(async {
                let response = app
                    .clone()
                    .oneshot(builder.body(Body::empty()).unwrap())
                    .await
                    .unwrap();
                std::hint::black_box(&response);
                response.status().as_u16()
            })
        };
        // 预热：首次调用的一次性分配（运行时线程上下文、随机源惰性初始化）
        // 不计入比较。
        for _ in 0..16 {
            send(&baseline, Some("warm"));
            send(&baseline, None);
            send(&real, Some("warm"));
            send(&real, None);
        }
        // 透传 vs 基线：两者请求都带 x-request-id 头（请求构造成本对齐）。
        let (status, baseline_allocs) =
            test_alloc_probe::measure(|| send(&baseline, Some("compare-id")));
        assert_eq!(status, 200);
        let (status, passthrough_allocs) =
            test_alloc_probe::measure(|| send(&real, Some("compare-id")));
        assert_eq!(status, 200);
        assert_eq!(
            passthrough_allocs, baseline_allocs,
            "透传路径相对基线不得新增分配（基线 {baseline_allocs} / 透传 {passthrough_allocs}）"
        );
        // 生成 vs 基线：两者请求都不带 x-request-id 头（请求构造成本对齐）。
        let (status, baseline_allocs) = test_alloc_probe::measure(|| send(&baseline, None));
        assert_eq!(status, 200);
        let (status, generated_allocs) = test_alloc_probe::measure(|| send(&real, None));
        assert_eq!(status, 200);
        assert_eq!(
            generated_allocs, baseline_allocs + 1,
            "生成路径恰多一次分配（头值自持 UUID 文本；基线 {baseline_allocs} / 生成 {generated_allocs}）"
        );
    }

    /// 555 号：debug/tools 端点活体投影——全表按名称去重 33 唯一名（973 号
    /// revise_paragraph 入册；书层遮蔽项目层同款，与 find() 分发语义同构）、
    /// 声明序、哈希稳定、camelCase 键面。
    #[tokio::test]
    async fn debug_tools_projects_full_registry() {
        let resp = app()
            .oneshot(
                Request::builder()
                    .uri("/api/v1/debug/tools")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(resp.status(), StatusCode::OK);
        let body = body_string(resp.into_body()).await;
        let entries: Vec<serde_json::Value> = serde_json::from_str(&body).unwrap();
        assert_eq!(
            entries.len(),
            33,
            "书会话有效目录（36 注册去重 33 唯一名，973 号 +1）"
        );
        assert_eq!(
            entries[0]["name"], "set_world_anchor",
            "声明序 = 分发链序首族首件"
        );
        assert!(
            entries[0]["parametersSha256"].as_str().unwrap().len() == 64,
            "sha256 hex；camelCase 键面（与 TS 条目同名同形，差分器对照数据源）"
        );
        // R39：全目录过三段管线（恒 true，加法超集字段）。
        assert_eq!(entries[0]["pipeline"], true, "R39 管线标记");
        assert!(
            entries.iter().all(|e| e["pipeline"] == true),
            "33 条全量管线标记"
        );
        let names: Vec<&str> = entries.iter().filter_map(|e| e["name"].as_str()).collect();
        assert!(names.contains(&"read") && names.contains(&"ingest_material"));
        // 973 号：revise_paragraph 入册（翻译修订代理面）。
        assert!(names.contains(&"revise_paragraph"), "{:?}", names);
        // 去重：名称集无重复；read 条目 = 书层投影（描述含 book，非项目层同款）
        let mut sorted = names.clone();
        sorted.sort_unstable();
        sorted.dedup();
        assert_eq!(sorted.len(), names.len(), "去重投影无重名");
        let read = entries.iter().find(|e| e["name"] == "read").unwrap();
        assert!(
            read["description"].as_str().unwrap().contains("book"),
            "read 保书层首现（find() 遮蔽语义同构）"
        );
    }

    /// R41/563 号：context-meter 端点——留痕会话回快照、未知会话 404、
    /// 缺参 400；快照 camelCase 键面（TS 消费同形）。
    #[tokio::test]
    async fn context_meter_serves_last_turn_snapshot() {
        let seed = crate::utils::token_meter::TokenMeterSnapshot {
            model: Some("test-model".into()),
            heuristic_tokens: 100,
            anchored_tokens: 150,
            tokens: 150,
            anchor_valid: true,
            source: "usage",
            coverage: 1.0,
            input_window: 128_000,
            over_window: false,
            surface_nodes: 25,
        };
        crate::server::agent_route::context_meter_registry()
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .push(("meter-test-session".into(), seed));

        let resp = app()
            .oneshot(
                Request::builder()
                    .uri("/api/v1/context-meter?sessionId=meter-test-session")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(resp.status(), StatusCode::OK);
        let body = body_string(resp.into_body()).await;
        let snap: serde_json::Value = serde_json::from_str(&body).unwrap();
        assert_eq!(snap["model"], "test-model");
        assert_eq!(snap["heuristicTokens"], 100, "camelCase 键面");
        assert_eq!(snap["anchoredTokens"], 150);
        assert_eq!(snap["tokens"], 150);
        assert_eq!(snap["anchorValid"], true);
        assert_eq!(snap["source"], "usage");
        assert_eq!(snap["inputWindow"], 128_000);
        assert_eq!(snap["overWindow"], false);
        assert_eq!(snap["surfaceNodes"], 25);

        let resp = app()
            .oneshot(
                Request::builder()
                    .uri("/api/v1/context-meter?sessionId=unknown-session")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(resp.status(), StatusCode::NOT_FOUND);

        let resp = app()
            .oneshot(
                Request::builder()
                    .uri("/api/v1/context-meter")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(resp.status(), StatusCode::BAD_REQUEST);

        // 清理注册表（全局态，防跨测试污染）。
        crate::server::agent_route::context_meter_registry()
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .retain(|(id, _)| id != "meter-test-session");
    }

    #[tokio::test]
    async fn health_ok() {
        let resp = app()
            .oneshot(
                Request::builder()
                    .uri("/api/v1/health")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(resp.status(), StatusCode::OK);
        let body = body_string(resp.into_body()).await;
        assert!(body.contains(r#""ok":true"#));
        assert!(body.contains("0.0.1-test"));
        assert!(
            body.contains(r#""backend":"rust-engine""#),
            "170 号：应答应含后端标识"
        );
    }

    /// 445 号：API 响应统一 no-store——防浏览器启发式缓存跨会话陈旧遥测
    /// （RunLogPanel 间歇消失实测机制）。
    #[tokio::test]
    async fn api_responses_carry_no_store() {
        let resp = app()
            .oneshot(
                Request::builder()
                    .uri("/api/v1/health")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(
            resp.headers()
                .get(axum::http::header::CACHE_CONTROL)
                .map(|v| v.to_str().unwrap()),
            Some("no-store")
        );
    }

    #[tokio::test]
    async fn cors_layer_reflects_loopback_origins_only() {
        use axum::http::HeaderValue;
        let app = router(AppState {
            version: "0.0.1-test".into(),
        })
        .layer(sidecar_cors_layer());

        // 回环 Origin（端口不限）：ACAO 反射请求 Origin（173 号）。
        for origin in [
            "http://localhost:5173",
            "http://127.0.0.1:7788",
            "tauri://localhost",
        ] {
            let response = app
                .clone()
                .oneshot(
                    Request::builder()
                        .uri("/api/v1/health")
                        .header("origin", origin)
                        .body(Body::empty())
                        .unwrap(),
                )
                .await
                .unwrap();
            assert_eq!(response.status().as_u16(), 200, "{origin}");
            assert_eq!(
                response.headers().get("access-control-allow-origin"),
                Some(&HeaderValue::from_str(origin).unwrap()),
                "{origin} 应反射"
            );
        }

        // 远端 Origin：不发 ACAO（守卫缺位时本层兜底不放大；bin 装配下守卫
        // 会先行 403——本用例锁定纯 CORS 层语义）。
        for origin in ["http://duel.local", "null"] {
            let response = app
                .clone()
                .oneshot(
                    Request::builder()
                        .uri("/api/v1/health")
                        .header("origin", origin)
                        .body(Body::empty())
                        .unwrap(),
                )
                .await
                .unwrap();
            assert_eq!(response.status().as_u16(), 200, "{origin}");
            assert!(
                response
                    .headers()
                    .get("access-control-allow-origin")
                    .is_none(),
                "{origin} 不应发 ACAO"
            );
        }

        // 无 Origin 的普通请求：不发 ACAO（原 125 号 `*` 恒设语义废止）；
        // preflight 专属头不出现。
        let response = app
            .clone()
            .oneshot(
                Request::builder()
                    .uri("/api/v1/health")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert!(response
            .headers()
            .get("access-control-allow-origin")
            .is_none());
        assert!(response
            .headers()
            .get("access-control-allow-methods")
            .is_none());
        assert!(response
            .headers()
            .get("access-control-allow-headers")
            .is_none());

        // Preflight（回环 Origin）：短路 2xx，ACAO 反射，方法族含 POST，
        // 头镜像请求的 content-type。
        let response = app
            .clone()
            .oneshot(
                Request::builder()
                    .method("OPTIONS")
                    .uri("/api/v1/health")
                    .header("origin", "http://localhost:5173")
                    .header("access-control-request-method", "POST")
                    .header("access-control-request-headers", "content-type")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert!(response.status().is_success());
        assert_eq!(
            response.headers().get("access-control-allow-origin"),
            Some(&HeaderValue::from_static("http://localhost:5173"))
        );
        let methods = response
            .headers()
            .get("access-control-allow-methods")
            .and_then(|value| value.to_str().ok())
            .unwrap_or_default()
            .to_ascii_lowercase();
        assert!(methods.contains("post"), "方法族应含 POST: {methods}");
        assert_eq!(
            response
                .headers()
                .get("access-control-allow-headers")
                .cloned(),
            Some(HeaderValue::from_str("content-type").unwrap())
        );

        // Preflight（远端 Origin）：tower-http 仍 200 但不发 ACAO——浏览器
        // 以无 ACAO 拒绝（与 Hono 204 无 ACAO 同效）。
        let response = app
            .oneshot(
                Request::builder()
                    .method("OPTIONS")
                    .uri("/api/v1/health")
                    .header("origin", "http://duel.local")
                    .header("access-control-request-method", "POST")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert!(response.status().is_success());
        assert!(response
            .headers()
            .get("access-control-allow-origin")
            .is_none());
    }

    #[tokio::test]
    async fn cors_layer_extra_origins_reflected() {
        use axum::http::HeaderValue;
        let app = router(AppState {
            version: "0.0.1-test".into(),
        })
        .layer(sidecar_cors_layer_with_extras(vec![
            "https://embed.example".into(),
        ]));

        // env 白名单（非回环）命中：同样反射（与守卫白名单同源共享）。
        let response = app
            .clone()
            .oneshot(
                Request::builder()
                    .uri("/api/v1/health")
                    .header("origin", "https://embed.example")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(response.status().as_u16(), 200);
        assert_eq!(
            response.headers().get("access-control-allow-origin"),
            Some(&HeaderValue::from_static("https://embed.example"))
        );

        // 白名单前缀相近但不精确命中：不反射。
        let response = app
            .oneshot(
                Request::builder()
                    .uri("/api/v1/health")
                    .header("origin", "https://embed.example.evil")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert!(response
            .headers()
            .get("access-control-allow-origin")
            .is_none());
    }

    #[tokio::test]
    async fn derive_book_id_endpoint() {
        let req = Request::builder()
            .method(Method::POST)
            .uri("/api/v1/utils/derive-book-id")
            .header("content-type", "application/json")
            .body(Body::from(r#"{"title":" Harbor: Ledger! "}"#))
            .unwrap();
        let resp = app().oneshot(req).await.unwrap();
        assert_eq!(resp.status(), StatusCode::OK);
        let body = body_string(resp.into_body()).await;
        assert!(body.contains(r#""id":"harbor-ledger""#), "实际: {body}");
    }

    #[tokio::test]
    async fn count_length_zh() {
        let req = Request::builder()
            .method(Method::POST)
            .uri("/api/v1/utils/count-length")
            .header("content-type", "application/json")
            .body(Body::from(r#"{"content":"正文内容。","mode":"zh_chars"}"#))
            .unwrap();
        let resp = app().oneshot(req).await.unwrap();
        assert_eq!(resp.status(), StatusCode::OK);
        let body = body_string(resp.into_body()).await;
        assert!(body.contains(r#""count":5"#), "实际: {body}");
    }

    #[tokio::test]
    async fn count_length_bad_mode_rejected() {
        let req = Request::builder()
            .method(Method::POST)
            .uri("/api/v1/utils/count-length")
            .header("content-type", "application/json")
            .body(Body::from(r#"{"content":"x","mode":"bogus"}"#))
            .unwrap();
        let resp = app().oneshot(req).await.unwrap();
        assert_eq!(resp.status(), StatusCode::BAD_REQUEST);
    }

    #[tokio::test]
    async fn cap_context_endpoint() {
        let req = Request::builder()
            .method(Method::POST)
            .uri("/api/v1/utils/cap-context")
            .header("content-type", "application/json")
            .body(Body::from(
                r#"{"content":"short","label":"x","maxChars":100}"#,
            ))
            .unwrap();
        let resp = app().oneshot(req).await.unwrap();
        assert_eq!(resp.status(), StatusCode::OK);
        let body = body_string(resp.into_body()).await;
        assert!(body.contains("short")); // 短内容不截断
    }

    /// 1767 号（axum 0.8 升级）：OptionalJson 宽容契约——带 content-type 但空
    /// body / 畸形 JSON / 缺 content-type 均返回 None 而非 axum 0.8 默认 400
    /// 纯文本 rejection，对齐 TS `c.req.json().catch(() => ({}))`。
    #[tokio::test]
    async fn optional_json_tolerates_missing_empty_and_malformed_bodies() {
        let mini = Router::new().route(
            "/probe",
            post(|body: OptionalJson<serde_json::Value>| async move {
                match body.into_inner() {
                    Some(v) => format!("some:{v}"),
                    None => "none".to_string(),
                }
            }),
        );
        for (content_type, raw, expected) in [
            (Some("application/json"), r#"{"ok":1}"#, r#"some:{"ok":1}"#),
            (Some("application/json"), "", "none"),
            (Some("application/json"), "{not-json", "none"),
            (None, r#"{"ok":1}"#, "none"),
        ] {
            let mut builder = Request::builder().method(Method::POST).uri("/probe");
            if let Some(ct) = content_type {
                builder = builder.header("content-type", ct);
            }
            let resp = mini
                .clone()
                .oneshot(builder.body(Body::from(raw)).unwrap())
                .await
                .unwrap();
            assert_eq!(
                resp.status(),
                StatusCode::OK,
                "raw={raw:?} ct={content_type:?}"
            );
            assert_eq!(body_string(resp.into_body()).await, expected);
        }
    }

    // 静态断言 AppState: Clone（router with_state 需要）
    #[test]
    fn app_state_is_clone() {
        fn assert_clone<T: Clone>() {}
        assert_clone::<AppState>();
    }
}
