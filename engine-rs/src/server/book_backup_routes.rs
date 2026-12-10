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

use axum::body::Bytes;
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

// ── R123 批二/1840 号：定时自动备份（TS book-backup.ts 批二段镜像）──

/// intervalHours 开启档上限：8760（一年）；0/缺省=关。
pub const BOOK_BACKUP_INTERVAL_MAX: u64 = 8760;
/// 自动备份在 keepPerBook 未设置时的轮换默认值（TS BOOK_BACKUP_AUTO_KEEP_DEFAULT）。
const BOOK_BACKUP_AUTO_KEEP_DEFAULT: u64 = 5;
const HOUR_MS: u64 = 3_600_000;

/// intervalHours 归一化：缺省/0=关；开启档 1..=8760；越界一律回落 0（关）——
/// 与 trash retentionDays 归一化同水位（脏配置绝不拒跑，只降级）。
pub fn normalize_backup_interval_hours(value: Option<u64>) -> u64 {
    match value {
        Some(v) if (1..=BOOK_BACKUP_INTERVAL_MAX).contains(&v) => v,
        _ => 0,
    }
}

/// 到期判定（纯函数）：interval=0（关）→ false；域内无归档 → true（开启后
/// 首轮）；否则 now−最新档 ≥ interval×3600_000（等号即到期——「错过的时间点」口径）。
pub fn book_backup_due_ms(
    newest_archive_millis: Option<u64>,
    interval_hours: u64,
    now_ms: u64,
) -> bool {
    if interval_hours == 0 {
        return false;
    }
    match newest_archive_millis {
        None => true,
        Some(newest) => now_ms.saturating_sub(newest) >= interval_hours * HOUR_MS,
    }
}

/// 单书自动备份结果（逐书汇总进 [`AutoBookBackupReport`]）。
#[derive(Debug, Clone, PartialEq)]
pub struct AutoBookBackupOutcome {
    pub book_id: String,
    pub due: bool,
    pub ok: bool,
    /// ok=false 时的失败码（BOOK_BACKUP_DIR_UNWRITABLE / BOOK_NOT_FOUND / …）。
    pub code: Option<String>,
}

/// 一次调度（启动补做或整点 tick）的汇总报告。
#[derive(Debug, Clone, PartialEq)]
pub struct AutoBookBackupReport {
    /// Some("off")=interval 关；Some("no-directory")=开了间隔但没配目录；
    /// None=逐书判定已执行。
    pub skipped: Option<&'static str>,
    pub outcomes: Vec<AutoBookBackupOutcome>,
}

/// 域内最新归档毫秒戳（无域/无归档 → None）。
fn newest_archive_millis(directory: &str, book_id: &str) -> Option<u64> {
    let children = std::fs::read_dir(book_backup_dir(directory, book_id)).ok()?;
    let mut newest: Option<u64> = None;
    for entry in children.flatten() {
        let name = entry.file_name().to_string_lossy().into_owned();
        if let Some(millis) = parse_stamp_archive_name(&name) {
            if newest.is_none_or(|current| millis > current) {
                newest = Some(millis);
            }
        }
    }
    newest
}

/// 定时自动备份执行面（书架全枚举与启动清扫同一枚举面）。逐书失败吞掉带码
/// 回传（诊断面），永不 panic/Err——调用方再兜一层，备份出任何意外不阻启动、
/// 不阻写作。keepPerBook 未设置/越界落默认 5。settings 取 raw inkos.json 的
/// `backup` 值（与 trash sweep 同一读面：缺失/损坏按关处理）。
pub async fn run_auto_book_backups(
    project_root: &std::path::Path,
    settings: Option<&serde_json::Value>,
    now_ms: u64,
) -> AutoBookBackupReport {
    let interval_hours = normalize_backup_interval_hours(
        settings
            .and_then(|s| s.get("intervalHours"))
            .and_then(serde_json::Value::as_u64),
    );
    if interval_hours == 0 {
        return AutoBookBackupReport {
            skipped: Some("off"),
            outcomes: Vec::new(),
        };
    }
    let directory = settings
        .and_then(|s| s.get("directory"))
        .and_then(serde_json::Value::as_str)
        .unwrap_or("")
        .trim()
        .to_string();
    if directory.is_empty() {
        return AutoBookBackupReport {
            skipped: Some("no-directory"),
            outcomes: Vec::new(),
        };
    }
    let keep_raw = settings
        .and_then(|s| s.get("keepPerBook"))
        .and_then(serde_json::Value::as_u64);
    let keep_per_book = match keep_raw {
        Some(v) if (BOOK_BACKUP_KEEP_MIN..=BOOK_BACKUP_KEEP_MAX).contains(&v) => v,
        _ => BOOK_BACKUP_AUTO_KEEP_DEFAULT,
    };
    let state = crate::state::manager::StateManager::new(project_root.to_path_buf());
    let book_ids = state.list_books().await;
    let mut outcomes = Vec::new();
    for book_id in book_ids {
        if !is_valid_book_id(&book_id) {
            continue;
        }
        let due = book_backup_due_ms(
            newest_archive_millis(&directory, &book_id),
            interval_hours,
            now_ms,
        );
        if !due {
            outcomes.push(AutoBookBackupOutcome {
                book_id,
                due: false,
                ok: true,
                code: None,
            });
            continue;
        }
        let root = project_root.to_path_buf();
        let directory_for_book = directory.clone();
        let book_for_book = book_id.clone();
        let created = tokio::task::spawn_blocking(move || {
            run_create_book_backup(
                &root,
                &book_for_book,
                &directory_for_book,
                keep_per_book,
                now_ms,
            )
        })
        .await;
        match created {
            Ok(Ok(_)) => outcomes.push(AutoBookBackupOutcome {
                book_id,
                due: true,
                ok: true,
                code: None,
            }),
            Ok(Err((_, body))) => outcomes.push(AutoBookBackupOutcome {
                book_id,
                due: true,
                ok: false,
                code: body
                    .get("code")
                    .and_then(serde_json::Value::as_str)
                    .map(str::to_string),
            }),
            Err(error) => outcomes.push(AutoBookBackupOutcome {
                book_id,
                due: true,
                ok: false,
                code: Some(error.to_string()),
            }),
        }
    }
    AutoBookBackupReport {
        skipped: None,
        outcomes,
    }
}

/// 启动装配点入口：读 raw inkos.json（缺失/损坏一律按关——清扫绝不因配置
/// 缺失/损坏而拒跑的同款降级），再交 [`run_auto_book_backups`]。
pub async fn startup_auto_book_backups(project_root: &std::path::Path) -> AutoBookBackupReport {
    let raw = crate::server::project_config_routes::load_raw_config(project_root)
        .await
        .unwrap_or(serde_json::Value::Null);
    run_auto_book_backups(project_root, raw.get("backup"), current_millis()).await
}

/// 汇总报告的诊断一行（tracing 与 eprintln 双落点共用；R70 惯例）。
pub fn auto_book_backup_report_line(report: &AutoBookBackupReport) -> String {
    match report.skipped {
        Some("off") => "auto book backup off (intervalHours unset/0)".to_string(),
        Some("no-directory") => {
            "auto book backup skipped: intervalHours set but backup.directory empty".to_string()
        }
        _ => {
            let due = report.outcomes.iter().filter(|o| o.due).count();
            let failed: Vec<String> = report
                .outcomes
                .iter()
                .filter(|o| !o.ok)
                .map(|o| format!("{}:{}", o.book_id, o.code.as_deref().unwrap_or("unknown")))
                .collect();
            if failed.is_empty() {
                format!("auto book backup done: {due} book(s) due")
            } else {
                format!("auto book backup failures: {}", failed.join(", "))
            }
        }
    }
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

// ── R123 批二/1840 号：定时备份设置（GET/PUT /api/v1/project/backup-settings）──
// TS server.ts backup-settings 两腿同契约。GET 读面降级（缺失/损坏一律按
// 「功能关」空设置）；PUT 是 project 配置族写入点（错误形态与 trash-retention
// 同位：非法值平铺 500 两腿同文；配置文件状态契约由 config-write-parity.json
// 登记）。归一化口径：intervalHours 0..=8760（0/缺省=关）；keepPerBook null
// 或 1..=52；directory 字符串（空串=清除）。

fn backup_settings_of(raw: &serde_json::Value) -> serde_json::Value {
    let backup = raw.get("backup");
    let directory = backup
        .and_then(|b| b.get("directory"))
        .and_then(serde_json::Value::as_str)
        .unwrap_or("");
    let keep_raw = backup
        .and_then(|b| b.get("keepPerBook"))
        .and_then(serde_json::Value::as_u64);
    let keep_per_book = match keep_raw {
        Some(v) if (BOOK_BACKUP_KEEP_MIN..=BOOK_BACKUP_KEEP_MAX).contains(&v) => {
            serde_json::Value::from(v)
        }
        _ => serde_json::Value::Null,
    };
    json!({
        "directory": directory,
        "keepPerBook": keep_per_book,
        "intervalHours": normalize_backup_interval_hours(
            backup
                .and_then(|b| b.get("intervalHours"))
                .and_then(serde_json::Value::as_u64),
        ),
    })
}

pub async fn get_backup_settings(State(runtime): State<BooksRuntime>) -> Response {
    let raw = crate::server::project_config_routes::load_raw_config(runtime.state.project_root())
        .await
        .unwrap_or(serde_json::Value::Null);
    (StatusCode::OK, Json(backup_settings_of(&raw))).into_response()
}

pub async fn put_backup_settings(State(runtime): State<BooksRuntime>, body: Bytes) -> Response {
    let Ok(parsed) = serde_json::from_slice::<serde_json::Value>(&body) else {
        return crate::server::project_config_routes::internal_error().into_response();
    };
    let mut directory: Option<String> = None;
    if let Some(value) = parsed.get("directory") {
        match value.as_str() {
            Some(text) => directory = Some(text.to_string()),
            None => {
                return crate::server::project_config_routes::flat_internal(
                    "directory must be a string",
                )
                .into_response();
            }
        }
    }
    let mut keep_per_book: Option<Option<u64>> = None;
    if let Some(value) = parsed.get("keepPerBook") {
        let accepted = match value {
            serde_json::Value::Null => Some(None),
            serde_json::Value::Number(number) => number.as_u64().and_then(|v| {
                if (BOOK_BACKUP_KEEP_MIN..=BOOK_BACKUP_KEEP_MAX).contains(&v) {
                    Some(Some(v))
                } else {
                    None
                }
            }),
            _ => None,
        };
        if accepted.is_none() {
            return crate::server::project_config_routes::flat_internal(&format!(
                "keepPerBook must be null or an integer between {BOOK_BACKUP_KEEP_MIN} and {BOOK_BACKUP_KEEP_MAX}"
            ))
            .into_response();
        }
        keep_per_book = accepted;
    }
    let mut interval_hours: Option<u64> = None;
    if let Some(value) = parsed.get("intervalHours") {
        match value.as_u64() {
            Some(v) if v <= BOOK_BACKUP_INTERVAL_MAX => interval_hours = Some(v),
            _ => {
                return crate::server::project_config_routes::flat_internal(&format!(
                    "intervalHours must be an integer between 0 and {BOOK_BACKUP_INTERVAL_MAX}"
                ))
                .into_response();
            }
        }
    }
    let root = runtime.state.project_root().to_path_buf();
    let Some(mut raw) = crate::server::project_config_routes::load_raw_config(&root).await else {
        return crate::server::project_config_routes::internal_error().into_response();
    };
    // 根不是对象 → 配置文件状态契约拒绝（Node 腿同位）。
    let serde_json::Value::Object(obj) = &mut raw else {
        return crate::server::project_config_routes::config_refused(
            crate::server::project_config_routes::CONFIG_NOT_OBJECT,
        )
        .into_response();
    };
    let mut backup = obj
        .get("backup")
        .and_then(serde_json::Value::as_object)
        .cloned()
        .unwrap_or_default();
    if let Some(text) = directory {
        if text.trim().is_empty() {
            backup.remove("directory");
        } else {
            backup.insert("directory".to_string(), json!(text));
        }
    }
    if let Some(value) = keep_per_book {
        match value {
            Some(v) => {
                backup.insert("keepPerBook".to_string(), json!(v));
            }
            None => {
                backup.remove("keepPerBook");
            }
        }
    }
    if let Some(v) = interval_hours {
        if v == 0 {
            backup.remove("intervalHours");
        } else {
            backup.insert("intervalHours".to_string(), json!(v));
        }
    }
    if backup.is_empty() {
        obj.remove("backup");
    } else {
        obj.insert(
            "backup".to_string(),
            serde_json::Value::Object(backup.clone()),
        );
    }
    if !crate::server::project_config_routes::save_raw_config(&root, &raw).await {
        return crate::server::project_config_routes::internal_error().into_response();
    }
    (
        StatusCode::OK,
        Json(json!({
            "ok": true,
            "directory": backup.get("directory").and_then(serde_json::Value::as_str).unwrap_or(""),
            "keepPerBook": backup.get("keepPerBook").cloned().unwrap_or(serde_json::Value::Null),
            "intervalHours": normalize_backup_interval_hours(
                backup.get("intervalHours").and_then(serde_json::Value::as_u64),
            ),
        })),
    )
        .into_response()
}

#[cfg(test)]
mod auto_backup_tests {
    use super::*;
    use tower::util::ServiceExt;

    const HOUR_MS: u64 = 3_600_000;

    #[test]
    fn normalize_interval_rejects_invalid_and_accepts_open_range() {
        assert_eq!(normalize_backup_interval_hours(None), 0);
        assert_eq!(normalize_backup_interval_hours(Some(0)), 0);
        assert_eq!(
            normalize_backup_interval_hours(Some(BOOK_BACKUP_INTERVAL_MAX + 1)),
            0
        );
        assert_eq!(normalize_backup_interval_hours(Some(1)), 1);
        assert_eq!(normalize_backup_interval_hours(Some(24)), 24);
        assert_eq!(
            normalize_backup_interval_hours(Some(BOOK_BACKUP_INTERVAL_MAX)),
            BOOK_BACKUP_INTERVAL_MAX
        );
    }

    #[test]
    fn due_gate_off_never_due_and_equal_boundary_is_due() {
        let now: u64 = 1_700_000_000_000;
        // 关（interval=0）永不到期。
        assert!(!book_backup_due_ms(None, 0, now));
        assert!(!book_backup_due_ms(Some(now - 100 * HOUR_MS), 0, now));
        // 首轮（无归档）到期。
        assert!(book_backup_due_ms(None, 24, now));
        // 等号即到期；差 1ms 未到。
        assert!(book_backup_due_ms(Some(now - 24 * HOUR_MS), 24, now));
        assert!(!book_backup_due_ms(Some(now - 24 * HOUR_MS + 1), 24, now));
        assert!(book_backup_due_ms(Some(now - 25 * HOUR_MS), 24, now));
    }

    fn seed_book(root: &std::path::Path, book_id: &str, chapter_text: &str) {
        let book = root.join("books").join(book_id);
        std::fs::create_dir_all(book.join("chapters")).unwrap();
        std::fs::write(
            book.join("book.json"),
            r#"{"id":"b1","title":"风起之卷","platform":"other","genre":"other","status":"active","createdAt":"","updatedAt":""}"#,
        )
        .unwrap();
        std::fs::write(book.join("chapters").join("0001_风起.md"), chapter_text).unwrap();
    }

    fn settings_value(
        directory: &str,
        interval_hours: u64,
        keep: Option<u64>,
    ) -> serde_json::Value {
        let mut value = json!({ "directory": directory, "intervalHours": interval_hours });
        if let Some(keep) = keep {
            value["keepPerBook"] = json!(keep);
        }
        value
    }

    #[tokio::test]
    async fn run_auto_catches_up_due_book_and_skips_fresh_one() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().to_path_buf();
        seed_book(&root, "due-book", "到期书正文");
        seed_book(&root, "fresh-book", "新备份书正文");
        let target = dir.path().join("backups");
        std::fs::create_dir_all(&target).unwrap();
        std::fs::write(target.join("user-file.txt"), "用户自己的文件").unwrap();
        let now: u64 = 1_700_000_000_000;
        let fresh_dir = book_backup_dir(target.to_str().unwrap(), "fresh-book");
        std::fs::create_dir_all(&fresh_dir).unwrap();
        std::fs::write(
            fresh_dir.join(stamp_archive_name(now - 2 * HOUR_MS)),
            "fresh",
        )
        .unwrap();
        let due_dir = book_backup_dir(target.to_str().unwrap(), "due-book");
        std::fs::create_dir_all(&due_dir).unwrap();
        std::fs::write(
            due_dir.join(stamp_archive_name(now - 48 * HOUR_MS)),
            "stale",
        )
        .unwrap();

        let report = run_auto_book_backups(
            &root,
            Some(&settings_value(target.to_str().unwrap(), 24, None)),
            now,
        )
        .await;
        assert_eq!(report.skipped, None);
        let due = report
            .outcomes
            .iter()
            .find(|o| o.book_id == "due-book")
            .unwrap();
        let fresh = report
            .outcomes
            .iter()
            .find(|o| o.book_id == "fresh-book")
            .unwrap();
        assert!(due.due && due.ok, "{due:?}");
        assert!(!fresh.due && fresh.ok, "{fresh:?}");
        // due-book 域恰两份（预置旧档+新档，keep 默认 5 不轮换）；fresh-book 域不动。
        assert_eq!(std::fs::read_dir(&due_dir).unwrap().count(), 2);
        assert!(due_dir
            .join(stamp_archive_name(now - 48 * HOUR_MS))
            .exists());
        assert_eq!(std::fs::read_dir(&fresh_dir).unwrap().count(), 1);
        assert!(target.join("user-file.txt").exists());
    }

    #[tokio::test]
    async fn run_auto_off_and_no_directory_skip() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().to_path_buf();
        seed_book(&root, "b1", "正文");
        let target = dir.path().join("backups");
        std::fs::create_dir_all(&target).unwrap();
        let off = run_auto_book_backups(
            &root,
            Some(&settings_value(target.to_str().unwrap(), 0, None)),
            1,
        )
        .await;
        assert_eq!(off.skipped, Some("off"));
        let no_dir = run_auto_book_backups(&root, Some(&json!({ "intervalHours": 2 })), 1).await;
        assert_eq!(no_dir.skipped, Some("no-directory"));
        // 配置段缺失=关（trash sweep 同款降级）。
        let none = run_auto_book_backups(&root, None, 1).await;
        assert_eq!(none.skipped, Some("off"));
    }

    #[tokio::test]
    async fn run_auto_unwritable_directory_degrades_with_code() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().to_path_buf();
        seed_book(&root, "b1", "正文");
        let block_file = dir.path().join("not-a-dir");
        std::fs::write(&block_file, "占位").unwrap();
        let report = run_auto_book_backups(
            &root,
            Some(&settings_value(block_file.to_str().unwrap(), 2, None)),
            1_700_000_000_000,
        )
        .await;
        assert_eq!(report.skipped, None);
        assert_eq!(report.outcomes.len(), 1);
        let outcome = &report.outcomes[0];
        assert!(outcome.due && !outcome.ok);
        assert_eq!(outcome.code.as_deref(), Some("BOOK_BACKUP_DIR_UNWRITABLE"));
    }

    #[tokio::test]
    async fn run_auto_keep_out_of_range_falls_back_to_default_five() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().to_path_buf();
        seed_book(&root, "b1", "轮换默认正文");
        let target = dir.path().join("backups");
        let now: u64 = 1_700_000_000_000;
        let domain = book_backup_dir(target.to_str().unwrap(), "b1");
        std::fs::create_dir_all(&domain).unwrap();
        for index in 1..=6u64 {
            std::fs::write(
                domain.join(stamp_archive_name(now - index * HOUR_MS)),
                "旧档",
            )
            .unwrap();
        }
        let report = run_auto_book_backups(
            &root,
            Some(&settings_value(target.to_str().unwrap(), 1, Some(99))),
            now,
        )
        .await;
        assert_eq!(
            report.outcomes[0],
            AutoBookBackupOutcome {
                book_id: "b1".into(),
                due: true,
                ok: true,
                code: None,
            }
        );
        // 7 份 → keep 默认 5 → 最旧两份被轮换删除。
        assert_eq!(std::fs::read_dir(&domain).unwrap().count(), 5);
        assert!(!domain.join(stamp_archive_name(now - 6 * HOUR_MS)).exists());
        assert!(!domain.join(stamp_archive_name(now - 5 * HOUR_MS)).exists());
    }

    // ── settings 路由（GET/PUT /api/v1/project/backup-settings）──

    fn settings_runtime(root: &std::path::Path) -> crate::server::books_routes::BooksRuntime {
        use crate::llm::agent_router::{AgentRouter, LlmEndpointConfig};
        use crate::pipeline::merged_audit::RevisionGate;
        use std::sync::Arc;
        crate::server::books_routes::BooksRuntime {
            hub: Arc::new(crate::server::sse::BroadcastHub::new()),
            state: Arc::new(crate::state::manager::StateManager::new(root.to_path_buf())),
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

    fn settings_app(root: &std::path::Path) -> axum::Router {
        axum::Router::new()
            .route(
                "/api/v1/project/backup-settings",
                axum::routing::get(get_backup_settings).put(put_backup_settings),
            )
            .with_state(settings_runtime(root))
    }

    fn settings_request(
        method: &str,
        body: Option<&serde_json::Value>,
    ) -> axum::http::Request<axum::body::Body> {
        let builder = axum::http::Request::builder()
            .method(method)
            .uri("/api/v1/project/backup-settings")
            .header("content-type", "application/json");
        match body {
            Some(value) => builder
                .body(axum::body::Body::from(serde_json::to_vec(value).unwrap()))
                .unwrap(),
            None => builder.body(axum::body::Body::empty()).unwrap(),
        }
    }

    #[tokio::test]
    async fn settings_roundtrip_persists_and_zero_removes_key() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        std::fs::write(root.join("inkos.json"), r#"{"name":"x"}"#).unwrap();
        let app = settings_app(root);

        let empty = app
            .clone()
            .oneshot(settings_request("GET", None))
            .await
            .unwrap();
        assert_eq!(empty.status(), StatusCode::OK);
        let body: serde_json::Value = {
            let bytes = axum::body::to_bytes(empty.into_body(), usize::MAX)
                .await
                .unwrap();
            serde_json::from_slice(&bytes).unwrap()
        };
        assert_eq!(
            body,
            json!({ "directory": "", "keepPerBook": null, "intervalHours": 0 })
        );

        let put = app
            .clone()
            .oneshot(settings_request(
                "PUT",
                Some(&json!({ "directory": "/Users/me/inkos-backups", "keepPerBook": 3, "intervalHours": 24 })),
            ))
            .await
            .unwrap();
        assert_eq!(put.status(), StatusCode::OK);
        let saved: serde_json::Value =
            serde_json::from_str(&std::fs::read_to_string(root.join("inkos.json")).unwrap())
                .unwrap();
        assert_eq!(
            saved.get("backup"),
            Some(
                &json!({ "directory": "/Users/me/inkos-backups", "keepPerBook": 3, "intervalHours": 24 })
            )
        );

        // 越界 500 平铺（trash-retention 同位；文案两腿同）。
        let bad = app
            .clone()
            .oneshot(settings_request(
                "PUT",
                Some(&json!({ "intervalHours": BOOK_BACKUP_INTERVAL_MAX + 1 })),
            ))
            .await
            .unwrap();
        assert_eq!(bad.status(), StatusCode::INTERNAL_SERVER_ERROR);
        let bad_keep = app
            .clone()
            .oneshot(settings_request("PUT", Some(&json!({ "keepPerBook": 53 }))))
            .await
            .unwrap();
        assert_eq!(bad_keep.status(), StatusCode::INTERNAL_SERVER_ERROR);

        // 0 值摘键（配置回归「没配过」形态），其余键保留。
        let zero = app
            .oneshot(settings_request(
                "PUT",
                Some(&json!({ "intervalHours": 0 })),
            ))
            .await
            .unwrap();
        assert_eq!(zero.status(), StatusCode::OK);
        let saved: serde_json::Value =
            serde_json::from_str(&std::fs::read_to_string(root.join("inkos.json")).unwrap())
                .unwrap();
        assert_eq!(
            saved.get("backup"),
            Some(&json!({ "directory": "/Users/me/inkos-backups", "keepPerBook": 3 }))
        );
    }

    #[tokio::test]
    async fn settings_get_degrades_on_missing_config() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        let app = settings_app(root);
        let response = app.oneshot(settings_request("GET", None)).await.unwrap();
        assert_eq!(response.status(), StatusCode::OK);
        let bytes = axum::body::to_bytes(response.into_body(), usize::MAX)
            .await
            .unwrap();
        let body: serde_json::Value = serde_json::from_slice(&bytes).unwrap();
        assert_eq!(
            body,
            json!({ "directory": "", "keepPerBook": null, "intervalHours": 0 })
        );
    }

    #[tokio::test]
    async fn settings_put_refuses_non_object_root() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        std::fs::write(root.join("inkos.json"), "[1]").unwrap();
        let app = settings_app(root);
        let response = app
            .oneshot(settings_request(
                "PUT",
                Some(&json!({ "intervalHours": 24 })),
            ))
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::INTERNAL_SERVER_ERROR);
        let bytes = axum::body::to_bytes(response.into_body(), usize::MAX)
            .await
            .unwrap();
        let body: serde_json::Value = serde_json::from_slice(&bytes).unwrap();
        // config_refused 形态（PROJECT_CONFIG_INVALID 信封；配置逐字节不动）。
        assert_eq!(body["error"]["code"], "PROJECT_CONFIG_INVALID");
        assert_eq!(
            std::fs::read_to_string(root.join("inkos.json")).unwrap(),
            "[1]"
        );
    }
}
