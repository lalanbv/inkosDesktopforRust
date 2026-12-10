//! inkos-engine-server —— 独立 HTTP bin（strangler 切换面宿主）。
//!
//! 装配 `router_books` 全量路由：utility 端点 + SSE（/api/v1/events）+
//! write-next（POST /api/v1/books/:id/write-next，九路 LLM 端口经
//! [`AgentRouter`] 真实接线——**与其余写面同源走 `effective_router`
//! 热解析**：inkos.json 服务项 + secrets 优先，配置不可用才回退
//! `INKOS_LLM_*` 启动端点；bin 不持有独立 LLM 配置路径）。
//!
//! 配置来源（环境变量，与 Node sidecar 的 env 约定对齐）：
//! - `INKOS_PROJECT_ROOT`：项目根（books/、inkos.json；默认 CWD）
//! - `INKOS_LLM_BASE_URL` / `INKOS_LLM_API_KEY` / `INKOS_LLM_MODEL`：默认端点
//! - `INKOS_LLM_MAX_TOKENS`：默认 max_tokens（默认 8192）
//! - `INKOS_PORT`：监听端口（默认 4567 = 壳层 `DEFAULT_STUDIO_PORT` 与 TS 腿
//!   studio 默认端口；壳 sidecar 路径恒显式注入，默认值只服务直跑/网页版场景）
//! - `INKOS_BUILTIN_GENRES_DIR`：内置题材目录（默认 `assets/genres`）
//! - `INKOS_STATIC_DIR`：静态前端面目录（`/assets/*` + SPA 回退；浏览器直连
//!   模式 = `packages/studio/dist`；未设时先探测可执行文件同目录 `static/`
//!   ——打包布局 `engine-rust/{inkos-engine-server, static/}` 直跑即得完整
//!   网页版面，对齐 TS 腿直跑恒挂 dist；两处都无才退为纯 API）
//! - R70 诊断日志：`INKOS_LOG`（级别 env-filter，缺省 `info`）、
//!   `INKOS_LOG_FORMAT=json`（逐行 JSON）、`INKOS_LOG_MAX_BYTES`（单文件
//!   上限，缺省 8 MiB）、`INKOS_LOG_RETAIN_DAYS`（保留期，缺省 14 天）、
//!   `INKOS_LOG_DIR`（落点覆盖；缺省 `{INKOS_PROJECT_ROOT}/.inkos/logs`，
//!   根与目录都未设则不落盘——eprintln 兜底仍在）
//!
//! agent 覆盖表暂经 env 前缀扩展（`INKOS_AGENT_<NAME>_MODEL`），完整
//! model-overrides 配置面随 project 配置端点接线（备案）。

use std::collections::HashMap;
use std::future::IntoFuture;
use std::sync::Arc;

use inkos_engine::llm::agent_router::{AgentOverride, AgentRouter, LlmEndpointConfig};
use inkos_engine::pipeline::write_next::write_next_chapter;
use inkos_engine::server::sse::BroadcastHub;
use inkos_engine::server::{AppState, WriteNextRuntime};
use inkos_engine::state::manager::StateManager;

fn env(key: &str, default: &str) -> String {
    std::env::var(key).unwrap_or_else(|_| default.to_string())
}

/// agent 名（覆盖表键）。
const AGENTS: &[&str] = &[
    "writer",
    "planner",
    "composer",
    "reviser",
    "auditor",
    "chapter-analyzer",
    "state-validator",
    "writer-settler",
];

/// R60 第三批/1685 号：装配带根——`main` 在 bind 之前跑启动清扫时用同一个
/// project_root，不再各解析一遍 env。
fn build_router_with_root(project_root: &std::path::Path) -> (axum::Router, Arc<BroadcastHub>) {
    let project_root = project_root.to_path_buf();
    let env_model = env("INKOS_LLM_MODEL", "default");
    // 441 号：上下文窗口镜像 TS 模型卡缺省（内建卡查不到 → 128k）；
    // INKOS_LLM_CONTEXT_WINDOW 显式覆盖（直启路径无 inkos.json 服务卡的等价通道）。
    let context_window = std::env::var("INKOS_LLM_CONTEXT_WINDOW")
        .ok()
        .and_then(|v| v.parse::<u64>().ok())
        .unwrap_or_else(|| inkos_engine::llm::lookup::builtin_context_window("custom", &env_model));
    let default = LlmEndpointConfig {
        // 1669 号：缺省=未配置哨兵（常量与前置检查同源，勿各写各的字面量）。
        base_url: env(
            "INKOS_LLM_BASE_URL",
            inkos_engine::llm::agent_router::LLM_UNCONFIGURED_BASE_URL,
        ),
        api_key: env("INKOS_LLM_API_KEY", ""),
        model: env_model,
        max_tokens: env("INKOS_LLM_MAX_TOKENS", "8192").parse().unwrap_or(8192),
        extra_headers: HashMap::new(),
        context_window_tokens: context_window,
    };

    let mut overrides: HashMap<String, AgentOverride> = HashMap::new();
    for agent in AGENTS {
        let model = std::env::var(format!(
            "INKOS_AGENT_{}_MODEL",
            agent.to_uppercase().replace('-', "_")
        ))
        .ok();
        let base_url = std::env::var(format!(
            "INKOS_AGENT_{}_BASE_URL",
            agent.to_uppercase().replace('-', "_")
        ))
        .ok();
        let api_key = std::env::var(format!(
            "INKOS_AGENT_{}_API_KEY",
            agent.to_uppercase().replace('-', "_")
        ))
        .ok();
        let max_tokens = std::env::var(format!(
            "INKOS_AGENT_{}_MAX_TOKENS",
            agent.to_uppercase().replace('-', "_")
        ))
        .ok()
        .and_then(|v| v.parse().ok());
        if model.is_some() || base_url.is_some() || api_key.is_some() || max_tokens.is_some() {
            overrides.insert(
                (*agent).to_string(),
                AgentOverride {
                    model,
                    base_url,
                    api_key,
                    max_tokens,
                },
            );
        }
    }

    // INKOS_LLM_API_FORMAT（106 号）/ INKOS_LLM_STREAM（108 号；TS parseBoolean：
    // "true"/"1"/"yes" → 流式，其余已设值 → 非流式，未设 → 缺省流式）。
    let env_stream = std::env::var("INKOS_LLM_STREAM")
        .ok()
        .map(|value| value == "true" || value == "1" || value == "yes");
    let router = AgentRouter::new(default, overrides)
        .with_api_format(match std::env::var("INKOS_LLM_API_FORMAT").as_deref() {
            Ok("responses") => inkos_engine::llm::providers::TransportApiFormat::Responses,
            _ => inkos_engine::llm::providers::TransportApiFormat::Chat,
        })
        .with_stream(env_stream);
    let state = Arc::new(StateManager::new(project_root.clone()));
    let hub = Arc::new(BroadcastHub::new());
    // BooksRuntime 先建：write-next runner 复用其 effective_router 热解析
    // （inkos.json 服务项 + secrets 优先，配置不可用回退上面的启动 env router
    // ——与其余写面端点同源，bin 不再持有独立配置路径）。
    let builtin_genres_dir =
        std::path::PathBuf::from(env("INKOS_BUILTIN_GENRES_DIR", "assets/genres"));
    let books = inkos_engine::server::books_routes::BooksRuntime {
        hub: hub.clone(),
        state: state.clone(),
        router: std::sync::Arc::new(router.clone()),
        builtin_genres_dir: builtin_genres_dir.clone(),
        revision_gate: inkos_engine::pipeline::merged_audit::RevisionGate::parse(
            std::env::var("INKOS_REVISION_GATE").ok().as_deref(),
        ),
    };

    // runner：九路端口经共享装配（build_write_next_agents/ctx）+ 44 号全周期
    // 审计器挂有效 router（write_next_chapter 内 for_chapter 按章重绑）。
    let runner_books = books.clone();
    let runner: inkos_engine::server::WriteNextRunner = Arc::new(
        move |state, book_id, word_count, temperature, abort, context| {
            let books = runner_books.clone();
            Box::pin(async move {
                // 202 号：owned 装配（write_next_assembly 宏适合直接调用，此
                // 处需填 full_auditor，手写展开同构）。
                let agent_ports =
                    inkos_engine::server::books_routes::WriteNextAgentPorts::build(&books).await;
                let settler = agent_ports.settler(0);
                let mut agents = agent_ports.agents(&settler);
                agents.full_auditor = Some(inkos_engine::llm::agent_router::FullCycleAuditor {
                    router: books.effective_router().await,
                    project_root: books.state.project_root().to_path_buf(),
                    builtin_genres_dir: books.builtin_genres_dir.clone(),
                    book_dir: books.state.project_root().join("books").join(&book_id),
                    chapter_number: 0, // for_chapter 按章重绑
                    genre: String::new(),
                });
                let ports = inkos_engine::server::books_routes::WriteNextPorts::build(&books).await;
                let ctx = ports.ctx();
                // 126 号：事件化配置（context:compression 广播）——与其余写面
                // 同源；175 号：注入 stop 端点置位的中止句柄（阶段边界生效）。
                let mut config =
                    inkos_engine::server::books_routes::write_next_config_with_events(&books).await;
                config.abort = Some(abort);
                write_next_chapter(
                    &state,
                    &agents,
                    &ctx,
                    &config,
                    &book_id,
                    word_count,
                    temperature,
                    context.as_deref(),
                )
                .await
                .map_err(|e| e.to_string())
            })
        },
    );
    let runtime = WriteNextRuntime {
        hub: hub.clone(),
        state: state.clone(),
        runner,
        project_root: project_root.clone(),
    };
    let audit = inkos_engine::server::audit_route::AuditRuntime {
        hub: hub.clone(),
        state: state.clone(),
        router: std::sync::Arc::new(router.clone()),
        builtin_genres_dir,
    };
    // 静态前端面（124 号）：INKOS_STATIC_DIR 指向前端产物目录（浏览器直连
    // 模式 = packages/studio/dist）；未设为纯 API 服务（Tauri 壳内嵌前端）。
    // 1719 号网页版兜底：env 未设时探测可执行文件同目录 static/（打包布局
    // engine-rust/{inkos-engine-server, static/}）——直跑二进制也能得到完整
    // 网页版面，与 TS 腿直跑恒挂 dist 对齐。壳路径恒显式注入（rustbin.rs
    // env 契约）不受兜底影响；cargo 产物目录（engine-rs/target/…）无相邻
    // static/ → 保持纯 API，duel/单测零扰动。
    let static_dir = std::env::var("INKOS_STATIC_DIR")
        .ok()
        .map(std::path::PathBuf::from)
        .or_else(|| {
            let candidate = std::env::current_exe()
                .ok()
                .and_then(|exe| exe.parent().map(|dir| dir.join("static")))?;
            candidate.is_dir().then_some(candidate)
        });
    // 生产装配出口（1737 号：静态面 → CORS → 回环守卫 → 请求关联号的层序
    // 收进库函数，bin 只负责读 env 组装守卫配置——单测可按同一调用构造）。
    let app = inkos_engine::server::static_routes::router_books_with_static(
        // 编译期宏（非运行时 env()——CARGO_PKG_VERSION 仅构建期存在，
        // 运行时读取恒 miss 导致版本恒为 fallback，发布冒烟已证实）。
        AppState {
            version: env!("CARGO_PKG_VERSION").to_string(),
        },
        hub.clone(),
        runtime,
        audit,
        books,
        static_dir,
        // 回环守卫（170 号 W-A1）：`router_books` 本身不挂（duel/单测零
        // 扰动）；env：INKOS_ENGINE_LOOPBACK_GUARD=0 可一键回退旧行为。
        inkos_engine::server::loopback_guard::LoopbackGuardConfig::from_env(),
    );
    (app, hub)
}

/// 优雅停机信号链（172 号 W-B2；173 号修正超时语义）：ctrl_c / SIGTERM
/// （unix）任一到达 → 广播 `engine:shutdown` 事件 → flush 窗口（事件经
/// SSE 送出）→ 关闭全部 SSE 流（否则无限流令 graceful drain 永不完成）
/// → 武装 drain 看门狗 → 信号 future 解析，axum 停接新连接并排空在途请求。
async fn shutdown_signal(hub: Arc<BroadcastHub>) {
    let ctrl_c = async {
        let _ = tokio::signal::ctrl_c().await;
    };
    #[cfg(unix)]
    let terminate = async {
        use tokio::signal::unix::{signal, SignalKind};
        match signal(SignalKind::terminate()) {
            Ok(mut sig) => {
                sig.recv().await;
            }
            Err(_) => std::future::pending::<()>().await,
        }
    };
    #[cfg(not(unix))]
    let terminate = std::future::pending::<()>();

    tokio::select! {
        _ = ctrl_c => {},
        _ = terminate => {},
    }
    tracing::info!("shutdown signal received, notifying SSE subscribers");
    eprintln!("inkos-engine-server: shutdown signal received, notifying SSE subscribers");
    hub.broadcast(
        "engine:shutdown",
        &serde_json::json!({ "reason": "signal" }),
    );
    // flush 窗口：事件先经各 SSE 流送出（含 keep-alive 计时器下的
    // 缓冲刷新），再终结流；管道残余由流内 shutdown 分支排空兜底。
    tokio::time::sleep(std::time::Duration::from_millis(150)).await;
    hub.shutdown();
    // drain 看门狗（173 号语义修正）：172 号版把 `timeout(5s)` 包在 serve
    // 整体上——引擎启动 5 秒后即被 timeout 砍掉（sse duel 复跑暴露；短于
    // 5s 的冒烟/静态面请求从未触及）。兜底本意只锁排空段：武装后若 drain
    // 正常完成，进程先行退出、本任务随之消亡；在途请求 hang 死时 5s 强退
    // 砍连接（与原"进程退出砍连接"兜底等价）。
    tokio::spawn(async {
        tokio::time::sleep(std::time::Duration::from_secs(5)).await;
        tracing::warn!("graceful drain watchdog fired, exiting");
        eprintln!("inkos-engine-server: graceful drain watchdog fired, exiting");
        std::process::exit(0);
    });
}

#[tokio::main]
async fn main() -> Result<(), std::io::Error> {
    inkos_engine::utils::loopback_proxy::ensure_rustls_ring_provider();
    // R70：诊断日志订阅者——进程内唯一装配点（674 号：lib/bench 永不装配，
    // bench 面 callsite 兴趣恒 never、零格式化成本）。落点 {root}/.inkos/logs/。
    // 「显式根」= INKOS_PROJECT_ROOT env 存在（壳生产路径恒注入）；未注入
    // 且 INKOS_LOG_DIR 也未设 → 不落盘（duel/冒烟/开发直跑不写工作树，
    // eprintln 兜底仍在）。guard 必须命名持有到 main 结束——`let _ =`
    // 会立即 drop 丢日志。
    let root_env = std::env::var("INKOS_PROJECT_ROOT").ok();
    let project_root = std::path::PathBuf::from(root_env.clone().unwrap_or_else(|| ".".into()));
    let _diag_log_guard =
        inkos_engine::utils::diag_log::init_from_env(root_env.as_deref().map(std::path::Path::new));
    // R94 批一/1731 号：bin 入口崩溃钩子（674 号：只在 bin 装配，lib/bench
    // 永不 set_hook）——可读 crash dump 落 <root>/.inkos/diagnostics/。
    // 显式根缺失（duel/冒烟/开发直跑）不装配，不往 CWD 乱写。
    if root_env.is_some() {
        inkos_engine::utils::crash_hook::install(&project_root);
    }
    tracing::info!(
        project_root = %project_root.display(),
        "inkos-engine-server 启动"
    );
    // parent-watchdog（1459）：壳被 SIGKILL 时本进程自退（env 缺失=关闭）。
    // 置于 bind 之前——父亡时连端口都不必占。
    inkos_engine::server::parent_watchdog::spawn_from_env();
    // 1719 号：默认端口 8787 → 4567（DEFAULT_STUDIO_PORT / TS 腿 studio
    // 默认端口对齐——此前直跑引擎落 8787，浏览器按文档开 4567 恒拒绝连接；
    // 壳 sidecar 路径恒显式注入 INKOS_PORT，默认值零影响）。
    let port: u16 = env("INKOS_PORT", "4567").parse().unwrap_or(4567);
    // R60 第三批/1685 号：启动清扫——过保留期的书级条目与回滚批次自动真空删除
    //（读端点零写，1682 号定线：清空只在装配点做）。bind 之前跑完，清扫慢/失败
    // 都不占端口也不阻启动。
    let swept = inkos_engine::server::trash_routes::startup_trash_sweep(&project_root).await;
    if swept.books > 0 || swept.batches > 0 {
        // R70：eprintln 保留（终端直跑可读），tracing 同内容进诊断日志。
        tracing::info!(
            books = swept.books,
            batches = swept.batches,
            "trash sweep purged past retention"
        );
        eprintln!(
            "inkos-engine-server: trash sweep purged {} book(s), {} rollback batch(es) past retention",
            swept.books, swept.batches
        );
    }
    // R123 批二/1840 号：定时自动备份——启动补做（错过的时间点启动时补做一次，
    // 与回收站清扫同一装配点；bind 之前跑完，慢/失败都不占端口也不阻启动）+
    // 运行期整点检查任务（与补做同一执行面；tick 首响立即被消费，补做只此一次）。
    let backup_report =
        inkos_engine::server::book_backup_routes::startup_auto_book_backups(&project_root).await;
    {
        let line =
            inkos_engine::server::book_backup_routes::auto_book_backup_report_line(&backup_report);
        let failed = backup_report.outcomes.iter().any(|outcome| !outcome.ok);
        // off=默认关零噪音；no-directory/逐书失败=warn 诊断（「目录不可写降级
        // 为关闭并在诊断里说明」）；有动作且全成=info。
        if backup_report.skipped == Some("no-directory") || failed {
            tracing::warn!("{line}");
            eprintln!("inkos-engine-server: {line}");
        } else if backup_report.skipped.is_none() {
            tracing::info!("{line}");
            eprintln!("inkos-engine-server: {line}");
        }
    }
    {
        let project_root_for_tick = project_root.clone();
        tokio::spawn(async move {
            let mut tick = tokio::time::interval(std::time::Duration::from_secs(3_600));
            tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
            tick.tick().await; // interval 首响立即——启动补做已跑，此处只消费掉
            loop {
                tick.tick().await;
                let report = inkos_engine::server::book_backup_routes::startup_auto_book_backups(
                    &project_root_for_tick,
                )
                .await;
                let line =
                    inkos_engine::server::book_backup_routes::auto_book_backup_report_line(&report);
                if report.outcomes.iter().any(|outcome| !outcome.ok) {
                    tracing::warn!("{line}");
                } else if report.skipped.is_none() {
                    tracing::info!("{line}");
                }
            }
        });
    }
    let (app, hub) = build_router_with_root(&project_root);
    let listener = tokio::net::TcpListener::bind(("127.0.0.1", port)).await?;
    tracing::info!("listening on 127.0.0.1:{port}");
    eprintln!("inkos-engine-server listening on 127.0.0.1:{port}");
    let serve = axum::serve(listener, app)
        .with_graceful_shutdown(shutdown_signal(hub))
        .into_future();
    // 173 号：整体 serve 不再套 5s timeout（会变成"启动 5s 后自杀"）；
    // 排空段兜底由 shutdown_signal 末尾的看门狗承担。axum 0.7 serve 面
    // 是 IntoFuture——显式转换后 await。
    match serve.await {
        Ok(()) => Ok(()),
        Err(err) => {
            tracing::error!("serve error: {err}");
            eprintln!("inkos-engine-server: serve error: {err}");
            Err(err)
        }
    }
}
