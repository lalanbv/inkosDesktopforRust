// @vitest-environment jsdom
//! 458 号：ChapterReader 动作链交互测试——通过/驳回调用与导航、对照分屏
//! 开关（divider 出现/消失）。
import { afterEach, describe, expect, it, vi, beforeEach } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { ChapterReader } from "@/pages/ChapterReader";
import {
  DEFAULT_READING_SETTINGS,
  READING_SETTINGS_STORAGE_KEY,
  READING_THEME_PALETTES,
  readStoredReadingSettings,
} from "@/lib/reading-settings";
import { usePreferencesStore } from "@/store/preferences";
import type { Nav } from "@/lib/nav";
import type { TFunction } from "@/hooks/use-i18n";

const postApiMock = vi.fn(async (path: string, body?: unknown) => ({}));
const toBookMock = vi.fn();

const useApiMock = vi.fn<(path: string) => unknown>((path: string) => {
  if (path === "/books/b1") {
    return { data: { book: { id: "b1", title: "冒烟书" } }, error: null, loading: false, refetch: vi.fn() };
  }
  if (path.startsWith("/books/b1/chapters/2")) {
    return {
      data: { chapterNumber: 2, filename: "chapter-002.md", content: "# 第二章 灯下续\n\n后续正文。" },
      error: null,
      loading: false,
      refetch: vi.fn(),
    };
  }
  if (path.startsWith("/books/b1/chapters/1")) {
    return {
      data: { chapterNumber: 1, filename: "chapter-001.md", content: "# 第一章 灯下\n\n墨迹未干，故事已开。" },
      error: null,
      loading: false,
      refetch: vi.fn(),
    };
  }
  return { data: null, error: null, loading: false, refetch: vi.fn() };
});

vi.mock("@/hooks/use-api", () => ({
  useApi: (path: string) => useApiMock(path),
  // R52/1656 号：编辑态 Codex 卡拉取——恒空卡（overlay 零命中分支）。
  fetchJson: vi.fn(async () => ({ cards: [] })),
  postApi: (path: string, body?: unknown) => postApiMock(path, body),
}));

const nav = { toBook: toBookMock } as unknown as Nav;
const t = ((key: string) => key) as TFunction;

beforeEach(() => {
  postApiMock.mockClear();
  toBookMock.mockClear();
});

afterEach(() => cleanup());

describe("ChapterReader 动作链（458 号）", () => {
  it("对照分屏换章——splitNext 触发对照章新 fetch（462 号）", async () => {
    const user = userEvent.setup();
    // 第 2 章起：初始对照章 = 前一章（1），splitNext 前进到 2
    render(<ChapterReader bookId="b1" chapterNumber={2} nav={nav} theme="light" t={t} />);
    await user.click(screen.getByTestId("reader-split-toggle"));
    useApiMock.mockClear();
    const next = screen.getByLabelText("reader.splitNext");
    await user.click(next);
    await vi.waitFor(() => {
      expect(useApiMock).toHaveBeenCalledWith("/books/b1/chapters/2");
    });
    expect(document.body.textContent).toContain("reader.compareChapter · 2");
  });

  it("对照分屏跳转输入——数字 Enter 触发对照章切换，非法输入不生效（462/468 号）", async () => {
    const user = userEvent.setup();
    render(<ChapterReader bookId="b1" chapterNumber={2} nav={nav} theme="light" t={t} />);
    await user.click(screen.getByTestId("reader-split-toggle"));
    useApiMock.mockClear();

    const jump = screen.getByTestId("reader-split-jump") as HTMLInputElement;
    await user.type(jump, "1");
    await user.keyboard("{Enter}");
    await vi.waitFor(() => {
      expect(useApiMock).toHaveBeenCalledWith("/books/b1/chapters/1");
    });
    expect(jump.value).toBe("");

    await user.type(jump, "abc");
    await user.keyboard("{Enter}");
    // 非数字不切换：未出现非法路径请求；commitJump 对非法输入同样清空输入框
    expect(useApiMock.mock.calls.filter(([p]) => String(p).includes("abc"))).toHaveLength(0);
    expect(jump.value).toBe("");
  });

  it("对照分屏开关——toggle 出现分隔条与对照栏，再点关闭", async () => {
    const user = userEvent.setup();
    render(<ChapterReader bookId="b1" chapterNumber={1} nav={nav} theme="light" t={t} />);
    expect(document.querySelector('[data-testid="reader-split-divider"]')).toBeNull();

    await user.click(screen.getByTestId("reader-split-toggle"));
    expect(document.querySelector('[data-testid="reader-split-divider"]')).not.toBeNull();
    expect(screen.getByText("reader.splitClose")).toBeTruthy();

    await user.click(screen.getByTestId("reader-split-toggle"));
    expect(document.querySelector('[data-testid="reader-split-divider"]')).toBeNull();
  });
});

// ── R48b/1643 号：编辑态光标拆分（R48a split 事务消费面）────────────
// 光标 UTF-16 偏移 = textarea.selectionStart（splitUtf16 契约同语义）；
// 光标在边界（0/文本尾）→ 提示不发请求；合法中段 → postApi 两参形态。
// ── R47/1640 号焦点链回归（1646 号走查 #9 定性面）：⌘P 命中→跳章→
// data-search-hit 段落高亮——同组件实例 chapterNumber 变化的 effect 链。
describe("ChapterReader 焦点高亮链（1646 号走查定性）", () => {
  it("chapterNumber 切换后 takeChapterFocus 定位命中段落", async () => {
    const { setChapterFocus } = await import("../lib/chapter-focus");
    setChapterFocus("b1", 2, "后续");
    render(<ChapterReader bookId="b1" chapterNumber={2} nav={nav} theme="light" t={t} />);
    // 分段探针：先证正文渲染面（命中段落存在），再证焦点属性面。
    await vi.waitFor(() => {
      expect(document.querySelector("article p")?.textContent).toContain("后续正文");
    }, { timeout: 3000 });
    await vi.waitFor(
      () => {
        expect(document.querySelector('[data-search-hit="true"]')).not.toBeNull();
      },
      { timeout: 3000 },
    );
    const hit = document.querySelector('[data-search-hit="true"]');
    expect(hit?.textContent).toContain("后续正文");
  });
});

describe("ChapterReader 光标拆分（R48b/1643 号）", () => {
  function renderChapter1() {
    return render(<ChapterReader bookId="b1" chapterNumber={1} nav={nav} theme="light" t={t} />);
  }

  async function enterEditAndPlaceCursor(user: ReturnType<typeof userEvent.setup>, offset: number) {
    await user.click(screen.getByText("reader.edit"));
    // 1643 号备案：页面含多只 textarea（ChapterWorkspacePanel 的 brief 编辑
    // 器先渲染、value 空）——编辑态主编辑器按「value 非空」甄别，且光标设
    // 置后须同步 fireEvent.click（userEvent 微任务链会重置 selection）。
    const area = [...document.querySelectorAll("textarea")].find(
      (candidate) => candidate.value.length > 0,
    ) as HTMLTextAreaElement;
    fireEvent.focus(area);
    area.setSelectionRange(offset, offset);
    return area;
  }

  it("编辑态拆分按钮：光标中段 → postApi 两参（path+offset）并回书目", async () => {
    const user = userEvent.setup();
    const alertMock = vi.spyOn(window, "alert").mockImplementation(() => {});
    try {
    renderChapter1();
    const area = await enterEditAndPlaceCursor(user, 8);
    expect(area.selectionStart).toBe(8);
    // jsdom 光标时序坑：userEvent.click 的微任务链会重置 textarea selection
    // （sanity 实证 selectionStart 归 0）——fireEvent 原生同步点击保 selection。
    fireEvent.click(screen.getByTestId("reader-split-at-cursor"));
    await vi.waitFor(() => {
      expect(postApiMock).toHaveBeenCalledWith("/books/b1/chapters/1/split", { offset: 8 });
    });
    expect(toBookMock).toHaveBeenCalledWith("b1");
    expect(alertMock).not.toHaveBeenCalled();
    } finally {
      alertMock.mockRestore();
    }
  });

  it("光标在文本尾边界 → 页内提示不请求（offset 无切点负路径）", async () => {
    const user = userEvent.setup();
    renderChapter1();
    const area = await enterEditAndPlaceCursor(user, 0);
    area.selectionStart = area.value.length;
    await user.click(screen.getByTestId("reader-split-at-cursor"));
    expect(postApiMock).not.toHaveBeenCalledWith("/books/b1/chapters/1/split", expect.anything());
    // 1651 号：壳内 alert 静默——边界提示改页内 notice 文本条。
    const notice = await vi.waitFor(() => {
      const el = document.querySelector('[data-testid="reader-notice"]');
      expect(el).not.toBeNull();
      return el!;
    });
    expect(notice.textContent).toBe("reader.splitAtCursorBoundary");
  });
});

// ── R72 批二（1718 号）：阅读视图排版设置面板与 ChapterReader CSS 变量消费 ──
describe("ChapterReader 阅读设置（R72 批二/1718 号）", () => {
  beforeEach(() => {
    window.localStorage.removeItem(READING_SETTINGS_STORAGE_KEY);
    usePreferencesStore.getState().resetReadingSettings();
  });

  afterEach(() => {
    window.localStorage.removeItem(READING_SETTINGS_STORAGE_KEY);
    usePreferencesStore.getState().resetReadingSettings();
  });

  it("打开/关闭面板（按钮与 Esc）且主文稿携带默认排版令牌 CSS 变量", async () => {
    const user = userEvent.setup();
    render(<ChapterReader bookId="b1" chapterNumber={1} nav={nav} theme="light" t={t} />);

    const paper = screen.getByTestId("reader-paper");
    expect(paper.getAttribute("data-reader-theme")).toBe("default");
    expect(paper.style.getPropertyValue("--reader-font-size")).toBe("18px");
    expect(paper.style.getPropertyValue("--reader-max-width")).toBe("720px");
    expect(paper.style.getPropertyValue("--reader-line-height")).toBe("1.9");
    expect(paper.style.getPropertyValue("--reader-para-indent")).toBe("2em");
    expect(paper.style.filter).toBe("");

    expect(screen.queryByTestId("reading-settings-panel")).toBeNull();
    await user.click(screen.getByTestId("reader-settings-toggle"));
    expect(screen.getByTestId("reading-settings-panel")).toBeTruthy();

    await user.keyboard("{Escape}");
    expect(screen.queryByTestId("reading-settings-panel")).toBeNull();
  });

  it("三主题切换（default / sepia / dark）即时作用于主纸面与对照分屏", async () => {
    const user = userEvent.setup();
    render(<ChapterReader bookId="b1" chapterNumber={2} nav={nav} theme="light" t={t} />);
    await user.click(screen.getByTestId("reader-split-toggle"));
    await user.click(screen.getByTestId("reader-settings-toggle"));

    const paper = screen.getByTestId("reader-paper");
    const splitPane = screen.getByTestId("reader-split-pane");

    await user.click(screen.getByTestId("reading-option-sepia"));
    expect(paper.getAttribute("data-reader-theme")).toBe("sepia");
    expect(splitPane.getAttribute("data-reader-theme")).toBe("sepia");
    expect(paper.style.getPropertyValue("--reader-bg")).toBe(READING_THEME_PALETTES.sepia.bg);
    expect(paper.style.getPropertyValue("--reader-fg")).toBe(READING_THEME_PALETTES.sepia.fg);
    expect(splitPane.style.getPropertyValue("--reader-bg")).toBe(READING_THEME_PALETTES.sepia.bg);

    await user.click(screen.getByTestId("reading-option-dark"));
    expect(paper.getAttribute("data-reader-theme")).toBe("dark");
    expect(splitPane.getAttribute("data-reader-theme")).toBe("dark");
    expect(paper.style.getPropertyValue("--reader-bg")).toBe(READING_THEME_PALETTES.dark.bg);
    expect(paper.style.getPropertyValue("--reader-fg")).toBe(READING_THEME_PALETTES.dark.fg);

    await user.click(screen.getByTestId("reading-option-default"));
    expect(paper.getAttribute("data-reader-theme")).toBe("default");
    expect(paper.style.getPropertyValue("--reader-bg")).toBe(READING_THEME_PALETTES.default.bg);
  });

  it("字号/字体族/行高/段间距/宽度/亮度/首行缩进即时生效、持久化到 localStorage 并可重置", async () => {
    const user = userEvent.setup();
    const { unmount } = render(<ChapterReader bookId="b1" chapterNumber={1} nav={nav} theme="light" t={t} />);
    await user.click(screen.getByTestId("reader-settings-toggle"));

    fireEvent.change(screen.getByTestId("reading-font-size"), { target: { value: "22" } });
    await user.click(screen.getByTestId("reading-option-sans"));
    fireEvent.change(screen.getByTestId("reading-line-height"), { target: { value: "2.2" } });
    fireEvent.change(screen.getByTestId("reading-para-spacing"), { target: { value: "1.4" } });
    fireEvent.change(screen.getByTestId("reading-page-width"), { target: { value: "880" } });
    fireEvent.change(screen.getByTestId("reading-brightness"), { target: { value: "85" } });
    await user.click(screen.getByTestId("reading-option-sepia"));
    await user.click(screen.getByTestId("reading-para-indent"));

    const paper = screen.getByTestId("reader-paper");
    expect(paper.style.getPropertyValue("--reader-font-size")).toBe("22px");
    expect(paper.style.getPropertyValue("--reader-font-family")).toBe("var(--font-sans)");
    expect(paper.style.getPropertyValue("--reader-line-height")).toBe("2.2");
    expect(paper.style.getPropertyValue("--reader-para-spacing")).toBe("1.4em");
    expect(paper.style.getPropertyValue("--reader-max-width")).toBe("880px");
    expect(paper.style.getPropertyValue("--reader-para-indent")).toBe("0");
    expect(paper.style.filter).toBe("brightness(85%)");

    // 持久化断言：localStorage 写入完整配置，模拟刷新重读后恢复
    const raw = window.localStorage.getItem(READING_SETTINGS_STORAGE_KEY);
    expect(raw).not.toBeNull();
    const restored = readStoredReadingSettings(window.localStorage);
    expect(restored).toEqual({
      fontSize: 22,
      fontFamily: "sans",
      lineHeight: 2.2,
      paragraphSpacing: 1.4,
      paragraphIndent: false,
      pageWidth: 880,
      theme: "sepia",
      brightness: 85,
    });

    unmount();
    usePreferencesStore.setState({ readingSettings: readStoredReadingSettings(window.localStorage) });
    render(<ChapterReader bookId="b1" chapterNumber={1} nav={nav} theme="light" t={t} />);
    const paperAfterReload = screen.getByTestId("reader-paper");
    expect(paperAfterReload.getAttribute("data-reader-theme")).toBe("sepia");
    expect(paperAfterReload.style.getPropertyValue("--reader-font-size")).toBe("22px");
    expect(paperAfterReload.style.getPropertyValue("--reader-max-width")).toBe("880px");

    // 恢复默认：还原所有令牌值并清除存储键
    await user.click(screen.getByTestId("reader-settings-toggle"));
    await user.click(screen.getByTestId("reading-reset"));
    expect(usePreferencesStore.getState().readingSettings).toEqual(DEFAULT_READING_SETTINGS);
    expect(window.localStorage.getItem(READING_SETTINGS_STORAGE_KEY)).toBeNull();
    expect(paperAfterReload.getAttribute("data-reader-theme")).toBe("default");
    expect(paperAfterReload.style.getPropertyValue("--reader-font-size")).toBe("18px");
    expect(paperAfterReload.style.getPropertyValue("--reader-para-indent")).toBe("2em");
    expect(paperAfterReload.style.filter).toBe("");
  });
});

