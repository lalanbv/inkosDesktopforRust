//! books 域状态端点批量挂载（48 号：列表/详情/更新/删除 + 章节读 +
//! approve/reject + truth 文件 + chapter-review-mode；49 号：编辑事务域——
//! 章节版本化 + PUT/DELETE 章节替换/删除 + workspace；50 号：export-save
//! 落盘变体 + workspace/inspiration LLM 灵感卡）。
//!
//! 契约来源 `packages/studio/src/api/server.ts`：
//! - `GET /books`（L3016）：`{books: [{...bookConfig, chaptersWritten}]}`
//! - `GET /books/:id`（L3022）：`{book, chapters, nextChapter}`；404
//! - `PUT /books/:id`（L5967）：四字段更新 + updatedAt；`{ok, book}`
//! - `DELETE /books/:id`（L5952）：rm -rf；`{ok, bookId}` + SSE book:deleted
//! - `GET /books/:id/chapters/:num`（L3146）：`{chapterNumber, filename, content}`；
//!   404（parseInt 失败同样 404——无匹配文件）
//! - `POST .../approve`（L3632）：索引状态翻转（目标缺失静默 200）
//! - `POST .../reject`（L3648）：rollbackToChapter(num-1)；目标缺失 404
//! - `GET /books/:id/truth`（L4392）：`{files: [{name, size, preview, legacy?,
//!   readonly?, readonlyReason?}]}`（size/preview 均 UTF-16 码元语义）
//! - `GET /books/:id/truth/:file{.+}`（L3451）：白名单校验（400）→ 200
//!   `{file, content, frontmatter?, body?, legacy?, readonly?}`（缺文件
//!   content:null 仍 200）
//! - `GET/PUT /books/:id/chapter-review-mode`（L5817/L5837）：book.json
//!   writing.reviewMode 读写（raw JSON 保未知字段；inkos.json 缺失按 TS
//!   怪癖 404）
//! - `GET .../chapters/:num/workspace`（L3164）：`{chapterNumber, brief,
//!   plan, versions, canDelete}`（非法章节号 400）
//! - `PUT .../chapters/:num/workspace/brief`（L3191）：brief 落盘（空串删
//!   文件）；400 文案逐字
//! - `GET .../chapters/:num/versions/:versionId`（L3276）：版本正文；任何
//!   错误 404（含非法 id）
//! - `POST .../versions/:versionId/restore`（L3291）：版本恢复经
//!   chapter-replace 事务 + SSE chapter:restored；错误 500
//! - `GET /books/:id/versions/stats`（L3464 后，R67/1712）：全书版本保留
//!   统计+计划（数量/字节/keep-delete 清单）；三参数显式传入，缺/非法 →
//!   400（VersionPruneParamsError 消息两腿同文、校验顺序同位）
//! - `POST /books/:id/versions/prune`（同上）：恒 dry-run `executed:false`
//!   + reason——首版只报告不清理，存量书零行为变化
//! - `DELETE .../chapters/:num`（L3324）：deleteLatestChapter（trash 保留 +
//!   回滚链）；错误 400 + SSE chapter:deleted
//! - `PUT .../chapters/:num`（L3341）：chapter-replace（manual 来源归档）
//!   → 索引 audit-failed 待复核；错误 500
//! - `POST /books/:id/export-save`（L5667）：写 `books/{id}.{fmt}`；
//!   `{ok, path, format, chapters}`；错误 500
//! - `POST .../workspace/inspiration`（L3206）：LLM 灵感卡（0.9/600，默认
//!   端点）；`{chapterNumber, card}`；非法参数 400 / 缺章 404

use std::collections::HashMap;
use std::sync::OnceLock;

use axum::body::Bytes;
use axum::extract::{Path, Query, RawQuery, State};
use axum::http::StatusCode;
use axum::response::IntoResponse;
use axum::response::Response;
use axum::Json;
use regex::Regex;
use serde::Deserialize;
use serde_json::{json, Value};

use crate::agents::ai_tells::{analyze_ai_tells, AITellIssue, AITellSeverity};
use crate::interaction::edit_controller::execute_chapter_replace;
use crate::interaction::export_artifact::{build_export_artifact_with_disclosure, ExportFormat};
use crate::llm::provider::{LLMMessage, LLMRole};
use crate::models::book::BookConfig;
use crate::models::book::{BookStatus, ChapterReviewModeVal};
use crate::models::chapter::ChapterMeta;
use crate::models::runtime_state::{AuthorFactAction, AuthorFactDeclaration};
use crate::server::books_routes::BooksRuntime;
use crate::state::chapter_delete::{delete_latest_chapter, DeleteRequest};
use crate::state::chapter_workspace::{
    list_chapter_versions, read_chapter_plan_document, read_chapter_user_brief,
    read_chapter_version, save_chapter_user_brief, versions_dir, ChapterVersion,
    ChapterVersionSource,
};
use crate::state::reducer::RuntimeStateSnapshot;
use crate::state::store::{join_path, FsStateStore, StateStore};
use crate::state::trash::{prune_trash_batch_name, reserve_dir};
use crate::state::version_prune::{
    version_prune_plan, VersionPruneInput, VersionPruneParams, VersionPruneParamsError,
    VersionPrunePlanChapter,
};
use crate::utils::book_id::is_safe_book_id;
use crate::utils::detection_insights::{analyze_detection_insights, load_detection_history};
use crate::utils::language::WritingLanguage;
use crate::utils::utc_time::{utc_now_iso, utc_now_millis};

// ── GET /api/v1/books ────────────────────────────────────────────

pub async fn list_books(State(runtime): State<BooksRuntime>) -> impl IntoResponse {
    let ids = runtime.state.list_books().await;
    let mut books: Vec<Value> = Vec::with_capacity(ids.len());
    for id in &ids {
        // TS Promise.all：任一书损坏 → 整体 500（loadStudioBookListSummary 抛）。
        let book = match runtime.state.load_book_config(id).await {
            Ok(book) => book,
            Err(error) => {
                return (
                    StatusCode::INTERNAL_SERVER_ERROR,
                    Json(json!({ "error": error.to_string() })),
                )
            }
        };
        let next = match runtime.state.get_next_chapter_number(id).await {
            Ok(next) => next,
            Err(error) => {
                return (
                    StatusCode::INTERNAL_SERVER_ERROR,
                    Json(json!({ "error": error.to_string() })),
                )
            }
        };
        let mut entry = serde_json::to_value(&book).unwrap_or_else(|_| json!({}));
        entry["chaptersWritten"] = json!(next.saturating_sub(1));
        books.push(entry);
    }
    (StatusCode::OK, Json(json!({ "books": books })))
}

// ── 书籍时间线（181 号 C4-b） ────────────────────────────────────
//
// story/timeline.json 的读写面。GET 缺文件/坏载荷一律 `{"timeline":null}`
// （坏载荷附 tracing 警告）——时间线是可缺失的可选面，不制造 404 噪音；
// PUT 走 schema 校验（TS TimelineSchema 同款：version literal 1 + plotline
// id 唯一），非法 400。生成端点默认关闭（待产品决策，179 号分解文档）。

async fn read_timeline_file(
    book_dir: &std::path::Path,
) -> Option<crate::models::timeline::Timeline> {
    let raw = match tokio::fs::read_to_string(book_dir.join("story").join("timeline.json")).await {
        Ok(raw) => raw,
        Err(_) => return None,
    };
    match serde_json::from_str::<crate::models::timeline::Timeline>(&raw) {
        Ok(timeline) => Some(timeline),
        Err(error) => {
            tracing::warn!(target: "books", "timeline.json 不可解析，按无时间线处理: {error}");
            None
        }
    }
}

pub async fn get_timeline(
    State(runtime): State<BooksRuntime>,
    Path(book_id): Path<String>,
) -> impl IntoResponse {
    let book_dir = runtime.state.book_dir(&book_id);
    let timeline = read_timeline_file(&book_dir).await;
    (StatusCode::OK, Json(json!({ "timeline": timeline })))
}

pub async fn put_timeline(
    State(runtime): State<BooksRuntime>,
    Path(book_id): Path<String>,
    body: Bytes,
) -> impl IntoResponse {
    let bad_request = |message: &str| (StatusCode::BAD_REQUEST, Json(json!({ "error": message })));
    let Ok(timeline) = serde_json::from_slice::<crate::models::timeline::Timeline>(&body) else {
        return bad_request("Invalid timeline payload");
    };
    if !timeline.ids_unique() {
        return bad_request("Plotline ids must be unique");
    }
    if timeline.book_id != book_id {
        return bad_request("Timeline bookId does not match the route");
    }
    let path = runtime
        .state
        .book_dir(&book_id)
        .join("story")
        .join("timeline.json");
    if let Some(parent) = path.parent() {
        if tokio::fs::create_dir_all(parent).await.is_err() {
            return (
                StatusCode::INTERNAL_SERVER_ERROR,
                Json(json!({ "error": "Failed to create story directory" })),
            );
        }
    }
    let mut serialized = match serde_json::to_string_pretty(&timeline) {
        Ok(text) => text,
        Err(_) => {
            return (
                StatusCode::INTERNAL_SERVER_ERROR,
                Json(json!({ "error": "Failed to serialize timeline" })),
            )
        }
    };
    serialized.push('\n');
    // 199 号：timeline.json 损坏会被 GET 按「无时间线」静默吞掉——原子替换写。
    match crate::utils::atomic_file_set::write_file_atomic(&path, &serialized).await {
        Ok(()) => (StatusCode::OK, Json(json!({ "ok": true }))),
        Err(_) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(json!({ "error": "Failed to write timeline" })),
        ),
    }
}

// ── GET /api/v1/books/:id ────────────────────────────────────────

/// R96 批二/1741 号：出稿清单（整书/按卷出稿结构面——章序列+卷分组+章
/// 题，前端整书分页预览的 TOC 锚点数据源）。组织语义单源=
/// `project_volume_groups`；清单投影 `build_export_draft_manifest`（core
/// golden export-manifest-vectors.json 双端字节钉）。书缺失 404 与
/// books/:id 同文案。
pub async fn export_manifest(
    State(runtime): State<BooksRuntime>,
    Path(book_id): Path<String>,
) -> Response {
    if !is_safe_book_id(&book_id) {
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({
                "error": {
                    "code": "INVALID_BOOK_ID",
                    "message": format!("Invalid book ID: \"{book_id}\"")
                }
            })),
        )
            .into_response();
    }
    let book = runtime.state.load_book_config(&book_id).await;
    let chapters = runtime.state.load_chapter_index(&book_id).await;
    let (Ok(book), Ok(chapters)) = (book, chapters) else {
        return (
            StatusCode::NOT_FOUND,
            Json(json!({ "error": format!("Book \"{book_id}\" not found") })),
        )
            .into_response();
    };
    let manifest = crate::utils::export_draft::build_export_draft_manifest(
        &book.title,
        &chapters,
        book.writing
            .as_ref()
            .and_then(|w| w.volumes.as_deref())
            .unwrap_or_default(),
    );
    (StatusCode::OK, Json(manifest)).into_response()
}

/// R84 批一/1745 号：全书与分章 AI 参与度估算报告（依据既有章版本来源标签，
/// 非法 bookId 400 INVALID_BOOK_ID，书缺失 404 同 books/:id 文案，与 TS
/// `GET /api/v1/books/:id/ai-provenance` 逐键同构）。
pub async fn ai_provenance(
    State(runtime): State<BooksRuntime>,
    Path(book_id): Path<String>,
) -> Response {
    if !is_safe_book_id(&book_id) {
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({
                "error": {
                    "code": "INVALID_BOOK_ID",
                    "message": format!("Invalid book ID: \"{book_id}\"")
                }
            })),
        )
            .into_response();
    }
    let book = runtime.state.load_book_config(&book_id).await;
    let chapters = runtime.state.load_chapter_index(&book_id).await;
    let (Ok(book), Ok(chapters)) = (book, chapters) else {
        return (
            StatusCode::NOT_FOUND,
            Json(json!({ "error": format!("Book \"{book_id}\" not found") })),
        )
            .into_response();
    };

    let store = FsStateStore;
    let book_dir = runtime
        .state
        .book_dir(&book_id)
        .to_string_lossy()
        .into_owned();
    let mut chapter_sources: Vec<Vec<ChapterVersionSource>> = Vec::with_capacity(chapters.len());
    for chapter in &chapters {
        let sources = list_chapter_versions(&store, &book_dir, chapter.number)
            .await
            .map(|versions| versions.into_iter().map(|v| v.source).collect())
            .unwrap_or_default();
        chapter_sources.push(sources);
    }
    let inputs: Vec<crate::state::ai_provenance::ChapterProvenanceInput<'_>> = chapters
        .iter()
        .zip(chapter_sources.iter())
        .map(
            |(chapter, sources)| crate::state::ai_provenance::ChapterProvenanceInput {
                number: chapter.number,
                title: chapter.title.as_str(),
                word_count: chapter.word_count as usize,
                sources: sources.as_slice(),
            },
        )
        .collect();
    let report = crate::state::ai_provenance::build_ai_provenance_report(&book.title, &inputs);
    (StatusCode::OK, Json(report)).into_response()
}

/// `GET /api/v1/books/:id` 响应体（1778 号 0GC）：typed 直序列化——此前
/// `json!` 对已解析的 `BookConfig`/`Vec<ChapterMeta>` 再做一次 `to_value`
/// Value 树物化、axum 再把 Value 序列化成字节（双重序列化）；typed 结构体
/// 由 serde 直接产字节，跳过整棵中间树。键序 book/chapters/nextChapter 与
/// 旧 BTreeMap 排序一致，消费方全走解析后比对（语义恒等）。
#[derive(serde::Serialize)]
struct BookDetailResponse {
    book: BookConfig,
    chapters: Vec<ChapterMeta>,
    #[serde(rename = "nextChapter")]
    next_chapter: u32,
}

pub async fn book_detail(
    State(runtime): State<BooksRuntime>,
    Path(book_id): Path<String>,
) -> axum::response::Response {
    let book = runtime.state.load_book_config(&book_id).await;
    // 1780 号 0GC：融合读——此前 load_chapter_index 与 get_next_chapter_number
    // 在同一请求内各自读取+解析同一份 chapters/index.json（同文件双轨）。
    let index_next = runtime.state.load_chapter_index_and_next(&book_id).await;
    match (book, index_next) {
        (Ok(book), Ok((chapters, next_chapter))) => (
            StatusCode::OK,
            Json(BookDetailResponse {
                book,
                chapters,
                next_chapter,
            }),
        )
            .into_response(),
        _ => (
            StatusCode::NOT_FOUND,
            Json(json!({ "error": format!("Book \"{book_id}\" not found") })),
        )
            .into_response(),
    }
}

// ── PUT /api/v1/books/:id ────────────────────────────────────────

#[derive(Debug, Default, Deserialize)]
pub struct UpdateBookBody {
    #[serde(rename = "chapterWordCount", default)]
    pub chapter_word_count: Option<Value>,
    #[serde(rename = "targetChapters", default)]
    pub target_chapters: Option<Value>,
    #[serde(default)]
    pub status: Option<String>,
    #[serde(default)]
    pub language: Option<String>,
    /// R51/1654 号：全书目标字数——double Option：未传=不动、null=清除、
    /// 数值=设置（TS PUT /books/:id `targetWords: number|null` 同语义）。
    /// serde 嵌套 Option 的 null 透明性（null 直落外层 None）需显式
    /// double_option 反序列化器区分「未传」与「传 null」。
    #[serde(
        rename = "targetWords",
        default,
        deserialize_with = "deserialize_double_option_value"
    )]
    pub target_words: Option<Option<Value>>,
    /// R51/1654 号：截止日（YYYY-MM-DD）——同 double Option 语义。
    #[serde(default, deserialize_with = "deserialize_double_option_string")]
    pub deadline: Option<Option<String>>,
    /// R118/1811 号 + 1813 D2 修复：书名改名面——double Option<Value> 区分
    /// 「缺省（不动）」与「null / 非字符串 / 空或纯空白（全部 400 同文同码）」，
    /// 对齐 TS `server.ts` 读盘前校验，消掉 null 静默 200 与 123 返 422 分叉。
    #[serde(default, deserialize_with = "deserialize_double_option_value")]
    pub title: Option<Option<Value>>,
}

fn deserialize_double_option_value<'de, D>(
    deserializer: D,
) -> Result<Option<Option<Value>>, D::Error>
where
    D: serde::Deserializer<'de>,
{
    Ok(Some(Option::<Value>::deserialize(deserializer)?))
}

fn deserialize_double_option_string<'de, D>(
    deserializer: D,
) -> Result<Option<Option<String>>, D::Error>
where
    D: serde::Deserializer<'de>,
{
    Ok(Some(Option::<String>::deserialize(deserializer)?))
}

/// 对齐 TS `Number(value)` 的宽容数值化：数字/数字字符串可转，其余 None
/// （TS 会写入 null——此处跳过字段，差异备案）。
fn coerce_number(value: &Value) -> Option<u32> {
    let number = value
        .as_f64()
        .or_else(|| value.as_str().and_then(|s| s.trim().parse::<f64>().ok()))?;
    if !number.is_finite() || number < 0.0 || number.fract() != 0.0 {
        return None;
    }
    Some(number as u32)
}

pub async fn update_book(
    State(runtime): State<BooksRuntime>,
    Path(book_id): Path<String>,
    Json(body): Json<UpdateBookBody>,
) -> impl IntoResponse {
    // R118/1811 号 + 1813 D2 修复：读盘前先校验 title（对齐 TS server.ts）：
    // 键缺省=不动；null / 非字符串 / 空串 / 纯空白 统一 400 同文同码。
    let validated_title: Option<String> = match body.title.as_ref() {
        None => None,
        Some(Some(Value::String(s))) if !s.trim().is_empty() => Some(s.trim().to_string()),
        Some(_) => {
            return (
                StatusCode::BAD_REQUEST,
                Json(json!({ "error": "title must be a non-empty string" })),
            );
        }
    };
    let mut book = match runtime.state.load_book_config(&book_id).await {
        Ok(book) => book,
        Err(error) => {
            return (
                StatusCode::INTERNAL_SERVER_ERROR,
                Json(json!({ "error": error.to_string() })),
            )
        }
    };
    if let Some(words) = body.chapter_word_count.as_ref().and_then(coerce_number) {
        book.chapter_word_count = words;
    }
    if let Some(target) = body.target_chapters.as_ref().and_then(coerce_number) {
        book.target_chapters = target;
    }
    if let Some(status) = body.status.as_deref() {
        match serde_json::from_value::<BookStatus>(Value::String(status.to_string())) {
            Ok(parsed) => book.status = parsed,
            Err(error) => {
                return (
                    StatusCode::INTERNAL_SERVER_ERROR,
                    Json(json!({ "error": error.to_string() })),
                )
            }
        }
    }
    if let Some(language) = body.language.as_deref() {
        book.language = Some(language.to_string());
    }
    // R51/1654 号：写作目标键（number|null=设置/清除；缺省不动）。
    if let Some(value) = body.target_words.as_ref() {
        book.target_words = value.as_ref().and_then(coerce_number);
    }
    if let Some(value) = body.deadline.as_ref() {
        book.deadline = value.clone().filter(|deadline| !deadline.is_empty());
    }
    if let Some(title) = validated_title {
        book.title = title;
    }
    book.updated_at = utc_now_iso();
    match runtime.state.save_book_config(&book_id, &book).await {
        Ok(()) => (StatusCode::OK, Json(json!({ "ok": true, "book": book }))),
        Err(error) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(json!({ "error": error.to_string() })),
        ),
    }
}

// ── DELETE /api/v1/books/:id ─────────────────────────────────────

/// R58/1676 号：删书不再硬删——整个书目录移进项目级回收站
/// `{projectRoot}/.trash/books/{bookId}--{ts}/`。rename 失败返回明确错误，不降级为
/// 硬删。书不存在时照旧回 ok（TS `rm({ force: true })` 吞 ENOENT 的语义）。
///
/// 书 id 在这里再校验一次（纵深）：201 号的路径段守卫是路由层的单点，本处理器是
/// 全仓唯一一处整目录搬走书目录的入口，内部装配的路由器不一定挂着那层守卫。
pub async fn delete_book(
    State(runtime): State<BooksRuntime>,
    Path(book_id): Path<String>,
) -> impl IntoResponse {
    if !crate::utils::is_safe_book_id(&book_id) {
        let escaped = serde_json::to_string(&book_id).unwrap_or_else(|_| "\"?\"".to_string());
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({
                "error": { "code": "INVALID_BOOK_ID", "message": format!("Invalid book ID: {escaped}") }
            })),
        );
    }
    let deleted = || {
        runtime
            .hub
            .broadcast("book:deleted", &json!({ "bookId": book_id }));
        (
            StatusCode::OK,
            Json(json!({ "ok": true, "bookId": book_id })),
        )
    };
    match runtime
        .state
        .trash_book(&book_id, crate::state::trash::now_millis())
        .await
    {
        Ok(_) => deleted(),
        Err(error) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(json!({ "error": error })),
        ),
    }
}

// ── GET /api/v1/books/:id/chapters/:num ──────────────────────────

pub async fn read_chapter(
    State(runtime): State<BooksRuntime>,
    Path((book_id, chapter)): Path<(String, String)>,
) -> impl IntoResponse {
    let not_found = || {
        (
            StatusCode::NOT_FOUND,
            Json(json!({ "error": "Chapter not found" })),
        )
    };
    // TS parseInt 失败 → NaN → find 无候选 → 404（同样落 404，无 400 分支）。
    let Ok(number) = chapter.parse::<u32>() else {
        return not_found();
    };
    // 687 号：数值等值定位（TS findChapterFileByNumber 逐字镜像）——「能列出
    // 即可打开」+ 前缀碰撞（num=7 误配 00071_）根除。
    let chapters_dir = runtime.state.book_dir(&book_id).join("chapters");
    let Some(file_name) =
        crate::state::chapter_filename::resolve_chapter_file(&chapters_dir, number).await
    else {
        return not_found();
    };
    let Ok(content) = tokio::fs::read_to_string(chapters_dir.join(&file_name)).await else {
        return not_found();
    };
    (
        StatusCode::OK,
        Json(json!({ "chapterNumber": number, "filename": file_name, "content": content })),
    )
}

// ── POST /api/v1/books/:id/chapters/:num/approve ─────────────────

pub async fn approve_chapter(
    State(runtime): State<BooksRuntime>,
    Path((book_id, chapter)): Path<(String, String)>,
) -> impl IntoResponse {
    let Ok(number) = chapter.parse::<u32>() else {
        // TS parseInt NaN → map 无命中 → 200 ok（静默）。
        return (
            StatusCode::OK,
            Json(json!({ "ok": true, "chapterNumber": null, "status": "approved" })),
        );
    };
    match runtime.state.load_chapter_index(&book_id).await {
        Ok(index) => {
            let mut updated = index;
            for slot in updated.iter_mut() {
                if slot.number == number {
                    slot.status = crate::models::chapter::ChapterStatus::Approved;
                }
            }
            match runtime.state.save_chapter_index(&book_id, &updated).await {
                Ok(()) => {
                    // R104 批二/1807 号：重审通过=作者确认该章改动波及已复核——
                    // 未处理清单对应条目自动消项（持久化；best-effort 不 fail 审批）。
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
                            Some(i64::from(number)),
                        );
                    let mut acknowledged_count = acknowledged;
                    if acknowledged > 0 {
                        match write_impact_notices_file(&book_dir, &next).await {
                            Ok(()) => {}
                            Err(_) => {
                                // 持久化失败回退计数（响应不谎报）。
                                acknowledged_count = 0;
                            }
                        }
                    }
                    (
                        StatusCode::OK,
                        Json(json!({
                            "ok": true,
                            "chapterNumber": number,
                            "status": "approved",
                            "acknowledgedImpactNotices": acknowledged_count,
                        })),
                    )
                }
                Err(error) => (
                    StatusCode::INTERNAL_SERVER_ERROR,
                    Json(json!({ "error": error.to_string() })),
                ),
            }
        }
        Err(error) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(json!({ "error": error.to_string() })),
        ),
    }
}

// ── POST /api/v1/books/:id/chapters/:num/reject ──────────────────

pub async fn reject_chapter(
    State(runtime): State<BooksRuntime>,
    Path((book_id, chapter)): Path<(String, String)>,
) -> impl IntoResponse {
    let Ok(number) = chapter.parse::<u32>() else {
        return (
            StatusCode::NOT_FOUND,
            Json(json!({ "error": format!("Chapter {chapter} not found") })),
        );
    };
    let index = match runtime.state.load_chapter_index(&book_id).await {
        Ok(index) => index,
        Err(error) => {
            return (
                StatusCode::INTERNAL_SERVER_ERROR,
                Json(json!({ "error": error.to_string() })),
            )
        }
    };
    if !index.iter().any(|m| m.number == number) {
        return (
            StatusCode::NOT_FOUND,
            Json(json!({ "error": format!("Chapter {number} not found") })),
        );
    }
    // rollbackTarget = num - 1；num=0 → -1 → restore 必败（TS 同款 500）。
    let rollback_target = number as i64 - 1;
    if rollback_target < 0 {
        return (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(json!({
                "error": format!("Cannot restore snapshot for chapter {rollback_target} in \"{book_id}\"")
            })),
        );
    }
    match runtime
        .state
        .rollback_to_chapter(&book_id, rollback_target as u32)
        .await
    {
        Ok(discarded) => (
            StatusCode::OK,
            Json(json!({
                "ok": true,
                "chapterNumber": number,
                "status": "rejected",
                "rolledBackTo": rollback_target,
                "discarded": discarded,
            })),
        ),
        Err(error) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(json!({ "error": error })),
        ),
    }
}

// ── 编辑事务域（49 号） ──────────────────────────────────────────

/// 对齐 JS `parseInt(raw, 10)`：去前导空白 → 可选符号 → ASCII 数字前缀；
/// 无数字 → None（NaN 语义）。
fn ts_parse_int(raw: &str) -> Option<i64> {
    let mut digits = String::new();
    for c in raw.trim_start().chars() {
        let is_sign = digits.is_empty() && (c == '+' || c == '-');
        if is_sign || c.is_ascii_digit() {
            digits.push(c);
        } else {
            break;
        }
    }
    if digits.is_empty() || digits == "+" || digits == "-" {
        return None;
    }
    digits.parse::<i64>().ok()
}

/// TS `Number.isInteger(Number(s))` 语义对齐（R67/1713）：GET 查询参数在 TS
/// 腿经 `Number(query)` 解析，`parse::<i64>` 与 JS `Number` 语义在
/// `""`/`"1e3"`/`" 3 "`/`"0x10"`/`"3."` 等形态分歧（TS 腿 200、Rust 腿 400
/// 的跨腿状态码分歧，1713 号修）。`Some` = TS 合法整数（超 i64 范围饱和
/// 钳制——TS 侧大数后续算术天然饱和，观测行为等价）；`None` =
/// NaN/±Infinity/非整数（3.5）→ 落参数校验同文 400 路径（对齐 TS
/// `Number.isInteger` false）。
fn ts_number_to_opt_i64(raw: &str) -> Option<i64> {
    // StringToNumber 先剥两端空白（ECMA-262 WhiteSpace ∪ LineTerminator
    // 全集——含 NBSP/ZWNBSP 等非 ASCII 空白，逐字符枚举）。
    fn is_js_whitespace(c: char) -> bool {
        matches!(
            c,
            '\t' | '\n'
                | '\u{000b}'
                | '\u{000c}'
                | '\r'
                | ' '
                | '\u{00a0}'
                | '\u{1680}'
                | '\u{2000}'
                ..='\u{200a}'
                    | '\u{2028}'
                    | '\u{2029}'
                    | '\u{202f}'
                    | '\u{205f}'
                    | '\u{3000}'
                    | '\u{feff}'
        )
    }
    let s = raw.trim_matches(is_js_whitespace);
    // 空串 → +0；进制字面量按基数解析（JS 无符号——Number("-0x10") = NaN，
    // 带符号形态不进进制分支、落 f64 解析失败同回 None）。
    let value: f64 = if s.is_empty() {
        0.0
    } else if let Some(digits) = s.strip_prefix("0x").or_else(|| s.strip_prefix("0X")) {
        return saturating_radix(digits, 16);
    } else if let Some(digits) = s.strip_prefix("0o").or_else(|| s.strip_prefix("0O")) {
        return saturating_radix(digits, 8);
    } else if let Some(digits) = s.strip_prefix("0b").or_else(|| s.strip_prefix("0B")) {
        return saturating_radix(digits, 2);
    } else {
        // 小数/指数/符号形态（"3."、".5"、"1e3"、"+3"、"03"）。Rust f64
        // 解析器独有形态（"inf"/"infinity"/"nan"）由 is_finite 守卫拦下
        // （JS 对这些拼法是 NaN）。
        match s.parse::<f64>() {
            Ok(v) if v.is_finite() => v,
            _ => return None,
        }
    };
    if value.trunc() != value {
        return None; // 非整数（3.5）→ TS isInteger false 同位
    }
    Some(value as i64) // Rust as 转换本就饱和（NaN/±inf 已排除）
}

/// 进制字面量尾段（0x/0o/0b 之后）→ i64：空串/非法数字 → None（JS NaN）；
/// 溢出 u64 的数学整数在 JS 侧是更大的有限整数（isInteger true）→ 饱和
/// i64::MAX 等价。
fn saturating_radix(digits: &str, radix: u32) -> Option<i64> {
    if digits.is_empty() || !digits.chars().all(|c| c.is_digit(radix)) {
        return None;
    }
    match u64::from_str_radix(digits, radix) {
        Ok(v) => Some(v.min(i64::MAX as u64) as i64),
        Err(_) => Some(i64::MAX),
    }
}

/// TS `Number.isInteger(JSON.parse(body)[key])` 语义对齐（R67/1713）：只有
/// JSON **数字**是合法候选（TS 对原始值判型、不强制转换——字符串 `"3"`、
/// 布尔、null、缺席在 TS 同为非法）；f64 形态整数（`1000.0`/`1e3`）= TS
/// `JSON.parse` 后即 JS Number、`isInteger` true 合法（`as_i64` 对 f64 形态
/// 回 None 的误判已修）；超 i64 范围饱和钳制（TS 大数算术天然饱和等价）。
fn json_number_to_opt_i64(value: Option<&Value>) -> Option<i64> {
    let number = value?.as_number()?;
    if let Some(v) = number.as_i64() {
        return Some(v);
    }
    if let Some(v) = number.as_u64() {
        return Some(v.min(i64::MAX as u64) as i64);
    }
    let v = number.as_f64()?;
    if !v.is_finite() || v.trunc() != v {
        return None;
    }
    Some(v as i64)
}

/// Hono `_getQueryParam`（单值形态）语义镜像（R67/1713）：键在**原始（编码
/// 形态）**串上匹配（Hono 直接扫 URL 串、不解码键名），重复键取**首个**
/// （axum `Query<HashMap>` 末个胜出——重复键跨腿分歧，一并收敛）；值按
/// `decodeURIComponent` 解码（`+` 不转空格——Hono 用 decodeURIComponent
/// 而非 URLSearchParams）。
fn hono_query_get(raw_query: &str, key: &str) -> Option<String> {
    for segment in raw_query.split('&') {
        let (k, v) = match segment.split_once('=') {
            Some((k, v)) => (k, v),
            None => (segment, ""),
        };
        if k == key {
            return Some(try_decode_uri_component(v));
        }
    }
    None
}

/// `decodeURIComponent` 字节级解码：非法 % 序列或解码后非法 UTF-8 → **整串**
/// 回退原串（对齐 decodeURIComponent 抛错 → Hono tryDecode catch 回退）。
fn try_decode_uri_component(raw: &str) -> String {
    let bytes = raw.as_bytes();
    let mut decoded: Vec<u8> = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' {
            let Some(hex) = bytes.get(i + 1..i + 3) else {
                return raw.to_string();
            };
            if !hex.iter().all(|b| b.is_ascii_hexdigit()) {
                return raw.to_string();
            }
            let value = u8::from_str_radix(std::str::from_utf8(hex).unwrap_or(""), 16).unwrap_or(0); // hexdigit 守卫后不可达，零值仅满足类型
            decoded.push(value);
            i += 3;
        } else {
            decoded.push(bytes[i]);
            i += 1;
        }
    }
    String::from_utf8(decoded).unwrap_or_else(|_| raw.to_string())
}

fn internal_error(message: impl std::fmt::Display) -> (StatusCode, Json<Value>) {
    (
        StatusCode::INTERNAL_SERVER_ERROR,
        Json(json!({ "error": message.to_string() })),
    )
}

// ── GET /api/v1/books/:id/chapters/:num/workspace ────────────────

/// `GET /books/:id/chapters/:num/workspace` 响应体（1782 号 0GC）：typed 直序列化
/// ——此前外层 `json!` + 逐版本 `json!` 双层 Value 树物化、axum 再序列化（双重
/// 序列化）；字段按声明序（与旧 BTreeMap 键序一致）。
#[derive(serde::Serialize)]
struct WorkspaceVersionEntry {
    #[serde(rename = "chapterNumber")]
    chapter_number: u32,
    #[serde(rename = "characterCount")]
    character_count: usize,
    #[serde(rename = "createdAt")]
    created_at: String,
    id: String,
    source: &'static str,
    // R104 批一/1805 号：「已被替换的定稿」展示标签（替换前盘上章状态
    // approved 的版本 id 由事务层记入边车，此处只读合并；缺省不落键）。
    #[serde(
        rename = "supersededApproved",
        skip_serializing_if = "std::option::Option::is_none"
    )]
    superseded_approved: Option<bool>,
}

#[derive(serde::Serialize)]
struct ChapterWorkspaceResponse {
    brief: String,
    #[serde(rename = "canDelete")]
    can_delete: bool,
    #[serde(rename = "chapterNumber")]
    chapter_number: u32,
    plan: Option<String>,
    versions: Vec<WorkspaceVersionEntry>,
}

pub async fn chapter_workspace(
    State(runtime): State<BooksRuntime>,
    Path((book_id, chapter)): Path<(String, String)>,
) -> axum::response::Response {
    // TS parseInt + Number.isInteger + num >= 1 → 400。
    let Some(number) = ts_parse_int(&chapter).filter(|n| *n >= 1) else {
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({ "error": "Invalid chapter number" })),
        )
            .into_response();
    };
    let number = number as u32;
    let store = FsStateStore;
    let book_dir = runtime
        .state
        .book_dir(&book_id)
        .to_string_lossy()
        .into_owned();
    let Ok(brief) = read_chapter_user_brief(&store, &book_dir, number).await else {
        return internal_error("workspace brief read failed").into_response();
    };
    let Ok(plan) = read_chapter_plan_document(&store, &book_dir, number).await else {
        return internal_error("workspace plan read failed").into_response();
    };
    let Ok(versions) = list_chapter_versions(&store, &book_dir, number).await else {
        return internal_error("workspace versions read failed").into_response();
    };
    let index = match runtime.state.load_chapter_index(&book_id).await {
        Ok(index) => index,
        Err(error) => return internal_error(error).into_response(),
    };
    let latest = index.iter().map(|m| m.number).max().unwrap_or(0);
    // R104 批一/1805 号：「已被替换的定稿」标签边车只读合并（宽松读兜默认）。
    let superseded_raw = tokio::fs::read_to_string(join_path(
        &book_dir,
        &crate::utils::impact_analysis::approved_superseded_relative_path(i64::from(number)),
    ))
    .await
    .unwrap_or_default();
    let superseded_file = crate::utils::impact_analysis::parse_approved_superseded_file(
        &superseded_raw,
        i64::from(number),
    );
    let entries = versions
        .iter()
        .map(|v| WorkspaceVersionEntry {
            chapter_number: v.chapter_number,
            character_count: v.character_count,
            created_at: v.created_at.clone(),
            id: v.id.clone(),
            source: v.source.as_id_segment(),
            superseded_approved: if superseded_file.version_ids.iter().any(|id| id == &v.id) {
                Some(true)
            } else {
                None
            },
        })
        .collect();
    (
        StatusCode::OK,
        Json(ChapterWorkspaceResponse {
            brief,
            can_delete: number == latest,
            chapter_number: number,
            plan,
            versions: entries,
        }),
    )
        .into_response()
}

// ── PUT /api/v1/books/:id/chapters/:num/workspace/brief ──────────

pub async fn put_workspace_brief(
    State(runtime): State<BooksRuntime>,
    Path((book_id, chapter)): Path<(String, String)>,
    body: Bytes,
) -> impl IntoResponse {
    // TS c.req.json().catch(() => ({}))：无效 JSON 视同缺 brief → 400。
    let parsed: Value = serde_json::from_slice(&body).unwrap_or_else(|_| json!({}));
    let Some(number) = ts_parse_int(&chapter).filter(|n| *n >= 1) else {
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({ "error": "A valid chapter number and brief string are required" })),
        );
    };
    let Some(brief) = parsed.get("brief").and_then(Value::as_str) else {
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({ "error": "A valid chapter number and brief string are required" })),
        );
    };
    let number = number as u32;
    // 1668 号：书不存在 → 404（TS 腿同码）。此前直接落盘——在不存在的书下写出
    // 一棵只有 brief 的目录树（幽灵书写入）。
    if runtime.state.load_book_config(&book_id).await.is_err() {
        return (
            StatusCode::NOT_FOUND,
            Json(json!({ "error": "Book not found" })),
        );
    }
    let book_dir = runtime
        .state
        .book_dir(&book_id)
        .to_string_lossy()
        .into_owned();
    match save_chapter_user_brief(&FsStateStore, &book_dir, number, brief).await {
        Ok(()) => (
            StatusCode::OK,
            Json(json!({ "ok": true, "chapterNumber": number, "brief": brief.trim() })),
        ),
        Err(error) => internal_error(error),
    }
}

// ── GET /api/v1/books/:id/chapters/:num/versions/:versionId ──────

pub async fn get_chapter_version(
    State(runtime): State<BooksRuntime>,
    Path((book_id, chapter, version_id)): Path<(String, String, String)>,
) -> impl IntoResponse {
    // TS 任何错误（非法章节号/非法版本 id/缺文件）→ 404。
    let Some(number) = ts_parse_int(&chapter).filter(|n| *n >= 1) else {
        let display = ts_parse_int(&chapter).map_or("NaN".to_string(), |n| n.to_string());
        return (
            StatusCode::NOT_FOUND,
            Json(json!({ "error": format!("Invalid chapter number: {display}") })),
        );
    };
    let number = number as u32;
    let book_dir = runtime
        .state
        .book_dir(&book_id)
        .to_string_lossy()
        .into_owned();
    match read_chapter_version(&FsStateStore, &book_dir, number, &version_id).await {
        Ok(content) => (
            StatusCode::OK,
            Json(json!({
                "chapterNumber": number,
                "versionId": version_id,
                "content": content,
            })),
        ),
        Err(error) => (
            StatusCode::NOT_FOUND,
            Json(json!({ "error": error.to_string() })),
        ),
    }
}

// ── POST /api/v1/books/:id/chapters/:num/versions/:versionId/restore ──

pub async fn restore_chapter_version(
    State(runtime): State<BooksRuntime>,
    Path((book_id, chapter, version_id)): Path<(String, String, String)>,
) -> impl IntoResponse {
    // 1668 号：版本**查找**失败（非法章节号 / 非法版本 id / 缺文件）= 资源不存在
    // → 404，与 GET …/versions/:versionId 及 TS 腿同码。此前落 500——忠实移植
    // 1.x TS「readChapterVersion 的 assert 错误落在外层 catch」的形态。替换事务
    // 失败仍 500（真内部错误）。
    let Some(number) = ts_parse_int(&chapter).filter(|n| *n >= 1) else {
        let display = ts_parse_int(&chapter).map_or("NaN".to_string(), |n| n.to_string());
        return (
            StatusCode::NOT_FOUND,
            Json(json!({ "error": format!("Invalid chapter number: {display}") })),
        );
    };
    let number = number as u32;
    let book_dir = runtime
        .state
        .book_dir(&book_id)
        .to_string_lossy()
        .into_owned();
    let full_text = match read_chapter_version(&FsStateStore, &book_dir, number, &version_id).await
    {
        Ok(content) => content,
        Err(error) => {
            return (
                StatusCode::NOT_FOUND,
                Json(json!({ "error": error.to_string() })),
            )
        }
    };
    match execute_chapter_replace(
        &runtime.state,
        &book_id,
        number,
        &full_text,
        ChapterVersionSource::Restore,
        utc_now_millis(),
        &utc_now_iso(),
    )
    .await
    {
        Ok(result) => {
            runtime.hub.broadcast(
                "chapter:restored",
                &json!({ "bookId": book_id, "chapterNumber": number }),
            );
            (
                StatusCode::OK,
                Json(json!({
                    "ok": true,
                    "chapterNumber": number,
                    "versionId": version_id,
                    "result": result,
                })),
            )
        }
        Err(error) => internal_error(error),
    }
}

// ── R67/1712 版本保留（首版恒 dry-run：只报告不清理，存量书零行为变化）──
//
// 共享契约（TS server.ts versionPruneStats + 两路由镜像）：参数经
// version_prune_plan 校验（VersionPruneParamsError → 400，消息两腿同文、
// 校验顺序同位）；字节=file_len（String::len=UTF-8 字节数，对齐 TS
// stat.size）；deletableBytes=deleteIds 集合字节和。prune 响应额外
// executed:false + reason（与 TS 逐字同串）；dry-run 确定性由共享 golden
// 向量双端钉死。默认值按施工图「等磁盘占用反馈后再定」——不发明默认。

/// 全书版本清单+字节面：枚举 `chapters/.versions/` 下数字章目录（与 TS
/// `/^\d+$/` 同规则），逐章 list_chapter_versions + file_len。
async fn gather_book_version_rows(
    store: &dyn StateStore,
    book_dir: &str,
) -> crate::Result<Vec<(u32, Vec<ChapterVersion>, Vec<u64>)>> {
    let versions_root = join_path(&join_path(book_dir, "chapters"), ".versions");
    let mut chapter_numbers: Vec<u32> = store
        .list_dir(&versions_root)
        .await?
        .into_iter()
        .filter_map(|entry| entry.parse::<u32>().ok())
        .filter(|number| *number >= 1)
        .collect();
    chapter_numbers.sort_unstable();
    let mut rows = Vec::with_capacity(chapter_numbers.len());
    for number in chapter_numbers {
        let versions = list_chapter_versions(store, book_dir, number).await?;
        let mut bytes = Vec::with_capacity(versions.len());
        for version in &versions {
            let path = join_path(
                &versions_dir(book_dir, number),
                &format!("{}.md", version.id),
            );
            bytes.push(store.file_len(&path).await?.unwrap_or(0));
        }
        rows.push((number, versions, bytes));
    }
    Ok(rows)
}

/// 共享装配：版本行 → VersionPruneInput 借视图 → version_prune_plan →
/// 响应 JSON（stats 与 prune 两路由共用； prune 外层加 executed/reason）。
async fn versions_stats_payload(
    runtime: &BooksRuntime,
    book_id: &str,
    params: VersionPruneParams,
) -> Result<Value, VersionPruneError> {
    let store = FsStateStore;
    let book_dir = runtime
        .state
        .book_dir(book_id)
        .to_string_lossy()
        .into_owned();
    let rows = gather_book_version_rows(&store, &book_dir)
        .await
        .map_err(VersionPruneError::Internal)?;
    // totals 用标量累积（每行 5 次 json! 往返的写回面已收口——1713 号审查面）。
    let mut totals_version_count: u64 = 0;
    let mut totals_total_bytes: u64 = 0;
    let mut totals_keep_count: u64 = 0;
    let mut totals_delete_count: u64 = 0;
    let mut totals_deletable_bytes: u64 = 0;
    let mut inputs: Vec<VersionPruneInput> = Vec::new();
    let mut bytes_by_id: HashMap<String, u64> = HashMap::new();
    for (_number, versions, bytes) in &rows {
        for (version, size) in versions.iter().zip(bytes.iter()) {
            inputs.push(VersionPruneInput {
                chapter_number: version.chapter_number,
                id: &version.id,
                source: version.source.as_id_segment(),
                created_at: &version.created_at,
                character_count: version.character_count,
            });
            bytes_by_id.insert(version.id.clone(), *size);
        }
    }
    let plan = version_prune_plan(&inputs, &params).map_err(VersionPruneError::Params)?;
    let plan_by_chapter: std::collections::BTreeMap<u32, &VersionPrunePlanChapter> = plan
        .chapters
        .iter()
        .map(|chapter| (chapter.chapter_number, chapter))
        .collect();
    let mut chapters = Vec::with_capacity(rows.len());
    // rows 含「目录在但零有效版本」的空章（plan 无此章）——按章节号查表对齐，
    // 空章只计 versionCount=0 行（与 TS 侧 rows→plan 查表同形）。
    for (number, versions, _bytes) in &rows {
        let Some(chapter) = plan_by_chapter.get(number) else {
            continue;
        };
        let version_count = versions.len();
        let chapter_total_bytes: u64 = versions.iter().filter_map(|v| bytes_by_id.get(&v.id)).sum();
        let deletable_bytes: u64 = chapter
            .delete_ids
            .iter()
            .filter_map(|id| bytes_by_id.get(id))
            .sum();
        totals_version_count += version_count as u64;
        totals_total_bytes += chapter_total_bytes;
        totals_keep_count += chapter.keep_ids.len() as u64;
        totals_delete_count += chapter.delete_ids.len() as u64;
        totals_deletable_bytes += deletable_bytes;
        chapters.push(json!({
            "chapterNumber": chapter.chapter_number,
            "versionCount": version_count,
            "bytes": chapter_total_bytes,
            "keepIds": chapter.keep_ids,
            "deleteIds": chapter.delete_ids,
            "deletableBytes": deletable_bytes,
        }));
    }
    Ok(json!({
        "bookId": book_id,
        "params": {
            "keepRecent": params.keep_recent,
            "maxPerChapter": params.max_per_chapter,
            "minKeepPerChapter": params.min_keep_per_chapter,
        },
        "totals": {
            "versionCount": totals_version_count,
            "totalBytes": totals_total_bytes,
            "keepCount": totals_keep_count,
            "deleteCount": totals_delete_count,
            "deletableBytes": totals_deletable_bytes,
        },
        "chapters": chapters,
    }))
}

/// 端点双态错误：参数错误 → 400（消息逐字同文），内部错误 → 500。
enum VersionPruneError {
    Params(VersionPruneParamsError),
    Internal(crate::EngineError),
}

fn version_prune_error_response(error: VersionPruneError) -> (StatusCode, Json<Value>) {
    match error {
        VersionPruneError::Params(VersionPruneParamsError(message)) => {
            (StatusCode::BAD_REQUEST, Json(json!({ "error": message })))
        }
        VersionPruneError::Internal(error) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(json!({ "error": error.to_string() })),
        ),
    }
}

// ── GET /api/v1/books/:id/versions/stats ─────────────────────────

pub async fn versions_stats(
    State(runtime): State<BooksRuntime>,
    Path(book_id): Path<String>,
    RawQuery(raw_query): RawQuery,
) -> impl IntoResponse {
    // 缺席/非整数 → None：对齐 TS Number(undefined)=NaN → 校验同序同文 400。
    // 查询串按 Hono 语义取值（键不解码、首键胜出）+ Number() 语义解析
    // （1713 号：parse::<i64> 与 TS Number 在空串/指数/进制/尾点形态分歧）。
    let query_value = |key: &str| {
        raw_query
            .as_deref()
            .and_then(|query| hono_query_get(query, key))
    };
    let params = VersionPruneParams {
        keep_recent: query_value("keepRecent").and_then(|v| ts_number_to_opt_i64(&v)),
        max_per_chapter: query_value("maxPerChapter").and_then(|v| ts_number_to_opt_i64(&v)),
        min_keep_per_chapter: query_value("minKeepPerChapter")
            .and_then(|v| ts_number_to_opt_i64(&v)),
    };
    match versions_stats_payload(&runtime, &book_id, params).await {
        Ok(payload) => (StatusCode::OK, Json(payload)),
        Err(error) => version_prune_error_response(error),
    }
}

// ── POST /api/v1/books/:id/versions/prune ────────────────────────

pub async fn versions_prune(
    State(runtime): State<BooksRuntime>,
    Path(book_id): Path<String>,
    body: Bytes,
) -> impl IntoResponse {
    // TS c.req.json().catch(() => ({})) 惯例：无效 JSON 视同缺参数 → 400。
    // 字面 null body 例外——TS `body.keepRecent` 属性访问在 null 上抛
    // TypeError → 500（V8 原话逐字镜像，1713 号补；node -e 实跑取原话）。
    let parsed: Value = serde_json::from_slice(&body).unwrap_or_else(|_| json!({}));
    if parsed.is_null() {
        return (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(json!({
                "error": "Cannot read properties of null (reading 'keepRecent')"
            })),
        );
    }
    let field = |key: &str| json_number_to_opt_i64(parsed.get(key));
    let params = VersionPruneParams {
        keep_recent: field("keepRecent"),
        max_per_chapter: field("maxPerChapter"),
        min_keep_per_chapter: field("minKeepPerChapter"),
    };
    // R67/1722 执行面：`execute: true`（严格布尔——serde_json Bool(true) 才算，
    // 字符串 "true"/数字 1 等一律视同 dry-run，与 TS `body.execute === true` 同判）
    // 时按计划真实执行：逐个 deleteId 把版本文件 rename 进回收站批次
    // `chapters/.trash/prune-{14位UTC}/chapters/.versions/{NNNN}/`（原子移动=
    // 归档与移除同时成立，R58「永不硬删」惯例；批次语法由 trash.rs prune_batch_re
    // 接管——列示/恢复/清空/保留期清扫全部生效），失败回位已移条目、计划外消失
    // 的文件显式记入 skippedIds。缺省/false 保持 1712 dry-run 契约零行为变化。
    let execute = parsed.get("execute") == Some(&Value::Bool(true));
    match versions_stats_payload(&runtime, &book_id, params).await {
        Ok(mut payload) => {
            if !execute {
                // 首版恒 dry-run：只报告不清理（存量书零行为变化）。
                let object = payload.as_object_mut().expect("payload object");
                object.insert("executed".to_string(), Value::Bool(false));
                object.insert(
                    "reason".to_string(),
                    Value::String(
                        "first version reports only; no versions are deleted".to_string(),
                    ),
                );
                return (StatusCode::OK, Json(payload));
            }
            let delete_count = payload["totals"]["deleteCount"].as_u64().unwrap_or(0);
            if delete_count == 0 {
                let object = payload.as_object_mut().expect("payload object");
                object.insert("executed".to_string(), Value::Bool(true));
                object.insert("archivedTo".to_string(), Value::Null);
                object.insert("removedCount".to_string(), json!(0));
                object.insert("removedBytes".to_string(), json!(0));
                object.insert("skippedIds".to_string(), json!([]));
                return (StatusCode::OK, Json(payload));
            }
            let book_dir = runtime
                .state
                .book_dir(&book_id)
                .to_string_lossy()
                .into_owned();
            let trash_root = join_path(&join_path(&book_dir, "chapters"), ".trash");
            let batch_name = match reserve_dir(
                std::path::Path::new(&trash_root),
                &prune_trash_batch_name(u64::try_from(utc_now_millis()).unwrap_or(0)),
            )
            .await
            {
                Ok(name) => name,
                Err(error) => return internal_error(crate::EngineError::Io(error)),
            };
            let batch_posix = format!("chapters/.trash/{batch_name}");
            let batch_dir = std::path::Path::new(&trash_root).join(&batch_name);
            let chapters = payload["chapters"].as_array().cloned().unwrap_or_default();
            let mut moved_pairs: Vec<(std::path::PathBuf, std::path::PathBuf)> = Vec::new();
            let mut moved_ids: Vec<String> = Vec::new();
            let mut skipped_ids: Vec<String> = Vec::new();
            let mut removed_bytes: u64 = 0;
            let mut execution_error: Option<crate::EngineError> = None;
            'outer: for chapter in &chapters {
                let Some(number) = chapter["chapterNumber"].as_u64() else {
                    continue;
                };
                let chapter_dir = format!("{number:04}");
                let Some(ids) = chapter["deleteIds"].as_array() else {
                    continue;
                };
                for id in ids {
                    let Some(id) = id.as_str() else { continue };
                    let relative = format!("chapters/.versions/{chapter_dir}/{id}.md");
                    let source = std::path::PathBuf::from(join_path(&book_dir, &relative));
                    let target = batch_dir.join(&relative);
                    if let Some(parent) = target.parent() {
                        if let Err(error) = tokio::fs::create_dir_all(parent).await {
                            execution_error = Some(crate::EngineError::Io(error));
                            break 'outer;
                        }
                    }
                    match tokio::fs::rename(&source, &target).await {
                        Ok(()) => {
                            moved_pairs.push((source, target.clone()));
                            moved_ids.push(id.to_string());
                            removed_bytes += tokio::fs::metadata(&target)
                                .await
                                .map(|meta| meta.len())
                                .unwrap_or(0);
                        }
                        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                            // 计划与盘面竞态（报告后文件已被别处移除）：显式跳过。
                            skipped_ids.push(id.to_string());
                        }
                        Err(error) => {
                            execution_error = Some(crate::EngineError::Io(error));
                            break 'outer;
                        }
                    }
                }
            }
            if let Some(error) = execution_error {
                // 归档中断回位已移条目（与 TS 腿同语义，绝不留半截移动态）。
                for (source, target) in moved_pairs.iter().rev() {
                    let _ = tokio::fs::rename(target, source).await;
                }
                let _ = tokio::fs::remove_dir(&batch_dir).await;
                return internal_error(error);
            }
            if moved_ids.is_empty() {
                // 全跳过（竞态）不留空批次目录，与 TS 腿盘面一致。
                let _ = tokio::fs::remove_dir(&batch_dir).await;
            }
            let object = payload.as_object_mut().expect("payload object");
            object.insert("executed".to_string(), Value::Bool(true));
            object.insert(
                "archivedTo".to_string(),
                if moved_ids.is_empty() {
                    Value::Null
                } else {
                    Value::String(batch_posix)
                },
            );
            object.insert("removedCount".to_string(), json!(moved_ids.len()));
            object.insert("removedBytes".to_string(), json!(removed_bytes));
            object.insert("skippedIds".to_string(), json!(skipped_ids));
            (StatusCode::OK, Json(payload))
        }
        Err(error) => version_prune_error_response(error),
    }
}

// ── PUT /api/v1/books/:id/chapters/:num ──────────────────────────

pub async fn put_chapter(
    State(runtime): State<BooksRuntime>,
    Path((book_id, chapter)): Path<(String, String)>,
    body: Bytes,
) -> impl IntoResponse {
    // TS parseInt 失败/负数 → findChapterPath padStart 后必然无匹配 → 该文案。
    let Some(number) = ts_parse_int(&chapter).filter(|n| *n >= 1) else {
        let display = ts_parse_int(&chapter).map_or("NaN".to_string(), |n| n.to_string());
        return internal_error(format!("Chapter {display} not found."));
    };
    let parsed: Value = serde_json::from_slice(&body).unwrap_or_else(|_| json!({}));
    let Some(content) = parsed.get("content").and_then(Value::as_str) else {
        return internal_error("content must be a string");
    };
    // R91/1729 号：保存基线校验（可选 baseHash——缺省零行为变化，存量调用方
    // 不受影响）。提供时先读盘当前正文比对 content_fingerprint：不一致回 409
    // {error, code:"CHAPTER_BASELINE_CONFLICT", currentContent}（与 TS 腿逐字
    // 同文同码），一致则照常保存。盘上读不到文件（章不存在）时跳过校验——
    // 交给既有保存路径按原语义报错。
    if let Some(base_hash) = parsed
        .get("baseHash")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
    {
        let book_dir = runtime
            .state
            .book_dir(&book_id)
            .to_string_lossy()
            .into_owned();
        let chapters_dir = std::path::PathBuf::from(join_path(&book_dir, "chapters"));
        let chapter_file =
            crate::state::chapter_filename::resolve_chapter_file(&chapters_dir, number as u32)
                .await;
        if let Some(file_name) = chapter_file {
            if let Ok(disk_content) = tokio::fs::read_to_string(chapters_dir.join(&file_name)).await
            {
                let current_hash = crate::utils::editor_draft::editor_baseline_hash(&disk_content);
                if current_hash != base_hash {
                    return (
                        StatusCode::CONFLICT,
                        Json(json!({
                            "error": "Chapter was modified outside the editor. Reload the chapter to compare changes before saving.",
                            "code": "CHAPTER_BASELINE_CONFLICT",
                            "currentContent": disk_content,
                        })),
                    );
                }
            }
        }
    }
    match execute_chapter_replace(
        &runtime.state,
        &book_id,
        number as u32,
        content,
        ChapterVersionSource::Manual,
        utc_now_millis(),
        &utc_now_iso(),
    )
    .await
    {
        Ok(result) => (
            StatusCode::OK,
            Json(json!({ "ok": true, "chapterNumber": number, "result": result })),
        ),
        Err(error) => internal_error(error),
    }
}

// ── DELETE /api/v1/books/:id/chapters/:num ───────────────────────

pub async fn delete_chapter(
    State(runtime): State<BooksRuntime>,
    Path((book_id, chapter)): Path<(String, String)>,
) -> impl IntoResponse {
    let request = match ts_parse_int(&chapter) {
        Some(number) => DeleteRequest::Chapter(number),
        None => DeleteRequest::NaN,
    };
    match delete_latest_chapter(&runtime.state, &book_id, request).await {
        Ok(result) => {
            runtime.hub.broadcast(
                "chapter:deleted",
                &json!({ "bookId": book_id, "chapterNumber": result.deleted_chapter }),
            );
            // TS `{ ok: true, ...result }`。
            let mut body = serde_json::to_value(&result).unwrap_or_else(|_| json!({}));
            body["ok"] = json!(true);
            (StatusCode::OK, Json(body))
        }
        // TS DELETE 错误 → 400（与 PUT 的 500 不同）。
        Err(error) => (StatusCode::BAD_REQUEST, Json(json!({ "error": error }))),
    }
}

// ── R103 批一/1799 号：正文批注（按章边车 CRUD）────────────────────
//
// 存储 story/runtime/chapter-NNNN.annotations.json（与上下文边车同目录族：
// 章合并/重排事务的产物重编号按 chapter-NNNN.* 前缀整族跟走——collect_
// artifacts 面已覆盖 .annotations.json 后缀，零额外接线）。GET 读取面对盘上
// 正文逐条派生锚定位（四级重定位 annotate_view）与 stale（basedOnHash ≠
// editorBaselineHash(盘上正文)，深化四 §4.2——与保存基线 409 同族同源）；
// 写面 revision 递增 + 可选 expectedRevision 并发校验（不符 409
// ANNOTATION_REVISION_CONFLICT，缺省跳过）。锚存储态两值 pending/resolved；
// 「已失锚」是读取面 location.status=missing 的呈现态（失锚不清除）。

use crate::utils::annotations::{
    annotate_view, annotation_trash_file_name, annotations_file_name, next_annotation_id,
    next_reply_id, validate_annotation_input, validate_annotation_reply_input, AnnotationAnchor,
    AnnotationFile, AnnotationItem, AnnotationReply, AnnotationResolution, AnnotationStatus,
    AnnotationTrashFile, MAX_ANNOTATIONS_PER_CHAPTER,
};
// R103 批三/1803：回收站边车（删除迁入，恢复不覆盖）。
use crate::utils::annotations::{default_trash_file, parse_trash_file, AnnotationTrashEntry};
// R103 批二/1802 号：统一修改候选（报告解析/候选留存/采纳应用）。
use crate::utils::annotation_candidates::{
    apply_candidate_block, candidates_file_name, default_candidates_file, parse_candidates_file,
    parse_modification_report, AnnotationCandidateBlock, AnnotationCandidateStatus,
    AnnotationCandidatesFile, MAX_ANNOTATIONS_PER_REVISE,
};

/// 批注域 per-book 互斥（1799 审查轮补：TS 腿 POST/PATCH/DELETE 在
/// acquireBookLock 内做边车 read-modify-write，Rust 侧此前无锁=并发双写
/// 丢更新窗口）。与 pipeline/write_next 的锁表分立：批注边车与章文件不同
/// 文件域，无需跨面互斥，只须批注路由族内部串行。
fn annotation_book_locks() -> &'static tokio::sync::Mutex<
    std::collections::HashMap<String, std::sync::Arc<tokio::sync::Mutex<()>>>,
> {
    static LOCKS: std::sync::OnceLock<
        tokio::sync::Mutex<
            std::collections::HashMap<String, std::sync::Arc<tokio::sync::Mutex<()>>>,
        >,
    > = std::sync::OnceLock::new();
    LOCKS.get_or_init(|| tokio::sync::Mutex::new(std::collections::HashMap::new()))
}

async fn acquire_annotation_lock(book_id: &str) -> std::sync::Arc<tokio::sync::Mutex<()>> {
    let lock = {
        let mut locks = annotation_book_locks().lock().await;
        locks.entry(book_id.to_string()).or_default().clone()
    };
    lock
}

/// 边车缺省形态（文件不存在/损坏时按空表起步——损坏不硬拒，宽松读）。
fn default_annotations_file(chapter: u32) -> AnnotationFile {
    AnnotationFile {
        version: 1,
        revision: 0,
        chapter,
        items: Vec::new(),
    }
}

async fn read_annotations_file(book_dir: &std::path::Path, chapter: u32) -> AnnotationFile {
    let path = book_dir
        .join("story")
        .join("runtime")
        .join(annotations_file_name(chapter));
    match tokio::fs::read_to_string(&path).await {
        Ok(text) => {
            serde_json::from_str(&text).unwrap_or_else(|_| default_annotations_file(chapter))
        }
        Err(_) => default_annotations_file(chapter),
    }
}

async fn write_annotations_file(
    book_dir: &std::path::Path,
    file: &AnnotationFile,
) -> Result<(), String> {
    let path = book_dir
        .join("story")
        .join("runtime")
        .join(annotations_file_name(file.chapter));
    if let Some(parent) = path.parent() {
        tokio::fs::create_dir_all(parent)
            .await
            .map_err(|error| format!("Failed to create runtime directory: {error}"))?;
    }
    let mut serialized = serde_json::to_string_pretty(file)
        .map_err(|error| format!("Failed to serialize annotations: {error}"))?;
    serialized.push('\n');
    crate::utils::atomic_file_set::write_file_atomic(&path, &serialized)
        .await
        .map_err(|error| format!("Failed to write annotations: {error}"))
}

/// 回收站边车读（宽松；批三/1803）。
async fn read_trash_file(book_dir: &std::path::Path, chapter: u32) -> AnnotationTrashFile {
    let path = book_dir
        .join("story")
        .join("runtime")
        .join(annotation_trash_file_name(chapter));
    match tokio::fs::read_to_string(&path).await {
        Ok(text) => parse_trash_file(&text, chapter),
        Err(_) => default_trash_file(chapter),
    }
}

/// 回收站边车写（原子；批三/1803）。
async fn write_trash_file(
    book_dir: &std::path::Path,
    file: &AnnotationTrashFile,
) -> Result<(), String> {
    let path = book_dir
        .join("story")
        .join("runtime")
        .join(annotation_trash_file_name(file.chapter));
    if let Some(parent) = path.parent() {
        tokio::fs::create_dir_all(parent)
            .await
            .map_err(|error| format!("Failed to create runtime directory: {error}"))?;
    }
    let mut serialized = serde_json::to_string_pretty(file)
        .map_err(|error| format!("Failed to serialize annotation trash: {error}"))?;
    serialized.push('\n');
    crate::utils::atomic_file_set::write_file_atomic(&path, &serialized)
        .await
        .map_err(|error| format!("Failed to write annotation trash: {error}"))
}

/// 盘上章正文（三种章名兼容由 resolve_chapter_file 承担；缺文件=None）。
async fn chapter_disk_content(book_dir: &std::path::Path, chapter: u32) -> Option<String> {
    let chapters_dir = book_dir.join("chapters");
    let file_name =
        crate::state::chapter_filename::resolve_chapter_file(&chapters_dir, chapter).await?;
    tokio::fs::read_to_string(chapters_dir.join(file_name))
        .await
        .ok()
}

/// TS parseInt 同构的章号解析（NaN/非正 → 展示形态错误，put_chapter 同文案）。
fn chapter_number_or_error(
    chapter: &str,
) -> Result<u32, (StatusCode, axum::Json<serde_json::Value>)> {
    let Some(number) = ts_parse_int(chapter).filter(|n| *n >= 1) else {
        let display = ts_parse_int(chapter).map_or("NaN".to_string(), |n| n.to_string());
        return Err((
            StatusCode::NOT_FOUND,
            Json(json!({ "error": format!("Chapter {display} not found.") })),
        ));
    };
    Ok(number as u32)
}

/// revision 并发校验（缺省跳过；不符 409 同码同文——TS 腿镜像）。
/// expected 取 u64：类型不符的传参（负数/浮点，1799 审查轮 B 项）经
/// `as_u64().unwrap_or(u64::MAX)` 落成必不等的哨兵 → 409，与 TS「给了值就
/// 比较，不等即 409」同语义（此前 `Option<u32>` 反序列化失败会让整个 body
/// 静默 fallback 成全 None = 校验被跳过的跨腿不对称）。
fn revision_conflict(
    file: &AnnotationFile,
    expected: Option<u64>,
) -> Option<(StatusCode, axum::Json<serde_json::Value>)> {
    if let Some(expected) = expected {
        if expected != u64::from(file.revision) {
            return Some((
                StatusCode::CONFLICT,
                Json(json!({
                    "error": "Annotations were modified elsewhere. Reload the list before saving.",
                    "code": "ANNOTATION_REVISION_CONFLICT",
                    "revision": file.revision,
                })),
            ));
        }
    }
    None
}

pub async fn get_annotations(
    State(runtime): State<BooksRuntime>,
    Path((book_id, chapter)): Path<(String, String)>,
    Query(query): Query<std::collections::HashMap<String, String>>,
) -> impl IntoResponse {
    let chapter_number = match chapter_number_or_error(&chapter) {
        Ok(value) => value,
        Err(response) => return response,
    };
    let book_dir = runtime.state.book_dir(&book_id);
    // 章缺失 → 404（与 read_chapter 同水位）。
    let Some(content) = chapter_disk_content(&book_dir, chapter_number).await else {
        return (
            StatusCode::NOT_FOUND,
            Json(json!({ "error": format!("Chapter {chapter_number} not found.") })),
        );
    };
    let file = read_annotations_file(&book_dir, chapter_number).await;
    // R103 批三/1803 模糊重定位可选：?fuzzy=0 → 严格呈现面（fuzzy 级视为
    // 失锚；stale 派生不受影响）。缺省行为与批一完全一致。
    let strict_anchors = query.get("fuzzy").map(|v| v == "0").unwrap_or(false);
    let (views, stale_count) = annotate_view(&content, &file, !strict_anchors);
    let items = serde_json::to_value(&views).unwrap_or_else(|_| json!([]));
    (
        StatusCode::OK,
        Json(json!({
            "version": file.version,
            "revision": file.revision,
            "chapter": file.chapter,
            "items": items,
            "staleCount": stale_count,
        })),
    )
}

#[derive(Debug, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AnnotationCreateBody {
    pub content: String,
    pub quote: String,
    #[serde(default)]
    pub prefix: String,
    #[serde(default)]
    pub suffix: String,
    #[serde(default)]
    pub start: Option<u32>,
    #[serde(default)]
    pub end: Option<u32>,
    /// 缺省时服务端按盘上正文现算（建批注即已保存态；编辑未保存时前端显式传）。
    #[serde(default)]
    pub based_on_hash: Option<String>,
}

pub async fn create_annotation(
    State(runtime): State<BooksRuntime>,
    Path((book_id, chapter)): Path<(String, String)>,
    body: Bytes,
) -> impl IntoResponse {
    let chapter_number = match chapter_number_or_error(&chapter) {
        Ok(value) => value,
        Err(response) => return response,
    };
    let parsed: serde_json::Value = serde_json::from_slice(&body).unwrap_or_else(|_| json!({}));
    let empty = String::new();
    let content = parsed
        .get("content")
        .and_then(serde_json::Value::as_str)
        .unwrap_or(&empty);
    let quote = parsed
        .get("quote")
        .and_then(serde_json::Value::as_str)
        .unwrap_or(&empty);
    let prefix = parsed
        .get("prefix")
        .and_then(serde_json::Value::as_str)
        .unwrap_or(&empty);
    let suffix = parsed
        .get("suffix")
        .and_then(serde_json::Value::as_str)
        .unwrap_or(&empty);
    if let Some(message) = validate_annotation_input(content, quote, prefix, suffix) {
        return (StatusCode::BAD_REQUEST, Json(json!({ "error": message })));
    }
    let start = parsed
        .get("start")
        .and_then(serde_json::Value::as_u64)
        .unwrap_or(0) as u32;
    let end = parsed
        .get("end")
        .and_then(serde_json::Value::as_u64)
        .unwrap_or(0) as u32;
    let book_dir = runtime.state.book_dir(&book_id);
    let disk_content = match chapter_disk_content(&book_dir, chapter_number).await {
        Some(value) => value,
        None => {
            return (
                StatusCode::NOT_FOUND,
                Json(json!({ "error": format!("Chapter {chapter_number} not found.") })),
            )
        }
    };
    let based_on_hash = parsed
        .get("basedOnHash")
        .and_then(serde_json::Value::as_str)
        .map(str::to_string)
        .unwrap_or_else(|| crate::utils::editor_draft::editor_baseline_hash(&disk_content));
    // 1799 审查轮 C：边车 read-modify-write 全程批注域书锁（TS 腿同语义）。
    let lock = acquire_annotation_lock(&book_id).await;
    let _guard = lock.lock().await;
    let mut file = read_annotations_file(&book_dir, chapter_number).await;
    if file.items.len() >= MAX_ANNOTATIONS_PER_CHAPTER {
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({ "error": "annotation count exceeds the per-chapter limit" })),
        );
    }
    let now = utc_now_iso();
    let item = AnnotationItem {
        id: next_annotation_id(&file.items),
        status: AnnotationStatus::Pending,
        content: content.to_string(),
        anchor: AnnotationAnchor {
            quote: quote.to_string(),
            prefix: prefix.to_string(),
            suffix: suffix.to_string(),
            start,
            end,
        },
        based_on_hash,
        created_at: now,
        resolved_at: None,
        resolution: None,
        replies: Vec::new(),
    };
    file.items.push(item);
    file.revision += 1;
    file.version = 1;
    file.chapter = chapter_number;
    if let Err(error) = write_annotations_file(&book_dir, &file).await {
        return (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(json!({ "error": error })),
        );
    }
    let stored = file.items.last().expect("just pushed");
    let payload = serde_json::to_value(stored).unwrap_or_else(|_| json!({}));
    (
        StatusCode::CREATED,
        Json(json!({ "item": payload, "revision": file.revision })),
    )
}

#[derive(Debug, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AnnotationPatchBody {
    #[serde(default)]
    pub content: Option<String>,
    #[serde(default)]
    pub status: Option<String>,
    /// Value 接入（1799 审查轮 B）：类型不符的传参（负数/浮点/字符串）不再
    /// 让整个 body 反序列化静默 fallback，而是在校验处落成必不等哨兵 → 409
    /// （与 TS「给了值就比较，不等即 409」逐形态对齐——含字符串形态）。
    #[serde(default)]
    pub expected_revision: Option<serde_json::Value>,
}

pub async fn update_annotation(
    State(runtime): State<BooksRuntime>,
    Path((book_id, chapter, annotation_id)): Path<(String, String, String)>,
    body: Bytes,
) -> impl IntoResponse {
    // 段名 annotationId 与 TS 腿同形（路由 parity 归一按段名比对）。
    let chapter_number = match chapter_number_or_error(&chapter) {
        Ok(value) => value,
        Err(response) => return response,
    };
    let parsed: AnnotationPatchBody =
        serde_json::from_slice(&body).unwrap_or(AnnotationPatchBody {
            content: None,
            status: None,
            expected_revision: None,
        });
    let expected_revision = parsed
        .expected_revision
        .map(|value| value.as_u64().unwrap_or(u64::MAX));
    let book_dir = runtime.state.book_dir(&book_id);
    let lock = acquire_annotation_lock(&book_id).await;
    let _guard = lock.lock().await;
    let mut file = read_annotations_file(&book_dir, chapter_number).await;
    if let Some(response) = revision_conflict(&file, expected_revision) {
        return response;
    }
    let Some(index) = file.items.iter().position(|item| item.id == annotation_id) else {
        return (
            StatusCode::NOT_FOUND,
            Json(json!({ "error": format!("Annotation {annotation_id} not found") })),
        );
    };
    if let Some(content) = &parsed.content {
        if let Some(message) =
            validate_annotation_input(content, &file.items[index].anchor.quote, "", "")
        {
            return (StatusCode::BAD_REQUEST, Json(json!({ "error": message })));
        }
        file.items[index].content = content.clone();
    }
    if let Some(status) = &parsed.status {
        match status.as_str() {
            "resolved" => {
                file.items[index].status = AnnotationStatus::Resolved;
                file.items[index].resolved_at = Some(utc_now_iso());
                file.items[index].resolution = Some(AnnotationResolution {
                    mode: "manual".to_string(),
                });
            }
            "pending" => {
                file.items[index].status = AnnotationStatus::Pending;
                file.items[index].resolved_at = None;
                file.items[index].resolution = None;
            }
            _ => {
                return (
                    StatusCode::BAD_REQUEST,
                    Json(json!({ "error": "status must be pending or resolved" })),
                )
            }
        }
    }
    file.revision += 1;
    if let Err(error) = write_annotations_file(&book_dir, &file).await {
        return (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(json!({ "error": error })),
        );
    }
    let stored = &file.items[index];
    let payload = serde_json::to_value(stored).unwrap_or_else(|_| json!({}));
    (
        StatusCode::OK,
        Json(json!({ "item": payload, "revision": file.revision })),
    )
}

/// DELETE 的并发校验走 query（DELETE body 兼容性差——两腿同契约）。
pub async fn delete_annotation(
    State(runtime): State<BooksRuntime>,
    Path((book_id, chapter, annotation_id)): Path<(String, String, String)>,
    Query(query): Query<std::collections::HashMap<String, String>>,
) -> impl IntoResponse {
    let chapter_number = match chapter_number_or_error(&chapter) {
        Ok(value) => value,
        Err(response) => return response,
    };
    // u64 解析：超大数字串与 TS parseInt 对齐（合法数字即比较；负数/非数字
    // 两腿同为「跳过校验」——TS 的 ^\d+$ 门同形）。
    let expected_revision = query
        .get("expectedRevision")
        .and_then(|value| value.parse::<u64>().ok());
    let book_dir = runtime.state.book_dir(&book_id);
    let lock = acquire_annotation_lock(&book_id).await;
    let _guard = lock.lock().await;
    let mut file = read_annotations_file(&book_dir, chapter_number).await;
    if let Some(response) = revision_conflict(&file, expected_revision) {
        return response;
    }
    let Some(index) = file.items.iter().position(|item| item.id == annotation_id) else {
        return (
            StatusCode::NOT_FOUND,
            Json(json!({ "error": format!("Annotation {annotation_id} not found") })),
        );
    };
    // R103 批三/1803 回收站（R60 惯用形）：删除迁入批注回收站边车
    // （chapter-NNNN.annotation-trash.json，同族前缀整族跟走），可恢复
    // 不真删；trash 同 id 互斥由「现存与 trash 无交集」保证（restore
    // 时才可能撞 id，撞则 409 不覆盖）。
    let removed = file.items.remove(index);
    file.revision += 1;
    if let Err(error) = write_annotations_file(&book_dir, &file).await {
        return (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(json!({ "error": error })),
        );
    }
    let mut trash = read_trash_file(&book_dir, chapter_number).await;
    trash.revision += 1;
    trash.items.push(AnnotationTrashEntry {
        item: removed,
        trashed_at: utc_now_iso(),
    });
    if let Err(error) = write_trash_file(&book_dir, &trash).await {
        return (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(json!({ "error": error })),
        );
    }
    (
        StatusCode::OK,
        Json(json!({ "ok": true, "revision": file.revision, "removedId": annotation_id })),
    )
}

// ── R103 批三/1803：批注回复 + 回收站（R60 惯用形；TS 同契约）────
//
// POST   …/annotations/{annotationId}/replies                加回复（201）
// DELETE …/annotations/{annotationId}/replies/{replyId}      删回复
// GET    …/annotations/trash                                回收站列表
// POST   …/annotations/trash/purge                          清空（只清现存条目）
// POST   …/annotations/trash/{annotationId}/restore          恢复（id 冲突 409 不覆盖）
// DELETE …/annotations/trash/{annotationId}                  清除单项

pub async fn create_annotation_reply(
    State(runtime): State<BooksRuntime>,
    Path((book_id, chapter, annotation_id)): Path<(String, String, String)>,
    body: Bytes,
) -> impl IntoResponse {
    let chapter_number = match chapter_number_or_error(&chapter) {
        Ok(value) => value,
        Err(response) => return response,
    };
    let parsed: serde_json::Value = serde_json::from_slice(&body).unwrap_or_else(|_| json!({}));
    let empty = String::new();
    let content = parsed
        .get("content")
        .and_then(serde_json::Value::as_str)
        .unwrap_or(&empty);
    if let Some(message) = validate_annotation_reply_input(content) {
        return (StatusCode::BAD_REQUEST, Json(json!({ "error": message })));
    }
    // expectedRevision：类型不符的传参经 as_u64 哨兵必不等 → 409（批一 B 项同语义）。
    let expected_revision = parsed.get("expectedRevision").and_then(|v| {
        if v.is_u64() {
            v.as_u64()
        } else {
            Some(u64::MAX)
        }
    });
    let book_dir = runtime.state.book_dir(&book_id);
    let lock = acquire_annotation_lock(&book_id).await;
    let _guard = lock.lock().await;
    let mut file = read_annotations_file(&book_dir, chapter_number).await;
    if let Some(response) = revision_conflict(&file, expected_revision) {
        return response;
    }
    let Some(index) = file.items.iter().position(|item| item.id == annotation_id) else {
        return (
            StatusCode::NOT_FOUND,
            Json(json!({ "error": format!("Annotation {annotation_id} not found") })),
        );
    };
    let reply = AnnotationReply {
        id: next_reply_id(&file.items[index].replies),
        content: content.to_string(),
        created_at: utc_now_iso(),
    };
    file.items[index].replies.push(reply.clone());
    file.revision += 1;
    if let Err(error) = write_annotations_file(&book_dir, &file).await {
        return (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(json!({ "error": error })),
        );
    }
    let item = &file.items[index];
    (
        StatusCode::CREATED,
        Json(json!({ "item": item, "reply": reply, "revision": file.revision })),
    )
}

pub async fn delete_annotation_reply(
    State(runtime): State<BooksRuntime>,
    Path((book_id, chapter, annotation_id, reply_id)): Path<(String, String, String, String)>,
    Query(query): Query<std::collections::HashMap<String, String>>,
) -> impl IntoResponse {
    let chapter_number = match chapter_number_or_error(&chapter) {
        Ok(value) => value,
        Err(response) => return response,
    };
    let expected_revision = query
        .get("expectedRevision")
        .and_then(|value| value.parse::<u64>().ok());
    let book_dir = runtime.state.book_dir(&book_id);
    let lock = acquire_annotation_lock(&book_id).await;
    let _guard = lock.lock().await;
    let mut file = read_annotations_file(&book_dir, chapter_number).await;
    if let Some(response) = revision_conflict(&file, expected_revision) {
        return response;
    }
    let Some(index) = file.items.iter().position(|item| item.id == annotation_id) else {
        return (
            StatusCode::NOT_FOUND,
            Json(json!({ "error": format!("Annotation {annotation_id} not found") })),
        );
    };
    let Some(reply_index) = file.items[index]
        .replies
        .iter()
        .position(|reply| reply.id == reply_id)
    else {
        return (
            StatusCode::NOT_FOUND,
            Json(json!({ "error": format!("Reply {reply_id} not found") })),
        );
    };
    file.items[index].replies.remove(reply_index);
    file.revision += 1;
    if let Err(error) = write_annotations_file(&book_dir, &file).await {
        return (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(json!({ "error": error })),
        );
    }
    (
        StatusCode::OK,
        Json(json!({ "ok": true, "revision": file.revision, "removedId": reply_id })),
    )
}

pub async fn get_annotation_trash(
    State(runtime): State<BooksRuntime>,
    Path((book_id, chapter)): Path<(String, String)>,
) -> impl IntoResponse {
    let chapter_number = match chapter_number_or_error(&chapter) {
        Ok(value) => value,
        Err(response) => return response,
    };
    let book_dir = runtime.state.book_dir(&book_id);
    if chapter_disk_content(&book_dir, chapter_number)
        .await
        .is_none()
    {
        return (
            StatusCode::NOT_FOUND,
            Json(json!({ "error": format!("Chapter {chapter_number} not found.") })),
        );
    }
    let file = read_trash_file(&book_dir, chapter_number).await;
    (
        StatusCode::OK,
        Json(serde_json::to_value(&file).unwrap_or_else(|_| json!({}))),
    )
}

pub async fn purge_annotation_trash(
    State(runtime): State<BooksRuntime>,
    Path((book_id, chapter)): Path<(String, String)>,
) -> impl IntoResponse {
    let chapter_number = match chapter_number_or_error(&chapter) {
        Ok(value) => value,
        Err(response) => return response,
    };
    let book_dir = runtime.state.book_dir(&book_id);
    if chapter_disk_content(&book_dir, chapter_number)
        .await
        .is_none()
    {
        return (
            StatusCode::NOT_FOUND,
            Json(json!({ "error": format!("Chapter {chapter_number} not found.") })),
        );
    }
    let lock = acquire_annotation_lock(&book_id).await;
    let _guard = lock.lock().await;
    // R60 惯用形：清空只清现存条目（重置空表；不做快照外删除）。
    let mut trash = read_trash_file(&book_dir, chapter_number).await;
    let purged_count = trash.items.len();
    trash.items.clear();
    trash.revision += 1;
    if let Err(error) = write_trash_file(&book_dir, &trash).await {
        return internal_error(error);
    }
    (
        StatusCode::OK,
        Json(json!({ "ok": true, "revision": trash.revision, "purgedCount": purged_count })),
    )
}

pub async fn restore_annotation_from_trash(
    State(runtime): State<BooksRuntime>,
    Path((book_id, chapter, annotation_id)): Path<(String, String, String)>,
) -> impl IntoResponse {
    let chapter_number = match chapter_number_or_error(&chapter) {
        Ok(value) => value,
        Err(response) => return response,
    };
    let book_dir = runtime.state.book_dir(&book_id);
    let lock = acquire_annotation_lock(&book_id).await;
    let _guard = lock.lock().await;
    let mut trash = read_trash_file(&book_dir, chapter_number).await;
    let Some(entry_index) = trash
        .items
        .iter()
        .position(|entry| entry.item.id == annotation_id)
    else {
        return (
            StatusCode::NOT_FOUND,
            Json(json!({ "error": format!("Trashed annotation {annotation_id} not found") })),
        );
    };
    let restored = trash.items.remove(entry_index).item;
    let mut file = read_annotations_file(&book_dir, chapter_number).await;
    // 恢复不覆盖：撞现存 id → 409（一个不移，R60 惯用形）。
    if file.items.iter().any(|item| item.id == annotation_id) {
        return (
            StatusCode::CONFLICT,
            Json(json!({
                "error": format!("Annotation {annotation_id} already exists"),
                "code": "ANNOTATION_TRASH_RESTORE_CONFLICT",
            })),
        );
    }
    file.items.push(restored.clone());
    file.revision += 1;
    trash.revision += 1;
    if let Err(error) = write_annotations_file(&book_dir, &file).await {
        return internal_error(error);
    }
    if let Err(error) = write_trash_file(&book_dir, &trash).await {
        return internal_error(error);
    }
    (
        StatusCode::OK,
        Json(json!({
            "ok": true,
            "revision": file.revision,
            "restoredId": annotation_id,
            "item": restored,
        })),
    )
}

pub async fn delete_trashed_annotation(
    State(runtime): State<BooksRuntime>,
    Path((book_id, chapter, annotation_id)): Path<(String, String, String)>,
) -> impl IntoResponse {
    let chapter_number = match chapter_number_or_error(&chapter) {
        Ok(value) => value,
        Err(response) => return response,
    };
    let book_dir = runtime.state.book_dir(&book_id);
    let lock = acquire_annotation_lock(&book_id).await;
    let _guard = lock.lock().await;
    let mut trash = read_trash_file(&book_dir, chapter_number).await;
    let Some(entry_index) = trash
        .items
        .iter()
        .position(|entry| entry.item.id == annotation_id)
    else {
        return (
            StatusCode::NOT_FOUND,
            Json(json!({ "error": format!("Trashed annotation {annotation_id} not found") })),
        );
    };
    trash.items.remove(entry_index);
    trash.revision += 1;
    if let Err(error) = write_trash_file(&book_dir, &trash).await {
        return internal_error(error);
    }
    (
        StatusCode::OK,
        Json(json!({ "ok": true, "revision": trash.revision, "removedId": annotation_id })),
    )
}

// ── R104 批一/1805 号：定稿重开影响清单（深化三 §3.2 + 深化四 §5.3 启发档）──
//
// POST /books/{id}/chapters/{num}/impact-preview   只读预览（改前确认框数据源）
// GET  /books/{id}/impact-notices                  未处理清单（宽松读）
// POST /books/{id}/impact-notices/acknowledge      「已知悉」消项
//
// 入口拦截落盘在 core execute_chapter_replace 事务内（人工保存/版本恢复/代理
// 整章替换三入口自动全覆盖，修订/重写链在各自回写段另挂）；计算单源 =
// crate::interaction::edit_controller::compute_chapter_impact_preview。

async fn read_impact_notices_file(
    book_dir: &std::path::Path,
) -> crate::utils::impact_analysis::ImpactNoticeFile {
    match tokio::fs::read_to_string(
        book_dir
            .join("story")
            .join("runtime")
            .join(crate::utils::impact_analysis::IMPACT_NOTICES_FILE_NAME),
    )
    .await
    {
        Ok(text) => crate::utils::impact_analysis::parse_impact_notices_file(&text),
        Err(_) => crate::utils::impact_analysis::default_impact_notices_file(),
    }
}

async fn write_impact_notices_file(
    book_dir: &std::path::Path,
    file: &crate::utils::impact_analysis::ImpactNoticeFile,
) -> Result<(), String> {
    let path = book_dir
        .join("story")
        .join("runtime")
        .join(crate::utils::impact_analysis::IMPACT_NOTICES_FILE_NAME);
    if let Some(parent) = path.parent() {
        tokio::fs::create_dir_all(parent)
            .await
            .map_err(|error| format!("Failed to create runtime directory: {error}"))?;
    }
    let mut serialized = serde_json::to_string_pretty(file)
        .map_err(|error| format!("Failed to serialize impact notices: {error}"))?;
    serialized.push('\n');
    crate::utils::atomic_file_set::write_file_atomic(&path, &serialized)
        .await
        .map_err(|error| format!("Failed to write impact notices: {error}"))
}

pub async fn post_impact_preview(
    State(runtime): State<BooksRuntime>,
    Path((book_id, chapter)): Path<(String, String)>,
    body: Bytes,
) -> impl IntoResponse {
    let Some(number) = ts_parse_int(&chapter).filter(|n| *n >= 1) else {
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({ "error": "Invalid chapter number" })),
        )
            .into_response();
    };
    let parsed: Value = serde_json::from_slice(&body).unwrap_or_else(|_| json!({}));
    let has_content = parsed.get("content").and_then(Value::as_str).is_some();
    let version_id = parsed.get("versionId").and_then(Value::as_str);
    // R104 批四/1810 号：mode="static"=重写发起前的静态依赖提示——oldContent
    // 置空，差集=（body.content ?? 盘上正文）的实体全集，五类判定与精确档
    // 照常；只读预览不落账。content/versionId 双缺省仅 static 模式允许。
    let is_static = parsed.get("mode").and_then(Value::as_str) == Some("static");
    if !is_static && !has_content && version_id.is_none() {
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({ "error": "impact preview requires content or versionId" })),
        )
            .into_response();
    }
    let book_dir = runtime.state.book_dir(&book_id);
    let chapters_dir = book_dir.join("chapters");
    let new_content = if has_content {
        parsed
            .get("content")
            .and_then(Value::as_str)
            .unwrap_or_default()
            .to_string()
    } else if let Some(version) = version_id {
        let store = FsStateStore;
        let book_dir_str = book_dir.to_string_lossy().into_owned();
        match read_chapter_version(&store, &book_dir_str, number as u32, version).await {
            Ok(content) => content,
            // 版本查找失败（非法版本 id/缺文件）= 资源不存在 → 404（与版本
            // 恢复路由同码同文族）。
            Err(error) => {
                return (
                    StatusCode::NOT_FOUND,
                    Json(json!({ "error": error.to_string() })),
                )
                    .into_response()
            }
        }
    } else {
        // static 双缺省：正文基准=盘上正文。
        let Some(file_name) =
            crate::state::chapter_filename::resolve_chapter_file(&chapters_dir, number as u32)
                .await
        else {
            return (
                StatusCode::NOT_FOUND,
                Json(json!({ "error": format!("Chapter {number} not found.") })),
            )
                .into_response();
        };
        match tokio::fs::read_to_string(chapters_dir.join(&file_name)).await {
            Ok(content) => content,
            Err(_) => {
                return (
                    StatusCode::NOT_FOUND,
                    Json(json!({ "error": format!("Chapter {number} not found.") })),
                )
                    .into_response()
            }
        }
    };
    let old_content = if is_static {
        String::new()
    } else {
        let Some(file_name) =
            crate::state::chapter_filename::resolve_chapter_file(&chapters_dir, number as u32)
                .await
        else {
            return (
                StatusCode::NOT_FOUND,
                Json(json!({ "error": format!("Chapter {number} not found.") })),
            )
                .into_response();
        };
        match tokio::fs::read_to_string(chapters_dir.join(&file_name)).await {
            Ok(content) => content,
            Err(_) => {
                return (
                    StatusCode::NOT_FOUND,
                    Json(json!({ "error": format!("Chapter {number} not found.") })),
                )
                    .into_response()
            }
        }
    };
    let index = match runtime.state.load_chapter_index(&book_id).await {
        Ok(index) => index,
        Err(error) => return internal_error(error).into_response(),
    };
    let analysis = crate::interaction::edit_controller::compute_chapter_impact_preview(
        &book_dir,
        number,
        &old_content,
        &new_content,
        &index,
    )
    .await;
    let result = analysis.unwrap_or(crate::utils::impact_analysis::ImpactAnalysisResult {
        high_impact: false,
        stale_derivatives: Vec::new(),
        entity_delta: crate::utils::impact_analysis::ImpactEntityDelta {
            added: Vec::new(),
            removed: Vec::new(),
        },
        entries: Vec::new(),
    });
    let result_value = match serde_json::to_value(&result) {
        Ok(value) => value,
        Err(error) => return internal_error(error.to_string()).into_response(),
    };
    (
        StatusCode::OK,
        Json(json!({
            "ok": true,
            "chapterNumber": number,
            "result": result_value,
        })),
    )
        .into_response()
}

pub async fn get_impact_notices(
    State(runtime): State<BooksRuntime>,
    Path(book_id): Path<String>,
) -> impl IntoResponse {
    let book_dir = runtime.state.book_dir(&book_id);
    let file = read_impact_notices_file(&book_dir).await;
    (
        StatusCode::OK,
        Json(
            json!({ "ok": true, "notices": serde_json::to_value(&file.notices).unwrap_or_else(|_| json!([])) }),
        ),
    )
}

pub async fn post_impact_notices_acknowledge(
    State(runtime): State<BooksRuntime>,
    Path(book_id): Path<String>,
    body: Bytes,
) -> impl IntoResponse {
    let parsed: Value = serde_json::from_slice(&body).unwrap_or_else(|_| json!({}));
    let source_chapter = match parsed.get("sourceChapter") {
        None | Some(Value::Null) => None,
        Some(value) => match value.as_i64() {
            Some(chapter) => Some(chapter),
            None => {
                return (
                    StatusCode::BAD_REQUEST,
                    Json(json!({ "error": "sourceChapter must be an integer chapter number" })),
                )
                    .into_response();
            }
        },
    };
    let book_dir = runtime.state.book_dir(&book_id);
    let lock = acquire_annotation_lock(&book_id).await;
    let _guard = lock.lock().await;
    let file = read_impact_notices_file(&book_dir).await;
    let (next, acknowledged) =
        crate::utils::impact_analysis::acknowledge_impact_notices(&file, source_chapter);
    if acknowledged > 0 {
        if let Err(error) = write_impact_notices_file(&book_dir, &next).await {
            return internal_error(error).into_response();
        }
    }
    (
        StatusCode::OK,
        Json(json!({ "ok": true, "acknowledged": acknowledged })),
    )
        .into_response()
}

// ── R121 批一/1830 号：审校发现的处置账本（story/runtime/review-ledger.json）──
//
// GET  /books/{id}/review-ledger                 列表（宽松读 + stale 读面派生）
// POST /books/{id}/review-ledger/dispositions    处置（修订号冲突 409）
// POST /books/{id}/review-ledger/revoke          撤销（修订号冲突 409）
// POST /books/{id}/review-ledger/filter          复跑过滤投影（审查管线与对跑共用）
//
// TS 同契约（server.ts 同区）；错误文案两腿逐字同。

async fn read_review_ledger_file(
    book_dir: &std::path::Path,
) -> crate::utils::review_ledger::ReviewLedgerFile {
    match tokio::fs::read_to_string(
        book_dir
            .join("story")
            .join("runtime")
            .join(crate::utils::review_ledger::REVIEW_LEDGER_FILE_NAME),
    )
    .await
    {
        Ok(text) => crate::utils::review_ledger::parse_review_ledger_file(&text),
        Err(_) => crate::utils::review_ledger::default_review_ledger_file(),
    }
}

async fn write_review_ledger_file(
    book_dir: &std::path::Path,
    file: &crate::utils::review_ledger::ReviewLedgerFile,
) -> Result<(), String> {
    let path = book_dir
        .join("story")
        .join("runtime")
        .join(crate::utils::review_ledger::REVIEW_LEDGER_FILE_NAME);
    if let Some(parent) = path.parent() {
        tokio::fs::create_dir_all(parent)
            .await
            .map_err(|error| format!("Failed to create runtime directory: {error}"))?;
    }
    let mut serialized = serde_json::to_string_pretty(file)
        .map_err(|error| format!("Failed to serialize review ledger: {error}"))?;
    serialized.push('\n');
    crate::utils::atomic_file_set::write_file_atomic(&path, &serialized)
        .await
        .map_err(|error| format!("Failed to write review ledger: {error}"))
}

/// 章正文指纹；章文件缺失/读不到 → None（读面不臆测）。对齐 TS
/// ledgerChapterContentHash（findChapterFileByNumber 数值等值定位镜像）。
async fn ledger_chapter_content(book_dir: &std::path::Path, chapter: u32) -> Option<String> {
    let chapters_dir = book_dir.join("chapters");
    let file_name =
        crate::state::chapter_filename::resolve_chapter_file(&chapters_dir, chapter).await?;
    tokio::fs::read_to_string(chapters_dir.join(file_name))
        .await
        .ok()
}

async fn ledger_chapter_content_hash(book_dir: &std::path::Path, chapter: u32) -> Option<String> {
    let content = ledger_chapter_content(book_dir, chapter).await?;
    Some(crate::utils::review_ledger::chapter_review_content_hash(
        &content, chapter,
    ))
}

pub async fn get_review_ledger(
    State(runtime): State<BooksRuntime>,
    Path(book_id): Path<String>,
) -> impl IntoResponse {
    let book_dir = runtime.state.book_dir(&book_id);
    let file = read_review_ledger_file(&book_dir).await;
    let mut hash_by_chapter = std::collections::HashMap::new();
    for entry in &file.entries {
        if hash_by_chapter.contains_key(&entry.chapter) {
            continue;
        }
        if let Some(hash) = ledger_chapter_content_hash(&book_dir, entry.chapter).await {
            hash_by_chapter.insert(entry.chapter, hash);
        }
    }
    let views =
        crate::utils::review_ledger::project_ledger_entries(&file.entries, &hash_by_chapter);
    (
        StatusCode::OK,
        Json(json!({
            "ok": true,
            "version": file.version,
            "revision": file.revision,
            "entries": serde_json::to_value(&views).unwrap_or_else(|_| json!([])),
        })),
    )
}

/// 请求体的处置校验面（错误文案两腿逐字同）。
struct LedgerDispositionBody {
    chapter: u32,
    text: String,
    status: crate::utils::review_ledger::ReviewDispositionStatus,
    revision: u64,
    category: Option<String>,
    reason: Option<String>,
    // R121 批二/1841 号：证据引文与三段说明（可选；缺省=保留既有）。
    evidence_quote: Option<String>,
    alternative_explanation: Option<String>,
    reader_impact: Option<String>,
    fix_suggestion: Option<String>,
}

fn parse_ledger_disposition_body(
    body: &Value,
) -> Result<LedgerDispositionBody, (StatusCode, Json<Value>)> {
    let chapter = match body.get("chapter").and_then(Value::as_i64) {
        Some(value) if value >= 1 && value <= u32::MAX as i64 => value as u32,
        _ => {
            return Err((
                StatusCode::BAD_REQUEST,
                Json(json!({ "error": "chapter must be a positive integer" })),
            ));
        }
    };
    let text = match body.get("text").and_then(Value::as_str) {
        Some(value) if !crate::utils::review_ledger::normalize_finding_text(value).is_empty() => {
            value.to_string()
        }
        _ => {
            return Err((
                StatusCode::BAD_REQUEST,
                Json(json!({ "error": "text must be a non-empty string" })),
            ));
        }
    };
    let status = match body.get("status").and_then(Value::as_str) {
        Some(value) => {
            match serde_json::from_str::<crate::utils::review_ledger::ReviewDispositionStatus>(
                &format!("\"{value}\""),
            ) {
                Ok(parsed) => parsed,
                Err(_) => {
                    return Err((
                        StatusCode::BAD_REQUEST,
                        Json(json!({
                            "error": "status must be one of verified|author-intent|planned|ignored"
                        })),
                    ));
                }
            }
        }
        None => {
            return Err((
                StatusCode::BAD_REQUEST,
                Json(json!({
                    "error": "status must be one of verified|author-intent|planned|ignored"
                })),
            ));
        }
    };
    let revision = match body.get("revision").and_then(Value::as_i64) {
        Some(value) if value >= 0 => value as u64,
        _ => {
            return Err((
                StatusCode::BAD_REQUEST,
                Json(json!({ "error": "revision must be a non-negative integer" })),
            ));
        }
    };
    let category = match body.get("category") {
        Some(Value::String(value)) => Some(value.clone()),
        _ => None,
    };
    let reason = match body.get("reason") {
        Some(Value::String(value))
            if !crate::utils::review_ledger::normalize_finding_text(value).is_empty() =>
        {
            Some(value.clone())
        }
        _ => None,
    };
    Ok(LedgerDispositionBody {
        chapter,
        text,
        status,
        revision,
        category,
        reason,
        evidence_quote: body
            .get("evidenceQuote")
            .and_then(Value::as_str)
            .filter(|value| !value.is_empty())
            .map(str::to_string),
        alternative_explanation: body
            .get("alternativeExplanation")
            .and_then(Value::as_str)
            .filter(|value| !crate::utils::review_ledger::normalize_finding_text(value).is_empty())
            .map(str::to_string),
        reader_impact: body
            .get("readerImpact")
            .and_then(Value::as_str)
            .filter(|value| !crate::utils::review_ledger::normalize_finding_text(value).is_empty())
            .map(str::to_string),
        fix_suggestion: body
            .get("fixSuggestion")
            .and_then(Value::as_str)
            .filter(|value| !crate::utils::review_ledger::normalize_finding_text(value).is_empty())
            .map(str::to_string),
    })
}

fn review_ledger_conflict(current: u64) -> (StatusCode, Json<Value>) {
    (
        StatusCode::CONFLICT,
        Json(json!({
            "error": "review-ledger revision conflict",
            "revision": current,
        })),
    )
}

pub async fn post_review_ledger_dispositions(
    State(runtime): State<BooksRuntime>,
    Path(book_id): Path<String>,
    body: Bytes,
) -> impl IntoResponse {
    let parsed: Value = serde_json::from_slice(&body).unwrap_or_else(|_| json!({}));
    let input = match parse_ledger_disposition_body(&parsed) {
        Ok(input) => input,
        Err(response) => return response.into_response(),
    };
    let book_dir = runtime.state.book_dir(&book_id);
    // 带引文处置时一次读取正文：指纹与锚定位共用同一份内容（TS 同构——
    // evidenceQuote 在章正文里定位，定位不到 400 同文案，宁可无锚不臆测）。
    let (content, content_hash) = if input.evidence_quote.is_some() {
        let content = ledger_chapter_content(&book_dir, input.chapter).await;
        match content {
            Some(text) => {
                let hash =
                    crate::utils::review_ledger::chapter_review_content_hash(&text, input.chapter);
                (Some(text), hash)
            }
            None => {
                return (
                    StatusCode::NOT_FOUND,
                    Json(json!({ "error": "chapter not found" })),
                )
                    .into_response();
            }
        }
    } else {
        match ledger_chapter_content_hash(&book_dir, input.chapter).await {
            Some(hash) => (None, hash),
            None => {
                return (
                    StatusCode::NOT_FOUND,
                    Json(json!({ "error": "chapter not found" })),
                )
                    .into_response();
            }
        }
    };
    let evidence = match input.evidence_quote.as_deref() {
        Some(quote) => {
            let resolved = content.as_deref().and_then(|text| {
                crate::utils::review_ledger::resolve_evidence_anchor(text, quote, None)
            });
            if resolved.is_none() {
                return (
                    StatusCode::BAD_REQUEST,
                    Json(json!({ "error": "evidence quote not found in chapter" })),
                )
                    .into_response();
            }
            resolved
        }
        None => None,
    };
    let lock = acquire_annotation_lock(&book_id).await;
    let _guard = lock.lock().await;
    let file = read_review_ledger_file(&book_dir).await;
    if input.revision != file.revision {
        return review_ledger_conflict(file.revision).into_response();
    }
    let now = crate::utils::utc_time::utc_now_iso();
    let (next, entry) = crate::utils::review_ledger::apply_review_disposition(
        &file,
        &crate::utils::review_ledger::ApplyDispositionInput {
            chapter: input.chapter,
            category: input.category.as_deref(),
            text: &input.text,
            status: input.status,
            reason: input.reason.as_deref(),
            content_hash: &content_hash,
            now: &now,
            evidence,
            alternative_explanation: input.alternative_explanation.as_deref(),
            reader_impact: input.reader_impact.as_deref(),
            fix_suggestion: input.fix_suggestion.as_deref(),
        },
    );
    if let Err(error) = write_review_ledger_file(&book_dir, &next).await {
        return internal_error(error).into_response();
    }
    (
        StatusCode::OK,
        Json(json!({
            "ok": true,
            "revision": next.revision,
            "entry": serde_json::to_value(&entry).unwrap_or_else(|_| json!({})),
        })),
    )
        .into_response()
}

pub async fn post_review_ledger_revoke(
    State(runtime): State<BooksRuntime>,
    Path(book_id): Path<String>,
    body: Bytes,
) -> impl IntoResponse {
    let parsed: Value = serde_json::from_slice(&body).unwrap_or_else(|_| json!({}));
    let entry_id = match parsed.get("id").and_then(Value::as_str) {
        Some(value) if !value.is_empty() => value.to_string(),
        _ => {
            return (
                StatusCode::BAD_REQUEST,
                Json(json!({ "error": "id must be a non-empty string" })),
            )
                .into_response();
        }
    };
    let revision = match parsed.get("revision").and_then(Value::as_i64) {
        Some(value) if value >= 0 => value as u64,
        _ => {
            return (
                StatusCode::BAD_REQUEST,
                Json(json!({ "error": "revision must be a non-negative integer" })),
            )
                .into_response();
        }
    };
    let book_dir = runtime.state.book_dir(&book_id);
    let lock = acquire_annotation_lock(&book_id).await;
    let _guard = lock.lock().await;
    let file = read_review_ledger_file(&book_dir).await;
    if revision != file.revision {
        return review_ledger_conflict(file.revision).into_response();
    }
    let (next, removed) = crate::utils::review_ledger::revoke_review_disposition(&file, &entry_id);
    if removed {
        if let Err(error) = write_review_ledger_file(&book_dir, &next).await {
            return internal_error(error).into_response();
        }
    }
    (
        StatusCode::OK,
        Json(json!({ "ok": true, "revision": next.revision, "removed": removed })),
    )
        .into_response()
}

pub async fn post_review_ledger_filter(
    State(runtime): State<BooksRuntime>,
    Path(book_id): Path<String>,
    body: Bytes,
) -> impl IntoResponse {
    let parsed: Value = serde_json::from_slice(&body).unwrap_or_else(|_| json!({}));
    let chapter = match parsed.get("chapter").and_then(Value::as_i64) {
        Some(value) if value >= 1 && value <= u32::MAX as i64 => value as u32,
        _ => {
            return (
                StatusCode::BAD_REQUEST,
                Json(json!({ "error": "chapter must be a positive integer" })),
            )
                .into_response();
        }
    };
    let findings_raw = match parsed.get("findings").and_then(Value::as_array) {
        Some(array) => array.clone(),
        None => {
            return (
                StatusCode::BAD_REQUEST,
                Json(json!({ "error": "findings must be an array" })),
            )
                .into_response();
        }
    };
    let mut findings: Vec<crate::utils::review_ledger::LedgerFinding> = Vec::new();
    for item in &findings_raw {
        let text = match item.get("text").and_then(Value::as_str) {
            Some(value)
                if !crate::utils::review_ledger::normalize_finding_text(value).is_empty() =>
            {
                value.to_string()
            }
            _ => {
                return (
                    StatusCode::BAD_REQUEST,
                    Json(json!({ "error": "finding.text must be a non-empty string" })),
                )
                    .into_response();
            }
        };
        findings.push(crate::utils::review_ledger::LedgerFinding {
            category: item
                .get("category")
                .and_then(Value::as_str)
                .map(str::to_string),
            text,
        });
    }
    let book_dir = runtime.state.book_dir(&book_id);
    let content_hash = match parsed.get("contentHash").and_then(Value::as_str) {
        Some(value) if !value.is_empty() => value.to_string(),
        _ => match ledger_chapter_content_hash(&book_dir, chapter).await {
            Some(hash) => hash,
            None => {
                return (
                    StatusCode::NOT_FOUND,
                    Json(json!({ "error": "chapter not found" })),
                )
                    .into_response();
            }
        },
    };
    let file = read_review_ledger_file(&book_dir).await;
    let result = crate::utils::review_ledger::filter_findings_by_ledger(
        &findings,
        &file.entries,
        chapter,
        &content_hash,
    );
    (
        StatusCode::OK,
        Json(json!({
            "ok": true,
            "reported": serde_json::to_value(&result.reported).unwrap_or_else(|_| json!([])),
            "swallowed": serde_json::to_value(&result.swallowed).unwrap_or_else(|_| json!([])),
            "staleEntryIds": result.stale_entry_ids,
        })),
    )
        .into_response()
}

// ── R103 批二/1802 号：批注统一修改（候选留存 + 逐块采纳）────────
//
// POST  …/annotations/revise                            LLM 修改报告 → 回链校验 → 覆写候选边车（201）
// GET   …/annotations/candidates                        候选读取（含 contentStale 派生）
// POST  …/annotations/candidates/{annotationId}/adopt   块采纳（正文替换 + 批注转 adopted + 块标 adopted）
// POST  …/annotations/candidates/{annotationId}/dismiss 块忽略（仅候选边车）
//
// 候选边车 story/runtime/chapter-NNNN.annotation-candidates.json（与批注
// 边车同族前缀：章合并/重排产物重编号整族跟走；章替换事务 clear 保留名单
// 同族补该后缀——1800 号「保存删光批注」教训不重演）。basedOnHash 记生成
// 时正文指纹；采纳前盘上正文指纹必须与之相等，否则 409
// ANNOTATION_CANDIDATE_BASELINE_CONFLICT（正文已变的候选不被采纳）。

async fn read_candidates_file(
    book_dir: &std::path::Path,
    chapter: u32,
) -> AnnotationCandidatesFile {
    let path = book_dir
        .join("story")
        .join("runtime")
        .join(candidates_file_name(chapter));
    match tokio::fs::read_to_string(&path).await {
        Ok(text) => parse_candidates_file(&text, chapter),
        Err(_) => default_candidates_file(chapter),
    }
}

async fn write_candidates_file(
    book_dir: &std::path::Path,
    file: &AnnotationCandidatesFile,
) -> Result<(), String> {
    let path = book_dir
        .join("story")
        .join("runtime")
        .join(candidates_file_name(file.chapter));
    if let Some(parent) = path.parent() {
        tokio::fs::create_dir_all(parent)
            .await
            .map_err(|error| format!("Failed to create runtime directory: {error}"))?;
    }
    let mut serialized = serde_json::to_string_pretty(file)
        .map_err(|error| format!("Failed to serialize candidates: {error}"))?;
    serialized.push('\n');
    crate::utils::atomic_file_set::write_file_atomic(&path, &serialized)
        .await
        .map_err(|error| format!("Failed to write candidates: {error}"))
}

fn candidate_baseline_conflict(
    file: &AnnotationCandidatesFile,
    disk_content: &str,
) -> Option<serde_json::Value> {
    if !file.based_on_hash.is_empty()
        && file.based_on_hash != crate::utils::editor_draft::editor_baseline_hash(disk_content)
    {
        return Some(json!({
            "error": "Chapter was modified since these suggestions were generated. Re-run annotation revise.",
            "code": "ANNOTATION_CANDIDATE_BASELINE_CONFLICT",
            "basedOnHash": file.based_on_hash,
        }));
    }
    None
}

/// LLM 修改报告 → 回链校验 → 覆写候选边车（201）。全程批注域书锁（回链
/// 校验所对的 pending 集在 LLM 调用期间不许变）；提示词与 TS 腿逐字同文。
pub async fn revise_annotations(
    State(runtime): State<BooksRuntime>,
    Path((book_id, chapter)): Path<(String, String)>,
) -> impl IntoResponse {
    let chapter_number = match chapter_number_or_error(&chapter) {
        Ok(value) => value,
        Err(response) => return response,
    };
    let book_dir = runtime.state.book_dir(&book_id);
    let Some(disk_content) = chapter_disk_content(&book_dir, chapter_number).await else {
        return (
            StatusCode::NOT_FOUND,
            Json(json!({ "error": format!("Chapter {chapter_number} not found.") })),
        );
    };
    let lock = acquire_annotation_lock(&book_id).await;
    let _guard = lock.lock().await;
    let annotations = read_annotations_file(&book_dir, chapter_number).await;
    let pending: Vec<&AnnotationItem> = annotations
        .items
        .iter()
        .filter(|item| item.status == AnnotationStatus::Pending)
        .collect();
    if pending.is_empty() {
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({ "error": "no pending annotations to revise" })),
        );
    }
    if pending.len() > MAX_ANNOTATIONS_PER_REVISE {
        return (
            StatusCode::BAD_REQUEST,
            Json(
                json!({ "error": format!("annotation revise supports at most {MAX_ANNOTATIONS_PER_REVISE} pending annotations per call") }),
            ),
        );
    }
    let existing = read_candidates_file(&book_dir, chapter_number).await;
    let book = match runtime.state.load_book_config(&book_id).await {
        Ok(book) => book,
        Err(error) => return internal_error(error),
    };
    let is_en = book.language.as_deref() == Some("en");
    let annotation_lines = pending
        .iter()
        .map(|item| {
            if is_en {
                format!(
                    "- {}: {}（quote：{}）",
                    item.id, item.content, item.anchor.quote
                )
            } else {
                format!(
                    "- {}: {}（引文：{}）",
                    item.id, item.content, item.anchor.quote
                )
            }
        })
        .collect::<Vec<_>>()
        .join("\n");
    let system = if is_en {
        [
            "You are a fiction editor making targeted revisions to chapter content based on reader annotations.",
            "Output only one JSON object, nothing else: {\"blocks\":[{\"annotationId\":\"annotation id\",\"summary\":\"one-line rationale\",\"find\":\"verbatim source text from the chapter\",\"replace\":\"revised text\",\"findStart\":start,\"findEnd\":end}]}",
            "findEnd is exclusive, in UTF-16 code units, counting the title line from 0.",
            "Rules: annotationId must be one of the given annotation ids, at most one block per annotation; find must match the chapter verbatim and agree with findStart/findEnd exactly; omit annotations you do not change; blocks may be empty.",
        ].join("\n")
    } else {
        [
            "你是小说编辑，针对读者批注对章节正文做定点修改。",
            "只输出一个 JSON 对象，不要输出其他文字：{\"blocks\":[{\"annotationId\":\"批注编号\",\"summary\":\"一句话修改说明\",\"find\":\"要替换的原文字面（逐字来自正文）\",\"replace\":\"改后的文字\",\"findStart\":起始下标,\"findEnd\":结束下标}]}",
            "findEnd 不含端点，UTF-16 码元下标，含标题行从 0 起算。",
            "规则：annotationId 必须使用给出的批注编号，每条批注至多一块；find 必须逐字来自正文且与 findStart/findEnd 完全一致；不需要修改的批注不要输出块；blocks 可以为空数组。",
        ].join("\n")
    };
    let user = if is_en {
        [
            format!("Book: {}", book.title),
            format!("Chapter: {chapter_number}"),
            "Pending annotations:".to_string(),
            annotation_lines,
            "Chapter content:".to_string(),
            disk_content.clone(),
        ]
        .join("\n")
    } else {
        [
            format!("书名：{}", book.title),
            format!("章节：第{chapter_number}章"),
            "未决批注：".to_string(),
            annotation_lines,
            "正文：".to_string(),
            disk_content.clone(),
        ]
        .join("\n")
    };
    // 1670 号：effective_router 热解析（启动路由器在桌壳直启下恒为未配置
    // 占位），与其余模型面一致。
    match runtime
        .effective_router()
        .await
        .chat(
            "annotation_revise",
            vec![
                LLMMessage {
                    role: LLMRole::System,
                    content: system,
                    tool_calls: None,
                    tool_call_id: None,
                },
                LLMMessage {
                    role: LLMRole::User,
                    content: user,
                    tool_calls: None,
                    tool_call_id: None,
                },
            ],
            0.2,
            Some(4096),
        )
        .await
    {
        Ok(outcome) => {
            let pending_ids: Vec<String> = pending.iter().map(|item| item.id.clone()).collect();
            // 回链校验：任一块引用未知/非未决编号或 find 未逐字命中 → 整份
            // 失败不落盘（错误消息双端同文）。
            match parse_modification_report(&outcome.content, &disk_content, &pending_ids) {
                Ok(blocks) => {
                    let candidates_file = AnnotationCandidatesFile {
                        version: 1,
                        revision: existing.revision + 1,
                        chapter: chapter_number,
                        based_on_hash: crate::utils::editor_draft::editor_baseline_hash(
                            &disk_content,
                        ),
                        created_at: utc_now_iso(),
                        blocks: blocks
                            .into_iter()
                            .map(|block| AnnotationCandidateBlock {
                                annotation_id: block.annotation_id,
                                summary: block.summary,
                                find: block.find,
                                replace: block.replace,
                                find_start: block.find_start,
                                find_end: block.find_end,
                                status: AnnotationCandidateStatus::Pending,
                            })
                            .collect(),
                    };
                    if let Err(error) = write_candidates_file(&book_dir, &candidates_file).await {
                        return internal_error(error);
                    }
                    let mut body =
                        serde_json::to_value(&candidates_file).unwrap_or_else(|_| json!({}));
                    body["contentStale"] = json!(false);
                    (StatusCode::CREATED, Json(body))
                }
                Err(error) => (
                    StatusCode::INTERNAL_SERVER_ERROR,
                    Json(json!({ "error": error })),
                ),
            }
        }
        Err(error) => internal_error(error),
    }
}

/// 候选读取（含 contentStale 派生：basedOnHash ≠ 盘上正文指纹）。
pub async fn get_annotation_candidates(
    State(runtime): State<BooksRuntime>,
    Path((book_id, chapter)): Path<(String, String)>,
) -> impl IntoResponse {
    let chapter_number = match chapter_number_or_error(&chapter) {
        Ok(value) => value,
        Err(response) => return response,
    };
    let book_dir = runtime.state.book_dir(&book_id);
    let Some(disk_content) = chapter_disk_content(&book_dir, chapter_number).await else {
        return (
            StatusCode::NOT_FOUND,
            Json(json!({ "error": format!("Chapter {chapter_number} not found.") })),
        );
    };
    let file = read_candidates_file(&book_dir, chapter_number).await;
    let content_stale = !file.based_on_hash.is_empty()
        && file.based_on_hash != crate::utils::editor_draft::editor_baseline_hash(&disk_content);
    let mut body = serde_json::to_value(&file).unwrap_or_else(|_| json!({}));
    body["contentStale"] = json!(content_stale);
    (StatusCode::OK, Json(body))
}

/// 块采纳：基线 409 守卫 → find 区间逐字双保险 → 章替换事务（版本账本
/// versionSource=revision）→ 批注转 adopted → 候选重定基线（其余 pending
/// 块按长度差平移区间；重叠块自动忽略）。
pub async fn adopt_annotation_candidate(
    State(runtime): State<BooksRuntime>,
    Path((book_id, chapter, annotation_id)): Path<(String, String, String)>,
) -> impl IntoResponse {
    let chapter_number = match chapter_number_or_error(&chapter) {
        Ok(value) => value,
        Err(response) => return response,
    };
    let book_dir = runtime.state.book_dir(&book_id);
    let lock = acquire_annotation_lock(&book_id).await;
    let _guard = lock.lock().await;
    let Some(disk_content) = chapter_disk_content(&book_dir, chapter_number).await else {
        return (
            StatusCode::NOT_FOUND,
            Json(json!({ "error": format!("Chapter {chapter_number} not found.") })),
        );
    };
    let candidates = read_candidates_file(&book_dir, chapter_number).await;
    if candidates.revision == 0 {
        return (
            StatusCode::NOT_FOUND,
            Json(json!({ "error": "annotation candidates not found" })),
        );
    }
    let Some(block) = candidates
        .blocks
        .iter()
        .find(|entry| {
            entry.annotation_id == annotation_id
                && entry.status == AnnotationCandidateStatus::Pending
        })
        .cloned()
    else {
        return (
            StatusCode::NOT_FOUND,
            Json(
                json!({ "error": format!("Candidate block for annotation {annotation_id} not found") }),
            ),
        );
    };
    // 基线守卫：盘上正文指纹 ≠ 生成时指纹 → 409（正文已变的候选不被采纳）。
    if let Some(conflict) = candidate_baseline_conflict(&candidates, &disk_content) {
        return (StatusCode::CONFLICT, Json(conflict));
    }
    // 双保险：find 区间逐字核实（基线相等下不可达，防写入面漂移）。
    let units: Vec<u16> = disk_content.encode_utf16().collect();
    let verbatim = block.find_end <= units.len() as u32
        && block.find_start < block.find_end
        && String::from_utf16_lossy(&units[block.find_start as usize..block.find_end as usize])
            == block.find;
    if !verbatim {
        return (
            StatusCode::CONFLICT,
            Json(json!({
                "error": "Chapter was modified since these suggestions were generated. Re-run annotation revise.",
                "code": "ANNOTATION_CANDIDATE_BASELINE_CONFLICT",
                "basedOnHash": candidates.based_on_hash,
            })),
        );
    }
    let annotations = read_annotations_file(&book_dir, chapter_number).await;
    let Some(annotation_index) = annotations
        .items
        .iter()
        .position(|item| item.id == annotation_id)
    else {
        return (
            StatusCode::NOT_FOUND,
            Json(json!({ "error": format!("Annotation {annotation_id} not found") })),
        );
    };
    let new_content = apply_candidate_block(
        &disk_content,
        block.find_start,
        block.find_end,
        &block.replace,
    );
    if let Err(error) = crate::interaction::edit_controller::execute_chapter_replace(
        &runtime.state,
        &book_id,
        chapter_number,
        &new_content,
        crate::state::chapter_workspace::ChapterVersionSource::Revision,
        utc_now_millis(),
        &utc_now_iso(),
    )
    .await
    {
        return internal_error(error);
    }
    // 重定基线：哈希对盘上真值取（事务补尾换行——否则下轮 GET contentStale
    // 与文件级 409 守卫恒误报）。
    let Some(persisted_content) = chapter_disk_content(&book_dir, chapter_number).await else {
        return internal_error(format!("Chapter {chapter_number} not found."));
    };
    let now = utc_now_iso();
    let mut next_annotations = annotations.clone();
    let item = &mut next_annotations.items[annotation_index];
    item.status = AnnotationStatus::Resolved;
    item.resolved_at = Some(now.clone());
    item.resolution = Some(AnnotationResolution {
        mode: "adopted".to_string(),
    });
    next_annotations.revision += 1;
    if let Err(error) = write_annotations_file(&book_dir, &next_annotations).await {
        return internal_error(error);
    }
    // 候选重定基线：三块可独立采纳——采纳一块后正文已变，其余 pending 块按
    // 本块替换的长度差平移区间、basedOnHash 更新为盘上新正文指纹；与本块
    // 区间重叠的 pending 块随采纳自动忽略（该区域已被改写，保留只会产出
    // 误导性 409）。
    let delta_units =
        block.replace.encode_utf16().count() as i64 - (block.find_end - block.find_start) as i64;
    let mut next_candidates = candidates.clone();
    next_candidates.revision += 1;
    next_candidates.based_on_hash =
        crate::utils::editor_draft::editor_baseline_hash(&persisted_content);
    for entry in next_candidates.blocks.iter_mut() {
        if entry.annotation_id == annotation_id {
            entry.status = AnnotationCandidateStatus::Adopted;
            continue;
        }
        if entry.status != AnnotationCandidateStatus::Pending {
            continue;
        }
        if entry.find_start >= block.find_end {
            entry.find_start = (entry.find_start as i64 + delta_units) as u32;
            entry.find_end = (entry.find_end as i64 + delta_units) as u32;
        } else if entry.find_end <= block.find_start {
            // 采纳块之前：区间不变。
        } else {
            entry.status = AnnotationCandidateStatus::Dismissed;
        }
    }
    if let Err(error) = write_candidates_file(&book_dir, &next_candidates).await {
        return internal_error(error);
    }
    (
        StatusCode::OK,
        Json(json!({
            "ok": true,
            "annotationId": annotation_id,
            "revision": next_annotations.revision,
            "candidatesRevision": next_candidates.revision,
            "content": new_content,
        })),
    )
}

/// 块忽略（仅候选边车；批注保持 pending）。
pub async fn dismiss_annotation_candidate(
    State(runtime): State<BooksRuntime>,
    Path((book_id, chapter, annotation_id)): Path<(String, String, String)>,
) -> impl IntoResponse {
    let chapter_number = match chapter_number_or_error(&chapter) {
        Ok(value) => value,
        Err(response) => return response,
    };
    let book_dir = runtime.state.book_dir(&book_id);
    let lock = acquire_annotation_lock(&book_id).await;
    let _guard = lock.lock().await;
    // 章存在一致性检查（与 adopt 同水位；不触正文内容）。
    if chapter_disk_content(&book_dir, chapter_number)
        .await
        .is_none()
    {
        return (
            StatusCode::NOT_FOUND,
            Json(json!({ "error": format!("Chapter {chapter_number} not found.") })),
        );
    }
    let candidates = read_candidates_file(&book_dir, chapter_number).await;
    if candidates.revision == 0 {
        return (
            StatusCode::NOT_FOUND,
            Json(json!({ "error": "annotation candidates not found" })),
        );
    }
    let block_pending = candidates.blocks.iter().any(|entry| {
        entry.annotation_id == annotation_id && entry.status == AnnotationCandidateStatus::Pending
    });
    if !block_pending {
        return (
            StatusCode::NOT_FOUND,
            Json(
                json!({ "error": format!("Candidate block for annotation {annotation_id} not found") }),
            ),
        );
    }
    let mut next_candidates = candidates.clone();
    next_candidates.revision += 1;
    for entry in next_candidates.blocks.iter_mut() {
        if entry.annotation_id == annotation_id {
            entry.status = AnnotationCandidateStatus::Dismissed;
            break;
        }
    }
    if let Err(error) = write_candidates_file(&book_dir, &next_candidates).await {
        return internal_error(error);
    }
    (
        StatusCode::OK,
        Json(json!({
            "ok": true,
            "annotationId": annotation_id,
            "candidatesRevision": next_candidates.revision,
        })),
    )
}

// ── POST /api/v1/books/:id/chapters/:num/split（R48a/1641 号）──────
// ── POST /api/v1/books/:id/chapters/:num/merge ────────────────────
// ── POST /api/v1/books/:id/chapters/reorder ───────────────────────
//
// 章节结构操作三事务（interaction/chapter_structure.rs）：staging 两相
// 原子性 + 章集合 revision 乐观并发（expectedRevision 不符 409
// CHAPTER_SET_CONFLICT，缺省跳过）+ 事务完成后单事件广播
// chapter:restructured（防重编号窗口期事件风暴——1638 号风险对策）。
// TS 镜像 = server.ts 三同形端点（core/state/chapter-structure.ts 事务）。

#[derive(Debug, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ChapterSplitBody {
    /// UTF-16 code unit 偏移（对齐前端光标语义）。
    #[serde(default)]
    pub offset: Option<serde_json::Number>,
    #[serde(default)]
    pub expected_revision: Option<String>,
}

#[derive(Debug, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ChapterMergeBody {
    #[serde(default)]
    pub merge_with: Option<serde_json::Number>,
    /// 拼接分隔（缺省 "\n\n"；显式空串合法）。
    #[serde(default)]
    pub separator: Option<String>,
    #[serde(default)]
    pub expected_revision: Option<String>,
}

#[derive(Debug, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ChapterReorderBody {
    #[serde(default)]
    pub order: Option<Vec<serde_json::Number>>,
    #[serde(default)]
    pub expected_revision: Option<String>,
}

fn structure_error_response(
    error: crate::interaction::chapter_structure::StructureError,
) -> axum::response::Response {
    let status = StatusCode::from_u16(error.status).unwrap_or(StatusCode::BAD_REQUEST);
    let mut body = json!({ "error": error.message });
    if let Some(code) = error.code {
        body["code"] = json!(code);
    }
    (status, Json(body)).into_response()
}

fn as_u32_field(value: Option<&serde_json::Number>) -> Option<u32> {
    value.and_then(|number| number.as_u64()).map(|n| n as u32)
}

pub async fn split_chapter_route(
    State(runtime): State<BooksRuntime>,
    Path((book_id, chapter)): Path<(String, String)>,
    Json(body): Json<ChapterSplitBody>,
) -> impl IntoResponse {
    let Some(chapter_number) = ts_parse_int(&chapter).and_then(|v| u32::try_from(v).ok()) else {
        return (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(json!({ "error": format!("Chapter {chapter} not found.") })),
        )
            .into_response();
    };
    let Some(offset) = as_u32_field(body.offset.as_ref()).map(|v| v as usize) else {
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({ "error": "Split offset is required." })),
        )
            .into_response();
    };
    match crate::interaction::chapter_structure::split_chapter(
        &runtime.state,
        &book_id,
        chapter_number,
        offset,
        body.expected_revision.as_deref(),
        utc_now_millis(),
        &utc_now_iso(),
    )
    .await
    {
        Ok(outcome) => {
            runtime.hub.broadcast(
                "chapter:restructured",
                &json!({ "bookId": book_id, "op": outcome.op }),
            );
            let mut body = serde_json::to_value(&outcome).unwrap_or_else(|_| json!({}));
            body["ok"] = json!(true);
            (StatusCode::OK, Json(body)).into_response()
        }
        Err(error) => structure_error_response(error),
    }
}

pub async fn merge_chapter_route(
    State(runtime): State<BooksRuntime>,
    Path((book_id, chapter)): Path<(String, String)>,
    Json(body): Json<ChapterMergeBody>,
) -> impl IntoResponse {
    let Some(chapter_number) = ts_parse_int(&chapter).and_then(|v| u32::try_from(v).ok()) else {
        return (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(json!({ "error": format!("Chapter {chapter} not found.") })),
        )
            .into_response();
    };
    let Some(merge_with) = as_u32_field(body.merge_with.as_ref()) else {
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({ "error": "Merge target chapter is required." })),
        )
            .into_response();
    };
    match crate::interaction::chapter_structure::merge_chapter(
        &runtime.state,
        &book_id,
        chapter_number,
        merge_with,
        body.separator.as_deref(),
        body.expected_revision.as_deref(),
        utc_now_millis(),
        &utc_now_iso(),
    )
    .await
    {
        Ok(outcome) => {
            runtime.hub.broadcast(
                "chapter:restructured",
                &json!({ "bookId": book_id, "op": outcome.op }),
            );
            let mut body = serde_json::to_value(&outcome).unwrap_or_else(|_| json!({}));
            body["ok"] = json!(true);
            (StatusCode::OK, Json(body)).into_response()
        }
        Err(error) => structure_error_response(error),
    }
}

pub async fn reorder_chapters_route(
    State(runtime): State<BooksRuntime>,
    Path(book_id): Path<String>,
    Json(body): Json<ChapterReorderBody>,
) -> impl IntoResponse {
    let Some(order) = body.order.as_ref().map(|list| {
        list.iter()
            .filter_map(|number| number.as_u64())
            .map(|n| n as u32)
            .collect::<Vec<u32>>()
    }) else {
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({ "error": "Reorder order is required." })),
        )
            .into_response();
    };
    if order.contains(&0) {
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({ "error": "Reorder order is required." })),
        )
            .into_response();
    }
    match crate::interaction::chapter_structure::reorder_chapters(
        &runtime.state,
        &book_id,
        &order,
        body.expected_revision.as_deref(),
        &utc_now_iso(),
    )
    .await
    {
        Ok(outcome) => {
            runtime.hub.broadcast(
                "chapter:restructured",
                &json!({ "bookId": book_id, "op": outcome.op }),
            );
            let mut body = serde_json::to_value(&outcome).unwrap_or_else(|_| json!({}));
            body["ok"] = json!(true);
            (StatusCode::OK, Json(body)).into_response()
        }
        Err(error) => structure_error_response(error),
    }
}

/// R61 批三/1689 号：可撤销状态查询（UI「可撤销上一笔」数据源）。
pub async fn get_chapter_structure_undo(
    State(runtime): State<BooksRuntime>,
    Path(book_id): Path<String>,
) -> impl IntoResponse {
    match crate::interaction::chapter_structure::structure_undo_status(&runtime.state, &book_id)
        .await
    {
        Ok(status) => {
            let body = serde_json::to_value(&status).unwrap_or_else(|_| json!({}));
            (StatusCode::OK, Json(body)).into_response()
        }
        Err(error) => structure_error_response(error),
    }
}

/// R61 批二/1688 号：撤销上一笔结构事务（undoEligible 守卫 + 回位来源链
/// 现盘→.trash→.versions structure 存档；撤销本身是一笔新结构事务记日志）。
pub async fn undo_chapter_structure_route(
    State(runtime): State<BooksRuntime>,
    Path(book_id): Path<String>,
    body: Bytes,
) -> impl IntoResponse {
    let expected_revision = serde_json::from_slice::<Value>(&body)
        .ok()
        .and_then(|value| {
            value
                .get("expectedRevision")
                .and_then(Value::as_str)
                .map(String::from)
        });
    match crate::interaction::chapter_structure::undo_last_structure_operation(
        &runtime.state,
        &book_id,
        expected_revision.as_deref(),
        utc_now_millis(),
        &utc_now_iso(),
    )
    .await
    {
        Ok(outcome) => {
            runtime.hub.broadcast(
                "chapter:restructured",
                &json!({ "bookId": book_id, "op": outcome.op }),
            );
            let mut body = serde_json::to_value(&outcome).unwrap_or_else(|_| json!({}));
            body["ok"] = json!(true);
            (StatusCode::OK, Json(body)).into_response()
        }
        Err(error) => structure_error_response(error),
    }
}

// ── R49/1644 号：卷/幕元数据面（book.json.writing.volumes）──────────
// GET/PUT volumes（全量事务：新建/改名/重排/删卷合一，删卷时其章归默认卷）
// + PUT chapters/:num/volume（章归属行级更新）。卷是组织面非上下文层
// ——不进装配注入（1638 号规格红线）。

fn load_writing_mut(
    config: &mut crate::models::book::BookConfig,
) -> &mut crate::models::book::BookWritingConfig {
    config.writing.get_or_insert_with(Default::default)
}

pub async fn get_volumes(
    State(runtime): State<BooksRuntime>,
    Path(book_id): Path<String>,
) -> impl IntoResponse {
    if !crate::interaction::session::is_safe_book_id(&book_id) {
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({ "error": "Invalid book id" })),
        )
            .into_response();
    }
    let config = runtime
        .state
        .load_book_config(&book_id)
        .await
        .unwrap_or_else(|_| {
            serde_json::from_str::<crate::models::book::BookConfig>(
                &json!({
                    "id": book_id, "title": "", "platform": "other", "genre": "",
                    "status": "active", "createdAt": "", "updatedAt": "",
                })
                .to_string(),
            )
            .expect("最小 BookConfig 形态")
        });
    let volumes = config
        .writing
        .as_ref()
        .and_then(|writing| writing.volumes.as_ref())
        .cloned()
        .unwrap_or_default();
    (
        StatusCode::OK,
        Json(json!({ "volumes": crate::state::volumes::sort_volumes(&volumes) })),
    )
        .into_response()
}

#[derive(Debug, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PutVolumesBody {
    #[serde(default)]
    pub volumes: Option<Vec<crate::models::book::BookVolume>>,
}

pub async fn put_volumes(
    State(runtime): State<BooksRuntime>,
    Path(book_id): Path<String>,
    Json(body): Json<PutVolumesBody>,
) -> impl IntoResponse {
    if !crate::interaction::session::is_safe_book_id(&book_id) {
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({ "error": "Invalid book id" })),
        )
            .into_response();
    }
    let Some(volumes) = body.volumes else {
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({ "error": "Volumes list is required." })),
        )
            .into_response();
    };
    if !crate::state::volumes::volume_ids_unique(&volumes) {
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({ "error": "Volume ids must be unique." })),
        )
            .into_response();
    }

    let mut config = runtime
        .state
        .load_book_config(&book_id)
        .await
        .unwrap_or_else(|_| {
            serde_json::from_str::<crate::models::book::BookConfig>(
                &json!({
                    "id": book_id, "title": "", "platform": "other", "genre": "",
                    "status": "active", "createdAt": "", "updatedAt": "",
                })
                .to_string(),
            )
            .expect("最小 BookConfig 形态")
        });
    let removed_ids: Vec<String> = {
        let old = load_writing_mut(&mut config)
            .volumes
            .get_or_insert_with(Vec::new);
        let new_ids: std::collections::BTreeSet<&str> =
            volumes.iter().map(|volume| volume.id.as_str()).collect();
        old.iter()
            .filter(|volume| !new_ids.contains(volume.id.as_str()))
            .map(|volume| volume.id.clone())
            .collect()
    };
    // 删卷迁移：被删卷归属章 volume_id 清空（归「正文」默认卷）。
    let mut index = runtime
        .state
        .load_chapter_index(&book_id)
        .await
        .unwrap_or_default();
    for removed in &removed_ids {
        index = crate::state::volumes::migrate_chapters_on_volume_delete(&index, removed);
    }
    // 顺序：先章迁移（index）后卷列表（book.json）——任一失败幂等重跑收敛。
    if let Err(e) = runtime.state.save_chapter_index(&book_id, &index).await {
        return (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(json!({ "error": e.to_string() })),
        )
            .into_response();
    }
    load_writing_mut(&mut config).volumes = Some(volumes.clone());
    if let Err(e) = runtime.state.save_book_config(&book_id, &config).await {
        return (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(json!({ "error": e.to_string() })),
        )
            .into_response();
    }
    (
        StatusCode::OK,
        Json(json!({ "ok": true, "volumes": crate::state::volumes::sort_volumes(&volumes) })),
    )
        .into_response()
}

#[derive(Debug, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PutChapterVolumeBody {
    #[serde(default)]
    pub volume_id: Option<Option<String>>,
}

pub async fn put_chapter_volume(
    State(runtime): State<BooksRuntime>,
    Path((book_id, chapter)): Path<(String, String)>,
    Json(body): Json<PutChapterVolumeBody>,
) -> impl IntoResponse {
    if !crate::interaction::session::is_safe_book_id(&book_id) {
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({ "error": "Invalid book id" })),
        )
            .into_response();
    }
    let Some(chapter_number) = ts_parse_int(&chapter).and_then(|v| u32::try_from(v).ok()) else {
        return (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(json!({ "error": format!("Chapter {chapter} not found.") })),
        )
            .into_response();
    };
    let Some(volume_id) = body.volume_id.flatten() else {
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({ "error": "Volume id is required." })),
        )
            .into_response();
    };
    let config = runtime
        .state
        .load_book_config(&book_id)
        .await
        .unwrap_or_else(|_| {
            serde_json::from_str::<crate::models::book::BookConfig>(
                &json!({
                    "id": book_id, "title": "", "platform": "other", "genre": "",
                    "status": "active", "createdAt": "", "updatedAt": "",
                })
                .to_string(),
            )
            .expect("最小 BookConfig 形态")
        });
    let known = config
        .writing
        .as_ref()
        .and_then(|writing| writing.volumes.as_ref())
        .map(|volumes| volumes.iter().any(|volume| volume.id == volume_id))
        .unwrap_or(false);
    if !known {
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({ "error": format!("Volume {volume_id} not found") })),
        )
            .into_response();
    }
    let mut index = runtime
        .state
        .load_chapter_index(&book_id)
        .await
        .unwrap_or_default();
    let Some(meta) = index.iter_mut().find(|meta| meta.number == chapter_number) else {
        return (
            StatusCode::NOT_FOUND,
            Json(json!({ "error": format!("Chapter {chapter_number} not found") })),
        )
            .into_response();
    };
    meta.volume_id = Some(volume_id.clone());
    if let Err(e) = runtime.state.save_chapter_index(&book_id, &index).await {
        return (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(json!({ "error": e.to_string() })),
        )
            .into_response();
    }
    (
        StatusCode::OK,
        Json(json!({ "ok": true, "chapterNumber": chapter_number, "volumeId": volume_id })),
    )
        .into_response()
}

// ── POST /api/v1/books/:id/export-save（50 号） ───────────────────

/// 落盘变体导出：写 `books/{id}.{fmt}`（TS 经交互运行时 export_book intent，
/// 可观察行为 = writeExportArtifact + details 三字段映射；47 号已移植
/// `build_export_artifact` 本体）。无效 JSON → 默认 txt/全量（TS `.catch`）。
pub async fn export_save(
    State(runtime): State<BooksRuntime>,
    Path(book_id): Path<String>,
    body: Bytes,
) -> impl IntoResponse {
    let parsed: Value = serde_json::from_slice(&body)
        .unwrap_or_else(|_| json!({ "format": "txt", "approvedOnly": false }));
    // TS `format ?? "txt"`：缺失/null → txt；非字符串垃圾输入按 txt（偏差备案）。
    let fmt = parsed
        .get("format")
        .and_then(Value::as_str)
        .unwrap_or("txt")
        .to_string();
    let approved_only = parsed
        .get("approvedOnly")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let include_ai_disclosure = parsed
        .get("includeAiDisclosure")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    // R50/1647 号：chapters 勾选子集（TS body `chapters` 数组镜像——正整数
    // 过滤；空数组=空子集，与 GET `chapters=垃圾段` 过滤后空集同语义）。
    // 此前 body 收了 chapters 却静默全量导出（契约谎言，双端同款）。
    let chapter_filter: Option<Vec<u32>> =
        parsed
            .get("chapters")
            .and_then(Value::as_array)
            .map(|items| {
                items
                    .iter()
                    .filter_map(|value| u32::try_from(value.as_i64()?).ok())
                    .collect::<Vec<u32>>()
            });
    let export_format = ExportFormat::parse(Some(&fmt));
    // 落盘扩展名=格式正典扩展名（md-zip→zip；对齐 GET 面 file_name 与
    // TS server export-save，此前 fmt 原样拼出 `.md-zip`）。
    let output_path = runtime
        .state
        .book_dir(&book_id)
        .join(format!("{book_id}.{}", export_format.extension()));
    match build_export_artifact_with_disclosure(
        &runtime.state,
        &book_id,
        export_format,
        approved_only,
        Some(&output_path),
        chapter_filter.as_deref(),
        include_ai_disclosure,
    )
    .await
    {
        Ok(artifact) => {
            // build_export_artifact 只构建内存负载（GET /export 直接回流）；
            // export-save 的落盘语义在此完成（对齐 TS writeExportArtifact）。
            if let Err(error) = crate::utils::atomic_file_set::write_file_atomic_bytes(
                std::path::Path::new(&artifact.output_path),
                &artifact.payload,
            )
            .await
            {
                return internal_error(error);
            }
            let mut body_json = json!({
                "ok": true,
                "path": artifact.output_path,
                "format": fmt,
                "chapters": artifact.chapters_exported,
            });
            if let Some(ref companion_json) = artifact.companion_disclosure_json {
                let companion_path = format!("{}.ai-disclosure.json", artifact.output_path);
                if let Err(error) = crate::utils::atomic_file_set::write_file_atomic_bytes(
                    std::path::Path::new(&companion_path),
                    companion_json.as_bytes(),
                )
                .await
                {
                    return internal_error(error);
                }
                body_json["companionDisclosurePath"] = json!(companion_path);
            }
            (StatusCode::OK, Json(body_json))
        }
        // 1681 号：源一致性校验拒绝 → 409（响应体三键与 TS 8907 行同形）。
        Err(crate::interaction::export_artifact::ExportError::SourceMismatch(m)) => (
            StatusCode::CONFLICT,
            Json(json!({
                "error": m.message(),
                "code": "CHAPTER_EXPORT_SOURCE_MISMATCH",
                "details": m.details_value(),
            })),
        ),
        // TS save 面：其余错误 message 裸串（1647 号对齐的形态；NoChapters 的
        // Display 即 "No chapters to export."）。
        Err(error) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(json!({ "error": error.to_string() })),
        ),
    }
}

// ── POST /api/v1/books/:id/chapters/:num/workspace/inspiration（50 号） ──

/// LLM 灵感卡：非变更性——只产出一张可选的重写方向卡片（temperature 0.9 /
/// maxTokens 600，走默认端点）。系统与用户提示词逐字对齐 server.ts L3206。
pub async fn post_workspace_inspiration(
    State(runtime): State<BooksRuntime>,
    Path((book_id, chapter)): Path<(String, String)>,
    body: Bytes,
) -> impl IntoResponse {
    let parsed: Value = serde_json::from_slice(&body).unwrap_or_else(|_| json!({}));
    let invalid = || {
        (
            StatusCode::BAD_REQUEST,
            Json(
                json!({ "error": "A valid chapter number and optional brief string are required" }),
            ),
        )
    };
    let Some(number) = ts_parse_int(&chapter).filter(|n| *n >= 1) else {
        return invalid();
    };
    // TS：brief 存在（含 null）且非 string → 400；缺失 → 可选。
    if let Some(brief) = parsed.get("brief") {
        if !brief.is_string() {
            return invalid();
        }
    }
    let number = number as u32;

    let book_dir = runtime.state.book_dir(&book_id);
    let chapters_dir = book_dir.join("chapters");
    // 687 号：数值等值定位（TS findChapterFileByNumber 镜像）。
    let Some(file_name) =
        crate::state::chapter_filename::resolve_chapter_file(&chapters_dir, number).await
    else {
        return (
            StatusCode::NOT_FOUND,
            Json(json!({ "error": "Chapter not found" })),
        );
    };
    let Ok(chapter_content) = tokio::fs::read_to_string(chapters_dir.join(&file_name)).await else {
        return internal_error("chapter read failed");
    };
    let book = match runtime.state.load_book_config(&book_id).await {
        Ok(book) => book,
        Err(error) => return internal_error(error),
    };
    let store = FsStateStore;
    let book_dir_str = book_dir.to_string_lossy().into_owned();
    let persisted_brief = read_chapter_user_brief(&store, &book_dir_str, number)
        .await
        .unwrap_or_default();
    let plan = read_chapter_plan_document(&store, &book_dir_str, number)
        .await
        .ok()
        .flatten()
        .unwrap_or_default();

    let is_en = book.language.as_deref() == Some("en");
    let system = if is_en {
        [
            "You are a fiction editor generating one optional inspiration card for a chapter rewrite.",
            "Offer a concrete alternative beat, evidence/action detail, and ending turn that fit the supplied canon.",
            "Do not rewrite the chapter, modify canon, or claim any file was changed.",
            "Return only a short, readable Markdown card.",
        ]
        .join("\n")
    } else {
        [
            "你是小说编辑，只为本章重写生成一张可选的灵感卡。",
            "给出一个符合现有设定的具体替代场面、证据或行动细节，以及章尾转折。",
            "不要代写整章，不要改写既成事实，也不要声称已经修改文件。",
            "只返回简短、可读的 Markdown 灵感卡。",
        ]
        .join("\n")
    };
    let requested_brief = parsed
        .get("brief")
        .and_then(Value::as_str)
        .map(str::trim)
        .unwrap_or("");
    let brief = if requested_brief.is_empty() {
        persisted_brief.as_str()
    } else {
        requested_brief
    };
    let mut user_parts: Vec<String> = Vec::with_capacity(5);
    user_parts.push(if is_en {
        format!("Book: {}", book.title)
    } else {
        format!("书名：{}", book.title)
    });
    user_parts.push(if is_en {
        format!("Chapter: {number}")
    } else {
        format!("章节：第{number}章")
    });
    if !brief.is_empty() {
        user_parts.push(if is_en {
            format!("Current user brief:\n{brief}")
        } else {
            format!("当前用户提示：\n{brief}")
        });
    }
    if !plan.is_empty() {
        user_parts.push(if is_en {
            format!("Generated chapter plan:\n{plan}")
        } else {
            format!("系统章节计划：\n{plan}")
        });
    }
    user_parts.push(if is_en {
        format!("Current chapter:\n{chapter_content}")
    } else {
        format!("当前章节：\n{chapter_content}")
    });

    // 1670 号：此前直调 `runtime.router`（启动路由器）——桌壳直启不注入
    // INKOS_LLM_*，启动路由器恒为未配置占位，项目配好了模型也连不上 discard
    // 端点。与其余模型面一致走 effective_router 热解析。
    match runtime
        .effective_router()
        .await
        .chat(
            "inspiration",
            vec![
                LLMMessage {
                    role: LLMRole::System,
                    content: system,
                    tool_calls: None,
                    tool_call_id: None,
                },
                LLMMessage {
                    role: LLMRole::User,
                    content: user_parts.join("\n\n"),
                    tool_calls: None,
                    tool_call_id: None,
                },
            ],
            0.9,
            Some(600),
        )
        .await
    {
        Ok(outcome) => {
            let card = outcome.content.trim().to_string();
            if card.is_empty() {
                return internal_error("The model returned an empty inspiration card");
            }
            (
                StatusCode::OK,
                Json(json!({ "chapterNumber": number, "card": card })),
            )
        }
        Err(error) => internal_error(error),
    }
}

// ── PUT /api/v1/books/:id/truth/:file（53 号写面） ───────────────

/// 真相文件写：白名单 → legacy shim 只读（新布局）→ runtime 诊断只读 →
/// mkdir 父目录 + 写入。对齐 server.ts L5915（无效 JSON/缺 content 走
/// onError → 500 `{"error":{"code":"INTERNAL_ERROR",...}}` 逐字）。
pub async fn write_truth_file(
    State(runtime): State<BooksRuntime>,
    Path((book_id, file)): Path<(String, String)>,
    body: Bytes,
) -> impl IntoResponse {
    let internal_error_shape = || {
        (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(
                json!({ "error": { "code": "INTERNAL_ERROR", "message": "Unexpected server error." } }),
            ),
        )
    };
    let book_dir = runtime.state.book_dir(&book_id);
    let Some(resolved) = resolve_truth_file_path(&book_dir, &file) else {
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({ "error": "Invalid truth file" })),
        );
    };
    // 新布局书的兼容指针 shim 只读（Phase 5 后权威在 outline/）。
    if LEGACY_SHIM_FILES.contains(&file.as_str()) && is_new_layout_book(&book_dir).await {
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({ "error": "Legacy compat shim; edit outline/story_frame.md instead" })),
        );
    }
    if runtime_diagnostic_re().is_match(&file) {
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({ "error": "Runtime diagnostic files are read-only" })),
        );
    }
    let Ok(parsed) = serde_json::from_slice::<Value>(&body) else {
        return internal_error_shape();
    };
    let Some(content) = parsed.get("content").and_then(Value::as_str) else {
        return internal_error_shape();
    };
    if let Some(parent) = resolved.parent() {
        if tokio::fs::create_dir_all(parent).await.is_err() {
            return internal_error_shape();
        }
    }
    match crate::utils::atomic_file_set::write_file_atomic(&resolved, content).await {
        Ok(()) => (StatusCode::OK, Json(json!({ "ok": true }))),
        Err(_) => internal_error_shape(),
    }
}

// ── GET /api/v1/books/:id/create-status（53 号） ─────────────────

/// 创建状态查询。books/create 主体（architect 长流程）暂缓——内存
/// bookCreateStatus 无写入方，直接落磁盘判定分支：基础设定齐备 → ready，
/// 否则 404 missing（对齐 server.ts L3127 的磁盘兜底语义）。
pub async fn create_status(
    State(runtime): State<BooksRuntime>,
    Path(book_id): Path<String>,
) -> impl IntoResponse {
    let book_dir = runtime.state.book_dir(&book_id);
    if crate::utils::outline_paths::is_book_foundation_complete(&book_dir).await {
        return (StatusCode::OK, Json(json!({ "status": "ready" })));
    }
    (StatusCode::NOT_FOUND, Json(json!({ "status": "missing" })))
}

// ── 检测域（52 号）：detect-all / detect/stats / detect/:chapter ──

/// `AITellIssue` → JSON（severity/category/description/suggestion，对齐 TS 序列化）。
fn ai_tell_issues_json(issues: &[AITellIssue]) -> Vec<Value> {
    issues
        .iter()
        .map(|issue| {
            json!({
                "severity": match issue.severity {
                    AITellSeverity::Warning => "warning",
                    AITellSeverity::Info => "info",
                },
                "category": issue.category,
                "description": issue.description,
                "suggestion": issue.suggestion,
            })
        })
        .collect()
}

// ── POST /api/v1/books/:id/detect-all ────────────────────────────

/// 全章 AI 痕迹扫描：`chapters/` 下 4 位数字前缀的 .md 按文件名字典序逐一
/// `analyzeAITells`（纯规则检测，无 LLM）。server.ts L6045。
pub async fn detect_all(
    State(runtime): State<BooksRuntime>,
    Path(book_id): Path<String>,
) -> impl IntoResponse {
    let chapters_dir = runtime.state.book_dir(&book_id).join("chapters");
    let Ok(mut entries) = tokio::fs::read_dir(&chapters_dir).await else {
        return internal_error("chapters directory read failed");
    };
    let mut files: Vec<String> = Vec::new();
    while let Ok(Some(entry)) = entries.next_entry().await {
        let name = entry.file_name().to_string_lossy().into_owned();
        // TS：f.endsWith(".md") && /^\d{4}/（JS \d = ASCII 数字）。
        let bytes = name.as_bytes();
        if name.ends_with(".md") && bytes.len() >= 4 && bytes[..4].iter().all(u8::is_ascii_digit) {
            files.push(name);
        }
    }
    files.sort();

    let mut results: Vec<Value> = Vec::with_capacity(files.len());
    for file in files {
        let number: u32 = file[..4].parse().unwrap_or(0);
        let content = match tokio::fs::read_to_string(chapters_dir.join(&file)).await {
            Ok(content) => content,
            Err(error) => return internal_error(error),
        };
        // TS analyzeAITells(content) 缺省 language = "zh"。
        let result = analyze_ai_tells(&content, WritingLanguage::Zh);
        results.push(json!({
            "chapterNumber": number,
            "filename": file,
            "issues": ai_tell_issues_json(&result.issues),
        }));
    }
    (
        StatusCode::OK,
        Json(json!({ "bookId": book_id, "results": results })),
    )
}

// ── GET /api/v1/books/:id/detect/stats ───────────────────────────

/// 检测历史聚合：`story/detection_history.json` → 洞察统计（缺失/损坏 → 空统计）。
pub async fn detect_stats(
    State(runtime): State<BooksRuntime>,
    Path(book_id): Path<String>,
) -> impl IntoResponse {
    let book_dir = runtime.state.book_dir(&book_id);
    let history = load_detection_history(&book_dir).await;
    let stats = analyze_detection_insights(&history);
    (
        StatusCode::OK,
        Json(serde_json::to_value(&stats).unwrap_or_default()),
    )
}

// ── POST /api/v1/books/:id/detect/:chapter ───────────────────────

/// 单章 AI 痕迹检测（server.ts L7293；findChapterFileByNumber 数值等值——
/// parseInt NaN/负数 → 无候选 → 404）。
pub async fn detect_chapter(
    State(runtime): State<BooksRuntime>,
    Path((book_id, chapter)): Path<(String, String)>,
) -> impl IntoResponse {
    let not_found = || {
        (
            StatusCode::NOT_FOUND,
            Json(json!({ "error": "Chapter not found" })),
        )
    };
    // 687 号：负数/NaN 无前导号等值候选，统一落 404（旧 padded "00-1"/"NaN"
    // 形态随 startsWith 匹配一并退役）。
    let Ok(number) = chapter.parse::<u32>() else {
        return not_found();
    };
    let chapters_dir = runtime.state.book_dir(&book_id).join("chapters");
    let Some(file_name) =
        crate::state::chapter_filename::resolve_chapter_file(&chapters_dir, number).await
    else {
        return not_found();
    };
    let Ok(content) = tokio::fs::read_to_string(chapters_dir.join(&file_name)).await else {
        return not_found();
    };
    let number = chapter.parse::<i64>().unwrap_or(0);
    let result = analyze_ai_tells(&content, WritingLanguage::Zh);
    (
        StatusCode::OK,
        Json(json!({
            "chapterNumber": number,
            "issues": ai_tell_issues_json(&result.issues),
        })),
    )
}

// ── truth 文件白名单 ─────────────────────────────────────────────

/// 平面真相文件白名单（server.ts TRUTH_FLAT_FILES，15 项）。
const TRUTH_FLAT_FILES: &[&str] = &[
    "author_intent.md",
    "current_focus.md",
    "story_bible.md",
    "book_rules.md",
    "volume_outline.md",
    "current_state.md",
    "particle_ledger.md",
    "pending_hooks.md",
    "chapter_summaries.md",
    "subplot_board.md",
    "emotional_arcs.md",
    "character_matrix.md",
    "style_guide.md",
    "parent_canon.md",
    "fanfic_canon.md",
];

/// Phase 5 大纲文件白名单（TRUTH_OUTLINE_FILES，4 项）。
const TRUTH_OUTLINE_FILES: &[&str] = &[
    "outline/story_frame.md",
    "outline/volume_map.md",
    "outline/节奏原则.md",
    "outline/rhythm_principles.md",
];

/// 兼容指针 shim（新布局书中不再权威；GET 标记 legacy）。
const LEGACY_SHIM_FILES: &[&str] = &["story_bible.md", "book_rules.md"];

/// runtime 章节诊断文件：`runtime/chapter-NNNN.(intent.md|plan.md|context.json|rule-stack.yaml|trace.json)`。
fn runtime_diagnostic_re() -> &'static Regex {
    static R: OnceLock<Regex> = OnceLock::new();
    R.get_or_init(|| {
        Regex::new(r"^runtime/chapter-\d{4}\.(?:intent\.md|plan\.md|context\.json|rule-stack\.yaml|trace\.json)$")
            .unwrap()
    })
}

/// 角色卡路径：`roles/(主要角色|次要角色|major|minor)/名称.md`。
fn roles_file_re() -> &'static Regex {
    static R: OnceLock<Regex> = OnceLock::new();
    R.get_or_init(|| Regex::new(r"^roles/(主要角色|次要角色|major|minor)/[^/]+\.md$").unwrap())
}

/// 校验真相文件相对路径（resolveTruthFilePath 逐条对齐）：
/// 拒空/\0/绝对/..；白名单命中；join 后不得逃出 story/。
fn resolve_truth_file_path(book_dir: &std::path::Path, file: &str) -> Option<std::path::PathBuf> {
    if file.is_empty()
        || file.contains('\0')
        || std::path::Path::new(file).is_absolute()
        || file.contains("..")
    {
        return None;
    }
    let allowed = TRUTH_FLAT_FILES.contains(&file)
        || TRUTH_OUTLINE_FILES.contains(&file)
        || runtime_diagnostic_re().is_match(file)
        || roles_file_re().is_match(file);
    if !allowed {
        return None;
    }
    let story_dir = book_dir.join("story");
    let resolved = story_dir.join(file);
    let relative = resolved.strip_prefix(&story_dir).ok()?;
    if relative.as_os_str().is_empty() {
        return None;
    }
    Some(resolved)
}

async fn is_new_layout_book(book_dir: &std::path::Path) -> bool {
    tokio::fs::try_exists(
        book_dir
            .join("story")
            .join("outline")
            .join("story_frame.md"),
    )
    .await
    .unwrap_or(false)
}

/// UTF-16 码元切片（TS `content.slice(0, 200)`）。
fn utf16_preview(content: &str, limit: usize) -> String {
    if content.encode_utf16().count() <= limit {
        return content.to_string();
    }
    content
        .encode_utf16()
        .take(limit)
        .collect::<Vec<u16>>()
        .iter()
        .map(|&unit| char::from_u32(unit as u32).unwrap_or('\u{FFFD}'))
        .collect()
}

// ── GET /api/v1/books/:id/truth ──────────────────────────────────

async fn list_md_json_yaml(dir: &std::path::Path) -> Vec<String> {
    let mut names = Vec::new();
    let Ok(mut entries) = tokio::fs::read_dir(dir).await else {
        return names;
    };
    while let Ok(Some(entry)) = entries.next_entry().await {
        let name = entry.file_name().to_string_lossy().into_owned();
        if name.ends_with(".md") || name.ends_with(".json") || name.ends_with(".yaml") {
            names.push(name);
        }
    }
    // 792 号：裸 readdir 序跨机/跨根不稳定（APFS hash 序）——truth 清单排序
    // 保证契约确定性（TS 腿同款排序，contract-diff legacy 通道活体捕获）。
    names.sort();
    names
}

/// 真相域文件枚举——truth_list 与 search truth 轴（R47，1640 号）共用的
/// 单一来源（845 号单一事实源纪律）：顺序 = flat + outline + roles×4 +
/// runtime 过滤，与 truth_list 既有契约排序一致。
pub(crate) async fn truth_search_files(story_dir: &std::path::Path) -> Vec<String> {
    let flat_files: Vec<String> = list_md_json_yaml(story_dir)
        .await
        .into_iter()
        .filter(|f| !f.starts_with("outline") && !f.starts_with("roles"))
        .collect();
    let outline_files: Vec<String> = list_md_json_yaml(&story_dir.join("outline"))
        .await
        .into_iter()
        .map(|f| format!("outline/{f}"))
        .collect();
    let mut all = flat_files;
    all.extend(outline_files);
    for role_dir in [
        "roles/主要角色",
        "roles/次要角色",
        "roles/major",
        "roles/minor",
    ] {
        let entries: Vec<String> = list_md_json_yaml(&story_dir.join(role_dir))
            .await
            .into_iter()
            .map(|f| format!("{role_dir}/{f}"))
            .collect();
        all.extend(entries);
    }
    let runtime_files: Vec<String> = list_md_json_yaml(&story_dir.join("runtime"))
        .await
        .into_iter()
        .map(|f| format!("runtime/{f}"))
        .filter(|f| runtime_diagnostic_re().is_match(f))
        .collect();
    all.extend(runtime_files);
    all
}

pub async fn truth_list(
    State(runtime): State<BooksRuntime>,
    Path(book_id): Path<String>,
) -> impl IntoResponse {
    let book_dir = runtime.state.book_dir(&book_id);
    let story_dir = book_dir.join("story");
    let new_layout = is_new_layout_book(&book_dir).await;
    let all = truth_search_files(&story_dir).await;

    let mut files: Vec<Value> = Vec::new();
    for rel in all {
        let Ok(content) = tokio::fs::read_to_string(story_dir.join(&rel)).await else {
            continue;
        };
        let is_shim = LEGACY_SHIM_FILES.contains(&rel.as_str()) && new_layout;
        let is_runtime_diagnostic = runtime_diagnostic_re().is_match(&rel);
        let base = json!({
            "name": rel,
            "size": content.encode_utf16().count(),
            "preview": utf16_preview(&content, 200),
        });
        let mut entry = base;
        if is_shim {
            entry["legacy"] = json!(true);
        }
        if is_runtime_diagnostic {
            entry["readonly"] = json!(true);
            entry["readonlyReason"] = json!("runtime-diagnostic");
        }
        files.push(entry);
    }
    (StatusCode::OK, Json(json!({ "files": files })))
}

// ── GET /api/v1/books/:id/truth/*file ────────────────────────────

pub async fn truth_file(
    State(runtime): State<BooksRuntime>,
    Path((book_id, file)): Path<(String, String)>,
) -> impl IntoResponse {
    let book_dir = runtime.state.book_dir(&book_id);
    let Some(resolved) = resolve_truth_file_path(&book_dir, &file) else {
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({ "error": "Invalid truth file" })),
        );
    };
    let legacy = LEGACY_SHIM_FILES.contains(&file.as_str()) && is_new_layout_book(&book_dir).await;
    let runtime_diagnostic = runtime_diagnostic_re().is_match(&file);

    let mut payload = json!({ "file": file });
    if legacy {
        payload["legacy"] = json!(true);
    }
    if runtime_diagnostic {
        payload["readonly"] = json!(true);
        payload["readonlyReason"] = json!("runtime-diagnostic");
    }
    match tokio::fs::read_to_string(&resolved).await {
        Ok(content) => {
            payload["content"] = json!(content);
            // outline/* 携带 YAML frontmatter：结构化字段供 UI 卡片渲染，
            // content 保持原文（编辑器往返不变）。
            if let Ok(parsed) =
                crate::models::book_rules::try_parse_book_rules_frontmatter(&content)
            {
                payload["frontmatter"] = serde_json::to_value(&parsed.rules).unwrap_or(Value::Null);
                payload["body"] = json!(parsed.body);
            }
        }
        Err(_) => {
            // 缺文件 → 200 content:null（带 legacy/readonly 标记）。
            payload["content"] = Value::Null;
        }
    }
    (StatusCode::OK, Json(payload))
}

// ── GET/PUT /api/v1/books/:id/chapter-review-mode ────────────────

fn normalize_review_mode(mode: &str) -> ChapterReviewModeVal {
    if mode == "manual" {
        ChapterReviewModeVal::Manual
    } else {
        ChapterReviewModeVal::Auto
    }
}

fn review_mode_str(mode: ChapterReviewModeVal) -> &'static str {
    match mode {
        ChapterReviewModeVal::Manual => "manual",
        ChapterReviewModeVal::Auto => "auto",
    }
}

/// inkos.json writing.reviewMode（normalize：manual → manual，其余 auto）。
///
/// 配置文件状态契约（读面降级）：inkos.json 缺失 / 损坏 / 根不是对象 → 与「键缺失」
/// 同样回退 auto。此前这三种情形回 404 `Book not found`——118 号跨端对跑时照
/// TS 的怪癖镜像；但这条路由报的是**书**的资源，书在而配置坏时说「书不存在」是
/// 误导（坏配置由 `/doctor` 的 `inkosJson` 报）。两腿同改。
async fn project_review_mode(root: &std::path::Path) -> ChapterReviewModeVal {
    let Some(config) = crate::server::project_config_routes::load_raw_config(root).await else {
        return ChapterReviewModeVal::Auto;
    };
    config
        .get("writing")
        .and_then(|writing| writing.get("reviewMode"))
        .and_then(Value::as_str)
        .map(normalize_review_mode)
        .unwrap_or(ChapterReviewModeVal::Auto)
}

/// book.json writing.reviewMode（仅精确 manual/auto 值，其余 None）。
fn book_review_mode(raw_book: &Value) -> Option<ChapterReviewModeVal> {
    let mode = raw_book.get("writing")?.get("reviewMode")?.as_str()?;
    if mode == "manual" {
        Some(ChapterReviewModeVal::Manual)
    } else if mode == "auto" {
        Some(ChapterReviewModeVal::Auto)
    } else {
        None
    }
}

async fn load_raw_book_config(root: &std::path::Path, book_id: &str) -> std::io::Result<Value> {
    let raw = tokio::fs::read_to_string(root.join("books").join(book_id).join("book.json")).await?;
    let value: Value = serde_json::from_str(&raw)?;
    // 非对象根（手编成数组/标量等合法 JSON）同样按「不可解析」处理，让调用方
    // 落既有 404 分支——此前 as_object_mut().unwrap() 会 panic 打断连接任务
    //（对齐 project_config_routes 非对象根韧性先例）。
    if !value.is_object() {
        return Err(std::io::Error::new(
            std::io::ErrorKind::InvalidData,
            "book.json root must be a JSON object",
        ));
    }
    Ok(value)
}

pub async fn get_review_mode(
    State(runtime): State<BooksRuntime>,
    Path(book_id): Path<String>,
) -> impl IntoResponse {
    if !is_safe_book_id(&book_id) {
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({ "error": "Invalid book id" })),
        );
    }
    let root = runtime.state.project_root();
    // 404 仅当 book.json **文件**缺失或不可解析（loadRawBookConfig 抛错）；
    // writing.reviewMode 键缺失、inkos.json 不可读都回退项目默认 auto。
    let project_mode = project_review_mode(root).await;
    let Ok(raw_book) = load_raw_book_config(root, &book_id).await else {
        return (
            StatusCode::NOT_FOUND,
            Json(json!({ "error": format!("Book \"{book_id}\" not found") })),
        );
    };
    let book_mode = book_review_mode(&raw_book);
    let effective = book_mode.unwrap_or(project_mode);
    (
        StatusCode::OK,
        Json(json!({
            "mode": review_mode_str(effective),
            "bookMode": book_mode.map(review_mode_str),
            "projectMode": review_mode_str(project_mode),
        })),
    )
}

#[derive(Debug, Default, Deserialize)]
pub struct ReviewModeBody {
    #[serde(default)]
    pub mode: Option<String>,
}

pub async fn put_review_mode(
    State(runtime): State<BooksRuntime>,
    Path(book_id): Path<String>,
    Json(body): Json<ReviewModeBody>,
) -> impl IntoResponse {
    if !is_safe_book_id(&book_id) {
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({ "error": "Invalid book id" })),
        );
    }
    let root = runtime.state.project_root();
    // GET 同语义：404 仅限 book.json；键缺 / inkos.json 不可读 → 项目默认 auto。
    let project_mode = project_review_mode(root).await;
    let Ok(mut raw_book) = load_raw_book_config(root, &book_id).await else {
        return (
            StatusCode::NOT_FOUND,
            Json(json!({ "error": format!("Book \"{book_id}\" not found") })),
        );
    };

    match body.mode.as_deref() {
        Some("inherit") => {
            // 删 writing.reviewMode；writing 空则整体移除（TS undefined 键不序列化）。
            if let Some(writing) = raw_book.get_mut("writing").and_then(Value::as_object_mut) {
                writing.remove("reviewMode");
                if writing.is_empty() {
                    raw_book.as_object_mut().map(|root| root.remove("writing"));
                }
            }
        }
        Some(mode) => {
            let normalized = normalize_review_mode(mode);
            let mut writing = raw_book
                .get("writing")
                .and_then(Value::as_object)
                .cloned()
                .unwrap_or_default();
            writing.insert("reviewMode".to_string(), json!(review_mode_str(normalized)));
            raw_book
                .as_object_mut()
                .unwrap()
                .insert("writing".to_string(), Value::Object(writing));
        }
        None => {
            // TS normalizeChapterReviewMode(undefined) → "auto"。
            let mut writing = raw_book
                .get("writing")
                .and_then(Value::as_object)
                .cloned()
                .unwrap_or_default();
            writing.insert("reviewMode".to_string(), json!("auto"));
            raw_book
                .as_object_mut()
                .unwrap()
                .insert("writing".to_string(), Value::Object(writing));
        }
    }

    let book_path = root.join("books").join(&book_id).join("book.json");
    // TS JSON.stringify(raw, null, 2)：2 空格缩进、无尾换行。199 号：原子替换写。
    let serialized = serde_json::to_string_pretty(&raw_book).unwrap_or_default();
    if crate::utils::atomic_file_set::write_file_atomic(&book_path, &serialized)
        .await
        .is_err()
    {
        return (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(json!({ "error": format!("Book \"{book_id}\" not found") })),
        );
    }
    let book_mode = book_review_mode(&raw_book);
    let effective = book_mode.unwrap_or(project_mode);
    (
        StatusCode::OK,
        Json(json!({
            "ok": true,
            "mode": review_mode_str(effective),
            "bookMode": book_mode.map(review_mode_str),
            "projectMode": review_mode_str(project_mode),
        })),
    )
}

// ── GET/PUT /api/v1/books/:id/timeline-auto-beats（189 号）────────
//
// writing.autoTimelineBeats（默认 false）。项目级无默认（纯书籍级开关），
// enabled=false 时删键保持 book.json 干净（与 reviewMode "inherit" 同风格）。

/// book.json writing.autoTimelineBeats（仅精确 true 视为开）。
fn book_auto_beats(raw_book: &Value) -> Option<bool> {
    raw_book
        .get("writing")?
        .get("autoTimelineBeats")
        .and_then(Value::as_bool)
}

pub async fn get_timeline_auto_beats(
    State(runtime): State<BooksRuntime>,
    Path(book_id): Path<String>,
) -> impl IntoResponse {
    if !is_safe_book_id(&book_id) {
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({ "error": "Invalid book id" })),
        );
    }
    let root = runtime.state.project_root();
    let Ok(raw_book) = load_raw_book_config(root, &book_id).await else {
        return (
            StatusCode::NOT_FOUND,
            Json(json!({ "error": format!("Book \"{book_id}\" not found") })),
        );
    };
    let book_enabled = book_auto_beats(&raw_book);
    (
        StatusCode::OK,
        Json(json!({
            "enabled": book_enabled.unwrap_or(false),
            "bookEnabled": book_enabled,
        })),
    )
}

#[derive(Debug, Default, Deserialize)]
pub struct TimelineAutoBeatsBody {
    #[serde(default)]
    pub enabled: Option<bool>,
}

pub async fn put_timeline_auto_beats(
    State(runtime): State<BooksRuntime>,
    Path(book_id): Path<String>,
    Json(body): Json<TimelineAutoBeatsBody>,
) -> impl IntoResponse {
    if !is_safe_book_id(&book_id) {
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({ "error": "Invalid book id" })),
        );
    }
    let root = runtime.state.project_root();
    let Ok(mut raw_book) = load_raw_book_config(root, &book_id).await else {
        return (
            StatusCode::NOT_FOUND,
            Json(json!({ "error": format!("Book \"{book_id}\" not found") })),
        );
    };
    let enabled = body.enabled.unwrap_or(false);
    if enabled {
        let mut writing = raw_book
            .get("writing")
            .and_then(Value::as_object)
            .cloned()
            .unwrap_or_default();
        writing.insert("autoTimelineBeats".to_string(), json!(true));
        raw_book
            .as_object_mut()
            .unwrap()
            .insert("writing".to_string(), Value::Object(writing));
    } else {
        // 删键；writing 空则整体移除（缺省省略语义）。
        if let Some(writing) = raw_book.get_mut("writing").and_then(Value::as_object_mut) {
            writing.remove("autoTimelineBeats");
            if writing.is_empty() {
                raw_book.as_object_mut().map(|root| root.remove("writing"));
            }
        }
    }
    let book_path = root.join("books").join(&book_id).join("book.json");
    // 199 号：原子替换写（截断的 book.json = 整本书不可加载）。
    let serialized = serde_json::to_string_pretty(&raw_book).unwrap_or_default();
    if crate::utils::atomic_file_set::write_file_atomic(&book_path, &serialized)
        .await
        .is_err()
    {
        return (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(json!({ "error": format!("Book \"{book_id}\" not found") })),
        );
    }
    (
        StatusCode::OK,
        Json(json!({ "ok": true, "enabled": enabled })),
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::llm::agent_router::{AgentRouter, LlmEndpointConfig};
    use crate::pipeline::merged_audit::RevisionGate;
    use crate::server::sse::BroadcastHub;
    use crate::state::manager::StateManager;
    use std::sync::Arc;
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

    /// R91/1729 号：PUT 章节 baseHash 基线校验（镜像 TS chapter-baseline-hash
    /// 同水位测试）——缺省零变化；不匹配 409 同文案同码带回 currentContent；
    /// 匹配盘面 200 正常保存。
    /// R96 批二/1741 号：出稿清单端点——卷序（book.json.writing.volumes）/
    /// 默认卷殿后（无 volumeId 键）/组内章升序/章题回填；书缺失 404 同文案。
    #[tokio::test]
    async fn export_manifest_volume_grouping_and_404() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        let book = root.join("books").join("b1");
        std::fs::create_dir_all(book.join("chapters")).unwrap();
        std::fs::write(
            book.join("book.json"),
            r#"{"id":"b1","title":"风起之卷","platform":"other","genre":"other","status":"active","createdAt":"","updatedAt":"","writing":{"volumes":[{"id":"v1","title":"第一卷","order":1}]}}"#,
        )
        .unwrap();
        std::fs::write(
            book.join("chapters").join("index.json"),
            r#"[
                {"number":2,"title":"灯下","status":"approved","createdAt":"2026-11-30T00:00:00Z","updatedAt":"2026-11-30T00:00:00Z","volumeId":"v1"},
                {"number":1,"title":"风起","status":"approved","createdAt":"2026-11-30T00:00:00Z","updatedAt":"2026-11-30T00:00:00Z","volumeId":"v1"},
                {"number":3,"title":"渡口","status":"approved","createdAt":"2026-11-30T00:00:00Z","updatedAt":"2026-11-30T00:00:00Z"}
            ]"#,
        )
        .unwrap();

        let response = app(runtime_for(root))
            .oneshot(request("GET", "/api/v1/books/b1/export-manifest", None))
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::OK);
        let body = json_body(response).await;
        assert_eq!(body["bookTitle"], "风起之卷");
        let volumes = body["volumes"].as_array().unwrap();
        assert_eq!(volumes.len(), 2, "v1 组+默认卷");
        assert_eq!(volumes[0]["volumeId"], "v1");
        assert_eq!(volumes[0]["chapters"][0]["number"], 1);
        assert_eq!(volumes[0]["chapters"][0]["title"], "风起");
        assert_eq!(volumes[0]["chapters"][1]["title"], "灯下");
        assert!(volumes[1]["volumeId"].is_null(), "无 volumeId 章归默认卷");
        assert!(volumes[1]["title"].is_null());
        assert_eq!(volumes[1]["chapters"][0]["title"], "渡口");

        // 书缺失 → 404 同文案
        let response = app(runtime_for(root))
            .oneshot(request(
                "GET",
                "/api/v1/books/missing/export-manifest",
                None,
            ))
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::NOT_FOUND);
        let body = json_body(response).await;
        assert_eq!(body["error"], "Book \"missing\" not found");

        // 非法 bookId → 400（1744：校验先于存在性，对齐 TS INVALID_BOOK_ID 结构化信封）
        let response = app(runtime_for(root))
            .oneshot(request(
                "GET",
                "/api/v1/books/bad..id/export-manifest",
                None,
            ))
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::BAD_REQUEST);
        let body = json_body(response).await;
        assert_eq!(body["error"]["code"], "INVALID_BOOK_ID");
        assert_eq!(body["error"]["message"], "Invalid book ID: \"bad..id\"");
    }

    /// R84 批一/1745 号：AI 参与度报告端点——200（三类章+字数加权+中性来源隔离）+
    /// 404 书缺失 + 400 INVALID_BOOK_ID（与 TS `ai-provenance.test.ts` 同水位）。
    #[tokio::test]
    async fn ai_provenance_report_and_error_contracts() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        let book = root.join("books").join("b1");
        let versions = book.join("chapters").join(".versions");
        std::fs::create_dir_all(versions.join("0001")).unwrap();
        std::fs::create_dir_all(versions.join("0002")).unwrap();
        std::fs::create_dir_all(versions.join("0003")).unwrap();
        std::fs::write(
            book.join("book.json"),
            r#"{"id":"b1","title":"人机共写","platform":"other","genre":"other","status":"active","createdAt":"","updatedAt":""}"#,
        )
        .unwrap();
        std::fs::write(
            book.join("chapters").join("index.json"),
            r#"[
                {"number":2,"title":"渡口","status":"approved","wordCount":1000,"createdAt":"2026-12-01T00:00:00Z","updatedAt":"2026-12-01T00:00:00Z"},
                {"number":1,"title":"山门","status":"approved","wordCount":3000,"createdAt":"2026-12-01T00:00:00Z","updatedAt":"2026-12-01T00:00:00Z"},
                {"number":3,"title":"拆章","status":"approved","wordCount":500,"createdAt":"2026-12-01T00:00:00Z","updatedAt":"2026-12-01T00:00:00Z"}
            ]"#,
        )
        .unwrap();
        std::fs::write(
            versions
                .join("0001")
                .join("1767225601000_manual_00000000-0000-4000-8000-000000000001.md"),
            "人工正文",
        )
        .unwrap();
        std::fs::write(
            versions
                .join("0002")
                .join("1767225602000_agent_00000000-0000-4000-8000-000000000002.md"),
            "AI初稿",
        )
        .unwrap();
        std::fs::write(
            versions
                .join("0002")
                .join("1767225603000_revision_00000000-0000-4000-8000-000000000003.md"),
            "AI修订",
        )
        .unwrap();
        std::fs::write(
            versions
                .join("0002")
                .join("1767225604000_manual_00000000-0000-4000-8000-000000000004.md"),
            "人工精修",
        )
        .unwrap();
        std::fs::write(
            versions
                .join("0003")
                .join("1767225605000_structure_00000000-0000-4000-8000-000000000005.md"),
            "结构留档",
        )
        .unwrap();

        let response = app(runtime_for(root))
            .oneshot(request("GET", "/api/v1/books/b1/ai-provenance", None))
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::OK);
        let body = json_body(response).await;
        assert_eq!(body["bookTitle"], "人机共写");
        assert_eq!(body["disclosureLabel"], "ai_assisted");
        assert_eq!(body["summary"]["estimatedAiRatio"], 0.5);
        assert_eq!(body["summary"]["estimatedAiWordRatio"], 0.1667);
        assert_eq!(body["chapters"][0]["classification"], "human_only");
        assert_eq!(body["chapters"][0]["aiRatio"], 0);
        assert_eq!(body["chapters"][1]["classification"], "ai_assisted");
        assert_eq!(body["chapters"][1]["aiRatio"], 0.6667);
        assert_eq!(body["chapters"][2]["classification"], "unknown");
        assert!(body["chapters"][2]["aiRatio"].is_null());

        let missing = app(runtime_for(root))
            .oneshot(request("GET", "/api/v1/books/missing/ai-provenance", None))
            .await
            .unwrap();
        assert_eq!(missing.status(), StatusCode::NOT_FOUND);
        assert_eq!(
            json_body(missing).await["error"],
            "Book \"missing\" not found"
        );

        let bad = app(runtime_for(root))
            .oneshot(request("GET", "/api/v1/books/bad..id/ai-provenance", None))
            .await
            .unwrap();
        assert_eq!(bad.status(), StatusCode::BAD_REQUEST);
        let bad_body = json_body(bad).await;
        assert_eq!(bad_body["error"]["code"], "INVALID_BOOK_ID");
        assert_eq!(bad_body["error"]["message"], "Invalid book ID: \"bad..id\"");
    }

    #[tokio::test]
    async fn put_chapter_basehash_baseline_conflict_semantics() {
        let dir = tempfile::tempdir().unwrap();
        fixture(dir.path());
        let base = dir.path().join("books").join("b1").join("chapters");
        std::fs::write(base.join("0001_风起.md"), "# 第一章 风起\n\n旧稿。").unwrap();

        // ① 不匹配 → 409 同文案同码带回 currentContent，盘面不变。
        let response = app(runtime_for(dir.path()))
            .oneshot(request(
                "PUT",
                "/api/v1/books/b1/chapters/1",
                Some(r##"{"content":"# 第一章 风起\n\n旧稿。","baseHash":"0000000000000000"}"##),
            ))
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::CONFLICT);
        let body = json_body(response).await;
        assert_eq!(
            body["error"],
            "Chapter was modified outside the editor. Reload the chapter to compare changes before saving."
        );
        assert_eq!(body["code"], "CHAPTER_BASELINE_CONFLICT");
        assert_eq!(body["currentContent"], "# 第一章 风起\n\n旧稿。");
        assert_eq!(
            std::fs::read_to_string(base.join("0001_风起.md")).unwrap(),
            "# 第一章 风起\n\n旧稿。",
            "409 不得改动盘面"
        );

        // ② 匹配盘面（基线指纹 = FNV-1a 64 hex）→ 200 正常保存。
        let base_hash = crate::utils::editor_draft::editor_baseline_hash("# 第一章 风起\n\n旧稿。");
        let response = app(runtime_for(dir.path()))
            .oneshot(request(
                "PUT",
                "/api/v1/books/b1/chapters/1",
                Some(&format!(
                    r#"{{"content":"新稿。","baseHash":"{base_hash}"}}"#
                )),
            ))
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::OK);
        assert!(
            std::fs::read_to_string(base.join("0001_风起.md"))
                .unwrap()
                .trim_end()
                == "新稿。",
            "保存后盘面应为新稿（尾随换行为保存器惯例）"
        );

        // ③ 缺省 baseHash → 零行为变化（直接保存）。
        let response = app(runtime_for(dir.path()))
            .oneshot(request(
                "PUT",
                "/api/v1/books/b1/chapters/1",
                Some(r#"{"content":"无基线直存。"}"#),
            ))
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::OK);
        assert!(base.join("0001_风起.md").exists());
    }

    fn fixture(root: &std::path::Path) {
        let book = root.join("books").join("b1");
        std::fs::create_dir_all(book.join("chapters")).unwrap();
        std::fs::create_dir_all(book.join("story").join("outline")).unwrap();
        std::fs::write(
            root.join("inkos.json"),
            r#"{ "writing": { "reviewMode": "manual" } }"#,
        )
        .unwrap();
        std::fs::write(
            book.join("book.json"),
            r#"{"id":"b1","title":"t","platform":"other","genre":"other","status":"active","targetChapters":10,"chapterWordCount":3000,"language":"zh","createdAt":"","updatedAt":""}"#,
        )
        .unwrap();
        std::fs::write(
            book.join("chapters").join("0001_风起.md"),
            "# 第1章 风起\n\n林动睁开双眼。",
        )
        .unwrap();
    }

    fn app(runtime: BooksRuntime) -> axum::Router {
        axum::Router::new()
            .route("/api/v1/books", axum::routing::get(list_books))
            .route(
                "/api/v1/books/{id}",
                axum::routing::get(book_detail)
                    .put(update_book)
                    .delete(delete_book),
            )
            // R96 批二/1741 号：出稿清单端点（R91 教训：测试 router 必须真实
            // 注册被测路由，否则 405 假红）。
            .route(
                "/api/v1/books/{id}/export-manifest",
                axum::routing::get(export_manifest),
            )
            // R84 批一/1745 号：AI 参与度报告端点。
            .route(
                "/api/v1/books/{id}/ai-provenance",
                axum::routing::get(ai_provenance),
            )
            .route(
                "/api/v1/books/{id}/chapters/{num}",
                axum::routing::get(read_chapter).put(put_chapter),
            )
            // R103 批一/1799 号：批注 CRUD（R91 教训：被测路由真实注册）。
            .route(
                "/api/v1/books/{id}/chapters/{num}/annotations",
                axum::routing::get(get_annotations).post(create_annotation),
            )
            .route(
                "/api/v1/books/{id}/chapters/{num}/annotations/{annotationId}",
                axum::routing::patch(update_annotation).delete(delete_annotation),
            )
            // R103 批三/1803：回复 + 回收站（被测路由真实注册）。
            .route(
                "/api/v1/books/{id}/chapters/{num}/annotations/{annotationId}/replies",
                axum::routing::post(create_annotation_reply),
            )
            .route(
                "/api/v1/books/{id}/chapters/{num}/annotations/{annotationId}/replies/{replyId}",
                axum::routing::delete(delete_annotation_reply),
            )
            .route(
                "/api/v1/books/{id}/chapters/{num}/annotations/trash",
                axum::routing::get(get_annotation_trash),
            )
            .route(
                "/api/v1/books/{id}/chapters/{num}/annotations/trash/purge",
                axum::routing::post(purge_annotation_trash),
            )
            .route(
                "/api/v1/books/{id}/chapters/{num}/annotations/trash/{annotationId}/restore",
                axum::routing::post(restore_annotation_from_trash),
            )
            .route(
                "/api/v1/books/{id}/chapters/{num}/annotations/trash/{annotationId}",
                axum::routing::delete(delete_trashed_annotation),
            )
            // R103 批二/1802 号：统一修改候选（被测路由真实注册）。
            .route(
                "/api/v1/books/{id}/chapters/{num}/annotations/revise",
                axum::routing::post(revise_annotations),
            )
            .route(
                "/api/v1/books/{id}/chapters/{num}/annotations/candidates",
                axum::routing::get(get_annotation_candidates),
            )
            .route(
                "/api/v1/books/{id}/chapters/{num}/annotations/candidates/{annotationId}/adopt",
                axum::routing::post(adopt_annotation_candidate),
            )
            .route(
                "/api/v1/books/{id}/chapters/{num}/annotations/candidates/{annotationId}/dismiss",
                axum::routing::post(dismiss_annotation_candidate),
            )
            .route(
                "/api/v1/books/{id}/chapters/{num}/approve",
                axum::routing::post(approve_chapter),
            )
            .route(
                "/api/v1/books/{id}/chapters/{num}/reject",
                axum::routing::post(reject_chapter),
            )
            .route(
                "/api/v1/books/{id}/chapters/{num}/versions/{versionId}",
                axum::routing::get(get_chapter_version),
            )
            .route(
                "/api/v1/books/{id}/chapters/{num}/versions/{versionId}/restore",
                axum::routing::post(restore_chapter_version),
            )
            .route(
                "/api/v1/books/{id}/versions/stats",
                axum::routing::get(versions_stats),
            )
            .route(
                "/api/v1/books/{id}/versions/prune",
                axum::routing::post(versions_prune),
            )
            // R104 批一/1805 号：影响清单三路由 + workspace（R91 教训：被测
            // 路由真实注册，否则 405 假红）。
            .route(
                "/api/v1/books/{id}/chapters/{num}/impact-preview",
                axum::routing::post(post_impact_preview),
            )
            .route(
                "/api/v1/books/{id}/impact-notices",
                axum::routing::get(get_impact_notices),
            )
            .route(
                "/api/v1/books/{id}/impact-notices/acknowledge",
                axum::routing::post(post_impact_notices_acknowledge),
            )
            .route(
                "/api/v1/books/{id}/chapters/{num}/workspace",
                axum::routing::get(chapter_workspace),
            )
            .route("/api/v1/books/{id}/truth", axum::routing::get(truth_list))
            .route(
                "/api/v1/books/{id}/timeline",
                axum::routing::get(get_timeline).put(put_timeline),
            )
            .route(
                "/api/v1/books/{id}/series-backfill/extract",
                axum::routing::post(crate::server::series_backfill_routes::extract),
            )
            .route(
                "/api/v1/books/{id}/series-backfill/apply",
                axum::routing::post(crate::server::series_backfill_routes::apply),
            )
            .route(
                "/api/v1/books/{id}/series-backfill/existing",
                axum::routing::get(crate::server::series_backfill_routes::existing),
            )
            .route(
                "/api/v1/books/{id}/truth/{*file}",
                axum::routing::get(truth_file),
            )
            .route(
                "/api/v1/books/{id}/chapter-review-mode",
                axum::routing::get(get_review_mode).put(put_review_mode),
            )
            .route(
                "/api/v1/books/{id}/timeline-auto-beats",
                axum::routing::get(get_timeline_auto_beats).put(put_timeline_auto_beats),
            )
            // 1681 号：export-save 源一致性 409 测试用（生产装配见主路由表；
            // 此处测试面单独挂载）。
            .route(
                "/api/v1/books/{id}/export-save",
                axum::routing::post(export_save),
            )
            .with_state(runtime)
    }

    fn request(
        method: &str,
        uri: &str,
        body: Option<&str>,
    ) -> axum::http::Request<axum::body::Body> {
        let mut builder = axum::http::Request::builder().method(method).uri(uri);
        if body.is_some() {
            builder = builder.header("content-type", "application/json");
        }
        builder
            .body(axum::body::Body::from(body.unwrap_or("").to_string()))
            .unwrap()
    }

    /// R103 批一/1799 号：批注 CRUD 活体（TS chapter-annotations-routes 同水位
    /// 镜像）——空表起步 → POST 201 → GET 派生 location/stale → PATCH 解决 →
    /// revision 冲突 409 → DELETE。边车落盘 story/runtime/chapter-NNNN.
    /// annotations.json。
    #[tokio::test]
    async fn annotations_crud_route_semantics() {
        let dir = tempfile::tempdir().unwrap();
        fixture(dir.path());
        let base = dir.path().join("books").join("b1");

        // ① 空表 GET：revision 0 + 空 items + staleCount 0。
        let response = app(runtime_for(dir.path()))
            .oneshot(request(
                "GET",
                "/api/v1/books/b1/chapters/1/annotations",
                None,
            ))
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::OK);
        let body = json_body(response).await;
        assert_eq!(body["revision"], 0);
        assert_eq!(body["items"].as_array().unwrap().len(), 0);
        assert_eq!(body["staleCount"], 0);

        // ② POST 201：id 分配 a-000001；边车落盘按章边车路径。
        let create = r##"{"content":"节奏可以再紧一点","quote":"林动睁开双眼","prefix":"# 第1章 风起\n\n","suffix":"","start":10,"end":16}"##;
        let response = app(runtime_for(dir.path()))
            .oneshot(request(
                "POST",
                "/api/v1/books/b1/chapters/1/annotations",
                Some(create),
            ))
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::CREATED);
        let body = json_body(response).await;
        assert_eq!(body["item"]["id"], "a-000001");
        assert_eq!(body["item"]["status"], "pending");
        assert_eq!(body["item"]["basedOnHash"].as_str().map(str::len), Some(16));
        assert_eq!(body["revision"], 1);
        let sidecar = base
            .join("story")
            .join("runtime")
            .join("chapter-0001.annotations.json");
        assert!(
            sidecar.exists(),
            "边车必须落在 story/runtime/（与上下文边车同族）"
        );

        // ③ quote 空校验 → 400（双端同文）。
        let response = app(runtime_for(dir.path()))
            .oneshot(request(
                "POST",
                "/api/v1/books/b1/chapters/1/annotations",
                Some(r#"{"content":"x","quote":""}"#),
            ))
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::BAD_REQUEST);
        assert_eq!(
            json_body(response).await["error"],
            "annotation quote must not be empty"
        );

        // ④ GET 派生：location=exact（盘上正文含引文）；stale=false。
        let response = app(runtime_for(dir.path()))
            .oneshot(request(
                "GET",
                "/api/v1/books/b1/chapters/1/annotations",
                None,
            ))
            .await
            .unwrap();
        let body = json_body(response).await;
        assert_eq!(body["items"].as_array().unwrap().len(), 1);
        assert_eq!(body["items"][0]["location"]["status"], "exact");
        assert_eq!(body["items"][0]["stale"], false);

        // ⑤ 章正文被改 → stale=true（basedOnHash ≠ 当前盘上指纹）；quote 完好
        // 仅位置移动 → exact 重定位（区间后移）。
        std::fs::write(
            base.join("chapters").join("0001_风起.md"),
            "# 第1章 风起\n\n楔子。林动睁开双眼。",
        )
        .unwrap();
        let response = app(runtime_for(dir.path()))
            .oneshot(request(
                "GET",
                "/api/v1/books/b1/chapters/1/annotations",
                None,
            ))
            .await
            .unwrap();
        let body = json_body(response).await;
        assert_eq!(body["items"][0]["stale"], true);
        assert_eq!(body["staleCount"], 1);
        assert_eq!(body["items"][0]["location"]["status"], "exact");
        assert_eq!(body["items"][0]["location"]["start"], 13);

        // ⑥ revision 冲突 → 409 ANNOTATION_REVISION_CONFLICT。
        let response = app(runtime_for(dir.path()))
            .oneshot(request(
                "PATCH",
                "/api/v1/books/b1/chapters/1/annotations/a-000001",
                Some(r#"{"status":"resolved","expectedRevision":99}"#),
            ))
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::CONFLICT);
        let body = json_body(response).await;
        assert_eq!(body["code"], "ANNOTATION_REVISION_CONFLICT");

        // ⑥b 类型不符形态（负数/浮点/字符串）同样 409（1799 审查轮 B：Value
        // 接入——此前 Option<u32> 反序列化失败会让整个 body 静默 fallback，
        // 校验被跳过成 200 的跨腿不对称）。
        for bad in [
            r#""expectedRevision":-1"#,
            r#""expectedRevision":12.5"#,
            r#""expectedRevision":"99""#,
        ] {
            let payload = format!(r#"{{"status":"resolved",{bad}}}"#);
            let response = app(runtime_for(dir.path()))
                .oneshot(request(
                    "PATCH",
                    "/api/v1/books/b1/chapters/1/annotations/a-000001",
                    Some(payload.as_str()),
                ))
                .await
                .unwrap();
            assert_eq!(response.status(), StatusCode::CONFLICT, "形态 {bad} 应 409");
            let body = json_body(response).await;
            assert_eq!(body["code"], "ANNOTATION_REVISION_CONFLICT", "形态 {bad}");
        }

        // ⑦ PATCH 解决：resolvedAt+resolution.manual；正文改写校验同文。
        let response = app(runtime_for(dir.path()))
            .oneshot(request(
                "PATCH",
                "/api/v1/books/b1/chapters/1/annotations/a-000001",
                Some(r#"{"status":"resolved"}"#),
            ))
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::OK);
        let body = json_body(response).await;
        assert_eq!(body["item"]["status"], "resolved");
        assert_eq!(body["item"]["resolution"]["mode"], "manual");
        assert!(body["item"]["resolvedAt"].is_string());
        assert_eq!(body["revision"], 2);

        // ⑧ DELETE：revision+1 与 removedId。
        let response = app(runtime_for(dir.path()))
            .oneshot(request(
                "DELETE",
                "/api/v1/books/b1/chapters/1/annotations/a-000001",
                None,
            ))
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::OK);
        let body = json_body(response).await;
        assert_eq!(body["ok"], true);
        assert_eq!(body["removedId"], "a-000001");
        assert_eq!(body["revision"], 3);

        // ⑧b DELETE query 形态对齐（1801 审查轮 G）：超大数字串=合法数字即
        // 比较 → 409；负数/非数字=跳过校验 → 200（与 TS ^\d+$ 门 + parseInt
        // 同语义）。
        let response = app(runtime_for(dir.path()))
            .oneshot(request(
                "DELETE",
                "/api/v1/books/b1/chapters/1/annotations/a-000002?expectedRevision=4294967296",
                None,
            ))
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::CONFLICT);
        let body = json_body(response).await;
        assert_eq!(body["code"], "ANNOTATION_REVISION_CONFLICT");

        // ⑨ 缺失批注 → 404 同文。
        let response = app(runtime_for(dir.path()))
            .oneshot(request(
                "DELETE",
                "/api/v1/books/b1/chapters/1/annotations/a-000009",
                None,
            ))
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::NOT_FOUND);
        assert_eq!(
            json_body(response).await["error"],
            "Annotation a-000009 not found"
        );

        // ⑩ 章缺失 → 404（与 read_chapter 同水位）。
        let response = app(runtime_for(dir.path()))
            .oneshot(request(
                "GET",
                "/api/v1/books/b1/chapters/7/annotations",
                None,
            ))
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::NOT_FOUND);
    }

    /// R103 批三/1803 号：批注回复 + 回收站 + 模糊重定位可选活体（TS
    /// chapter-annotation-replies-trash 同水位镜像）——回复增删（r-NNNNNN
    /// 批注内递增）、删除批注迁入回收站边车（R60 惯用形：恢复不覆盖撞 id
    /// 409 一个不移）、trash 列表/单项清除/清空、GET ?fuzzy=0 严格呈现面。
    #[tokio::test]
    async fn annotation_replies_trash_route_semantics() {
        let dir = tempfile::tempdir().unwrap();
        fixture(dir.path());
        let base = dir.path().join("books").join("b1");

        // ── 回复 ────────────────────────────────────────────────
        let create = r##"{"content":"节奏可以再紧一点","quote":"林动睁开双眼","prefix":"# 第1章 风起\n\n","suffix":"","start":10,"end":16}"##;
        let response = app(runtime_for(dir.path()))
            .oneshot(request(
                "POST",
                "/api/v1/books/b1/chapters/1/annotations",
                Some(create),
            ))
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::CREATED);
        // 新建条目带 replies 空数组键（两腿新写形态一致）。
        let body = json_body(response).await;
        assert_eq!(body["item"]["replies"].as_array().unwrap().len(), 0);

        let response = app(runtime_for(dir.path()))
            .oneshot(request(
                "POST",
                "/api/v1/books/b1/chapters/1/annotations/a-000001/replies",
                Some(r#"{"content":"已改，下次注意"}"#),
            ))
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::CREATED);
        let body = json_body(response).await;
        assert_eq!(body["reply"]["id"], "r-000001");
        assert_eq!(body["item"]["replies"].as_array().unwrap().len(), 1);
        assert_eq!(body["revision"], 2);

        let response = app(runtime_for(dir.path()))
            .oneshot(request(
                "POST",
                "/api/v1/books/b1/chapters/1/annotations/a-000001/replies",
                Some(r#"{"content":"补一条"}"#),
            ))
            .await
            .unwrap();
        assert_eq!(json_body(response).await["reply"]["id"], "r-000002");

        // 列表读取面携带 replies。
        let response = app(runtime_for(dir.path()))
            .oneshot(request(
                "GET",
                "/api/v1/books/b1/chapters/1/annotations",
                None,
            ))
            .await
            .unwrap();
        let body = json_body(response).await;
        let replies = body["items"][0]["replies"].as_array().unwrap();
        assert_eq!(replies.len(), 2);
        assert_eq!(replies[0]["id"], "r-000001");

        // 冲突 409 同族 + 删除回复。
        let response = app(runtime_for(dir.path()))
            .oneshot(request(
                "DELETE",
                "/api/v1/books/b1/chapters/1/annotations/a-000001/replies/r-000002?expectedRevision=99",
                None,
            ))
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::CONFLICT);
        let response = app(runtime_for(dir.path()))
            .oneshot(request(
                "DELETE",
                "/api/v1/books/b1/chapters/1/annotations/a-000001/replies/r-000002",
                None,
            ))
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::OK);
        let body = json_body(response).await;
        assert_eq!(body["revision"], 4);
        assert_eq!(body["removedId"], "r-000002");

        // 校验双端同文 + 404 同文。
        let response = app(runtime_for(dir.path()))
            .oneshot(request(
                "POST",
                "/api/v1/books/b1/chapters/1/annotations/a-000001/replies",
                Some(r#"{"content":""}"#),
            ))
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::BAD_REQUEST);
        assert_eq!(
            json_body(response).await["error"],
            "annotation reply must not be empty"
        );
        let response = app(runtime_for(dir.path()))
            .oneshot(request(
                "POST",
                "/api/v1/books/b1/chapters/1/annotations/a-000009/replies",
                Some(r#"{"content":"x"}"#),
            ))
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::NOT_FOUND);
        assert_eq!(
            json_body(response).await["error"],
            "Annotation a-000009 not found"
        );
        let response = app(runtime_for(dir.path()))
            .oneshot(request(
                "DELETE",
                "/api/v1/books/b1/chapters/1/annotations/a-000001/replies/r-000009",
                None,
            ))
            .await
            .unwrap();
        assert_eq!(
            json_body(response).await["error"],
            "Reply r-000009 not found"
        );

        // ── 回收站：删除迁入 + 恢复成功（id/状态保留）──────────────
        let response = app(runtime_for(dir.path()))
            .oneshot(request(
                "PATCH",
                "/api/v1/books/b1/chapters/1/annotations/a-000001",
                Some(r#"{"status":"resolved"}"#),
            ))
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::OK);
        let response = app(runtime_for(dir.path()))
            .oneshot(request(
                "DELETE",
                "/api/v1/books/b1/chapters/1/annotations/a-000001",
                None,
            ))
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::OK);
        let body = json_body(response).await;
        assert_eq!(body["removedId"], "a-000001");
        // trash 边车落盘（必红变异 V2 目标：不迁移则此断言红）。
        let trash_text = tokio::fs::read_to_string(
            base.join("story")
                .join("runtime")
                .join("chapter-0001.annotation-trash.json"),
        )
        .await
        .unwrap();
        assert!(trash_text.contains("a-000001"), "trash 边车必须有条目");
        assert!(trash_text.contains("trashedAt"));
        let response = app(runtime_for(dir.path()))
            .oneshot(request(
                "GET",
                "/api/v1/books/b1/chapters/1/annotations/trash",
                None,
            ))
            .await
            .unwrap();
        let body = json_body(response).await;
        assert_eq!(body["revision"], 1);
        assert_eq!(body["items"].as_array().unwrap().len(), 1);
        assert_eq!(body["items"][0]["item"]["id"], "a-000001");
        assert_eq!(body["items"][0]["item"]["status"], "resolved");

        let response = app(runtime_for(dir.path()))
            .oneshot(request(
                "POST",
                "/api/v1/books/b1/chapters/1/annotations/trash/a-000001/restore",
                Some("{}"),
            ))
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::OK);
        let body = json_body(response).await;
        assert_eq!(body["restoredId"], "a-000001");
        // 回复三步（+3）+PATCH 解决（+1）+DELETE 迁站（+1）→ 恢复后 rev 7。
        assert_eq!(body["revision"], 7);
        assert_eq!(body["item"]["status"], "resolved");
        let response = app(runtime_for(dir.path()))
            .oneshot(request(
                "GET",
                "/api/v1/books/b1/chapters/1/annotations/trash",
                None,
            ))
            .await
            .unwrap();
        let body = json_body(response).await;
        assert_eq!(body["revision"], 2);
        assert_eq!(body["items"].as_array().unwrap().len(), 0);

        // ── 恢复不覆盖：撞现存 id → 409 一个不移（必红变异 V3 目标）──
        let response = app(runtime_for(dir.path()))
            .oneshot(request(
                "DELETE",
                "/api/v1/books/b1/chapters/1/annotations/a-000001",
                None,
            ))
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::OK);
        // 现实场景：书从备份回写产生同 id 批注（直写边车夹具）。
        std::fs::write(
            base.join("story")
                .join("runtime")
                .join("chapter-0001.annotations.json"),
            r##"{"version":1,"revision":9,"chapter":1,"items":[{"id":"a-000001","status":"pending","content":"备份回写的同 id 批注","anchor":{"quote":"林动睁开双眼","prefix":"","suffix":"","start":10,"end":16},"basedOnHash":"0123456789abcdef","createdAt":"2026-12-07T00:00:00.000Z","resolvedAt":null,"resolution":null,"replies":[]}]}"##,
        )
        .unwrap();
        let response = app(runtime_for(dir.path()))
            .oneshot(request(
                "POST",
                "/api/v1/books/b1/chapters/1/annotations/trash/a-000001/restore",
                Some("{}"),
            ))
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::CONFLICT);
        let body = json_body(response).await;
        assert_eq!(body["code"], "ANNOTATION_TRASH_RESTORE_CONFLICT");
        assert_eq!(body["error"], "Annotation a-000001 already exists");
        // 一个不移：trash 仍有条目；现存批注未被覆盖。
        let response = app(runtime_for(dir.path()))
            .oneshot(request(
                "GET",
                "/api/v1/books/b1/chapters/1/annotations/trash",
                None,
            ))
            .await
            .unwrap();
        assert_eq!(
            json_body(response).await["items"].as_array().unwrap().len(),
            1
        );
        let response = app(runtime_for(dir.path()))
            .oneshot(request(
                "GET",
                "/api/v1/books/b1/chapters/1/annotations",
                None,
            ))
            .await
            .unwrap();
        assert_eq!(
            json_body(response).await["items"][0]["content"],
            "备份回写的同 id 批注"
        );

        // ── trash 单项清除/清空 + 404 同文 ─────────────────────
        let response = app(runtime_for(dir.path()))
            .oneshot(request(
                "DELETE",
                "/api/v1/books/b1/chapters/1/annotations/trash/a-000001",
                None,
            ))
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::OK);
        let response = app(runtime_for(dir.path()))
            .oneshot(request(
                "DELETE",
                "/api/v1/books/b1/chapters/1/annotations/trash/a-000001",
                None,
            ))
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::NOT_FOUND);
        assert_eq!(
            json_body(response).await["error"],
            "Trashed annotation a-000001 not found"
        );

        for _ in 0..2 {
            let response = app(runtime_for(dir.path()))
                .oneshot(request(
                    "POST",
                    "/api/v1/books/b1/chapters/1/annotations",
                    Some(create),
                ))
                .await
                .unwrap();
            assert_eq!(response.status(), StatusCode::CREATED);
            // trash 已清、现存集不定 → 刚建的那条的 id 从响应取（编号可能重新起步）。
            let created_id = json_body(response).await["item"]["id"]
                .as_str()
                .unwrap()
                .to_string();
            let path = format!("/api/v1/books/b1/chapters/1/annotations/{created_id}");
            let response = app(runtime_for(dir.path()))
                .oneshot(request("DELETE", path.as_str(), None))
                .await
                .unwrap();
            assert_eq!(response.status(), StatusCode::OK);
        }
        // 「备份回写」残留条目此时仍在列表（上轮循环只删新建条目）——清掉它，
        // 让后面的 fuzzy 用例 items[0] 恰为模糊夹具批注。
        let response = app(runtime_for(dir.path()))
            .oneshot(request(
                "DELETE",
                "/api/v1/books/b1/chapters/1/annotations/a-000001",
                None,
            ))
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::OK);
        let response = app(runtime_for(dir.path()))
            .oneshot(request(
                "POST",
                "/api/v1/books/b1/chapters/1/annotations/trash/purge",
                Some("{}"),
            ))
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::OK);
        let body = json_body(response).await;
        // 循环两删 + 备份残留一删 = trash 三条。
        assert_eq!(body["purgedCount"], 3);
        let response = app(runtime_for(dir.path()))
            .oneshot(request(
                "GET",
                "/api/v1/books/b1/chapters/1/annotations/trash",
                None,
            ))
            .await
            .unwrap();
        assert_eq!(
            json_body(response).await["items"].as_array().unwrap().len(),
            0
        );

        // ── 模糊重定位可选：默认 fuzzy；?fuzzy=0 → missing ────────
        let fuzzy_create = r##"{"content":"指向夜色的模糊锚","quote":"远处的灯火在夜色里明明灭灭摇曳","prefix":"","suffix":"","start":14,"end":29}"##;
        let response = app(runtime_for(dir.path()))
            .oneshot(request(
                "POST",
                "/api/v1/books/b1/chapters/1/annotations",
                Some(fuzzy_create),
            ))
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::CREATED);
        std::fs::write(
            base.join("chapters").join("0001_风起.md"),
            "# 第1章 风起\n\n城睡了。远处的灯火在夜色里明明灭亮着。",
        )
        .unwrap();
        let response = app(runtime_for(dir.path()))
            .oneshot(request(
                "GET",
                "/api/v1/books/b1/chapters/1/annotations",
                None,
            ))
            .await
            .unwrap();
        let body = json_body(response).await;
        assert_eq!(body["items"][0]["location"]["status"], "fuzzy");
        assert_eq!(body["items"][0]["location"]["start"], 14);
        let response = app(runtime_for(dir.path()))
            .oneshot(request(
                "GET",
                "/api/v1/books/b1/chapters/1/annotations?fuzzy=0",
                None,
            ))
            .await
            .unwrap();
        let body = json_body(response).await;
        assert_eq!(body["items"][0]["location"]["status"], "missing");
        assert_eq!(body["items"][0]["location"]["start"], 14);
    }

    /// R104 批一/1805 号：定稿重开影响清单活体（TS chapter-impact 同水位
    /// 镜像）——预览 400/404/纯润色/高影响五类（验收原样）、入口拦截落
    /// 未处理清单 + 已知悉消项持久化（重读文件）、approved 定稿被替换的
    /// 「已被替换的定稿」标签边车与 workspace 徽标。
    #[tokio::test]
    async fn impact_preview_route_semantics() {
        let dir = tempfile::tempdir().unwrap();
        fixture(dir.path());
        let base = dir.path().join("books").join("b1");
        std::fs::write(
            base.join("chapters").join("0003_对峙.md"),
            "# 第3章 对峙\n\n林动握着石珠站在崖边。",
        )
        .unwrap();
        std::fs::write(
            base.join("chapters").join("0005_现身.md"),
            "# 第5章 现身\n\n林动亮出石珠。皇室的徽记一闪而过。",
        )
        .unwrap();
        std::fs::write(
            base.join("chapters").join("0007_推进.md"),
            "# 第7章 推进\n\n林动继续赶路。",
        )
        .unwrap();
        std::fs::write(
            base.join("chapters").join("index.json"),
            r#"[{"number":3,"title":"对峙","status":"approved","wordCount":12,"createdAt":"2026-12-08T00:00:00.000Z","updatedAt":"2026-12-08T00:00:00.000Z","auditIssues":[],"lengthWarnings":[]},{"number":5,"title":"现身","status":"approved","wordCount":14,"createdAt":"2026-12-08T00:00:00.000Z","updatedAt":"2026-12-08T00:00:00.000Z","auditIssues":[],"lengthWarnings":[]},{"number":7,"title":"推进","status":"approved","wordCount":11,"createdAt":"2026-12-08T00:00:00.000Z","updatedAt":"2026-12-08T00:00:00.000Z","auditIssues":[],"lengthWarnings":[]}]"#,
        )
        .unwrap();
        std::fs::create_dir_all(base.join("story")).unwrap();
        std::fs::write(
            base.join("story").join("entity_roster.md"),
            "# 实体名册（Entity Roster）\n\n## entity-1\n- name: 林动\n- aliases: 林少爷\n- kind: character\n- registeredAt: 1\n\n## entity-2\n- name: 应欢欢\n- aliases:\n- kind: character\n- registeredAt: 1\n",
        )
        .unwrap();
        std::fs::write(
            base.join("story").join("current_state.md"),
            "# 当前状态\n\n> 当前章节: 5\n\n| 主体 | 关系 / 属性 | 当前事实 | 生效章节 | 失效章节 | 来源章节 |\n| --- | --- | --- | --- | --- | --- |\n| 林动 | 持有 | 石珠 | 5 |  | 5 |\n",
        )
        .unwrap();
        std::fs::write(
            base.join("story").join("pending_hooks.md"),
            "# 伏笔\n\n| hook_id | start_chapter | type | status | last_advanced | expected_payoff | notes |\n| --- | --- | --- | --- | --- | --- | --- |\n| hook-1 | 2 | promise | open | 7 | 石珠之谜 | 上古石珠 |\n",
        )
        .unwrap();
        std::fs::write(
            base.join("story").join("info_gaps.md"),
            "# 信息差账本（Info Gaps）\n\n## gap-1\n- secret: 主角身世\n- knows: 林动\n- readerKnows: false\n- registeredAt: 6\n- keywords: 皇室\n",
        )
        .unwrap();
        std::fs::write(
            base.join("story").join("chapter_summaries.md"),
            "# 章节摘要\n\n| 5 | 现身 | 林动、应欢欢 | 亮出石珠 |  |  | 紧张 | 转折 | 4 | 5 |\n",
        )
        .unwrap();

        // ── 预览 400 双端同文 / 404 ─────────────────────────────
        let response = app(runtime_for(dir.path()))
            .oneshot(request(
                "POST",
                "/api/v1/books/b1/chapters/3/impact-preview",
                Some("{}"),
            ))
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::BAD_REQUEST);
        let body = json_body(response).await;
        assert_eq!(
            body["error"],
            "impact preview requires content or versionId"
        );

        let response = app(runtime_for(dir.path()))
            .oneshot(request(
                "POST",
                "/api/v1/books/b1/chapters/9/impact-preview",
                Some(r#"{"content":"任意"}"#),
            ))
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::NOT_FOUND);
        assert_eq!(json_body(response).await["error"], "Chapter 9 not found.");

        // 纯润色：差集空 → 高影响 false、entries 空放行。
        let response = app(runtime_for(dir.path()))
            .oneshot(request(
                "POST",
                "/api/v1/books/b1/chapters/3/impact-preview",
                Some(r##"{"content":"# 第3章 对峙\n\n林动静静握着石珠站在崖边。"}"##),
            ))
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::OK);
        let body = json_body(response).await;
        assert_eq!(body["result"]["highImpact"], false);
        assert_eq!(body["result"]["entries"].as_array().unwrap().len(), 0);

        // 高影响（验收原样）：林动→应欢欢；五类与检索命中注入。
        let response = app(runtime_for(dir.path()))
            .oneshot(request(
                "POST",
                "/api/v1/books/b1/chapters/3/impact-preview",
                Some(r##"{"content":"# 第3章 对峙\n\n应欢欢握着石珠站在崖边。"}"##),
            ))
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::OK);
        let body = json_body(response).await;
        assert_eq!(body["result"]["highImpact"], true);
        assert_eq!(body["result"]["entityDelta"]["added"][0], "应欢欢");
        assert_eq!(body["result"]["entityDelta"]["removed"][0], "林动");
        let entries = body["result"]["entries"].as_array().unwrap();
        let chapters: Vec<i64> = entries
            .iter()
            .map(|entry| entry["chapter"].as_i64().unwrap())
            .collect();
        assert_eq!(chapters, vec![5, 6, 7]);
        assert_eq!(entries[0]["reasons"][0]["code"], "fact");
        assert_eq!(entries[0]["reasons"][0]["evidence"], "林动 持有 石珠");
        assert_eq!(entries[0]["reasons"][1]["code"], "summary");
        assert_eq!(entries[0]["reasons"][1]["evidence"], "应欢欢");
        assert_eq!(entries[0]["reasons"][2]["code"], "search-hit");
        assert_eq!(entries[1]["reasons"][0]["code"], "fact");
        assert_eq!(entries[2]["reasons"][1]["code"], "hook");
        assert_eq!(entries[2]["reasons"][1]["evidence"], "hook-1");
        assert_eq!(entries[2]["reasons"][2]["code"], "search-hit");

        // ── 入口拦截：保存落 notices + 已知悉消项持久化 ─────────
        let response = app(runtime_for(dir.path()))
            .oneshot(request(
                "PUT",
                "/api/v1/books/b1/chapters/3",
                Some(r##"{"content":"# 第3章 对峙\n\n应欢欢握着石珠站在崖边。"}"##),
            ))
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::OK);

        let response = app(runtime_for(dir.path()))
            .oneshot(request("GET", "/api/v1/books/b1/impact-notices", None))
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::OK);
        let body = json_body(response).await;
        assert_eq!(body["notices"].as_array().unwrap().len(), 1);
        assert_eq!(body["notices"][0]["sourceChapter"], 3);
        assert_eq!(body["notices"][0]["highImpact"], true);
        let entry_chapters: Vec<i64> = body["notices"][0]["entries"]
            .as_array()
            .unwrap()
            .iter()
            .map(|entry| entry["chapter"].as_i64().unwrap())
            .collect();
        assert_eq!(entry_chapters, vec![5, 6, 7]);

        let response = app(runtime_for(dir.path()))
            .oneshot(request(
                "POST",
                "/api/v1/books/b1/impact-notices/acknowledge",
                Some(r#"{"sourceChapter":3}"#),
            ))
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::OK);
        assert_eq!(json_body(response).await["acknowledged"], 1);
        // 消项持久化：重读边车文件确认 notices 已移除。
        let notices_raw = tokio::fs::read_to_string(
            base.join("story")
                .join("runtime")
                .join("impact-notices.json"),
        )
        .await
        .unwrap();
        let notices: Value = serde_json::from_str(&notices_raw).unwrap();
        assert_eq!(notices["notices"].as_array().unwrap().len(), 0);

        // ── approved 定稿被替换：标签边车 + workspace 徽标 ──────
        // （上一节 PUT 已归档一次版本——替换前章状态 approved。）
        let tag_raw = tokio::fs::read_to_string(
            base.join("story")
                .join("runtime")
                .join("chapter-0003.approved-superseded.json"),
        )
        .await
        .unwrap();
        let tag: Value = serde_json::from_str(&tag_raw).unwrap();
        let version_ids = tag["versionIds"].as_array().unwrap();
        assert_eq!(version_ids.len(), 1);

        let response = app(runtime_for(dir.path()))
            .oneshot(request(
                "GET",
                "/api/v1/books/b1/chapters/3/workspace",
                None,
            ))
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::OK);
        let body = json_body(response).await;
        assert_eq!(body["versions"].as_array().unwrap().len(), 1);
        assert_eq!(body["versions"][0]["id"], version_ids[0]);
        assert_eq!(body["versions"][0]["supersededApproved"], true);
    }

    /// 1801 审查轮 F：并发互斥行为级验证（C 修复的自证）——同一 router 两
    /// 并发 POST 同时打（tokio::join），批注域书锁串行化 read-modify-write：
    /// 两响应都 201、id 互异（a-000001/a-000002）、revision 连续 1/2、落盘
    /// 两条都在。无锁形态下并发双方读到同一 revision=0 → id 重复且一条丢失。
    #[tokio::test]
    async fn annotations_concurrent_posts_serialize_via_book_lock() {
        let dir = tempfile::tempdir().unwrap();
        fixture(dir.path());
        let app = app(runtime_for(dir.path()));
        let create = r#"{"content":"并发批注","quote":"林动睁开双眼"}"#;
        let build = || {
            request(
                "POST",
                "/api/v1/books/b1/chapters/1/annotations",
                Some(create),
            )
        };
        let (a, b) = tokio::join!(app.clone().oneshot(build()), app.oneshot(build()));
        assert_eq!(a.unwrap().status(), StatusCode::CREATED);
        assert_eq!(b.unwrap().status(), StatusCode::CREATED);
        let book = dir.path().join("books").join("b1");
        let file: AnnotationFile = serde_json::from_str(
            &tokio::fs::read_to_string(
                book.join("story")
                    .join("runtime")
                    .join(annotations_file_name(1)),
            )
            .await
            .unwrap(),
        )
        .unwrap();
        assert_eq!(file.items.len(), 2, "并发两写都落盘（无丢失）");
        assert_ne!(file.items[0].id, file.items[1].id, "id 互异（无重复分配）");
        assert_eq!(file.revision, 2, "revision 连续递增（串行化）");
        let ids: std::collections::BTreeSet<&str> =
            file.items.iter().map(|item| item.id.as_str()).collect();
        assert_eq!(ids.len(), 2);
    }

    /// R103 批二/1802 号：统一修改候选活体（TS chapter-annotation-candidates
    /// 同水位镜像）——候选读取、逐块采纳（正文替换 + 批注转 adopted + 重定
    /// 基线）、基线 409、忽略、400 上限；LLM 产生面（revise 路由的模型调用）
    /// 由 annotation_candidates_duel 真跑覆盖，此处覆盖确定性面。
    #[tokio::test]
    async fn annotation_candidates_route_semantics() {
        let dir = tempfile::tempdir().unwrap();
        fixture(dir.path());
        let base = dir.path().join("books").join("b1");
        // 三块正文（与 TS 候选测试同源内容/区间：10-16 / 25-38 / 48-54）。
        let content = "# 第1章 风起\n\n林动睁开双眼，望着斑驳的土墙。远处的灯火在夜色里明明灭灭，像是谁也不肯先睡。他握紧了拳头。";
        std::fs::write(base.join("chapters").join("0001_风起.md"), content).unwrap();
        let based_on_hash = crate::utils::editor_draft::editor_baseline_hash(content);
        let runtime_dir = base.join("story").join("runtime");
        std::fs::create_dir_all(&runtime_dir).unwrap();
        let blocks_fixture = |revision: u32| {
            json!({
                "version": 1, "revision": revision, "chapter": 1,
                "basedOnHash": based_on_hash,
                "createdAt": "2026-12-07T00:00:00.000Z",
                "blocks": [
                    {"annotationId": "a-000001", "summary": "开场节奏放缓一拍", "find": "林动睁开双眼", "replace": "林动猛然睁开双眼", "findStart": 10, "findEnd": 16, "status": "pending"},
                    {"annotationId": "a-000002", "summary": "灯火描写精简", "find": "远处的灯火在夜色里明明灭灭", "replace": "远处的灯火在夜色里忽明忽暗", "findStart": 25, "findEnd": 38, "status": "pending"},
                    {"annotationId": "a-000003", "summary": "结尾动作加层次", "find": "他握紧了拳头", "replace": "他缓缓握紧了拳头", "findStart": 48, "findEnd": 54, "status": "pending"},
                ],
            })
        };
        let annotations_fixture = |revision: u32| {
            json!({
                "version": 1, "revision": revision, "chapter": 1,
                "items": [
                    {"id": "a-000001", "status": "pending", "content": "批注1", "anchor": {"quote": "林动睁开双眼", "prefix": "", "suffix": "", "start": 10, "end": 16}, "basedOnHash": based_on_hash, "createdAt": "2026-12-07T00:00:00.000Z", "resolvedAt": null, "resolution": null},
                    {"id": "a-000002", "status": "pending", "content": "批注2", "anchor": {"quote": "远处的灯火在夜色里明明灭灭", "prefix": "", "suffix": "", "start": 25, "end": 38}, "basedOnHash": based_on_hash, "createdAt": "2026-12-07T00:00:00.000Z", "resolvedAt": null, "resolution": null},
                    {"id": "a-000003", "status": "pending", "content": "批注3", "anchor": {"quote": "他握紧了拳头", "prefix": "", "suffix": "", "start": 48, "end": 54}, "basedOnHash": based_on_hash, "createdAt": "2026-12-07T00:00:00.000Z", "resolvedAt": null, "resolution": null},
                ],
            })
        };
        std::fs::write(
            runtime_dir.join("chapter-0001.annotations.json"),
            serde_json::to_string(&annotations_fixture(3)).unwrap(),
        )
        .unwrap();
        std::fs::write(
            runtime_dir.join("chapter-0001.annotation-candidates.json"),
            serde_json::to_string(&blocks_fixture(1)).unwrap(),
        )
        .unwrap();
        // 第 2 章：章存在、无批注无候选（空态与 revise 400 面）。
        std::fs::write(
            base.join("chapters").join("0002_第二.md"),
            "# 第2章\n\n正文。",
        )
        .unwrap();

        // ① 候选空态：章存在无候选文件 → 默认形态；章缺失 → 404。
        let response = app(runtime_for(dir.path()))
            .oneshot(request(
                "GET",
                "/api/v1/books/b1/chapters/2/annotations/candidates",
                None,
            ))
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::OK);
        let body = json_body(response).await;
        assert_eq!(body["revision"], 0);
        assert_eq!(body["basedOnHash"], "");
        assert_eq!(body["contentStale"], false);
        let response = app(runtime_for(dir.path()))
            .oneshot(request(
                "GET",
                "/api/v1/books/b1/chapters/7/annotations/candidates",
                None,
            ))
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::NOT_FOUND);

        // ② revise 无未决批注 → 400（双端同文）。
        let response = app(runtime_for(dir.path()))
            .oneshot(request(
                "POST",
                "/api/v1/books/b1/chapters/2/annotations/revise",
                Some("{}"),
            ))
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::BAD_REQUEST);
        assert_eq!(
            json_body(response).await["error"],
            "no pending annotations to revise"
        );

        // ③ revise 超 100 条未决 → 400（双端同文；不触 LLM）。
        let overflow_items: Vec<Value> = (0..101)
            .map(|index| {
                json!({
                    "id": format!("a-{index:06}"), "status": "pending",
                    "content": "批注", "anchor": {"quote": "林动", "prefix": "", "suffix": "", "start": 10, "end": 12},
                    "basedOnHash": based_on_hash, "createdAt": "2026-12-07T00:00:00.000Z",
                    "resolvedAt": null, "resolution": null,
                })
            })
            .collect();
        std::fs::write(
            runtime_dir.join("chapter-0002.annotations.json"),
            serde_json::to_string(
                &json!({"version": 1, "revision": 101, "chapter": 2, "items": overflow_items}),
            )
            .unwrap(),
        )
        .unwrap();
        let response = app(runtime_for(dir.path()))
            .oneshot(request(
                "POST",
                "/api/v1/books/b1/chapters/2/annotations/revise",
                Some("{}"),
            ))
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::BAD_REQUEST);
        assert_eq!(
            json_body(response).await["error"],
            "annotation revise supports at most 100 pending annotations per call"
        );

        // ④ 采纳中段块（a-000002，replace 与 find 等长 → delta=0 不平移）。
        let response = app(runtime_for(dir.path()))
            .oneshot(request(
                "POST",
                "/api/v1/books/b1/chapters/1/annotations/candidates/a-000002/adopt",
                Some("{}"),
            ))
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::OK);
        let body = json_body(response).await;
        assert_eq!(body["ok"], true);
        assert_eq!(body["annotationId"], "a-000002");
        assert_eq!(body["revision"], 4);
        assert_eq!(body["candidatesRevision"], 2);
        let after_first =
            content.replace("远处的灯火在夜色里明明灭灭", "远处的灯火在夜色里忽明忽暗");
        assert_eq!(body["content"], after_first);
        // 盘上真被替换（事务补尾换行）。
        assert_eq!(
            tokio::fs::read_to_string(base.join("chapters").join("0001_风起.md"))
                .await
                .unwrap(),
            format!("{after_first}\n")
        );
        // 批注转已解决（resolution.mode="adopted"），其余仍 pending。
        let response = app(runtime_for(dir.path()))
            .oneshot(request(
                "GET",
                "/api/v1/books/b1/chapters/1/annotations",
                None,
            ))
            .await
            .unwrap();
        let body = json_body(response).await;
        assert_eq!(body["items"][1]["id"], "a-000002");
        assert_eq!(body["items"][1]["status"], "resolved");
        assert_eq!(body["items"][1]["resolution"]["mode"], "adopted");
        assert_eq!(body["items"][0]["status"], "pending");
        assert_eq!(body["items"][2]["status"], "pending");
        // 候选重定基线：basedOnHash=盘上新正文指纹（含补尾换行）、contentStale
        // false、其余 pending 块区间不变（delta=0）。
        let response = app(runtime_for(dir.path()))
            .oneshot(request(
                "GET",
                "/api/v1/books/b1/chapters/1/annotations/candidates",
                None,
            ))
            .await
            .unwrap();
        let body = json_body(response).await;
        assert_eq!(body["revision"], 2);
        assert_eq!(body["contentStale"], false);
        assert_eq!(
            body["basedOnHash"],
            crate::utils::editor_draft::editor_baseline_hash(&format!("{after_first}\n"))
        );
        assert_eq!(body["blocks"][2]["findStart"], 48);
        assert_eq!(body["blocks"][2]["findEnd"], 54);

        // ⑤ 采纳首块（a-000001，replace 比 find 长 2 → 后块区间 +2）。
        let response = app(runtime_for(dir.path()))
            .oneshot(request(
                "POST",
                "/api/v1/books/b1/chapters/1/annotations/candidates/a-000001/adopt",
                Some("{}"),
            ))
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::OK);
        let response = app(runtime_for(dir.path()))
            .oneshot(request(
                "GET",
                "/api/v1/books/b1/chapters/1/annotations/candidates",
                None,
            ))
            .await
            .unwrap();
        let body = json_body(response).await;
        assert_eq!(body["blocks"][2]["findStart"], 50, "正 delta 平移");
        assert_eq!(body["blocks"][2]["findEnd"], 56);

        // ⑥ 采纳尾块（三块全采纳=「三个可独立采纳的块」验收）。
        let response = app(runtime_for(dir.path()))
            .oneshot(request(
                "POST",
                "/api/v1/books/b1/chapters/1/annotations/candidates/a-000003/adopt",
                Some("{}"),
            ))
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::OK);
        let final_content = content
            .replace("远处的灯火在夜色里明明灭灭", "远处的灯火在夜色里忽明忽暗")
            .replace("林动睁开双眼", "林动猛然睁开双眼")
            .replace("他握紧了拳头", "他缓缓握紧了拳头");
        assert_eq!(
            tokio::fs::read_to_string(base.join("chapters").join("0001_风起.md"))
                .await
                .unwrap(),
            format!("{final_content}\n")
        );
        // 章替换事务留版本归档（versionSource=revision 的 id 段）。
        let versions_dir = base.join("chapters").join(".versions").join("0001");
        let mut names: Vec<String> = Vec::new();
        let mut entries = tokio::fs::read_dir(&versions_dir).await.unwrap();
        while let Some(entry) = entries.next_entry().await.unwrap() {
            names.push(entry.file_name().to_string_lossy().into_owned());
        }
        assert!(
            names.iter().any(|name| name.contains("_revision_")),
            "采纳须走 chapter-replace 事务留版本归档：{names:?}"
        );
        // ⑦ 已采纳块重复采纳 → 404（块已不在 pending）。
        let response = app(runtime_for(dir.path()))
            .oneshot(request(
                "POST",
                "/api/v1/books/b1/chapters/1/annotations/candidates/a-000002/adopt",
                Some("{}"),
            ))
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::NOT_FOUND);

        // ⑧ 外部改动正文后采纳 → 409 ANNOTATION_CANDIDATE_BASELINE_CONFLICT
        // （必红变异目标：去掉文件级基线校验时本步采纳会错误成功）。重置
        // 夹具到三块 pending。
        std::fs::write(base.join("chapters").join("0001_风起.md"), content).unwrap();
        std::fs::write(
            runtime_dir.join("chapter-0001.annotations.json"),
            serde_json::to_string(&annotations_fixture(3)).unwrap(),
        )
        .unwrap();
        std::fs::write(
            runtime_dir.join("chapter-0001.annotation-candidates.json"),
            serde_json::to_string(&blocks_fixture(1)).unwrap(),
        )
        .unwrap();
        let drifted = format!("{content}他望着窗外。");
        std::fs::write(base.join("chapters").join("0001_风起.md"), &drifted).unwrap();
        let response = app(runtime_for(dir.path()))
            .oneshot(request(
                "POST",
                "/api/v1/books/b1/chapters/1/annotations/candidates/a-000001/adopt",
                Some("{}"),
            ))
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::CONFLICT);
        let body = json_body(response).await;
        assert_eq!(body["code"], "ANNOTATION_CANDIDATE_BASELINE_CONFLICT");
        assert_eq!(body["basedOnHash"], based_on_hash);
        // 正文与批注均未被改动。
        assert_eq!(
            tokio::fs::read_to_string(base.join("chapters").join("0001_风起.md"))
                .await
                .unwrap(),
            drifted
        );
        let response = app(runtime_for(dir.path()))
            .oneshot(request(
                "GET",
                "/api/v1/books/b1/chapters/1/annotations",
                None,
            ))
            .await
            .unwrap();
        let body = json_body(response).await;
        assert!(
            body["items"]
                .as_array()
                .unwrap()
                .iter()
                .all(|item| item["status"] == "pending"),
            "409 后批注不被改动"
        );

        // ⑨ 无候选文件 adopt → 404；块缺失 → 404；dismiss 忽略后批注仍
        // pending；重复 dismiss → 404。
        std::fs::write(base.join("chapters").join("0001_风起.md"), content).unwrap();
        std::fs::remove_file(runtime_dir.join("chapter-0001.annotation-candidates.json")).unwrap();
        let response = app(runtime_for(dir.path()))
            .oneshot(request(
                "POST",
                "/api/v1/books/b1/chapters/1/annotations/candidates/a-000001/adopt",
                Some("{}"),
            ))
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::NOT_FOUND);
        assert_eq!(
            json_body(response).await["error"],
            "annotation candidates not found"
        );
        std::fs::write(
            runtime_dir.join("chapter-0001.annotation-candidates.json"),
            serde_json::to_string(&blocks_fixture(1)).unwrap(),
        )
        .unwrap();
        let response = app(runtime_for(dir.path()))
            .oneshot(request(
                "POST",
                "/api/v1/books/b1/chapters/1/annotations/candidates/a-000009/adopt",
                Some("{}"),
            ))
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::NOT_FOUND);
        assert_eq!(
            json_body(response).await["error"],
            "Candidate block for annotation a-000009 not found"
        );
        let response = app(runtime_for(dir.path()))
            .oneshot(request(
                "POST",
                "/api/v1/books/b1/chapters/1/annotations/candidates/a-000003/dismiss",
                Some("{}"),
            ))
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::OK);
        let body = json_body(response).await;
        assert_eq!(body["ok"], true);
        assert_eq!(body["candidatesRevision"], 2);
        let response = app(runtime_for(dir.path()))
            .oneshot(request(
                "GET",
                "/api/v1/books/b1/chapters/1/annotations/candidates",
                None,
            ))
            .await
            .unwrap();
        let body = json_body(response).await;
        assert_eq!(body["blocks"][2]["status"], "dismissed");
        let response = app(runtime_for(dir.path()))
            .oneshot(request(
                "GET",
                "/api/v1/books/b1/chapters/1/annotations",
                None,
            ))
            .await
            .unwrap();
        let body = json_body(response).await;
        assert_eq!(body["items"][2]["status"], "pending", "忽略不触批注");
        let response = app(runtime_for(dir.path()))
            .oneshot(request(
                "POST",
                "/api/v1/books/b1/chapters/1/annotations/candidates/a-000003/dismiss",
                Some("{}"),
            ))
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::NOT_FOUND);
    }

    /// 1801 审查轮 F 补强：锁语义确定性测试（竞态行为测试受调度支配不稳定
    /// 咬——变异三连绿即证；锁本身互斥面在此用 try_lock 确定性锁定：同书
    /// 互斥、异书并行）。
    #[tokio::test]
    async fn annotation_book_lock_is_per_book_exclusive() {
        let held = acquire_annotation_lock("bx").await;
        let guard = held.lock().await;
        // 同书：try_lock 必失败（已被 g1 持有）。
        let same = acquire_annotation_lock("bx").await;
        assert!(same.try_lock().is_err(), "同书锁应互斥");
        // 异书：try_lock 必成功（不同文件域不互斥）。
        let other = acquire_annotation_lock("by").await;
        let _other_guard = other.try_lock().expect("异书锁应可并行持有");
        drop(guard);
        // 释放后同书可再持有。
        let _re = same.try_lock().expect("释放后同书应可持有");
    }

    async fn json_body(response: axum::http::Response<axum::body::Body>) -> Value {
        let bytes = axum::body::to_bytes(response.into_body(), 1 << 20)
            .await
            .unwrap();
        serde_json::from_slice(&bytes).unwrap()
    }

    /// 1681 号：源一致性拒绝——export-save 对「索引列 2 章、盘上缺第 2 章」的书
    /// 回 409 + CHAPTER_EXPORT_SOURCE_MISMATCH（TS server.ts 8907 行同形；修前
    /// 落盘残本且 200）。
    #[tokio::test]
    async fn export_save_source_mismatch_returns_409_with_code_and_details() {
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
            .oneshot(request(
                "POST",
                "/api/v1/books/b1/export-save",
                Some(r#"{"format":"txt"}"#),
            ))
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::CONFLICT);
        let parsed = json_body(response).await;
        assert_eq!(parsed["code"], "CHAPTER_EXPORT_SOURCE_MISMATCH");
        assert_eq!(
            parsed["details"]["missingChapterNumbers"],
            serde_json::json!([2])
        );
    }

    #[tokio::test]
    async fn list_books_returns_summary_with_chapters_written() {
        let dir = tempfile::tempdir().unwrap();
        fixture(dir.path());
        let response = app(runtime_for(dir.path()))
            .oneshot(request("GET", "/api/v1/books", None))
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::OK);
        let parsed = json_body(response).await;
        let books = parsed["books"].as_array().unwrap();
        assert_eq!(books.len(), 1);
        assert_eq!(books[0]["id"], "b1");
        assert_eq!(books[0]["chaptersWritten"], 1);
    }

    /// R58/1676 号：删书不得越过 books 根。`:id` 里的 `%2F` 解码后是路径分隔符——
    /// `books/<id>` 拼上 `../victim` 就是 books 根之外的同级目录。
    #[tokio::test]
    async fn delete_book_refuses_ids_that_escape_the_books_root() {
        let dir = tempfile::tempdir().unwrap();
        fixture(dir.path());
        std::fs::create_dir_all(dir.path().join("victim")).unwrap();
        std::fs::write(dir.path().join("victim").join("keep.txt"), "keep").unwrap();
        for id in ["..%2Fvictim", "..", "%2Fetc"] {
            let response = app(runtime_for(dir.path()))
                .oneshot(request("DELETE", &format!("/api/v1/books/{id}"), None))
                .await
                .unwrap();
            let body = json_body(response).await;
            eprintln!("[probe] DELETE /api/v1/books/{id} -> {}", body);
            assert!(
                dir.path().join("victim").join("keep.txt").is_file(),
                "id={id}：books 根之外的目录被动了"
            );
            assert!(dir
                .path()
                .join("books")
                .join("b1")
                .join("book.json")
                .is_file());
        }
    }

    /// R58/1676 号：删书不硬删——整个书目录（含章级回收站里的东西）进项目级回收站
    /// `{root}/.trash/books/{id}--{ts}/`。书已不在时照旧回 ok，不多出回收站条目。
    #[tokio::test]
    async fn delete_book_moves_the_book_into_the_project_trash() {
        let dir = tempfile::tempdir().unwrap();
        fixture(dir.path());
        let chapter = "# 第1章 风起\n\n林动睁开双眼。";
        let chapter_trash = dir
            .path()
            .join("books")
            .join("b1")
            .join("chapters")
            .join(".trash");
        std::fs::create_dir_all(&chapter_trash).unwrap();
        std::fs::write(chapter_trash.join("0000_old.md"), "old").unwrap();
        let response = app(runtime_for(dir.path()))
            .oneshot(request("DELETE", "/api/v1/books/b1", None))
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::OK);
        assert_eq!(
            json_body(response).await,
            json!({ "ok": true, "bookId": "b1" })
        );

        let trash = dir.path().join(".trash").join("books");
        let entries: Vec<String> = std::fs::read_dir(&trash)
            .unwrap()
            .flatten()
            .map(|entry| entry.file_name().to_string_lossy().into_owned())
            .collect();
        assert_eq!(entries.len(), 1, "{entries:?}");
        assert!(entries[0].starts_with("b1--"), "{}", entries[0]);
        let trashed = trash.join(&entries[0]);
        assert!(trashed.join("book.json").is_file());
        assert_eq!(
            std::fs::read_to_string(trashed.join("chapters").join("0001_风起.md")).unwrap(),
            chapter
        );
        assert!(trashed
            .join("chapters")
            .join(".trash")
            .join("0000_old.md")
            .is_file());
        assert!(!dir.path().join("books").join("b1").exists());

        let again = app(runtime_for(dir.path()))
            .oneshot(request("DELETE", "/api/v1/books/b1", None))
            .await
            .unwrap();
        assert_eq!(again.status(), StatusCode::OK);
        assert_eq!(std::fs::read_dir(&trash).unwrap().count(), 1);
    }

    /// R58/1676 号：结构操作存下的版本（`{ts}_structure_{uuid}`）读得到、恢复得回去。
    /// 此前版本 id 的正则里没有 `structure`——列表把它滤掉，恢复回 404。
    #[tokio::test]
    async fn structure_source_versions_are_restorable() {
        let dir = tempfile::tempdir().unwrap();
        fixture(dir.path());
        let id = "1700000000000_structure_550e8400-e29b-41d4-a716-446655440000";
        let versions = dir
            .path()
            .join("books")
            .join("b1")
            .join("chapters")
            .join(".versions")
            .join("0001");
        std::fs::create_dir_all(&versions).unwrap();
        let before_split = "# 第1章 风起\n\n拆分前的原文。";
        std::fs::write(versions.join(format!("{id}.md")), before_split).unwrap();

        let read = app(runtime_for(dir.path()))
            .oneshot(request(
                "GET",
                &format!("/api/v1/books/b1/chapters/1/versions/{id}"),
                None,
            ))
            .await
            .unwrap();
        assert_eq!(read.status(), StatusCode::OK);
        assert!(json_body(read).await.to_string().contains("拆分前的原文"));

        let restored = app(runtime_for(dir.path()))
            .oneshot(request(
                "POST",
                &format!("/api/v1/books/b1/chapters/1/versions/{id}/restore"),
                Some("{}"),
            ))
            .await
            .unwrap();
        let restored_status = restored.status();
        let restored_body = json_body(restored).await;
        assert_eq!(restored_status, StatusCode::OK, "{restored_body}");
        // 替换事务落盘时补齐结尾换行（既有行为）。
        assert_eq!(
            std::fs::read_to_string(
                dir.path()
                    .join("books")
                    .join("b1")
                    .join("chapters")
                    .join("0001_风起.md")
            )
            .unwrap(),
            format!("{before_split}\n")
        );
    }

    #[tokio::test]
    async fn book_detail_returns_book_chapters_next() {
        let dir = tempfile::tempdir().unwrap();
        fixture(dir.path());
        let response = app(runtime_for(dir.path()))
            .oneshot(request("GET", "/api/v1/books/b1", None))
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::OK);
        let parsed = json_body(response).await;
        assert_eq!(parsed["book"]["id"], "b1");
        assert_eq!(parsed["nextChapter"], 2);
        assert!(!parsed["chapters"].as_array().unwrap().is_empty());

        let missing = app(runtime_for(dir.path()))
            .oneshot(request("GET", "/api/v1/books/ghost", None))
            .await
            .unwrap();
        assert_eq!(missing.status(), StatusCode::NOT_FOUND);
    }

    /// 1780 号：融合读双面语义钉——索引里 `number: 9`（合法 ChapterMeta，其自身
    /// 前缀只到 1）+ 章文件 1/2/3 时，ChapterMeta 面=解析快照 `[9]`，durable 面=
    /// 合并 {1,2,3,9} 的连续前缀 3 → nextChapter 4（若 durable 面错用解析快照
    /// 或仅文件名面都会得到错误值）。
    #[tokio::test]
    async fn book_detail_fused_read_keeps_both_faces_independent() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        fixture(root);
        let book_dir = root.join("books").join("b1");
        // 覆写索引：单条合法 ChapterMeta，number=9（解析成功→ChapterMeta 面=快照）。
        std::fs::write(
            book_dir.join("chapters").join("index.json"),
            r#"[{"number":9,"title":"第九章","status":"ready-for-review","wordCount":100,"createdAt":"2026-12-04T00:00:00.000Z","updatedAt":"2026-12-04T00:00:00.000Z","observations":[],"provenance":"generated"}]"#,
        )
        .unwrap();
        // 章文件 1/2/3（不同命名形态同集合）。
        for (name, _) in [("0001_一.md", ()), ("0002-二.md", ()), ("0003.md", ())] {
            std::fs::write(book_dir.join("chapters").join(name), "# t\n\nb\n").unwrap();
        }

        let response = app(runtime_for(root))
            .oneshot(request("GET", "/api/v1/books/b1", None))
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::OK);
        let parsed = json_body(response).await;
        let chapters = parsed["chapters"].as_array().unwrap();
        assert_eq!(chapters.len(), 1, "ChapterMeta 面=索引解析快照: {parsed}");
        assert_eq!(chapters[0]["number"], 9);
        assert_eq!(
            parsed["nextChapter"], 4,
            "durable 面=合并索引 9 与文件 1/2/3 的连续前缀 3 + 1: {parsed}"
        );
    }

    /// 1780 号：融合读 durable 面的索引编号合并钉——只有索引（无章文件）的书
    /// 也要从索引 `number` 续链（索引面独立于文件面）。
    #[tokio::test]
    async fn book_detail_fused_read_next_follows_index_without_files() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        fixture(root);
        let book_dir = root.join("books").join("b1");
        // 索引两条合法 ChapterMeta（number 1/2），chapters/ 目录无任何章文件。
        std::fs::write(
            book_dir.join("chapters").join("index.json"),
            r#"[{"number":1,"title":"一","status":"ready-for-review","createdAt":"2026-12-04T00:00:00.000Z","updatedAt":"2026-12-04T00:00:00.000Z"},{"number":2,"title":"二","status":"ready-for-review","createdAt":"2026-12-04T00:00:00.000Z","updatedAt":"2026-12-04T00:00:00.000Z"}]"#,
        )
        .unwrap();
        // fixture 预置的章文件移除（isolated 索引面）。
        std::fs::remove_file(book_dir.join("chapters").join("0001_风起.md")).unwrap();

        let response = app(runtime_for(root))
            .oneshot(request("GET", "/api/v1/books/b1", None))
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::OK);
        let parsed = json_body(response).await;
        assert_eq!(parsed["chapters"].as_array().unwrap().len(), 2);
        assert_eq!(
            parsed["nextChapter"], 3,
            "无章文件时 durable 面仍从索引编号续链: {parsed}"
        );
    }

    #[tokio::test]
    async fn update_book_applies_fields_and_persists() {
        let dir = tempfile::tempdir().unwrap();
        fixture(dir.path());
        let response = app(runtime_for(dir.path()))
            .oneshot(request(
                "PUT",
                "/api/v1/books/b1",
                Some(r#"{"chapterWordCount":5000,"status":"paused"}"#),
            ))
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::OK);
        let parsed = json_body(response).await;
        assert_eq!(parsed["ok"], true);
        assert_eq!(parsed["book"]["chapterWordCount"], 5000);
        assert_eq!(parsed["book"]["status"], "paused");
        let raw =
            std::fs::read_to_string(dir.path().join("books").join("b1").join("book.json")).unwrap();
        assert!(raw.contains("\"chapterWordCount\": 5000"));
    }

    #[tokio::test]
    async fn update_book_renames_title_and_rejects_blank() {
        // R118/1811 号：改名面——title 落盘 book.json（id/目录名不变=无幽灵树）；
        // 空串/纯空白 400 同文，盘面不动。
        let dir = tempfile::tempdir().unwrap();
        fixture(dir.path());
        let response = app(runtime_for(dir.path()))
            .oneshot(request(
                "PUT",
                "/api/v1/books/b1",
                Some(r#"{"title":"  镜花新月  "}"#),
            ))
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::OK);
        let parsed = json_body(response).await;
        assert_eq!(parsed["book"]["title"], "镜花新月");
        let raw =
            std::fs::read_to_string(dir.path().join("books").join("b1").join("book.json")).unwrap();
        assert!(raw.contains("镜花新月"));

        let response = app(runtime_for(dir.path()))
            .oneshot(request(
                "PUT",
                "/api/v1/books/b1",
                Some(r#"{"title":"   "}"#),
            ))
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::BAD_REQUEST);
        let parsed = json_body(response).await;
        assert_eq!(parsed["error"], "title must be a non-empty string");
        // 400 后盘面保持新名（未被清空）。
        let raw =
            std::fs::read_to_string(dir.path().join("books").join("b1").join("book.json")).unwrap();
        assert!(raw.contains("镜花新月"));

        // 1813 D2 回归：null / 非字符串 / 不存在书的非法 title 均先于读盘返 400 同文同码。
        for (uri, payload) in [
            ("/api/v1/books/b1", r#"{"title":null}"#),
            ("/api/v1/books/b1", r#"{"title":123}"#),
            ("/api/v1/books/ghost", r#"{"title":""}"#),
        ] {
            let response = app(runtime_for(dir.path()))
                .oneshot(request("PUT", uri, Some(payload)))
                .await
                .unwrap();
            assert_eq!(
                response.status(),
                StatusCode::BAD_REQUEST,
                "uri={uri} payload={payload}"
            );
            let parsed = json_body(response).await;
            assert_eq!(
                parsed["error"], "title must be a non-empty string",
                "uri={uri} payload={payload}"
            );
        }
    }

    #[tokio::test]
    async fn read_chapter_returns_content_and_404s() {
        let dir = tempfile::tempdir().unwrap();
        fixture(dir.path());
        let runtime = runtime_for(dir.path());
        let response = app(runtime)
            .oneshot(request("GET", "/api/v1/books/b1/chapters/1", None))
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::OK);
        let parsed = json_body(response).await;
        assert_eq!(parsed["chapterNumber"], 1);
        assert_eq!(parsed["filename"], "0001_风起.md");
        assert!(parsed["content"].as_str().unwrap().contains("林动"));

        let runtime = runtime_for(dir.path());
        let missing = app(runtime)
            .oneshot(request("GET", "/api/v1/books/b1/chapters/9", None))
            .await
            .unwrap();
        assert_eq!(missing.status(), StatusCode::NOT_FOUND);
        let runtime = runtime_for(dir.path());
        let invalid = app(runtime)
            .oneshot(request("GET", "/api/v1/books/b1/chapters/abc", None))
            .await
            .unwrap();
        assert_eq!(invalid.status(), StatusCode::NOT_FOUND);
    }

    #[tokio::test]
    async fn approve_flips_index_status() {
        let dir = tempfile::tempdir().unwrap();
        fixture(dir.path());
        let state = StateManager::new(dir.path());
        state
            .save_chapter_index(
                "b1",
                &[crate::models::chapter::ChapterMeta {
                    number: 1,
                    title: "风起".into(),
                    status: crate::models::chapter::ChapterStatus::ReadyForReview,
                    word_count: 10,
                    created_at: "".into(),
                    updated_at: "".into(),
                    audit_issues: vec![],
                    volume_id: None,
                    length_warnings: vec![],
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
                }],
            )
            .await
            .unwrap();
        let response = app(runtime_for(dir.path()))
            .oneshot(request("POST", "/api/v1/books/b1/chapters/1/approve", None))
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::OK);
        let parsed = json_body(response).await;
        assert_eq!(parsed["ok"], true);
        assert_eq!(parsed["status"], "approved");
        let index = state.load_chapter_index("b1").await.unwrap();
        assert_eq!(
            index[0].status,
            crate::models::chapter::ChapterStatus::Approved
        );
    }

    #[tokio::test]
    async fn reject_rolls_back_to_previous_snapshot() {
        let dir = tempfile::tempdir().unwrap();
        fixture(dir.path());
        let state = StateManager::new(dir.path());
        let meta = |number: u32| crate::models::chapter::ChapterMeta {
            number,
            title: format!("第{number}章"),
            status: crate::models::chapter::ChapterStatus::ReadyForReview,
            word_count: 10,
            created_at: "".into(),
            updated_at: "".into(),
            audit_issues: vec![],
            volume_id: None,
            length_warnings: vec![],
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
        // 第 1 章快照 + 第 2 章索引/文件。
        let book_dir = dir.path().join("books").join("b1");
        std::fs::write(book_dir.join("story").join("current_state.md"), "状态v1").unwrap();
        std::fs::write(book_dir.join("story").join("pending_hooks.md"), "伏笔v1").unwrap();
        state.snapshot_state("b1", 1).await.unwrap();
        std::fs::write(
            book_dir.join("chapters").join("0002_云涌.md"),
            "# 第2章 云涌\n\n正文二",
        )
        .unwrap();
        std::fs::write(book_dir.join("story").join("current_state.md"), "状态v2").unwrap();
        state
            .save_chapter_index("b1", &[meta(1), meta(2)])
            .await
            .unwrap();

        let response = app(runtime_for(dir.path()))
            .oneshot(request("POST", "/api/v1/books/b1/chapters/2/reject", None))
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::OK);
        let parsed = json_body(response).await;
        assert_eq!(parsed["ok"], true);
        assert_eq!(parsed["rolledBackTo"], 1);
        assert_eq!(parsed["discarded"], serde_json::json!([2]));
        // 第 2 章文件删除，状态回滚到快照。
        assert!(!book_dir.join("chapters").join("0002_云涌.md").exists());
        assert_eq!(
            std::fs::read_to_string(book_dir.join("story").join("current_state.md")).unwrap(),
            "状态v1"
        );
        let index = state.load_chapter_index("b1").await.unwrap();
        assert_eq!(index.len(), 1);

        // 目标缺失 → 404。
        let response = app(runtime_for(dir.path()))
            .oneshot(request("POST", "/api/v1/books/b1/chapters/9/reject", None))
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::NOT_FOUND);
    }

    #[tokio::test]
    async fn truth_endpoints_whitelist_and_legacy() {
        let dir = tempfile::tempdir().unwrap();
        fixture(dir.path());
        let book_dir = dir.path().join("books").join("b1");
        std::fs::write(
            book_dir.join("story").join("pending_hooks.md"),
            "| 伏笔 | 状态 |",
        )
        .unwrap();
        // 新布局：story_bible 变 shim → legacy 标记。
        std::fs::write(
            book_dir
                .join("story")
                .join("outline")
                .join("story_frame.md"),
            "---\nversion: \"1.0\"\nprotagonist:\n  name: 林动\n---\n正文框架",
        )
        .unwrap();
        std::fs::write(book_dir.join("story").join("story_bible.md"), "兼容指针").unwrap();

        let runtime = runtime_for(dir.path());
        let response = app(runtime)
            .oneshot(request("GET", "/api/v1/books/b1/truth", None))
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::OK);
        let parsed = json_body(response).await;
        let files = parsed["files"].as_array().unwrap();
        let names: Vec<&str> = files.iter().map(|f| f["name"].as_str().unwrap()).collect();
        assert!(names.contains(&"pending_hooks.md"));
        assert!(names.contains(&"story_bible.md"));
        assert!(names.contains(&"outline/story_frame.md"));
        let bible = files
            .iter()
            .find(|f| f["name"] == "story_bible.md")
            .unwrap();
        assert_eq!(bible["legacy"], true);

        // 单文件：frontmatter 解析 + legacy。
        let runtime = runtime_for(dir.path());
        let response = app(runtime)
            .oneshot(request(
                "GET",
                "/api/v1/books/b1/truth/outline/story_frame.md",
                None,
            ))
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::OK);
        let parsed = json_body(response).await;
        assert!(parsed["content"].as_str().unwrap().starts_with("---"));
        assert_eq!(parsed["frontmatter"]["protagonist"]["name"], "林动");
        assert_eq!(parsed["body"], "正文框架");

        // 白名单拒绝 → 400；缺文件 → 200 content null。
        let runtime = runtime_for(dir.path());
        let invalid = app(runtime)
            .oneshot(request(
                "GET",
                "/api/v1/books/b1/truth/../../etc/passwd",
                None,
            ))
            .await
            .unwrap();
        assert_eq!(invalid.status(), StatusCode::BAD_REQUEST);
        let runtime = runtime_for(dir.path());
        let missing = app(runtime)
            .oneshot(request(
                "GET",
                "/api/v1/books/b1/truth/pending_hooks2.md",
                None,
            ))
            .await
            .unwrap();
        assert_eq!(missing.status(), StatusCode::BAD_REQUEST);
        let runtime = runtime_for(dir.path());
        let absent = app(runtime)
            .oneshot(request(
                "GET",
                "/api/v1/books/b1/truth/style_guide.md",
                None,
            ))
            .await
            .unwrap();
        assert_eq!(absent.status(), StatusCode::OK);
        let parsed = json_body(absent).await;
        assert!(parsed["content"].is_null());
    }

    /// 181 号 C4-b：timeline 读写面——GET 缺文件/坏载荷 → timeline:null；
    /// PUT 校验（schema + id 唯一 + bookId 匹配）→ 落盘 → GET roundtrip。
    #[tokio::test]
    async fn timeline_get_put_roundtrip_and_validation() {
        let dir = tempfile::tempdir().unwrap();
        fixture(dir.path());

        // 缺文件 → 200 + timeline:null。
        let response = app(runtime_for(dir.path()))
            .oneshot(request("GET", "/api/v1/books/b1/timeline", None))
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::OK);
        let parsed = json_body(response).await;
        assert!(parsed["timeline"].is_null());

        // PUT 合法载荷 → ok；GET roundtrip 保真。
        let payload = json!({
            "version": 1,
            "bookId": "b1",
            "updatedAt": "2026-09-07T00:00:00.000Z",
            "plotlines": [
                { "id": "main", "name": "主线", "cells": [
                    { "chapter": 1, "title": "风起", "note": "主角入场" }
                ]},
                { "id": "side", "name": "支线", "cells": [] }
            ]
        });
        let response = app(runtime_for(dir.path()))
            .oneshot(request(
                "PUT",
                "/api/v1/books/b1/timeline",
                Some(&payload.to_string()),
            ))
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::OK);
        let response = app(runtime_for(dir.path()))
            .oneshot(request("GET", "/api/v1/books/b1/timeline", None))
            .await
            .unwrap();
        let parsed = json_body(response).await;
        assert_eq!(parsed["timeline"]["plotlines"].as_array().unwrap().len(), 2);
        assert_eq!(
            parsed["timeline"]["plotlines"][0]["cells"][0]["title"],
            "风起"
        );

        // 落盘位置 = story/timeline.json。
        assert!(dir.path().join("books/b1/story/timeline.json").exists());

        // id 重复 → 400。
        let dup = json!({
            "version": 1, "bookId": "b1", "updatedAt": "t",
            "plotlines": [
                { "id": "main", "name": "A" },
                { "id": "main", "name": "B" }
            ]
        });
        let response = app(runtime_for(dir.path()))
            .oneshot(request(
                "PUT",
                "/api/v1/books/b1/timeline",
                Some(&dup.to_string()),
            ))
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::BAD_REQUEST);

        // bookId 与路由不符 → 400。
        let mismatch = json!({
            "version": 1, "bookId": "other", "updatedAt": "t", "plotlines": []
        });
        let response = app(runtime_for(dir.path()))
            .oneshot(request(
                "PUT",
                "/api/v1/books/b1/timeline",
                Some(&mismatch.to_string()),
            ))
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::BAD_REQUEST);

        // version != 1 → 400。
        let wrong_version = json!({
            "version": 2, "bookId": "b1", "updatedAt": "t", "plotlines": []
        });
        let response = app(runtime_for(dir.path()))
            .oneshot(request(
                "PUT",
                "/api/v1/books/b1/timeline",
                Some(&wrong_version.to_string()),
            ))
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::BAD_REQUEST);

        // 坏载荷 → 400；随后 GET 回落 null。
        let response = app(runtime_for(dir.path()))
            .oneshot(request(
                "PUT",
                "/api/v1/books/b1/timeline",
                Some("{ not json"),
            ))
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::BAD_REQUEST);
        let response = app(runtime_for(dir.path()))
            .oneshot(request("GET", "/api/v1/books/b1/timeline", None))
            .await
            .unwrap();
        let parsed = json_body(response).await;
        assert!(
            !parsed["timeline"].is_null(),
            "先前 PUT 已合法落盘，GET 应仍可读"
        );
    }

    /// 184 号 C3-b：系列回填 apply/extract 校验面（LLM 前路径）。
    #[tokio::test]
    async fn series_backfill_apply_and_validation() {
        let dir = tempfile::tempdir().unwrap();
        fixture(dir.path());
        let book_dir = dir.path().join("books").join("b1");

        // 未抽取先 apply → 400。
        let response = app(runtime_for(dir.path()))
            .oneshot(request(
                "POST",
                "/api/v1/books/b1/series-backfill/apply",
                Some("{}"),
            ))
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::BAD_REQUEST);

        // extract：缺 sourceBookId → 400；源书不存在 → 400；源=目标 → 400。
        let response = app(runtime_for(dir.path()))
            .oneshot(request(
                "POST",
                "/api/v1/books/b1/series-backfill/extract",
                Some("{}"),
            ))
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::BAD_REQUEST);
        let response = app(runtime_for(dir.path()))
            .oneshot(request(
                "POST",
                "/api/v1/books/b1/series-backfill/extract",
                Some(r#"{"sourceBookId":"ghost"}"#),
            ))
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::BAD_REQUEST);
        let response = app(runtime_for(dir.path()))
            .oneshot(request(
                "POST",
                "/api/v1/books/b1/series-backfill/extract",
                Some(r#"{"sourceBookId":"b1"}"#),
            ))
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::BAD_REQUEST);

        // 手工放一份草稿（模拟抽取产物）→ apply 勾选子集 → series_backfill.md 生成。
        let draft = r#"{
            "version": 1, "bookId": "b1", "sourceBookId": "b1",
            "updatedAt": "2026-09-07T00:00:00.000Z",
            "items": [
                { "id": "it-1", "category": "worldview", "title": "元气体系", "content": "灵气分九品。" },
                { "id": "it-2", "category": "character", "title": "反派", "content": "国师。" }
            ]
        }"#;
        std::fs::create_dir_all(book_dir.join("story")).unwrap();
        std::fs::write(
            book_dir.join("story").join("series_backfill_draft.json"),
            draft,
        )
        .unwrap();
        let response = app(runtime_for(dir.path()))
            .oneshot(request(
                "POST",
                "/api/v1/books/b1/series-backfill/apply",
                Some(r#"{"itemIds":["it-2"]}"#),
            ))
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::OK);
        let md =
            std::fs::read_to_string(book_dir.join("story").join("series_backfill.md")).unwrap();
        assert!(md.contains("反派"));
        assert!(!md.contains("元气体系"), "勾选子集不应包含未选项");

        // 缺省全量。
        let response = app(runtime_for(dir.path()))
            .oneshot(request(
                "POST",
                "/api/v1/books/b1/series-backfill/apply",
                Some("{}"),
            ))
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::OK);
        let md =
            std::fs::read_to_string(book_dir.join("story").join("series_backfill.md")).unwrap();
        assert!(md.contains("元气体系") && md.contains("反派"));

        // 空勾选 → 400。
        let response = app(runtime_for(dir.path()))
            .oneshot(request(
                "POST",
                "/api/v1/books/b1/series-backfill/apply",
                Some(r#"{"itemIds":[]}"#),
            ))
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::BAD_REQUEST);
    }

    #[tokio::test]
    async fn review_mode_get_and_put_roundtrip() {
        let dir = tempfile::tempdir().unwrap();
        fixture(dir.path());
        let runtime = runtime_for(dir.path());
        let response = app(runtime)
            .oneshot(request("GET", "/api/v1/books/b1/chapter-review-mode", None))
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::OK);
        let parsed = json_body(response).await;
        // book 未设 → mode = projectMode = manual。
        assert_eq!(parsed["mode"], "manual");
        assert!(parsed["bookMode"].is_null());
        assert_eq!(parsed["projectMode"], "manual");

        // PUT manual → bookMode 覆盖。
        let runtime = runtime_for(dir.path());
        let response = app(runtime)
            .oneshot(request(
                "PUT",
                "/api/v1/books/b1/chapter-review-mode",
                Some(r#"{"mode":"manual"}"#),
            ))
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::OK);
        let parsed = json_body(response).await;
        assert_eq!(parsed["ok"], true);
        assert_eq!(parsed["bookMode"], "manual");
        let raw =
            std::fs::read_to_string(dir.path().join("books").join("b1").join("book.json")).unwrap();
        assert!(raw.contains("\"reviewMode\": \"manual\""));

        // PUT inherit → 键删除。
        let runtime = runtime_for(dir.path());
        let response = app(runtime)
            .oneshot(request(
                "PUT",
                "/api/v1/books/b1/chapter-review-mode",
                Some(r#"{"mode":"inherit"}"#),
            ))
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::OK);
        let raw =
            std::fs::read_to_string(dir.path().join("books").join("b1").join("book.json")).unwrap();
        assert!(!raw.contains("reviewMode"));
    }

    #[tokio::test]
    async fn timeline_auto_beats_get_and_put_roundtrip() {
        let dir = tempfile::tempdir().unwrap();
        fixture(dir.path());
        let runtime = runtime_for(dir.path());
        let response = app(runtime)
            .oneshot(request("GET", "/api/v1/books/b1/timeline-auto-beats", None))
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::OK);
        let parsed = json_body(response).await;
        // 默认关。
        assert_eq!(parsed["enabled"], false);
        assert!(parsed["bookEnabled"].is_null());

        // PUT true → 落盘 writing.autoTimelineBeats。
        let runtime = runtime_for(dir.path());
        let response = app(runtime)
            .oneshot(request(
                "PUT",
                "/api/v1/books/b1/timeline-auto-beats",
                Some(r#"{"enabled":true}"#),
            ))
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::OK);
        let parsed = json_body(response).await;
        assert_eq!(parsed["enabled"], true);
        let raw =
            std::fs::read_to_string(dir.path().join("books").join("b1").join("book.json")).unwrap();
        assert!(raw.contains("\"autoTimelineBeats\": true"));

        // GET 回读 bookEnabled = true。
        let runtime = runtime_for(dir.path());
        let response = app(runtime)
            .oneshot(request("GET", "/api/v1/books/b1/timeline-auto-beats", None))
            .await
            .unwrap();
        let parsed = json_body(response).await;
        assert_eq!(parsed["enabled"], true);
        assert_eq!(parsed["bookEnabled"], true);

        // PUT false → 键删除（writing 若空整体移除）。
        let runtime = runtime_for(dir.path());
        let response = app(runtime)
            .oneshot(request(
                "PUT",
                "/api/v1/books/b1/timeline-auto-beats",
                Some(r#"{"enabled":false}"#),
            ))
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::OK);
        let raw =
            std::fs::read_to_string(dir.path().join("books").join("b1").join("book.json")).unwrap();
        assert!(!raw.contains("autoTimelineBeats"));
    }

    #[tokio::test]
    async fn timeline_auto_beats_unknown_book_404() {
        let dir = tempfile::tempdir().unwrap();
        fixture(dir.path());
        let runtime = runtime_for(dir.path());
        let response = app(runtime)
            .oneshot(request(
                "GET",
                "/api/v1/books/ghost/timeline-auto-beats",
                None,
            ))
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::NOT_FOUND);
    }

    /// 韧性回归：book.json 为合法 JSON 但非对象根（手编成数组/标量）时，
    /// 配置读写面按「不可解析」落 404，不得 panic 打断连接任务。
    /// （对齐 project_config_routes 非对象根韧性先例。）
    #[tokio::test]
    async fn non_object_book_json_returns_404_not_panic() {
        let dir = tempfile::tempdir().unwrap();
        fixture(dir.path());
        std::fs::write(
            dir.path().join("books").join("b1").join("book.json"),
            "[1,2,3]",
        )
        .unwrap();
        for (method, uri, body) in [
            ("GET", "/api/v1/books/b1/chapter-review-mode", None),
            (
                "PUT",
                "/api/v1/books/b1/chapter-review-mode",
                Some(r#"{ "mode": "manual" }"#),
            ),
            ("GET", "/api/v1/books/b1/timeline-auto-beats", None),
            (
                "PUT",
                "/api/v1/books/b1/timeline-auto-beats",
                Some(r#"{ "enabled": true }"#),
            ),
        ] {
            let response = app(runtime_for(dir.path()))
                .oneshot(request(method, uri, body))
                .await
                .unwrap();
            assert_eq!(
                response.status(),
                StatusCode::NOT_FOUND,
                "{method} {uri} 应 404 而非 panic"
            );
        }
    }

    /// R67/1712：versions stats——全书版本数量/字节/保留计划（共享策略与
    /// golden daily-aggregation 例同水位：同 UTC 日候选留最后一份）。
    #[tokio::test]
    async fn versions_stats_reports_plan_counts_and_bytes() {
        let dir = tempfile::tempdir().unwrap();
        fixture(dir.path());
        let v1 = "1767225601000_manual_00000000-0000-4000-8000-000000000001";
        let v2 = "1767225602000_agent_00000000-0000-4000-8000-000000000002";
        let v3 = "1767312001000_revision_00000000-0000-4000-8000-000000000003";
        let sv = "1767225605000_structure_00000000-0000-4000-8000-000000000004";
        let base = dir
            .path()
            .join("books")
            .join("b1")
            .join("chapters")
            .join(".versions");
        std::fs::create_dir_all(base.join("0001")).unwrap();
        std::fs::create_dir_all(base.join("0002")).unwrap();
        // 字节面夹具：UTF-8 中文=3 字节/字。
        std::fs::write(base.join("0001").join(format!("{v1}.md")), "正文一").unwrap();
        std::fs::write(base.join("0001").join(format!("{v2}.md")), "正文二字数多").unwrap();
        std::fs::write(base.join("0001").join(format!("{v3}.md")), "次日版本").unwrap();
        std::fs::write(base.join("0002").join(format!("{sv}.md")), "结构存档").unwrap();

        let response = app(runtime_for(dir.path()))
            .oneshot(request(
                "GET",
                "/api/v1/books/b1/versions/stats?keepRecent=1&maxPerChapter=4&minKeepPerChapter=1",
                None,
            ))
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::OK);
        let body = json_body(response).await;
        assert_eq!(body["bookId"], "b1");
        assert_eq!(body["params"]["keepRecent"], 1);
        let chapters = body["chapters"].as_array().unwrap();
        assert_eq!(chapters.len(), 2);
        // 第1章：asc=[v1,v2,v3]，recent1={v3}，候选 {v1,v2} 同日 keeper=v2 → delete=[v1]。
        assert_eq!(chapters[0]["chapterNumber"], 1);
        assert_eq!(chapters[0]["versionCount"], 3);
        assert_eq!(chapters[0]["bytes"], 9 + 18 + 12);
        assert_eq!(chapters[0]["deleteIds"], json!([v1]));
        assert_eq!(chapters[0]["deletableBytes"], 9);
        // 第2章：单份 structure 全留。
        assert_eq!(chapters[1]["chapterNumber"], 2);
        assert_eq!(chapters[1]["deleteIds"], json!([]));
        assert_eq!(chapters[1]["bytes"], 12);
        assert_eq!(
            body["totals"],
            json!({
                "versionCount": 4,
                "totalBytes": 51,
                "keepCount": 3,
                "deleteCount": 1,
                "deletableBytes": 9,
            })
        );
        // dry-run 确定性：同输入再打一次，响应逐字一致。
        let again = app(runtime_for(dir.path()))
            .oneshot(request(
                "GET",
                "/api/v1/books/b1/versions/stats?keepRecent=1&maxPerChapter=4&minKeepPerChapter=1",
                None,
            ))
            .await
            .unwrap();
        assert_eq!(json_body(again).await, body);
    }

    /// R67/1712：prune 恒 dry-run——executed:false + reason，deleteIds 只在
    /// 计划里，盘上文件一个不动（存量书零行为变化）。
    #[tokio::test]
    async fn versions_prune_reports_without_deleting() {
        let dir = tempfile::tempdir().unwrap();
        fixture(dir.path());
        let v1 = "1767225601000_manual_00000000-0000-4000-8000-000000000001";
        let v2 = "1767225602000_agent_00000000-0000-4000-8000-000000000002";
        let v3 = "1767312001000_revision_00000000-0000-4000-8000-000000000003";
        let base = dir
            .path()
            .join("books")
            .join("b1")
            .join("chapters")
            .join(".versions")
            .join("0001");
        std::fs::create_dir_all(&base).unwrap();
        for (id, content) in [(v1, "正文一"), (v2, "正文二字数多"), (v3, "次日版本")] {
            std::fs::write(base.join(format!("{id}.md")), content).unwrap();
        }

        let response = app(runtime_for(dir.path()))
            .oneshot(request(
                "POST",
                "/api/v1/books/b1/versions/prune",
                Some(r#"{"keepRecent":1,"maxPerChapter":4,"minKeepPerChapter":1}"#),
            ))
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::OK);
        let body = json_body(response).await;
        assert_eq!(body["executed"], false);
        assert_eq!(
            body["reason"],
            "first version reports only; no versions are deleted"
        );
        assert_eq!(body["chapters"][0]["deleteIds"], json!([v1]));
        for id in [v1, v2, v3] {
            assert!(
                base.join(format!("{id}.md")).exists(),
                "dry-run 不得删 {id}"
            );
        }
    }

    /// R67/1712：参数缺/非法 → 400，消息与 TS 逐字同文；三全缺按校验顺序
    /// 落 minKeep 消息（对齐 TS NaN 首撞同位）。
    #[tokio::test]
    async fn versions_stats_rejects_missing_params_with_ts_message() {
        let dir = tempfile::tempdir().unwrap();
        fixture(dir.path());
        let response = app(runtime_for(dir.path()))
            .oneshot(request("GET", "/api/v1/books/b1/versions/stats", None))
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::BAD_REQUEST);
        assert_eq!(
            json_body(response).await["error"],
            "Invalid prune params: minKeepPerChapter must be an integer >= 1"
        );
        let response = app(runtime_for(dir.path()))
            .oneshot(request(
                "POST",
                "/api/v1/books/b1/versions/prune",
                Some(r#"{"keepRecent":1,"maxPerChapter":4,"minKeepPerChapter":0}"#),
            ))
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::BAD_REQUEST);
        assert_eq!(
            json_body(response).await["error"],
            "Invalid prune params: minKeepPerChapter must be an integer >= 1"
        );
    }

    /// R67/1712：无版本书 → 200 空统计（存量书零行为变化面的空态）。
    #[tokio::test]
    async fn versions_stats_on_book_without_versions_is_empty_ok() {
        let dir = tempfile::tempdir().unwrap();
        fixture(dir.path());
        let response = app(runtime_for(dir.path()))
            .oneshot(request(
                "GET",
                "/api/v1/books/b1/versions/stats?keepRecent=2&maxPerChapter=4&minKeepPerChapter=1",
                None,
            ))
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::OK);
        assert_eq!(json_body(response).await["chapters"], json!([]));
    }

    /// R67/1713：`ts_number_to_opt_i64` 与 JS `Number()`+`Number.isInteger`
    /// 语义逐形态对齐（期望值经 node -e 生产语义实跑取证）。
    #[test]
    fn ts_number_to_opt_i64_matches_js_number_semantics() {
        let cases: &[(&str, Option<i64>)] = &[
            ("", Some(0)),   // Number("") = 0
            ("  ", Some(0)), // 全空白 → 0
            ("3", Some(3)),
            ("03", Some(3)),
            ("+3", Some(3)),
            ("-0", Some(0)),  // -0 与 0 同值
            ("-3", Some(-3)), // 负数由校验层（>=0 门）拒
            ("1e3", Some(1000)),
            ("3e2", Some(300)),
            ("1E+3", Some(1000)),
            ("3.", Some(3)),
            (".5", None), // 0.5 非整数
            ("3.5", None),
            (" 3 ", Some(3)), // 空白包裹
            ("0x10", Some(16)),
            ("0X10", Some(16)),
            ("0b101", Some(5)),
            ("0o17", Some(15)),
            ("0b2", None),      // 非法二进制数字
            ("0x", None),       // 空尾段
            ("-0x10", None),    // 进制字面量无符号（JS NaN）
            ("1_000", None),    // JS NaN
            ("Infinity", None), // isInteger false
            ("-Infinity", None),
            ("inf", None), // JS NaN（Rust f64 解析器独有形态）
            ("NaN", None),
            ("abc", None),
            ("e5", None),
            ("1 2", None),                            // 内部空白
            ("99999999999999999999", Some(i64::MAX)), // 1e20 饱和（TS 大数算术天然饱和等价）
            ("-99999999999999999999", Some(i64::MIN)),
            ("\u{00a0}7\u{00a0}", Some(7)), // JS StringToNumber 剥 NBSP
        ];
        for (input, expected) in cases {
            assert_eq!(
                ts_number_to_opt_i64(input),
                *expected,
                "input={input:?} 应与 JS Number 语义一致"
            );
        }
    }

    /// R67/1713：`json_number_to_opt_i64` 与 TS `Number.isInteger(JSON 原始值)`
    /// 语义对齐——只有 JSON 数字合法（字符串/布尔/null 不强制转换）；f64
    /// 形态整数合法。
    #[test]
    fn json_number_to_opt_i64_matches_number_is_integer() {
        let cases = [
            (json!(3), Some(3)),
            (json!(-7), Some(-7)),       // 负数由校验层拒
            (json!(1000.0), Some(1000)), // f64 形态整数——此前 as_i64 误判 None
            (json!(3.5), None),
            (json!("3"), None), // TS 字符串不强制转换
            (json!(null), None),
            (json!(true), None),
            (json!([]), None),
            (json!({}), None),
            (json!(18446744073709551615u64), Some(i64::MAX)), // u64 越界饱和
            (json!(1e300), Some(i64::MAX)),
        ];
        for (value, expected) in cases {
            assert_eq!(
                json_number_to_opt_i64(Some(&value)),
                expected,
                "value={value} 应与 TS Number.isInteger 语义一致"
            );
        }
        assert_eq!(json_number_to_opt_i64(None), None); // 键缺席
    }

    /// R67/1713：`hono_query_get` 与 Hono `_getQueryParam` 语义对齐——首键
    /// 胜出、键名不解码、值 decodeURIComponent（非法转义整串回退、`+` 不转
    /// 空格）。
    #[test]
    fn hono_query_get_mirrors_hono_get_query_param() {
        // 重复键取首个（axum Query<HashMap> 是末个——跨腿分歧已收敛）。
        assert_eq!(
            hono_query_get("keepRecent=1&keepRecent=2", "keepRecent"),
            Some("1".to_string())
        );
        // 键在原始（编码形态）串上匹配：编码过的键不算（Hono 扫原始串）。
        assert_eq!(hono_query_get("%6b%65epRecent=3", "keepRecent"), None);
        // 无 '=' 的裸键 = 空串值（TS Number("") = 0 路径）。
        assert_eq!(
            hono_query_get("keepRecent&x=1", "keepRecent"),
            Some("".to_string())
        );
        // 值解码：百分号/十六进制形态。
        assert_eq!(
            hono_query_get("keepRecent=%20%33%20", "keepRecent"),
            Some(" 3 ".to_string())
        );
        // `+` 不转空格（decodeURIComponent ≠ URLSearchParams）。
        assert_eq!(
            hono_query_get("keepRecent=1%2B2", "keepRecent"),
            Some("1+2".to_string())
        );
        // 非法转义整串回退。
        assert_eq!(
            hono_query_get("keepRecent=%ZZ", "keepRecent"),
            Some("%ZZ".to_string())
        );
        // UTF-8 多字节解码。
        assert_eq!(
            hono_query_get("x=1&keepRecent=%E6%AD%A3", "keepRecent"),
            Some("正".to_string())
        );
        // 缺席。
        assert_eq!(hono_query_get("a=1&b=2", "keepRecent"), None);
        assert_eq!(hono_query_get("", "keepRecent"), None);
    }

    /// R67/1713：GET 查询参数 TS Number() 语义端点级钉定——空串/指数/空白
    /// 包裹/进制字面量/尾点在 TS 腿是合法整数（此前 Rust 误 400 的分歧面）；
    /// 非整数形态两腿同文 400。
    #[tokio::test]
    async fn versions_stats_query_params_match_ts_number_semantics() {
        let dir = tempfile::tempdir().unwrap();
        fixture(dir.path());
        let get = |uri: String| {
            let app = app(runtime_for(dir.path()));
            async move { app.oneshot(request("GET", &uri, None)).await.unwrap() }
        };
        // 空串 → keepRecent=0（TS Number("") = 0 合法）。
        let response = get(
            "/api/v1/books/b1/versions/stats?keepRecent=&maxPerChapter=4&minKeepPerChapter=1"
                .to_string(),
        )
        .await;
        assert_eq!(response.status(), StatusCode::OK);
        assert_eq!(json_body(response).await["params"]["keepRecent"], 0);
        // 指数/空白包裹/进制字面量/尾点 → 各自的 JS Number 值。
        for (raw, expected) in [("1e3", 1000), ("%203%20", 3), ("0x10", 16), ("3.", 3)] {
            let uri = format!(
                "/api/v1/books/b1/versions/stats?keepRecent={raw}&maxPerChapter=4&minKeepPerChapter=1"
            );
            let response = get(uri).await;
            assert_eq!(response.status(), StatusCode::OK, "keepRecent={raw:?}");
            assert_eq!(
                json_body(response).await["params"]["keepRecent"],
                expected,
                "keepRecent={raw:?}"
            );
        }
        // 非整数形态 → 400 keepRecent 消息（TS isInteger false 同位）。
        let response = get(
            "/api/v1/books/b1/versions/stats?keepRecent=3.5&maxPerChapter=4&minKeepPerChapter=1"
                .to_string(),
        )
        .await;
        assert_eq!(response.status(), StatusCode::BAD_REQUEST);
        assert_eq!(
            json_body(response).await["error"],
            "Invalid prune params: keepRecent must be an integer >= 0"
        );
    }

    /// R67/1713：POST body 数字语义端点级钉定——f64 形态整数合法（此前
    /// as_i64 误 400）、字符串 "3" 两腿同判非法、字面 null body → 500（TS
    /// 属性访问 TypeError 的 V8 原话逐字镜像）。
    #[tokio::test]
    async fn versions_prune_body_number_semantics_and_null_body_500() {
        let dir = tempfile::tempdir().unwrap();
        fixture(dir.path());
        let prune = |payload: String| {
            let app = app(runtime_for(dir.path()));
            async move {
                app.oneshot(request(
                    "POST",
                    "/api/v1/books/b1/versions/prune",
                    Some(&payload),
                ))
                .await
                .unwrap()
            }
        };
        // f64 形态整数 → 200（echo 为整数原值）。
        let response =
            prune(r#"{"keepRecent":1,"maxPerChapter":4.0,"minKeepPerChapter":1e0}"#.to_string())
                .await;
        assert_eq!(response.status(), StatusCode::OK);
        let body = json_body(response).await;
        assert_eq!(body["params"]["maxPerChapter"], 4);
        assert_eq!(body["params"]["minKeepPerChapter"], 1);
        assert_eq!(body["executed"], false);
        // 字符串 "3" → 400 keepRecent 消息（TS Number.isInteger("3") false 同位）。
        let response =
            prune(r#"{"keepRecent":"3","maxPerChapter":4,"minKeepPerChapter":1}"#.to_string())
                .await;
        assert_eq!(response.status(), StatusCode::BAD_REQUEST);
        assert_eq!(
            json_body(response).await["error"],
            "Invalid prune params: keepRecent must be an integer >= 0"
        );
        // 字面 null body → 500（V8 原话）。
        let response = prune("null".to_string()).await;
        assert_eq!(response.status(), StatusCode::INTERNAL_SERVER_ERROR);
        assert_eq!(
            json_body(response).await["error"],
            "Cannot read properties of null (reading 'keepRecent')"
        );
    }

    /// R67/1722：execute:true 真实执行——先归档到回收站 `chapters/.trash/prune-{14位}`
    /// 并移出 `.versions/`，回收站一等列出可恢复，重取 stats 归零。
    #[tokio::test]
    async fn versions_prune_execute_archives_to_trash_and_removes() {
        let dir = tempfile::tempdir().unwrap();
        fixture(dir.path());
        let v1 = "1767225601000_manual_00000000-0000-4000-8000-000000000001";
        let v2 = "1767225602000_agent_00000000-0000-4000-8000-000000000002";
        let v3 = "1767312001000_revision_00000000-0000-4000-8000-000000000003";
        let sv = "1767225605000_structure_00000000-0000-4000-8000-000000000004";
        let book_dir = dir.path().join("books").join("b1");
        let base = book_dir.join("chapters").join(".versions");
        std::fs::create_dir_all(base.join("0001")).unwrap();
        std::fs::create_dir_all(base.join("0002")).unwrap();
        std::fs::write(base.join("0001").join(format!("{v1}.md")), "正文一").unwrap();
        std::fs::write(base.join("0001").join(format!("{v2}.md")), "正文二字数多").unwrap();
        std::fs::write(base.join("0001").join(format!("{v3}.md")), "次日版本").unwrap();
        std::fs::write(base.join("0002").join(format!("{sv}.md")), "结构存档").unwrap();

        let response = app(runtime_for(dir.path()))
            .oneshot(request(
                "POST",
                "/api/v1/books/b1/versions/prune",
                Some(r#"{"keepRecent":1,"maxPerChapter":4,"minKeepPerChapter":1,"execute":true}"#),
            ))
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::OK);
        let body = json_body(response).await;
        assert_eq!(body["executed"], true);
        let batch = body["archivedTo"].as_str().expect("archivedTo string");
        assert!(
            batch.starts_with("chapters/.trash/prune-")
                && batch.len() == "chapters/.trash/prune-".len() + 14,
            "unexpected archivedTo: {batch}"
        );
        assert_eq!(body["removedCount"], 1);
        assert_eq!(body["removedBytes"], 9);
        assert_eq!(body["skippedIds"], json!([]));
        assert_eq!(body["chapters"][0]["deleteIds"], json!([v1]));
        // 盘面：v1 离开 .versions，归档批次里字节完整，v2/v3/sv 仍在原位。
        assert!(!base.join("0001").join(format!("{v1}.md")).exists());
        assert!(base.join("0001").join(format!("{v2}.md")).exists());
        assert!(base.join("0001").join(format!("{v3}.md")).exists());
        assert!(base.join("0002").join(format!("{sv}.md")).exists());
        let archived = book_dir
            .join(batch)
            .join("chapters")
            .join(".versions")
            .join("0001")
            .join(format!("{v1}.md"));
        assert_eq!(std::fs::read_to_string(&archived).unwrap(), "正文一");

        // 回收站一等列示 + 恢复闭环：条目可列出且恢复回原位。
        let entries = crate::state::trash::list_chapter_trash(&book_dir)
            .await
            .unwrap();
        let entry_path = format!("{batch}/chapters/.versions/0001/{v1}.md");
        assert!(entries.iter().any(|e| e.path == entry_path), "{entries:?}");

        // 二次同参执行幂等收敛：removedCount=0、archivedTo=null。
        let second = app(runtime_for(dir.path()))
            .oneshot(request(
                "POST",
                "/api/v1/books/b1/versions/prune",
                Some(r#"{"keepRecent":1,"maxPerChapter":4,"minKeepPerChapter":1,"execute":true}"#),
            ))
            .await
            .unwrap();
        assert_eq!(second.status(), StatusCode::OK);
        let second_body = json_body(second).await;
        assert_eq!(second_body["executed"], true);
        assert_eq!(second_body["archivedTo"], Value::Null);
        assert_eq!(second_body["removedCount"], 0);
        assert_eq!(second_body["removedBytes"], 0);
        assert_eq!(second_body["skippedIds"], json!([]));

        // 经回收站恢复回原位 → stats 恢复 4 版本。
        let plan = crate::state::trash::plan_chapter_trash_restore(
            &book_dir,
            Some(entry_path.as_str()),
            None,
        )
        .await
        .unwrap();
        let restored = crate::state::trash::commit_planned_restore(&book_dir, &plan)
            .await
            .unwrap();
        assert_eq!(restored.len(), 1);
        assert_eq!(
            std::fs::read_to_string(base.join("0001").join(format!("{v1}.md"))).unwrap(),
            "正文一"
        );
    }

    /// R67/1722：execute 非严格 true（false / "true" / 1）一律 dry-run 零删除；
    /// 非法参数带 execute:true 仍 400。
    #[tokio::test]
    async fn versions_prune_non_true_execute_is_dry_run_and_invalid_params_400() {
        let dir = tempfile::tempdir().unwrap();
        fixture(dir.path());
        let v1 = "1767225601000_manual_00000000-0000-4000-8000-000000000001";
        let v2 = "1767225602000_agent_00000000-0000-4000-8000-000000000002";
        let v3 = "1767312001000_revision_00000000-0000-4000-8000-000000000003";
        let base = dir
            .path()
            .join("books")
            .join("b1")
            .join("chapters")
            .join(".versions")
            .join("0001");
        std::fs::create_dir_all(&base).unwrap();
        for (id, content) in [(v1, "正文一"), (v2, "正文二字数多"), (v3, "次日版本")] {
            std::fs::write(base.join(format!("{id}.md")), content).unwrap();
        }
        for payload in [
            r#"{"keepRecent":1,"maxPerChapter":4,"minKeepPerChapter":1,"execute":false}"#,
            r#"{"keepRecent":1,"maxPerChapter":4,"minKeepPerChapter":1,"execute":"true"}"#,
            r#"{"keepRecent":1,"maxPerChapter":4,"minKeepPerChapter":1,"execute":1}"#,
        ] {
            let response = app(runtime_for(dir.path()))
                .oneshot(request(
                    "POST",
                    "/api/v1/books/b1/versions/prune",
                    Some(payload),
                ))
                .await
                .unwrap();
            assert_eq!(response.status(), StatusCode::OK, "{payload}");
            let body = json_body(response).await;
            assert_eq!(body["executed"], false, "{payload}");
            assert_eq!(
                body["reason"],
                "first version reports only; no versions are deleted"
            );
            assert!(base.join(format!("{v1}.md")).exists(), "{payload}");
        }
        let invalid = app(runtime_for(dir.path()))
            .oneshot(request(
                "POST",
                "/api/v1/books/b1/versions/prune",
                Some(r#"{"keepRecent":1,"maxPerChapter":4,"minKeepPerChapter":0,"execute":true}"#),
            ))
            .await
            .unwrap();
        assert_eq!(invalid.status(), StatusCode::BAD_REQUEST);
        assert_eq!(
            json_body(invalid).await["error"],
            "Invalid prune params: minKeepPerChapter must be an integer >= 1"
        );
    }
}

// ── G11/372 号：书级 best-of-N 配置（governance.bestOfN 读写）──

fn read_best_of_n(raw_book: &Value) -> Value {
    raw_book
        .get("governance")
        .and_then(|g| g.get("bestOfN"))
        .cloned()
        .unwrap_or_else(|| json!({ "enabled": false }))
}

pub async fn get_best_of_n(
    State(runtime): State<BooksRuntime>,
    Path(book_id): Path<String>,
) -> impl IntoResponse {
    if !is_safe_book_id(&book_id) {
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({ "error": "Invalid book id" })),
        );
    }
    let root = runtime.state.project_root();
    let raw_book = match load_raw_book_config(root, &book_id).await {
        Ok(raw) => raw,
        Err(_) => {
            return (
                StatusCode::NOT_FOUND,
                Json(json!({ "error": format!("Book \"{book_id}\" not found") })),
            )
        }
    };
    (StatusCode::OK, Json(read_best_of_n(&raw_book)))
}

#[derive(Debug, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PutBestOfNBody {
    #[serde(default)]
    pub enabled: bool,
    #[serde(default)]
    pub candidates: Option<u32>,
    #[serde(default)]
    pub min_score: Option<u32>,
}

pub async fn put_best_of_n(
    State(runtime): State<BooksRuntime>,
    Path(book_id): Path<String>,
    Json(body): Json<PutBestOfNBody>,
) -> impl IntoResponse {
    if !is_safe_book_id(&book_id) {
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({ "error": "Invalid book id" })),
        );
    }
    let root = runtime.state.project_root();
    let Ok(mut raw_book) = load_raw_book_config(root, &book_id).await else {
        return (
            StatusCode::NOT_FOUND,
            Json(json!({ "error": format!("Book \"{book_id}\" not found") })),
        );
    };
    let mut best_of_n = serde_json::Map::new();
    best_of_n.insert("enabled".to_string(), json!(body.enabled));
    if let Some(candidates) = body.candidates {
        best_of_n.insert("candidates".to_string(), json!(candidates.clamp(2, 3)));
    }
    if let Some(min_score) = body.min_score {
        best_of_n.insert("minScore".to_string(), json!(min_score.clamp(0, 100)));
    }
    let mut governance = raw_book
        .get("governance")
        .and_then(Value::as_object)
        .cloned()
        .unwrap_or_default();
    governance.insert("bestOfN".to_string(), Value::Object(best_of_n));
    raw_book
        .as_object_mut()
        .unwrap()
        .insert("governance".to_string(), Value::Object(governance));

    let book_path = root.join("books").join(&book_id).join("book.json");
    let serialized = serde_json::to_string_pretty(&raw_book).unwrap_or_default();
    if crate::utils::atomic_file_set::write_file_atomic(&book_path, &serialized)
        .await
        .is_err()
    {
        return (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(json!({ "error": "failed to write book.json" })),
        );
    }
    (
        StatusCode::OK,
        Json(json!({ "ok": true, "bestOfN": read_best_of_n(&raw_book) })),
    )
}

// R20/390 号：书级系列绑定（book.json seriesId 读写；null/缺省=解绑）。
pub async fn get_series_id(
    State(runtime): State<BooksRuntime>,
    Path(book_id): Path<String>,
) -> impl IntoResponse {
    if !is_safe_book_id(&book_id) {
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({ "error": "Invalid book id" })),
        );
    }
    let root = runtime.state.project_root();
    let raw_book = match load_raw_book_config(root, &book_id).await {
        Ok(raw) => raw,
        Err(_) => {
            return (
                StatusCode::NOT_FOUND,
                Json(json!({ "error": format!("Book \"{book_id}\" not found") })),
            )
        }
    };
    let series_id = raw_book
        .get("seriesId")
        .and_then(Value::as_str)
        .map(|value| value.to_string());
    (StatusCode::OK, Json(json!({ "seriesId": series_id })))
}

#[derive(Debug, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PutSeriesIdBody {
    #[serde(default)]
    pub series_id: Option<String>,
}

pub async fn put_series_id(
    State(runtime): State<BooksRuntime>,
    Path(book_id): Path<String>,
    Json(body): Json<PutSeriesIdBody>,
) -> impl IntoResponse {
    if !is_safe_book_id(&book_id) {
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({ "error": "Invalid book id" })),
        );
    }
    let root = runtime.state.project_root();
    let Ok(mut raw_book) = load_raw_book_config(root, &book_id).await else {
        return (
            StatusCode::NOT_FOUND,
            Json(json!({ "error": format!("Book \"{book_id}\" not found") })),
        );
    };
    let series_id = body.series_id;
    if let Some(value) = &series_id {
        if !crate::utils::series_canon::is_valid_series_id(value) {
            return (
                StatusCode::BAD_REQUEST,
                Json(json!({ "error": "Invalid series id" })),
            );
        }
    }
    if let Some(value) = &series_id {
        raw_book
            .as_object_mut()
            .unwrap()
            .insert("seriesId".to_string(), json!(value));
    } else {
        raw_book.as_object_mut().unwrap().remove("seriesId");
    }
    let book_path = root.join("books").join(&book_id).join("book.json");
    let serialized = serde_json::to_string_pretty(&raw_book).unwrap_or_default();
    if crate::utils::atomic_file_set::write_file_atomic(&book_path, &serialized)
        .await
        .is_err()
    {
        return (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(json!({ "error": "failed to write book.json" })),
        );
    }
    (
        StatusCode::OK,
        Json(json!({ "ok": true, "seriesId": series_id })),
    )
}

/// R10/376 号：实体卡存储（story/entity_codex.json；GET/PUT 全量）。
/// R107/1826 号：GET 走读面单源 `merge_codex_view`——与 TS 腿同一规则（文件卡 +
/// 名册派生卡合并、`firstChapter` 自名册 registeredAt 补缺，磁盘零写入）。此前只回
/// 文件卡：名册派生合并（TS 377 号）在 Rust 腿缺席，默认引擎上名册确认后实体卡
/// 面板恒空。
pub async fn get_codex(
    State(runtime): State<BooksRuntime>,
    Path(book_id): Path<String>,
) -> impl IntoResponse {
    if !is_safe_book_id(&book_id) {
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({ "error": "Invalid book id" })),
        );
    }
    let story_dir = runtime
        .state
        .project_root()
        .join("books")
        .join(&book_id)
        .join("story");
    let raw = tokio::fs::read_to_string(story_dir.join("entity_codex.json"))
        .await
        .unwrap_or_default();
    let roster_markdown = tokio::fs::read_to_string(story_dir.join("entity_roster.md"))
        .await
        .unwrap_or_default();
    let parsed: Value = serde_json::from_str(&raw).unwrap_or(json!({}));
    let cards = parsed
        .get("cards")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    let cards = crate::utils::entity_codex::merge_codex_view(cards, &roster_markdown);
    (StatusCode::OK, Json(json!({ "cards": cards })))
}

pub async fn put_codex(
    State(runtime): State<BooksRuntime>,
    Path(book_id): Path<String>,
    Json(body): Json<Value>,
) -> impl IntoResponse {
    if !is_safe_book_id(&book_id) {
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({ "error": "Invalid book id" })),
        );
    }
    let Some(cards) = body.get("cards").and_then(Value::as_array) else {
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({ "error": "cards array required" })),
        );
    };
    let story_dir = runtime
        .state
        .project_root()
        .join("books")
        .join(&book_id)
        .join("story");
    if std::fs::create_dir_all(&story_dir).is_err() {
        return (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(json!({ "error": "io" })),
        );
    }
    let payload = json!({ "version": 1, "cards": cards });
    match std::fs::write(
        story_dir.join("entity_codex.json"),
        serde_json::to_string_pretty(&payload).unwrap_or_default(),
    ) {
        Ok(()) => (StatusCode::OK, Json(json!({ "ok": true, "cards": cards }))),
        Err(_) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(json!({ "error": "io" })),
        ),
    }
}

// ── R21/391 号：Context Lens——上下文装配透明回放（纯读，零写作链侵入；
// 消费 367 号 trace/context 留痕，token 口径复用 estimateTextTokens）──

/// GET /api/v1/books/:id/context-lens——可回放章节号列表（扫描 runtime 目录）。
pub async fn get_context_lens_chapters(
    State(runtime): State<BooksRuntime>,
    Path(book_id): Path<String>,
) -> impl IntoResponse {
    if !is_safe_book_id(&book_id) {
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({ "error": "Invalid book id" })),
        );
    }
    let runtime_dir = runtime
        .state
        .project_root()
        .join("books")
        .join(&book_id)
        .join("story")
        .join("runtime");
    let mut chapters: Vec<u32> = Vec::new();
    if let Ok(mut entries) = tokio::fs::read_dir(&runtime_dir).await {
        while let Ok(Some(entry)) = entries.next_entry().await {
            let name = entry.file_name();
            let Some(name) = name.to_str() else { continue };
            let Some(digits) = name
                .strip_prefix("chapter-")
                .and_then(|rest| rest.strip_suffix(".trace.json"))
            else {
                continue;
            };
            if digits.len() == 4 && digits.bytes().all(|byte| byte.is_ascii_digit()) {
                if let Ok(chapter) = digits.parse::<u32>() {
                    chapters.push(chapter);
                }
            }
        }
    }
    chapters.sort_unstable();
    (StatusCode::OK, Json(json!({ "chapters": chapters })))
}

/// GET /api/v1/books/:id/context-lens/:chapter——单章装配投影回放。
pub async fn get_context_lens(
    State(runtime): State<BooksRuntime>,
    Path((book_id, chapter_raw)): Path<(String, String)>,
) -> impl IntoResponse {
    if !is_safe_book_id(&book_id) {
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({ "error": "Invalid book id" })),
        )
            .into_response();
    }
    let Ok(chapter) = chapter_raw.parse::<u32>() else {
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({ "error": "Invalid chapter" })),
        )
            .into_response();
    };
    if chapter == 0 {
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({ "error": "Invalid chapter" })),
        )
            .into_response();
    }
    let runtime_dir = runtime
        .state
        .project_root()
        .join("books")
        .join(&book_id)
        .join("story")
        .join("runtime");
    let slug = format!("chapter-{chapter:04}");
    let not_found = || {
        (
            StatusCode::NOT_FOUND,
            Json(json!({ "error": "Chapter runtime artifacts not found" })),
        )
            .into_response()
    };
    let context_package: crate::models::input_governance::ContextPackage =
        match tokio::fs::read_to_string(runtime_dir.join(format!("{slug}.context.json")))
            .await
            .ok()
            .and_then(|raw| serde_json::from_str(&raw).ok())
        {
            Some(package) => package,
            None => return not_found(),
        };
    let trace: crate::models::input_governance::ChapterTrace =
        match tokio::fs::read_to_string(runtime_dir.join(format!("{slug}.trace.json")))
            .await
            .ok()
            .and_then(|raw| serde_json::from_str(&raw).ok())
        {
            Some(trace) => trace,
            None => return not_found(),
        };
    let lens = crate::utils::context_lens::build_context_lens(&context_package, &trace);
    match serde_json::to_value(&lens) {
        Ok(value) => (StatusCode::OK, Json(value)).into_response(),
        Err(error) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(json!({ "error": error.to_string() })),
        )
            .into_response(),
    }
}

// ── R122 批一/1837 号：作者声明的时序事实（三动作与结算共用事实运算路径）──
// GET  /api/v1/books/{id}/state/facts    事实清单（含 declaredBy 标记）
// POST /api/v1/books/{id}/state/declare  {subject,predicate,object,action,
//        effectiveChapter,revision}；revision=客户端所见 state.chapter，
//        不一致 → 409 STATE_REVISION_CONFLICT（与 TS 路由同契约）。

/// `GET /api/v1/books/{id}/state/facts`。
pub async fn state_facts(
    State(runtime): State<BooksRuntime>,
    Path(book_id): Path<String>,
) -> axum::response::Response {
    let store = FsStateStore;
    let book_dir = runtime
        .state
        .book_dir(&book_id)
        .to_string_lossy()
        .into_owned();
    match crate::state::runtime_state_store::load_runtime_state_snapshot(&store, &book_dir).await {
        Ok(snapshot) => (
            StatusCode::OK,
            Json(json!({
                "ok": true,
                "chapter": snapshot.current_state.chapter,
                "facts": snapshot.current_state.facts,
            })),
        )
            .into_response(),
        Err(error) => (
            StatusCode::NOT_FOUND,
            Json(json!({ "error": error.to_string() })),
        )
            .into_response(),
    }
}

/// `POST /api/v1/books/{id}/state/declare`。
pub async fn state_declare(
    State(runtime): State<BooksRuntime>,
    Path(book_id): Path<String>,
    Json(body): Json<serde_json::Value>,
) -> axum::response::Response {
    let subject = body.get("subject").and_then(serde_json::Value::as_str);
    let predicate = body.get("predicate").and_then(serde_json::Value::as_str);
    let object = body.get("object").and_then(serde_json::Value::as_str);
    let action_raw = body.get("action").and_then(serde_json::Value::as_str);
    let effective_chapter = body
        .get("effectiveChapter")
        .and_then(serde_json::Value::as_u64);
    let revision = body
        .get("revision")
        .and_then(serde_json::Value::as_u64)
        .map(|n| n as u32);
    let (Some(subject), Some(predicate), Some(object)) = (subject, predicate, object) else {
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({
                "error": "subject/predicate/object must be non-empty strings",
                "code": "AUTHOR_FACT_INPUT",
            })),
        )
            .into_response();
    };
    let Some(action) = action_raw.and_then(AuthorFactAction::parse_action) else {
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({
                "error": "action must be one of declare/replace/expire",
                "code": "AUTHOR_FACT_ACTION",
            })),
        )
            .into_response();
    };
    let Some(effective_chapter) = effective_chapter.filter(|n| *n >= 1 && *n <= u32::MAX as u64)
    else {
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({
                "error": "effectiveChapter must be a positive integer",
                "code": "AUTHOR_FACT_CHAPTER",
            })),
        )
            .into_response();
    };
    let effective_chapter = effective_chapter as u32;
    let Some(revision) = revision else {
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({
                "error": "revision must be a non-negative integer (the state chapter you saw)",
                "code": "AUTHOR_FACT_REVISION",
            })),
        )
            .into_response();
    };
    let declaration = AuthorFactDeclaration {
        subject: subject.trim().to_string(),
        predicate: predicate.trim().to_string(),
        object: object.trim().to_string(),
        action,
        effective_chapter,
    };
    let store = FsStateStore;
    let book_dir = runtime
        .state
        .book_dir(&book_id)
        .to_string_lossy()
        .into_owned();
    let snapshot =
        match crate::state::runtime_state_store::load_runtime_state_snapshot(&store, &book_dir)
            .await
        {
            Ok(snapshot) => snapshot,
            Err(error) => {
                return (
                    StatusCode::NOT_FOUND,
                    Json(json!({ "error": error.to_string() })),
                )
                    .into_response()
            }
        };
    if snapshot.current_state.chapter != revision {
        return (
            StatusCode::CONFLICT,
            Json(json!({
                "error": format!(
                    "state revision mismatch (client {revision} vs current {})",
                    snapshot.current_state.chapter
                ),
                "code": "STATE_REVISION_CONFLICT",
            })),
        )
            .into_response();
    }
    let next_current = crate::models::runtime_state::apply_author_fact_declaration(
        &snapshot.current_state,
        &declaration,
    );
    let next_snapshot = RuntimeStateSnapshot {
        current_state: next_current.clone(),
        ..snapshot
    };
    if let Err(error) = crate::state::runtime_state_store::save_runtime_state_snapshot(
        &store,
        &book_dir,
        &next_snapshot,
    )
    .await
    {
        return (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(json!({ "error": error.to_string() })),
        )
            .into_response();
    }
    (
        StatusCode::OK,
        Json(json!({
            "ok": true,
            "chapter": next_current.chapter,
            "facts": next_current.facts,
        })),
    )
        .into_response()
}
