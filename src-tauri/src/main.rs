//! inkosDesktop 二进制入口：拉起 Tauri 窗口 → spawn sidecar → 健康探测 →
//! 接入 observer（SSE 路由 → 通知 + 托盘角标）+ lifecycle（托盘 + 信号钩子）。
//!
//! M3b（解 C2）：启动读 `projects.json` → 若 `last_opened` 有效则自动复用（快启）；
//! 否则主窗口（frontendDist=picker）显示项目选择器（最近列表 + 原生目录对话框），
//! 用户选定后 `choose_project` 命令持久化并 spawn sidecar。移除 temp project 占位。
//!
//! 设计要点：
//! - 不用 `#[tokio::main]`：Tauri 2 自带事件循环，异步用 `tauri::async_runtime::spawn`。
//! - sidecar `Child` 存进 `SidecarState`（managed state），`RunEvent::Exit` 触发
//!   `cleanup_sidecar`（进程组 kill，不留孤儿占端口）。
//! - loopback 加固：spawn 之前 `LoopbackGuard::lock(port)`，失败仅 log 不阻塞；
//!   `RunEvent::Exit` 时 `release(port)` best-effort。
//! - WebView 加载：`health_probe` 通过后 `window.eval(location.replace(sidecar_url))`。
//! - 关窗→隐藏保活：`CloseRequested` 除非 `ExitingFlag` 已置位，否则 prevent + hide。
//!   唤回通道（148 修复）：托盘「显示窗口」setup 即建（不再等 sidecar 健康）+
//!   macOS Dock 点击（`RunEvent::Reopen`），共用 `lifecycle::show_main_window`。
//! - M3b：sidecar 启动逻辑提取为 [`spawn_sidecar_task`]，auto 复用与 picker 选择共用。
//!
//! Tauri 版本：2.11.5。

use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};

use anyhow::Context;
use serde::Serialize;
// Manager trait 在作用域里才能用 `app.get_webview_window` / `app_handle.try_state` / `app_handle.path()`。
use tauri::menu::{Menu, MenuItem, SubmenuBuilder};
use tauri::Emitter;
use tauri::{Manager, RunEvent, WindowEvent};
// NotificationExt 才能用 `app.notification()`。
use tauri_plugin_notification::NotificationExt;
// DialogExt（M3b）：项目目录选择对话框（Rust 侧，不经 webview ACL）。
use tauri_plugin_dialog::DialogExt;

mod commands;

use inkos_desktop::config;
use inkos_desktop::engine;
use inkos_desktop::isolation::{platform_guard, LoopbackGuard};
use inkos_desktop::lifecycle::{
    cleanup_sidecar, install_signal_hooks, ExitingFlag, LiveSidecarUrl, SidecarState,
    TrayController,
};
use inkos_desktop::observer::notifier::{IsUnfocusedFn, NativeNotifier, NotifyFn};
use inkos_desktop::observer::router::Router;
use inkos_desktop::observer::sse::SseClient;
use inkos_desktop::observer::tray_badge::{IncBadgeFn, TrayBadge};
use inkos_desktop::paths::{AppPaths, PathResolver};
use inkos_desktop::projects::RecentProjects;
// M2b Task 5：secrets keychain 同步 + 文件监听回写。
use inkos_desktop::secrets;
use inkos_desktop::secrets::store::{KeyringStore, SecretStore};
use inkos_desktop::supervisor;
use inkos_desktop::workspace;

/// loopback guard 句柄 + 锁定的端口，存入 Tauri managed state（同 M1，未改）。
#[derive(Default)]
struct LoopbackGuardState {
    guard: Mutex<Option<Box<dyn LoopbackGuard>>>,
    port: Mutex<u16>,
}

impl LoopbackGuardState {
    fn new() -> Self {
        Self::default()
    }
    fn set_guard(&self, guard: Box<dyn LoopbackGuard>) {
        let mut g = self
            .guard
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        *g = Some(guard);
    }
    fn record_port(&self, port: u16) {
        let mut p = self
            .port
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        *p = port;
    }
    fn take_guard(&self) -> Option<Box<dyn LoopbackGuard>> {
        let mut g = self
            .guard
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        g.take()
    }
    fn current_port(&self) -> u16 {
        *self
            .port
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }
}

/// secrets.json → keychain 回写 watcher 的关闭句柄（M2b；1460 可重入化——
/// setup 预托管空实例，spawn 链装载，respawn 复用不重复 manage。shutdown
/// 随装载换代：Exit 清理必须打到运行中 watcher 实际监听的标志上）。
struct SecretsWritebackState {
    shutdown: Mutex<Arc<AtomicBool>>,
    handle: Mutex<Option<std::thread::JoinHandle<()>>>,
}

impl Default for SecretsWritebackState {
    fn default() -> Self {
        Self {
            shutdown: Mutex::new(Arc::new(AtomicBool::new(false))),
            handle: Mutex::new(None),
        }
    }
}

impl SecretsWritebackState {
    /// watcher 是否在跑（spawn 链判断装载 or 复用——respawn 场景保留运行）。
    #[allow(dead_code)] // 诊断/后续消费预留；装载路径经 handle 锁内联判断
    fn is_running(&self) -> bool {
        self.handle
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .is_some()
    }
    fn shutdown_and_join(&self) {
        self.shutdown
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .store(true, Ordering::SeqCst);
        let mut guard = self
            .handle
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if let Some(handle) = guard.take() {
            if let Err(e) = handle.join() {
                eprintln!("[main] secrets-writeback watcher join 失败: panic={e:?}");
            }
        }
    }
}

/// 1460：sidecar 重启决策托管（监督 watcher 消费；纯逻辑见
/// [`inkos_desktop::supervisor::RespawnPolicy`]）。
#[derive(Default)]
struct RespawnState(Mutex<supervisor::RespawnPolicy>);

/// 1803 号：单实例 flock 守卫句柄托管。文件句柄必须活到进程结束——drop 即
/// 释放锁；managed state 持有即与 app 同生命周期，无需显式清理（OS 兜底）。
#[allow(dead_code)] // 字段持活即用途（锁随句柄存活），无读取面
struct InstanceLockState(std::fs::File);

/// 1460：本代 sidecar 健康起跑时刻（健康 uptime 计算——满
/// [`supervisor::RESPAWN_HEALTHY_RESET`] 重置重启计数）。
#[derive(Default)]
struct SidecarHealthySince(Mutex<Option<std::time::Instant>>);

/// M3b：项目选择 + 启动决策状态（setup 写入，picker 命令读取）。
///
/// - `auto_launched`：setup 时 `last_opened` 有效 → true（已自动 spawn）；picker 据此
///   决定显示选择器（needs_project = !auto_launched）还是"启动中"。
/// - `chosen`：`choose_project` 的双发防护（双击/回车），CAS 确保只 spawn 一次。
/// - `recents`：最近项目快照，供 `get_launch_state` 回前端列表。
struct LaunchState {
    projects_path: PathBuf,
    auto_launched: AtomicBool,
    chosen: AtomicBool,
    recents: Mutex<RecentProjects>,
}

/// `get_launch_state` 命令的返回 DTO（前端 picker 据此渲染）。
///
/// M6f：`recents` 由 [`inkos_desktop::project::enrich_recents`] 用 M6 索引增强
/// （附类型 / 收藏 / 项目 ID）。索引缺失或查不到该路径时字段缺省，picker 退化为
/// 增强前的展示——既有用户零迁移。
#[derive(Serialize)]
struct LaunchStateDto {
    needs_project: bool,
    recents: Vec<inkos_desktop::project::EnrichedRecent>,
}

fn to_js_string_literal(s: &str) -> String {
    serde_json::to_string(s)
        .unwrap_or_else(|_| format!("'{}'", s.replace('\\', "\\\\").replace('\'', "\\'")))
}

/// P2-7：macOS 主菜单。菜单项不带命令语义，触发后以 `menu://command` 事件
/// 转发给 webview，前端映射到命令面板同一注册表执行（单一事实源）。
fn build_main_menu(app: &tauri::AppHandle) -> tauri::Result<Menu<tauri::Wry>> {
    // macOS 应用子菜单：系统预置项（关于/服务/隐藏/退出），缺失会丢标准行为
    let app_submenu = SubmenuBuilder::new(app, "inkosDesktop")
        .about(None)
        .separator()
        .services()
        .separator()
        .hide()
        .hide_others()
        .show_all()
        .separator()
        .quit()
        .build()?;

    let file_menu = SubmenuBuilder::new(app, "文件")
        .item(&MenuItem::with_id(
            app,
            "menu:new-book",
            "新建小说",
            true,
            Some("CmdOrCtrl+N"),
        )?)
        // R66：打印双入口的壳侧入口——wry 的 print() 仅 macOS（Tauri 文档
        // 「Currently only supported on macOS on wry」）；其他平台降级
        // eval("window.print()")（Tauri 文档称该路径全平台可用，真壳未取证
        // ——R59a 清单验证）。前端消费 print.css 纯阅读版式。
        .item(&MenuItem::with_id(
            app,
            "menu:print",
            "打印…",
            true,
            Some("CmdOrCtrl+P"),
        )?)
        .build()?;

    // 编辑菜单交给系统预置（webview 内复制粘贴/全选由 macOS 自动补齐）
    let edit_menu = SubmenuBuilder::new(app, "编辑")
        .undo()
        .redo()
        .separator()
        .cut()
        .copy()
        .paste()
        .select_all()
        .build()?;

    // 视图与命令面板项不带 accelerator：快捷键统一走 web 内注册表
    // （HOTKEY_DEFS 单一事实源），避免 OS 级菜单键与 Web 键位双注册冲突。
    let view_menu = SubmenuBuilder::new(app, "视图")
        .item(&MenuItem::with_id(
            app,
            "menu:palette",
            "命令面板",
            true,
            None::<&str>,
        )?)
        .separator()
        .item(&MenuItem::with_id(
            app,
            "menu:theme-light",
            "浅色主题",
            true,
            None::<&str>,
        )?)
        .item(&MenuItem::with_id(
            app,
            "menu:theme-dark",
            "深色主题",
            true,
            None::<&str>,
        )?)
        .item(&MenuItem::with_id(
            app,
            "menu:theme-auto",
            "跟随系统",
            true,
            None::<&str>,
        )?)
        .separator()
        .item(&MenuItem::with_id(
            app,
            "menu:lang-zh",
            "中文",
            true,
            None::<&str>,
        )?)
        .item(&MenuItem::with_id(
            app,
            "menu:lang-en",
            "English",
            true,
            None::<&str>,
        )?)
        .build()?;

    let window_menu = SubmenuBuilder::new(app, "窗口")
        .minimize()
        .maximize()
        .separator()
        .close_window()
        .build()?;

    Menu::with_items(
        app,
        &[
            &app_submenu,
            &file_menu,
            &edit_menu,
            &view_menu,
            &window_menu,
        ],
    )
}

fn main() {
    inkos_desktop::ensure_rustls_ring_provider();
    // M4a：可观测性初始化（tracing 日志 + panic hook）
    let log_dir = dirs::data_dir()
        .map(|d| d.join(config::APP_DATA_DIR_NAME).join("logs"))
        .unwrap_or_else(|| {
            std::env::temp_dir()
                .join(config::APP_DATA_DIR_NAME)
                .join("logs")
        });
    let _log_guard =
        inkos_desktop::observability::init_logging(log_dir).expect("init_logging 失败");

    let crash_dir = dirs::data_dir()
        .map(|d| d.join(config::APP_DATA_DIR_NAME).join("crashes"))
        .unwrap_or_else(|| {
            std::env::temp_dir()
                .join(config::APP_DATA_DIR_NAME)
                .join("crashes")
        });
    inkos_desktop::observability::init_panic_hook(crash_dir).expect("init_panic_hook 失败");

    tracing::info!("inkosDesktop 启动");

    // M5b：初始化配置管理器
    let app_data = dirs::data_dir()
        .map(|d| d.join(config::APP_DATA_DIR_NAME))
        .unwrap_or_else(|| std::env::temp_dir().join(config::APP_DATA_DIR_NAME));
    std::fs::create_dir_all(&app_data).ok();
    let config_state = commands::config::AppState::new(app_data.clone());

    // M6f：项目索引数据库（SQLite）+ 生命周期管理器。
    // 打开失败不应阻断启动——项目管理是增量功能,其余功能（引擎/工作区/配置）仍可用，
    // 因此这里记录错误并以 None 降级，命令层遇到 None 返回明确的用户可读错误。
    let project_db = app_data.join("projects.db");
    let project_state = match inkos_desktop::project::ProjectManager::new(&project_db) {
        Ok(manager) => Some(inkos_desktop::project::commands::AppState {
            project_manager: std::sync::Arc::new(manager),
        }),
        Err(e) => {
            tracing::error!("项目索引数据库打开失败（项目管理功能不可用）: {e:#}");
            None
        }
    };

    // M7：插件管理器初始化
    let plugins_dir = app_data.join("plugins");
    let plugin_state = match inkos_desktop::plugin::PluginManager::new(&plugins_dir) {
        Ok(manager) => Some(inkos_desktop::plugin::commands::PluginState {
            manager: std::sync::Arc::new(tokio::sync::Mutex::new(manager)),
        }),
        Err(e) => {
            tracing::error!("插件管理器初始化失败（插件功能不可用）: {e:#}");
            None
        }
    };

    tauri::Builder::default()
        // 222 号：单实例锁——必须最先注册。第二实例启动时立即退出，并把
        // argv/clk 转交本回调（聚焦已有主窗口）；否则双开会起第二个引擎
        // 对同一 project_root 双写（数据竞争）+ 端口漂移。
        .plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
            use tauri::Manager;
            if let Some(w) = app.get_webview_window("main") {
                let _ = w.show();
                let _ = w.set_focus();
            }
        }))
        .plugin(tauri_plugin_notification::init())
        .plugin(tauri_plugin_dialog::init())
        // R69：外链转系统浏览器（Rust 侧专用；capabilities 不授 opener 权限，
        // 前端不可触达——shell_nav.rs ③）。
        .plugin(tauri_plugin_opener::init())
        // P2-2：main 窗口状态记忆（退出保存 bounds+maximized，启动恢复）。
        .plugin(tauri_plugin_window_state::Builder::default().build())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .invoke_handler(tauri::generate_handler![
            cmd_get_launch_state,
            cmd_r91_exit_confirm,
            cmd_r94_report_renderer_diagnostic,
            cmd_pick_project_dialog,
            cmd_open_plugin_manager,
            cmd_choose_project,
            cmd_check_updates,
            cmd_apply_engine_update,
            cmd_apply_shell_update,
            cmd_get_diagnostics,
            cmd_set_locale,
            cmd_set_shell_backdrop,
            workspace::cmd_list_workspaces,
            workspace::cmd_create_workspace,
            workspace::cmd_switch_workspace,
            workspace::cmd_delete_workspace,
            workspace::cmd_add_project_to_workspace,
            commands::config::get_config,
            commands::config::update_config,
            commands::config::reset_config,
            commands::config::load_workspace_config,
            commands::config::load_project_config,
            commands::config::start_config_watch,
            commands::config::stop_config_watch,
            commands::registry::cmd_fetch_plugin_registry,
            commands::registry::cmd_install_from_registry,
            commands::registry::cmd_update_plugin_from_registry,
            commands::registry::cmd_check_plugin_updates,
            commands::registry::cmd_list_plugin_versions,
            inkos_desktop::project::commands::scan_projects,
            inkos_desktop::project::commands::add_project,
            inkos_desktop::project::commands::remove_project,
            inkos_desktop::project::commands::update_project,
            inkos_desktop::project::commands::get_project,
            inkos_desktop::project::commands::list_projects,
            inkos_desktop::project::commands::list_recent,
            inkos_desktop::project::commands::list_favorites,
            inkos_desktop::project::commands::toggle_favorite,
            inkos_desktop::project::commands::search_projects,
            inkos_desktop::project::commands::open_project,
            inkos_desktop::project::commands::check_project_health,
            inkos_desktop::project::commands::get_project_metrics,
            inkos_desktop::plugin::commands::list_plugins,
            inkos_desktop::plugin::commands::install_plugin,
            inkos_desktop::plugin::commands::uninstall_plugin,
            inkos_desktop::plugin::commands::enable_plugin,
            inkos_desktop::plugin::commands::disable_plugin,
            inkos_desktop::plugin::commands::get_plugin,
            inkos_desktop::plugin::commands::execute_plugin,
            inkos_desktop::plugin::commands::get_plugin_metrics,
            inkos_desktop::plugin::commands::cmd_broadcast_event,
        ])
        .manage(SidecarState::new())
        .manage(LoopbackGuardState::new())
        .manage(ExitingFlag::new())
        .manage(config_state)
        // 1460：可重入托管——spawn/respawn 链多次进入时替换内容而非重复
        // manage（Tauri 同类型二次 manage 会 panic，这是 respawn 链此前
        // 不可重入的结构性障碍）。
        .manage(SecretsWritebackState::default())
        .manage(ObserverShutdown::default())
        .manage(RespawnState::default())
        .manage(SidecarHealthySince::default())
        .on_window_event(|window, event| {
            // 关窗 → 隐藏保活（除非来自"退出"意图）。
            if let WindowEvent::CloseRequested { api, .. } = event {
                let exiting = window
                    .app_handle()
                    .try_state::<ExitingFlag>()
                    .map(|f| f.is_set())
                    .unwrap_or(false);
                if !exiting {
                    api.prevent_close();
                    if let Err(e) = window.hide() {
                        eprintln!("[main] window.hide 失败: {e:#}");
                    }
                }
            }
        })
        .setup(move |app| {
            let app_handle = app.handle().clone();

            // =========================================================
            // 1803 号：单实例 flock 后备守卫——必须在任何窗口/引擎创建之前。
            // single-instance 插件的健康路径（connect 成功→转发聚焦+exit）保留
            // 不动；本守卫兜的是「两实例同时启动都走自称单例分支」的竞态：
            // 后 bind socket 的一方 EEXIST 后 launching normally 照常跑，双引擎
            // 抢端口最终把窗口留在 ERR_CONNECTION_REFUSED（1803 会话日志实证）。
            // flock 由 OS 在进程死亡时自动释放（含 SIGKILL），无陈旧锁问题。
            // 冲突=已有完整实例在跑：静默 exit(0)。
            // =========================================================
            {
                let app_data = dirs::data_dir()
                    .map(|d| d.join(config::APP_DATA_DIR_NAME))
                    .unwrap_or_else(|| std::env::temp_dir().join(config::APP_DATA_DIR_NAME));
                std::fs::create_dir_all(&app_data).ok();
                let lock_path = app_data.join(config::SINGLE_INSTANCE_LOCK_FILE);
                match inkos_desktop::lifecycle::try_acquire_app_lock(&lock_path) {
                    Ok(lock_file) => {
                        app.manage(InstanceLockState(lock_file));
                    }
                    // 1804 号复审拆分：真冲突（WouldBlock=他实例持锁）才退出；
                    // 其余（权限/路径/磁盘等 open 面失败）=守卫自身不可用——
                    // 降级继续（single-instance 插件路径仍在），不得把
                    // app_data 不可写误判成「已有实例在运行」而静默拒启。
                    Err(e) if inkos_desktop::lifecycle::is_lock_conflict(&e) => {
                        tracing::warn!(
                            "已有 inkosDesktop 实例在运行（锁 {} 被占: {e}），本实例退出",
                            lock_path.display()
                        );
                        eprintln!("[main] 已有 inkosDesktop 实例在运行（锁被占: {e}），本实例退出");
                        std::process::exit(0);
                    }
                    Err(e) => {
                        tracing::error!(
                            "单实例 flock 守卫不可用（{e:#}），降级继续启动（后备=single-instance 插件）"
                        );
                        eprintln!("[main] 单实例 flock 守卫不可用（{e:#}），降级继续启动");
                    }
                }
            }

            // M6f：仅在数据库打开成功时托管项目状态。失败时前端调用 M6 命令
            // 收到 Tauri 的 "state not managed" 错误，picker 的 toggleFavorite
            // 回滚图标 + 提示用户；列表类命令（scan_projects 等）显示明确的错误。
            // 注意：Tauri 的 setup 是单一回调（不是回调链），必须合并进这里——
            // 另起一个 .setup() 会静默覆盖本回调。
            if let Some(state) = project_state {
                app.manage(state);
            }

            // M7：托管插件状态
            if let Some(state) = plugin_state {
                app.manage(state);
            }

            // =========================================================
            // C10 修复（同 M1+M2）：install_signal_hooks 提前到 spawn sidecar 之前
            // =========================================================
            let sig_app = app.handle().clone();
            let cleanup: Arc<dyn Fn() + Send + Sync> = Arc::new(move || {
                if let Some(flag) = sig_app.try_state::<ExitingFlag>() {
                    flag.set();
                }
                if let Some(obs_shutdown) = sig_app.try_state::<ObserverShutdown>() {
                    obs_shutdown.current().store(true, Ordering::SeqCst);
                }
                if let Some(state) = sig_app.try_state::<SidecarState>() {
                    let child = state.take();
                    cleanup_sidecar(child);
                }
                if let Some(wb_state) = sig_app.try_state::<SecretsWritebackState>() {
                    wb_state.shutdown_and_join();
                }
                if let Some(guard_state) = sig_app.try_state::<LoopbackGuardState>() {
                    let port = guard_state.current_port();
                    if let Some(guard) = guard_state.take_guard() {
                        if let Err(e) = guard.release(port) {
                            eprintln!(
                                "[main] signal cleanup: loopback release port={port} 失败: {e:#}"
                            );
                        }
                    }
                }
            });
            install_signal_hooks(cleanup);

            // =========================================================
            // R69：主窗口代码创建（此前由 tauri.conf.json app.windows 声明式
            // 创建——WindowConfig 无导航/新窗口/下载三类处理器入口，迁移到
            // shell_nav::build_app_window 统一挂载；窗口状态记忆插件对代码
            // 创建的窗口同样生效）。必须在 spawn_sidecar_task 之前（auto 启动
            // 路径消费 get_webview_window("main")）。
            // =========================================================
            app.manage(inkos_desktop::shell_nav::DownloadTargets::default());
            if let Err(e) = inkos_desktop::shell_nav::build_app_window(
                &app_handle,
                inkos_desktop::shell_nav::WindowSpec {
                    label: "main",
                    url: tauri::WebviewUrl::App("index.html".into()),
                    title: "inkosDesktop".into(),
                    width: 1280.0,
                    height: 800.0,
                    min_size: None,
                    policy: inkos_desktop::shell_nav::WindowPolicy::Main,
                    // 1803 号：对齐原 tauri.macos.conf.json 声明式窗口的视觉
                    //（Overlay 标题栏 + 隐藏标题文字）；声明式窗口已删，主窗
                    // 走代码创建（三类处理器不再静默缺位）。
                    title_bar_style: tauri::TitleBarStyle::Overlay,
                    hidden_title: true,
                },
            ) {
                eprintln!("[main] 主窗口创建失败: {e:#}");
                tracing::error!("主窗口创建失败: {e:#}");
            }

            // =========================================================
            // M3b（解 C2）：读 projects.json → 决策启动模式
            // =========================================================
            let app_data = dirs::data_dir()
                .map(|d| d.join(config::APP_DATA_DIR_NAME))
                .unwrap_or_else(|| std::env::temp_dir().join(config::APP_DATA_DIR_NAME));
            std::fs::create_dir_all(&app_data).ok();

            // =========================================================
            // M5b：配置管理器已在 .build() 前 .manage(config_state) 托管（见上方
            // commands::config::AppState），此处无需重复构造。历史遗留的本地
            // `_config_state` 是死代码（构造后丢弃，浪费一次 ConfigManager 初始化）——已移除。
            // =========================================================

            // =========================================================
            // M5a（Phase 3）：工作区迁移（Phase 2 → Phase 3）
            // =========================================================
            match inkos_desktop::workspace::migration::migrate_from_phase2(&app_data) {
                Ok(true) => tracing::info!("✅ Phase 2 数据已迁移至默认工作区"),
                Ok(false) => tracing::debug!("跳过迁移：workspaces.json 已存在或无旧数据"),
                Err(e) => tracing::warn!("迁移失败（继续运行）: {:#}", e),
            }

            let projects_path = app_data.join(config::PROJECTS_FILE_NAME);
            let recents = RecentProjects::read(&projects_path).unwrap_or_else(|e| {
                eprintln!("[main] 读取 projects.json 失败，降级空列表: {e:#}");
                RecentProjects::default()
            });

            // last_opened 有效 → 自动复用（快启）；否则等待 picker 选择。
            let auto_project: Option<PathBuf> = recents
                .last_opened
                .as_deref()
                .filter(|p| Path::new(p).is_dir())
                .map(PathBuf::from);
            let auto_launch = auto_project.is_some();
            if let Some(p) = &auto_project {
                eprintln!("[main] 复用上次项目 {}（auto 启动 sidecar）", p.display());
                spawn_sidecar_task(app_handle.clone(), p.clone());
            } else {
                eprintln!("[main] 无有效上次项目；主窗口显示 picker 等待选择");
            }
            app.manage(LaunchState {
                projects_path,
                auto_launched: AtomicBool::new(auto_launch),
                chosen: AtomicBool::new(false),
                recents: Mutex::new(recents),
            });

            // =========================================================
            // 148 修复：托盘提前到 setup 构建（原在 sidecar 健康探测后才建）。
            // =========================================================
            // 「关窗→隐藏保活」的设计前提是任何时刻都有办法把窗口唤回。原实现托盘
            // 要等 health_probe 通过才存在——picker 阶段 / 探测超时期间关窗，应用
            // 无托盘、Dock 点击又无 Reopen 处理 → 窗口永久唤不回（0.1.0 实测）。
            // 现在唤回通道全程可用：托盘「显示窗口」+ macOS Dock 点击 →
            // lifecycle::show_main_window（show + focus，缺失时防御性重建）。
            app.manage(LiveSidecarUrl::default());
            // 164：生效引擎后端状态（spawn 时写入，诊断回显）。
            app.manage(inkos_desktop::lifecycle::EngineBackendState::default());
            let tray = TrayController::build(&app_handle);
            app.manage(tray);

            // =========================================================
            // M3d：updater 状态（engine + shell 通道）
            // =========================================================
            // 格式校验在 EngineChannel::new 内（非法 → 回退 DEFAULT_REPO + warn）：
            // repo 会被拼进 GitHub API URL，未校验可劫持更新源。
            let repo = std::env::var("INKOS_REPO")
                .unwrap_or_else(|_| inkos_desktop::updater::engine::DEFAULT_REPO.to_string());
            let current_engine_version = {
                let manifest_path =
                    resolve_launch_engine(&app_handle).join(config::ENGINE_MANIFEST_FILE);
                inkos_desktop::engine::manifest::EngineManifest::read(&manifest_path)
                    .map(|m| m.engine_version)
                    .unwrap_or_else(|_| "0.0.0".to_string())
            };
            // 166：Rust 引擎（默认后端）版本——解析序同 rustbin::resolve_server_bin
            //（app_data 更新副本 → resource 打包副本；dev 的 engine-rs/target 无
            // manifest.json，读不到 → "0.0.0"，dev 不依赖 updater 通道）。
            let current_rust_engine_version = {
                let manifest_path = app_data
                    .join(config::RUST_ENGINE_DIR_NAME)
                    .join(config::ENGINE_MANIFEST_FILE);
                let manifest_path = if manifest_path.is_file() {
                    manifest_path
                } else {
                    app_handle
                        .path()
                        .resource_dir()
                        .ok()
                        .map(|rd| {
                            rd.join(config::RUST_ENGINE_DIR_NAME)
                                .join(config::ENGINE_MANIFEST_FILE)
                        })
                        .filter(|p| p.is_file())
                        .unwrap_or(manifest_path)
                };
                inkos_desktop::engine::manifest::EngineManifest::read(&manifest_path)
                    .map(|m| m.engine_version)
                    .unwrap_or_else(|_| "0.0.0".to_string())
            };
            let engine_base = dirs::data_dir()
                .map(|d| d.join(config::APP_DATA_DIR_NAME))
                .unwrap_or_else(|| std::env::temp_dir().join(config::APP_DATA_DIR_NAME));
            app.manage(UpdaterState {
                repo,
                current_engine_version,
                current_rust_engine_version,
                engine_dir: engine_base.join(config::ENGINE_DIR_NAME),
                engine_bak_dir: engine_base.join(config::ENGINE_BAK_DIR_NAME),
                rust_engine_dir: engine_base.join(config::RUST_ENGINE_DIR_NAME),
                rust_engine_bak_dir: engine_base
                    .join(format!("{}.bak", config::RUST_ENGINE_DIR_NAME)),
                staging_dir: engine_base
                    .join(config::UPDATES_DIR_NAME)
                    .join(config::STAGING_DIR_NAME),
                apply_lock: Arc::new(tokio::sync::Mutex::new(())),
            });

            // P2-7：macOS 主菜单（应用/文件/编辑/视图/窗口）。触发经
            // on_menu_event → menu://command → webview 命令注册表执行。
            let menu = build_main_menu(app.handle())?;
            app.set_menu(menu)?;

            Ok(())
        })
        .on_menu_event(|app, event| {
            let Some(window) = app.get_webview_window("main") else {
                return;
            };
            // R66：打印走壳能力面（不经 webview 命令注册表）——macOS 用 wry
            // print()（NSPrintOperation）；其他平台降级 eval("window.print()")。
            if event.id().as_ref() == "menu:print" {
                #[cfg(target_os = "macos")]
                {
                    if let Err(e) = window.print() {
                        eprintln!("[main] wry print 失败，降级 window.print: {e:#}");
                        let _ = window.eval("window.print()");
                    }
                }
                #[cfg(not(target_os = "macos"))]
                {
                    let _ = window.eval("window.print()");
                }
                return;
            }
            let _ = window.emit("menu://command", event.id().as_ref());
        })
        .build(tauri::generate_context!())
        .expect("构建 Tauri 应用失败")
        .run(|app_handle, event| match event {
            // Exit：进程即将退出，确保 sidecar 进程组被清理 + watcher 关闭 + guard release。
            RunEvent::Exit => {
                if let Some(flag) = app_handle.try_state::<ExitingFlag>() {
                    flag.set();
                }
                if let Some(state) = app_handle.try_state::<SidecarState>() {
                    let child = state.take();
                    cleanup_sidecar(child);
                }
                if let Some(wb_state) = app_handle.try_state::<SecretsWritebackState>() {
                    wb_state.shutdown_and_join();
                }
                if let Some(guard_state) = app_handle.try_state::<LoopbackGuardState>() {
                    let port = guard_state.current_port();
                    if let Some(guard) = guard_state.take_guard() {
                        if let Err(e) = guard.release(port) {
                            eprintln!("[main] loopback guard: release port={port} 失败: {e:#}");
                        }
                    }
                }
            }
            // macOS Dock 图标点击（applicationShouldHandleReopen）：全部窗口被
            // 「关窗→隐藏保活」藏起后这是用户最本能的唤回路径。不处理则 App
            // 激活但窗口不现——0.1.0「关闭窗口后再也显示不出来」的主因之一。
            #[cfg(target_os = "macos")]
            RunEvent::Reopen {
                has_visible_windows: false,
                ..
            } => {
                // 全路径调用（仅此 macOS 分支使用，避免其它平台的 unused import）。
                inkos_desktop::lifecycle::show_main_window(app_handle);
            }
            _ => {}
        });
}

/// M3d：解析启动 engine 路径（app_data 更新副本优先 → 否则 dev/prod 源）。
/// setup（读 manifest 版本）与 spawn_sidecar_task（build_launch）共用。
fn resolve_launch_engine(app_handle: &tauri::AppHandle) -> PathBuf {
    let app_data_engine = dirs::data_dir()
        .map(|d| {
            d.join(config::APP_DATA_DIR_NAME)
                .join(config::ENGINE_DIR_NAME)
        })
        .unwrap_or_else(|| std::env::temp_dir().join(config::ENGINE_DIR_NAME));
    if app_data_engine.is_dir() {
        return app_data_engine;
    }
    let dev_engine_root = Path::new(env!("CARGO_MANIFEST_DIR"));
    let resource_dir = app_handle.path().resource_dir().ok();
    engine::resolve_engine_dir(resource_dir.as_deref(), dev_engine_root)
}

/// M3d：updater 状态（engine + shell 通道共享）。setup 写入，命令读取。
struct UpdaterState {
    /// 本仓 "owner/repo"（从 env 或默认 origin 解析；fallback 占位）。
    repo: String,
    /// 当前 Node 引擎版本（回退后端；manifest.engine_version；读失败 → "0.0.0" 视为总需更新）。
    current_engine_version: String,
    /// 当前 Rust 引擎版本（默认后端；读失败 → "0.0.0"）。
    current_rust_engine_version: String,
    /// app_data/engine（Node 引擎 updater 替换目标）。
    engine_dir: PathBuf,
    /// app_data/engine.bak（Node 引擎回滚备份）。
    engine_bak_dir: PathBuf,
    /// app_data/engine-rust（Rust 引擎 updater 替换目标——166 号新增）。
    rust_engine_dir: PathBuf,
    /// app_data/engine-rust.bak（Rust 引擎回滚备份）。
    rust_engine_bak_dir: PathBuf,
    /// app_data/updates/staging（下载暂存）。
    staging_dir: PathBuf,
    /// C2 审计修复：apply 串行锁（防双击/并发调用破坏 engine 状态）。
    apply_lock: Arc<tokio::sync::Mutex<()>>,
}

/// engine 通道按**生效后端**选形态（166 号）：rust（默认）取
/// `inkos-engine-*` 资产替换 app_data/engine-rust；node（回退）维持既有
/// `engine-*` 资产替换 app_data/engine。启动前（state 未写入）按默认 rust。
fn active_flavor(app_handle: &tauri::AppHandle) -> inkos_desktop::updater::engine::BundleFlavor {
    use inkos_desktop::updater::engine::BundleFlavor;
    match app_handle
        .try_state::<inkos_desktop::lifecycle::EngineBackendState>()
        .map(|s| s.as_str())
    {
        Some("node") => BundleFlavor::Node,
        _ => BundleFlavor::Rust,
    }
}

/// `check_updates` 返回 DTO（前端 + 日志用）。
#[derive(Serialize)]
struct UpdatesDto {
    engine: inkos_desktop::updater::ReleaseInfo,
    shell: inkos_desktop::updater::ReleaseInfo,
}

/// 绞杀者终切（164 号）：选择业务引擎后端。
///
/// 优先级：env `INKOS_ENGINE_BACKEND`（rust|node，大小写不敏感——测试/临时
/// 切换用）> 合并配置 `engine.backend`（分层配置系统）> 默认 `rust`。
/// 配置读取失败按默认处理（后端选择不得阻断启动）。
fn select_engine_backend(app_handle: &tauri::AppHandle) -> inkos_desktop::config::EngineBackend {
    use inkos_desktop::config::EngineBackend;

    if let Ok(raw) = std::env::var(config::ENGINE_BACKEND_ENV) {
        return match raw.trim().to_lowercase().as_str() {
            "rust" => EngineBackend::Rust,
            "node" => EngineBackend::Node,
            other => {
                eprintln!(
                    "[main] {}={other} 非法（须 rust|node），忽略 env 覆盖",
                    config::ENGINE_BACKEND_ENV
                );
                EngineBackend::default()
            }
        };
    }

    // 合并配置（分层 merge 已在 ConfigManager 内完成）。锁竞争可忽略
    // （启动期一次性读取）；失败降级默认。
    if let Some(state) = app_handle.try_state::<commands::config::AppState>() {
        if let Ok(mut mgr) = state.config.try_lock() {
            return mgr.merged().engine.backend;
        }
    }
    EngineBackend::default()
}

/// M3b：提取的 sidecar 启动任务。auto 复用（last_opened）与 picker 选择（choose_project）
/// 共用此入口。所有失败仅 log + 窗口 title 回显，不 panic（与 M1/M2 一致的降级纪律）。
fn spawn_sidecar_task(app_handle: tauri::AppHandle, project_root: PathBuf) {
    tauri::async_runtime::spawn(async move {
        // 1460：监督 watcher 的 respawn 根预克隆（链内 AppPaths/目录操作
        // 可能 move 走 project_root；死亡重启需原根重跑整链）。
        let respawn_root = project_root.clone();
        let window = match app_handle.get_webview_window("main") {
            Some(w) => w,
            None => {
                eprintln!("[main] spawn_sidecar_task: main 窗口缺失，放弃启动");
                return;
            }
        };
        // 绞杀者终切：后端选择在 engine 解析之前（决定走哪条启动路径）。
        let backend = select_engine_backend(&app_handle);
        let outcome = async {
            // M3d：engine 解析（app_data 更新副本优先 → 否则 dev/prod 源）。
            let launch_engine = resolve_launch_engine(&app_handle);

            // project_root 由参数传入（auto=last_opened / picker=用户选择）。确保 cwd 存在：
            std::fs::create_dir_all(&project_root)
                .with_context(|| format!("创建 project_root 失败: {}", project_root.display()))?;
            let paths = AppPaths::new(project_root, launch_engine)
                .context("解析 AppPaths 失败")?;

            // M2b：secrets_path = project_root/.inkos/secrets.json。先确保 .inkos/ 在：
            let secrets_path = paths
                .project_root()
                .join(config::SECRETS_DIR_NAME)
                .join(config::SECRETS_FILE_NAME);
            std::fs::create_dir_all(
                secrets_path
                    .parent()
                    .context("secrets_path 应有 .inkos/ 父目录")?,
            )
            .with_context(|| format!("创建 .inkos/ 失败: {}", secrets_path.display()))?;

            let store: Arc<dyn SecretStore> = Arc::new(KeyringStore::new("inkosDesktop"));
            let syncing = Arc::new(AtomicBool::new(false));

            // 同步 keychain ↔ secrets.json。降级：失败仅 log，不阻塞（inkos 仍可读 secrets.json）。
            if let Err(e) = secrets::sync_on_startup(&*store, &secrets_path, &syncing) {
                eprintln!("[secrets] keychain 同步失败，降级明文存储: {e:#}");
            }

            let port = supervisor::pick_free_port(config::DEFAULT_STUDIO_PORT)
                .context("pick_free_port 在 [4567, 5567) 区间无空闲端口")?;

            // =====================================================
            // 绞杀者终切（164 号）：Rust 引擎直启，Node sidecar 回退。
            // =====================================================
            // Rust 路径零 Node 依赖：不跑 portable Node bootstrap（无首启下载、
            // 无 PATH 回退），env 契约 = INKOS_PORT/INKOS_PROJECT_ROOT/INKOS_STATIC_DIR。
            // 二进制 miss（未打包/未构建）→ 告警回退 Node 路径，启动不阻断。
            let app_data = dirs::data_dir()
                .map(|d| d.join(config::APP_DATA_DIR_NAME))
                .unwrap_or_else(|| std::env::temp_dir().join(config::APP_DATA_DIR_NAME));
            let resource_dir = app_handle.path().resource_dir().ok();
            let dev_repo_root = Path::new(env!("CARGO_MANIFEST_DIR"))
                .parent()
                .context("CARGO_MANIFEST_DIR 应有父目录（仓根）")?;

            let rust_bin = match backend {
                inkos_desktop::config::EngineBackend::Rust => {
                    inkos_desktop::engine::rustbin::resolve_server_bin(
                        Some(&app_data),
                        resource_dir.as_deref(),
                        dev_repo_root,
                    )
                }
                inkos_desktop::config::EngineBackend::Node => None,
            };

            let (spec, probe_path, effective_backend) = match rust_bin {
                Some(bin) => {
                    let static_dir = inkos_desktop::engine::rustbin::resolve_static_dir(
                        resource_dir.as_deref(),
                        dev_repo_root,
                    );
                    if static_dir.is_none() {
                        eprintln!(
                            "[main] Rust 引擎无静态前端面（纯 API 模式），webview 导航将 404——dev 请先跑 desktop-build-inkos.sh 构建 studio dist"
                        );
                    }
                    eprintln!(
                        "[main] 引擎后端 = rust（inkos-engine-server: {}）",
                        bin.display()
                    );
                    // 489 号：内置技能/题材根注入——桌面默认引擎 cwd=项目根，
                    // assets/* 缺失导致 15 内置技能/15 内置题材静默不可用。
                    let builtin_dirs =
                        inkos_desktop::engine::rustbin::resolve_builtin_asset_dirs(
                            resource_dir.as_deref(),
                            dev_repo_root,
                        );
                    if builtin_dirs.is_none() {
                        eprintln!(
                            "[main] Rust 引擎无内置技能/题材资源（engine-rust/{{skills,genres}} 缺失）——agent 技能与内置题材将不可用，请重跑 desktop-package-rust-engine.sh"
                        );
                    }
                    let spec = inkos_desktop::engine::rustbin::build_launch(
                        &paths,
                        port,
                        &bin,
                        static_dir.as_deref(),
                        builtin_dirs.as_ref(),
                    );
                    (
                        spec,
                        inkos_desktop::engine::rustbin::HEALTH_PROBE_PATH,
                        inkos_desktop::config::EngineBackend::Rust,
                    )
                }
                None => {
                    if matches!(
                        backend,
                        inkos_desktop::config::EngineBackend::Rust
                    ) {
                        eprintln!(
                            "[main] Rust 引擎二进制未找到（app_data/resource/engine-rs target 均 miss），回退 Node sidecar"
                        );
                    } else {
                        eprintln!("[main] 引擎后端 = node（sidecar）");
                    }

                    // =================================================
                    // M3c：运行时 Node 自适应 bootstrap（Node 回退路径）
                    // =================================================
                    // 缓存命中即用（后续启动零网络）；否则 region-aware 下载（CN 优先 npmmirror），
                    // 官方 SHASUMS256 校验，解压到 app_data/runtime/node/{ver}-{os}-{arch}/。
                    // 失败（无网/校验不过/解压失败）→ 回退系统 node（依赖 PATH），log 不阻塞。
                    let cache_dir = paths.runtime_dir().join(config::NODE_DIR_NAME);
                    let resolver = inkos_desktop::engine::node::BootstrappingResolver::new(
                        cache_dir,
                        Box::new(inkos_desktop::engine::node::LocaleMirrorSelector),
                    )
                    .with_progress(Arc::new(|stage: &str| {
                        eprintln!("[node] bootstrap: {stage}");
                    }));
                    let node_bin: String = match resolver.resolve().await {
                        Ok(p) => {
                            eprintln!("[main] node bootstrap 完成: {}", p.display());
                            p.to_string_lossy().into_owned()
                        }
                        Err(e) => {
                            eprintln!("[main] node bootstrap 失败，回退系统 node（依赖 PATH）: {e:#}");
                            "node".to_string()
                        }
                    };
                    let spec = supervisor::build_launch(&paths, port, &node_bin);
                    (
                        spec,
                        "/",
                        inkos_desktop::config::EngineBackend::Node,
                    )
                }
            };

            // 164：记录生效后端（含 miss 回退结果）供诊断回显。
            if let Some(state) =
                app_handle.try_state::<inkos_desktop::lifecycle::EngineBackendState>()
            {
                *state
                    .0
                    .lock()
                    .unwrap_or_else(|e| e.into_inner()) = effective_backend;
            }

            // loopback 加固：spawn 之前 lock。失败仅 log 警告、继续启动。
            let guard = platform_guard();
            match guard.lock(port) {
                Ok(()) => {
                    eprintln!("[main] loopback guard: 已 lock port={port}（外部入站被挡）");
                    if let Some(state) = app_handle.try_state::<LoopbackGuardState>() {
                        state.record_port(port);
                    }
                }
                Err(e) => {
                    eprintln!(
                        "[main] loopback guard: lock port={port} 失败（多半缺权限），降级继续: {e:#}"
                    );
                }
            }
            if let Some(state) = app_handle.try_state::<LoopbackGuardState>() {
                state.set_guard(guard);
            }

            let child = supervisor::spawn(&spec).context("spawn sidecar 失败")?;

            Ok::<(u16, std::process::Child, &'static str, Arc<dyn SecretStore>, Arc<AtomicBool>, PathBuf), anyhow::Error>((
                port,
                child,
                probe_path,
                store,
                syncing,
                secrets_path,
            ))
        }
        .await;

        match outcome {
            Ok((port, child, probe_path, store, syncing, secrets_path)) => {
                if let Some(state) = app_handle.try_state::<SidecarState>() {
                    state.insert(child);
                } else {
                    eprintln!("[main] 警告: SidecarState 未注册，无法清理 child");
                }

                // M2b：spawn sidecar 后启动 secrets writeback watcher。
                // 1460 可重入化：仅首次装载（respawn 复用运行中的 watcher——
                // 它 watch 的是 secrets.json 文件而非引擎进程，换代无需重建；
                // 且预托管后二次 manage 会 panic）。
                {
                    let state = app_handle.state::<SecretsWritebackState>();
                    let mut guard = state
                        .handle
                        .lock()
                        .unwrap_or_else(|poisoned| poisoned.into_inner());
                    if guard.is_none() {
                        let wb_shutdown = Arc::new(AtomicBool::new(false));
                        let wb_handle = secrets::spawn_writeback(
                            store.clone(),
                            Arc::new(secrets_path),
                            syncing.clone(),
                            wb_shutdown.clone(),
                        );
                        *state
                            .shutdown
                            .lock()
                            .unwrap_or_else(|poisoned| poisoned.into_inner()) = wb_shutdown;
                        *guard = Some(wb_handle);
                        eprintln!("[main] secrets writeback watcher 已装载");
                    }
                }

                let healthy =
                    supervisor::health_probe(port, config::HEALTH_PROBE_TIMEOUT, probe_path).await;

                if healthy {
                    let url = format!("http://127.0.0.1:{}/", port);
                    // 记录 live UI 地址：主窗口防御性重建（show_main_window）时直连
                    // sidecar，不停留在 picker 的「启动中」页。
                    if let Some(state) = app_handle.try_state::<LiveSidecarUrl>() {
                        if let Ok(mut u) = state.0.lock() {
                            *u = url.parse().ok();
                        }
                    }
                    if let Err(e) = window.eval(format!("window.location.replace('{}')", url)) {
                        eprintln!("[main] eval navigate 失败: {e}");
                    }
                    wire_observer_and_lifecycle(&app_handle, port);
                    // 1460：健康起点 + 监督 watcher 接力（死亡自愈链）。
                    if let Some(state) = app_handle.try_state::<SidecarHealthySince>() {
                        let mut since = state
                            .0
                            .lock()
                            .unwrap_or_else(|poisoned| poisoned.into_inner());
                        *since = Some(std::time::Instant::now());
                    }
                    spawn_supervision_watcher(app_handle.clone(), port, probe_path, respawn_root);
                } else {
                    let secs = config::HEALTH_PROBE_TIMEOUT.as_secs();
                    let _ = window.eval(format!(
                        "document.title='inkos 启动超时 ({}s)，见日志'",
                        secs
                    ));
                    // 1803 号：此前只有 eprintln（Finder 启动 stderr 丢失）+ 隐藏
                    // 标题栏的 title 回显——用户只看到窗口停在旧页且无任何可见
                    // 信号。失败面必须双落点：日志文件（tracing）+ 系统通知。
                    tracing::error!(
                        "sidecar 在 {secs}s 内未健康，未导航 webview（observer 未接线）"
                    );
                    notify_sidecar_event(
                        &app_handle,
                        &inkos_desktop::locale::pick_owned(
                            format!("inkos 引擎在 {secs}s 内未能就绪，请查看日志或重启应用"),
                            format!("The inkos engine failed to become healthy within {secs}s; check logs or restart the app"),
                        ),
                    );
                }
            }
            Err(e) => {
                let raw = format!("inkos 启动失败: {:#}", e).replace(['\n', '\r'], " ");
                let literal = to_js_string_literal(&raw);
                let _ = window.eval(format!("document.title={}", literal));
                // 1803 号：同上——启动链中途失败（pick_free_port/AppPaths/spawn 等）
                // 此前完全不可见且监督 watcher 尚未接线（永停旧页死端）。
                tracing::error!("sidecar 启动失败: {e:#}");
                eprintln!("[main] sidecar 启动失败: {e:#}");
                notify_sidecar_event(&app_handle, &raw);
            }
        }
    });
}

// =========================================================
// M3b：picker 命令（自定义 app 命令，默认可 invoke，无需 capability）
// =========================================================

/// 返回启动状态：needs_project=true 时前端显示 picker；false 显示"启动中"。
///
/// M6f：最近列表用 M6 索引增强（类型徽章 / 收藏标记）。索引未托管（数据库打开
/// 失败）或某路径不在索引中时，该项退化为纯 projects.json 展示——增强是可选的，
/// 不能成为 picker 渲染的前置条件。
/// R91/1729 号：前端在 `r91://flush-drafts` 事件里把节流中的编辑草稿写完
/// IndexedDB 后 invoke 本命令确认可以退出（800ms 兜底线程保证上限）。
#[tauri::command]
fn cmd_r91_exit_confirm(app: tauri::AppHandle) {
    if let Some(flag) = app.try_state::<inkos_desktop::lifecycle::ExitingFlag>() {
        flag.set();
    }
    app.exit(0);
}

/// R94 批一（1731 号）：渲染进程诊断上报——前端 reportRendererDiagnostic
/// 经本命令转发。双落点：壳日志（tracing 一行，时间线面）+ app_data/
/// diagnostics/renderer.log JSONL（结构化面，双腿同形态）。信封投影+脱敏
/// +截断在写入面（observability::renderer_diagnostics）执行；非法信封记
/// warn 不落盘。失败静默（诊断通道不得产生新错误）。
///
/// `async`（1737 号）：Tauri 同步命令跑在主线程——本命令含磁盘 I/O（建目录/
/// 轮转判定/追加），同步形态等于在 UI 线程上落盘；仓内文件类命令一律 async
/// （cmd_get_diagnostics 同款），在运行时线程池执行。
///
/// 运行时泛型 `<R: Runtime>`（1741 号，shell_nav 的 `open_external`/
/// `build_app_window` 同形）：真实应用 `R = Wry` 零行为变化；测试可用 Tauri 的
/// mock 运行时经 IPC 分发面打真实命令（`renderer_diagnostics_ipc_tests`）。
#[tauri::command]
async fn cmd_r94_report_renderer_diagnostic<R: tauri::Runtime>(
    app: tauri::AppHandle<R>,
    report: String,
) {
    let dir = app
        .path()
        .app_data_dir()
        .map(|p| p.join("diagnostics"))
        .unwrap_or_else(|_| {
            std::env::temp_dir()
                .join(config::APP_DATA_DIR_NAME)
                .join("diagnostics")
        });
    match inkos_desktop::observability::renderer_diagnostics::append_renderer_diagnostic(
        &dir, &report,
    ) {
        Ok(line) => tracing::warn!(target: "renderer_diagnostic", "{line}"),
        Err(error) => {
            tracing::warn!("渲染进程诊断落盘失败: {error}");
        }
    }
}

#[tauri::command]
fn cmd_get_launch_state(
    state: tauri::State<LaunchState>,
    app_handle: tauri::AppHandle,
) -> LaunchStateDto {
    let recents = state
        .recents
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());

    let project_state = app_handle.try_state::<inkos_desktop::project::commands::AppState>();
    let enriched = inkos_desktop::project::enrich_recents(&recents.recent, |path| {
        // 索引未托管 → None（退化）；查询报错也当未命中处理，
        // 展示增强不值得让启动流程失败。
        project_state
            .as_ref()
            .and_then(|s| {
                s.project_manager
                    .get_by_path(std::path::Path::new(path))
                    .ok()
            })
            .flatten()
    });

    LaunchStateDto {
        needs_project: !state.auto_launched.load(Ordering::Relaxed),
        recents: enriched,
    }
}

/// 原生目录选择对话框（Rust 侧 DialogExt，不经 webview ACL）。返回选中目录或 None。
///
/// 必须是 async 命令且禁用 blocking API：同步命令经 IPC 在主线程上执行，
/// `blocking_pick_folder` 的 recv() 会 park 主线程，而对话框完成回调恰恰派发回
/// 主队列——互等死锁（0.1.0 实测：对话框一关即卡死，hang report 主线程栈钉在
/// recv）。这里改为回调桥 oneshot：命令体跑在 async runtime，主线程空出来转
/// 对话框事件循环，取消/选中均正常返回。
#[tauri::command]
async fn cmd_pick_project_dialog(app_handle: tauri::AppHandle) -> Result<Option<String>, String> {
    let (tx, rx) = tokio::sync::oneshot::channel();
    // 1009 号：dialog 标题为用户直显面，随桌面壳 locale 双语输出。
    app_handle
        .dialog()
        .file()
        .set_title(inkos_desktop::locale::pick(
            "选择 inkos 项目目录",
            "Choose an InkOS project directory",
        ))
        .pick_folder(move |picked| {
            // 回调在主线程派发：只 send，不做任何重活。
            let _ = tx.send(picked);
        });
    let picked = rx
        .await
        .map_err(|e| format!("目录选择对话框未返回结果: {e}"))?;
    // FilePath::as_path() 对本地 Path 变体返回 Some（远程 Url 变体返回 None）。
    Ok(picked.and_then(|fp| fp.as_path().map(|p| p.to_string_lossy().into_owned())))
}

/// 1009 号：前端上报桌面壳 UI 语言（picker/settings 启动即调，信号源=
/// navigator.language，与前端字典同一判据）。未上报时 Rust 侧默认 zh。
/// 1010 号：locale 变化时立即重建托盘菜单（macOS/Win；Linux once-set 备案）。
#[tauri::command]
fn cmd_set_locale(tag: String, tray: tauri::State<'_, TrayController>) {
    let next = inkos_desktop::locale::Locale::parse(&tag);
    let changed = next != inkos_desktop::locale::current_locale();
    inkos_desktop::locale::set_locale(next);
    if changed {
        tray.refresh_locale();
    }
}

/// 1824 号：页面上报**所在窗口**的「底板色」（`#rrggbb`）——studio / picker /
/// settings 启动与主题变化时调。落到调用方窗口的 NSWindow 与 WebView 背景
/// （macOS：关 drawsBackground + 设 underPageBackgroundColor），首绘之前与深色
/// 滚动回弹悬出区不再露白板。非法颜色串拒收为命令错误（前端静默，壳侧可观测）。
///
/// 刻意同步（1737 号「文件类命令一律 async」不适用）：这里只向事件循环投递
/// 一条窗口消息，无 I/O、不占主线程。
///
/// 运行时泛型 `<R: Runtime>`（1741 号 cmd_r94 同形）：真实应用 `R = Wry`
/// 零行为变化；测试可经 mock 运行时 IPC 分发面打真实命令
/// （`shell_backdrop_ipc_tests`）。
#[tauri::command]
fn cmd_set_shell_backdrop<R: tauri::Runtime>(
    window: tauri::WebviewWindow<R>,
    color: String,
) -> Result<(), String> {
    let parsed = inkos_desktop::shell_backdrop::parse_hex_color(&color)
        .ok_or_else(|| format!("invalid backdrop color: {color}"))?;
    inkos_desktop::shell_backdrop::apply(&window, parsed).map_err(|e| e.to_string())
}

/// 打开插件管理窗口（独立窗口加载 settings.html）。
///
/// 窗口创建/聚焦逻辑抽在 `plugin::commands::open_manager_window`，托盘菜单
/// 「插件管理…」也复用同一入口，避免两处逻辑漂移。
#[tauri::command]
fn cmd_open_plugin_manager(app_handle: tauri::AppHandle) -> Result<(), String> {
    inkos_desktop::plugin::commands::open_manager_window(&app_handle)
}

/// 用户选定项目：持久化到 projects.json + spawn sidecar。双发防护（CAS）。
#[tauri::command]
fn cmd_choose_project(
    path: String,
    state: tauri::State<LaunchState>,
    app_handle: tauri::AppHandle,
) -> inkos_desktop::error::Result<()> {
    use inkos_desktop::error::AppError;

    // 双发防护：双击/回车只 spawn 一次。
    if state.chosen.swap(true, Ordering::SeqCst) {
        return Ok(());
    }
    let p = PathBuf::from(&path);
    if !p.is_dir() {
        // 重置 chosen 允许重试（此次未真正启动）。
        state.chosen.store(false, Ordering::SeqCst);
        // 1009 号：直显面双语化（details 前缀同步，动态路径片段保留）
        return Err(AppError::project(inkos_desktop::locale::pick(
            "项目目录不存在",
            "Project directory does not exist",
        ))
        .with_details(format!(
            "{}{}",
            inkos_desktop::locale::pick("路径: ", "Path: "),
            path
        ))
        .with_suggestion(inkos_desktop::locale::pick(
            "请选择一个有效的 InkOS 项目目录（包含 inkos.json）",
            "Choose a valid InkOS project directory (containing inkos.json)",
        )));
    }
    let name = p
        .file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_default();
    {
        let mut recents = state
            .recents
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let next = recents.record_open(&path, &name);
        *recents = next.clone();
        if let Err(e) = next.write(&state.projects_path) {
            eprintln!("[main] 持久化 projects.json 失败: {e:#}");
        }
    }
    // M6f：把选中的项目同步进 M6 索引（幂等）。索引是增强性存储——同步失败
    // 只记日志，不阻断启动：projects.json 已写入，picker 与 sidecar 均不受影响。
    if let Some(project_state) =
        app_handle.try_state::<inkos_desktop::project::commands::AppState>()
    {
        match project_state.project_manager.ensure_indexed(&p) {
            Ok(meta) => {
                tracing::debug!(
                    "项目已同步进索引: {} ({})",
                    meta.name,
                    meta.project_type.as_str()
                );
            }
            Err(e) => {
                tracing::warn!("同步项目进索引失败（不影响启动）: {e:#}");
            }
        }
    }

    eprintln!(
        "[main] 用户选择项目 {}（picker → spawn sidecar）",
        p.display()
    );
    spawn_sidecar_task(app_handle, p);
    Ok(())
}

// =========================================================
// M3d：updater 命令（engine 通道 + shell 通道）
// =========================================================

/// 查 engine + shell 两个通道的最新版本。失败（无网/无 release/未签名）保守视为无更新。
#[tauri::command]
async fn cmd_check_updates(
    state: tauri::State<'_, UpdaterState>,
    app_handle: tauri::AppHandle,
) -> inkos_desktop::error::Result<UpdatesDto> {
    use inkos_desktop::updater::{engine::EngineChannel, ReleaseInfo};

    // 166：按生效后端选通道形态与版本源（rust=默认）。
    let flavor = active_flavor(&app_handle);
    let current_version = match flavor {
        inkos_desktop::updater::engine::BundleFlavor::Rust => {
            state.current_rust_engine_version.clone()
        }
        inkos_desktop::updater::engine::BundleFlavor::Node => state.current_engine_version.clone(),
    };
    let engine_ch =
        EngineChannel::new(state.repo.clone(), current_version.clone()).with_flavor(flavor);
    let engine = match engine_ch.check().await {
        Ok(Some(tag)) => ReleaseInfo {
            channel: "engine",
            version: tag.trim_start_matches('v').to_string(),
            needs_update: true,
        },
        _ => ReleaseInfo {
            channel: "engine",
            version: current_version,
            needs_update: false,
        },
    };

    let shell_version = app_handle.package_info().version.to_string();
    let shell = match check_shell_update(&app_handle).await {
        Ok(Some(v)) => ReleaseInfo {
            channel: "shell",
            version: v,
            needs_update: true,
        },
        _ => ReleaseInfo {
            channel: "shell",
            version: shell_version,
            needs_update: false,
        },
    };
    Ok(UpdatesDto { engine, shell })
}

/// shell 通道探测（Tauri updater）。失败（无 release/未配置 pubkey）→ None，不报错。
async fn check_shell_update(app_handle: &tauri::AppHandle) -> Result<Option<String>, String> {
    use tauri_plugin_updater::UpdaterExt;
    let updater = app_handle.updater().map_err(|e| e.to_string())?;
    match updater.check().await {
        Ok(Some(update)) => Ok(Some(update.version)),
        Ok(None) => Ok(None),
        Err(e) => {
            eprintln!("[updater] shell 通道 check 失败（可能无签名 release）: {e}");
            Ok(None)
        }
    }
}

/// engine bundle 解压适配器（770 号续：fn 指针形态喂给 updater 的 Arc<dyn Fn>）。
fn engine_extract_adapter(bundle: &std::path::Path, dest: &std::path::Path) -> anyhow::Result<()> {
    inkos_desktop::engine::node::extract_archive(bundle, dest)
}

/// 应用 engine 更新（下载 → SHA256 → 原子替换 + 回滚）。下次启动生效（app_data/engine）。
#[tauri::command]
async fn cmd_apply_engine_update(
    state: tauri::State<'_, UpdaterState>,
    app_handle: tauri::AppHandle,
) -> inkos_desktop::error::Result<String> {
    use inkos_desktop::error::AppError;
    use inkos_desktop::updater::engine::EngineChannel;

    // C2 审计修复：串行化 apply（防双击/并发调用并发下载/替换破坏 engine 状态）。
    // tokio::sync::Mutex::lock().await 返回 MutexGuard（非 Result，无中毒概念）。
    let _lock = state.apply_lock.lock().await;
    // 166：按生效后端选形态 + 版本源 + 替换目录组。
    let flavor = active_flavor(&app_handle);
    let (current_version, engine_dir, bak_dir) = match flavor {
        inkos_desktop::updater::engine::BundleFlavor::Rust => (
            state.current_rust_engine_version.clone(),
            state.rust_engine_dir.clone(),
            state.rust_engine_bak_dir.clone(),
        ),
        inkos_desktop::updater::engine::BundleFlavor::Node => (
            state.current_engine_version.clone(),
            state.engine_dir.clone(),
            state.engine_bak_dir.clone(),
        ),
    };
    let engine_ch = EngineChannel::new(state.repo.clone(), current_version).with_flavor(flavor);

    // 先 check 确认有更新（友好错误）；apply 内部再 fetch release + 下载 + 校验 + 替换。
    // 1009 号：更新命令全部直显文案随桌面壳 locale 双语输出。
    let latest_tag = engine_ch
        .check()
        .await
        .map_err(|e| {
            AppError::update(inkos_desktop::locale::pick(
                "检查 Engine 更新失败",
                "Failed to check for Engine updates",
            ))
            .with_details(format!("{e:#}"))
            .with_suggestion(inkos_desktop::locale::pick(
                "请检查网络连接，或稍后重试",
                "Check your network connection and try again later",
            ))
        })?
        .ok_or_else(|| {
            AppError::update(inkos_desktop::locale::pick(
                "Engine 已是最新版本",
                "Engine is already up to date",
            ))
        })?;

    let ver = latest_tag.trim_start_matches('v');
    engine_ch
        .apply(
            &engine_dir,
            &bak_dir,
            &state.staging_dir,
            // 770 号续：extract 升格 Arc<dyn Fn + Send + Sync> 供 spawn_blocking 跨线程
            //（fn 指针显式 HRTB，规避闭包生命周期泛型不满足）。
            &(std::sync::Arc::new(
                engine_extract_adapter
                    as fn(&std::path::Path, &std::path::Path) -> anyhow::Result<()>,
            )
                as std::sync::Arc<
                    dyn Fn(&std::path::Path, &std::path::Path) -> anyhow::Result<()> + Send + Sync,
                >),
        )
        .await
        .map_err(|e| {
            AppError::update(inkos_desktop::locale::pick(
                "Engine 更新失败",
                "Engine update failed",
            ))
            .with_details(format!("{e:#}"))
            .with_suggestion(inkos_desktop::locale::pick(
                "请稍后重试，或手动下载最新 Engine",
                "Try again later, or download the latest Engine manually",
            ))
        })?;

    // 直显返回值：settings 页 toast 展示
    Ok(inkos_desktop::locale::pick_owned(
        format!("engine 已更新至 {ver}（重启 app 生效）"),
        format!("Engine updated to {ver} (restart the app to take effect)"),
    ))
}

/// 应用 shell 更新（Tauri updater：下载 + Ed25519 验签 + 安装）。完成后提示重启。
#[tauri::command]
async fn cmd_apply_shell_update(
    app_handle: tauri::AppHandle,
) -> inkos_desktop::error::Result<String> {
    use inkos_desktop::error::AppError;
    use tauri_plugin_updater::UpdaterExt;

    let updater = app_handle.updater().map_err(|e| {
        AppError::update(inkos_desktop::locale::pick(
            "初始化 updater 失败",
            "Failed to initialize the updater",
        ))
        .with_details(e.to_string())
    })?;

    let update = updater
        .check()
        .await
        .map_err(|e| {
            AppError::update(inkos_desktop::locale::pick(
                "检查应用更新失败",
                "Failed to check for app updates",
            ))
            .with_details(e.to_string())
            .with_suggestion(inkos_desktop::locale::pick(
                "请检查网络连接，或稍后重试",
                "Check your network connection and try again later",
            ))
        })?
        .ok_or_else(|| {
            AppError::update(inkos_desktop::locale::pick(
                "应用已是最新版本",
                "App is already up to date",
            ))
        })?;

    let ver = update.version.clone();
    update
        .download_and_install(|_chunk, _total| {}, || {})
        .await
        .map_err(|e| {
            AppError::update(inkos_desktop::locale::pick(
                "应用更新失败",
                "App update failed",
            ))
            .with_details(e.to_string())
            .with_suggestion(inkos_desktop::locale::pick(
                "请稍后重试，或手动下载最新安装包",
                "Try again later, or download the latest installer manually",
            ))
        })?;

    // 直显返回值：settings 页 toast 展示
    Ok(inkos_desktop::locale::pick_owned(
        format!("shell 已更新至 {ver}，请重启 app"),
        format!("App updated to {ver}; please restart the app"),
    ))
}

/// M4a：获取诊断信息（版本/平台/路径/manifest/最近崩溃）。
#[tauri::command]
async fn cmd_get_diagnostics(
    app: tauri::AppHandle,
) -> inkos_desktop::error::Result<inkos_desktop::observability::diagnostics::DiagnosticInfo> {
    inkos_desktop::observability::diagnostics::cmd_get_diagnostics(app).await
}

/// 1460：清场本代 sidecar（respawn 前调用）——收尸 child + 释放 loopback
/// guard（新代 lock 新端口前必须放掉旧规则；kill_tree 对已死进程幂等）。
fn teardown_sidecar_generation(app_handle: &tauri::AppHandle) {
    if let Some(state) = app_handle.try_state::<SidecarState>() {
        cleanup_sidecar(state.take());
    }
    if let Some(guard_state) = app_handle.try_state::<LoopbackGuardState>() {
        let port = guard_state.current_port();
        if let Some(guard) = guard_state.take_guard() {
            if let Err(e) = guard.release(port) {
                eprintln!("[main] respawn teardown: loopback release port={port} 失败: {e:#}");
            }
        }
    }
}

/// 1460：监督 watcher——周期单发探测本代 sidecar；连续失败达阈值判定死亡
/// → [`supervisor::RespawnPolicy`] 决策 → 冷却后清场本代并重跑启动链（新
/// watcher 随新代接力，本代 return）；达上限则通知用户+停监督（崩溃风暴
/// 防护——环境性问题反复拉起只会烧 CPU 刷日志）。
///
/// 探测选 HTTP 而非进程 wait：连「进程在但挂死」面同覆盖，且不与
/// `SidecarState` 的 Child 所有权纠缠（watcher 全程零触碰 Child）。
fn spawn_supervision_watcher(
    app_handle: tauri::AppHandle,
    port: u16,
    probe_path: &'static str,
    project_root: PathBuf,
) {
    tauri::async_runtime::spawn(async move {
        // 1461：判定逻辑收敛到 SupervisorCore（纯状态机，全判定可测）；
        // 此处只留接线（sleep/探测/通知/重跑）。policy 跨代持久在
        // RespawnState；core 的代内 failures 随本 watcher 生灭。
        let mut core = supervisor::SupervisorCore::default();
        loop {
            tokio::time::sleep(supervisor::RESUPERVISE_INTERVAL).await;
            let alive = supervisor::probe_once(port, probe_path).await;
            // 健康存活上报：满 RESPAWN_HEALTHY_RESET 重置重启计数
            //（偶发崩溃 ≠ 持续故障）。
            if alive {
                if let Some(since) = app_handle.try_state::<SidecarHealthySince>() {
                    let elapsed = {
                        let guard = since
                            .0
                            .lock()
                            .unwrap_or_else(|poisoned| poisoned.into_inner());
                        guard.map(|t0| t0.elapsed())
                    };
                    if let Some(uptime) = elapsed {
                        if let Some(policy) = app_handle.try_state::<RespawnState>() {
                            policy
                                .0
                                .lock()
                                .unwrap_or_else(|poisoned| poisoned.into_inner())
                                .note_healthy_uptime(uptime);
                        }
                    }
                }
            }
            let action = app_handle
                .try_state::<RespawnState>()
                .map(|s| {
                    let mut policy = s.0.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
                    core.step(alive, &mut policy)
                })
                .unwrap_or(supervisor::SupervisionAction::Continue);
            match action {
                supervisor::SupervisionAction::Continue => {
                    if !alive {
                        tracing::debug!(port, "监督探测失败（未达阈值，容忍瞬态）");
                    }
                }
                supervisor::SupervisionAction::Respawn { cooldown, attempt } => {
                    // 死亡判定+允许重启：通知（第 n 次）→ 冷却 → 清场 → 重跑整链。
                    // 1803 号：eprintln 之外补 tracing 落盘（Finder 启动 stderr
                    // 不可达，respawn 时间线必须进日志文件才可事后取证）。
                    tracing::warn!(
                        "sidecar 死亡判定：port={port} 连续 {} 次探测失败，冷却后第 {attempt} 次重启",
                        supervisor::RESUPERVISE_FAILURE_THRESHOLD
                    );
                    eprintln!(
                        "[main] sidecar 死亡判定：port={port} 连续 {} 次探测失败",
                        supervisor::RESUPERVISE_FAILURE_THRESHOLD
                    );
                    let msg = inkos_desktop::locale::pick_owned(
                        format!("inkos 引擎意外退出，正在自动重启（第 {attempt} 次）"),
                        format!("The inkos engine exited unexpectedly; restarting automatically (attempt {attempt})"),
                    );
                    eprintln!("[main] {msg}");
                    notify_sidecar_event(&app_handle, &msg);
                    tokio::time::sleep(cooldown).await;
                    teardown_sidecar_generation(&app_handle);
                    spawn_sidecar_task(app_handle.clone(), project_root);
                    // 本代 watcher 使命结束：新代健康后起自己的 watcher 接力。
                    return;
                }
                supervisor::SupervisionAction::Halt => {
                    // 上限：通知 + title 回显，停监督（用户重启 app 是唯一恢复路径）。
                    // 1803 号：同 Respawn 臂——落日志文件。
                    tracing::error!("sidecar 死亡判定且重启达上限（{port}），停止自动重启");
                    eprintln!("[main] sidecar 死亡判定且重启达上限，停止自动重启");
                    let msg = inkos_desktop::locale::pick(
                        "inkos 引擎多次退出，已停止自动重启。请检查日志或重启应用。",
                        "The inkos engine exited repeatedly; auto-restart stopped. Check logs or restart the app.",
                    );
                    eprintln!("[main] {msg}");
                    notify_sidecar_event(&app_handle, msg);
                    set_window_title_suffix(&app_handle, msg);
                    return;
                }
            }
        }
    });
}

/// 1460：sidecar 生命周期事件系统通知（用户可感知面——引擎重启期间 UI
/// 无反馈，通知是唯一可见信号）。
fn notify_sidecar_event(app_handle: &tauri::AppHandle, msg: &str) {
    use tauri_plugin_notification::NotificationExt;
    if let Err(e) = app_handle
        .notification()
        .builder()
        .title("inkosDesktop")
        .body(msg)
        .show()
    {
        eprintln!("[main] sidecar 事件通知失败: {e}");
    }
}

/// 1460：窗口 title 回显（webview 内 SPA 无法感知引擎死亡——title 是壳层
/// 独立可见面）。eval 在 webview 未加载完成/已关闭时静默失败可接受。
fn set_window_title_suffix(app_handle: &tauri::AppHandle, msg: &str) {
    if let Some(window) = app_handle.get_webview_window("main") {
        let literal = to_js_string_literal(msg);
        let _ = window.eval(format!("document.title={literal}"));
    }
}

/// M2a Task 6 接线：health_probe 通过后构建 observer（SSE 路由）。
/// 托盘自 148 起提前到 setup 构建（关窗唤回通道需全程存在），不在此处。
fn wire_observer_and_lifecycle(app_handle: &tauri::AppHandle, port: u16) {
    let is_unfocused_app = app_handle.clone();
    let is_unfocused: IsUnfocusedFn = Arc::new(move || {
        is_unfocused_app
            .get_webview_window("main")
            .map(|w| !w.is_focused().unwrap_or(false))
            .unwrap_or(true)
    });

    let notify_app = app_handle.clone();
    let notify: NotifyFn = Arc::new(move |title, body| {
        if let Err(e) = notify_app
            .notification()
            .builder()
            .title(title)
            .body(body)
            .show()
        {
            eprintln!("[main] notification.show 失败: {e:#}");
        }
    });
    let notifier = NativeNotifier {
        is_unfocused,
        notify,
    };

    let badge_app = app_handle.clone();
    let inc_badge: IncBadgeFn = Arc::new(move || {
        if let Some(tc) = badge_app.try_state::<TrayController>() {
            tc.inc_badge();
        } else {
            eprintln!("[main] TrayBadge.inc_badge: TrayController 未注册（仅 log）");
        }
    });
    let badge = TrayBadge { inc_badge };

    let router = Arc::new(Router::default_table(Arc::new(notifier), Arc::new(badge)));
    let shutdown = Arc::new(AtomicBool::new(false));
    let events_url = format!("http://127.0.0.1:{}/api/v1/events", port);

    // 1460：换代式托管（setup 预托管空壳，此处装本代标志并停旧代）——
    // respawn 重启引擎后旧 watcher 指向死端口，rotate 停旧、新 wire 起新。
    if let Some(state) = app_handle.try_state::<ObserverShutdown>() {
        state.rotate(Arc::clone(&shutdown));
    }

    let watcher_router = Arc::clone(&router);
    let watcher_shutdown = Arc::clone(&shutdown);
    let watcher_url = events_url.clone();
    tauri::async_runtime::spawn(async move {
        eprintln!("[main] observer watcher 启动: {}", watcher_url);
        let client = SseClient::new(watcher_url.clone());
        while !watcher_shutdown.load(Ordering::Relaxed) {
            let result = client
                .run(Arc::clone(&watcher_router), Arc::clone(&watcher_shutdown))
                .await;
            if watcher_shutdown.load(Ordering::Relaxed) {
                break;
            }
            match result {
                Ok(()) => eprintln!("[main] observer watcher: run 退出（Ok），500ms 后重启"),
                Err(e) => eprintln!("[main] observer watcher: run 异常: {e:#}，500ms 后重启"),
            }
            for _ in 0..5 {
                if watcher_shutdown.load(Ordering::Relaxed) {
                    return;
                }
                tokio::time::sleep(std::time::Duration::from_millis(100)).await;
            }
        }
        eprintln!("[main] observer watcher 退出（shutdown=true）");
    });
}

/// observer 任务的 shutdown 标志（M2a；1460 可轮换化——respawn 重启引擎后
/// 旧 SSE watcher 指向死端口空转，需换代：`rotate` 装新标志并停旧代）。
#[derive(Default)]
struct ObserverShutdown(Mutex<Arc<AtomicBool>>);

impl ObserverShutdown {
    /// 当前代 shutdown 标志（signal/Exit 清理消费）。
    fn current(&self) -> Arc<AtomicBool> {
        self.0
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .clone()
    }
    /// 换代：装新代标志，旧代置停（旧 watcher 500ms 重试循环内退出）。
    fn rotate(&self, next: Arc<AtomicBool>) {
        let prev = {
            let mut guard = self
                .0
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            std::mem::replace(&mut *guard, next)
        };
        prev.store(true, Ordering::SeqCst);
    }
}

/// 编译期断言：managed state 必须 Send + Sync。
const _: fn() = || {
    fn assert_send_sync<T: Send + Sync>() {}
    assert_send_sync::<SidecarState>();
    assert_send_sync::<LoopbackGuardState>();
    assert_send_sync::<ExitingFlag>();
    assert_send_sync::<ObserverShutdown>();
    assert_send_sync::<TrayController>();
    assert_send_sync::<LiveSidecarUrl>();
    assert_send_sync::<inkos_desktop::lifecycle::EngineBackendState>();
    assert_send_sync::<SecretsWritebackState>();
    assert_send_sync::<LaunchState>();
    assert_send_sync::<UpdaterState>();
    assert_send_sync::<InstanceLockState>();
};

/// 1741 号：渲染进程诊断命令的 **IPC 层**活体验证——经 Tauri 自己的 IPC 分发面
/// （`tauri::test::get_ipc_response` + mock 运行时）打真实的
/// `cmd_r94_report_renderer_diagnostic`，而不是直接调函数：证明命令经
/// `generate_handler!` 可达、1737 号改成的**异步命令形态**能经 IPC 调用并被正确
/// 等待完成、落盘落在壳的应用数据目录且写盘前脱敏。应用目录经
/// `AppDirectoriesOverride::Root` 指到临时目录——不写用户真实的 Library。
#[cfg(test)]
mod renderer_diagnostics_ipc_tests {
    use super::cmd_r94_report_renderer_diagnostic;
    use tauri::Manager;

    #[test]
    fn renderer_diagnostic_command_round_trips_through_ipc() {
        let root = tempfile::tempdir().expect("temp root");
        let mut context = tauri::test::mock_context(tauri::test::noop_assets());
        context.config_mut().app.app_directories_override = Some(
            tauri::utils::config::AppDirectoriesOverride::Root(root.path().to_path_buf()),
        );
        let app = tauri::test::mock_builder()
            .invoke_handler(tauri::generate_handler![cmd_r94_report_renderer_diagnostic])
            .build(context)
            .expect("build mock app");
        let webview = tauri::WebviewWindowBuilder::new(
            &app,
            "main",
            tauri::WebviewUrl::App("index.html".into()),
        )
        .build()
        .expect("build mock webview");

        // 与前端 defaultDiagnosticsTransport 同形：{ report: JSON.stringify(信封) }。
        // 测试键：仅作脱敏哨兵（源码不落可用凭据字面量）。
        let envelope = serde_json::json!({
            "ts": 1_700_000_000_000u64,
            "kind": "react-boundary",
            "message": "render blew up at https://x.example/?key=test-key-ipc-7",
            "componentStack": "in ChapterReader",
            "route": "#/book/b1",
            "sessionId": "ipc-session",
            "appVersion": "2.0.0",
            "userAgent": "unit",
        });
        let body =
            tauri::ipc::InvokeBody::Json(serde_json::json!({ "report": envelope.to_string() }));
        let response = tauri::test::get_ipc_response(
            &webview,
            tauri::webview::InvokeRequest {
                cmd: "cmd_r94_report_renderer_diagnostic".into(),
                callback: tauri::ipc::CallbackFn(0),
                error: tauri::ipc::CallbackFn(1),
                url: "tauri://localhost".parse().unwrap(),
                body,
                headers: Default::default(),
                invoke_key: tauri::test::INVOKE_KEY.to_string(),
            },
        )
        .expect("IPC 调用失败（命令未注册或异步命令被拒）");
        // 异步命令返回 ()：IPC 响应体为 JSON null（前端两路 then 的 void 语义）。
        let decoded = response
            .deserialize::<serde_json::Value>()
            .expect("deserialize IPC response");
        assert_eq!(decoded, serde_json::Value::Null);

        // 落盘在壳的应用数据目录 diagnostics/renderer.log，写盘行已脱敏。
        let data_dir = app.path().app_data_dir().expect("app_data_dir");
        let log_path = data_dir.join("diagnostics").join("renderer.log");
        let line = std::fs::read_to_string(&log_path)
            .unwrap_or_else(|_| panic!("诊断行须落在壳应用数据目录：{}", log_path.display()));
        let parsed: serde_json::Value =
            serde_json::from_str(line.trim_end()).expect("JSONL 单行是单个 JSON 值");
        assert_eq!(parsed["kind"], "react-boundary");
        assert_eq!(parsed["sessionId"], "ipc-session");
        assert!(
            line.contains("[REDACTED]") && !line.contains("test-key-ipc-7"),
            "写盘前脱敏：{line}"
        );
        // 零落盘污染：应用目录落在临时根下，不触碰用户真实 Library。
        assert!(
            log_path.starts_with(root.path()),
            "{} 不在临时根下",
            log_path.display()
        );
    }

    /// 形态守卫：命令必须是 **async**（Tauri 同步命令跑主线程——1737 号修复面，
    /// mock 运行时里观测不到主线程约束，故按源码钉）且经 `generate_handler!`
    /// 注册。IPC 测试证明「可达」，本测钉「不在主线程落盘」。
    ///
    /// 自匹配防线（M18 变异首跑存活教训）：搜索面截到本测试模块之前、搜索串
    /// 拆开拼接——否则守卫源码里的字面量把自己命中，去掉 async 也恒绿。
    #[test]
    fn renderer_diagnostic_command_is_async_and_registered() {
        let source = include_str!("main.rs");
        let production = source
            .split("mod renderer_diagnostics_ipc_tests")
            .next()
            .unwrap_or("");
        assert!(
            !production.is_empty() && production.len() < source.len(),
            "搜索面须截到测试模块之前"
        );
        let async_needle = [
            "async",
            "fn cmd_r94_report_renderer_diagnostic<R: tauri::Runtime>(",
        ]
        .join(" ");
        assert!(
            production.contains(&async_needle),
            "命令须为 async（同步命令在 UI 线程做磁盘 I/O）"
        );
        let handler_block = production
            .split(".invoke_handler(tauri::generate_handler![")
            .nth(1)
            .expect("main.rs 须有 generate_handler! 注册面");
        let registered = handler_block.split(']').next().unwrap_or("");
        assert!(
            registered
                .split_whitespace()
                .any(|token| token.trim_end_matches(',') == "cmd_r94_report_renderer_diagnostic"),
            "命令须在 generate_handler! 注册"
        );
    }
}

/// 1824 号：底板同步命令的 IPC 层活体验证——经 Tauri 自己的 IPC 分发面
/// （`tauri::test::get_ipc_response` + mock 运行时）打真实的
/// `cmd_set_shell_backdrop`：合法 `#rrggbb` 经 `generate_handler!` 可达并成功，
/// 非法颜色串拒收为命令错误（不是静默吞掉后恒成功）。mock 运行时的
/// `set_background_color` 恒 Ok——真壳上的观感由实机走查取证。
#[cfg(test)]
mod shell_backdrop_ipc_tests {
    use super::cmd_set_shell_backdrop;

    fn invoke_backdrop(color: &str) -> Result<serde_json::Value, serde_json::Value> {
        let app = tauri::test::mock_builder()
            .invoke_handler(tauri::generate_handler![cmd_set_shell_backdrop])
            .build(tauri::test::mock_context(tauri::test::noop_assets()))
            .expect("build mock app");
        let webview = tauri::WebviewWindowBuilder::new(
            &app,
            "main",
            tauri::WebviewUrl::App("index.html".into()),
        )
        .build()
        .expect("build mock webview");
        // 与页面侧上报同形：{ color: "#rrggbb" }。
        let body = tauri::ipc::InvokeBody::Json(serde_json::json!({ "color": color }));
        let response = tauri::test::get_ipc_response(
            &webview,
            tauri::webview::InvokeRequest {
                cmd: "cmd_set_shell_backdrop".into(),
                callback: tauri::ipc::CallbackFn(0),
                error: tauri::ipc::CallbackFn(1),
                url: "tauri://localhost".parse().unwrap(),
                body,
                headers: Default::default(),
                invoke_key: tauri::test::INVOKE_KEY.to_string(),
            },
        );
        match response {
            Ok(body) => body
                .deserialize::<serde_json::Value>()
                .map_err(|e| serde_json::Value::String(e.to_string())),
            Err(err) => Err(err),
        }
    }

    /// 同步命令成功返回 ()：IPC 响应体为 JSON null（与 cmd_r94 的 void 语义同）。
    #[test]
    fn backdrop_command_round_trips_through_ipc() {
        assert_eq!(
            invoke_backdrop("#0b0e18").expect("合法颜色须经 IPC 成功"),
            serde_json::Value::Null
        );
        assert_eq!(
            invoke_backdrop("#FAFAFA").expect("大写十六进制同收"),
            serde_json::Value::Null
        );
    }

    /// 拒收面逐向量独立断言：任何一条被放行都红。
    #[test]
    fn backdrop_command_rejects_malformed_color() {
        for junk in ["#fff", "#0b0e18ff", "0b0e18", "rgb(1,2,3)", "", "#gggggg"] {
            let err = invoke_backdrop(junk).expect_err("非法颜色须拒收为命令错误");
            assert!(
                serde_json::to_string(&err)
                    .unwrap_or_default()
                    .contains("invalid backdrop color"),
                "{junk} → {err}"
            );
        }
    }

    /// 形态守卫：命令须在 `generate_handler!` 注册（漏注册 = 前端 invoke 恒拒）。
    /// 自匹配防线：搜索面截到本测试模块之前——否则守卫源码里的字面量把自己命中。
    #[test]
    fn backdrop_command_is_registered() {
        let source = include_str!("main.rs");
        let production = source
            .split("mod shell_backdrop_ipc_tests")
            .next()
            .unwrap_or("");
        assert!(
            !production.is_empty() && production.len() < source.len(),
            "搜索面须截到测试模块之前"
        );
        let handler_block = production
            .split(".invoke_handler(tauri::generate_handler![")
            .nth(1)
            .expect("main.rs 须有 generate_handler! 注册面");
        let registered = handler_block.split(']').next().unwrap_or("");
        assert!(
            registered
                .split_whitespace()
                .any(|token| token.trim_end_matches(',') == "cmd_set_shell_backdrop"),
            "命令须在 generate_handler! 注册"
        );
    }
}

#[cfg(test)]
mod tests {
    use super::to_js_string_literal;

    #[test]
    fn to_js_string_literal_escapes_quotes_backslash_and_control() {
        assert_eq!(to_js_string_literal("hello"), r#""hello""#);
        assert_eq!(
            to_js_string_literal("inkos 启动失败: can't open"),
            r#""inkos 启动失败: can't open""#
        );
        assert_eq!(to_js_string_literal(r#"a"b"#), r#""a\"b""#);
        assert_eq!(to_js_string_literal(r"a\b"), r#""a\\b""#);
        assert_eq!(to_js_string_literal("a\nb"), "\"a\\nb\"");
        assert_eq!(to_js_string_literal(""), "\"\"");
        assert_eq!(to_js_string_literal("中文测试"), "\"中文测试\"");
        let raw = "inkos 启动失败: path 'C:\\foo\\bar' 不存在";
        let literal = to_js_string_literal(raw);
        assert!(literal.starts_with('"') && literal.ends_with('"'));
        assert_eq!(
            literal.chars().filter(|&c| c == '\\').count(),
            4,
            "反斜杠应每个转义为两个: {}",
            literal
        );
        assert!(to_js_string_literal(r#"a"b"#).contains(r#"\""#));
    }
}
