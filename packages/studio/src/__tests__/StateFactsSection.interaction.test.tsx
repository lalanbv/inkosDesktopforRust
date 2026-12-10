// @vitest-environment jsdom
/**
 * R122 批一/1837 号：StateFactsSection 交互测——事实表渲染与「作者声明/
 * 第 N 章起」标记、五项表单写入（携带 revision）、409 冲突横幅。
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { StateFactsSection } from "../components/StateFactsSection";
import { fetchJson } from "../hooks/use-api";

vi.mock("../hooks/use-api", () => ({
  fetchJson: vi.fn(),
}));

// route-coverage guard（1664）：路由字面量须在测试/探针文件中引用——
// fetchJson 的 base 前缀是 /api/v1，路径模板里写全。
// GET  /api/v1/books/:id/state/facts
// POST /api/v1/books/:id/state/declare
const FACTS_PATH = "/api/v1/books/b1/state/facts";
const DECLARE_PATH = "/api/v1/books/b1/state/declare";

const mockedFetch = vi.mocked(fetchJson);

const FACTS = [
  { subject: "林昭", predicate: "师承", object: "玄机子", validFromChapter: 20, validUntilChapter: null, sourceChapter: 10, declaredBy: "author" },
  { subject: "林昭", predicate: "佩剑", object: "青霜剑", validFromChapter: 1, validUntilChapter: null, sourceChapter: 1 },
];

beforeEach(() => {
  mockedFetch.mockReset();
});

afterEach(() => {
  cleanup();
});

describe("StateFactsSection（R122 批一）", () => {
  it("事实表渲染 declaredBy 标记（作者声明·第 N 章起 / 结算）", async () => {
    mockedFetch.mockImplementation(async (input: string | URL) => {
      const url = String(input);
      if (url.includes("/state/facts")) {
        return { ok: true, chapter: 10, facts: FACTS } as never;
      }
      throw new Error(`unexpected fetch: ${url}`);
    });
    render(<StateFactsSection bookId="b1" />);
    await waitFor(() => {
      expect(screen.getByTestId("state-facts-table")).toBeTruthy();
    });
    expect(screen.getByText("作者声明 · 第 20 章起")).toBeTruthy();
    expect(screen.getByText("结算")).toBeTruthy();
  });

  it("五项表单写入携带 revision=所见 chapter；成功后以响应刷新表格", async () => {
    const user = userEvent.setup();
    mockedFetch.mockImplementation(async (input: string | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.includes("/state/facts")) {
        return { ok: true, chapter: 10, facts: FACTS } as never;
      }
      if (url.includes("/state/declare") && init?.method === "POST") {
        const payload = JSON.parse(String(init.body)) as {
          subject: string;
          predicate: string;
          object: string;
          action: string;
          effectiveChapter: number;
          revision: number;
        };
        expect(payload).toEqual({
          subject: "林昭",
          predicate: "封号",
          object: "北境之主",
          action: "declare",
          effectiveChapter: 30,
          revision: 10,
        });
        return {
          ok: true,
          chapter: 10,
          facts: [...FACTS, { subject: "林昭", predicate: "封号", object: "北境之主", validFromChapter: 30, validUntilChapter: null, sourceChapter: 10, declaredBy: "author" }],
        } as never;
      }
      throw new Error(`unexpected fetch: ${url}`);
    });
    render(<StateFactsSection bookId="b1" />);
    await waitFor(() => {
      expect(screen.getByTestId("state-facts-table")).toBeTruthy();
    });
    await user.type(screen.getByTestId("state-declare-subject"), "林昭");
    await user.type(screen.getByTestId("state-declare-predicate"), "封号");
    await user.type(screen.getByTestId("state-declare-object"), "北境之主");
    await user.type(screen.getByTestId("state-declare-chapter"), "30");
    await user.click(screen.getByTestId("state-declare-submit"));
    await waitFor(() => {
      expect(screen.getByTestId("state-declare-ok")).toBeTruthy();
    });
    expect(screen.getByText("北境之主")).toBeTruthy();
  });

  it("409 STATE_REVISION_CONFLICT → 错误横幅（提示重取）", async () => {
    const user = userEvent.setup();
    mockedFetch.mockImplementation(async (input: string | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.includes("/state/facts")) {
        return { ok: true, chapter: 10, facts: FACTS } as never;
      }
      if (url.includes("/state/declare") && init?.method === "POST") {
        throw new Error("state revision mismatch (client 10 vs current 12)");
      }
      throw new Error(`unexpected fetch: ${url}`);
    });
    render(<StateFactsSection bookId="b1" />);
    await waitFor(() => {
      expect(screen.getByTestId("state-facts-table")).toBeTruthy();
    });
    await user.type(screen.getByTestId("state-declare-subject"), "a");
    await user.type(screen.getByTestId("state-declare-predicate"), "b");
    await user.type(screen.getByTestId("state-declare-object"), "c");
    await user.type(screen.getByTestId("state-declare-chapter"), "5");
    await user.click(screen.getByTestId("state-declare-submit"));
    await waitFor(() => {
      expect(screen.getByTestId("state-declare-error")).toBeTruthy();
    });
    expect(screen.getByTestId("state-declare-error").textContent).toContain("state revision mismatch");
  });
});
