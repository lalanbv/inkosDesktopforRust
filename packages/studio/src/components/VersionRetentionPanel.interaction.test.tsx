// @vitest-environment jsdom
//! 1714 号（R67 展示层）：版本保留报告面板交互测试——展开即按预填三参取报告
//! （查询串逐字断言）、改参重取、400 服务端消息逐字显示且清空旧报告、空态、
//! 章行展开列出将清理版本（id 解析=毫秒+源 token）；纯助手 parseVersionId
//! （正常/畸形回退）/formatBytes（字节/KB/MB 边界）。
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { VersionRetentionPanel, formatBytes, parseVersionId } from "./VersionRetentionPanel";

const calls: { path: string }[] = [];
const v1 = "1767225601000_manual_00000000-0000-4000-8000-000000000001";
const v2 = "1767225602000_agent_00000000-0000-4000-8000-000000000002";
const v3 = "1767312001000_revision_00000000-0000-4000-8000-000000000003";
// 夹具字节面与 1712/1713 双腿测试同值（UTF-8 中文 3 字节/字：章一 39、章二 12，
// 总账 51；章一可清理 v1=9 B）。
const fullStats = {
  bookId: "b1",
  params: { keepRecent: 10, maxPerChapter: 50, minKeepPerChapter: 3 },
  totals: { versionCount: 4, totalBytes: 51, keepCount: 3, deleteCount: 1, deletableBytes: 9 },
  chapters: [
    { chapterNumber: 1, versionCount: 3, bytes: 39, keepIds: [v3, v2], deleteIds: [v1], deletableBytes: 9 },
    { chapterNumber: 2, versionCount: 1, bytes: 12, keepIds: ["1767225605000_structure_00000000-0000-4000-8000-000000000004"], deleteIds: [], deletableBytes: 0 },
  ],
};
let statsPayload: unknown = fullStats;
let statsError: Error | null = null;

const fetchJsonMock = vi.fn(async (path: string): Promise<unknown> => {
  calls.push({ path });
  if (path.includes("/versions/stats")) {
    if (statsError) throw statsError;
    return statsPayload;
  }
  return {};
});

vi.mock("../hooks/use-api", () => ({
  fetchJson: (path: string) => fetchJsonMock(path),
}));

afterEach(() => {
  cleanup();
  calls.length = 0;
  statsPayload = fullStats;
  statsError = null;
  vi.clearAllMocks();
});

async function openPanel() {
  render(<VersionRetentionPanel bookId="b1" />);
  const user = userEvent.setup();
  await user.click(await screen.findByRole("button", { name: "报告" }));
  return user;
}

describe("VersionRetentionPanel (R67/1714)", () => {
  it("展开即按预填三参取报告：查询串逐字、totals 与章行渲染", async () => {
    await openPanel();
    expect(calls[0]!.path).toBe(
      "/api/v1/books/b1/versions/stats?keepRecent=10&maxPerChapter=50&minKeepPerChapter=3",
    );
    expect(await screen.findByTestId("retention-totals")).toBeTruthy();
    // 五格总账（版本总数/总占用/将保留/将清理/可释放）。
    expect(screen.getByText("51 B")).toBeTruthy();
    expect(screen.getByText("9 B")).toBeTruthy();
    expect(screen.getByTestId("retention-chapter-1")).toBeTruthy();
    expect(screen.getByTestId("retention-chapter-2")).toBeTruthy();
    // 章行汇总与可清理标注。
    expect(screen.getByText(/可清理 1 份 \/ 9 B/)).toBeTruthy();
    // 头部计数徽标。
    expect(screen.getByText(/4 个版本|4 versions/)).toBeTruthy();
  });

  it("改参数后点统计：新查询串携带新值（ref 读非受控输入）", async () => {
    const user = await openPanel();
    await screen.findByTestId("retention-totals");
    const keep = screen.getByTestId("retention-input-keep-recent") as HTMLInputElement;
    await user.clear(keep);
    await user.type(keep, "2");
    await user.click(screen.getByTestId("retention-compute"));
    await screen.findByText("第 1 章");
    expect(calls.at(-1)!.path).toBe(
      "/api/v1/books/b1/versions/stats?keepRecent=2&maxPerChapter=50&minKeepPerChapter=3",
    );
    // 输入期间不发请求（非受控形态：值只在点「统计」时刻读取）。
    expect(calls).toHaveLength(2);
  });

  it("400：服务端校验消息逐字显示且旧报告被清空", async () => {
    const user = await openPanel();
    await screen.findByTestId("retention-totals");
    statsError = new Error("Invalid prune params: keepRecent must be an integer >= 0");
    await user.click(screen.getByTestId("retention-compute"));
    expect(await screen.findByText("Invalid prune params: keepRecent must be an integer >= 0")).toBeTruthy();
    expect(screen.queryByTestId("retention-totals")).toBeNull();
    expect(screen.queryByTestId("retention-chapter-1")).toBeNull();
  });

  it("无版本书：空态文案", async () => {
    statsPayload = { ...fullStats, totals: { ...fullStats.totals, versionCount: 0 }, chapters: [] };
    await openPanel();
    expect(await screen.findByTestId("retention-empty")).toBeTruthy();
  });

  it("章行展开：将清理版本按 id 解析渲染（毫秒→本地时间·源 token）", async () => {
    const user = await openPanel();
    await screen.findByTestId("retention-totals");
    await user.click(screen.getByText("第 1 章"));
    const entries = await screen.findAllByTestId("retention-delete-entry");
    expect(entries).toHaveLength(1);
    // id 首段毫秒 → 与同表达式同时性断言（不硬编码 locale 形态）。
    expect(entries[0]!.textContent).toContain(new Date(1767225601000).toLocaleString());
    expect(entries[0]!.textContent).toContain("manual");
  });

  it("只读声明常驻（dry-run 契约描述）", async () => {
    await openPanel();
    expect(await screen.findByText(/不会删除任何文件|deletes nothing/)).toBeTruthy();
  });
});

describe("parseVersionId / formatBytes (R67/1714)", () => {
  it("parseVersionId：{毫秒}_{源}_{uuid} 正常解析；畸形回退 null", () => {
    expect(parseVersionId(v1)).toEqual({ createdAt: 1767225601000, source: "manual" });
    expect(parseVersionId("1767225605000_structure_uuid")).toEqual({ createdAt: 1767225605000, source: "structure" });
    expect(parseVersionId("12345_nosuffix")).toEqual({ createdAt: 12345, source: "nosuffix" });
    // 首段非全数字（structure_ 前缀旧形态等）→ null。
    expect(parseVersionId("structure_x")).toBeNull();
    expect(parseVersionId("_manual_x")).toBeNull();
    expect(parseVersionId("nounderscore")).toBeNull();
    // 毫秒段溢出安全整数 → createdAt null（源仍可用）。
    expect(parseVersionId("99999999999999999999_manual_x")).toEqual({ createdAt: null, source: "manual" });
  });

  it("formatBytes：B/KB/MB 边界与非法值占位", () => {
    expect(formatBytes(0)).toBe("0 B");
    expect(formatBytes(51)).toBe("51 B");
    expect(formatBytes(1023)).toBe("1023 B");
    expect(formatBytes(1024)).toBe("1.0 KB");
    expect(formatBytes(1048576)).toBe("1.00 MB");
    expect(formatBytes(-1)).toBe("—");
    expect(formatBytes(Number.NaN)).toBe("—");
  });
});
