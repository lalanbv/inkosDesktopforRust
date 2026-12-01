// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ExportPreviewCard } from "./ExportPreviewCard";

/**
 * R84 批二（1749 号）：导出预览卡合规开关与导出前主动声明提示交互测试——
 * 默认开关关不带参数；勾选后传 includeAiDisclosure=true；txt 带
 * X-Inkos-Ai-Disclosure 响应头时自动下载 `.ai-disclosure.json` 伴随清单。
 */
describe("ExportPreviewCard（R84 批二/1749 号）", () => {
  const originalCreateObjectURL = URL.createObjectURL;
  const originalRevokeObjectURL = URL.revokeObjectURL;

  beforeEach(() => {
    URL.createObjectURL = vi.fn(() => "blob:mock-url");
    URL.revokeObjectURL = vi.fn();
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    URL.createObjectURL = originalCreateObjectURL;
    URL.revokeObjectURL = originalRevokeObjectURL;
  });

  it("导出前主动声明提示常驻；默认关闭开关不传 includeAiDisclosure", async () => {
    const fetchMock = vi.fn(async () =>
      new Response("zip-bytes", {
        status: 200,
        headers: { "Content-Disposition": 'attachment; filename="b1.zip"' },
      }),
    );
    vi.stubGlobal("fetch", fetchMock);
    const clickSpy = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});

    render(<ExportPreviewCard bookId="b1" chapters={[{ number: 1, title: "起风" }]} />);
    expect(screen.getByTestId("export-ai-disclosure-hint")).toBeTruthy();
    const checkbox = screen.getByTestId("export-include-ai-disclosure") as HTMLInputElement;
    expect(checkbox.checked).toBe(false);

    fireEvent.click(screen.getByTestId("export-run"));
    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });
    const url = String((fetchMock.mock.calls[0] as unknown as [string])[0]);
    expect(url).not.toContain("includeAiDisclosure");
    expect(clickSpy).toHaveBeenCalledTimes(1);
  });

  it("勾选开关且选 txt 导出：传 includeAiDisclosure=true 并自动下载伴随清单", async () => {
    const companionJson = JSON.stringify({ label: "ai_assisted", chapterCount: 1 }, null, 2);
    const encoded = Buffer.from(companionJson, "utf-8").toString("base64");
    const fetchMock = vi.fn(async () =>
      new Response("纯文本正文", {
        status: 200,
        headers: {
          "Content-Disposition": 'attachment; filename="b1.txt"',
          "X-Inkos-Ai-Disclosure": encoded,
        },
      }),
    );
    vi.stubGlobal("fetch", fetchMock);
    const downloaded: string[] = [];
    vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (this: HTMLAnchorElement) {
      downloaded.push(this.download);
    });

    render(<ExportPreviewCard bookId="b1" chapters={[{ number: 1, title: "起风" }]} />);
    fireEvent.click(screen.getByRole("radio", { name: /纯文本|Plain text/ }));
    fireEvent.click(screen.getByTestId("export-include-ai-disclosure"));
    fireEvent.click(screen.getByTestId("export-run"));

    await waitFor(() => {
      expect(downloaded).toHaveLength(2);
    });
    const url = String((fetchMock.mock.calls[0] as unknown as [string])[0]);
    expect(url).toContain("format=txt");
    expect(url).toContain("includeAiDisclosure=true");
    expect(downloaded).toEqual(["b1.txt", "b1.txt.ai-disclosure.json"]);
  });
});
