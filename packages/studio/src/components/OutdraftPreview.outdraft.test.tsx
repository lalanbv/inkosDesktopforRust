// @vitest-environment jsdom
import { StrictMode } from "react";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { OutdraftPreview, toPagedStylesheets, type PagedPreviewerLike } from "./OutdraftPreview";

/**
 * R96 批一（1740 号）：出稿预览组件契约面（mock 引擎注入——jsdom 无布局
 * 引擎）。断言：preview 收到章题段化 HTML+PAGE_CSS+string-set 规则；页数
 * 徽标；**必红语义**（施工图「去掉分页引擎，页码与页眉消失」）=引擎空转
 * 时不注入 CSS、无页盒标记。
 *
 * 1745 号收敛备案（同号同域撞车——两侧测试合并）：①Paged.js 实参形态
 * 适配（字符串=URL，CSS 文本须单键对象）②重跑不叠层/产物释放（游离残留
 * 树=布局中途 destroy 摘不掉的形态）③章题转义+wrapChapter 整书防双层包
 * 裹（并行会话 F2）④迟到运行不展示且立即释放 ⑤StrictMode 单次分页+防
 * 抖合并。真引擎的渲染效果（A5/页码/页眉/章首页隐藏）由
 * e2e/reader-outdraft.spec.ts 钉定——mock 只能证明「传了什么」。
 */
interface MockResult {
  pages: ReadonlyArray<unknown>;
  destroy: () => void;
}

function makePreviewer(pages: ReadonlyArray<unknown> = [1, 2, 3]) {
  const calls: Array<{ content: string; styles: string[]; container: HTMLElement }> = [];
  const results: MockResult[] = [];
  const previewer: PagedPreviewerLike = {
    preview: vi.fn(async (content: string, styles: string[], container: HTMLElement) => {
      calls.push({ content, styles, container });
      // 与真引擎同形：每次 preview 往容器追加一棵新页树
      const pagesArea = document.createElement("div");
      pagesArea.className = "pagedjs_pages";
      container.appendChild(pagesArea);
      const result: MockResult = { pages, destroy: vi.fn((): void => pagesArea.remove()) };
      results.push(result);
      return result;
    }),
  };
  return { previewer, calls, results };
}

const containerOf = () => screen.getByTestId("outdraft-container");

describe("OutdraftPreview（R96 批一/1740 号）", () => {
  afterEach(() => cleanup());

  it("注入引擎收到章题段化 HTML+PAGE_CSS+string-set；页数徽标渲染", async () => {
    const { previewer, calls } = makePreviewer();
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
    expect(calls).toHaveLength(1);
    const { content, styles } = calls[0];
    expect(content).toContain('<section class="outdraft-chapter chapter-start">');
    expect(content).toContain('<h1 class="chapter-title">第二章 灯下</h1>');
    expect(content).toContain("<p>墨迹未干。</p>");
    // PAGE_CSS 字节（出稿令牌真源派生——页码页眉 CSS 注入面）
    expect(styles[0]).toContain("@page{size:A5;margin:18mm 15mm;");
    expect(styles[0]).toContain("@top-center{content:string(chapter-title)}");
    expect(styles[0]).toContain("@bottom-center{content:counter(page)}");
    expect(styles[0]).toContain("@page chapter-start:first{");
    // 章题 string-set 配套规则（string(chapter-title) 引用源）+ 章容器承载命
    // 名页（PAGE_CSS 的 @page chapter-start:first 需要元素带 page:chapter-start
    // 才生效；页名落章容器不落 h1——needsPageBreak 相邻页名一变即强制分页）
    expect(styles[1]).toContain("string-set:chapter-title content(text)");
    expect(styles[1]).toContain(".outdraft-chapter,.chapter{page:chapter-start}");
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

  it("引擎抛错 → 失败提示（不白屏）；再次成功后提示清除", async () => {
    let fail = true;
    const flaky: PagedPreviewerLike = {
      preview: vi.fn(async () => {
        if (fail) throw new Error("layout failed");
        return { pages: [1] };
      }),
    };
    const { rerender } = render(
      <OutdraftPreview chapterTitle="章" html="<p>正文</p>" previewer={flaky} t={(key) => key} />,
    );
    await waitFor(() => {
      expect(screen.getByText("reader.outdraftFailed")).toBeTruthy();
    });
    fail = false;
    rerender(
      <OutdraftPreview chapterTitle="章二" html="<p>正文</p>" previewer={flaky} t={(key) => key} />,
    );
    await waitFor(() => {
      expect(screen.getByTestId("outdraft-page-count").textContent).toBe("1 reader.outdraftPageUnit");
    });
    expect(screen.queryByText("reader.outdraftFailed")).toBeNull();
  });

  // 1745 号：Paged.js `Polisher.add` 把字符串实参当样式表 URL 去 fetch——CSS
  // 文本直接传字符串=样式从未生效（真 Chromium 实测页面停在 Letter/1in）。
  // 契约面（styles=CSS 文本数组）不变，实参形态在真引擎适配点转换。
  it("toPagedStylesheets：CSS 文本→Paged.js 单键对象实参（保序、每项一键）", () => {
    const sheets = toPagedStylesheets(["@page{size:A5}", "h1{string-set:x content(text)}"]);
    expect(sheets).toHaveLength(2);
    for (const sheet of sheets) {
      expect(typeof sheet).toBe("object");
      expect(Object.keys(sheet)).toHaveLength(1);
      for (const value of Object.values(sheet)) expect(typeof value).toBe("string");
    }
    expect(Object.values(sheets[0])[0]).toBe("@page{size:A5}");
    expect(Object.values(sheets[1])[0]).toBe("h1{string-set:x content(text)}");
    expect(Object.keys(sheets[0])[0]).not.toBe(Object.keys(sheets[1])[0]);
    expect(sheets.every((sheet) => !Object.keys(sheet)[0].startsWith("@"))).toBe(true);
  });

  // 1745 号：每次 preview 都追加一棵新页树；旧形态不清容器、被取代的运行
  // 完成后输出照样落盘（StrictMode 双跑必现=预览叠两层）。容器清空必须在
  // 每轮起跑无条件执行——引擎侧 destroy 在布局中途被调时摘不掉仍在追加的
  // 树（真 Chromium 实测），故植入一棵「游离残留树」钉该语义：mock 的
  // destroy 是良性的，只靠 destroy 断言观测不到 replaceChildren 缺失。
  it("重跑不叠层：容器只保留当前渲染；被取代/卸载的产物都被 destroy", async () => {
    const { previewer, calls, results } = makePreviewer([1, 2]);
    const { rerender, unmount } = render(
      <OutdraftPreview chapterTitle="甲" html="<p>一</p>" previewer={previewer} t={(key) => key} />,
    );
    await waitFor(() => expect(calls).toHaveLength(1));
    await waitFor(() => expect(containerOf().querySelectorAll(".pagedjs_pages")).toHaveLength(1));
    // 模拟「被中断布局的残留页树」：引擎 destroy 摘不掉的形态
    const stray = document.createElement("div");
    stray.className = "pagedjs_pages";
    containerOf().appendChild(stray);
    rerender(
      <OutdraftPreview chapterTitle="乙" html="<p>二</p>" previewer={previewer} t={(key) => key} />,
    );
    await waitFor(() => expect(calls).toHaveLength(2));
    expect(containerOf().querySelectorAll(".pagedjs_pages")).toHaveLength(1);
    expect(results[0].destroy).toHaveBeenCalledTimes(1);
    expect(results[1].destroy).not.toHaveBeenCalled();
    unmount();
    expect(results[1].destroy).toHaveBeenCalledTimes(1);
    expect(calls[1].content).toContain("乙");
  });

  // 1745 号：被取代的运行**迟到完成**时（重排已启动后才 resolve）不得展示、
  // 不得触碰容器，且必须立即释放（disposed 守卫 + destroy 双语义）。
  it("迟到的运行：被取代后完成不展示徽标且立即 destroy", async () => {
    const slowDestroy = vi.fn((): void => {});
    let resolveSlow!: (result: { pages: ReadonlyArray<unknown>; destroy: () => void }) => void;
    const slow: PagedPreviewerLike = {
      preview: vi.fn(
        (): Promise<{ pages: ReadonlyArray<unknown>; destroy?: () => void }> =>
          new Promise((resolve) => {
            resolveSlow = resolve;
          }),
      ),
    };
    const fast: MockResult = { pages: [1], destroy: vi.fn((): void => {}) };
    const previewer: PagedPreviewerLike = {
      preview: vi.fn((content: string) =>
        content.includes("甲") ? slow.preview(content, [], containerOf()) : Promise.resolve(fast),
      ),
    };
    const { rerender } = render(
      <OutdraftPreview chapterTitle="甲" html="<p>一</p>" previewer={previewer} t={(key) => key} />,
    );
    await waitFor(() => expect(slow.preview).toHaveBeenCalled());
    rerender(
      <OutdraftPreview chapterTitle="乙" html="<p>二</p>" previewer={previewer} t={(key) => key} />,
    );
    await waitFor(() => {
      expect(screen.getByTestId("outdraft-page-count").textContent).toBe("1 reader.outdraftPageUnit");
    });
    // 慢运行此刻才完成：不得改写徽标（乙 的 1 页保持），且立即释放
    resolveSlow({ pages: [1, 2, 3], destroy: slowDestroy });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(screen.getByTestId("outdraft-page-count").textContent).toBe("1 reader.outdraftPageUnit");
    expect(slowDestroy).toHaveBeenCalledTimes(1);
    expect(fast.destroy).not.toHaveBeenCalled();
  });

  it("StrictMode 双跑只分页一次；快速连变更合并为一次重排", async () => {
    const { previewer, calls } = makePreviewer([1]);
    const { rerender } = render(
      <StrictMode>
        <OutdraftPreview chapterTitle="初" html="<p>0</p>" previewer={previewer} t={(key) => key} />
      </StrictMode>,
    );
    await waitFor(() => expect(calls).toHaveLength(1));
    for (const index of [1, 2, 3, 4, 5]) {
      rerender(
        <StrictMode>
          <OutdraftPreview chapterTitle={`改${index}`} html="<p>0</p>" previewer={previewer} t={(key) => key} />
        </StrictMode>,
      );
    }
    await waitFor(() => expect(calls).toHaveLength(2));
    // 防抖窗口过后仍是 2 次（5 次连变更合并）
    await new Promise((resolve) => setTimeout(resolve, 450));
    expect(calls).toHaveLength(2);
    expect(calls[1].content).toContain("改5");
  });

  // 1745 号：章节标题来自书的章节索引（用户/导入内容）。Paged.js 把拼好的
  // HTML 字符串解析后插入文档——裸拼的标题若含带 onerror 的标签即存储型
  // XSS（桌面 WebView 拥有完整 Tauri IPC 权限、未启用 CSP）。标题必须与
  // 正文一样转义（含引号形态——并行会话 F2 的加宽转义）。
  it("章节标题按文本转义——含标签/事件属性的标题不得以元素形态进入分页内容", async () => {
    const { previewer, calls } = makePreviewer([1]);
    const hostile = `<img src=x onerror="alert(1)">`;
    render(
      <OutdraftPreview chapterTitle={hostile} html="<p>正文</p>" previewer={previewer} t={(key) => key} />,
    );
    await waitFor(() => {
      expect(calls).toHaveLength(1);
    });
    const { content } = calls[0];
    // 标题里不含标签起始形态（`<img` 被转义成文本 `&lt;img`），引号转义为实体
    expect(content).not.toContain("<img ");
    expect(content).toContain('&lt;img src=x onerror=&quot;alert(1)&quot;&gt;');
    // 解析后 h1 内只有文本节点（jsdom 解析同一字符串——与 Paged.js 的解析面同形）
    const parsed = new DOMParser().parseFromString(content, "text/html");
    const title = parsed.querySelector("h1.chapter-title");
    expect(title).not.toBeNull();
    expect(title!.children).toHaveLength(0);
    expect(title!.textContent).toBe(hostile);
    // 正文 html 是调用方已转义的输入面，原样保留
    expect(content).toContain("<p>正文</p>");
  });

  // 1745 号（并行会话 F2 移植）：wrapChapter=false=整书模式——html 已含 TOC
  // 与章 section，组件不得再包一层（防双层包裹与页眉 string-set 污染）。
  it("wrapChapter=false：整书模式不双层包裹，内容原样进引擎", async () => {
    const { previewer, calls } = makePreviewer([1]);
    render(
      <OutdraftPreview
        chapterTitle="书名"
        html='<nav class="toc"></nav><section class="chapter chapter-start"></section>'
        wrapChapter={false}
        previewer={previewer}
        t={(key) => key}
      />,
    );
    await waitFor(() => expect(calls).toHaveLength(1));
    expect(calls[0].content).not.toContain("outdraft-chapter");
    expect(calls[0].content.startsWith('<nav class="toc">')).toBe(true);
    // 帧面规则仍然注入（整书章 section 的 .chapter 类承载命名页）
    expect(calls[0].styles[1]).toContain(".outdraft-chapter,.chapter{page:chapter-start}");
  });

  // 1745 号（并行会话 F6 移植）：首跑抛错进入失败态后，后续成功轮必须复位
  // failed 并正常出徽标；再切内容时容器先清空不叠加。
  it("失败态复位：错误→成功轮清提示出徽标，再切内容容器不叠加", async () => {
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
      <OutdraftPreview chapterTitle="章一" html="<p>一</p>" previewer={statefulPreviewer} t={(key) => key} />,
    );
    await waitFor(() => {
      expect(screen.getByText("reader.outdraftFailed")).toBeTruthy();
    });
    rerender(
      <OutdraftPreview chapterTitle="章二" html="<p>二</p>" previewer={statefulPreviewer} t={(key) => key} />,
    );
    await waitFor(() => {
      expect(screen.getByTestId("outdraft-page-count")).toBeTruthy();
    });
    expect(screen.queryByText("reader.outdraftFailed")).toBeNull();
    // 再次切内容：容器先被清空，不应叠加两份 pagedjs_page
    rerender(
      <OutdraftPreview chapterTitle="章三" html="<p>三</p>" previewer={statefulPreviewer} t={(key) => key} />,
    );
    await waitFor(() => {
      expect(statefulPreviewer.preview).toHaveBeenCalledTimes(3);
    });
    const container = screen.getByTestId("outdraft-container");
    expect(container.querySelectorAll(".pagedjs_page")).toHaveLength(1);
  });
});
