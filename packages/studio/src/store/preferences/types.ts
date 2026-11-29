import type { NavSectionId } from "@/lib/nav-sections";
import type { ReadingSettings } from "@/lib/reading-settings";

export interface PreferencesStore {
  /**
   * Whether pipeline tool result blocks ("查看操作结果") in chat render
   * expanded by default. Persisted per browser via localStorage.
   */
  toolDetailsDefaultOpen: boolean;

  setToolDetailsDefaultOpen: (open: boolean) => void;

  /**
   * P3-1 双轨开关：活动栏四区布局（ActivityBar + 按区渲染的侧栏）。
   * 默认 false（旧整栏 Sidebar）；P4 走查后删旧轨转正。
   */
  navLayoutV2: boolean;

  setNavLayoutV2: (enabled: boolean) => void;

  /** 活动栏当前选中区（用户手动切换后持久化；null=跟随路由）。 */
  activeNavSection: NavSectionId | null;

  setActiveNavSection: (section: NavSectionId | null) => void;

  /** P4-1 专注模式：隐藏导航 chrome + 低对比环境（Esc/⌘⇧F 退出）。 */
  focusMode: boolean;

  setFocusMode: (enabled: boolean) => void;

  /** P4-2 密度档：舒适(默认)/紧凑(列表行高×0.85)。 */
  density: "comfortable" | "compact";

  setDensity: (density: "comfortable" | "compact") => void;

  /** R72 批二：阅读视图排版设置（默认派生自共享排版令牌，localStorage 持久化）。 */
  readingSettings: ReadingSettings;

  updateReadingSettings: (patch: Partial<ReadingSettings>) => void;

  resetReadingSettings: () => void;
}
