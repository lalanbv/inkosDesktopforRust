//! 数据库性质分类与损坏处置决定（R95/1733 号）——TS `core/state/db-integrity.ts`
//! 逐值同构；共享 golden `db-integrity-vectors.json` 双端同读锁死。
//!
//! 数据文件清单核清结论（v14 深化三 §4.1 两格「待核」本轮回写）：
//! - `memory.db`：**按用户数据对待**——有显式用户触发重置面（runner.ts 删
//!   库重建），但内容是逐轮生成累积的创作上下文，自动重建等价丢稿。
//! - `play.db`：**用户数据**（互动叙事逐轮累积）。
//! - `retrieval.db` / `snapshot.db`：**派生可重建**（索引/快照，重建来源
//!   在 works 全文与重新同步）。

/// 库性质（与 TS `DbKind` 同集）。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DbKind {
    UserPlay,
    UserMemory,
    DerivedRetrieval,
    DerivedSnapshot,
    Other,
}

/// 处置动作（与 TS `CorruptionAction` 同集）。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CorruptionAction {
    Healthy,
    IsolateRebuild,
    GuideRecovery,
}

/// 库性质分类（输入 = POSIX 相对路径；Windows 反斜杠调用方先归一——与
/// TS 同样在函数内归一）。判定只看首段+尾段+固定中段，中间 id 不参与。
pub fn classify_db_kind(relative_path: &str) -> DbKind {
    let normalized = relative_path.replace('\\', "/");
    let segments: Vec<&str> = normalized.split('/').filter(|s| !s.is_empty()).collect();
    let file_name = segments.last().copied().unwrap_or("");
    if segments.first() == Some(&"worlds") && file_name == "play.db" {
        return DbKind::UserPlay;
    }
    if file_name == "memory.db" && is_story_memory_path(&segments) {
        return DbKind::UserMemory;
    }
    if normalized == ".inkos/retrieval.db" {
        return DbKind::DerivedRetrieval;
    }
    if file_name == "snapshot.db" {
        return DbKind::DerivedSnapshot;
    }
    DbKind::Other
}

fn is_story_memory_path(segments: &[&str]) -> bool {
    // 2.0 原生书：works/<id>/source/story/memory.db；legacy 书：books/<id>/story/memory.db
    if segments.first() == Some(&"works") {
        return segments.len() == 5 && segments[2] == "source" && segments[3] == "story";
    }
    if segments.first() == Some(&"books") {
        return segments.len() == 4 && segments[2] == "story";
    }
    false
}

/// 损坏处置决定：派生库 → 隔离重建；用户库/未核清面 → 引导恢复。
pub fn decide_corruption_action(kind: DbKind) -> CorruptionAction {
    match kind {
        DbKind::DerivedRetrieval | DbKind::DerivedSnapshot => CorruptionAction::IsolateRebuild,
        _ => CorruptionAction::GuideRecovery,
    }
}

/// 用户库损坏引导文案（双腿逐字同文；golden 钉定）。
pub const DB_INTEGRITY_GUIDE_MESSAGE: &str =
    "Data integrity check failed for this database. Your data was NOT modified automatically. Restore from a backup to recover.";

/// 隔离库旧名：`<原名>.corrupt-<毫秒 base36 大写>`（与 TS isolatedDbPath
/// 同形；隔离不删除）。Rust 无内建 base36，手写数字+大写字母序。
pub fn isolated_db_path(original_path: &str, now_ms: u64) -> String {
    let mut value = now_ms;
    let mut digits = Vec::new();
    const ALPHABET: &[u8] = b"0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ";
    loop {
        digits.push(ALPHABET[(value % 36) as usize]);
        value /= 36;
        if value == 0 {
            break;
        }
    }
    digits.reverse();
    let suffix = String::from_utf8(digits).unwrap_or_default();
    format!("{original_path}.corrupt-{suffix}")
}

/// sqlite 损坏类错误消息判定（打开/schema 失败消息含损坏关键词 → 用户库
/// 引导文案；其他错误原样透出）。与 TS `isSqliteCorruptionMessage` 同判据
/// （大小写不敏感子串）。
pub fn is_sqlite_corruption_message(message: &str) -> bool {
    let lower = message.to_lowercase();
    ["corrupt", "malformed", "not a database", "encrypted"]
        .iter()
        .any(|needle| lower.contains(needle))
}

/// 用户库打开失败的对外文案：损坏类 → 引导恢复（不自动修）；其他 → 原样。
pub fn user_db_open_error(db_path: &str, error_message: &str) -> String {
    if is_sqlite_corruption_message(error_message) {
        format!("{DB_INTEGRITY_GUIDE_MESSAGE} (database: {db_path})")
    } else {
        error_message.to_string()
    }
}

/// 派生库隔离：把库文件与附属（-wal/-shm）改名 `corrupt-<毫秒>`（隔离不
/// 删除）。返回首个成功隔离的旧名（诊断用）；全部不存在时返回 None。
pub fn isolate_derived_db(db_path: &std::path::Path, now_ms: u64) -> Option<String> {
    let stamp = isolated_db_path(&db_path.to_string_lossy(), now_ms);
    let mut first: Option<String> = None;
    for suffix in ["", "-wal", "-shm"] {
        let source = std::path::PathBuf::from(format!("{}{suffix}", db_path.to_string_lossy()));
        if source.exists() {
            let isolated = format!("{stamp}{suffix}");
            if std::fs::rename(&source, &isolated).is_ok() && first.is_none() {
                first = Some(isolated);
            }
        }
    }
    first
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::Value;

    const GOLDEN: &str =
        include_str!("../../../packages/core/src/__tests__/golden/db-integrity-vectors.json");

    #[test]
    fn golden_vectors_lock_classification_and_action() {
        let golden: Value = serde_json::from_str(GOLDEN).expect("valid golden json");
        for vector in golden["vectors"].as_array().expect("vectors array") {
            let path = vector["path"].as_str().expect("path");
            let expect_kind = vector["kind"].as_str().expect("kind");
            let expect_action = vector["action"].as_str().expect("action");
            let kind = classify_db_kind(path);
            let kind_str = match kind {
                DbKind::UserPlay => "user-play",
                DbKind::UserMemory => "user-memory",
                DbKind::DerivedRetrieval => "derived-retrieval",
                DbKind::DerivedSnapshot => "derived-snapshot",
                DbKind::Other => "other",
            };
            assert_eq!(kind_str, expect_kind, "kind 漂移: {path}");
            let action = decide_corruption_action(kind);
            let action_str = match action {
                CorruptionAction::Healthy => "healthy",
                CorruptionAction::IsolateRebuild => "isolate-rebuild",
                CorruptionAction::GuideRecovery => "guide-recovery",
            };
            assert_eq!(action_str, expect_action, "action 漂移: {path}");
        }
        assert_eq!(
            golden["guideMessage"].as_str().expect("guideMessage"),
            DB_INTEGRITY_GUIDE_MESSAGE,
            "引导文案双腿逐字同文"
        );
    }

    #[test]
    fn golden_locks_isolated_db_path_shape() {
        let golden: Value = serde_json::from_str(GOLDEN).expect("valid golden json");
        for vector in golden["isolatedDbPath"].as_array().expect("cases") {
            let original = vector["original"].as_str().expect("original");
            let now_ms = vector["nowMs"].as_u64().expect("nowMs");
            let expected = vector["expected"].as_str().expect("expected");
            assert_eq!(isolated_db_path(original, now_ms), expected);
        }
    }

    #[test]
    fn backslash_input_normalizes_like_ts() {
        assert_eq!(
            classify_db_kind(".inkos\\retrieval.db"),
            DbKind::DerivedRetrieval,
        );
    }

    #[test]
    fn corruption_message_detection_and_user_error_copy() {
        assert!(is_sqlite_corruption_message(
            "file is not a database (SQLITE_NOTADB)"
        ));
        assert!(is_sqlite_corruption_message(
            "database disk image is malformed"
        ));
        assert!(is_sqlite_corruption_message(
            "file is encrypted or is not a database"
        ));
        assert!(!is_sqlite_corruption_message(
            "unable to open database file"
        ));
        assert!(!is_sqlite_corruption_message(
            "SQLITE_BUSY: database is locked"
        ));
        let message = user_db_open_error("/tmp/x/play.db", "database disk image is malformed");
        assert!(message.starts_with(DB_INTEGRITY_GUIDE_MESSAGE));
        assert!(message.contains("/tmp/x/play.db"));
        assert_eq!(
            user_db_open_error("/tmp/x/play.db", "database is locked"),
            "database is locked",
            "非损坏错误原样透出"
        );
    }

    #[test]
    fn isolate_renames_db_and_sidecars_without_delete() {
        let dir = std::env::temp_dir().join(format!(
            "r95-iso-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|d| d.as_nanos())
                .unwrap_or(0)
        ));
        std::fs::create_dir_all(&dir).expect("dir");
        let db = dir.join("retrieval.db");
        std::fs::write(&db, b"corrupt-bytes").expect("write");
        std::fs::write(dir.join("retrieval.db-wal"), b"wal").expect("write wal");
        let isolated = isolate_derived_db(&db, 1_795_000_000_000).expect("isolated");
        assert!(isolated.contains("corrupt-"), "{isolated}");
        assert!(!db.exists(), "原位已搬空");
        assert!(!dir.join("retrieval.db-wal").exists());
        // 隔离产物仍在盘上（隔离不删除）：主库 + wal 各一份
        assert!(
            std::path::Path::new(&isolated).is_file(),
            "主库隔离产物保留"
        );
        std::fs::remove_dir_all(&dir).ok();
    }
}
