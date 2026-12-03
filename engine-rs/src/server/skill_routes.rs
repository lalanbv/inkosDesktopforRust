//! skills / prompt-packs 轻域端点（server.ts L4209-L4268）。
//!
//! - `GET /skills`：五目录扫描 + 注册表归并 → `{skills, diagnostics}`
//! - `GET /prompt-packs`：3 pack + 12 prompt（project 覆盖优先）
//! - `PUT /prompt-packs/:promptId`：写 project 覆盖文件（404 未知 id /
//!   400 INVALID_PROMPT_PACK_PAYLOAD 两段校验）
//! - `DELETE /prompt-packs/:promptId`：删 project 覆盖（回 builtin）
//! - `POST /skills/import`：dataUrl 文件组 → staging 原子导入 `.agents/skills/{id}`
//! - `DELETE /skills/:skillId`：删项目技能目录（404 SKILL_NOT_FOUND）
//!
//! 错误形状：`{"error":{"code":..,"message":..}}`（ApiError onError 形状逐字）。

use std::collections::HashSet;
use std::path::{Path, PathBuf};

use axum::body::Bytes;
use axum::extract::{Path as AxumPath, State};
use axum::http::StatusCode;
use axum::response::IntoResponse;
use axum::Json;
use serde::Serialize;
use serde_json::{json, Value};

use crate::prompts::prompt_pack::prompt_override_path;
use crate::prompts::{builtin_prompt_packs, builtin_prompts, get_builtin_prompt, BuiltinPrompt};
use crate::server::books_routes::BooksRuntime;
use crate::skills::external_loader::{
    list_project_skill_ids, load_available_agent_skills, parse_agent_skill_document,
};
use crate::skills::{
    create_skill_registry, normalize_skill_id_strict, AgentSkill, SkillRegistry, SkillSource,
};

const MAX_SKILL_IMPORT_FILES: usize = 128;
const MAX_SKILL_IMPORT_FILE_BYTES: usize = 2 * 1024 * 1024;
const MAX_SKILL_IMPORT_TOTAL_BYTES: usize = 8 * 1024 * 1024;

type ApiErrorResponse = (StatusCode, Json<Value>);

/// ApiError 响应（onError 形状 `{"error":{"code","message"}}`）。
fn api_error(status: StatusCode, code: &str, message: impl Into<String>) -> ApiErrorResponse {
    (
        status,
        Json(json!({ "error": { "code": code, "message": message.into() } })),
    )
}

fn bad_request(code: &str, message: impl Into<String>) -> ApiErrorResponse {
    api_error(StatusCode::BAD_REQUEST, code, message)
}

fn internal_error(error: &std::io::Error) -> ApiErrorResponse {
    api_error(
        StatusCode::INTERNAL_SERVER_ERROR,
        "INTERNAL_ERROR",
        error.to_string(),
    )
}

// ── 路径件 ─────────────────────────────────────────────────────

fn project_skills_dir(root: &Path) -> PathBuf {
    root.join(".agents").join("skills")
}

fn project_skill_dir(root: &Path, id: &str) -> PathBuf {
    project_skills_dir(root).join(id)
}

fn project_skill_path(root: &Path, id: &str) -> PathBuf {
    project_skill_dir(root, id).join("SKILL.md")
}

/// `toPosixPath(relative(root, path))`：root 内相对路径的 posix 形态。
fn to_posix_relative(root: &Path, path: &Path) -> String {
    path.strip_prefix(root)
        .map(|rel| {
            rel.to_string_lossy()
                .replace(std::path::MAIN_SEPARATOR, "/")
        })
        .unwrap_or_else(|_| {
            path.to_string_lossy()
                .replace(std::path::MAIN_SEPARATOR, "/")
        })
}

// ── 响应形状 ───────────────────────────────────────────────────

/// `toStudioSkill` 形状（undefined 字段不序列化）。
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct StudioSkill {
    id: String,
    name: String,
    description: String,
    body: String,
    source: String,
    editable: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    path: Option<String>,
}

fn skill_source_str(source: SkillSource) -> &'static str {
    match source {
        SkillSource::Builtin => "builtin",
        SkillSource::Project => "project",
        SkillSource::User => "user",
        SkillSource::External => "external",
    }
}

fn to_studio_skill(
    skill: &AgentSkill,
    root: &Path,
    project_skill_ids: &HashSet<String>,
) -> StudioSkill {
    let is_project = project_skill_ids.contains(&skill.id);
    let path = is_project.then(|| to_posix_relative(root, &project_skill_path(root, &skill.id)));
    StudioSkill {
        id: skill.id.clone(),
        name: skill.name.clone(),
        description: skill.description.clone(),
        body: skill.body.clone(),
        source: if is_project {
            "project".to_string()
        } else {
            skill_source_str(skill.source).to_string()
        },
        editable: is_project,
        path,
    }
}

/// `toStudioPromptPackPrompt` 形状。
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct StudioPromptPackPrompt {
    id: String,
    pack_id: String,
    title: String,
    default_content: String,
    content: String,
    source: String,
    overridden: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    path: Option<String>,
}

/// `toStudioPromptPackPrompt`：读 project 覆盖（存在 → project，否则 builtin）。
///
/// 对齐 `loadPromptPackPrompt({projectRoot})` 只传 project 层的行为（user 层不注入）；
/// 读取任何失败均视为无覆盖（TS readTextIfExists catch 全部）。
async fn to_studio_prompt_pack_prompt(
    root: &Path,
    prompt: &BuiltinPrompt,
) -> StudioPromptPackPrompt {
    let override_path = PathBuf::from(prompt_override_path(&root.to_string_lossy(), prompt.id));
    if let Ok(content) = tokio::fs::read_to_string(&override_path).await {
        return StudioPromptPackPrompt {
            id: prompt.id.to_string(),
            pack_id: prompt.pack_id.to_string(),
            title: prompt.title.to_string(),
            default_content: prompt.content.to_string(),
            content,
            source: "project".to_string(),
            overridden: true,
            path: Some(to_posix_relative(root, &override_path)),
        };
    }
    StudioPromptPackPrompt {
        id: prompt.id.to_string(),
        pack_id: prompt.pack_id.to_string(),
        title: prompt.title.to_string(),
        default_content: prompt.content.to_string(),
        content: prompt.content.to_string(),
        source: "builtin".to_string(),
        overridden: false,
        path: None,
    }
}

// ── GET /api/v1/skills ─────────────────────────────────────────

pub async fn list_skills(State(runtime): State<BooksRuntime>) -> impl IntoResponse {
    let root = runtime.state.project_root();
    let env_dirs = env_skill_dirs();
    let home = home_dir();
    // 130 号合并同步：TS loadStudioSkills 从 configured-only 升级为
    // loadAvailableAgentSkills（builtin + configured，同名后者覆盖）。
    let available = load_available_agent_skills(root, &env_dirs, home.as_deref()).await;
    let Ok(project_skill_ids) = list_project_skill_ids(root).await else {
        return internal_error_message("failed to list project skills");
    };
    let registry = create_skill_registry(available.skills);
    // R44/566 号 invocation 双布尔：user-invocable=false 为模型专用技能，
    // 用户面（studio 面板）不展示；模型面 resolveSkills 不受影响。
    let skills: Vec<StudioSkill> = registry
        .list_skills()
        .iter()
        .filter(|skill| skill.user_invocable != Some(false))
        .map(|skill| to_studio_skill(skill, root, &project_skill_ids))
        .collect();
    (
        StatusCode::OK,
        Json(json!({ "skills": skills, "diagnostics": available.diagnostics })),
    )
}

fn internal_error_message(message: &str) -> ApiErrorResponse {
    api_error(StatusCode::INTERNAL_SERVER_ERROR, "INTERNAL_ERROR", message)
}

// ── GET/POST/DELETE /api/v1/skills/trust（768 号决策①A）────────────
// external（INKOS_SKILL_DIRS 显式）来源信任管理；user/project 默认信任。
// 注册在 :skillId 参数路由之前（matchit 静态段优先，双保险）。

pub async fn list_skill_trust(State(runtime): State<BooksRuntime>) -> impl IntoResponse {
    let entries =
        crate::skills::trust_store::read_trusted_sources(runtime.state.project_root()).await;
    (StatusCode::OK, Json(json!({ "entries": entries })))
}

pub async fn add_skill_trust(
    State(runtime): State<BooksRuntime>,
    Json(body): Json<Value>,
) -> impl IntoResponse {
    let root = runtime.state.project_root();
    let raw_path = body
        .get("path")
        .and_then(|value| value.as_str())
        .map(str::trim)
        .unwrap_or_default();
    if raw_path.is_empty() || !Path::new(raw_path).is_absolute() {
        return api_error(
            StatusCode::BAD_REQUEST,
            "INVALID_SKILL_TRUST_PATH",
            "Skill trust path must be absolute",
        )
        .into_response();
    }
    let dir = PathBuf::from(raw_path);
    match tokio::fs::metadata(&dir).await {
        Ok(meta) if meta.is_dir() => {}
        Ok(_) => {
            return api_error(
                StatusCode::BAD_REQUEST,
                "INVALID_SKILL_TRUST_PATH",
                "Skill trust path must be a directory",
            )
            .into_response()
        }
        Err(_) => {
            return api_error(
                StatusCode::NOT_FOUND,
                "SKILL_TRUST_PATH_NOT_FOUND",
                format!("Skill source directory not found: {raw_path}"),
            )
            .into_response()
        }
    }
    // 775 号：可装载判定与载入器发现语义一致（根上或两层内子目录有
    // SKILL.md）——此前硬性要求根上有，容器形态被误拒（活体探针实锤）。
    if !crate::skills::external_loader::has_skill_manifest_direct_or_below(&dir).await {
        return api_error(
            StatusCode::BAD_REQUEST,
            "INVALID_SKILL_TRUST_PATH",
            "Skill source directory has no loadable SKILL.md (direct or within 2 levels below)",
        )
        .into_response();
    }
    let result = crate::skills::trust_store::add_trusted_source(root, raw_path).await;
    match result {
        Ok(entries) => {
            runtime
                .hub
                .broadcast("skills:change", &json!({ "reason": "trust-added" }));
            (
                StatusCode::OK,
                Json(json!({ "ok": true, "entries": entries })),
            )
                .into_response()
        }
        Err(error) => internal_error_message(&error.to_string()).into_response(),
    }
}

pub async fn remove_skill_trust(
    State(runtime): State<BooksRuntime>,
    axum::extract::Query(params): axum::extract::Query<std::collections::HashMap<String, String>>,
) -> impl IntoResponse {
    let raw_path = params
        .get("path")
        .map(|value| value.trim())
        .unwrap_or_default();
    if raw_path.is_empty() {
        return api_error(
            StatusCode::BAD_REQUEST,
            "INVALID_SKILL_TRUST",
            "path query is required",
        )
        .into_response();
    }
    let result =
        crate::skills::trust_store::remove_trusted_source(runtime.state.project_root(), raw_path)
            .await;
    match result {
        Ok(entries) => {
            runtime
                .hub
                .broadcast("skills:change", &json!({ "reason": "trust-removed" }));
            (
                StatusCode::OK,
                Json(json!({ "ok": true, "entries": entries })),
            )
                .into_response()
        }
        Err(error) => internal_error_message(&error.to_string()).into_response(),
    }
}

/// 139 号：sub_agent 工具面的技能装载复用出口。
pub fn env_skill_dirs_public() -> Vec<String> {
    env_skill_dirs()
}

/// 139 号：同上。
pub fn home_dir_public() -> Option<std::path::PathBuf> {
    home_dir()
}

/// `INKOS_SKILL_DIRS`（路径分隔符分割 → trim → 去空）。
fn env_skill_dirs() -> Vec<String> {
    std::env::var("INKOS_SKILL_DIRS")
        .map(|value| {
            std::env::split_paths(&value)
                .map(|p| p.to_string_lossy().trim().to_string())
                .filter(|s| !s.is_empty())
                .collect()
        })
        .unwrap_or_default()
}

fn home_dir() -> Option<PathBuf> {
    std::env::var_os("HOME")
        .or_else(|| std::env::var_os("USERPROFILE"))
        .map(PathBuf::from)
}

// ── GET /api/v1/prompt-packs ───────────────────────────────────

pub async fn list_prompt_packs(State(runtime): State<BooksRuntime>) -> impl IntoResponse {
    let root = runtime.state.project_root();
    let mut prompts = Vec::with_capacity(builtin_prompts().len());
    for prompt in builtin_prompts() {
        prompts.push(to_studio_prompt_pack_prompt(root, prompt).await);
    }
    (
        StatusCode::OK,
        Json(json!({ "packs": builtin_prompt_packs(), "prompts": prompts })),
    )
}

// ── PUT /api/v1/prompt-packs/:promptId ─────────────────────────

/// `normalizeStudioPromptId`：trim + lower → 必须命中 builtin（消息带原值）。
fn normalize_studio_prompt_id(value: &str) -> Result<String, ApiErrorResponse> {
    let prompt_id = value.trim().to_lowercase();
    if prompt_id.is_empty() || get_builtin_prompt(&prompt_id).is_none() {
        return Err(api_error(
            StatusCode::NOT_FOUND,
            "PROMPT_PACK_PROMPT_NOT_FOUND",
            format!("Prompt pack prompt not found: {value}"),
        ));
    }
    Ok(prompt_id)
}

pub async fn put_prompt_pack(
    State(runtime): State<BooksRuntime>,
    AxumPath(prompt_id): AxumPath<String>,
    body: Bytes,
) -> impl IntoResponse {
    let root = runtime.state.project_root();
    let prompt_id = match normalize_studio_prompt_id(&prompt_id) {
        Ok(id) => id,
        Err(response) => return response,
    };
    let Ok(payload) = serde_json::from_slice::<Value>(&body) else {
        return bad_request(
            "INVALID_PROMPT_PACK_PAYLOAD",
            "Prompt pack payload must be JSON",
        );
    };
    // TS：`payload && typeof payload === "object" && "content" in payload`（数组无 content 键）
    let Some(content) = payload
        .as_object()
        .and_then(|record| record.get("content"))
        .and_then(Value::as_str)
    else {
        return bad_request("INVALID_PROMPT_PACK_PAYLOAD", "content must be a string");
    };

    let file = PathBuf::from(prompt_override_path(&root.to_string_lossy(), &prompt_id));
    if let Some(parent) = file.parent() {
        if let Err(e) = tokio::fs::create_dir_all(parent).await {
            return internal_error(&e);
        }
    }
    if let Err(e) = crate::utils::atomic_file_set::write_file_atomic(&file, content).await {
        return internal_error(&e);
    }
    // R54/1658 号：版本账本（best-effort）+ 评测回归门轻形态 hint（消费端
    // 提示跑 R8 行为评测——评测本体挂观察，builtin 变更由
    // golden_agent_prompts_diff 家族守卫）。
    crate::prompts::prompt_pack::append_prompt_version(
        &root.to_string_lossy(),
        &prompt_id,
        "put",
        content,
        &crate::utils::utc_time::utc_now_iso(),
    )
    .await;
    let prompt = builtin_prompts()
        .iter()
        .find(|item| item.id == prompt_id)
        .expect("normalize_studio_prompt_id 已确认存在");
    (
        StatusCode::OK,
        Json(json!({
            "prompt": to_studio_prompt_pack_prompt(root, prompt).await,
            "regressionHint": "prompt-changed",
        })),
    )
}

// ── DELETE /api/v1/prompt-packs/:promptId ──────────────────────

pub async fn delete_prompt_pack(
    State(runtime): State<BooksRuntime>,
    AxumPath(prompt_id): AxumPath<String>,
) -> impl IntoResponse {
    let root = runtime.state.project_root();
    let prompt_id = match normalize_studio_prompt_id(&prompt_id) {
        Ok(id) => id,
        Err(response) => return response,
    };
    let file = PathBuf::from(prompt_override_path(&root.to_string_lossy(), &prompt_id));
    // TS rm force：ENOENT 静默，其余上抛
    if let Err(e) = tokio::fs::remove_file(&file).await {
        if e.kind() != std::io::ErrorKind::NotFound {
            return internal_error(&e);
        }
    }
    // R54/1658 号：delete 也记版本行（content 空——回滚到 delete 前版本可恢复）。
    crate::prompts::prompt_pack::append_prompt_version(
        &root.to_string_lossy(),
        &prompt_id,
        "delete",
        "",
        &crate::utils::utc_time::utc_now_iso(),
    )
    .await;
    let prompt = builtin_prompts()
        .iter()
        .find(|item| item.id == prompt_id)
        .expect("normalize_studio_prompt_id 已确认存在");
    (
        StatusCode::OK,
        Json(json!({
            "prompt": to_studio_prompt_pack_prompt(root, prompt).await,
            "regressionHint": "prompt-changed",
        })),
    )
}

// ── R54/1658 号：版本历史与回滚 ─────────────────────────────────

/// GET /api/v1/prompt-packs/:promptId/versions —— 版本列表（ts 降序；
/// preview=内容前 80 字）。
pub async fn get_prompt_pack_versions(
    State(runtime): State<BooksRuntime>,
    AxumPath(prompt_id): AxumPath<String>,
) -> impl IntoResponse {
    let root = runtime.state.project_root();
    let prompt_id = match normalize_studio_prompt_id(&prompt_id) {
        Ok(id) => id,
        Err(response) => return response,
    };
    // 1666 号：版本账本读不出来如实报错（此前读不到 = 报「没有版本」）。
    let versions = match crate::prompts::prompt_pack::list_prompt_versions(
        &root.to_string_lossy(),
        &prompt_id,
    )
    .await
    {
        Ok(versions) => versions,
        Err(error) => return internal_error(&error),
    };
    let rows: Vec<Value> = versions
        .iter()
        .map(|record| {
            let preview: String = record.content.chars().take(80).collect();
            json!({
                "ts": record.ts,
                "action": record.action,
                "preview": preview,
                "content": record.content,
            })
        })
        .collect();
    (StatusCode::OK, Json(json!({ "versions": rows })))
}

/// POST /api/v1/prompt-packs/:promptId/versions/restore —— body {ts}；
/// 读版本行内容复写覆盖文件 + 追加 restore 行（回滚本身可再回滚；回滚到
/// delete 行 = 移除覆盖，新行记 delete——行效果与对覆盖文件的动作一致）。
pub async fn restore_prompt_pack_version(
    State(runtime): State<BooksRuntime>,
    AxumPath(prompt_id): AxumPath<String>,
    body: Bytes,
) -> impl IntoResponse {
    let root = runtime.state.project_root();
    let prompt_id = match normalize_studio_prompt_id(&prompt_id) {
        Ok(id) => id,
        Err(response) => return response,
    };
    let Ok(payload) = serde_json::from_slice::<Value>(&body) else {
        return bad_request(
            "INVALID_PROMPT_VERSION_PAYLOAD",
            "Restore payload must be JSON",
        );
    };
    let Some(ts) = payload.get("ts").and_then(Value::as_str) else {
        return bad_request("INVALID_PROMPT_VERSION_PAYLOAD", "ts must be a string");
    };
    let record = match crate::prompts::prompt_pack::read_prompt_version(
        &root.to_string_lossy(),
        &prompt_id,
        ts,
    )
    .await
    {
        Ok(record) => record,
        Err(error) => return internal_error(&error),
    };
    let Some(record) = record else {
        return bad_request("PROMPT_VERSION_NOT_FOUND", "Prompt version not found");
    };
    // 回滚到 delete 行 = 移除覆盖（回 builtin）。
    let to_builtin = record.action == "delete";
    if to_builtin {
        let file = PathBuf::from(prompt_override_path(&root.to_string_lossy(), &prompt_id));
        if let Err(e) = tokio::fs::remove_file(&file).await {
            if e.kind() != std::io::ErrorKind::NotFound {
                return internal_error(&e);
            }
        }
    } else {
        let file = PathBuf::from(prompt_override_path(&root.to_string_lossy(), &prompt_id));
        if let Some(parent) = file.parent() {
            if let Err(e) = tokio::fs::create_dir_all(parent).await {
                return internal_error(&e);
            }
        }
        if let Err(e) =
            crate::utils::atomic_file_set::write_file_atomic(&file, &record.content).await
        {
            return internal_error(&e);
        }
    }
    // 1666 号：历史行的 action = 对覆盖文件的效果（put=写 / delete=移除 /
    // restore=按历史内容写）——(action, content) 须唯一决定回滚到该行的结果。
    // 回滚到 delete 版的效果是「移除」，故记 delete 行。此前恒记 `restore` +
    // 空 content，与「回滚到空 put 版」同形：对这条新行再回滚会走写覆盖分支，
    // 写入 0 字节覆盖文件（提示词被静默清空；活体走查实证）。空覆盖是合法
    // 状态（加载面：内容为空=不追加该 prompt 指导），不能拿「空内容」当
    // 「回 builtin」的判据。TS 腿同形同修。
    crate::prompts::prompt_pack::append_prompt_version(
        &root.to_string_lossy(),
        &prompt_id,
        if to_builtin { "delete" } else { "restore" },
        &record.content,
        &crate::utils::utc_time::utc_now_iso(),
    )
    .await;
    let prompt = builtin_prompts()
        .iter()
        .find(|item| item.id == prompt_id)
        .expect("normalize_studio_prompt_id 已确认存在");
    (
        StatusCode::OK,
        Json(json!({
            "prompt": to_studio_prompt_pack_prompt(root, prompt).await,
            "regressionHint": "prompt-changed",
        })),
    )
}

// ── POST /api/v1/skills/import ─────────────────────────────────

/// dataUrl base64 解码（Node `Buffer.from(s, "base64")` 宽松语义）。
///
/// 逐 6bit 累积、忽略一切非 base64 字符（含 `=`/空白/非法字符），
/// 每 8bit 产出一字节——与 Node 的宽松解码完全一致。
pub(crate) fn decode_base64_lenient(input: &str) -> Vec<u8> {
    let mut out = Vec::new();
    let mut acc: u32 = 0;
    let mut bits: u32 = 0;
    for c in input.chars() {
        let v = match c {
            'A'..='Z' => c as u32 - 'A' as u32,
            'a'..='z' => c as u32 - 'a' as u32 + 26,
            '0'..='9' => c as u32 - '0' as u32 + 52,
            '+' => 62,
            '/' => 63,
            _ => continue,
        };
        acc = (acc << 6) | v;
        bits += 6;
        if bits >= 8 {
            bits -= 8;
            out.push(((acc >> bits) & 0xFF) as u8);
        }
    }
    out
}

/// `parseDataUrl`：`^data:([^;,]+)?(?:;[^,]*)?;base64,(.*)$`（dotall）。
///
/// mime 段与参数段都禁止逗号，故 `;base64,` 的匹配点之前不得出现任何逗号；
/// payload（`(.*)` dotall）可含逗号与换行。273 号起委托 upload_common 的
/// 带 mime 版本（同一实现），本文件只需字节。
fn parse_data_url(data_url: &str) -> Result<Vec<u8>, ApiErrorResponse> {
    crate::server::upload_common::parse_data_url_with_mime(data_url).map(|(bytes, _)| bytes)
}

struct SkillImportFile {
    path: String,
    buffer: Vec<u8>,
}

/// `normalizeSkillImportPath`：反斜杠归一、`./+` 前缀剥离、段校验。
fn normalize_skill_import_path(value: Option<&Value>) -> Result<String, ApiErrorResponse> {
    let invalid = |raw: &str| {
        bad_request(
            "INVALID_SKILL_IMPORT_PATH",
            format!("Unsafe skill import path: {raw}"),
        )
    };
    let Some(raw) = value.and_then(Value::as_str) else {
        return Err(bad_request(
            "INVALID_SKILL_IMPORT_PATH",
            "Skill import file path must be a string",
        ));
    };
    let mut normalized = raw.trim().replace('\\', "/");
    // TS：replace(/^\.\/+/, "")（一个 '.' + 至少一个 '/' 及后续连续 '/'）
    if let Some(rest) = normalized.strip_prefix('.') {
        let slashes = rest.len() - rest.trim_start_matches('/').len();
        if slashes > 0 {
            normalized = rest[slashes..].to_string();
        }
    }
    let looks_like_drive = {
        let b = normalized.as_bytes();
        b.len() >= 3 && b[0].is_ascii_alphabetic() && b[1] == b':' && b[2] == b'/'
    };
    if normalized.is_empty()
        || normalized.starts_with('/')
        || looks_like_drive
        || normalized.contains('\0')
    {
        return Err(invalid(raw));
    }
    let parts: Vec<&str> = normalized.split('/').collect();
    if parts
        .iter()
        .any(|part| part.is_empty() || *part == "." || *part == "..")
    {
        return Err(invalid(raw));
    }
    Ok(parts.join("/"))
}

/// `normalizeSkillImportFiles`：数量/大小/重复/manifest 唯一性/前缀约束（顺序逐字）。
fn normalize_skill_import_files(
    value: Option<&Value>,
) -> Result<(Vec<SkillImportFile>, String), ApiErrorResponse> {
    let arr = value.and_then(Value::as_array).ok_or_else(|| {
        bad_request(
            "INVALID_SKILL_IMPORT",
            "Skill import requires at least one file",
        )
    })?;
    if arr.is_empty() {
        return Err(bad_request(
            "INVALID_SKILL_IMPORT",
            "Skill import requires at least one file",
        ));
    }
    if arr.len() > MAX_SKILL_IMPORT_FILES {
        return Err(api_error(
            StatusCode::PAYLOAD_TOO_LARGE,
            "SKILL_IMPORT_TOO_MANY_FILES",
            format!("A skill may contain at most {MAX_SKILL_IMPORT_FILES} files"),
        ));
    }

    let mut files: Vec<SkillImportFile> = Vec::with_capacity(arr.len());
    let mut seen_path_keys: HashSet<String> = HashSet::new();
    let mut total_bytes = 0usize;
    for item in arr {
        let record = item.as_object().ok_or_else(|| {
            bad_request(
                "INVALID_SKILL_IMPORT",
                "Each skill import entry must be an object",
            )
        })?;
        let path = normalize_skill_import_path(record.get("path"))?;
        let path_key = path.to_lowercase();
        if !seen_path_keys.insert(path_key) {
            return Err(bad_request(
                "INVALID_SKILL_IMPORT",
                format!("Duplicate skill import path: {path}"),
            ));
        }
        let data_url = record
            .get("dataUrl")
            .and_then(Value::as_str)
            .ok_or_else(|| {
                bad_request(
                    "INVALID_SKILL_IMPORT",
                    format!("Missing dataUrl for {path}"),
                )
            })?;
        let buffer = parse_data_url(data_url)?;
        if buffer.len() > MAX_SKILL_IMPORT_FILE_BYTES {
            return Err(api_error(
                StatusCode::PAYLOAD_TOO_LARGE,
                "SKILL_IMPORT_FILE_TOO_LARGE",
                format!("{path} exceeds {MAX_SKILL_IMPORT_FILE_BYTES} bytes"),
            ));
        }
        total_bytes += buffer.len();
        if total_bytes > MAX_SKILL_IMPORT_TOTAL_BYTES {
            return Err(api_error(
                StatusCode::PAYLOAD_TOO_LARGE,
                "SKILL_IMPORT_TOO_LARGE",
                format!("Skill folder exceeds {MAX_SKILL_IMPORT_TOTAL_BYTES} bytes"),
            ));
        }
        files.push(SkillImportFile { path, buffer });
    }

    let manifests: Vec<&SkillImportFile> = files
        .iter()
        .filter(|file| file.path == "SKILL.md" || file.path.ends_with("/SKILL.md"))
        .collect();
    if manifests.len() != 1 {
        return Err(bad_request(
            "INVALID_SKILL_IMPORT",
            "Skill import must contain exactly one SKILL.md",
        ));
    }
    let manifest_path = manifests[0].path.clone();
    let folder = if manifest_path == "SKILL.md" {
        String::new()
    } else {
        manifest_path[..manifest_path.len() - "/SKILL.md".len()].to_string()
    };
    if !folder.is_empty() {
        let prefix = format!("{folder}/");
        for file in &files {
            if !file.path.starts_with(&prefix) {
                return Err(bad_request(
                    "INVALID_SKILL_IMPORT_PATH",
                    "All imported files must be inside the SKILL.md folder",
                ));
            }
        }
    }
    Ok((files, manifest_path))
}

/// `importStudioSkillFolder`：manifest 解析 → 冲突检查 → staging 原子落盘。
async fn import_studio_skill_folder(
    root: &Path,
    payload: &Value,
) -> Result<AgentSkill, ApiErrorResponse> {
    let record = payload.as_object().ok_or_else(|| {
        bad_request(
            "INVALID_SKILL_IMPORT",
            "Skill import payload must be an object",
        )
    })?;
    let (files, manifest_path) = normalize_skill_import_files(record.get("files"))?;
    let manifest = files
        .iter()
        .find(|file| file.path == manifest_path)
        .expect("manifest_path 来自 files 内唯一的 SKILL.md");
    let parsed = parse_agent_skill_document(
        &String::from_utf8_lossy(&manifest.buffer),
        &root.join(&manifest_path),
        SkillSource::Project,
        // R44/566 号：导入面无装载层上下文（导入目录即 project skills 终点）
        // —— rank 缺省交由 frontmatter/后续重载注入，此处不预设。
        None,
    )
    .map_err(|message| bad_request("INVALID_SKILL_MANIFEST", message))?;

    let target_dir = project_skill_dir(root, &parsed.id);
    match tokio::fs::try_exists(&target_dir).await {
        Ok(true) => {
            return Err(api_error(
                StatusCode::CONFLICT,
                "SKILL_EXISTS",
                format!("Project skill already exists: {}", parsed.id),
            ));
        }
        Ok(false) => {}
        Err(e) => return Err(internal_error(&e)),
    }

    tokio::fs::create_dir_all(project_skills_dir(root))
        .await
        .map_err(|e| internal_error(&e))?;
    let staging_dir = project_skills_dir(root).join(format!(".import-{}", uuid::Uuid::new_v4()));
    let folder = if manifest_path == "SKILL.md" {
        String::new()
    } else {
        manifest_path[..manifest_path.len() - "/SKILL.md".len()].to_string()
    };
    let write_all = async {
        tokio::fs::create_dir_all(&staging_dir).await?;
        for file in &files {
            let relative = if folder.is_empty() {
                file.path.as_str()
            } else {
                &file.path[folder.len() + 1..]
            };
            let destination = staging_dir.join(relative);
            if let Some(parent) = destination.parent() {
                tokio::fs::create_dir_all(parent).await?;
            }
            tokio::fs::write(&destination, &file.buffer).await?;
        }
        tokio::fs::rename(&staging_dir, &target_dir).await
    };
    if let Err(e) = write_all.await {
        let _ = tokio::fs::remove_dir_all(&staging_dir).await;
        return Err(internal_error(&e));
    }
    Ok(AgentSkill {
        base_dir: Some(target_dir.to_string_lossy().to_string()),
        ..parsed
    })
}

pub async fn import_skill(
    State(runtime): State<BooksRuntime>,
    req: axum::extract::Request,
) -> impl IntoResponse {
    let root = runtime.state.project_root();
    // 273 号：TS 总限 8MB，base64 膨胀后 JSON body ~10.7MB——axum 默认 2MB
    // 提取器上限会先行截断，改手工读取（BODY_CAP_SKILL_IMPORT=16MB）。
    let body = match crate::server::read_body_capped(req, crate::server::BODY_CAP_SKILL_IMPORT)
        .await
    {
        Ok(body) => body,
        Err(status) => {
            return (
                status,
                Json(
                    json!({ "error": { "code": "INVALID_SKILL_IMPORT", "message": "Skill import payload too large" } }),
                ),
            )
        }
    };
    let Ok(payload) = serde_json::from_slice::<Value>(&body) else {
        return bad_request("INVALID_SKILL_IMPORT", "Skill import payload must be JSON");
    };
    let skill = match import_studio_skill_folder(root, &payload).await {
        Ok(skill) => skill,
        Err(response) => return response,
    };
    // R44/566 号：skills:change 失效事件——UI 打开中的技能面板热刷新
    // （broadcast 为尽力而为观测面，不阻断响应）。
    runtime
        .hub
        .broadcast("skills:change", &json!({ "reason": "imported" }));
    let project_skill_ids: HashSet<String> = HashSet::from([skill.id.clone()]);
    (
        StatusCode::OK,
        Json(json!({ "skill": to_studio_skill(&skill, root, &project_skill_ids) })),
    )
}

// ── GET /api/v1/skills/:skillId/documents（884 号 M1b）────────────
// TS server.ts 同名端点移植：技能文档编辑器读面（PUT 写面属 M2）。
// 884 号双端对齐：documents 按 path 排序——TS 原为 readdir 顺序，顺序对编辑
// 器 UI 无语义；排序使双端契约确定性（差分活体 body 对比前提）。
pub async fn list_skill_documents(
    State(runtime): State<BooksRuntime>,
    AxumPath(skill_id): AxumPath<String>,
) -> impl IntoResponse {
    let root = runtime.state.project_root();
    let id = match normalize_studio_skill_id(&skill_id, "skillId") {
        Ok(id) => id,
        Err(response) => return response,
    };
    let env_dirs = env_skill_dirs();
    let home = home_dir();
    let available = load_available_agent_skills(root, &env_dirs, home.as_deref()).await;
    let skill = available.skills.iter().find(|skill| skill.id == id);
    let Some(base_dir) = skill.and_then(|skill| skill.base_dir.clone()) else {
        return api_error(
            StatusCode::NOT_FOUND,
            "SKILL_NOT_FOUND",
            "Skill documents unavailable",
        );
    };
    let mut documents: Vec<(String, String)> = Vec::new();
    if let Err(response) = visit_skill_documents(Path::new(&base_dir), &mut documents).await {
        return response;
    }
    documents.sort_by(|left, right| left.0.cmp(&right.0));
    (
        StatusCode::OK,
        Json(json!({
            "id": id,
            "documents": documents
                .into_iter()
                .map(|(path, content)| json!({ "path": path, "content": content }))
                .collect::<Vec<_>>(),
        })),
    )
}

/// 递归收集 `.md`/`.txt` 文档（符号链接跳过；单文件 2MB 上限 → 413）。
/// 迭代栈遍历（async 递归需装箱；documents 最终按 path 排序，遍历序无关）。
async fn visit_skill_documents(
    base_dir: &Path,
    documents: &mut Vec<(String, String)>,
) -> Result<(), ApiErrorResponse> {
    let mut stack: Vec<std::path::PathBuf> = vec![base_dir.to_path_buf()];
    while let Some(directory) = stack.pop() {
        let mut entries = tokio::fs::read_dir(&directory)
            .await
            .map_err(|error| internal_error_message(&error.to_string()))?;
        let mut paths: Vec<std::path::PathBuf> = Vec::new();
        while let Some(entry) = entries
            .next_entry()
            .await
            .map_err(|error| internal_error_message(&error.to_string()))?
        {
            paths.push(entry.path());
        }
        for path in paths {
            let meta = tokio::fs::symlink_metadata(&path)
                .await
                .map_err(|error| internal_error_message(&error.to_string()))?;
            if meta.file_type().is_symlink() {
                continue;
            }
            if meta.is_dir() {
                stack.push(path);
            } else if meta.is_file() {
                let name = path
                    .file_name()
                    .map(|name| name.to_string_lossy().into_owned())
                    .unwrap_or_default();
                if name.ends_with(".md") || name.ends_with(".txt") {
                    if meta.len() > MAX_SKILL_IMPORT_FILE_BYTES as u64 {
                        return Err(api_error(
                            StatusCode::PAYLOAD_TOO_LARGE,
                            "SKILL_FILE_TOO_LARGE",
                            "Skill file exceeds editor limit",
                        ));
                    }
                    let content = tokio::fs::read_to_string(&path)
                        .await
                        .map_err(|error| internal_error_message(&error.to_string()))?;
                    let relative = path
                        .strip_prefix(base_dir)
                        .map(|relative| relative.to_string_lossy().replace('\\', "/"))
                        .unwrap_or_else(|_| path.to_string_lossy().replace('\\', "/"));
                    documents.push((relative, content));
                }
            }
        }
    }
    Ok(())
}

/// PUT /api/v1/skills/:skillId/documents —— 技能文档编辑器写面（885 号 M2）。
/// TS：normalizeSkillImportFiles（复用 import 校验）→ SKILL.md 必在根 →
/// parse 身份不可变 → 逐段符号链接检查 → 原子提交。**无 skills:change 广播**
///（TS 同：仅 import/delete 广播）。
pub async fn put_skill_documents(
    State(runtime): State<BooksRuntime>,
    AxumPath(skill_id): AxumPath<String>,
    body: crate::server::OptionalJson<Value>,
) -> impl IntoResponse {
    let root = runtime.state.project_root();
    let id = match normalize_studio_skill_id(&skill_id, "skillId") {
        Ok(id) => id,
        Err(response) => return response,
    };
    // TS body.documents 缺失 → TypeError 无局部 catch → 500 固定文案。
    let Some(body) = body.into_inner() else {
        return api_error(
            StatusCode::INTERNAL_SERVER_ERROR,
            "INTERNAL_ERROR",
            "Unexpected server error.",
        );
    };
    let Some(documents) = body.get("documents") else {
        return api_error(
            StatusCode::INTERNAL_SERVER_ERROR,
            "INTERNAL_ERROR",
            "Unexpected server error.",
        );
    };
    // TS：每条 {path, content} 包成 text/plain dataUrl 后走共享归一化。
    use base64::Engine as _;
    let payload = {
        let mut arr = Vec::new();
        if let Some(items) = documents.as_array() {
            for item in items {
                let path = item.get("path").cloned().unwrap_or(Value::Null);
                let content = item.get("content").and_then(Value::as_str).unwrap_or("");
                arr.push(json!({
                    "path": path,
                    "dataUrl": format!(
                        "data:text/plain;base64,{}",
                        base64::engine::general_purpose::STANDARD.encode(content.as_bytes())
                    ),
                }));
            }
        }
        Value::Array(arr)
    };
    let (files, _) = match normalize_skill_import_files(Some(&payload)) {
        Ok(result) => result,
        Err(response) => return response,
    };
    let Some(manifest) = files.iter().find(|file| file.path == "SKILL.md") else {
        return bad_request(
            "INVALID_SKILL_MANIFEST",
            "SKILL.md must be at the folder root",
        );
    };
    let skill_path = project_skill_path(root, &id);
    // TS：parseAgentSkillDocument 抛错=普通 Error 无局部 catch → 500 固定文案
    //（勿降级为 400——身份不匹配才是 400 面）。
    let parsed = match parse_agent_skill_document(
        std::str::from_utf8(&manifest.buffer).unwrap_or(""),
        &skill_path,
        SkillSource::Project,
        None,
    ) {
        Ok(parsed) => parsed,
        Err(_) => {
            return api_error(
                StatusCode::INTERNAL_SERVER_ERROR,
                "INTERNAL_ERROR",
                "Unexpected server error.",
            );
        }
    };
    if parsed.id != id {
        return bad_request("SKILL_ID_MISMATCH", "Skill identity cannot change");
    }
    let skill_dir = project_skill_dir(root, &id);
    for file in &files {
        // TS：逐段 lstat 符号链接检查（含文件名段；ENOENT 容忍）。
        let mut parent = skill_dir.clone();
        for part in std::iter::once("").chain(file.path.split('/')) {
            if !part.is_empty() {
                parent = parent.join(part);
            }
            match std::fs::symlink_metadata(&parent) {
                Ok(meta) if meta.file_type().is_symlink() => {
                    return bad_request(
                        "INVALID_SKILL_PATH",
                        "Skill editor cannot follow symlinks",
                    );
                }
                Ok(_) => {}
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
                Err(_) => {
                    return api_error(
                        StatusCode::INTERNAL_SERVER_ERROR,
                        "INTERNAL_ERROR",
                        "Unexpected server error.",
                    );
                }
            }
        }
    }
    let writes = files
        .iter()
        .map(|file| crate::utils::atomic_file_set::AtomicFileWrite {
            relative_path: format!(".agents/skills/{id}/{}", file.path.replace('\\', "/")),
            content: crate::utils::atomic_file_set::FileContent::Bytes(file.buffer.clone()),
        })
        .collect();
    let commit = crate::utils::atomic_file_set::AtomicFileSet {
        root_dir: root,
        writes,
        deletes: Vec::new(),
    };
    if let Err(error) = crate::utils::atomic_file_set::commit_atomic_file_set(&commit).await {
        return internal_error_message(&error.to_string());
    }
    let saved: Vec<&str> = files.iter().map(|file| file.path.as_str()).collect();
    (StatusCode::OK, Json(json!({ "id": id, "saved": saved })))
}

// ── DELETE /api/v1/skills/:skillId ─────────────────────────────

/// `normalizeStudioSkillId`：SkillIdSchema 校验（消息带 zod 默认文本）。
fn normalize_studio_skill_id(value: &str, field: &str) -> Result<String, ApiErrorResponse> {
    normalize_skill_id_strict(value).map_err(|e| {
        bad_request(
            "INVALID_SKILL_ID",
            format!("Invalid {field}: {}", e.message()),
        )
    })
}

pub async fn delete_skill(
    State(runtime): State<BooksRuntime>,
    AxumPath(skill_id): AxumPath<String>,
) -> impl IntoResponse {
    let root = runtime.state.project_root();
    let id = match normalize_studio_skill_id(&skill_id, "skillId") {
        Ok(id) => id,
        Err(response) => return response,
    };
    let path = project_skill_path(root, &id);
    // TS access 失败（含权限错）一律 404
    if !matches!(tokio::fs::try_exists(&path).await, Ok(true)) {
        return api_error(
            StatusCode::NOT_FOUND,
            "SKILL_NOT_FOUND",
            format!("Project skill not found: {id}"),
        );
    }
    if let Err(e) = tokio::fs::remove_dir_all(project_skill_dir(root, &id)).await {
        return internal_error(&e);
    }
    // R44/566 号：skills:change 失效事件（同 import）。
    runtime
        .hub
        .broadcast("skills:change", &json!({ "reason": "deleted" }));
    (StatusCode::OK, Json(json!({ "ok": true })))
}
