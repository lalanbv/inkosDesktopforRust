//! Host API - 插件可调用的系统功能
//!
//! 设计原则：
//! - 每个 API 调用前强制权限检查
//! - 路径操作限制在声明的沙箱内
//! - 所有敏感操作写入审计日志

use super::types::{Capability, PluginError, PluginMetadata};
use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use tracing::{error, warn};

/// Host API 上下文
///
/// `metadata` 用 `Arc` 共享：WASM 执行热路径每次调用 `create_store` 都会
/// `clone()` 一份 HostContext 给独立 Store（状态隔离）。metadata 含 8+ String +
/// capabilities Vec，clone 成本高；改 Arc 后 clone 退化为单次原子递增（~0 分配）。
/// metadata 构造后不可变（仅权限校验 + 日志读取），共享语义安全。`work_dir` 保持
/// owned PathBuf——仅 1 次分配且多处需 owned 路径（join/canonicalize/starts_with），
/// Arc 化反增 Deref/AsRef 摩擦，收益不抵成本。
#[derive(Clone)]
pub struct HostContext {
    /// 插件元数据（包含权限声明）—— Arc 共享，clone 廉价
    pub(crate) metadata: Arc<PluginMetadata>,

    /// 工作目录（插件沙箱根路径）
    pub(crate) work_dir: PathBuf,

    /// `exec_command` 子进程超时。生产恒为 [`EXEC_COMMAND_TIMEOUT`]；
    /// 仅测试用 [`Self::with_exec_timeout`] 缩短，以在秒级内验证 kill 路径
    /// （否则单测需真等 30s，实际会被跳过 → 超时逻辑无覆盖）。
    pub(crate) exec_timeout: std::time::Duration,

    /// 累计写入字节数（跨调用共享）。
    ///
    /// 单次 `write_file` 上限（[`MAX_WRITE_FILE_BYTES`]）不防循环写入：
    /// 1000 次 8 MiB = 8 GiB，每次都"合法"。`Arc<AtomicU64>` 而非普通字段——
    /// `HostContext` 每次 `execute` 被 clone 进新 Store（见 `runtime::create_store`），
    /// 普通字段会随 clone 归零，配额形同虚设。
    pub(crate) written_bytes: Arc<std::sync::atomic::AtomicU64>,

    /// 累计写入上限。生产为 [`DEFAULT_WRITE_QUOTA_BYTES`]，测试可用
    /// [`Self::with_write_quota`] 缩小以避免真写 GB 级数据。
    pub(crate) write_quota: u64,

    /// 累计 `http_get` 请求次数（跨调用共享，同 [`Self::written_bytes`] 的 Arc 理由）。
    ///
    /// 单次响应上限（8 MiB）不防高频调用：插件可循环发请求，既耗宿主带宽，
    /// 也把宿主当作对第三方的流量放大器——目标站点看到的是**宿主 IP**，
    /// 被封禁的是用户而非插件作者。
    pub(crate) http_requests: Arc<std::sync::atomic::AtomicU64>,

    /// 累计 `http_get` 响应字节数（跨调用共享）。请求数上限防高频小请求，
    /// 字节上限防低频大响应——两个维度都需要。
    pub(crate) http_bytes: Arc<std::sync::atomic::AtomicU64>,

    /// `http_get` 累计请求次数上限。生产 [`DEFAULT_HTTP_REQUEST_QUOTA`]。
    pub(crate) http_request_quota: u64,

    /// `http_get` 累计响应字节上限。生产 [`DEFAULT_HTTP_BYTE_QUOTA`]。
    pub(crate) http_byte_quota: u64,
}

impl HostContext {
    /// 创建新的 Host 上下文（metadata 包装进 Arc 供后续廉价 clone）
    pub fn new(metadata: PluginMetadata, work_dir: PathBuf) -> Self {
        Self {
            metadata: Arc::new(metadata),
            work_dir,
            exec_timeout: EXEC_COMMAND_TIMEOUT,
            written_bytes: Arc::new(std::sync::atomic::AtomicU64::new(0)),
            write_quota: DEFAULT_WRITE_QUOTA_BYTES,
            http_requests: Arc::new(std::sync::atomic::AtomicU64::new(0)),
            http_bytes: Arc::new(std::sync::atomic::AtomicU64::new(0)),
            http_request_quota: DEFAULT_HTTP_REQUEST_QUOTA,
            http_byte_quota: DEFAULT_HTTP_BYTE_QUOTA,
        }
    }

    /// 覆盖 `exec_command` 超时（仅测试用：生产走 [`Self::new`] 的默认值）。
    #[cfg(test)]
    pub(crate) fn with_exec_timeout(mut self, timeout: std::time::Duration) -> Self {
        self.exec_timeout = timeout;
        self
    }

    /// 覆盖累计写入配额（仅测试用：避免为验证配额真写 GB 级数据）。
    #[cfg(test)]
    pub(crate) fn with_write_quota(mut self, quota: u64) -> Self {
        self.write_quota = quota;
        self
    }

    /// 累计已写字节数（供指标/诊断）。
    pub fn written_bytes(&self) -> u64 {
        self.written_bytes
            .load(std::sync::atomic::Ordering::Relaxed)
    }

    /// 覆盖 `http_get` 配额（仅测试用：避免为验证配额真发上千请求）。
    #[cfg(test)]
    pub(crate) fn with_http_quota(mut self, requests: u64, bytes: u64) -> Self {
        self.http_request_quota = requests;
        self.http_byte_quota = bytes;
        self
    }

    /// 累计 `http_get` 请求次数（供指标/诊断）。
    pub fn http_requests(&self) -> u64 {
        self.http_requests
            .load(std::sync::atomic::Ordering::Relaxed)
    }

    /// 累计 `http_get` 响应字节数（供指标/诊断）。
    pub fn http_bytes(&self) -> u64 {
        self.http_bytes.load(std::sync::atomic::Ordering::Relaxed)
    }

    /// 检查是否有指定权限
    fn has_capability(&self, cap: &Capability) -> bool {
        self.metadata.capabilities.contains(cap)
    }

    /// 检查是否有文件系统权限（路径匹配）
    fn has_filesystem_capability(&self, path: &Path) -> bool {
        // 规范化 work_dir 和 path 以比较真实路径
        let canonical_work_dir = self.work_dir.canonicalize().ok();
        let canonical_path = path.canonicalize().ok();

        self.metadata.capabilities.iter().any(|cap| {
            if let Capability::Filesystem { path: allowed_path } = cap {
                // 只认绝对路径声明：相对路径的 canonicalize 相对**宿主进程 CWD**
                // 解析（而非插件 work_dir），`filesystem:.` 在 CWD 恰为 work_dir
                // 祖先时会静默放开全量访问。manifest 侧已 fail-closed 拒绝相对路径，
                // 这里是纵深防御——覆盖绕过 manifest 写入的旧 metadata。
                let allowed = Path::new(allowed_path);
                if !allowed.is_absolute() {
                    return false;
                }
                // 尝试规范化允许的路径
                if let Ok(canonical_allowed) = allowed.canonicalize() {
                    if let (Some(ref cwd), Some(ref cp)) = (&canonical_work_dir, &canonical_path) {
                        // 比较规范化后的路径：允许的路径包含 work_dir 或者文件在允许路径下
                        return cwd.starts_with(&canonical_allowed)
                            || cp.starts_with(&canonical_allowed);
                    }
                }
                // 回退到字符串比较（allowed_path 已确认为绝对路径）
                path.starts_with(allowed_path)
            } else {
                false
            }
        })
    }

    /// 规范化路径（确保在沙箱内）
    fn normalize_path(&self, path: &str) -> Result<PathBuf, PluginError> {
        let full_path = self.work_dir.join(path);

        // 规范化路径（解析 .. 和软链接）
        let canonical = full_path
            .canonicalize()
            .map_err(|e| PluginError::PermissionDenied(format!("路径不存在或无法访问: {}", e)))?;

        // 规范化 work_dir（macOS /var 是 /private/var 的符号链接）
        let canonical_work_dir = self
            .work_dir
            .canonicalize()
            .map_err(|e| PluginError::PermissionDenied(format!("工作目录无法访问: {}", e)))?;

        // 确保路径仍在沙箱内
        if !canonical.starts_with(&canonical_work_dir) {
            return Err(PluginError::PermissionDenied(format!(
                "路径逃逸: {} 不在工作目录内",
                canonical.display()
            )));
        }

        Ok(canonical)
    }
}

/// 文件系统 API
impl HostContext {
    /// 读取文件
    pub fn read_file(&self, path: &str) -> Result<ReadFileResponse, PluginError> {
        // 权限检查
        if !self.has_capability(&Capability::ReadProject) {
            warn!(
                target: "inkos.plugin.security",
                plugin_id = %self.metadata.id,
                path = %path,
                action = "read_file",
                "能力拒绝: 缺少 read_project 权限"
            );
            return Err(PluginError::PermissionDenied(
                "缺少 read_project 权限".to_string(),
            ));
        }

        // 路径验证
        let full_path = self.normalize_path(path)?;

        // 文件大小守卫（在 filesystem 能力检查之前，fail-fast 避免不必要的权限查询）。
        // metadata().len() 为系统调用（无 IO），代价可忽略。
        const MAX_READ_FILE_BYTES: u64 = 8 * 1024 * 1024; // 8 MiB
        let file_size = std::fs::metadata(&full_path).map(|m| m.len()).unwrap_or(0);
        if file_size > MAX_READ_FILE_BYTES {
            warn!(
                target: "inkos.plugin.security",
                plugin_id = %self.metadata.id,
                path = %full_path.display(),
                file_size = file_size,
                limit = MAX_READ_FILE_BYTES,
                action = "read_file",
                "文件过大拒绝: 超过单次读取上限"
            );
            return Err(PluginError::PermissionDenied(format!(
                "文件 {} 过大（{file_size} 字节）超过读取上限 {MAX_READ_FILE_BYTES}",
                full_path.display()
            )));
        }

        // 额外的文件系统权限检查
        if !self.has_filesystem_capability(&full_path) {
            warn!(
                target: "inkos.plugin.security",
                plugin_id = %self.metadata.id,
                path = %full_path.display(),
                action = "read_file",
                "路径拒绝: 不在 filesystem 白名单"
            );
            return Err(PluginError::PermissionDenied(format!(
                "路径 {} 不在允许列表中",
                full_path.display()
            )));
        }

        let content = std::fs::read_to_string(&full_path).map_err(|e| {
            error!(
                plugin_id = %self.metadata.id,
                path = %full_path.display(),
                error = %e,
                "read_file: 读取失败"
            );
            PluginError::ExecutionFailed(format!("读取文件失败: {}", e))
        })?;

        tracing::debug!(
            plugin_id = %self.metadata.id,
            path = %full_path.display(),
            size = content.len(),
            "read_file: 成功"
        );

        Ok(ReadFileResponse { content })
    }

    /// 写入文件
    pub fn write_file(&self, path: &str, content: &str) -> Result<WriteFileResponse, PluginError> {
        // 权限检查
        if !self.has_capability(&Capability::WriteProject) {
            warn!(
                target: "inkos.plugin.security",
                plugin_id = %self.metadata.id,
                path = %path,
                action = "write_file",
                "能力拒绝: 缺少 write_project 权限"
            );
            return Err(PluginError::PermissionDenied(
                "缺少 write_project 权限".to_string(),
            ));
        }

        // 安全检查：确保目标路径不会逃逸沙箱。
        // 对新文件不能用 canonicalize（文件尚不存在），故手工解析路径组件：
        // 只接受 Normal/CurDir/ParentDir，拒绝 RootDir/Prefix 等绝对/跨盘组件。
        // 安全关键：写入必须用这里解析出的 `normalized`，而非 work_dir.join(path)
        // （后者保留原始 `..`/符号链接组件，可能落到沙箱外）。校验路径与写入路径
        // 必须是同一条路径——校验一条、写入另一条是经典的路径校验缺陷。
        let mut normalized = self.work_dir.clone();
        for component in Path::new(path).components() {
            match component {
                std::path::Component::Normal(part) => normalized.push(part),
                std::path::Component::ParentDir => {
                    normalized.pop();
                }
                std::path::Component::CurDir => {}
                _ => {
                    warn!(
                        target: "inkos.plugin.security",
                        plugin_id = %self.metadata.id,
                        path = %path,
                        action = "write_file",
                        "路径拒绝: 含非法路径组件（绝对路径/跨盘前缀）"
                    );
                    return Err(PluginError::PermissionDenied(
                        "路径包含非法组件".to_string(),
                    ));
                }
            }
        }

        // 确保解析后的路径仍在沙箱内（`..` 折叠后若回到 work_dir 之上则拒绝）。
        if !normalized.starts_with(&self.work_dir) {
            warn!(
                target: "inkos.plugin.security",
                plugin_id = %self.metadata.id,
                path = %path,
                normalized = %normalized.display(),
                action = "write_file",
                "路径逃逸: 规范化后超出工作目录"
            );
            return Err(PluginError::PermissionDenied(
                "路径逃逸: 不在工作目录内".to_string(),
            ));
        }

        // 符号链接逃逸拦截：上面的组件解析只在**字符串层**折叠 `..`，若父目录是
        // 指向沙箱外的符号链接（work_dir 为用户项目目录时，项目内 symlink 合法存在），
        // starts_with 仍通过而实际写入会跟随链接落到沙箱外。父目录已存在故可
        // canonicalize（解析真实符号链接目标）后重新校验。父目录不存在时跳过——
        // create_dir_all 只会在沙箱内新建，无链接可跟随。
        if let Some(parent) = normalized.parent() {
            if let (Ok(canonical_parent), Ok(canonical_work_dir)) =
                (parent.canonicalize(), self.work_dir.canonicalize())
            {
                if !canonical_parent.starts_with(&canonical_work_dir) {
                    warn!(
                        target: "inkos.plugin.security",
                        plugin_id = %self.metadata.id,
                        path = %path,
                        canonical_parent = %canonical_parent.display(),
                        action = "write_file",
                        "路径逃逸: 父目录经符号链接指向工作目录外"
                    );
                    return Err(PluginError::PermissionDenied(
                        "路径逃逸: 父目录经符号链接指向工作目录外".to_string(),
                    ));
                }
            }
        }

        // 写入内容大小守卫（防插件写入超大文件耗尽磁盘）。
        if content.len() > MAX_WRITE_FILE_BYTES {
            warn!(
                target: "inkos.plugin.security",
                plugin_id = %self.metadata.id,
                path = %normalized.display(),
                content_len = content.len(),
                limit = MAX_WRITE_FILE_BYTES,
                action = "write_file",
                "写入内容过大拒绝: 超过单次写入上限"
            );
            return Err(PluginError::PermissionDenied(format!(
                "写入内容 {} 字节超过上限 {MAX_WRITE_FILE_BYTES}",
                content.len()
            )));
        }

        // 累计配额检查（单次上限之上的第二道）：单次 8 MiB 合法，但 1000 次循环
        // 写入 = 8 GiB。try_update（1.100 前名 fetch_update）做 CAS 原子「检查+
        // 累加」——先 load 再 store 的两步写法在并发调用下可双双通过检查后超额
        // （TOCTOU）。
        //
        // 只在**实际写入前**累加：写失败不应消耗配额。但若写入失败，已累加的字节
        // 需回滚——见下方 fetch_sub。
        use std::sync::atomic::Ordering;
        let content_len = content.len() as u64;
        let quota = self.write_quota;
        if self
            .written_bytes
            .try_update(Ordering::SeqCst, Ordering::SeqCst, |cur| {
                let next = cur.saturating_add(content_len);
                (next <= quota).then_some(next)
            })
            .is_err()
        {
            let used = self.written_bytes.load(Ordering::Relaxed);
            warn!(
                target: "inkos.plugin.security",
                plugin_id = %self.metadata.id,
                path = %normalized.display(),
                used_bytes = used,
                quota_bytes = quota,
                requested = content_len,
                action = "write_file",
                "累计写入配额耗尽拒绝"
            );
            return Err(PluginError::PermissionDenied(format!(
                "累计写入配额耗尽（已用 {used} / 上限 {quota} 字节）"
            )));
        }

        // 写入「已校验」的 normalized 路径（非原始 join 结果）。
        // 符号链接逃逸三层闭环：① 本函数父目录 canonicalize 校验（见上）；
        // ② 安装期拒绝 symlink 条目——`safe_extract_tar_gz`（bundle）与
        // `copy_dir_all`（本地目录）两条路径均拒；③ 读侧 `normalize_path` 的
        // canonicalize 解析链接后再 starts_with。
        // 覆盖：test_write_file_rejects_symlinked_parent_dir、
        // test_read_file_rejects_symlink_to_outside、test_safe_extract_rejects_symlink。
        // 786 号：原子写（同目录 tmp + fsync + rename，util::atomic_write_0600）——
        // 插件数据文件撕裂保护（宿主崩溃/断电不再留半截内容）；tmp 与终名同目录
        // = 沙盒 contained，终名原子出现。配额语义不变：成功才计 content_len，
        // 失败 NamedTempFile drop 自动清理 tmp 且下方 fetch_sub 回滚。
        crate::util::atomic_write_0600(&normalized, content.as_bytes()).map_err(|e| {
            // 配额回滚：写失败未占用磁盘，不应消耗配额（否则反复失败的写入
            // 会把配额耗尽，插件即使从未成功写入也被永久拒绝）。
            self.written_bytes.fetch_sub(content_len, Ordering::SeqCst);
            error!(
                plugin_id = %self.metadata.id,
                path = %normalized.display(),
                error = %e,
                "write_file: 写入失败"
            );
            PluginError::ExecutionFailed(format!("写入文件失败: {}", e))
        })?;

        tracing::info!(
            plugin_id = %self.metadata.id,
            path = %normalized.display(),
            size = content.len(),
            "write_file: 成功"
        );

        Ok(WriteFileResponse { success: true })
    }

    /// 列出目录
    pub fn list_dir(&self, path: &str) -> Result<ListDirResponse, PluginError> {
        // 权限检查
        if !self.has_capability(&Capability::ReadProject) {
            warn!(
                target: "inkos.plugin.security",
                plugin_id = %self.metadata.id,
                path = %path,
                action = "list_dir",
                "能力拒绝: 缺少 read_project 权限"
            );
            return Err(PluginError::PermissionDenied(
                "缺少 read_project 权限".to_string(),
            ));
        }

        // 路径验证
        let full_path = self.normalize_path(path)?;

        // 读取目录：条目数上限，防海量目录项 OOM（每条 ~String alloc）
        const MAX_DIR_ENTRIES: usize = 4096;
        let entries: Vec<String> = std::fs::read_dir(&full_path)
            .map_err(|e| PluginError::ExecutionFailed(format!("读取目录失败: {}", e)))?
            .take(MAX_DIR_ENTRIES + 1) // +1 用于检测超限
            .filter_map(|entry| {
                entry
                    .ok()
                    .and_then(|e| e.file_name().to_str().map(|s| s.to_string()))
            })
            .collect();
        if entries.len() > MAX_DIR_ENTRIES {
            return Err(PluginError::ExecutionFailed(format!(
                "目录条目数超过上限 {MAX_DIR_ENTRIES}（防 OOM）"
            )));
        }

        Ok(ListDirResponse { entries })
    }
}

/// 系统 API
impl HostContext {
    /// `command` 是否在白名单内（`SystemCommand { allowed_commands }` 校验）。
    /// 空白名单 → false（fail-closed）。纯函数，便于单测。
    fn can_exec(&self, command: &str) -> bool {
        self.metadata.capabilities.iter().any(|cap| match cap {
            Capability::SystemCommand { allowed_commands } => {
                allowed_commands.iter().any(|c| c == command)
            }
            _ => false,
        })
    }

    /// 执行系统命令。
    ///
    /// # 可达性与安全契约
    /// - **WASM 路径已接线**（569 号勘误：本注释曾称「wit 无此导入、WASM 不可
    ///   执行命令」，与 wit/inkos.wit + runtime.rs Host trait 的实际接线不符）：
    ///   WASM 插件经 Host trait 的 `exec_command` 调用本方法，受下方白名单收敛。
    ///   端到端验证=tests/wasm_plugin_execution.rs（白名单内 echo 通、外拒）。
    /// - `Capability::SystemCommand { allowed_commands }` 为**命令白名单**能力
    ///   （对称 Network 的 `allowed_domains`）：仅 `allowed_commands` 内的裸命令名可执行。
    ///   bare `system_command` = 空白名单（fail-closed，无命令可执行）。命令名经
    ///   `is_safe_command_name` 校验（拒路径/shell 元字符），白名单本身不成注入向量。
    pub fn exec_command(
        &self,
        command: &str,
        args: &[String],
    ) -> Result<ExecCommandResponse, PluginError> {
        // 命令白名单检查：须声明 SystemCommand 能力 且 command ∈ allowed_commands。
        if !self.can_exec(command) {
            warn!(
                target: "inkos.plugin.security",
                plugin_id = %self.metadata.id,
                command = %command,
                action = "exec_command",
                "能力拒绝: 命令不在 system_command.allowed_commands 白名单"
            );
            return Err(PluginError::PermissionDenied(
                "缺少 system_command 权限或命令不在白名单".to_string(),
            ));
        }

        // 审计日志：exec_command 成功执行也要记录（高危操作，全程可追溯）
        tracing::warn!(
            target: "inkos.plugin.security",
            plugin_id = %self.metadata.id,
            command = %command,
            args = ?args,
            "exec_command: 执行系统命令（已授权）"
        );

        // 参数安全校验：NUL 字节 → OS 截断参数（行为未定义）；过长参数 → 防 ARG_MAX 超限。
        // `Command::arg` 不使用 shell，无 shell injection 风险；
        // 但 NUL 字节仍可绕过日志截断引发误判，过长参数可触发 E2BIG。
        const MAX_ARG_LEN: usize = 4096;
        const MAX_ARG_COUNT: usize = 64;
        if args.len() > MAX_ARG_COUNT {
            return Err(PluginError::ExecutionFailed(format!(
                "参数数量 {} 超过上限 {MAX_ARG_COUNT}（防 ARG_MAX 耗尽）",
                args.len()
            )));
        }
        for (i, arg) in args.iter().enumerate() {
            if arg.contains('\0') {
                return Err(PluginError::ExecutionFailed(format!(
                    "参数 #{i} 含 NUL 字节（禁止）"
                )));
            }
            if arg.len() > MAX_ARG_LEN {
                return Err(PluginError::ExecutionFailed(format!(
                    "参数 #{i} 超过最大长度 {MAX_ARG_LEN}（实际 {}）",
                    arg.len()
                )));
            }
        }

        // spawn + 边读边限量 + 超时 kill。
        //
        // 不用 `.output()`：它 (a) 阻塞直到子进程退出——挂死的命令永久冻结宿主线程
        // （同 process.rs 的 RPC 超时缺陷）；(b) 先把**全部**输出读进内存再返回，
        // 子进程输出 10GB 时 OOM 发生在 `.output()` 内部，事后截断无法阻止峰值内存。
        let mut cmd = std::process::Command::new(command);
        cmd.args(args)
            .current_dir(&self.work_dir)
            .stdin(std::process::Stdio::null()) // 防子进程等待输入而挂死
            .stdout(std::process::Stdio::piped())
            .stderr(std::process::Stdio::piped());
        // 环境隔离：清空后只注入白名单，防插件通过 env 读取宿主密钥
        apply_env_allowlist(&mut cmd);
        let mut child = cmd
            .spawn()
            .map_err(|e| PluginError::ExecutionFailed(format!("执行命令失败: {}", e)))?;

        // 两个读线程各自限量（不能主线程顺序读：先读满 stdout 时 stderr 管道
        // 写满会让子进程阻塞，双方互等 → 死锁）。
        let stdout_handle = child.stdout.take().map(spawn_capped_reader);
        let stderr_handle = child.stderr.take().map(spawn_capped_reader);

        // 轮询等待，超时 kill（与 process.rs 的 RPC_TIMEOUT 同策略）
        let timeout = self.exec_timeout;
        let deadline = std::time::Instant::now() + timeout;
        let status = loop {
            match child.try_wait() {
                Ok(Some(status)) => break status,
                Ok(None) => {}
                Err(e) => return Err(PluginError::ExecutionFailed(format!("等待子进程失败: {e}"))),
            }
            if std::time::Instant::now() >= deadline {
                let _ = child.kill();
                let _ = child.wait(); // 回收僵尸进程
                tracing::warn!(
                    target: "inkos.plugin.security",
                    plugin_id = %self.metadata.id,
                    command = %command,
                    timeout_secs = EXEC_COMMAND_TIMEOUT.as_secs(),
                    "exec_command: 超时，已终止子进程"
                );
                return Err(PluginError::ExecutionFailed(format!(
                    "命令 {command} 执行超时（{}s），已终止",
                    EXEC_COMMAND_TIMEOUT.as_secs()
                )));
            }
            std::thread::sleep(std::time::Duration::from_millis(10));
        };

        // join 读线程（子进程已退出 → 管道 EOF，不会阻塞）
        let stdout = stdout_handle
            .and_then(|h| h.join().ok())
            .unwrap_or_default();
        let stderr = stderr_handle
            .and_then(|h| h.join().ok())
            .unwrap_or_default();

        Ok(ExecCommandResponse {
            stdout,
            stderr,
            exit_code: status.code().unwrap_or(-1),
        })
    }
}

/// 单次 `write_file` 内容上限（8 MiB）。
const MAX_WRITE_FILE_BYTES: usize = 8 * 1024 * 1024;

/// 单个 `HostContext` 生命周期内的累计写入上限（256 MiB）。
///
/// 与单次上限（[`MAX_WRITE_FILE_BYTES`]）互补：单次防一发超大写入，累计防
/// 循环小写入累积耗尽磁盘。配额随 `HostContext` 存活——WASM 路径每次
/// `execute` clone 共享同一 `Arc<AtomicU64>`（见 `written_bytes` 字段文档），
/// 故配额跨调用累积，插件重装/重启后重置。
///
/// 256 MiB 对正常插件（格式化、转换、生成配置）远超所需，对磁盘耗尽攻击
/// 则是有效上限。
const DEFAULT_WRITE_QUOTA_BYTES: u64 = 256 * 1024 * 1024;

/// 单个 `HostContext` 生命周期内的 `http_get` 累计请求次数上限。
///
/// 防流量放大：插件循环发请求时，第三方站点看到的是**宿主 IP**——被封禁的是
/// 用户而非插件作者。1000 次对正常插件（拉取 API、检查版本）远超所需。
const DEFAULT_HTTP_REQUEST_QUOTA: u64 = 1000;

/// 单个 `HostContext` 生命周期内的 `http_get` 累计响应字节上限（256 MiB）。
///
/// 与请求数上限互补：请求数防高频小请求，字节数防低频大响应（单次 8 MiB
/// 合法，32 次即 256 MiB）。两个维度都需要。
const DEFAULT_HTTP_BYTE_QUOTA: u64 = 256 * 1024 * 1024;

/// `exec_command` 子进程执行超时。超时 → kill + ExecutionFailed。
/// 与 [`crate::plugin::process`] 的 RPC_TIMEOUT 同量级（插件调用应是短操作）。
const EXEC_COMMAND_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(30);

/// 单流输出上限（1 MiB）。达上限即**停止读取**，不再累积内存。
const MAX_EXEC_OUTPUT_BYTES: usize = 1024 * 1024;

/// 传给插件子进程的环境变量白名单（其余全部清除）。
///
/// 仅保留「进程能正常启动」所必需的：`PATH`（找可执行文件与动态库）、
/// `HOME`（部分运行时启动即读，缺失会直接失败）、`LANG`/`LC_ALL`（编码，
/// 缺失导致非 ASCII 输出乱码）、`TMPDIR`/`TEMP`/`TMP`（临时文件目录）、
/// `SystemRoot`/`WINDIR`/`PATHEXT`（Windows 进程启动必需）。
const ENV_ALLOWLIST: &[&str] = &[
    "PATH",
    "HOME",
    "LANG",
    "LC_ALL",
    "TMPDIR",
    "TEMP",
    "TMP",
    // Windows：缺 SystemRoot 时 CreateProcess 直接失败
    "SystemRoot",
    "WINDIR",
    "PATHEXT",
];

/// 清空子进程环境并只注入 [`ENV_ALLOWLIST`] 中实际存在的变量。
///
/// 插件是不可信第三方代码。默认继承宿主全部环境变量意味着一次
/// `std::env::vars()` 即可读到 `GITHUB_TOKEN`、`AWS_SECRET_ACCESS_KEY`、
/// 代理凭据等——**完全绕过能力模型**（无需任何 capability 声明）。
///
/// 白名单而非黑名单：密钥的变量名无穷（`*_TOKEN`、`*_KEY`、`*_SECRET`、
/// 各家自定义），黑名单必然漏。两处 spawn（[`HostContext::exec_command`]
/// 与 [`crate::plugin::process::PluginProcess::spawn`]）共用此函数，
/// 防两侧策略漂移。
pub(crate) fn apply_env_allowlist(cmd: &mut std::process::Command) {
    cmd.env_clear();
    for key in ENV_ALLOWLIST {
        if let Ok(val) = std::env::var(key) {
            cmd.env(key, val);
        }
    }
}

/// 在独立线程读取管道，累计达 [`MAX_EXEC_OUTPUT_BYTES`] 后停止读取并追加截断标记。
///
/// 达上限即 break（不是读完再截断）——峰值内存有界。子进程继续写会被管道背压
/// 阻塞，随后由超时 kill 收尾。
fn spawn_capped_reader<R: std::io::Read + Send + 'static>(
    mut reader: R,
) -> std::thread::JoinHandle<String> {
    std::thread::spawn(move || {
        let mut buf = Vec::with_capacity(8192);
        let mut chunk = [0u8; 8192];
        loop {
            match reader.read(&mut chunk) {
                Ok(0) => break, // EOF
                Ok(n) => {
                    let remaining = MAX_EXEC_OUTPUT_BYTES.saturating_sub(buf.len());
                    if remaining == 0 {
                        return format!(
                            "{}\n[输出截断: 超过 {MAX_EXEC_OUTPUT_BYTES} 字节上限]",
                            String::from_utf8_lossy(&buf)
                        );
                    }
                    buf.extend_from_slice(&chunk[..n.min(remaining)]);
                }
                Err(_) => break, // 读错误（如 kill 后管道关闭）→ 返回已读部分
            }
        }
        String::from_utf8_lossy(&buf).to_string()
    })
}

// === 请求/响应类型 ===

#[derive(Debug, Serialize, Deserialize)]
pub struct ReadFileResponse {
    pub content: String,
}

#[derive(Debug, Serialize, Deserialize)]
pub struct WriteFileResponse {
    pub success: bool,
}

#[derive(Debug, Serialize, Deserialize)]
pub struct ListDirResponse {
    pub entries: Vec<String>,
}

#[derive(Debug, Serialize, Deserialize)]
pub struct ExecCommandResponse {
    pub stdout: String,
    pub stderr: String,
    pub exit_code: i32,
}

// =====================================================================
// 网络能力白名单（Phase 6 最安全可靠）
// =====================================================================
// 进程隔离插件是独立进程，无法限制网络（OS 级沙箱超出范围）；WASM 插件经
// Host trait 调用本 http_get，域名白名单在此强制——插件无法绕过。

/// 从 URL 提取 host（小写，owned）。纯函数，便于单测。
///
/// **必须与 ureq 使用同一个解析器**（`url` crate，WHATWG 规范）。手写解析与它的
/// 任何分歧都是可利用的绕过——白名单/SSRF 层看到的 host 与实际连接的主机不同：
///
/// | 形式 | 手写解析看到 | ureq 实际连接 |
/// |---|---|---|
/// | `http://127.0.0.1\x@allowed.com/` | `allowed.com`（放行） | `127.0.0.1` |
/// | `http://①②⑧.⓪.⓪.①/`（IDNA 映射） | 圈号域名（非 IP） | `128.0.0.1` |
/// | `http://12\n7.0.0.1/`（剥 LF） | 含 `\n` 的串（非 IP） | `127.0.0.1` |
/// | `http://169.254.169。254/`（表意句号） | 非 IP | `169.254.169.254` |
///
/// 后三种在手写解析下 `is_internal_ip` 恒 false，第一层完全失效；`"*"` 通配插件
/// 由此可直连 loopback 与云元数据。改用 `url::Url` 后 host 已完成 IDNA ToASCII、
/// 控制字符剥离、端口/userinfo 剥离，与连接目标一致。
///
/// IPv6 走 `url::Host::Ipv6` 而非 `host_str()`——后者保留方括号（`"[::1]"`），
/// 该形式 parse 为 IpAddr 会失败，使 `is_internal_ip` 恒 false。
///
/// 返回 None：URL 不合法、或无 host（如 `data:`/`file:` 这类无 authority 的 scheme）——
/// 调用方 `check_network_domain` 据此 fail-closed 拒绝。
/// `https://api.example.com/path?x=1` → `api.example.com`
pub fn extract_host(url: &str) -> Option<String> {
    let parsed = url::Url::parse(url).ok()?;
    // 用类型化的 Host 枚举而非 host_str()：后者对 IPv6 **保留方括号**
    // （`https://[::1]/` → `"[::1]"`），而 `"[::1]".parse::<IpAddr>()` 失败 →
    // is_internal_ip 恒 false → IPv6 内网字面量全部放行。Host::Ipv6 直接给出
    // Ipv6Addr，其 Display 无括号，与 is_internal_ip 的 parse 契约一致。
    let host = match parsed.host()? {
        url::Host::Domain(d) => d.to_lowercase(), // IDNA 已 ToASCII
        url::Host::Ipv4(v4) => v4.to_string(),
        url::Host::Ipv6(v6) => v6.to_string(),
    };
    if host.is_empty() {
        None
    } else {
        Some(host)
    }
}

/// 校验 URL 的 host 是否在白名单。
/// - `*` 通配任意
/// - 精确匹配（大小写不敏感）
/// - 后缀匹配：allowed `example.com` 匹配 `api.example.com`（子域）
pub fn check_network_domain(url: &str, allowed: &[String]) -> bool {
    let host = match extract_host(url) {
        Some(h) => h,
        None => return false,
    };
    allowed.iter().any(|a| {
        let a = a.to_lowercase();
        a == "*" || a == host || host.ends_with(&format!(".{a}"))
    })
}

/// 是否为内网/保留 IP 字面量（SSRF 防护：拒直连 loopback/private/link-local/unspecified）。
/// 非 IP 字面量（域名）返回 false——本层仅拦截直接 IP 字面量（含 IPv4-mapped/
/// 6to4/NAT64 包装）。域名解析到内网的 DNS rebinding 由 `ssrf_resolve` 连接期
/// IP pinning 缓解（见 `http_get`），本层为该防护的纵深一层，非残留。
pub fn is_internal_ip(host: &str) -> bool {
    use std::net::IpAddr;
    use std::str::FromStr;
    let Ok(ip) = IpAddr::from_str(host) else {
        return false;
    };
    is_internal_ip_addr(&ip)
}

/// `is_internal_ip` 的核心（已解析 IpAddr）。处理 IPv4-mapped IPv6
/// （`::ffff:127.0.0.1`）——映射的 IPv4 经 v4 判定，防用 mapped 形式绕过。
fn is_internal_ip_addr(ip: &std::net::IpAddr) -> bool {
    use std::net::IpAddr;
    match ip {
        IpAddr::V4(v4) => {
            v4.is_loopback() || v4.is_private() || v4.is_link_local() || v4.is_unspecified()
        }
        IpAddr::V6(v6) => {
            // 嵌入 IPv4 的解封装形式（命中即查嵌入 v4 是否内网）：
            //   - mapped     (::ffff:a.b.c.d)        —— to_ipv4_mapped
            //   - compatible (::a.b.c.d，RFC 4291 弃用，segs[0..6] 全零)
            //   - 6to4       (2002::/16，封装在 segs[1..3])
            //   - NAT64      (64:ff9b::/96，封装在 segs[6..8])
            //
            // **OR 结构（非提前 return）**：解封装判定与 v6 通用判定并联——确保 ::1
            // （解封装为 0.0.0.1，v4 非内网）/ ::（0.0.0.0）等特殊地址仍被 is_loopback /
            // is_unspecified 兜底，不因解封装误判而漏网（防回归）。
            let segs = v6.segments();
            let embedded_internal = v6
                .to_ipv4_mapped()
                .or_else(|| {
                    // IPv4-compatible：segs[0..6] 全零（排除 mapped 的 segs[5]=0xffff）
                    if segs[0..6].iter().all(|s| *s == 0) {
                        Some(std::net::Ipv4Addr::new(
                            (segs[6] >> 8) as u8,
                            segs[6] as u8,
                            (segs[7] >> 8) as u8,
                            segs[7] as u8,
                        ))
                    } else {
                        None
                    }
                })
                .or_else(|| {
                    // 6to4（2002::/16）
                    if segs[0] == 0x2002 {
                        Some(std::net::Ipv4Addr::new(
                            (segs[1] >> 8) as u8,
                            segs[1] as u8,
                            (segs[2] >> 8) as u8,
                            segs[2] as u8,
                        ))
                    } else {
                        None
                    }
                })
                .or_else(|| {
                    // NAT64 well-known（64:ff9b::/96）
                    if segs[0] == 0x0064 && segs[1] == 0xff9b {
                        Some(std::net::Ipv4Addr::new(
                            (segs[6] >> 8) as u8,
                            segs[6] as u8,
                            (segs[7] >> 8) as u8,
                            segs[7] as u8,
                        ))
                    } else {
                        None
                    }
                })
                .map(|v4| is_internal_ip_addr(&IpAddr::V4(v4)))
                .unwrap_or(false);
            embedded_internal
                || v6.is_loopback()
                || v6.is_unspecified()
                || v6.is_unique_local()
                || v6.is_unicast_link_local()
        }
    }
}

/// 从解析结果中过滤掉内网/保留 IP。全为内网 → Err（SSRF 拒绝）。纯函数，可单测。
pub fn filter_public_addrs(
    addrs: Vec<std::net::SocketAddr>,
) -> std::io::Result<Vec<std::net::SocketAddr>> {
    let public: Vec<_> = addrs
        .into_iter()
        .filter(|sa| !is_internal_ip_addr(&sa.ip()))
        .collect();
    if public.is_empty() {
        Err(std::io::Error::new(
            std::io::ErrorKind::PermissionDenied,
            "解析到的 IP 均为内网/保留地址（SSRF 防护：DNS rebinding 拒绝）",
        ))
    } else {
        Ok(public)
    }
}

/// 旧 netloc 级解析辅助（仅单测保留，生产已走 [`SsrfSafeResolver`]）。
#[cfg(test)]
fn ssrf_resolve(netloc: &str) -> std::io::Result<Vec<std::net::SocketAddr>> {
    let addrs: Vec<std::net::SocketAddr> =
        std::net::ToSocketAddrs::to_socket_addrs(netloc)?.collect();
    filter_public_addrs(addrs)
}

/// ureq 3 自定义 Resolver（R77 件五/1772 号）：包裹 [`ureq::unversioned::resolver::DefaultResolver`]
/// 保留原生超时/端口处理，并对解析出的全部 `SocketAddr` 强制执行 [`filter_public_addrs`]
/// 过滤内网/保留地址，仅向连接层返回公网 IP（IP pinning，关闭 DNS rebinding 窗口）。
#[derive(Debug, Default)]
struct SsrfSafeResolver(ureq::unversioned::resolver::DefaultResolver);

impl ureq::unversioned::resolver::Resolver for SsrfSafeResolver {
    fn resolve(
        &self,
        uri: &ureq::http::Uri,
        config: &ureq::config::Config,
        timeout: ureq::unversioned::transport::NextTimeout,
    ) -> Result<ureq::unversioned::resolver::ResolvedSocketAddrs, ureq::Error> {
        let resolved = self.0.resolve(uri, config, timeout)?;
        let mut out = self.empty();
        for &addr in resolved.iter() {
            if !is_internal_ip_addr(&addr.ip()) {
                out.push(addr);
            }
        }
        if out.is_empty() {
            return Err(ureq::Error::Io(std::io::Error::new(
                std::io::ErrorKind::PermissionDenied,
                "SSRF 拒绝: 域名仅解析到内网/保留 IP",
            )));
        }
        Ok(out)
    }
}

/// 网络 API
impl HostContext {
    /// 返回声明的网络白名单（无 Network capability → None）
    fn network_allowed_domains(&self) -> Option<&[String]> {
        self.metadata.capabilities.iter().find_map(|cap| {
            if let Capability::Network { allowed_domains } = cap {
                Some(allowed_domains.as_slice())
            } else {
                None
            }
        })
    }

    /// HTTP GET（受域名白名单限制）。用 ureq 纯同步——避免 reqwest::blocking
    /// 在 tokio 上下文（WASM execute 经 async manager 调用）的嵌套 runtime panic。
    pub fn http_get(&self, url: &str) -> Result<String, PluginError> {
        let allowed = self.network_allowed_domains().ok_or_else(|| {
            warn!(
                target: "inkos.plugin.security",
                plugin_id = %self.metadata.id,
                url = %url,
                action = "http_get",
                "能力拒绝: 缺少 network 权限"
            );
            PluginError::PermissionDenied("缺少 network 权限".to_string())
        })?;

        // Scheme 白名单 + WHATWG URL 规范化（R77 件五/1772 号）：仅允许 http/https，
        // 且把 WHATWG `url::Url` 规范化后的 ASCII 串传给 ureq 3，彻底消除 `url::Url`
        // 校验面与 ureq 3 `http::Uri` 连接面之间的任何解析器分歧。
        let parsed_url = url::Url::parse(url).map_err(|_| {
            warn!(
                target: "inkos.plugin.security",
                plugin_id = %self.metadata.id,
                url = %url,
                action = "http_get",
                "URL 非法拒绝"
            );
            PluginError::PermissionDenied(format!("非法 URL: {url}"))
        })?;
        if parsed_url.scheme() != "http" && parsed_url.scheme() != "https" {
            warn!(
                target: "inkos.plugin.security",
                plugin_id = %self.metadata.id,
                scheme = %parsed_url.scheme(),
                url = %url,
                action = "http_get",
                "协议拒绝: 仅允许 http/https"
            );
            return Err(PluginError::PermissionDenied(format!(
                "仅允许 http/https 协议: {}",
                parsed_url.scheme()
            )));
        }
        let canonical_url = parsed_url.as_str();

        if !check_network_domain(canonical_url, allowed) {
            warn!(
                target: "inkos.plugin.security",
                plugin_id = %self.metadata.id,
                url = %url,
                action = "http_get",
                "域名拒绝: 不在 network.allowed_domains 白名单"
            );
            return Err(PluginError::PermissionDenied(format!(
                "域名不在白名单: {url}"
            )));
        }

        // SSRF 纵深一层：拒直连内网/loopback/链路本地/未指定 IP 字面量（即便 "*"
        // 全开放插件，也不应访问云元数据 169.254.169.254 / localhost / 私网）。
        // 域名解析到内网的 DNS rebinding 由下方 SsrfSafeResolver 连接期 IP pinning 缓解——
        // 本层仅拦字面量形式，与 resolver 层互为纵深（非残留风险）。
        if let Some(host) = extract_host(canonical_url) {
            if is_internal_ip(&host) {
                warn!(
                    target: "inkos.plugin.security",
                    plugin_id = %self.metadata.id,
                    host = %host,
                    url = %url,
                    action = "http_get",
                    "SSRF 拒绝: 内网/保留 IP 字面量"
                );
                return Err(PluginError::PermissionDenied(format!(
                    "拒访问内网/保留 IP: {host}"
                )));
            }
        }

        // 配额检查（在发请求前——被拒的请求不该消耗配额，也不该产生出网流量）。
        // 两个维度独立检查：请求数防高频小请求，字节数防低频大响应。
        use std::sync::atomic::Ordering;
        let req_quota = self.http_request_quota;
        if self
            .http_requests
            .try_update(Ordering::SeqCst, Ordering::SeqCst, |cur| {
                (cur < req_quota).then(|| cur + 1)
            })
            .is_err()
        {
            warn!(
                target: "inkos.plugin.security",
                plugin_id = %self.metadata.id,
                url = %url,
                quota = req_quota,
                action = "http_get",
                "累计请求次数配额耗尽拒绝"
            );
            return Err(PluginError::PermissionDenied(format!(
                "http_get 累计请求次数超上限 {req_quota}"
            )));
        }
        // 字节配额已耗尽时同样在发请求前拒绝（响应必然超额，无谓出网）。
        let used_bytes = self.http_bytes.load(Ordering::Relaxed);
        if used_bytes >= self.http_byte_quota {
            warn!(
                target: "inkos.plugin.security",
                plugin_id = %self.metadata.id,
                url = %url,
                used_bytes,
                quota = self.http_byte_quota,
                action = "http_get",
                "累计响应字节配额耗尽拒绝"
            );
            return Err(PluginError::PermissionDenied(format!(
                "http_get 累计响应字节超上限 {}（已用 {used_bytes}）",
                self.http_byte_quota
            )));
        }

        tracing::info!(plugin_id = %self.metadata.id, url = %canonical_url, "http_get: 允许");
        // SSRF 防护：禁重定向 + 禁环境代理（防 env 代理绕过或把外网流量打向本机代理口）
        // + 有界总超时 30s + DNS rebinding 防护（SsrfSafeResolver 过滤内网 IP，
        // ureq 用过滤后的公网 IP 连接 = IP pinning，关闭解析-连接 TOCTOU）。
        const MAX_HTTP_RESPONSE_BYTES: u64 = 8 * 1024 * 1024; // 8 MiB
        const HTTP_GET_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(30);
        let config = ureq::config::Config::builder()
            .max_redirects(0)
            .proxy(None)
            .timeout_global(Some(HTTP_GET_TIMEOUT))
            .build();
        let agent = ureq::Agent::with_parts(
            config,
            ureq::unversioned::transport::DefaultConnector::default(),
            SsrfSafeResolver::default(),
        );
        let resp = agent
            .get(canonical_url)
            .call()
            .map_err(|e| PluginError::ExecutionFailed(format!("HTTP 请求失败: {e}")))?;
        // 响应体大小守卫：ureq into_body().read_to_string() 需配合 take() 截断，防超大响应 OOM。
        // take() 上限取「单次上限」与「剩余字节配额」的较小值——否则最后一次
        // 请求可读满 8 MiB 而突破累计配额。
        //
        // 性能优化：预分配 String 容量（从 Content-Length 推测，避免增长重分配）。
        // 对 256 MiB 配额的大响应，预分配节省 ~10 次 realloc（每次拷贝整个已有内容）。
        use std::io::Read;
        let remaining = self.http_byte_quota.saturating_sub(used_bytes);
        let read_cap = MAX_HTTP_RESPONSE_BYTES.min(remaining);

        // 从 Content-Length header 预估容量（未声明时默认 8KB）
        let content_len = resp
            .headers()
            .get("content-length")
            .and_then(|v| v.to_str().ok())
            .and_then(|s| s.parse::<u64>().ok())
            .unwrap_or(8 * 1024);
        let capacity = content_len.min(read_cap) as usize;

        let mut body = String::with_capacity(capacity);
        resp.into_body()
            .into_reader()
            .take(read_cap)
            .read_to_string(&mut body)
            .map_err(|e| PluginError::ExecutionFailed(format!("读取响应失败: {e}")))?;
        // 累加实际读取字节（不是 read_cap——短响应不该多记）。
        self.http_bytes
            .fetch_add(body.len() as u64, Ordering::Relaxed);
        Ok(body)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::HashMap;
    use tempfile::TempDir;

    fn create_test_context(capabilities: Vec<Capability>) -> (HostContext, TempDir) {
        let temp_dir = TempDir::new().unwrap();
        let metadata = PluginMetadata {
            id: "test-plugin".to_string(),
            name: "Test".to_string(),
            version: "1.0.0".to_string(),
            description: "Test".to_string(),
            author: "Test".to_string(),
            homepage: None,
            license: "MIT".to_string(),
            abi_version: "1".to_string(),
            capabilities,
            entrypoint: "plugin.wasm".to_string(),
            dependencies: HashMap::new(),
            enabled: true,
        };

        let ctx = HostContext::new(metadata, temp_dir.path().to_path_buf());
        (ctx, temp_dir)
    }

    #[test]
    fn test_read_file_without_permission() {
        let (ctx, _temp) = create_test_context(vec![]);
        let result = ctx.read_file("test.txt");
        assert!(matches!(result, Err(PluginError::PermissionDenied(_))));
    }

    #[test]
    fn test_read_file_path_traversal() {
        let (ctx, _temp) = create_test_context(vec![Capability::ReadProject]);
        let result = ctx.read_file("../etc/passwd");
        assert!(result.is_err());
    }

    #[test]
    fn test_write_file_without_permission() {
        let (ctx, _temp) = create_test_context(vec![]);
        let result = ctx.write_file("test.txt", "content");
        assert!(matches!(result, Err(PluginError::PermissionDenied(_))));
    }

    #[test]
    fn test_filesystem_capability_ignores_relative_allowed_path() {
        // 纵深防御：即使 metadata 绕过 manifest 校验带了相对路径声明，
        // has_filesystem_capability 也不得据此放开访问（相对路径的
        // canonicalize 相对宿主 CWD 解析，可意外覆盖 work_dir）。
        let temp = TempDir::new().unwrap();
        let temp_path = temp.path().canonicalize().unwrap();
        let target = temp_path.join("data.txt");
        std::fs::write(&target, "secret").unwrap();

        for relative in [".", "..", "sub/dir", ""] {
            let metadata = PluginMetadata {
                id: "rel-fs".to_string(),
                name: "RelFs".to_string(),
                version: "1.0.0".to_string(),
                description: String::new(),
                author: String::new(),
                homepage: None,
                license: String::new(),
                abi_version: "1".to_string(),
                capabilities: vec![
                    Capability::ReadProject,
                    Capability::Filesystem {
                        path: relative.to_string(),
                    },
                ],
                entrypoint: "plugin.wasm".to_string(),
                dependencies: HashMap::new(),
                enabled: true,
            };
            let ctx = HostContext::new(metadata, temp_path.clone());
            let result = ctx.read_file("data.txt");
            assert!(
                matches!(result, Err(PluginError::PermissionDenied(_))),
                "相对路径声明 {relative:?} 不应授予访问，实际: {result:?}"
            );
        }
    }

    #[test]
    #[cfg(unix)]
    fn test_write_file_rejects_symlinked_parent_dir() {
        // 字符串层的组件解析（折叠 `..`）无法发现「父目录是指向沙箱外的符号链接」：
        // work_dir/escape -> /tmp/outside 时 normalized = work_dir/escape/x.txt，
        // starts_with(work_dir) 通过，但写入会跟随链接落到 /tmp/outside/x.txt。
        // 父目录 canonicalize 校验拦下这条路径。
        let temp = TempDir::new().unwrap();
        let outside = TempDir::new().unwrap();
        let temp_path = temp.path().canonicalize().unwrap();
        let outside_path = outside.path().canonicalize().unwrap();

        // work_dir 内建一个指向沙箱外目录的符号链接
        std::os::unix::fs::symlink(&outside_path, temp_path.join("escape")).unwrap();

        let metadata = PluginMetadata {
            id: "symlink-parent".to_string(),
            name: "SymlinkParent".to_string(),
            version: "1.0.0".to_string(),
            description: String::new(),
            author: String::new(),
            homepage: None,
            license: String::new(),
            abi_version: "1".to_string(),
            capabilities: vec![
                Capability::WriteProject,
                Capability::Filesystem {
                    path: temp_path.to_string_lossy().to_string(),
                },
            ],
            entrypoint: "plugin.wasm".to_string(),
            dependencies: HashMap::new(),
            enabled: true,
        };
        let ctx = HostContext::new(metadata, temp_path.clone());

        let result = ctx.write_file("escape/pwned.txt", "payload");
        assert!(
            matches!(result, Err(PluginError::PermissionDenied(_))),
            "经符号链接父目录写入沙箱外应被拒，实际: {result:?}"
        );
        assert!(
            !outside_path.join("pwned.txt").exists(),
            "沙箱外不应产生任何文件"
        );
    }

    #[test]
    #[cfg(unix)]
    fn test_read_file_rejects_symlink_to_outside() {
        // 读路径的对称覆盖（写路径见 test_write_file_rejects_symlinked_parent_dir）。
        // work_dir/leak -> /outside/secret.txt：normalize_path 的 canonicalize
        // 解析链接后落在沙箱外 → starts_with 校验拦下。
        // 缺了这条，读侧逃逸只靠「写侧同理」的推断，无实测。
        let temp = TempDir::new().unwrap();
        let outside = TempDir::new().unwrap();
        let temp_path = temp.path().canonicalize().unwrap();
        let outside_path = outside.path().canonicalize().unwrap();

        let secret = outside_path.join("secret.txt");
        std::fs::write(&secret, "TOP-SECRET-CONTENT").unwrap();
        std::os::unix::fs::symlink(&secret, temp_path.join("leak")).unwrap();

        let metadata = PluginMetadata {
            id: "symlink-read".to_string(),
            name: "SymlinkRead".to_string(),
            version: "1.0.0".to_string(),
            description: String::new(),
            author: String::new(),
            homepage: None,
            license: String::new(),
            abi_version: "1".to_string(),
            capabilities: vec![
                Capability::ReadProject,
                Capability::Filesystem {
                    path: temp_path.to_string_lossy().to_string(),
                },
            ],
            entrypoint: "plugin.wasm".to_string(),
            dependencies: HashMap::new(),
            enabled: true,
        };
        let ctx = HostContext::new(metadata, temp_path.clone());

        let result = ctx.read_file("leak");
        match &result {
            Err(PluginError::PermissionDenied(_)) => {}
            other => panic!("经符号链接读沙箱外文件应被拒，实际: {other:?}"),
        }
        // 双重保险：即使返回 Ok 也不能含密文（防未来实现改动后静默泄露）
        if let Ok(r) = &result {
            assert!(
                !r.content.contains("TOP-SECRET-CONTENT"),
                "沙箱外文件内容泄露"
            );
        }
    }

    /// 构造带 WriteProject + Filesystem 能力的 ctx（配额测试共用）。
    fn write_ctx(work_dir: &Path, quota: u64) -> HostContext {
        let metadata = PluginMetadata {
            id: "quota-test".to_string(),
            name: "QuotaTest".to_string(),
            version: "1.0.0".to_string(),
            description: String::new(),
            author: String::new(),
            homepage: None,
            license: String::new(),
            abi_version: "1".to_string(),
            capabilities: vec![
                Capability::WriteProject,
                Capability::Filesystem {
                    path: work_dir.to_string_lossy().to_string(),
                },
            ],
            entrypoint: "plugin.wasm".to_string(),
            dependencies: HashMap::new(),
            enabled: true,
        };
        HostContext::new(metadata, work_dir.to_path_buf()).with_write_quota(quota)
    }

    #[test]
    fn test_write_quota_denies_after_exhausted() {
        // 单次上限（8 MiB）不防循环写入；累计配额是第二道。用 100 字节配额
        // 直测边界，避免真写 256 MiB。
        let temp = TempDir::new().unwrap();
        let ctx = write_ctx(temp.path(), 100);

        // 60 + 40 = 100，正好用满 → 都应成功（边界是 `<=`）
        assert!(
            ctx.write_file("a.txt", &"x".repeat(60)).is_ok(),
            "首次应成功"
        );
        assert!(
            ctx.write_file("b.txt", &"x".repeat(40)).is_ok(),
            "用满配额应成功"
        );
        assert_eq!(ctx.written_bytes(), 100, "累计应精确等于已写字节");

        // 再写 1 字节即超 → 拒绝
        let result = ctx.write_file("c.txt", "x");
        assert!(
            matches!(result, Err(PluginError::PermissionDenied(_))),
            "配额耗尽后应拒绝，实际: {result:?}"
        );
        assert!(!temp.path().join("c.txt").exists(), "被拒绝的写入不应落盘");
        assert_eq!(ctx.written_bytes(), 100, "拒绝的写入不应计入累计");
    }

    #[test]
    fn test_write_quota_shared_across_clones() {
        // 关键不变量：HostContext 每次 execute 被 clone 进新 Store
        // （runtime::create_store）。配额若随 clone 归零则形同虚设——
        // 插件只需每次调用重新计数即可无限写入。
        let temp = TempDir::new().unwrap();
        let ctx = write_ctx(temp.path(), 100);

        ctx.write_file("a.txt", &"x".repeat(80)).unwrap();

        let cloned = ctx.clone();
        assert_eq!(cloned.written_bytes(), 80, "clone 应看到已累计的字节");

        // clone 上再写 30 → 累计 110 > 100 → 拒绝
        let result = cloned.write_file("b.txt", &"x".repeat(30));
        assert!(
            matches!(result, Err(PluginError::PermissionDenied(_))),
            "clone 必须共享配额，实际: {result:?}"
        );
        // 原 ctx 也应看到 clone 的写入（双向共享）
        assert_eq!(ctx.written_bytes(), 80, "原 ctx 与 clone 共享同一计数");
    }

    #[test]
    fn test_write_quota_refunded_on_write_failure() {
        // 写失败未占磁盘，不应消耗配额——否则反复失败的写入会耗尽配额，
        // 插件即使从未成功写入也被永久拒绝。
        // 触发写失败：目标路径是一个已存在的**目录**（fs::write 必失败）。
        let temp = TempDir::new().unwrap();
        let ctx = write_ctx(temp.path(), 1000);
        std::fs::create_dir(temp.path().join("adir")).unwrap();

        let result = ctx.write_file("adir", &"x".repeat(50));
        assert!(
            matches!(result, Err(PluginError::ExecutionFailed(_))),
            "写入目录路径应失败，实际: {result:?}"
        );
        assert_eq!(ctx.written_bytes(), 0, "写失败应回滚配额，实际未回滚");

        // 回滚后配额可正常使用
        assert!(
            ctx.write_file("ok.txt", &"x".repeat(50)).is_ok(),
            "回滚后应能继续写入"
        );
    }

    /// 带 Network{"*"} 能力 + 可调 http 配额的 ctx。
    fn http_ctx(work_dir: &Path, requests: u64, bytes: u64) -> HostContext {
        let metadata = PluginMetadata {
            id: "http-quota".to_string(),
            name: "HttpQuota".to_string(),
            version: "1.0.0".to_string(),
            description: String::new(),
            author: String::new(),
            homepage: None,
            license: String::new(),
            abi_version: "1".to_string(),
            capabilities: vec![Capability::Network {
                allowed_domains: vec!["*".to_string()],
            }],
            entrypoint: "plugin.wasm".to_string(),
            dependencies: HashMap::new(),
            enabled: true,
        };
        HostContext::new(metadata, work_dir.to_path_buf()).with_http_quota(requests, bytes)
    }

    #[test]
    fn test_http_request_quota_denies_after_exhausted() {
        // 单次响应上限（8 MiB）不防高频调用：插件循环发请求可把宿主当作对
        // 第三方的流量放大器（被封禁的是宿主 IP）。累计请求数是第二道。
        //
        // 用不可达域名：配额检查在发请求**前**，故配额耗尽时应返回
        // PermissionDenied 而非网络 ExecutionFailed——错误类型即证明拦截位置。
        let temp = TempDir::new().unwrap();
        let ctx = http_ctx(temp.path(), 2, 1024 * 1024);
        let url = "https://quota-test.invalid/x";

        // 前 2 次消耗配额（网络必失败，但配额已记账 → ExecutionFailed）
        for i in 0..2 {
            let r = ctx.http_get(url);
            assert!(
                matches!(r, Err(PluginError::ExecutionFailed(_))),
                "第 {i} 次应过配额检查后因网络失败，实际: {r:?}"
            );
        }
        assert_eq!(ctx.http_requests(), 2, "两次请求都应计入");

        // 第 3 次：配额耗尽 → PermissionDenied（未出网）
        let r = ctx.http_get(url);
        assert!(
            matches!(r, Err(PluginError::PermissionDenied(_))),
            "配额耗尽应拒绝且不出网，实际: {r:?}"
        );
        assert_eq!(ctx.http_requests(), 2, "被拒的请求不应计入配额");
    }

    #[test]
    fn test_http_quota_shared_across_clones() {
        // 同 write 配额：HostContext 每次 execute 被 clone 进新 Store。
        // 配额若随 clone 归零则形同虚设——插件每次调用重新计数即可无限请求。
        let temp = TempDir::new().unwrap();
        let ctx = http_ctx(temp.path(), 1, 1024 * 1024);
        let url = "https://quota-clone.invalid/x";

        let _ = ctx.http_get(url); // 用掉唯一配额
        assert_eq!(ctx.http_requests(), 1);

        let cloned = ctx.clone();
        assert_eq!(cloned.http_requests(), 1, "clone 应看到已用配额");
        let r = cloned.http_get(url);
        assert!(
            matches!(r, Err(PluginError::PermissionDenied(_))),
            "clone 必须共享请求配额，实际: {r:?}"
        );
    }

    #[test]
    fn test_http_byte_quota_denies_when_exhausted() {
        // 字节配额与请求数配额互补：请求数防高频小请求，字节数防低频大响应
        // （单次 8 MiB 合法，32 次即 256 MiB）。
        // 直接把已用字节抬到配额线，验证下次请求在出网前被拒。
        let temp = TempDir::new().unwrap();
        let ctx = http_ctx(temp.path(), 1000, 500);
        ctx.http_bytes
            .store(500, std::sync::atomic::Ordering::Relaxed);

        let r = ctx.http_get("https://byte-quota.invalid/x");
        assert!(
            matches!(r, Err(PluginError::PermissionDenied(_))),
            "字节配额耗尽应在出网前拒绝，实际: {r:?}"
        );
        assert_eq!(ctx.http_requests(), 1, "请求数已先自增（配额检查顺序）");
    }

    #[test]
    fn test_http_quota_not_consumed_by_capability_denial() {
        // 无 Network 能力的插件被 check_network_domain 拒绝——该拒绝发生在
        // 配额检查**之前**，不应消耗配额（否则无权插件可耗尽自己的配额，
        // 掩盖真实的权限错误）。
        let temp = TempDir::new().unwrap();
        let metadata = PluginMetadata {
            id: "no-net".to_string(),
            name: "NoNet".to_string(),
            version: "1.0.0".to_string(),
            description: String::new(),
            author: String::new(),
            homepage: None,
            license: String::new(),
            abi_version: "1".to_string(),
            capabilities: vec![], // 无 Network
            entrypoint: "plugin.wasm".to_string(),
            dependencies: HashMap::new(),
            enabled: true,
        };
        let ctx = HostContext::new(metadata, temp.path().to_path_buf());

        let r = ctx.http_get("https://example.com/x");
        assert!(
            matches!(r, Err(PluginError::PermissionDenied(_))),
            "无 Network 能力应拒绝，实际: {r:?}"
        );
        assert_eq!(ctx.http_requests(), 0, "能力拒绝不应消耗请求配额");
    }

    #[test]
    fn test_write_file_path_traversal() {
        // write_file 校验的是手工解析的 normalized 路径，写入也必须是它。
        // `..` 逃逸必须被拒（覆盖「校验路径≠写入路径」缺陷的回归）。
        let temp = TempDir::new().unwrap();
        let temp_path = temp.path().canonicalize().unwrap();
        let metadata = PluginMetadata {
            id: "trav".to_string(),
            name: "Trav".to_string(),
            version: "1.0.0".to_string(),
            description: String::new(),
            author: String::new(),
            homepage: None,
            license: String::new(),
            abi_version: "1".to_string(),
            capabilities: vec![
                Capability::WriteProject,
                Capability::Filesystem {
                    path: temp_path.to_string_lossy().to_string(),
                },
            ],
            entrypoint: "plugin.wasm".to_string(),
            dependencies: HashMap::new(),
            enabled: true,
        };
        let ctx = HostContext::new(metadata, temp_path.clone());

        // 单层 ..、多层 ..、绝对路径（RootDir）都应被拒，且不产生任何文件。
        // 注："C:\\evil" 仅在 Windows 是 Prefix（拒绝）；unix 下反斜杠是合法文件名字符，
        // 解析为相对 Normal，不算逃逸——故不纳入跨平台拒绝集。
        for bad in ["../evil.txt", "a/../../evil.txt", "/etc/evil"] {
            let result = ctx.write_file(bad, "x");
            assert!(
                matches!(result, Err(PluginError::PermissionDenied(_))),
                "write_file({bad:?}) 应被拒绝，实际：{result:?}"
            );
        }
        // 合法路径仍可写入（确保修复未误伤正常用例）。
        assert!(ctx.write_file("ok.txt", "ok").is_ok());
        assert!(temp_path.join("ok.txt").exists());
    }

    #[test]
    fn test_read_write_file_success() {
        let temp = TempDir::new().unwrap();
        let temp_path = temp.path().canonicalize().unwrap();

        let metadata = PluginMetadata {
            id: "test-plugin".to_string(),
            name: "Test".to_string(),
            version: "1.0.0".to_string(),
            description: "Test".to_string(),
            author: "Test".to_string(),
            homepage: None,
            license: "MIT".to_string(),
            abi_version: "1".to_string(),
            capabilities: vec![
                Capability::ReadProject,
                Capability::WriteProject,
                Capability::Filesystem {
                    path: temp_path.to_string_lossy().to_string(),
                },
            ],
            entrypoint: "plugin.wasm".to_string(),
            dependencies: HashMap::new(),
            enabled: true,
        };

        let ctx = HostContext::new(metadata, temp_path.clone());

        // 写入文件
        let write_result = ctx.write_file("test.txt", "Hello, World!");
        assert!(write_result.is_ok(), "write failed: {:?}", write_result);

        // 读取文件
        let read_result = ctx.read_file("test.txt");
        assert!(read_result.is_ok(), "read failed: {:?}", read_result);
        assert_eq!(read_result.unwrap().content, "Hello, World!");

        // 验证文件确实存在
        assert!(temp_path.join("test.txt").exists());

        // 786 号：原子写零残留——tmp 与终名同目录创建并 persist 消费，
        // 写成功后数据目录应恰含这 1 个文件（无 .tmp 垃圾）。
        let residue: Vec<_> = std::fs::read_dir(&temp_path)
            .unwrap()
            .collect::<Result<Vec<_>, _>>()
            .unwrap();
        assert_eq!(residue.len(), 1, "原子写后数据目录应恰含写入文件自身");
        assert_eq!(residue[0].file_name().to_string_lossy(), "test.txt");
    }

    #[test]
    fn test_exec_command_without_permission() {
        let (ctx, _temp) = create_test_context(vec![]);
        let result = ctx.exec_command("echo", &["test".to_string()]);
        assert!(matches!(result, Err(PluginError::PermissionDenied(_))));
    }

    #[test]
    fn test_exec_command_whitelist_denies_non_listed() {
        // 声明 system_command:echo 但执行 ls → 白名单拒绝（ls 不执行）。
        let (ctx, _temp) = create_test_context(vec![Capability::SystemCommand {
            allowed_commands: vec!["echo".to_string()],
        }]);
        let result = ctx.exec_command("ls", &[]);
        assert!(
            matches!(result, Err(PluginError::PermissionDenied(_))),
            "白名单外命令应拒绝"
        );
    }

    #[test]
    fn test_exec_command_empty_whitelist_denies_all() {
        // bare system_command = 空白名单 → 任何命令都拒（fail-closed）。
        let (ctx, _temp) = create_test_context(vec![Capability::SystemCommand {
            allowed_commands: vec![],
        }]);
        let result = ctx.exec_command("echo", &[]);
        assert!(
            matches!(result, Err(PluginError::PermissionDenied(_))),
            "空白名单应 fail-closed 拒绝所有命令"
        );
    }

    #[test]
    fn test_list_dir() {
        let temp = TempDir::new().unwrap();
        let temp_path = temp.path().canonicalize().unwrap();

        let metadata = PluginMetadata {
            id: "test-plugin".to_string(),
            name: "Test".to_string(),
            version: "1.0.0".to_string(),
            description: "Test".to_string(),
            author: "Test".to_string(),
            homepage: None,
            license: "MIT".to_string(),
            abi_version: "1".to_string(),
            capabilities: vec![
                Capability::ReadProject,
                Capability::WriteProject,
                Capability::Filesystem {
                    path: temp_path.to_string_lossy().to_string(),
                },
            ],
            entrypoint: "plugin.wasm".to_string(),
            dependencies: HashMap::new(),
            enabled: true,
        };

        let ctx = HostContext::new(metadata, temp_path.clone());

        // 创建测试文件
        ctx.write_file("file1.txt", "content1").unwrap();
        ctx.write_file("file2.txt", "content2").unwrap();

        // 列出目录
        let result = ctx.list_dir(".").unwrap();
        assert_eq!(result.entries.len(), 2);
        assert!(result.entries.contains(&"file1.txt".to_string()));
        assert!(result.entries.contains(&"file2.txt".to_string()));
    }

    #[test]
    fn test_extract_host() {
        assert_eq!(
            extract_host("https://api.example.com/path?x=1").as_deref(),
            Some("api.example.com")
        );
        assert_eq!(
            extract_host("http://localhost:3000").as_deref(),
            Some("localhost")
        );
        assert_eq!(extract_host("https://API.COM").as_deref(), Some("api.com"));
        assert!(extract_host("").is_none());
        // 无 scheme 的裸串不是合法 URL——ureq 同样无法请求它。返回 None 使
        // check_network_domain fail-closed 拒绝，与连接层行为一致（旧手写解析
        // 曾把它当 host 放行，那是解析器分歧的另一面）。
        assert!(extract_host("example.com").is_none());
        // 无 authority 的 scheme（data:/file:/javascript:）同样无 host → 拒绝
        assert!(extract_host("data:text/plain,hi").is_none());
        assert!(extract_host("javascript:alert(1)").is_none());
        // userinfo 混淆：真实 host 在最后一个 '@' 之后（防 SSRF 用 userinfo 伪装白名单域）
        assert_eq!(
            extract_host("https://u:p@127.0.0.1/x").as_deref(),
            Some("127.0.0.1")
        );
        assert_eq!(
            extract_host("https://allowed.com@evil.com/").as_deref(),
            Some("evil.com")
        );
        // 方括号 IPv6 + 端口（此前 split(':') 截到 '[' 致 is_internal_ip 层失效）
        assert_eq!(extract_host("https://[::1]:443/").as_deref(), Some("::1"));
        // Ipv6Addr::to_string 规范化：前导零压缩（0101 → 101）。
        // is_internal_ip 会重新 parse，故文本形式差异无影响。
        assert_eq!(
            extract_host("https://[2002:c0a8:0101::]/").as_deref(),
            Some("2002:c0a8:101::")
        );
        // 方括号必须剥掉：保留 "[::1]" 会使 parse::<IpAddr> 失败 →
        // is_internal_ip 恒 false → IPv6 内网字面量全部放行（曾真实回归）。
        assert!(is_internal_ip(&extract_host("https://[::1]/").unwrap()));
        assert!(is_internal_ip(
            &extract_host("https://[::ffff:127.0.0.1]/").unwrap()
        ));
        // 反斜杠终止 authority（WHATWG special scheme：`\` 等同 `/`）。
        // 不算终止符时 rsplit_once('@') 会取到 `\` 之后的白名单域，而 ureq
        // 依赖的 url crate 连接 `\` 之前的主机 → 解析器分歧型绕过。
        assert_eq!(
            extract_host("http://127.0.0.1\\x@allowed.example.com/p").as_deref(),
            Some("127.0.0.1")
        );
        assert_eq!(
            extract_host("http://evil.com\\@allowed.example.com/p").as_deref(),
            Some("evil.com")
        );
        assert_eq!(
            extract_host("http://evil.com\\.allowed.example.com/").as_deref(),
            Some("evil.com")
        );
    }

    /// 反斜杠 authority 分歧不得绕过域名白名单与 SSRF 字面量拦截。
    ///
    /// 断言的是端到端语义（白名单 + 内网拒绝），而非 extract_host 的返回值——
    /// 即便将来换用 url crate 做解析，这两条约束也必须继续成立。
    #[test]
    fn test_backslash_authority_does_not_bypass_network_policy() {
        let allowed = vec!["allowed.example.com".to_string()];
        // `\` 之前是内网 IP / 未授权域，均须拒绝
        for url in [
            "http://127.0.0.1\\x@allowed.example.com/p",
            "http://evil.com\\@allowed.example.com/p",
            "http://evil.com\\.allowed.example.com/",
            "http://169.254.169.254\\@allowed.example.com/latest/meta-data/",
        ] {
            assert!(
                !check_network_domain(url, &allowed),
                "反斜杠分歧绕过白名单: {url}"
            );
        }
        // 内网 IP 字面量在 SSRF 层同样可见（纵深第二层）
        assert!(is_internal_ip(
            &extract_host("http://127.0.0.1\\x@allowed.example.com/p").unwrap()
        ));
        assert!(is_internal_ip(
            &extract_host("http://169.254.169.254\\@allowed.example.com/l").unwrap()
        ));
        // 正常 URL 不受影响
        assert!(check_network_domain(
            "https://allowed.example.com/api",
            &allowed
        ));
        assert!(check_network_domain(
            "https://sub.allowed.example.com/api",
            &allowed
        ));
    }

    #[test]
    fn test_check_network_domain_wildcard() {
        let allowed = vec!["*".to_string()];
        assert!(check_network_domain("https://anywhere.com", &allowed));
        assert!(check_network_domain("https://evil.test", &allowed));
    }

    #[test]
    fn test_check_network_domain_exact() {
        let allowed = vec![
            "api.github.com".to_string(),
            "registry.npmjs.org".to_string(),
        ];
        assert!(check_network_domain(
            "https://api.github.com/repos",
            &allowed
        ));
        assert!(check_network_domain(
            "https://registry.npmjs.org/pkg",
            &allowed
        ));
        // 不在白名单
        assert!(!check_network_domain("https://evil.com", &allowed));
        assert!(!check_network_domain(
            "https://api.github.com.evil.com",
            &allowed
        ));
    }

    #[test]
    fn test_check_network_domain_subdomain_suffix() {
        // allowed example.com 匹配子域 api.example.com（后缀匹配）
        let allowed = vec!["example.com".to_string()];
        assert!(check_network_domain("https://example.com", &allowed));
        assert!(check_network_domain("https://api.example.com", &allowed));
        assert!(!check_network_domain("https://notexample.com", &allowed));
        assert!(!check_network_domain("https://evil.com", &allowed));
    }

    #[test]
    fn test_http_get_without_network_capability() {
        let (ctx, _temp) = create_test_context(vec![]);
        let result = ctx.http_get("https://example.com");
        assert!(matches!(result, Err(PluginError::PermissionDenied(_))));
    }

    #[test]
    fn test_http_get_domain_not_in_whitelist() {
        let (ctx, _temp) = create_test_context(vec![Capability::Network {
            allowed_domains: vec!["allowed.com".to_string()],
        }]);
        // 白名单外域名 → PermissionDenied（不发请求）
        let result = ctx.http_get("https://evil.com");
        assert!(matches!(result, Err(PluginError::PermissionDenied(_))));
    }

    // 注：`redirects(0)` 本身（ureq 不跟随 3xx）无 e2e 覆盖——测试服务器只能绑
    // 127.0.0.1，而域名白名单 + IP 字面量拦截会在连接前就拒掉它。
    //
    // 但重定向 SSRF 的**实际拦截点**是 `ssrf_resolve`：即使 redirects 被误改为
    // 非 0，重定向目标仍须经该 resolver 解析，内网 IP 在此被过滤（IP pinning，
    // 同时关闭 DNS rebinding 窗口）。它是纯函数式钩子，可直接单测——见下方
    // `test_ssrf_resolve_*`，这比断言「构造代码里写了 redirects(0)」更有价值。

    #[test]
    fn test_ssrf_resolve_rejects_internal_target() {
        // 重定向目标 / rebinding 目标解析到内网 → resolver 拒绝，ureq 拿不到可连地址。
        // netloc 用 IP 字面量：to_socket_addrs 不走 DNS，零网络往返。
        for netloc in [
            "127.0.0.1:80",
            "169.254.169.254:80", // 云元数据
            "10.0.0.1:80",
            "192.168.1.1:443",
            "[::1]:80",
            "[fc00::1]:80",
        ] {
            let result = ssrf_resolve(netloc);
            assert!(
                result.is_err(),
                "netloc {netloc} 解析到内网，resolver 应拒绝"
            );
        }
    }

    #[test]
    fn test_ssrf_resolve_allows_public_target() {
        // 公网 IP 字面量 → 放行（确认拦截非「一律失败」）
        let addrs = ssrf_resolve("8.8.8.8:443").expect("公网地址应放行");
        assert_eq!(addrs.len(), 1);
        assert_eq!(addrs[0].ip().to_string(), "8.8.8.8");
    }

    #[test]
    fn test_ureq3_ssrf_safe_resolver_rejects_internal_and_allows_public() {
        use ureq::unversioned::resolver::Resolver;
        use ureq::unversioned::transport::NextTimeout;

        let resolver = SsrfSafeResolver::default();
        let config = ureq::config::Config::builder().build();
        let timeout = NextTimeout::default();

        for internal in [
            "http://127.0.0.1/",
            "http://169.254.169.254/",
            "http://10.0.0.1/",
            "http://192.168.1.1:443/",
            "http://[::1]/",
            "http://[fc00::1]/",
        ] {
            let uri: ureq::http::Uri = internal.parse().unwrap();
            assert!(
                resolver.resolve(&uri, &config, timeout).is_err(),
                "ureq 3 SsrfSafeResolver 必须拒绝内网 URI: {internal}"
            );
        }

        let public_uri: ureq::http::Uri = "https://8.8.8.8/".parse().unwrap();
        let addrs = resolver
            .resolve(&public_uri, &config, timeout)
            .expect("ureq 3 SsrfSafeResolver 应放行公网 URI");
        assert_eq!(addrs.len(), 1);
        assert_eq!(addrs[0].ip().to_string(), "8.8.8.8");
        assert_eq!(addrs[0].port(), 443);
    }

    #[test]
    fn test_http_get_rejects_non_http_schemes() {
        let (ctx, _temp) = create_test_context(vec![Capability::Network {
            allowed_domains: vec!["*".to_string()],
        }]);
        for bad in [
            "ftp://example.com/file",
            "file:///etc/passwd",
            "gopher://example.com/1",
        ] {
            let result = ctx.http_get(bad);
            assert!(
                matches!(result, Err(PluginError::PermissionDenied(_))),
                "非 http/https 协议必须拒绝: {bad} -> {result:?}"
            );
        }
    }

    #[test]
    fn test_is_internal_ip_classification() {
        assert!(is_internal_ip("127.0.0.1"));
        assert!(is_internal_ip("169.254.169.254")); // 云元数据（link-local）
        assert!(is_internal_ip("10.0.0.1"));
        assert!(is_internal_ip("192.168.1.1"));
        assert!(is_internal_ip("::1")); // IPv6 loopback
        assert!(is_internal_ip("::ffff:127.0.0.1")); // IPv4-mapped loopback（防旁路）
        assert!(is_internal_ip("::ffff:169.254.169.254")); // mapped 云元数据
        assert!(is_internal_ip("::192.168.1.1")); // IPv4-compatible 封装私网（RFC 4291 弃用，防旁路）
        assert!(is_internal_ip("fc00::1")); // IPv6 站点本地（unique local，≈私网）
        assert!(is_internal_ip("fe80::1")); // IPv6 链路本地
        assert!(is_internal_ip("2002:c0a8:0101::")); // 6to4 封装 192.168.1.1（防旁路）
        assert!(is_internal_ip("64:ff9b::7f00:1")); // NAT64 封装 127.0.0.1（防旁路）
        assert!(!is_internal_ip("8.8.8.8")); // 公网
        assert!(!is_internal_ip("2001:4860:4860::8888")); // 公网 IPv6
        assert!(!is_internal_ip("2002:0808:0808::")); // 6to4 封装 8.8.8.8（公网→放行，非误拦）
        assert!(!is_internal_ip("example.com")); // 域名（非 IP 字面量）
    }

    #[test]
    fn test_check_network_domain_suffix_confusion() {
        // 后缀混淆攻击防御：evilallowed.com 不应被 ["allowed.com"] 匹配
        // （须精确匹配或 ".allowed.com" 子域后缀）。
        let allowed = vec!["allowed.com".to_string()];
        assert!(!check_network_domain("http://evilallowed.com/", &allowed));
        assert!(!check_network_domain("http://notallowed.com/", &allowed));
        assert!(!check_network_domain(
            "http://allowed.com.evil.com/",
            &allowed
        ));
        assert!(check_network_domain("http://allowed.com/", &allowed));
        assert!(check_network_domain("http://sub.allowed.com/", &allowed));
        assert!(check_network_domain(
            "http://anything.com/",
            &["*".to_string()]
        ));
        assert!(!check_network_domain("not-a-url", &allowed));
    }

    #[test]
    fn test_filter_public_addrs_dns_rebinding() {
        use std::net::SocketAddr;
        let sa = |s: &str| s.parse::<SocketAddr>().unwrap();
        // 混合：127.0.0.1 滤掉，保留 8.8.8.8（IP pinning——解析到内网被滤）
        let public = filter_public_addrs(vec![sa("127.0.0.1:80"), sa("8.8.8.8:80")]).unwrap();
        assert_eq!(public.len(), 1);
        assert_eq!(
            public[0].ip(),
            std::net::IpAddr::V4(std::net::Ipv4Addr::new(8, 8, 8, 8))
        );
        // 全内网 → Err（DNS rebinding 拒）
        assert!(filter_public_addrs(vec![sa("127.0.0.1:80"), sa("10.0.0.1:80")]).is_err());
        // 全公网 → 原样返回
        let all = filter_public_addrs(vec![sa("8.8.8.8:80"), sa("1.1.1.1:80")]).unwrap();
        assert_eq!(all.len(), 2);
    }

    #[test]
    fn test_http_get_blocks_internal_ip() {
        // 即便 "*" 全开放，也拒直连内网/保留 IP（SSRF 纵深）
        let (ctx, _temp) = create_test_context(vec![Capability::Network {
            allowed_domains: vec!["*".to_string()],
        }]);
        for internal in [
            "http://127.0.0.1/",
            "http://169.254.169.254/",
            "http://10.0.0.1/",
            "http://192.168.1.1/",
        ] {
            let result = ctx.http_get(internal);
            assert!(
                matches!(result, Err(PluginError::PermissionDenied(_))),
                "{internal} 应被内网 IP 拦截: {:?}",
                result
            );
        }
    }

    /// WHATWG 宿主规范化形式（IDNA 映射 / 剥 tab-LF-CR）指向内网时不得连通。
    ///
    /// 这些形式 `extract_host` 不做规范化，故第一层 `is_internal_ip` 看不见：
    /// `①②⑧.⓪.⓪.①` 与 `12\n7.0.0.1` 在 ureq 依赖的 url crate 侧分别归一为
    /// `128.0.0.1` / `127.0.0.1`（已探针实测）。兜底在连接期——ssrf_resolve
    /// 收到的 netloc 是 ureq 规范化后的结果，filter_public_addrs 过滤内网 IP。
    ///
    /// 用 `"*"` 通配（最宽松声明）确保测的是 SSRF 层而非白名单顺带拦下。
    /// 断言"不成功"而非具体错误类型：拒绝可能来自 resolver（PermissionDenied
    /// 经 io error 包装）或 url 解析失败，两者都是可接受的 fail-closed 结果；
    /// 绑定具体层次会让这个测试在防护重构时假失败。
    #[test]
    fn test_http_get_normalized_internal_forms_not_reachable() {
        let (ctx, _temp) = create_test_context(vec![Capability::Network {
            allowed_domains: vec!["*".to_string()],
        }]);
        // 圈号形式 ①②⑦ 归一为 127.0.0.1（loopback）——注意 ①②⑧ 会得到
        // 128.0.0.1，那是公网地址，不能用来验证 SSRF 拦截。
        for (url, expect_ip) in [
            (
                "http://\u{2460}\u{2461}\u{2466}.\u{24EA}.\u{24EA}.\u{2460}/",
                "127.0.0.1",
            ), // 圈号 IDNA
            ("http://１２７.０.０.１/", "127.0.0.1"), // 全角
            ("http://127.0.0.1\u{3002}/", "127.0.0.1"), // 表意句号（IDNA 映射为 '.'）
            ("http://12\n7.0.0.1/", "127.0.0.1"),     // LF 剥离
            ("http://127.0.0.1\r/", "127.0.0.1"),     // CR 剥离
            ("http://169.254.169\u{3002}254/", "169.254.169.254"), // 云元数据
        ] {
            // 第一层必须看到规范化后的真实 IP——否则 is_internal_ip 失效，
            // 拒绝就只能靠"恰好无监听服务"，宿主机开了 :80 就变成真实 SSRF。
            assert_eq!(
                extract_host(url).as_deref(),
                Some(expect_ip),
                "extract_host 须与 ureq 的规范化一致: {url:?}"
            );
            assert!(
                is_internal_ip(expect_ip),
                "{expect_ip} 应被识别为内网/链路本地"
            );
            // 端到端：即使持 "*" 通配白名单，也在发起连接前被拒。
            let err = ctx.http_get(url).unwrap_err().to_string();
            assert!(
                err.contains("内网") || err.contains("拒绝") || err.contains("白名单"),
                "应在 SSRF 层拒绝而非连接失败: {url:?} -> {err}"
            );
        }
    }

    #[test]
    fn test_exec_command_rejects_nul_byte_in_arg() {
        // NUL 字节在参数中会导致 OS 截断，必须在执行前拒绝。
        let (ctx, _tmp) = create_test_context(vec![Capability::SystemCommand {
            allowed_commands: vec!["echo".to_string()],
        }]);
        let args = vec!["hello\0world".to_string()];
        let result = ctx.exec_command("echo", &args);
        assert!(result.is_err(), "含 NUL 字节的参数应被拒绝");
        let msg = result.unwrap_err().to_string();
        assert!(msg.contains("NUL"), "错误信息应提及 NUL: {msg}");
    }

    #[test]
    fn test_exec_command_succeeds_and_captures_stdout() {
        // 基线：spawn + 读线程 + try_wait 轮询替换 .output() 后，正常路径行为不变。
        let (ctx, _tmp) = create_test_context(vec![Capability::SystemCommand {
            allowed_commands: vec!["echo".to_string()],
        }]);
        let Ok(r) = ctx.exec_command("echo", &["hello".to_string()]) else {
            return; // echo 不可用（罕见 CI）→ skip
        };
        assert_eq!(r.exit_code, 0, "echo 应成功退出");
        assert!(r.stdout.contains("hello"), "stdout 应含输出: {}", r.stdout);
    }

    #[test]
    #[cfg(unix)]
    fn test_exec_command_env_isolation_hides_host_secrets() {
        // 插件子进程不得继承宿主密钥类环境变量：一次 env 读取即可拿到
        // GITHUB_TOKEN / AWS_* 等，完全绕过能力模型。
        // 用真实进程读实际环境（不是断言白名单常量内容——那只是同义反复）。
        let secret_key = "INKOS_TEST_FAKE_TOKEN";
        let secret_val = "super-secret-value-must-not-leak";
        std::env::set_var(secret_key, secret_val);

        let (ctx, _tmp) = create_test_context(vec![Capability::SystemCommand {
            allowed_commands: vec!["env".to_string()],
        }]);
        let result = ctx.exec_command("env", &[]);
        std::env::remove_var(secret_key); // 先清理，断言失败也不污染后续测试

        let Ok(r) = result else {
            return; // env 不可用 → skip
        };
        assert!(
            !r.stdout.contains(secret_val),
            "子进程环境泄露了宿主密钥值，stdout: {}",
            r.stdout
        );
        assert!(
            !r.stdout.contains(secret_key),
            "子进程环境泄露了宿主密钥名，stdout: {}",
            r.stdout
        );
        // PATH 必须存活：否则子进程连可执行文件都找不到（白名单不能过严）
        assert!(
            r.stdout.contains("PATH="),
            "PATH 应在白名单内存活，stdout: {}",
            r.stdout
        );
    }

    #[test]
    fn test_exec_command_kills_hanging_process_on_timeout() {
        // 挂死的子进程必须被 kill，而非永久冻结宿主线程（.output() 的旧缺陷）。
        // 用 with_exec_timeout 缩到 300ms 直测 kill 路径——生产 30s 超时无法在
        // 单测中真等，否则该分支永远无覆盖。
        let (ctx, _tmp) = create_test_context(vec![Capability::SystemCommand {
            allowed_commands: vec!["sleep".to_string()],
        }]);
        let ctx = ctx.with_exec_timeout(std::time::Duration::from_millis(300));
        let start = std::time::Instant::now();
        let result = ctx.exec_command("sleep", &["30".to_string()]);
        let elapsed = start.elapsed();

        let Err(err) = result else {
            // sleep 不可用时 spawn 就失败（也是 Err），故这里必为 Err；
            // 若竟成功说明 sleep 30 秒内返回了，环境异常 → 不断言
            return;
        };
        let msg = err.to_string();
        if msg.contains("执行命令失败") {
            return; // sleep 不存在 → skip
        }
        assert!(msg.contains("超时"), "错误应指明超时，实际: {msg}");
        assert!(
            elapsed < std::time::Duration::from_secs(5),
            "应在超时窗后立即返回而非等子进程自然结束（实际 {elapsed:?}）"
        );
    }

    #[test]
    fn test_exec_command_does_not_kill_within_timeout() {
        // 反向：轮询不应误杀超时窗内完成的命令。
        let (ctx, _tmp) = create_test_context(vec![Capability::SystemCommand {
            allowed_commands: vec!["sleep".to_string()],
        }]);
        let ctx = ctx.with_exec_timeout(std::time::Duration::from_secs(10));
        let Ok(r) = ctx.exec_command("sleep", &["0.2".to_string()]) else {
            return; // sleep 不可用 → skip
        };
        assert_eq!(r.exit_code, 0, "超时窗内完成的命令应正常返回");
    }

    #[test]
    fn test_spawn_capped_reader_truncates_at_limit() {
        // 直接测读线程的限量逻辑：达上限即停止读取（峰值内存有界），
        // 而非读完再截断。用 io::repeat 模拟无限输出流。
        let infinite = std::io::repeat(b'x');
        let out = spawn_capped_reader(infinite)
            .join()
            .expect("读线程不应 panic");
        assert!(
            out.contains("[输出截断"),
            "应含截断标记: {}",
            &out[..80.min(out.len())]
        );
        // 内容部分恰为上限字节数（标记额外追加）
        let content_len = out.find("\n[输出截断").expect("应有截断标记");
        assert_eq!(
            content_len, MAX_EXEC_OUTPUT_BYTES,
            "截断前内容应恰为上限字节数"
        );
    }

    #[test]
    fn test_spawn_capped_reader_passes_through_small_output() {
        // 未达上限：原样返回，无截断标记。
        let out = spawn_capped_reader(std::io::Cursor::new(b"small".to_vec()))
            .join()
            .unwrap();
        assert_eq!(out, "small");
    }

    #[test]
    fn test_read_file_rejects_oversized_file() {
        // 文件超过 MAX_READ_FILE_BYTES(8MiB) → PermissionDenied（防 OOM）。
        // 用稀疏文件（seek + write 1 byte）模拟大文件，避免实际写 8MB 磁盘数据。
        let (ctx, tmp) = create_test_context(vec![Capability::ReadProject]);
        let large_path = tmp.path().join("large.bin");
        {
            use std::io::{Seek, SeekFrom, Write};
            let mut f = std::fs::File::create(&large_path).unwrap();
            // 8 MiB + 1 字节 → 超限
            f.seek(SeekFrom::Start(8 * 1024 * 1024)).unwrap();
            f.write_all(b"x").unwrap();
        }
        let result = ctx.read_file("large.bin");
        assert!(
            matches!(result, Err(PluginError::PermissionDenied(_))),
            "超大文件应被 PermissionDenied 拒绝: {:?}",
            result
        );
        let msg = result.unwrap_err().to_string();
        assert!(
            msg.contains("过大") || msg.contains("上限"),
            "错误信息应提及文件过大: {msg}"
        );
    }
}
