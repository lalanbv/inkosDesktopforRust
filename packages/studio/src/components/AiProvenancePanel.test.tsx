// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AiProvenanceReport } from "@actalk/inkos-core/state/ai-provenance";
import { AiProvenancePanel, formatRatioPercent } from "./AiProvenancePanel";

const fetchJsonMock = vi.hoisted(() => vi.fn());

vi.mock("../hooks/use-api", () => ({
  fetchJson: (path: string) => fetchJsonMock(path),
}));

const identityT = (key: string) => key;

const SAMPLE_REPORT: AiProvenanceReport = {
  bookTitle: "人机共写",
  methodology: "version-source-attribution-v1",
  disclaimer:
    "Estimated from chapter version source metadata; informational only and not legal advice.",
  disclosureLabel: "ai_assisted",
  summary: {
    totalChapters: 2,
    attributedChapters: 2,
    humanOnlyChapters: 1,
    aiAssistedChapters: 1,
    aiGeneratedChapters: 0,
    unknownChapters: 0,
    aiVersionEvents: 2,
    manualVersionEvents: 2,
    neutralVersionEvents: 0,
    estimatedAiRatio: 0.5,
    estimatedAiWordRatio: 0.1667,
  },
  chapters: [
    {
      number: 1,
      title: "山门",
      wordCount: 3000,
      aiEvents: 0,
      manualEvents: 1,
      neutralEvents: 0,
      classification: "human_only",
      aiRatio: 0,
    },
    {
      number: 2,
      title: "渡口",
      wordCount: 1000,
      aiEvents: 2,
      manualEvents: 1,
      neutralEvents: 0,
      classification: "ai_assisted",
      aiRatio: 0.6667,
    },
  ],
};

describe("AiProvenancePanel（R84 批一/1745 号）", () => {
  beforeEach(() => {
    fetchJsonMock.mockReset();
  });
  afterEach(() => {
    cleanup();
  });

  it("默认折叠不预拉接口，展开后拉取并渲染总账、免责声明与分章明细", async () => {
    fetchJsonMock.mockResolvedValue(SAMPLE_REPORT);
    render(<AiProvenancePanel bookId="b1" t={identityT} />);
    expect(fetchJsonMock).not.toHaveBeenCalled();

    fireEvent.click(screen.getByTestId("ai-provenance-toggle"));
    await waitFor(() => {
      expect(screen.getByTestId("provenance-word-ratio").textContent).toBe("16.7%");
    });
    expect(fetchJsonMock).toHaveBeenCalledWith("/books/b1/ai-provenance");
    expect(screen.getByTestId("ai-provenance-disclaimer").textContent).toBe(
      "provenance.disclaimer",
    );
    expect(screen.getByTestId("provenance-human-count").textContent).toBe("1");
    expect(screen.getByTestId("provenance-assisted-count").textContent).toBe("1");
    expect(screen.getByTestId("provenance-generated-count").textContent).toBe("0");
    expect(screen.getByTestId("provenance-chapter-1").textContent).toContain("山门");
    expect(screen.getByTestId("provenance-chapter-2").textContent).toContain("66.7%");
  });

  it("接口失败 → 错误态提示（不白屏）", async () => {
    fetchJsonMock.mockRejectedValue(new Error("network down"));
    render(<AiProvenancePanel bookId="b1" t={identityT} />);
    fireEvent.click(screen.getByTestId("ai-provenance-toggle"));
    await waitFor(() => {
      expect(screen.getByTestId("ai-provenance-error")).toBeTruthy();
    });
  });

  it("空书（0 章）→ 渲染空态提示与占位数 —", async () => {
    fetchJsonMock.mockResolvedValue({
      ...SAMPLE_REPORT,
      disclosureLabel: "unattributed",
      summary: {
        ...SAMPLE_REPORT.summary,
        totalChapters: 0,
        attributedChapters: 0,
        humanOnlyChapters: 0,
        aiAssistedChapters: 0,
        estimatedAiRatio: null,
        estimatedAiWordRatio: null,
      },
      chapters: [],
    });
    render(<AiProvenancePanel bookId="empty" t={identityT} />);
    fireEvent.click(screen.getByTestId("ai-provenance-toggle"));
    await waitFor(() => {
      expect(screen.getByTestId("ai-provenance-empty")).toBeTruthy();
    });
    expect(screen.getByTestId("provenance-word-ratio").textContent).toBe("—");
  });

  it("formatRatioPercent 纯函数边界", () => {
    expect(formatRatioPercent(null)).toBe("—");
    expect(formatRatioPercent(0)).toBe("0.0%");
    expect(formatRatioPercent(1)).toBe("100.0%");
    expect(formatRatioPercent(0.1667)).toBe("16.7%");
  });

  it("在途请求折叠取消：延迟返回不覆盖折叠后状态且重展重新拉取", async () => {
    let resolveFirst!: (val: AiProvenanceReport) => void;
    fetchJsonMock
      .mockImplementationOnce(
        () => new Promise<AiProvenanceReport>((resolve) => { resolveFirst = resolve; }),
      )
      .mockResolvedValueOnce({
        ...SAMPLE_REPORT,
        summary: { ...SAMPLE_REPORT.summary, humanOnlyChapters: 9 },
      });

    render(<AiProvenancePanel bookId="b1" t={identityT} />);
    const toggle = screen.getByTestId("ai-provenance-toggle");
    // 展开触发首次请求后立刻折叠
    fireEvent.click(toggle);
    fireEvent.click(toggle);
    // 首次请求在折叠后才返回：应被序号守卫丢弃
    resolveFirst(SAMPLE_REPORT);
    await new Promise((r) => setTimeout(r, 10));

    // 再次展开：走第二次请求并呈现最新值 9，而非第一次的陈旧值 1
    fireEvent.click(toggle);
    await waitFor(() => {
      expect(screen.getByTestId("provenance-human-count").textContent).toBe("9");
    });
  });
});
