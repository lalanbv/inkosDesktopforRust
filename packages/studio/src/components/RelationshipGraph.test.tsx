// @vitest-environment jsdom
//! R107/1826 号：人物关系图谱视图（批一）——列表与矩阵读同一度量层、按登记章
//! 过滤、名册外对方、矩阵节点上限；axe 结构性规则（控件名称 / 表格标题 / 可达属性）。
import { afterEach, describe, expect, it } from "vitest";
import { cleanup, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import axe from "axe-core";
import { RelationshipGraph, RELATIONSHIP_MATRIX_MAX_NODES } from "./RelationshipGraph";

const CARDS = [
  {
    name: "林动",
    aliases: ["武祖"],
    kind: "person",
    firstChapter: 1,
    summary: "",
    facts: [],
    relationships: [
      { target: "应默存", note: "授业恩师", kind: "superior" },
      { target: "林琅天", note: "夺妻之恨", kind: "hostile" },
      { target: "神秘老者", note: "传功之人" },
    ],
  },
  {
    name: "应默存",
    aliases: [],
    kind: "person",
    firstChapter: 2,
    summary: "",
    facts: [],
    relationships: [{ target: "林动", note: "座下弟子", kind: "subordinate" }],
  },
  { name: "林琅天", aliases: [], kind: "person", firstChapter: 5, summary: "", facts: [], relationships: [] },
  // 无关系实体：默认不出现。
  { name: "绫清竹", aliases: [], kind: "person", summary: "", facts: [], relationships: [] },
];

const AXE_OPTIONS: axe.RunOptions = {
  rules: {
    "color-contrast": { enabled: false },
    region: { enabled: false },
    "page-has-heading-one": { enabled: false },
    "landmark-one-main": { enabled: false },
  },
};

async function violationsOf(root: Element): Promise<string[]> {
  const results = await axe.run(root, AXE_OPTIONS);
  return results.violations.map((violation) => `${violation.id}(${violation.impact})x${violation.nodes.length}`);
}

const chapterInput = () => screen.getByLabelText("登记章 ≤") as HTMLInputElement;

afterEach(() => cleanup());

describe("RelationshipGraph（R107 批一）", () => {
  it("列表视图逐条渲染有向边与立场标签；无关系的实体不出现", () => {
    render(<RelationshipGraph cards={CARDS} />);
    const edges = screen.getAllByTestId("relationship-edge").map((edge) => edge.textContent ?? "");
    expect(edges).toHaveLength(4);
    // 边按主人名的码点序分组（应默存 < 林动），同一主人内保持书写顺序。
    expect(edges[0]).toContain("林动");
    expect(edges[0]).toContain("属从");
    expect(edges[0]).toContain("座下弟子");
    expect(edges[1]).toContain("应默存");
    expect(edges[1]).toContain("师长");
    expect(edges[1]).toContain("授业恩师");
    expect(edges[2]).toContain("林琅天");
    expect(edges[2]).toContain("敌对");
    expect(edges[3]).toContain("神秘老者");
    expect(edges[3]).toContain("未标注");
    expect(screen.queryByText("绫清竹")).toBeNull();
    expect(screen.getByTestId("relationship-graph-summary").textContent).toBe("5 个实体 · 4 条关系");
  });

  it("矩阵视图：格内是立场单字，单元格可达名称是完整描述", async () => {
    const user = userEvent.setup();
    render(<RelationshipGraph cards={CARDS} />);
    await user.click(screen.getByRole("button", { name: "矩阵" }));
    const table = screen.getByTestId("relationship-matrix");
    // 行/列头 = 首格「本卡人物」+ 4 个有关系的节点（名册外的「神秘老者」也在）。
    expect(within(table).getAllByRole("columnheader")).toHaveLength(5);
    const cell = table.querySelector('td[aria-label="林动 → 应默存 · 师长 · 授业恩师"]');
    expect(cell).not.toBeNull();
    expect(cell?.textContent).toBe("师");
    const unlabeled = table.querySelector('td[aria-label="林动 → 神秘老者 · 未标注 · 名册外 · 传功之人"]');
    expect(unlabeled?.textContent).toBe("•");
    // 名册外的对方带点状下划线（不是颜色单独承载）；它同时出现在列头与行头。
    const names = within(table).getAllByText("神秘老者");
    expect(names).toHaveLength(2);
    for (const name of names) expect(name.className).toContain("decoration-dotted");
    expect(screen.getByRole("button", { name: "矩阵" }).getAttribute("aria-pressed")).toBe("true");
  });

  it("按登记章过滤：登记章晚于所填章号的实体卡连同其关系消失", async () => {
    const user = userEvent.setup();
    render(<RelationshipGraph cards={CARDS} />);
    await user.type(chapterInput(), "1");
    // 应默存登记于第 2 章：它的关系「应默存 → 林动」截至第 1 章尚未登记。
    expect(screen.getAllByTestId("relationship-edge")).toHaveLength(3);
    expect(screen.queryByText("座下弟子")).toBeNull();
    // 被指向的对方不受此限（林动登记于第 1 章，其关系里点名了林琅天）。
    expect(screen.getByTestId("relationship-graph-summary").textContent).toBe("5 个实体 · 3 条关系 · 截至第 1 章登记");
    await user.clear(chapterInput());
    await user.type(chapterInput(), "3");
    expect(screen.getAllByTestId("relationship-edge")).toHaveLength(4);
  });

  it("无效章号（非整数）给出提示并不过滤", async () => {
    const user = userEvent.setup();
    render(<RelationshipGraph cards={CARDS} />);
    await user.type(chapterInput(), "2.5");
    expect(screen.getByRole("status").textContent).toContain("章号须为非负整数");
    expect(screen.getAllByTestId("relationship-edge")).toHaveLength(4);
  });

  it("「显示无关系的实体」勾选后矩阵纳入无关系节点", async () => {
    const user = userEvent.setup();
    render(<RelationshipGraph cards={CARDS} />);
    await user.click(screen.getByRole("button", { name: "矩阵" }));
    // 列头 = 首格「本卡人物」+ 4 个有关系的节点。
    expect(within(screen.getByTestId("relationship-matrix")).getAllByRole("columnheader")).toHaveLength(5);
    expect(screen.queryByText("绫清竹")).toBeNull();
    await user.click(screen.getByRole("checkbox", { name: "显示无关系的实体" }));
    expect(within(screen.getByTestId("relationship-matrix")).getAllByRole("columnheader")).toHaveLength(6);
    expect(within(screen.getByTestId("relationship-matrix")).getAllByText("绫清竹")).toHaveLength(2);
  });

  it("没有任何关系时给出空态", () => {
    render(<RelationshipGraph cards={[{ name: "林动", relationships: [] }]} />);
    expect(screen.getByText(/暂无关系/)).toBeTruthy();
    expect(screen.queryByTestId("relationship-matrix")).toBeNull();
  });

  it("矩阵节点上限：超出按名称序截断并给出提示", async () => {
    const user = userEvent.setup();
    const many = Array.from({ length: RELATIONSHIP_MATRIX_MAX_NODES + 5 }, (_, index) => ({
      name: `实体${String(index).padStart(2, "0")}`,
      kind: "person",
      relationships: [{ target: `实体${String(index + 1).padStart(2, "0")}`, note: "次第" }],
    }));
    render(<RelationshipGraph cards={many} />);
    await user.click(screen.getByRole("button", { name: "矩阵" }));
    expect(within(screen.getByTestId("relationship-matrix")).getAllByRole("columnheader")).toHaveLength(
      RELATIONSHIP_MATRIX_MAX_NODES + 1,
    );
    expect(screen.getByText(/另有 6 个未显示/)).toBeTruthy();
  });

  it("axe：控件有名称、表格有标题、可达属性合法（列表与矩阵两视图）", async () => {
    const user = userEvent.setup();
    const { container } = render(<RelationshipGraph cards={CARDS} />);
    expect(await violationsOf(container)).toEqual([]);
    await user.click(screen.getByRole("button", { name: "矩阵" }));
    expect(await violationsOf(container)).toEqual([]);
  });
});
