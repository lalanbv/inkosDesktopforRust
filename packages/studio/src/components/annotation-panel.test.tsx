// @vitest-environment jsdom
// （文件级环境：候选区交互用例需 jsdom；renderToString 静态用例在 jsdom 下
// 同样可用。）
import { describe, expect, it, vi } from "vitest";
import { renderToString } from "react-dom/server";
import { AnnotationPanel, selectionAnchor } from "./AnnotationPanel";

vi.mock("../hooks/use-api", () => ({
  fetchJson: vi.fn().mockResolvedValue({ revision: 0, items: [], staleCount: 0 }),
}));
const t = (key: string) => key;
const noop = () => undefined;

const CONTENT = "# 第1章 风起\n\n林动睁开双眼。";

describe("selectionAnchor（R103 批一划选截取）", () => {
  it("截取引文与前后文各 200 码点 + UTF-16 位置", () => {
    const anchor = selectionAnchor(CONTENT, 10, 16);
    expect(anchor).toEqual({
      quote: "林动睁开双眼",
      prefix: "# 第1章 风起\n\n",
      suffix: "。",
      start: 10,
      end: 16,
    });
  });

  it("空选区/越界 → null", () => {
    expect(selectionAnchor(CONTENT, 5, 5)).toBeNull();
    expect(selectionAnchor(CONTENT, 8, 3)).toBeNull();
    expect(selectionAnchor(CONTENT, -1, 4)).toBeNull();
    expect(selectionAnchor(CONTENT, 0, CONTENT.length + 1)).toBeNull();
  });

  it("前后文超 200 码点被截断", () => {
    const long = "前".repeat(300) + "目标句" + "后".repeat(300);
    const anchor = selectionAnchor(long, 300, 303);
    expect(anchor!.quote).toBe("目标句");
    expect(anchor!.prefix.length).toBe(200);
    expect(anchor!.suffix.length).toBe(200);
    expect(anchor!.prefix.endsWith("前前前")).toBe(true);
    expect(anchor!.suffix.startsWith("后后后")).toBe(true);
  });
});

describe("AnnotationPanel 渲染（编辑态侧栏）", () => {
  it("空态显示空文案", () => {
    const html = renderToString(
      <AnnotationPanel
        bookId="b1"
        chapterNumber={1}
        selection={null}
        onSelectionConsumed={noop}
        onLocate={noop}
        onContentReplaced={noop}
        onNotice={noop}
        t={t}
      />,
    );
    expect(html).toContain('data-testid="annotation-panel"');
    expect(html).toContain('data-testid="annotation-empty"');
    expect(html).toContain("annotations.empty");
  });

  it("划选在场 → 创建表单（引文预览 + 输入 + 保存）", () => {
    const html = renderToString(
      <AnnotationPanel
        bookId="b1"
        chapterNumber={1}
        selection={selectionAnchor(CONTENT, 10, 16)}
        onSelectionConsumed={noop}
        onLocate={noop}
        onContentReplaced={noop}
        onNotice={noop}
        t={t}
      />,
    );
    expect(html).toContain('data-testid="annotation-create-form"');
    expect(html).toContain('data-testid="annotation-content-input"');
    expect(html).toContain('data-testid="annotation-submit"');
    expect(html).toContain("林动睁开双眼");
  });
});

/**
 * R103 批二/1802 号：统一修改候选区交互——候选加载呈现（find→replace 预览
 * + 采纳/忽略）、采纳成功回调 onContentReplaced 以服务端盘上正文刷新编辑器。
 */
describe("AnnotationPanel 候选区（R103 批二）", () => {
  it("候选呈现与采纳回调", async () => {
    const { fetchJson } = await import("../hooks/use-api");
    const replaced = "# 第1章 风起\n\n林动猛然睁开双眼。\n";
    const mocked = fetchJson as ReturnType<typeof vi.fn>;
    mocked.mockImplementation((url: string, options?: { method?: string }) => {
      if (url.endsWith("/adopt") && options?.method === "POST") {
        return Promise.resolve({ ok: true, content: replaced });
      }
      if (url.endsWith("/annotations/candidates")) {
        return Promise.resolve({
          revision: 1,
          basedOnHash: "0123456789abcdef",
          contentStale: false,
          blocks: [
            {
              annotationId: "a-000001",
              summary: "开场节奏放缓一拍",
              find: "林动睁开双眼",
              replace: "林动猛然睁开双眼",
              findStart: 10,
              findEnd: 16,
              status: "pending",
            },
          ],
        });
      }
      return Promise.resolve({ revision: 1, items: [], staleCount: 0 });
    });
    const { cleanup, fireEvent, render, screen } = await import("@testing-library/react");
    const onContentReplaced = vi.fn();
    render(
      <AnnotationPanel
        bookId="b1"
        chapterNumber={1}
        selection={null}
        onSelectionConsumed={noop}
        onLocate={noop}
        onContentReplaced={onContentReplaced}
        onNotice={noop}
        t={t}
      />,
    );
    expect(await screen.findByTestId("annotation-candidates")).toBeTruthy();
    expect(screen.getByTestId("annotation-candidate-a-000001")).toBeTruthy();
    expect(screen.getByText("− 林动睁开双眼").textContent).toContain("林动睁开双眼");
    expect(screen.getByText("+ 林动猛然睁开双眼")).toBeTruthy();
    fireEvent.click(screen.getByTestId("annotation-adopt-a-000001"));
    await vi.waitFor(() => {
      expect(onContentReplaced).toHaveBeenCalledWith(replaced);
    });
    cleanup();
    mocked.mockReset();
  });
});
