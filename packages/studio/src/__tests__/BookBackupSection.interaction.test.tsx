// @vitest-environment jsdom
/**
 * R123 批一（1833 号）：BookBackupSection 交互测——列档案、立即备份、书位
 * 被占恢复的错误提示（409 BOOK_EXISTS 线格式）。
 */

import { describe, expect, it, vi, afterEach, beforeEach } from "vitest";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { BookBackupSection } from "../components/BookBackupSection";
import { fetchJson } from "../hooks/use-api";

vi.mock("../hooks/use-api", () => ({
  fetchJson: vi.fn(),
}));

const mockedFetch = vi.mocked(fetchJson);

afterEach(() => {
  cleanup();
  mockedFetch.mockClear();
});

beforeEach(() => {
  mockedFetch.mockReset();
});

describe("BookBackupSection（R123 批一）", () => {
  it("填目录后拉取归档清单并显示占用；立即备份走 POST backup", async () => {
    const user = userEvent.setup();
    mockedFetch.mockImplementation(async (input: string | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.includes("/backups?")) {
        return {
          ok: true,
          archives: [{ name: "1700000000000.tar", size: 2048, millis: 1700000000000 }],
          totalBytes: 2048,
        } as never;
      }
      if (url.includes("/backup") && init?.method === "POST") {
        expect(JSON.parse(String(init.body))).toEqual({
          directory: "/tmp/inkos-backups",
          keepPerBook: 2,
        });
        return { ok: true, name: "1700000001000.tar", rotated: [] } as never;
      }
      throw new Error(`unexpected fetch: ${url}`);
    });

    render(<BookBackupSection bookId="b1" />);
    await user.type(screen.getByTestId("book-backup-directory"), "/tmp/inkos-backups");
    await waitFor(() => {
      expect(screen.getByTestId("book-backup-archives")).toBeTruthy();
    });
    expect(screen.getByText("1700000000000.tar")).toBeTruthy();
    expect(screen.getByText("2.0 KB")).toBeTruthy();

    await user.click(screen.getByTestId("book-backup-now"));
    await waitFor(() => {
      expect(screen.getByTestId("book-backup-ok")).toBeTruthy();
    });
  });

  it("书位被占的恢复 409 → 错误横幅展示端点 error 文案", async () => {
    const user = userEvent.setup();
    mockedFetch.mockImplementation(async (input: string | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.includes("/backups?")) {
        return { ok: true, archives: [{ name: "1700000000000.tar", size: 2048, millis: 1700000000000 }], totalBytes: 2048 } as never;
      }
      if (url.includes("/backup-restore") && init?.method === "POST") {
        const error = new Error("book already exists: b1");
        throw error;
      }
      throw new Error(`unexpected fetch: ${url}`);
    });

    render(<BookBackupSection bookId="b1" />);
    await user.type(screen.getByTestId("book-backup-directory"), "/tmp/inkos-backups");
    await waitFor(() => {
      expect(screen.getByTestId("book-backup-archives")).toBeTruthy();
    });
    await user.click(screen.getByTestId("book-backup-restore-1700000000000.tar"));
    await waitFor(() => {
      expect(screen.getByTestId("book-backup-error")).toBeTruthy();
    });
  });
});
