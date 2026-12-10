//! 1824 号：桌面壳窗口「底板色」(backdrop)——窗口原生背景与 WebView 背景的唯一落点。
//!
//! 缺陷（用户在深色主题下滚动/拖动回弹时截图实证）：露出的页面外区域是白板。
//! 取证（按锁定版本 tauri 2.12.7 / tauri-runtime-wry 2.12.5 / wry 0.57.3 /
//! tao 0.37.3 源码）：壳从未设置过窗口背景色——
//! - tao：`WindowAttributes::background_color` 为 None → NSWindow 走系统默认；
//! - wry（macOS）：`drawsBackground` 默认开 → WKWebView 自画不透明白底，
//!   `underPageBackgroundColor`（macOS 12+，专管滚动越界悬出区）未设；
//! - 页面侧：`html` 根无背景、无 color-scheme → 画布底色 = UA 默认白。
//!
//! 三层各有自己的默认，且都不跟随 studio 的类驱动主题（显式选深色时系统外观
//! 仍可是浅色，`prefers-color-scheme` 管不到）。
//!
//! 修复两层，页面侧见 studio `index.css` / `lib/shell-backdrop.ts` 与
//! picker/settings 两页的内联脚本：
//! - 建窗即落**初始底板**（按窗口当前系统外观取色；三创建点经
//!   `shell_nav::build_app_window` 收敛）——首帧之前不再白屏；
//! - 页面把自己的生效底色上报（[`parse_hex_color`] 解析 `#rrggbb`），[`apply`]
//!   落到**调用方所在窗口**：`set_background_color` 同时设 NSWindow 背景与
//!   WebView 背景（wry：关 drawsBackground + 设 underPageBackgroundColor）。
//!   底板归属窗口、调色板归属页面——壳侧不持有 studio 调色板常量。

use tauri::window::Color;
use tauri::{Runtime, WebviewWindow};

/// 系统浅色外观下的初始底板 = picker/settings 页 `--page-bg` 浅色值。
pub const SYSTEM_LIGHT: Color = Color(0xfa, 0xfa, 0xfa, 0xff);
/// 系统深色外观下的初始底板 = picker/settings 页 `--page-bg` 深色值。
pub const SYSTEM_DARK: Color = Color(0x1c, 0x1c, 0x1e, 0xff);

/// 解析页面上报的 `#rrggbb`（大小写十六进制皆可，不透明）。
/// 其余形态一律拒收：3 位缩写、带 alpha 的 8 位、无 `#` 前缀、`rgb()` 串。
pub fn parse_hex_color(input: &str) -> Option<Color> {
    let bytes = input.as_bytes();
    // 先解引用再解构：绑定为 u8 值而非引用。
    let [b'#', r1, r2, g1, g2, b1, b2] = *bytes else {
        return None;
    };
    Some(Color(
        hex_pair(r1, r2)?,
        hex_pair(g1, g2)?,
        hex_pair(b1, b2)?,
        0xff,
    ))
}

fn hex_pair(high: u8, low: u8) -> Option<u8> {
    Some(hex_digit(high)? * 16 + hex_digit(low)?)
}

const fn hex_digit(byte: u8) -> Option<u8> {
    match byte {
        b'0'..=b'9' => Some(byte - b'0'),
        b'a'..=b'f' => Some(byte - b'a' + 10),
        b'A'..=b'F' => Some(byte - b'A' + 10),
        _ => None,
    }
}

/// 系统外观 → 初始底板（纯映射）。
/// 查询失败（Linux 未设外观 / mock 运行时）与未知档位回落浅色。
pub fn system_default(theme: Option<tauri::utils::Theme>) -> Color {
    match theme {
        Some(tauri::utils::Theme::Dark) => SYSTEM_DARK,
        _ => SYSTEM_LIGHT,
    }
}

/// 按窗口当前系统外观取初始底板。
pub fn initial_for<R: Runtime>(window: &WebviewWindow<R>) -> Color {
    system_default(window.theme().ok())
}

/// 把底色落到窗口：`WebviewWindow::set_background_color` 一次设窗口层与
/// WebView 层（tauri-runtime-wry 分发 `SetBackgroundColor` 两条消息）。
pub fn apply<R: Runtime>(window: &WebviewWindow<R>, color: Color) -> tauri::Result<()> {
    window.set_background_color(Some(color))
}

/// 建窗后即刻落初始底板（首帧之前）。失败只记 stderr，不影响建窗——
/// 底板是观感增强，不得成为新的建窗失败源。
pub fn apply_initial<R: Runtime>(window: &WebviewWindow<R>) {
    if let Err(e) = apply(window, initial_for(window)) {
        eprintln!(
            "[shell-backdrop] 窗口 {} 初始底板落位失败: {e:#}",
            window.label()
        );
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 逐向量独立断言：任何一条翻转都红（单点合并断言会把多维失败折叠成一个布尔）。
    #[test]
    fn parse_hex_color_vectors() {
        assert_eq!(
            parse_hex_color("#0b0e18"),
            Some(Color(0x0b, 0x0e, 0x18, 0xff))
        );
        assert_eq!(parse_hex_color("#fafafa"), Some(SYSTEM_LIGHT));
        // 大小写十六进制同值。
        assert_eq!(parse_hex_color("#FAFAFA"), Some(SYSTEM_LIGHT));
        assert_eq!(
            parse_hex_color("#FbAfCb"),
            Some(Color(0xfb, 0xaf, 0xcb, 0xff))
        );
        // 形态拒收面。
        assert_eq!(parse_hex_color("#fff"), None, "3 位缩写不收");
        assert_eq!(parse_hex_color("#0b0e18ff"), None, "带 alpha 的 8 位不收");
        // 无 # 前缀不收：长度恰好 7 的向量的拒绝理由只能是 # 校验本身——
        // 6 位的 "0b0e18" 是被长度挡住的，测不到前缀检查（变异 R1 实证存活后补）。
        assert_eq!(parse_hex_color("0b0e18"), None, "无 # 前缀不收（6 位）");
        assert_eq!(parse_hex_color("x0b0e18"), None, "无 # 前缀不收（7 位）");
        assert_eq!(
            parse_hex_color("00b0e18"),
            None,
            "无 # 前缀不收（全 hex 的 7 位）"
        );
        assert_eq!(parse_hex_color(" 0b0e18"), None, "前导空白不收（7 位）");
        assert_eq!(parse_hex_color("rgb(11, 14, 24)"), None, "rgb() 串不收");
        assert_eq!(parse_hex_color(""), None, "空串不收");
        assert_eq!(parse_hex_color("#0b0e1g"), None, "非十六进制位不收");
        assert_eq!(parse_hex_color("#0b0e1 "), None, "尾随空白不收");
        assert_eq!(parse_hex_color(" #0b0e18"), None, "前导空白不收");
    }

    /// 初始底板与壳内静态页调色板同值：页面首绘前露出的底板 = 页面自身的
    /// `--page-bg`，系统外观切换时两半（浅/深）都在。页面侧改动须同步此处。
    #[test]
    fn system_defaults_match_shell_pages_palette() {
        for (name, html) in [
            ("picker/index.html", include_str!("../picker/index.html")),
            (
                "picker/settings.html",
                include_str!("../picker/settings.html"),
            ),
        ] {
            assert!(
                html.contains("--page-bg: #fafafa;"),
                "{name} 浅色 --page-bg 须与 SYSTEM_LIGHT 同值"
            );
            assert!(
                html.contains("--page-bg: #1c1c1e;"),
                "{name} 深色 --page-bg 须与 SYSTEM_DARK 同值"
            );
        }
        assert_eq!(SYSTEM_LIGHT, Color(0xfa, 0xfa, 0xfa, 0xff));
        assert_eq!(SYSTEM_DARK, Color(0x1c, 0x1c, 0x1e, 0xff));
    }

    /// 系统外观 → 初始底板映射：深色系统取深板、浅色与查询失败回落浅板。
    /// mock 运行时 `theme()` 恒回 Light，测不到 Dark 档——故映射拆成纯函数在此
    /// 全档钉定（否则「深色系统也回浅板」的回归无测试可见）。
    #[test]
    fn system_default_maps_dark_and_falls_back_to_light() {
        assert_eq!(system_default(Some(tauri::utils::Theme::Dark)), SYSTEM_DARK);
        assert_eq!(
            system_default(Some(tauri::utils::Theme::Light)),
            SYSTEM_LIGHT
        );
        assert_eq!(system_default(None), SYSTEM_LIGHT);
        assert_ne!(SYSTEM_DARK, SYSTEM_LIGHT, "深浅两板不得同值");
    }

    /// mock 运行时 `theme()` 恒回 Light：初始底板取浅色且 apply 不 panic。
    #[test]
    fn initial_on_mock_runtime_is_light() {
        let app = tauri::test::mock_builder()
            .build(tauri::test::mock_context(tauri::test::noop_assets()))
            .expect("build mock app");
        let window = tauri::WebviewWindowBuilder::new(
            &app,
            "backdrop-mock",
            tauri::WebviewUrl::App("index.html".into()),
        )
        .build()
        .expect("build mock webview");
        assert_eq!(initial_for(&window), SYSTEM_LIGHT);
        apply_initial(&window);
        assert!(apply(&window, SYSTEM_DARK).is_ok());
    }
}
