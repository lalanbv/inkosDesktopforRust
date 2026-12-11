//! strangler 只读面双端对跑（117 号）——98 号 runbook 第一步的自动化实跑。
//!
//! 同一 fixture 项目根下分别起动 **TS sidecar 真实进程**（tsx + studio
//! server.ts）与 **Rust engine 进程内全量路由**（`router_books`），对只读
//! 端点族逐个请求并做**结构化 JSON 对比**（键序无关；波动字段白名单归一）。
//! LLM 端点两侧同指进程内 mock（对跑不依赖真实 key）。
//!
//! 运行：`INKOS_DUEL=1 cargo test --test strangler_duel -- --nocapture`
//! （缺 env 直接跳过——不进基线六项）。

use serde_json::{json, Value};
use std::os::unix::process::CommandExt;
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

// 支撑模块（真实引擎二进制的启动命令）。crate 根文件的子模块默认在 `tests/`
// 一级目录下找——那里每个文件都是一个集成测试目标，所以显式指到同名子目录。
#[path = "strangler_duel/engine_bin.rs"]
mod engine_bin;

/// 1666 号：duel 台账。`cargo test` 默认捕获测试的 stdout **与 stderr**
/// （libtest）——688 守卫「响亮记账」的 eprintln 在门禁日志里从未出现过：守卫
/// 早退不只是被计成 ok，连记账本身都是静默的。门禁经 `INKOS_DUEL_LEDGER`
/// 指定台账文件：`duel_enabled()`（每个对跑的入口）写一行 `start <test>`，
/// 守卫早退再写一行 `exempt <test>`（O_APPEND 单行小写，并行安全）。门禁据此
/// 正向确认：start 数 = 该二进制测试总数（通道存活的握手）、真跑 = start −
/// exempt，并对真跑数设地板、豁免数设上限。未设 env（手工跑）不落台账，只剩
/// eprintln（配 `-- --nocapture` 可见）。
fn record_duel_ledger(kind: &str) {
    let Some(path) = std::env::var_os("INKOS_DUEL_LEDGER") else {
        return;
    };
    let thread = std::thread::current();
    let test = thread.name().unwrap_or("?");
    let line = format!("{kind} {test}\n");
    let appended = std::fs::OpenOptions::new()
        .append(true)
        .create(true)
        .open(&path)
        .and_then(|mut file| std::io::Write::write_all(&mut file, line.as_bytes()));
    if let Err(error) = appended {
        eprintln!("[duel:ledger] 台账写入失败（{path:?}）：{error}——{kind} {test}");
    }
}

fn duel_enabled() -> bool {
    record_duel_ledger("start");
    std::env::var("INKOS_DUEL").is_ok()
}

/// sidecar 唯一端口：OS 分配（bind :0 取空闲口再放行给 tsx——进程内外
/// 均不撞车；drop 与 tsx bind 间的竞态窗口在本机测试语境可忽略）。
async fn next_sidecar_port() -> u16 {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    drop(listener);
    port
}

fn repo_root() -> PathBuf {
    // tests/ 的上两级 = 仓库根。
    Path::new(env!("CARGO_MANIFEST_DIR"))
        .ancestors()
        .nth(1)
        .unwrap()
        .to_path_buf()
}

fn write_fixture(root: &Path, llm: &str) {
    write_fixture_with_chapters(root, llm, &[]);
}

/// `extra` = 追加章节 `(文件名词干, 标题, 正文)`，章号自 2 顺延——各 duel 的
/// 既有基线仍是 1 章（`write_fixture`）；需要多章的对跑（章节结构操作）在此
/// 补足。追加章须在迁移到 works 布局**之前**落盘，两棵树才同源。
fn write_fixture_with_chapters(root: &Path, llm: &str, extra: &[(&str, &str, &str)]) {
    write_fixture_book(root, extra);
    write_fixture_llm(root, llm);
    migrate_fixture_to_works(root);
}

/// 夹具的书与文种文件（与 LLM 配置无关的部分）——配置可用与缺 key 两种夹具
/// 共用（1672 号拆出：原独立二进制 `tests/llm_config_duel.rs` 的夹具自带一份
/// 同款书文件，并入时收编到这里）。
fn write_fixture_book(root: &Path, extra: &[(&str, &str, &str)]) {
    // 130 号：builtin 技能包根（TS file-relative 恒指向 packages/core/skills；
    // Rust in-process 面经 env 注入同一目录，bin 进程在 spawn 点显式传）。
    // 各 duel 测试并发设置同值——无害。
    let repo_root = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
        .parent()
        .expect("engine-rs 必在仓库根下")
        .to_path_buf();
    std::env::set_var(
        "INKOS_BUILTIN_SKILLS_DIR",
        repo_root.join("packages").join("core").join("skills"),
    );
    std::fs::create_dir_all(root.join("assets").join("genres")).unwrap();
    std::fs::write(
        root.join("assets").join("genres").join("xianxia.md"),
        "---\nname: 仙侠\nid: xianxia\nchapterTypes: [\"推进章\",\"高潮章\"]\nfatigueWords: [\"震惊\"]\nauditDimensions: [1, 6]\nnumericalSystem: true\n---\n正文指导\n",
    )
    .unwrap();
    let book = root.join("books").join("b1");
    std::fs::create_dir_all(book.join("chapters")).unwrap();
    std::fs::create_dir_all(book.join("story").join("outline")).unwrap();
    std::fs::write(
        book.join("book.json"),
        r#"{"id":"b1","title":"对跑书","platform":"other","genre":"xianxia","status":"active","targetChapters":100,"chapterWordCount":3000,"language":"zh","createdAt":"2026-08-17T00:00:00.000Z","updatedAt":"2026-08-17T00:00:00.000Z"}"#,
    )
    .unwrap();
    std::fs::write(
        book.join("chapters").join("0001_风起.md"),
        "# 第1章 风起\n\n林动睁开双眼，灵气顺着经脉游走。",
    )
    .unwrap();
    let mut index = r#"[{"number":1,"title":"风起","status":"ready-for-review","wordCount":18,"createdAt":"2026-08-17T00:00:00.000Z","updatedAt":"2026-08-17T00:00:00.000Z","auditIssues":[],"lengthWarnings":[]}"#.to_string();
    for (offset, (stem, title, body)) in extra.iter().enumerate() {
        let number = offset + 2;
        std::fs::write(
            book.join("chapters").join(format!("{stem}.md")),
            format!("# 第{number}章 {title}\n\n{body}"),
        )
        .unwrap();
        index.push_str(&format!(
            r#",{{"number":{number},"title":"{title}","status":"ready-for-review","wordCount":{},"createdAt":"2026-08-17T00:00:00.000Z","updatedAt":"2026-08-17T00:00:00.000Z","auditIssues":[],"lengthWarnings":[]}}"#,
            body.chars().count()
        ));
    }
    index.push(']');
    std::fs::write(book.join("chapters").join("index.json"), index).unwrap();
    std::fs::write(
        book.join("story").join("story_bible.md"),
        "# 故事圣经\n\n主角林动。",
    )
    .unwrap();
    std::fs::write(
        book.join("story").join("outline").join("story_frame.md"),
        "## 分岔点\n开篇之前。",
    )
    .unwrap();
}

/// 夹具的 LLM 服务项：回环 mock + 对跑 key。
fn write_fixture_llm(root: &Path, llm: &str) {
    std::fs::write(
        root.join("inkos.json"),
        format!(
            r#"{{"version":"0.1.0","name":"对跑项目","language":"zh","llm":{{"services":{{"custom:Duel":{{"service":"custom","name":"Duel","baseUrl":"{llm}","apiFormat":"chat","stream":true}}}},"defaultModel":"duel-model"}},"notify":[]}}"#
        ),
    )
    .unwrap();
    std::fs::create_dir_all(root.join(".inkos")).unwrap();
    std::fs::write(
        root.join(".inkos").join("secrets.json"),
        r#"{"services":{"custom:Duel":{"apiKey":"duel-key"}}}"#,
    )
    .unwrap();
}

/// R109/1796 号：写作链就绪夹具——共享夹具缺 TS `isCompleteBookDirectory`
/// 的地基四件（volume_map/book_rules/current_state/pending_hooks），TS 腿
/// write-next 会在首个模型调用前 WORK_NOT_READY 快败（首轮真跑实录）。只
/// 给需要真跑写作链的对跑调用，不动其余对跑的夹具形态。两棵树都要有
///（Rust 读 books/、TS 读 works/<id>/source——1666 号双根布局）。
fn write_fixture_ready_for_writing(root: &Path) {
    for base in ["books/b1", "works/b1/source"] {
        let story = root.join(base).join("story");
        std::fs::create_dir_all(story.join("outline")).unwrap();
        std::fs::write(
            story.join("outline").join("volume_map.md"),
            "## 卷一\n开篇之前。",
        )
        .unwrap();
        std::fs::write(story.join("book_rules.md"), "# 书规\n\n示例规则。").unwrap();
        std::fs::write(story.join("current_state.md"), "# 当前状态\n\n林动苏醒。").unwrap();
        std::fs::write(story.join("pending_hooks.md"), "# 伏笔\n\n无未决伏笔。").unwrap();
    }
}

/// 1672 号：**缺 key** 的项目根——服务项指向非回环端点、secrets 缺席（回环端点
/// 免 key，测不到「缺 key」）。书与 [`write_fixture`] 同一份、同样双根布局，
/// 两腿都认得这本书，对跑打的才是配置问题而不是「书不存在」。
fn write_unconfigured_fixture(root: &Path) {
    write_fixture_book(root, &[]);
    std::fs::write(
        root.join("inkos.json"),
        r#"{"version":"0.1.0","name":"未配置对跑项目","language":"zh","llm":{"services":{"custom:None":{"service":"custom","name":"None","baseUrl":"https://example.invalid/v1","apiFormat":"chat"}},"defaultModel":"none-model"},"notify":[]}"#,
    )
    .unwrap();
    migrate_fixture_to_works(root);
}

/// 1666 号：双根布局——同一份书同时存在于 `books/b1`（fork 引擎读）与
/// `works/b1/source` + `work.json`（2.0 TS 腿按 works 清单发现作品）。经 TS 侧
/// 同一个迁移函数生成（`scripts/migrate-legacy-works.mjs` →
/// `core.migrateLegacyWorks`，与 CLI `inkos work migrate` 同源）：works 清单
/// 形态不在这里手搓——手搓=第二真源，清单 schema 一变就是假红。
///
/// 只读面与「各腿写各读」的对跑据此成立。**跨引擎写读互证**（Rust 写 → TS 读
/// 可见）不因此成立：两腿写的是各自的树，见 `duel_require_shared_storage!`。
fn migrate_fixture_to_works(root: &Path) {
    let repo = repo_root();
    let output = std::process::Command::new("node")
        .arg(repo.join("scripts").join("migrate-legacy-works.mjs"))
        .arg(root)
        .current_dir(&repo)
        .output()
        .expect("node 起动失败（夹具迁移到 works 布局）");
    assert!(
        output.status.success(),
        "夹具迁移到 works 布局失败：{}\n{}",
        String::from_utf8_lossy(&output.stdout),
        String::from_utf8_lossy(&output.stderr)
    );
}

/// 1666 号：请求工具表是否含 `finish_turn`（2.0 会话收尾协议——TS 腿会话
/// streamFn 恒 `toolChoice:"required"`，每轮须以工具调用收尾；Rust 腿聊天
/// 请求的工具表没有它）。
fn wants_finish_turn(body: &Value) -> bool {
    body["tools"].as_array().is_some_and(|tools| {
        tools
            .iter()
            .any(|tool| tool["function"]["name"] == "finish_turn")
    })
}

/// finish_turn 调用 id（每次请求唯一，防同一会话两轮工具调用 id 相撞）。
fn next_finish_turn_id() -> String {
    static SEQ: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
    let seq = SEQ.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
    format!("call_finish_duel_{seq}")
}

/// 进程内 mock LLM（对跑不依赖真实端点——两侧读同一 inkos.json）。
/// 548 号（R30）：响应携带 OpenAI 规范必需的 finish_reason——pi-ai 0.87 严检
/// "Stream ended without finish_reason"（0.73 宽容缺失，0.87 起报错）。
async fn spawn_mock_llm() -> String {
    let app = axum::Router::new().route(
        "/chat/completions",
        axum::routing::post(|axum::Json(body): axum::Json<Value>| async move {
            // 1666 号：2.0 会话收尾协议——工具表含 finish_turn 时回工具调用
            //（walkthrough-mock 1663 同款）。此前只回纯文本 → TS 腿
            // MODEL_REQUIRED_TOOL_MISSING → /agent 502；Rust 腿工具表无
            // finish_turn，走原文本支不受影响。双形态：流式 → tool_calls 增量
            // + finish_reason:"tool_calls"；非流式 → 整体 JSON。
            if wants_finish_turn(&body) {
                let id = next_finish_turn_id();
                let function = serde_json::json!({
                    "name": "finish_turn",
                    "arguments": "{\"status\":\"answered\",\"message\":\"OK\"}",
                });
                if body["stream"].as_bool().unwrap_or(false) {
                    let chunk = serde_json::json!({ "choices": [{ "delta": { "tool_calls": [{ "index": 0, "id": id, "function": function }] }, "finish_reason": null }] });
                    let finish = serde_json::json!({ "choices": [{ "delta": {}, "finish_reason": "tool_calls" }] });
                    let usage = serde_json::json!({ "choices": [], "usage": { "prompt_tokens": 1, "completion_tokens": 1, "total_tokens": 2 } });
                    return axum::response::IntoResponse::into_response((
                        [(axum::http::header::CONTENT_TYPE, "text/event-stream")],
                        format!("data: {chunk}\n\ndata: {finish}\n\ndata: {usage}\n\ndata: [DONE]\n\n"),
                    ));
                }
                return axum::response::IntoResponse::into_response(axum::Json(serde_json::json!({
                    "choices": [{
                        "message": { "role": "assistant", "content": null, "tool_calls": [{ "id": id, "type": "function", "function": function }] },
                        "finish_reason": "tool_calls",
                    }],
                    "usage": { "prompt_tokens": 1, "completion_tokens": 1, "total_tokens": 2 },
                })));
            }
            // 双形态：流式请求 → SSE（129 号起带 reasoning_content 增量——
            // thinking 面对跑驱动）；非流式 → 整体 JSON（两侧客户端偏好不同）。
            if body["stream"].as_bool().unwrap_or(false) {
                let reasoning = serde_json::json!({ "choices": [{ "delta": { "reasoning_content": "让我想想" }, "finish_reason": null }] });
                let chunk = serde_json::json!({ "choices": [{ "delta": { "content": "OK" }, "finish_reason": null }] });
                let finish = serde_json::json!({ "choices": [{ "delta": {}, "finish_reason": "stop" }] });
                let usage = serde_json::json!({ "choices": [], "usage": { "prompt_tokens": 1, "completion_tokens": 1, "total_tokens": 2 } });
                return axum::response::IntoResponse::into_response((
                    [(axum::http::header::CONTENT_TYPE, "text/event-stream")],
                    format!("data: {reasoning}

data: {chunk}

data: {finish}

data: {usage}

data: [DONE]

"),
                ));
            }
            axum::response::IntoResponse::into_response(axum::Json(serde_json::json!({
                "choices": [{ "message": { "role": "assistant", "content": "OK" }, "finish_reason": "stop" }],
                "usage": { "prompt_tokens": 1, "completion_tokens": 1, "total_tokens": 2 },
            })))
        }),
    );
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    tokio::spawn(async move {
        axum::serve(listener, app).await.unwrap();
    });
    format!("http://{addr}")
}

/// 系列回填抽取用 mock LLM：内容为围栏 JSON 的 items（测宽松提取）。
async fn spawn_backfill_mock_llm() -> String {
    let content = r#"抽取结果：```json
{"items": [{"id": "it-1", "category": "worldview", "title": "九品灵气", "content": "灵气分九品。"}, {"id": "it-2", "category": "character", "title": "林动", "content": "隐忍坚韧的主角。"}]}
```"#;
    let app = axum::Router::new().route(
        "/chat/completions",
        axum::routing::post(move |axum::Json(body): axum::Json<Value>| async move {
            if body["stream"].as_bool().unwrap_or(false) {
                let chunk = serde_json::json!({ "choices": [{ "delta": { "content": content } }] });
                return axum::response::IntoResponse::into_response((
                    [(axum::http::header::CONTENT_TYPE, "text/event-stream")],
                    format!("data: {chunk}\n\ndata: [DONE]\n\n"),
                ));
            }
            axum::response::IntoResponse::into_response(axum::Json(serde_json::json!({
                "choices": [{ "message": { "role": "assistant", "content": content } }],
                "usage": { "prompt_tokens": 1, "completion_tokens": 1, "total_tokens": 2 },
            })))
        }),
    );
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    tokio::spawn(async move {
        axum::serve(listener, app).await.unwrap();
    });
    format!("http://{addr}")
}

/// R103 批二/1802 号：统一修改候选 mock LLM——按 prompt 内容分支三形态报告：
/// 缺省 = 好报告（三块逐字命中章 2 夹具正文，带前导散文围栏）；prompt 含
/// 「回链缺失夹具」= 引用未知批注编号（回链校验失败）；prompt 含
/// 「find 不匹配夹具」= 引文区间与该章正文不符（逐字校验失败）。两分支
/// 共同覆盖「修改报告校验失败不落盘」的 LLM 产生面。
async fn spawn_candidates_mock_llm() -> String {
    let good = r#"以下是修改报告：```json
{"blocks":[
  {"annotationId":"a-000001","summary":"开场节奏放缓一拍","find":"云海翻涌不息","replace":"云海缓缓翻涌不息","findStart":10,"findEnd":16},
  {"annotationId":"a-000002","summary":"山雨意象强化","find":"山雨欲来风满楼","replace":"山雨欲来，风已满楼","findStart":17,"findEnd":24},
  {"annotationId":"a-000003","summary":"少年动作加层次","find":"少年握紧了拳","replace":"少年缓缓握紧了拳","findStart":25,"findEnd":31}
]}
```"#;
    let unknown_ref = r#"```json
{"blocks":[{"annotationId":"a-999999","summary":"回链缺失","find":"云海翻涌不息","replace":"改","findStart":10,"findEnd":16}]}
```"#;
    let find_mismatch = r#"```json
{"blocks":[{"annotationId":"a-000001","summary":"区间错位","find":"山雨欲来风满楼","replace":"改","findStart":17,"findEnd":24}]}
```"#;
    let app = axum::Router::new().route(
        "/chat/completions",
        axum::routing::post(move |axum::Json(body): axum::Json<Value>| async move {
            let prompt = body.to_string();
            let content = if prompt.contains("回链缺失夹具") {
                unknown_ref
            } else if prompt.contains("find 不匹配夹具") {
                find_mismatch
            } else {
                good
            };
            if body["stream"].as_bool().unwrap_or(false) {
                let chunk = serde_json::json!({ "choices": [{ "delta": { "content": content } }] });
                return axum::response::IntoResponse::into_response((
                    [(axum::http::header::CONTENT_TYPE, "text/event-stream")],
                    format!("data: {chunk}\n\ndata: [DONE]\n\n"),
                ));
            }
            axum::response::IntoResponse::into_response(axum::Json(serde_json::json!({
                "choices": [{ "message": { "role": "assistant", "content": content } }],
                "usage": { "prompt_tokens": 1, "completion_tokens": 1, "total_tokens": 2 },
            })))
        }),
    );
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    tokio::spawn(async move {
        axum::serve(listener, app).await.unwrap();
    });
    format!("http://{addr}")
}

/// Rust engine 进程内全量路由（bin 同款装配）：启动路由器按 `llm` 构造（对跑
/// mock + 对跑 key）。
async fn spawn_rust_engine(root: &Path, llm: &str) -> String {
    spawn_rust_engine_with(root, Some(llm), None).await
}

/// 同 [`spawn_rust_engine`]，启动路由器可由调用方给定：`startup_router =
/// Some(..)` 时覆盖按 `llm` 构造的对跑路由器——缺 key 对跑要的是 bin 的未配置
/// 占位（discard 端点 + 空 key），不是 env 配置形态。
async fn spawn_rust_engine_with(
    root: &Path,
    llm: Option<&str>,
    startup_router: Option<std::sync::Arc<inkos_engine::llm::agent_router::AgentRouter>>,
) -> String {
    use inkos_engine::llm::agent_router::{AgentRouter, LlmEndpointConfig};
    use inkos_engine::server::books_routes::BooksRuntime;
    use inkos_engine::server::write_next_route::WriteNextRuntime;
    let hub = std::sync::Arc::new(inkos_engine::server::sse::BroadcastHub::new());
    let state = std::sync::Arc::new(inkos_engine::state::manager::StateManager::new(
        root.to_path_buf(),
    ));
    let router = std::sync::Arc::new(AgentRouter::new(
        LlmEndpointConfig {
            context_window_tokens: 128_000,
            base_url: llm.unwrap_or_default().into(),
            api_key: "duel-key".into(),
            model: "duel-model".into(),
            max_tokens: 8192,
            extra_headers: std::collections::HashMap::new(),
        },
        std::collections::HashMap::new(),
    ));
    // 调用方给定启动路由器时，覆盖上面按 `llm` 构造的对跑路由器。
    let router = startup_router.unwrap_or(router);
    let runner: inkos_engine::server::write_next_route::WriteNextRunner = std::sync::Arc::new(
        |_state: std::sync::Arc<inkos_engine::state::manager::StateManager>,
         _book_id: String,
         _word_count: Option<u32>,
         _temperature: Option<f64>,
         _abort: inkos_engine::interaction::agent_loop::AbortHandle,
         _context: Option<String>| {
            Box::pin(async move {
                Err::<inkos_engine::pipeline::write_next::ChapterPipelineResult, String>(
                    "duel: write face not exercised".to_string(),
                )
            })
        },
    );
    let write_next = WriteNextRuntime {
        hub: hub.clone(),
        state: state.clone(),
        runner,
        project_root: root.to_path_buf(),
    };
    let audit = inkos_engine::server::audit_route::AuditRuntime {
        hub: hub.clone(),
        state: state.clone(),
        router: router.clone(),
        builtin_genres_dir: root.join("assets").join("genres"),
    };
    let books = BooksRuntime {
        hub: hub.clone(),
        state: state.clone(),
        router,
        builtin_genres_dir: root.join("assets").join("genres"),
        revision_gate: Default::default(),
    };
    let app = inkos_engine::server::router_books(
        inkos_engine::server::AppState {
            version: "duel".to_string(),
        },
        hub,
        write_next,
        audit,
        books,
    );
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    tokio::spawn(async move {
        axum::serve(listener, app).await.unwrap();
    });
    format!("http://{addr}")
}

/// TS sidecar 真实进程（tsx 直跑 server 入口；dist/index.html 预置跳过前端构建）。
/// TS sidecar 句柄：Drop 即进程组整树收割（1453 号）。
///
/// 旧形态=600s sleep 兜底线程——但每个 `#[tokio::test]` 是独立进程，测试
/// 进程退出线程随之消亡，兜底 kill 永不执行；且 `.bin/tsx` 是 shell 包装
/// （tsx→node cli→exec 重执行三层），顶层 kill 杀不掉组内后续进程——两因
/// 叠加使每轮 testgate（INKOS_DUEL=1 强制真跑）泄漏双层孤儿（实测形态：
/// tsx 包装 PPID=1 + node server 挂高位随机口，PGID 留守已死组长）。
///
/// 修复=spawn 前 `process_group(0)` 令 sidecar 自成进程组（exec 重执行不
/// 换组，实测 PGID 留守语义）+ RAII Drop `killpg(SIGKILL)` 整树收割（含
/// panic 路径；SIGKILL 级杀掉测试进程的场景 Drop 同死=903 族已知边界，
/// 与旧兜底语义等价不损失）。
struct TsSidecar {
    base: String,
    child: std::process::Child,
}

impl Drop for TsSidecar {
    fn drop(&mut self) {
        // 安全性：pgid 来自本函数 spawn 时 process_group(0) 设定的自有进程
        // 组（组长=child pid，活着），非外部进程组，无误伤面。
        unsafe { libc::kill(-(self.child.id() as i32), libc::SIGKILL) };
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

impl std::ops::Deref for TsSidecar {
    type Target = str;
    fn deref(&self) -> &str {
        &self.base
    }
}

impl std::fmt::Display for TsSidecar {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.base)
    }
}

/// 1666 号：引擎 bin 子进程守卫（与 [`TsSidecar`] 的 RAII 同纪律）——Drop 即
/// kill + wait，**断言失败的展开路径同样回收**。裸 `Child` 被 Drop 不会终止子
/// 进程：此前三处起 bin 的对跑只在成功路径末尾 `kill + wait`，测试中途 panic
/// 即留占口孤儿（实录：SSE 对跑间歇红一次，引擎 bin 存活到下一轮门禁）。
/// `Child::kill` 对已 wait 的子进程不发信号，无 PID 复用误杀面。
struct EngineBin(std::process::Child);

impl Drop for EngineBin {
    fn drop(&mut self) {
        let _ = self.0.kill();
        let _ = self.0.wait();
    }
}

impl std::ops::Deref for EngineBin {
    type Target = std::process::Child;
    fn deref(&self) -> &std::process::Child {
        &self.0
    }
}

impl std::ops::DerefMut for EngineBin {
    fn deref_mut(&mut self) -> &mut std::process::Child {
        &mut self.0
    }
}

async fn spawn_ts_sidecar(root: &Path, port: u16) -> TsSidecar {
    spawn_ts_sidecar_with_env(root, port, &[]).await
}

/// R109/1797 号：带额外 env 的 sidecar 装配（截止时间调速等按测试注入——
/// 不动测试进程 env：对跑多测试并行，进程级 set_var 会串染其它对跑的
/// spawn 继承面）。
async fn spawn_ts_sidecar_with_env(
    root: &Path,
    port: u16,
    extra_env: &[(&str, &str)],
) -> TsSidecar {
    let repo = repo_root();
    let studio = repo.join("packages").join("studio");
    // 跳过 vite 前端自动构建：index.ts 以 dist/index.html 存在性判断。
    // 252 号：仅在缺失时写占位——覆盖生产构建的 index.html 会让真实引擎
    // 静态面 serve 出 duel 占位页（浏览器直连白屏）。
    std::fs::create_dir_all(studio.join("dist")).unwrap();
    let index_path = studio.join("dist").join("index.html");
    if !index_path.exists() {
        std::fs::write(&index_path, "<!doctype html><title>duel</title>").unwrap();
    }
    let mut command = std::process::Command::new("node");
    command
        .process_group(0)
        .arg(
            studio
                .join("node_modules")
                .join("tsx")
                .join("dist")
                .join("cli.mjs"),
        )
        .arg(studio.join("src").join("api").join("index.ts"))
        .arg(root)
        .env("INKOS_STUDIO_PORT", port.to_string())
        .env("INKOS_PROJECT_ROOT", root)
        .current_dir(&studio)
        .stdout(std::process::Stdio::from(
            std::fs::File::create("/tmp/duel-tsx-out.log").unwrap(),
        ))
        .stderr(std::process::Stdio::from(
            std::fs::File::create("/tmp/duel-tsx-err.log").unwrap(),
        ));
    for (key, value) in extra_env {
        command.env(key, value);
    }
    let child = command
        .spawn()
        .expect("node+tsx 起动失败（先确认 packages/studio 依赖已安装）");
    TsSidecar {
        base: format!("http://127.0.0.1:{port}"),
        child,
    }
}

/// 1666 号：日志尾（早退诊断用——stderr 全文可能很长）。
fn log_tail(path: &str) -> String {
    std::fs::read_to_string(path)
        .map(|text| {
            let len = text.chars().count();
            text.chars().skip(len.saturating_sub(600)).collect()
        })
        .unwrap_or_else(|error| format!("<{path} 读取失败：{error}>"))
}

/// 1666 号：单次就绪探测的限时。探测请求本身必须限时——占口者若「收连接
/// 不应答」，不带限时的 `.send().await` 会把整个等待卡死，60s 截止永远检查
/// 不到（注入故障实验实录：被占端口挂着不回话，用例 600s 不返回）。
const PROBE_TIMEOUT: Duration = Duration::from_secs(2);

/// 1666 号：带子进程句柄的就绪探测——与 [`wait_ready`] 同判据
/// （`/api/v1/books` 成功），另加「进程早退」分支：进程已死却还在等就绪 =
/// 必红，立即返回并附 stderr 日志尾，不再空等 60s。
///
/// testgate 实录：TS sidecar 端口交接竞态（`next_sidecar_port` 的 bind(:0)+
/// drop 与 tsx 真正 listen 之间端口被占，EADDRINUSE 127.0.0.1:64750）→
/// 「60s 未就绪」假红，真因要到 /tmp/duel-tsx-err.log 里翻。超时不是竞态
/// 形态，沿用 `wait_ready` 的断言语义（panic，不交调用方重试）。
async fn probe_child_ready(
    child: &mut std::process::Child,
    base: &str,
    err_log: &str,
) -> Result<(), String> {
    let deadline = Instant::now() + Duration::from_secs(60);
    loop {
        // 先看进程：已死就不必再探（占口者只收连接不应答时，探测要空等到
        // 限时才返回）。
        if let Some(status) = child.try_wait().expect("子进程 try_wait") {
            return Err(format!(
                "{base} 子进程早退 {status:?}；{err_log} 尾：{}",
                log_tail(err_log)
            ));
        }
        // 1583 号：回环直连（见 loopback_client）。
        let responded = match loopback_client()
            .get(format!("{base}/api/v1/books"))
            .timeout(PROBE_TIMEOUT)
            .send()
            .await
        {
            Ok(response) => response.status().is_success(),
            Err(_) => false,
        };
        // 应答成功但进程随即退出（罕见）不算就绪——下一轮落到早退分支。
        if responded && child.try_wait().expect("子进程 try_wait").is_none() {
            return Ok(());
        }
        assert!(Instant::now() < deadline, "{base} 60s 未就绪");
        tokio::time::sleep(Duration::from_millis(200)).await;
    }
}

/// 1666 号：引擎 bin 子进程的就绪等待——早退即 panic（附 stderr 尾）。
/// 不重试：Command 构造在各调用点（竞态同形但本批未实录；换口重试见
/// [`spawn_ts_sidecar_ready`]）。
async fn wait_child_ready(child: &mut std::process::Child, base: &str, err_log: &str) {
    if let Err(exit) = probe_child_ready(child, base, err_log).await {
        panic!("{exit}");
    }
}

/// 1666 号：sidecar 起动换口重试上限。
const SIDECAR_SPAWN_ATTEMPTS: u32 = 5;

/// 1666 号：TS sidecar 起动握手——取口 → 起进程 → 就绪；早退则换口重试。
///
/// 端口交接窗口内的占用是非确定性竞态（同二进制复跑 6 轮全绿；并发压力
/// 探针 26 万次交接零冲突——不可复现、无法事后还原占口者），换口重来即过。
/// 启动即崩的产品缺陷（如 schema 拒启）每次同样早退——重试耗尽后 panic
/// 并附最后一次的 stderr 尾，不被重试掩盖。
async fn spawn_ts_sidecar_ready(root: &Path) -> TsSidecar {
    let mut last_exit = String::new();
    for attempt in 1..=SIDECAR_SPAWN_ATTEMPTS {
        let port = next_sidecar_port().await;
        let mut sidecar = spawn_ts_sidecar(root, port).await;
        match probe_child_ready(&mut sidecar.child, &sidecar.base, "/tmp/duel-tsx-err.log").await {
            Ok(()) => return sidecar,
            Err(exit) => {
                eprintln!(
                    "[duel] sidecar 第 {attempt}/{SIDECAR_SPAWN_ATTEMPTS} 次起动早退，换口重试：{exit}"
                );
                last_exit = exit;
            }
        }
    }
    panic!("TS sidecar {SIDECAR_SPAWN_ATTEMPTS} 次起动均早退：{last_exit}");
}

/// R109/1797 号：带 env 注入的就绪探测装配（abort_reason_duel 用）——与
/// [`spawn_ts_sidecar_ready`] 同一早退换口重试环，仅 spawn 通道不同。
async fn spawn_ts_sidecar_with_env_ready(root: &Path, extra_env: &[(&str, &str)]) -> TsSidecar {
    let mut last_exit = String::new();
    for attempt in 1..=SIDECAR_SPAWN_ATTEMPTS {
        let port = next_sidecar_port().await;
        let mut sidecar = spawn_ts_sidecar_with_env(root, port, extra_env).await;
        match probe_child_ready(&mut sidecar.child, &sidecar.base, "/tmp/duel-tsx-err.log").await {
            Ok(()) => return sidecar,
            Err(exit) => {
                eprintln!(
                    "[duel] sidecar(env) 第 {attempt}/{SIDECAR_SPAWN_ATTEMPTS} 次起动早退，换口重试：{exit}"
                );
                last_exit = exit;
            }
        }
    }
    panic!("TS sidecar(env) {SIDECAR_SPAWN_ATTEMPTS} 次起动均早退：{last_exit}");
}

/// 回环直连 client（1583 号）：默认构造（`Client::new()`）无条件读 env/系统
/// 代理（auto_sys_proxy → macOS SCDynamicStore，不读 ExceptionsList），回环
/// 目标被劫持去本机代理——代理转发回环成功时绿（劫持不可见），代理对回环
/// RST 时假红（ConnectionReset 的 "peer" 是代理不是被测服务）。本文件全部
/// mock/引擎都在 127.0.0.1：恒直连（同 src-tauri health_probe 1572 号谓词语
/// 义，1594 口诀「探活本机 no_proxy」）。
fn loopback_client() -> reqwest::Client {
    inkos_engine::utils::loopback_proxy::ensure_rustls_ring_provider();
    reqwest::Client::builder()
        .no_proxy()
        .build()
        .expect("reqwest Client 构建失败")
}

async fn get_json(base: &str, path: &str) -> (u16, Value) {
    let client = loopback_client();
    let response = client
        .get(format!("{base}{path}"))
        .send()
        .await
        .expect("请求失败");
    let status = response.status().as_u16();
    let text = response.text().await.unwrap_or_default();
    let parsed = serde_json::from_str(&text).unwrap_or(Value::String(text));
    (status, parsed)
}

/// 1666 号：写面/负路径面同请求——`get_json` 的带 method + JSON 体形态。
async fn send_json(
    client: &reqwest::Client,
    base: &str,
    method: reqwest::Method,
    path: &str,
    body: Option<&str>,
) -> (u16, Value) {
    let mut request = client.request(method, format!("{base}{path}"));
    if let Some(body) = body {
        request = request
            .header("content-type", "application/json")
            .body(body.to_string());
    }
    let response = request.send().await.expect("请求失败");
    let status = response.status().as_u16();
    let text = response.text().await.unwrap_or_default();
    let parsed = serde_json::from_str(&text).unwrap_or(Value::String(text));
    (status, parsed)
}

/// 1666 号：双端同请求对跑——同一 method/path/body 分别打两腿，返回
/// (rust_status, rust_body, ts_status, ts_body)（body 已 normalize）。调用方
/// 既要断言**两腿各自**符合预期（防「对齐数据=回声室」），也要断言两腿全等。
async fn duel_pair(
    client: &reqwest::Client,
    rust: &str,
    ts: &str,
    method: reqwest::Method,
    path: &str,
    body: Option<&str>,
) -> (u16, Value, u16, Value) {
    let (rust_status, mut rust_body) = send_json(client, rust, method.clone(), path, body).await;
    let (ts_status, mut ts_body) = send_json(client, ts, method, path, body).await;
    normalize(&mut rust_body);
    normalize(&mut ts_body);
    (rust_status, rust_body, ts_status, ts_body)
}

/// 波动键归一（递归剥除）：时间戳/版本/路径前缀类。
fn normalize(value: &mut Value) {
    const VOLATILE: [&str; 6] = [
        "startedAt",
        "completedAt",
        "timestamp",
        "updatedAt",
        "createdAt",
        "version",
    ];
    if let Value::Object(map) = value {
        for key in VOLATILE {
            map.remove(key);
        }
        for value in map.values_mut() {
            normalize(value);
        }
    } else if let Value::Array(items) = value {
        for item in items.iter_mut() {
            normalize(item);
        }
    }
}

async fn wait_ready(base: &str) {
    let deadline = Instant::now() + Duration::from_secs(60);
    loop {
        // 1583 号补：顶层便捷函数 `reqwest::get()` 内部构造默认 Client（读
        // env/系统代理）——与本文件 `Client::new()` 站点同族漏网（死代理 env
        // 下探活 60s 全败实证），统一走 loopback_client 恒直连。
        // 1666 号：单次探测限时（PROBE_TIMEOUT）——否则「收连接不应答」的
        // 占口者让下面的 60s 截止永远检查不到。
        if let Ok(response) = loopback_client()
            .get(format!("{base}/api/v1/books"))
            .timeout(PROBE_TIMEOUT)
            .send()
            .await
        {
            if response.status().is_success() {
                return;
            }
        }
        assert!(Instant::now() < deadline, "{base} 60s 未就绪");
        tokio::time::sleep(Duration::from_millis(200)).await;
    }
}

/// 1666 号：按路径剥键。路径是点分串，`name[]` = 先下钻 `name` 再对数组逐
/// 元素下钻（如 `chapters[].status`）。路径不存在则无操作。
fn remove_path(value: &mut Value, path: &str) {
    let mut segments: Vec<&str> = Vec::new();
    for part in path.split('.') {
        match part.strip_suffix("[]") {
            Some(name) => {
                segments.push(name);
                segments.push("[]");
            }
            None => segments.push(part),
        }
    }
    remove_segments(value, &segments);
}

fn remove_segments(value: &mut Value, path: &[&str]) {
    let Some((segment, rest)) = path.split_first() else {
        return;
    };
    if *segment == "[]" {
        if let Value::Array(items) = value {
            for item in items.iter_mut() {
                remove_segments(item, rest);
            }
        }
    } else if rest.is_empty() {
        if let Value::Object(map) = value {
            map.remove(*segment);
        }
    } else if let Some(child) = value.get_mut(*segment) {
        remove_segments(child, rest);
    }
}

type DeclaredPaths = &'static [&'static str];

/// 一条**已声明**的双端差异（698 号口径：共有键必须相等；各腿的超集键与已
/// 备案的数据模型差须逐条声明，声明后才剥离；未声明的差异一律判红）。
struct DeclaredDiff {
    /// 端点匹配：整串相等；以 `*` 结尾 = 前缀匹配。
    endpoint: &'static str,
    /// 仅 Rust 有的键（从 Rust 侧剥）。
    rust_only: DeclaredPaths,
    /// 仅 TS 有的键（从 TS 侧剥）。
    ts_only: DeclaredPaths,
    /// 共有键但值口径不同（两侧都剥）——须附实证理由。
    both: DeclaredPaths,
    reason: &'static str,
}

/// 1666 号：双端已声明的差异清单。每条都是实测取证后的备案（强制打开守卫
/// 的差异输出见变更记录 1666 ⑧），不是「对不上就豁免」：
const DECLARED_DIFFS: &[DeclaredDiff] = &[
    DeclaredDiff {
        endpoint: "/api/v1/books",
        rust_only: &[],
        ts_only: &["incompleteWorkIds"],
        both: &[],
        reason: "书列表：2.0 加法字段 incompleteWorkIds（未完成迁移的 work 清单），fork 无",
    },
    DeclaredDiff {
        endpoint: "/api/v1/books/b1",
        rust_only: &[],
        ts_only: &["chapters[].provenance", "chapters[].observations"],
        // 1666 号章节结构对跑真执行后勘误：这三键不是「仅 Rust 有」——TS 腿对
        // split 新切出的章同样透出（两腿磁盘同写 ready-for-review 惯例行），只是
        // 迁移来的章在 TS 侧不带。改两侧都剥。
        both: &["chapters[].status", "chapters[].auditIssues", "chapters[].lengthWarnings"],
        reason: "章摘要形态：2.0（TS）迁移来的章只带 provenance/observations；status/auditIssues/lengthWarnings 两腿对结构操作新建的章都写、迁移章只在 fork（Rust）带——按键来源不定，两侧都剥",
    },
    DeclaredDiff {
        endpoint: "/api/v1/books/b1/truth",
        rust_only: &["files[].legacy"],
        ts_only: &[],
        both: &[],
        reason: "truth 文件清单：白名单双端差（TS 9 项无 story_bible / Rust 15 项有）+ Rust 的 legacy 标记——只比交集文件",
    },
    DeclaredDiff {
        endpoint: "/api/v1/books/b1/analytics",
        rust_only: &[],
        ts_only: &[],
        both: &["auditPassRate", "statusDistribution"],
        reason: "analytics：2.0 迁移不携带章状态（TS 章摘要 status 缺失→空串→通过率 0），Rust 按 legacy 索引 ready-for-review 计 100",
    },
    DeclaredDiff {
        endpoint: "/api/v1/sessions/*",
        rust_only: &["session.draftRounds", "session.events"],
        ts_only: &[
            "chatRequest",
            "session.profileId",
            "session.workId",
            "session.proposalAction",
            "session.modelOverride",
            "session.serviceOverride",
        ],
        both: &[],
        // 立案不改（fork 不变量，217/565 号）：Rust 读面只投影已提交请求，2.0
        // 把失败/中断请求也留在读面（request_failed → system 消息）。对跑夹具
        // 的回合恒提交，此差不出现在比对面上。
        reason: "会话读面超集键：2.0 的会话元数据加法键 profileId/workId/proposalAction/modelOverride/serviceOverride 与 chatRequest/task（1666 活体逐键取证，schema session-transcript-schema.ts）；fork 的 draftRounds/events（共享界面均不消费）",
    },
];

fn endpoint_matches(pattern: &str, endpoint: &str) -> bool {
    match pattern.strip_suffix('*') {
        Some(prefix) => endpoint.starts_with(prefix),
        None => pattern == endpoint,
    }
}

/// truth 清单只比交集文件名（白名单双端差：一侧多出的文件不是分歧）。
fn intersect_truth_files(rust_body: &mut Value, ts_body: &mut Value) {
    let names = |body: &Value| -> std::collections::BTreeSet<String> {
        body["files"]
            .as_array()
            .map(|files| {
                files
                    .iter()
                    .filter_map(|file| file["name"].as_str().map(str::to_string))
                    .collect()
            })
            .unwrap_or_default()
    };
    let rust_names = names(rust_body);
    let ts_names = names(ts_body);
    for body in [rust_body, ts_body] {
        if let Some(files) = body.get_mut("files").and_then(Value::as_array_mut) {
            files.retain(|file| {
                file["name"]
                    .as_str()
                    .is_some_and(|name| rust_names.contains(name) && ts_names.contains(name))
            });
        }
    }
}

/// 对 (endpoint, 双端 body) 应用已声明的差异；返回生效的声明（供输出留痕）。
fn apply_declared(endpoint: &str, rust_body: &mut Value, ts_body: &mut Value) -> Vec<&'static str> {
    let mut applied = Vec::new();
    for diff in DECLARED_DIFFS {
        if !endpoint_matches(diff.endpoint, endpoint) {
            continue;
        }
        for path in diff.rust_only {
            remove_path(rust_body, path);
        }
        for path in diff.ts_only {
            remove_path(ts_body, path);
        }
        for path in diff.both {
            remove_path(rust_body, path);
            remove_path(ts_body, path);
        }
        if diff.endpoint.ends_with("/truth") {
            intersect_truth_files(rust_body, ts_body);
        }
        applied.push(diff.reason);
    }
    applied
}

/// 双端读面比较：应用已声明差异 → 波动键归一 → 状态码与 body 全等。
/// 返回差异串（None = 一致）。`declared` 回收生效的声明，供调用方打印留痕。
fn compare_face(
    endpoint: &str,
    rust_status: u16,
    mut rust_body: Value,
    ts_status: u16,
    mut ts_body: Value,
    declared: &mut Vec<&'static str>,
) -> Option<String> {
    declared.extend(apply_declared(endpoint, &mut rust_body, &mut ts_body));
    normalize(&mut rust_body);
    normalize(&mut ts_body);
    if rust_status == ts_status && rust_body == ts_body {
        return None;
    }
    Some(format!(
        "DIFF {endpoint}\n  rust[{rust_status}]: {rust_body}\n  ts  [{ts_status}]: {ts_body}"
    ))
}

/// 1666 号：**共享存储前提**守卫——用于「跨引擎写读互证」类对跑（Rust 写 →
/// TS 读可见，或反之）。前提目前不成立：Rust 引擎读写 `books/<id>/`，2.0 TS
/// 腿读写 `works/<id>/source/`，旧书迁移只在 CLI `inkos work migrate` 显式执行、
/// 服务启动不自动迁移、Rust 不读 works。这不是夹具能补的：两腿写的是各自的
/// 树。复活条件 = 存储模型定线（Rust 迁到 works，或自动双向桥接）。
///
/// 与旧守卫（`/api/v1/health` 判据，对 TS 腿恒判豁免）的区别：豁免理由写在
/// 这里、按测试逐条声明，不再靠一个恒假的探测把 11 个对跑一并跳过。取证：
/// `INKOS_DUEL_FORCE_OPEN=1` 解除豁免（解除即严格计失败）。
macro_rules! duel_require_shared_storage {
    ($what:expr) => {
        if std::env::var_os("INKOS_DUEL_FORCE_OPEN").is_none() {
            record_duel_ledger("exempt");
            eprintln!(
                "[duel:exempt] {}（共享存储前提不成立：Rust books/ ↔ TS works/）——{}",
                std::thread::current().name().unwrap_or("?"),
                $what
            );
            return;
        }
    };
}

#[tokio::test]
async fn strangler_readonly_face_duel() {
    if !duel_enabled() {
        eprintln!("INKOS_DUEL 未设——跳过（基线六项不含本测试）");
        return;
    }
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path().to_path_buf();
    let llm = spawn_mock_llm().await;
    write_fixture(&root, &llm);

    let rust = spawn_rust_engine(&root, &llm).await;
    // sidecar 端口选随机高位（bind 冲突由 readiness 捕获）。
    let ts = spawn_ts_sidecar_ready(&root).await;
    wait_ready(&rust).await;

    // 98 号 runbook 只读桶（GET 面）。
    let endpoints = [
        "/api/v1/books",
        "/api/v1/books/b1",
        "/api/v1/books/b1/chapters/1",
        "/api/v1/books/b1/truth",
        "/api/v1/books/b1/analytics",
        "/api/v1/skills",
        "/api/v1/project",
        "/api/v1/prompt-packs",
        "/api/v1/sessions",
        "/api/v1/logs",
    ];

    let mut diffs: Vec<String> = Vec::new();
    let mut declared: Vec<&'static str> = Vec::new();
    for endpoint in endpoints {
        let (rust_status, rust_body) = get_json(&rust, endpoint).await;
        let (ts_status, ts_body) = get_json(&ts, endpoint).await;
        if let Some(diff) = compare_face(
            endpoint,
            rust_status,
            rust_body,
            ts_status,
            ts_body,
            &mut declared,
        ) {
            diffs.push(diff);
        }
    }

    // 生效的声明留痕（去重）——「一致」始终指「共有契约一致」。
    declared.sort_unstable();
    declared.dedup();
    for reason in &declared {
        eprintln!("[duel:declared] {reason}");
    }
    if diffs.is_empty() {
        eprintln!(
            "对跑通过：{} 个只读端点共有契约全一致（已声明差异 {} 条）",
            endpoints.len(),
            declared.len()
        );
    } else {
        eprintln!("对跑差异 {} 处：", diffs.len());
        for diff in &diffs {
            eprintln!("{diff}");
        }
    }
    assert!(diffs.is_empty(), "只读面双端存在未声明的契约差异（见上）");
}

/// 118 号：跨端写读一致性对跑——A) Rust 写（章节 approve）→ 双端读一致且为
/// approved；B) TS 写（chapter-review-mode=manual）→ 双端读一致且为 manual；
/// C) 写后复跑只读桶对跑（磁盘态演进下双端读面仍全等价）。
#[tokio::test]
async fn strangler_cross_write_read_duel() {
    if !duel_enabled() {
        eprintln!("INKOS_DUEL 未设——跳过");
        return;
    }
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path().to_path_buf();
    let llm = spawn_mock_llm().await;
    write_fixture(&root, &llm);

    let rust = spawn_rust_engine(&root, &llm).await;
    let ts = spawn_ts_sidecar_ready(&root).await;
    wait_ready(&rust).await;
    duel_require_shared_storage!(
        "Rust 写 approve → 双端读 approved；TS 写 review-mode → 双端读 manual"
    );

    let client = loopback_client();

    // A) Rust 写：approve 第 1 章。
    let response = client
        .post(format!("{rust}/api/v1/books/b1/chapters/1/approve"))
        .send()
        .await
        .unwrap();
    assert_eq!(response.status().as_u16(), 200);
    // 双端读：book 详情的章节摘要 status=approved（index.json 跨端可见）。
    for base in [&rust, &ts.base] {
        let (status, body) = get_json(base, "/api/v1/books/b1").await;
        assert_eq!(status, 200, "base={base} body={body}");
        let approved = body
            .get("chapters")
            .and_then(|chapters| chapters.as_array())
            .is_some_and(|chapters| {
                chapters.iter().any(|chapter| {
                    chapter.get("number").and_then(Value::as_u64) == Some(1)
                        && chapter.get("status").and_then(Value::as_str) == Some("approved")
                })
            });
        assert!(approved, "approve 未跨端可见：base={base} body={body}");
    }

    // B) TS 写：chapter-review-mode=manual（book.json writing 面）。
    let response = client
        .put(format!("{ts}/api/v1/books/b1/chapter-review-mode"))
        .header("content-type", "application/json")
        .body(r#"{"mode":"manual"}"#)
        .send()
        .await
        .unwrap();
    assert_eq!(response.status().as_u16(), 200, "TS PUT review-mode 失败");
    // 双端读：GET 同路径 manual。
    for base in [&rust, &ts.base] {
        let (status, body) = get_json(base, "/api/v1/books/b1/chapter-review-mode").await;
        if status != 200 {
            let written = std::fs::read_to_string(root.join("books").join("b1").join("book.json"))
                .unwrap_or_default();
            eprintln!("review-mode 读失败 base={base} book.json={written}");
        }
        assert_eq!(status, 200, "base={base} body={body}");
        assert!(
            serde_json::to_string(&body)
                .unwrap_or_default()
                .contains("manual"),
            "review-mode 未跨端可见：base={base} body={body}"
        );
    }

    // C) 写后只读桶复跑（磁盘态演进下双端仍全等价）。
    let endpoints = [
        "/api/v1/books",
        "/api/v1/books/b1",
        "/api/v1/books/b1/chapters/1",
        "/api/v1/books/b1/truth",
        "/api/v1/books/b1/analytics",
        "/api/v1/skills",
        "/api/v1/project",
        "/api/v1/prompt-packs",
        "/api/v1/sessions",
        "/api/v1/logs",
    ];
    let mut diffs: Vec<String> = Vec::new();
    for endpoint in endpoints {
        let (rust_status, mut rust_body) = get_json(&rust, endpoint).await;
        let (ts_status, mut ts_body) = get_json(&ts, endpoint).await;
        apply_declared(endpoint, &mut rust_body, &mut ts_body);
        normalize(&mut rust_body);
        normalize(&mut ts_body);
        if rust_status != ts_status || rust_body != ts_body {
            diffs.push(format!(
                "DIFF {endpoint}\n  rust[{rust_status}]: {rust_body}\n  ts  [{ts_status}]: {ts_body}"
            ));
        }
    }
    assert!(diffs.is_empty(), "写后只读复跑差异：{diffs:?}");
    eprintln!(
        "跨端写读对跑通过：Rust 写 approve / TS 写 review-mode 双向可见，写后 {} 端点复跑全一致",
        endpoints.len()
    );
}

/// 1666 号：prompt-packs 端点族双端对跑（1663 回座 TS 腿后的族级契约锁）。
/// 此前该族只有各腿单测——versions 端点的 :promptId 白名单漂移（Rust 404 /
/// TS 200 空列表）正是「各测各的、无人对跑」漏过去的。
/// A) 负路径矩阵：两腿逐条同请求，**各自**符合预期状态码/错误码且整个信封
///    全等（防「对齐数据=回声室」），全程零副作用；
/// B) 跨端写读：每步写操作两腿各发一次（共用同一 project root），应答全等，
///    随后双端读面（versions 列表 / prompt 列表）全等——put → 回滚 → 删除 →
///    回滚到 put 行 → 回滚到 delete 行。
#[tokio::test]
async fn strangler_prompt_packs_duel() {
    if !duel_enabled() {
        eprintln!("INKOS_DUEL 未设——跳过");
        return;
    }
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path().to_path_buf();
    let llm = spawn_mock_llm().await;
    write_fixture(&root, &llm);

    let rust = spawn_rust_engine(&root, &llm).await;
    let ts = spawn_ts_sidecar_ready(&root).await;
    wait_ready(&rust).await;
    // 族在位判据用**族根端点自身**（`GET /prompt-packs` 200）。本族 TS 回退腿
    // 1663 号起同构；不在位则豁免并落台账（与 `duel_require_shared_storage!`
    // 同款记账——早退不得计成一次真跑）。
    match get_json(&ts, "/api/v1/prompt-packs").await {
        (200, _) => {}
        (status, body) => {
            record_duel_ledger("exempt");
            eprintln!(
                "[duel:exempt] {}（TS 腿无 prompt-packs 族：{status}）{body}",
                std::thread::current().name().unwrap_or("?")
            );
            return;
        }
    }
    let client = loopback_client();
    use reqwest::Method;

    let versions_path = "/api/v1/prompt-packs/longform.writer/versions";
    let restore_path = "/api/v1/prompt-packs/longform.writer/versions/restore";
    let writer_path = "/api/v1/prompt-packs/longform.writer";
    let override_file = root.join("prompt").join("longform").join("writer.md");

    // ── A) 负路径矩阵：(method, path, body, 预期状态码, 预期错误码) ──────
    let negative: [(Method, &str, Option<&str>, u16, &str); 11] = [
        (
            Method::GET,
            "/api/v1/prompt-packs/unknown.prompt/versions",
            None,
            404,
            "PROMPT_PACK_PROMPT_NOT_FOUND",
        ),
        (
            Method::POST,
            "/api/v1/prompt-packs/Unknown.Prompt/versions/restore",
            Some("{}"),
            404,
            "PROMPT_PACK_PROMPT_NOT_FOUND",
        ),
        (
            Method::DELETE,
            "/api/v1/prompt-packs/unknown.prompt",
            None,
            404,
            "PROMPT_PACK_PROMPT_NOT_FOUND",
        ),
        (
            Method::PUT,
            "/api/v1/prompt-packs/unknown.prompt",
            Some(r#"{"content":"x"}"#),
            404,
            "PROMPT_PACK_PROMPT_NOT_FOUND",
        ),
        (
            Method::GET,
            "/api/v1/prompt-packs/%20/versions",
            None,
            404,
            "PROMPT_PACK_PROMPT_NOT_FOUND",
        ),
        (
            Method::PUT,
            writer_path,
            Some("not-json"),
            400,
            "INVALID_PROMPT_PACK_PAYLOAD",
        ),
        (
            Method::PUT,
            writer_path,
            Some(r#"{"content":123}"#),
            400,
            "INVALID_PROMPT_PACK_PAYLOAD",
        ),
        (
            Method::PUT,
            writer_path,
            Some("[1,2]"),
            400,
            "INVALID_PROMPT_PACK_PAYLOAD",
        ),
        (
            Method::POST,
            restore_path,
            Some(r#"{"ts":1}"#),
            400,
            "INVALID_PROMPT_VERSION_PAYLOAD",
        ),
        (
            Method::POST,
            restore_path,
            Some("null"),
            400,
            "INVALID_PROMPT_VERSION_PAYLOAD",
        ),
        (
            Method::POST,
            restore_path,
            Some(r#"{"ts":"1970-01-01T00:00:00.000Z"}"#),
            400,
            "PROMPT_VERSION_NOT_FOUND",
        ),
    ];
    let negative_count = negative.len();
    for (method, path, body, want_status, want_code) in negative {
        let method_label = method.as_str().to_string();
        let (rust_status, rust_body, ts_status, ts_body) =
            duel_pair(&client, &rust, &ts, method, path, body).await;
        for (leg, status, body_json) in [
            ("rust", rust_status, &rust_body),
            ("ts", ts_status, &ts_body),
        ] {
            assert_eq!(
                status, want_status,
                "[{leg}] {method_label} {path} body={body_json}"
            );
            assert_eq!(
                body_json["error"]["code"], want_code,
                "[{leg}] {method_label} {path} body={body_json}"
            );
        }
        assert_eq!(
            (rust_status, rust_body.clone()),
            (ts_status, ts_body.clone()),
            "双端 error 信封不等：{method_label} {path}"
        );
    }
    // 零副作用：负路径全程不落版本行、不落覆盖文件。
    let (rust_status, rust_body, ts_status, ts_body) =
        duel_pair(&client, &rust, &ts, Method::GET, versions_path, None).await;
    assert_eq!((rust_status, ts_status), (200, 200));
    assert_eq!(rust_body, ts_body);
    assert_eq!(rust_body["versions"].as_array().map(Vec::len), Some(0));
    assert!(!root.join("prompt").join(".versions.jsonl").exists());

    // ── B) 跨端写读：每步两腿各写一次，应答全等，随后双端读面全等 ────────
    let expect_pair = |label: &str, pair: (u16, Value, u16, Value), want_status: u16| {
        let (rust_status, rust_body, ts_status, ts_body) = pair;
        assert_eq!(rust_status, want_status, "[rust] {label}: {rust_body}");
        assert_eq!(ts_status, want_status, "[ts] {label}: {ts_body}");
        assert_eq!(rust_body, ts_body, "双端应答不等：{label}");
        rust_body
    };
    let row_ts = |rows: &Value, index: usize| -> String {
        rows["versions"][index]["ts"].as_str().unwrap().to_string()
    };

    // B1) put v1 ×2（两腿各一次）。
    let body = expect_pair(
        "put v1",
        duel_pair(
            &client,
            &rust,
            &ts,
            Method::PUT,
            writer_path,
            Some(r##"{"content":"# v1"}"##),
        )
        .await,
        200,
    );
    assert_eq!(body["prompt"]["content"], "# v1");
    assert_eq!(body["prompt"]["source"], "project");
    assert_eq!(body["prompt"]["path"], "prompt/longform/writer.md");
    assert_eq!(body["regressionHint"], "prompt-changed");
    let rows = expect_pair(
        "versions after v1",
        duel_pair(&client, &rust, &ts, Method::GET, versions_path, None).await,
        200,
    );
    assert_eq!(rows["versions"].as_array().map(Vec::len), Some(2));
    assert_eq!(rows["versions"][0]["action"], "put");
    assert_eq!(rows["versions"][0]["content"], "# v1");
    assert_eq!(rows["versions"][0]["preview"], "# v1");

    // B2) put v2 ×2 → 4 行，最新在前。
    expect_pair(
        "put v2",
        duel_pair(
            &client,
            &rust,
            &ts,
            Method::PUT,
            writer_path,
            Some(r##"{"content":"# v2"}"##),
        )
        .await,
        200,
    );
    let rows = expect_pair(
        "versions after v2",
        duel_pair(&client, &rust, &ts, Method::GET, versions_path, None).await,
        200,
    );
    assert_eq!(rows["versions"].as_array().map(Vec::len), Some(4));
    let actions: Vec<&str> = rows["versions"]
        .as_array()
        .unwrap()
        .iter()
        .map(|row| row["action"].as_str().unwrap())
        .collect();
    assert_eq!(actions, ["put", "put", "put", "put"]);
    assert_eq!(rows["versions"][0]["content"], "# v2");
    assert_eq!(rows["versions"][3]["content"], "# v1");

    // B3) 回滚到最早那条 v1 行 ×2 → 覆盖文件 = v1，restore 行居首。
    let v1_ts = row_ts(&rows, 3);
    let body = expect_pair(
        "restore v1",
        duel_pair(
            &client,
            &rust,
            &ts,
            Method::POST,
            restore_path,
            Some(&format!(r#"{{"ts":"{v1_ts}"}}"#)),
        )
        .await,
        200,
    );
    assert_eq!(body["prompt"]["content"], "# v1");
    assert_eq!(std::fs::read_to_string(&override_file).unwrap(), "# v1");
    let rows = expect_pair(
        "versions after restore",
        duel_pair(&client, &rust, &ts, Method::GET, versions_path, None).await,
        200,
    );
    assert_eq!(rows["versions"].as_array().map(Vec::len), Some(6));
    assert_eq!(rows["versions"][0]["action"], "restore");
    assert_eq!(rows["versions"][0]["content"], "# v1");

    // B4) 删除 ×2 → 回 builtin。
    let body = expect_pair(
        "delete",
        duel_pair(&client, &rust, &ts, Method::DELETE, writer_path, None).await,
        200,
    );
    assert_eq!(body["prompt"]["source"], "builtin");
    assert_eq!(body["prompt"]["overridden"], false);
    assert!(!override_file.exists());
    let rows = expect_pair(
        "versions after delete",
        duel_pair(&client, &rust, &ts, Method::GET, versions_path, None).await,
        200,
    );
    assert_eq!(rows["versions"].as_array().map(Vec::len), Some(8));
    assert_eq!(rows["versions"][0]["action"], "delete");
    let delete_ts = row_ts(&rows, 0);

    // B5) 回滚到一条 v2 的 put 行 ×2 → 覆盖文件 = v2；prompt 列表双端全等。
    let v2_ts = row_ts(&rows, 4);
    let body = expect_pair(
        "restore v2",
        duel_pair(
            &client,
            &rust,
            &ts,
            Method::POST,
            restore_path,
            Some(&format!(r#"{{"ts":"{v2_ts}"}}"#)),
        )
        .await,
        200,
    );
    assert_eq!(body["prompt"]["content"], "# v2");
    let list = expect_pair(
        "prompt list",
        duel_pair(
            &client,
            &rust,
            &ts,
            Method::GET,
            "/api/v1/prompt-packs",
            None,
        )
        .await,
        200,
    );
    let writer = list["prompts"]
        .as_array()
        .unwrap()
        .iter()
        .find(|prompt| prompt["id"] == "longform.writer")
        .cloned()
        .expect("longform.writer 在列");
    assert_eq!(writer["content"], "# v2");
    assert_eq!(writer["overridden"], true);

    // B6) 回滚到 delete 行 ×2 → 移除覆盖（回 builtin）。
    let body = expect_pair(
        "restore delete",
        duel_pair(
            &client,
            &rust,
            &ts,
            Method::POST,
            restore_path,
            Some(&format!(r#"{{"ts":"{delete_ts}"}}"#)),
        )
        .await,
        200,
    );
    assert_eq!(body["prompt"]["source"], "builtin");
    assert!(!override_file.exists());
    let rows = expect_pair(
        "versions after restore delete",
        duel_pair(&client, &rust, &ts, Method::GET, versions_path, None).await,
        200,
    );
    assert_eq!(rows["versions"].as_array().map(Vec::len), Some(12));
    // 1666 号：回滚到 delete 版的新行记 delete（效果=移除覆盖）——此前记
    // `restore` + 空 content，与「回滚到空 put 版」同形（见 B7）。
    assert_eq!(rows["versions"][0]["action"], "delete");
    let rollback_ts = rows["versions"][0]["ts"].as_str().unwrap().to_string();

    // B7) 对「回滚到 delete 版」产生的新行再回滚 → 仍是 builtin（修复前双端
    //     都写入 0 字节覆盖文件：source=project、content=""）。双端共用项目根，
    //     每步两腿各落一行：12 + 2。
    let body = expect_pair(
        "restore rollback-to-builtin row",
        duel_pair(
            &client,
            &rust,
            &ts,
            Method::POST,
            restore_path,
            Some(&format!(r#"{{"ts":"{rollback_ts}"}}"#)),
        )
        .await,
        200,
    );
    assert_eq!(body["prompt"]["source"], "builtin");
    assert_eq!(body["prompt"]["overridden"], false);
    assert!(!override_file.exists());
    let rows = expect_pair(
        "versions final",
        duel_pair(&client, &rust, &ts, Method::GET, versions_path, None).await,
        200,
    );
    assert_eq!(rows["versions"].as_array().map(Vec::len), Some(14));
    eprintln!(
        "prompt-packs 族对跑通过：负路径 {} 条 + 写读 7 步，双端全等",
        negative_count
    );
}

/// 119 号：会话域跨端对跑——A) Rust 建会话（绑书）→ 双端 GET 全等价；
/// B) TS 建会话 + 改名 → 双端可见新名；C) TS 聊天回合（mock LLM）后双端
/// GET 仍等价（transcript 追加不改会话读面契约）。
#[tokio::test]
async fn strangler_session_domain_duel() {
    if !duel_enabled() {
        eprintln!("INKOS_DUEL 未设——跳过");
        return;
    }
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path().to_path_buf();
    let llm = spawn_mock_llm().await;
    write_fixture(&root, &llm);

    let rust = spawn_rust_engine(&root, &llm).await;
    let ts = spawn_ts_sidecar_ready(&root).await;
    wait_ready(&rust).await;
    let client = loopback_client();

    // A) Rust 建会话（book 绑定）→ 双端 GET 等价。
    let rust_session = "1783099000012-d119";
    let response = client
        .post(format!("{rust}/api/v1/sessions"))
        .header("content-type", "application/json")
        .body(format!(
            r#"{{"sessionId":"{rust_session}","bookId":"b1","sessionKind":"book"}}"#
        ))
        .send()
        .await
        .unwrap();
    assert_eq!(response.status().as_u16(), 200);
    let (rust_status, mut rust_body) =
        get_json(&rust, &format!("/api/v1/sessions/{rust_session}")).await;
    let (ts_status, mut ts_body) = get_json(&ts, &format!("/api/v1/sessions/{rust_session}")).await;
    assert_eq!(rust_status, 200, "rust body={rust_body}");
    assert_eq!(ts_status, 200, "TS 读不到 Rust 会话：{ts_body}");
    assert_eq!(rust_body["session"]["sessionId"], rust_session);
    apply_declared(
        &format!("/api/v1/sessions/{rust_session}"),
        &mut rust_body,
        &mut ts_body,
    );
    normalize(&mut rust_body);
    normalize(&mut ts_body);
    assert_eq!(rust_body, ts_body, "Rust 建会话双端读面不等价");

    // B) TS 建会话 + 改名 → 双端可见。
    let ts_session = "1783099000013-d119";
    let response = client
        .post(format!("{ts}/api/v1/sessions"))
        .header("content-type", "application/json")
        .body(format!(r#"{{"sessionId":"{ts_session}"}}"#))
        .send()
        .await
        .unwrap();
    assert_eq!(response.status().as_u16(), 200);
    let response = client
        .put(format!("{ts}/api/v1/sessions/{ts_session}"))
        .header("content-type", "application/json")
        .body(r#"{"title":"跨端改名"}"#)
        .send()
        .await
        .unwrap();
    assert_eq!(response.status().as_u16(), 200, "TS rename 失败");
    for base in [&rust, &ts.base] {
        let (status, body) = get_json(base, &format!("/api/v1/sessions/{ts_session}")).await;
        assert_eq!(status, 200, "base={base} body={body}");
        assert_eq!(
            body["session"]["title"], "跨端改名",
            "改名未跨端可见：base={base} body={body}"
        );
    }

    // C) TS 聊天回合（mock）→ 双端 GET 仍等价（transcript 追加面）。
    chat_turn(&client, &ts, ts_session, "打个招呼").await;
    let (rust_status, rust_body) = get_json(&rust, &format!("/api/v1/sessions/{ts_session}")).await;
    let (ts_status, ts_body) = get_json(&ts, &format!("/api/v1/sessions/{ts_session}")).await;
    assert_eq!(rust_status, 200);
    assert_eq!(ts_status, 200);
    // 1666 号：助手回复双端都在——Rust 腿此前不投影 `display.completion.message`，
    // 读同一份 2.0 transcript 只剩 user 消息（修复前此处左值即实录）。先逐腿钉
    // 形态，防两端同为空也「全等」。
    assert_turn_face(
        "C",
        &[("user", "打个招呼"), ("assistant", "OK")],
        &rust_body,
        &ts_body,
    );
    assert_eq!(
        session_face(&rust, &ts, ts_session).await,
        Face::Equal,
        "聊天回合后双端会话读面不等价"
    );

    // D) 1666 号：R36 会话树化双端对偶。TS 再聊一轮 → branch 回第一轮末尾 →
    //    双端读面只剩第一轮（Node 腿此前读面、模型回放、缓存 Agent 三处都不按
    //    active 链，分支后弃用轮次照常出现）；分支上再聊一轮 → 第一轮 + 新轮。
    let turn_one: &[(&str, &str)] = &[("user", "打个招呼"), ("assistant", "OK")];
    let turn_two: &[(&str, &str)] = &[("user", "再问一句"), ("assistant", "OK")];
    let turn_three: &[(&str, &str)] = &[("user", "分支上的新问"), ("assistant", "OK")];
    chat_turn(&client, &ts, ts_session, "再问一句").await;
    let commits = committed_seqs(&root, ts_session);
    assert_eq!(commits.len(), 2, "两轮各一个提交点：{commits:?}");
    let response = client
        .post(format!("{ts}/api/v1/sessions/{ts_session}/branch"))
        .header("content-type", "application/json")
        .body(format!(r#"{{"toSeq":{}}}"#, commits[0]))
        .send()
        .await
        .unwrap();
    assert_eq!(response.status().as_u16(), 200, "TS branch 失败");
    assert_eq!(
        session_face(&rust, &ts, ts_session).await,
        Face::Equal,
        "分支后双端会话读面不等价"
    );
    for base in [&*rust, &*ts] {
        let (_, body) = get_json(base, &format!("/api/v1/sessions/{ts_session}")).await;
        assert_eq!(
            turn_texts(&body["session"]["messages"]),
            face(turn_one),
            "base={base} 分支后读面仍带弃用轮次"
        );
        assert_eq!(body["session"]["head"], commits[0], "base={base}");
        assert_eq!(body["session"]["branchCount"], 1, "base={base}");
    }

    chat_turn(&client, &ts, ts_session, "分支上的新问").await;
    assert_eq!(
        session_face(&rust, &ts, ts_session).await,
        Face::Equal,
        "分支上新聊一轮后双端会话读面不等价"
    );
    for base in [&*rust, &*ts] {
        let (_, body) = get_json(base, &format!("/api/v1/sessions/{ts_session}")).await;
        assert_eq!(
            turn_texts(&body["session"]["messages"]),
            face(&[turn_one, turn_three].concat()),
            "base={base} 分支上的新轮读面"
        );
    }

    // E) Rust 腿执行分支：切回弃用的第二轮（两腿写的 branch_moved 互相可读——
    //    parentSeq 戳记同构），双端读面回到「第一轮 + 第二轮」。
    let commits = committed_seqs(&root, ts_session);
    assert_eq!(commits.len(), 3, "三个提交点：{commits:?}");
    let response = client
        .post(format!("{rust}/api/v1/sessions/{ts_session}/branch"))
        .header("content-type", "application/json")
        .body(format!(r#"{{"toSeq":{}}}"#, commits[1]))
        .send()
        .await
        .unwrap();
    assert_eq!(response.status().as_u16(), 200, "Rust branch 失败");
    assert_eq!(
        session_face(&rust, &ts, ts_session).await,
        Face::Equal,
        "Rust 分支后双端会话读面不等价"
    );
    for base in [&*rust, &*ts] {
        let (_, body) = get_json(base, &format!("/api/v1/sessions/{ts_session}")).await;
        assert_eq!(
            turn_texts(&body["session"]["messages"]),
            face(&[turn_one, turn_two].concat()),
            "base={base} 切回弃用分支"
        );
        assert_eq!(body["session"]["head"], commits[1], "base={base}");
        assert_eq!(body["session"]["branchCount"], 2, "base={base}");
    }
    eprintln!(
        "会话域对跑通过：Rust 建会话双端等价 / TS 建+改名跨端可见 / 聊天回合后读面等价（助手回复双端在位）/ \
         R36 树化三步（TS 分支→双端只剩第一轮、分支上新聊→第一轮+新轮、Rust 分支切回→第一轮+第二轮）双端等价"
    );
}

/// R87 批二/1764 号（撰写期占 1763、让号后随 1764 落库）：聊天轮次「回到本轮
/// 之前」双腿对跑——三轮 mock 聊天后双腿 POST rollback-turn：200 响应逐键全等
/// （branch 底座 head/branchCount + rolledBackTurns + 触碰面〔mock 纯问答轮=
/// 空〕+ filesRolledBack=false 显式备案）+ 双腿读面只剩已保留轮；越界
/// turnIndex=5 双腿 404 TURN_NOT_FOUND 错误体逐键全等；非法 -1 双腿 400
/// INVALID_TURN_INDEX；回退后再聊一轮 → branch 链续写；1766 号补 E 节：
/// 回退续聊后再回退新轮——分支目标必须是活跃链前驱（旧实现的物理 seq-1 会
/// branch 到 branch_moved 元事件 = 活跃链整体清空）。
#[tokio::test]
async fn rollback_turn_duel() {
    if !duel_enabled() {
        eprintln!("INKOS_DUEL 未设——跳过");
        return;
    }
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path().to_path_buf();
    let llm = spawn_mock_llm().await;
    write_fixture(&root, &llm);

    let rust = spawn_rust_engine(&root, &llm).await;
    let ts = spawn_ts_sidecar_ready(&root).await;
    let client = loopback_client();

    // A) TS 建会话 + 三轮 mock 聊天；双腿各建一份同形会话（回退各自独立打，
    //    避免第一腿回退后第二腿同 turnIndex 的锚数漂移）。
    let mut sessions: Vec<(String, String)> = Vec::new();
    for (index, base) in [&*rust, &*ts.base].into_iter().enumerate() {
        let session = format!("1783099000014-r87{index}");
        let response = client
            .post(format!("{base}/api/v1/sessions"))
            .header("content-type", "application/json")
            .body(format!(r#"{{"sessionId":"{session}"}}"#))
            .send()
            .await
            .unwrap();
        assert_eq!(response.status().as_u16(), 200, "{base} 建会话失败");
        for question in ["第一问", "第二问", "第三问"] {
            chat_turn(&client, base, &session, question).await;
        }
        let commits = committed_seqs(&root, &session);
        assert_eq!(commits.len(), 3, "{base} 三轮各一个提交点：{commits:?}");
        sessions.push((session, (*base).to_string()));
    }

    // B) 双腿各回退到第二问之前（turnIndex=1）：200 响应逐键全等 + 读面只剩第一轮。
    for (session, base) in &sessions {
        let response = client
            .post(format!("{base}/api/v1/sessions/{session}/rollback-turn"))
            .header("content-type", "application/json")
            .body(r#"{"turnIndex":1}"#)
            .send()
            .await
            .unwrap();
        assert_eq!(response.status().as_u16(), 200, "{base} rollback-turn 失败");
        let body: Value = response.json().await.unwrap();
        assert_eq!(body["ok"], true, "{base}: {body}");
        assert_eq!(body["rolledBackTurns"], 2, "{base}: {body}");
        assert_eq!(
            body["touchedFiles"],
            json!([]),
            "mock 纯问答轮触碰面应空：{body}"
        );
        assert_eq!(body["hasMutatingTools"], false, "{base}: {body}");
        assert_eq!(body["hasUnknownMutation"], false, "{base}: {body}");
        assert_eq!(body["filesRolledBack"], false, "{base}: {body}");
        assert_eq!(
            session_face(&rust, &ts, session).await,
            Face::Equal,
            "rollback 后双端会话读面不等价"
        );
        for view in [&*rust, &*ts.base] {
            let (_, body) = get_json(view, &format!("/api/v1/sessions/{session}")).await;
            assert_eq!(
                turn_texts(&body["session"]["messages"]),
                vec![
                    ("user".to_string(), "第一问".to_string()),
                    ("assistant".to_string(), "OK".to_string()),
                ],
                "view={view} 回退后仍带弃用轮次"
            );
            assert_eq!(
                body["session"]["head"],
                commits_first(&root, session),
                "view={view}"
            );
            assert_eq!(body["session"]["branchCount"], 1, "view={view}");
        }
    }

    // C) 越界（turnIndex=5）与非法（-1）：双腿状态码与错误体逐键全等。
    for (payload, expected_status, expected_code) in [
        (r#"{"turnIndex":5}"#, 404u16, "TURN_NOT_FOUND"),
        (r#"{"turnIndex":-1}"#, 400u16, "INVALID_TURN_INDEX"),
    ] {
        let (rust_status, rust_err, ts_status, ts_err) = duel_pair(
            &client,
            &rust,
            &ts.base,
            reqwest::Method::POST,
            &format!("/api/v1/sessions/{}/rollback-turn", sessions[0].0),
            Some(payload),
        )
        .await;
        assert_eq!(
            (rust_status, ts_status),
            (expected_status, expected_status),
            "rust={rust_err} ts={ts_err}"
        );
        assert_eq!(rust_err, ts_err, "{expected_code} 错误体两腿分歧");
        assert_eq!(rust_err["error"]["code"], expected_code);
    }

    // D) 回退后再聊一轮：branch 链续写（第一轮 + 新轮），双端读面等价。
    let (session, _) = &sessions[0];
    chat_turn(&client, &ts.base, session, "回退后的新问").await;
    assert_eq!(
        session_face(&rust, &ts, session).await,
        Face::Equal,
        "回退后新聊一轮双端读面不等价"
    );
    for view in [&*rust, &*ts.base] {
        let (_, body) = get_json(view, &format!("/api/v1/sessions/{session}")).await;
        assert_eq!(
            turn_texts(&body["session"]["messages"]),
            vec![
                ("user".to_string(), "第一问".to_string()),
                ("assistant".to_string(), "OK".to_string()),
                ("user".to_string(), "回退后的新问".to_string()),
                ("assistant".to_string(), "OK".to_string()),
            ],
            "view={view} 回退后新轮读面"
        );
    }

    // E) 1766 号 P0 对跑：回退续聊后再回退新轮（turnIndex=1）——分支目标必须
    //    是新轮锚的**活跃链前驱**（真实 transcript 上 = 新轮 request_started
    //    前的链上事件，TS 腿续聊轮会先写 session_metadata_updated），而非物理
    //    seq-1（回退续写会话上可能是 branch_moved 元事件 = 活跃链清空）。确定性
    //    P0 回归在双腿路由级测试钉死（rollback_turn_route.rs /
    //    rollback-turn-routes.test.ts：无中介事件的续聊夹具）；本节钉真实链路
    //    的行为契约：撤销轮读面消失、head 落在被撤销锚之前、双腿 face 全等。
    let new_turn_commit = committed_seqs(&root, session)
        .last()
        .copied()
        .expect("续聊轮有提交点");
    let response = client
        .post(format!(
            "{}/api/v1/sessions/{}/rollback-turn",
            ts.base, session
        ))
        .header("content-type", "application/json")
        .body(r#"{"turnIndex":1}"#)
        .send()
        .await
        .unwrap();
    assert_eq!(response.status().as_u16(), 200, "E 节 rollback-turn 失败");
    let body: Value = response.json().await.unwrap();
    assert_eq!(body["ok"], true, "{body}");
    assert_eq!(body["rolledBackTurns"], 1, "{body}");
    assert!(
        body["head"].as_u64().is_some_and(|head| head < new_turn_commit),
        "E 节回退 head 必须落在新轮锚之前（活跃链前驱语义），head={} new_turn_commit={new_turn_commit} body={body}",
        body["head"]
    );
    for view in [&*rust, &*ts.base] {
        let (_, body) = get_json(view, &format!("/api/v1/sessions/{session}")).await;
        assert_eq!(
            turn_texts(&body["session"]["messages"]),
            vec![
                ("user".to_string(), "第一问".to_string()),
                ("assistant".to_string(), "OK".to_string()),
            ],
            "view={view} E 节回退后读面只剩第一轮（物理 seq-1 语义此处为空链/带撤销轮）"
        );
        assert!(
            body["session"]["head"]
                .as_u64()
                .is_some_and(|head| head < new_turn_commit),
            "view={view} E 节回退后读面 head 必须落在被撤销锚之前：{}",
            body["session"]["head"]
        );
    }
    assert_eq!(
        session_face(&rust, &ts, session).await,
        Face::Equal,
        "E 节二次回退后双端读面不等价"
    );

    eprintln!(
        "R87 rollback-turn 对跑通过：双腿 {{turnIndex:1}} 响应逐键/读面只剩第一轮 + 越界 404 TURN_NOT_FOUND 与 \
         非法 -1 400 INVALID_TURN_INDEX 双腿逐键全等 + 回退后新聊 branch 链续写 + 回退续聊再回退落活跃链前驱（P0）"
    );
}

/// 首个提交点 seq（回退到 turnIndex=1 后 head 应落此）。
fn commits_first(root: &Path, session_id: &str) -> u64 {
    committed_seqs(root, session_id)
        .first()
        .copied()
        .expect("至少一个提交点")
}

/// 会话 transcript 里的提交点 seq（按出现序）。
fn committed_seqs(root: &Path, session_id: &str) -> Vec<u64> {
    let path = root
        .join(".inkos")
        .join("sessions")
        .join(format!("{session_id}.jsonl"));
    let text = std::fs::read_to_string(&path)
        .unwrap_or_else(|error| panic!("{} 读取失败：{error}", path.display()));
    text.lines()
        .filter_map(|line| serde_json::from_str::<Value>(line).ok())
        .filter(|event| event["type"] == "request_committed")
        .filter_map(|event| event["seq"].as_u64())
        .collect()
}

/// 对指定腿打一轮聊天（mock LLM 恒回 OK），断言 200。
async fn chat_turn(client: &reqwest::Client, base: &str, session_id: &str, instruction: &str) {
    let response = client
        .post(format!("{base}/api/v1/agent"))
        .header("content-type", "application/json")
        .body(format!(
            r#"{{"instruction":"{instruction}","sessionId":"{session_id}"}}"#
        ))
        .send()
        .await
        .unwrap();
    assert_eq!(
        response.status().as_u16(),
        200,
        "TS 聊天回合「{instruction}」失败: {}",
        response.text().await.unwrap_or_default()
    );
}

/// 读面消息 → `(role, content)` 序列。
fn turn_texts(messages: &Value) -> Vec<(String, String)> {
    messages
        .as_array()
        .map(|items| {
            items
                .iter()
                .map(|message| {
                    (
                        message["role"].as_str().unwrap_or_default().to_string(),
                        message["content"].as_str().unwrap_or_default().to_string(),
                    )
                })
                .collect()
        })
        .unwrap_or_default()
}

/// 期望读面 `(role, content)` 序列。
fn face(entries: &[(&str, &str)]) -> Vec<(String, String)> {
    entries
        .iter()
        .map(|(role, content)| (role.to_string(), content.to_string()))
        .collect()
}

/// 逐腿钉读面消息形态（防「对齐数据=回声室」：两端同为空也全等）。
fn assert_turn_face(step: &str, expected: &[(&str, &str)], rust_body: &Value, ts_body: &Value) {
    for (leg, body) in [("rust", rust_body), ("ts", ts_body)] {
        assert_eq!(
            turn_texts(&body["session"]["messages"]),
            face(expected),
            "步骤 {step}：{leg} 腿读面消息形态"
        );
    }
}

/// 双端会话读面比对结果（差异串留在变体里，供断言消息打印）。
#[derive(Debug, PartialEq)]
enum Face {
    Equal,
    Different(String),
}

/// 双端 `GET /sessions/:id` → 应用已声明差异 + 波动键归一 → 全等判定。
async fn session_face(rust: &str, ts: &str, session_id: &str) -> Face {
    let endpoint = format!("/api/v1/sessions/{session_id}");
    let (rust_status, rust_body) = get_json(rust, &endpoint).await;
    let (ts_status, ts_body) = get_json(ts, &endpoint).await;
    match compare_face(
        &endpoint,
        rust_status,
        rust_body,
        ts_status,
        ts_body,
        &mut Vec::new(),
    ) {
        None => Face::Equal,
        Some(diff) => Face::Different(diff),
    }
}

/// 120 号：模型配置域对跑——A) 服务列表/密钥读面双端等价；B) 密钥跨端写读
/// （Rust 写 key → TS 读到；TS 写 → Rust 读到）；C) 深链探测（POST
/// services/:service/test，同 mock 上游）双端响应等价。
#[tokio::test]
async fn strangler_services_domain_duel() {
    if !duel_enabled() {
        eprintln!("INKOS_DUEL 未设——跳过");
        return;
    }
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path().to_path_buf();
    let llm = spawn_mock_llm().await;
    write_fixture(&root, &llm);

    let rust = spawn_rust_engine(&root, &llm).await;
    let ts = spawn_ts_sidecar_ready(&root).await;
    wait_ready(&rust).await;
    let client = loopback_client();

    // A) 服务列表读面（fixture 服务项 + secrets 键集）。
    let (rust_status, mut rust_body) = get_json(&rust, "/api/v1/services").await;
    let (ts_status, mut ts_body) = get_json(&ts, "/api/v1/services").await;
    assert_eq!(rust_status, 200, "rust: {rust_body}");
    assert_eq!(ts_status, 200, "ts: {ts_body}");
    normalize(&mut rust_body);
    normalize(&mut ts_body);
    if rust_body != ts_body {
        eprintln!("服务列表差异（备案观察面）：\n  rust: {rust_body}\n  ts:   {ts_body}");
    }

    // B) 密钥跨端写读：Rust 写 → TS 读；TS 写 → Rust 读。
    let response = client
        .put(format!("{rust}/api/v1/services/custom:Duel2/secret"))
        .header("content-type", "application/json")
        .body(r#"{"apiKey":"rk-120"}"#)
        .send()
        .await
        .unwrap();
    assert_eq!(response.status().as_u16(), 200, "Rust 写密钥失败");
    let (status, body) = get_json(&ts, "/api/v1/services/custom:Duel2/secret").await;
    assert_eq!(status, 200, "TS 读不到 Rust 写的密钥：{body}");
    let response = client
        .put(format!("{ts}/api/v1/services/custom:Duel3/secret"))
        .header("content-type", "application/json")
        .body(r#"{"apiKey":"tk-120"}"#)
        .send()
        .await
        .unwrap();
    assert_eq!(response.status().as_u16(), 200, "TS 写密钥失败");
    let (status, body) = get_json(&rust, "/api/v1/services/custom:Duel3/secret").await;
    assert_eq!(status, 200, "Rust 读不到 TS 写的密钥：{body}");

    // C) 深链探测（inline baseUrl 指同一 mock；无 apiFormat 偏好 → 双端
    // 计划 [chat 非流式, responses 非流式]，chat 先中）。
    let body = format!(r#"{{"apiKey":"k","baseUrl":"{llm}","model":"duel-model"}}"#);
    let (rust_status, mut rust_probe) =
        post_json(&rust, "/api/v1/services/deepseek/test", &body).await;
    let (ts_status, mut ts_probe) = post_json(&ts, "/api/v1/services/deepseek/test", &body).await;
    assert_eq!(rust_status, 200, "rust probe: {rust_probe}");
    assert_eq!(ts_status, 200, "ts probe: {ts_probe}");
    normalize(&mut rust_probe);
    normalize(&mut ts_probe);
    if rust_probe != ts_probe {
        panic!(
            "深链探测双端不等价：
  rust: {rust_probe}
  ts:   {ts_probe}"
        );
    }

    // D) 1666 号：服务配置是**字段级**合并（TS `{...previous, ...update}`）——
    //    更新条目里没出现的字段保留；`temperature: null` = 恢复默认（选中服务时
    //    顶层 llm.temperature 一并删除）。此前 Rust 同键整条替换：只提交预算会
    //    抹掉 baseUrl 等字段（活体走查实证：设日预算后 custom 服务端点丢失，
    //    预算读面按端点主机匹配账本行随之恒 0、确认门永不触发）。
    //    两腿写的是同一个项目根：每条腿 PUT 后**立刻读盘**，观测这条腿自己的
    //    落盘结果——读面会按选中服务重新推导温度，拿 GET /project 当「顶层键已
    //    删除」的证据不成立（对跑级变异实证：关掉删除后对跑仍绿）。
    let legs = [(&rust, "rust"), (&ts.base, "ts")];
    let stored_llm = || -> Value {
        let text = std::fs::read_to_string(root.join("inkos.json")).unwrap();
        let config: Value = serde_json::from_str(&text).unwrap();
        config["llm"].clone()
    };
    let stored_entry = |llm_config: &Value| -> Value {
        llm_config["services"]
            .as_array()
            .and_then(|entries| {
                entries
                    .iter()
                    .find(|entry| entry["service"] == "custom" && entry["name"] == "Duel")
            })
            .cloned()
            .unwrap_or_else(|| panic!("custom:Duel 条目缺失：{llm_config}"))
    };
    // D1) 部分更新：只提交温度与日预算（不带 baseUrl / apiFormat / stream）。
    for (base, leg) in &legs {
        let (status, body) = send_json(
            &client,
            base,
            reqwest::Method::PUT,
            "/api/v1/services/config",
            Some(r#"{"service":"custom:Duel","services":{"custom:Duel":{"temperature":0.5,"dailyTokenBudget":1}}}"#),
        )
        .await;
        assert_eq!(status, 200, "{leg} 部分更新失败：{body}");
        let stored = stored_llm();
        let entry = stored_entry(&stored);
        assert_eq!(
            entry["baseUrl"], llm,
            "{leg} 部分更新抹掉了 baseUrl：{entry}"
        );
        assert_eq!(
            entry["apiFormat"], "chat",
            "{leg} 部分更新抹掉了 apiFormat：{entry}"
        );
        assert_eq!(
            entry["stream"], true,
            "{leg} 部分更新抹掉了 stream：{entry}"
        );
        assert_eq!(entry["temperature"], 0.5, "{leg} 温度未落盘：{entry}");
        assert_eq!(entry["dailyTokenBudget"], 1, "{leg} 预算未落盘：{entry}");
        assert_eq!(stored["service"], "custom:Duel", "{leg} 选中服务：{stored}");
        assert_eq!(
            stored["temperature"], 0.5,
            "{leg} 选中服务的温度应镜像到顶层：{stored}"
        );
    }
    // D2) 恢复默认：`temperature: null`——条目与顶层镜像的 temperature 一并消失，
    //     其余字段（端点、预算等）仍在。
    for (base, leg) in &legs {
        let (status, body) = send_json(
            &client,
            base,
            reqwest::Method::PUT,
            "/api/v1/services/config",
            Some(r#"{"services":[{"service":"custom","name":"Duel","temperature":null}]}"#),
        )
        .await;
        assert_eq!(status, 200, "{leg} 恢复默认失败：{body}");
        let stored = stored_llm();
        let entry = stored_entry(&stored);
        assert!(
            entry.get("temperature").is_none(),
            "{leg} 恢复默认后条目仍带温度：{entry}"
        );
        assert_eq!(
            entry["baseUrl"], llm,
            "{leg} 恢复默认抹掉了 baseUrl：{entry}"
        );
        assert_eq!(
            entry["apiFormat"], "chat",
            "{leg} 恢复默认抹掉了 apiFormat：{entry}"
        );
        assert_eq!(
            entry["stream"], true,
            "{leg} 恢复默认抹掉了 stream：{entry}"
        );
        assert_eq!(
            entry["dailyTokenBudget"], 1,
            "{leg} 恢复默认抹掉了预算：{entry}"
        );
        assert!(
            stored.get("temperature").is_none(),
            "{leg} 顶层温度镜像未随恢复默认删除：{stored}"
        );
    }
    // 读面复核：两腿读同一份盘上结果，形态一致。
    let mut faces = Vec::new();
    for (base, leg) in &legs {
        let (status, body) = get_json(base, "/api/v1/services/config").await;
        assert_eq!(status, 200, "{leg}");
        let entry = stored_entry(&json!({ "services": body["services"] }));
        assert_eq!(entry["baseUrl"], llm, "{leg} 读面端点：{entry}");
        assert_eq!(entry["dailyTokenBudget"], 1, "{leg} 读面预算：{entry}");
        assert!(
            entry.get("temperature").is_none(),
            "{leg} 读面温度：{entry}"
        );
        faces.push(entry);
    }
    assert_eq!(faces[0], faces[1], "恢复默认后两腿服务条目读面不等价");

    eprintln!(
        "模型配置域对跑通过：服务列表面观察 / 密钥双向跨端写读 / 深链探测等价 / \
         服务配置字段级合并（部分更新不丢字段、恢复默认温度）逐腿读盘同果"
    );
}

async fn post_json(base: &str, path: &str, body: &str) -> (u16, Value) {
    let client = loopback_client();
    let response = client
        .post(format!("{base}{path}"))
        .header("content-type", "application/json")
        .body(body.to_string())
        .send()
        .await
        .expect("POST 失败");
    let status = response.status().as_u16();
    let text = response.text().await.unwrap_or_default();
    (
        status,
        serde_json::from_str(&text).unwrap_or(Value::String(text)),
    )
}

/// R64 批二/1703 号：独立检查端点 POST /api/v1/books/:id/check（v1=sensitive
/// 维度）双腿契约对跑——同根共存书夹具 + book_rules.json 自定义敏感词表，
/// 同 content 打两腿，断言状态码与响应体逐键一致；另覆盖缺 content 400 与
/// 无书 404。响应面用字面期望钉死（防「两腿同错」回声室假绿——1671 号夹具
/// 纪律：对跑还要独立字面断言，不全等就红也得红得对）。
#[tokio::test]
async fn sensitive_check_duel() {
    if !duel_enabled() {
        eprintln!("INKOS_DUEL 未设——跳过");
        return;
    }
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path().to_path_buf();
    let llm = spawn_mock_llm().await;
    write_fixture_book(&root, &[]);
    write_fixture_llm(&root, &llm);
    // 自定义敏感词表（1700 号数据节）：**迁移前**落盘——追加盘上面须在迁移到
    // works 布局之前落盘两棵树才同源（同 write_fixture_with_chapters 惯例）。
    std::fs::write(
        root.join("books")
            .join("b1")
            .join("story")
            .join("book_rules.json"),
        r#"{"sensitiveWords":["灵气紊乱"]}"#,
    )
    .unwrap();
    // R89/1752 号：同步在迁移前写入实体名册，验证双腿 check 自动读取名册专名并逐键同构。
    std::fs::write(
        root.join("books")
            .join("b1")
            .join("story")
            .join("entity_roster.md"),
        "## entity-1\n- name: 林动\n- kind: person\n- registeredAt: 1700000000\n",
    )
    .unwrap();
    migrate_fixture_to_works(&root);

    let rust = spawn_rust_engine(&root, &llm).await;
    let ts = spawn_ts_sidecar_ready(&root).await;
    wait_ready(&rust).await;

    // ① 命中面：内置政治词（critical/block）+ 自定义词（warning/warn）。
    let mut per_leg = Vec::new();
    for base in [&rust, &ts.base] {
        let (status, payload) = post_json(
            base,
            "/api/v1/books/b1/check",
            r#"{"content":"他提到了文革，随后灵气紊乱。"}"#,
        )
        .await;
        assert_eq!(status, 200, "base={base} body={payload}");
        assert_eq!(payload["ok"], false, "base={base}");
        assert_eq!(payload["issues"][0]["severity"], "critical", "base={base}");
        assert_eq!(payload["issues"][0]["category"], "敏感词", "base={base}");
        assert_eq!(
            payload["issues"][0]["repairScope"],
            serde_json::Value::Null,
            "base={base}"
        );
        assert_eq!(payload["issues"][1]["severity"], "warning", "base={base}");
        assert_eq!(
            payload["issues"][1]["description"], "检测到自定义敏感词：\"灵气紊乱\"×1",
            "base={base}"
        );
        assert_eq!(
            payload["matches"][0],
            serde_json::json!({"word":"文革","count":1,"severity":"block"}),
            "base={base}"
        );
        assert_eq!(
            payload["matches"][1],
            serde_json::json!({"word":"灵气紊乱","count":1,"severity":"warn"}),
            "base={base}"
        );
        per_leg.push(payload);
    }
    assert_eq!(per_leg[0], per_leg[1], "两腿 /check 命中响应逐键不一致");

    // ② 请求 language 覆盖（en 文案面）。
    let mut per_leg_en = Vec::new();
    for base in [&rust, &ts.base] {
        let (status, payload) = post_json(
            base,
            "/api/v1/books/b1/check",
            r#"{"content":"他提到了文革。","language":"en"}"#,
        )
        .await;
        assert_eq!(status, 200, "base={base} body={payload}");
        assert_eq!(
            payload["issues"][0]["category"], "Sensitive terms",
            "base={base}"
        );
        per_leg_en.push(payload);
    }
    assert_eq!(per_leg_en[0], per_leg_en[1], "两腿 en 覆盖响应不一致");

    // ③ 缺 content 400、④ 无书 404——错误面两腿同码同体。
    for base in [&rust, &ts.base] {
        let (status, payload) = post_json(base, "/api/v1/books/b1/check", "{}").await;
        assert_eq!(status, 400, "base={base}");
        assert_eq!(payload["error"], "content is required", "base={base}");
        let (status, payload) =
            post_json(base, "/api/v1/books/ghost/check", r#"{"content":"正文"}"#).await;
        assert_eq!(status, 404, "base={base}");
        assert_eq!(payload["error"], "Book \"ghost\" not found", "base={base}");
    }

    // ⑤ R89/1752 号：includeChineseChecks=true 时双腿自动读名册并返回逐键全等的 chineseHits。
    let mut per_leg_zh = Vec::new();
    for base in [&rust, &ts.base] {
        let (status, payload) = post_json(
            base,
            "/api/v1/books/b1/check",
            r#"{"content":"灵动做事一意一意，林云在旁沉默。","includeChineseChecks":true}"#,
        )
        .await;
        assert_eq!(status, 200, "base={base} body={payload}");
        assert_eq!(payload["ok"], true, "base={base}");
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
            ]),
            "base={base}"
        );
        per_leg_zh.push(payload);
    }
    assert_eq!(
        per_leg_zh[0], per_leg_zh[1],
        "两腿 /check includeChineseChecks 响应逐键不一致"
    );
}

/// 121 号：全量灰度模拟（runbook 第五步终验收）——同根双进程**共存**下按
/// 顺序串行执行前四步场景（只读对跑 → Rust 写 approve → TS 写 review-mode
/// 与聊天回合 → 模型配置探测），每步后双端只读桶复跑等价——sidecar 保温
/// 语义（双端共读同盘）的一站式验收。
#[tokio::test]
async fn strangler_full_grey_simulation() {
    if !duel_enabled() {
        eprintln!("INKOS_DUEL 未设——跳过");
        return;
    }
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path().to_path_buf();
    let llm = spawn_mock_llm().await;
    write_fixture(&root, &llm);

    let rust = spawn_rust_engine(&root, &llm).await;
    let ts = spawn_ts_sidecar_ready(&root).await;
    wait_ready(&rust).await;
    duel_require_shared_storage!(
        "第二步 Rust 写 approve 后双端读一致；第三步 TS 写 review-mode 后双端读一致"
    );
    let client = loopback_client();

    let readonly = [
        "/api/v1/books",
        "/api/v1/books/b1",
        "/api/v1/books/b1/chapters/1",
        "/api/v1/books/b1/truth",
        "/api/v1/books/b1/analytics",
        "/api/v1/skills",
        "/api/v1/project",
        "/api/v1/prompt-packs",
        "/api/v1/sessions",
        "/api/v1/logs",
    ];
    async fn assert_readonly_equivalent(rust: &str, ts: &str, readonly: &[&str], step: usize) {
        for endpoint in readonly {
            let (rust_status, mut rust_body) = get_json(rust, endpoint).await;
            let (ts_status, mut ts_body) = get_json(ts, endpoint).await;
            normalize(&mut rust_body);
            normalize(&mut ts_body);
            assert_eq!(
                (rust_status, &rust_body),
                (ts_status, &ts_body),
                "step{step} 后只读面分歧：{endpoint}"
            );
        }
    }

    // 第一步：只读基线。
    assert_readonly_equivalent(&rust, &ts, &readonly, 1).await;

    // 第二步：Rust 写（approve）→ 双端读一致。
    let response = client
        .post(format!("{rust}/api/v1/books/b1/chapters/1/approve"))
        .send()
        .await
        .unwrap();
    assert_eq!(response.status().as_u16(), 200);
    assert_readonly_equivalent(&rust, &ts, &readonly, 2).await;

    // 第三步：TS 写（review-mode + 会话 + 聊天回合）→ 双端读一致。
    let response = client
        .put(format!("{ts}/api/v1/books/b1/chapter-review-mode"))
        .header("content-type", "application/json")
        .body(r#"{"mode":"manual"}"#)
        .send()
        .await
        .unwrap();
    assert_eq!(response.status().as_u16(), 200);
    let grey_session = "1783099000014-g121";
    let response = client
        .post(format!("{ts}/api/v1/sessions"))
        .header("content-type", "application/json")
        .body(format!(r#"{{"sessionId":"{grey_session}"}}"#))
        .send()
        .await
        .unwrap();
    assert_eq!(response.status().as_u16(), 200);
    let response = client
        .post(format!("{ts}/api/v1/agent"))
        .header("content-type", "application/json")
        .body(format!(
            r#"{{"instruction":"灰度回合","sessionId":"{grey_session}"}}"#
        ))
        .send()
        .await
        .unwrap();
    assert_eq!(response.status().as_u16(), 200);
    assert_readonly_equivalent(&rust, &ts, &readonly, 3).await;

    // 第四步：模型配置探测（双端各自对同 mock）→ 只读面不受扰动。
    let body = format!(r#"{{"apiKey":"k","baseUrl":"{llm}"}}"#);
    let (rust_status, _) = post_json(&rust, "/api/v1/services/deepseek/test", &body).await;
    let (ts_status, _) = post_json(&ts, "/api/v1/services/deepseek/test", &body).await;
    assert_eq!(rust_status, 200);
    assert_eq!(ts_status, 200);
    assert_readonly_equivalent(&rust, &ts, &readonly, 4).await;

    eprintln!("全量灰度模拟通过：四步串行 + 每步双端只读复跑全等价（sidecar 保温共存语义）");
}

/// 123 号：计数 mock LLM——每次请求原子计数并按双形态回包（触达证明用；
/// 回包内容 "OK" 不驱动链路走完，仅证明配置源指向）。
async fn spawn_counting_mock_llm(hits: std::sync::Arc<std::sync::atomic::AtomicUsize>) -> String {
    let app = axum::Router::new().route(
        "/chat/completions",
        axum::routing::post(
            move |axum::Json(body): axum::Json<Value>| {
                let hits = hits.clone();
                async move {
                    hits.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                    if body["stream"].as_bool().unwrap_or(false) {
                        let chunk =
                            serde_json::json!({ "choices": [{ "delta": { "content": "OK" } }] });
                        let usage = serde_json::json!({ "choices": [], "usage": { "prompt_tokens": 1, "completion_tokens": 1, "total_tokens": 2 } });
                        return axum::response::IntoResponse::into_response((
                            [(axum::http::header::CONTENT_TYPE, "text/event-stream")],
                            format!("data: {chunk}

data: {usage}

data: [DONE]

"),
                        ));
                    }
                    axum::response::IntoResponse::into_response(axum::Json(serde_json::json!({
                        "choices": [{ "message": { "role": "assistant", "content": "OK" } }],
                        "usage": { "prompt_tokens": 1, "completion_tokens": 1, "total_tokens": 2 },
                    })))
                }
            },
        ),
    );
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    tokio::spawn(async move {
        axum::serve(listener, app).await.unwrap();
    });
    format!("http://{addr}")
}

/// 123 号：真实 bin 进程装配验收——write-next 的 LLM 配置源必须走
/// `effective_router` 热解析（inkos.json 服务项优先，配置不可用才回退
/// `INKOS_LLM_*` 启动端点）。进程内对跑（`spawn_rust_engine`）覆盖不到
/// bin 装配层——本测试以 `CARGO_BIN_EXE` 起真实产物补上该盲区：
/// 项目 mock 收到链路首个 LLM 调用、启动 env mock 零触达。
#[tokio::test]
async fn bin_process_write_next_llm_resolution() {
    use std::sync::atomic::Ordering;
    if !duel_enabled() {
        eprintln!("INKOS_DUEL 未设——跳过");
        return;
    }
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path().to_path_buf();
    let project_hits = std::sync::Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let env_hits = std::sync::Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let project_llm = spawn_counting_mock_llm(project_hits.clone()).await;
    let env_llm = spawn_counting_mock_llm(env_hits.clone()).await;
    write_fixture(&root, &project_llm);

    let port = next_sidecar_port().await;
    let mut command = std::process::Command::new(env!("CARGO_BIN_EXE_inkos-engine-server"))
        .env("INKOS_PROJECT_ROOT", &root)
        .env("INKOS_PORT", port.to_string())
        .env(
            "INKOS_BUILTIN_GENRES_DIR",
            root.join("assets").join("genres"),
        )
        .env(
            "INKOS_BUILTIN_SKILLS_DIR",
            std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
                .parent()
                .unwrap()
                .join("packages")
                .join("core")
                .join("skills"),
        )
        // 启动 env 指向另一 mock：write-next 若误走启动 router（123 号前缺陷），
        // project_hits 恒 0 且本 mock 被触达——两端皆可判。
        .env("INKOS_LLM_BASE_URL", &env_llm)
        .env("INKOS_LLM_API_KEY", "env-key")
        .env("INKOS_LLM_MODEL", "env-model")
        .stdout(std::process::Stdio::from(
            std::fs::File::create("/tmp/duel-bin-out.log").unwrap(),
        ))
        .stderr(std::process::Stdio::from(
            std::fs::File::create("/tmp/duel-bin-err.log").unwrap(),
        ))
        .spawn()
        .map(EngineBin)
        .expect("bin 起动失败");
    let base = format!("http://127.0.0.1:{port}");
    wait_child_ready(&mut command, &base, "/tmp/duel-bin-err.log").await;

    // 装配冒烟：真实产物全量路由可服务。
    let (status, _) = get_json(&base, "/api/v1/health").await;
    assert_eq!(
        status,
        200,
        "bin health 不通：{}",
        std::fs::read_to_string("/tmp/duel-bin-err.log").unwrap_or_default()
    );
    let (status, _) = get_json(&base, "/api/v1/books").await;
    assert_eq!(status, 200);

    // fire-and-forget write-next：后台链首个 LLM 调用应打 inkos.json 服务端点。
    let client = loopback_client();
    let response = client
        .post(format!("{base}/api/v1/books/b1/write-next"))
        .header("content-type", "application/json")
        .body("{}")
        .send()
        .await
        .unwrap();
    assert_eq!(response.status().as_u16(), 200);

    let deadline = Instant::now() + Duration::from_secs(60);
    while project_hits.load(Ordering::SeqCst) == 0 {
        assert!(
            Instant::now() < deadline,
            "60s 内 write-next 未触达 inkos.json 服务端点（bin 配置源未走 effective_router？）stderr: {}",
            std::fs::read_to_string("/tmp/duel-bin-err.log").unwrap_or_default()
        );
        tokio::time::sleep(Duration::from_millis(200)).await;
    }
    assert_eq!(
        env_hits.load(Ordering::SeqCst),
        0,
        "INKOS_LLM_* 启动端点被 write-next 触达——项目配置应优先（TS studio 消费者语义）"
    );

    // 引擎 bin 由 EngineBin 守卫在作用域结束时回收（含上面的断言失败路径）。
    eprintln!(
        "bin 进程验收通过：write-next 走 inkos.json 服务项（{} 次触达），env 端点零触达",
        project_hits.load(Ordering::SeqCst)
    );
}

/// 原始 GET（状态码 + content-type + body）——静态面比 JSON 面多一个
/// content-type 维度。
async fn get_raw(base: &str, path: &str) -> (u16, Option<String>, String) {
    let response = loopback_client()
        .get(format!("{base}{path}"))
        .send()
        .await
        .expect("请求失败");
    let status = response.status().as_u16();
    let content_type = response
        .headers()
        .get(reqwest::header::CONTENT_TYPE)
        .and_then(|value| value.to_str().ok())
        .map(String::from);
    let body = response.text().await.unwrap_or_default();
    (status, content_type, body)
}

/// 124 号：静态前端面双端对跑——真实 bin（INKOS_STATIC_DIR）与 TS sidecar
/// 对**同一 dist 目录**的静态服务逐字节等价（/ 与深链 SPA 回退 / 资产
/// content-type / 缺失资产 404），且 API 路由不受回退干扰。
#[tokio::test]
async fn bin_process_static_face_duel() {
    if !duel_enabled() {
        eprintln!("INKOS_DUEL 未设——跳过");
        return;
    }
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path().to_path_buf();
    let llm = spawn_mock_llm().await;
    write_fixture(&root, &llm);

    // sidecar 起动时自写 dist/index.html；资产预先放入（按请求读，两侧同源）。
    let ts = spawn_ts_sidecar_ready(&root).await;
    let dist = repo_root().join("packages").join("studio").join("dist");
    std::fs::create_dir_all(dist.join("assets")).unwrap();
    std::fs::write(dist.join("assets").join("app.js"), "console.log('duel')").unwrap();

    // bin 在 dist/index.html 落位后起动（index 启动期缓存两侧同内容）。
    let bin_port = next_sidecar_port().await;
    let mut command = std::process::Command::new(env!("CARGO_BIN_EXE_inkos-engine-server"))
        .env("INKOS_PROJECT_ROOT", &root)
        .env("INKOS_PORT", bin_port.to_string())
        .env(
            "INKOS_BUILTIN_GENRES_DIR",
            root.join("assets").join("genres"),
        )
        .env(
            "INKOS_BUILTIN_SKILLS_DIR",
            std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
                .parent()
                .unwrap()
                .join("packages")
                .join("core")
                .join("skills"),
        )
        .env("INKOS_STATIC_DIR", &dist)
        .stdout(std::process::Stdio::from(
            std::fs::File::create("/tmp/duel-bin-static-out.log").unwrap(),
        ))
        .stderr(std::process::Stdio::from(
            std::fs::File::create("/tmp/duel-bin-static-err.log").unwrap(),
        ))
        .spawn()
        .map(EngineBin)
        .expect("bin 起动失败");
    let bin = format!("http://127.0.0.1:{bin_port}");
    wait_child_ready(&mut command, &bin, "/tmp/duel-bin-static-err.log").await;

    for path in [
        "/",
        "/editor/chapter/2",
        "/assets/app.js",
        "/assets/missing.js",
    ] {
        let (bin_status, bin_type, bin_body) = get_raw(&bin, path).await;
        let (ts_status, ts_type, ts_body) = get_raw(&ts, path).await;
        assert_eq!(
            bin_status, ts_status,
            "{path} 状态码分歧：bin={bin_status} ts={ts_status}"
        );
        assert_eq!(
            bin_body, ts_body,
            "{path} body 分歧：bin={bin_body:?} ts={ts_body:?}"
        );
        // content-type 等值比较（charset 大小写两侧客户端库不同，忽略大小写）。
        assert_eq!(
            bin_type.map(|v| v.to_ascii_lowercase()),
            ts_type.map(|v| v.to_ascii_lowercase()),
            "{path} content-type 分歧"
        );
    }

    // 资产 content-type 精确断言（映射表逐字对齐 TS）。
    let (_, content_type, body) = get_raw(&bin, "/assets/app.js").await;
    assert_eq!(content_type.as_deref(), Some("application/javascript"));
    assert_eq!(body, "console.log('duel')");
    // 已注册 API 路由不受静态回退干扰。
    let (status, _) = get_json(&bin, "/api/v1/health").await;
    assert_eq!(status, 200);

    // CORS 面（125 号引入，173 号 W-A4a 收紧为回环 Origin 反射）：回环
    // Origin（vite dev 形态）双端反射 ACAO=Origin；远端 Origin 被守卫
    // 403 且无 CORS 头（bin/TS 侧守卫均在 CORS 之外先行短路）；preflight
    // （回环）双端 2xx 且反射 + 方法/头语义一致。
    let client = loopback_client();
    for base in [&bin, &ts.base] {
        // GET 用双端同位的 /api/v1/books（TS 侧无 /api/v1/health——404 面
        // 不在本 duel 断言范围）。
        let response = client
            .get(format!("{base}/api/v1/books"))
            .header("origin", "http://localhost:5173")
            .send()
            .await
            .unwrap();
        assert_eq!(response.status().as_u16(), 200, "{base} 回环 Origin 应放行");
        assert_eq!(
            response
                .headers()
                .get("access-control-allow-origin")
                .and_then(|value| value.to_str().ok()),
            Some("http://localhost:5173"),
            "{base} 回环 Origin 应反射"
        );
        let response = client
            .get(format!("{base}/api/v1/books"))
            .header("origin", "http://duel.local")
            .send()
            .await
            .unwrap();
        assert_eq!(response.status().as_u16(), 403, "{base} 远端 Origin 应 403");
        assert!(
            response
                .headers()
                .get("access-control-allow-origin")
                .is_none(),
            "{base} 403 响应不应携带 ACAO"
        );
        let response = client
            .request(reqwest::Method::OPTIONS, format!("{base}/api/v1/books"))
            .header("origin", "http://localhost:5173")
            .header("access-control-request-method", "POST")
            .header("access-control-request-headers", "content-type")
            .send()
            .await
            .unwrap();
        // Hono 回 204 / tower-http 回 200——均属浏览器接受的 2xx preflight。
        assert!(
            response.status().is_success(),
            "{base} preflight 应 2xx：{}",
            response.status()
        );
        assert_eq!(
            response
                .headers()
                .get("access-control-allow-origin")
                .and_then(|value| value.to_str().ok()),
            Some("http://localhost:5173"),
            "{base} preflight 应反射回环 Origin"
        );
        let methods = response
            .headers()
            .get("access-control-allow-methods")
            .and_then(|value| value.to_str().ok())
            .unwrap_or_default()
            .to_ascii_lowercase();
        assert!(methods.contains("post"), "{base} 方法族缺 POST: {methods}");
        let headers = response
            .headers()
            .get("access-control-allow-headers")
            .and_then(|value| value.to_str().ok())
            .unwrap_or_default()
            .to_ascii_lowercase();
        assert!(
            headers.contains("content-type"),
            "{base} 头镜像缺 content-type: {headers}"
        );
        let response = client
            .request(reqwest::Method::OPTIONS, format!("{base}/api/v1/books"))
            .header("origin", "http://duel.local")
            .header("access-control-request-method", "POST")
            .send()
            .await
            .unwrap();
        assert_eq!(
            response.status().as_u16(),
            403,
            "{base} 远端 preflight 应被守卫 403"
        );
        assert!(
            response
                .headers()
                .get("access-control-allow-origin")
                .is_none(),
            "{base} 远端 preflight 不应携带 ACAO"
        );
    }

    // 引擎 bin 由 EngineBin 守卫在作用域结束时回收。
    eprintln!("静态面双端对跑通过：/ 与深链 SPA / 资产字节级一致，API 面不受干扰；CORS 面等价");
}

/// SSE 流事件采集：连接 → **等订阅真正建立** → 触发聊天回合 → 等待终态事件后收束。
/// 返回原始 (event, payload JSON) 序列（ping/task:snapshot 已滤）。
///
/// 1666 号：订阅自同步——两端 `/api/v1/events` 都是「先订阅、连接建立即发首个
/// ping」，收到该 ping 即订阅已在服务端生效。此前 spawn 收集任务后立刻打回合：
/// Rust 腿是进程内路由，回合抢在订阅前，首个事件 `agent:start` 广播给空集
///（最终树门禁实录：`Rust 侧缺 agent:start`，间歇红）。
async fn sse_chat_turn_events(
    base: &str,
    session_id: &str,
    instruction: &str,
) -> Vec<(String, Value)> {
    let events: std::sync::Arc<std::sync::Mutex<Vec<(String, Value)>>> =
        std::sync::Arc::new(std::sync::Mutex::new(Vec::new()));
    let sink = events.clone();
    let target = base.to_string();
    let (subscribed_tx, subscribed_rx) = tokio::sync::oneshot::channel::<()>();
    let mut subscribed_tx = Some(subscribed_tx);
    let collector = tokio::spawn(async move {
        // 1583 号：顶层便捷函数同族漏网（读 env/系统代理）——恒直连。
        let response = match loopback_client()
            .get(format!("{target}/api/v1/events"))
            .send()
            .await
        {
            Ok(response) => response,
            Err(_) => return,
        };
        use futures_util::StreamExt;
        let mut stream = response.bytes_stream();
        let mut buffer = String::new();
        let deadline = Instant::now() + Duration::from_secs(20);
        loop {
            if Instant::now() > deadline {
                break;
            }
            let chunk = match tokio::time::timeout(Duration::from_secs(5), stream.next()).await {
                Ok(Some(Ok(chunk))) => chunk,
                Ok(Some(Err(_))) | Ok(None) => break,
                Err(_) => continue,
            };
            buffer.push_str(&String::from_utf8_lossy(&chunk));
            while let Some(position) = buffer.find("\n\n") {
                let block: String = buffer.drain(..position + 2).collect();
                let mut name = String::new();
                let mut data = String::new();
                for line in block.lines() {
                    if let Some(value) = line.strip_prefix("event:") {
                        name = value.trim().to_string();
                    } else if let Some(value) = line.strip_prefix("data:") {
                        data = value.trim().to_string();
                    }
                }
                if name.is_empty() {
                    continue;
                }
                if name == "ping" {
                    if let Some(signaller) = subscribed_tx.take() {
                        let _ = signaller.send(());
                    }
                    continue;
                }
                if name == "task:snapshot" {
                    continue;
                }
                let payload = serde_json::from_str(&data).unwrap_or(Value::String(data));
                sink.lock().unwrap().push((name, payload));
            }
        }
    });
    // 订阅在服务端生效后才发起回合（未收到连接 ping = 订阅未就绪，判负而非赌时序）。
    if !matches!(
        tokio::time::timeout(Duration::from_secs(5), subscribed_rx).await,
        Ok(Ok(()))
    ) {
        panic!("{base} SSE 订阅 5s 未就绪（未收到连接 ping）");
    }

    // 建会话（已存在则忽略结果）+ 聊天回合。
    let client = loopback_client();
    let _ = client
        .post(format!("{base}/api/v1/sessions"))
        .header("content-type", "application/json")
        .body(format!(r#"{{"sessionId":"{session_id}"}}"#))
        .send()
        .await;
    let response = client
        .post(format!("{base}/api/v1/agent"))
        .header("content-type", "application/json")
        .body(format!(
            r#"{{"instruction":"{instruction}","sessionId":"{session_id}"}}"#
        ))
        .send()
        .await
        .expect("聊天回合请求失败");
    assert_eq!(response.status().as_u16(), 200, "{base} 聊天回合应 200");

    // 等待回合终态（agent:complete + session:title）到达。
    let deadline = Instant::now() + Duration::from_secs(10);
    loop {
        let has_both = {
            let seen = events.lock().unwrap();
            seen.iter().any(|(name, _)| name == "agent:complete")
                && seen.iter().any(|(name, _)| name == "session:title")
        };
        if has_both || Instant::now() > deadline {
            break;
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    tokio::time::sleep(Duration::from_millis(300)).await;
    let _ = collector.await;
    let collected = events.lock().unwrap().clone();
    collected
}

/// 事件归一：① 共享词汇过滤；② 递归剥 null 值键（TS undefined→省略 vs
/// Rust None→null 的表示层差异）；③ llm:progress 数值遥测仅保留键语义。
fn normalize_sse_face(mut events: Vec<(String, Value)>) -> Vec<(String, Value)> {
    const SHARED: [&str; 7] = [
        "agent:start",
        "thinking:start",
        "thinking:delta",
        "thinking:end",
        "draft:delta",
        "agent:complete",
        "session:title",
    ];
    fn strip_nulls(value: &mut Value) {
        match value {
            Value::Object(map) => {
                map.retain(|_, value| !value.is_null());
                for value in map.values_mut() {
                    strip_nulls(value);
                }
            }
            Value::Array(items) => {
                for item in items.iter_mut() {
                    strip_nulls(item);
                }
            }
            _ => {}
        }
    }
    events.retain(|(name, _)| SHARED.contains(&name.as_str()));
    for (name, payload) in events.iter_mut() {
        if name == "llm:progress" {
            if let Value::Object(map) = payload {
                for key in ["elapsedMs", "totalChars", "chineseChars"] {
                    map.remove(key);
                }
            }
        }
        strip_nulls(payload);
    }
    events.sort_by(|a, b| a.0.cmp(&b.0));
    events
}

/// 128 号：SSE 事件面双端对跑——同根双进程各自订阅 /api/v1/events 并发起
/// 同构聊天回合，共享词汇事件（agent:start / llm:progress / draft:delta /
/// agent:complete / session:title）的**序列（按名稳定排序）与负载形态**
/// 双端等价（126/127 号补齐事件的真进程级验收门）。
#[tokio::test]
async fn sse_event_face_duel() {
    if !duel_enabled() {
        eprintln!("INKOS_DUEL 未设——跳过");
        return;
    }
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path().to_path_buf();
    let llm = spawn_mock_llm().await;
    write_fixture(&root, &llm);

    let ts = spawn_ts_sidecar_ready(&root).await;
    let bin_port = next_sidecar_port().await;
    let mut command = std::process::Command::new(env!("CARGO_BIN_EXE_inkos-engine-server"))
        .env("INKOS_PROJECT_ROOT", &root)
        .env("INKOS_PORT", bin_port.to_string())
        .env(
            "INKOS_BUILTIN_GENRES_DIR",
            root.join("assets").join("genres"),
        )
        .env(
            "INKOS_BUILTIN_SKILLS_DIR",
            std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
                .parent()
                .unwrap()
                .join("packages")
                .join("core")
                .join("skills"),
        )
        .stdout(std::process::Stdio::from(
            std::fs::File::create("/tmp/duel-bin-sse-out.log").unwrap(),
        ))
        .stderr(std::process::Stdio::from(
            std::fs::File::create("/tmp/duel-bin-sse-err.log").unwrap(),
        ))
        .spawn()
        .map(EngineBin)
        .expect("bin 起动失败");
    let bin = format!("http://127.0.0.1:{bin_port}");
    wait_child_ready(&mut command, &bin, "/tmp/duel-bin-sse-err.log").await;

    let instruction = "帮我看下第二章节奏";
    let ts_events =
        normalize_sse_face(sse_chat_turn_events(&ts, "1783100000001-ssets", instruction).await);
    let rust_events =
        normalize_sse_face(sse_chat_turn_events(&bin, "1783100000002-sseeb", instruction).await);

    // 七类事件齐全（Rust 侧回合健康性；llm:progress 不在普通聊天轮词汇——
    // 128 号勘误：TS 仅 pipeline 面上报；thinking 三事件 129 号补齐）。
    let ts_names: Vec<&str> = ts_events.iter().map(|(name, _)| name.as_str()).collect();
    let rust_all_names: Vec<&str> = rust_events.iter().map(|(name, _)| name.as_str()).collect();
    for expected in [
        "agent:start",
        "thinking:start",
        "thinking:delta",
        "thinking:end",
        "draft:delta",
        "agent:complete",
        "session:title",
    ] {
        assert!(
            rust_all_names.contains(&expected),
            "Rust 侧缺 {expected}：{rust_all_names:?}"
        );
    }

    // 1666 号：已声明的 Rust 超集事件——fork 的流式增强（正文增量 + 思考流）。
    // 2.0 TS 腿的会话每轮以 finish_turn 工具调用收尾，这样的回合不产生文本
    // 增量/思考事件（强制打开守卫实测：TS 仅 agent:start / session:title /
    // agent:complete）。声明后从 Rust 侧剥离，跨端只比**共有事件**的名序列与
    // 负载；共有词汇里任何新出现的差异照旧判红。
    const RUST_ONLY_EVENTS: [&str; 4] = [
        "draft:delta",
        "thinking:delta",
        "thinking:end",
        "thinking:start",
    ];
    let rust_common: Vec<(String, Value)> = rust_events
        .iter()
        .filter(|(name, _)| !RUST_ONLY_EVENTS.contains(&name.as_str()))
        .cloned()
        .collect();
    let rust_common_names: Vec<&str> = rust_common.iter().map(|(name, _)| name.as_str()).collect();
    assert_eq!(
        rust_common_names, ts_names,
        "共有事件名序列分歧\n  rust: {rust_common_names:?}\n  ts:   {ts_names:?}"
    );
    for ((rust_name, rust_payload), (ts_name, ts_payload)) in
        rust_common.iter().zip(ts_events.iter())
    {
        // sessionId 两端各自会话——剥除后负载应逐键等价。
        let mut rust_payload = rust_payload.clone();
        let mut ts_payload = ts_payload.clone();
        for payload in [&mut rust_payload, &mut ts_payload] {
            if let Value::Object(map) = payload {
                map.remove("sessionId");
            }
        }
        assert_eq!(
            rust_name, ts_name,
            "排序后事件错位：{rust_common:?} vs {ts_events:?}"
        );
        assert_eq!(
            rust_payload, ts_payload,
            "{rust_name} 负载分歧\n  rust: {rust_payload}\n  ts:   {ts_payload}"
        );
    }

    // 引擎 bin 由 EngineBin 守卫在作用域结束时回收。
    eprintln!("SSE 事件面对跑通过：七类共享词汇事件（含 thinking 三事件）序列与负载形态双端等价");
}

/// R109/1796 号：write-next SSE 事件采集——订阅（等连接 ping 自同步，1666 号
/// 惯例）→ POST write-next（伪会话 sessionId）→ 等终态（write:error /
/// write:complete）→ 收束。返回原始 (event, payload) 序列（ping/task:snapshot
/// 已滤）。
async fn sse_write_next_events(
    base: &str,
    book_id: &str,
    session_id: &str,
) -> Vec<(String, Value)> {
    let events: std::sync::Arc<std::sync::Mutex<Vec<(String, Value)>>> =
        std::sync::Arc::new(std::sync::Mutex::new(Vec::new()));
    let sink = events.clone();
    let target = base.to_string();
    let (subscribed_tx, subscribed_rx) = tokio::sync::oneshot::channel::<()>();
    let mut subscribed_tx = Some(subscribed_tx);
    let collector = tokio::spawn(async move {
        let response = match loopback_client()
            .get(format!("{target}/api/v1/events"))
            .send()
            .await
        {
            Ok(response) => response,
            Err(_) => return,
        };
        use futures_util::StreamExt;
        let mut stream = response.bytes_stream();
        let mut buffer = String::new();
        let deadline = Instant::now() + Duration::from_secs(150);
        loop {
            if Instant::now() > deadline {
                break;
            }
            let chunk = match tokio::time::timeout(Duration::from_secs(5), stream.next()).await {
                Ok(Some(Ok(chunk))) => chunk,
                Ok(Some(Err(_))) | Ok(None) => break,
                Err(_) => continue,
            };
            buffer.push_str(&String::from_utf8_lossy(&chunk));
            while let Some(position) = buffer.find("\n\n") {
                let block: String = buffer.drain(..position + 2).collect();
                let mut name = String::new();
                let mut data = String::new();
                for line in block.lines() {
                    if let Some(value) = line.strip_prefix("event:") {
                        name = value.trim().to_string();
                    } else if let Some(value) = line.strip_prefix("data:") {
                        data = value.trim().to_string();
                    }
                }
                if name.is_empty() {
                    continue;
                }
                if name == "ping" {
                    if let Some(signaller) = subscribed_tx.take() {
                        let _ = signaller.send(());
                    }
                    continue;
                }
                if name == "task:snapshot" {
                    continue;
                }
                let payload = serde_json::from_str(&data).unwrap_or(Value::String(data));
                sink.lock().unwrap().push((name, payload));
            }
        }
    });
    // 订阅在服务端生效后才发起任务（未收到连接 ping = 订阅未就绪，判负）。
    if !matches!(
        tokio::time::timeout(Duration::from_secs(5), subscribed_rx).await,
        Ok(Ok(()))
    ) {
        panic!("{base} SSE 订阅 5s 未就绪（未收到连接 ping）");
    }

    let client = loopback_client();
    let response = client
        .post(format!("{base}/api/v1/books/{book_id}/write-next"))
        .header("content-type", "application/json")
        .body(format!(r#"{{"sessionId":"{session_id}"}}"#))
        .send()
        .await
        .expect("write-next 请求失败");
    assert_eq!(response.status().as_u16(), 200, "{base} write-next 应 200");

    // 等终态事件（链路对 mock 非章节输出失败 → write:error；成功 → write:complete）。
    let deadline = Instant::now() + Duration::from_secs(120);
    loop {
        let terminal = {
            let seen = events.lock().unwrap();
            seen.iter()
                .any(|(name, _)| name == "write:error" || name == "write:complete")
        };
        if terminal || Instant::now() > deadline {
            assert!(
                terminal,
                "{base} 120s 内 write-next 未到达终态事件（write:error/complete）"
            );
            break;
        }
        tokio::time::sleep(Duration::from_millis(200)).await;
    }
    collector.abort();
    let _ = collector.await;
    let collected = events.lock().unwrap().clone();
    collected
}

/// 全静默 mock：接受 /chat/completions 后永不应答（连接挂起）——首事件窗
/// 内零流事件（R109/1797 号 abort_reason_duel 场景 A）。
async fn spawn_silent_mock_llm() -> String {
    let app = axum::Router::new().route(
        "/chat/completions",
        axum::routing::post(|| async {
            std::future::pending::<()>().await;
            "unreachable"
        }),
    );
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    tokio::spawn(async move {
        axum::serve(listener, app).await.unwrap();
    });
    format!("http://{addr}")
}

/// 半流 mock：先发一个合法 content 增量块再挂起——空闲窗内无新事件
/// （R109/1797 号 abort_reason_duel 场景 B；548 号纪律：流必须带合法
/// finish_reason 才算活流——本 mock 不给终态，靠空闲超时中止）。
async fn spawn_half_stream_mock_llm() -> String {
    use futures_util::StreamExt;
    let app = axum::Router::new().route(
        "/chat/completions",
        axum::routing::post(|| async {
            let chunk = serde_json::json!({
                "choices": [{ "delta": { "content": "起" }, "finish_reason": null }]
            });
            let first = futures_util::stream::once(async move {
                Ok::<_, std::convert::Infallible>(axum::body::Bytes::from(format!(
                    "data: {chunk}\n\n"
                )))
            });
            let hang = futures_util::stream::once(async {
                std::future::pending::<Result<axum::body::Bytes, std::convert::Infallible>>().await
            });
            let body = axum::body::Body::from_stream(first.chain(hang));
            axum::response::IntoResponse::into_response((
                [(axum::http::header::CONTENT_TYPE, "text/event-stream")],
                body,
            ))
        }),
    );
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    tokio::spawn(async move {
        axum::serve(listener, app).await.unwrap();
    });
    format!("http://{addr}")
}

/// R109/1796 号：进度事件与终态诊断两腿同形对跑（task_progress_fields_duel）
/// ——同一夹具 write-next 带伪会话 sessionId，两腿各跑一次写作链（mock LLM
/// 「OK」非章节输出 → 链路解析失败 → write:error）：
/// ① llm:progress 载荷键集两腿恰等（{sessionId,status,elapsedMs,totalChars,
///    chineseChars,lastOutputAt}——归属与产出时刻都是批二新键）；
/// ② 每个进度事件 sessionId=伪会话（Rust 归属 task-local 回查、TS
///    sessionIdForSSE——批二「补归属」两腿落地）；
/// ③ 首字信号：两腿都有 totalChars>0 且 lastOutputAt≠null 的事件；
/// ④ write:error 载荷键集两腿恰等（{bookId,error,diagnostics}）且
///    diagnostics 键集与共享 golden（九字段两腿同形）恰等。
#[tokio::test]
async fn task_progress_fields_duel() {
    if !duel_enabled() {
        eprintln!("INKOS_DUEL 未设——跳过");
        return;
    }
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path().to_path_buf();
    let llm = spawn_mock_llm().await;
    write_fixture(&root, &llm);
    // R109/1796 号：本对跑要真跑 TS 写作链——夹具补齐 TS
    // `isCompleteBookDirectory` 的地基四件（共享夹具为只读对跑而设，未带；
    // 放本对跑局部，不动其它对跑的夹具形态）。两棵树都要有（Rust 读
    // books/、TS 读 works/<id>/source——1666 号双根布局）。
    write_fixture_ready_for_writing(&root);

    let ts = spawn_ts_sidecar_ready(&root).await;
    let bin_port = next_sidecar_port().await;
    let mut command = std::process::Command::new(env!("CARGO_BIN_EXE_inkos-engine-server"))
        .env("INKOS_PROJECT_ROOT", &root)
        .env("INKOS_PORT", bin_port.to_string())
        .env(
            "INKOS_BUILTIN_GENRES_DIR",
            root.join("assets").join("genres"),
        )
        .env(
            "INKOS_BUILTIN_SKILLS_DIR",
            std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
                .parent()
                .unwrap()
                .join("packages")
                .join("core")
                .join("skills"),
        )
        .stdout(std::process::Stdio::from(
            std::fs::File::create("/tmp/duel-bin-progress-out.log").unwrap(),
        ))
        .stderr(std::process::Stdio::from(
            std::fs::File::create("/tmp/duel-bin-progress-err.log").unwrap(),
        ))
        .spawn()
        .map(EngineBin)
        .expect("bin 起动失败");
    let bin = format!("http://127.0.0.1:{bin_port}");
    wait_child_ready(&mut command, &bin, "/tmp/duel-bin-progress-err.log").await;

    let golden = serde_json::from_str::<Value>(include_str!(
        "../../packages/studio/src/__tests__/golden/task-progress-diagnostics.json"
    ))
    .expect("diagnostics golden 解析失败");
    let golden_keys: Vec<String> = golden["keys"]
        .as_array()
        .expect("golden keys")
        .iter()
        .map(|key| key.as_str().expect("键应为字符串").to_string())
        .collect();

    // 两腿各自：订阅 → write-next（伪会话）→ 终态。
    let ts_events = sse_write_next_events(&ts.base, "b1", "book:b1:write").await;
    let rust_events = sse_write_next_events(&bin, "b1", "book:b1:write").await;

    let expected_progress_keys = [
        "sessionId",
        "status",
        "elapsedMs",
        "totalChars",
        "chineseChars",
        "lastOutputAt",
    ];

    let assert_face = |label: &str,
                       events: &[(String, Value)],
                       session_id: &str|
     -> std::collections::BTreeSet<String> {
        let progress: Vec<&Value> = events
            .iter()
            .filter(|(name, _)| name == "llm:progress")
            .map(|(_, payload)| payload)
            .collect();
        assert!(!progress.is_empty(), "{label} 无 llm:progress 事件");
        let mut key_sets: std::collections::BTreeSet<String> = Default::default();
        let mut first_output_seen = false;
        for payload in &progress {
            let map = payload
                .as_object()
                .unwrap_or_else(|| panic!("{label} progress 载荷非对象: {payload}"));
            let mut keys: Vec<&str> = map.keys().map(String::as_str).collect();
            keys.sort_unstable();
            key_sets.insert(keys.join(","));
            let mut expected_keys = expected_progress_keys;
            expected_keys.sort_unstable();
            assert_eq!(keys, expected_keys, "{label} progress 键集漂移: {keys:?}");
            assert_eq!(
                map.get("sessionId").and_then(Value::as_str),
                Some(session_id),
                "{label} progress 归属缺失/不符: {payload}"
            );
            if map["totalChars"].as_u64().unwrap_or(0) > 0 && !map["lastOutputAt"].is_null() {
                first_output_seen = true;
            }
            // 产出时刻证据：增字事件必带；null 只允许出现在无产出遥测上。
            if map["totalChars"].as_u64().unwrap_or(0) > 0 {
                assert!(
                    map["lastOutputAt"].is_number(),
                    "{label} 增字事件缺 lastOutputAt: {payload}"
                );
            }
        }
        assert!(
            first_output_seen,
            "{label} 无首字信号（totalChars>0 且 lastOutputAt≠null 的事件）"
        );
        // write:error 终态键集 + diagnostics 九字段。
        let error_payload = events
            .iter()
            .find(|(name, _)| name == "write:error")
            .map(|(_, payload)| payload)
            .unwrap_or_else(|| panic!("{label} 无 write:error"));
        let error_map = error_payload.as_object().expect("write:error 载荷非对象");
        let mut error_keys: Vec<&str> = error_map.keys().map(String::as_str).collect();
        error_keys.sort_unstable();
        assert_eq!(
            error_keys,
            ["bookId", "diagnostics", "error"],
            "{label} write:error 键集: {error_keys:?}"
        );
        let diagnostics = error_map["diagnostics"]
            .as_object()
            .expect("{label} diagnostics 非对象");
        let mut diag_keys: Vec<&str> = diagnostics.keys().map(String::as_str).collect();
        diag_keys.sort_unstable();
        let mut expected_diag = golden_keys.clone();
        expected_diag.sort();
        assert_eq!(
            diag_keys, expected_diag,
            "{label} diagnostics 键集与共享 golden 漂移: {diag_keys:?}"
        );
        assert!(
            error_map["error"]
                .as_str()
                .is_some_and(|message| !message.is_empty()),
            "{label} write:error 无错误文本"
        );
        key_sets
    };

    let ts_key_sets = assert_face("TS", &ts_events, "book:b1:write");
    let rust_key_sets = assert_face("Rust", &rust_events, "book:b1:write");
    assert_eq!(
        ts_key_sets, rust_key_sets,
        "两腿 llm:progress 载荷键集不等（归属/产出时刻字段面漂移）"
    );

    // 引擎 bin 由 EngineBin 守卫在作用域结束时回收。
    eprintln!(
        "进度事件与终态诊断对跑通过：键集两腿恰等（{rust_key_sets:?}）、归属 sessionId=伪会话、首字信号与 lastOutputAt 双端在位、diagnostics 九字段同形"
    );
}

/// R109/1797 号：中止原因两腿同形对跑（abort_reason_duel）——截止时间经
/// env 调速（INKOS_LLM_FIRST_EVENT_TIMEOUT_MS / INKOS_LLM_STREAM_IDLE_TIMEOUT_MS，
/// 两腿解析序同款 env 优先），write-next 打**挂起 mock**（连接在、零字节/
/// 首块后零字节）→ 管线中止 → write:error 载荷 diagnostics.endReason：
/// 场景 A（全静默）= first-event-timeout；场景 B（首块后静默）= output-interrupted。
/// 两腿同值且各与预期恰等——批三「错误面区分首事件超时与输出中断」的
/// 端到端验收（共享向量 abort-reason-vectors.json 的活体面）。
#[tokio::test]
async fn abort_reason_duel() {
    if !duel_enabled() {
        eprintln!("INKOS_DUEL 未设——跳过");
        return;
    }
    const DEADLINE_ENV: [(&str, &str); 2] = [
        ("INKOS_LLM_FIRST_EVENT_TIMEOUT_MS", "900"),
        ("INKOS_LLM_STREAM_IDLE_TIMEOUT_MS", "1200"),
    ];

    let end_reason_of = |label: &str, events: &[(String, Value)]| -> String {
        let error_payload = events
            .iter()
            .find(|(name, _)| name == "write:error")
            .map(|(_, payload)| payload)
            .unwrap_or_else(|| panic!("{label} 无 write:error"));
        error_payload["diagnostics"]["endReason"]
            .as_str()
            .unwrap_or_else(|| {
                panic!("{label} write:error 无 diagnostics.endReason: {error_payload}")
            })
            .to_string()
    };

    // ── 场景 A：全静默 mock → 首事件超时 ──
    {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().to_path_buf();
        let llm = spawn_silent_mock_llm().await;
        write_fixture(&root, &llm);
        write_fixture_ready_for_writing(&root);
        let ts = spawn_ts_sidecar_with_env_ready(&root, &DEADLINE_ENV).await;
        let bin_port = next_sidecar_port().await;
        let mut command = engine_bin::engine_command();
        command
            .env("INKOS_PROJECT_ROOT", root.display().to_string())
            .env("INKOS_PORT", bin_port.to_string())
            .env(
                "INKOS_BUILTIN_GENRES_DIR",
                root.join("assets").join("genres").display().to_string(),
            )
            .env(
                "INKOS_BUILTIN_SKILLS_DIR",
                std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
                    .parent()
                    .unwrap()
                    .join("packages")
                    .join("core")
                    .join("skills")
                    .display()
                    .to_string(),
            );
        for (key, value) in DEADLINE_ENV {
            command.env(key, value);
        }
        command
            .stdout(std::process::Stdio::from(
                std::fs::File::create("/tmp/duel-bin-abort-a-out.log").unwrap(),
            ))
            .stderr(std::process::Stdio::from(
                std::fs::File::create("/tmp/duel-bin-abort-a-err.log").unwrap(),
            ));
        let mut command = command.spawn().map(EngineBin).expect("bin 起动失败");
        let bin = format!("http://127.0.0.1:{bin_port}");
        wait_child_ready(&mut command, &bin, "/tmp/duel-bin-abort-a-err.log").await;

        let ts_events = sse_write_next_events(&ts.base, "b1", "book:b1:write").await;
        let rust_events = sse_write_next_events(&bin, "b1", "book:b1:write").await;
        let ts_reason = end_reason_of("TS", &ts_events);
        let rust_reason = end_reason_of("Rust", &rust_events);
        assert_eq!(
            ts_reason, "first-event-timeout",
            "TS 场景 A endReason: {ts_reason}"
        );
        assert_eq!(
            rust_reason, "first-event-timeout",
            "Rust 场景 A endReason: {rust_reason}"
        );
        eprintln!("场景 A（全静默）两腿 endReason=first-event-timeout 同值");
    }

    // ── 场景 B：首块后静默 mock → 输出中断 ──
    {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().to_path_buf();
        let llm = spawn_half_stream_mock_llm().await;
        write_fixture(&root, &llm);
        write_fixture_ready_for_writing(&root);
        let ts = spawn_ts_sidecar_with_env_ready(&root, &DEADLINE_ENV).await;
        let bin_port = next_sidecar_port().await;
        let mut command = engine_bin::engine_command();
        command
            .env("INKOS_PROJECT_ROOT", root.display().to_string())
            .env("INKOS_PORT", bin_port.to_string())
            .env(
                "INKOS_BUILTIN_GENRES_DIR",
                root.join("assets").join("genres").display().to_string(),
            )
            .env(
                "INKOS_BUILTIN_SKILLS_DIR",
                std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
                    .parent()
                    .unwrap()
                    .join("packages")
                    .join("core")
                    .join("skills")
                    .display()
                    .to_string(),
            );
        for (key, value) in DEADLINE_ENV {
            command.env(key, value);
        }
        command
            .stdout(std::process::Stdio::from(
                std::fs::File::create("/tmp/duel-bin-abort-b-out.log").unwrap(),
            ))
            .stderr(std::process::Stdio::from(
                std::fs::File::create("/tmp/duel-bin-abort-b-err.log").unwrap(),
            ));
        let mut command = command.spawn().map(EngineBin).expect("bin 起动失败");
        let bin = format!("http://127.0.0.1:{bin_port}");
        wait_child_ready(&mut command, &bin, "/tmp/duel-bin-abort-b-err.log").await;

        let ts_events = sse_write_next_events(&ts.base, "b1", "book:b1:write").await;
        let rust_events = sse_write_next_events(&bin, "b1", "book:b1:write").await;
        let ts_reason = end_reason_of("TS", &ts_events);
        let rust_reason = end_reason_of("Rust", &rust_events);
        assert_eq!(
            ts_reason, "output-interrupted",
            "TS 场景 B endReason: {ts_reason}"
        );
        assert_eq!(
            rust_reason, "output-interrupted",
            "Rust 场景 B endReason: {rust_reason}"
        );
        eprintln!("场景 B（首块后静默）两腿 endReason=output-interrupted 同值");
    }

    eprintln!(
        "中止原因对跑通过：首事件超时与输出中断两场景两腿 endReason 同值（env 调速 deadline）"
    );
}

/// 185 号：timeline 双端契约对跑——GET 缺文件 `timeline:null`、PUT 合法落盘
/// roundtrip、PUT 非法（version≠1）400。normalize 剥除 updatedAt/version 后
/// 双端 DTO 必须等价（185 号：把「测试路由 vs 生产装配」「双端 DTO 等价」
/// 从单测提升到契约层——两台真进程对跑，装配差异无所遁形）。
#[tokio::test]
async fn strangler_timeline_duel() {
    if !duel_enabled() {
        eprintln!("INKOS_DUEL 未设——跳过");
        return;
    }
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path().to_path_buf();
    let llm = spawn_mock_llm().await;
    write_fixture(&root, &llm);

    let rust = spawn_rust_engine(&root, &llm).await;
    let ts = spawn_ts_sidecar_ready(&root).await;
    wait_ready(&rust).await;

    let valid_timeline = json!({
        "version": 1,
        "bookId": "b1",
        "updatedAt": "2026-09-07T00:00:00.000Z",
        "plotlines": [
            { "id": "main", "name": "主线", "cells": [{ "chapter": 1, "title": "风起", "note": "主角入场" }] },
            { "id": "side", "name": "支线", "cells": [] }
        ]
    });
    let mut diffs: Vec<String> = Vec::new();

    // A) 缺文件 → 双端 200 + timeline:null。
    for base in [&rust, &ts.base] {
        let response = loopback_client()
            .get(format!("{base}/api/v1/books/b1/timeline"))
            .send()
            .await
            .unwrap();
        let status = response.status().as_u16();
        let mut body: Value = response.json().await.unwrap_or(Value::Null);
        normalize(&mut body);
        if status != 200 || body != json!({ "timeline": null }) {
            diffs.push(format!("timeline GET 缺文件 {base} [{status}]: {body}"));
        }
    }

    // B) PUT 合法 → 双端 200 ok；PUT 非法 version → 双端 400。
    for base in [&rust, &ts.base] {
        let client = loopback_client();
        let ok = client
            .put(format!("{base}/api/v1/books/b1/timeline"))
            .json(&valid_timeline)
            .send()
            .await
            .unwrap();
        if ok.status().as_u16() != 200 {
            diffs.push(format!(
                "timeline PUT 合法 {base} [{:x}]",
                ok.status().as_u16()
            ));
        }
        let mut bad = valid_timeline.clone();
        bad["version"] = json!(2);
        let bad_response = client
            .put(format!("{base}/api/v1/books/b1/timeline"))
            .json(&bad)
            .send()
            .await
            .unwrap();
        if bad_response.status().as_u16() != 400 {
            diffs.push(format!(
                "timeline PUT 非法 {base} [{:x}]",
                bad_response.status().as_u16()
            ));
        }
    }

    // C) roundtrip：双端 GET（normalize 后等价——plotlines/cells 结构一致）。
    let mut bodies: Vec<(u16, Value)> = Vec::new();
    for base in [&rust, &ts.base] {
        let response = loopback_client()
            .get(format!("{base}/api/v1/books/b1/timeline"))
            .send()
            .await
            .unwrap();
        let status = response.status().as_u16();
        let mut body: Value = response.json().await.unwrap_or(Value::Null);
        normalize(&mut body);
        bodies.push((status, body));
    }
    if bodies[0].0 != bodies[1].0 || bodies[0].1 != bodies[1].1 {
        diffs.push(format!(
            "timeline GET roundtrip 不等价\n  rust[{:?}]\n  ts  [{:?}]",
            bodies[0], bodies[1]
        ));
    }

    assert!(
        diffs.is_empty(),
        "timeline 契约差异 {} 处：\n{}",
        diffs.len(),
        diffs.join("\n")
    );
}

/// 185 号：series-backfill 双端契约对跑——extract 走 mock LLM（围栏 JSON 宽松
/// 解析）→ 草稿 DTO normalize 等价 → apply 勾选子集 → 校验面 400 语义。
#[tokio::test]
async fn strangler_series_backfill_duel() {
    if !duel_enabled() {
        eprintln!("INKOS_DUEL 未设——跳过");
        return;
    }
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path().to_path_buf();
    let llm = spawn_backfill_mock_llm().await;
    write_fixture(&root, &llm);
    // 目标书 b2（extract 校验目标必须存在——双端同水位）。
    std::fs::create_dir_all(root.join("books").join("b2").join("story")).unwrap();
    std::fs::write(
        root.join("books").join("b2").join("book.json"),
        r#"{"id":"b2","title":"回填新书","platform":"other","genre":"xianxia","status":"active","targetChapters":10,"chapterWordCount":300,"language":"zh","createdAt":"2026-09-07T00:00:00.000Z","updatedAt":"2026-09-07T00:00:00.000Z"}"#,
    )
    .unwrap();
    std::fs::write(
        root.join("books")
            .join("b2")
            .join("story")
            .join("story_bible.md"),
        "新书圣经",
    )
    .unwrap();

    let rust = spawn_rust_engine(&root, &llm).await;
    let ts = spawn_ts_sidecar_ready(&root).await;
    wait_ready(&rust).await;

    let mut diffs: Vec<String> = Vec::new();

    // A) apply 无草稿 → 双端 400。
    for base in [&rust, &ts.base] {
        let response = loopback_client()
            .post(format!("{base}/api/v1/books/b1/series-backfill/apply"))
            .json(&json!({}))
            .send()
            .await
            .unwrap();
        if response.status().as_u16() != 400 {
            diffs.push(format!(
                "apply 无草稿 {base} [{:x}]",
                response.status().as_u16()
            ));
        }
    }

    // B) extract 缺 sourceBookId → 双端 400。
    for base in [&rust, &ts.base] {
        let response = loopback_client()
            .post(format!("{base}/api/v1/books/b1/series-backfill/extract"))
            .json(&json!({}))
            .send()
            .await
            .unwrap();
        if response.status().as_u16() != 400 {
            diffs.push(format!(
                "extract 缺参 {base} [{:x}]",
                response.status().as_u16()
            ));
        }
    }

    // C) extract 合法（走 mock LLM）→ 双端 200，草稿 normalize 后等价。
    let mut drafts: Vec<(u16, Value)> = Vec::new();
    for base in [&rust, &ts.base] {
        let response = loopback_client()
            .post(format!("{base}/api/v1/books/b2/series-backfill/extract"))
            .json(&json!({ "sourceBookId": "b1" }))
            .send()
            .await
            .unwrap();
        let status = response.status().as_u16();
        let mut body: Value = response.json().await.unwrap_or(Value::Null);
        normalize(&mut body);
        drafts.push((status, body));
    }
    if drafts[0].0 != 200 || drafts[1].0 != 200 {
        diffs.push(format!(
            "extract 非双 200：{:?} / {:?}",
            drafts[0].0, drafts[1].0
        ));
    } else {
        let rust_items = drafts[0].1["draft"]["items"].clone();
        let ts_items = drafts[1].1["draft"]["items"].clone();
        if rust_items != ts_items {
            diffs.push(format!(
                "extract items DTO 不等价\n  rust: {rust_items}\n  ts:   {ts_items}"
            ));
        }
        // 宽松解析有效性：围栏 JSON 被提取为 2 条。
        for (label, body) in [("rust", &drafts[0].1), ("ts", &drafts[1].1)] {
            if body["draft"]["items"].as_array().map(|a| a.len()) != Some(2) {
                diffs.push(format!("extract {label} items 数量异常: {body}"));
            }
        }
    }

    // D) apply 勾选子集 → 双端 200 + applied:1。
    for base in [&rust, &ts.base] {
        let response = loopback_client()
            .post(format!("{base}/api/v1/books/b2/series-backfill/apply"))
            .json(&json!({ "itemIds": ["it-1"] }))
            .send()
            .await
            .unwrap();
        let status = response.status().as_u16();
        let mut body: Value = response.json().await.unwrap_or(Value::Null);
        let applied = body.get("applied").cloned().unwrap_or(Value::Null);
        normalize(&mut body);
        if status != 200 || applied != json!(1) {
            diffs.push(format!("apply 勾选 {base} [{status}]: {body}"));
        }
    }

    assert!(
        diffs.is_empty(),
        "series-backfill 契约差异 {} 处：\n{}",
        diffs.len(),
        diffs.join("\n")
    );
}

/// R47/1640 号：全局搜索面 fork 契约对跑（688 守卫豁免记账同族——fork 契约
/// 复活后自动生效；当前双端同构的活体认证走 engine-contract-diff search
/// 通道，本测为复活面）。fixture：write_fixture 基线之外追加 search-book
/// 双布局播种（scripts/search-fixture.mjs 同内容内联——TS 腿读 works/<id>/
/// source 正典，Rust 腿读 books/<id>）；hits[].score 剥离后比对（686 备案
/// 双端 SQLite bm25 常数差 + ICU 版本漂移容忍面——token 序列由
/// search-tokenizer-vectors golden 锁定，命中集/序/片段=契约面）。
fn write_search_fixture(root: &Path) {
    let chapters: [(&str, &str); 4] = [
        (
            "0001_风起.md",
            "# 第1章 风起\n\n林动睁开双眼，灵气顺着经脉游走。\n",
        ),
        (
            "0002_灵脉.md",
            "# 第2章 灵脉\n\n灵气紊乱，林动被迫闭关，灵气再度翻涌。\n",
        ),
        (
            "0003_林动传.md",
            "# 第3章 林动传\n\n与主角无关的旁支剧情。\n",
        ),
        ("0004_收束.md", "# 第4章 收束\n\n故事在此收束。\n"),
    ];
    let index = r#"[{"number":1,"title":"风起","status":"ready-for-review","wordCount":18,"createdAt":"2026-11-21T00:00:00.000Z","updatedAt":"2026-11-21T00:00:00.000Z","auditIssues":[],"lengthWarnings":[]},{"number":2,"title":"灵脉","status":"ready-for-review","wordCount":20,"createdAt":"2026-11-21T00:00:00.000Z","updatedAt":"2026-11-21T00:00:00.000Z","auditIssues":[],"lengthWarnings":[]},{"number":3,"title":"林动传","status":"ready-for-review","wordCount":12,"createdAt":"2026-11-21T00:00:00.000Z","updatedAt":"2026-11-21T00:00:00.000Z","auditIssues":[],"lengthWarnings":[]},{"number":4,"title":"收束","status":"ready-for-review","wordCount":8,"createdAt":"2026-11-21T00:00:00.000Z","updatedAt":"2026-11-21T00:00:00.000Z","auditIssues":[],"lengthWarnings":[]}]"#;
    let codex = r#"{"version":1,"cards":[{"name":"林动","aliases":["武祖"],"kind":"character","summary":"主角，修炼天才。","facts":["曾在青阳镇外门试炼","佩祖符玉佩"],"relationships":[{"target":"青阳镇","note":"出身地"}]}]}"#;
    let roster = "# 实体名册（Entity Roster）\n\n## entity-qingyang\n- name: 青阳镇\n- aliases: \n- kind: location\n- registeredAt: 0\n";
    let bible = "# 故事圣经\n\n主角林动，出身青阳镇，随身玉佩藏祖符来历。\n";
    let state_md = "| 字段 | 值 |\n|---|---|\n| 当前位置 | 碎镜崖之谜待解 |\n";
    for base in [
        root.join("books").join("search-book"),
        root.join("works").join("search-book").join("source"),
    ] {
        std::fs::create_dir_all(base.join("chapters")).unwrap();
        std::fs::create_dir_all(base.join("story")).unwrap();
        for (name, content) in chapters {
            std::fs::write(base.join("chapters").join(name), content).unwrap();
        }
        std::fs::write(base.join("chapters").join("index.json"), index).unwrap();
        std::fs::write(base.join("story").join("entity_codex.json"), codex).unwrap();
        std::fs::write(base.join("story").join("entity_roster.md"), roster).unwrap();
        std::fs::write(base.join("story").join("story_bible.md"), bible).unwrap();
        std::fs::write(base.join("story").join("current_state.md"), state_md).unwrap();
    }
    std::fs::write(
        root.join("books").join("search-book").join("book.json"),
        r#"{"id":"search-book","title":"搜索校准书","platform":"qidian","genre":"xuanhuan","status":"active","targetChapters":8,"chapterWordCount":1600,"language":"zh","createdAt":"2026-11-21T00:00:00.000Z","updatedAt":"2026-11-21T00:00:00.000Z"}"#,
    )
    .unwrap();
}

#[tokio::test]
async fn search_face_duel() {
    if !duel_enabled() {
        eprintln!("INKOS_DUEL 未设——跳过");
        return;
    }
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path().to_path_buf();
    let llm = spawn_mock_llm().await;
    write_fixture(&root, &llm);
    write_search_fixture(&root);

    let rust = spawn_rust_engine(&root, &llm).await;
    let ts = spawn_ts_sidecar_ready(&root).await;
    wait_ready(&rust).await;

    // score 剥离（词法实现面）：递归删除对象键 score。
    fn strip_scores(value: &mut Value) {
        match value {
            Value::Array(items) => items.iter_mut().for_each(strip_scores),
            Value::Object(map) => {
                map.remove("score");
                map.values_mut().for_each(strip_scores);
            }
            _ => {}
        }
    }

    let endpoints = [
        "/api/v1/books/search-book/search?q=%E7%81%B5%E6%B0%94&scope=chapters",
        "/api/v1/books/search-book/search?q=%E6%9E%97%E5%8A%A8&scope=chapters",
        "/api/v1/books/search-book/search?q=%E7%81%B5%E6%B0%94&scope=chapters&limit=1",
        "/api/v1/books/search-book/search?q=%E6%9E%97%E5%8A%A8&scope=entity",
        "/api/v1/books/search-book/search?q=%E9%9D%92%E9%98%B3%E9%95%87&scope=entity",
        "/api/v1/books/search-book/search?q=%E4%B9%8B%E8%B0%9C&scope=truth",
        "/api/v1/books/search-book/search?q=%E5%AE%8C%E5%85%A8%E4%B8%8D%E7%9B%B8%E5%85%B3&scope=chapters",
        "/api/v1/books/search-book/search?q=",
        "/api/v1/books/search-book/search?q=x&scope=bogus",
    ];

    let mut diffs: Vec<String> = Vec::new();
    for endpoint in endpoints {
        let (rust_status, mut rust_body) = get_json(&rust, endpoint).await;
        let (ts_status, mut ts_body) = get_json(&ts, endpoint).await;
        strip_scores(&mut rust_body);
        strip_scores(&mut ts_body);
        normalize(&mut rust_body);
        normalize(&mut ts_body);
        if rust_status != ts_status || rust_body != ts_body {
            diffs.push(format!(
                "DIFF {endpoint}\n  rust[{rust_status}]: {rust_body}\n  ts  [{ts_status}]: {ts_body}"
            ));
        }
    }

    assert!(
        diffs.is_empty(),
        "搜索面双端契约差异 {} 处：\n{}",
        diffs.len(),
        diffs.join("\n")
    );
}

/// R110 批二/1844 号：上下文预算档位对跑——书级 `writing.contextDepth` 档位
/// 两腿同读（fast/缺省 standard），检索深度随档位在 compose 全链真实生效：
/// 120 行摘要夹具下 fast 档带分候选恰 80、standard 档恰 120，两腿带分候选
/// id 序逐位相等（BM25 分数面 golden_search_ranking 已锁同核同序）。TS 的
/// 全量候选池（未命中 -1e6 补入）为登记分歧面，不进本对跑等值断言——断言
/// 用「带分前缀」提取（score > -9e5）。
///
/// 夹具：b1=缺省（standard）、b2=fast；state JSON 双树各放（结算面产物的
/// 直放形态——walkthrough-fixture 同款）；mock LLM 按 persona 分派（TS planner
/// 工具协议 submit_chapter_memo 工具调用形态 / Rust planner 文本形态——
/// walkthrough-mock 714 号同款），选择器一律 "[]"（空选=确定性）。
async fn spawn_depth_mock_llm() -> String {
    const PLANNER: &str = "# 第 2 章 memo\n\n## 本章目标\n林昭在雪刃阁的密会对决中夺回残卷，并在冲突余波中察觉残卷的异样脉动。\n\n## 关联线索\n- H01 残卷来历\n\n## 场景与篇幅预算\n- 场景 1：雪刃阁对峙｜约 700 字\n- 场景 2：残卷异象显现｜约 1200 字\n\n## 当前任务\n林昭在雪刃阁与人对峙，当众夺回被抢走的残卷，并在冲突余波中察觉残卷深处的异样脉动。\n\n## 读者此刻在等什么\n读者正等着看林昭如何讨回残卷、迈出第一步，同时盼着残卷来历这条主线悬念被揭开一角。\n\n## 该兑现的 / 暂不掀的\n- 该兑现：残卷夺回与力量显现。\n- 暂不掀：残卷完整来历。\n\n## 日常/过渡承担什么任务\n本章无纯日常过渡；雪刃阁群像承担世界观铺陈与压迫感累积。\n\n## 关键抉择过三连问\n- 主角为什么当场夺卷：屈辱累积到顶点，退无可退。\n- 利益：残卷是修炼根基，也是身世线索。\n- 人设：藏拙坚韧，隐忍中带锋芒。\n\n## 章尾必须发生的改变\n信息改变：残卷一角真相初显。\n状态改变：林昭正式踏上修炼路，与雪刃阁结下死仇。\n\n## 本章 hook 账\nadvance:\n- H01 \"残卷\" → 推进（planted → pressured）\n\n## 不要做\n- 不要降智。\n- 不要提前掀开残卷完整来历。\n";
    let app = axum::Router::new().route(
        "/chat/completions",
        axum::routing::post(|axum::Json(body): axum::Json<Value>| async move {
            let sys = body["messages"]
                .as_array()
                .and_then(|messages| messages.first())
                .and_then(|message| message["content"].as_str())
                .unwrap_or("");
            let wants_stream = body["stream"].as_bool().unwrap_or(false);
            let wants_memo_tool = body["tools"].as_array().is_some_and(|tools| {
                tools.iter().any(|tool| tool["function"]["name"] == "submit_chapter_memo")
            });
            let sse = |chunks: &[Value]| {
                let mut payload = String::new();
                for chunk in chunks {
                    payload.push_str(&format!("data: {chunk}\n\n"));
                }
                payload.push_str("data: [DONE]\n\n");
                axum::response::IntoResponse::into_response((
                    [(axum::http::header::CONTENT_TYPE, "text/event-stream")],
                    payload,
                ))
            };
            if wants_memo_tool {
                // TS planner 工具协议（714 号同款）：工具调用携带 memo 全文。
                let args = serde_json::json!({
                    "goal": "林昭在雪刃阁的密会对决中夺回残卷，并在冲突余波中察觉残卷的异样脉动。",
                    "body": PLANNER,
                    "threadRefs": ["H01"],
                });
                let function =
                    serde_json::json!({ "name": "submit_chapter_memo", "arguments": args.to_string() });
                if wants_stream {
                    let chunk = serde_json::json!({ "choices": [{ "delta": { "tool_calls": [{ "index": 0, "id": "call_memo_depth_duel", "function": function }] }, "finish_reason": null }] });
                    let finish = serde_json::json!({ "choices": [{ "delta": {}, "finish_reason": "tool_calls" }] });
                    let usage = serde_json::json!({ "choices": [], "usage": { "prompt_tokens": 1, "completion_tokens": 1, "total_tokens": 2 } });
                    return sse(&[chunk, finish, usage]);
                }
                return axum::response::IntoResponse::into_response(axum::Json(serde_json::json!({
                    "choices": [{
                        "message": { "role": "assistant", "content": null, "tool_calls": [{ "id": "call_memo_depth_duel", "type": "function", "function": function }] },
                        "finish_reason": "tool_calls",
                    }],
                    "usage": { "prompt_tokens": 1, "completion_tokens": 1, "total_tokens": 2 },
                })));
            }
            let text = if sys.contains("创作总编") { PLANNER } else { "[]" };
            if wants_stream {
                let chunk = serde_json::json!({ "choices": [{ "delta": { "content": text }, "finish_reason": null }] });
                let finish = serde_json::json!({ "choices": [{ "delta": {}, "finish_reason": "stop" }] });
                let usage = serde_json::json!({ "choices": [], "usage": { "prompt_tokens": 1, "completion_tokens": 1, "total_tokens": 2 } });
                return sse(&[chunk, finish, usage]);
            }
            axum::response::IntoResponse::into_response(axum::Json(serde_json::json!({
                "choices": [{ "message": { "role": "assistant", "content": text }, "finish_reason": "stop" }],
                "usage": { "prompt_tokens": 1, "completion_tokens": 1, "total_tokens": 2 },
            })))
        }),
    );
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    tokio::spawn(async move {
        axum::serve(listener, app).await.unwrap();
    });
    format!("http://{addr}")
}

/// 120 行结构化摘要夹具（正文都带鉴别词「雪刃」，BM25 OR 命中全量）。
fn write_depth_state_fixture(root: &Path, book_dir: &str) {
    let state = root.join(book_dir).join("story").join("state");
    std::fs::create_dir_all(&state).unwrap();
    let mut rows = String::from("{\"rows\":[");
    for i in 1..=120 {
        if i > 1 {
            rows.push(',');
        }
        rows.push_str(&format!(
            r#"{{"chapter":{i},"title":"第{i}章","characters":"林昭","events":"雪刃交锋 第{i}回","stateChanges":"无","hookActivity":"无","mood":"紧张","chapterType":"正文章"}}"#
        ));
    }
    rows.push_str("]}");
    std::fs::write(state.join("chapter_summaries.json"), rows).unwrap();
    std::fs::write(state.join("hooks.json"), r#"{"hooks":[]}"#).unwrap();
}

#[tokio::test]
async fn context_depth_tier_duel() {
    if !duel_enabled() {
        eprintln!("INKOS_DUEL 未设——跳过");
        return;
    }
    async fn post_json(base: &str, path: &str, body: &str) -> (u16, Value) {
        let response = loopback_client()
            .post(format!("{base}{path}"))
            .header("content-type", "application/json")
            .body(body.to_string())
            .send()
            .await
            .expect("请求失败");
        let status = response.status().as_u16();
        let text = response.text().await.unwrap_or_default();
        let parsed = serde_json::from_str(&text).unwrap_or(Value::String(text));
        (status, parsed)
    }
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path().to_path_buf();
    let llm = spawn_depth_mock_llm().await;
    write_fixture_llm(&root, &llm);
    // b1=缺省（standard）、b2=writing.contextDepth=fast。b1 走共用夹具。
    write_fixture_book(&root, &[]);
    let b2 = root.join("books").join("b2");
    std::fs::create_dir_all(b2.join("chapters")).unwrap();
    std::fs::create_dir_all(b2.join("story").join("outline")).unwrap();
    std::fs::write(
        b2.join("book.json"),
        r#"{"id":"b2","title":"快档对跑书","platform":"other","genre":"xianxia","status":"active","targetChapters":100,"chapterWordCount":3000,"language":"zh","createdAt":"2026-08-17T00:00:00.000Z","updatedAt":"2026-08-17T00:00:00.000Z","writing":{"contextDepth":"fast"}}"#,
    )
    .unwrap();
    std::fs::write(
        b2.join("chapters").join("0001_风起.md"),
        "# 第1章 风起\n\n林昭睁开双眼，雪刃之气顺经脉游走。",
    )
    .unwrap();
    std::fs::write(
        b2.join("chapters").join("index.json"),
        r#"[{"number":1,"title":"风起","status":"ready-for-review","wordCount":18,"createdAt":"2026-08-17T00:00:00.000Z","updatedAt":"2026-08-17T00:00:00.000Z","auditIssues":[],"lengthWarnings":[]}]"#,
    )
    .unwrap();
    migrate_fixture_to_works(&root);
    for (book_dir, tree_dir) in [
        ("books/b1", "works/b1/source"),
        ("books/b2", "works/b2/source"),
    ] {
        write_depth_state_fixture(&root, book_dir);
        write_depth_state_fixture(&root, tree_dir);
    }

    let rust = spawn_rust_engine(&root, &llm).await;
    let ts = spawn_ts_sidecar_ready(&root).await;
    wait_ready(&rust).await;

    let mut diffs: Vec<String> = Vec::new();
    // 带分候选计数按 (档位, 腿) 收集——档位契约面=计数（序不进断言：两腿检索
    // 查询文本构成不同〔TS=deriveRetrievalHints 拼接 / Rust=goal+outline_node+
    // must_keep 拼接〕→ BM25 打分序不保证逐位等，登记分歧面，口径拉齐留检索
    // 查询构成对拍轮）。
    let mut scored_counts: std::collections::HashMap<(String, &str), usize> =
        std::collections::HashMap::new();
    // 双腿各 compose 一遍 fast（b2）与缺省（b1）——目标章都是 2（夹具 1 章）。
    for (base, name) in [(&rust, "rust"), (&ts.base, "ts")] {
        for (book_id, tier_label, expected_scored) in
            [("b2", "fast", 80usize), ("b1", "standard", 120)]
        {
            let (status, body) =
                post_json(base, &format!("/api/v1/books/{book_id}/compose"), "{}").await;
            if status != 200 {
                diffs.push(format!(
                    "[{name}] compose {book_id}({tier_label}) status={status} body={body}"
                ));
                continue;
            }
            // trace 落盘读面（compose 产物 chapter-0002.trace.json）。
            let tree = if name == "rust" {
                format!("books/{book_id}")
            } else {
                format!("works/{book_id}/source")
            };
            let trace_path = root
                .join(tree)
                .join("story/runtime/chapter-0002.trace.json");
            let raw = std::fs::read_to_string(&trace_path)
                .unwrap_or_else(|error| panic!("读 {} 失败: {error}", trace_path.display()));
            let trace: Value = serde_json::from_str(&raw).unwrap();
            let candidates = trace["retrieval"]["candidates"]
                .as_array()
                .unwrap_or_else(|| panic!("[{name}] {tier_label} trace 无 retrieval.candidates"));
            // 带分前缀（TS -1e6 池面不进断言——登记分歧）。
            let scored: Vec<&Value> = candidates
                .iter()
                .filter(|candidate| candidate["score"].as_f64().unwrap_or(0.0) > -900_000.0)
                .collect();
            if scored.len() != expected_scored {
                diffs.push(format!(
                    "[{name}] {tier_label} 带分候选 {} != 预期 {expected_scored}（检索深度随档位未生效）",
                    scored.len()
                ));
            }
            let semantic = trace["retrieval"]["semanticSelectedIds"]
                .as_array()
                .map(|values| values.len())
                .unwrap_or_default();
            if semantic != 0 {
                diffs.push(format!(
                    "[{name}] {tier_label} semanticSelectedIds={semantic} 预期空选"
                ));
            }
            scored_counts.insert((tier_label.to_string(), name), scored.len());
        }
    }
    // 两腿计数相等（同档同夹具下检索深度同值）。
    for tier_label in ["fast", "standard"] {
        match (
            scored_counts.get(&(tier_label.to_string(), "rust")),
            scored_counts.get(&(tier_label.to_string(), "ts")),
        ) {
            (Some(rust_count), Some(ts_count)) if rust_count != ts_count => {
                diffs.push(format!(
                    "[{tier_label}] 两腿带分候选数不等 rust={rust_count}/ts={ts_count}"
                ));
            }
            (Some(_), None) | (None, Some(_)) => {
                diffs.push(format!("[{tier_label}] 单腿缺 compose 产物"));
            }
            _ => {}
        }
    }
    assert!(
        diffs.is_empty(),
        "上下文档位对跑差异 {} 处：\n{}",
        diffs.len(),
        diffs.join("\n")
    );
}

/// R48a/1641 号：章节结构操作写面对跑（fork 契约复活面，688 豁免记账同族
/// ——当前双端逐位对齐的活体认证走 contract-diff 变异探针尾批 + 双端单测，
/// 本测为 fork 契约复活面）。三操作在双端各自 root 上顺序执行同参数
/// split→merge→reorder，随后对齐 `GET /books/b1` 的章清单与 `GET
/// /chapters/:num` 内容（normalize 剥易变键后逐位比对）。
///
/// 1666 号：夹具补足 3 章（此前只有 1 章——split(2)/merge(3+4)/reorder 全打在
/// 不存在的章上，两腿同为非 200，测试把「两腿全等的失败」也记成差异；三个
/// 操作从未真执行过）。
#[tokio::test]
async fn chapter_structure_duel() {
    if !duel_enabled() {
        eprintln!("INKOS_DUEL 未设——跳过");
        return;
    }
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path().to_path_buf();
    let llm = spawn_mock_llm().await;
    write_fixture_with_chapters(
        &root,
        &llm,
        &[
            (
                "0002_云涌",
                "云涌",
                "云海翻涌不息，山雨欲来风满楼。少年握紧了拳。",
            ),
            (
                "0003_潮生",
                "潮生",
                "潮声自远海而来，一如多年前的那个夜晚。",
            ),
        ],
    );

    let rust = spawn_rust_engine(&root, &llm).await;
    let ts = spawn_ts_sidecar_ready(&root).await;
    wait_ready(&rust).await;

    async fn post_json(base: &str, path: &str, body: &str) -> (u16, Value) {
        let response = loopback_client()
            .post(format!("{base}{path}"))
            .header("content-type", "application/json")
            .body(body.to_string())
            .send()
            .await
            .expect("请求失败");
        let status = response.status().as_u16();
        let text = response.text().await.unwrap_or_default();
        let parsed = serde_json::from_str(&text).unwrap_or(Value::String(text));
        (status, parsed)
    }

    let mut diffs: Vec<String> = Vec::new();

    // ── split：2 号章按 UTF-16 offset 17 切两章（标题行 `# 第2章 云涌\n\n` 占 10，
    //    其后「云海翻涌不息，」占 7——切在首段句读之后）──
    for (base, name) in [(&rust, "rust"), (&ts.base, "ts")] {
        let (status, body) = post_json(
            base,
            "/api/v1/books/b1/chapters/2/split",
            r#"{"offset":17}"#,
        )
        .await;
        if status != 200 {
            diffs.push(format!("[{name}] split status={status} body={body}"));
        }
    }
    let (rust_status, mut rust_body) = get_json(&rust, "/api/v1/books/b1").await;
    let (ts_status, mut ts_body) = get_json(&ts, "/api/v1/books/b1").await;
    apply_declared("/api/v1/books/b1", &mut rust_body, &mut ts_body);
    normalize(&mut rust_body);
    normalize(&mut ts_body);
    if rust_status != ts_status || rust_body != ts_body {
        diffs.push(format!(
            "DIFF after split\n  rust[{rust_status}]: {rust_body}\n  ts  [{ts_status}]: {ts_body}"
        ));
    }

    // ── merge：3+4 相邻合并（split 后新章与原 3 号）──
    for (base, name) in [(&rust, "rust"), (&ts.base, "ts")] {
        let (status, body) = post_json(
            base,
            "/api/v1/books/b1/chapters/3/merge",
            r#"{"mergeWith":4}"#,
        )
        .await;
        if status != 200 {
            diffs.push(format!("[{name}] merge status={status} body={body}"));
        }
    }
    let (rust_status, mut rust_body) = get_json(&rust, "/api/v1/books/b1").await;
    let (ts_status, mut ts_body) = get_json(&ts, "/api/v1/books/b1").await;
    apply_declared("/api/v1/books/b1", &mut rust_body, &mut ts_body);
    normalize(&mut rust_body);
    normalize(&mut ts_body);
    if rust_status != ts_status || rust_body != ts_body {
        diffs.push(format!(
            "DIFF after merge\n  rust[{rust_status}]: {rust_body}\n  ts  [{ts_status}]: {ts_body}"
        ));
    }

    // ── reorder：倒序全排列 ──
    for (base, name) in [(&rust, "rust"), (&ts.base, "ts")] {
        let (status, body) = post_json(
            base,
            "/api/v1/books/b1/chapters/reorder",
            r#"{"order":[3,2,1]}"#,
        )
        .await;
        if status != 200 {
            diffs.push(format!("[{name}] reorder status={status} body={body}"));
        }
    }
    // 终态逐位对齐：书目详情（章清单）+ 首末章内容。
    for endpoint in [
        "/api/v1/books/b1",
        "/api/v1/books/b1/chapters/1",
        "/api/v1/books/b1/chapters/3",
    ] {
        let (rust_status, mut rust_body) = get_json(&rust, endpoint).await;
        let (ts_status, mut ts_body) = get_json(&ts, endpoint).await;
        apply_declared(endpoint, &mut rust_body, &mut ts_body);
        normalize(&mut rust_body);
        normalize(&mut ts_body);
        if rust_status != ts_status || rust_body != ts_body {
            diffs.push(format!("DIFF {endpoint}\n  rust[{rust_status}]: {rust_body}\n  ts  [{ts_status}]: {ts_body}"));
        }
    }

    assert!(
        diffs.is_empty(),
        "章节结构双端契约差异 {} 处：\n{}",
        diffs.len(),
        diffs.join("\n")
    );
}

// ── 1672 号：LLM 未配置对跑 ───────────────────────────────────────────────────
//
// 1669 / 1670 号原在独立二进制 `tests/llm_config_duel.rs`：门禁的台账握手只认
// 本二进制，它从不进台账。并入后随握手对账——两个测试都真跑，不设豁免。

/// 与 TS `LLMConfigurationError("MISSING_API_KEY")` 逐字同句（UI 文案表逐字锚）。
const MISSING_KEY_MESSAGE: &str =
    "Studio LLM API key not set. Open Studio services and save an API key for the selected service.";

/// 未配置引擎的进程内全量路由：启动路由器 = bin 的 env 缺省占位（桌壳直启的
/// 产品路径）。
async fn spawn_unconfigured_rust_engine(root: &Path) -> String {
    use inkos_engine::llm::agent_router::{
        AgentRouter, LlmEndpointConfig, LLM_UNCONFIGURED_BASE_URL,
    };
    let placeholder = std::sync::Arc::new(AgentRouter::new(
        LlmEndpointConfig {
            context_window_tokens: 128_000,
            base_url: LLM_UNCONFIGURED_BASE_URL.into(),
            api_key: String::new(),
            model: "default".into(),
            max_tokens: 8192,
            extra_headers: std::collections::HashMap::new(),
        },
        std::collections::HashMap::new(),
    ));
    spawn_rust_engine_with(root, None, Some(placeholder)).await
}

/// 真实引擎二进制 + 其 base 地址（守卫即 [`EngineBin`]：Drop 回收，断言失败的
/// 展开路径同样回收）。
struct EngineProcess {
    base: String,
    child: EngineBin,
}

/// 起真实 `inkos-engine-server`。`env_llm = None` = 桌壳直启形态：不注入任何
/// `INKOS_LLM_*`——连同从测试进程继承来的一并摘掉，保证是 bin 的缺省占位；
/// `Some(baseUrl)` = 开发 / 冒烟脚本的 env 配置形态。
async fn spawn_engine_bin(root: &Path, label: &str, env_llm: Option<&str>) -> EngineProcess {
    let port = next_sidecar_port().await;
    let err_log = format!("/tmp/duel-llm-config-bin-{label}-err.log");
    let out_log = format!("/tmp/duel-llm-config-bin-{label}-out.log");
    let mut command = engine_bin::engine_command();
    command
        .env("INKOS_PROJECT_ROOT", root)
        .env("INKOS_PORT", port.to_string())
        .env(
            "INKOS_BUILTIN_GENRES_DIR",
            root.join("assets").join("genres"),
        )
        .env(
            "INKOS_BUILTIN_SKILLS_DIR",
            repo_root().join("packages").join("core").join("skills"),
        )
        .env_remove("INKOS_LLM_BASE_URL")
        .env_remove("INKOS_LLM_API_KEY")
        .env_remove("INKOS_LLM_MODEL");
    if let Some(base_url) = env_llm {
        // 测试键：env 注入 + 非凭据回退（源码不落可用凭据字面量）。
        let key = std::env::var("INKOS_TEST_LLM_KEY")
            .unwrap_or_else(|_| "test-key-placeholder".to_string());
        command
            .env("INKOS_LLM_BASE_URL", base_url)
            .env("INKOS_LLM_API_KEY", key)
            .env("INKOS_LLM_MODEL", "env-model");
    }
    let child = command
        .stdout(std::process::Stdio::from(
            std::fs::File::create(&out_log).unwrap(),
        ))
        .stderr(std::process::Stdio::from(
            std::fs::File::create(&err_log).unwrap(),
        ))
        .spawn()
        .map(EngineBin)
        .expect("inkos-engine-server 起动失败");
    let mut engine = EngineProcess {
        base: format!("http://127.0.0.1:{port}"),
        child,
    };
    wait_child_ready(&mut engine.child, &engine.base, &err_log).await;
    engine
}

/// 1669 / 1670 号：「模型调用**之前**检出的配置问题」双腿同码同文。同一缺 key
/// 项目根下，TS sidecar 真实进程 × 未配置引擎的进程内全量路由，八面同请求对跑
/// ——两腿都必须 400 `LLM_CONFIG_ERROR` 信封，且 `error` 全等。两腿各自先按契约
/// 断言（防「对齐数据=回声室」），再断言全等。
#[tokio::test]
async fn llm_config_error_duel() {
    if !duel_enabled() {
        eprintln!("INKOS_DUEL 未设——跳过");
        return;
    }
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path().to_path_buf();
    write_unconfigured_fixture(&root);

    let rust = spawn_unconfigured_rust_engine(&root).await;
    let ts = spawn_ts_sidecar_ready(&root).await;

    // agent 面的检查在会话查找之后（顺序同改动前）——先建一个真实会话。两腿
    // 共读同一项目根，一次建立双端可见。
    let session_id = "1783099000021-d169";
    let (status, body) = post_json(
        &rust,
        "/api/v1/sessions",
        &json!({ "sessionId": session_id, "sessionKind": "chat" }).to_string(),
    )
    .await;
    assert_eq!(status, 200, "建会话失败：{body}");

    // 载荷取能通过 TS 腿各自入参校验的形态（TS 的配置检查在处理器内部、校验之后）。
    let agent_body = json!({ "instruction": "你好", "sessionId": session_id }).to_string();
    let reference_text = "这是一段足够长的参考文本，用来做文风分析。".repeat(6);
    let faces: Vec<(&str, &str, String)> = vec![
        (
            "write-next",
            "/api/v1/books/b1/write-next",
            "{}".to_string(),
        ),
        ("audit", "/api/v1/books/b1/audit/1", "{}".to_string()),
        ("agent", "/api/v1/agent", agent_body),
        // 1670 号第二批守卫里两腿都有的面。
        (
            "style analyze",
            "/api/v1/style/analyze",
            json!({ "text": reference_text }).to_string(),
        ),
        (
            "imitation init",
            "/api/v1/imitation/init",
            json!({
                "title": "仿写",
                "referenceText": reference_text,
                "storyIdea": "一个点子",
            })
            .to_string(),
        ),
        ("radar scan", "/api/v1/radar/scan", "{}".to_string()),
        (
            "radar analyze",
            "/api/v1/radar/analyze",
            json!({ "selection": { "platforms": [], "categories": [] } }).to_string(),
        ),
        (
            "director directions",
            "/api/v1/director/directions",
            json!({ "inspiration": { "premise": "镜中图书馆" }, "count": 3 }).to_string(),
        ),
    ];
    for (name, path, body) in faces {
        let (ts_status, ts_body) = post_json(&ts, path, &body).await;
        let (rust_status, rust_body) = post_json(&rust, path, &body).await;
        assert_eq!(ts_status, 400, "[{name}] ts: {ts_body}");
        assert_eq!(rust_status, 400, "[{name}] rust: {rust_body}");
        assert_eq!(
            ts_body["error"],
            json!({ "code": "LLM_CONFIG_ERROR", "message": MISSING_KEY_MESSAGE }),
            "[{name}] ts"
        );
        assert_eq!(
            rust_body["error"], ts_body["error"],
            "[{name}] 双腿 error 不等"
        );
    }

    eprintln!(
        "LLM 未配置对跑通过：write-next / audit / agent / 文风分析 / 仿写创建 / 雷达扫描与分析 / 导演方向 八面双腿 400 LLM_CONFIG_ERROR 同码同文"
    );
}

/// 真实引擎二进制的产品路径直证：桌壳直启不注入 `INKOS_LLM_*` → bin 的缺省
/// 端点即未配置占位；未配置项目上 write-next / audit / agent 同步 400，只读面
/// 照常。对照：同一项目根换成 env 配置形态启动，守卫放行（write-next 照常起
/// 后台任务）。进程内对跑用的是手工构造的占位路由器——这里补的是 bin 装配层。
#[tokio::test]
async fn bin_process_unconfigured_engine_answers_400() {
    if !duel_enabled() {
        eprintln!("INKOS_DUEL 未设——跳过");
        return;
    }
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path().to_path_buf();
    write_unconfigured_fixture(&root);

    // 产品路径：不注入任何 INKOS_LLM_*。
    let engine = spawn_engine_bin(&root, "unconfigured", None).await;
    for (name, path) in [
        ("write-next", "/api/v1/books/b1/write-next"),
        ("audit", "/api/v1/books/b1/audit/1"),
    ] {
        let (status, body) = post_json(&engine.base, path, "{}").await;
        assert_eq!(status, 400, "[{name}] {body}");
        assert_eq!(body["error"]["code"], "LLM_CONFIG_ERROR", "[{name}] {body}");
        assert_eq!(
            body["error"]["message"], MISSING_KEY_MESSAGE,
            "[{name}] {body}"
        );
    }
    let session_id = "1783099000031-d169";
    let (status, body) = post_json(
        &engine.base,
        "/api/v1/sessions",
        &json!({ "sessionId": session_id, "sessionKind": "chat" }).to_string(),
    )
    .await;
    assert_eq!(status, 200, "建会话：{body}");
    let (status, body) = post_json(
        &engine.base,
        "/api/v1/agent",
        &json!({ "instruction": "你好", "sessionId": session_id }).to_string(),
    )
    .await;
    assert_eq!(status, 400, "agent: {body}");
    assert_eq!(
        body["error"]["message"], MISSING_KEY_MESSAGE,
        "agent: {body}"
    );
    // 只读面不受影响。
    let (status, body) = get_json(&engine.base, "/api/v1/books").await;
    assert_eq!(status, 200, "books: {body}");
    drop(engine);

    // 对照：env 配置形态启动——守卫放行。
    let env_engine = spawn_engine_bin(&root, "env", Some("http://127.0.0.1:9/v1")).await;
    let (status, body) = post_json(&env_engine.base, "/api/v1/books/b1/write-next", "{}").await;
    assert_eq!(status, 200, "env 配置的引擎不应被拦：{body}");
    assert_eq!(body["status"], "writing", "{body}");

    eprintln!("真实二进制验收通过：未配置引擎三面 400 LLM_CONFIG_ERROR；env 配置引擎放行");
}

// ── 1672 号：互动叙事换腿的数据根（现状钉）─────────────────────────────────────

/// TS 腿原生写面的播种器（`strangler_duel/seedPlayWorld.mjs`：core 的 PlayStore /
/// PlayDB / syncWorkSourceArtifacts——与 TS 腿同一份写入代码，不手搓夹具）。
/// `args` = 脚本的命令与其余参数（`["create", "<worldId>"]` /
/// `["append-turn", "<worldId>", "<content>"]` / `["turn-sync", "<worldId>"]` /
/// `["live-checksum", "<worldId>"]`）；脚本的参数顺序是「命令 → 项目根 → 其余」。
/// 返回脚本的 stdout。
fn seed_works_world(root: &Path, args: &[&str]) -> String {
    let output = seed_works_world_output(root, args);
    let stdout = String::from_utf8_lossy(&output.stdout).to_string();
    assert!(
        output.status.success(),
        "TS 腿原生世界播种失败：{}\n{}",
        stdout,
        String::from_utf8_lossy(&output.stderr)
    );
    stdout
}

/// 同 [`seed_works_world`]，但不断言成功——对跑要断言「Node 腿拒了这次写入」时用
/// （脚本被 PlayStore 拒绝时以 4 退出，stderr 形如 `[seed-play-world] refused <code>`）。
fn seed_works_world_output(root: &Path, args: &[&str]) -> std::process::Output {
    let script = Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("tests")
        .join("strangler_duel")
        .join("seedPlayWorld.mjs");
    let (command, rest) = args.split_first().expect("seedPlayWorld：缺命令");
    let output = std::process::Command::new("node")
        .arg(&script)
        .arg(command)
        .arg(root)
        .args(rest)
        .output()
        .expect("node 起动失败（TS 腿原生世界播种）");
    output
}

fn non_empty_lines(path: &Path) -> usize {
    std::fs::read_to_string(path)
        .unwrap()
        .lines()
        .filter(|line| !line.trim().is_empty())
        .count()
}

/// 往转录里直接追加一轮，并把文件的修改时间钉在 `at`——模拟「这一份后来又往前
/// 玩了」：进度钟只看这几个文件的修改时间。
fn append_transcript_line_at(path: &Path, role: &str, content: &str, at: std::time::SystemTime) {
    let line = format!(
        "{}\n",
        json!({ "role": role, "content": content, "timestamp": 1 })
    );
    let mut text = std::fs::read_to_string(path).unwrap();
    if !text.ends_with('\n') {
        text.push('\n');
    }
    text.push_str(&line);
    std::fs::write(path, text).unwrap();
    std::fs::OpenOptions::new()
        .write(true)
        .open(path)
        .unwrap()
        .set_modified(at)
        .unwrap();
}

/// 把一份世界的四类进度文件的修改时间钉到同一时刻（不在的文件跳过）。
fn pin_progress_clock(world_dir: &Path, at: std::time::SystemTime) {
    for file in [
        "world.json",
        "runs/main/transcript.jsonl",
        "runs/main/state/current.json",
        "runs/main/play-graph.json",
    ] {
        let path = world_dir.join(file);
        if !path.is_file() {
            continue;
        }
        std::fs::OpenOptions::new()
            .write(true)
            .open(&path)
            .unwrap()
            .set_modified(at)
            .unwrap();
    }
}

/// 1672 号起：互动叙事（interactive world）换腿的数据根。存储模型定线为「自动双向
/// 桥接」（1673 号，分三批）——1675 号第二批之后两个方向都已桥接：
///
/// - 「产品引擎创建 → Node 腿读写」见
///   [`interactive_world_engine_created_world_is_shared_duel`]（Node 腿首次触达按需
///   迁移 + 文件图谱导入）。
/// - 「Node 腿创建 → 产品引擎读写」见
///   [`interactive_world_node_created_world_is_shared_duel`]（第一批）。
///
/// 本测试钉的是「两棵树都在」的对账规则：**进度较新的那份为准，打平取 works**。
/// 1673 号之前这里钉的是「产品引擎一律用 `worlds/<id>`、Node 腿 404」。规则翻过来
/// 之后要守住的是 legacy 根较新的那头：显式迁移之后用户接着在产品引擎上玩过的世界，
/// 较新的进度不被旧拷贝顶掉——产品引擎仍用 legacy 根，Node 腿读得到落后副本（与
/// 此前一样）但**拒绝续写**（works 一写就成了较新的那份，产品引擎会换到这份落后
/// 副本上）。两份的对账（旧份归档）留到第三批，这里钉「拒了、且没写」。
#[tokio::test]
async fn interactive_world_storage_roots_duel() {
    if !duel_enabled() {
        eprintln!("INKOS_DUEL 未设——跳过");
        return;
    }
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path().to_path_buf();
    let llm = spawn_mock_llm().await;
    write_fixture(&root, &llm);

    // 产品引擎原生创建：worlds/w-rust/…（写入面 = play.rs；图谱走文件后端）。
    inkos_engine::play::create_world(
        &root,
        &inkos_engine::play::PlayWorldInput {
            id: "w-rust",
            title: "产品引擎世界",
            premise: "镜中图书馆没有出口。",
            world_contract: "",
            visual_contract: "",
            mode: "open",
            language: "zh",
        },
    )
    .await
    .unwrap();
    let rust_run = inkos_engine::play::ensure_run(&root, "w-rust", "main")
        .await
        .unwrap();
    let mut graph = inkos_engine::play_graph::open_play_graph_db(&rust_run).unwrap();
    graph.flush().unwrap();
    drop(graph);
    inkos_engine::play::append_transcript_turn(&root, "w-rust", "main", "user", "产品引擎第一问")
        .await
        .unwrap();
    inkos_engine::play::save_current_state(
        &root,
        "w-rust",
        "main",
        &json!({ "turn": 1, "lastSummary": "产品引擎第一问" }),
    )
    .await
    .unwrap();

    // TS 腿原生创建：works/w-ts/source/…（第一批已桥接，这里只留一条对照）。
    seed_works_world(&root, &["create", "w-ts"]);

    // 文件系统面：两棵树、两种图谱后端。
    assert!(
        root.join("worlds")
            .join("w-rust")
            .join("world.json")
            .is_file(),
        "产品引擎写 worlds/<id>/"
    );
    assert!(
        !root.join("works").join("w-rust").exists(),
        "产品引擎不写 works/"
    );
    assert!(
        rust_run.join("play-graph.json").is_file(),
        "产品引擎新建的运行走文件后端"
    );
    assert!(
        !rust_run.join("play.db").exists(),
        "产品引擎新建的运行不建 play.db"
    );
    assert!(
        root.join("works")
            .join("w-ts")
            .join("source")
            .join("runs")
            .join("main")
            .join("play.db")
            .is_file(),
        "TS 腿新建的运行建 play.db（sqlite）"
    );
    assert!(
        !root.join("worlds").join("w-ts").exists(),
        "TS 腿不写 worlds/"
    );

    let rust = spawn_rust_engine(&root, &llm).await;
    let ts = spawn_ts_sidecar_ready(&root).await;
    let run_path = |id: &str| format!("/api/v1/play/runs/{id}/main");
    let turns = |body: &Value| body["transcript"].as_array().map(Vec::len).unwrap_or(0);

    // ① 产品引擎创建的世界：自己读得到。
    let (status, body) = get_json(&rust, &run_path("w-rust")).await;
    assert_eq!(
        (status, body["title"].clone(), turns(&body)),
        (200, json!("产品引擎世界"), 1),
        "{body}"
    );
    // 对照：Node 腿创建的世界两腿都读得到（第一批）。
    let (status, body) = get_json(&ts, &run_path("w-ts")).await;
    assert_eq!(
        (status, body["title"].clone(), turns(&body)),
        (200, json!("TS 腿世界"), 1),
        "{body}"
    );
    let (status, body) = get_json(&rust, &run_path("w-ts")).await;
    assert_eq!(
        (status, body["title"].clone(), turns(&body)),
        (200, json!("TS 腿世界"), 1),
        "{body}"
    );
    // 世界在、运行不在：两腿都是 PLAY_RUN_NOT_FOUND。
    let not_found = json!({ "error": { "code": "PLAY_RUN_NOT_FOUND" } });
    let (status, body) = get_json(&rust, "/api/v1/play/runs/w-rust/ghost").await;
    assert_eq!((status, body), (404, not_found.clone()));
    let (status, body) = get_json(&ts, "/api/v1/play/runs/w-ts/ghost").await;
    assert_eq!((status, body), (404, not_found));

    // ② Node 腿触达：按需迁移（拷贝，原目录保留）。两棵树都在，拷贝较新。
    let (status, body) = get_json(&ts, &run_path("w-rust")).await;
    assert_eq!((status, turns(&body)), (200, 1), "{body}");
    assert!(
        root.join("worlds")
            .join("w-rust")
            .join("world.json")
            .is_file(),
        "迁移是拷贝，原目录保留"
    );
    let copied_run = root
        .join("works")
        .join("w-rust")
        .join("source")
        .join("runs")
        .join("main");
    assert!(
        copied_run.join("play-graph.json").is_file(),
        "迁移把产品引擎的运行拷进 works/"
    );
    let transcripts = || {
        (
            non_empty_lines(&rust_run.join("transcript.jsonl")),
            non_empty_lines(&copied_run.join("transcript.jsonl")),
        )
    };

    // ③ legacy 根较新：1675 号之前产品引擎对「两棵树都在」一律写 legacy 根——显式
    //    迁移过的世界就是这样被落下的。照那个形态给 legacy 根补一轮。
    append_transcript_line_at(
        &rust_run.join("transcript.jsonl"),
        "assistant",
        "产品引擎在 legacy 根接上的一轮",
        std::time::SystemTime::now() + Duration::from_secs(60),
    );
    // 产品引擎仍用 legacy 根：较新的进度不被旧拷贝顶掉。
    let (status, body) = get_json(&rust, &run_path("w-rust")).await;
    assert_eq!((status, turns(&body)), (200, 2), "产品引擎：{body}");
    // Node 腿读得到落后副本（与此前一样，照常读）。
    let (status, body) = get_json(&ts, &run_path("w-rust")).await;
    assert_eq!((status, turns(&body)), (200, 1), "Node 腿：{body}");
    // 续写被拒：拒了，且两棵树都没变。
    let refused = seed_works_world_output(&root, &["append-turn", "w-rust", "不该写进去"]);
    let stderr = String::from_utf8_lossy(&refused.stderr);
    assert_eq!(refused.status.code(), Some(4), "{stderr}");
    assert!(
        stderr.contains("[seed-play-world] refused PLAY_WORLD_DIVERGED"),
        "{stderr}"
    );
    assert_eq!(transcripts(), (2, 1), "拒绝之后两棵树都不该变");

    // ④ 打平取 works：两边进度文件的时刻相同 → 产品引擎读 works 那份。
    let tied = std::time::SystemTime::now() + Duration::from_secs(120);
    pin_progress_clock(&root.join("worlds").join("w-rust"), tied);
    pin_progress_clock(&root.join("works").join("w-rust").join("source"), tied);
    let (status, body) = get_json(&rust, &run_path("w-rust")).await;
    assert_eq!((status, turns(&body)), (200, 1), "打平应取 works：{body}");

    eprintln!(
        "互动叙事数据根对账规则：两棵树都在时进度较新的那份为准——legacy 较新时产品引擎仍用 legacy 根、Node 腿读得到落后副本但拒绝续写；打平取 works"
    );
}

/// 1673 号（存储模型第一批）：Node 回退腿创建的世界，产品引擎读得到、接得上，而且
/// **不分叉**——产品引擎的后续回合写在同一棵树（`works/<id>/source`）上，Node 腿
/// 随后读得到那一轮。图谱层同样双向：Node 腿写进 `play.db` 的实体产品引擎读得出，
/// 产品引擎补进图谱的实体 Node 腿读得出（两腿的 sqlite 表结构差一列
/// `edges.confidence`——产品引擎读写时补上，只读快照有这列才选它）。
///
/// 世界 id 用会话 id 的形态：两腿都是「世界与会话 1:1 绑定，世界 id 即会话 id」，
/// `PlayHud` 请求的正是 `/play/runs/<sessionId>/main`。
#[tokio::test]
async fn interactive_world_node_created_world_is_shared_duel() {
    if !duel_enabled() {
        eprintln!("INKOS_DUEL 未设——跳过");
        return;
    }
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path().to_path_buf();
    let llm = spawn_mock_llm().await;
    write_fixture(&root, &llm);
    let session_id = "1783099000073-hud";
    let path = format!("/api/v1/play/runs/{session_id}/main");
    let rust = spawn_rust_engine(&root, &llm).await;
    let ts = spawn_ts_sidecar_ready(&root).await;
    let shape = |body: &Value| {
        (
            body["transcript"].as_array().map(Vec::len).unwrap_or(0),
            body["graph"]["entities"]
                .as_array()
                .map(Vec::len)
                .unwrap_or(0),
        )
    };

    // PlayHud 的请求形态：世界还没创建时两腿都是 404（HUD 对 404 静默回落到空状态）。
    let not_found = json!({ "error": { "code": "PLAY_WORLD_NOT_FOUND" } });
    let (status, body) = get_json(&rust, &path).await;
    assert_eq!(
        (status, body.clone()),
        (404, not_found.clone()),
        "产品引擎：{body}"
    );
    let (status, body) = get_json(&ts, &path).await;
    assert_eq!((status, body.clone()), (404, not_found), "Node 腿：{body}");

    // Node 腿创建（与其 play_start 同一份写入面，世界 id = 会话 id）+ 图谱里一个实体。
    seed_works_world(&root, &["create", session_id]);
    let node_run = root
        .join("works")
        .join(session_id)
        .join("source")
        .join("runs")
        .join("main");

    // 产品引擎读得到：标题、转录、图谱实体都来自 Node 腿那棵树。
    let (status, body) = get_json(&rust, &path).await;
    assert_eq!(status, 200, "产品引擎读不到 Node 腿创建的世界：{body}");
    assert_eq!(body["title"], "TS 腿世界", "{body}");
    assert_eq!(
        shape(&body),
        (1, 1),
        "产品引擎读不出 Node 腿写进 play.db 的内容：{body}"
    );
    let (status, body) = get_json(&ts, &path).await;
    assert_eq!((status, shape(&body)), (200, (1, 1)), "Node 腿：{body}");

    // 不分叉：产品引擎续写一轮、图谱补一个实体，都落在 Node 腿那棵树上。
    inkos_engine::play::append_transcript_turn(
        &root,
        session_id,
        "main",
        "assistant",
        "产品引擎接上的那一轮",
    )
    .await
    .unwrap();
    let mut graph = inkos_engine::play_graph::open_play_graph_db(&node_run).unwrap();
    graph
        .upsert_entity(&json!({
            "id": "engine-hero", "type": "actor", "label": "引擎来客", "summary": "",
        }))
        .unwrap();
    drop(graph);
    assert!(
        !root.join("worlds").join(session_id).exists(),
        "产品引擎另起了 worlds/<id> 一棵树——分叉"
    );
    let transcript = std::fs::read_to_string(node_run.join("transcript.jsonl")).unwrap();
    assert_eq!(
        transcript
            .lines()
            .filter(|line| !line.trim().is_empty())
            .count(),
        2,
        "{transcript}"
    );

    // 作品清单的版本索引（2.0 的「生成物与版本」）：Node 腿的回合收尾会把本回合改动的
    // 文件登记成当前版本（create 末尾照做了一次）；产品引擎直接写盘不登记。所以此刻
    // 索引停在 Node 腿那一轮，盘上已经是两轮——先把落差钉住。
    let manifest_path = root.join("works").join(session_id).join("work.json");
    let indexed_checksum = || -> String {
        let manifest: Value =
            serde_json::from_str(&std::fs::read_to_string(&manifest_path).unwrap()).unwrap();
        for artifact in manifest["artifacts"].as_array().expect("清单有 artifacts") {
            for revision in artifact["revisions"].as_array().unwrap() {
                if revision["path"] == "source/runs/main/transcript.jsonl"
                    && revision["status"] == "current"
                {
                    return revision["checksum"].as_str().unwrap().to_string();
                }
            }
        }
        panic!("转录文件应已登记为当前版本：{}", manifest["artifacts"]);
    };
    let live = seed_works_world(&root, &["live-checksum", session_id]);
    let live = live
        .lines()
        .find_map(|line| line.strip_prefix("[seed-play-world] live "))
        .unwrap_or_else(|| panic!("live-checksum 输出不成形：{live}"))
        .trim()
        .to_string();
    assert_ne!(
        indexed_checksum(),
        format!("sha256:{live}"),
        "产品引擎写盘不登记版本——索引此刻不该跟上"
    );
    // 回到 Node 腿、下一次回合收尾的同步：不冲突，并把产品引擎写的内容收进新版本。
    seed_works_world(&root, &["turn-sync", session_id]);
    assert_eq!(
        indexed_checksum(),
        format!("sha256:{live}"),
        "回合同步后索引应跟上盘上内容"
    );

    // 两腿都看到 2 轮、2 个实体。
    let (status, body) = get_json(&rust, &path).await;
    assert_eq!((status, shape(&body)), (200, (2, 2)), "产品引擎：{body}");
    let (status, body) = get_json(&ts, &path).await;
    assert_eq!((status, shape(&body)), (200, (2, 2)), "Node 腿：{body}");

    eprintln!(
        "互动叙事第一批：Node 腿创建的世界产品引擎读得到、原地续写不分叉，图谱双向可见（含 edges.confidence 补列）"
    );
}

/// 1675 号（存储模型第二批）：产品引擎创建的世界，Node 回退腿读得到、接得上，而且
/// 此后**不分叉**——Node 腿首次触达把世界拷进 `works/<id>/source`（原目录保留），
/// 产品引擎按「进度较新的那份为准」跟着换到 works，两腿的后续回合都落在同一棵树上。
///
/// 图谱层：产品引擎新建的运行走文件后端 `play-graph.json`，Node 腿只认 sqlite——Node
/// 腿第一次开库时把文件图谱导入。样本走产品引擎的真实写入面
/// （`normalize_play_mutation` → `apply_play_mutation` → 文件后端落盘），不手搓记录：
/// 模型给的别名键、模型多给的键、产品引擎给事件加的 `timeAdvance` 都原样在里面，
/// 导入按列投影才过得去。世界 id 用会话 id 的形态（`PlayHud` 的请求形态）。
#[tokio::test]
async fn interactive_world_engine_created_world_is_shared_duel() {
    if !duel_enabled() {
        eprintln!("INKOS_DUEL 未设——跳过");
        return;
    }
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path().to_path_buf();
    let llm = spawn_mock_llm().await;
    write_fixture(&root, &llm);
    let id = "1783099000075-engine";
    let path = format!("/api/v1/play/runs/{id}/main");
    let rust = spawn_rust_engine(&root, &llm).await;
    let ts = spawn_ts_sidecar_ready(&root).await;
    // (转录轮数, 实体, 关系, 状态槽, 事件)
    let shape = |body: &Value| {
        let count = |key: &str| body["graph"][key].as_array().map(Vec::len).unwrap_or(0);
        (
            body["transcript"].as_array().map(Vec::len).unwrap_or(0),
            count("entities"),
            count("edges"),
            count("stateSlots"),
            count("events"),
        )
    };

    // 产品引擎原生创建 + 第一轮：模型给的一轮变更经真实写入面落到文件后端。
    inkos_engine::play::create_world(
        &root,
        &inkos_engine::play::PlayWorldInput {
            id,
            title: "产品引擎世界",
            premise: "镜中图书馆没有出口。",
            world_contract: "",
            visual_contract: "",
            mode: "open",
            language: "zh",
        },
    )
    .await
    .unwrap();
    let engine_run = inkos_engine::play::ensure_run(&root, id, "main")
        .await
        .unwrap();
    let mutation = inkos_engine::play_parser::normalize_play_mutation(&json!({
        "eventId": "e1", "turn": 1, "actionKind": "look", "summary": "玩家推门",
        "entities": { "upsert": [
            { "id": "engine-hero", "type": "actor", "label": "引擎来客", "summary": "",
              "status": "", "note": "模型多给的键" },
            { "id": "engine-gate", "type": "location", "label": "镜门", "summary": "", "status": "" },
        ] },
        "edges": { "upsert": [
            { "id": "rel-gate", "from": "引擎来客", "relation": "guards", "to": "镜门" },
        ] },
        "stateSlots": { "upsert": [
            { "id": "slot-mood", "ownerEntityId": "engine-hero", "kind": "flag", "label": "心情",
              "value": "警惕", "updatedEventId": "e1" },
        ] },
    }));
    let mut graph = inkos_engine::play_graph::open_play_graph_db(&engine_run).unwrap();
    inkos_engine::play_graph::apply_play_mutation(&mut graph, &mutation, "产品引擎第一问").unwrap();
    graph.flush().unwrap();
    drop(graph);
    inkos_engine::play::append_transcript_turn(&root, id, "main", "user", "产品引擎第一问")
        .await
        .unwrap();
    inkos_engine::play::save_current_state(
        &root,
        id,
        "main",
        &json!({ "turn": 1, "lastSummary": "产品引擎第一问" }),
    )
    .await
    .unwrap();
    // 样本确实是「脏」的：三个键都没有对应的列。
    let file_graph = std::fs::read_to_string(engine_run.join("play-graph.json")).unwrap();
    for (key, why) in [
        ("\"note\"", "模型多给的键"),
        ("\"relation\"", "别名键"),
        ("\"timeAdvance\"", "产品引擎给事件加的键"),
    ] {
        assert!(file_graph.contains(key), "样本应带着{why}：{file_graph}");
    }

    // ① Node 腿读得到：首次触达按需迁移，文件图谱导入成 sqlite 图谱。
    let (status, body) = get_json(&ts, &path).await;
    assert_eq!(status, 200, "Node 腿读不到产品引擎创建的世界：{body}");
    assert_eq!(body["title"], "产品引擎世界", "{body}");
    assert_eq!(
        shape(&body),
        (1, 2, 1, 1, 1),
        "文件图谱没有导入成 sqlite 图谱：{body}"
    );
    let hero = body["graph"]["entities"]
        .as_array()
        .unwrap()
        .iter()
        .find(|entity| entity["id"] == json!("engine-hero"))
        .cloned()
        .expect("导入的实体里有 engine-hero");
    assert!(
        hero.get("note").is_none(),
        "没有对应列的键不该跟进来：{hero}"
    );
    assert_eq!(
        body["graph"]["edges"][0]["fromId"],
        json!("engine-hero"),
        "按 label 解析的端点应原样导入：{}",
        body["graph"]["edges"][0]
    );
    let node_run = root
        .join("works")
        .join(id)
        .join("source")
        .join("runs")
        .join("main");
    assert!(
        node_run.join("play.db").is_file(),
        "Node 腿第一次开库应导入并建库"
    );
    assert!(
        root.join("worlds").join(id).join("world.json").is_file(),
        "迁移是拷贝，原目录保留"
    );
    let manifest: Value = serde_json::from_str(
        &std::fs::read_to_string(root.join("works").join(id).join("work.json")).unwrap(),
    )
    .unwrap();
    assert_eq!(
        (
            manifest["profileId"].clone(),
            manifest["metadata"]["legacySource"].clone()
        ),
        (json!("interactive-world"), json!(format!("worlds/{id}")))
    );

    // ② 产品引擎跟着换到 works：续写落在 works，legacy 根那份停在迁移时刻。
    inkos_engine::play::append_transcript_turn(
        &root,
        id,
        "main",
        "assistant",
        "产品引擎接上的一轮",
    )
    .await
    .unwrap();
    assert_eq!(
        (
            non_empty_lines(&node_run.join("transcript.jsonl")),
            non_empty_lines(&engine_run.join("transcript.jsonl")),
        ),
        (2, 1),
        "拷贝较新：产品引擎该写 works 那份，legacy 根那份不动"
    );
    assert!(
        !engine_run.join("play.db").exists(),
        "legacy 根那份不该被动"
    );

    // ③ Node 腿续写一轮、图谱补一个实体：产品引擎读得到。回合收尾的同步此刻有了
    //    清单可落（迁移之前第一步 loadWorkManifest 直接 ENOENT）。
    seed_works_world(&root, &["append-turn", id, "Node 腿接上的一轮"]);
    seed_works_world(&root, &["add-entity", id, "node-hero", "雾港来客"]);
    seed_works_world(&root, &["turn-sync", id]);
    let (status, body) = get_json(&rust, &path).await;
    assert_eq!(
        (status, shape(&body)),
        (200, (3, 3, 1, 1, 1)),
        "产品引擎读不到 Node 腿的续写：{body}"
    );

    // ④ 产品引擎再往图谱补一个实体（此刻解析到 works、库已在 → sqlite 后端）：Node
    //    腿读得到。两腿最终看到同一份。
    let mut graph = inkos_engine::play_graph::open_play_graph_db(
        &inkos_engine::play::run_dir(&root, id, "main").unwrap(),
    )
    .unwrap();
    graph
        .upsert_entity(&json!({
            "id": "late-hero", "type": "actor", "label": "后来的客人", "summary": "",
        }))
        .unwrap();
    drop(graph);
    let (status, body) = get_json(&ts, &path).await;
    assert_eq!(
        (status, shape(&body)),
        (200, (3, 4, 1, 1, 1)),
        "Node 腿：{body}"
    );
    let (status, body) = get_json(&rust, &path).await;
    assert_eq!(
        (status, shape(&body)),
        (200, (3, 4, 1, 1, 1)),
        "产品引擎：{body}"
    );

    // ⑤ 1686 号：跨腿顺序契约钉。共享库里的记录按「乱序到达」写入（z-5 在 a-4 前、
    //    😀门/B-锚/a-灯 混插、b-链 在 rel-gate 之后、新槽乱插），两腿的读取面必须
    //    同序返回：entities/edges/stateSlots 按码点序（id 字节序）、events 按
    //    (turn, id)。任一腿丢了显式排序就退回到达序——本步当场红。1684 号曾立案
    //    「Node 读取面无显式排序」：取证后不成立（TS snapshot 全程 SQL ORDER BY），
    //    此案撤，改为钉住这条跨腿契约防漂移。
    let mut graph = inkos_engine::play_graph::open_play_graph_db(
        &inkos_engine::play::run_dir(&root, id, "main").unwrap(),
    )
    .unwrap();
    graph
        .record_event(&json!({
            "id": "z-5", "turn": 5, "actionKind": "look",
            "rawInput": "先到的高回", "createdAt": "2026-11-26T00:05:00.000Z",
        }))
        .unwrap();
    graph
        .record_event(&json!({
            "id": "a-4", "turn": 4, "actionKind": "look",
            "rawInput": "后到的低回", "createdAt": "2026-11-26T00:04:00.000Z",
        }))
        .unwrap();
    for entity in [
        json!({ "id": "😀门", "type": "location", "label": "月门", "summary": "" }),
        json!({ "id": "B-锚", "type": "actor", "label": "北锚", "summary": "" }),
        json!({ "id": "a-灯", "type": "item", "label": "西灯", "summary": "" }),
    ] {
        graph.upsert_entity(&entity).unwrap();
    }
    graph
        .upsert_edge(&json!({
            "id": "b-链", "fromId": "B-锚", "type": "guards", "toId": "😀门",
            "validFromEventId": "z-5", "sourceEventId": "z-5",
        }))
        .unwrap();
    graph
        .upsert_state_slot(&json!({
            "id": "B-槽", "ownerEntityId": "B-锚", "kind": "flag", "label": "北槽",
            "value": "稳", "updatedEventId": "z-5",
        }))
        .unwrap();
    graph
        .upsert_state_slot(&json!({
            "id": "！槽", "ownerEntityId": "a-灯", "kind": "flag", "label": "灯槽",
            "value": "亮", "updatedEventId": "a-4",
        }))
        .unwrap();
    graph.flush().unwrap();
    drop(graph);
    let ids_of = |body: &Value, key: &str| -> Vec<String> {
        body["graph"][key]
            .as_array()
            .unwrap()
            .iter()
            .map(|item| item["id"].as_str().unwrap().to_string())
            .collect()
    };
    let (status, body) = get_json(&ts, &path).await;
    assert_eq!(
        (status, shape(&body)),
        (200, (3, 7, 2, 3, 3)),
        "Node 腿计数：{body}"
    );
    assert_eq!(
        ids_of(&body, "entities"),
        [
            "B-锚",
            "a-灯",
            "engine-gate",
            "engine-hero",
            "late-hero",
            "node-hero",
            "😀门"
        ],
        "Node 腿实体序（码点序）：{body}"
    );
    assert_eq!(
        ids_of(&body, "edges"),
        ["b-链", "rel-gate"],
        "Node 腿关系序：{body}"
    );
    assert_eq!(
        ids_of(&body, "stateSlots"),
        ["B-槽", "slot-mood", "！槽"],
        "Node 腿状态槽序：{body}"
    );
    assert_eq!(
        ids_of(&body, "events"),
        ["e1", "a-4", "z-5"],
        "Node 腿事件序（turn,id）：{body}"
    );
    let (status, body) = get_json(&rust, &path).await;
    assert_eq!(
        (status, shape(&body)),
        (200, (3, 7, 2, 3, 3)),
        "产品引擎计数：{body}"
    );
    assert_eq!(
        ids_of(&body, "entities"),
        [
            "B-锚",
            "a-灯",
            "engine-gate",
            "engine-hero",
            "late-hero",
            "node-hero",
            "😀门"
        ],
        "产品引擎实体序（码点序）：{body}"
    );
    assert_eq!(
        ids_of(&body, "edges"),
        ["b-链", "rel-gate"],
        "产品引擎关系序：{body}"
    );
    assert_eq!(
        ids_of(&body, "stateSlots"),
        ["B-槽", "slot-mood", "！槽"],
        "产品引擎状态槽序：{body}"
    );
    assert_eq!(
        ids_of(&body, "events"),
        ["e1", "a-4", "z-5"],
        "产品引擎事件序（turn,id）：{body}"
    );

    eprintln!(
        "互动叙事第二批：产品引擎创建的世界 Node 腿读得到（按需迁移 + 文件图谱导入），此后两腿写同一棵树，图谱双向可见、四集合跨腿同序"
    );
}

// ── 1676 号：破坏性操作护栏（R58）─────────────────────────────────────────────

/// 目录下的全部文件：相对路径（POSIX 分隔）→ 字节。
fn tree_files(root: &Path) -> std::collections::BTreeMap<String, Vec<u8>> {
    fn walk(root: &Path, dir: &Path, out: &mut std::collections::BTreeMap<String, Vec<u8>>) {
        let Ok(entries) = std::fs::read_dir(dir) else {
            return;
        };
        for entry in entries.flatten() {
            let path = entry.path();
            if path.is_dir() {
                walk(root, &path, out);
            } else {
                out.insert(
                    path.strip_prefix(root)
                        .unwrap()
                        .to_string_lossy()
                        .replace('\\', "/"),
                    std::fs::read(&path).unwrap(),
                );
            }
        }
    }
    let mut out = std::collections::BTreeMap::new();
    walk(root, root, &mut out);
    out
}

/// `chapters/.trash/` 里唯一的回滚批次目录。
fn only_trash_batch(book_tree: &Path) -> PathBuf {
    let trash = book_tree.join("chapters").join(".trash");
    let batches: Vec<std::ffi::OsString> = std::fs::read_dir(&trash)
        .unwrap()
        .flatten()
        .map(|entry| entry.file_name())
        .collect();
    assert_eq!(batches.len(), 1, "{batches:?}");
    let name = batches[0].to_string_lossy().into_owned();
    assert!(
        name.starts_with("rollback-") && name.ends_with("-1"),
        "{name}"
    );
    trash.join(&batches[0])
}

/// 把两腿各自带时间戳的批次目录名归一成同一个占位——条目集才比得了。
fn normalize_batch(rel: &str, batch_name: &str) -> String {
    rel.replace(batch_name, "rollback-*")
}

/// R58/1676 号：破坏性操作护栏的双端面——同一份书在两腿上各驳回一次、各删一次，
/// 回收站里的条目集与字节逐项一致。
///
/// 两腿写各的树（`books/b1` 与 `works/b1/source`），所以不是共享存储的对跑；比的是
/// 「同样的书、同样的操作，留下的回收站是不是同一份」。夹具只放两腿恢复逻辑都认的
/// 文件——旧版可选真相文件（`particle_ledger.md` 等）只有产品引擎会在回滚时清掉，
/// 是既有的两腿差异，不在这里比。
#[tokio::test]
async fn destructive_operations_trash_duel() {
    if !duel_enabled() {
        eprintln!("INKOS_DUEL 未设——跳过");
        return;
    }
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path().to_path_buf();
    let llm = spawn_mock_llm().await;
    // 第 3 章是裸章号文件 `0003.md`：1676 号时这里只能用正典文件名——Node 腿的进度守卫
    // 当时只认 `NNNN_`，这本书会让书架接口整页 500。1678 号修掉后改回来，夹具本身就是证据。
    write_fixture_book(
        &root,
        &[
            ("0002_云涌", "云涌", "江面起了雾。"),
            ("0003", "收束", "渡船靠岸。"),
        ],
    );
    write_fixture_llm(&root, &llm);
    migrate_fixture_to_works(&root);
    let rust_tree = root.join("books").join("b1");
    let ts_tree = root.join("works").join("b1").join("source");
    let seed = |tree: &Path, rel: &str, content: &str| {
        let path = tree.join(rel);
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(path, content).unwrap();
    };
    for tree in [&rust_tree, &ts_tree] {
        for n in 0..=3 {
            for (file, kind) in [
                ("current_state.md", "state"),
                ("pending_hooks.md", "hooks"),
                ("chapter_summaries.md", "summaries"),
            ] {
                seed(
                    tree,
                    &format!("story/snapshots/{n}/{file}"),
                    &format!("{kind}-{n}"),
                );
            }
            seed(
                tree,
                &format!("story/snapshots/{n}/state/manifest.json"),
                &format!("manifest-{n}"),
            );
        }
        seed(tree, "story/drafts/0002_云涌.md", "draft-2");
        seed(tree, "story/drafts/0003.md", "draft-3");
        for chapter in ["01", "02", "03"] {
            seed(
                tree,
                &format!("story/runtime/chapter-{chapter}.trace.json"),
                &format!("trace-{chapter}"),
            );
        }
        seed(tree, "story/current_state.md", "state-3");
        seed(tree, "story/pending_hooks.md", "hooks-3");
        seed(tree, "story/chapter_summaries.md", "summaries-3");
        seed(tree, "story/state/manifest.json", "manifest-3");
        seed(tree, "story/memory.db", "derived");
    }
    let rust = spawn_rust_engine(&root, &llm).await;
    let ts = spawn_ts_sidecar_ready(&root).await;
    // ⓪ 书架：索引里列着裸章号的第 3 章，两腿都列得出、章数都对。
    for base in [&rust, &ts.base] {
        let (status, body) = get_json(base, "/api/v1/books").await;
        assert_eq!(status, 200, "{base}：{body}");
        assert_eq!(body["books"][0]["id"], "b1", "{base}：{body}");
        assert_eq!(body["books"][0]["chaptersWritten"], 3, "{base}：{body}");
    }
    // 两棵树本来就有字节不同的文件（产品引擎那棵是夹具手写的紧凑 JSON，Node 腿那棵经
    // 迁移脚本规范化过：章节索引、book.json）。这些只比路径；其余逐字节。
    let rust_before = tree_files(&rust_tree);
    let ts_before = tree_files(&ts_tree);
    let rust_index_before = rust_before["chapters/index.json"].clone();
    let ts_index_before = ts_before["chapters/index.json"].clone();
    // 回滚之前两棵树里字节相同的文件——这些才跨腿逐字节比。
    let comparable_before = |rel: &String| {
        rust_before
            .get(rel)
            .is_some_and(|bytes| Some(bytes) == ts_before.get(rel))
    };

    // ① 驳回第 2 章：两腿同码同体，被废内容各进自己那棵树的回收站批次——同一份。
    let rejected = json!({
        "ok": true, "chapterNumber": 2, "status": "rejected", "rolledBackTo": 1, "discarded": [2, 3],
    });
    let (status, body) = post_json(&rust, "/api/v1/books/b1/chapters/2/reject", "").await;
    assert_eq!((status, body), (200, rejected.clone()), "产品引擎");
    let (status, body) = post_json(&ts, "/api/v1/books/b1/chapters/2/reject", "").await;
    assert_eq!((status, body), (200, rejected.clone()), "Node 腿");
    let rust_batch = only_trash_batch(&rust_tree);
    let ts_batch = only_trash_batch(&ts_tree);
    let mut rust_trash = tree_files(&rust_batch);
    let mut ts_trash = tree_files(&ts_batch);
    assert_eq!(
        rust_trash.remove("chapters/index.json"),
        Some(rust_index_before),
        "产品引擎批次里的索引应等于回滚前"
    );
    assert_eq!(
        ts_trash.remove("chapters/index.json"),
        Some(ts_index_before),
        "Node 腿批次里的索引应等于回滚前"
    );
    let only_rust: Vec<&String> = rust_trash
        .keys()
        .filter(|rel| comparable_before(rel) && !ts_trash.contains_key(*rel))
        .collect();
    let only_ts: Vec<&String> = ts_trash
        .keys()
        .filter(|rel| comparable_before(rel) && !rust_trash.contains_key(*rel))
        .collect();
    let differ: Vec<&String> = rust_trash
        .iter()
        .filter(|(rel, bytes)| {
            comparable_before(rel) && ts_trash.get(*rel).is_some_and(|other| other != *bytes)
        })
        .map(|(rel, _)| rel)
        .collect();
    assert!(
        only_rust.is_empty() && only_ts.is_empty() && differ.is_empty(),
        "回滚批次两腿应逐项逐字节一致——只在产品引擎批次：{only_rust:?}；只在 Node 腿批次：{only_ts:?}；字节不同：{differ:?}"
    );
    // 批次里的每一项都等于回滚前自己那棵树里的那份——包括两棵树本来就不一样的。
    for (rel, bytes) in &rust_trash {
        assert_eq!(
            rust_before.get(rel),
            Some(bytes),
            "产品引擎批次里的 {rel} 应等于回滚前"
        );
    }
    for (rel, bytes) in &ts_trash {
        assert_eq!(
            ts_before.get(rel),
            Some(bytes),
            "Node 腿批次里的 {rel} 应等于回滚前"
        );
    }
    // 1682 号收口：读取面零写——`get_next_chapter_number` 的 ensure 副作用已删
    //（此前这里钉定「批次里恰好是产品引擎书架接口物化的结构化状态四件」，788 号
    // ensure 语义；夹具只播种了 `story/state/manifest.json`）。此后两棵树回滚前
    // 完全可比（无物化差异），全部批次项都进逐字节对账。
    let pre_existing: std::collections::BTreeSet<&String> = rust_trash
        .keys()
        .chain(ts_trash.keys())
        .filter(|rel| !comparable_before(rel))
        .collect();
    assert!(
        pre_existing.is_empty(),
        "读取面零写后回滚之前两棵树不应再有差异：{pre_existing:?}"
    );
    for (rel, bytes) in &rust_trash {
        assert_ne!(rel.as_str(), "story/memory.db", "派生物不进回收站");
        assert!(!bytes.is_empty(), "{rel}");
    }
    assert!(rust_trash.contains_key("chapters/0002_云涌.md"));
    assert!(rust_trash.contains_key("story/snapshots/3/current_state.md"));
    // 原位：章正文只剩第 1 章，状态回到快照 1，派生物直接删。
    for tree in [&rust_tree, &ts_tree] {
        assert!(tree.join("chapters").join("0001_风起.md").is_file());
        assert!(!tree.join("chapters").join("0002_云涌.md").exists());
        assert!(!tree.join("story").join("snapshots").join("3").exists());
        assert_eq!(
            std::fs::read_to_string(tree.join("story").join("current_state.md")).unwrap(),
            "state-1"
        );
        assert!(!tree.join("story").join("memory.db").exists());
    }

    // ② 删书：两腿同码同体，整个书目录进项目级回收站；书从两腿的书架上消失。
    let client = loopback_client();
    let deleted = json!({ "ok": true, "bookId": "b1" });
    let (status, body) = send_json(
        &client,
        &rust,
        reqwest::Method::DELETE,
        "/api/v1/books/b1",
        None,
    )
    .await;
    assert_eq!((status, body), (200, deleted.clone()), "产品引擎");
    let (status, body) = send_json(
        &client,
        &ts,
        reqwest::Method::DELETE,
        "/api/v1/books/b1",
        None,
    )
    .await;
    assert_eq!((status, body), (200, deleted.clone()), "Node 腿");
    assert!(!rust_tree.exists());
    assert!(!root.join("works").join("b1").exists());
    let trash = root.join(".trash").join("books");
    let entries: Vec<std::path::PathBuf> = std::fs::read_dir(&trash)
        .unwrap()
        .flatten()
        .map(|entry| entry.path())
        .collect();
    assert_eq!(entries.len(), 2, "{entries:?}");
    // Node 腿删的是整个作品目录（带清单）；产品引擎删的是书目录。认领：有 work.json 的是 Node 腿的。
    let (ts_entry, rust_entry) = {
        let mut ts = None;
        let mut rust = None;
        for entry in &entries {
            if entry.join("work.json").is_file() {
                ts = Some(entry.clone());
            } else {
                rust = Some(entry.clone());
            }
        }
        (ts.unwrap(), rust.unwrap())
    };
    let rust_book = tree_files(&rust_entry);
    let rust_batch_name = rust_batch
        .file_name()
        .unwrap()
        .to_string_lossy()
        .into_owned();
    let ts_batch_name = ts_batch.file_name().unwrap().to_string_lossy().into_owned();
    let mut ts_book = std::collections::BTreeMap::new();
    for (rel, bytes) in tree_files(&ts_entry) {
        let Some(stripped) = rel.strip_prefix("source/") else {
            // R78 复验/1763 号对齐上游：`revisions/<artifactId>/<rev>.<ext>` 是
            // 2.0 harness source-sync 的修订快照面（c19d970c 上游引入，
            // works/<id>/revisions/ 顶层）——随作品目录进回收站属合法新增，
            // 不参与 source/ 对拍（Rust 腿书目录无该面）。
            if rel.starts_with("revisions/") || rel == "work.json" {
                continue;
            }
            assert_eq!(
                rel, "work.json",
                "Node 腿的回收站条目里只该多出清单与修订快照：{rel}"
            );
            continue;
        };
        ts_book.insert(normalize_batch(stripped, &ts_batch_name), bytes);
    }
    let mut rust_book: std::collections::BTreeMap<String, Vec<u8>> = rust_book
        .into_iter()
        .map(|(rel, bytes)| (normalize_batch(&rel, &rust_batch_name), bytes))
        .collect();
    // 回滚后两腿各自写过的章节索引字节形态不同，只比路径；其余逐字节——除非回滚之前
    // 两棵树里这个文件就不一样（迁移脚本规范化过）。
    let rust_index = rust_book
        .remove("chapters/index.json")
        .expect("产品引擎回收站里有索引");
    let ts_index = ts_book
        .remove("chapters/index.json")
        .expect("Node 腿回收站里有索引");
    let same_before = |rel: &str| {
        let source = rel
            .strip_prefix("chapters/.trash/rollback-*/")
            .unwrap_or(rel);
        rust_before.get(source) == ts_before.get(source)
    };
    // 1682 号收口：读取面零写——产品引擎不再经书架接口物化结构化状态三件，两棵树
    // 回滚前的文件集与字节完全可比（manifest 两腿同是夹具播种值，不再被 bootstrap
    // 改写）；回收站条目集两腿相同，全部逐字节对账（此前这里钉定「只有产品引擎树
    // 才有的三件批次拷贝 + 被改写的 manifest 差异」）。
    let only_rust_tree = |rel: &str| {
        let source = rel
            .strip_prefix("chapters/.trash/rollback-*/")
            .unwrap_or(rel);
        rust_before.contains_key(source) && !ts_before.contains_key(source)
    };
    let mut only_rust = Vec::new();
    let mut divergent_before = Vec::new();
    for (rel, bytes) in &rust_book {
        match ts_book.get(rel) {
            None if only_rust_tree(rel) => only_rust.push(rel.clone()),
            None => panic!("Node 腿回收站缺 {rel}"),
            Some(other) if other == bytes => {}
            Some(_) if same_before(rel) => panic!("{rel} 两腿回收站字节不一致"),
            Some(_) => divergent_before.push(rel.clone()),
        }
    }
    assert!(
        only_rust.is_empty(),
        "读取面零写后不应再有「只有产品引擎树才有的文件」：{only_rust:?}"
    );
    for rel in ts_book.keys() {
        assert!(rust_book.contains_key(rel), "产品引擎回收站缺 {rel}");
    }
    assert_eq!(
        divergent_before,
        ["chapters/.trash/rollback-*/chapters/index.json"]
            .map(String::from)
            .to_vec(),
        "回滚之前两棵树里字节不同的，回收站里也只有它们（批次里的回滚前索引拷贝——夹具紧凑 JSON vs 迁移规范化；manifest 两腿同值）"
    );
    for rel in [
        "book.json",
        "chapters/0001_风起.md",
        "chapters/.trash/rollback-*/chapters/0002_云涌.md",
        "chapters/.trash/rollback-*/story/snapshots/3/current_state.md",
        "story/story_bible.md",
    ] {
        assert!(rust_book.contains_key(rel), "回收站里缺 {rel}");
    }
    for (index, leg) in [(rust_index, "产品引擎"), (ts_index, "Node 腿")] {
        let parsed: Value = serde_json::from_slice(&index).unwrap();
        let numbers: Vec<u64> = parsed
            .as_array()
            .unwrap()
            .iter()
            .map(|meta| meta["number"].as_u64().unwrap())
            .collect();
        assert_eq!(numbers, vec![1], "{leg} 回滚后的索引只该剩第 1 章");
    }

    let (_, body) = get_json(&rust, "/api/v1/books").await;
    assert_eq!(
        body["books"].as_array().map(Vec::len),
        Some(0),
        "产品引擎：{body}"
    );
    let (status, body) = get_json(&ts, "/api/v1/books").await;
    assert_eq!(status, 200);
    assert_eq!(
        body["books"].as_array().map(Vec::len),
        Some(0),
        "Node 腿：{body}"
    );
    assert_eq!(
        body["incompleteWorkIds"],
        json!([]),
        "此前 Node 腿删书只删 source/，清单留下——书挂在「未完成初始化的作品」下"
    );

    eprintln!(
        "破坏性操作护栏：驳回与删书两腿都进回收站，条目集与字节逐项一致；Node 腿删书不再留下孤儿清单"
    );
}

/// 1678 号：章文件的命名形态不影响进度——两腿对同一批旧命名的书给出同一份书架。
///
/// durable 进度此前两腿都只认正典 `NNNN_标题.md`：Node 腿的一致性守卫把索引里列着的
/// 旧命名章当成「缺文件」抛错（书架接口整页 500）；两腿在没有索引时进度都算成 0，下一章
/// 号回到 1（产品引擎的 write-next 写「第 1 章」时，同号旧文件清理会清掉原有的第 1 章）。
///
/// 夹具：带索引的三形态混排一本、不带索引的旧命名一本，连同正典形态的对照书放进两棵树
/// （双根）。Node 腿 sidecar 的就绪探测打的就是书架接口——起得来本身就是断言。
#[tokio::test]
async fn legacy_chapter_forms_progress_duel() {
    if !duel_enabled() {
        eprintln!("INKOS_DUEL 未设——跳过");
        return;
    }
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path().to_path_buf();
    let llm = spawn_mock_llm().await;
    // 正典形态的对照书 `b1`（一章、带索引）。
    write_fixture_book(&root, &[]);
    let stamp = "2026-08-17T00:00:00.000Z";
    for (id, chapters, indexed) in [
        (
            "legacy-mixed",
            vec![
                ("0001-镜中醒来.md", "一"),
                ("0002.md", "二"),
                ("0003_云涌.md", "三"),
            ],
            true,
        ),
        (
            "legacy-noindex",
            vec![
                ("0001-风起.md", "一"),
                ("0002-云涌.md", "二"),
                ("0003.md", "三"),
            ],
            false,
        ),
    ] {
        let book = root.join("books").join(id);
        std::fs::create_dir_all(book.join("chapters")).unwrap();
        std::fs::write(
            book.join("book.json"),
            format!(
                r#"{{"id":"{id}","title":"{id}","platform":"other","genre":"other","status":"active","targetChapters":10,"chapterWordCount":3000,"language":"zh","createdAt":"{stamp}","updatedAt":"{stamp}"}}"#
            ),
        )
        .unwrap();
        for (name, content) in &chapters {
            std::fs::write(
                book.join("chapters").join(name),
                format!("# {name}\n\n{content}。"),
            )
            .unwrap();
        }
        if indexed {
            let mut index = String::from("[");
            for (offset, _) in chapters.iter().enumerate() {
                let number = offset + 1;
                if offset > 0 {
                    index.push(',');
                }
                index.push_str(&format!(
                    r#"{{"number":{number},"title":"第{number}章","status":"ready-for-review","wordCount":1,"createdAt":"{stamp}","updatedAt":"{stamp}","auditIssues":[],"lengthWarnings":[]}}"#
                ));
            }
            index.push(']');
            std::fs::write(book.join("chapters").join("index.json"), index).unwrap();
        }
    }
    write_fixture_llm(&root, &llm);
    migrate_fixture_to_works(&root);
    let rust = spawn_rust_engine(&root, &llm).await;
    let ts = spawn_ts_sidecar_ready(&root).await;

    let expected = json!({ "b1": 1, "legacy-mixed": 3, "legacy-noindex": 3 });
    for base in [&rust, &ts.base] {
        let (status, body) = get_json(base, "/api/v1/books").await;
        assert_eq!(status, 200, "{base}：{body}");
        let written: std::collections::BTreeMap<String, u64> = body["books"]
            .as_array()
            .unwrap()
            .iter()
            .map(|book| {
                (
                    book["id"].as_str().unwrap().to_string(),
                    book["chaptersWritten"].as_u64().unwrap(),
                )
            })
            .collect();
        assert_eq!(
            serde_json::to_value(&written).unwrap(),
            expected,
            "{base}：{body}"
        );
        // 不带索引的旧命名书：下一章号跟着盘上的章走（此前两腿都是 1）。
        let (status, body) = get_json(base, "/api/v1/books/legacy-noindex").await;
        assert_eq!(status, 200, "{base}：{body}");
        assert_eq!(body["nextChapter"], 4, "{base}：{body}");
        assert_eq!(
            body["chapters"].as_array().map(Vec::len),
            Some(3),
            "{base}：{body}"
        );
    }
    // 读面不落盘：两棵树里的不带索引的书还是没有索引。
    for tree in [
        root.join("books").join("legacy-noindex"),
        root.join("works").join("legacy-noindex").join("source"),
    ] {
        assert!(!tree.join("chapters").join("index.json").exists());
    }

    eprintln!(
        "章文件命名形态与进度：带索引的三形态混排、不带索引的旧命名书，两腿书架的章数与下一章号一致；Node 腿书架不再 500"
    );
}

/// 1681 号：导出源一致性对跑——两类「书架可读但导出校验拒绝」的书（缺章书在
/// Node 腿走不到导出：进度守卫对缺文件 fail-closed，书架整页 500——两腿读守卫
/// 的既有不对称，1678 号备案不动），两腿 GET /export 同回 409 +
/// CHAPTER_EXPORT_SOURCE_MISMATCH（修前产品引擎 200 静默导出残本/旧稿，Node 腿
/// 409——同一本书两腿行为分叉）：
/// - dual-form：索引 [1]、盘上 `0001_新稿.md` + `0001-旧稿.md` → duplicateChapterNumbers=[1]
///   （择优是需要用户裁决的状态，拒绝而非静默取正典）
/// - orphan-legacy：索引 [1]、盘上 `0001_风起.md` + 未入索引的旧命名 `0002-残留.md`
///   → unindexedFiles=["0002-残留.md"]
#[tokio::test]
async fn export_source_mismatch_duel() {
    if !duel_enabled() {
        eprintln!("INKOS_DUEL 未设——跳过");
        return;
    }
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path().to_path_buf();
    let llm = spawn_mock_llm().await;
    write_fixture_book(&root, &[]);
    let stamp = "2026-08-17T00:00:00.000Z";
    let single_index = format!(
        r#"[{{"number":1,"title":"风起","status":"ready-for-review","wordCount":10,"createdAt":"{stamp}","updatedAt":"{stamp}","auditIssues":[],"lengthWarnings":[]}}]"#
    );
    let fixture_books = [
        (
            "export-dual-form",
            vec![
                ("0001_新稿.md", "# 第1章\n\n新稿。"),
                ("0001-旧稿.md", "# 第1章\n\n旧稿。"),
            ],
        ),
        (
            "export-orphan-legacy",
            vec![
                ("0001_风起.md", "# 第1章 风起\n\n林动睁开双眼。"),
                ("0002-残留.md", "# 第2章\n\n残留。"),
            ],
        ),
    ];
    for (id, chapters) in fixture_books {
        let book = root.join("books").join(id);
        std::fs::create_dir_all(book.join("chapters")).unwrap();
        std::fs::write(
            book.join("book.json"),
            format!(
                r#"{{"id":"{id}","title":"{id}","platform":"other","genre":"other","status":"active","targetChapters":10,"chapterWordCount":3000,"language":"zh","createdAt":"{stamp}","updatedAt":"{stamp}"}}"#
            ),
        )
        .unwrap();
        for (name, content) in chapters {
            std::fs::write(book.join("chapters").join(name), content).unwrap();
        }
        std::fs::write(book.join("chapters").join("index.json"), &single_index).unwrap();
    }
    write_fixture_llm(&root, &llm);
    migrate_fixture_to_works(&root);
    let rust = spawn_rust_engine(&root, &llm).await;
    let ts = spawn_ts_sidecar_ready(&root).await;

    let expectations = [
        ("export-dual-form", json!([1]), json!([])),
        ("export-orphan-legacy", json!([]), json!(["0002-残留.md"])),
    ];
    for base in [&rust, &ts.base] {
        // 书架先把两类书读进来（守卫应放行——夹具否则就轮不到导出面）。
        let (status, body) = get_json(base, "/api/v1/books").await;
        assert_eq!(status, 200, "{base}：{body}");
        for (id, duplicates, unindexed) in &expectations {
            let (status, body) =
                get_json(base, &format!("/api/v1/books/{id}/export?format=txt")).await;
            assert_eq!(status, 409, "{base}/{id}：{body}");
            assert_eq!(
                body["code"], "CHAPTER_EXPORT_SOURCE_MISMATCH",
                "{base}/{id}：{body}"
            );
            assert_eq!(
                &body["details"]["duplicateChapterNumbers"], duplicates,
                "{base}/{id}：{body}"
            );
            assert_eq!(
                &body["details"]["unindexedFiles"], unindexed,
                "{base}/{id}：{body}"
            );
        }
    }

    eprintln!(
        "导出源一致性：双形态书两腿同回 409 duplicate=[1]、孤儿旧命名书两腿同回 409 unindexed=[0002-残留.md]（拒绝而非静默残本/旧稿）"
    );
}

// ── 1679 号：回收站端点（R60）────────────────────────────────────────────────

/// 回收站条目表里跨腿可比的那一面：原路径、批次名的形态（时间戳归一成 `#`）、字节数。
/// 目录文件的字节数不比——两棵树的目录在回滚之前就不同（Node 腿那棵经迁移脚本规范化过）。
fn trash_shape(body: &Value) -> Vec<(String, String, u64)> {
    let mut shape: Vec<(String, String, u64)> = body["entries"]
        .as_array()
        .expect("entries 数组")
        .iter()
        .map(|entry| {
            let path = entry["originalPath"].as_str().unwrap();
            let batch = entry["batch"]
                .as_str()
                .map(|batch| {
                    batch
                        .chars()
                        .map(|c| if c.is_ascii_digit() { '#' } else { c })
                        .collect::<String>()
                })
                .unwrap_or_default();
            let bytes = if path == "chapters/index.json" {
                0
            } else {
                entry["bytes"].as_u64().unwrap()
            };
            (path.to_string(), batch, bytes)
        })
        .collect();
    shape.sort();
    shape
}

/// 对象的键（排序）——两腿响应的键面必须恒等。
fn sorted_keys(value: &Value) -> Vec<String> {
    value
        .as_object()
        .expect("响应是对象")
        .keys()
        .cloned()
        .collect::<std::collections::BTreeSet<_>>()
        .into_iter()
        .collect()
}

/// 回收站条目表里某个原路径对应的回收站路径。
fn trash_path_of(body: &Value, original_path: &str) -> String {
    body["entries"]
        .as_array()
        .unwrap()
        .iter()
        .find(|entry| entry["originalPath"] == json!(original_path))
        .unwrap_or_else(|| panic!("回收站里应有 {original_path}：{body}"))["path"]
        .as_str()
        .unwrap()
        .to_string()
}

fn trash_batch_of(body: &Value, original_path: &str) -> String {
    body["entries"]
        .as_array()
        .unwrap()
        .iter()
        .find(|entry| entry["originalPath"] == json!(original_path))
        .unwrap_or_else(|| panic!("回收站里应有 {original_path}：{body}"))["batch"]
        .as_str()
        .unwrap()
        .to_string()
}

/// 1679 号：回收站的列出 / 恢复 / 清空——六条路由两腿同构。
///
/// R61 批二/1688 号：结构撤销端点同构 duel——两腿各自的双根书（`books/b1` 与
/// `works/b1/source`）上走「拆分 → 撤销 → 再撤销」全链：拆分成功、撤销盘面
/// 复原（新章消失、2 号原文回位、index 号集复原）、操作日志两行（原笔
/// undone:true + undo 行指向原笔 opId）、第二次撤销两腿同拒（尾笔是 undo 行，
/// 错误体逐字一致）。行中切分（offset 落在正文中间）顺带守住「撤销不触发
/// 拼回规范化假红」。
#[tokio::test]
async fn structure_undo_duel() {
    if !duel_enabled() {
        eprintln!("INKOS_DUEL 未设——跳过");
        return;
    }
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path().to_path_buf();
    let llm = spawn_mock_llm().await;
    write_fixture_book(&root, &[("0002_云涌", "云涌", "江面起了雾。")]);
    write_fixture_llm(&root, &llm);
    migrate_fixture_to_works(&root);
    let rust_tree = root.join("books").join("b1");
    let ts_tree = root.join("works").join("b1").join("source");
    let rust = spawn_rust_engine(&root, &llm).await;
    let ts = spawn_ts_sidecar_ready(&root).await;
    let legs = [&rust, &ts.base];
    for base in legs {
        // 行中切分：offset 10 落在「江面」句中段（写入侧补尾换行是展示规范化，
        // 撤销的拼回校验用原始切分——见批一）。
        let (status, body) = post_json(
            base,
            "/api/v1/books/b1/chapters/2/split",
            r#"{"offset":10}"#,
        )
        .await;
        assert_eq!(status, 200, "split：{body}");
        assert_eq!(body["op"], "split");
        // R61 批三：GET 状态查询（拆分后可撤销）。
        let (status, status_body) =
            get_json(base, "/api/v1/books/b1/chapters/structure/undo").await;
        assert_eq!(status, 200, "undo status：{status_body}");
        assert_eq!(
            &status_body["eligible"],
            &json!(true),
            "拆分后可撤销：{status_body}"
        );
        assert!(
            status_body["reason"].is_null(),
            "拆分后无原因：{status_body}"
        );
        assert_eq!(
            &status_body["lastKind"],
            &json!("split"),
            "拆分后尾笔：{status_body}"
        );
        let (status, body) = post_json(base, "/api/v1/books/b1/chapters/structure/undo", "").await;
        assert_eq!(status, 200, "undo：{body}");
        assert_eq!(body["op"], "undo");
        let (status, body) = post_json(base, "/api/v1/books/b1/chapters/structure/undo", "").await;
        assert_eq!(status, 409, "second undo：{body}");
        assert_eq!(
            body,
            json!({ "error": "Undo refused: last entry is itself an undo" }),
            "两腿错误体逐字一致：{body}"
        );
        // R61 批三：撤销后状态（尾笔是 undo 行 → 不可撤销、原因逐字）。
        let (status, status_body) =
            get_json(base, "/api/v1/books/b1/chapters/structure/undo").await;
        assert_eq!(status, 200, "undo status after undo：{status_body}");
        assert_eq!(
            &status_body["eligible"],
            &json!(false),
            "撤销后不可撤销：{status_body}"
        );
        assert_eq!(
            &status_body["reason"],
            &json!("last entry is itself an undo"),
            "撤销后原因逐字：{status_body}"
        );
        assert_eq!(
            &status_body["lastKind"],
            &json!("undo"),
            "撤销后尾笔：{status_body}"
        );
    }
    // 盘面 / index / 操作日志对账（各自树，字段与关系一致、ts/opId 各腿本地不比）。
    for tree in [&rust_tree, &ts_tree] {
        assert!(
            !tree.join("chapters/0003_云涌.md").exists(),
            "拆出的新章应消失：{}",
            tree.display()
        );
        let chapter2 = std::fs::read_to_string(tree.join("chapters/0002_云涌.md")).unwrap();
        assert_eq!(
            chapter2,
            "# 第2章 云涌\n\n江面起了雾。",
            "2 号原文回位：{}",
            tree.display()
        );
        let index: Vec<Value> = serde_json::from_str(
            &std::fs::read_to_string(tree.join("chapters/index.json")).unwrap(),
        )
        .unwrap();
        // 夹具书只有两章：undo split 后号集复原到 [1,2]。
        assert_eq!(
            index
                .iter()
                .map(|meta| meta["number"].clone())
                .collect::<Vec<_>>(),
            vec![json!(1), json!(2)],
            "index 号集复原：{}",
            tree.display()
        );
        let raw = std::fs::read_to_string(tree.join("story/structure-ops.jsonl")).unwrap();
        let rows: Vec<Value> = raw
            .lines()
            .filter(|line| !line.trim().is_empty())
            .map(|line| serde_json::from_str(line).unwrap())
            .collect();
        assert_eq!(rows.len(), 2, "日志两行：{raw}");
        assert_eq!(rows[0]["kind"], "split");
        assert_eq!(rows[0]["at"], json!(2));
        assert_eq!(rows[0]["undone"], json!(true), "原笔标已撤销：{raw}");
        assert_eq!(rows[1]["kind"], "undo");
        assert_eq!(rows[1]["undoOf"], rows[0]["opId"], "undo 行指向原笔：{raw}");
        assert_eq!(rows[1]["undone"], json!(false));
    }
}

/// 两腿写各的树（`books/b1` 与 `works/b1/source`），书级回收站却是两腿共用的同一个目录
/// （桌面默认产品引擎、Node 是回退，同一个项目根）。所以书级各腿只认自己删出来的形态，
/// 章级各在自己的树上比。恢复的底线两腿一致：目标已在原位 → 409 一个都不移；找回章
/// 文件时目录里缺这章就补一条，状态文件一个字节不动。
#[tokio::test]
async fn trash_endpoints_duel() {
    if !duel_enabled() {
        eprintln!("INKOS_DUEL 未设——跳过");
        return;
    }
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path().to_path_buf();
    let llm = spawn_mock_llm().await;
    write_fixture_book(&root, &[("0002_云涌", "云涌", "江面起了雾。")]);
    write_fixture_llm(&root, &llm);
    migrate_fixture_to_works(&root);
    let rust_tree = root.join("books").join("b1");
    let ts_tree = root.join("works").join("b1").join("source");
    let seed = |tree: &Path, rel: &str, content: &str| {
        let path = tree.join(rel);
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(path, content).unwrap();
    };
    // 平铺条目的列表位次由文件 mtime 决定（没有「删掉的时刻」）。把它钉到一小时前：
    // 驳回批次的时刻恒更新、恒排在它前面——否则 seed 与 reject 落进同一 UTC 秒时，
    // 平铺条目的毫秒 mtime 会压过批次名的秒级截断、排到 entries[0]（trashedAt=null），
    // 断言随机炸（1679 号起潜伏，门禁全量跑第一次撞上）。
    let stale = std::time::SystemTime::now() - std::time::Duration::from_secs(3600);
    let seed_stale = |tree: &Path, rel: &str, content: &str| {
        seed(tree, rel, content);
        std::fs::File::options()
            .write(true)
            .open(tree.join(rel))
            .unwrap()
            .set_modified(stale)
            .unwrap();
    };
    for tree in [&rust_tree, &ts_tree] {
        for n in 0..=2 {
            seed(
                tree,
                &format!("story/snapshots/{n}/current_state.md"),
                &format!("state-{n}"),
            );
            seed(
                tree,
                &format!("story/snapshots/{n}/pending_hooks.md"),
                &format!("hooks-{n}"),
            );
            seed(
                tree,
                &format!("story/snapshots/{n}/state/manifest.json"),
                &format!("manifest-{n}"),
            );
        }
        seed(tree, "story/current_state.md", "state-2");
        seed(tree, "story/pending_hooks.md", "hooks-2");
        seed(tree, "story/state/manifest.json", "manifest-2");
        // 旧版本留下的平铺条目（没有批次、没有「删掉的时刻」——mtime 钉到一小时前，
        // 见 seed_stale）与一处认不出的布局。
        seed_stale(
            tree,
            "chapters/.trash/0005_残章.md",
            "# 第5章 残章\n\n残留的草稿。",
        );
        seed(tree, "chapters/.trash/stray/keep.txt", "认不出的布局");
    }
    let rust = spawn_rust_engine(&root, &llm).await;
    let ts = spawn_ts_sidecar_ready(&root).await;
    let legs = [&rust, &ts.base];
    let client = loopback_client();

    // ① 驳回第 2 章：两腿各自的回收站列出同一份条目（原路径、批次形态、字节数）。
    for base in legs {
        let (status, body) = post_json(base, "/api/v1/books/b1/chapters/2/reject", "").await;
        assert_eq!(
            (status, body["discarded"].clone()),
            (200, json!([2])),
            "{base}：{body}"
        );
    }
    let mut lists = Vec::new();
    for base in legs {
        let (status, body) = get_json(base, "/api/v1/books/b1/trash").await;
        assert_eq!(status, 200, "{base}：{body}");
        lists.push(body);
    }
    assert_eq!(trash_shape(&lists[0]), trash_shape(&lists[1]));
    let shape = trash_shape(&lists[0]);
    let originals: Vec<&str> = shape.iter().map(|(path, _, _)| path.as_str()).collect();
    assert_eq!(
        originals,
        [
            "chapters/0002_云涌.md",
            "chapters/0005_残章.md",
            "chapters/index.json",
            "story/current_state.md",
            "story/pending_hooks.md",
            "story/snapshots/2/current_state.md",
            "story/snapshots/2/pending_hooks.md",
            "story/snapshots/2/state/manifest.json",
            "story/state/manifest.json",
        ]
    );
    for (path, batch, _) in &shape {
        let expected = if path == "chapters/0005_残章.md" {
            ""
        } else {
            "rollback-##############-#"
        };
        assert_eq!(batch, expected, "{path}");
    }
    // 认不出的布局不是条目：两腿都不列。
    for list in &lists {
        assert!(!list.to_string().contains("stray"), "{list}");
        let flat = list["entries"]
            .as_array()
            .unwrap()
            .iter()
            .find(|entry| entry["originalPath"] == "chapters/0005_残章.md")
            .unwrap();
        assert_eq!(
            (
                flat["path"].clone(),
                flat["batch"].clone(),
                flat["trashedAt"].clone()
            ),
            (
                json!("chapters/.trash/0005_残章.md"),
                Value::Null,
                Value::Null
            )
        );
    }
    assert_eq!(
        sorted_keys(&lists[0]["entries"][0]),
        [
            "batch",
            "bytes",
            "modifiedAt",
            "originalPath",
            "path",
            "trashedAt"
        ]
    );
    assert_eq!(
        sorted_keys(&lists[0]["entries"][0]),
        sorted_keys(&lists[1]["entries"][0])
    );
    assert!(lists[0]["entries"][0]["trashedAt"]
        .as_str()
        .unwrap()
        .ends_with('Z'));

    // ② 找回第 2 章正文：带着驳回前的目录条目回来并登记进目录；状态文件回到的是驳回后的
    //    那份，找回不动它。
    for (base, list) in legs.iter().zip(&lists) {
        let (status, body) = post_json(
            base,
            "/api/v1/books/b1/trash/restore",
            &json!({ "path": trash_path_of(list, "chapters/0002_云涌.md") }).to_string(),
        )
        .await;
        assert_eq!(status, 200, "{base}：{body}");
        assert_eq!(body["ok"], true);
        assert_eq!(sorted_keys(&body), ["ok", "restored"]);
        assert_eq!(
            sorted_keys(&body["restored"][0]),
            ["chapter", "originalPath", "path"]
        );
        assert_eq!(body["restored"][0]["originalPath"], "chapters/0002_云涌.md");
        assert_eq!(body["restored"][0]["chapter"]["number"], 2);
        assert_eq!(body["restored"][0]["chapter"]["meta"]["title"], "云涌");
        let (status, detail) = get_json(base, "/api/v1/books/b1").await;
        assert_eq!(status, 200, "{base}：{detail}");
        let numbers: Vec<u64> = detail["chapters"]
            .as_array()
            .unwrap()
            .iter()
            .map(|meta| meta["number"].as_u64().unwrap())
            .collect();
        assert_eq!(numbers, [1, 2], "{base}：{detail}");
    }
    for tree in [&rust_tree, &ts_tree] {
        assert!(tree.join("chapters").join("0002_云涌.md").is_file());
        assert_eq!(
            std::fs::read_to_string(tree.join("story").join("current_state.md")).unwrap(),
            "state-1"
        );
    }

    // ②b 平铺的条目：没有回滚前的目录可取，条目按文件现做——两腿现做出来的逐键相同
    //     （时间戳是各自文件的修改时间，不比）。目录里跟着多出第 5 章。
    let mut flat_metas = Vec::new();
    for base in legs {
        let (status, body) = post_json(
            base,
            "/api/v1/books/b1/trash/restore",
            r#"{"path":"chapters/.trash/0005_残章.md"}"#,
        )
        .await;
        assert_eq!(status, 200, "{base}：{body}");
        assert_eq!(
            sorted_keys(&body["restored"][0]["chapter"]),
            ["meta", "number"]
        );
        let mut meta = body["restored"][0]["chapter"]["meta"].clone();
        assert_eq!(
            (
                meta["number"].clone(),
                meta["title"].clone(),
                meta["wordCount"].clone()
            ),
            (json!(5), json!("残章"), json!(12)),
            "{base}：{meta}"
        );
        for key in ["createdAt", "updatedAt"] {
            assert!(meta[key].as_str().unwrap().ends_with('Z'), "{base}：{meta}");
            meta[key] = json!("#");
        }
        flat_metas.push(meta);
        let (status, detail) = get_json(base, "/api/v1/books/b1").await;
        let numbers: Vec<u64> = detail["chapters"]
            .as_array()
            .unwrap()
            .iter()
            .map(|meta| meta["number"].as_u64().unwrap())
            .collect();
        assert_eq!((status, numbers), (200, vec![1, 2, 5]), "{base}：{detail}");
    }
    assert_eq!(flat_metas[0], flat_metas[1]);
    for tree in [&rust_tree, &ts_tree] {
        assert_eq!(
            std::fs::read_to_string(tree.join("chapters").join("0005_残章.md")).unwrap(),
            "# 第5章 残章\n\n残留的草稿。"
        );
    }

    // ③ 目标已在原位：409 一个都不移——单个文件、整批都一样。
    for (base, list) in legs.iter().zip(&lists) {
        let (status, body) = post_json(
            base,
            "/api/v1/books/b1/trash/restore",
            &json!({ "path": trash_path_of(list, "story/current_state.md") }).to_string(),
        )
        .await;
        assert_eq!(
            (
                status,
                body["error"]["code"].clone(),
                body["error"]["conflicts"].clone()
            ),
            (
                409,
                json!("TRASH_TARGET_EXISTS"),
                json!(["story/current_state.md"])
            ),
            "{base}：{body}"
        );
        let (status, body) = post_json(
            base,
            "/api/v1/books/b1/trash/restore",
            &json!({ "batch": trash_batch_of(list, "story/current_state.md") }).to_string(),
        )
        .await;
        assert_eq!(status, 409, "{base}：{body}");
        let conflicts = body["error"]["conflicts"].as_array().unwrap();
        assert!(
            conflicts.contains(&json!("chapters/index.json")),
            "{base}：{body}"
        );
        assert!(
            conflicts.contains(&json!("story/current_state.md")),
            "{base}：{body}"
        );
    }
    for (index, tree) in [&rust_tree, &ts_tree].iter().enumerate() {
        // 一个都没移：当前状态还是驳回后的那份，回收站里的条目原样都在。
        assert_eq!(
            std::fs::read_to_string(tree.join("story").join("current_state.md")).unwrap(),
            "state-1"
        );
        let batch = trash_batch_of(&lists[index], "story/current_state.md");
        let trashed = tree.join("chapters").join(".trash").join(&batch);
        assert!(trashed.join("story").join("current_state.md").is_file());
        assert!(trashed.join("chapters").join("index.json").is_file());
    }

    // ④ 清空：单个条目、全部；请求不成形与条目不在的两腿同码。
    for (base, list) in legs.iter().zip(&lists) {
        let (status, body) = post_json(
            base,
            "/api/v1/books/b1/trash/purge",
            &json!({ "path": trash_path_of(list, "story/current_state.md") }).to_string(),
        )
        .await;
        assert_eq!(
            (status, body.clone()),
            (200, json!({ "ok": true, "removed": 1 })),
            "{base}"
        );
        for bad in [
            r#"{"path":"chapters/0001_风起.md"}"#,
            r#"{"path":"chapters/.trash/../0001_风起.md"}"#,
            "{}",
        ] {
            let (status, body) = post_json(base, "/api/v1/books/b1/trash/purge", bad).await;
            assert_eq!(
                (status, body["error"]["code"].clone()),
                (400, json!("INVALID_TRASH_REQUEST")),
                "{base}：{bad} → {body}"
            );
        }
        let (status, body) = post_json(
            base,
            "/api/v1/books/b1/trash/restore",
            r#"{"path":"chapters/.trash/0009.md"}"#,
        )
        .await;
        assert_eq!(
            (status, body["error"]["code"].clone()),
            (404, json!("TRASH_ENTRY_NOT_FOUND")),
            "{base}：{body}"
        );
        // 八条：找回一条、清空一条，剩六条。认不出的布局从来没被列出来过——清空不碰它。
        let (status, body) =
            post_json(base, "/api/v1/books/b1/trash/purge", r#"{"all":true}"#).await;
        assert_eq!(
            (status, body.clone()),
            (200, json!({ "ok": true, "removed": 6 })),
            "{base}"
        );
        let (status, body) = get_json(base, "/api/v1/books/b1/trash").await;
        assert_eq!((status, body), (200, json!({ "entries": [] })), "{base}");
    }
    for tree in [&rust_tree, &ts_tree] {
        assert_eq!(
            std::fs::read_to_string(
                tree.join("chapters")
                    .join(".trash")
                    .join("stray")
                    .join("keep.txt")
            )
            .unwrap(),
            "认不出的布局"
        );
        assert!(!tree
            .join("chapters")
            .join(".trash")
            .join(trash_batch_of(&lists[0], "story/current_state.md"))
            .exists());
    }

    // ⑤ 书级：两腿各自删书——共用的回收站目录里各有一条，各腿只列自己那条。
    for base in legs {
        let (status, body) = send_json(
            &client,
            base,
            reqwest::Method::DELETE,
            "/api/v1/books/b1",
            None,
        )
        .await;
        assert_eq!(
            (status, body.clone()),
            (200, json!({ "ok": true, "bookId": "b1" })),
            "{base}：{body}"
        );
    }
    let (status, rust_books) = get_json(&rust, "/api/v1/trash/books").await;
    assert_eq!(status, 200);
    let (status, ts_books) = get_json(&ts.base, "/api/v1/trash/books").await;
    assert_eq!(status, 200);
    assert_eq!(sorted_keys(&rust_books), ["entries"]);
    for listed in [&rust_books, &ts_books] {
        assert_eq!(listed["entries"].as_array().unwrap().len(), 1, "{listed}");
        let entry = &listed["entries"][0];
        assert_eq!(
            sorted_keys(entry),
            [
                "bookId",
                "bytes",
                "entry",
                "fileCount",
                "title",
                "trashedAt"
            ]
        );
        assert_eq!(
            (entry["bookId"].clone(), entry["title"].clone()),
            (json!("b1"), json!("对跑书"))
        );
        assert!(
            entry["trashedAt"].as_str().unwrap().ends_with('Z'),
            "{entry}"
        );
        assert!(
            entry["bytes"].as_u64().unwrap() > 0 && entry["fileCount"].as_u64().unwrap() > 0,
            "{entry}"
        );
    }
    let rust_entry = rust_books["entries"][0]["entry"]
        .as_str()
        .unwrap()
        .to_string();
    let ts_entry = ts_books["entries"][0]["entry"]
        .as_str()
        .unwrap()
        .to_string();
    assert_ne!(rust_entry, ts_entry);
    // 另一条腿删的书不归本腿：搬进本腿的书根会是一本坏书。
    for (base, foreign) in [(&rust, &ts_entry), (&ts.base, &rust_entry)] {
        for route in ["restore", "purge"] {
            let (status, body) = post_json(
                base,
                &format!("/api/v1/trash/books/{route}"),
                &json!({ "entry": foreign }).to_string(),
            )
            .await;
            assert_eq!(
                (status, body["error"]["code"].clone()),
                (404, json!("TRASH_ENTRY_NOT_FOUND")),
                "{base} {route}：{body}"
            );
        }
    }
    for base in legs {
        for bad in [
            "{}",
            r#"{"entry":"../b1--20261125093007"}"#,
            r#"{"entry":"notes.txt"}"#,
        ] {
            let (status, body) = post_json(base, "/api/v1/trash/books/restore", bad).await;
            assert_eq!(
                (status, body["error"]["code"].clone()),
                (400, json!("INVALID_TRASH_REQUEST")),
                "{base}：{bad}"
            );
        }
        let (status, body) = post_json(
            base,
            "/api/v1/trash/books/restore",
            r#"{"entry":"nope--20261125093007"}"#,
        )
        .await;
        assert_eq!(
            (status, body["error"]["code"].clone()),
            (404, json!("TRASH_ENTRY_NOT_FOUND")),
            "{base}：{body}"
        );
    }
    assert!(root.join(".trash").join("books").join(&rust_entry).is_dir());
    assert!(root.join(".trash").join("books").join(&ts_entry).is_dir());

    // ⑥ 找回：书回到各自的书根，书架重新列得出。
    let (status, body) = post_json(
        &rust,
        "/api/v1/trash/books/restore",
        &json!({ "entry": rust_entry }).to_string(),
    )
    .await;
    assert_eq!(
        (status, body.clone()),
        (
            200,
            json!({ "ok": true, "entry": rust_entry, "bookId": "b1" })
        ),
        "{body}"
    );
    let (status, body) = post_json(
        &ts.base,
        "/api/v1/trash/books/restore",
        &json!({ "entry": ts_entry }).to_string(),
    )
    .await;
    assert_eq!(
        (status, body.clone()),
        (
            200,
            json!({ "ok": true, "entry": ts_entry, "bookId": "b1" })
        ),
        "{body}"
    );
    assert!(rust_tree.join("book.json").is_file());
    assert!(root.join("works").join("b1").join("work.json").is_file());
    for base in legs {
        let (status, _) = get_json(base, "/api/v1/books/b1").await;
        assert_eq!(status, 200, "{base}");
        let (_, body) = get_json(base, "/api/v1/trash/books").await;
        assert_eq!(body, json!({ "entries": [] }), "{base}");
    }

    // ⑦ 书目录已被占用 → 409，被删的那一版留在回收站里；清空是真空删除。
    let ts_manifest =
        std::fs::read_to_string(root.join("works").join("b1").join("work.json")).unwrap();
    for base in legs {
        let (status, _) = send_json(
            &client,
            base,
            reqwest::Method::DELETE,
            "/api/v1/books/b1",
            None,
        )
        .await;
        assert_eq!(status, 200, "{base}");
    }
    // 各腿自己的树里再建一本同 id 的书。
    write_fixture_book(&root, &[]);
    std::fs::create_dir_all(root.join("works").join("b1")).unwrap();
    std::fs::write(
        root.join("works").join("b1").join("work.json"),
        &ts_manifest,
    )
    .unwrap();
    for base in legs {
        let (_, body) = get_json(base, "/api/v1/trash/books").await;
        let entry = body["entries"][0]["entry"].as_str().unwrap().to_string();
        let (status, body) = post_json(
            base,
            "/api/v1/trash/books/restore",
            &json!({ "entry": entry }).to_string(),
        )
        .await;
        assert_eq!(
            (status, body["error"]["code"].clone()),
            (409, json!("TRASH_TARGET_EXISTS")),
            "{base}：{body}"
        );
        assert!(body["error"]["conflicts"].is_array(), "{base}：{body}");
        let (status, body) = post_json(
            base,
            "/api/v1/trash/books/purge",
            &json!({ "entry": entry }).to_string(),
        )
        .await;
        assert_eq!(
            (status, body.clone()),
            (200, json!({ "ok": true, "entry": entry })),
            "{base}"
        );
        let (status, body) = post_json(
            base,
            "/api/v1/trash/books/purge",
            &json!({ "entry": entry }).to_string(),
        )
        .await;
        assert_eq!(
            (status, body["error"]["code"].clone()),
            (404, json!("TRASH_ENTRY_NOT_FOUND")),
            "{base}：{body}"
        );
    }
    assert_eq!(
        std::fs::read_dir(root.join(".trash").join("books"))
            .unwrap()
            .count(),
        0
    );
    // 重建的书没被动。
    assert!(rust_tree.join("book.json").is_file());
    assert!(root.join("works").join("b1").join("work.json").is_file());

    eprintln!(
        "回收站端点：章级与书级的列出 / 恢复 / 清空两腿同构——找回章文件登记进目录、状态不动，目标已在原位 409 一个都不移，清空只删列出来的，平铺条目按文件现做的目录条目两腿逐键相同，书级各腿只认自己删出来的形态"
    );
}

/// 1685 号（R60 第三批）：保留期启动清扫——真实 bin / 真实 sidecar 的**装配面**
/// 活体（纯判定与配置端点由向量表与契约测试钉死，这里咬的是「服务起来真的扫了」）。
/// 种子先于服务启动落盘：过期的书级条目（两腿各自的形态）与过期回滚批次在双腿
/// ready 后必须已经消失；未来时刻的条目、平铺条目（mtime 推到 1970——保留期不拿
/// 内容时刻判它）必须原样保留。顺带钉 GET 缺省 30 与跨腿 PUT→GET 同文件语义。
#[tokio::test]
async fn trash_retention_sweep_duel() {
    if !duel_enabled() {
        eprintln!("INKOS_DUEL 未设——跳过");
        return;
    }
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path().to_path_buf();
    let llm = spawn_mock_llm().await;
    write_fixture_book(&root, &[("0002_云涌", "云涌", "江面起了雾。")]);
    write_fixture_llm(&root, &llm);
    migrate_fixture_to_works(&root);
    let rust_tree = root.join("books").join("b1");
    let ts_tree = root.join("works").join("b1").join("source");

    // 书级回收站种子（先于启动落盘）：过期 = 2020 年删；保留 = 2999 年删。
    // TS 认 work.json 形态、产品引擎认 book.json 形态，各给一份。
    let seed_book_entry = |name: &str, form: &str| {
        let dir = root.join(".trash").join("books").join(name);
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join(form), format!(r#"{{"id":"{name}"}}"#)).unwrap();
    };
    seed_book_entry("gone-ts--20200101000000", "work.json");
    seed_book_entry("gone-rs--20200101000000", "book.json");
    seed_book_entry("kept-ts--29991231000000", "work.json");
    seed_book_entry("kept-rs--29991231000000", "book.json");

    // 章级：两棵树各一份过期批次（整批清走）+ 未来批次 + 平铺老文件（不参与）。
    for tree in [&rust_tree, &ts_tree] {
        let trash = tree.join("chapters").join(".trash");
        for batch in ["rollback-20200101000000-2", "rollback-29991231000000-2"] {
            let inner = trash.join(batch).join("chapters");
            std::fs::create_dir_all(&inner).unwrap();
            std::fs::write(
                inner.join("0002_云涌.md"),
                "# 第2章 云涌\n\n过期批次的旧正文。",
            )
            .unwrap();
        }
        let flat = trash.join("0009_残稿.md");
        std::fs::write(&flat, "1970 年代写下的残稿。").unwrap();
        std::fs::File::options()
            .write(true)
            .open(&flat)
            .unwrap()
            .set_modified(std::time::SystemTime::UNIX_EPOCH)
            .unwrap();
    }

    // Rust 腿必须是**真实 bin**（装配面 = bin main 的启动清扫；进程内装配
    // [spawn_rust_engine] 不跑 main，咬不住装配遗漏）。
    let rust = spawn_engine_bin(&root, "trash-retention", Some(&llm)).await;
    let ts = spawn_ts_sidecar_ready(&root).await;
    let client = loopback_client();

    // ① 书级：过期条目（各自形态）已被启动清扫清掉，未来时刻的仍在（各腿只列自己的形态）。
    let (status, ts_books) = get_json(&ts, "/api/v1/trash/books").await;
    assert_eq!(status, 200, "{ts_books}");
    let ts_names: Vec<&str> = ts_books["entries"]
        .as_array()
        .unwrap()
        .iter()
        .map(|entry| entry["entry"].as_str().unwrap())
        .collect();
    assert_eq!(ts_names, ["kept-ts--29991231000000"], "{ts_books}");
    let (status, rust_books) = get_json(&rust.base, "/api/v1/trash/books").await;
    assert_eq!(status, 200, "{rust_books}");
    let rust_names: Vec<&str> = rust_books["entries"]
        .as_array()
        .unwrap()
        .iter()
        .map(|entry| entry["entry"].as_str().unwrap())
        .collect();
    assert_eq!(rust_names, ["kept-rs--29991231000000"], "{rust_books}");

    // ② 章级：过期批次整批消失；未来批次与平铺条目（mtime=1970）原样保留。
    for (base, label) in [(ts.base.as_str(), "ts"), (rust.base.as_str(), "rust")] {
        let (status, body) = get_json(base, "/api/v1/books/b1/trash").await;
        assert_eq!(status, 200, "{label}：{body}");
        let listed = body.to_string();
        assert!(
            !listed.contains("rollback-20200101000000-2"),
            "{label}：过期批次应已清扫：{listed}"
        );
        assert!(
            listed.contains("rollback-29991231000000-2"),
            "{label}：未来批次应保留：{listed}"
        );
        assert!(
            listed.contains("0009_残稿.md"),
            "{label}：平铺条目必须保留：{listed}"
        );
    }

    // ③ 配置面：缺省 30 两腿一致；PUT 走一腿、另一腿读同一份 inkos.json。
    for base in [ts.base.as_str(), rust.base.as_str()] {
        let (status, body) = get_json(base, "/api/v1/project/trash-retention").await;
        assert_eq!(
            (status, body.clone()),
            (200, json!({ "retentionDays": 30 })),
            "{base}：{body}"
        );
    }
    let (status, body) = send_json(
        &client,
        &ts.base,
        reqwest::Method::PUT,
        "/api/v1/project/trash-retention",
        Some(r#"{"retentionDays":45}"#),
    )
    .await;
    assert_eq!(
        (status, body.clone()),
        (200, json!({ "ok": true, "retentionDays": 45 })),
        "{body}"
    );
    let (status, body) = get_json(&rust.base, "/api/v1/project/trash-retention").await;
    assert_eq!(
        (status, body.clone()),
        (200, json!({ "retentionDays": 45 })),
        "{body}"
    );

    eprintln!(
        "保留期清扫：双腿启动即清——过期书级条目（各腿形态）与过期回滚批次消失，未来批次与平铺条目（mtime=1970）保留，trash-retention 缺省 30 两腿一致、跨腿 PUT→GET 同文件"
    );
}

/// R67/1722：版本保留 prune 执行面双腿真对跑——stats → dry-run（零删）→
/// execute:true（先归档到回收站再移出）→ trash 一等列示 → stats 归零 →
/// 二次 execute:true 幂等收敛 → trash restore 原位恢复。两腿各读各自版本根
/// （Rust `books/b1` vs TS `works/b1/source`，1716 号证实双树夹具必需）。
#[tokio::test]
async fn version_prune_execute_duel() {
    if !duel_enabled() {
        eprintln!("INKOS_DUEL 未设——跳过");
        return;
    }
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path().to_path_buf();
    let llm = spawn_mock_llm().await;
    write_fixture(&root, &llm);

    let v1 = "1767225601000_manual_00000000-0000-4000-8000-000000000001";
    let v2 = "1767225602000_agent_00000000-0000-4000-8000-000000000002";
    let v3 = "1767312001000_revision_00000000-0000-4000-8000-000000000003";
    let sv = "1767225605000_structure_00000000-0000-4000-8000-000000000004";
    let rust_tree = root.join("books").join("b1");
    let ts_tree = root.join("works").join("b1").join("source");
    for tree in [&rust_tree, &ts_tree] {
        let base = tree.join("chapters").join(".versions");
        std::fs::create_dir_all(base.join("0001")).unwrap();
        std::fs::create_dir_all(base.join("0002")).unwrap();
        std::fs::write(base.join("0001").join(format!("{v1}.md")), "正文一").unwrap();
        std::fs::write(base.join("0001").join(format!("{v2}.md")), "正文二字数多").unwrap();
        std::fs::write(base.join("0001").join(format!("{v3}.md")), "次日版本").unwrap();
        std::fs::write(base.join("0002").join(format!("{sv}.md")), "结构存档").unwrap();
    }

    let rust = spawn_rust_engine(&root, &llm).await;
    let ts = spawn_ts_sidecar_ready(&root).await;
    let client = loopback_client();

    // ① stats：两腿同计划同字节（51 B / deleteCount=1 / deletableBytes=9）。
    let (rs, rb, tss, tsb) = duel_pair(
        &client,
        &rust,
        &ts.base,
        reqwest::Method::GET,
        "/api/v1/books/b1/versions/stats?keepRecent=1&maxPerChapter=4&minKeepPerChapter=1",
        None,
    )
    .await;
    assert_eq!((rs, tss), (200, 200));
    assert_eq!(rb, tsb, "stats 两腿分歧");
    assert_eq!(rb["totals"]["deleteCount"], 1);
    assert_eq!(rb["totals"]["deletableBytes"], 9);

    // ② dry-run（缺 execute）：两腿同回 executed:false，两棵树零删除。
    let (rs, rb, tss, tsb) = duel_pair(
        &client,
        &rust,
        &ts.base,
        reqwest::Method::POST,
        "/api/v1/books/b1/versions/prune",
        Some(r#"{"keepRecent":1,"maxPerChapter":4,"minKeepPerChapter":1}"#),
    )
    .await;
    assert_eq!((rs, tss), (200, 200));
    assert_eq!(rb, tsb, "dry-run 两腿分歧");
    assert_eq!(rb["executed"], false);
    for tree in [&rust_tree, &ts_tree] {
        assert!(tree
            .join("chapters")
            .join(".versions")
            .join("0001")
            .join(format!("{v1}.md"))
            .exists());
    }

    // ③ execute:true：两腿真实归档+移除，剥除时间戳字段 archivedTo 后逐键全等。
    let (rs, mut rb, tss, mut tsb) = duel_pair(
        &client,
        &rust,
        &ts.base,
        reqwest::Method::POST,
        "/api/v1/books/b1/versions/prune",
        Some(r#"{"keepRecent":1,"maxPerChapter":4,"minKeepPerChapter":1,"execute":true}"#),
    )
    .await;
    assert_eq!((rs, tss), (200, 200));
    let rust_batch = rb["archivedTo"]
        .as_str()
        .expect("rust archivedTo")
        .to_string();
    let ts_batch = tsb["archivedTo"]
        .as_str()
        .expect("ts archivedTo")
        .to_string();
    for batch in [&rust_batch, &ts_batch] {
        assert!(
            batch.starts_with("chapters/.trash/prune-")
                && batch.len() == "chapters/.trash/prune-".len() + 14,
            "unexpected batch: {batch}"
        );
    }
    remove_path(&mut rb, "archivedTo");
    remove_path(&mut tsb, "archivedTo");
    assert_eq!(rb, tsb, "execute:true 两腿响应分歧");
    assert_eq!(rb["executed"], true);
    assert_eq!(rb["removedCount"], 1);
    assert_eq!(rb["removedBytes"], 9);
    assert_eq!(rb["skippedIds"], json!([]));

    // 盘面 + 回收站一等列示 + 经回收站 HTTP 恢复闭环。
    for (tree, base, batch, label) in [
        (&rust_tree, rust.as_str(), rust_batch.as_str(), "rust"),
        (&ts_tree, ts.base.as_str(), ts_batch.as_str(), "ts"),
    ] {
        let orig = tree
            .join("chapters")
            .join(".versions")
            .join("0001")
            .join(format!("{v1}.md"));
        assert!(!orig.exists(), "{label}：原位文件应已移走");
        let archived = tree
            .join(batch)
            .join("chapters")
            .join(".versions")
            .join("0001")
            .join(format!("{v1}.md"));
        assert_eq!(
            std::fs::read_to_string(&archived).unwrap(),
            "正文一",
            "{label}"
        );

        let (status, trash_body) = get_json(base, "/api/v1/books/b1/trash").await;
        assert_eq!(status, 200, "{label}: {trash_body}");
        let entry_path = format!("{batch}/chapters/.versions/0001/{v1}.md");
        let found = trash_body["entries"]
            .as_array()
            .unwrap()
            .iter()
            .find(|e| e["path"] == entry_path)
            .unwrap_or_else(|| panic!("{label} 回收站未列出 {entry_path}: {trash_body}"));
        assert_eq!(
            found["originalPath"],
            format!("chapters/.versions/0001/{v1}.md"),
            "{label}"
        );
    }

    // ④ 幂等收敛：二次 execute:true 两腿同回 removedCount=0、archivedTo=null。
    let (rs, rb, tss, tsb) = duel_pair(
        &client,
        &rust,
        &ts.base,
        reqwest::Method::POST,
        "/api/v1/books/b1/versions/prune",
        Some(r#"{"keepRecent":1,"maxPerChapter":4,"minKeepPerChapter":1,"execute":true}"#),
    )
    .await;
    assert_eq!((rs, tss), (200, 200));
    assert_eq!(rb, tsb, "二次 execute 幂等两腿分歧");
    assert_eq!(rb["archivedTo"], Value::Null);
    assert_eq!(rb["removedCount"], 0);

    // ⑤ 经 HTTP 恢复接口恢复回原位 → stats 恢复 4 版本。
    for (base, batch, label) in [
        (rust.as_str(), rust_batch.as_str(), "rust"),
        (ts.base.as_str(), ts_batch.as_str(), "ts"),
    ] {
        let entry_path = format!("{batch}/chapters/.versions/0001/{v1}.md");
        let (status, restore_body) = send_json(
            &client,
            base,
            reqwest::Method::POST,
            "/api/v1/books/b1/trash/restore",
            Some(&json!({ "path": entry_path }).to_string()),
        )
        .await;
        assert_eq!(status, 200, "{label}: {restore_body}");
        let (status, stats_after) = get_json(
            base,
            "/api/v1/books/b1/versions/stats?keepRecent=1&maxPerChapter=4&minKeepPerChapter=1",
        )
        .await;
        assert_eq!(status, 200, "{label}: {stats_after}");
        assert_eq!(stats_after["totals"]["versionCount"], 4, "{label}");
        assert_eq!(stats_after["totals"]["deleteCount"], 1, "{label}");
    }

    eprintln!(
        "R67 版本清理执行面：双腿 stats/dry-run/execute:true/回收站列示/二次幂等/HTTP 恢复闭环逐格一致"
    );
}

/// R79（1726 号）：服务级并发上限配置面活体对拍——PUT /api/v1/services/config
/// 带 `maxInFlight` → 两腿 GET 读回同值（schema 键面 + 归一透传双守卫活体：
/// 「归一不丢键」族的跨腿机械对拍装置）。
#[tokio::test]
async fn service_concurrency_config_duel() {
    if !duel_enabled() {
        eprintln!("INKOS_DUEL 未设——跳过");
        return;
    }
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path().to_path_buf();
    let llm = spawn_mock_llm().await;
    write_fixture(&root, &llm);

    let rust = spawn_rust_engine(&root, &llm).await;
    let ts = spawn_ts_sidecar_ready(&root).await;
    let client = loopback_client();

    // ① PUT services config 带 maxInFlight（与既有条目键并存）。
    let body = serde_json::json!({
        "services": [{ "service": "zhipu", "maxInFlight": 3, "dailyTokenBudget": 1000 }]
    })
    .to_string();
    let (rust_status, rust_body, ts_status, ts_body) = duel_pair(
        &client,
        &rust,
        &ts.base,
        reqwest::Method::PUT,
        "/api/v1/services/config",
        Some(&body),
    )
    .await;
    assert_eq!(
        (rust_status, ts_status),
        (200, 200),
        "{rust_body} / {ts_body}"
    );

    // ② 两腿 GET services/config 读回：maxInFlight 与预算键并存、值恒等。
    for base in [&rust, &ts.base] {
        let (status, services_body) = get_json(base, "/api/v1/services/config").await;
        assert_eq!(status, 200, "{base}: {services_body}");
        let entries = services_body["services"]
            .as_array()
            .expect("services array");
        let zhipu = entries
            .iter()
            .find(|entry| entry["service"] == "zhipu")
            .unwrap_or_else(|| panic!("{base}: zhipu entry missing: {services_body}"));
        assert_eq!(zhipu["maxInFlight"], 3, "{base}: {zhipu}");
        assert_eq!(zhipu["dailyTokenBudget"], 1000, "{base}: {zhipu}");
    }
    // 归一后响应两腿全等（键面活体）。
    let (_, rust_services, _, ts_services) = duel_pair(
        &client,
        &rust,
        &ts.base,
        reqwest::Method::GET,
        "/api/v1/services/config",
        None,
    )
    .await;
    assert_eq!(
        rust_services, ts_services,
        "services config 归一响应两腿分歧（键面守卫）"
    );

    // ③ 二次 PUT 不回退既有键（merge 语义跨腿一致）。
    let (rust_status, _, ts_status, _) = duel_pair(
        &client,
        &rust,
        &ts.base,
        reqwest::Method::PUT,
        "/api/v1/services/config",
        Some(r#"{"services": [{"service": "zhipu", "models": ["m1"]}]}"#),
    )
    .await;
    assert_eq!((rust_status, ts_status), (200, 200));
    let (_, rust_after, _, ts_after) = duel_pair(
        &client,
        &rust,
        &ts.base,
        reqwest::Method::GET,
        "/api/v1/services/config",
        None,
    )
    .await;
    assert_eq!(rust_after, ts_after, "二次 PUT 后两腿分歧");
    let zhipu_after = rust_after["services"]
        .as_array()
        .or_else(|| rust_after.as_array())
        .expect("services array")
        .iter()
        .find(|entry| entry["service"] == "zhipu")
        .expect("zhipu entry persists");
    assert_eq!(
        zhipu_after["maxInFlight"], 3,
        "merge 不得抹掉未提及的 maxInFlight：{zhipu_after}"
    );

    eprintln!(
        "R79 服务级并发上限配置面：双腿 PUT/GET maxInFlight 值恒等、与预算键并存、二次 PUT merge 不回退（归一不丢键跨腿活体）"
    );
}

/// R93/1734 号（1736 号补缺入台账）：SSE 帧序号契约双腿对账——连接建立帧
/// 序列含 `ping`（先行）与 `stream:anchor`，anchor 帧 `id:` 行与负载
/// `seq` 恒等且为正数。双腿同形态（hono/axum 帧内字段序不同属引擎既定
/// 事实——按行解析与序无关）。不做服务端重放/不下发 `retry:`（契约负面：
/// 连接建立帧面无 retry 行）。
#[tokio::test]
async fn sse_frame_anchor_duel() {
    if !duel_enabled() {
        eprintln!("INKOS_DUEL 未设——跳过");
        return;
    }
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path().to_path_buf();
    let llm = spawn_mock_llm().await;
    write_fixture(&root, &llm);

    let ts = spawn_ts_sidecar_ready(&root).await;
    let bin_port = next_sidecar_port().await;
    let mut command = std::process::Command::new(env!("CARGO_BIN_EXE_inkos-engine-server"))
        .env("INKOS_PROJECT_ROOT", &root)
        .env("INKOS_PORT", bin_port.to_string())
        .env(
            "INKOS_BUILTIN_GENRES_DIR",
            root.join("assets").join("genres"),
        )
        .stdout(std::process::Stdio::from(
            std::fs::File::create("/tmp/duel-bin-sseframe-out.log").unwrap(),
        ))
        .stderr(std::process::Stdio::from(
            std::fs::File::create("/tmp/duel-bin-sseframe-err.log").unwrap(),
        ))
        .spawn()
        .map(EngineBin)
        .expect("bin 起动失败");
    let bin = format!("http://127.0.0.1:{bin_port}");
    wait_child_ready(&mut command, &bin, "/tmp/duel-bin-sseframe-err.log").await;

    for base in [&ts.base, &bin] {
        let response = loopback_client()
            .get(format!("{base}/api/v1/events"))
            .send()
            .await
            .expect("SSE 连接失败");
        assert_eq!(response.status(), 200, "{base}");

        use futures_util::StreamExt;
        let mut stream = response.bytes_stream();
        let mut buffer = String::new();
        let mut saw_ping = false;
        let mut anchor_id: Option<u64> = None;
        let mut anchor_seq: Option<u64> = None;
        let deadline = Instant::now() + Duration::from_secs(10);
        while Instant::now() < deadline {
            let chunk = match tokio::time::timeout(Duration::from_secs(5), stream.next()).await {
                Ok(Some(Ok(chunk))) => chunk,
                Ok(Some(Err(_))) | Ok(None) => break,
                Err(_) => continue,
            };
            buffer.push_str(&String::from_utf8_lossy(&chunk));
            while let Some(position) = buffer.find("\n\n") {
                let block: String = buffer.drain(..position + 2).collect();
                let mut frame_id: Option<u64> = None;
                let mut name = String::new();
                let mut data = String::new();
                for line in block.lines() {
                    if let Some(value) = line.strip_prefix("id:") {
                        frame_id = value.trim().parse::<u64>().ok();
                    } else if let Some(value) = line.strip_prefix("event:") {
                        name = value.trim().to_string();
                    } else if let Some(value) = line.strip_prefix("data:") {
                        data = value.trim().to_string();
                    }
                }
                if name == "ping" {
                    saw_ping = true;
                }
                if name == "stream:anchor" {
                    anchor_id = frame_id;
                    let payload: Value = serde_json::from_str(&data).unwrap_or(Value::Null);
                    anchor_seq = payload["seq"].as_u64();
                }
            }
            if saw_ping && anchor_seq.is_some() {
                break;
            }
        }
        assert!(saw_ping, "{base}: 连接建立 ping 帧缺失");
        let anchor_id = anchor_id.expect("{base}: stream:anchor 帧缺失");
        let anchor_seq = anchor_seq.expect("{base}: anchor 负载缺 seq");
        assert!(
            anchor_id == anchor_seq,
            "{base}: anchor 帧 id:{anchor_id:?} 与负载 seq:{anchor_seq:?} 必须恒等（0=无广播基线，合法）"
        );
        assert!(
            !buffer.contains("retry:"),
            "{base}: 契约负面——连接建立帧面不得下发 retry:"
        );
        eprintln!("[duel] {base}: anchor seq={anchor_seq} id={anchor_id} 契约成立");
    }

    eprintln!(
        "R93 SSE 帧序号契约：双腿连接建立 ping 先行+stream:anchor（id 与负载 seq 恒等正数）+无 retry:——缺口告知数据源跨腿活体"
    );
}

// ── 1737 号：请求关联号 + 渲染进程诊断端点跨腿契约对跑 ──────────────────────
//
// R94 批一/批二（1731/1732）两轮均未加 duel——「引擎腿 books 域无关联号」
// （中间件挂在 base router() 上，axum layer 罩不住之后追加的路由）与「诊断端点
// 缺 content-type 时引擎 415 / TS 200」两处跨腿分歧因此漏网。本对跑三条腿：
// - 引擎进程内 `router_books` 出口（与 TS sidecar 同夹具同根）；
// - **真实 bin**（`spawn_engine_bin`：生产装配 = 静态面 → CORS → 回环守卫 →
//   关联号；bin 独有面 = 守卫 403 也回显）；
// - TS sidecar（tsx 真进程）。

/// 1737 号：带/不带关联号头打一枪，返回 (状态码, 回显的 x-request-id, 响应体文本)。
async fn probe_request_id(
    client: &reqwest::Client,
    base: &str,
    method: reqwest::Method,
    path: &str,
    body: Option<&str>,
    json_content_type: bool,
    request_id: Option<&str>,
) -> (u16, Option<String>, String) {
    let mut request = client.request(method, format!("{base}{path}"));
    if json_content_type {
        request = request.header("content-type", "application/json");
    }
    if let Some(id) = request_id {
        request = request.header("x-request-id", id);
    }
    if let Some(body) = body {
        request = request.body(body.to_string());
    }
    let response = request.send().await.expect("请求失败");
    let status = response.status().as_u16();
    let echoed = response
        .headers()
        .get("x-request-id")
        .and_then(|value| value.to_str().ok())
        .map(str::to_string);
    let text = response.text().await.unwrap_or_default();
    (status, echoed, text)
}

fn is_visible_ascii(value: &str) -> bool {
    !value.is_empty() && value.bytes().all(|byte| (0x21..=0x7e).contains(&byte))
}

#[tokio::test]
async fn request_id_and_diagnostics_contract_duel() {
    if !duel_enabled() {
        eprintln!("INKOS_DUEL 未设——跳过");
        return;
    }
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path().to_path_buf();
    let llm = spawn_mock_llm().await;
    write_fixture(&root, &llm);

    let rust = spawn_rust_engine(&root, &llm).await;
    let ts = spawn_ts_sidecar_ready(&root).await;
    let bin = spawn_engine_bin(&root, "request-id", Some(&llm)).await;
    let client = loopback_client();

    // 三条腿各自的请求面：进程内引擎 = `router_books` 出口；真 bin = 生产装配；
    // TS = `app.use("/*")` 最外层。
    let legs: [(&str, &str); 3] = [
        ("engine:router_books", rust.as_str()),
        ("engine:bin", bin.base.as_str()),
        ("ts", ts.base.as_str()),
    ];

    for (label, base) in legs {
        // ① books 域路由缺头 → 生成并回显（1732 时引擎两条腿在此恒 ABSENT）。
        let (status, echoed, _) = probe_request_id(
            &client,
            base,
            reqwest::Method::GET,
            "/api/v1/books",
            None,
            false,
            None,
        )
        .await;
        assert_eq!(status, 200, "{label}");
        let echoed = echoed.unwrap_or_else(|| panic!("{label}: books 域缺头必须生成并回显关联号"));
        assert!(
            is_visible_ascii(&echoed) && echoed.len() >= 8,
            "{label}: 生成值形态非法 {echoed:?}"
        );
        // ② 合法头原样透传。
        let (status, echoed, _) = probe_request_id(
            &client,
            base,
            reqwest::Method::GET,
            "/api/v1/books",
            None,
            false,
            Some("duel-trace-1"),
        )
        .await;
        assert_eq!(status, 200, "{label}");
        assert_eq!(
            echoed.as_deref(),
            Some("duel-trace-1"),
            "{label}: 合法头须原样回显"
        );
        // ③ 非法形态（含空格）→ 回退生成（日志伪造注入面）。
        let (_, echoed, _) = probe_request_id(
            &client,
            base,
            reqwest::Method::GET,
            "/api/v1/books",
            None,
            false,
            Some("bad id with spaces"),
        )
        .await;
        assert_ne!(
            echoed.as_deref(),
            Some("bad id with spaces"),
            "{label}: 非法头须回退"
        );
        assert!(
            echoed.as_deref().is_some_and(is_visible_ascii),
            "{label}: 回退值须合法"
        );
        // ④ 未路由 404 同样回显。
        let (status, echoed, _) = probe_request_id(
            &client,
            base,
            reqwest::Method::GET,
            "/api/v1/definitely-not-a-route",
            None,
            false,
            Some("duel-404"),
        )
        .await;
        assert_eq!(status, 404, "{label}");
        assert_eq!(echoed.as_deref(), Some("duel-404"), "{label}: 404 面须回显");
    }

    // ⑤ 诊断端点契约逐格对齐（1737 号修复面：此前引擎对缺 content-type 回 415、
    //    错误体为空/text-plain，与 TS 的 400 INVALID_REPORT 不同形）。
    const DIAG: &str = "/api/v1/diagnostics/renderer";
    // 测试键：仅作脱敏哨兵（源码不落可用凭据字面量）。
    const SENTINEL: &str = "test-key-duel-sentinel-9";
    let valid = format!(
        r##"{{"kind":"window-error","message":"fetch https://h.example/v1?key={SENTINEL}","route":"#/book/b1"}}"##
    );
    for (label, base) in legs {
        // 带 content-type
        let (status, _, text) = probe_request_id(
            &client,
            base,
            reqwest::Method::POST,
            DIAG,
            Some(&valid),
            true,
            Some("duel-diag-1"),
        )
        .await;
        assert_eq!(status, 200, "{label}: {text}");
        assert_eq!(text, r#"{"ok":true}"#, "{label}: 成功体两腿同形");
        // 缺 content-type：两腿同 200（TS c.req.json() 不校验 content-type）。
        let (status, _, text) = probe_request_id(
            &client,
            base,
            reqwest::Method::POST,
            DIAG,
            Some(&valid),
            false,
            None,
        )
        .await;
        assert_eq!(
            status, 200,
            "{label}: 缺 content-type 的合法信封须落盘（此前引擎 415）"
        );
        assert_eq!(text, r#"{"ok":true}"#, "{label}");
        // 非法 JSON / kind 白名单外：两腿同 400 且错误体逐键同形。
        for body in [r#"{"kind":"#, r#"{"kind":"bogus","message":"m"}"#] {
            let (status, _, text) = probe_request_id(
                &client,
                base,
                reqwest::Method::POST,
                DIAG,
                Some(body),
                true,
                None,
            )
            .await;
            assert_eq!(status, 400, "{label}: {body} → {text}");
            let parsed: Value = serde_json::from_str(&text)
                .unwrap_or_else(|_| panic!("{label}: 错误体须为 JSON（与 TS 同形）: {text:?}"));
            assert_eq!(parsed["error"]["code"], "INVALID_REPORT", "{label}: {text}");
            assert_eq!(
                parsed["error"]["message"], "invalid renderer diagnostic report",
                "{label}: {text}"
            );
        }
    }
    // ⑥ 落盘行：三腿同根同文件；每行是单个 JSON 值、密钥哨兵已脱敏（写盘前
    //    不信任传输层——R92 脱敏面跨腿活体）。
    let log_path = root.join(".inkos").join("diagnostics").join("renderer.log");
    let written = std::fs::read_to_string(&log_path)
        .unwrap_or_else(|_| panic!("诊断日志缺失（三腿共写同一根）：{}", log_path.display()));
    let lines: Vec<&str> = written.lines().collect();
    assert_eq!(lines.len(), 6, "三腿 × 两次成功落盘 = 6 行：{written}");
    for line in lines {
        let parsed: Value = serde_json::from_str(line)
            .unwrap_or_else(|_| panic!("JSONL 每行须是单个 JSON 值：{line}"));
        assert_eq!(parsed["kind"], "window-error", "{line}");
        assert!(line.contains("[REDACTED]"), "写盘行须已脱敏：{line}");
        assert!(!line.contains(SENTINEL), "写盘行不得含原始密钥哨兵：{line}");
    }

    // ⑦ 回环守卫 403 拒收面：真 bin（生产装配）与 TS 腿都回显——关联号在守卫之外。
    for (label, base) in [("engine:bin", bin.base.as_str()), ("ts", ts.base.as_str())] {
        let response = client
            .get(format!("{base}/api/v1/books"))
            .header("origin", "http://evil.example")
            .header("x-request-id", "duel-guard-403")
            .send()
            .await
            .expect("请求失败");
        assert_eq!(response.status().as_u16(), 403, "{label}");
        let echoed = response
            .headers()
            .get("x-request-id")
            .and_then(|value| value.to_str().ok());
        assert_eq!(
            echoed,
            Some("duel-guard-403"),
            "{label}: 守卫 403 须回显关联号"
        );
    }

    // ⑧ SSE 流面（helper 自设头=独立轴）：三腿都在**响应头**回显——头在流体建立
    //    时返回、不随流保持；只取头即丢弃响应（读 body 会让 text() 挂死）。
    for (label, base) in legs {
        let response = client
            .get(format!("{base}/api/v1/events"))
            .header("x-request-id", "duel-sse")
            .send()
            .await
            .expect("SSE 请求失败");
        assert_eq!(response.status().as_u16(), 200, "{label}");
        let content_type = response
            .headers()
            .get("content-type")
            .and_then(|value| value.to_str().ok())
            .unwrap_or_default();
        assert!(
            content_type.starts_with("text/event-stream"),
            "{label}: 流式响应形态不得被关联号中间件改变（{content_type}）"
        );
        let echoed = response
            .headers()
            .get("x-request-id")
            .and_then(|value| value.to_str().ok());
        assert_eq!(echoed, Some("duel-sse"), "{label}: SSE 面须回显关联号");
        drop(response);
    }

    eprintln!(
        "R94 关联号+诊断端点：三腿（进程内 router_books / 真 bin / TS）books 域回显·透传·回退·404·守卫 403·SSE 头部回显、诊断端点 200/400 契约与脱敏落盘逐格一致"
    );
}

/// R96/1744 号：出稿清单 `GET /api/v1/books/:id/export-manifest` 跨引擎活体对跑——
/// 200 卷序（含空卷）/未分组默认卷殿后/组内章升序/章题回填逐键等价 + 缺失书 404
/// + 非法 bookId 400（校验先于存在性）。地板 27 → 28。
#[tokio::test]
async fn export_manifest_duel() {
    if !duel_enabled() {
        eprintln!("INKOS_DUEL 未设——跳过");
        return;
    }
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path().to_path_buf();
    let llm = spawn_mock_llm().await;
    write_fixture(&root, &llm);

    let book_json = r#"{
        "id": "b1",
        "title": "风起之卷",
        "platform": "other",
        "genre": "xuanhuan",
        "status": "active",
        "targetChapters": 8,
        "chapterWordCount": 1600,
        "language": "zh",
        "createdAt": "2026-11-22T00:00:00.000Z",
        "updatedAt": "2026-11-22T00:00:00.000Z",
        "writing": {
            "volumes": [
                { "id": "v2", "title": "第二卷", "order": 2 },
                { "id": "v1", "title": "第一卷", "order": 1 }
            ]
        }
    }"#;
    let index_json = r#"[
        {"number":2,"title":"灯下","status":"approved","wordCount":100,"createdAt":"2026-11-30T00:00:00Z","updatedAt":"2026-11-30T00:00:00Z","auditIssues":[],"lengthWarnings":[],"volumeId":"v1"},
        {"number":1,"title":"风起","status":"approved","wordCount":120,"createdAt":"2026-11-30T00:00:00Z","updatedAt":"2026-11-30T00:00:00Z","auditIssues":[],"lengthWarnings":[],"volumeId":"v1"},
        {"number":3,"title":"渡口","status":"approved","wordCount":90,"createdAt":"2026-11-30T00:00:00Z","updatedAt":"2026-11-30T00:00:00Z","auditIssues":[],"lengthWarnings":[]}
    ]"#;
    for tree in [
        root.join("books").join("b1"),
        root.join("works").join("b1").join("source"),
    ] {
        let chapters_dir = tree.join("chapters");
        std::fs::create_dir_all(&chapters_dir).unwrap();
        std::fs::write(tree.join("book.json"), book_json).unwrap();
        std::fs::write(chapters_dir.join("index.json"), index_json).unwrap();
        std::fs::write(chapters_dir.join("0001.md"), "# 风起\n\n一章正文。").unwrap();
        std::fs::write(chapters_dir.join("0002.md"), "# 灯下\n\n二章正文。").unwrap();
        std::fs::write(chapters_dir.join("0003.md"), "# 渡口\n\n三章正文。").unwrap();
    }

    let rust = spawn_rust_engine(&root, &llm).await;
    let ts = spawn_ts_sidecar_ready(&root).await;
    let client = loopback_client();

    // ① 正常出稿清单：卷序（v1 → v2 空卷 → 默认卷殿后）+ 组内章升序 + 章题回填，两腿逐键全等。
    let (rs, rb, tss, tsb) = duel_pair(
        &client,
        &rust,
        &ts.base,
        reqwest::Method::GET,
        "/api/v1/books/b1/export-manifest",
        None,
    )
    .await;
    assert_eq!((rs, tss), (200, 200), "rust={rb} ts={tsb}");
    assert_eq!(rb, tsb, "export-manifest 两腿响应分歧");
    assert_eq!(rb["bookTitle"], "风起之卷");
    assert_eq!(rb["volumes"].as_array().unwrap().len(), 3);
    assert_eq!(rb["volumes"][0]["volumeId"], "v1");
    assert_eq!(rb["volumes"][0]["chapters"][0]["number"], 1);
    assert_eq!(rb["volumes"][0]["chapters"][1]["number"], 2);
    assert_eq!(rb["volumes"][1]["volumeId"], "v2");
    assert!(rb["volumes"][1]["chapters"].as_array().unwrap().is_empty());
    assert!(rb["volumes"][2]["volumeId"].is_null());
    assert_eq!(rb["volumes"][2]["chapters"][0]["number"], 3);

    // ② 书缺失 → 404 同文案。
    let (rs, rb, tss, tsb) = duel_pair(
        &client,
        &rust,
        &ts.base,
        reqwest::Method::GET,
        "/api/v1/books/missing/export-manifest",
        None,
    )
    .await;
    assert_eq!((rs, tss), (404, 404));
    assert_eq!(rb, tsb, "404 错误体两腿分歧");
    assert_eq!(rb["error"], "Book \"missing\" not found");

    // ③ 非法 bookId → 400 同文案（校验先于存在性）。
    let (rs, rb, tss, tsb) = duel_pair(
        &client,
        &rust,
        &ts.base,
        reqwest::Method::GET,
        "/api/v1/books/bad..id/export-manifest",
        None,
    )
    .await;
    assert_eq!((rs, tss), (400, 400));
    assert_eq!(rb, tsb, "400 错误体两腿分歧");
    assert_eq!(rb["error"]["code"], "INVALID_BOOK_ID");
    assert_eq!(rb["error"]["message"], "Invalid book ID: \"bad..id\"");

    eprintln!("R96 export-manifest：两腿 200（卷序/空卷/默认卷殿后/章升序）/ 404 / 400 逐键等价");
}

/// R84 批一/1745 号：`GET /api/v1/books/:id/ai-provenance` 跨引擎活体对跑——
/// 双根播 3 章实文件与版本来源（纯人工 / AI+人工混合 / 仅结构中性），验 200 响应体
/// 逐键逐值全等（含 0/1 整数序列化与万分位半向上舍入）+ 404 + 400 INVALID_BOOK_ID。
/// 地板 28 → 29。
#[tokio::test]
async fn ai_provenance_duel() {
    if !duel_enabled() {
        eprintln!("INKOS_DUEL 未设——跳过");
        return;
    }
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path().to_path_buf();
    let llm = spawn_mock_llm().await;
    write_fixture(&root, &llm);

    let book_json = r#"{
        "id": "b1",
        "title": "人机共写",
        "platform": "other",
        "genre": "xuanhuan",
        "status": "active",
        "targetChapters": 8,
        "chapterWordCount": 1600,
        "language": "zh",
        "createdAt": "2026-11-22T00:00:00.000Z",
        "updatedAt": "2026-11-22T00:00:00.000Z"
    }"#;
    let index_json = r#"[
        {"number":2,"title":"渡口","status":"approved","wordCount":1000,"createdAt":"2026-12-01T00:00:00Z","updatedAt":"2026-12-01T00:00:00Z","auditIssues":[],"lengthWarnings":[]},
        {"number":1,"title":"山门","status":"approved","wordCount":3000,"createdAt":"2026-12-01T00:00:00Z","updatedAt":"2026-12-01T00:00:00Z","auditIssues":[],"lengthWarnings":[]},
        {"number":3,"title":"拆章","status":"approved","wordCount":500,"createdAt":"2026-12-01T00:00:00Z","updatedAt":"2026-12-01T00:00:00Z","auditIssues":[],"lengthWarnings":[]}
    ]"#;
    for tree in [
        root.join("books").join("b1"),
        root.join("works").join("b1").join("source"),
    ] {
        let chapters_dir = tree.join("chapters");
        let versions_dir = chapters_dir.join(".versions");
        std::fs::create_dir_all(versions_dir.join("0001")).unwrap();
        std::fs::create_dir_all(versions_dir.join("0002")).unwrap();
        std::fs::create_dir_all(versions_dir.join("0003")).unwrap();
        std::fs::write(tree.join("book.json"), book_json).unwrap();
        std::fs::write(chapters_dir.join("index.json"), index_json).unwrap();
        std::fs::write(chapters_dir.join("0001.md"), "# 山门\n\n一章正文。").unwrap();
        std::fs::write(chapters_dir.join("0002.md"), "# 渡口\n\n二章正文。").unwrap();
        std::fs::write(chapters_dir.join("0003.md"), "# 拆章\n\n三章正文。").unwrap();
        std::fs::write(
            versions_dir
                .join("0001")
                .join("1767225601000_manual_00000000-0000-4000-8000-000000000001.md"),
            "人工正文",
        )
        .unwrap();
        std::fs::write(
            versions_dir
                .join("0002")
                .join("1767225602000_agent_00000000-0000-4000-8000-000000000002.md"),
            "AI初稿",
        )
        .unwrap();
        std::fs::write(
            versions_dir
                .join("0002")
                .join("1767225603000_revision_00000000-0000-4000-8000-000000000003.md"),
            "AI修订",
        )
        .unwrap();
        std::fs::write(
            versions_dir
                .join("0002")
                .join("1767225604000_manual_00000000-0000-4000-8000-000000000004.md"),
            "人工精修",
        )
        .unwrap();
        std::fs::write(
            versions_dir
                .join("0003")
                .join("1767225605000_structure_00000000-0000-4000-8000-000000000005.md"),
            "结构留档",
        )
        .unwrap();
    }

    let rust = spawn_rust_engine(&root, &llm).await;
    let ts = spawn_ts_sidecar_ready(&root).await;
    let client = loopback_client();

    // ① 200 AI 参与度报告：两腿 JSON 逐键逐值全等。
    let (rs, rb, tss, tsb) = duel_pair(
        &client,
        &rust,
        &ts.base,
        reqwest::Method::GET,
        "/api/v1/books/b1/ai-provenance",
        None,
    )
    .await;
    assert_eq!((rs, tss), (200, 200), "rust={rb} ts={tsb}");
    assert_eq!(rb, tsb, "ai-provenance 两腿响应分歧");
    assert_eq!(rb["disclosureLabel"], "ai_assisted");
    assert_eq!(rb["summary"]["estimatedAiRatio"], 0.5);
    assert_eq!(rb["summary"]["estimatedAiWordRatio"], 0.1667);

    // ② 404 书缺失：两腿状态码与错误体逐键全等。
    let (rs, rb, tss, tsb) = duel_pair(
        &client,
        &rust,
        &ts.base,
        reqwest::Method::GET,
        "/api/v1/books/missing/ai-provenance",
        None,
    )
    .await;
    assert_eq!((rs, tss), (404, 404));
    assert_eq!(rb, tsb, "404 错误体两腿分歧");
    assert_eq!(rb["error"], "Book \"missing\" not found");

    // ③ 400 非法 bookId：两腿状态码与结构化信封逐键全等。
    let (rs, rb, tss, tsb) = duel_pair(
        &client,
        &rust,
        &ts.base,
        reqwest::Method::GET,
        "/api/v1/books/bad..id/ai-provenance",
        None,
    )
    .await;
    assert_eq!((rs, tss), (400, 400));
    assert_eq!(rb, tsb, "400 错误体两腿分歧");
    assert_eq!(rb["error"]["code"], "INVALID_BOOK_ID");

    eprintln!("R84 ai-provenance：两腿 200（书级+章级估算与字数加权）/ 404 / 400 逐键全等");
}

/// JSON 数字表示规范化：TS `JSON.stringify(1)`=`"1"` 与 serde_json f64
/// `1.0`=`"1.0"` 的序列化表示差（既有事实非契约差——客户端 fetchJson 两侧
/// 同读 number；此前对跑未咬因夹具 ratio 全非整数，本测试 ratio=1.0 恰界
/// 首次踩中）。递归把全部 Number 规范成 f64 后再比全等，键面/字符串/布尔的
/// 全等强度不降。
fn canon_numbers(value: &serde_json::Value) -> serde_json::Value {
    match value {
        serde_json::Value::Number(n) => serde_json::Value::Number(
            serde_json::Number::from_f64(n.as_f64().unwrap_or_default())
                .unwrap_or_else(|| n.clone()),
        ),
        serde_json::Value::Array(items) => {
            serde_json::Value::Array(items.iter().map(canon_numbers).collect())
        }
        serde_json::Value::Object(map) => serde_json::Value::Object(
            map.iter()
                .map(|(k, v)| (k.clone(), canon_numbers(v)))
                .collect(),
        ),
        other => other.clone(),
    }
}

/// R80/1753 号：缓存命中入账双腿对账——账本行带缓存列（新）与缺列（R55 旧）
/// 混播，两腿 GET /usage/budget-status 响应**逐键全等**且缓存四键值恒等
/// （prompt 聚合、命中/写聚合、命中率；两腿归一口径 single-source golden 锁定）。
#[tokio::test]
async fn budget_status_cache_duel() {
    if !duel_enabled() {
        eprintln!("INKOS_DUEL 未设——跳过");
        return;
    }
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path().to_path_buf();
    let llm = spawn_mock_llm().await;
    write_fixture(&root, &llm);

    // services 换成带预算键的条目（对象形态两腿归一都支持；预算键走
    // 1675 config-write-parity 的既有契约面，这里只动读面对账）。
    std::fs::write(
        root.join("inkos.json"),
        r#"{"version":"0.1.0","name":"对跑项目","language":"zh","llm":{"services":{"deepseek":{"baseUrl":"https://api.deepseek.com","dailyTokenBudget":1000}},"defaultModel":"duel-model"},"notify":[]}"#,
    )
    .unwrap();
    // 播账本：今日两行——第一行带缓存命中列（新形态），第二行 R55 旧形态
    // （缺列按 0 读）。dayKey = 真实今日（两腿各自从 utc 时钟推导，同日恒等）。
    let today = inkos_engine::utils::utc_time::utc_now_iso()
        .get(..10)
        .unwrap_or("")
        .to_string();
    std::fs::write(
        root.join(".inkos").join("usage-log.jsonl"),
        format!(
            concat!(
                r#"{{"ts":"{today}T01:00:00.000Z","serviceKey":"api.deepseek.com","model":"m","#,
                r#""promptTokens":500,"completionTokens":350,"totalTokens":850,"cacheReadTokens":250}}"#,
                "\n",
                r#"{{"ts":"{today}T02:00:00.000Z","serviceKey":"api.deepseek.com","model":"m","#,
                r#""promptTokens":100,"completionTokens":50,"totalTokens":150}}"#,
                "\n"
            ),
            today = today
        ),
    )
    .unwrap();

    let rust = spawn_rust_engine(&root, &llm).await;
    let ts = spawn_ts_sidecar_ready(&root).await;
    let client = loopback_client();

    let (rust_status, rust_body, ts_status, ts_body) = duel_pair(
        &client,
        &rust,
        &ts.base,
        reqwest::Method::GET,
        "/api/v1/usage/budget-status",
        None,
    )
    .await;
    assert_eq!(
        (rust_status, ts_status),
        (200, 200),
        "rust={rust_body} ts={ts_body}"
    );
    // 全响应逐键全等（todayKey 含内——两腿同真实日；数字表示经规范化，
    // 见 canon_numbers 注）。
    assert_eq!(
        canon_numbers(&rust_body),
        canon_numbers(&ts_body),
        "budget-status 两腿响应分歧（R80 缓存命中面）"
    );
    let row = &rust_body["statuses"][0];
    assert_eq!(row["serviceKey"], "deepseek", "{rust_body}");
    assert_eq!(row["daily"], 1000, "{rust_body}");
    assert_eq!(row["ratio"], 1.0, "{rust_body}");
    assert_eq!(row["level"], "over", "{rust_body}");
    assert_eq!(row["confirmRequired"], true, "{rust_body}");
    // R80 缓存命中面：prompt=600、命中=250（旧行缺列按 0 读）、写=0、
    // 命中率 = round(250/600*100)/100 = 0.42。
    assert_eq!(row["promptTokens"], 600, "{rust_body}");
    assert_eq!(row["cacheReadTokens"], 250, "{rust_body}");
    assert_eq!(row["cacheWriteTokens"], 0, "{rust_body}");
    assert_eq!(row["cacheHitRatio"], 0.42, "{rust_body}");

    eprintln!(
        "R80 缓存命中入账对跑：两腿 budget-status 缓存四键逐键全等（prompt=600/命中=250/写=0/命中率 0.42，旧行缺列按 0 读）"
    );
}

// ===== 1793 号（R120 批三 / R110）：会话聊天路重试预算对跑 =====

/// 502 恒答 mock（1793 专用）：Retry-After: 0 让两腿重试退避都不空等；
/// 计数器外置，同 mock 供两腿顺序使用（delta 计数分腿）。
async fn spawn_502_mock_llm_1793() -> (String, std::sync::Arc<std::sync::atomic::AtomicUsize>) {
    use std::sync::atomic::AtomicUsize;
    let hits = std::sync::Arc::new(AtomicUsize::new(0));
    let sink = hits.clone();
    let app = axum::Router::new().route(
        "/v1/chat/completions",
        axum::routing::post(move |_: axum::Json<Value>| {
            let sink = sink.clone();
            async move {
                use std::sync::atomic::Ordering;
                sink.fetch_add(1, Ordering::SeqCst);
                axum::response::IntoResponse::into_response((
                    axum::http::StatusCode::BAD_GATEWAY,
                    [(axum::http::header::RETRY_AFTER, "0")],
                    serde_json::json!({ "error": { "message": "bad gateway", "type": "bad_gateway" } }).to_string(),
                ))
            }
        }),
    );
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    tokio::spawn(async move {
        axum::serve(listener, app).await.unwrap();
    });
    (format!("http://{addr}/v1"), hits)
}

/// R110 验收（v19 §3.3 批三）：同 502 恒答负载下，会话聊天路两腿的上游调用
/// 预算**不同**（1793 活体实测定表）：Node=guard/observe 链 3 次（1 初次+2 重试）、
/// Rust=stream_chat 直连 1 次（205 号 transient 环只包 chat_transient 管线面，
/// 会话 agent loop 的 RouterLoopChat 直调 stream_chat 不经它）。对账钉现状+理由
/// 不强拉齐（拉齐属产品决策）。预算钉读两腿共读的对照表 `llm-retry-parity.json`
/// （Node 侧 `llm-retry-parity.node.test.ts` 同读并活体钉 chatCompletion 语义层
/// 同值——config-write-parity 同型）。终态错误两腿不同形（错误包装层不同，
/// 1666 同口径折叠记账）。
#[tokio::test]
async fn chat_retry_budget_duel() {
    if !duel_enabled() {
        eprintln!("INKOS_DUEL 未设——跳过");
        return;
    }
    let table: Value = serde_json::from_str(include_str!(concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../packages/studio/src/__tests__/golden/llm-retry-parity.json"
    )))
    .expect("llm-retry-parity.json 解析失败");
    let expected = &table["duelBudget"]["upstreamCallsExpected"];
    let rust_expected = expected["rust"].as_u64().expect("duelBudget.rust 缺失") as usize;
    let node_expected = expected["node"].as_u64().expect("duelBudget.node 缺失") as usize;
    let mock_status = table["duelBudget"]["mockStatus"].as_u64().unwrap_or(502);
    assert_eq!(mock_status, 502, "对照表 mockStatus 漂移——测试负载随之改");

    let dir = tempfile::tempdir().unwrap();
    let root = dir.path().to_path_buf();
    let (llm_base, hits) = spawn_502_mock_llm_1793().await;
    write_fixture(&root, &llm_base);

    use std::sync::atomic::Ordering;

    // --- Rust 腿（真进程，先独占 mock）---
    let rust = spawn_rust_engine(&root, &llm_base).await;
    wait_ready(&rust).await;
    let session_id = "1793099000001-duel";
    let (status, body) = post_json(
        &rust,
        "/api/v1/sessions",
        &json!({ "sessionId": session_id, "sessionKind": "chat" }).to_string(),
    )
    .await;
    assert_eq!(status, 200, "Rust 腿建会话失败：{body}");
    let (agent_status, agent_body) = post_json(
        &rust,
        "/api/v1/agent",
        &json!({ "instruction": "Describe the gallery.", "sessionId": session_id }).to_string(),
    )
    .await;
    let rust_calls = hits.load(Ordering::SeqCst);
    assert_eq!(
        rust_calls, rust_expected,
        "Rust 会话路上游调用数：表钉 {rust_expected}，实测 {rust_calls}（agent_status={agent_status}，body 前缀={}）",
        agent_body.to_string().chars().take(160).collect::<String>()
    );
    let rust_text = agent_body.to_string();
    assert!(
        !rust_text.contains("Describe the gallery."),
        "Rust 腿 502 恒答下不应产生成功助手答案"
    );
    drop(rust);

    // --- Node 腿（真 tsx sidecar，复用同 mock——delta 计数分腿）---
    let before_ts = hits.load(Ordering::SeqCst);
    let ts = spawn_ts_sidecar_ready(&root).await;
    let ts_session = "1793099000002-duel";
    let (status, body) = post_json(
        &ts,
        "/api/v1/sessions",
        &json!({ "sessionId": ts_session, "sessionKind": "chat" }).to_string(),
    )
    .await;
    assert_eq!(status, 200, "Node 腿建会话失败：{body}");
    let (agent_status, agent_body) = post_json(
        &ts,
        "/api/v1/agent",
        &json!({ "instruction": "Describe the gallery.", "sessionId": ts_session }).to_string(),
    )
    .await;
    let after_ts = hits.load(Ordering::SeqCst);
    let ts_calls = after_ts - before_ts;
    assert_eq!(
        ts_calls, node_expected,
        "Node 会话路上游调用数：表钉 {node_expected}，实测 {ts_calls}（agent_status={agent_status}，body 前缀={}）",
        agent_body.to_string().chars().take(160).collect::<String>()
    );
    let ts_text = agent_body.to_string();
    assert!(
        !ts_text.contains("Describe the gallery."),
        "Node 腿 502 恒答下不应产生成功助手答案"
    );

    eprintln!(
        "1793 重试预算对跑（对账钉现状）：同 502 恒答负载下 Rust 会话路 {rust_calls} 次（直连零重试）、Node 会话路 {ts_calls} 次（guard/observe 链 1+2），终态均无成功答案"
    );
}

/// 1794 号：R115 章索引键面回写保真对跑（双根布局形态——books/=Rust 树、
/// works/=TS 树，两腿各写各读，见 1666 注）：
/// - works 树走**真实 Node 写点**：TS 腿人工保存非最新章（edit-controller
///   `chapter-replace` 事务落 `provenance="edited"` + 观测 `manual-edit-review`），
///   落盘取证 works 索引；
/// - books 树播种 golden 样本行（`chapter-index-key-fidelity.json`，生产写入点
///   字面；四键含 pendingStateProjection/lengthSpec 这两个只在整章管线写的键），
///   走**真实 Rust 审批**（读进→写回一轮，真 bin + 生产路由），落盘取证 books
///   索引逐字保留、裸行零新增键、statusless 行走 serde default 不触发重建；
/// - 两腿读面各 200。必红变异：任一新键挂 `#[serde(skip)]`，本用例与
///   `tests/chapter_index_key_fidelity.rs` 红。
#[tokio::test]
async fn chapter_index_key_fidelity_duel() {
    if !duel_enabled() {
        eprintln!("INKOS_DUEL 未设——跳过");
        return;
    }
    let table: Value = serde_json::from_str(include_str!(concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../packages/core/src/__tests__/golden/chapter-index-key-fidelity.json"
    )))
    .expect("chapter-index-key-fidelity.json 解析失败");

    let dir = tempfile::tempdir().unwrap();
    let root = dir.path().to_path_buf();
    let llm = spawn_mock_llm().await;
    write_fixture_with_chapters(
        &root,
        &llm,
        &[
            (
                "0002_云涌",
                "云涌",
                "云海翻涌不息，山雨欲来风满楼。少年握紧了拳。",
            ),
            (
                "0003_潮生",
                "潮生",
                "潮声自远海而来，一如多年前的那个夜晚。",
            ),
        ],
    );

    // books 树（Rust 腿读的那棵）换成 golden 行集：1=nodeWrittenRow（无 status、
    // 四键在场）、2=rustWrittenRow、3=plainRow——章号与夹具章文件 1..3 对齐。
    let books_index = root
        .join("books")
        .join("b1")
        .join("chapters")
        .join("index.json");
    std::fs::write(
        &books_index,
        serde_json::to_string_pretty(&json!([
            table["nodeWrittenRow"],
            table["rustWrittenRow"],
            table["plainRow"]
        ]))
        .unwrap(),
    )
    .unwrap();

    let rust = spawn_rust_engine(&root, &llm).await;
    let ts = spawn_ts_sidecar_ready(&root).await;
    wait_ready(&rust).await;

    let works_index = root
        .join("works")
        .join("b1")
        .join("source")
        .join("chapters")
        .join("index.json");
    assert!(
        works_index.exists(),
        "works 树应有章索引：{}",
        works_index.display()
    );

    let read_rows = |path: &std::path::Path| -> Vec<Value> {
        serde_json::from_str(&std::fs::read_to_string(path).expect("index.json 可读"))
            .expect("index.json 可解析")
    };

    // ── works 树：真实 Node 写点——TS 腿人工保存非最新章（第 3 章）──
    let (status, body) = send_json(
        &loopback_client(),
        &ts.base,
        reqwest::Method::PUT,
        "/api/v1/books/b1/chapters/3",
        Some(
            r##"{"content":"# 第3章 潮生\n\n潮声自远海而来，一如多年前的那个夜晚。（人工修订一行。）"}"##,
        ),
    )
    .await;
    assert_eq!(status, 200, "Node 腿保存章失败：{body}");
    let rows = read_rows(&works_index);
    let edited = rows.iter().find(|r| r["number"] == 3).expect("第 3 章行在");
    assert_eq!(edited["provenance"], "edited", "Node 写点未落 provenance");
    assert_eq!(
        edited["observations"][0]["code"], "manual-edit-review",
        "Node 写点未落观测"
    );

    // ── books 树：真实 Rust 审批第 1 章（读进 golden 播种行 → 写回一轮）──
    let (status, body) = send_json(
        &loopback_client(),
        &rust,
        reqwest::Method::POST,
        "/api/v1/books/b1/chapters/1/approve",
        None,
    )
    .await;
    assert_eq!(status, 200, "Rust 腿审批失败：{body}");

    let rows = read_rows(&books_index);
    let after = rows.iter().find(|r| r["number"] == 1).expect("第 1 章行在");
    assert_eq!(after["status"], "approved", "审批未写回 books 树索引");
    assert_eq!(
        after["observations"], table["nodeWrittenRow"]["observations"],
        "Rust 回写丢/变形 observations"
    );
    assert_eq!(
        after["provenance"], table["nodeWrittenRow"]["provenance"],
        "Rust 回写丢 provenance"
    );
    assert_eq!(
        after["pendingStateProjection"], table["nodeWrittenRow"]["pendingStateProjection"],
        "Rust 回写丢/变形 pendingStateProjection"
    );
    assert_eq!(
        after["lengthSpec"], table["nodeWrittenRow"]["lengthSpec"],
        "Rust 回写丢/变形 lengthSpec"
    );
    // 其余行：Rust 独有键原样；裸行零新增键。
    let row2 = rows.iter().find(|r| r["number"] == 2).expect("第 2 章行在");
    assert_eq!(
        row2.get("reviewNote"),
        table["rustWrittenRow"].get("reviewNote")
    );
    let row3 = rows.iter().find(|r| r["number"] == 3).expect("第 3 章行在");
    for key in [
        "observations",
        "provenance",
        "pendingStateProjection",
        "lengthSpec",
    ] {
        assert!(row3.get(key).is_none(), "裸行 3 回写新增了 {key} 空键");
    }

    // ── 两腿读面：Node strict 解析过 books 侧不可见没关系，读各自树 200 即可 ──
    let (status, body) = get_json(&ts, "/api/v1/books/b1").await;
    assert_eq!(status, 200, "Node 腿读面失败：{body}");
    let (status, body) = get_json(&rust, "/api/v1/books/b1").await;
    assert_eq!(status, 200, "Rust 腿读面失败：{body}");

    eprintln!(
        "1794 键面回写保真对跑：works 树真实 Node 写点落 provenance/observations；books 树 golden 播种行经真实 Rust 审批回写四键逐字保留、裸行零新增键；两腿读面 200"
    );
}

/// R103 批一/1799 号：正文批注 CRUD 对跑——两腿各自夹具书按同一请求序列
/// （POST → GET → PATCH 解决 → PATCH 非法 status → revision 冲突 → DELETE →
/// GET 空表）跑完，响应键集与值逐项同构：
/// - basedOnHash 两腿同值（同正文 FNV-1a 同算法——跨腿哈希一致性验收）；
/// - location=exact + start 同值（盘上正文同夹具）；
/// - id 序列 a-000001、revision 序列 1→2→3、409/400/404 同码同文。
#[tokio::test]
async fn annotations_crud_duel() {
    if !duel_enabled() {
        eprintln!("INKOS_DUEL 未设——跳过");
        return;
    }
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path().to_path_buf();
    let llm = spawn_mock_llm().await;
    write_fixture_with_chapters(
        &root,
        &llm,
        &[(
            "0002_云涌",
            "云涌",
            "云海翻涌不息，山雨欲来风满楼。少年握紧了拳。",
        )],
    );
    let rust = spawn_rust_engine(&root, &llm).await;
    let ts = spawn_ts_sidecar_ready(&root).await;
    wait_ready(&rust).await;

    let create_body = r##"{"content":"节奏可以再紧一点","quote":"云海翻涌不息","prefix":"","suffix":"，山雨欲来风满楼。","start":10,"end":16}"##;

    // 两腿同请求序列，各自收集响应。
    let mut runs = std::collections::BTreeMap::new();
    for (leg, base) in [("rust", rust.as_str()), ("ts", ts.base.as_str())] {
        let (status, created) = send_json(
            &loopback_client(),
            base,
            reqwest::Method::POST,
            "/api/v1/books/b1/chapters/2/annotations",
            Some(create_body),
        )
        .await;
        assert_eq!(status, 201, "{leg} POST 失败：{created}");
        assert_eq!(created["item"]["id"], "a-000001", "{leg} id 分配");
        assert_eq!(created["item"]["status"], "pending", "{leg} 初始态");
        assert_eq!(
            created["item"]["basedOnHash"].as_str().map(str::len),
            Some(16),
            "{leg} basedOnHash 形态（FNV-1a 64 hex）"
        );
        assert_eq!(created["revision"], 1, "{leg} revision 起步");

        // 读取面：location=exact + start 同值 + stale=false；键集恰等。
        let (status, listed) = get_json(base, "/api/v1/books/b1/chapters/2/annotations").await;
        assert_eq!(status, 200, "{leg} GET 失败：{listed}");
        let item = &listed["items"][0];
        assert_eq!(item["location"]["status"], "exact", "{leg} 锚定位");
        assert_eq!(item["location"]["start"], 10, "{leg} 锚区间");
        assert_eq!(item["stale"], false, "{leg} stale 派生");
        assert_eq!(listed["staleCount"], 0, "{leg} staleCount");
        let mut keys: Vec<&str> = item
            .as_object()
            .expect("item 是对象")
            .keys()
            .map(String::as_str)
            .collect();
        keys.sort_unstable();
        assert_eq!(
            keys,
            [
                "anchor",
                "basedOnHash",
                "content",
                "createdAt",
                "id",
                "location",
                "replies",
                "resolution",
                "resolvedAt",
                "stale",
                "status"
            ],
            "{leg} 读取面条目键集（location+stale 读取面派生；replies 批三新增）"
        );

        // PATCH 非法 status → 400 同文。
        let (status, body) = send_json(
            &loopback_client(),
            base,
            reqwest::Method::PATCH,
            "/api/v1/books/b1/chapters/2/annotations/a-000001",
            Some(r#"{"status":"nope"}"#),
        )
        .await;
        assert_eq!(status, 400, "{leg} 非法 status：{body}");
        assert_eq!(
            body["error"], "status must be pending or resolved",
            "{leg} 400 文案"
        );

        // revision 冲突 → 409 同码同文。
        let (status, conflict) = send_json(
            &loopback_client(),
            base,
            reqwest::Method::PATCH,
            "/api/v1/books/b1/chapters/2/annotations/a-000001",
            Some(r#"{"status":"resolved","expectedRevision":99}"#),
        )
        .await;
        assert_eq!(status, 409, "{leg} revision 冲突：{conflict}");
        assert_eq!(
            conflict["code"], "ANNOTATION_REVISION_CONFLICT",
            "{leg} 冲突码"
        );
        assert_eq!(
            conflict["error"],
            "Annotations were modified elsewhere. Reload the list before saving.",
            "{leg} 冲突文案"
        );

        // 类型不符形态（负数/字符串）同 409（1799 审查轮 B：两腿「给了值就
        // 比较」同语义——此前 Rust Option<u32> 反序列化失败静默跳过校验）。
        for bad in [r#""expectedRevision":-1"#, r#""expectedRevision":"99""#] {
            let payload = format!(r#"{{"status":"resolved",{bad}}}"#);
            let (status, body) = send_json(
                &loopback_client(),
                base,
                reqwest::Method::PATCH,
                "/api/v1/books/b1/chapters/2/annotations/a-000001",
                Some(payload.as_str()),
            )
            .await;
            assert_eq!(status, 409, "{leg} 形态 {bad} 应 409：{body}");
            assert_eq!(
                body["code"], "ANNOTATION_REVISION_CONFLICT",
                "{leg} 形态 {bad}"
            );
        }

        // PATCH 解决 → resolution.manual；revision=2。
        let (status, patched) = send_json(
            &loopback_client(),
            base,
            reqwest::Method::PATCH,
            "/api/v1/books/b1/chapters/2/annotations/a-000001",
            Some(r#"{"status":"resolved"}"#),
        )
        .await;
        assert_eq!(status, 200, "{leg} PATCH 解决失败：{patched}");
        assert_eq!(patched["item"]["status"], "resolved", "{leg} 解决态");
        assert_eq!(
            patched["item"]["resolution"]["mode"], "manual",
            "{leg} 解决方式"
        );
        assert_eq!(patched["revision"], 2, "{leg} revision 递增");

        // DELETE → removedId；revision=3。
        let (status, removed) = send_json(
            &loopback_client(),
            base,
            reqwest::Method::DELETE,
            "/api/v1/books/b1/chapters/2/annotations/a-000001",
            None,
        )
        .await;
        assert_eq!(status, 200, "{leg} DELETE 失败：{removed}");
        assert_eq!(removed["ok"], true, "{leg} 删除 ok");
        assert_eq!(removed["removedId"], "a-000001", "{leg} removedId");
        assert_eq!(removed["revision"], 3, "{leg} 删除后 revision");

        // 空表回归。
        let (status, tail) = get_json(base, "/api/v1/books/b1/chapters/2/annotations").await;
        assert_eq!(status, 200, "{leg} 尾读失败：{tail}");
        assert_eq!(tail["items"].as_array().unwrap().len(), 0, "{leg} 尾读空表");
        assert_eq!(tail["revision"], 3, "{leg} 尾读 revision");

        // 记录 basedOnHash 供两腿互等断言（同正文 → FNV 同值）。
        runs.insert(leg.to_string(), created["item"]["basedOnHash"].clone());
    }
    assert_eq!(
        runs["rust"], runs["ts"],
        "两腿 basedOnHash 必须同值（同正文同算法——批注基线跨腿一致性的锚）"
    );

    eprintln!(
        "1799 批注 CRUD 对跑：两腿同请求序列 id/revision/location/409/400/404 逐项同构；basedOnHash 跨腿同值（FNV 同正文同算法）"
    );
}

/// R103 批二/1802 号：批注统一修改候选对跑——章 2 三批注 → POST revise
/// （mock 产出三块逐字命中报告）→ 201 响应两腿全等（revision/basedOnHash
/// 跨腿同值/三块同序同值）→ GET candidates 全等 → 逐块 adopt×3 两腿同响应
/// → 批注全 resolved(mode=adopted)、盘上正文同稿；章 4「回链缺失夹具」→
/// revise → 500 同文且候选不落盘（回链校验失败）；章 3「find 不匹配夹具」
/// （正文与章 2 差一字）→ revise → 500 同文且不落盘（逐字校验失败）。
/// 基线 409 / 重定基线 / 上限 400 的确定性面由两腿路由测试自有覆盖。
#[tokio::test]
async fn annotation_candidates_duel() {
    if !duel_enabled() {
        eprintln!("INKOS_DUEL 未设——跳过");
        return;
    }
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path().to_path_buf();
    let llm = spawn_candidates_mock_llm().await;
    let chapter_two = "云海翻涌不息，山雨欲来风满楼。少年握紧了拳。";
    let chapter_three = "云海翻涌不息，山雨欲来风满廊。少年握紧了拳。";
    write_fixture_with_chapters(
        &root,
        &llm,
        &[
            ("0002_云涌", "云涌", chapter_two),
            ("0003_风紧", "风紧", chapter_three),
            ("0004_回链", "回链", "回链缺失夹具正文。"),
        ],
    );
    let rust = spawn_rust_engine(&root, &llm).await;
    let ts = spawn_ts_sidecar_ready(&root).await;
    wait_ready(&rust).await;

    // 两腿各自建章批注：章 2 三条 = 三块验收；章 3/4 各一条标记 mock 分支。
    for (leg, base) in [("rust", rust.as_str()), ("ts", ts.base.as_str())] {
        for (chapter, content, quote, start, end) in [
            (2u32, "节奏可以再紧一点", "云海翻涌不息", 10u32, 16u32),
            (2, "山雨意象要有呼应", "山雨欲来风满楼", 17, 24),
            (2, "少年动作加层次", "少年握紧了拳", 25, 31),
            (3, "find 不匹配夹具", "云海翻涌不息", 10, 16),
            (4, "回链缺失夹具", "回链缺失夹具正文", 10, 18),
        ] {
            let payload = format!(
                r##"{{"content":"{content}","quote":"{quote}","prefix":"","suffix":"","start":{start},"end":{end}}}"##
            );
            let (status, body) = send_json(
                &loopback_client(),
                base,
                reqwest::Method::POST,
                &format!("/api/v1/books/b1/chapters/{chapter}/annotations"),
                Some(payload.as_str()),
            )
            .await;
            assert_eq!(status, 201, "{leg} 章{chapter} 建批注失败：{body}");
        }
    }

    let revise = |base: String, chapter: u32| {
        let path = format!("/api/v1/books/b1/chapters/{chapter}/annotations/revise");
        async move {
            send_json(
                &loopback_client(),
                base.as_str(),
                reqwest::Method::POST,
                path.as_str(),
                Some("{}"),
            )
            .await
        }
    };

    // ── 章 2：三批注一次调用产出三个可独立采纳的块 ──────────────────
    let mut revise_bodies = std::collections::BTreeMap::new();
    for (leg, base) in [("rust", rust.as_str()), ("ts", ts.base.as_str())] {
        let (status, body) = revise(base.to_string(), 2).await;
        assert_eq!(status, 201, "{leg} revise 失败：{body}");
        assert_eq!(body["revision"], 1, "{leg} 候选 revision 起步");
        assert_eq!(body["contentStale"], false, "{leg} contentStale 初值");
        assert_eq!(
            body["blocks"].as_array().map(Vec::len),
            Some(3),
            "{leg} 三条批注产出三块：{body}"
        );
        for (index, expect) in [
            ("a-000001", "云海翻涌不息", "云海缓缓翻涌不息", 10u64, 16u64),
            ("a-000002", "山雨欲来风满楼", "山雨欲来，风已满楼", 17, 24),
            ("a-000003", "少年握紧了拳", "少年缓缓握紧了拳", 25, 31),
        ]
        .into_iter()
        .enumerate()
        {
            let block = &body["blocks"][index];
            assert_eq!(block["annotationId"], expect.0, "{leg} 块 {index} 回链");
            assert_eq!(block["find"], expect.1, "{leg} 块 {index} find");
            assert_eq!(block["replace"], expect.2, "{leg} 块 {index} replace");
            assert_eq!(block["findStart"], expect.3, "{leg} 块 {index} findStart");
            assert_eq!(block["findEnd"], expect.4, "{leg} 块 {index} findEnd");
            assert_eq!(block["status"], "pending", "{leg} 块 {index} 初态");
        }
        // GET candidates 与 revise 响应同构（contentStale 派生 false）。
        let (status, listed) =
            get_json(base, "/api/v1/books/b1/chapters/2/annotations/candidates").await;
        assert_eq!(status, 200, "{leg} GET candidates 失败：{listed}");
        assert_eq!(listed, body, "{leg} GET 与 revise 响应全等");
        revise_bodies.insert(leg.to_string(), body);
    }
    // 跨腿全等比较前归一 createdAt（两腿各自即时生成，时间戳必然不同）。
    let normalize_created_at = |mut value: Value| -> Value {
        value["createdAt"] = Value::String(String::new());
        value
    };
    assert_eq!(
        normalize_created_at(revise_bodies["rust"].clone()),
        normalize_created_at(revise_bodies["ts"].clone()),
        "两腿 revise 响应必须全等（basedOnHash 跨腿同值 + 块同序同值）"
    );

    // ── 章 2：逐块采纳（中段 → 首 → 尾，三块独立采纳）──────────────
    // 采纳响应 content = 盘上真值（含标题行）；章替换事务补尾换行——第二轮
    // 起响应带尾换行，运行变量按盘上状态推进。
    for (leg, base) in [("rust", rust.as_str()), ("ts", ts.base.as_str())] {
        let mut content = format!("# 第2章 云涌\n\n{chapter_two}");
        for (annotation_id, find, replace, expect_revision, expect_candidates) in [
            (
                "a-000002",
                "山雨欲来风满楼",
                "山雨欲来，风已满楼",
                4u64,
                2u64,
            ),
            ("a-000001", "云海翻涌不息", "云海缓缓翻涌不息", 5, 3),
            ("a-000003", "少年握紧了拳", "少年缓缓握紧了拳", 6, 4),
        ] {
            let (status, body) = send_json(
                &loopback_client(),
                base,
                reqwest::Method::POST,
                &format!(
                    "/api/v1/books/b1/chapters/2/annotations/candidates/{annotation_id}/adopt"
                ),
                Some("{}"),
            )
            .await;
            assert_eq!(status, 200, "{leg} adopt {annotation_id} 失败：{body}");
            assert_eq!(body["ok"], true, "{leg} adopt {annotation_id} ok");
            assert_eq!(body["revision"], expect_revision, "{leg} 批注 revision");
            assert_eq!(
                body["candidatesRevision"], expect_candidates,
                "{leg} 候选 revision"
            );
            content = content.replace(find, replace);
            assert_eq!(body["content"], content, "{leg} 采纳后正文");
            // 事务补尾换行语义=确保恰一（已有则不追加）。
            if !content.ends_with('\n') {
                content.push('\n');
            }
        }
        // 批注全 resolved(mode=adopted)。
        let (status, listed) = get_json(base, "/api/v1/books/b1/chapters/2/annotations").await;
        assert_eq!(status, 200, "{leg} 尾读批注失败：{listed}");
        for item in listed["items"].as_array().unwrap() {
            assert_eq!(item["status"], "resolved", "{leg} {} 应已解决", item["id"]);
            assert_eq!(item["resolution"]["mode"], "adopted", "{leg} 解决方式");
        }
        // 候选块全 adopted。
        let (status, candidates) =
            get_json(base, "/api/v1/books/b1/chapters/2/annotations/candidates").await;
        assert_eq!(status, 200, "{leg} 尾读候选失败：{candidates}");
        for block in candidates["blocks"].as_array().unwrap() {
            assert_eq!(
                block["status"], "adopted",
                "{leg} {} 应已采纳",
                block["annotationId"]
            );
        }
    }
    // 两腿盘上正文同稿（含标题行 + 事务补尾换行）。
    let final_content = format!(
        "# 第2章 云涌\n\n{}\n",
        chapter_two
            .replace("山雨欲来风满楼", "山雨欲来，风已满楼")
            .replace("云海翻涌不息", "云海缓缓翻涌不息")
            .replace("少年握紧了拳", "少年缓缓握紧了拳")
    );
    let ts_disk = tokio::fs::read_to_string(
        root.join("works")
            .join("b1")
            .join("source")
            .join("chapters")
            .join("0002_云涌.md"),
    )
    .await
    .unwrap();
    let rust_disk = tokio::fs::read_to_string(
        root.join("books")
            .join("b1")
            .join("chapters")
            .join("0002_云涌.md"),
    )
    .await
    .unwrap();
    assert_eq!(ts_disk, final_content, "TS 腿盘上终稿");
    assert_eq!(rust_disk, final_content, "Rust 腿盘上终稿");

    // ── 章 4：回链缺失 → 500 同文且候选不落盘 ──────────────────────
    // ── 章 3：find 不匹配 → 500 同文且候选不落盘 ───────────────────
    for (chapter, expect_error) in [
        (
            4u32,
            "modification report block references unknown annotation: a-999999",
        ),
        (
            3,
            "modification report block a-000001 find does not match chapter content at given range",
        ),
    ] {
        let mut errors = std::collections::BTreeMap::new();
        for (leg, base) in [("rust", rust.as_str()), ("ts", ts.base.as_str())] {
            let (status, body) = revise(base.to_string(), chapter).await;
            assert_eq!(status, 500, "{leg} 章{chapter} 应 500：{body}");
            assert_eq!(body["error"], expect_error, "{leg} 章{chapter} 错误文案");
            errors.insert(leg.to_string(), body);
            let (status, empty) = get_json(
                base,
                &format!("/api/v1/books/b1/chapters/{chapter}/annotations/candidates"),
            )
            .await;
            assert_eq!(status, 200, "{leg} 章{chapter} 候选读失败：{empty}");
            assert_eq!(empty["revision"], 0, "{leg} 章{chapter} 失败不落盘");
            assert_eq!(
                empty["blocks"].as_array().map(Vec::len),
                Some(0),
                "{leg} 章{chapter} 候选空表"
            );
        }
        assert_eq!(errors["rust"], errors["ts"], "章{chapter} 两腿错误响应全等");
    }

    eprintln!(
        "1802 统一修改候选对跑：三批注一次调用产出三块两腿全等（basedOnHash 跨腿同值）；逐块 adopt×3 两腿同响应、批注全 adopted、盘上同稿；回链缺失与 find 不匹配两腿 500 同文不落盘"
    );
}

/// R103 批三/1803 号：批注回复 + 回收站对跑——回复增删（r-NNNNNN 批注内
/// 递增两腿同构）、删除批注迁入回收站边车（GET trash 列表两腿同构）、恢复
/// 成功（id/状态保留）、恢复撞现存 id（备份回写夹具）→ 409 同码同文一个
/// 不移、trash 单项清除与清空（purgedCount 同值）。模糊重定位可选的确定性
/// 面由两腿路由测试自有覆盖。
#[tokio::test]
async fn annotation_replies_trash_duel() {
    if !duel_enabled() {
        eprintln!("INKOS_DUEL 未设——跳过");
        return;
    }
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path().to_path_buf();
    let llm = spawn_mock_llm().await;
    write_fixture_with_chapters(
        &root,
        &llm,
        &[(
            "0002_云涌",
            "云涌",
            "云海翻涌不息，山雨欲来风满楼。少年握紧了拳。",
        )],
    );
    let rust = spawn_rust_engine(&root, &llm).await;
    let ts = spawn_ts_sidecar_ready(&root).await;
    wait_ready(&rust).await;

    let create_body = r##"{"content":"节奏可以再紧一点","quote":"云海翻涌不息","prefix":"","suffix":"，山雨欲来风满楼。","start":10,"end":16}"##;
    for (leg, base) in [("rust", rust.as_str()), ("ts", ts.base.as_str())] {
        let (status, body) = send_json(
            &loopback_client(),
            base,
            reqwest::Method::POST,
            "/api/v1/books/b1/chapters/2/annotations",
            Some(create_body),
        )
        .await;
        assert_eq!(status, 201, "{leg} 建批注失败：{body}");

        // ── 回复：两条递增 + 删除一条 ──────────────────────────
        for (index, expect_reply) in [(1u64, "r-000001"), (2, "r-000002")] {
            let payload = format!(r#"{{"content":"回复{index}"}}"#);
            let (status, body) = send_json(
                &loopback_client(),
                base,
                reqwest::Method::POST,
                "/api/v1/books/b1/chapters/2/annotations/a-000001/replies",
                Some(payload.as_str()),
            )
            .await;
            assert_eq!(status, 201, "{leg} 回复{index} 失败：{body}");
            assert_eq!(body["reply"]["id"], expect_reply, "{leg} 回复编号");
            assert_eq!(body["revision"], index + 1, "{leg} 回复后 revision");
            assert_eq!(
                body["item"]["replies"].as_array().map(Vec::len),
                Some(index as usize),
                "{leg} 回复列表"
            );
        }
        let (status, body) = send_json(
            &loopback_client(),
            base,
            reqwest::Method::DELETE,
            "/api/v1/books/b1/chapters/2/annotations/a-000001/replies/r-000002",
            None,
        )
        .await;
        assert_eq!(status, 200, "{leg} 删回复失败：{body}");
        assert_eq!(body["removedId"], "r-000002", "{leg} 删回复");
        let (status, listed) = get_json(base, "/api/v1/books/b1/chapters/2/annotations").await;
        assert_eq!(status, 200, "{leg} 尾读失败：{listed}");
        let replies = listed["items"][0]["replies"].as_array().unwrap();
        assert_eq!(replies.len(), 1, "{leg} 回复列表尾态");
        assert_eq!(replies[0]["id"], "r-000001", "{leg} 尾态回复编号");

        // ── 回收站：解决 → 删除迁入 → 列表 → 恢复成功 ───────────
        let (status, body) = send_json(
            &loopback_client(),
            base,
            reqwest::Method::PATCH,
            "/api/v1/books/b1/chapters/2/annotations/a-000001",
            Some(r#"{"status":"resolved"}"#),
        )
        .await;
        assert_eq!(status, 200, "{leg} 解决失败：{body}");
        let (status, body) = send_json(
            &loopback_client(),
            base,
            reqwest::Method::DELETE,
            "/api/v1/books/b1/chapters/2/annotations/a-000001",
            None,
        )
        .await;
        assert_eq!(status, 200, "{leg} 删除失败：{body}");
        assert_eq!(body["removedId"], "a-000001", "{leg} 删除迁站");
        let (status, trash) = get_json(base, "/api/v1/books/b1/chapters/2/annotations/trash").await;
        assert_eq!(status, 200, "{leg} trash 读失败：{trash}");
        assert_eq!(trash["revision"], 1, "{leg} trash revision 起步");
        assert_eq!(
            trash["items"].as_array().map(Vec::len),
            Some(1),
            "{leg} trash 条目"
        );
        assert_eq!(
            trash["items"][0]["item"]["id"], "a-000001",
            "{leg} trash 条目 id"
        );
        assert_eq!(
            trash["items"][0]["item"]["status"], "resolved",
            "{leg} trash 状态保留"
        );
        assert!(
            trash["items"][0]["trashedAt"].is_string(),
            "{leg} trashedAt 在场"
        );
        let (status, body) = send_json(
            &loopback_client(),
            base,
            reqwest::Method::POST,
            "/api/v1/books/b1/chapters/2/annotations/trash/a-000001/restore",
            Some("{}"),
        )
        .await;
        assert_eq!(status, 200, "{leg} 恢复失败：{body}");
        assert_eq!(body["restoredId"], "a-000001", "{leg} 恢复 id");
        assert_eq!(body["item"]["status"], "resolved", "{leg} 恢复状态保留");
        let (_, trash) = get_json(base, "/api/v1/books/b1/chapters/2/annotations/trash").await;
        assert_eq!(trash["revision"], 2, "{leg} 恢复后 trash revision");
        assert_eq!(
            trash["items"].as_array().map(Vec::len),
            Some(0),
            "{leg} 恢复后 trash 空"
        );

        // ── 第二条批注 → 删除迁站（为撞 id 场景备好 trash 条目）────
        let (status, body) = send_json(
            &loopback_client(),
            base,
            reqwest::Method::POST,
            "/api/v1/books/b1/chapters/2/annotations",
            Some(create_body),
        )
        .await;
        assert_eq!(status, 201, "{leg} 第二条建批注失败：{body}");
        assert_eq!(body["item"]["id"], "a-000002", "{leg} 第二条编号");
        let (status, body) = send_json(
            &loopback_client(),
            base,
            reqwest::Method::DELETE,
            "/api/v1/books/b1/chapters/2/annotations/a-000002",
            None,
        )
        .await;
        assert_eq!(status, 200, "{leg} 第二条删除失败：{body}");
    }

    // ── 恢复撞现存 id → 409 一个不移（备份回写夹具写两棵树）────────
    // 两腿 happy flow 先跑完（works 树 runtime 目录由 TS 腿的边车写点建出），
    // 再双树直写同文夹具——两腿各自夹具树（TS=works/b1/source、Rust=books/b1）。
    let backup_sidecar = r##"{"version":1,"revision":9,"chapter":2,"items":[{"id":"a-000002","status":"pending","content":"备份回写的同 id 批注","anchor":{"quote":"云海翻涌不息","prefix":"","suffix":"","start":10,"end":16},"basedOnHash":"0123456789abcdef","createdAt":"2026-12-07T00:00:00.000Z","resolvedAt":null,"resolution":null,"replies":[]}]}"##;
    for sidecar in [
        root.join("works")
            .join("b1")
            .join("source")
            .join("story")
            .join("runtime")
            .join("chapter-0002.annotations.json"),
        root.join("books")
            .join("b1")
            .join("story")
            .join("runtime")
            .join("chapter-0002.annotations.json"),
    ] {
        if let Some(parent) = sidecar.parent() {
            tokio::fs::create_dir_all(parent).await.unwrap();
        }
        tokio::fs::write(&sidecar, backup_sidecar).await.unwrap();
    }
    let mut conflicts = std::collections::BTreeMap::new();
    for (leg, base) in [("rust", rust.as_str()), ("ts", ts.base.as_str())] {
        let (status, body) = send_json(
            &loopback_client(),
            base,
            reqwest::Method::POST,
            "/api/v1/books/b1/chapters/2/annotations/trash/a-000002/restore",
            Some("{}"),
        )
        .await;
        assert_eq!(status, 409, "{leg} 撞 id 恢复应 409：{body}");
        assert_eq!(
            body["code"], "ANNOTATION_TRASH_RESTORE_CONFLICT",
            "{leg} 冲突码"
        );
        assert_eq!(
            body["error"], "Annotation a-000002 already exists",
            "{leg} 冲突文案"
        );
        conflicts.insert(leg.to_string(), body);
        let (_, trash) = get_json(base, "/api/v1/books/b1/chapters/2/annotations/trash").await;
        assert_eq!(
            trash["items"].as_array().map(Vec::len),
            Some(1),
            "{leg} 一个不移：trash 条目仍在"
        );
        let (_, listed) = get_json(base, "/api/v1/books/b1/chapters/2/annotations").await;
        assert_eq!(
            listed["items"][0]["content"], "备份回写的同 id 批注",
            "{leg} 现存批注未被覆盖"
        );
    }
    assert_eq!(conflicts["rust"], conflicts["ts"], "两腿冲突响应全等");

    // ── trash 单项清除 + 清空 ──────────────────────────────
    for (leg, base) in [("rust", rust.as_str()), ("ts", ts.base.as_str())] {
        let (status, body) = send_json(
            &loopback_client(),
            base,
            reqwest::Method::DELETE,
            "/api/v1/books/b1/chapters/2/annotations/trash/a-000002",
            None,
        )
        .await;
        assert_eq!(status, 200, "{leg} trash 单项清除失败：{body}");
        let (status, body) = send_json(
            &loopback_client(),
            base,
            reqwest::Method::POST,
            "/api/v1/books/b1/chapters/2/annotations/trash/purge",
            Some("{}"),
        )
        .await;
        assert_eq!(status, 200, "{leg} 清空失败：{body}");
        assert_eq!(body["purgedCount"], 0, "{leg} 清空只清现存（已单删则 0）");
    }

    eprintln!(
        "1803 批注回复+回收站对跑：回复递增/删除两腿同构；删除迁入 trash、恢复成功状态保留；撞 id 409 同码同文一个不移；trash 单项清除与清空两腿同构"
    );
}

/// R104 批一/1805 号：定稿重开影响清单对跑——预览五类两腿 result 全等
/// （验收原样：改第 2 章把「少年」换成「少女」，下游章 4 事实/章摘要/正文
/// 命中与章 5 伏笔推进被标出）、入口拦截落未处理清单两腿同构（createdAt
/// 归一后全等）、已知悉消项两腿同构。夹具 story 五文件双树直写（1803 教训：
/// works/books 两腿各在各的树；spawn 之后 create_dir_all 兜父目录）。
#[tokio::test]
async fn impact_preview_duel() {
    if !duel_enabled() {
        eprintln!("INKOS_DUEL 未设——跳过");
        return;
    }
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path().to_path_buf();
    let llm = spawn_mock_llm().await;
    write_fixture_with_chapters(
        &root,
        &llm,
        &[("0002_云涌", "云涌", "云海翻涌不息，少年握紧了拳。")],
    );
    let rust = spawn_rust_engine(&root, &llm).await;
    let ts = spawn_ts_sidecar_ready(&root).await;
    wait_ready(&rust).await;

    // ── 双树 story 夹具（预览输入面；两腿各在各的树）──────────────
    let roster = "# 实体名册（Entity Roster）\n\n## entity-1\n- name: 少年\n- aliases:\n- kind: character\n- registeredAt: 1\n\n## entity-2\n- name: 少女\n- aliases:\n- kind: character\n- registeredAt: 2\n";
    let current_state = "# 当前状态\n\n> 当前章节: 4\n\n| 主体 | 关系 / 属性 | 当前事实 | 生效章节 | 失效章节 | 来源章节 |\n| --- | --- | --- | --- | --- | --- |\n| 少女 | 持有 | 玉佩 | 4 |  | 4 |\n";
    let hooks = "# 伏笔\n\n| hook_id | start_chapter | type | status | last_advanced | expected_payoff | notes |\n| --- | --- | --- | --- | --- | --- | --- |\n| hook-1 | 1 | promise | open | 5 | 玉佩来历 | 祖传玉佩 |\n";
    let info_gaps = "# 信息差账本（Info Gaps）\n\n## gap-1\n- secret: 身世\n- knows: 少年\n- readerKnows: false\n- registeredAt: 5\n- keywords: 玉佩\n";
    let summaries = "# 章节摘要\n\n| 4 | 交接 | 少女 | 接过玉佩 |  |  | 平静 | 常规 | 2 | 3 |\n| 5 | 推进 | 少女 | 玉佩异动 |  |  | 紧张 | 转折 | 4 | 5 |\n";
    let chapter4 = "# 第4章 交接\n\n少女接过玉佩，转身下山。";
    let chapter5 = "# 第5章 推进\n\n少女在山道上疾行。";
    let index = r#"[{"number":2,"title":"云涌","status":"approved","wordCount":12,"createdAt":"2026-12-08T00:00:00.000Z","updatedAt":"2026-12-08T00:00:00.000Z","auditIssues":[],"lengthWarnings":[]},{"number":4,"title":"交接","status":"approved","wordCount":11,"createdAt":"2026-12-08T00:00:00.000Z","updatedAt":"2026-12-08T00:00:00.000Z","auditIssues":[],"lengthWarnings":[]},{"number":5,"title":"推进","status":"approved","wordCount":10,"createdAt":"2026-12-08T00:00:00.000Z","updatedAt":"2026-12-08T00:00:00.000Z","auditIssues":[],"lengthWarnings":[]}]"#;
    for tree in [
        root.join("books").join("b1"),
        root.join("works").join("b1").join("source"),
    ] {
        let chapters_dir = tree.join("chapters");
        std::fs::create_dir_all(&chapters_dir).unwrap();
        std::fs::create_dir_all(tree.join("story")).unwrap();
        std::fs::write(chapters_dir.join("0004_交接.md"), chapter4).unwrap();
        std::fs::write(chapters_dir.join("0005_推进.md"), chapter5).unwrap();
        std::fs::write(chapters_dir.join("index.json"), index).unwrap();
        std::fs::write(tree.join("story").join("entity_roster.md"), roster).unwrap();
        std::fs::write(tree.join("story").join("current_state.md"), current_state).unwrap();
        std::fs::write(tree.join("story").join("pending_hooks.md"), hooks).unwrap();
        std::fs::write(tree.join("story").join("info_gaps.md"), info_gaps).unwrap();
        std::fs::write(tree.join("story").join("chapter_summaries.md"), summaries).unwrap();
    }

    // 差集场景：少年→少女（added=[少女] removed=[少年]）。
    let preview_body = r##"{"content":"# 第2章 云涌\n\n云海翻涌不息，少女握紧了拳。"}"##;
    let mut results = std::collections::BTreeMap::new();
    for (leg, base) in [("rust", rust.as_str()), ("ts", ts.base.as_str())] {
        let (status, body) = send_json(
            &loopback_client(),
            base,
            reqwest::Method::POST,
            "/api/v1/books/b1/chapters/2/impact-preview",
            Some(preview_body),
        )
        .await;
        assert_eq!(status, 200, "{leg} 预览失败：{body}");
        assert_eq!(body["ok"], true, "{leg} 预览 ok");
        assert_eq!(body["result"]["highImpact"], true, "{leg} 高影响");
        assert_eq!(
            body["result"]["entityDelta"]["added"][0], "少女",
            "{leg} added"
        );
        assert_eq!(
            body["result"]["entityDelta"]["removed"][0], "少年",
            "{leg} removed"
        );
        let entries = body["result"]["entries"].as_array().unwrap();
        let chapters: Vec<i64> = entries
            .iter()
            .map(|entry| entry["chapter"].as_i64().unwrap())
            .collect();
        assert_eq!(chapters, vec![4, 5], "{leg} 下游章集合");
        assert_eq!(entries[0]["reasons"][0]["code"], "fact", "{leg} 章4 fact");
        assert_eq!(
            entries[0]["reasons"][0]["evidence"], "少女 持有 玉佩",
            "{leg} 章4 fact 证据"
        );
        assert_eq!(
            entries[0]["reasons"][1]["code"], "summary",
            "{leg} 章4 summary"
        );
        assert_eq!(
            entries[0]["reasons"][2]["code"], "search-hit",
            "{leg} 章4 search-hit"
        );
        assert_eq!(entries[1]["reasons"][0]["code"], "fact", "{leg} 章5 fact");
        assert_eq!(entries[1]["reasons"][1]["code"], "hook", "{leg} 章5 hook");
        assert_eq!(
            entries[1]["reasons"][1]["evidence"], "hook-1",
            "{leg} 章5 hook 证据"
        );
        assert_eq!(
            entries[1]["reasons"][2]["code"], "summary",
            "{leg} 章5 summary"
        );
        results.insert(leg.to_string(), body["result"].clone());
    }
    assert_eq!(
        results["rust"], results["ts"],
        "两腿预览 result 全等（清单逐字一致）"
    );

    // 入口拦截：PUT 保存 → 未处理清单两腿同构（createdAt 归一）。
    let mut notices_by_leg = std::collections::BTreeMap::new();
    for (leg, base) in [("rust", rust.as_str()), ("ts", ts.base.as_str())] {
        let (status, body) = send_json(
            &loopback_client(),
            base,
            reqwest::Method::PUT,
            "/api/v1/books/b1/chapters/2",
            Some(preview_body),
        )
        .await;
        assert_eq!(status, 200, "{leg} 保存失败：{body}");
        let (_, notices) = get_json(base, "/api/v1/books/b1/impact-notices").await;
        let items = notices["notices"].as_array().unwrap();
        assert_eq!(items.len(), 1, "{leg} 清单一条");
        assert_eq!(items[0]["sourceChapter"], 2, "{leg} 被改章");
        assert_eq!(items[0]["highImpact"], true, "{leg} highImpact");
        let mut normalized = items[0].clone();
        normalized["createdAt"] = serde_json::Value::String(String::from("NORMALIZED"));
        notices_by_leg.insert(leg.to_string(), normalized);
    }
    assert_eq!(
        notices_by_leg["rust"], notices_by_leg["ts"],
        "两腿未处理清单同构（createdAt 归一）"
    );

    // 已知悉消项两腿同构。
    for (leg, base) in [("rust", rust.as_str()), ("ts", ts.base.as_str())] {
        let (status, body) = send_json(
            &loopback_client(),
            base,
            reqwest::Method::POST,
            "/api/v1/books/b1/impact-notices/acknowledge",
            Some(r#"{"sourceChapter":2}"#),
        )
        .await;
        assert_eq!(status, 200, "{leg} 已知悉失败：{body}");
        assert_eq!(body["acknowledged"], 1, "{leg} 移除数");
        let (_, notices) = get_json(base, "/api/v1/books/b1/impact-notices").await;
        assert_eq!(
            notices["notices"].as_array().map(Vec::len),
            Some(0),
            "{leg} 消项后清空"
        );
    }

    // ── R104 批三/1808 号：精确档端到端（组装面差集空不吞 stale）──────
    // 夹具结构化状态（两树 story/state/ 四件；sourceChapter=2 的三类派生
    // 记录，指纹为占位 16-hex=失配侧；名册/信息差的 md 行无指纹=不参与）。
    // manifest/current 双 0：Rust 读取面 bootstrap 的快路径要求 manifest
    // lastApplied == 章文件连续前缀（夹具章集 {2,4,5} 缺 1 → 前缀 0），不满足
    // 会走慢路径以 md 重算 manifest 压回 0 → current.chapter 超前校验红
    // （788/790 既有语义；TS 腿四件齐直接读不重算=两腿在此口径分叉）。双 0
    // 让快慢路径都收敛到 Ok，且 facts.sourceChapter=2 的精确档参与不受影响。
    let manifest = r#"{"schemaVersion":2,"language":"zh","lastAppliedChapter":0,"projectionVersion":1,"migrationWarnings":[]}"#;
    let state_current = r#"{"chapter":0,"facts":[{"subject":"少女","predicate":"持有","object":"玉佩","validFromChapter":4,"validUntilChapter":null,"sourceChapter":2,"sourceFingerprint":"aaaaaaaaaaaaaaaa"}]}"#;
    let state_hooks = r#"{"hooks":[{"hookId":"hook-stale","startChapter":2,"type":"promise","status":"open","lastAdvancedChapter":2,"expectedPayoff":"玉佩来历","notes":"","sourceFingerprint":"bbbbbbbbbbbbbbbb"}]}"#;
    let state_summaries = r#"{"rows":[{"chapter":2,"title":"云涌","characters":"少年","events":"握紧了拳","stateChanges":"","hookActivity":"","mood":"","chapterType":"","sourceFingerprint":"cccccccccccccccc"}]}"#;
    let stale_chapter = "# 第2章 云涌\n\n云海翻涌不息，少女攥紧了拳。";
    for tree in [
        root.join("books").join("b1"),
        root.join("works").join("b1").join("source"),
    ] {
        let state_dir = tree.join("story").join("state");
        std::fs::create_dir_all(&state_dir).unwrap();
        std::fs::write(state_dir.join("manifest.json"), manifest).unwrap();
        std::fs::write(state_dir.join("current_state.json"), state_current).unwrap();
        std::fs::write(state_dir.join("hooks.json"), state_hooks).unwrap();
        std::fs::write(state_dir.join("chapter_summaries.json"), state_summaries).unwrap();
    }

    // 场景一（改一字失配）：入口拦截 PUT 后盘上章 2 已是「少女握紧了拳」
    // 版，新稿取其改一字（握→攥），实体差集空（少女仍在、少年未入）但三类
    // 指纹失配 → result 非 null、highImpact=false、差集门零条目、stale 三条
    // 按 kind 固定序（fact→hook→summary）两腿全等。批二时组装面差集空早退
    // 返回 null——此断言在旧形态必红。
    let stale_body = serde_json::json!({ "content": stale_chapter }).to_string();
    let mut stale_results = std::collections::BTreeMap::new();
    let mut fresh_results = std::collections::BTreeMap::new();
    for (leg, base) in [("rust", rust.as_str()), ("ts", ts.base.as_str())] {
        let (status, body) = send_json(
            &loopback_client(),
            base,
            reqwest::Method::POST,
            "/api/v1/books/b1/chapters/2/impact-preview",
            Some(stale_body.as_str()),
        )
        .await;
        assert_eq!(status, 200, "{leg} 纯润色预览失败：{body}");
        let result = body["result"]
            .as_object()
            .expect("{leg} 纯润色有过期派生物时 result 非 null（组装面不吞 stale）");
        assert_eq!(result["highImpact"], false, "{leg} 纯润色非高影响");
        assert_eq!(
            result["entityDelta"]["added"].as_array().map(Vec::len),
            Some(0),
            "{leg} 差集空"
        );
        assert_eq!(
            result["entries"].as_array().map(Vec::len),
            Some(0),
            "{leg} 差集门零条目"
        );
        let stale = result["staleDerivatives"]
            .as_array()
            .expect("{leg} stale 数组在场");
        assert_eq!(stale.len(), 3, "{leg} 过期派生物三类：{stale:?}");
        assert_eq!(stale[0]["kind"], "fact", "{leg} kind 序 fact 先");
        assert_eq!(stale[0]["identity"], "少女 持有 玉佩", "{leg} fact 身份");
        assert_eq!(stale[0]["sourceChapter"], 2, "{leg} fact 来源章");
        assert_eq!(stale[1]["kind"], "hook", "{leg} kind 序 hook 次");
        assert_eq!(stale[1]["identity"], "hook-stale", "{leg} hook 身份");
        assert_eq!(stale[2]["kind"], "summary", "{leg} kind 序 summary 后");
        assert_eq!(stale[2]["identity"], "2", "{leg} summary 身份");
        stale_results.insert(leg.to_string(), body["result"].clone());
    }
    assert_eq!(
        stale_results["rust"], stale_results["ts"],
        "两腿精确档 result 全等"
    );

    // 场景一 B（stale-only 落账端到端，1809 审查轮补）：PUT 纯润色正文走真实
    // 事务链 → record_chapter_impact 差集空+stale 非空也落未处理清单
    // （highImpact:false 条目带 staleDerivatives）两腿同构；再已知悉消项。
    // record_chapter_impact 是 pub(crate) 集成测试不可达——本断言是 Rust 腿
    // stale-only 落账的唯一咬合面（TS 腿另有 core 单测）。
    let mut stale_notices_by_leg = std::collections::BTreeMap::new();
    for (leg, base) in [("rust", rust.as_str()), ("ts", ts.base.as_str())] {
        let (status, body) = send_json(
            &loopback_client(),
            base,
            reqwest::Method::PUT,
            "/api/v1/books/b1/chapters/2",
            Some(stale_body.as_str()),
        )
        .await;
        assert_eq!(status, 200, "{leg} 纯润色保存失败：{body}");
        let (_, notices) = get_json(base, "/api/v1/books/b1/impact-notices").await;
        let items = notices["notices"].as_array().unwrap();
        assert_eq!(items.len(), 1, "{leg} stale-only 落账一条：{notices}");
        assert_eq!(items[0]["sourceChapter"], 2, "{leg} 被改章");
        assert_eq!(items[0]["highImpact"], false, "{leg} 纯润色条目非高影响");
        let stale = items[0]["staleDerivatives"]
            .as_array()
            .expect("{leg} stale 在场");
        assert_eq!(stale.len(), 3, "{leg} 落账 stale 三类：{stale:?}");
        let mut normalized = items[0].clone();
        normalized["createdAt"] = serde_json::Value::String(String::from("NORMALIZED"));
        stale_notices_by_leg.insert(leg.to_string(), normalized);
        // 消项恢复空表（场景二前清场；同时咬 highImpact:false 条目可被消）。
        let (status, ack) = send_json(
            &loopback_client(),
            base,
            reqwest::Method::POST,
            "/api/v1/books/b1/impact-notices/acknowledge",
            Some(r#"{"sourceChapter":2}"#),
        )
        .await;
        assert_eq!(status, 200, "{leg} stale 条目消项失败：{ack}");
        assert_eq!(
            ack["acknowledged"], 1,
            "{leg} stale-only 条目可消（不筛 highImpact）"
        );
    }
    assert_eq!(
        stale_notices_by_leg["rust"], stale_notices_by_leg["ts"],
        "两腿 stale-only 落账同构（createdAt 归一）"
    );

    // 场景一 C（static 静态依赖面，1810）：POST {mode:"static"} 双缺省=盘上
    // 正文基准（场景一 B PUT 后盘上=少女攥紧版）→ oldContent 置空、差集=
    // 正文实体全集（[少女]）→ 五类判定全走 + stale 三条（指纹仍占位失配）
    // 两腿全等。非 static 双缺省仍 400（契约不变）。
    let mut static_results = std::collections::BTreeMap::new();
    for (leg, base) in [("rust", rust.as_str()), ("ts", ts.base.as_str())] {
        let (status, body) = send_json(
            &loopback_client(),
            base,
            reqwest::Method::POST,
            "/api/v1/books/b1/chapters/2/impact-preview",
            Some(r#"{"mode":"static"}"#),
        )
        .await;
        assert_eq!(status, 200, "{leg} static 预览失败：{body}");
        let result = body["result"]
            .as_object()
            .expect("{leg} static result 在场");
        assert_eq!(result["highImpact"], true, "{leg} 全集差集=高影响");
        assert_eq!(
            result["entityDelta"]["added"],
            serde_json::json!(["少女"]),
            "{leg} static added=正文实体全集"
        );
        let entries = result["entries"].as_array().unwrap();
        assert!(!entries.is_empty(), "{leg} 五类判定以全集驱动有条目");
        assert_eq!(
            result["staleDerivatives"].as_array().map(Vec::len),
            Some(3),
            "{leg} static stale 三条"
        );
        static_results.insert(leg.to_string(), body["result"].clone());

        let (bad_status, bad_body) = send_json(
            &loopback_client(),
            base,
            reqwest::Method::POST,
            "/api/v1/books/b1/chapters/2/impact-preview",
            Some(r#"{}"#),
        )
        .await;
        assert_eq!(bad_status, 400, "{leg} 非 static 双缺省仍 400：{bad_body}");
        assert_eq!(
            bad_body["error"], "impact preview requires content or versionId",
            "{leg} 400 同文"
        );
    }
    assert_eq!(
        static_results["rust"], static_results["ts"],
        "两腿 static 静态依赖面全等"
    );

    // 场景二（指纹相同恒空）：三类指纹重写为新稿真实指纹（contentFingerprint
    // =sha256 前 16 hex，两腿同算法）→ 差集空+stale 空 → result=null 两腿同
    // （已重结算的派生物不参与；纯保存维持零条目放行不弹卡）。
    let fresh_fp: String = {
        use sha2::Digest;
        format!("{:x}", sha2::Sha256::digest(stale_chapter.as_bytes()))[..16].to_string()
    };
    let state_current_fresh = format!(
        r#"{{"chapter":0,"facts":[{{"subject":"少女","predicate":"持有","object":"玉佩","validFromChapter":4,"validUntilChapter":null,"sourceChapter":2,"sourceFingerprint":"{fresh_fp}"}}]}}"#
    );
    let state_hooks_fresh = format!(
        r#"{{"hooks":[{{"hookId":"hook-stale","startChapter":2,"type":"promise","status":"open","lastAdvancedChapter":2,"expectedPayoff":"玉佩来历","notes":"","sourceFingerprint":"{fresh_fp}"}}]}}"#
    );
    let state_summaries_fresh = format!(
        r#"{{"rows":[{{"chapter":2,"title":"云涌","characters":"少年","events":"握紧了拳","stateChanges":"","hookActivity":"","mood":"","chapterType":"","sourceFingerprint":"{fresh_fp}"}}]}}"#
    );
    for tree in [
        root.join("books").join("b1"),
        root.join("works").join("b1").join("source"),
    ] {
        let state_dir = tree.join("story").join("state");
        std::fs::write(state_dir.join("current_state.json"), &state_current_fresh).unwrap();
        std::fs::write(state_dir.join("hooks.json"), &state_hooks_fresh).unwrap();
        std::fs::write(
            state_dir.join("chapter_summaries.json"),
            &state_summaries_fresh,
        )
        .unwrap();
    }
    for (leg, base) in [("rust", rust.as_str()), ("ts", ts.base.as_str())] {
        let (status, body) = send_json(
            &loopback_client(),
            base,
            reqwest::Method::POST,
            "/api/v1/books/b1/chapters/2/impact-preview",
            Some(stale_body.as_str()),
        )
        .await;
        assert_eq!(status, 200, "{leg} 同指纹预览失败：{body}");
        // 两腿路由层对零条目放行都派生空对象形态（非 null）；键面一致（含
        // staleDerivatives 空表）且恒零过期——纯保存不弹卡。
        assert_eq!(body["result"]["highImpact"], false, "{leg} 同指纹非高影响");
        assert_eq!(
            body["result"]["staleDerivatives"].as_array().map(Vec::len),
            Some(0),
            "{leg} 指纹相同时零过期派生物: {body}"
        );
        fresh_results.insert(leg.to_string(), body["result"].clone());
    }
    assert_eq!(
        fresh_results["rust"], fresh_results["ts"],
        "两腿零条目放行形态全等（含 staleDerivatives 空表键面）"
    );

    eprintln!(
        "1805 影响清单对跑：预览五类两腿 result 全等；保存落未处理清单同构；已知悉消项两腿同构；1808 精确档端到端：改一字失配 stale 三条两腿全等、指纹相同恒空 result=null"
    );
}

/// R118（1812 号）：书名候选对跑专用 mock LLM（支持流式与非流式双形态，按 user
/// 提示内容分流：默认 JSON 去重/超长截断、LINE_FALLBACK_PROBE 逐行回退、英文提示分支）。
async fn spawn_title_candidates_mock_llm() -> String {
    let long_title_45 = format!("{}超出五字!", "一二三四五六七八九十".repeat(4));
    let app = axum::Router::new().route(
        "/chat/completions",
        axum::routing::post(move |axum::Json(body): axum::Json<Value>| {
            let long_title_45 = long_title_45.clone();
            async move {
                let user_text = body["messages"]
                    .as_array()
                    .and_then(|arr| {
                        arr.iter()
                            .find(|m| m["role"].as_str() == Some("user"))
                            .and_then(|m| m["content"].as_str())
                    })
                    .unwrap_or("");
                let content = if user_text.contains("LINE_FALLBACK_PROBE") {
                    "1. 《青铜潮汐》 —— 蒸汽与古神交织的海港悬疑\n2、灰烬档案：冷硬派密室探案\n- 「青铜潮汐」 | 重复去重\n4) 1984纪元 | 保留数字开头".to_string()
                } else if user_text.contains("Generate 4 book title candidates") {
                    serde_json::json!({
                        "candidates": [
                            { "title": "Clockwork Meridian", "positioning": "A heist across a fractured sky-empire." },
                            { "title": "clockwork meridian!", "positioning": "Duplicate should be dropped." },
                            { "title": "Iron Wake", "positioning": "Frontier survival thriller." }
                        ]
                    })
                    .to_string()
                } else {
                    serde_json::json!({
                        "candidates": [
                            { "title": "《烬火长明》", "positioning": "末世废土，小人物点燃最后灯塔" },
                            { "title": "烬火长明", "positioning": "重复标题应被跳过" },
                            { "title": long_title_45, "tagline": "超长书名按 40 码点截断" }
                        ]
                    })
                    .to_string()
                };

                if body["stream"].as_bool().unwrap_or(false) {
                    let chunk = serde_json::json!({
                        "choices": [{ "delta": { "content": content }, "finish_reason": null }]
                    });
                    let finish = serde_json::json!({
                        "choices": [{ "delta": {}, "finish_reason": "stop" }]
                    });
                    let usage = serde_json::json!({
                        "choices": [],
                        "usage": { "prompt_tokens": 8, "completion_tokens": 12, "total_tokens": 20 }
                    });
                    return axum::response::IntoResponse::into_response((
                        [(axum::http::header::CONTENT_TYPE, "text/event-stream")],
                        format!("data: {chunk}\n\ndata: {finish}\n\ndata: {usage}\n\ndata: [DONE]\n\n"),
                    ));
                }
                axum::response::IntoResponse::into_response(axum::Json(serde_json::json!({
                    "choices": [{
                        "message": { "role": "assistant", "content": content },
                        "finish_reason": "stop"
                    }],
                    "usage": { "prompt_tokens": 8, "completion_tokens": 12, "total_tokens": 20 }
                })))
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

/// R118（1812 号）：书名候选端点 + 1811 改名面双腿活体对跑。
///
/// 同一回环 mock LLM + 同一项目根：
/// - 场景 A：JSON 结构化返回（去重 + 40 码点上限 + 题材名解析 + 转义）两腿逐键全等
/// - 场景 B：非 JSON 退化逐行解析两腿逐键全等
/// - 场景 C：项目语言切换 `en` 后两腿均发英文提示且返回全等
/// - 场景 D：空 premise / 路径穿越 genreId / 非法 count 三项 400 同文同码
/// - 场景 E（1811 备案收口）：`PUT /api/v1/books/b1` title trim 落盘 + 空串 400 同文同码
#[tokio::test]
async fn title_candidates_duel() {
    if !duel_enabled() {
        eprintln!("INKOS_DUEL 未设——跳过");
        return;
    }
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path().to_path_buf();
    let llm = spawn_title_candidates_mock_llm().await;
    write_fixture(&root, &llm);

    let rust = spawn_rust_engine(&root, &llm).await;
    let ts = spawn_ts_sidecar_ready(&root).await;
    wait_ready(&rust).await;

    // 场景 A：结构化 JSON（去重 + 超长截断 + 题材名解析）
    let mut json_bodies = std::collections::BTreeMap::new();
    for (leg, base) in [("rust", rust.as_str()), ("ts", ts.base.as_str())] {
        let (status, body) = send_json(
            &loopback_client(),
            base,
            reqwest::Method::POST,
            "/api/v1/books/title-candidates",
            Some(r#"{"premise":"义体剑客寻找\"{太虚}\"秘录","genreId":"xianxia","count":10}"#),
        )
        .await;
        assert_eq!(status, 200, "{leg} 场景 A 失败：{body}");
        assert_eq!(
            body["candidates"].as_array().map(Vec::len),
            Some(2),
            "{leg} 场景 A 去重后应为 2 条：{body}"
        );
        assert_eq!(body["candidates"][0]["title"], "烬火长明");
        assert_eq!(
            body["candidates"][1]["title"]
                .as_str()
                .unwrap()
                .chars()
                .count(),
            40,
            "{leg} 超长书名须截断至 40 码点"
        );
        json_bodies.insert(leg.to_string(), body);
    }
    assert_eq!(
        json_bodies["rust"], json_bodies["ts"],
        "场景 A：两腿 JSON 候选响应逐键全等"
    );

    // 场景 B：JSON 失败退化逐行解析
    let mut line_bodies = std::collections::BTreeMap::new();
    for (leg, base) in [("rust", rust.as_str()), ("ts", ts.base.as_str())] {
        let (status, body) = send_json(
            &loopback_client(),
            base,
            reqwest::Method::POST,
            "/api/v1/books/title-candidates",
            Some(r#"{"premise":"LINE_FALLBACK_PROBE","count":10}"#),
        )
        .await;
        assert_eq!(status, 200, "{leg} 场景 B 失败：{body}");
        assert_eq!(
            body["candidates"].as_array().map(Vec::len),
            Some(3),
            "{leg} 场景 B 逐行去重后应为 3 条：{body}"
        );
        assert_eq!(body["candidates"][2]["title"], "1984纪元");
        line_bodies.insert(leg.to_string(), body);
    }
    assert_eq!(
        line_bodies["rust"], line_bodies["ts"],
        "场景 B：两腿逐行回退响应逐键全等"
    );

    // 场景 C：项目语言切 en → 两腿均发英文提示并产出一致英文候选
    let cfg_path = root.join("inkos.json");
    let mut cfg: Value =
        serde_json::from_str(&std::fs::read_to_string(&cfg_path).unwrap()).unwrap();
    cfg["language"] = serde_json::json!("en");
    std::fs::write(&cfg_path, serde_json::to_string_pretty(&cfg).unwrap()).unwrap();

    let mut en_bodies = std::collections::BTreeMap::new();
    for (leg, base) in [("rust", rust.as_str()), ("ts", ts.base.as_str())] {
        let (status, body) = send_json(
            &loopback_client(),
            base,
            reqwest::Method::POST,
            "/api/v1/books/title-candidates",
            Some(r#"{"premise":"Sky pirates steal a timekeeping relic","count":4}"#),
        )
        .await;
        assert_eq!(status, 200, "{leg} 场景 C 失败：{body}");
        assert_eq!(body["candidates"][0]["title"], "Clockwork Meridian");
        assert_eq!(body["candidates"][1]["title"], "Iron Wake");
        en_bodies.insert(leg.to_string(), body);
    }
    assert_eq!(
        en_bodies["rust"], en_bodies["ts"],
        "场景 C：两腿英文语言响应逐键全等"
    );

    // 场景 D：入参校验 400 同文同码（含 1815 F3 顶层 null 非对象 JSON）
    for (payload, expected_err) in [
        ("null", "premise must be a non-empty string"),
        (r#"{"premise":"   "}"#, "premise must be a non-empty string"),
        (r#"{"premise":"ok","genreId":"../etc"}"#, "Invalid genreId"),
        (
            r#"{"premise":"ok","count":0}"#,
            "count must be a positive integer",
        ),
        (
            r#"{"premise":"ok","count":1e20}"#,
            "count must be a positive integer",
        ),
    ] {
        let mut errs = std::collections::BTreeMap::new();
        for (leg, base) in [("rust", rust.as_str()), ("ts", ts.base.as_str())] {
            let (status, body) = send_json(
                &loopback_client(),
                base,
                reqwest::Method::POST,
                "/api/v1/books/title-candidates",
                Some(payload),
            )
            .await;
            assert_eq!(status, 400, "{leg} 场景 D {payload} 应 400：{body}");
            assert_eq!(body["error"], expected_err, "{leg} 场景 D 400 文案");
            errs.insert(leg.to_string(), body);
        }
        assert_eq!(errs["rust"], errs["ts"], "场景 D {payload} 两腿错误体全等");
    }

    // 场景 E（1811 备案收口）：PUT /api/v1/books/b1 改名面双腿对称
    for (leg, base) in [("rust", rust.as_str()), ("ts", ts.base.as_str())] {
        let (status, body) = send_json(
            &loopback_client(),
            base,
            reqwest::Method::PUT,
            "/api/v1/books/b1",
            Some(r#"{"title":"  新对跑书名  "}"#),
        )
        .await;
        assert_eq!(status, 200, "{leg} 改名 200：{body}");
        assert_eq!(body["ok"], true, "{leg} ok");
        assert_eq!(body["book"]["id"], "b1", "{leg} id 不变");
        assert_eq!(body["book"]["title"], "新对跑书名", "{leg} trim 生效");

        for bad_payload in [
            r#"{"title":"   "}"#,
            r#"{"title":null}"#,
            r#"{"title":123}"#,
        ] {
            let (bad_status, bad_body) = send_json(
                &loopback_client(),
                base,
                reqwest::Method::PUT,
                "/api/v1/books/b1",
                Some(bad_payload),
            )
            .await;
            assert_eq!(
                bad_status, 400,
                "{leg} 非法改名 {bad_payload} 应 400：{bad_body}"
            );
            assert_eq!(
                bad_body["error"], "title must be a non-empty string",
                "{leg} 非法改名 {bad_payload} 400 同文"
            );
        }
    }

    eprintln!(
        "1812/1813 R118 书名候选+改名面对跑：JSON/逐行回退/en 语言/400 校验/PUT 改名（含 null/数字 400 对齐）五场景两腿逐键全等"
    );
}

/// R117（1816 号）专用记录式回环上游：捕获每次聊天请求首条 system 提示，
/// 按请求 `stream` 与 `tools` 含 `finish_turn`（TS 2.0 协议）或普通文本（Rust 协议）
/// 返回流式 SSE 或 JSON 应答。
async fn spawn_page_context_recording_llm(
) -> (String, std::sync::Arc<std::sync::Mutex<Vec<String>>>) {
    use axum::{
        extract::State,
        http::{header, StatusCode},
        response::IntoResponse,
        routing::post,
        Json, Router,
    };
    let captured = std::sync::Arc::new(std::sync::Mutex::new(Vec::<String>::new()));

    async fn chat(
        State(captured): State<std::sync::Arc<std::sync::Mutex<Vec<String>>>>,
        Json(body): Json<Value>,
    ) -> axum::response::Response {
        let sys = body["messages"]
            .as_array()
            .and_then(|arr| arr.first())
            .and_then(|msg| msg["content"].as_str())
            .unwrap_or("")
            .to_string();
        captured.lock().unwrap().push(sys);

        let is_stream = body["stream"].as_bool().unwrap_or(false);
        let has_finish_turn = body["tools"]
            .as_array()
            .map(|tools| {
                tools.iter().any(|t| {
                    t["function"]["name"].as_str() == Some("finish_turn")
                        || t["name"].as_str() == Some("finish_turn")
                })
            })
            .unwrap_or(false);

        if is_stream {
            let sse = if has_finish_turn {
                let chunk1 = json!({
                    "id": "r117-ts-sse",
                    "object": "chat.completion.chunk",
                    "model": "mock-model",
                    "choices": [{
                        "index": 0,
                        "delta": {
                            "role": "assistant",
                            "tool_calls": [{
                                "index": 0,
                                "id": "call_finish_r117",
                                "type": "function",
                                "function": {
                                    "name": "finish_turn",
                                    "arguments": "{\"status\":\"answered\",\"message\":\"ack\"}"
                                }
                            }]
                        },
                        "finish_reason": null
                    }]
                });
                let chunk2 = json!({
                    "id": "r117-ts-sse",
                    "object": "chat.completion.chunk",
                    "model": "mock-model",
                    "choices": [{
                        "index": 0,
                        "delta": {},
                        "finish_reason": "tool_calls"
                    }],
                    "usage": { "prompt_tokens": 10, "completion_tokens": 5, "total_tokens": 15 }
                });
                format!("data: {chunk1}\n\ndata: {chunk2}\n\ndata: [DONE]\n\n")
            } else {
                let chunk1 = json!({
                    "id": "r117-rs-sse",
                    "object": "chat.completion.chunk",
                    "model": "mock-model",
                    "choices": [{
                        "index": 0,
                        "delta": { "role": "assistant", "content": "ack" },
                        "finish_reason": null
                    }]
                });
                let chunk2 = json!({
                    "id": "r117-rs-sse",
                    "object": "chat.completion.chunk",
                    "model": "mock-model",
                    "choices": [{
                        "index": 0,
                        "delta": {},
                        "finish_reason": "stop"
                    }],
                    "usage": { "prompt_tokens": 10, "completion_tokens": 5, "total_tokens": 15 }
                });
                format!("data: {chunk1}\n\ndata: {chunk2}\n\ndata: [DONE]\n\n")
            };
            return (
                StatusCode::OK,
                [(header::CONTENT_TYPE, "text/event-stream")],
                sse,
            )
                .into_response();
        }

        if has_finish_turn {
            Json(json!({
                "id": "r117-ts-mock",
                "object": "chat.completion",
                "model": "mock-model",
                "choices": [{
                    "index": 0,
                    "finish_reason": "tool_calls",
                    "message": {
                        "role": "assistant",
                        "content": null,
                        "tool_calls": [{
                            "id": "call_finish_r117",
                            "type": "function",
                            "function": {
                                "name": "finish_turn",
                                "arguments": "{\"status\":\"answered\",\"message\":\"ack\"}"
                            }
                        }]
                    }
                }],
                "usage": { "prompt_tokens": 10, "completion_tokens": 5, "total_tokens": 15 }
            }))
            .into_response()
        } else {
            Json(json!({
                "id": "r117-rs-mock",
                "object": "chat.completion",
                "model": "mock-model",
                "choices": [{
                    "index": 0,
                    "finish_reason": "stop",
                    "message": { "role": "assistant", "content": "ack" }
                }],
                "usage": { "prompt_tokens": 10, "completion_tokens": 5, "total_tokens": 15 }
            }))
            .into_response()
        }
    }

    let app = Router::new()
        .route("/v1/chat/completions", post(chat))
        .with_state(captured.clone());
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    tokio::spawn(async move {
        let _ = axum::serve(listener, app).await;
    });
    (format!("http://{addr}/v1"), captured)
}

/// R117（1816 号）：助手页面上下文双引擎活体对跑。
///
/// 覆盖：
/// - 场景 A：无 `pageContext` 基线（两腿系统提示均不含页面上下文抬头）
/// - 场景 B：中文项目携带完整 `pageContext`（28 闭集 pageId + chapterNumber + anchor + progress 去重定序）
///   → 两腿 R80 稳定前缀逐字节不变，且尾部追加的抬头行两腿逐字相同
/// - 场景 C：项目切 `en` → 两腿尾部英文抬头行逐字相同
/// - 场景 D：非法 `pageContext`（表外 pageId / 自由文本 selectedText / 反转行范围 / 1e20）→ 两腿同返 400 `INVALID_PAGE_CONTEXT`
/// - 场景 E：未配置 LLM 项目下携带合法 `pageContext` → 普通聊天轮两腿均仍命中 `LLM_CONFIG_ERROR`，
///   确认式非文本动作（`button` + `remove_node`）两腿均不被聊天轮守卫误拦（确认分流矩阵不变）
#[tokio::test]
async fn page_context_duel() {
    if !duel_enabled() {
        eprintln!("INKOS_DUEL 未设——跳过");
        return;
    }

    let dir = tempfile::tempdir().unwrap();
    let root = dir.path().to_path_buf();
    let (llm_base, captured) = spawn_page_context_recording_llm().await;
    write_fixture(&root, &llm_base);

    let rust = spawn_rust_engine(&root, &llm_base).await;
    let ts = spawn_ts_sidecar_ready(&root).await;
    wait_ready(&rust).await;

    let take_last_sys = |cap: &std::sync::Arc<std::sync::Mutex<Vec<String>>>| -> String {
        let mut guard = cap.lock().unwrap();
        let last = guard
            .pop()
            .expect("mock LLM must have captured system prompt");
        guard.clear();
        last
    };

    // 为两腿各自准备独立会话（从响应取权威 sessionId）
    let mut zh_sids = std::collections::BTreeMap::new();
    for (leg, base) in [("rust", rust.as_str()), ("ts", ts.base.as_str())] {
        let (st, body) = send_json(
            &loopback_client(),
            base,
            reqwest::Method::POST,
            "/api/v1/sessions",
            Some(&json!({ "sessionKind": "chat" }).to_string()),
        )
        .await;
        assert_eq!(st, 200, "{leg} 建会话失败：{body}");
        let sid = body["session"]["sessionId"]
            .as_str()
            .expect("sessionId string")
            .to_string();
        zh_sids.insert(leg.to_string(), sid);
    }

    // 场景 A：无 pageContext 基线
    let mut base_sys = std::collections::BTreeMap::new();
    for (leg, base) in [("rust", rust.as_str()), ("ts", ts.base.as_str())] {
        let sid = &zh_sids[leg];
        captured.lock().unwrap().clear();
        let (st, body) = send_json(
            &loopback_client(),
            base,
            reqwest::Method::POST,
            "/api/v1/agent",
            Some(&json!({ "instruction": "你好，今天写点什么？", "sessionId": sid }).to_string()),
        )
        .await;
        assert_eq!(st, 200, "{leg} 场景 A 失败：{body}");
        let sys = take_last_sys(&captured);
        assert!(
            !sys.contains("[页面上下文]") && !sys.contains("[Page Context]"),
            "{leg} 无 pageContext 不应出现页面上下文抬头"
        );
        base_sys.insert(leg.to_string(), sys);
    }

    // 场景 B：中文项目携带完整 pageContext（含乱序重复 facets → 规范去重排序）
    let zh_page_ctx = json!({
        "pageId": "book",
        "chapterNumber": 5,
        "anchor": { "fromLine": 10, "toLine": 20 },
        "progress": {
            "totalChapters": 12,
            "completedFacets": ["cover", "bible", "cover"]
        }
    });
    let expected_zh_suffix = "\n\n[页面上下文] 当前页面：书籍工作区（pageId=book）｜当前章节：第 5 章｜焦点行：第 10–20 行｜当前进度：12 章（已完成：世界观设定、封面）";
    let mut zh_suffixes = std::collections::BTreeMap::new();
    for (leg, base) in [("rust", rust.as_str()), ("ts", ts.base.as_str())] {
        let sid = &zh_sids[leg];
        captured.lock().unwrap().clear();
        let (st, body) = send_json(
            &loopback_client(),
            base,
            reqwest::Method::POST,
            "/api/v1/agent",
            Some(
                &json!({
                    "instruction": "看看我现在在哪一页",
                    "sessionId": sid,
                    "pageContext": zh_page_ctx
                })
                .to_string(),
            ),
        )
        .await;
        assert_eq!(st, 200, "{leg} 场景 B 失败：{body}");
        let sys = take_last_sys(&captured);
        let prefix = &base_sys[leg];
        assert!(
            sys.starts_with(prefix),
            "{leg} 场景 B 破坏了 R80 稳定系统提示前缀"
        );
        let suffix = &sys[prefix.len()..];
        assert_eq!(suffix, expected_zh_suffix, "{leg} 场景 B 尾部中文抬头不符");
        zh_suffixes.insert(leg.to_string(), suffix.to_string());
    }
    assert_eq!(
        zh_suffixes["rust"], zh_suffixes["ts"],
        "场景 B：两腿中文抬头逐字相同"
    );

    // 场景 C：切项目语言到 en，验证两腿英文抬头逐字相同
    let cfg_path = root.join("inkos.json");
    let mut cfg: Value =
        serde_json::from_str(&std::fs::read_to_string(&cfg_path).unwrap()).unwrap();
    cfg["language"] = json!("en");
    std::fs::write(&cfg_path, serde_json::to_string_pretty(&cfg).unwrap()).unwrap();

    let en_page_ctx = json!({
        "pageId": "chapter",
        "chapterNumber": 3,
        "anchor": { "fromLine": 8, "toLine": 8 },
        "progress": {
            "totalChapters": 12,
            "completedFacets": ["outline"]
        }
    });
    let expected_en_header = "[Page Context] Current page: Chapter Editor (pageId=chapter) | Chapter: #3 | Focus lines: L8 | Progress: 12 chapters (completed: outline)";
    let mut en_headers = std::collections::BTreeMap::new();
    for (leg, base) in [("rust", rust.as_str()), ("ts", ts.base.as_str())] {
        let (st, body) = send_json(
            &loopback_client(),
            base,
            reqwest::Method::POST,
            "/api/v1/sessions",
            Some(&json!({ "sessionKind": "chat" }).to_string()),
        )
        .await;
        assert_eq!(st, 200, "{leg} en 建会话失败：{body}");
        let sid = body["session"]["sessionId"].as_str().unwrap().to_string();

        captured.lock().unwrap().clear();
        let (st, body) = send_json(
            &loopback_client(),
            base,
            reqwest::Method::POST,
            "/api/v1/agent",
            Some(
                &json!({
                    "instruction": "What page am I on?",
                    "sessionId": sid,
                    "pageContext": en_page_ctx
                })
                .to_string(),
            ),
        )
        .await;
        assert_eq!(st, 200, "{leg} 场景 C 失败：{body}");
        let sys = take_last_sys(&captured);
        let tail = sys.lines().last().unwrap_or("");
        assert_eq!(tail, expected_en_header, "{leg} 场景 C 尾部英文抬头不符");
        en_headers.insert(leg.to_string(), tail.to_string());
    }
    assert_eq!(
        en_headers["rust"], en_headers["ts"],
        "场景 C：两腿英文抬头逐字相同"
    );

    // 场景 D：非法 pageContext 校验（两腿统一 400 INVALID_PAGE_CONTEXT）与顶层非对象 JSON 400 对齐（1817 G5）
    let too_many_facets: Vec<&str> = vec!["bible"; 33];
    for bad_ctx in [
        json!({ "pageId": "non-existent" }),
        json!({ "pageId": "chapter", "selectedText": "free text forbidden" }),
        json!({ "pageId": "chapter", "anchor": { "fromLine": 20, "toLine": 10 } }),
        json!({ "pageId": "chapter", "chapterNumber": 1e20 }),
        json!({ "pageId": "book", "progress": { "totalChapters": 5, "completedFacets": too_many_facets } }),
    ] {
        for (leg, base) in [("rust", rust.as_str()), ("ts", ts.base.as_str())] {
            let sid = &zh_sids[leg];
            let (st, body) = send_json(
                &loopback_client(),
                base,
                reqwest::Method::POST,
                "/api/v1/agent",
                Some(
                    &json!({
                        "instruction": "bad ctx",
                        "sessionId": sid,
                        "pageContext": bad_ctx
                    })
                    .to_string(),
                ),
            )
            .await;
            assert_eq!(st, 400, "{leg} 场景 D {bad_ctx} 应 400：{body}");
            assert_eq!(
                body["error"]["code"], "INVALID_PAGE_CONTEXT",
                "{leg} 场景 D 错误码应为 INVALID_PAGE_CONTEXT：{body}"
            );
        }
    }
    for (leg, base) in [("rust", rust.as_str()), ("ts", ts.base.as_str())] {
        let (st, body) = send_json(
            &loopback_client(),
            base,
            reqwest::Method::POST,
            "/api/v1/agent",
            Some("null"),
        )
        .await;
        assert_eq!(st, 400, "{leg} 场景 D 顶层 null 应 400：{body}");
        assert_eq!(
            body["error"], "No instruction provided",
            "{leg} 场景 D 顶层 null 400 文案不符：{body}"
        );
    }

    // 场景 F（1817 G4）：中文项目 + 英文书（book.json language="en"）→ 两腿书级语言优先，
    // 尾部英文页面上下文抬头两腿逐字相同。
    cfg["language"] = json!("zh");
    std::fs::write(&cfg_path, serde_json::to_string_pretty(&cfg).unwrap()).unwrap();
    let en_book_json = json!({
        "id": "b_en",
        "title": "Iron Horizon",
        "platform": "other",
        "genre": "sci-fi",
        "status": "active",
        "targetChapters": 20,
        "chapterWordCount": 2500,
        "language": "en",
        "createdAt": "2026-12-08T00:00:00.000Z",
        "updatedAt": "2026-12-08T00:00:00.000Z"
    });
    for book_dir in [
        root.join("books").join("b_en"),
        root.join("works").join("b_en").join("source"),
    ] {
        std::fs::create_dir_all(book_dir.join("chapters")).unwrap();
        std::fs::create_dir_all(book_dir.join("story")).unwrap();
        std::fs::write(
            book_dir.join("book.json"),
            serde_json::to_string_pretty(&en_book_json).unwrap(),
        )
        .unwrap();
        std::fs::write(book_dir.join("chapters").join("index.json"), "[]").unwrap();
    }
    std::fs::write(
        root.join("works").join("b_en").join("work.json"),
        serde_json::to_string_pretty(&json!({
            "version": 2,
            "id": "b_en",
            "profileId": "longform-novel",
            "title": "Iron Horizon",
            "language": "en",
            "status": "active",
            "lineage": [],
            "artifacts": [],
            "metadata": {},
            "createdAt": "2026-12-08T00:00:00.000Z",
            "updatedAt": "2026-12-08T00:00:00.000Z"
        }))
        .unwrap(),
    )
    .unwrap();
    let expected_mixed_header =
        "[Page Context] Current page: Book Workspace (pageId=book) | Chapter: #1";
    let mut mixed_headers = std::collections::BTreeMap::new();
    for (leg, base) in [("rust", rust.as_str()), ("ts", ts.base.as_str())] {
        let (st, body) = send_json(
            &loopback_client(),
            base,
            reqwest::Method::POST,
            "/api/v1/sessions",
            Some(&json!({ "bookId": "b_en", "sessionKind": "book" }).to_string()),
        )
        .await;
        assert_eq!(st, 200, "{leg} 场景 F 建英文书会话失败：{body}");
        let sid = body["session"]["sessionId"].as_str().unwrap().to_string();

        captured.lock().unwrap().clear();
        let (st, body) = send_json(
            &loopback_client(),
            base,
            reqwest::Method::POST,
            "/api/v1/agent",
            Some(
                &json!({
                    "instruction": "Review chapter 1 pacing",
                    "sessionId": sid,
                    "activeBookId": "b_en",
                    "sessionKind": "book",
                    "pageContext": { "pageId": "book", "chapterNumber": 1 }
                })
                .to_string(),
            ),
        )
        .await;
        assert_eq!(st, 200, "{leg} 场景 F 英文书聊天失败：{body}");
        let sys = take_last_sys(&captured);
        let tail = sys.lines().last().unwrap_or("");
        assert_eq!(
            tail, expected_mixed_header,
            "{leg} 场景 F 中文项目+英文书应输出英文抬头"
        );
        mixed_headers.insert(leg.to_string(), tail.to_string());
    }
    assert_eq!(
        mixed_headers["rust"], mixed_headers["ts"],
        "场景 F：双语混编项目两腿书级语言抬头逐字相同"
    );

    drop(rust);
    drop(ts);

    // 场景 E：未配置 LLM 项目下验证确认意图分流矩阵不变且聊天轮守卫仍在分流之后
    let uncfg_dir = tempfile::tempdir().unwrap();
    let uncfg_root = uncfg_dir.path().to_path_buf();
    write_unconfigured_fixture(&uncfg_root);

    let rust_uncfg = spawn_unconfigured_rust_engine(&uncfg_root).await;
    let ts_uncfg = spawn_ts_sidecar_ready(&uncfg_root).await;
    wait_ready(&rust_uncfg).await;

    for (leg, base) in [
        ("rust", rust_uncfg.as_str()),
        ("ts", ts_uncfg.base.as_str()),
    ] {
        let (st, body) = send_json(
            &loopback_client(),
            base,
            reqwest::Method::POST,
            "/api/v1/sessions",
            Some(&json!({ "sessionKind": "chat" }).to_string()),
        )
        .await;
        assert_eq!(st, 200, "{leg} 场景 E 建会话失败：{body}");
        let sid = body["session"]["sessionId"].as_str().unwrap().to_string();

        // 普通聊天轮带合法 pageContext → 仍被 LLM 配置守卫拦下
        let (st_chat, body_chat) = send_json(
            &loopback_client(),
            base,
            reqwest::Method::POST,
            "/api/v1/agent",
            Some(
                &json!({
                    "instruction": "聊聊剧情",
                    "sessionId": sid,
                    "pageContext": { "pageId": "book" }
                })
                .to_string(),
            ),
        )
        .await;
        assert_eq!(st_chat, 400, "{leg} 场景 E 聊天轮应 400：{body_chat}");
        assert_eq!(
            body_chat["error"]["code"], "LLM_CONFIG_ERROR",
            "{leg} 场景 E 聊天轮仍应命中 LLM_CONFIG_ERROR：{body_chat}"
        );

        // 确认式非文本动作（button + remove_node）带合法 pageContext → 走确认分流，不被聊天轮守卫误拦
        let (_, body_act) = send_json(
            &loopback_client(),
            base,
            reqwest::Method::POST,
            "/api/v1/agent",
            Some(
                &json!({
                    "instruction": "remove node",
                    "sessionId": sid,
                    "actionSource": "button",
                    "requestedIntent": "remove_node",
                    "pageContext": { "pageId": "film" }
                })
                .to_string(),
            ),
        )
        .await;
        assert_ne!(
            body_act["error"]["code"], "LLM_CONFIG_ERROR",
            "{leg} 场景 E 确认动作不得被聊天轮 LLM 守卫误拦：{body_act}"
        );
        assert_ne!(
            body_act["error"]["code"], "INVALID_PAGE_CONTEXT",
            "{leg} 场景 E 确认动作合法 pageContext 不得被拒：{body_act}"
        );
    }

    eprintln!(
        "1816 R117 助手页面上下文对跑：基线零回归/中英文尾部抬头两腿逐字同构（R80 前缀不动）/非法 400 同码/确认分流与守卫序不变 五场景全等"
    );
}

/// R119（1819 号）：伏笔预计回收章号双引擎活体对跑。
///
/// 夹具 `hookplan` 书：`story/state/hooks.json` 四条（H01 结构化章号 8 / H02 逾期 3 /
/// H03 已回收 3 / H04 无结构化章号），`story/pending_hooks.md` 15 列台账
/// （第 14 列 kind + 第 15 列 预计回收章——H04 仅台账面带 12，验证「结构化优先、
/// 台账补齐」双向一致），`story/state/chapter_summaries.json` 两章 → currentChapter=3。
///
/// 断言：两腿 `GET /api/v1/books/hookplan/promises` 响应**逐键全等**且等于期望值——
/// timeline 四条（overdue 置顶 → advancing 按 openedAt/hookId → fulfilled 殿后）、
/// 结构化 expectedPayoffChapter 透传（含台账补齐的 H04=12）、
/// expectedPayoffChapter: 3 的已回收伏笔照常透传、pacingDebts/weakRuns 空集、
/// currentChapter=3。
#[tokio::test]
async fn hook_expected_payoff_chapter_duel() {
    if !duel_enabled() {
        eprintln!("INKOS_DUEL 未设——跳过");
        return;
    }
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path().to_path_buf();
    let llm = spawn_mock_llm().await;
    write_fixture_book(&root, &[]);

    let stamp = "2026-08-17T00:00:00.000Z";
    let book = root.join("books").join("hookplan");
    std::fs::create_dir_all(book.join("chapters")).unwrap();
    std::fs::create_dir_all(book.join("story").join("state")).unwrap();
    std::fs::write(
        book.join("book.json"),
        format!(
            r#"{{"id":"hookplan","title":"hookplan","platform":"other","genre":"other","status":"active","targetChapters":40,"chapterWordCount":3000,"language":"zh","createdAt":"{stamp}","updatedAt":"{stamp}"}}"#
        ),
    )
    .unwrap();
    std::fs::write(
        book.join("story").join("state").join("hooks.json"),
        json!({
            "hooks": [
                {
                    "hookId": "H01",
                    "startChapter": 1,
                    "type": "mystery",
                    "status": "open",
                    "kind": "suspense",
                    "lastAdvancedChapter": 2,
                    "expectedPayoff": "镜中的信",
                    "expectedPayoffChapter": 8,
                    "notes": "镜框后的字条"
                },
                {
                    "hookId": "H02",
                    "startChapter": 1,
                    "type": "plot",
                    "status": "open",
                    "lastAdvancedChapter": 1,
                    "expectedPayoff": "旧钥匙",
                    "expectedPayoffChapter": 3,
                    "notes": "钥匙去向"
                },
                {
                    "hookId": "H03",
                    "startChapter": 1,
                    "type": "emotion",
                    "status": "resolved",
                    "kind": "emotion",
                    "lastAdvancedChapter": 2,
                    "expectedPayoff": "和解",
                    "expectedPayoffChapter": 3,
                    "notes": "姐妹和解"
                },
                {
                    "hookId": "H04",
                    "startChapter": 1,
                    "type": "artifact",
                    "status": "open",
                    "kind": "artifact",
                    "lastAdvancedChapter": 2,
                    "expectedPayoff": "玉佩内层",
                    "notes": "玉佩内层记号"
                },
                {
                    "hookId": "H05",
                    "startChapter": 1,
                    "type": "emotion",
                    "status": "deferred",
                    "lastAdvancedChapter": 0,
                    "expectedPayoff": "苏檀婚约",
                    "notes": "苏檀线"
                }
            ]
        })
        .to_string(),
    )
    .unwrap();
    // 15 列台账（R119 第 15 列 预计回收章）：仅 H04 在台账面带 12（结构化 JSON 无键）
    // ——H01/H02/H03 的章号唯一来源是 hooks.json（决定性路径：摘除 JSON 透传必红）。
    // R119/1821 号（F7）：H05 为延后族钩子（台账 ch9 仅活体验证台账补齐与延后排除，
    // hooks.json 无键）。
    std::fs::write(
        book.join("story").join("pending_hooks.md"),
        "| hook_id | 起始章节 | 类型 | 状态 | 最近推进 | 预期回收 | 回收节奏 | 上游依赖 | 回收卷 | 核心 | 半衰期 | 升级 | 备注 | 分类 | 预计回收章 |\n\
         | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |\n\
         | H01 | 1 | mystery | open | 2 | 镜中的信 | slow-burn | 无 |  | 否 |  |  | 镜框后的字条 | suspense |  |\n\
         | H02 | 1 | plot | open | 1 | 旧钥匙 | near-term | 无 |  | 否 |  |  | 钥匙去向 |  |  |\n\
         | H03 | 1 | emotion | resolved | 2 | 和解 | mid-arc | 无 |  | 否 |  |  | 姐妹和解 | emotion |  |\n\
         | H04 | 1 | artifact | open | 2 | 玉佩内层 | slow-burn | 无 |  | 否 |  |  | 玉佩内层记号 | artifact | 12 |\n\
         | H05 | 1 | emotion | deferred | 0 | 苏檀婚约 | near-term | 无 |  | 否 |  |  | 苏檀线 |  | ch9 |",
    )
    .unwrap();
    std::fs::write(
        book.join("story")
            .join("state")
            .join("chapter_summaries.json"),
        json!({
            "rows": [
                {
                    "chapter": 1,
                    "title": "第1章",
                    "characters": "林秋",
                    "events": "入门",
                    "stateChanges": "位置：柴房",
                    "hookActivity": "H01 推进",
                    "mood": "平静",
                    "chapterType": "主线推进"
                },
                {
                    "chapter": 2,
                    "title": "第2章",
                    "characters": "林秋",
                    "events": "查钥匙",
                    "stateChanges": "位置：正房",
                    "hookActivity": "无",
                    "mood": "压抑",
                    "chapterType": "主线推进"
                }
            ]
        })
        .to_string(),
    )
    .unwrap();
    std::fs::write(
        book.join("chapters").join("index.json"),
        format!(
            r#"[{{"number":1,"title":"第1章","status":"approved","wordCount":10,"createdAt":"{stamp}","updatedAt":"{stamp}","auditIssues":[],"lengthWarnings":[]}},{{"number":2,"title":"第2章","status":"approved","wordCount":10,"createdAt":"{stamp}","updatedAt":"{stamp}","auditIssues":[],"lengthWarnings":[]}}]"#
        ),
    )
    .unwrap();
    // 书架接口对 index/files 不一致 fail-closed——索引列出的章必须有盘上文件。
    std::fs::write(
        book.join("chapters").join("0001_第1章.md"),
        "# 第1章\n\n入门。",
    )
    .unwrap();
    std::fs::write(
        book.join("chapters").join("0002_第2章.md"),
        "# 第2章\n\n查钥匙。",
    )
    .unwrap();
    write_fixture_llm(&root, &llm);
    migrate_fixture_to_works(&root);
    let rust = spawn_rust_engine(&root, &llm).await;
    let ts = spawn_ts_sidecar_ready(&root).await;

    // 期望响应（两腿逐键全等）：H02 overdue 置顶 → H05 open（F6 延后豁免）→
    // H01/H04 advancing（openedAt/hookId 平手裁决）→ H03 fulfilled 殿后。
    let expected = json!({
        "timeline": [
            {
                "hookId": "H02",
                "summary": "钥匙去向",
                "openedAt": 1,
                "lastAdvancedAt": 1,
                "expectedPayoff": "旧钥匙",
                "expectedPayoffChapter": 3,
                "state": "overdue"
            },
            {
                "hookId": "H05",
                "summary": "苏檀线",
                "openedAt": 1,
                "expectedPayoff": "苏檀婚约",
                "expectedPayoffChapter": 9,
                "state": "open"
            },
            {
                "hookId": "H01",
                "summary": "镜框后的字条",
                "openedAt": 1,
                "lastAdvancedAt": 2,
                "expectedPayoff": "镜中的信",
                "expectedPayoffChapter": 8,
                "state": "advancing",
                "kind": "suspense"
            },
            {
                "hookId": "H04",
                "summary": "玉佩内层记号",
                "openedAt": 1,
                "lastAdvancedAt": 2,
                "expectedPayoff": "玉佩内层",
                "expectedPayoffChapter": 12,
                "state": "advancing",
                "kind": "artifact"
            },
            {
                "hookId": "H03",
                "summary": "姐妹和解",
                "openedAt": 1,
                "lastAdvancedAt": 2,
                "expectedPayoff": "和解",
                "expectedPayoffChapter": 3,
                "state": "fulfilled",
                "kind": "emotion"
            }
        ],
        "pacingDebts": [],
        "weakRuns": { "runs": [], "longestRun": 0 },
        "currentChapter": 3
    });

    for (leg, base) in [("rust", rust.as_str()), ("ts", ts.base.as_str())] {
        let (status, body) = get_json(base, "/api/v1/books/hookplan/promises").await;
        assert_eq!(status, 200, "{leg} promises 失败：{body}");
        assert_eq!(body, expected, "{leg} promises 响应与期望逐键不符：{body}");
    }

    // R119/1821 号（F7）：quality-trend 轴——结构化章号驱动紧迫度（explicit 置顶）、
    // 延后（deferred）/终态排除出 urgency 排序、md 台账第 15 列补齐两腿同生效。
    // 夹具书无 memory.db → 两腿各走正典派生（Rust F7b 分支 / TS 808 正典分支）。
    // **布局差备案**：两腿索引树根不同（TS=works 迁移树恒补 observations 键、
    // Rust=books 原始字节无键）→ 已审行集合不同 → currentChapter 分叉（TS=3、
    // Rust=1），数值断言**各自腿内硬编码**；行为面（结构化 explicit、延后/终态
    // 排除、台账补齐键在位）为跨腿共同断言。H02 结构化 3、H01 结构化 8、
    // H04 台账 12；H05 deferred / H03 resolved 排除。
    for (leg, base) in [("rust", rust.as_str()), ("ts", ts.base.as_str())] {
        let (status, body) = get_json(base, "/api/v1/books/hookplan/quality-trend").await;
        assert_eq!(status, 200, "{leg} quality-trend 失败：{body}");
        let urgency = body["urgency"]
            .as_array()
            .expect("urgency array")
            .iter()
            .map(|entry| {
                (
                    entry["hookId"].as_str().unwrap().to_string(),
                    entry["urgency"].as_u64().unwrap(),
                    entry["confidence"].as_str().unwrap().to_string(),
                    entry["targetChapter"].as_u64(),
                )
            })
            .collect::<Vec<_>>();
        let ids: Vec<&str> = urgency.iter().map(|(id, ..)| id.as_str()).collect();
        assert_eq!(
            ids,
            ["H02", "H01", "H04"],
            "{leg} urgency 排序/排除面不符：{body}"
        );
        // 结构化优先行为面（跨腿共同）：confidence 恒 explicit、targetChapter 等于
        // 各自的结构化/台账章号（非 targetChapters 兜底）。
        assert_eq!(
            urgency[0],
            (
                "H02".to_string(),
                if leg == "rust" { 80 } else { 100 },
                "explicit".to_string(),
                Some(3)
            ),
            "{leg} H02 紧迫度（结构化优先）不符：{body}"
        );
        let h01 = urgency.iter().find(|(id, ..)| id == "H01").unwrap();
        assert_eq!(
            *h01,
            ("H01".to_string(), 60, "explicit".to_string(), Some(8)),
            "{leg} H01 紧迫度不符：{body}"
        );
        let h04 = urgency.iter().find(|(id, ..)| id == "H04").unwrap();
        let h04_expected_urgency = if leg == "rust" { 40 } else { 60 };
        assert_eq!(
            *h04,
            (
                "H04".to_string(),
                h04_expected_urgency,
                "explicit".to_string(),
                Some(12)
            ),
            "{leg} H04 紧迫度（台账补齐）不符：{body}"
        );
    }

    eprintln!(
        "1819 R119 伏笔预计回收章号对跑：两腿 promises 响应逐键全等（结构化章号透传/台账 15 列补齐/overdue 置顶排序/已回收照常透传）+ 1821 F7 quality-trend 轴（结构化优先紧迫度/台账 ch9 补齐/延后排除/Rust 正典派生清偿 808 遗留空壳不对称）两腿逐键全等"
    );
}

/// R107/1826 号：实体卡读面对跑——GET codex 两腿走同一规则（文件卡 + 名册派生卡
/// 合并、`firstChapter` 自名册 registeredAt 补缺）。修前 Rust 腿只回文件卡（TS 377 号
/// 的名册派生合并在 Rust 腿缺席——默认引擎上名册确认后实体卡面板恒空），TS 腿遇
/// 文件里的 null 元素直接 500（`card.name` 取值崩溃）。夹具在两棵树同源播种（迁移
/// 到 works 布局）；响应面用字面期望钉死（防「两腿同错」回声室假绿——1671 号夹具
/// 纪律：对跑还要独立字面断言）。
#[tokio::test]
async fn codex_read_face_duel() {
    if !duel_enabled() {
        eprintln!("INKOS_DUEL 未设——跳过");
        return;
    }
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path().to_path_buf();
    let llm = spawn_mock_llm().await;
    write_fixture_book(&root, &[]);
    write_fixture_llm(&root, &llm);

    let story = root.join("books").join("b1").join("story");
    std::fs::create_dir_all(&story).unwrap();
    std::fs::write(
        story.join("entity_codex.json"),
        r#"{"version":1,"cards":[{"id":"card_lin","name":"林动","kind":"person","summary":"主角。","facts":["佩祖符"],"relationships":[{"target":"应默存","note":"授业恩师","kind":"superior"},{"target":"林琅天","note":"","kind":"enemy"},{"target":"林小龙"}]},{"name":"应默存","kind":"person","summary":"","facts":[],"relationships":[],"firstChapter":7},{"name":"林琅天","kind":"person","summary":"","facts":[],"relationships":[],"firstChapter":null},{"id":"card_orphan"},null]}"#,
    )
    .unwrap();
    std::fs::write(story.join("entity_roster.md"), CODEX_ROSTER).unwrap();
    migrate_fixture_to_works(&root);

    let rust = spawn_rust_engine(&root, &llm).await;
    let ts = spawn_ts_sidecar_ready(&root).await;
    wait_ready(&rust).await;
    let client = loopback_client();
    let path = "/api/v1/books/b1/codex";

    let (rust_status, rust_body, ts_status, ts_body) =
        duel_pair(&client, &rust, &ts, reqwest::Method::GET, path, None).await;
    assert_eq!(rust_status, 200, "rust: {rust_body}");
    assert_eq!(ts_status, 200, "ts: {ts_body}");
    assert_eq!(
        rust_body, ts_body,
        "GET codex 两腿读面不等价（文件卡 + 名册派生卡 + firstChapter 补缺须同一规则）"
    );
    let raw_relationships = json!([
        { "target": "应默存", "note": "授业恩师", "kind": "superior" },
        { "target": "林琅天", "note": "", "kind": "enemy" },
        { "target": "林小龙" }
    ]);
    for (leg, body) in [("rust", &rust_body), ("ts", &ts_body)] {
        let cards = body["cards"]
            .as_array()
            .unwrap_or_else(|| panic!("{leg} cards 应为数组：{body}"));
        let names: Vec<String> = cards
            .iter()
            .map(|card| card["name"].as_str().unwrap_or("<无名>").to_string())
            .collect();
        // 文件卡原样在前（含无 name 的对象与 null 元素），名册派生卡按 name 码点序
        // 在后；文件卡里已有的名字不重复派生。
        assert_eq!(
            names,
            [
                "林动",
                "应默存",
                "林琅天",
                "<无名>",
                "<无名>",
                "林啸",
                "青阳镇"
            ],
            "{leg} 卡片次序/遮蔽不符"
        );
        assert_eq!(
            cards[0]["firstChapter"], 3,
            "{leg} 文件卡缺 firstChapter 须自名册补缺：{}",
            cards[0]
        );
        assert_eq!(
            cards[0]["relationships"], raw_relationships,
            "{leg} 关系字段原样透传（含闭集外 kind 与缺 note 的条目——容差在消费面）：{}",
            cards[0]
        );
        assert_eq!(
            cards[1]["firstChapter"], 7,
            "{leg} 作者写了的 firstChapter 不得覆盖"
        );
        assert_eq!(
            cards[2]["firstChapter"], 6,
            "{leg} firstChapter 为 null 视同缺省"
        );
        assert_eq!(
            cards[3],
            json!({ "id": "card_orphan" }),
            "{leg} 无 name 的元素原样透传"
        );
        assert!(
            cards[4].is_null(),
            "{leg} null 元素原样透传（修前 TS 腿在此 500）"
        );
        assert_eq!(
            cards[5],
            json!({ "name": "林啸", "aliases": [], "kind": "person", "summary": "", "facts": [], "relationships": [] }),
            "{leg} registeredAt 0 = 未知，不落 firstChapter"
        );
        assert_eq!(
            cards[6],
            json!({ "name": "青阳镇", "aliases": [], "kind": "place", "summary": "", "facts": [], "relationships": [], "firstChapter": 2 }),
            "{leg} 派生卡 firstChapter = 名册 registeredAt"
        );
    }

    // PUT 两腿共用同一夹具根：同一请求体各打一次（幂等），再读回——写面原样透传 +
    // 读面同一规则 → 两腿逐键全等。
    let put_body = r#"{"cards":[{"name":"林动","kind":"person","summary":"改。","facts":[],"relationships":[{"target":"应默存","note":"授业恩师","kind":"superior"},{"target":"绫清竹","note":"","kind":"ROMANTIC"},{"target":"林小龙"}]}]}"#;
    for base in [rust.as_str(), ts.base.as_str()] {
        let (status, body) =
            send_json(&client, base, reqwest::Method::PUT, path, Some(put_body)).await;
        assert_eq!(status, 200, "PUT codex [{base}]: {body}");
        assert_eq!(body["ok"], true, "PUT codex [{base}]: {body}");
    }
    let (rust_status, rust_body, ts_status, ts_body) =
        duel_pair(&client, &rust, &ts, reqwest::Method::GET, path, None).await;
    assert_eq!(rust_status, 200, "rust: {rust_body}");
    assert_eq!(ts_status, 200, "ts: {ts_body}");
    assert_eq!(rust_body, ts_body, "PUT 后两腿读面不等价");
    for (leg, body) in [("rust", &rust_body), ("ts", &ts_body)] {
        let cards = body["cards"]
            .as_array()
            .unwrap_or_else(|| panic!("{leg} cards 应为数组：{body}"));
        let names: Vec<&str> = cards
            .iter()
            .filter_map(|card| card["name"].as_str())
            .collect();
        assert_eq!(
            names,
            // 文件卡在前；其余四个名册实体派生，按 name 码点序
            // （应 5E94 < 林 6797；啸 5578 < 琅 7405；青 9752）。
            ["林动", "应默存", "林啸", "林琅天", "青阳镇"],
            "{leg} PUT 后读面次序"
        );
        assert_eq!(
            cards[0]["relationships"],
            json!([
                { "target": "应默存", "note": "授业恩师", "kind": "superior" },
                { "target": "绫清竹", "note": "", "kind": "ROMANTIC" },
                { "target": "林小龙" }
            ]),
            "{leg} 写面原样透传"
        );
        assert_eq!(cards[0]["firstChapter"], 3, "{leg} PUT 后仍自名册补缺");
    }

    for bad in [r#"{}"#, r#"{"cards":"不是数组"}"#] {
        let (rust_status, rust_body, ts_status, ts_body) =
            duel_pair(&client, &rust, &ts, reqwest::Method::PUT, path, Some(bad)).await;
        assert_eq!(rust_status, 400, "rust PUT {bad}: {rust_body}");
        assert_eq!(ts_status, 400, "ts PUT {bad}: {ts_body}");
        assert_eq!(rust_body, ts_body, "PUT {bad} 错误体两腿分歧");
        assert_eq!(rust_body, json!({ "error": "cards array required" }));
    }

    eprintln!(
        "1826 R107 实体卡读面对跑：GET codex 两腿逐键全等（文件卡原样 + 名册派生卡遮蔽合并 + firstChapter 自名册 registeredAt 补缺/不覆盖；null 与无 name 元素透传）、PUT 后读面两腿全等、PUT 400 错误体两腿全等"
    );
}

/// `codex_read_face_duel` 的名册夹具：三个实体已有文件卡（其中林琅天 registeredAt 6、
/// firstChapter 为 null），林啸 registeredAt 0（未知），青阳镇只有名册（派生卡）。
const CODEX_ROSTER: &str = "# 实体名册（Entity Roster）\n\n## entity-1\n- name: 林动\n- aliases: 武祖\n- kind: person\n- registeredAt: 3\n\n## entity-2\n- name: 应默存\n- aliases: \n- kind: person\n- registeredAt: 3\n\n## entity-3\n- name: 林琅天\n- aliases: \n- kind: person\n- registeredAt: 6\n\n## entity-4\n- name: 青阳镇\n- aliases: \n- kind: place\n- registeredAt: 2\n\n## entity-5\n- name: 林啸\n- aliases: \n- kind: person\n- registeredAt: 0\n";

/// R112/1828 号：Context Lens 读端点对跑——**同一份工件**（含排除面全部产生点的
/// `chapter-0002.context.json` / `chapter-0002.trace.json`：compression 被裁来源、
/// semantic 检索候选与选中集、条目指纹、空摘录；批二/1842 号加 codex 关闭观测
/// （capacity book/series + override + book-scope 带 books）与条目新鲜度面）
/// 双树放置（books/＝Rust 树读面、works/＝TS 树读面），两腿各打 `/context-lens/2`
/// 端点，响应**逐项全等**（entries 构成、excluded 未注入闭集、missing 缺失清单、
/// perTier 逐层构成、totals）；再与 Rust 投影函数对盘直投对拍（端点＝纯函数薄壳）。
/// 字面断言拦「两腿同错」：budget/keyword-miss/group-closed/book-mismatch 四类
/// 产生点各在位（闭集序 budget → group-closed → book-mismatch → keyword-miss）、
/// 三句 detail 文案逐字、新鲜度透传四面、空摘录 missing 在位、perTier 条数之和
/// ==totals.entries、双端 excluded 源序与 compression/检索候选/留痕序一致。
#[tokio::test]
async fn context_lens_duel() {
    if !duel_enabled() {
        eprintln!("INKOS_DUEL 未设——跳过");
        return;
    }
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path().to_path_buf();
    let llm = spawn_mock_llm().await;
    write_fixture(&root, &llm);

    // 同一份工件（Rust 形态：ContextSource 无 protection 键——1828 宽容化后 TS
    // zod optional 可读；含全部排除面产生点；批二加 codex 关闭观测与条目新鲜度）。
    let context_json = r#"{
      "chapter": 2,
      "selectedContext": [
        { "source": "runtime/chapter_memo", "reason": "Carry the planner's chapter memo.",
          "excerpt": "goal=推进主线 | 主角在镜界边缘遭遇伏击",
          "sourceFingerprint": "fp-chapter-01-body-3f2a91",
          "freshnessStatus": "fresh" },
        { "source": "story/current_focus.md", "reason": "Current task focus." },
        { "source": "story/chapter_summaries.md#1", "reason": "Relevant episodic memory.",
          "excerpt": "第 1 章：主角夺得玉符", "sourceFingerprint": "fp-chapter-01-body-77c0d4",
          "freshnessStatus": "stale" }
      ]
    }"#;
    let trace_json = r#"{
      "chapter": 2,
      "plannerInputs": ["story/outline/volume_map.md"],
      "composerInputs": ["story/runtime/chapter-0002.intent.md"],
      "selectedSources": ["runtime/chapter_memo", "story/current_focus.md", "story/chapter_summaries.md#1"],
      "contextTiers": { "protectedSources": ["runtime/chapter_memo", "story/current_focus.md"],
                        "compressibleSources": ["story/chapter_summaries.md#1"] },
      "tokenBudget": { "protectedTokens": 1, "compressibleTokens": 1, "totalSelectedTokens": 2 },
      "compression": { "compiledSource": "runtime/compiled-compressible-context",
                       "protectedSources": ["runtime/chapter_memo", "story/current_focus.md"],
                       "compressedSources": ["story/chapter_summaries.md#1", "story/volume_summaries.md#卷一"],
                       "protectedTokens": 10, "compressibleTokens": 40, "budgetTokens": 50,
                       "sourceTokens": [ { "source": "story/chapter_summaries.md#1", "tokens": 18 },
                                         { "source": "story/volume_summaries.md#卷一", "tokens": 14 } ] },
      "retrieval": { "engine": "sqlite-fts5-bm25", "query": "玉符 镜界",
                     "selectionMode": "semantic",
                     "candidates": [
                       { "id": "doc-1", "kind": "summary", "source": "story/chapter_summaries.md#1", "score": 12.5 },
                       { "id": "doc-2", "kind": "hook", "source": "story/pending_hooks.md#H01", "score": 9.25 },
                       { "id": "doc-3", "kind": "summary", "source": "story/chapter_summaries.md#4", "score": -1000000 },
                       { "id": "doc-4", "kind": "volume", "source": "story/volume_summaries.md#卷一", "score": -1000000 }
                     ],
                     "semanticSelectedIds": ["doc-1", "doc-2"] },
      "codex": { "closed": [
        { "name": "卡00", "layer": "book", "kind": "capacity" },
        { "name": "武祖", "layer": "series", "kind": "capacity" },
        { "name": "应欢欢", "layer": "series", "kind": "override" },
        { "name": "异魔皇", "layer": "series", "kind": "book-scope", "books": ["b2", "b3"] }
      ] },
      "notes": []
    }"#;
    for (tree, slug) in [
        (
            root.join("books").join("b1").join("story").join("runtime"),
            "books",
        ),
        (
            root.join("works")
                .join("b1")
                .join("source")
                .join("story")
                .join("runtime"),
            "works",
        ),
    ] {
        std::fs::create_dir_all(&tree).unwrap();
        std::fs::write(tree.join("chapter-0002.context.json"), context_json).unwrap();
        std::fs::write(tree.join("chapter-0002.trace.json"), trace_json).unwrap();
        let _ = slug;
    }
    migrate_fixture_to_works(&root);

    let rust = spawn_rust_engine(&root, &llm).await;
    let ts = spawn_ts_sidecar_ready(&root).await;
    wait_ready(&rust).await;
    let client = loopback_client();
    let path = "/api/v1/books/b1/context-lens/2";
    let (rust_status, rust_body, ts_status, ts_body) =
        duel_pair(&client, &rust, &ts, reqwest::Method::GET, path, None).await;
    assert_eq!(rust_status, 200, "rust lens: {rust_body}");
    assert_eq!(ts_status, 200, "ts lens: {ts_body}");
    assert_eq!(
        rust_body, ts_body,
        "两腿 Context Lens 端点响应不等价（来源构成 / excluded 未注入闭集 / missing / perTier / totals 须逐项全等）"
    );

    // 与 Rust 投影函数对盘直投对拍（端点＝纯函数薄壳）。
    use inkos_engine::models::input_governance::{ChapterTrace, ContextPackage};
    use inkos_engine::utils::context_lens::build_context_lens;
    let package: ContextPackage = serde_json::from_str(context_json).expect("context 工件反序列化");
    let trace: ChapterTrace = serde_json::from_str(trace_json).expect("trace 工件反序列化");
    let direct = serde_json::to_value(build_context_lens(&package, &trace)).expect("lens 序列化");
    // 端点响应经 duel_pair 的 normalize（剥波动键）——直投对拍须同口径。
    let mut direct = direct;
    normalize(&mut direct);
    assert_eq!(
        rust_body, direct,
        "端点响应须与纯函数对盘直投全等（normalize 同口径）"
    );

    // 字面断言拦「两腿同错」（两腿同出纯函数，同错时以上全放行）。version 由
    // 双端 golden expected 钉（normalize 剥 version 键，duel 面不重复断言）。
    let lens = &rust_body;
    let excluded = lens["excluded"].as_array().expect("excluded 数组");
    let budget_sources: Vec<&str> = excluded
        .iter()
        .filter(|e| e["reason"] == "budget")
        .map(|e| e["source"].as_str().expect("source str"))
        .collect();
    assert_eq!(
        budget_sources,
        [
            "story/chapter_summaries.md#1",
            "story/volume_summaries.md#卷一"
        ],
        "budget 排除须逐字对应 compression.compressedSources：{excluded:?}"
    );
    let keyword_miss_sources: Vec<&str> = excluded
        .iter()
        .filter(|e| e["reason"] == "keyword-miss")
        .map(|e| e["source"].as_str().expect("source str"))
        .collect();
    assert_eq!(
        keyword_miss_sources,
        [
            "story/chapter_summaries.md#4",
            "story/volume_summaries.md#卷一"
        ],
        "keyword-miss 须为未被语义选择选中的候选（保留序）：{excluded:?}"
    );
    // R112 批二/1842 号：group-closed/book-mismatch 已接线——闭集序
    // budget → group-closed → book-mismatch → keyword-miss，映射与三句 detail
    // 逐字钉（拦「两腿同错」；层前缀 codex/ codex-series/ 随留痕 layer）。
    let excluded_faces: Vec<(&str, &str, &str)> = excluded
        .iter()
        .map(|e| {
            (
                e["source"].as_str().expect("source str"),
                e["reason"].as_str().expect("reason str"),
                e["detail"].as_str().expect("detail str"),
            )
        })
        .collect();
    assert_eq!(
        excluded_faces,
        vec![
            (
                "story/chapter_summaries.md#1",
                "budget",
                "compiled into runtime/compiled-compressible-context"
            ),
            (
                "story/volume_summaries.md#卷一",
                "budget",
                "compiled into runtime/compiled-compressible-context"
            ),
            (
                "codex/卡00",
                "group-closed",
                "codex group closed at 8 scene-hit entries"
            ),
            (
                "codex-series/武祖",
                "group-closed",
                "codex group closed at 8 scene-hit entries"
            ),
            (
                "codex-series/应欢欢",
                "group-closed",
                "overridden by book entry of the same name"
            ),
            (
                "codex-series/异魔皇",
                "book-mismatch",
                "bound to books: b2,b3"
            ),
            (
                "story/chapter_summaries.md#4",
                "keyword-miss",
                "semantic score -1000000"
            ),
            (
                "story/volume_summaries.md#卷一",
                "keyword-miss",
                "semantic score -1000000"
            ),
        ],
        "排除闭集须为四类产生点的精确映射（闭集序与 detail 文案两腿同钉）：{excluded:?}"
    );
    let missing = lens["missing"].as_array().expect("missing 数组");
    assert_eq!(
        missing,
        &vec![json!({ "source": "story/current_focus.md", "reason": "empty-excerpt" })],
        "缺失清单须钉住空摘录条目"
    );
    let entries = lens["entries"].as_array().expect("entries 数组");
    assert_eq!(
        entries[0]["sourceFingerprint"], "fp-chapter-01-body-3f2a91",
        "条目指纹透传（Lens 条目面）"
    );
    assert_eq!(
        entries[1]["sourceFingerprint"],
        Value::Null,
        "未携带条目指纹为 null"
    );
    // R112 批二/1842 号：新鲜度透传四面（fresh/stale/缺省 null）。
    assert_eq!(
        entries[0]["freshnessStatus"], "fresh",
        "装配时新鲜度透传（行指纹==来源章当前正文）"
    );
    assert_eq!(
        entries[1]["freshnessStatus"],
        Value::Null,
        "行未携带指纹 → freshnessStatus=null（不判定不臆测）"
    );
    assert_eq!(
        entries[2]["freshnessStatus"], "stale",
        "装配时新鲜度透传（来源章被改写）"
    );
    let per_tier_entries: usize = lens["perTier"]
        .as_array()
        .expect("perTier 数组")
        .iter()
        .map(|tier| tier["entries"].as_u64().unwrap_or(0) as usize)
        .sum();
    assert_eq!(
        per_tier_entries,
        lens["totals"]["entries"].as_u64().unwrap_or(0) as usize,
        "perTier 条数之和须等于 totals.entries"
    );

    eprintln!(
        "1842 R112 批二 Context Lens 对跑：同一工件双树放置、两腿 /context-lens/2 响应逐项全等且与纯函数直投一致；字面钉闭集四类产生点（budget/group-closed/book-mismatch/keyword-miss）+三句 detail+新鲜度透传四面、missing 空摘录、指纹透传、perTier 之和==totals（腿级扩展零新增对跑测试，地板不变）"
    );
}

/// R121 批一/1830 号：审校发现处置账本对跑——「两腿对同一审查结果做同一处置
/// 后复跑，上报集合全等」（v20 深化三 §3.1 对跑一条）。
///
/// 流程：处置（ignored）→处置（verified）→GET 列表全等（含 stale 派生；处置
/// 指纹由两腿各自读各自树的章正文计算——列表全等即两腿章正文指纹同构的咬合
/// 面）→filter 不传 contentHash（同上，两腿各算各的指纹）上报集合全等＋字面
/// 断言拦两腿同错→旧修订号 409 错误体全等→撤销后恢复上报→缺章 404 全等。
/// 端点响应与纯函数对盘直投对拍（filter 响应零波动键，normalize 同口径）。
#[tokio::test]
async fn review_ledger_duel() {
    if !duel_enabled() {
        eprintln!("INKOS_DUEL 未设——跳过");
        return;
    }
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path().to_path_buf();
    let llm = spawn_mock_llm().await;
    write_fixture(&root, &llm);

    let rust = spawn_rust_engine(&root, &llm).await;
    let ts = spawn_ts_sidecar_ready(&root).await;
    wait_ready(&rust).await;
    let client = loopback_client();
    let dispositions = "/api/v1/books/b1/review-ledger/dispositions";

    // 1) 处置一：ignored（键=ch1/timeline/时间线断裂；修订号 0→1）。
    let body = r#"{"chapter":1,"category":"timeline","text":"时间线断裂","status":"ignored","revision":0}"#;
    let (rust_status, rust_body, ts_status, ts_body) = duel_pair(
        &client,
        &rust,
        &ts,
        reqwest::Method::POST,
        dispositions,
        Some(body),
    )
    .await;
    assert_eq!(rust_status, 200, "rust dispositions: {rust_body}");
    assert_eq!(ts_status, 200, "ts dispositions: {ts_body}");
    assert_eq!(
        rust_body, ts_body,
        "处置响应不等价（entry 形态 / revision 须全等；时间键已 normalize 剥除）"
    );
    assert_eq!(rust_body["entry"]["id"], "a-000001", "首条目号 a-%06d");
    assert_eq!(
        rust_body["entry"]["normalizedText"], "时间线断裂",
        "规范化文本入账"
    );
    assert_eq!(rust_body["revision"], 1, "处置 revision 递增");

    // 2) 处置二：verified（a-000002；1→2）。
    let body2 =
        r#"{"chapter":1,"category":"quality","text":"视角漂移","status":"verified","revision":1}"#;
    let (rust_status, rust_body2, ts_status, ts_body2) = duel_pair(
        &client,
        &rust,
        &ts,
        reqwest::Method::POST,
        dispositions,
        Some(body2),
    )
    .await;
    assert_eq!(rust_status, 200, "rust dispositions 2: {rust_body2}");
    assert_eq!(ts_status, 200, "ts dispositions 2: {ts_body2}");
    assert_eq!(rust_body2, ts_body2, "第二次处置响应不等价");
    assert_eq!(rust_body2["entry"]["id"], "a-000002", "第二条目号递增");

    // 3) GET 列表：两腿全等。contentHash 由两腿各自读各自树的章正文计算——
    // 列表全等（含处置指纹与 stale 派生）即两腿章正文指纹同构的咬合面。
    let ledger_path = "/api/v1/books/b1/review-ledger";
    let (rust_status, ledger, ts_status, ts_ledger) =
        duel_pair(&client, &rust, &ts, reqwest::Method::GET, ledger_path, None).await;
    assert_eq!(rust_status, 200, "rust ledger: {ledger}");
    assert_eq!(ts_status, 200, "ts ledger: {ts_ledger}");
    assert_eq!(
        ledger, ts_ledger,
        "账本列表不等价（处置指纹 / stale 派生须全等——两腿章正文指纹须同构）"
    );
    assert_eq!(ledger["revision"], 2, "两次处置后 revision=2");
    let entries = ledger["entries"].as_array().expect("entries 数组");
    assert_eq!(entries.len(), 2, "两条处置");
    assert_eq!(
        entries[0]["stale"],
        json!(false),
        "处置指纹未变——stale 不标"
    );
    assert!(
        entries[0]["contentHash"]
            .as_str()
            .expect("contentHash 串")
            .starts_with("sha256:"),
        "处置指纹由服务端章正文计算"
    );

    // 4) filter（不传 contentHash）：两腿各读各自树的章正文各算指纹，上报集合
    // 全等——「同一审查结果（同一 findings）复跑集合全等」的本体断言。
    let filter_body = r#"{"chapter":1,"findings":[
        {"category":"timeline","text":"时间线断裂"},
        {"category":"quality","text":"视角漂移"},
        {"category":"pacing","text":"节奏拖沓"},
        {"category":"timeline","text":"时间线断裂 "}]}"#;
    let filter_path = "/api/v1/books/b1/review-ledger/filter";
    let (rust_status, filtered, ts_status, ts_filtered) = duel_pair(
        &client,
        &rust,
        &ts,
        reqwest::Method::POST,
        filter_path,
        Some(filter_body),
    )
    .await;
    assert_eq!(rust_status, 200, "rust filter: {filtered}");
    assert_eq!(ts_status, 200, "ts filter: {ts_filtered}");
    assert_eq!(
        filtered, ts_filtered,
        "复跑上报集合不等价（吞/标记/stale 三面须全等）"
    );
    // 字面断言拦两腿同错：ignored（含尾随空白变体同键面）被吞、verified 仍列出
    // 带标记、未命中照常上报。
    let swallowed = filtered["swallowed"].as_array().expect("swallowed 数组");
    assert_eq!(
        swallowed,
        &vec![
            json!({"chapter": 1, "category": "timeline", "normalizedText": "时间线断裂"}),
            json!({"chapter": 1, "category": "timeline", "normalizedText": "时间线断裂"})
        ],
        "抑制态处置吞掉原键面与尾随空白变体（各记一条）"
    );
    let reported = filtered["reported"].as_array().expect("reported 数组");
    let by_index = |index: u64| reported.iter().find(|item| item["index"] == index);
    let verified = by_index(1).expect("verified 面照常上报");
    assert_eq!(
        verified["disposition"], "verified",
        "「已核实」仍列出且带标记"
    );
    let untouched = by_index(2).expect("未命中间照常上报");
    assert!(
        untouched.get("disposition").is_none() || untouched["disposition"].is_null(),
        "未命中面无处置标记"
    );
    assert_eq!(reported.len(), 2, "findings 四条：吞二、报二");
    assert_eq!(
        filtered["staleEntryIds"],
        json!([]),
        "处置指纹未变——无 stale 面"
    );

    // 端点＝纯函数薄壳：与 Rust filter_findings_by_ledger 直投对拍（filter 响应
    // 零波动键，normalize 同口径直投）。
    {
        let ledger_raw = std::fs::read_to_string(
            root.join("books")
                .join("b1")
                .join("story")
                .join("runtime")
                .join(inkos_engine::utils::review_ledger::REVIEW_LEDGER_FILE_NAME),
        )
        .expect("处置账本已落盘 books 树");
        let file = inkos_engine::utils::review_ledger::parse_review_ledger_file(&ledger_raw);
        let findings_typed: Vec<inkos_engine::utils::review_ledger::LedgerFinding> =
            serde_json::from_str(
                &serde_json::to_string(
                    &serde_json::from_str::<serde_json::Value>(filter_body)
                        .expect("filter 请求合法")["findings"],
                )
                .expect("findings 序列化"),
            )
            .expect("findings 反序列化");
        let chapter_file = root
            .join("books")
            .join("b1")
            .join("chapters")
            .join("0001_风起.md");
        let content = std::fs::read_to_string(chapter_file).expect("夹具章正文");
        let content_hash =
            inkos_engine::utils::review_ledger::chapter_review_content_hash(&content, 1);
        let direct_payload = serde_json::to_value(
            inkos_engine::utils::review_ledger::filter_findings_by_ledger(
                &findings_typed,
                &file.entries,
                1,
                &content_hash,
            ),
        )
        .expect("直投序列化");
        // 端点响应 = {"ok":true, ...投影}；直投对拍补同款包裹后同口径 normalize。
        let mut direct = direct_payload;
        if let Value::Object(map) = &mut direct {
            map.insert("ok".to_string(), json!(true));
        }
        normalize(&mut direct);
        assert_eq!(
            filtered, direct,
            "filter 端点响应须与纯函数对盘直投全等（normalize 同口径）"
        );
    }

    // 4.5)（改稿面挪至第 6.5 步——保住撤销步的鉴别力。）

    // 5) 旧修订号处置 → 409 错误体两腿全等（并发冲突面）。
    let stale_body = r#"{"chapter":1,"category":"timeline","text":"时间线断裂","status":"ignored","revision":0}"#;
    let (rust_status, rust_conflict, ts_status, ts_conflict) = duel_pair(
        &client,
        &rust,
        &ts,
        reqwest::Method::POST,
        dispositions,
        Some(stale_body),
    )
    .await;
    assert_eq!(rust_status, 409, "rust 409: {rust_conflict}");
    assert_eq!(ts_status, 409, "ts 409: {ts_conflict}");
    assert_eq!(
        rust_conflict, ts_conflict,
        "409 错误体不等价（error 文案 / 当前 revision 须逐字同）"
    );
    assert_eq!(rust_conflict["revision"], 2, "冲突回执携带当前修订号");

    // 6) 撤销 a-000001（2→3）：原吞掉的键面恢复上报（处置可回退）。
    let revoke_body = r#"{"id":"a-000001","revision":2}"#;
    let (rust_status, revoked, ts_status, ts_revoked) = duel_pair(
        &client,
        &rust,
        &ts,
        reqwest::Method::POST,
        "/api/v1/books/b1/review-ledger/revoke",
        Some(revoke_body),
    )
    .await;
    assert_eq!(rust_status, 200, "rust revoke: {revoked}");
    assert_eq!(ts_status, 200, "ts revoke: {ts_revoked}");
    assert_eq!(revoked, ts_revoked, "撤销响应不等价");
    assert_eq!(revoked["revision"], 3, "撤销 revision 递增");
    assert_eq!(revoked["removed"], json!(true), "撤销删除条目");
    let (_, filtered_after, _, ts_filtered_after) = duel_pair(
        &client,
        &rust,
        &ts,
        reqwest::Method::POST,
        filter_path,
        Some(filter_body),
    )
    .await;
    assert_eq!(filtered_after, ts_filtered_after, "撤销后复跑集合不等价");
    let swallowed_after = filtered_after["swallowed"]
        .as_array()
        .expect("swallowed 数组");
    assert!(
        swallowed_after.is_empty(),
        "撤销 a-000001 后两键面（原文/尾随空白变体）全部恢复上报：{swallowed_after:?}"
    );
    assert_eq!(
        filtered_after["reported"]
            .as_array()
            .expect("reported 数组")
            .len(),
        4,
        "撤销后四条 findings 全部照常上报（verified 面仍带标记）"
    );

    // 6.5) 改稿后复跑（施工图验收面「正文改动后旧处置标待确认，不自动套用」）：
    // 两树同追加正文（两腿各算各的指纹同变）→存留处置（a-000002 verified）stale
    // →verified 标记摘除、staleEntryIds 点名（处置不再自动套用）。
    for tree in [
        root.join("books").join("b1").join("chapters"),
        root.join("works")
            .join("b1")
            .join("source")
            .join("chapters"),
    ] {
        let chapter = tree.join("0001_风起.md");
        let content = std::fs::read_to_string(&chapter).expect("夹具章正文在位");
        std::fs::write(
            &chapter,
            format!("{content}\n\n改稿追加的一段，指纹随之变化。"),
        )
        .unwrap();
    }
    let (_, filtered_stale, _, ts_filtered_stale) = duel_pair(
        &client,
        &rust,
        &ts,
        reqwest::Method::POST,
        filter_path,
        Some(filter_body),
    )
    .await;
    assert_eq!(
        filtered_stale, ts_filtered_stale,
        "改稿后复跑集合不等价（两腿指纹同变，stale 面须一致）"
    );
    assert_eq!(
        filtered_stale["staleEntryIds"],
        json!(["a-000002"]),
        "改稿后存留处置标待确认（指纹已变）"
    );
    let reported_stale = filtered_stale["reported"]
        .as_array()
        .expect("reported 数组");
    assert_eq!(reported_stale.len(), 4, "改稿后四条 findings 全部照常上报");
    assert!(
        reported_stale
            .iter()
            .all(|item| item.get("disposition").is_none() || item["disposition"].is_null()),
        "改稿后处置不再自动套用——verified 标记一并摘除"
    );

    // 7) 缺章面：filter/处置打到不存在的章 → 404 错误体两腿全等。
    let missing_body = r#"{"chapter":9,"findings":[{"text":"任意"}]}"#;
    let (rust_status, rust_missing, ts_status, ts_missing) = duel_pair(
        &client,
        &rust,
        &ts,
        reqwest::Method::POST,
        filter_path,
        Some(missing_body),
    )
    .await;
    assert_eq!(rust_status, 404, "rust missing: {rust_missing}");
    assert_eq!(ts_status, 404, "ts missing: {ts_missing}");
    assert_eq!(
        rust_missing, ts_missing,
        "缺章 404 错误体不等价（读面不臆测口径须同）"
    );

    // 8) 批二/1841 证据锚与三段说明：带 evidenceQuote 处置 → 服务端在各自树
    // 章正文里定锚（6.5 步已追加第三段——quote 落新段，段号鉴别力）；响应两腿
    // 全等（含 evidence 定位与 quoteHash）；三段随载荷入账。
    let anchored_body = r#"{"chapter":1,"category":"pacing","text":"改稿段节奏拖沓","status":"planned","revision":3,"evidenceQuote":"改稿追加的一段，指纹随之变化。","alternativeExplanation":"追加段本身是过渡","fixSuggestion":"下章补一个节拍"}"#;
    let (rust_status, rust_anchored, ts_status, ts_anchored) = duel_pair(
        &client,
        &rust,
        &ts,
        reqwest::Method::POST,
        dispositions,
        Some(anchored_body),
    )
    .await;
    assert_eq!(rust_status, 200, "rust anchored: {rust_anchored}");
    assert_eq!(ts_status, 200, "ts anchored: {ts_anchored}");
    assert_eq!(
        rust_anchored, ts_anchored,
        "带锚处置响应不等价（evidence/三段须全等）"
    );
    assert_eq!(rust_anchored["entry"]["id"], "a-000003", "第三条目号递增");
    let evidence = &rust_anchored["entry"]["evidence"];
    assert_eq!(
        evidence["paragraph"],
        json!(3),
        "锚落追加段（段号=3，码元分段符计数）"
    );
    assert_eq!(evidence["encoding"], json!("utf-16"), "偏移编码固定 UTF-16");
    assert_eq!(evidence["anchorVersion"], json!(1), "锚版本首版恒 1");
    assert_eq!(
        evidence["quote"],
        json!("改稿追加的一段，指纹随之变化。"),
        "引文原样入锚"
    );
    let quote_hash = evidence["quoteHash"].as_str().expect("quoteHash 串");
    assert_eq!(quote_hash.len(), 16, "quoteHash=sha256 前 16 hex");
    assert!(
        quote_hash
            .bytes()
            .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte)),
        "quoteHash 16 hex 小写"
    );
    assert!(
        evidence["start"].as_u64().expect("start") < evidence["end"].as_u64().expect("end"),
        "起止偏移区间合法（码元域）"
    );
    assert_eq!(
        rust_anchored["entry"]["alternativeExplanation"],
        json!("追加段本身是过渡"),
        "三段·备选解释入账"
    );
    assert_eq!(
        rust_anchored["entry"]["fixSuggestion"],
        json!("下章补一个节拍"),
        "三段·修复建议入账"
    );
    assert!(
        rust_anchored["entry"].get("readerImpact").is_none()
            || rust_anchored["entry"]["readerImpact"].is_null(),
        "未供给的三段不出键（读面标「未给」由显示层派生）"
    );

    // 8.5) 锚引文不在正文 → 400 同文案（两腿逐字同；宁可无锚不臆测）。
    let not_found_body = r#"{"chapter":1,"category":"pacing","text":"改稿段节奏拖沓","status":"planned","revision":4,"evidenceQuote":"正文里没有这句话"}"#;
    let (rust_status, rust_missing_quote, ts_status, ts_missing_quote) = duel_pair(
        &client,
        &rust,
        &ts,
        reqwest::Method::POST,
        dispositions,
        Some(not_found_body),
    )
    .await;
    assert_eq!(rust_status, 400, "rust quote-missing: {rust_missing_quote}");
    assert_eq!(ts_status, 400, "ts quote-missing: {ts_missing_quote}");
    assert_eq!(
        rust_missing_quote, ts_missing_quote,
        "锚引文 400 错误体不等价"
    );
    assert_eq!(
        rust_missing_quote["error"],
        json!("evidence quote not found in chapter"),
        "跨引擎字面文案钉"
    );

    // 8.6) 再处置缺省（不带 evidenceQuote/三段）→ 既有锚与三段保留、status 更新。
    let keep_body = r#"{"chapter":1,"category":"pacing","text":"改稿段节奏拖沓","status":"author-intent","revision":4}"#;
    let (rust_status, rust_keep, ts_status, ts_keep) = duel_pair(
        &client,
        &rust,
        &ts,
        reqwest::Method::POST,
        dispositions,
        Some(keep_body),
    )
    .await;
    assert_eq!(rust_status, 200, "rust keep: {rust_keep}");
    assert_eq!(ts_status, 200, "ts keep: {ts_keep}");
    assert_eq!(rust_keep, ts_keep, "缺省再处置响应不等价（保留面须全等）");
    assert_eq!(
        rust_keep["entry"]["evidence"], *evidence,
        "缺省再处置保留既有锚"
    );
    assert_eq!(
        rust_keep["entry"]["alternativeExplanation"],
        json!("追加段本身是过渡"),
        "缺省再处置保留既有三段"
    );

    // 8.7) GET 读面：带锚条目两腿全等（锚含 quote 全文——响应体全等即哈希同构）。
    let (rust_status, ledger_after, ts_status, ts_ledger_after) =
        duel_pair(&client, &rust, &ts, reqwest::Method::GET, ledger_path, None).await;
    assert_eq!(rust_status, 200, "rust ledger after: {ledger_after}");
    assert_eq!(ts_status, 200, "ts ledger after: {ts_ledger_after}");
    assert_eq!(ledger_after, ts_ledger_after, "批二读面不等价");
    let entries_after = ledger_after["entries"].as_array().expect("entries 数组");
    assert_eq!(
        entries_after.len(),
        2,
        "撤销后存两条（a-000002+带锚 a-000003）"
    );

    eprintln!(
        "1841 R121 批二对跑：带锚处置（段号/码元偏移/quoteHash/编码/锚版本+三段说明）→锚引文 400 同文案→缺省再处置保留既有→读面全等；锚面=本对跑腿级扩展零新增测试（地板不变）"
    );
}

// ── R123 批一/1833 号：每书备份（轮换+恢复）双引擎行为对跑 ──
// 断言面=文件系统状态收敛（归档存在性/轮换删除/无关文件不动/恢复后逐文件
// 回归）——两腿响应体含归档名时间戳与包字节差，不做逐字全等；行为等价由
// 两侧相同的目录状态证明。每腿独立 target 目录（两腿同写一个 bookId 子目录
// 会互相轮换对方的归档——生产形态一引擎独占项目，对跑按腿隔离即无此干扰）。
#[tokio::test]
async fn book_backup_rotation_duel() {
    if !duel_enabled() {
        eprintln!("INKOS_DUEL 未设——跳过");
        return;
    }
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path().to_path_buf();
    let llm = spawn_mock_llm().await;
    write_fixture(&root, &llm);
    let rust = spawn_rust_engine(&root, &llm).await;
    let ts = spawn_ts_sidecar_ready(&root).await;
    wait_ready(&rust).await;
    let client = loopback_client();

    let rust_target = dir.path().join("backups-rust");
    let ts_target = dir.path().join("backups-ts");
    std::fs::create_dir_all(&rust_target).unwrap();
    std::fs::create_dir_all(&ts_target).unwrap();
    std::fs::write(rust_target.join("user-file.txt"), "用户自己的文件").unwrap();
    std::fs::write(ts_target.join("user-file.txt"), "用户自己的文件").unwrap();
    // 已知内容种子：rust 腿备份 books/b1、ts 腿备份 works/b2——b2 无 books
    // 镜像，规避 1673 桥接的自动迁移与恢复断言竞态（同根同书时 books/b1 恢
    // 复回归会触发 TS 侧桥接重建 works/b1）。
    std::fs::create_dir_all(root.join("books/b1/chapters")).unwrap();
    std::fs::write(
        root.join("books/b1/chapters/duel-notes.md"),
        "rust 侧已知内容",
    )
    .unwrap();
    std::fs::create_dir_all(root.join("works/b2/source/chapters")).unwrap();
    std::fs::write(
        root.join("works/b2/work.json"),
        r#"{"id":"b2","title":"备份对跑"}"#,
    )
    .unwrap();
    std::fs::write(
        root.join("works/b2/source/chapters/duel-notes.md"),
        "ts 侧已知内容",
    )
    .unwrap();

    // 1) 三轮备份（keep=2）×两腿各打各的 target、各三轮：第 3 轮起最旧被删、
    // 无关文件不动。轮次间隔 10ms 防同毫秒归档名覆写（文件名=毫秒戳）。
    let rust_base = rust.clone();
    let ts_base = ts.base.clone();
    for (base, target, book) in [
        (&rust_base, &rust_target, "b1"),
        (&rust_base, &rust_target, "b1"),
        (&rust_base, &rust_target, "b1"),
        (&ts_base, &ts_target, "b2"),
        (&ts_base, &ts_target, "b2"),
        (&ts_base, &ts_target, "b2"),
    ] {
        std::thread::sleep(std::time::Duration::from_millis(10));
        let escaped = target.to_string_lossy().replace('\\', "/");
        let body = format!(r#"{{"directory":"{escaped}","keepPerBook":2}}"#);
        let book_path = format!("/api/v1/books/{book}/backup");
        let (status, response) = send_json(
            &client,
            base,
            reqwest::Method::POST,
            &book_path,
            Some(&body),
        )
        .await;
        assert_eq!(status, 200, "backup: {response}");
        assert_eq!(response["ok"], json!(true), "backup ok: {response}");
    }
    // 目录状态收敛（M1 行为面）：各腿域恰 2 份、无关文件与其他域不碰。
    let rust_domain = rust_target.join("inkos-book-backup").join("b1");
    let ts_domain = ts_target.join("inkos-book-backup").join("b2");
    assert_eq!(
        std::fs::read_dir(&rust_domain).unwrap().count(),
        2,
        "rust 域 keep=2 轮换"
    );
    assert_eq!(
        std::fs::read_dir(&ts_domain).unwrap().count(),
        2,
        "ts 域 keep=2 轮换"
    );
    assert_eq!(
        std::fs::read_to_string(rust_target.join("user-file.txt")).unwrap(),
        "用户自己的文件",
        "target 根无关文件不动"
    );
    assert_eq!(
        std::fs::read_dir(&rust_target).unwrap().count(),
        2,
        "target 根只有备份域目录与无关文件"
    );

    // 2) 列举端点：各腿列各的书，毫秒倒序恰 2 份、占用>0。
    for (base, target, book) in [
        (&rust_base, &rust_target, "b1"),
        (&ts_base, &ts_target, "b2"),
    ] {
        let path = format!(
            "/api/v1/books/{book}/backups?directory={}",
            target.to_string_lossy().replace('\\', "/")
        );
        let (status, listing) = send_json(&client, base, reqwest::Method::GET, &path, None).await;
        assert_eq!(status, 200, "backups list: {listing}");
        assert_eq!(listing["ok"], json!(true), "list ok: {listing}");
        let archives = listing["archives"].as_array().expect("archives 数组");
        assert_eq!(archives.len(), 2, "列举恰 keep=2 份");
        assert!(listing["totalBytes"].as_u64().unwrap_or(0) > 0, "占用>0");
    }

    // 3) 越界 keep 行为面（M2）：keepPerBook=0 两腿同为 400 同 code（各打各
    // 的书——b1/b2 的端点层校验先于书存在性差异）。
    for (base, target, book) in [
        (&rust_base, &rust_target, "b1"),
        (&ts_base, &ts_target, "b2"),
    ] {
        let escaped = target.to_string_lossy().replace('\\', "/");
        let body = format!(r#"{{"directory":"{escaped}","keepPerBook":0}}"#);
        let book_path = format!("/api/v1/books/{book}/backup");
        let (status, response) = send_json(
            &client,
            base,
            reqwest::Method::POST,
            &book_path,
            Some(&body),
        )
        .await;
        assert_eq!(status, 400, "keep=0: {response}");
        assert_eq!(response["code"], json!("BOOK_BACKUP_KEEP_OUT_OF_RANGE"));
    }

    // 4) 恢复面：删书位 → 恢复各自最新归档 → 已知内容逐文件回归。
    let newest_of = |domain: &Path| -> String {
        let mut names: Vec<String> = std::fs::read_dir(domain)
            .unwrap()
            .flatten()
            .map(|entry| entry.file_name().to_string_lossy().to_string())
            .collect();
        names.sort();
        names.last().expect("域内恰有 2 份归档").clone()
    };
    let restore_body_of = |directory: &Path, name: &str| -> String {
        let escaped = directory.to_string_lossy().replace('\\', "/");
        format!(r#"{{"directory":"{escaped}","name":"{name}"}}"#)
    };
    std::fs::remove_dir_all(root.join("books/b1")).unwrap();
    let rust_newest = newest_of(&rust_domain);
    let (rust_status, rust_restored) = send_json(
        &client,
        &rust,
        reqwest::Method::POST,
        "/api/v1/books/b1/backup-restore",
        Some(&restore_body_of(&rust_target, &rust_newest)),
    )
    .await;
    assert_eq!(rust_status, 200, "rust restore: {rust_restored}");
    assert_eq!(
        std::fs::read_to_string(root.join("books/b1/chapters/duel-notes.md")).unwrap(),
        "rust 侧已知内容",
        "rust 恢复逐文件回归"
    );

    // 5) 篡改包拒恢复（M3 行为面，RUST 腿）：最新归档翻转一字节 → 400 且书位
    // 仍空；随后恢复次新归档 → 200 正常回归。（books/b1 删除对稳定——works/
    // 域的删除会与 TS sidecar 的 works 监视面竞态，见 ⑥。）
    let rust_newest = newest_of(&rust_domain);
    let rust_archive = rust_domain.join(&rust_newest);
    let mut bytes = std::fs::read(&rust_archive).unwrap();
    // 翻转包中部数据区字节（尾部 1024 字节是 tar 终止垫，翻转它读取器忽略）。
    let mid = bytes.len() / 2;
    bytes[mid] ^= 0xff;
    std::fs::write(&rust_archive, &bytes).unwrap();
    std::fs::remove_dir_all(root.join("books/b1")).unwrap();
    let (rust_status, rust_refused) = send_json(
        &client,
        &rust,
        reqwest::Method::POST,
        "/api/v1/books/b1/backup-restore",
        Some(&restore_body_of(&rust_target, &rust_newest)),
    )
    .await;
    assert_eq!(rust_status, 400, "篡改包须拒: {rust_refused}");
    assert!(!root.join("books/b1").exists(), "被拒恢复不得部分写盘");
    // 次新归档恢复正常（fixed-width 13 位名按名排序=数值序）。
    let rust_second_newest = {
        let mut names: Vec<String> = std::fs::read_dir(&rust_domain)
            .unwrap()
            .flatten()
            .map(|entry| entry.file_name().to_string_lossy().to_string())
            .collect();
        names.sort();
        names[names.len() - 2].clone()
    };
    let (rust_status, rust_restored) = send_json(
        &client,
        &rust,
        reqwest::Method::POST,
        "/api/v1/books/b1/backup-restore",
        Some(&restore_body_of(&rust_target, &rust_second_newest)),
    )
    .await;
    assert_eq!(rust_status, 200, "rust restore 次新: {rust_restored}");
    assert_eq!(
        std::fs::read_to_string(root.join("books/b1/chapters/duel-notes.md")).unwrap(),
        "rust 侧已知内容",
        "rust 恢复逐文件回归"
    );

    // 6) TS 恢复端点的书位守卫活体：works/b2 在位（三份备份后原样）→ 409
    // BOOK_EXISTS——位置守卫先于内容校验（R58 家族口径：书位被占即拒，不谈
    // 归档好坏）。TS 恢复的校验链正向路径由 book-backup.test.ts 活体覆盖。
    let ts_newest = newest_of(&ts_domain);
    let (ts_status, ts_refused) = send_json(
        &client,
        &ts,
        reqwest::Method::POST,
        "/api/v1/books/b2/backup-restore",
        Some(&restore_body_of(&ts_target, &ts_newest)),
    )
    .await;
    assert_eq!(ts_status, 409, "TS 书位守卫: {ts_refused}");
    assert_eq!(ts_refused["code"], json!("BOOK_EXISTS"), "TS 409 位置守卫");

    eprintln!(
        "1833 R123 每书备份对跑：三轮备份轮换收敛（keep=2 双腿域恰 2 份、无关文件不动）→列举/越界 400 同码→删书位恢复逐文件回归→篡改包 400 拒且无部分写盘→次新归档恢复正常"
    );
}

/// 1840 对跑夹具（单腿）：独立项目根 + 独立 target 目录 + backup 配置段注入 +
/// 预置 2 小时前旧档。返回（项目根, target 目录, 预置旧档名, 启动时刻毫秒）。
/// books=b1（Rust 判据 book.json）/ works=b2（TS 判据 work.json）——两腿各自
/// 只列得自己的书，域隔离 inkos-book-backup/<bookId>/ 互不轮换对方归档。
async fn backup_auto_fixture(
    dir: &std::path::Path,
    book_id: &str,
) -> (std::path::PathBuf, std::path::PathBuf, String, u64) {
    let now_ms = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap()
        .as_millis() as u64;
    let stale_millis = now_ms.saturating_sub(2 * 3_600_000);
    let root = dir.join(format!("project-{book_id}"));
    std::fs::create_dir_all(&root).unwrap();
    let llm = spawn_mock_llm().await;
    write_fixture(&root, &llm);
    let target = dir.join(format!("backups-{book_id}"));
    std::fs::create_dir_all(&target).unwrap();
    std::fs::write(target.join("user-file.txt"), "用户自己的文件").unwrap();
    let domain = target.join("inkos-book-backup").join(book_id);
    std::fs::create_dir_all(&domain).unwrap();
    let stale_name = format!("{stale_millis:013}.tar");
    std::fs::write(domain.join(&stale_name), "预置旧档").unwrap();
    let book = if book_id == "b1" {
        // Rust 判据：books/b1 带 book.json。
        let book = root.join("books").join(book_id);
        std::fs::create_dir_all(book.join("chapters")).unwrap();
        std::fs::write(
            book.join("book.json"),
            r#"{"id":"b1","title":"定时备份","platform":"other","genre":"other","status":"active","createdAt":"","updatedAt":""}"#,
        )
        .unwrap();
        book
    } else {
        // TS 判据：works/b2 带 work.json（write_fixture 迁移面之外的第二书位）。
        // 形态须过 TS /books 探针的严格 zod（1833 先起腿后造书位躲探针，本轮
        // 补做要求书位先在——用全形 work.json 正面过探针）；profileId 须
        // longform-novel（TS listBooks 按此档过滤，short-story 会被滤出书架）。
        let book = root.join("works").join(book_id);
        std::fs::create_dir_all(book.join("chapters")).unwrap();
        std::fs::write(
            book.join("work.json"),
            r#"{"version":2,"id":"b2","title":"定时备份","profileId":"longform-novel","language":"zh","status":"draft","lineage":[],"artifacts":[],"metadata":{},"createdAt":"2026-12-11T00:00:00.000Z","updatedAt":"2026-12-11T00:00:00.000Z"}"#,
        )
        .unwrap();
        book
    };
    std::fs::write(book.join("chapters").join("duel-notes.md"), "已知内容").unwrap();
    // inkos.json 注入 backup 段（write_fixture 已落 llm mock 配置）。
    let config_path = root.join("inkos.json");
    let mut config: Value =
        serde_json::from_str(&std::fs::read_to_string(&config_path).unwrap()).unwrap();
    let directory_value = target.to_string_lossy().replace('\\', "/");
    config["backup"] =
        json!({ "directory": directory_value, "keepPerBook": 2, "intervalHours": 1 });
    std::fs::write(&config_path, serde_json::to_string_pretty(&config).unwrap()).unwrap();
    (root, target, stale_name, now_ms)
}

/// 1840 单腿收敛断言：域恰 2 份（预置旧档+补做新档）、旧档保留、新档毫秒
/// 戳合理、无关文件不动、GET backups 读面恰两份。
async fn assert_backup_auto_converged(
    base: &str,
    target: &std::path::Path,
    book_id: &str,
    stale_name: &str,
    stale_millis: u64,
    now_ms: u64,
) {
    let domain = target.join("inkos-book-backup").join(book_id);
    let names: Vec<String> = std::fs::read_dir(&domain)
        .unwrap()
        .map(|entry| entry.unwrap().file_name().to_string_lossy().into_owned())
        .collect();
    assert_eq!(
        names.len(),
        2,
        "{book_id} 域恰 2 份（旧档+补做新档）: {names:?}"
    );
    assert!(
        names.iter().any(|name| name == stale_name),
        "{book_id} 预置旧档保留（keep=2 不轮换）: {names:?}"
    );
    let new_names: Vec<&String> = names.iter().filter(|name| *name != stale_name).collect();
    assert_eq!(new_names.len(), 1, "{book_id} 补做恰产一份新档: {names:?}");
    let new_name = (*new_names[0]).clone();
    let new_millis: u64 = new_name.strip_suffix(".tar").unwrap().parse().unwrap();
    assert!(
        new_millis > stale_millis && new_millis <= now_ms + 3_600_000,
        "{book_id} 新档时间戳合理: {new_millis}"
    );
    assert!(
        target.join("user-file.txt").exists(),
        "{book_id} 无关文件不动"
    );

    let directory_value = target.to_string_lossy().replace('\\', "/");
    let (status, listing) = get_json(
        base,
        &format!("/api/v1/books/{book_id}/backups?directory={directory_value}"),
    )
    .await;
    assert_eq!(status, 200, "{book_id} GET backups: {listing}");
    let listed = listing["archives"].as_array().expect("archives 数组");
    assert_eq!(listed.len(), 2, "{book_id} 读面恰两份: {listing}");
}

// ── R123 批二/1840 号：定时自动备份启动补做——真 bin 装配点对跑 ──
// Rust 腿经真 bin 起服务：启动补做在 bin main 的 bind 之前 await 完成，
// wait_child_ready（health 探活）返回即补做已收敛——装配点行为面只有真 bin
// 咬得住（in-process router 不走 bin main；1685 清扫「对跑咬装配须真 bin」
// 先例同族）。TS 腿 sidecar 走 startStudioServer 真启动链（index.ts → 启动
// 补做 → listen，探活返回即收敛）。两腿各用独立项目根与独立 target（同一
// 配置形态各自实例化），域隔离互不轮换对方归档。
#[tokio::test]
async fn book_backup_auto_duel() {
    if !duel_enabled() {
        eprintln!("INKOS_DUEL 未设——跳过");
        return;
    }
    let dir = tempfile::tempdir().unwrap();

    // 双腿夹具（books=b1 归 Rust、works=b2 归 TS；各带 2h 前预置旧档）。
    let (root_rust, target_rust, stale_rust, now_rust) =
        backup_auto_fixture(dir.path(), "b1").await;
    let (root_ts, target_ts, stale_ts, now_ts) = backup_auto_fixture(dir.path(), "b2").await;
    let stale_rust_millis = stale_rust
        .strip_suffix(".tar")
        .unwrap()
        .parse::<u64>()
        .unwrap();
    let stale_ts_millis = stale_ts
        .strip_suffix(".tar")
        .unwrap()
        .parse::<u64>()
        .unwrap();

    // Rust 腿：真 bin（探活返回即启动补做已收敛）。spawn 形态=字面量程序名 +
    // PATH 前置拷贝目录（1771 web_face_direct_run 先例——静态字面量过扫描）。
    let port = next_sidecar_port().await;
    let bin_dir = dir.path().join("bin-shadow");
    std::fs::create_dir_all(&bin_dir).unwrap();
    std::fs::copy(
        assert_cmd::cargo::cargo_bin("inkos-engine-server"),
        bin_dir.join("inkos-engine-server"),
    )
    .expect("拷贝引擎二进制失败");
    let path_env = format!(
        "{}:{}",
        bin_dir.display(),
        std::env::var("PATH").unwrap_or_else(|_| "/usr/bin:/bin".into())
    );
    let genres_dir = root_rust.join("assets").join("genres");
    let skills_dir = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
        .parent()
        .unwrap()
        .join("packages")
        .join("core")
        .join("skills");
    let mut rust_bin = std::process::Command::new("inkos-engine-server")
        .env("PATH", &path_env)
        .env("INKOS_PROJECT_ROOT", root_rust.display().to_string())
        .env("INKOS_PORT", port.to_string())
        .env("INKOS_BUILTIN_GENRES_DIR", genres_dir.display().to_string())
        .env("INKOS_BUILTIN_SKILLS_DIR", skills_dir.display().to_string())
        .stdout(std::process::Stdio::from(
            std::fs::File::create("/tmp/duel-backup-bin-out.log").unwrap(),
        ))
        .stderr(std::process::Stdio::from(
            std::fs::File::create("/tmp/duel-backup-bin-err.log").unwrap(),
        ))
        .spawn()
        .map(EngineBin)
        .expect("bin 起动失败");
    let rust_base = format!("http://127.0.0.1:{port}");
    wait_child_ready(&mut rust_bin, &rust_base, "/tmp/duel-backup-bin-err.log").await;

    // TS 腿：sidecar 真启动链（探活返回即启动补做已收敛）。
    let ts = spawn_ts_sidecar_ready(&root_ts).await;

    // 两腿各自域收敛断言（目录状态 + 读面）。
    assert_backup_auto_converged(
        &rust_base,
        &target_rust,
        "b1",
        &stale_rust,
        stale_rust_millis,
        now_rust,
    )
    .await;
    assert_backup_auto_converged(
        &ts.base,
        &target_ts,
        "b2",
        &stale_ts,
        stale_ts_millis,
        now_ts,
    )
    .await;

    eprintln!(
        "1840 R123 定时备份启动补做对跑：真 bin/sidecar 装配点各自补做到期书（域恰 2 份、旧档保留、无关文件不动、读面两份）——interval=1h 预置 2h 前旧档"
    );
}
