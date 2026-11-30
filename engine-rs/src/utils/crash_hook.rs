//! 引擎二进制崩溃钩子（R94 批一/1731 号）——可读 crash dump 落诊断目录。
//!
//! Y15 形态（与壳 `src-tauri/src/observability/crash.rs` 同款）：panic →
//! `crash-<unix_nanos>.json`（timestamp/thread/payload/backtrace）+ 按修改
//! 时间 LRU 保留 10 份；写完 dump 后仍调默认 handler（保持终端输出）。
//! 落点与渲染进程诊断同目录：`<root>/.inkos/diagnostics/`。
//!
//! 装配约束（674 号）：**只在 bin 入口装配**（inkos-engine-server main，
//! 与 diag_log init_from_env 同一装配纪律）——lib 与 bench 永不 set_hook
//!（进程级全局状态，测试并行会互抢）。测试只测纯 I/O 面与 collect 面，
//! 不碰全局 hook。

use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};

/// 保留的最近 crash dump 数量（超出按修改时间删最旧的）。
const MAX_CRASH_DUMPS: usize = 10;

/// Crash dump 结构（与壳 CrashDump 同键面；JSON 序列化）。
#[derive(Debug, Serialize, Deserialize)]
pub struct CrashDump {
    pub timestamp: u64,
    pub thread: String,
    pub payload: String,
    pub backtrace: String,
}

/// 诊断目录（与 `server::diagnostics_routes::diagnostics_dir` 同一落点——
/// 渲染进程报告与 crash dump 同目录归档）。
pub fn crash_dir(root: &Path) -> PathBuf {
    root.join(".inkos").join("diagnostics")
}

/// 从 `PanicHookInfo` 提取崩溃现场（纯函数，可测）。
pub fn collect_dump(panic_info: &std::panic::PanicHookInfo<'_>) -> CrashDump {
    let timestamp = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);

    let thread = std::thread::current()
        .name()
        .unwrap_or("<unnamed>")
        .to_string();

    // panic! 的 payload 可能是 &str（字面量）或 String（格式化）——两种都要取到。
    let payload = panic_info
        .payload()
        .downcast_ref::<&str>()
        .map(|s| s.to_string())
        .or_else(|| panic_info.payload().downcast_ref::<String>().cloned())
        .unwrap_or_else(|| "Box<Any>".to_string());

    let backtrace = std::backtrace::Backtrace::force_capture().to_string();

    CrashDump {
        timestamp,
        thread,
        payload,
        backtrace,
    }
}

/// 写一个 crash dump 并做 LRU 清理（纯 I/O，不碰全局 hook 状态）。
///
/// 文件名用纳秒：同一秒内多次 panic（多线程崩溃风暴）会算出相同的秒级
/// 时间戳，两个线程并发写同一路径会把 JSON 写成交错的半截内容。
pub fn write_crash_dump(dir: &Path, dump: &CrashDump) {
    use std::fs;

    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);

    if fs::create_dir_all(dir).is_err() {
        return;
    }

    let dump_path = dir.join(format!("crash-{nanos}.json"));
    if let Ok(json) = serde_json::to_string_pretty(dump) {
        let _ = fs::write(&dump_path, json);
    }

    // LRU 清理（保留最近 MAX_CRASH_DUMPS 个）
    if let Ok(entries) = fs::read_dir(dir) {
        let mut files: Vec<_> = entries
            .filter_map(Result::ok)
            .filter(|e| {
                e.file_name()
                    .to_str()
                    .map(|n| n.starts_with("crash-") && n.ends_with(".json"))
                    .unwrap_or(false)
            })
            .collect();

        // 按修改时间排序（最新在前）
        files.sort_by_key(|e| {
            std::cmp::Reverse(
                e.metadata()
                    .and_then(|m| m.modified())
                    .unwrap_or(SystemTime::UNIX_EPOCH),
            )
        });

        for old_file in files.iter().skip(MAX_CRASH_DUMPS) {
            let _ = fs::remove_file(old_file.path());
        }
    }
}

/// 装配全局 panic hook（**bin 入口专用**——674 号约束）。
///
/// dump 落 `<root>/.inkos/diagnostics/crash-<nanos>.json`；写完仍调默认
/// handler 保持终端输出。诊断目录创建失败不阻装配（崩溃时尽力而为）。
pub fn install(root: &Path) {
    let dir = crash_dir(root);
    let default_panic = std::panic::take_hook();
    std::panic::set_hook(Box::new(move |panic_info| {
        write_crash_dump(&dir, &collect_dump(panic_info));
        default_panic(panic_info);
    }));
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_dir() -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "r94-crash-{}-{}",
            std::process::id(),
            SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .map(|d| d.as_nanos())
                .unwrap_or(0)
        ));
        std::fs::create_dir_all(&dir).expect("create temp");
        dir
    }

    #[test]
    fn write_and_lru_cleanup_keeps_only_recent_dumps() {
        let dir = temp_dir();
        for i in 0..12 {
            write_crash_dump(
                &dir,
                &CrashDump {
                    timestamp: i as u64,
                    thread: "t".into(),
                    payload: format!("boom-{i}"),
                    backtrace: String::new(),
                },
            );
        }
        let mut names: Vec<String> = std::fs::read_dir(&dir)
            .expect("read dir")
            .filter_map(Result::ok)
            .filter_map(|e| e.file_name().to_str().map(String::from))
            .collect();
        names.sort();
        assert_eq!(names.len(), MAX_CRASH_DUMPS, "LRU 应只保留 10 份");
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn crash_dir_matches_diagnostics_dir() {
        let root = Path::new("/tmp/whatever");
        assert_eq!(crash_dir(root), root.join(".inkos").join("diagnostics"));
    }
}
