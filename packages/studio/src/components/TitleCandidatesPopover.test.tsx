// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { TFunction } from "../hooks/use-i18n";
import { TitleCandidatesPopover, buildBookCreateTitleDraft } from "./TitleCandidatesPopover";

const fetchJsonMock = vi.hoisted(() => vi.fn());

vi.mock("../hooks/use-api", () => ({
  fetchJson: (path: string, init?: RequestInit) => fetchJsonMock(path, init),
}));

const identityT = ((key: string) => key) as TFunction;

describe("TitleCandidatesPopover (R118/1812)", () => {
  beforeEach(() => {
    fetchJsonMock.mockReset();
  });

  afterEach(() => {
    cleanup();
  });

  it("opens panel, loads genres, requests candidates, and selects a title", async () => {
    fetchJsonMock.mockImplementation(async (path: string, init?: RequestInit) => {
      if (path === "/genres") {
        return { genres: [{ id: "xuanhuan", name: "玄幻" }] };
      }
      if (path === "/books/title-candidates" && init?.method === "POST") {
        return {
          candidates: [
            { title: "烬火长明", positioning: "末世冷峻流，小人物点燃最后灯塔" },
            { title: "星海遗钟", positioning: "硬科幻文明考古悬疑" },
          ],
        };
      }
      throw new Error(`Unexpected request: ${path}`);
    });

    const onSelect = vi.fn();
    render(<TitleCandidatesPopover onSelectTitle={onSelect} t={identityT} isZh />);

    // 折叠态不预拉任何接口
    expect(fetchJsonMock).not.toHaveBeenCalled();

    fireEvent.click(screen.getByTestId("title-candidates-trigger"));
    expect(screen.getByTestId("title-candidates-panel")).toBeTruthy();

    await waitFor(() => {
      expect(screen.getByRole("option", { name: "玄幻" })).toBeTruthy();
    });

    const premiseInput = screen.getByTestId("title-candidates-premise");
    fireEvent.change(premiseInput, { target: { value: "落魄炼丹师得太初秘录" } });
    fireEvent.change(screen.getByTestId("title-candidates-genre"), { target: { value: "xuanhuan" } });
    fireEvent.click(screen.getByTestId("title-candidates-generate"));

    await waitFor(() => {
      expect(screen.getAllByTestId("title-candidate-item")).toHaveLength(2);
    });

    const postCall = fetchJsonMock.mock.calls.find(([p]) => p === "/books/title-candidates");
    expect(postCall).toBeTruthy();
    expect(JSON.parse(String((postCall![1] as RequestInit).body))).toEqual({
      premise: "落魄炼丹师得太初秘录",
      genreId: "xuanhuan",
      count: 10,
    });

    fireEvent.click(screen.getAllByTestId("title-candidate-item")[0]);
    expect(onSelect).toHaveBeenCalledWith("烬火长明", "末世冷峻流，小人物点燃最后灯塔");
    expect(screen.queryByTestId("title-candidates-panel")).toBeNull();
  });

  it("localizes LLM configuration errors when generation fails", async () => {
    fetchJsonMock.mockImplementation(async (path: string) => {
      if (path === "/genres") return { genres: [] };
      if (path === "/books/title-candidates") {
        throw new Error(
          "Studio LLM API key not set. Open Studio services and save an API key for the selected service.",
        );
      }
      throw new Error(`Unexpected request: ${path}`);
    });

    render(
      <TitleCandidatesPopover
        onSelectTitle={vi.fn()}
        initialPremise="太空歌剧"
        t={identityT}
        isZh
      />,
    );

    fireEvent.click(screen.getByTestId("title-candidates-trigger"));
    fireEvent.click(screen.getByTestId("title-candidates-generate"));

    await waitFor(() => {
      const alert = screen.getByTestId("title-candidates-error");
      expect(alert.textContent).toContain("模型配置");
    });
  });

  it("escapes quotes and braces when building book-create draft prompt", () => {
    const zh = buildBookCreateTitleDraft('黑铁"{纪元}"', "硬核设定", "", true);
    expect(zh).toContain('《黑铁\\"\\{纪元\\}\\"》');
    expect(zh).toContain("硬核设定");

    const enWithExisting = buildBookCreateTitleDraft("Iron {Wake}", "Frontier epic", "Protagonist is a courier", false);
    expect(enWithExisting).toContain('Title: "Iron \\{Wake\\}" (Frontier epic)');
    expect(enWithExisting).toContain("Protagonist is a courier");
  });

  it("syncs premise when initialPremise changes while closed and resets state across key change (1813 D3)", async () => {
    fetchJsonMock.mockImplementation(async (path: string) => {
      if (path === "/genres") return { genres: [] };
      if (path === "/books/title-candidates") {
        return { candidates: [{ title: "旧书候选", positioning: "旧书定位" }] };
      }
      throw new Error(`Unexpected request: ${path}`);
    });

    const { rerender } = render(
      <TitleCandidatesPopover
        key="book-a"
        onSelectTitle={vi.fn()}
        initialPremise="前提甲"
        t={identityT}
        isZh
      />,
    );

    // 面板处于关闭态，外部前提变化后再点开应同步到最新前提
    rerender(
      <TitleCandidatesPopover
        key="book-a"
        onSelectTitle={vi.fn()}
        initialPremise="前提乙"
        t={identityT}
        isZh
      />,
    );
    fireEvent.click(screen.getByTestId("title-candidates-trigger"));
    expect((screen.getByTestId("title-candidates-premise") as HTMLTextAreaElement).value).toBe("前提乙");

    // 生成候选后切书（key 变化），旧候选列表必须彻底清零且前提重置为新书
    fireEvent.click(screen.getByTestId("title-candidates-generate"));
    await waitFor(() => {
      expect(screen.getAllByTestId("title-candidate-item")).toHaveLength(1);
    });

    rerender(
      <TitleCandidatesPopover
        key="book-b"
        onSelectTitle={vi.fn()}
        initialPremise="书B前提"
        t={identityT}
        isZh
      />,
    );
    expect(screen.queryByTestId("title-candidates-panel")).toBeNull();
    fireEvent.click(screen.getByTestId("title-candidates-trigger"));
    expect((screen.getByTestId("title-candidates-premise") as HTMLTextAreaElement).value).toBe("书B前提");
    expect(screen.queryByTestId("title-candidates-list")).toBeNull();
  });

  it("aborts in-flight generation on Escape, ignores double-click/re-entry, and retries failed genres (1814 E3)", async () => {
    let genreAttempts = 0;
    let capturedSignal: AbortSignal | undefined;
    let postCalls = 0;

    fetchJsonMock.mockImplementation((path: string, init?: RequestInit) => {
      if (path === "/genres") {
        genreAttempts += 1;
        if (genreAttempts === 1) return Promise.reject(new Error("transient network error"));
        return Promise.resolve({ genres: [{ id: "scifi", name: "科幻" }] });
      }
      if (path === "/books/title-candidates") {
        postCalls += 1;
        capturedSignal = init?.signal ?? undefined;
        return new Promise((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => {
            const err = new Error("The operation was aborted");
            err.name = "AbortError";
            reject(err);
          });
        });
      }
      return Promise.reject(new Error(`Unexpected: ${path}`));
    });

    render(<TitleCandidatesPopover onSelectTitle={vi.fn()} initialPremise="星际史诗" t={identityT} isZh />);

    // 第 1 次打开：/genres 失败不得锁死
    fireEvent.click(screen.getByTestId("title-candidates-trigger"));
    await waitFor(() => expect(genreAttempts).toBe(1));
    // 关闭再重开：/genres 自动重试恢复
    fireEvent.keyDown(document, { key: "Escape" });
    expect(screen.queryByTestId("title-candidates-panel")).toBeNull();

    fireEvent.click(screen.getByTestId("title-candidates-trigger"));
    await waitFor(() => expect(screen.getByRole("option", { name: "科幻" })).toBeTruthy());
    expect(genreAttempts).toBe(2);

    // 双击 detail=2 吞没不发请求
    const btn = screen.getByTestId("title-candidates-generate");
    fireEvent.click(btn, { detail: 2 });
    expect(postCalls).toBe(0);

    // 正常单击发出请求，同帧第二次同步单击被 ref 互斥拦截
    fireEvent.click(btn, { detail: 1 });
    fireEvent.click(btn, { detail: 1 });
    expect(postCalls).toBe(1);
    expect(capturedSignal).toBeDefined();
    expect(capturedSignal!.aborted).toBe(false);

    // 按 Escape 关闭面板 → 立即 abort 在途 fetch 且不弹误报错误
    fireEvent.keyDown(document, { key: "Escape" });
    expect(capturedSignal!.aborted).toBe(true);
    expect(screen.queryByTestId("title-candidates-panel")).toBeNull();
  });

  it("replaces previous title line idempotently when selecting multiple candidates in sequence (1814 E4)", () => {
    const first = buildBookCreateTitleDraft("烬火长明", "末世废土", "", true);
    const second = buildBookCreateTitleDraft("星海遗钟", "文明考古", first, true);
    expect(second).toBe("请帮我创建一本新书，书名：《星海遗钟》（文明考古）");
    expect(second).not.toContain("烬火长明");

    const withPremise1 = buildBookCreateTitleDraft("烬火长明", "末世废土", "主角是失明灯塔守望者", true);
    const withPremise2 = buildBookCreateTitleDraft("星海遗钟", "文明考古", withPremise1, true);
    expect(withPremise2).toBe("书名：《星海遗钟》（文明考古）\n主角是失明灯塔守望者");
    expect(withPremise2).not.toContain("烬火长明");
  });

  it("preserves user-typed premise across close/reopen when external prop did not change, and ignores IME Escape (1815 F1/F2)", async () => {
    fetchJsonMock.mockResolvedValue({ genres: [{ id: "xuanhuan", name: "玄幻" }] });
    render(<TitleCandidatesPopover onSelectTitle={vi.fn()} initialPremise="" t={identityT} isZh />);

    // 打开输入前提与题材
    fireEvent.click(screen.getByTestId("title-candidates-trigger"));
    await waitFor(() => expect(screen.getByRole("option", { name: "玄幻" })).toBeTruthy());
    fireEvent.change(screen.getByTestId("title-candidates-premise"), { target: { value: "用户在浮层手打的前提" } });
    fireEvent.change(screen.getByTestId("title-candidates-genre"), { target: { value: "xuanhuan" } });

    // F2：IME 组合期按 Escape 不得关闭浮层
    fireEvent.keyDown(document, { key: "Escape", isComposing: true });
    expect(screen.getByTestId("title-candidates-panel")).toBeTruthy();

    // F1：非组合期按 Escape 关闭后再重开（外部 initialPremise 未变），手打前提与题材必须保留
    fireEvent.keyDown(document, { key: "Escape", isComposing: false });
    expect(screen.queryByTestId("title-candidates-panel")).toBeNull();

    fireEvent.click(screen.getByTestId("title-candidates-trigger"));
    expect((screen.getByTestId("title-candidates-premise") as HTMLTextAreaElement).value).toBe("用户在浮层手打的前提");
    expect((screen.getByTestId("title-candidates-genre") as HTMLSelectElement).value).toBe("xuanhuan");
  });
});
