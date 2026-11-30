// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { BookOutdraftPanel, assembleBookHtml } from "./BookOutdraftPanel";
import { PAGE_CSS } from "@actalk/inkos-core/state/typography";
import { TOC_CSS } from "@actalk/inkos-core/state/export-draft-manifest";
import { validateOutdraftHtml } from "@actalk/inkos-core/state/footnotes";
import type { ExportDraftManifest } from "@actalk/inkos-core/state/export-draft-manifest";

/**
 * R96 批二（1741 号）：整书/按卷排版出稿面板契约面（mock fetch+引擎）——
 * manifest→TOC（卷前缀+锚点）→逐章正文拼装；按卷过滤；TOC 页码回填 CSS
 * 注入；TOC 标题转义（1004 注入防线）。
 */
const identityT = (key: string) => key;

const MANIFEST: ExportDraftManifest = {
  bookTitle: "风起之卷",
  volumes: [
    {
      volumeId: "v1",
      title: "第一卷",
      chapters: [
        { number: 1, title: "风起" },
        { number: 2, title: "灯下" },
      ],
    },
    {
      volumeId: "v2",
      title: "第二卷",
      chapters: [{ number: 3, title: "渡口" }],
    },
  ],
};

function mockFetch(manifest: unknown, bodies: ReadonlyArray<{ number: number; content: string }>) {
  return vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.includes("/export-manifest")) {
      return new Response(JSON.stringify(manifest), { status: 200 });
    }
    for (const body of bodies) {
      if (url.endsWith(`/chapters/${body.number}`)) {
        return new Response(
          JSON.stringify({ number: body.number, title: `题${body.number}`, content: body.content }),
          { status: 200 },
        );
      }
    }
    return new Response("{}", { status: 404 });
  });
}

describe("BookOutdraftPanel（R96 批二/1741 号）", () => {
  afterEach(() => cleanup());

  it("整书模式：TOC 注入（卷前缀锚点）+章锚 id+三样式注入（PAGE_CSS/TOC_CSS/string-set）", async () => {
    const fetchMock = mockFetch(MANIFEST, [
      { number: 1, content: "# 风起\n\n林动睁开双眼。" },
      { number: 2, content: "# 灯下\n\n墨迹未干。" },
      { number: 3, content: "# 渡口\n\n江声入夜。" },
    ]);
    vi.stubGlobal("fetch", fetchMock);
    const previewer = {
      preview: vi.fn(async () => ({ pages: [1] })),
    };
    render(<BookOutdraftPanel bookId="b1" t={identityT} previewer={previewer as never} />);
    await waitFor(() => {
      expect(previewer.preview).toHaveBeenCalled();
    });
    const [content, styles] = previewer.preview.mock.calls[0] as unknown as [string, string[]];
    expect(content).toContain('<nav class="toc"><h1 class="toc-title">book.outdraftToc</h1>');
    expect(content).toContain('href="#ch-1">第一卷 · 风起</a>');
    expect(content).toContain('href="#ch-3">第二卷 · 渡口</a>');
    expect(content).toContain('id="ch-1"');
    expect(content).toContain('id="ch-3"');
    expect(content).toContain('class="chapter chapter-start"');
    expect(styles).toContain(PAGE_CSS);
    // TOC_CSS 与 FOOTNOTE_CSS 在 extraCss 拼接串内一并注入（R96 批三/1743）
    expect(styles.some((style) => style.includes(TOC_CSS))).toBe(true);
    expect(styles.some((style) => style.includes("target-counter(attr(href url),page)"))).toBe(true);
    expect(styles.some((style) => style.includes("string-set:chapter-title"))).toBe(true);
    vi.unstubAllGlobals();
  });

  it("按卷过滤：切 v2 只拼该卷章（渡口，无灯下）", async () => {
    const fetchMock = mockFetch(MANIFEST, [
      { number: 1, content: "# 风起\n\n林动睁开双眼。" },
      { number: 2, content: "# 灯下\n\n墨迹未干。" },
      { number: 3, content: "# 渡口\n\n江声入夜。" },
    ]);
    vi.stubGlobal("fetch", fetchMock);
    const previewer = {
      preview: vi.fn(async () => ({ pages: [1] })),
    };
    render(<BookOutdraftPanel bookId="b1" t={identityT} previewer={previewer as never} />);
    await waitFor(() => {
      expect(previewer.preview).toHaveBeenCalledTimes(1);
    });
    const select = screen.getByTestId("book-outdraft-volume-select") as HTMLSelectElement;
    fireEvent.change(select, { target: { value: "v2" } });
    await waitFor(() => {
      expect(previewer.preview).toHaveBeenCalledTimes(2);
    });
    const lastCall = previewer.preview.mock.calls[1] as unknown as [string, string[]];
    expect(lastCall[0]).toContain("渡口");
    expect(lastCall[0]).not.toContain("灯下");
    vi.unstubAllGlobals();
  });

  it("manifest 拉取失败 → 错误提示（不白屏）", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("{}", { status: 500 })),
    );
    render(<BookOutdraftPanel bookId="b1" t={identityT} />);
    await waitFor(() => {
      expect(screen.getByTestId("book-outdraft-error")).toBeTruthy();
    });
    vi.unstubAllGlobals();
  });

  it("assembleBookHtml 纯函数：TOC 标题转义（1004 注入防线）", () => {
    const html = assembleBookHtml(
      { bookTitle: "书", volumes: [{ volumeId: null, title: null, chapters: [{ number: 1, title: "章" }] }] },
      new Map([[1, "<p>正文</p>"]]),
      '<script>"x"</script>',
    );
    expect(html).not.toContain("<script>");
    expect(html).toContain("&lt;script&gt;");
  });

  it("整书多章同名脚注隔离防 ID 碰撞 + 无双层包裹 + validateOutdraftHtml 零问题（1744）", async () => {
    const fetchMock = mockFetch(MANIFEST, [
      { number: 1, content: "# 风起\n\n一章正文[^1]。\n\n[^1]: 一章注" },
      { number: 2, content: "# 灯下\n\n二章正文[^1]。\n\n[^1]: 二章注" },
      { number: 3, content: "# 渡口\n\n三章无注。" },
    ]);
    vi.stubGlobal("fetch", fetchMock);
    const previewer = {
      preview: vi.fn(async () => ({ pages: [1, 2] })),
    };
    const { rerender } = render(
      <BookOutdraftPanel bookId="b1" t={(k) => k} previewer={previewer as never} />,
    );
    await waitFor(() => {
      expect(previewer.preview).toHaveBeenCalledTimes(1);
    });
    const [content] = previewer.preview.mock.calls[0] as unknown as [string, string[]];
    expect(content).not.toContain("outdraft-chapter");
    expect(content).toContain('href="#fn-ch-1-1"');
    expect(content).toContain('id="fn-ch-1-1"');
    expect(content).toContain('href="#fn-ch-2-1"');
    expect(content).toContain('id="fn-ch-2-1"');
    expect(validateOutdraftHtml(content)).toEqual([]);

    // 父组件 re-render 传入新函数引用 t 时，不应重拉任何章节
    const callsAfterFirstLoad = fetchMock.mock.calls.length;
    rerender(
      <BookOutdraftPanel bookId="b1" t={(k) => k} previewer={previewer as never} />,
    );
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(fetchMock.mock.calls.length).toBe(callsAfterFirstLoad);
    vi.unstubAllGlobals();
  });

  it("空书（0 章）展示空态提示而不卡加载中（1744）", async () => {
    vi.stubGlobal(
      "fetch",
      mockFetch({ bookTitle: "空书", volumes: [] }, []),
    );
    render(<BookOutdraftPanel bookId="empty" t={identityT} />);
    await waitFor(() => {
      expect(screen.getByTestId("book-outdraft-empty")).toBeTruthy();
    });
    vi.unstubAllGlobals();
  });
});
