// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SelectiveDiffReview } from "./SelectiveDiffReview";

/**
 * R83（1751 号）：修订逐块采纳面板交互——采一块拒一块后的成稿等于期望
 * （v13 施工图验收面）；全采=新稿、全拒=旧稿；冻结词告警与粒度切换。
 */
describe("SelectiveDiffReview（R83/1751 号）", () => {
  afterEach(() => cleanup());

  const identityT = (key: string) => key;

  it("采一块拒一块：成稿=期望混合稿，粒度=line", () => {
    const onApply = vi.fn();
    // JSX 属性串中 `\n` 是字面反斜杠+n（JSX 属性无 JS 转义语义）——
    // 多行夹具必须走大括号 JS 字符串表达式。
    render(
      <SelectiveDiffReview
        oldText={"头\n旧一\n尾一\n旧二\n尾二\n"}
        newText={"头\n新一\n尾一\n新二\n尾二\n"}
        onApply={onApply}
        t={identityT}
      />,
    );
    expect(screen.getByTestId("selective-diff-block-0")).toBeTruthy();
    expect(screen.getByTestId("selective-diff-block-1")).toBeTruthy();
    fireEvent.click(screen.getByTestId("selective-diff-accept-0"));
    fireEvent.click(screen.getByTestId("selective-diff-reject-1"));
    fireEvent.click(screen.getByTestId("selective-diff-apply"));
    expect(onApply).toHaveBeenCalledWith("头\n新一\n尾一\n旧二\n尾二\n", []);
  });

  it("全采=新稿，全拒=旧稿；冻结词触警后仍可照常合并", () => {
    const onApply = vi.fn();
    const { rerender } = render(
      <SelectiveDiffReview
        oldText="碎镜钥匙躺在匣中。他叹了口气。"
        newText="银匙躺在匣中。他叹了口气。"
        frozenTerms={["碎镜钥匙", "银匙"]}
        mode="sentence"
        onApply={onApply}
        t={identityT}
      />,
    );
    expect(screen.getByTestId("selective-diff-frozen-warning").textContent).toContain(
      "碎镜钥匙",
    );
    fireEvent.click(screen.getByTestId("selective-diff-accept-all"));
    fireEvent.click(screen.getByTestId("selective-diff-apply"));
    expect(onApply).toHaveBeenCalledWith("银匙躺在匣中。他叹了口气。", ["碎镜钥匙", "银匙"]);

    onApply.mockClear();
    rerender(
      <SelectiveDiffReview
        oldText="碎镜钥匙躺在匣中。他叹了口气。"
        newText="银匙躺在匣中。他叹了口气。"
        frozenTerms={[]}
        mode="sentence"
        onApply={onApply}
        t={identityT}
      />,
    );
    fireEvent.click(screen.getByTestId("selective-diff-reject-all"));
    fireEvent.click(screen.getByTestId("selective-diff-apply"));
    expect(onApply).toHaveBeenCalledWith("碎镜钥匙躺在匣中。他叹了口气。", []);
    expect(screen.queryByTestId("selective-diff-frozen-warning")).toBeNull();
  });

  it("粒度切换 line→sentence：决策清空、句级块呈现", () => {
    const onModeChange = vi.fn();
    render(
      <SelectiveDiffReview
        oldText={"段一行\n段二行\n"}
        newText={"段一行改\n段二行\n"}
        mode="line"
        onModeChange={onModeChange}
        onApply={() => {}}
        t={identityT}
      />,
    );
    fireEvent.change(screen.getByTestId("selective-diff-mode"), {
      target: { value: "sentence" },
    });
    expect(onModeChange).toHaveBeenCalledWith("sentence");
    // 句读粒度下无换行切分：整段单句=单变更块
    expect(screen.getByTestId("selective-diff-block-0").textContent).toContain("段一行");
    expect(screen.getByTestId("selective-diff-block-0").textContent).toContain("段一行改");
  });
});
