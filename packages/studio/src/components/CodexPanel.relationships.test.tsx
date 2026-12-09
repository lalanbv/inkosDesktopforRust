// @vitest-environment jsdom
//! R107/1826 号：实体卡面板的关系编辑（对方 · 立场 · 备注）——此前关系没有任何
//! 界面写入面，只能手改 JSON。锁定：回填不串卡、保存载荷携带立场键并保留条目上的
//! 未知键（读后回写防丢键）、清空立场后键不出现在载荷里、空白对象的行丢弃、其余
//! 卡片原样、十条上限；axe 结构性规则。
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import axe from "axe-core";
import { CodexPanel } from "./CodexPanel";

const CARDS = [
  {
    name: "林动",
    kind: "person",
    firstChapter: 1,
    summary: "主角。",
    facts: ["佩祖符"],
    relationships: [
      { target: "应默存", note: "授业恩师", kind: "superior", source: "dossier" },
      { target: "林琅天", note: "夺妻之恨", kind: "HOSTILE" },
    ],
  },
  {
    name: "林啸",
    kind: "person",
    summary: "父亲。",
    facts: [],
    relationships: [{ target: "林动", note: "父子", kind: "kin" }],
  },
];

const fetchJsonMock = vi.fn(async (path: string, init?: { method?: string; body?: string }) => {
  if (path.includes("/codex") && (!init?.method || init.method === "GET")) return { cards: CARDS };
  if (path.includes("/codex") && init?.method === "PUT") return JSON.parse(init.body ?? "{}");
  return {};
});

vi.mock("../hooks/use-api", () => ({
  fetchJson: (path: string, init?: { method?: string; body?: string }) => fetchJsonMock(path, init),
}));

const AXE_OPTIONS: axe.RunOptions = {
  rules: {
    "color-contrast": { enabled: false },
    region: { enabled: false },
    "page-has-heading-one": { enabled: false },
    "landmark-one-main": { enabled: false },
  },
};

const rows = () => screen.getAllByTestId("codex-relationship-row");
const targetOf = (row: HTMLElement) => within(row).getByLabelText("关系对象") as HTMLInputElement;
const stanceOf = (row: HTMLElement) => within(row).getByLabelText("关系立场") as HTMLSelectElement;
const noteOf = (row: HTMLElement) => within(row).getByLabelText("关系备注") as HTMLInputElement;

async function renderLoaded() {
  render(<CodexPanel bookId="b1" />);
  await waitFor(() => expect(rows()).toHaveLength(CARDS[0]!.relationships.length));
}

function putPayload(): { cards: Array<Record<string, unknown>> } {
  const putCall = fetchJsonMock.mock.calls.find(
    ([path, init]) => path.includes("/codex") && (init as { method?: string } | undefined)?.method === "PUT",
  );
  expect(putCall, "保存卡片必须发出一次 PUT").toBeDefined();
  return JSON.parse((putCall![1] as { body: string }).body) as { cards: Array<Record<string, unknown>> };
}

afterEach(() => {
  cleanup();
  fetchJsonMock.mockClear();
});

describe("CodexPanel 关系编辑（R107 批一）", () => {
  it("挂载回填首卡的关系行（立场大小写归一）；切换卡片回填该卡的关系，不串卡", async () => {
    const user = userEvent.setup();
    await renderLoaded();
    expect(rows().map(targetOf).map((input) => input.value)).toEqual(["应默存", "林琅天"]);
    expect(rows().map(stanceOf).map((select) => select.value)).toEqual(["superior", "hostile"]);
    expect(noteOf(rows()[0]!).value).toBe("授业恩师");

    await user.click(screen.getByRole("button", { name: "林啸" }));
    expect(rows()).toHaveLength(1);
    expect(targetOf(rows()[0]!).value).toBe("林动");
    expect(stanceOf(rows()[0]!).value).toBe("kin");
    expect((screen.getByLabelText(/正典事实/) as HTMLTextAreaElement).value).toBe("");
  });

  it("新增关系并保存：载荷携带立场键、保留条目上的未知键、其余卡片原样", async () => {
    const user = userEvent.setup();
    await renderLoaded();
    await user.click(screen.getByRole("button", { name: "添加关系" }));
    const added = rows()[2]!;
    await user.type(targetOf(added), " 绫清竹 ");
    await user.selectOptions(stanceOf(added), "romantic");
    await user.type(noteOf(added), " 青梅竹马 ");
    await user.click(screen.getByRole("button", { name: "保存卡片" }));

    const payload = putPayload();
    expect(payload.cards[0]!.relationships).toEqual([
      { target: "应默存", note: "授业恩师", kind: "superior", source: "dossier" },
      { target: "林琅天", note: "夺妻之恨", kind: "hostile" },
      { target: "绫清竹", note: "青梅竹马", kind: "romantic" },
    ]);
    // 卡片的其余字段（含名册补的 firstChapter）与未被编辑的卡片原样回写。
    expect(payload.cards[0]).toMatchObject({ name: "林动", summary: "主角。", facts: ["佩祖符"], firstChapter: 1 });
    expect(payload.cards[1]).toEqual(CARDS[1]);
  });

  it("清空立场后保存：kind 键不出现在载荷里（未标注 = 无键）", async () => {
    const user = userEvent.setup();
    await renderLoaded();
    await user.selectOptions(stanceOf(rows()[0]!), "");
    await user.click(screen.getByRole("button", { name: "保存卡片" }));
    const relation = putPayload().cards[0]!.relationships as Array<Record<string, unknown>>;
    expect(relation[0]).toEqual({ target: "应默存", note: "授业恩师", source: "dossier" });
    expect("kind" in relation[0]!).toBe(false);
  });

  it("删除的关系与空白对象的行都不进载荷", async () => {
    const user = userEvent.setup();
    await renderLoaded();
    await user.click(within(rows()[0]!).getByRole("button", { name: "删除这条关系" }));
    await user.click(screen.getByRole("button", { name: "添加关系" }));
    // 新行不填对方（只有备注）——保存时丢弃。
    await user.type(noteOf(rows()[1]!), "没有对方的备注");
    await user.click(screen.getByRole("button", { name: "保存卡片" }));
    expect(putPayload().cards[0]!.relationships).toEqual([{ target: "林琅天", note: "夺妻之恨", kind: "hostile" }]);
  });

  it("满十条后「添加关系」禁用", async () => {
    const user = userEvent.setup();
    await renderLoaded();
    for (let index = 0; index < 8; index += 1) {
      await user.click(screen.getByRole("button", { name: "添加关系" }));
    }
    expect(rows()).toHaveLength(10);
    expect((screen.getByRole("button", { name: "添加关系" }) as HTMLButtonElement).disabled).toBe(true);
  });

  it("axe：关系行的输入、下拉、按钮都有名称", async () => {
    const user = userEvent.setup();
    await renderLoaded();
    await user.click(screen.getByRole("button", { name: "添加关系" }));
    const results = await axe.run(document.body, AXE_OPTIONS);
    expect(results.violations.map((violation) => `${violation.id}(${violation.impact})`)).toEqual([]);
  });
});
