//! Tauri 命令层 - 插件管理 API

use crate::plugin::{PluginManager, PluginMetadata};
use std::sync::Arc;
use tauri::{Manager, State, WebviewUrl};
use tokio::sync::Mutex;

/// 应用状态（插件管理器）
pub struct PluginState {
    pub manager: Arc<Mutex<PluginManager>>,
}

/// 打开插件管理窗口（加载 settings.html）。
///
/// 公共入口：Tauri 命令（`cmd_open_plugin_manager`）与托盘菜单（"插件管理…"）
/// 共用此函数，避免两处窗口创建逻辑漂移。已存在则聚焦，否则新建。
pub fn open_manager_window(app: &tauri::AppHandle) -> Result<(), String> {
    const LABEL: &str = "plugin-manager";
    if let Some(win) = app.get_webview_window(LABEL) {
        win.show()
            .map_err(|e| format!("显示插件管理窗口失败: {e}"))?;
        win.set_focus()
            .map_err(|e| format!("聚焦插件管理窗口失败: {e}"))?;
        return Ok(());
    }

    // R69：统一 builder（AppOnly 策略=只放行应用协议；导航/新窗口/下载
    // 处理器与关拖放由 shell_nav 挂载）。
    crate::shell_nav::build_app_window(
        app,
        crate::shell_nav::WindowSpec {
            label: LABEL,
            url: WebviewUrl::App("settings.html".into()),
            // 1009 号：窗口标题为用户直显面，随桌面壳 locale 双语输出。
            title: crate::locale::pick("inkosDesktop · 插件管理", "inkosDesktop · Plugin Manager")
                .into(),
            width: 720.0,
            height: 560.0,
            min_size: Some((480.0, 360.0)),
            policy: crate::shell_nav::WindowPolicy::AppOnly,
            // 1803 号：独立工具窗走常规标题栏（非主窗的 Overlay 形态）。
            title_bar_style: tauri::TitleBarStyle::Visible,
            hidden_title: false,
        },
    )
    .map_err(|e| format!("创建插件管理窗口失败: {e}"))?;
    Ok(())
}

/// 列出所有已安装的插件
#[tauri::command]
pub async fn list_plugins(state: State<'_, PluginState>) -> Result<Vec<PluginMetadata>, String> {
    let manager = state.manager.lock().await;
    let plugins = manager.list_plugins();
    Ok(plugins)
}

/// 安装插件
#[tauri::command]
pub async fn install_plugin(
    path: String,
    state: State<'_, PluginState>,
) -> Result<PluginMetadata, String> {
    // 770 号：安装体（整目录复制+清理）是同步重 FS——spawn_blocking 承载，
    // 不再占 runtime 线程持锁执行（blocking_lock 在阻塞线程上取锁）。
    let manager = state.manager.clone();
    tokio::task::spawn_blocking(move || {
        let mut manager = manager.blocking_lock();
        manager.install_plugin(&path)
    })
    .await
    .map_err(|e| format!("安装插件失败: {e}"))?
    .map_err(|e| format!("安装插件失败: {e}"))
}

/// 卸载插件
#[tauri::command]
pub async fn uninstall_plugin(id: String, state: State<'_, PluginState>) -> Result<(), String> {
    // 770 号：卸载体含 remove_dir_all——同 install_plugin 移入阻塞线程。
    let manager = state.manager.clone();
    tokio::task::spawn_blocking(move || {
        let mut manager = manager.blocking_lock();
        manager.uninstall_plugin(&id)
    })
    .await
    .map_err(|e| format!("卸载插件失败: {e}"))?
    .map_err(|e| format!("卸载插件失败: {e}"))
}

/// 启用插件
#[tauri::command]
pub async fn enable_plugin(id: String, state: State<'_, PluginState>) -> Result<(), String> {
    let mut manager = state.manager.lock().await;
    manager
        .enable_plugin(&id)
        .map_err(|e| format!("启用插件失败: {}", e))
}

/// 禁用插件
#[tauri::command]
pub async fn disable_plugin(id: String, state: State<'_, PluginState>) -> Result<(), String> {
    let mut manager = state.manager.lock().await;
    manager
        .disable_plugin(&id)
        .map_err(|e| format!("禁用插件失败: {}", e))
}

/// 获取插件详情
#[tauri::command]
pub async fn get_plugin(
    id: String,
    state: State<'_, PluginState>,
) -> Result<Option<PluginMetadata>, String> {
    let manager = state.manager.lock().await;
    Ok(manager.get_plugin(&id))
}

/// 执行插件命令
#[tauri::command]
pub async fn execute_plugin(
    id: String,
    command: String,
    args: serde_json::Value,
    state: State<'_, PluginState>,
) -> Result<serde_json::Value, String> {
    let mut manager = state.manager.lock().await;
    manager
        .execute_plugin(&id, &command, args)
        .await
        .map_err(|e| format!("执行插件命令失败: {}", e))
}

/// 插件执行遥测：返回 execute_plugin 的聚合指标（次数/总耗时/失败/平均）。
#[tauri::command]
pub async fn get_plugin_metrics(
    state: State<'_, PluginState>,
) -> Result<crate::plugin::PluginMetrics, String> {
    let manager = state.manager.lock().await;
    Ok(manager.metrics())
}

/// 向所有已启用 WASM 插件派发事件（`plugin.on-event`）。
///
/// 调用方在项目打开、文件保存、配置变更等时机触发；单个插件失败 warn + 继续。
#[tauri::command]
pub async fn cmd_broadcast_event(
    event: String,
    payload: String,
    state: State<'_, PluginState>,
) -> Result<(), String> {
    let mut manager = state.manager.lock().await;
    manager.broadcast_event(&event, &payload);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    // 说明：Tauri 命令层的测试依赖 `tauri::State`，该类型没有公开构造函数，
    // 无法在单元测试中直接创建。命令层的行为通过其唯一依赖 `PluginManager`
    // 的单元测试覆盖（见 manager.rs），并通过集成测试（tests/plugin_*.rs）
    // 验证端到端行为。此处仅验证 PluginState 可正常构造，并且满足 Tauri
    // 对托管状态的 Send + Sync 约束。

    fn assert_send_sync<T: Send + Sync + 'static>() {}

    #[test]
    fn test_plugin_state_is_send_sync() {
        // Tauri 的 `State<'_, T>` 要求 T: Send + Sync + 'static。
        // 这个断言保证 PluginState 始终满足该约束（编译期检查）。
        assert_send_sync::<PluginState>();
    }

    #[tokio::test]
    async fn test_plugin_state_construction() {
        let temp_dir = tempfile::TempDir::new().unwrap();
        let manager = PluginManager::new(temp_dir.path()).unwrap();

        let state = PluginState {
            manager: Arc::new(Mutex::new(manager)),
        };

        // 通过状态访问 manager，确认锁与数据可用
        let manager = state.manager.lock().await;
        let plugins = manager.list_plugins();
        assert!(plugins.is_empty());
    }
}
