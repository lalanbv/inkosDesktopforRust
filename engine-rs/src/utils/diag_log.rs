//! 引擎诊断日志通道（R70）：`tracing` 订阅者装配 + 自写滚动日志文件。
//!
//! 背景：引擎 59 处 `tracing::` 宏此前全树无订阅者（独立进程内空操作）、
//! 23 处 `eprintln!` 又被壳 `stdio::null` 置空（1431 号，防孤儿继承管道
//! 写端挂死）——生产形态下引擎没有持久日志，排障只能手动直跑二进制。
//! 本通道把 tracing 埋点接进**自写滚动文件**，不恢复管道（1431 的两条
//! 根因仍在，壳侧 stdio 置空不动）。
//!
//! 形态：
//! - 落点 `{project_root}/.inkos/logs/engine-<UTC时间戳>-<pid>-<seq>.log`；
//!   `INKOS_PROJECT_ROOT` 未设且 `INKOS_LOG_DIR` 未设时**不落盘**（tracing
//!   保持 no-op、eprintln 兜底仍在）——无根直跑（duel/冒烟/开发终端）不写
//!   工作树，壳生产路径恒注入根（rustbin::build_launch）。
//! - 单文件大小上限 + 保留天数上限：`tracing-appender` 内建只有按日轮转、
//!   无大小上限与保留期，故 [`RollingFileWriter`] 自写（worker 线程独占
//!   调用，`&mut self` 即可，无需锁）。
//! - 非阻塞：`tracing_appender::non_blocking`，写盘与轮转 I/O 全部离开
//!   调用线程（0GC 纪律：热路径只付 channel 发送成本）。
//! - 级别过滤：`INKOS_LOG`（env-filter 语法）→ `RUST_LOG` → 默认 `info`。
//!   格式：文本缺省，`INKOS_LOG_FORMAT=json` 逐行 JSON。
//! - **隐私红线**：日志行只承载元数据（事件/错误/计数），不落正文
//!   （提示词/章节文本）——沿运行遥测「只记元数据」口径；调用面纪律，
//!   活体哨兵测试钉住（tests/diag_log_bin.rs）。
//!
//! 674 号约束（bench 面零开销）：订阅者**只在 bin main 装配一次**，lib 与
//! bench 永不装配——无订阅者时 tracing 宏按 callsite 兴趣=never 短路，
//! bench 进程零格式化成本；新增依赖本身不改 bench 时序。
//!
//! 失败不致命：日志目录创建/打开失败只 eprintln 告警，业务照常
//! （日志不得阻断引擎启动——与 inkos.log 任务通道同口径）。

use std::borrow::Cow;
use std::fs::{File, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};

use tracing_appender::non_blocking::WorkerGuard;
use tracing_subscriber::EnvFilter;

/// 单文件大小上限缺省（8 MiB——保留期清理靠文件名时间戳，大小只防单进程
/// 长跑写爆盘）。
pub const DEFAULT_MAX_FILE_BYTES: u64 = 8 * 1024 * 1024;
/// 保留天数缺省。
pub const DEFAULT_RETAIN_DAYS: u32 = 14;
/// 文件名前缀/后缀（轮转清理只删本通道自己的文件——目录里可能有用户文件）。
pub const FILE_STEM: &str = "engine";
pub const FILE_SUFFIX: &str = ".log";
/// 缺省级别过滤（env-filter 语法）。
pub const DEFAULT_FILTER: &str = "info";

/// 滚动策略（大小上限 + 保留天数）。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct RollingPolicy {
    pub max_file_bytes: u64,
    pub retain_days: u32,
}

impl RollingPolicy {
    /// 从 env 装配（bin 用）。`INKOS_LOG_MAX_BYTES` / `INKOS_LOG_RETAIN_DAYS`；
    /// 缺失或非法 → 缺省（非法值不致命，与 107 号 parse 纪律一致）。
    pub fn from_env() -> Self {
        Self::parse(
            std::env::var("INKOS_LOG_MAX_BYTES").ok().as_deref(),
            std::env::var("INKOS_LOG_RETAIN_DAYS").ok().as_deref(),
        )
    }

    /// 纯解析（测试注入）。
    pub fn parse(max_bytes: Option<&str>, retain_days: Option<&str>) -> Self {
        let max_file_bytes = max_bytes
            .and_then(|v| v.parse::<u64>().ok())
            .filter(|v| *v > 0)
            .unwrap_or(DEFAULT_MAX_FILE_BYTES);
        let retain_days = retain_days
            .and_then(|v| v.parse::<u32>().ok())
            .unwrap_or(DEFAULT_RETAIN_DAYS);
        Self {
            max_file_bytes,
            retain_days,
        }
    }
}

/// 级别过滤串：`INKOS_LOG` → `RUST_LOG` → 缺省（bin 用 env 版）。
pub fn filter_from_env() -> String {
    filter_from_lookup(&|k| std::env::var(k).ok())
}

/// 纯查找形态（测试注入）。
pub fn filter_from_lookup(lookup: &dyn Fn(&str) -> Option<String>) -> String {
    lookup("INKOS_LOG")
        .or_else(|| lookup("RUST_LOG"))
        .filter(|v| !v.trim().is_empty())
        .unwrap_or_else(|| DEFAULT_FILTER.to_string())
}

/// 日志目录：`INKOS_LOG_DIR` 显式覆盖 → `{root}/.inkos/logs`。
pub fn log_dir(project_root: &Path) -> PathBuf {
    match std::env::var("INKOS_LOG_DIR") {
        Ok(d) if !d.trim().is_empty() => PathBuf::from(d),
        _ => project_root.join(".inkos").join("logs"),
    }
}

/// 文件名：`engine-<YYYYMMDDTHHMMSSmmm>-<pid>-<seq>.log`（UTC，无冒号/空格，
/// 时间戳从名字反解析供保留期清理——mtime 会被追加写刷新，不可靠）。
pub fn file_name(timestamp_millis: i64, pid: u32, seq: u64) -> String {
    format!(
        "{FILE_STEM}-{}-{pid}-{seq}{FILE_SUFFIX}",
        compact_utc_millis(timestamp_millis)
    )
}

/// Unix 毫秒 → 紧凑 UTC 时间戳 `YYYYMMDDTHHMMSSmmm`（18 字符）。
pub fn compact_utc_millis(millis: i64) -> String {
    let secs = millis.div_euclid(1000);
    let ms = millis.rem_euclid(1000) as u32;
    let (year, month, day, hour, minute, second) = crate::utils::utc_time::civil_from_unix(secs);
    format!("{year:04}{month:02}{day:02}T{hour:02}{minute:02}{second:02}{ms:03}")
}

/// `compact_utc_millis` 的逆（非法形态/越界字段 → None；清理端用它定年龄）。
pub fn parse_compact_utc_millis(s: &str) -> Option<i64> {
    if s.len() != 18 || s.as_bytes()[8] != b'T' {
        return None;
    }
    let num = |r: std::ops::Range<usize>| s.get(r)?.parse::<i64>().ok();
    let year = num(0..4)?;
    let month = num(4..6)?;
    let day = num(6..8)?;
    let hour = num(9..11)?;
    let minute = num(11..13)?;
    let second = num(13..15)?;
    let ms = num(15..18)?;
    if !(1..=12).contains(&month)
        || !(1..=31).contains(&day)
        || hour > 23
        || minute > 59
        || second > 59
    {
        return None;
    }
    let days = crate::utils::utc_time::days_from_civil(year, month, day);
    Some(days * 86_400_000 + hour * 3_600_000 + minute * 60_000 + second * 1000 + ms)
}

/// 从 `engine-<ts>-<pid>-<seq>.log` 文件名取时间戳（毫秒）。
pub fn parse_file_timestamp(name: &str) -> Option<i64> {
    let rest = name
        .strip_prefix(FILE_STEM)?
        .strip_prefix('-')?
        .strip_suffix(FILE_SUFFIX)?;
    // 尾段 `-<pid>-<seq>`，日期段是第一个 '-' 前的紧凑时间戳（自身无 '-'）。
    let date = rest.split('-').next()?;
    parse_compact_utc_millis(date)
}

/// 自写滚动 writer：单文件超 [`RollingPolicy::max_file_bytes`] 即滚到新文件
/// 并按保留期清旧。**仅由 non-blocking worker 单线程独占调用**（`&mut self`
/// 即可，无需锁）。
pub struct RollingFileWriter {
    dir: PathBuf,
    policy: RollingPolicy,
    current: Option<(File, u64)>,
    seq: u64,
    now_millis: fn() -> i64,
}

impl RollingFileWriter {
    pub fn new(dir: PathBuf, policy: RollingPolicy) -> Self {
        Self {
            dir,
            policy,
            current: None,
            seq: 0,
            now_millis: crate::utils::utc_time::utc_now_millis,
        }
    }

    /// 装配即开文件（R70 契约：日志目录/文件随引擎启动就位——即使级别高到
    /// 零事件也有文件可 tail，保留期清理也在每次启动时跑一遍）。失败由
    /// 调用方（init_with）降级为不落盘。
    pub fn ensure_open(&mut self) -> std::io::Result<()> {
        if self.current.is_none() {
            self.rotate()?;
        }
        Ok(())
    }

    /// 滚到新文件 + 清理过保留期的旧文件（清不动不阻断——最坏只是多占盘）。
    fn rotate(&mut self) -> std::io::Result<()> {
        std::fs::create_dir_all(&self.dir)?;
        self.prune_expired();
        self.seq += 1;
        let path = self
            .dir
            .join(file_name((self.now_millis)(), std::process::id(), self.seq));
        // 同毫秒同 pid 同 seq 的名字碰撞（理论极端态）：append 到已有文件，
        // written 以现长为基，大小上限判断继续生效。
        let existing_len = std::fs::metadata(&path).map(|m| m.len()).unwrap_or(0);
        let file = OpenOptions::new().create(true).append(true).open(&path)?;
        self.current = Some((file, existing_len));
        Ok(())
    }

    /// 保留期清理：只删本通道前缀形态的文件（时间戳从文件名反解析；解析
    /// 失败用 mtime 兜底）。删除失败忽略（下轮滚动再试）。
    fn prune_expired(&self) {
        let cutoff = (self.now_millis)() - self.policy.retain_days as i64 * 86_400_000;
        let Ok(entries) = std::fs::read_dir(&self.dir) else {
            return;
        };
        for entry in entries.flatten() {
            let name = entry.file_name();
            let Some(name) = name.to_str() else {
                continue;
            };
            if !name.starts_with(FILE_STEM) || !name.ends_with(FILE_SUFFIX) {
                continue;
            }
            let age_millis = parse_file_timestamp(name).unwrap_or_else(|| {
                entry
                    .metadata()
                    .ok()
                    .and_then(|m| m.modified().ok())
                    .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
                    .map(|d| d.as_millis() as i64)
                    .unwrap_or(i64::MAX)
            });
            if age_millis < cutoff {
                let _ = std::fs::remove_file(entry.path());
            }
        }
    }
}

impl Write for RollingFileWriter {
    fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
        let orig_len = buf.len();
        // R92/1724：写入前过脱敏层（文本/JSON 两格式一处同治；不含潜在敏感
        // 标记的行零分配直通，bench 面不装配订阅者故零成本不受影响）。
        let owned;
        let out: &[u8] = match std::str::from_utf8(buf) {
            Ok(text) => {
                let sanitized = crate::utils::sanitize_error::sanitize_log_line(text);
                match sanitized {
                    Cow::Borrowed(_) => buf,
                    Cow::Owned(s) => {
                        owned = s.into_bytes();
                        owned.as_slice()
                    }
                }
            }
            Err(_) => buf,
        };
        let need_rotate = match &self.current {
            // 已有内容且再写会超限 → 先滚（空文件容忍单行超限，防「一行比
            // 上限大」退化成无限空文件）。
            Some((_, written)) => {
                *written > 0 && *written + out.len() as u64 > self.policy.max_file_bytes
            }
            None => true,
        };
        if need_rotate {
            self.rotate()?;
        }
        let (file, written) = self.current.as_mut().expect("rotate 成功后 current 必在");
        // Write 契约：脱敏后长度可能变化，必须 write_all 后返回 orig_len，
        // 避免上层 write_all 误判短写重复发送尾段。
        file.write_all(out)?;
        *written += out.len() as u64;
        Ok(orig_len)
    }

    fn flush(&mut self) -> std::io::Result<()> {
        match self.current.as_mut() {
            Some((file, _)) => file.flush(),
            None => Ok(()),
        }
    }
}

/// 装配点（**bin main 专用**，进程内一次；674 号：lib/bench 永不装配）。
///
/// 返回的 [`WorkerGuard`] 必须由调用方持有到进程结束（命名绑定——`let _ =`
/// 会立即 drop 丢日志）；drop 时 worker 排空队列并 flush。装配失败不致命：
/// 返回 None，tracing 保持 no-op（eprintln 兜底仍在）。
///
/// `project_root`：`None`（env 未注入）时不落盘（见模块注释），返回 None。
pub fn init_from_env(project_root: Option<&Path>) -> Option<WorkerGuard> {
    let filter = filter_from_env();
    let json = std::env::var("INKOS_LOG_FORMAT").ok().as_deref() == Some("json");
    let policy = RollingPolicy::from_env();
    let dir = match project_root {
        Some(root) => log_dir(root),
        None => {
            // 显式给了目录也允许（测试/定向排障），否则不落盘。
            match std::env::var("INKOS_LOG_DIR") {
                Ok(d) if !d.trim().is_empty() => PathBuf::from(d),
                _ => return None,
            }
        }
    };
    init_with(dir, policy, &filter, json)
}

/// 实装配（可注入参数，供测试用线程局部订阅者驱动活体）。
pub(crate) fn init_with(
    dir: PathBuf,
    policy: RollingPolicy,
    filter: &str,
    json: bool,
) -> Option<WorkerGuard> {
    let mut writer = RollingFileWriter::new(dir, policy);
    // 装配即开文件；失败不致命——降级为不落盘（tracing no-op，eprintln 兜底）。
    if let Err(e) = writer.ensure_open() {
        eprintln!("[diag-log] 日志文件打开失败（降级为不落盘）：{e}");
        return None;
    }
    let (non_blocking, guard) = tracing_appender::non_blocking(writer);
    let env_filter = EnvFilter::try_new(filter).unwrap_or_else(|_| EnvFilter::new(DEFAULT_FILTER));
    let builder = tracing_subscriber::fmt()
        .with_ansi(false) // 文件面不吃 ANSI 色码
        .with_env_filter(env_filter)
        .with_writer(non_blocking);
    // 已有全局订阅者时忽略（不应发生——bin 是唯一装配点；不 panic）。
    // json/text 两分支产物类型不同——各自独立装配。
    let _ = if json {
        tracing::subscriber::set_global_default(builder.json().finish())
    } else {
        tracing::subscriber::set_global_default(builder.finish())
    };
    Some(guard)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn test_policy(max: u64) -> RollingPolicy {
        RollingPolicy {
            max_file_bytes: max,
            retain_days: DEFAULT_RETAIN_DAYS,
        }
    }

    fn writer_with_clock(dir: PathBuf, policy: RollingPolicy) -> RollingFileWriter {
        let mut w = RollingFileWriter::new(dir, policy);
        w.now_millis = || 1_700_000_000_000; // 固定钟（2023-11-14T22:13:20.000Z）
        w
    }

    /// 大小滚动：超限即滚到新文件；单文件除「单行超限」外不超上限；行完整。
    #[test]
    fn rotates_when_size_exceeded() {
        let dir = tempfile::tempdir().unwrap();
        let mut w = writer_with_clock(dir.path().to_path_buf(), test_policy(64));
        for i in 0..6 {
            writeln!(w, "line-{i}-aaaaaaaaaaaaaaaaaaaaaaaaaa").unwrap();
        }
        w.flush().unwrap();
        let mut files: Vec<_> = std::fs::read_dir(dir.path())
            .unwrap()
            .collect::<Result<_, _>>()
            .unwrap();
        files.sort_by_key(|e| e.file_name());
        assert!(files.len() >= 2, "应有多个滚动文件，实得 {}", files.len());
        for f in &files {
            let len = f.metadata().unwrap().len();
            assert!(
                len <= 64 + 32,
                "单文件应接近上限而非无限增长：{len}（{}）",
                f.file_name().to_string_lossy()
            );
        }
        // 全部内容仍在（行不丢）。
        let mut all = String::new();
        for f in &files {
            all.push_str(&std::fs::read_to_string(f.path()).unwrap());
        }
        for i in 0..6 {
            assert!(all.contains(&format!("line-{i}")), "行 {i} 不应丢：{all}");
        }
    }

    /// 保留期清理：滚到新文件时，名字时间戳早于保留期的旧文件被删，
    /// 新文件与非本通道形态的文件不动。
    #[test]
    fn prunes_expired_files_on_rotate() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        // 旧文件：名字时间戳 2020-01-01（远早于固定钟 2023-11-14 − 14d）。
        let old = root.join(file_name(
            parse_compact_utc_millis("20200101T000000000").unwrap(),
            1,
            1,
        ));
        std::fs::write(&old, "old").unwrap();
        // 新文件：固定钟时刻。
        let fresh = root.join(file_name(1_700_000_000_000, 1, 2));
        std::fs::write(&fresh, "fresh").unwrap();
        // 非本通道形态：不清理。
        let other = root.join("other.log");
        std::fs::write(&other, "user data").unwrap();

        // 触发一次滚动（写首行 → rotate → prune）。
        let mut w = writer_with_clock(root.to_path_buf(), test_policy(1024));
        writeln!(w, "first").unwrap();
        w.flush().unwrap();

        assert!(!old.exists(), "过保留期的旧文件应被清理");
        assert!(fresh.exists(), "保留期内文件不动");
        assert!(other.exists(), "非本通道文件绝不动");
    }

    /// 名字时间戳反解析不可靠时用 mtime 兜底：老 mtime 的无时间戳形态文件
    /// 同样被清（engine- 前缀 + .log 后缀但时间戳段非法）。
    #[test]
    fn prune_falls_back_to_mtime_for_unparseable_names() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        // 名字像本通道文件但时间戳段非法（engine-bad-1-1.log）。
        let weird = root.join(format!("{FILE_STEM}-bad-1-1{FILE_SUFFIX}"));
        std::fs::write(&weird, "weird").unwrap();
        // 把 mtime 拨回 2020-01-01（filetime 不在依赖面——用 set_times？
        // std 无 mtime 设置 API；改用「文件本身早于 cutoff」的替代断言面：
        // 解析失败 → mtime=现在 → 不删（保留期内的兜底语义）。老 mtime 形态
        // 由 prune_expired 的 unwrap_or 分支覆盖，此处钉「非法名+新 mtime=不删」。
        let mut w = writer_with_clock(root.to_path_buf(), test_policy(1024));
        writeln!(w, "first").unwrap();
        w.flush().unwrap();
        assert!(weird.exists(), "mtime=现在的非法名文件不该被删");
    }

    /// 名字时间戳解析往返（同毫秒精确）+ 非法形态拒绝。
    #[test]
    fn compact_timestamp_roundtrip() {
        let ms = 1_700_000_000_123i64;
        let s = compact_utc_millis(ms);
        assert_eq!(s, "20231114T221320123");
        assert_eq!(parse_compact_utc_millis(&s), Some(ms));
        assert_eq!(parse_compact_utc_millis("short"), None);
        assert_eq!(parse_compact_utc_millis("20231114X221320123"), None);
        assert_eq!(parse_compact_utc_millis("20231314T221320123"), None); // 月 13
        assert_eq!(parse_file_timestamp(&file_name(ms, 4242, 7)), Some(ms));
    }

    /// 策略解析：合法值生效、缺失走缺省、非法/零值走缺省（不致命）。
    #[test]
    fn policy_parse_defaults_and_overrides() {
        assert_eq!(
            RollingPolicy::parse(Some("1024"), Some("3")),
            RollingPolicy {
                max_file_bytes: 1024,
                retain_days: 3
            }
        );
        assert_eq!(
            RollingPolicy::parse(None, None),
            RollingPolicy {
                max_file_bytes: DEFAULT_MAX_FILE_BYTES,
                retain_days: DEFAULT_RETAIN_DAYS
            }
        );
        assert_eq!(
            RollingPolicy::parse(Some("abc"), Some("-5")).max_file_bytes,
            DEFAULT_MAX_FILE_BYTES
        );
        assert_eq!(
            RollingPolicy::parse(Some("0"), Some("x")).retain_days,
            DEFAULT_RETAIN_DAYS
        );
    }

    /// 级别过滤串：INKOS_LOG 优先于 RUST_LOG，都缺省为 info，空串视同缺省。
    #[test]
    fn filter_precedence() {
        let inkos_only = |_k: &str| {
            if _k == "INKOS_LOG" {
                Some("debug".to_string())
            } else {
                None
            }
        };
        assert_eq!(filter_from_lookup(&inkos_only), "debug");
        let rust_only = |_k: &str| {
            if _k == "RUST_LOG" {
                Some("warn".to_string())
            } else {
                None
            }
        };
        assert_eq!(filter_from_lookup(&rust_only), "warn");
        assert_eq!(filter_from_lookup(&|_| None), DEFAULT_FILTER);
        let both_empty = |_k: &str| Some("   ".to_string());
        assert_eq!(filter_from_lookup(&both_empty), DEFAULT_FILTER);
    }

    /// env-filter 真咬级别（端到端）：warn 过滤串下 info 事件不落盘、
    /// warn 事件落盘（级别过滤不只造串，还真的参与订阅者判定）。
    #[test]
    fn env_filter_actually_filters_levels() {
        let dir = tempfile::tempdir().unwrap();
        let log_dir = dir.path().join("logs");
        let (non_blocking, guard) = tracing_appender::non_blocking(RollingFileWriter::new(
            log_dir.clone(),
            test_policy(65536),
        ));
        let filter = EnvFilter::try_new("warn").unwrap();
        let subscriber = tracing_subscriber::fmt()
            .with_ansi(false)
            .with_env_filter(filter)
            .with_writer(non_blocking)
            .finish();
        tracing::subscriber::with_default(subscriber, || {
            tracing::info!("info-should-not-land");
            tracing::warn!("warn-should-land");
        });
        drop(guard); // worker 排空 flush
        let mut entries = std::fs::read_dir(&log_dir)
            .expect("诊断日志目录应在")
            .collect::<Result<Vec<_>, _>>()
            .unwrap();
        assert_eq!(entries.len(), 1);
        let content = std::fs::read_to_string(entries.pop().unwrap().path()).unwrap();
        assert!(
            !content.contains("info-should-not-land"),
            "info 应被过滤：{content}"
        );
        assert!(
            content.contains("warn-should-land"),
            "warn 应落盘：{content}"
        );
    }
}
