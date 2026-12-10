/**
 * 1824 号：壳窗口「底板色」同步（渲染侧）。
 *
 * 缺陷：壳窗口的 NSWindow / WKWebView 背景从未被设置——WKWebView 默认画不透明白
 * 底，页面首绘之前、以及页面根背景不透明度不足时露出的都是白板，深色主题下
 * 滚动回弹（rubber-band）会拖出白边。
 *
 * 协议：**页面把自己的生效底色上报给所在窗口**。每个壳内页面（studio / picker /
 * settings）启动与主题变化时调 `cmd_set_shell_backdrop`，壳侧把该窗口的原生背景
 * 与 WebView 背景设为同色（macOS：关 drawsBackground + 设 underPageBackgroundColor）。
 *
 * 单源：底色不写常量，而是从文档根现行 CSS 变量 `--background` 现场采样——canvas
 * 1×1 归一化把 oklch / color-mix 等任何 CSS 颜色形态都得到引擎实际绘制的 8 位
 * sRGB，调色板改动零漂移。
 *
 * 依赖纪律：本模块不 import 任何应用模块（叶子模块，App 主题 effect 直接消费）。
 */

export const SHELL_BACKDROP_COMMAND = "cmd_set_shell_backdrop";

interface TauriInvokeScope {
  __TAURI__?: {
    invoke?: (command: string, args?: Record<string, unknown>) => Promise<unknown>;
  };
}

/** 变量名：studio 画布底色令牌（index.css `:root` / `.dark` 的 `--background`）。 */
export const BACKDROP_CSS_VARIABLE = "--background";

/** 赋值哨兵：fillStyle 遇非法颜色串会静默保留旧值——用它判别「解析失败」。 */
const FILL_SENTINEL = "#010203";

const toHex2 = (value: number): string => value.toString(16).padStart(2, "0");

/**
 * 从文档根现行 `--background` 取不透明 sRGB 底色，返回 `#rrggbb`（小写）。
 * 取不到一律 null、绝不抛：无 canvas 环境（jsdom / 旧引擎）、变量尚未定义
 * （CSS 未加载）、颜色串解析失败、采样结果带透明度（底板必须不透明）——
 * 此时不上报，壳侧保留建窗时的系统外观初始底板。
 */
export function sampleDocumentBackdrop(doc: Document): string | null {
  try {
    const declared = doc.defaultView?.getComputedStyle(doc.documentElement)
      .getPropertyValue(BACKDROP_CSS_VARIABLE);
    if (!declared || !declared.trim()) return null;
    const canvas = doc.createElement("canvas");
    canvas.width = 1;
    canvas.height = 1;
    const context = canvas.getContext("2d");
    if (!context) return null;
    context.fillStyle = FILL_SENTINEL;
    context.fillStyle = declared;
    if (context.fillStyle === FILL_SENTINEL) return null;
    context.fillRect(0, 0, 1, 1);
    const [red = 0, green = 0, blue = 0, alpha = 0] = context.getImageData(0, 0, 1, 1).data;
    if (alpha !== 255) return null;
    return `#${toHex2(red)}${toHex2(green)}${toHex2(blue)}`;
  } catch {
    return null;
  }
}

/**
 * 上报底色到所在壳窗口。非 Tauri 环境（浏览器标签页）为空操作；上报失败静默
 * （底板同步不得成为新的错误源）。调用方自行 fire-and-forget。
 */
export function notifyShellBackdrop(
  color: string,
  scope: unknown = typeof window !== "undefined" ? window : null,
): Promise<void> {
  const invoke = (scope as TauriInvokeScope | null | undefined)?.__TAURI__?.invoke;
  if (!invoke) return Promise.resolve();
  return Promise.resolve(invoke(SHELL_BACKDROP_COMMAND, { color })).then(
    () => undefined,
    () => undefined,
  );
}
