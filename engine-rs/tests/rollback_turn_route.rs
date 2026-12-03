//! R87 批二回退端点（1760 批一数据面 + 1762 端点接线）——产品引擎侧路由活体。
//!
//! TS 对偶测试 `packages/studio/src/__tests__/rollback-turn-routes.test.ts`
//! 同水位镜像（1695 两腿成对纪律）：契约逐字段同源——turnIndex 形态守卫
//! 400 INVALID_TURN_INDEX / 越界与 plan-null 404 TURN_NOT_FOUND / 缺会话
//! 404 / 成功回退 = branch 到该轮 request_started 锚前一事件（append-only
//! 可切回）/ 触碰面走 utils::turn_rollback_plan（write_truth_file 表内
//! ProjectWrite 工具正判定）/ filesRolledBack 恒 false 显式备案（批三
//! 文件字节面还原未接线）。
//!
//! 经完整 router_books 跑（与真实挂载一致），避免直接调 handler 的提取器
//! 差异（405 假红教训）。

use std::path::Path;
use std::sync::Arc;

use axum::http::StatusCode;
use serde_json::{json, Value};
use tower::ServiceExt;

/// 经完整路由跑（与真实挂载一致）。
fn app(root: &Path) -> axum::Router {
    use inkos_engine::llm::agent_router::{AgentRouter, LlmEndpointConfig};
    use inkos_engine::server::audit_route::AuditRuntime;
    use inkos_engine::server::books_routes::BooksRuntime;
    use inkos_engine::server::write_next_route::{WriteNextRunner, WriteNextRuntime};
    let hub = Arc::new(inkos_engine::server::sse::BroadcastHub::new());
    let state = Arc::new(inkos_engine::state::manager::StateManager::new(
        root.to_path_buf(),
    ));
    let router = Arc::new(AgentRouter::new(
        LlmEndpointConfig {
            context_window_tokens: 128_000,
            base_url: "http://127.0.0.1:9".into(),
            api_key: "k".into(),
            model: "m".into(),
            max_tokens: 4096,
            extra_headers: std::collections::HashMap::new(),
        },
        std::collections::HashMap::new(),
    ));
    let runner: WriteNextRunner = Arc::new(
        |_state: Arc<inkos_engine::state::manager::StateManager>,
         _book_id: String,
         _word_count: Option<u32>,
         _temperature: Option<f64>,
         _abort: inkos_engine::interaction::agent_loop::AbortHandle,
         _context: Option<String>| {
            Box::pin(async {
                Err::<inkos_engine::pipeline::write_next::ChapterPipelineResult, String>(
                    "rollback turn route: write face not exercised".to_string(),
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
    let audit = AuditRuntime {
        hub: hub.clone(),
        state: state.clone(),
        router: router.clone(),
        builtin_genres_dir: root.join("assets").join("genres"),
    };
    let books = BooksRuntime {
        hub,
        state,
        router,
        builtin_genres_dir: root.join("assets").join("genres"),
        revision_gate: Default::default(),
    };
    inkos_engine::server::router_books(
        inkos_engine::server::AppState {
            version: "test".to_string(),
        },
        write_next.hub.clone(),
        write_next,
        audit,
        books,
    )
}

async fn call(
    app: axum::Router,
    method: &str,
    uri: &str,
    body: Option<&str>,
) -> (StatusCode, Value) {
    let mut builder = axum::http::Request::builder().method(method).uri(uri);
    if body.is_some() {
        builder = builder.header("content-type", "application/json");
    }
    let response = app
        .oneshot(
            builder
                .body(axum::body::Body::from(body.unwrap_or_default().to_string()))
                .unwrap(),
        )
        .await
        .unwrap();
    let status = response.status();
    let bytes = axum::body::to_bytes(response.into_body(), usize::MAX)
        .await
        .unwrap();
    let parsed = if bytes.is_empty() {
        Value::Null
    } else {
        serde_json::from_slice(&bytes).unwrap_or(Value::Null)
    };
    (status, parsed)
}

/// 播种两轮 transcript：第 0 轮纯对话；第 1 轮带 write_truth_file 写链工具
/// 执行（mutation-kind golden 表内 ProjectWrite——表外名走 unknown 突变支，
/// 彼形态由 1760 golden 向量钉定，此处钉表内工具的正判定面）。
fn seed_transcript(root: &Path, session_id: &str) {
    let dir = root.join(".inkos").join("sessions");
    std::fs::create_dir_all(&dir).unwrap();
    // json! 宏不支持对象展开——用合并 helper 组装公共头。
    let event = |head: Value, tail: Value| -> Value {
        let mut merged = head.as_object().cloned().unwrap();
        if let Some(tail_obj) = tail.as_object() {
            for (key, value) in tail_obj {
                merged.insert(key.clone(), value.clone());
            }
        }
        Value::Object(merged)
    };
    let head = || json!({ "version": 1, "sessionId": session_id });
    let events = vec![
        event(
            head(),
            json!({ "type": "session_created", "seq": 0, "timestamp": 1_000u64, "bookId": null, "title": null, "createdAt": 1_000u64, "updatedAt": 1_000u64 }),
        ),
        event(
            head(),
            json!({ "type": "request_started", "seq": 1, "timestamp": 1_001u64, "requestId": "r0", "input": "先打个招呼" }),
        ),
        event(
            head(),
            json!({ "type": "message", "seq": 2, "timestamp": 1_001u64, "requestId": "r0", "uuid": "u0", "parentUuid": null, "role": "user", "message": { "text": "先打个招呼" } }),
        ),
        event(
            head(),
            json!({ "type": "message", "seq": 3, "timestamp": 1_001u64, "requestId": "r0", "uuid": "u0a", "parentUuid": "u0", "role": "assistant", "display": { "completion": { "status": "answered", "message": "你好。" } }, "message": { "text": "你好。" } }),
        ),
        event(
            head(),
            json!({ "type": "request_committed", "seq": 4, "timestamp": 1_002u64, "requestId": "r0" }),
        ),
        event(
            head(),
            json!({ "type": "request_started", "seq": 5, "timestamp": 1_003u64, "requestId": "r1", "input": "写第一章" }),
        ),
        event(
            head(),
            json!({ "type": "message", "seq": 6, "timestamp": 1_003u64, "requestId": "r1", "uuid": "u1", "parentUuid": "u0a", "role": "user", "message": { "text": "写第一章" } }),
        ),
        event(
            head(),
            json!({ "type": "message", "seq": 7, "timestamp": 1_003u64, "requestId": "r1", "uuid": "u1a", "parentUuid": "u1", "role": "assistant", "display": { "completion": { "status": "delivered", "message": "写好了。" }, "toolExecutions": [{ "tool": "write_truth_file", "args": { "path": "chapters/0001_风起.md" }, "result": { "ok": true } }] }, "message": { "text": "写好了。" } }),
        ),
        event(
            head(),
            json!({ "type": "request_committed", "seq": 8, "timestamp": 1_004u64, "requestId": "r1" }),
        ),
    ];
    let lines: Vec<String> = events
        .iter()
        .map(|event| serde_json::to_string(event).unwrap())
        .collect();
    std::fs::write(
        dir.join(format!("{session_id}.jsonl")),
        format!("{}\n", lines.join("\n")),
    )
    .unwrap();
}

#[tokio::test]
async fn rollback_turn_branches_to_before_anchor_and_lists_touched_files() {
    let root = tempfile::tempdir().unwrap();
    seed_transcript(root.path(), "sess-rb");
    let app = app(root.path());

    let (status, body) = call(
        app.clone(),
        "POST",
        "/api/v1/sessions/sess-rb/rollback-turn",
        Some(r#"{ "turnIndex": 1 }"#),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "body={body}");
    assert_eq!(body["ok"], json!(true));
    // replay 语义：head = 锚前一事件 seq（第 0 轮 committed）
    assert_eq!(body["head"], json!(4));
    assert_eq!(body["branchCount"], json!(1));
    assert_eq!(body["rolledBackTurns"], json!(1));
    // 触碰面：写链工具（path 键=文件级）进触碰面
    assert_eq!(body["touchedFiles"], json!(["chapters/0001_风起.md"]));
    assert_eq!(body["hasMutatingTools"], json!(true));
    assert_eq!(body["hasUnknownMutation"], json!(false));
    // 批三备案：字节面还原未接线，恒 false 显式声明
    assert_eq!(body["filesRolledBack"], json!(false));
    assert!(body["filesNote"].is_string());

    // append-only 可切回：branch 后 derive head 同步移动
    let (status, derived) = call(app, "GET", "/api/v1/sessions/sess-rb", None).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(derived["session"]["head"], json!(4));
    assert_eq!(derived["session"]["branchCount"], json!(1));
}

#[tokio::test]
async fn rollback_turn_rejects_malformed_out_of_range_and_missing_sessions() {
    let root = tempfile::tempdir().unwrap();
    seed_transcript(root.path(), "sess-rb");
    let app = app(root.path());

    // 形态守卫：负数/小数/字符串/缺参 → 400 INVALID_TURN_INDEX
    for payload in [
        r#"{ "turnIndex": -1 }"#,
        r#"{ "turnIndex": 1.5 }"#,
        r#"{ "turnIndex": "0" }"#,
        r#"{}"#,
    ] {
        let (status, body) = call(
            app.clone(),
            "POST",
            "/api/v1/sessions/sess-rb/rollback-turn",
            Some(payload),
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "payload={payload}");
        assert_eq!(body["error"]["code"], json!("INVALID_TURN_INDEX"));
    }

    // 越界（两轮：0/1 合法，2 越界；plan null 判据复判）→ 404 TURN_NOT_FOUND
    let (status, body) = call(
        app.clone(),
        "POST",
        "/api/v1/sessions/sess-rb/rollback-turn",
        Some(r#"{ "turnIndex": 2 }"#),
    )
    .await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    assert_eq!(body["error"]["code"], json!("TURN_NOT_FOUND"));

    // 缺会话 → 404 平铺
    let (status, body) = call(
        app,
        "POST",
        "/api/v1/sessions/sess-missing/rollback-turn",
        Some(r#"{ "turnIndex": 0 }"#),
    )
    .await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    assert_eq!(body["error"], json!("Session not found"));
}

#[tokio::test]
async fn rollback_turn_zero_revokes_all_turns_with_cross_round_touched_set() {
    let root = tempfile::tempdir().unwrap();
    seed_transcript(root.path(), "sess-rb");
    let app = app(root.path());

    let (status, body) = call(
        app,
        "POST",
        "/api/v1/sessions/sess-rb/rollback-turn",
        Some(r#"{ "turnIndex": 0 }"#),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "body={body}");
    // 撤销面 = 该轮及其后全部轮次——第 1 轮的写链工具进触碰面
    //（plan 面是「撤销范围内的触碰」非「该轮触碰」）
    assert_eq!(body["rolledBackTurns"], json!(2));
    assert_eq!(body["touchedFiles"], json!(["chapters/0001_风起.md"]));
    assert_eq!(body["hasMutatingTools"], json!(true));
}
