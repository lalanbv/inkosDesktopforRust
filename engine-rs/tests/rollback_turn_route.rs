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
            json!({ "type": "message", "seq": 2, "timestamp": 1_001u64, "requestId": "r0", "uuid": "u0", "parentUuid": null, "role": "user", "display": { "userInput": { "text": "先打个招呼", "language": "zh", "attachments": [] } }, "message": { "text": "先打个招呼" } }),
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

// ── R87 批三/1765 号：execute:true 文件字节面还原活体 ─────────────
//
// 施工图验收场景「一轮改三章 → 回退 → 三章逐字节还原」产品引擎侧镜像。
// 落盘面 = 章版本链 books/<id>/chapters/.versions/<NNNN>/（archive 每次
// 编辑恰存一档「改前内容」）；还原判定 = 链长计数（turn_rollback_restore_plan，
// 本轮第 N 档内容恒=本轮之前）；R61 互不干扰 = 还原后链长不变（不插档）。
mod execute_restore {
    use super::*;
    use inkos_engine::state::chapter_workspace::{
        archive_chapter_version, list_chapter_versions, ChapterVersionSource,
    };
    use inkos_engine::state::store::FsStateStore;

    const BOOK: &str = "bkrestore";
    const CHAPTERS: [(&str, u32, &str, &str); 3] = [
        (
            "0001_风起.md",
            1,
            "第一章改前正文。",
            "第一章被本轮改写。结尾不同。",
        ),
        ("0002_云涌.md", 2, "第二章改前正文。", "第二章被本轮改写。"),
        ("0003_雷鸣.md", 3, "第三章改前正文。", "第三章被本轮改写。"),
    ];

    async fn seed_book_with_chain_and_transcript(root: &Path, session_id: &str) -> String {
        // 章文件=改后正文；版本链=改前档（模拟既有书在轮内被编辑一次的
        // 落盘效果：edit-controller 先 archive 改前、再覆写本体——同序）。
        let source_dir = root.join("books").join(BOOK);
        let chapters_dir = source_dir.join("chapters");
        std::fs::create_dir_all(&chapters_dir).unwrap();
        for (file, number, before, after) in CHAPTERS {
            std::fs::write(chapters_dir.join(file), after).unwrap();
            archive_chapter_version(
                &FsStateStore,
                source_dir.to_string_lossy().as_ref(),
                number,
                before,
                ChapterVersionSource::Agent,
                1_700_000_000_000 + number as i64,
                &format!("2023-11-14T22:13:2{}.000Z", number),
            )
            .await
            .unwrap();
        }
        // 会话：第 0 轮纯对话；第 1 轮 replace 三章（白名单工具、带 bookId）。
        let dir = root.join(".inkos").join("sessions");
        std::fs::create_dir_all(&dir).unwrap();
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
        let executions: Vec<Value> = CHAPTERS
            .iter()
            .enumerate()
            .map(|(index, (_file, number, _before, after))| {
                json!({
                    "id": format!("te1-{index}"),
                    "tool": "replace_chapter_text",
                    "label": format!("replace 第{number}章"),
                    "status": "completed",
                    "args": { "bookId": BOOK, "chapterNumber": number, "fullText": after },
                    "result": "ok",
                    "startedAt": 1_003u64,
                    "completedAt": 1_004u64,
                })
            })
            .collect();
        let events = [
            event(
                head(),
                json!({ "type": "session_created", "seq": 0, "timestamp": 1_000u64, "bookId": BOOK, "title": null, "createdAt": 1_000u64, "updatedAt": 1_000u64 }),
            ),
            event(
                head(),
                json!({ "type": "request_started", "seq": 1, "timestamp": 1_001u64, "requestId": "r0", "input": "先聊聊" }),
            ),
            event(
                head(),
                json!({ "type": "message", "seq": 2, "timestamp": 1_001u64, "requestId": "r0", "uuid": "u0", "parentUuid": null, "role": "user", "message": { "text": "先聊聊" } }),
            ),
            event(
                head(),
                json!({ "type": "message", "seq": 3, "timestamp": 1_001u64, "requestId": "r0", "uuid": "u0a", "parentUuid": "u0", "role": "assistant", "display": { "completion": { "status": "answered", "message": "好。" } }, "message": { "text": "好。" } }),
            ),
            event(
                head(),
                json!({ "type": "request_committed", "seq": 4, "timestamp": 1_002u64, "requestId": "r0" }),
            ),
            event(
                head(),
                json!({ "type": "request_started", "seq": 5, "timestamp": 1_003u64, "requestId": "r1", "input": "改三章" }),
            ),
            event(
                head(),
                json!({ "type": "message", "seq": 6, "timestamp": 1_003u64, "requestId": "r1", "uuid": "u1", "parentUuid": "u0a", "role": "user", "message": { "text": "改三章" } }),
            ),
            event(
                head(),
                json!({ "type": "message", "seq": 7, "timestamp": 1_003u64, "requestId": "r1", "uuid": "u1a", "parentUuid": "u1", "role": "assistant", "display": { "completion": { "status": "delivered", "message": "改好了。" }, "toolExecutions": executions }, "message": { "text": "改好了。" } }),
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
        let path = dir.join(format!("{session_id}.jsonl"));
        std::fs::write(&path, format!("{}\n", lines.join("\n"))).unwrap();
        source_dir.to_string_lossy().into_owned()
    }

    #[tokio::test]
    async fn execute_true_restores_three_chapters_byte_exact_and_keeps_chain_length() {
        let root = tempfile::tempdir().unwrap();
        let source_dir = seed_book_with_chain_and_transcript(root.path(), "sess-exec").await;
        let app = app(root.path());

        let (status, body) = call(
            app.clone(),
            "POST",
            "/api/v1/sessions/sess-exec/rollback-turn",
            Some(r#"{ "turnIndex": 1, "execute": true }"#),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "body={body}");
        assert_eq!(body["ok"], json!(true));
        assert_eq!(body["rolledBackTurns"], json!(1));
        assert_eq!(body["filesRolledBack"], json!(3));
        assert_eq!(body["fileActions"].as_array().map(Vec::len), Some(3));
        for (index, (_file, number, _before, _after)) in CHAPTERS.iter().enumerate() {
            let action = &body["fileActions"][index];
            assert_eq!(action["bookId"], json!(BOOK));
            assert_eq!(action["chapterNumber"], json!(number));
            assert_eq!(action["action"], json!("restore"));
            assert!(
                action["versionId"]
                    .as_str()
                    .is_some_and(|id| id.contains("_agent_")),
                "versionId 应是 agent 档：{action}"
            );
            assert_eq!(
                action["path"],
                json!(format!("books/{BOOK}/chapters/{}", CHAPTERS[index].0))
            );
        }
        assert_eq!(body["unrestorableMutations"], json!([]));

        // 验收核心：三章逐字节还原 = 改前正文。
        for (file, _number, before, _after) in CHAPTERS {
            let content = std::fs::read_to_string(
                root.path()
                    .join("books")
                    .join(BOOK)
                    .join("chapters")
                    .join(file),
            )
            .unwrap();
            assert_eq!(content, before, "{file} 字节面");
        }

        // R61 互不干扰：还原不插档——每章版本链长度不变（仍各 1 条）。
        for (_file, number, _before, _after) in CHAPTERS {
            let versions = list_chapter_versions(&FsStateStore, &source_dir, number)
                .await
                .unwrap();
            assert_eq!(versions.len(), 1, "第 {number} 章版本链");
            assert_eq!(versions[0].source.as_id_segment(), "agent");
        }

        // 会话面：回退生效（head = 第 0 轮 committed）。
        let (status, derived) = call(app, "GET", "/api/v1/sessions/sess-exec", None).await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(derived["session"]["head"], json!(4));
    }

    #[tokio::test]
    async fn execute_default_keeps_batch_two_contract_and_degradations_are_explicit() {
        let root = tempfile::tempdir().unwrap();
        let _source_dir = seed_book_with_chain_and_transcript(root.path(), "sess-exec").await;
        let app = app(root.path());

        // ① execute 缺省：filesRolledBack 恒 false + filesNote，文件面零触碰。
        let (status, body) = call(
            app.clone(),
            "POST",
            "/api/v1/sessions/sess-exec/rollback-turn",
            Some(r#"{ "turnIndex": 1 }"#),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "body={body}");
        assert_eq!(body["filesRolledBack"], json!(false));
        assert!(body["filesNote"].is_string());
        assert!(
            body["fileActions"].is_null(),
            "缺省形态不得出现 fileActions"
        );
        let untouched = std::fs::read_to_string(
            root.path()
                .join("books")
                .join(BOOK)
                .join("chapters")
                .join(CHAPTERS[0].0),
        )
        .unwrap();
        assert_eq!(untouched, CHAPTERS[0].3);

        // ② 白名单外写工具：降级备案不执行（write_truth_file 无版本链）。
        let dir = root.path().join(".inkos").join("sessions");
        let event = |head: Value, tail: Value| -> Value {
            let mut merged = head.as_object().cloned().unwrap();
            if let Some(tail_obj) = tail.as_object() {
                for (key, value) in tail_obj {
                    merged.insert(key.clone(), value.clone());
                }
            }
            Value::Object(merged)
        };
        let head = || json!({ "version": 1, "sessionId": "sess-mixed" });
        let events = [
            event(
                head(),
                json!({ "type": "session_created", "seq": 0, "timestamp": 1_000u64, "bookId": BOOK, "title": null, "createdAt": 1_000u64, "updatedAt": 1_000u64 }),
            ),
            event(
                head(),
                json!({ "type": "request_started", "seq": 1, "timestamp": 1_001u64, "requestId": "r0", "input": "改一章加真值" }),
            ),
            event(
                head(),
                json!({ "type": "message", "seq": 2, "timestamp": 1_001u64, "requestId": "r0", "uuid": "v0", "parentUuid": null, "role": "user", "message": { "text": "改一章加真值" } }),
            ),
            event(
                head(),
                json!({ "type": "message", "seq": 3, "timestamp": 1_001u64, "requestId": "r0", "uuid": "v0a", "parentUuid": "v0", "role": "assistant", "display": { "completion": { "status": "delivered", "message": "完成。" }, "toolExecutions": [
                { "id": "te0-0", "tool": "replace_chapter_text", "label": "replace 第1章", "status": "completed", "args": { "bookId": BOOK, "chapterNumber": 1, "fullText": "x" }, "result": "ok", "startedAt": 1_001u64, "completedAt": 1_002u64 },
                { "id": "te0-1", "tool": "write_truth_file", "label": "write 真值", "status": "completed", "args": { "bookId": BOOK, "fileName": "current_focus.md", "content": "新焦点" }, "result": "ok", "startedAt": 1_001u64, "completedAt": 1_002u64 }
            ] }, "message": { "text": "完成。" } }),
            ),
            event(
                head(),
                json!({ "type": "request_committed", "seq": 4, "timestamp": 1_002u64, "requestId": "r0" }),
            ),
        ];
        let lines: Vec<String> = events
            .iter()
            .map(|event| serde_json::to_string(event).unwrap())
            .collect();
        std::fs::write(
            dir.join("sess-mixed.jsonl"),
            format!("{}\n", lines.join("\n")),
        )
        .unwrap();
        let (status, body) = call(
            app.clone(),
            "POST",
            "/api/v1/sessions/sess-mixed/rollback-turn",
            Some(r#"{ "turnIndex": 0, "execute": true }"#),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "body={body}");
        assert_eq!(body["filesRolledBack"], json!(1));
        assert_eq!(
            body["fileActions"],
            json!([{ "bookId": BOOK, "chapterNumber": 1, "action": "restore", "versionId": body["fileActions"][0]["versionId"], "path": format!("books/{BOOK}/chapters/{}", CHAPTERS[0].0) }])
        );
        assert_eq!(
            body["unrestorableMutations"],
            json!([{ "tool": "write_truth_file", "reason": "no-version-chain", "count": 1 }])
        );

        // ③ 未知突变工具（表外名）：400 UNSUPPORTED_ROLLBACK——不猜不执行，
        // 且会话未动（400 在 branch 之前抛出）。
        let head = || json!({ "version": 1, "sessionId": "sess-unknown" });
        let events = [
            event(
                head(),
                json!({ "type": "session_created", "seq": 0, "timestamp": 1_000u64, "bookId": BOOK, "title": null, "createdAt": 1_000u64, "updatedAt": 1_000u64 }),
            ),
            event(
                head(),
                json!({ "type": "request_started", "seq": 1, "timestamp": 1_001u64, "requestId": "r0", "input": "神秘工具" }),
            ),
            event(
                head(),
                json!({ "type": "message", "seq": 2, "timestamp": 1_001u64, "requestId": "r0", "uuid": "w0", "parentUuid": null, "role": "user", "message": { "text": "神秘工具" } }),
            ),
            event(
                head(),
                json!({ "type": "message", "seq": 3, "timestamp": 1_001u64, "requestId": "r0", "uuid": "w0a", "parentUuid": "w0", "role": "assistant", "display": { "completion": { "status": "delivered", "message": "完成。" }, "toolExecutions": [
                { "id": "un-0", "tool": "totally_unknown_tool", "label": "未知", "status": "completed", "args": {}, "result": "ok", "startedAt": 1_001u64, "completedAt": 1_002u64 }
            ] }, "message": { "text": "完成。" } }),
            ),
            event(
                head(),
                json!({ "type": "request_committed", "seq": 4, "timestamp": 1_002u64, "requestId": "r0" }),
            ),
        ];
        let lines: Vec<String> = events
            .iter()
            .map(|event| serde_json::to_string(event).unwrap())
            .collect();
        std::fs::write(
            dir.join("sess-unknown.jsonl"),
            format!("{}\n", lines.join("\n")),
        )
        .unwrap();
        let (status, body) = call(
            app.clone(),
            "POST",
            "/api/v1/sessions/sess-unknown/rollback-turn",
            Some(r#"{ "turnIndex": 0, "execute": true }"#),
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "body={body}");
        assert_eq!(body["error"]["code"], json!("UNSUPPORTED_ROLLBACK"));
        let (status, _derived) = call(app, "GET", "/api/v1/sessions/sess-unknown", None).await;
        assert_eq!(status, StatusCode::OK, "400 路径不得动会话");
    }

    #[tokio::test]
    async fn degraded_chains_skip_explicitly_without_guessing() {
        let root = tempfile::tempdir().unwrap();
        seed_book_with_chain_and_transcript(root.path(), "sess-deg").await;
        // 第 2 章清空版本链（新增章语义：本轮之前不存在）；第 3 章链仅 1 档
        //（seed 的 agent 档）而本轮记 2 次 patch——1 < 2 → version-pruned。
        let versions_dir_2 = root
            .path()
            .join("books")
            .join(BOOK)
            .join("chapters")
            .join(".versions")
            .join("0002");
        std::fs::remove_dir_all(&versions_dir_2).unwrap();
        let dir = root.path().join(".inkos").join("sessions");
        let event = |head: Value, tail: Value| -> Value {
            let mut merged = head.as_object().cloned().unwrap();
            if let Some(tail_obj) = tail.as_object() {
                for (key, value) in tail_obj {
                    merged.insert(key.clone(), value.clone());
                }
            }
            Value::Object(merged)
        };
        let head = || json!({ "version": 1, "sessionId": "sess-deg" });
        let events = [
            event(
                head(),
                json!({ "type": "session_created", "seq": 0, "timestamp": 1_000u64, "bookId": BOOK, "title": null, "createdAt": 1_000u64, "updatedAt": 1_000u64 }),
            ),
            event(
                head(),
                json!({ "type": "request_started", "seq": 1, "timestamp": 1_001u64, "requestId": "r0", "input": "改章" }),
            ),
            event(
                head(),
                json!({ "type": "message", "seq": 2, "timestamp": 1_001u64, "requestId": "r0", "uuid": "d0", "parentUuid": null, "role": "user", "message": { "text": "改章" } }),
            ),
            event(
                head(),
                json!({ "type": "message", "seq": 3, "timestamp": 1_001u64, "requestId": "r0", "uuid": "d0a", "parentUuid": "d0", "role": "assistant", "display": { "completion": { "status": "delivered", "message": "完成。" }, "toolExecutions": [
                { "id": "de-0", "tool": "patch_chapter_text", "label": "patch 第2章", "status": "completed", "args": { "bookId": BOOK, "chapterNumber": 2, "targetText": "a", "replacementText": "b" }, "result": "ok", "startedAt": 1_001u64, "completedAt": 1_002u64 },
                { "id": "de-1", "tool": "patch_chapter_text", "label": "patch 第3章 a→b", "status": "completed", "args": { "bookId": BOOK, "chapterNumber": 3, "targetText": "a", "replacementText": "b" }, "result": "ok", "startedAt": 1_001u64, "completedAt": 1_002u64 },
                { "id": "de-2", "tool": "patch_chapter_text", "label": "patch 第3章 c→d", "status": "completed", "args": { "bookId": BOOK, "chapterNumber": 3, "targetText": "c", "replacementText": "d" }, "result": "ok", "startedAt": 1_001u64, "completedAt": 1_002u64 }
            ] }, "message": { "text": "完成。" } }),
            ),
            event(
                head(),
                json!({ "type": "request_committed", "seq": 4, "timestamp": 1_002u64, "requestId": "r0" }),
            ),
        ];
        let lines: Vec<String> = events
            .iter()
            .map(|event| serde_json::to_string(event).unwrap())
            .collect();
        std::fs::write(
            dir.join("sess-deg.jsonl"),
            format!("{}\n", lines.join("\n")),
        )
        .unwrap();
        let app = app(root.path());

        let (status, body) = call(
            app,
            "POST",
            "/api/v1/sessions/sess-deg/rollback-turn",
            Some(r#"{ "turnIndex": 0, "execute": true }"#),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "body={body}");
        assert_eq!(body["filesRolledBack"], json!(0));
        assert_eq!(
            body["fileActions"],
            json!([
                { "bookId": BOOK, "chapterNumber": 2, "action": "skip", "reason": "no-versions" },
                { "bookId": BOOK, "chapterNumber": 3, "action": "skip", "reason": "version-pruned" }
            ])
        );
    }
}

/// 1766 号 P0 回归（路由级）：回退一次 → 续聊一轮 → 再回退新轮。旧实现取
/// 锚 seq-1（物理日志前驱 = 首次回退落盘的 branch_moved 元事件 seq 9），
/// branch 到它会让 head 落在元事件上、活跃链重建即在元事件处断裂 = 整段
/// 会话读面静默清空；修复后取**活跃链前驱**（seq 4 = 首个提交点）。
#[tokio::test]
async fn rollback_turn_after_branch_continuation_targets_chain_predecessor() {
    let root = tempfile::tempdir().unwrap();
    seed_transcript(root.path(), "sess-rb");
    let app = app(root.path());

    // 第一次回退（turnIndex=1）→ head 4，branch_moved 落 seq 9。
    let (status, body) = call(
        app.clone(),
        "POST",
        "/api/v1/sessions/sess-rb/rollback-turn",
        Some(r#"{ "turnIndex": 1 }"#),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "body={body}");
    assert_eq!(body["head"], json!(4));

    // 续聊一轮（显式 parentSeq 接在 head 4 上：seq 10-13）。
    let dir = root.path().join(".inkos").join("sessions");
    let continuation = [
        json!({ "version": 1, "sessionId": "sess-rb", "type": "request_started", "seq": 10, "timestamp": 1_005u64, "parentSeq": 4, "requestId": "r2", "input": "第二问" }),
        json!({ "version": 1, "sessionId": "sess-rb", "type": "message", "seq": 11, "timestamp": 1_005u64, "parentSeq": 10, "requestId": "r2", "uuid": "u2", "parentUuid": "u0a", "role": "user", "display": { "userInput": { "text": "第二问", "language": "zh", "attachments": [] } }, "message": { "text": "第二问" } }),
        json!({ "version": 1, "sessionId": "sess-rb", "type": "message", "seq": 12, "timestamp": 1_005u64, "parentSeq": 11, "requestId": "r2", "uuid": "u2a", "parentUuid": "u2", "role": "assistant", "display": { "completion": { "status": "answered", "message": "好的。" } }, "message": { "text": "好的。" } }),
        json!({ "version": 1, "sessionId": "sess-rb", "type": "request_committed", "seq": 13, "timestamp": 1_006u64, "parentSeq": 12, "requestId": "r2" }),
    ];
    let mut file = std::fs::OpenOptions::new()
        .append(true)
        .open(dir.join("sess-rb.jsonl"))
        .unwrap();
    for event in continuation {
        use std::io::Write;
        writeln!(file, "{event}").unwrap();
    }

    // 再回退新轮（turnIndex=1）：head 必须落活跃链前驱 seq 4（旧实现 branch
    // 到 seq 9 的 branch_moved → 活跃链清空、head 9）。
    let (status, body) = call(
        app.clone(),
        "POST",
        "/api/v1/sessions/sess-rb/rollback-turn",
        Some(r#"{ "turnIndex": 1 }"#),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "body={body}");
    assert_eq!(body["head"], json!(4), "{body}");
    assert_eq!(body["rolledBackTurns"], json!(1));
    assert_eq!(body["branchCount"], json!(2));

    // 读面只剩第一轮（旧实现此处消息为空、head 9）。
    let (status, derived) = call(app, "GET", "/api/v1/sessions/sess-rb", None).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(derived["session"]["head"], json!(4));
    assert_eq!(derived["session"]["branchCount"], json!(2));
    let texts = derived["session"]["messages"].to_string();
    assert!(
        texts.contains("先打个招呼"),
        "回退后读面必须保留第一轮 user 消息：{texts}"
    );
    assert!(
        !texts.contains("第二问"),
        "回退后读面不得带被撤销轮：{texts}"
    );
}

/// 1766 号：轮锚即活跃链根（无 session_created 的 transcript，锚 seq 0 在链
/// 位 0）→ resetLeaf（toSeq=null，head 置空，后续写入开新链根）。旧实现
/// saturating_sub → branch 目标 0 = 锚自身（被回退轮的锚留在链上、head 0）。
#[tokio::test]
async fn rollback_turn_zero_on_anchor_root_resets_leaf() {
    let root = tempfile::tempdir().unwrap();
    let dir = root.path().join(".inkos").join("sessions");
    std::fs::create_dir_all(&dir).unwrap();
    let event = |head: Value, tail: Value| -> Value {
        let mut merged = head.as_object().cloned().unwrap();
        if let Some(tail_obj) = tail.as_object() {
            for (key, value) in tail_obj {
                merged.insert(key.clone(), value.clone());
            }
        }
        Value::Object(merged)
    };
    let head = || json!({ "version": 1, "sessionId": "sess-root" });
    let events = [
        event(
            head(),
            json!({ "type": "request_started", "seq": 0, "timestamp": 1_000u64, "parentSeq": null, "requestId": "r0", "input": "唯一一问" }),
        ),
        event(
            head(),
            json!({ "type": "message", "seq": 1, "timestamp": 1_000u64, "parentSeq": 0, "requestId": "r0", "uuid": "u0", "parentUuid": null, "role": "user", "message": { "text": "唯一一问" } }),
        ),
        event(
            head(),
            json!({ "type": "message", "seq": 2, "timestamp": 1_000u64, "parentSeq": 1, "requestId": "r0", "uuid": "u0a", "parentUuid": "u0", "role": "assistant", "display": { "completion": { "status": "answered", "message": "答。" } }, "message": { "text": "答。" } }),
        ),
        event(
            head(),
            json!({ "type": "request_committed", "seq": 3, "timestamp": 1_001u64, "parentSeq": 2, "requestId": "r0" }),
        ),
    ];
    let lines: Vec<String> = events
        .iter()
        .map(|event| serde_json::to_string(event).unwrap())
        .collect();
    std::fs::write(
        dir.join("sess-root.jsonl"),
        format!("{}\n", lines.join("\n")),
    )
    .unwrap();
    let app = app(root.path());

    let (status, body) = call(
        app.clone(),
        "POST",
        "/api/v1/sessions/sess-root/rollback-turn",
        Some(r#"{ "turnIndex": 0 }"#),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "body={body}");
    assert_eq!(body["ok"], json!(true));
    assert_eq!(
        body["head"],
        json!(null),
        "锚即链根 → resetLeaf head=null：{body}"
    );
    assert_eq!(body["branchCount"], json!(1));
    assert_eq!(body["rolledBackTurns"], json!(1));

    let (status, derived) = call(app, "GET", "/api/v1/sessions/sess-root", None).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(derived["session"]["head"], json!(null));
}

/// 1766 号：turnIndex 接受整数值的 JSON number 形态——`1.0` 与 `1` 同一数学
/// 值（TS Number.isInteger(1.0)=true，此前 Rust as_i64 拒 `1.0` = 跨腿分叉）；
/// 超 2^53-1（TS MAX_SAFE_INTEGER）双端同界 400。
#[tokio::test]
async fn rollback_turn_accepts_integral_float_turn_index() {
    let root = tempfile::tempdir().unwrap();
    seed_transcript(root.path(), "sess-rb");
    let app = app(root.path());

    let (status, body) = call(
        app.clone(),
        "POST",
        "/api/v1/sessions/sess-rb/rollback-turn",
        Some(r#"{ "turnIndex": 1.0 }"#),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "body={body}");
    assert_eq!(body["head"], json!(4));

    let (status, body) = call(
        app,
        "POST",
        "/api/v1/sessions/sess-rb/rollback-turn",
        Some(r#"{ "turnIndex": 1e30 }"#),
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST, "body={body}");
    assert_eq!(body["error"]["code"], json!("INVALID_TURN_INDEX"));
}

/// 1766 号：损坏 toolExecutions **元素**（tool 非字符串/缺名/元素非对象）经
/// 端点透传 turn_rollback_plan——跳过不抛且不置 hasUnknownMutation（与 TS
/// 原样透传同构；旧 TS 实现把非字符串 tool 折叠成 "" 反而误置警示位）。元素
/// 级损坏是两端 reader 都放行的形态（z.array(z.unknown())/Vec<Value>）；
/// 数组级损坏（toolExecutions:42）TS reader 整事件抛错属既有读边界分叉，
/// 不在本端点面捏造。
#[tokio::test]
async fn rollback_turn_passes_corrupted_tool_execution_elements_through() {
    let root = tempfile::tempdir().unwrap();
    let dir = root.path().join(".inkos").join("sessions");
    std::fs::create_dir_all(&dir).unwrap();
    let event = |head: Value, tail: Value| -> Value {
        let mut merged = head.as_object().cloned().unwrap();
        if let Some(tail_obj) = tail.as_object() {
            for (key, value) in tail_obj {
                merged.insert(key.clone(), value.clone());
            }
        }
        Value::Object(merged)
    };
    let head = || json!({ "version": 1, "sessionId": "sess-corrupt" });
    let events = [
        event(
            head(),
            json!({ "type": "session_created", "seq": 0, "timestamp": 1_000u64, "bookId": null, "title": null, "createdAt": 1_000u64, "updatedAt": 1_000u64 }),
        ),
        event(
            head(),
            json!({ "type": "request_started", "seq": 1, "timestamp": 1_001u64, "requestId": "r0", "input": "损坏轮" }),
        ),
        event(
            head(),
            json!({ "type": "message", "seq": 2, "timestamp": 1_001u64, "requestId": "r0", "uuid": "u0", "parentUuid": null, "role": "user", "message": { "text": "损坏轮" } }),
        ),
        event(
            head(),
            json!({ "type": "message", "seq": 3, "timestamp": 1_001u64, "requestId": "r0", "uuid": "u0a", "parentUuid": "u0", "role": "assistant",
            "display": { "toolExecutions": [42, null, { "tool": 7, "args": { "path": "chapters/x.md" } }, { "args": {} }] }, "message": { "text": "。" } }),
        ),
        event(
            head(),
            json!({ "type": "request_committed", "seq": 4, "timestamp": 1_002u64, "requestId": "r0" }),
        ),
    ];
    let lines: Vec<String> = events
        .iter()
        .map(|event| serde_json::to_string(event).unwrap())
        .collect();
    std::fs::write(
        dir.join("sess-corrupt.jsonl"),
        format!("{}\n", lines.join("\n")),
    )
    .unwrap();
    let app = app(root.path());

    let (status, body) = call(
        app,
        "POST",
        "/api/v1/sessions/sess-corrupt/rollback-turn",
        Some(r#"{ "turnIndex": 0 }"#),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "body={body}");
    // 全部损坏元素跳过：无触碰面、无未知突变警示位、无突变工具。
    assert_eq!(body["touchedFiles"], json!([]), "{body}");
    assert_eq!(body["hasUnknownMutation"], json!(false), "{body}");
    assert_eq!(body["hasMutatingTools"], json!(false), "{body}");
    assert_eq!(body["rolledBackTurns"], json!(1));
}
