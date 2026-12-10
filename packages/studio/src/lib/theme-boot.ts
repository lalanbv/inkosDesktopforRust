/**
 * 1824 号：主题判定与首屏引导的**单一源**。
 *
 * 首屏防闪烁（FOUC）要求引导逻辑在 <head> 里同步执行、先于首绘——此时应用
 * bundle 尚未加载，所以它必须是内联经典脚本，而内联脚本无法 import。此前 `.dark`
 * 只在 React 挂载后的 effect 里打：深色用户每次启动首帧都是浅色调色板再翻转。
 * 若为此手写一份镜像，两份判据随「时段 / 系统偏好」规则演进必然漂移。现在的
 * 链路让两端跑同一份函数：
 *
 *   src/lib/theme-boot.ts（本文件，零 import）
 *     ├─ hooks/use-theme.ts 直接 import —— React 侧判定
 *     └─ vite.config.ts 的 themeBootInlinePlugin 构建期用 esbuild 编译成 IIFE
 *        内联进 index.html —— 首屏引导
 *
 * 约束：本文件必须零 import / export-from（内联脚本不打包依赖，
 * theme-bootstrap.test.ts 钉定）。模块底部的自执行引导只在做经典脚本运行的
 * 浏览器里触发——Node 测试环境无 document 不触发，测试显式调 [`bootTheme`]
 * 注入环境。
 */

export type Theme = "light" | "dark";
/** P2-3 起的三态偏好：显式浅色 / 显式深色 / 跟随系统（auto）。 */
export type ThemeMode = "light" | "dark" | "auto";

/** 主题偏好存储键。 */
export const THEME_STORAGE_KEY = "inkos:studio:theme";

export interface ThemeStorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

export function getTimeBasedThemeForHour(hour: number): Theme {
  return hour >= 6 && hour < 18 ? "light" : "dark";
}

/**
 * 存储读取（三态）。null = 从未显式选择：保留旧版"按时段"默认行为，
 * 避免老用户升级后体感突变（151 号 P2-3 既定）。
 * 1824 号：getItem 自身抛错（隐私模式 / 访问被拒）同样按从未选择处理——
 * 引导期读偏好绝不能打断启动。
 */
export function readStoredThemeMode(
  storage: Pick<ThemeStorageLike, "getItem"> | null | undefined,
): ThemeMode | null {
  let stored: string | null = null;
  try {
    stored = storage?.getItem(THEME_STORAGE_KEY) ?? null;
  } catch {
    return null;
  }
  return stored === "light" || stored === "dark" || stored === "auto" ? stored : null;
}

export interface ResolveThemeInput {
  readonly mode: ThemeMode | null;
  readonly systemPrefersDark: boolean;
  readonly hour: number;
}

/** 偏好 → 生效主题（纯函数）：auto 跟随系统；未选择按时段。 */
export function resolveEffectiveTheme(input: ResolveThemeInput): Theme {
  switch (input.mode) {
    case "light":
      return "light";
    case "dark":
      return "dark";
    case "auto":
      return input.systemPrefersDark ? "dark" : "light";
    default:
      return getTimeBasedThemeForHour(input.hour);
  }
}

/** `.dark` 落点的最小文档根形状（真实 DocumentElement / 测试替身同形）。 */
export interface ThemeDocumentRoot {
  classList: { toggle(token: string, force?: boolean): void };
}

/**
 * 把生效主题落到文档根：`.dark` 类是 Tailwind dark 变体与 index.css
 * color-scheme 规则的唯一驱动。首屏由内联引导先行落下，这里是运行期切换与兜底。
 */
export function applyDocumentTheme(root: ThemeDocumentRoot, theme: Theme): void {
  root.classList.toggle("dark", theme === "dark");
}

export interface ThemeBootEnvironment {
  /** 文档根（`.dark` 落点）。 */
  readonly root: ThemeDocumentRoot;
  /** 偏好存储；null = 无存储环境。 */
  readonly storage: Pick<ThemeStorageLike, "getItem"> | null;
  /** 读系统深浅偏好；null = 无 matchMedia 环境（auto 档与 React 侧同按时段回落）。 */
  readonly systemPrefersDark: (() => boolean) | null;
  /** 当前时刻（注入以便测试）。 */
  readonly now: Date;
}

/**
 * 首屏引导：读偏好 → 判生效主题 → 落 `.dark`。与 React 侧共用
 * [`resolveEffectiveTheme`]，返回生效主题。
 */
export function bootTheme(env: ThemeBootEnvironment): Theme {
  const hour = env.now.getHours();
  const theme = resolveEffectiveTheme({
    mode: readStoredThemeMode(env.storage),
    systemPrefersDark: env.systemPrefersDark
      ? env.systemPrefersDark()
      : getTimeBasedThemeForHour(hour) === "dark",
    hour,
  });
  applyDocumentTheme(env.root, theme);
  return theme;
}

// 自执行引导：作为内联经典脚本运行时同步落首帧主题；作为 ESM 被
// hooks/use-theme.ts 引入时幂等重放。无 document 的环境（Node 测试）不触发；
// 任何异常都不得打断启动——React 挂载后的 effect 会再落一次。
if (typeof document !== "undefined") {
  try {
    bootTheme({
      root: document.documentElement,
      storage: (() => {
        try {
          return typeof localStorage !== "undefined" ? localStorage : null;
        } catch {
          return null;
        }
      })(),
      systemPrefersDark:
        typeof window !== "undefined" && typeof window.matchMedia === "function"
          ? () => window.matchMedia("(prefers-color-scheme: dark)").matches
          : null,
      now: new Date(),
    });
  } catch {
    // 引导失败不影响启动。
  }
}
