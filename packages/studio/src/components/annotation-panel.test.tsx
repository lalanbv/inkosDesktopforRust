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
