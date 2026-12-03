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
/// `request_started` 事件；回退 = branch 到该轮锚的**活跃链前驱**（append-only
/// 可切回）。1766 号修复：分支目标此前取锚 seq-1（物理日志前驱）——回退过
/// 一次再续聊的会话上，锚的物理前驱是 branch_moved 元事件自身，branch 到它
/// 会让 head 落在 branch_moved 上、活跃链重建即在元事件处断裂 = 整段会话
/// 读面静默清空（P0）；改取活跃链上前一事件的 seq，锚即链根时 resetLeaf
/// （head 置空，后续写入开新链根）。触碰面/未知突变判定走
/// `utils::turn_rollback_plan`（1760 批一纯函数，golden 双端同读）。
/// turnIndex 接受整数值的 JSON number 形态（`1` 与 `1.0` 同一数学值——TS
/// `Number.isInteger(1.0)` 为真；两侧同以 ≤2^53-1 为界，越界 400 对齐）。
///
/// 批三/1765 号：`execute: true` = 同时还原文件字节面（缺省 false = 批二
/// 行为零变化）。章文件走章版本链写回（`books/<id>/chapters/.versions/`
/// 按「本轮编辑次数」计数取改前版，见 `utils::turn_rollback_restore_plan`）；
/// 白名单外写工具逐条降级备案（`unrestorableMutations`），未知突变工具
/// （表外名）显式 400 不猜不执行。R61 互不干扰：还原只写章文件本体——
/// 不 archive（链长不变）、不碰 structure-ops / chapters/.trash /
/// story/snapshots。
pub async fn rollback_turn_session(
    State(runtime): State<BooksRuntime>,
    AxumPath(session_id): AxumPath<String>,
    body: Bytes,
) -> impl IntoResponse {
    use crate::state::chapter_filename::find_chapter_file_by_number;
    use crate::state::chapter_workspace::{list_chapter_versions, read_chapter_version};
    use crate::state::store::{FsStateStore, StateStore};
    use crate::utils::turn_rollback_restore::{
        chapter_version_chain_key, turn_rollback_restore_plan,
    };
    use std::collections::BTreeMap;

    let root = runtime.state.project_root();
    let payload: Value = serde_json::from_slice(&body).unwrap_or(json!({}));
    // 整数值判定与 TS 对齐：Number 侧 as_f64 统一形态（serde_json 对 `1.0`
    // 存 f64、`1` 存 u64——as_i64 会把后者过前者拒，`1.0` 即被 400 而 Legs
    // 分叉），要求有限、非负、无小数位且 ≤ 2^53-1（TS MAX_SAFE_INTEGER 同界，
    // 两侧对超出精度的整数走同一 f64 舍入 → 同一判定）。
    let turn_index = match payload.get("turnIndex") {
        Some(Value::Number(n)) => n
            .as_f64()
            .filter(|value| {
                value.is_finite()
                    && *value >= 0.0
                    && value.fract() == 0.0
                    && *value <= 9_007_199_254_740_991.0
            })
            .map(|value| value as u64),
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
    let execute = payload.get("execute") == Some(&Value::Bool(true));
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
    // 轮锚 = request_started 事件（activeChain 顺序即 seq 升序）；同时记录
    // 链位——回退目标取锚的活跃链前驱（1766 号 P0 修复，见函数头注）。
    let turn_anchors: Vec<(u64, usize)> = chain
        .iter()
        .enumerate()
        .filter_map(|(pos, event)| match event {
            crate::interaction::session_transcript::TranscriptEvent::RequestStarted {
                seq, ..
            } => Some((*seq, pos)),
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
    let Some(plan) = turn_rollback_plan(&messages, turn_index as i64) else {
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
    // 批三：文件字节面还原执行（先文件后会话——还原失败时会话未动）。
    let mut file_actions: Vec<Value> = Vec::new();
    let mut unrestorable_mutations: Vec<Value> = Vec::new();
    let mut files_rolled_back: Value = json!(false);
    if execute {
        if plan.has_unknown_mutation {
            return api_error(
                StatusCode::BAD_REQUEST,
                "UNSUPPORTED_ROLLBACK",
                "Rolled-back turns contain unknown mutating tools; file restore is not attempted (use execute=false to roll back the conversation only)",
            )
            .into_response();
        }
        let session_book_id =
            crate::interaction::session_restore::derive_book_session_from_transcript(
                root,
                &session_id,
            )
            .await
            .and_then(|session| session.book_id);
        // 白名单章编辑工具（章版本链底座覆盖面）：replace/patch——每次执行
        // 恰插一档「改前内容」；其余写工具逐条降级备案，不猜不执行。
        const CHAPTER_EDIT_TOOLS: [&str; 2] = ["replace_chapter_text", "patch_chapter_text"];
        // (bookId, chapterNumber) → editCount；BTreeMap 键序 = 双端确定性。
        let mut per_chapter: BTreeMap<(String, u32), u64> = BTreeMap::new();
        let mut unrestorable: BTreeMap<(String, String), u64> = BTreeMap::new();
        for message in &messages[plan.keep_message_count as usize..] {
            for execution in message
                .get("toolExecutions")
                .and_then(Value::as_array)
                .into_iter()
                .flatten()
            {
                let Some(tool) = execution.get("tool").and_then(Value::as_str) else {
                    continue;
                };
                let Some(kind) = crate::utils::mutation_kind::mutation_kind_of(tool) else {
                    continue;
                };
                if kind == "ReadOnly" {
                    continue;
                }
                let mut bump = |reason: &str| {
                    *unrestorable
                        .entry((tool.to_string(), reason.to_string()))
                        .or_insert(0) += 1;
                };
                if !CHAPTER_EDIT_TOOLS.contains(&tool) {
                    bump("no-version-chain");
                    continue;
                }
                let args = execution.get("args");
                let chapter_number = args
                    .and_then(|a| a.get("chapterNumber"))
                    .and_then(Value::as_u64)
                    .filter(|v| (1..=u32::MAX as u64).contains(v));
                let Some(chapter_number) = chapter_number else {
                    bump("unresolvable-chapter");
                    continue;
                };
                let book_id = match args.and_then(|a| a.get("bookId")).and_then(Value::as_str) {
                    Some(value) if !value.is_empty() => value.to_string(),
                    _ => match &session_book_id {
                        Some(value) => value.clone(),
                        None => {
                            bump("no-active-book");
                            continue;
                        }
                    },
                };
                *per_chapter
                    .entry((book_id, chapter_number as u32))
                    .or_insert(0) += 1;
            }
        }
        // 版本链读取（list_chapter_versions 降序投影 `{id}` 列）。
        let mut chains = serde_json::Map::new();
        for (book_id, chapter_number) in per_chapter.keys() {
            let book_dir = runtime.state.book_dir(book_id);
            let versions = list_chapter_versions(
                &FsStateStore,
                book_dir.to_string_lossy().as_ref(),
                *chapter_number,
            )
            .await
            .unwrap_or_default();
            chains.insert(
                chapter_version_chain_key(book_id, *chapter_number),
                json!(versions
                    .iter()
                    .map(|version| json!({ "id": version.id }))
                    .collect::<Vec<_>>()),
            );
        }
        let edited_chapters: Vec<Value> = per_chapter
            .iter()
            .map(|((book_id, chapter_number), edit_count)| {
                json!({
                    "bookId": book_id,
                    "chapterNumber": chapter_number,
                    "editCount": edit_count,
                })
            })
            .collect();
        let chains_value = Value::Object(chains);
        let Ok(restore_plan) = turn_rollback_restore_plan(&edited_chapters, &chains_value) else {
            // 纯函数参数错误在聚合面已排除（editCount ≥1、同章去重）——
            // 到达此处=防御性兜底，显式 400 不静默。
            return api_error(
                StatusCode::BAD_REQUEST,
                "UNSUPPORTED_ROLLBACK",
                "Restore plan rejected the aggregated edit set",
            )
            .into_response();
        };
        let mut restored: u64 = 0;
        for action in &restore_plan.actions {
            if action.action != "restore" {
                file_actions.push(serde_json::to_value(action).unwrap_or(json!({})));
                continue;
            }
            let Some(version_id) = action.version_id.clone() else {
                continue;
            };
            let book_dir = runtime.state.book_dir(&action.book_id);
            let chapters_dir = book_dir.join("chapters");
            let entries = FsStateStore
                .list_dir(chapters_dir.to_string_lossy().as_ref())
                .await
                .unwrap_or_default();
            let Some(chapter_file) = find_chapter_file_by_number(&entries, action.chapter_number)
            else {
                file_actions.push(json!({
                    "bookId": action.book_id,
                    "chapterNumber": action.chapter_number,
                    "action": "skip",
                    "reason": "chapter-file-missing",
                }));
                continue;
            };
            let content = match read_chapter_version(
                &FsStateStore,
                book_dir.to_string_lossy().as_ref(),
                action.chapter_number,
                &version_id,
            )
            .await
            {
                Ok(content) => content,
                Err(_) => {
                    file_actions.push(json!({
                        "bookId": action.book_id,
                        "chapterNumber": action.chapter_number,
                        "action": "skip",
                        "reason": "chapter-file-missing",
                    }));
                    continue;
                }
            };
            // R61 互不干扰：直接写回章文件本体——不 archive_chapter_version
            // （链长不变是 R61「最近一笔 structure 永不清除」判定面前提），
            // 不碰 structure-ops / chapters/.trash / story/snapshots。
            let chapter_path = chapters_dir.join(&chapter_file);
            let write = FsStateStore
                .write_string(chapter_path.to_string_lossy().as_ref(), &content)
                .await;
            if write.is_err() {
                file_actions.push(json!({
                    "bookId": action.book_id,
                    "chapterNumber": action.chapter_number,
                    "action": "skip",
                    "reason": "chapter-file-missing",
                }));
                continue;
            }
            restored += 1;
            file_actions.push(json!({
                "bookId": action.book_id,
                "chapterNumber": action.chapter_number,
                "action": "restore",
                "versionId": version_id,
                "path": format!("books/{}/chapters/{chapter_file}", action.book_id),
            }));
        }
        unrestorable_mutations = unrestorable
            .iter()
            .map(
                |((tool, reason), count)| json!({ "tool": tool, "reason": reason, "count": count }),
            )
            .collect();
        files_rolled_back = json!(restored);
    }

    // 会话回退 = branch 到该轮锚的活跃链前驱（该轮及其后事件全部弃链，
    // append-only 可再切回）；锚即链根 = resetLeaf（head 置空，后续写入开
    // 新链根）——物理 seq-1 在回退续写过的会话上是 branch_moved 元事件，
    // branch 到它 = 活跃链整体清空（1766 号 P0）。
    let raw_to_seq: Option<u64> = {
        let (_, anchor_pos) = turn_anchors[turn_index_usize.unwrap()];
        if anchor_pos > 0 {
            Some(chain[anchor_pos - 1].seq())
        } else {
            None
        }
    };
    match branch_book_session(root, &session_id, raw_to_seq).await {
        Ok(result) => {
            let mut response = json!({
                "ok": true,
                "head": result.head,
                "branchCount": result.branch_count,
                "rolledBackTurns": turn_anchors.len() - turn_index_usize.unwrap(),
                "touchedFiles": plan.touched_files,
                "hasMutatingTools": plan.has_mutating_tools,
                "hasUnknownMutation": plan.has_unknown_mutation,
                "filesRolledBack": files_rolled_back,
            });
            if execute {
                response["fileActions"] = json!(file_actions);
                response["unrestorableMutations"] = json!(unrestorable_mutations);
            } else {
                response["filesNote"] =
                    json!("文件字节面还原未执行（execute 未开启）；本响应仅列出受影响改动。");
            }
            (StatusCode::OK, Json(response)).into_response()
        }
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
