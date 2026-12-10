pub mod config;
pub mod engine;
pub mod error;
pub mod isolation;
pub mod lifecycle;
pub mod locale;
pub mod observability;
pub mod observer;
pub mod paths;
pub mod plugin;
pub mod project;
pub mod projects;
pub mod secrets;
// R69：壳侧导航/新窗口/下载三类处理器+窗口代码创建收敛（真壳验收随 R59a）。
pub mod shell_nav;
// 1824 号：窗口「底板色」——建窗初始背景 + 页面上报生效底色的落点。
pub mod shell_backdrop;
pub mod supervisor;
pub mod updater;
pub mod util;
pub mod workspace;

/// 幂等安装进程级 rustls `ring` CryptoProvider（R77 件四/1771 号）。
///
/// reqwest 0.13 启用 `rustls-no-provider` 后，`ClientBuilder::build()` 依赖进程默认
/// `CryptoProvider`（未安装时直接 panic）。与 `tauri-plugin-updater 2.14.1` 及
/// `engine-rs` 保持同一纯 Rust `ring` TLS 后端；稳态仅一次原子读，零分配。
pub fn ensure_rustls_ring_provider() {
    if rustls::crypto::CryptoProvider::get_default().is_none() {
        let _ = rustls::crypto::ring::default_provider().install_default();
    }
}
