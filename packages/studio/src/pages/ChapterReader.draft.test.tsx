// @vitest-environment jsdom
//! R91（1729 号）：编辑会话耐久性交互测试——草稿恢复横幅（offer/offer-stale
//! 两态 + 恢复/丢弃按钮）、保存 409 基线冲突横幅（载入服务器版本）、取消丢弃
//! 页内确认条、节流 2 秒草稿写入 IndexedDB（真计时器 2s 实窗）。基线校验
//! 服务端语义由双腿端点测试钉定。
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { ChapterReader } from "@/pages/ChapterReader";
import {
  configureEditorDraftDb,
  type DraftDbFactory,
} from "@/lib/editor-draft-store";
import type { Nav } from "@/lib/nav";
import type { TFunction } from "@/hooks/use-i18n";

const chapterOne = "# 第一章 灯下\n\n墨迹未干，故事已开。";

/** 内存版 IDB 工厂（jsdom 无 IndexedDB；request 带 onsuccess 微任务触发）。 */
function memoryDbFactory(records: Map<string, unknown>): DraftDbFactory {
  return async () => {
    const makeRequest = <T,>(apply: () => T): IDBRequest<T> => {
      const request = {
        result: undefined as T,
        onsuccess: null as (() => void) | null,
        onerror: null as (() => void) | null,
      };
      queueMicrotask(() => {
        try {
          request.result = apply();
          request.onsuccess?.();
        } catch {
          request.onerror?.();
        }
      });
      return request as IDBRequest<T>;
    };
    const db = {
      transaction: (_name: string, _mode: string) => ({
        objectStore: (_store: string) => ({
          put: (value: unknown, key: string) =>
            makeRequest(() => {
              records.set(key, value);
              return key;
            }),
          get: (key: string) => makeRequest(() => records.get(key) ?? undefined),
          delete: (key: string) =>
            makeRequest(() => {
              records.delete(key);
              return undefined;
            }),
        }),
      }),
    } as unknown as IDBDatabase;
    return db;
  };
}

/** 基线指纹（与生产 editorBaselineHash 同算法 FNV-1a 64，测试侧独立复算）。 */
function fnv1a(content: string): string {
  let hash = 0xcbf29ce484222325n;
  for (const byte of new TextEncoder().encode(content)) {
    hash ^= BigInt(byte);
    hash = (hash * 0x100000001b3n) & 0xffffffffffffffffn;
  }
  return hash.toString(16).padStart(16, "0");
}

function editorTextarea(): HTMLTextAreaElement {
  const host = document.querySelector('[data-editor-overlay-host="true"]');
  const area = host?.querySelector("textarea");
  if (!area) throw new Error("editor textarea not found");
  return area as HTMLTextAreaElement;
}

const useApiMock = vi.fn<(path: string) => unknown>((path: string) => {
  if (path === "/books/b1") {
    return { data: { book: { id: "b1", title: "冒烟书" } }, error: null, loading: false, refetch: vi.fn() };
  }
  if (path.startsWith("/books/b1/chapters/1")) {
    return {
      data: { chapterNumber: 1, filename: "chapter-001.md", content: chapterOne },
      error: null,
      loading: false,
      refetch: vi.fn(),
    };
  }
  return { data: null, error: null, loading: false, refetch: vi.fn() };
});

const fetchJsonMock = vi.fn(async (path: string, init?: RequestInit) => {
  if (path.includes("/chapters/1") && init?.method === "PUT") {
    const body = JSON.parse(String(init.body)) as { content: string; baseHash?: string };
    // 模拟外部修改：编辑器基线 = 原章内容时，服务器「磁盘」已变成外部新内容
    // （409 语义：基线指向旧盘面，盘面已被人改走）。
    if (body.baseHash && body.baseHash === fnv1a(chapterOne)) {
      const error = new Error(
        "Chapter was modified outside the editor. Reload the chapter to compare changes before saving.",
      );
      Object.assign(error, {
        code: "CHAPTER_BASELINE_CONFLICT",
        currentContent: `${chapterOne}\n\n（外部修改的段落）`,
      });
      throw error;
    }
    return { ok: true, chapterNumber: 1 };
  }
  return {};
});

vi.mock("@/hooks/use-api", () => ({
  useApi: (path: string) => useApiMock(path),
  fetchJson: (path: string, init?: RequestInit) => fetchJsonMock(path, init),
  postApi: vi.fn(async () => ({})),
}));

const nav = { toBook: vi.fn() } as unknown as Nav;
const t = ((key: string) => key) as TFunction;

beforeEach(() => {
  useApiMock.mockClear();
  fetchJsonMock.mockClear();
});

afterEach(() => {
  vi.useRealTimers();
  cleanup();
  configureEditorDraftDb(null);
});

describe("ChapterReader 编辑会话耐久性（R91/1729 号）", () => {
  it("恢复横幅：IndexedDB 有草稿（基线未变）→ offer 态恢复/丢弃按钮，恢复后内容生效", async () => {
    const records = new Map<string, unknown>();
    records.set("b1::1", {
      bookId: "b1",
      chapterNumber: 1,
      baseHash: fnv1a(chapterOne),
      draftContent: `${chapterOne}\n\n恢复的草稿段落。`,
      savedAt: 1,
    });
    configureEditorDraftDb(memoryDbFactory(records));

    const user = userEvent.setup();
    render(<ChapterReader bookId="b1" chapterNumber={1} nav={nav} theme="light" t={t} />);
    await user.click(await screen.findByText("reader.edit"));

    const banner = await screen.findByTestId("draft-restore-banner");
    expect(banner.textContent).toContain("reader.draftFound");
    expect(banner.textContent).not.toContain("reader.draftStale");

    await user.click(screen.getByTestId("draft-restore-accept"));
    await waitFor(() => {
      expect(screen.queryByTestId("draft-restore-banner")).toBeNull();
    });
    expect(editorTextarea().value).toContain("恢复的草稿段落。");
  });

  it("offer-stale 态：草稿基线 ≠ 当前章内容 → 提示比较文案", async () => {
    const records = new Map<string, unknown>();
    records.set("b1::1", {
      bookId: "b1",
      chapterNumber: 1,
      baseHash: "aaaa1111aaaa1111",
      draftContent: "旧基线上的草稿。",
      savedAt: 1,
    });
    configureEditorDraftDb(memoryDbFactory(records));

    const user = userEvent.setup();
    render(<ChapterReader bookId="b1" chapterNumber={1} nav={nav} theme="light" t={t} />);
    await user.click(await screen.findByText("reader.edit"));

    const banner = await screen.findByTestId("draft-restore-banner");
    expect(banner.textContent).toContain("reader.draftStale");
  });

  it("节流草稿：编辑后 2 秒自动写 IndexedDB（真计时器 2s 实窗）", async () => {
    const records = new Map<string, unknown>();
    configureEditorDraftDb(memoryDbFactory(records));

    const user = userEvent.setup();
    render(<ChapterReader bookId="b1" chapterNumber={1} nav={nav} theme="light" t={t} />);
    await user.click(await screen.findByText("reader.edit"));
    expect(records.size).toBe(0);

    fireEvent.change(editorTextarea(), { target: { value: `${chapterOne}新` } });
    await vi.waitFor(() => expect(records.size).toBe(1), { timeout: 8000 });

    const draft = records.get("b1::1") as { draftContent: string };
    expect(draft.draftContent).toContain("新");
  });

  it("409 基线冲突：横幅两按钮——载入服务器版本恢复基线", async () => {
    const user = userEvent.setup();
    render(<ChapterReader bookId="b1" chapterNumber={1} nav={nav} theme="light" t={t} />);
    await user.click(await screen.findByText("reader.edit"));

    fireEvent.change(editorTextarea(), { target: { value: `${chapterOne}我的编辑` } });
    await user.click(screen.getByText("book.save"));

    const banner = await screen.findByTestId("baseline-conflict-banner");
    expect(banner.textContent).toContain("reader.baselineConflict");

    await user.click(screen.getByTestId("baseline-load-server"));
    await waitFor(() => {
      expect(screen.queryByTestId("baseline-conflict-banner")).toBeNull();
    });
    expect(editorTextarea().value).toContain("（外部修改的段落）");
  });

  it("取消丢弃页内确认条：点取消回到编辑态（内容保留）", async () => {
    const user = userEvent.setup();
    render(<ChapterReader bookId="b1" chapterNumber={1} nav={nav} theme="light" t={t} />);
    await user.click(await screen.findByText("reader.edit"));

    fireEvent.change(editorTextarea(), { target: { value: `${chapterOne}一点修改` } });
    await user.click(screen.getByText("reader.preview"));

    expect(screen.getByTestId("discard-confirm-bar")).toBeTruthy();
    expect(editorTextarea().value).toContain("一点修改");

    await user.click(screen.getByTestId("discard-cancel"));
    expect(screen.queryByTestId("discard-confirm-bar")).toBeNull();
  });
  it("409 差异预览：toggle diff 展开收起（kind=added/removed 色标）", async () => {
    const user = userEvent.setup();
    render(<ChapterReader bookId="b1" chapterNumber={1} nav={nav} theme="light" t={t} />);
    await user.click(await screen.findByText("reader.edit"));
    fireEvent.change(editorTextarea(), { target: { value: `${chapterOne}\n\n新追加的段落。` } });
    await user.click(screen.getByText("book.save"));

    await screen.findByTestId("baseline-conflict-banner");
    expect(screen.queryByTestId("baseline-conflict-diff")).toBeNull();

    await user.click(screen.getByTestId("baseline-conflict-toggle-diff"));
    const diffBlock = screen.getByTestId("baseline-conflict-diff");
    expect(diffBlock.textContent).toContain("+");
    expect(diffBlock.textContent).toContain("新追加的段落");

    await user.click(screen.getByTestId("baseline-conflict-toggle-diff"));
    expect(screen.queryByTestId("baseline-conflict-diff")).toBeNull();
  });

  it("beforeunload 脏守卫：dirty 时注册 beforeunload 事件", async () => {
    let handlerRegistered = false;
    const origAdd = window.addEventListener;
    window.addEventListener = vi.fn((event: string, handler: unknown) => {
      if (event === "beforeunload") handlerRegistered = true;
    }) as typeof window.addEventListener;
    const user = userEvent.setup();
    render(<ChapterReader bookId="b1" chapterNumber={1} nav={nav} theme="light" t={t} />);
    await user.click(await screen.findByText("reader.edit"));
    fireEvent.change(editorTextarea(), { target: { value: `${chapterOne}改` } });
    expect(handlerRegistered).toBe(true);
    window.addEventListener = origAdd;
  });

  it("last-position：打开章时 localStorage 写入 bookId+chapterNumber", async () => {
    const user = userEvent.setup();
    render(<ChapterReader bookId="b1" chapterNumber={1} nav={nav} theme="light" t={t} />);
    await screen.findByText("reader.edit");
    const raw = localStorage.getItem("inkos:studio:last-position");
    expect(raw).toBeTruthy();
    const parsed = JSON.parse(raw ?? "{}") as { bookId: string; chapterNumber: number };
    expect(parsed.bookId).toBe("b1");
    expect(parsed.chapterNumber).toBe(1);
  });



});
