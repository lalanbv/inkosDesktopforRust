//! sessions / interaction 会话端点（server.ts L4536 / L4703-L4803）。
//!
//! - `GET /interaction/session`：项目会话 + activeBook 解析
//! - `GET /sessions`、`POST /sessions`（幂等创建 + safeSessionId）
//! - `GET /PUT/DELETE /sessions/:sessionId`（详情含对账快照 / 改名 / 双删）
//! - `PUT /sessions/:sessionId/play-mode`、`POST /sessions/:sessionId/abort`
//!
//! `POST /agent`（agent loop 大件）随 65 号交互运行时专项移植。
//! 错误形态：404 平铺 `{error:"Session not found"}`；校验走 ApiError
//! `{"error":{"code","message"}}`。

use std::collections::HashSet;
use std::sync::{Mutex, OnceLock};

use axum::body::Bytes;
use axum::extract::{Path as AxumPath, Query, State};
use axum::http::StatusCode;
use axum::response::IntoResponse;
use axum::Json;
use serde_json::{json, Value};

use crate::interaction::book_session_store::{
    branch_book_session, create_and_persist_book_session, delete_book_session,
    derive_branch_points, list_book_sessions, load_book_session, load_project_session,
    rename_book_session, resolve_session_active_book, BranchBookSessionError,
};
use crate::interaction::session::{is_safe_book_id, PlayMode, SessionKind};
use crate::interaction::session_transcript::{active_chain_events, read_transcript_events};
use crate::server::books_routes::BooksRuntime;
use crate::server::task_store::delete_studio_task_snapshot;
use crate::utils::turn_rollback::turn_rollback_plan;

type ApiErrorResponse = (StatusCode, Json<Value>);

fn api_error(status: StatusCode, code: &str, message: impl Into<String>) -> ApiErrorResponse {
    (
        status,
        Json(json!({ "error": { "code": code, "message": message.into() } })),
    )
}

fn not_found() -> (StatusCode, Json<Value>) {
    (
        StatusCode::NOT_FOUND,
        Json(json!({ "error": "Session not found" })),
    )
}

/// 已删除会话标记集（DELETE 先标记；POST 重建同 id 时复活）。
pub(crate) fn deleted_session_ids() -> &'static Mutex<HashSet<String>> {
    static SET: OnceLock<Mutex<HashSet<String>>> = OnceLock::new();
    SET.get_or_init(|| Mutex::new(HashSet::new()))
}

/// `normalizeApiBookId`：undefined/null → None；非串 400；空/不安全 400。
pub(crate) fn normalize_api_book_id(
    value: Option<&Value>,
    field: &str,
) -> Result<Option<String>, ApiErrorResponse> {
    let Some(value) = value else {
        return Ok(None);
    };
    if value.is_null() {
        return Ok(None);
    }
    let Some(book_id) = value.as_str() else {
        return Err(api_error(
            StatusCode::BAD_REQUEST,
            "INVALID_BOOK_ID",
            format!("{field} must be a string"),
        ));
    };
    let trimmed = book_id.trim();
    if trimmed.is_empty() {
        return Err(api_error(
            StatusCode::BAD_REQUEST,
            "INVALID_BOOK_ID",
            format!("{field} cannot be blank"),
        ));
    }
    if !is_safe_book_id(trimmed) {
        return Err(api_error(
            StatusCode::BAD_REQUEST,
            "INVALID_BOOK_ID",
            format!("Invalid {field}: \"{trimmed}\""),
        ));
    }
    Ok(Some(trimmed.to_string()))
}

/// `normalizeStudioSessionKind`：空回退 fallback；非法 400 INVALID_SESSION_KIND。
pub(crate) fn normalize_studio_session_kind(
    value: Option<&Value>,
    fallback: SessionKind,
) -> Result<SessionKind, ApiErrorResponse> {
    let Some(text) = value.and_then(Value::as_str) else {
        return Ok(fallback);
    };
    if text.is_empty() {
        return Ok(fallback);
    }
    SessionKind::parse(text).ok_or_else(|| {
        api_error(
            StatusCode::BAD_REQUEST,
            "INVALID_SESSION_KIND",
            format!("Invalid sessionKind: {text}"),
        )
    })
}

/// `normalizeStudioPlayMode`：空/非法 → None（TS normalizeCorePlayMode 的
/// safeParse 失败返回 undefined——studio 侧静默回退）。
fn normalize_studio_play_mode(value: Option<&Value>) -> Option<PlayMode> {
    value.and_then(Value::as_str).and_then(PlayMode::parse)
}

/// `loadReconciledTaskSnapshot`：67 号起由 agent_production 统一实现（running
/// 快照 + 本进程无运行确认 → 改写终态；确认任务注册表见该文件）。
use crate::server::agent_production::load_reconciled_task_snapshot;

// ── GET /api/v1/interaction/session ────────────────────────────

pub async fn get_interaction_session(State(runtime): State<BooksRuntime>) -> impl IntoResponse {
    let root = runtime.state.project_root();
    let session = load_project_session(root).await;
    let active_book_id = resolve_session_active_book(root, &session).await;
    // session.activeBookId 与解析值不一致时以解析值覆盖（TS 展开语义）
    let mut session = session;
    if let Some(active) = active_book_id.as_deref() {
        let session_book = session.get("activeBookId").and_then(Value::as_str);
        if session_book != Some(active) {
            session
                .as_object_mut()
                .unwrap()
                .insert("activeBookId".to_string(), json!(active));
        }
    }
    (
        StatusCode::OK,
        Json(json!({ "session": session, "activeBookId": active_book_id })),
    )
}

// ── GET /api/v1/sessions ───────────────────────────────────────

pub async fn list_sessions(
    State(runtime): State<BooksRuntime>,
    Query(query): Query<std::collections::HashMap<String, String>>,
) -> impl IntoResponse {
    let root = runtime.state.project_root();
    let book_id = match query.get("bookId") {
        None => None,
        Some(value) if value.is_empty() || value == "null" => None,
        Some(value) => Some(value.clone()),
    };
    let sessions: Vec<Value> = list_book_sessions(root, book_id.as_deref())
        .await
        .iter()
        .map(|summary| summary.to_json())
        .collect();
    (StatusCode::OK, Json(json!({ "sessions": sessions })))
}

// ── GET /api/v1/sessions/:sessionId ────────────────────────────

pub async fn get_session(
    State(runtime): State<BooksRuntime>,
    AxumPath(session_id): AxumPath<String>,
) -> impl IntoResponse {
    let root = runtime.state.project_root();
    let Some(session) = load_book_session(root, &session_id).await else {
        return not_found();
    };
    let task = load_reconciled_task_snapshot(root, &session_id).await;
    let mut payload = json!({ "session": session.to_response_json() });
    if let Some(task) = task {
        payload.as_object_mut().unwrap().insert(
            "task".to_string(),
            serde_json::to_value(&task).unwrap_or(Value::Null),
        );
    }
    (StatusCode::OK, Json(payload))
}

// ── POST /api/v1/sessions ──────────────────────────────────────

pub async fn create_session(State(runtime): State<BooksRuntime>, body: Bytes) -> impl IntoResponse {
    let root = runtime.state.project_root();
    let payload: Value = serde_json::from_slice(&body).unwrap_or(json!({}));
    let book_id = match normalize_api_book_id(payload.get("bookId"), "bookId") {
        Ok(book_id) => book_id,
        Err(response) => return response.into_response(),
    };
    let fallback_kind = if book_id.is_some() {
        SessionKind::Book
    } else {
        SessionKind::Chat
    };
    let session_kind =
        match normalize_studio_session_kind(payload.get("sessionKind"), fallback_kind) {
            Ok(kind) => kind,
            Err(response) => return response.into_response(),
        };
    let play_mode = normalize_studio_play_mode(payload.get("playMode"));
    // sessionId 仅允许 timestamp-random 形态（防任意文件名注入）
    let safe_session_id = payload
        .get("sessionId")
        .and_then(Value::as_str)
        .filter(|id| !id.is_empty())
        .filter(|id| {
            let mut parts = id.splitn(2, '-');
            let timestamp = parts.next().unwrap_or_default();
            let random = parts.next().unwrap_or_default();
            !timestamp.is_empty()
                && timestamp.bytes().all(|b| b.is_ascii_digit())
                && !random.is_empty()
                && random
                    .bytes()
                    .all(|b| b.is_ascii_digit() || b.is_ascii_lowercase())
        });
    let session = create_and_persist_book_session(
        root,
        book_id.as_deref(),
        safe_session_id,
        Some(session_kind),
        play_mode,
    )
    .await;
    // 同 id 重建 → 复活（清除删除标记）
    deleted_session_ids()
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
        .remove(&session.session_id);
    (
        StatusCode::OK,
        Json(json!({ "session": session.to_response_json() })),
    )
        .into_response()
}

// ── PUT /api/v1/sessions/:sessionId/play-mode ──────────────────

pub async fn put_session_play_mode(
    State(runtime): State<BooksRuntime>,
    AxumPath(session_id): AxumPath<String>,
    body: Bytes,
) -> impl IntoResponse {
    let root = runtime.state.project_root();
    let payload: Value = serde_json::from_slice(&body).unwrap_or(json!({}));
    let Some(play_mode) = normalize_studio_play_mode(payload.get("playMode")) else {
        return api_error(
            StatusCode::BAD_REQUEST,
            "INVALID_PLAY_MODE",
            "playMode is required",
        )
        .into_response();
    };
    let Some(existing) = load_book_session(root, &session_id).await else {
        return not_found().into_response();
    };
    let session = create_and_persist_book_session(
        root,
        existing.book_id.as_deref(),
        Some(&existing.session_id),
        existing.session_kind,
        Some(play_mode),
    )
    .await;
    (
        StatusCode::OK,
        Json(json!({ "session": session.to_response_json() })),
    )
        .into_response()
}

// ── POST /api/v1/sessions/:sessionId/branch ────────────────────

/// R36 会话树化（636 号）：分支 = 追加 branch_moved 事件 + head 指针移动。
/// toSeq 缺省/null = resetLeaf（head 置空，后续写入开新链根）。忙判定对齐
/// TS：轮进行中拒绝分支——保证单个请求的事件整体落在同一条链上。
pub async fn branch_session(
    State(runtime): State<BooksRuntime>,
    AxumPath(session_id): AxumPath<String>,
    body: Bytes,
) -> impl IntoResponse {
    let root = runtime.state.project_root();
    let payload: Value = serde_json::from_slice(&body).unwrap_or(json!({}));
    let to_seq = match payload.get("toSeq") {
        None | Some(Value::Null) => None,
        Some(value) => match value.as_u64() {
            Some(seq) => Some(seq),
            None => {
                return api_error(
                    StatusCode::BAD_REQUEST,
                    "INVALID_BRANCH_TARGET",
                    "toSeq must be a non-negative integer or null",
                )
                .into_response()
            }
        },
    };
    let task_running =
        crate::server::agent_production::find_running_task_controller(root, &session_id)
            .await
            .is_some();
    let chat_running = crate::server::agent_route::running_agent_sessions()
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
        .contains_key(&session_id);
    if task_running || chat_running {
        return api_error(
            StatusCode::CONFLICT,
            "SESSION_BUSY",
            "Session has an in-flight request; abort it before branching",
        )
        .into_response();
    }
    match branch_book_session(root, &session_id, to_seq).await {
        Ok(result) => (
            StatusCode::OK,
            Json(json!({
                "ok": true,
                "head": result.head,
                "branchCount": result.branch_count,
            })),
        )
            .into_response(),
        Err(BranchBookSessionError::SessionMissing) => not_found().into_response(),
        Err(BranchBookSessionError::InvalidTarget(target)) => api_error(
            StatusCode::BAD_REQUEST,
            "INVALID_BRANCH_TARGET",
            format!("Branch target seq {target} not found in transcript"),
        )
        .into_response(),
    }
}

// ── POST /api/v1/sessions/:sessionId/rollback-turn ─────────────

/// R87 批二（1760 批一数据面 + 1762 端点接线；TS 对偶路由同轮落地，1695
/// 两腿成对纪律）：聊天轮次检查点「回到本轮之前」。轮锚 = activeChain 上
/// `request_started` 事件；回退 = branch 到该轮锚前一事件（append-only 可
/// 切回）；触碰面/未知突变判定走 `utils::turn_rollback_plan`（1760 批一
/// 纯函数，golden 双端同读）。文件字节面还原（章版本链写回）批三备案——
/// `filesRolledBack` 恒 false 显式声明，不静默假装还原。
pub async fn rollback_turn_session(
    State(runtime): State<BooksRuntime>,
    AxumPath(session_id): AxumPath<String>,
    body: Bytes,
) -> impl IntoResponse {
    let root = runtime.state.project_root();
    let payload: Value = serde_json::from_slice(&body).unwrap_or(json!({}));
    let turn_index = match payload.get("turnIndex") {
        Some(Value::Number(n)) => n.as_i64().filter(|v| *v >= 0),
        _ => None,
    };
    let Some(turn_index) = turn_index else {
        return api_error(
            StatusCode::BAD_REQUEST,
            "INVALID_TURN_INDEX",
            "turnIndex must be a non-negative integer",
        )
        .into_response();
    };
    // 忙判定：与 branch 同判据（轮进行中不回退——单请求事件整体在同一链上）。
    let task_running =
        crate::server::agent_production::find_running_task_controller(root, &session_id)
            .await
            .is_some();
    let chat_running = crate::server::agent_route::running_agent_sessions()
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
        .contains_key(&session_id);
    if task_running || chat_running {
        return api_error(
            StatusCode::CONFLICT,
            "SESSION_BUSY",
            "Session has an in-flight request; abort it before rolling back",
        )
        .into_response();
    }
    let events = read_transcript_events(root, &session_id).await;
    if events.is_empty() {
        return not_found().into_response();
    }
    let chain = active_chain_events(&events);
    // 轮锚 = request_started 事件（activeChain 顺序即 seq 升序）。
    let turn_anchors: Vec<u64> = chain
        .iter()
        .filter_map(|event| match event {
            crate::interaction::session_transcript::TranscriptEvent::RequestStarted {
                seq, ..
            } => Some(*seq),
            _ => None,
        })
        .collect();
    let turn_index_usize = usize::try_from(turn_index).ok();
    if !turn_index_usize.is_some_and(|index| index < turn_anchors.len()) {
        return (
            StatusCode::NOT_FOUND,
            Json(json!({
                "error": {
                    "code": "TURN_NOT_FOUND",
                    "message": format!("turnIndex {turn_index} out of range ({} turns)", turn_anchors.len()),
                }
            })),
        )
            .into_response();
    }
    // 消息面：activeChain 的 message 事件 → 批一 turnRollbackPlan 输入形态。
    let messages: Vec<Value> = chain
        .iter()
        .filter_map(|event| match event {
            crate::interaction::session_transcript::TranscriptEvent::Message {
                role,
                display,
                ..
            } => Some(json!({
                "role": role,
                "toolExecutions": display.as_ref().map(|d| d.tool_executions.clone()).unwrap_or_default(),
            })),
            _ => None,
        })
        .collect();
    let Some(plan) = turn_rollback_plan(&messages, turn_index) else {
        return (
            StatusCode::NOT_FOUND,
            Json(json!({
                "error": {
                    "code": "TURN_NOT_FOUND",
                    "message": format!("turnIndex {turn_index} out of range ({} turns)", turn_anchors.len()),
                }
            })),
        )
            .into_response();
    };
    // 会话回退 = branch 到该轮 request_started 之前（新 head = 锚前一事件；
    // 该轮及其后事件全部弃链，append-only 可再切回）。
    let raw_to_seq = turn_anchors[turn_index_usize.unwrap()].saturating_sub(1);
    match branch_book_session(root, &session_id, Some(raw_to_seq)).await {
        Ok(result) => (
            StatusCode::OK,
            Json(json!({
                "ok": true,
                "head": result.head,
                "branchCount": result.branch_count,
                "rolledBackTurns": turn_anchors.len() - turn_index_usize.unwrap(),
                "touchedFiles": plan.touched_files,
                "hasMutatingTools": plan.has_mutating_tools,
                "hasUnknownMutation": plan.has_unknown_mutation,
                "filesRolledBack": false,
                "filesNote": "文件字节面还原（章版本链写回）在批三端点面；本响应仅列出受影响改动。",
            })),
        )
            .into_response(),
        Err(BranchBookSessionError::SessionMissing) => not_found().into_response(),
        Err(BranchBookSessionError::InvalidTarget(target)) => api_error(
            StatusCode::BAD_REQUEST,
            "INVALID_BRANCH_TARGET",
            format!("Branch target seq {target} not found in transcript"),
        )
        .into_response(),
    }
}

// ── GET /api/v1/sessions/:sessionId/branches ───────────────────
/// R36 分支点读面（638 号）：可回退分支点清单（request_committed 全集 +
/// preview + 是否在当前链上），供 studio 分支切换器渲染。对齐 TS
/// `GET /api/v1/sessions/:sessionId/branches`。
pub async fn session_branch_points(
    State(runtime): State<BooksRuntime>,
    AxumPath(session_id): AxumPath<String>,
) -> impl IntoResponse {
    let root = runtime.state.project_root();
    match derive_branch_points(root, &session_id).await {
        Some(result) => (
            StatusCode::OK,
            Json(serde_json::to_value(&result).unwrap_or(json!({}))),
        )
            .into_response(),
        None => not_found().into_response(),
    }
}

// ── PUT /api/v1/sessions/:sessionId ────────────────────────────

pub async fn rename_session(
    State(runtime): State<BooksRuntime>,
    AxumPath(session_id): AxumPath<String>,
    body: Bytes,
) -> impl IntoResponse {
    let root = runtime.state.project_root();
    let payload: Value = serde_json::from_slice(&body).unwrap_or(json!({}));
    let title = payload
        .get("title")
        .and_then(Value::as_str)
        .map(str::trim)
        .unwrap_or_default();
    if title.is_empty() {
        return api_error(
            StatusCode::BAD_REQUEST,
            "INVALID_SESSION_TITLE",
            "Session title is required",
        )
        .into_response();
    }
    match rename_book_session(root, &session_id, title).await {
        Some(session) => (
            StatusCode::OK,
            Json(json!({ "session": session.to_response_json() })),
        )
            .into_response(),
        None => not_found().into_response(),
    }
}

// ── DELETE /api/v1/sessions/:sessionId ─────────────────────────

pub async fn delete_session(
    State(runtime): State<BooksRuntime>,
    AxumPath(session_id): AxumPath<String>,
) -> impl IntoResponse {
    let root = runtime.state.project_root();
    // 先标记（中止后的错误持久化检查该标记）；运行中任务控制器随 65 号
    // agent 执行体接入注册表——当前无生产者，abort 为 no-op。
    deleted_session_ids()
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
        .insert(session_id.clone());
    delete_book_session(root, &session_id).await;
    delete_studio_task_snapshot(root, &session_id).await;
    (StatusCode::OK, Json(json!({ "ok": true })))
}

// ── POST /api/v1/sessions/:sessionId/abort ─────────────────────

pub async fn abort_session(
    State(runtime): State<BooksRuntime>,
    AxumPath(session_id): AxumPath<String>,
    body: Bytes,
) -> impl IntoResponse {
    let payload: Value = serde_json::from_slice(&body).unwrap_or(json!({}));
    // scope=chat 只中止当前聊天轮（agent loop），不动后台生产任务的控制器；
    // 默认 all 维持旧行为：聊天轮和生产任务一起停（TS L4788 逐字）。
    let scope = if payload.get("scope") == Some(&json!("chat")) {
        "chat"
    } else {
        "all"
    };
    let mut task_aborted = false;
    if scope == "all" {
        if let Some(handle) = crate::server::agent_production::find_running_task_controller(
            runtime.state.project_root(),
            &session_id,
        )
        .await
        {
            *handle
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner()) = true;
            task_aborted = true;
        }
    }
    let chat_aborted = abort_agent_session(&session_id);
    let aborted = chat_aborted || task_aborted;
    // 640 号受理边界：会话忙（registry 在飞或排队——到达即注册）即置
    // pending-abort 标记——在飞轮由上面常规链中止；已入队未受理轮（受理点
    // :829 会新建 abort_flag 冲掉此前置位）由受理点按入队序裁决受理即中止。
    // 空闲时置位无害：标记在下一次受理时因入队序更新而未命中并自清除。
    if crate::server::agent_route::running_agent_sessions()
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
        .contains_key(&session_id)
    {
        crate::server::agent_route::mark_pending_session_abort(
            runtime.state.project_root(),
            &session_id,
        );
    }
    runtime.hub.broadcast(
        "agent:aborted",
        &json!({ "sessionId": session_id, "aborted": aborted }),
    );
    (
        StatusCode::OK,
        Json(json!({ "ok": true, "aborted": aborted })),
    )
}

/// `abortAgentSession`：置位该会话聊天轮的 loop 轮询句柄（68 号起与 loop
/// 共享同一 Arc）；返回是否存在活跃条目。
fn abort_agent_session(session_id: &str) -> bool {
    let registry = crate::server::agent_route::running_agent_sessions();
    let guard = registry
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    match guard.get(session_id) {
        Some(handle) => {
            *handle
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner())
                .abort_flag
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner()) = true;
            true
        }
        None => false,
    }
}
