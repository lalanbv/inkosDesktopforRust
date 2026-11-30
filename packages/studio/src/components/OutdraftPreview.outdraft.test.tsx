// @vitest-environment jsdom
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { OutdraftPreview, type PagedPreviewerLike } from "./OutdraftPreview";

/**
 * R96 批一（1740 号）：出稿预览组件契约面（mock 引擎注入——jsdom 无布局
 * 引擎）。断言：preview 收到章题段化 HTML+PAGE_CSS+string-set 规则；页数
 * 徽标；**必红语义**（施工图「去掉分页引擎，页码与页眉消失」）=引擎空转
 * 时不注入 CSS、无页盒标记。
 */
describe("OutdraftPreview（R96 批一/1740 号）", () => {
  afterEach(() => cleanup());

  const makePreviewer = (
    pages: ReadonlyArray<unknown> = [1, 2, 3],
  ): PagedPreviewerLike & { calls: Array<{ content: string; styles: string[] }> } => {
    const calls: Array<{ content: string; styles: string[] }> = [];
    return {
      calls,
      preview: vi.fn(async (content: string, styles: string[]) => {
        calls.push({ content, styles });
        return { pages };
      }),
    } as never;
  };

  it("注入引擎收到章题段化 HTML+PAGE_CSS+string-set；页数徽标渲染", async () => {
    const previewer = makePreviewer();
    render(
      <OutdraftPreview
        chapterTitle="第二章 灯下"
        html="<p>墨迹未干。</p>"
        previewer={previewer}
        t={(key) => key}
      />,
    );
    await waitFor(() => {
      expect(screen.getByTestId("outdraft-page-count").textContent).toBe(
        "3 reader.outdraftPageUnit",
      );
    });
    expect(previewer.calls).toHaveLength(1);
    const { content, styles } = previewer.calls[0];
    expect(content).toContain('<section class="outdraft-chapter chapter-start">');
    expect(content).toContain('<h1 class="chapter-title">第二章 灯下</h1>');
    expect(content).toContain("<p>墨迹未干。</p>");
    // PAGE_CSS 字节（出稿令牌真源派生——无引号 string(chapter-title) + 命名页绑定）
    expect(styles[0]).toContain("@page{size:A5;margin:18mm 15mm;");
    expect(styles[0]).toContain("@top-center{content:string(chapter-title)}");
    expect(styles[0]).toContain("@bottom-center{content:counter(page)}");
    expect(styles[0]).toContain(".chapter-start{page:chapter-start}");
    // 章题 string-set 配套规则（string(chapter-title) 引用源）
    expect(styles[1]).toContain("string-set:chapter-title content(text)");
  });

  it("chapterTitle 转义防 XSS + wrapChapter=false 不双层包裹（1744）", async () => {
    const previewer = makePreviewer([1]);
    const { rerender } = render(
      <OutdraftPreview
        chapterTitle='<img src=x onerror="alert(1)">'
        html="<p>文</p>"
        previewer={previewer}
        t={(key) => key}
      />,
    );
    await waitFor(() => expect(previewer.calls).toHaveLength(1));
    expect(previewer.calls[0].content).not.toContain("<img ");
    expect(previewer.calls[0].content).toContain("&lt;img src=x onerror=&quot;alert(1)&quot;&gt;");

    rerender(
      <OutdraftPreview
        chapterTitle="书名"
        html='<nav class="toc"></nav><section class="chapter"></section>'
        wrapChapter={false}
        previewer={previewer}
        t={(key) => key}
      />,
    );
    await waitFor(() => expect(previewer.calls).toHaveLength(2));
    expect(previewer.calls[1].content).not.toContain("outdraft-chapter");
    expect(previewer.calls[1].content.startsWith('<nav class="toc">')).toBe(true);
  });

  it("重渲染清空容器防页面叠加 + 从错误态恢复时复位 failed（1744）", async () => {
    let attempt = 0;
    const statefulPreviewer: PagedPreviewerLike = {
      preview: vi.fn(async (_content: string, _styles: string[], renderTo: HTMLElement) => {
        attempt += 1;
        if (attempt === 1) {
          throw new Error("transient boom");
        }
        const pageEl = document.createElement("div");
        pageEl.className = "pagedjs_page";
        renderTo.appendChild(pageEl);
        return { pages: [1] };
      }),
    };
    const { rerender } = render(
      <OutdraftPreview
        chapterTitle="章一"
        html="<p>一</p>"
        previewer={statefulPreviewer}
        t={(key) => key}
      />,
    );
    await waitFor(() => {
      expect(screen.getByText("reader.outdraftFailed")).toBeTruthy();
    });
    rerender(
      <OutdraftPreview
        chapterTitle="章二"
        html="<p>二</p>"
        previewer={statefulPreviewer}
        t={(key) => key}
      />,
    );
    await waitFor(() => {
      expect(screen.getByTestId("outdraft-page-count")).toBeTruthy();
    });
    expect(screen.queryByText("reader.outdraftFailed")).toBeNull();

    // 再次切内容：容器先被清空，不应叠加两份 pagedjs_page
    rerender(
      <OutdraftPreview
        chapterTitle="章三"
        html="<p>三</p>"
        previewer={statefulPreviewer}
        t={(key) => key}
      />,
    );
    await waitFor(() => {
      expect(statefulPreviewer.preview).toHaveBeenCalledTimes(3);
    });
    const container = screen.getByTestId("outdraft-container");
    expect(container.querySelectorAll(".pagedjs_page")).toHaveLength(1);
  });

  it("必红语义：引擎空转=无页码页眉（页数不渲染）", async () => {
    const dead: PagedPreviewerLike = {
      preview: vi.fn(async () => ({ pages: [] })),
    };
    render(
      <OutdraftPreview
        chapterTitle="章"
        html="<p>正文</p>"
        previewer={dead}
        t={(key) => key}
      />,
    );
    await waitFor(() => {
      expect(dead.preview).toHaveBeenCalled();
    });
    expect(screen.queryByTestId("outdraft-page-count")).toBeNull();
  });

  it("引擎抛错 → 失败提示（不白屏）", async () => {
    const boom: PagedPreviewerLike = {
      preview: vi.fn(async () => {
        throw new Error("layout failed");
      }),
    };
    render(
      <OutdraftPreview
        chapterTitle="章"
        html="<p>正文</p>"
        previewer={boom}
        t={(key) => key}
      />,
    );
    await waitFor(() => {
      expect(screen.getByText("reader.outdraftFailed")).toBeTruthy();
    });
  });
});
