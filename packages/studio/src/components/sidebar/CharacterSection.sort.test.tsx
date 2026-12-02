// @vitest-environment jsdom
//! R73/1756 号：CharacterSection 实体卡排序接线活体——纯展示排序走
//! Intl.Collator（zh 拼音序：码点序里「百」在「安」后，拼音序「安」在前
//! ——码点序残留实现立即红）；tier 主次键不动。
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import { CharacterSection } from "./CharacterSection";

const fetchJsonMock = vi.hoisted(() => vi.fn());
const setAppLanguageMock = vi.hoisted(() => vi.fn());

vi.mock("../../hooks/use-api", () => ({
  fetchJson: (path: string) => fetchJsonMock(path),
}));
vi.mock("../../store/chat", () => ({
  useChatStore: (selector: (state: Record<string, unknown>) => unknown) =>
    selector({ openArtifact: vi.fn(), bookDataVersion: 1 }),
}));
vi.mock("../../lib/app-language", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../lib/app-language")>();
  return { ...actual, getAppLanguage: () => setAppLanguageMock() ?? "zh" };
});

function truthFile(tier: "major" | "minor", name: string): { name: string } {
  // roleFromPath 正典：`roles/<tier|中文目录>/<name>.md`。
  return { name: `roles/${tier}/${name}.md` };
}

describe("CharacterSection 展示排序（R73/1756 号）", () => {
  beforeEach(() => {
    fetchJsonMock.mockReset();
    setAppLanguageMock.mockReturnValue("zh");
  });
  afterEach(() => cleanup());

  /** SidebarCard 折叠头也占 button——按角色名文本过滤出角色按钮序。 */
  const roleButtonOrder = (names: readonly string[]): string[] =>
    screen.getAllByRole("button")
      .map((button) => button.textContent ?? "")
      .filter((text) => names.some((name) => text.includes(name)));

  it("zh 界面：同名层内按拼音序（码点序相反），主要层恒在前", async () => {
    // 码点序 林(6797) < 白(767D) < 里(91CC)；拼音序 白(bai) < 里(li) < 林(lin)
    // ——码点序残留实现输出恰为输入序，本断言必咬。夹具顺序故意乱序。
    fetchJsonMock.mockResolvedValue({
      files: [truthFile("major", "林动"), truthFile("major", "白袍"), truthFile("major", "里昂")],
    });
    render(<CharacterSection bookId="b1" />);
    await waitFor(() => {
      expect(roleButtonOrder(["白袍", "里昂", "林动"])).toHaveLength(3);
    });
    const names = roleButtonOrder(["白袍", "里昂", "林动"]);
    expect(names[0]).toContain("白袍");
    expect(names[1]).toContain("里昂");
    expect(names[2]).toContain("林动");
  });

  it("minor 层恒排在 major 层之后（tier 键不动）", async () => {
    fetchJsonMock.mockResolvedValue({
      files: [truthFile("minor", "萧炎"), truthFile("major", "林动")],
    });
    render(<CharacterSection bookId="b1" />);
    await waitFor(() => {
      expect(roleButtonOrder(["萧炎", "林动"])).toHaveLength(2);
    });
    const names = roleButtonOrder(["萧炎", "林动"]);
    expect(names[0]).toContain("林动");
    expect(names[1]).toContain("萧炎");
  });
});
