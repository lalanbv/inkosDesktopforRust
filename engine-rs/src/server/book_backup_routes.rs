//! R123 批一（1833 号）：每书备份到用户目录（TS `packages/studio/src/api/
//! book-backup.ts` 镜像）。佈局=`<用户目录>/inkos-book-backup/<bookId>/
//! <13位毫秒>.tar`（bookId 走路径段；spec 原文「文件名前缀」的施工轮改形，
//! 回填 v20 §4）。轮换只删本目录下自己生成的归档；包与项目级备份同走
//! `inkos-backup/` 前缀约定，恢复复用 [`crate::server::backup_routes::run_import`]
//! 全套执行体（tar 安全三则+pre-restore 快照+原子写回）；manifest 带逐文件
//! sha256（恢复前逐档校验，篡改包拒恢复）。
//!
//! - `POST /api/v1/books/{id}/backup`：`{directory, keepPerBook}` → 归档+轮换
//! - `GET  /api/v1/books/{id}/backups?directory=`：归档清单与占用
//! - `POST /api/v1/books/{id}/backup-restore`：`{directory, name}` → 校验后
//!   恢复（书位须空=409，与 R58 家族「显式删除后才能恢复」口径一致）

use std::path::PathBuf;
use std::time::{SystemTime, UNIX_EPOCH};

use axum::extract::{Path, Query, State};
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use axum::Json;
use serde_json::json;
use sha2::{Digest, Sha256};

use crate::server::backup_routes::{
    copy_recursive, is_safe_relative_path, iso_now, list_archive_files, parse_archive, run_import,
    ArchiveEntry, PACKAGE_ROOT_NAME,
};
use crate::server::books_routes::BooksRuntime;

const BOOK_BACKUP_SUBDIR: &str = "inkos-book-backup";
/// keepPerBook 合法域：1..=52（spec「正整数，设上限」）。
const BOOK_BACKUP_KEEP_MIN: u64 = 1;
const BOOK_BACKUP_KEEP_MAX: u64 = 52;
const STAGING_DIRNAME: &str = ".inkos-book-backup-staging";
const MANIFEST_PACKAGED_NAME: &str = "inkos-backup/backup-manifest.json";

/// bookId 作路径段的合法性（不合即拒，不归一化；TS `isValidBookId` 同判据）。
fn is_valid_book_id(book_id: &str) -> bool {
    if book_id.is_empty() || book_id.len() > 128 || book_id == "." || book_id == ".." {
        return false;
    }
    let bytes = book_id.as_bytes();
    if !bytes[0].is_ascii_alphanumeric() {
        return false;
    }
    bytes
        .iter()
        .all(|b| b.is_ascii_alphanumeric() || *b == b'.' || *b == b'_' || *b == b'-')
}

/// 归档文件名（批次毫秒形态；bookId 走目录路径段）。
fn stamp_archive_name(millis: u64) -> String {
    format!("{:013}.tar", millis)
}

/// 解析归档文件名（严格 13 位毫秒形态）；不合规返回 None。
fn parse_stamp_archive_name(name: &str) -> Option<u64> {
    let stem = name.strip_suffix(".tar")?;
    if stem.len() != 13 || !stem.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    stem.parse::<u64>().ok()
}

/// 书的备份目录：`<用户目录>/inkos-book-backup/<bookId>/`。
fn book_backup_dir(directory: &str, book_id: &str) -> PathBuf {
    std::path::Path::new(directory)
        .join(BOOK_BACKUP_SUBDIR)
        .join(book_id)
}

/// 目录里属于指定书的归档名（严格形态过滤；毫秒倒序=新→旧）。
fn own_stamp_names(names: &[String]) -> Vec<String> {
    let mut own: Vec<(String, u64)> = names
        .iter()
        .filter_map(|name| parse_stamp_archive_name(name).map(|millis| (name.clone(), millis)))
        .collect();
    own.sort_by_key(|(_, millis)| std::cmp::Reverse(*millis));
    own.into_iter().map(|(name, _)| name).collect()
}

/// 轮换计划：越界 keep 返回 None（调用方转 400）；按毫秒倒序保留前 keep 份。
fn plan_rotation(names: &[String], keep: u64) -> Option<(Vec<String>, Vec<String>)> {
    if !(BOOK_BACKUP_KEEP_MIN..=BOOK_BACKUP_KEEP_MAX).contains(&keep) {
        return None;
    }
    let sorted = own_stamp_names(names);
    let keep_count = (keep as usize).min(sorted.len());
    let keep_list = sorted[..keep_count].to_vec();
    let remove = sorted[keep_count..].to_vec();
    Some((keep_list, remove))
}

fn sha256_hex(bytes: &[u8]) -> String {
    let mut hasher = Sha256::new();
    hasher.update(bytes);
    hex(&hasher.finalize())
}

fn hex(bytes: &[u8]) -> String {
    let mut out = String::with_capacity(bytes.len() * 2);
    for byte in bytes {
        out.push_str(&format!("{:02x}", byte));
    }
    out
}

fn current_millis() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

type Fail = (StatusCode, serde_json::Value);

fn fail(status: StatusCode, code: &str, error: impl Into<String>) -> Fail {
    (status, json!({ "error": error.into(), "code": code }))
}

/// 失败三态 → 响应（TS 路由的 `{error, code}` 线格式逐字对齐）。
fn respond_fail(fail: Fail) -> Response {
    let (status, body) = fail;
    (status, Json(body)).into_response()
}

/// 创建每书备份：`books/<id>` 子树（排除 .trash 段）→ staging → sqlite 快照
/// → 逐文件 sha256 清单 → tar（`inkos-backup/` 前缀）→ 目标目录 tmp+rename
/// 原子落盘 → 按毫秒倒序轮换。目录不可写/磁盘满：写失败即整体失败并带诊断
///（不影响写作——本端点只读项目、只写用户目录）。
fn run_create_book_backup(
    root: &std::path::Path,
    book_id: &str,
    directory: &str,
    keep_per_book: u64,
    now_millis: u64,
) -> Result<serde_json::Value, Fail> {
    if !is_valid_book_id(book_id) {
        return Err(fail(
            StatusCode::BAD_REQUEST,
            "INVALID_BOOK_ID",
            "invalid book id",
        ));
    }
    let book_dir = root.join("books").join(book_id);
    if !book_dir.is_dir() {
        return Err(fail(
            StatusCode::NOT_FOUND,
            "BOOK_NOT_FOUND",
            format!("book not found: {book_id}"),
        ));
    }
    if !(BOOK_BACKUP_KEEP_MIN..=BOOK_BACKUP_KEEP_MAX).contains(&keep_per_book) {
        return Err(fail(
            StatusCode::BAD_REQUEST,
            "BOOK_BACKUP_KEEP_OUT_OF_RANGE",
            "keepPerBook out of range (1..=52)",
        ));
    }
    if directory.trim().is_empty() {
        return Err(fail(
            StatusCode::BAD_REQUEST,
            "BOOK_BACKUP_DIR_REQUIRED",
            "backup directory required",
        ));
    }

    let staging = root.join(STAGING_DIRNAME);
    let _ = std::fs::remove_dir_all(&staging);
    std::fs::create_dir_all(staging.join("books")).map_err(|error| {
        fail(
            StatusCode::BAD_REQUEST,
            "BOOK_BACKUP_DIR_UNWRITABLE",
            error.to_string(),
        )
    })?;
    let result = (|| -> Result<serde_json::Value, Fail> {
        copy_recursive(&book_dir, &staging.join("books").join(book_id)).map_err(|error| {
            fail(
                StatusCode::BAD_REQUEST,
                "BOOK_BACKUP_DIR_UNWRITABLE",
                error.to_string(),
            )
        })?;
        // sqlite 撕裂防护：staging 内 `.db` 在线快照（失败保留字节拷贝，
        // 不阻断备份——与项目级 export 同语义）。
        if let Err(error) = crate::utils::db_snapshot::snapshot_staging_databases(root, &staging) {
            tracing::warn!(target: "request_log", error = %error, "book backup: staging db snapshot pass failed");
        }

        let mut files = Vec::new();
        list_archive_files(&staging, "", &mut files).map_err(|error| {
            fail(
                StatusCode::BAD_REQUEST,
                "BOOK_BACKUP_DIR_UNWRITABLE",
                error.to_string(),
            )
        })?;
        let mut entries = Vec::with_capacity(files.len());
        let mut total_bytes = 0u64;
        for relative in &files {
            let bytes = std::fs::read(staging.join(relative)).map_err(|error| {
                fail(
                    StatusCode::BAD_REQUEST,
                    "BOOK_BACKUP_DIR_UNWRITABLE",
                    error.to_string(),
                )
            })?;
            total_bytes += bytes.len() as u64;
            entries.push(json!({
                "path": relative,
                "sha256": sha256_hex(&bytes),
                "size": bytes.len(),
            }));
        }
        if entries.is_empty() {
            return Err(fail(
                StatusCode::NOT_FOUND,
                "BOOK_NOT_FOUND",
                format!("book has no backup-able files: {book_id}"),
            ));
        }
        let manifest = json!({
            "version": 1,
            "createdAt": iso_now(),
            "generator": "inkos-desktop",
            "kind": "book-backup",
            "fileCount": entries.len(),
            "totalBytes": total_bytes,
            "bookBackup": { "bookId": book_id, "entries": entries },
        });
        crate::utils::atomic_file_set::write_file_atomic_sync(
            &staging.join(crate::server::backup_routes::MANIFEST_NAME),
            &serde_json::to_vec_pretty(&manifest).unwrap_or_default(),
        )
        .map_err(|error| {
            fail(
                StatusCode::BAD_REQUEST,
                "BOOK_BACKUP_DIR_UNWRITABLE",
                error.to_string(),
            )
        })?;

        // 重走清单（manifest 本身必须入包——run_export 同位语义）。
        let mut files = Vec::new();
        list_archive_files(&staging, "", &mut files).map_err(|error| {
            fail(
                StatusCode::BAD_REQUEST,
                "BOOK_BACKUP_DIR_UNWRITABLE",
                error.to_string(),
            )
        })?;

        let mut tar_bytes: Vec<u8> = Vec::new();
        {
            let mut builder = tar::Builder::new(&mut tar_bytes);
            for file in &files {
                let bytes = std::fs::read(staging.join(file)).map_err(|error| {
                    fail(
                        StatusCode::BAD_REQUEST,
                        "BOOK_BACKUP_DIR_UNWRITABLE",
                        error.to_string(),
                    )
                })?;
                let mut header = tar::Header::new_gnu();
                header.set_size(bytes.len() as u64);
                header.set_mode(0o644);
                header.set_cksum();
                let archive_name = format!("{PACKAGE_ROOT_NAME}/{file}");
                builder
                    .append_data(&mut header, archive_name, bytes.as_slice())
                    .map_err(|error| {
                        fail(
                            StatusCode::BAD_REQUEST,
                            "BOOK_BACKUP_DIR_UNWRITABLE",
                            error.to_string(),
                        )
                    })?;
            }
            builder.finish().map_err(|error| {
                fail(
                    StatusCode::BAD_REQUEST,
                    "BOOK_BACKUP_DIR_UNWRITABLE",
                    error.to_string(),
                )
            })?;
        }

        let target_dir = book_backup_dir(directory, book_id);
        std::fs::create_dir_all(&target_dir).map_err(|error| {
            fail(
                StatusCode::BAD_REQUEST,
                "BOOK_BACKUP_DIR_UNWRITABLE",
                error.to_string(),
            )
        })?;
        let name = stamp_archive_name(now_millis);
        let tmp = target_dir.join(format!("{}.{}.tmp", now_millis, std::process::id()));
        std::fs::write(&tmp, &tar_bytes).map_err(|error| {
            let _ = std::fs::remove_file(&tmp);
            fail(
                StatusCode::BAD_REQUEST,
                "BOOK_BACKUP_DIR_UNWRITABLE",
                format!("backup directory not writable: {error}"),
            )
        })?;
        std::fs::rename(&tmp, target_dir.join(&name)).map_err(|error| {
            let _ = std::fs::remove_file(&tmp);
            fail(
                StatusCode::BAD_REQUEST,
                "BOOK_BACKUP_DIR_UNWRITABLE",
                format!("backup directory not writable: {error}"),
            )
        })?;
        let size = tar_bytes.len() as u64;

        // 轮换：只删本目录（books/<id> 域）内自己生成的归档（M1）。
        let mut rotated = Vec::new();
        let mut kept = 1u64;
        if let Ok(children) = std::fs::read_dir(&target_dir) {
            let names: Vec<String> = children
                .flatten()
                .map(|child| child.file_name().to_string_lossy().to_string())
                .collect();
            if let Some((keep_list, remove)) = plan_rotation(&names, keep_per_book) {
                kept = keep_list.len() as u64;
                for stale in &remove {
                    if std::fs::remove_file(target_dir.join(stale)).is_ok() {
                        rotated.push(stale.clone());
                    }
                }
            }
        }
        let file_count = entries_count_of(&manifest);
        Ok(json!({
            "ok": true,
            "name": name,
            "size": size,
            "fileCount": file_count,
            "totalBytes": total_bytes,
            "rotated": rotated,
            "kept": kept,
        }))
    })();
    let _ = std::fs::remove_dir_all(&staging);
    result
}

fn entries_count_of(manifest: &serde_json::Value) -> usize {
    manifest
        .get("fileCount")
        .and_then(serde_json::Value::as_u64)
        .unwrap_or(0) as usize
}

fn run_list_book_backups(book_id: &str, directory: &str) -> Result<serde_json::Value, Fail> {
    if !is_valid_book_id(book_id) {
        return Err(fail(
            StatusCode::BAD_REQUEST,
            "INVALID_BOOK_ID",
            "invalid book id",
        ));
    }
    if directory.trim().is_empty() {
        return Err(fail(
            StatusCode::BAD_REQUEST,
            "BOOK_BACKUP_DIR_REQUIRED",
            "backup directory required",
        ));
    }
    let target_dir = book_backup_dir(directory, book_id);
    let children = match std::fs::read_dir(&target_dir) {
        Ok(children) => children,
        Err(_) => {
            // 目录不存在=尚无备份（非错误：设置页首次进入）。
            return Ok(json!({ "ok": true, "archives": [], "totalBytes": 0 }));
        }
    };
    let mut archives = Vec::new();
    let mut total_bytes = 0u64;
    for name in own_stamp_names(
        &children
            .flatten()
            .map(|child| child.file_name().to_string_lossy().to_string())
            .collect::<Vec<String>>(),
    ) {
        let info = match std::fs::metadata(target_dir.join(&name)) {
            Ok(info) if info.is_file() => info,
            _ => continue,
        };
        total_bytes += info.len();
        archives.push(json!({
            "name": name,
            "size": info.len(),
            "millis": parse_stamp_archive_name(&name).unwrap_or(0),
        }));
    }
    Ok(json!({ "ok": true, "archives": archives, "totalBytes": total_bytes }))
}

/// 从归档恢复。顺序=先验全过才写盘：①文件名严格 13 位毫秒形态；②书位不存
/// 在（409——恢复是覆盖写，已存在的书走回收站显式删除后才能恢复，R58 家族
/// 口径）；③包内 manifest 的 bookBackup.bookId 归属校验；④逐文件 sha256+
/// size 校验（篡改包拒恢复，风险一）；⑤数据条目集==清单集。全过之后才交
/// [`run_import`]（pre-restore 快照+原子写回）。
fn run_restore_book_backup(
    root: &std::path::Path,
    book_id: &str,
    directory: &str,
    name: &str,
) -> Result<serde_json::Value, Fail> {
    if !is_valid_book_id(book_id) {
        return Err(fail(
            StatusCode::BAD_REQUEST,
            "INVALID_BOOK_ID",
            "invalid book id",
        ));
    }
    let millis = parse_stamp_archive_name(name);
    if millis.is_none() {
        return Err(fail(
            StatusCode::BAD_REQUEST,
            "BOOK_BACKUP_BAD_NAME",
            "invalid archive name (expect <13-digit>.tar)",
        ));
    }
    if directory.trim().is_empty() {
        return Err(fail(
            StatusCode::BAD_REQUEST,
            "BOOK_BACKUP_DIR_REQUIRED",
            "backup directory required",
        ));
    }
    if root.join("books").join(book_id).is_dir() {
        return Err(fail(
            StatusCode::CONFLICT,
            "BOOK_EXISTS",
            format!("book already exists: {book_id}"),
        ));
    }
    let archive_path = book_backup_dir(directory, book_id).join(name);
    let bytes = std::fs::read(&archive_path).map_err(|_| {
        fail(
            StatusCode::BAD_REQUEST,
            "BOOK_BACKUP_ARCHIVE_MISSING",
            format!("archive not found: {name}"),
        )
    })?;

    let (entries, rejected) = parse_archive(&bytes)
        .map_err(|error| fail(StatusCode::BAD_REQUEST, "BOOK_BACKUP_UNREADABLE", error))?;
    if !rejected.is_empty() {
        return Err(fail(
            StatusCode::BAD_REQUEST,
            "BOOK_BACKUP_UNSAFE_ENTRY",
            format!("unsafe entries rejected: {}", rejected.join(", ")),
        ));
    }
    let manifest_entry = entries
        .iter()
        .find(|entry| entry.name == MANIFEST_PACKAGED_NAME)
        .ok_or_else(|| {
            fail(
                StatusCode::BAD_REQUEST,
                "BOOK_BACKUP_MANIFEST_MISSING",
                "backup-manifest.json missing",
            )
        })?;
    let manifest: serde_json::Value =
        serde_json::from_slice(&manifest_entry.bytes).map_err(|_| {
            fail(
                StatusCode::BAD_REQUEST,
                "BOOK_BACKUP_MANIFEST_MISSING",
                "backup-manifest.json unreadable",
            )
        })?;
    let book_backup = manifest.get("bookBackup").ok_or_else(|| {
        fail(
            StatusCode::BAD_REQUEST,
            "BOOK_BACKUP_MANIFEST_MISSING",
            "manifest lacks bookBackup list",
        )
    })?;
    if book_backup
        .get("bookId")
        .and_then(serde_json::Value::as_str)
        != Some(book_id)
    {
        return Err(fail(
            StatusCode::BAD_REQUEST,
            "BOOK_BACKUP_BAD_NAME",
            "manifest bookId mismatch",
        ));
    }
    let listed = book_backup
        .get("entries")
        .and_then(serde_json::Value::as_array)
        .ok_or_else(|| {
            fail(
                StatusCode::BAD_REQUEST,
                "BOOK_BACKUP_MANIFEST_MISSING",
                "manifest bookBackup entries missing",
            )
        })?;
    if listed.is_empty() {
        return Err(fail(
            StatusCode::BAD_REQUEST,
            "BOOK_BACKUP_MANIFEST_MISSING",
            "manifest bookBackup entries missing",
        ));
    }
    let prefix = format!("books/{book_id}/");
    let mut seen = std::collections::HashSet::new();
    for item in listed {
        let path = item.get("path").and_then(serde_json::Value::as_str);
        let sha256 = item.get("sha256").and_then(serde_json::Value::as_str);
        let size = item.get("size").and_then(serde_json::Value::as_u64);
        let (Some(path), Some(sha256), Some(size)) = (path, sha256, size) else {
            return Err(fail(
                StatusCode::BAD_REQUEST,
                "BOOK_BACKUP_CHECKSUM",
                "manifest entry malformed",
            ));
        };
        if !path.starts_with(&prefix) || !is_safe_relative_path(path) {
            return Err(fail(
                StatusCode::BAD_REQUEST,
                "BOOK_BACKUP_UNSAFE_ENTRY",
                format!("unsafe entry path: {path}"),
            ));
        }
        let entry: &ArchiveEntry = entries
            .iter()
            .find(|candidate| candidate.name == format!("{PACKAGE_ROOT_NAME}/{path}"))
            .ok_or_else(|| {
                fail(
                    StatusCode::BAD_REQUEST,
                    "BOOK_BACKUP_CHECKSUM",
                    format!("listed entry missing from archive: {path}"),
                )
            })?;
        if entry.bytes.len() as u64 != size || sha256_hex(&entry.bytes) != sha256 {
            return Err(fail(
                StatusCode::BAD_REQUEST,
                "BOOK_BACKUP_CHECKSUM",
                format!("checksum mismatch: {path}"),
            ));
        }
        seen.insert(format!("{PACKAGE_ROOT_NAME}/{path}"));
    }
    for entry in &entries {
        if entry.name == MANIFEST_PACKAGED_NAME {
            continue;
        }
        if !seen.contains(&entry.name) {
            return Err(fail(
                StatusCode::BAD_REQUEST,
                "BOOK_BACKUP_CHECKSUM",
                format!("unlisted archive entry: {}", entry.name),
            ));
        }
    }

    run_import(root, &bytes, true)
        .map_err(|error| fail(StatusCode::BAD_REQUEST, "BOOK_BACKUP_RESTORE_FAILED", error))
}

/// `POST /api/v1/books/{id}/backup`。
pub async fn backup(
    State(runtime): State<BooksRuntime>,
    Path(book_id): Path<String>,
    Json(body): Json<serde_json::Value>,
) -> Response {
    let root = runtime.state.project_root().to_path_buf();
    let directory = body
        .get("directory")
        .and_then(serde_json::Value::as_str)
        .unwrap_or("")
        .to_string();
    let keep = body.get("keepPerBook").and_then(serde_json::Value::as_u64);
    let Some(keep) = keep else {
        return respond_fail(fail(
            StatusCode::BAD_REQUEST,
            "BOOK_BACKUP_KEEP_OUT_OF_RANGE",
            "keepPerBook out of range (1..=52)",
        ));
    };
    let result = tokio::task::spawn_blocking(move || {
        run_create_book_backup(&root, &book_id, &directory, keep, current_millis())
    })
    .await;
    match result {
        Ok(Ok(body)) => (StatusCode::OK, Json(body)).into_response(),
        Ok(Err(fail)) => respond_fail(fail),
        Err(error) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(json!({ "error": error.to_string() })),
        )
            .into_response(),
    }
}

/// `GET /api/v1/books/{id}/backups?directory=`。
pub async fn backups(
    State(_runtime): State<BooksRuntime>,
    Path(book_id): Path<String>,
    Query(params): Query<std::collections::HashMap<String, String>>,
) -> Response {
    let directory = params.get("directory").cloned().unwrap_or_default();
    let result =
        tokio::task::spawn_blocking(move || run_list_book_backups(&book_id, &directory)).await;
    match result {
        Ok(Ok(body)) => (StatusCode::OK, Json(body)).into_response(),
        Ok(Err(fail)) => respond_fail(fail),
        Err(error) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(json!({ "error": error.to_string() })),
        )
            .into_response(),
    }
}

/// `POST /api/v1/books/{id}/backup-restore`。
pub async fn backup_restore(
    State(runtime): State<BooksRuntime>,
    Path(book_id): Path<String>,
    Json(body): Json<serde_json::Value>,
) -> Response {
    let root = runtime.state.project_root().to_path_buf();
    let directory = body
        .get("directory")
        .and_then(serde_json::Value::as_str)
        .unwrap_or("")
        .to_string();
    let name = body
        .get("name")
        .and_then(serde_json::Value::as_str)
        .unwrap_or("")
        .to_string();
    let result = tokio::task::spawn_blocking(move || {
        run_restore_book_backup(&root, &book_id, &directory, &name)
    })
    .await;
    match result {
        Ok(Ok(body)) => (StatusCode::OK, Json(body)).into_response(),
        Ok(Err(fail)) => respond_fail(fail),
        Err(error) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(json!({ "error": error.to_string() })),
        )
            .into_response(),
    }
}
