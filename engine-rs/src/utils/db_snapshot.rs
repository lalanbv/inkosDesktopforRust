//! SQLite 快照化备份与滚动库快照（R95/1733 号）。
//!
//! 施工图 v14 §3.4：**备份走快照**——字节拷贝在 WAL 活跃下是撕裂拷贝
//!（主文件落后于 -wal，包内库丢最近事务），SQLite 官方正路是在线备份
//! 接口。Rust 腿走 rusqlite `backup` 特性（Cargo 已启用）；产物是单个
//! 库文件，不再连带预写日志与共享内存文件（staging 内 `*.db-wal`/
//! `*.db-shm` 剔除）。TS 腿镜像用 `node:sqlite` `backup()`（Node ≥22.16，
//! 运行时探测；不可用回退字节拷贝并 warn）。
//!
//! **滚动库快照**：每次导出备份时，用户数据库（worlds 互动叙事库 +
//! works 故事记忆）另留最近两份独立快照（每日至多一次），与现有备份
//! 目录并存——包内备份是「导出时刻」单点，滚动快照给的是「最近两日」
//! 的时间梯度，单点损坏（如导出本身带进坏库）时仍有前一日可退。
//!
//! 失败面：逐库隔离——单库快照失败跳过并计数（诊断条），不阻断导出。

use std::path::{Path, PathBuf};
use std::time::Duration;

/// 快照保留份数（施工图：最近两份）。
pub const DB_SNAPSHOT_KEEP: usize = 2;

// ── 备份包体积守卫（R95 批二/1735 号）——告警不阻断（用户数据无价）──

/// 导出包体积告警阈值（字节）。
pub const BACKUP_EXPORT_WARN_BYTES: u64 = 256 * 1024 * 1024;
/// 滚动快照目录体积告警阈值（字节）。
pub const DB_SNAPSHOT_WARN_BYTES: u64 = 64 * 1024 * 1024;

/// 体积告警行（纯函数：超阈值 → 一行诊断文案；未超 → None）。
/// 双腿同文案（TS backup-snapshot sizeWarnLine 镜像）。
pub fn size_warn_line(total_bytes: u64, threshold_bytes: u64, subject: &str) -> Option<String> {
    if total_bytes <= threshold_bytes {
        return None;
    }
    let over_mb = (total_bytes - threshold_bytes).div_ceil(1024 * 1024);
    Some(format!(
        "backup size warning: {subject} is {over_mb}MB over the {}MB guide ({subject})",
        threshold_bytes / (1024 * 1024)
    ))
}

/// 目录递归字节统计（滚动快照守卫用；IO 失败条目按 0 计）。
fn dir_total_bytes(dir: &Path) -> u64 {
    let mut total = 0u64;
    let Ok(entries) = std::fs::read_dir(dir) else {
        return 0;
    };
    for child in entries.filter_map(Result::ok) {
        let path = child.path();
        if path.is_dir() {
            total += dir_total_bytes(&path);
        } else if let Ok(meta) = std::fs::metadata(&path) {
            total += meta.len();
        }
    }
    total
}

/// 单库快照：源库在线备份 API → 目标单文件（WAL 内容随备份读出，
/// 目标自洽——全新连接 quick_check 可过）。
pub fn snapshot_sqlite_db(source: &Path, target: &Path) -> rusqlite::Result<()> {
    if let Some(parent) = target.parent() {
        let _ = std::fs::create_dir_all(parent);
    }
    let src = open_readonly(source)?;
    let mut dst = rusqlite::Connection::open(target)?;
    let backup = rusqlite::backup::Backup::new(&src, &mut dst)?;
    backup.run_to_completion(64, Duration::from_millis(5), None)?;
    Ok(())
}

fn open_readonly(source: &Path) -> rusqlite::Result<rusqlite::Connection> {
    rusqlite::Connection::open_with_flags(source, rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY)
}

/// 判定路径是否为 sqlite 主库文件（`.db` 结尾且不是 `-wal`/`-shm` 附属）。
/// 附属文件名形态是 `<库名>.db-wal`/`<库名>.db-shm`（`.db` 结尾判定会误中
/// `-wal`/`-shm`——它们的名字以 `-wal`/`-shm` 结尾而非 `.db`，此处用
/// ends_with(".db") 已可区分；防御性保留双判）。
pub fn is_sqlite_main_db(file_name: &str) -> bool {
    file_name.ends_with(".db") && !file_name.ends_with(".db-wal") && !file_name.ends_with(".db-shm")
}

/// staging 后处理：对 staging 内每个 `.db` 主库文件，用源树对应文件
/// （staging 结构镜像项目根）走在线备份 API 覆盖字节拷贝产物；同时剔除
/// staging 内的 `*.db-wal`/`*.db-shm`（快照产物自洽，附属文件带进包只会
/// 在还原时把旧日志混进新库）。返回（快照成功数, 剔除附属文件数）。
pub fn snapshot_staging_databases(root: &Path, staging: &Path) -> std::io::Result<(usize, usize)> {
    let mut snapshotted = 0usize;
    let mut dropped = 0usize;
    let mut db_files: Vec<PathBuf> = Vec::new();
    collect_main_db_files(staging, &mut db_files)?;
    for staging_db in db_files {
        let file_name = staging_db
            .file_name()
            .map(|n| n.to_string_lossy().to_string())
            .unwrap_or_default();
        if !is_sqlite_main_db(&file_name) {
            // 附属文件（-wal/-shm）：从包里剔除
            let _ = std::fs::remove_file(&staging_db);
            dropped += 1;
            continue;
        }
        let relative = staging_db
            .strip_prefix(staging)
            .map(|p| p.to_path_buf())
            .map_err(std::io::Error::other)?;
        let source_db = root.join(&relative);
        if !source_db.is_file() {
            continue; // staging 里多出的杂散文件不动
        }
        // 快照替换失败保留字节拷贝产物（次优仍可用）——不阻断导出。
        if snapshot_sqlite_db(&source_db, &staging_db).is_ok() {
            snapshotted += 1;
        }
    }
    Ok((snapshotted, dropped))
}

fn collect_main_db_files(dir: &Path, out: &mut Vec<PathBuf>) -> std::io::Result<()> {
    for child in std::fs::read_dir(dir)? {
        let child = child?;
        let path = child.path();
        if path.is_dir() {
            collect_main_db_files(&path, out)?;
        } else {
            let name = child.file_name().to_string_lossy().to_string();
            if name.ends_with(".db") || name.ends_with(".db-wal") || name.ends_with(".db-shm") {
                out.push(path);
            }
        }
    }
    Ok(())
}

/// 用户数据库清单（滚动快照范围）：worlds 互动叙事库 + works 故事记忆。
/// 与 TS 腿 collectUserDbPaths 同规则。
pub fn collect_user_db_paths(root: &Path) -> Vec<PathBuf> {
    let mut out = Vec::new();
    let worlds = root.join("worlds");
    if let Ok(entries) = std::fs::read_dir(&worlds) {
        for world in entries.filter_map(Result::ok) {
            let runs = world.path().join("runs");
            let Ok(runs_entries) = std::fs::read_dir(&runs) else {
                continue;
            };
            for run in runs_entries.filter_map(Result::ok) {
                let play_db = run.path().join("play.db");
                if play_db.is_file() {
                    out.push(play_db);
                }
            }
        }
    }
    let works = root.join("works");
    if let Ok(entries) = std::fs::read_dir(&works) {
        for work in entries.filter_map(Result::ok) {
            let memory_db = work.path().join("source").join("story").join("memory.db");
            if memory_db.is_file() {
                out.push(memory_db);
            }
        }
    }
    out
}

/// 毫秒 → UTC 紧凑日期 `YYYYMMDD`（Hinnant civil_from_days；无 chrono 依赖）。
pub fn utc_date_compact(now_ms: u64) -> String {
    let days = (now_ms / 86_400_000) as i64;
    // civil_from_days：1970-01-01 = 0
    let z = days + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = (z - era * 146_097) as u64;
    let yoe = (doe - doe / 1460 + doe / 36524 - doe / 146_096) / 365;
    let y = yoe as i64 + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let y = if m <= 2 { y + 1 } else { y };
    format!("{y:04}{m:02}{d:02}")
}

/// 每日至多一次的滚动快照：`.inkos/backups/db-snapshots/<YYYYMMDD>/<slug>.db`。
/// 当日目录已存在（已有快照）→ 跳过；写完按目录名（日期序）保留最近
/// [`DB_SNAPSHOT_KEEP`] 份。返回诊断描述（写了几份/跳过/删除几份旧档）。
pub fn write_daily_db_snapshots(root: &Path, now_ms: u64) -> std::io::Result<String> {
    let dir = root.join(".inkos").join("backups").join("db-snapshots");
    let today = utc_date_compact(now_ms);
    let today_dir = dir.join(&today);
    if today_dir.is_dir() {
        return Ok(format!(
            "db-snapshots {today}: skipped (snapshot for today already exists)"
        ));
    }
    std::fs::create_dir_all(&today_dir)?;
    let mut written = 0usize;
    let mut failed = 0usize;
    for db_path in collect_user_db_paths(root) {
        let relative = match db_path.strip_prefix(root) {
            Ok(p) => p.to_string_lossy().to_string().replace('\\', "/"),
            Err(_) => continue,
        };
        let slug = relative.replace('/', "__");
        // slug 已含原扩展名（相对路径整体替换分隔符）——不再追加 .db。
        let target = today_dir.join(slug);
        if snapshot_sqlite_db(&db_path, &target).is_ok() {
            written += 1;
        } else {
            failed += 1;
            let _ = std::fs::remove_file(&target);
        }
    }
    // 保留最近 DB_SNAPSHOT_KEEP 份（目录名即日期序）
    let mut day_dirs: Vec<String> = std::fs::read_dir(&dir)?
        .filter_map(Result::ok)
        .filter_map(|e| e.file_name().to_str().map(String::from))
        .filter(|name| name.len() == 8 && name.chars().all(|c| c.is_ascii_digit()))
        .collect();
    day_dirs.sort();
    let keep = day_dirs.len().saturating_sub(DB_SNAPSHOT_KEEP);
    let mut removed = 0usize;
    for stale in day_dirs.iter().take(keep) {
        if std::fs::remove_dir_all(dir.join(stale)).is_ok() {
            removed += 1;
        }
    }
    let mut base =
        format!("db-snapshots {today}: wrote {written} (failed {failed}), rotated {removed} old");
    // R95 批二/1735 号：滚动快照目录体积守卫（告警不阻断）。
    if let Some(warning) = size_warn_line(
        dir_total_bytes(&dir),
        DB_SNAPSHOT_WARN_BYTES,
        "db-snapshots dir",
    ) {
        base.push_str(" | ");
        base.push_str(&warning);
    }
    Ok(base)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_dir() -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "r95-snap-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|d| d.as_nanos())
                .unwrap_or(0)
        ));
        std::fs::create_dir_all(&dir).expect("create temp");
        dir
    }

    fn seed_db(path: &Path, rows: usize) {
        if let Some(parent) = path.parent() {
            std::fs::create_dir_all(parent).expect("parent");
        }
        let conn = rusqlite::Connection::open(path).expect("open");
        conn.pragma_update(None, "journal_mode", "WAL")
            .expect("wal");
        conn.execute_batch("CREATE TABLE t (v TEXT NOT NULL);")
            .expect("create");
        for i in 0..rows {
            conn.execute("INSERT INTO t (v) VALUES (?1)", [format!("row-{i}")])
                .expect("insert");
        }
        // 保持 WAL 活跃：不主动 checkpoint（close 后 sqlite 会做一次 truncate
        // checkpoint——所以夹具的并发写必须在快照进行中另行持有连接，见
        // backup_routes 的并发夹具；此处单测只验快照语义本身）。
        conn.close().expect("close");
    }

    #[test]
    fn snapshot_produces_single_selfcontained_file() {
        let dir = temp_dir();
        let source = dir.join("src").join("x.db");
        seed_db(&source, 7);
        let target = dir.join("dst").join("x.db");
        snapshot_sqlite_db(&source, &target).expect("snapshot");
        assert!(target.is_file());
        assert!(
            !target.with_file_name("x.db-wal").exists(),
            "快照产物不带 wal"
        );
        assert!(
            !target.with_file_name("x.db-shm").exists(),
            "快照产物不带 shm"
        );
        // 全新连接可读且行数一致
        let conn = rusqlite::Connection::open_with_flags(
            &target,
            rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY,
        )
        .expect("reopen");
        let count: i64 = conn
            .query_row("SELECT COUNT(*) FROM t", [], |row| row.get(0))
            .expect("count");
        assert_eq!(count, 7);
        let check: String = conn
            .query_row("PRAGMA quick_check", [], |row| row.get(0))
            .expect("quick_check");
        assert_eq!(check, "ok");
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn staging_pass_snapshots_dbs_and_drops_sidecars() {
        let dir = temp_dir();
        let root = dir.join("root");
        let staging = dir.join("staging");
        seed_db(
            &root
                .join("works")
                .join("b1")
                .join("source")
                .join("story")
                .join("memory.db"),
            3,
        );
        // staging 里手工放置字节拷贝产物 + 附属文件
        let staging_db = staging
            .join("works")
            .join("b1")
            .join("source")
            .join("story")
            .join("memory.db");
        std::fs::create_dir_all(staging_db.parent().expect("parent")).expect("mkdir");
        std::fs::copy(
            root.join("works")
                .join("b1")
                .join("source")
                .join("story")
                .join("memory.db"),
            &staging_db,
        )
        .expect("copy");
        let staging_wal = staging_db.with_file_name("memory.db-wal");
        std::fs::write(&staging_wal, b"stale-wal").expect("write wal");
        let staging_shm = staging_db.with_file_name("memory.db-shm");
        std::fs::write(&staging_shm, b"stale-shm").expect("write shm");

        let (snapshotted, dropped) = snapshot_staging_databases(&root, &staging).expect("pass");
        assert_eq!(snapshotted, 1, "主库被快照替换");
        assert_eq!(dropped, 2, "wal/shm 被剔除");
        assert!(!staging_wal.exists());
        assert!(!staging_shm.exists());
        let conn = rusqlite::Connection::open_with_flags(
            &staging_db,
            rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY,
        )
        .expect("reopen");
        let count: i64 = conn
            .query_row("SELECT COUNT(*) FROM t", [], |row| row.get(0))
            .expect("count");
        assert_eq!(count, 3, "快照替换后行数与源一致");
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn daily_snapshots_write_rotate_and_skip_same_day() {
        let dir = temp_dir();
        let root = dir.join("root");
        seed_db(
            &root
                .join("worlds")
                .join("w1")
                .join("runs")
                .join("main")
                .join("play.db"),
            2,
        );
        seed_db(
            &root
                .join("works")
                .join("b1")
                .join("source")
                .join("story")
                .join("memory.db"),
            1,
        );

        let day1_ms = 1_795_000_000_000u64; // golden 同源：20261118
        assert_eq!(utc_date_compact(day1_ms), "20261118");
        let message = write_daily_db_snapshots(&root, day1_ms).expect("day1");
        assert!(message.contains("wrote 2"), "两库各一份: {message}");
        let snapshot_dir = root.join(".inkos").join("backups").join("db-snapshots");
        assert!(snapshot_dir
            .join("20261118")
            .join("worlds__w1__runs__main__play.db")
            .is_file());
        assert!(snapshot_dir
            .join("20261118")
            .join("works__b1__source__story__memory.db")
            .is_file());

        // 同日再跑 → 跳过
        let message = write_daily_db_snapshots(&root, day1_ms + 1_000).expect("same day");
        assert!(message.contains("skipped"), "{message}");

        // 次日 + 后日 → 轮转只留最近 2 份
        let day2_ms = day1_ms + 86_400_000;
        write_daily_db_snapshots(&root, day2_ms).expect("day2");
        let day3_ms = day1_ms + 2 * 86_400_000;
        write_daily_db_snapshots(&root, day3_ms).expect("day3");
        assert!(!snapshot_dir.join("20261118").is_dir(), "最旧档被轮转删除");
        assert!(snapshot_dir.join("20261119").is_dir());
        assert!(snapshot_dir.join("20261120").is_dir());
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn size_warn_line_threshold_and_copy() {
        assert_eq!(size_warn_line(100, 256 * 1024 * 1024, "x"), None);
        let warning = size_warn_line(
            256 * 1024 * 1024 + 3 * 1024 * 1024,
            256 * 1024 * 1024,
            "backup archive staging",
        )
        .expect("over threshold");
        assert!(warning.contains("3MB over"), "{warning}");
        assert!(warning.contains("backup archive staging"));
    }

    #[test]
    fn sqlite_main_db_discrimination() {
        assert!(is_sqlite_main_db("play.db"));
        assert!(is_sqlite_main_db("memory.db"));
        assert!(!is_sqlite_main_db("play.db-wal"));
        assert!(!is_sqlite_main_db("memory.db-shm"));
    }
}
