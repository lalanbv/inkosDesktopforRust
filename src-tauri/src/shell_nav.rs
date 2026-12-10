//! R69（1709 号）：壳侧导航/新窗口/下载三类处理器 + 窗口代码创建收敛。
//!
//! 背景（1705 基线，按锁定版本 tauri 2.12.7 / wry 0.57.3 源码取证）：三类处理器
//! 在 `tauri.conf.json` 的 `WindowConfig` 里没有入口（主窗口此前由声明式配置
//! 创建），未注册时新窗口请求返回 None 静默丢弃、下载全放行且 macOS 拿不到落点、
//! 导航默认放行——`window.open`/`_blank` 外链与下载在真壳内全部失联。本模块：
//!
//! ①导航三态分类纯函数 [`classify_navigation`]（回环任意端口与应用协议放行、
//!   外部 http(s) 转系统浏览器并拒绝导航、其余 scheme 拒绝）；
//! ②窗口统一走 [`build_app_window`]（三类处理器+关拖放处理器），三个创建点
//!   （setup 主窗 / lifecycle 重建 / 插件管理窗）收敛；
//! ③外部 URL 经 `tauri-plugin-opener` 打开——只在壳侧 Rust 调用（capabilities
//!   不给 opener 权限，前端无法触达）；
//! ④下载：落地临时目录（保留 webview 会话上下文），Finished 后**后台线程**
//!   弹保存对话框（blocking API 禁止主线程——tauri-plugin-dialog 2.8.3 原文；
//!   wry 下载回调全平台主线程，故两段式）+搬移+notification 提示；
//! ⑤`disable_drag_drop_handler`（v13 增补）：Windows 上前端 HTML5 拖放
//!   （BookDetail 章列表重排）必须关壳拖放处理器；本仓零 tauri 拖放事件消费方，
//!   全平台一致关闭。
//!
//! 真壳表现验收随 R59a 清单（本模块单元面用 golden 向量钉死）。

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::Mutex;

use tauri::webview::{DownloadEvent, NewWindowResponse};
use tauri::{AppHandle, Manager, Runtime, WebviewUrl, WebviewWindow, WebviewWindowBuilder};
use tauri_plugin_dialog::DialogExt;
use tauri_plugin_notification::NotificationExt;
use tauri_plugin_opener::OpenerExt;
use url::Url;

// =====================================================================
// ① 导航三态分类（纯函数）
// =====================================================================

/// 导航决策三态。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum NavDecision {
    /// 放行（回环主机任意端口 / tauri 等应用协议）。
    Allow,
    /// 拒绝导航并转系统浏览器（外部 http(s)）。
    OpenExternal,
    /// 拒绝（file/blob/data/自定义 scheme 等非白名单面）。
    Deny,
}

/// 窗口导航策略：主窗（回环+应用协议放行）vs 应用协议-only（插件管理窗）。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum WindowPolicy {
    Main,
    AppOnly,
}

/// 是否回环主机（localhost / *.localhost / 127.0.0.0/8 / ::1）——任意端口。
fn is_loopback_host(host: &url::Host<&str>) -> bool {
    match host {
        url::Host::Domain(d) => *d == "localhost" || d.ends_with(".localhost"),
        url::Host::Ipv4(ip) => ip.is_loopback(),
        url::Host::Ipv6(ip) => ip.is_loopback(),
    }
}

/// 导航分类（纯函数，golden 向量钉死——见下方测试）。
///
/// 规则（v12 施工图 ①）：回环主机任意端口与 `tauri://` 等应用协议放行；
/// 外部 http(s) 转系统浏览器并拒绝导航；其余 scheme 拒绝。
/// 补充面：Windows/Linux 的应用协议形态是 `http(s)://tauri.localhost`
/// （tauri 2.12.7 默认 app protocol），同属放行；`about:blank` 是空 webview
/// 初始导航，拒它会破坏初始化面。
pub fn classify_navigation(url: &Url, policy: WindowPolicy) -> NavDecision {
    match url.scheme() {
        // 应用协议（macOS=tauri://localhost，asset/ipc 面随行）。
        "tauri" | "asset" | "ipc" => NavDecision::Allow,
        "http" | "https" => {
            // Windows/Linux 应用协议载体主机——应用协议面（AppOnly 窗也放行，
            // settings.html 即经此加载）。不能并进下方回环分支：那里 AppOnly
            // 恒 Deny（必红变异 M2 实证——摘显式分支时 AppOnly 的
            // tauri.localhost 行红，与 `.localhost` 后缀覆盖面是两回事）。
            if url.host_str() == Some("tauri.localhost") {
                return NavDecision::Allow;
            }
            match url.host() {
                Some(host) if is_loopback_host(&host) => {
                    if policy == WindowPolicy::Main {
                        NavDecision::Allow
                    } else {
                        // AppOnly（插件管理窗）：只放行应用协议；回环 http(s)
                        // 在该窗无合法去向（shell 命令面不经 sidecar）。
                        NavDecision::Deny
                    }
                }
                _ => NavDecision::OpenExternal,
            }
        }
        "about" if url.path() == "blank" => NavDecision::Allow,
        _ => NavDecision::Deny,
    }
}

/// 新窗口请求（window.open / target=_blank）：施工图 ②——首版一律拒绝创建
/// 窗口；仅外部 http(s) 顺带转系统浏览器（ServiceQuickLinks 的 `_blank` 落点）。
/// 返回 true 表示该转外部浏览器（调用方负责 opener）。
pub fn new_window_should_open_external(url: &Url) -> bool {
    classify_navigation(url, WindowPolicy::Main) == NavDecision::OpenExternal
}

/// 转系统浏览器（opener Rust 侧专用；capabilities 不授 opener → 前端不可达）。
fn open_external<R: Runtime>(app: &AppHandle<R>, url: &Url) {
    if let Err(e) = app.opener().open_url(url.to_string(), None::<&str>) {
        eprintln!("[shell-nav] 外链打开失败（忽略）: {url} — {e:#}");
    }
}

// =====================================================================
// ④ 下载：临时目录落地 + 后台线程对话框 + 搬移 + 通知
// =====================================================================

/// 下载目标缓存（Requested→Finished 对账；key=URL 字符串）。
#[derive(Default)]
pub struct DownloadTargets(Mutex<HashMap<String, PathBuf>>);

/// wry 建议文件名的兜底链：destination 文件名 → URL 尾段 → 常量。
fn suggested_file_name(destination: &Path, url: &Url) -> String {
    let from_path = destination
        .file_name()
        .map(|s| s.to_string_lossy().to_string());
    let from_url = url
        .path()
        .rsplit('/')
        .find(|s| !s.is_empty())
        .map(urldecode_segment);
    let raw = from_path
        .filter(|s| !s.is_empty())
        .or(from_url)
        .unwrap_or_else(|| "download".to_string());
    // 防穿越/防怪名：只保留最终段内的合法字符（file_name 已剥目录；再剥
    // 路径分隔符与控制形态），长度截到 120 码元（文件系统可接受面）。
    let cleaned: String = raw
        .chars()
        .filter(|c| !matches!(c, '/' | '\\' | ':' | '\0'))
        .take(120)
        .collect();
    if cleaned.is_empty() {
        "download".to_string()
    } else {
        cleaned
    }
}

/// URL 尾段轻解码（%20 等；非法序列原样保留——文件名面容错）。
fn urldecode_segment(segment: &str) -> String {
    let bytes = segment.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            let hi = (bytes[i + 1] as char).to_digit(16);
            let lo = (bytes[i + 2] as char).to_digit(16);
            if let (Some(hi), Some(lo)) = (hi, lo) {
                out.push((hi * 16 + lo) as u8);
                i += 3;
                continue;
            }
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

/// 下载处理器（两段式：主线程 Requested 落临时目录并缓存；Finished 后
/// **后台线程**弹 blocking 保存对话框——blocking API 禁止主线程，wry 回调
/// 恒主线程；搬移后 notification 提示。macOS Finished 的 path 恒空（wry
/// API 限制），落点以我们写入的缓存为准）。
fn download_handler<R: Runtime>(webview: &tauri::Webview<R>, event: DownloadEvent<'_>) -> bool {
    let app = webview.app_handle().clone();
    match event {
        DownloadEvent::Requested { url, destination } => {
            let file_name = suggested_file_name(destination, &url);
            let dir = match app.path().app_local_data_dir() {
                Ok(dir) => dir.join("downloads"),
                Err(e) => {
                    eprintln!("[shell-nav] 下载目录解析失败，放行默认落点: {e:#}");
                    return true;
                }
            };
            if let Err(e) = std::fs::create_dir_all(&dir) {
                eprintln!("[shell-nav] 下载目录创建失败，放行默认落点: {e:#}");
                return true;
            }
            let dest = dir.join(&file_name);
            if let Ok(mut cache) = app.state::<DownloadTargets>().0.lock() {
                cache.insert(url.to_string(), dest.clone());
            }
            *destination = dest;
            true
        }
        DownloadEvent::Finished { url, success, .. } => {
            let cached = app
                .state::<DownloadTargets>()
                .0
                .lock()
                .ok()
                .and_then(|mut c| c.remove(&url.to_string()));
            let Some(dest) = cached else {
                return true; // 无缓存（目录解析失败放行的默认落点面）。
            };
            if !success {
                let _ = std::fs::remove_file(&dest);
                let _ = app
                    .notification()
                    .builder()
                    .title("下载失败")
                    .body(format!("{url} 下载失败，已清理临时文件"))
                    .show();
                return true;
            }
            // 后台线程：blocking 对话框合法上下文（主线程禁止）。
            let app_for_dialog = app.clone();
            let file_name = dest
                .file_name()
                .map(|s| s.to_string_lossy().to_string())
                .unwrap_or_else(|| "download".to_string());
            std::thread::spawn(move || {
                let chosen = app_for_dialog
                    .dialog()
                    .file()
                    .set_file_name(&file_name)
                    .blocking_save_file();
                match chosen {
                    Some(target) => {
                        let target: PathBuf = target.into_path().unwrap_or_else(|_| dest.clone());
                        let moved = std::fs::rename(&dest, &target).or_else(|_| {
                            // 跨卷 rename（EXDEV）→ copy+remove 兜底。
                            std::fs::copy(&dest, &target).and_then(|_| std::fs::remove_file(&dest))
                        });
                        match moved {
                            Ok(()) => {
                                let _ = app_for_dialog
                                    .notification()
                                    .builder()
                                    .title("下载完成")
                                    .body(format!("{}", target.display()))
                                    .show();
                            }
                            Err(e) => {
                                eprintln!("[shell-nav] 下载搬移失败: {e:#}");
                                let _ = app_for_dialog
                                    .notification()
                                    .builder()
                                    .title("下载完成（落点保留临时目录）")
                                    .body(format!("{}", dest.display()))
                                    .show();
                            }
                        }
                    }
                    None => {
                        // 用户取消：清临时文件。
                        let _ = std::fs::remove_file(&dest);
                    }
                }
            });
            true
        }
        _ => true, // non_exhaustive 前瞻位。
    }
}

// =====================================================================
// ② 窗口代码创建收敛（三创建点共用）
// =====================================================================

/// 共享窗口规格。
pub struct WindowSpec {
    pub label: &'static str,
    pub url: WebviewUrl,
    pub title: String,
    pub width: f64,
    pub height: f64,
    pub min_size: Option<(f64, f64)>,
    pub policy: WindowPolicy,
    /// macOS 标题栏形态（1803 号）：主窗 `Overlay`（对齐原 tauri.macos.conf.json
    /// 声明式窗口的视觉），插件管理窗 `Visible`。声明式窗口已移除（见下），
    /// 该视觉面改由代码创建路径携带。
    pub title_bar_style: tauri::TitleBarStyle,
    /// macOS 隐藏标题文字（1803 号）：主窗 true（原声明式 hiddenTitle）。
    pub hidden_title: bool,
}

/// 统一窗口构建：导航分类/新窗口拒绝/下载两段式/关拖放处理器全部在此挂，
/// 三个创建点（setup 主窗 / lifecycle 重建 / 插件管理窗）不得各自另起 builder
/// （否则三类处理器静默缺位——本收敛的存在理由）。
///
/// 1803 号勘误：R69 收敛时 macOS 平台配置（tauri.macos.conf.json）仍声明着
/// label="main" 的声明式窗口——Tauri 先建它（不带三类处理器），setup 里的
/// `build_app_window` 撞名失败（"a webview with label `main` already exists"），
/// 收敛在 macOS 真壳上长期静默缺位。现声明式窗口已删，主窗统一走本函数，
/// Overlay/hiddenTitle 视觉由 [`WindowSpec`] 携带，行为与视觉两头不再分叉。
pub fn build_app_window<R: Runtime>(
    app: &AppHandle<R>,
    spec: WindowSpec,
) -> Result<WebviewWindow<R>, tauri::Error> {
    let nav_app = app.clone();
    let new_window_app = app.clone();
    let policy = spec.policy;
    let mut builder = WebviewWindowBuilder::new(app, spec.label, spec.url)
        .title(spec.title)
        .inner_size(spec.width, spec.height)
        .title_bar_style(spec.title_bar_style)
        .hidden_title(spec.hidden_title)
        // v13 增补：Windows 壳内 HTML5 拖放必须关壳拖放处理器（tauri 2.12.7
        // WindowConfig.dragDropEnabled 注释原文；本仓零 tauri 拖放消费方）。
        .disable_drag_drop_handler()
        .on_navigation(move |url| match classify_navigation(url, policy) {
            NavDecision::Allow => true,
            NavDecision::OpenExternal => {
                open_external(&nav_app, url);
                false
            }
            NavDecision::Deny => {
                eprintln!("[shell-nav] 导航拒绝: {url}");
                false
            }
        })
        .on_new_window(move |url, _features| {
            // 施工图风险对策：首版一律拒绝创建窗口；外部 http(s) 转浏览器。
            if new_window_should_open_external(&url) {
                open_external(&new_window_app, &url);
            }
            NewWindowResponse::Deny
        })
        // download_handler 签名取借用；on_download 要 owned Webview——闭包适配。
        .on_download(|webview, event| download_handler(&webview, event));
    if let Some((w, h)) = spec.min_size {
        builder = builder.min_inner_size(w, h);
    }
    let window = builder.build()?;
    // 1824 号：建窗即落初始底板（按窗口当前系统外观取色）。WKWebView 默认自画
    // 不透明白底，此前首帧之前恒白屏；这里在事件循环回到显示步之前把 NSWindow
    // 与 WebView 背景落下，页面随后经 cmd_set_shell_backdrop 上报自己的生效底色。
    crate::shell_backdrop::apply_initial(&window);
    Ok(window)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn classify(input: &str) -> NavDecision {
        classify_navigation(&Url::parse(input).unwrap(), WindowPolicy::Main)
    }

    /// golden 向量（施工图验收：回环任意端口、应用协议、外部 https、file、
    /// about、自定义 scheme；补 Windows/Linux 应用协议载体与 blob/data 面）。
    #[test]
    fn classification_golden_vectors() {
        // 回环任意端口（主窗）。
        assert_eq!(classify("http://127.0.0.1:4567/"), NavDecision::Allow);
        assert_eq!(classify("http://localhost:5173/"), NavDecision::Allow);
        assert_eq!(classify("http://[::1]:8787/"), NavDecision::Allow);
        assert_eq!(classify("http://127.1.2.3:9/"), NavDecision::Allow);
        assert_eq!(classify("https://localhost/x"), NavDecision::Allow);
        assert_eq!(classify("http://sub.localhost:8080/"), NavDecision::Allow);
        // 应用协议（macOS 形态 + asset/ipc + Windows/Linux 载体主机）。
        assert_eq!(classify("tauri://localhost/index.html"), NavDecision::Allow);
        assert_eq!(classify("asset://localhost/a.png"), NavDecision::Allow);
        assert_eq!(classify("ipc://localhost/x"), NavDecision::Allow);
        assert_eq!(
            classify("http://tauri.localhost/index.html"),
            NavDecision::Allow
        );
        assert_eq!(classify("https://tauri.localhost/"), NavDecision::Allow);
        // 空 webview 初始导航。
        assert_eq!(classify("about:blank"), NavDecision::Allow);
        // 外部 http(s) → 转浏览器。
        assert_eq!(
            classify("https://openrouter.ai/docs"),
            NavDecision::OpenExternal
        );
        assert_eq!(classify("http://example.com/"), NavDecision::OpenExternal);
        // 非白名单 scheme → 拒绝。
        assert_eq!(classify("file:///etc/passwd"), NavDecision::Deny);
        assert_eq!(
            classify("blob:https://tauri.localhost/x"),
            NavDecision::Deny
        );
        assert_eq!(classify("data:text/html,x"), NavDecision::Deny);
        assert_eq!(classify("chrome://settings"), NavDecision::Deny);
        assert_eq!(classify("ftp://example.com/"), NavDecision::Deny);
        assert_eq!(classify("about:config"), NavDecision::Deny);
        assert_eq!(classify("inkos://custom"), NavDecision::Deny);
    }

    /// 插件管理窗策略：只放行应用协议；回环 http(s) 拒绝、外部转浏览器。
    #[test]
    fn app_only_policy_vectors() {
        let c =
            |input: &str| classify_navigation(&Url::parse(input).unwrap(), WindowPolicy::AppOnly);
        assert_eq!(c("tauri://localhost/settings.html"), NavDecision::Allow);
        assert_eq!(
            c("http://tauri.localhost/settings.html"),
            NavDecision::Allow
        );
        assert_eq!(c("http://127.0.0.1:4567/"), NavDecision::Deny);
        assert_eq!(c("https://example.com/"), NavDecision::OpenExternal);
    }

    /// 必红夹具：表驱动且逐向量独立断言——任何一条规则翻转（如回环误放行
    /// file:、tauri.localhost 误拒）都会让本表红；单点合并断言会把多维
    /// 失败折叠成一个布尔（假绿面），故逐条 assert_eq。
    #[test]
    fn classification_table_is_strict() {
        // 回环放行面不得吞掉外部 https（前缀陷阱：127.0.0.1.example.com）。
        assert_eq!(
            classify("http://127.0.0.1.example.com/"),
            NavDecision::OpenExternal
        );
        // 端口无关性：回环任意端口（含 0/极大端口）。
        assert_eq!(classify("http://localhost:0/"), NavDecision::Allow);
        assert_eq!(classify("http://localhost:65535/"), NavDecision::Allow);
        // 大小写：URL scheme/host 规范化为小写（url crate 契约）。
        assert_eq!(classify("TAURI://localhost/"), NavDecision::Allow);
    }

    /// 文件名兜底链与清洗（下载面单元向量）。destination 文件名优先，
    /// URL 尾段解码兜底，全空走常量。
    #[test]
    fn suggested_file_name_fallbacks_and_sanitize() {
        let url: Url = "https://cdn.example.com/paper/%E8%AE%BA%E6%96%87%20v2.pdf"
            .parse()
            .unwrap();
        // URL 尾段解码兜底（destination 无文件名时）。
        assert_eq!(suggested_file_name(&PathBuf::new(), &url), "论文 v2.pdf");
        // destination 文件名优先（wry 预填建议名）。
        assert_eq!(
            suggested_file_name(&PathBuf::from("/tmp/备选.md"), &url),
            "备选.md"
        );
        // 目录型 URL：最后非空段作兜底（"download" 常量只在路径全空时触达）。
        let dir_url: Url = "https://cdn.example.com/dir/".parse().unwrap();
        assert_eq!(suggested_file_name(&PathBuf::new(), &dir_url), "dir");
        let root_url: Url = "https://cdn.example.com/".parse().unwrap();
        assert_eq!(suggested_file_name(&PathBuf::new(), &root_url), "download");
        // 清洗：解码后的分隔符剔除（%2F→'/' 被滤）、冒号反斜杠同滤。
        let tricky: Url = "https://x/a%2Fb%3Ac%5Cd".parse().unwrap();
        assert_eq!(suggested_file_name(&PathBuf::new(), &tricky), "abcd");
        // destination 内的分隔符（file_name 已剥目录，剩余段内的 '\\'/':' 仍滤）。
        let weird: Url = "https://x/y".parse().unwrap();
        assert_eq!(
            suggested_file_name(&PathBuf::from("a/b\\c:d"), &weird),
            "bcd"
        );
        // 长度截断（120 码元）。
        let long = "长".repeat(200);
        assert_eq!(
            suggested_file_name(&PathBuf::from(long), &weird)
                .chars()
                .count(),
            120
        );
    }

    /// 1804 号：`build_app_window` 全 builder 链活体（mock 运行时）——三类
    /// 处理器挂载 + Overlay/hiddenTitle 新字段经 `WindowSpec` 真实流过建窗
    /// 路径产出可用窗口（1803 起声明式窗口已删，这是主窗唯一的创建路径）。
    /// mock 运行时无 wry 面，验证的是 builder 链不 panic、窗口注册与规格面
    /// 透传；平台视觉字段由 wry 在真壳消费（1803 已由真壳 stderr 消除
    /// already-exists 报错佐证走通）。
    #[test]
    fn build_app_window_on_mock_runtime_applies_main_spec() {
        use tauri::Manager;
        let app = tauri::test::mock_builder()
            .build(tauri::test::mock_context(tauri::test::noop_assets()))
            .expect("build mock app");
        let handle = app.handle().clone();
        let window = build_app_window(
            &handle,
            WindowSpec {
                label: "main",
                url: WebviewUrl::App("index.html".into()),
                title: "inkosDesktop".into(),
                width: 1280.0,
                height: 800.0,
                min_size: None,
                policy: WindowPolicy::Main,
                title_bar_style: tauri::TitleBarStyle::Overlay,
                hidden_title: true,
            },
        )
        .expect("主窗规格经全 builder 链应建窗成功");
        assert_eq!(window.label(), "main");
        // mock 运行时不实现标题查询（title() 返回 Err）——标题透传由
        // builder API 编译期强制（title(spec.title)），此处不重复断言。
        assert!(
            handle.get_webview_window("main").is_some(),
            "窗口须已注册进 app（后续 get_webview_window(\"main\") 消费面可达）"
        );
    }

    /// 1824 号：建窗路径必须落初始底板。mock 运行时观测不到 `set_background_color`
    /// 的效果，故按源码钉：`build_app_window` 在 `build()?` 之后、返回之前调用
    /// `shell_backdrop::apply_initial`——漏调 = WKWebView 默认白底回归（首帧白屏）。
    /// 自匹配防线：搜索面截到 `mod tests` 之前。
    #[test]
    fn build_app_window_applies_initial_backdrop() {
        let source = include_str!("shell_nav.rs");
        let production = source.split("mod tests {").next().unwrap_or("");
        assert!(
            !production.is_empty() && production.len() < source.len(),
            "搜索面须截到测试模块之前"
        );
        let body = production
            .split("pub fn build_app_window")
            .nth(1)
            .expect("须有 build_app_window");
        let call = "crate::shell_backdrop::apply_initial(&window);";
        let call_at = body
            .find(call)
            .unwrap_or_else(|| panic!("build_app_window 须调用 {call}"));
        assert!(
            body.find("builder.build()?").expect("须先 build") < call_at
                && call_at < body.find("Ok(window)").expect("须返回 window"),
            "apply_initial 须在 build()? 之后、返回之前"
        );
    }
}
