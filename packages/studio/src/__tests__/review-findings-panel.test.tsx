// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { extractAuditFindings } from "../lib/audit-outcome";
import { ReviewFindingsPanel } from "../components/ReviewFindingsPanel";

/**
 * R121 批一/1830 号：审查发现处置面板。
 * - extractAuditFindings 双形态归一（Rust issues 制全量 / TS observations 制取
 *   assessment==="issue"，与 summarizeAuditResult 同口径）。
 * - 面板：处置 POST 请求体（含修订号）、账本折叠 stale「待确认」徽标与撤销、
 *   409 冲突提示与重拉。
 */
const fetchJsonMock = vi.fn();
vi.mock("../hooks/use-api", () => ({
  fetchJson: (...args: unknown[]) => fetchJsonMock(...args),
}));

afterEach(() => {
  cleanup();
  fetchJsonMock.mockReset();
});

describe("extractAuditFindings", () => {
  it("maps rust issues verbatim and ts issue-assessed observations only", () => {
    expect(
      extractAuditFindings({
        issues: [
          { severity: "warning", category: "timeline", description: "时间线断裂" },
          { severity: "info", description: "无类别问题" },
          { severity: "critical", description: "   " },
        ],
        passed: false,
      }),
    ).toEqual([
      { category: "timeline", text: "时间线断裂" },
      { text: "无类别问题" },
    ]);
    expect(
      extractAuditFindings({
        observations: [
          { code: "A", assessment: "issue", category: "quality", summary: "视角漂移" },
          { code: "B", assessment: "resolved", summary: "已解决不算问题" },
          { code: "C", assessment: "observation", summary: "观察不算问题" },
        ],
        summary: "Reviewed.",
      }),
    ).toEqual([{ category: "quality", text: "视角漂移" }]);
    expect(extractAuditFindings(undefined)).toEqual([]);
    expect(extractAuditFindings({ summary: "no arrays" })).toEqual([]);
  });
});

const ledgerResponse = {
  ok: true,
  revision: 2,
  entries: [
    {
      id: "a-000001", chapter: 1, category: "timeline", normalizedText: "时间线断裂",
      status: "ignored", contentHash: "sha256:same", createdAt: "t0", updatedAt: "t1", stale: false,
    },
    {
      id: "a-000002", chapter: 2, category: "quality", normalizedText: "旧稿问题",
      status: "verified", contentHash: "sha256:old", createdAt: "t0", updatedAt: "t1", stale: true,
    },
  ],
};

describe("ReviewFindingsPanel", () => {
  it("renders findings and posts a disposition with the current revision", async () => {
    fetchJsonMock.mockResolvedValue(ledgerResponse);
    const user = userEvent.setup();
    render(
      <ReviewFindingsPanel
        bookId="b1"
        chapter={1}
        findings={[
          { category: "quality", text: "视角漂移" },
          { text: "无类别新问题" },
        ]}
      />,
    );
    expect(await screen.findByText("视角漂移")).toBeTruthy();
    expect(screen.getByText("无类别新问题")).toBeTruthy();
    // ignored/author-intent 是「展开理由输入 → 确认」两段式。
    await user.click(screen.getAllByRole("button", { name: "已忽略" })[0]!);
    await user.click(await screen.findByRole("button", { name: "确认忽略" }));
    await vi.waitFor(() => {
      expect(fetchJsonMock).toHaveBeenCalledWith(
        "/books/b1/review-ledger/dispositions",
        expect.objectContaining({ method: "POST" }),
      );
    });
    const disposeCall = fetchJsonMock.mock.calls
      .filter(([url]) => String(url).includes("/dispositions"))
      .at(-1)!;
    const body = JSON.parse(disposeCall[1].body as string);
    expect(body).toEqual({
      chapter: 1,
      category: "quality",
      text: "视角漂移",
      status: "ignored",
      revision: 2,
    });
  });

  it("marks stale ledger entries and revokes by id", async () => {
    fetchJsonMock.mockResolvedValue(ledgerResponse);
    const user = userEvent.setup();
    render(<ReviewFindingsPanel bookId="b1" chapter={1} findings={[]} />);
    await user.click(await screen.findByRole("button", { name: "处置账本（2）" }));
    expect(await screen.findByText("待确认")).toBeTruthy();
    await user.click(screen.getAllByRole("button", { name: "撤销" })[0]!);
    await vi.waitFor(() => {
      expect(fetchJsonMock).toHaveBeenCalledWith(
        "/books/b1/review-ledger/revoke",
        expect.objectContaining({ method: "POST" }),
      );
    });
    const revokeCall = fetchJsonMock.mock.calls
      .filter(([url]) => String(url).includes("/revoke"))
      .at(-1)!;
    const body = JSON.parse(revokeCall[1].body as string);
    expect(body).toEqual({ id: "a-000001", revision: 2 });
  });

  it("shows the conflict banner and reloads when the ledger moved elsewhere (409)", async () => {
    fetchJsonMock.mockImplementation((url: string) => {
      if (typeof url === "string" && url.includes("/dispositions")) {
        return Promise.reject(new Error("review-ledger revision conflict"));
      }
      return Promise.resolve(ledgerResponse);
    });
    const user = userEvent.setup();
    render(<ReviewFindingsPanel bookId="b1" chapter={1} findings={[{ text: "视角漂移" }]} />);
    await user.click(await screen.findByRole("button", { name: "已忽略" }));
    await user.click(await screen.findByRole("button", { name: "确认忽略" }));
    expect(
      await screen.findByText("账本已在别处更新，已重新加载，请重试。"),
    ).toBeTruthy();
    // 冲突后自动重拉账本（首次 GET + 冲突重拉 = 至少两次列表读）。
    const listReads = fetchJsonMock.mock.calls.filter(([url]) => String(url).endsWith("/review-ledger"));
    expect(listReads.length).toBeGreaterThanOrEqual(2);
  });
});
