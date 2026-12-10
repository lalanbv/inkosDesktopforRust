import { useEffect, useState } from "react";
import {
  getTimeBasedThemeForHour,
  readStoredThemeMode,
  resolveEffectiveTheme,
  THEME_STORAGE_KEY,
  type ThemeMode,
  type ThemeStorageLike,
} from "../lib/theme-boot";

/**
 * 1824 号：主题判定（三态解析 / 时段默认 / 存储读取 / `.dark` 落点）的唯一实现
 * 在 lib/theme-boot.ts——同一份函数经 vite 插件编译成 <head> 内联经典脚本做首屏
 * 引导，这里只管 React 侧的偏好状态与系统外观监听。原导出面（类型 / 纯函数 /
 * 存储键）原样再导出，既有 import 零改动。
 */
export {
  applyDocumentTheme,
  getTimeBasedThemeForHour,
  readStoredThemeMode,
  resolveEffectiveTheme,
  THEME_STORAGE_KEY,
} from "../lib/theme-boot";
export type {
  ResolveThemeInput,
  Theme,
  ThemeDocumentRoot,
  ThemeMode,
} from "../lib/theme-boot";

function getTimeBasedTheme(): "light" | "dark" {
  return getTimeBasedThemeForHour(new Date().getHours());
}

function getThemeStorage(): ThemeStorageLike | null {
  if (typeof window === "undefined") {
    return null;
  }

  try {
    return window.localStorage;
  } catch {
    return null;
  }
}

/**
 * 顶栏主题按钮的三态循环：light → dark → auto → light。
 * 从未选择（null）时首击按当前生效主题取反，保持经典开关体感。
 */
export function cycleThemeMode(mode: ThemeMode | null, current: "light" | "dark"): ThemeMode {
  if (mode === null) return current === "light" ? "dark" : "light";
  return mode === "light" ? "dark" : mode === "dark" ? "auto" : "light";
}

/** 系统深浅偏好；无 matchMedia 环境（SSR/测试）退化为按时段。 */
function readSystemPrefersDark(): boolean {
  if (typeof window === "undefined" || !window.matchMedia) {
    return getTimeBasedTheme() === "dark";
  }
  return window.matchMedia("(prefers-color-scheme: dark)").matches;
}

export function useTheme() {
  const [mode, setModeState] = useState<ThemeMode | null>(() => readStoredThemeMode(getThemeStorage()));
  const [systemPrefersDark, setSystemPrefersDark] = useState<boolean>(readSystemPrefersDark);
  const [hour, setHour] = useState(() => new Date().getHours());

  // 未显式选择时保留旧版 60s 时段轮询（6/18 点翻转）；一旦选择即停。
  useEffect(() => {
    if (mode !== null) return;
    const timer = setInterval(() => setHour(new Date().getHours()), 60000);
    return () => clearInterval(timer);
  }, [mode]);

  // auto 档：跟随系统深浅并即时响应（替代一切轮询）。
  useEffect(() => {
    if (mode !== "auto" || typeof window === "undefined" || !window.matchMedia) return;
    const query = window.matchMedia("(prefers-color-scheme: dark)");
    const onChange = (event: MediaQueryListEvent) => setSystemPrefersDark(event.matches);
    query.addEventListener("change", onChange);
    return () => query.removeEventListener("change", onChange);
  }, [mode]);

  const theme = resolveEffectiveTheme({ mode, systemPrefersDark, hour });

  const setThemeMode = (nextMode: ThemeMode) => {
    const storage = getThemeStorage();
    try {
      storage?.setItem(THEME_STORAGE_KEY, nextMode);
    } catch {
      // Ignore storage failures and keep the in-memory preference for this session.
    }
    setModeState(nextMode);
    if (nextMode === "auto") {
      setSystemPrefersDark(readSystemPrefersDark());
    }
  };

  return { theme, mode, setThemeMode };
}
