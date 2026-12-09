import { useMemo, useState, type ReactElement } from "react";
import {
  buildRelationshipGraph,
  relationshipKindLabel,
  type RelationshipGraphEdge,
  type RelationshipKind,
} from "@actalk/inkos-core/utils/entity-codex";
import { getAppLanguage, tr } from "../lib/app-language";

/**
 * R107/1826 号：人物关系图谱视图（批一——零依赖的邻接表 + 矩阵，纯 DOM）。
 *
 * 数据来自 core 子路径 `utils/entity-codex` 的 `buildRelationshipGraph`（与产品
 * 引擎同一度量层）：图谱是实体卡关系字段的**派生投影**，不建第二真相源；列表与
 * 矩阵读同一份节点与边，「同一条边在两个视图里类型一致」由构造保证。
 *
 * - 边的立场用色块 + 首字（颜色不是唯一信息载体）；单元格的可达名称是完整描述；
 * - 按登记章过滤：登记章晚于所填章号的实体卡连同其关系整体不出现；
 * - 矩阵默认只画有关系的实体，节点数上限 {@link RELATIONSHIP_MATRIX_MAX_NODES}
 *   （DOM 单元格数是平方级，数百实体时按名称序截断并给出提示）。
 */

/** 矩阵视图节点上限（按名称序取前 N 个）。 */
export const RELATIONSHIP_MATRIX_MAX_NODES = 40;

const KIND_CHIP_CLASS: Readonly<Record<RelationshipKind, string>> = {
  kin: "bg-emerald-500/10 text-emerald-700",
  ally: "bg-sky-500/10 text-sky-700",
  hostile: "bg-red-500/10 text-red-700",
  romantic: "bg-pink-500/10 text-pink-700",
  superior: "bg-violet-500/10 text-violet-700",
  subordinate: "bg-amber-500/10 text-amber-700",
};
const UNLABELED_CHIP_CLASS = "bg-muted text-muted-foreground";
const UNRESOLVED_CLASS = "text-muted-foreground underline decoration-dotted";

/** 矩阵单元格里每种立场的单字（文本替代，不靠颜色单独区分）。 */
const KIND_GLYPH_ZH: Readonly<Record<RelationshipKind, string>> = {
  kin: "亲",
  ally: "盟",
  hostile: "敌",
  romantic: "情",
  superior: "师",
  subordinate: "属",
};
const KIND_GLYPH_EN: Readonly<Record<RelationshipKind, string>> = {
  kin: "K",
  ally: "A",
  hostile: "H",
  romantic: "R",
  superior: "S",
  subordinate: "U",
};

const TOGGLE_ON_CLASS = "px-2 py-0.5 rounded-md border border-primary text-primary font-bold";
const TOGGLE_OFF_CLASS = "px-2 py-0.5 rounded-md border border-border text-muted-foreground";

export function RelationshipGraph({ cards }: { cards: ReadonlyArray<unknown> }) {
  const [view, setView] = useState<"list" | "matrix">("list");
  const [chapterText, setChapterText] = useState("");
  const [includeIsolated, setIncludeIsolated] = useState(false);

  // 章号输入：空白 = 不过滤；非负整数才生效（与度量层口径一致），否则提示并不过滤。
  const chapterTrimmed = chapterText.trim();
  const parsedChapter = chapterTrimmed === "" ? undefined : Number(chapterTrimmed);
  const chapterValid =
    parsedChapter === undefined || (Number.isInteger(parsedChapter) && parsedChapter >= 0);
  const graph = useMemo(
    () => buildRelationshipGraph(cards, { chapter: chapterValid ? parsedChapter : undefined }),
    [cards, chapterValid, parsedChapter],
  );

  const english = getAppLanguage() !== "zh";
  const edgesByOwner = useMemo(() => {
    const byOwner = new Map<string, RelationshipGraphEdge[]>();
    for (const edge of graph.edges) {
      const list = byOwner.get(edge.from);
      if (list) list.push(edge);
      else byOwner.set(edge.from, [edge]);
    }
    return byOwner;
  }, [graph]);
  const edgesByPair = useMemo(() => {
    const byPair = new Map<string, RelationshipGraphEdge[]>();
    for (const edge of graph.edges) {
      const key = `${edge.from}\u0000${edge.to}`;
      const list = byPair.get(key);
      if (list) list.push(edge);
      else byPair.set(key, [edge]);
    }
    return byPair;
  }, [graph]);

  const connected = graph.nodes.filter((node) => node.outDegree + node.inDegree > 0);
  const unresolvedNames = useMemo(
    () => new Set(graph.nodes.filter((node) => !node.resolved).map((node) => node.name)),
    [graph],
  );
  const owners = graph.nodes.filter((node) => (edgesByOwner.get(node.name)?.length ?? 0) > 0);
  const matrixCandidates = includeIsolated ? graph.nodes : connected;
  const matrixNodes = matrixCandidates.slice(0, RELATIONSHIP_MATRIX_MAX_NODES);
  const matrixTruncated = matrixCandidates.length - matrixNodes.length;

  const kindLabel = (kind: RelationshipKind): string =>
    relationshipKindLabel(kind, english ? "en" : "zh");
  const chipClass = (kind: RelationshipKind | undefined): string =>
    kind === undefined ? UNLABELED_CHIP_CLASS : KIND_CHIP_CLASS[kind];
  const edgeTitle = (edge: RelationshipGraphEdge): string =>
    [
      `${edge.from} → ${edge.to}`,
      edge.kind === undefined ? tr("未标注", "Unlabeled") : kindLabel(edge.kind),
      edge.resolved ? "" : tr("名册外", "Not in roster"),
      edge.note,
    ]
      .filter(Boolean)
      .join(" · ");

  // 名册外的对方（关系指向名册外的名字）用点状下划线标出。
  const nodeName = (name: string): ReactElement => (
    <span className={unresolvedNames.has(name) ? UNRESOLVED_CLASS : ""}>{name}</span>
  );

  return (
    <div className="space-y-2 border-t border-border/60 pt-2" data-testid="relationship-graph">
      <h4 className="text-xs font-bold uppercase tracking-wider text-muted-foreground">
        {tr("人物关系图谱", "Relationship graph")}
      </h4>
      <div className="flex flex-wrap items-center gap-3 text-xs">
        <div role="group" aria-label={tr("图谱视图", "Graph view")} className="flex gap-1">
          <button
            type="button"
            aria-pressed={view === "list"}
            onClick={() => setView("list")}
            className={view === "list" ? TOGGLE_ON_CLASS : TOGGLE_OFF_CLASS}
          >
            {tr("列表", "List")}
          </button>
          <button
            type="button"
            aria-pressed={view === "matrix"}
            onClick={() => setView("matrix")}
            className={view === "matrix" ? TOGGLE_ON_CLASS : TOGGLE_OFF_CLASS}
          >
            {tr("矩阵", "Matrix")}
          </button>
        </div>
        <label className="flex items-center gap-1">
          <span>{tr("登记章 ≤", "Registered by chapter")}</span>
          <input
            type="number"
            min={0}
            step={1}
            value={chapterText}
            onChange={(event) => setChapterText(event.target.value)}
            className="w-20 text-xs border border-border rounded-md px-2 py-0.5 bg-background"
          />
        </label>
        <label className="flex items-center gap-1">
          <input
            type="checkbox"
            checked={includeIsolated}
            onChange={(event) => setIncludeIsolated(event.target.checked)}
          />
          <span>{tr("显示无关系的实体", "Show entities without relationships")}</span>
        </label>
      </div>
      {!chapterValid && (
        <p role="status" className="text-[11px] text-amber-600">
          {tr(
            "章号须为非负整数——当前未按章过滤。",
            "Chapter must be a non-negative integer — no chapter filter applied.",
          )}
        </p>
      )}
      {graph.edges.length === 0 ? (
        <p className="text-xs text-muted-foreground italic">
          {tr(
            "暂无关系——在上方实体卡里添加关系后，这里会出现图谱。",
            "No relationships yet — add some on an entity card above and the graph appears here.",
          )}
        </p>
      ) : view === "list" ? (
        <ol className="space-y-2 text-xs" aria-label={tr("关系邻接表", "Relationship adjacency list")}>
          {owners.map((owner) => (
            <li key={owner.name}>
              <span className="font-medium">{nodeName(owner.name)}</span>
              <ul className="ml-3 space-y-0.5">
                {(edgesByOwner.get(owner.name) ?? []).map((edge, index) => (
                  <li
                    key={`${edge.to}:${index}`}
                    className="flex flex-wrap items-center gap-1"
                    data-testid="relationship-edge"
                  >
                    <span aria-hidden="true">→</span>
                    <span>
                      {nodeName(edge.to)}
                      {edge.resolved && edge.target.trim() !== edge.to ? `（${edge.target}）` : ""}
                    </span>
                    <span className={`rounded px-1 text-[10px] ${chipClass(edge.kind)}`}>
                      {edge.kind === undefined ? tr("未标注", "Unlabeled") : kindLabel(edge.kind)}
                    </span>
                    {edge.note && <span className="text-muted-foreground">{edge.note}</span>}
                  </li>
                ))}
              </ul>
            </li>
          ))}
        </ol>
      ) : (
        <div className="space-y-1 text-xs">
          {matrixTruncated > 0 && (
            <p className="text-[11px] text-amber-600">
              {tr(
                `实体较多：仅显示按名称序的前 ${RELATIONSHIP_MATRIX_MAX_NODES} 个（另有 ${matrixTruncated} 个未显示）。`,
                `Many entities: showing the first ${RELATIONSHIP_MATRIX_MAX_NODES} by name (${matrixTruncated} hidden).`,
              )}
            </p>
          )}
          <div className="overflow-x-auto">
            <table className="border-collapse text-[10px]" data-testid="relationship-matrix">
              <caption className="sr-only">
                {tr(
                  "人物关系矩阵：行是关系所在实体卡的人物，列是对方。",
                  "Character relationship matrix: rows are the card owner, columns are the other party.",
                )}
              </caption>
              <thead>
                <tr>
                  <th scope="col" className="sr-only">
                    {tr("本卡人物", "Card owner")}
                  </th>
                  {matrixNodes.map((node) => (
                    <th
                      key={node.name}
                      scope="col"
                      className="px-1 py-0.5 font-normal whitespace-nowrap"
                    >
                      {nodeName(node.name)}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {matrixNodes.map((row) => (
                  <tr key={row.name}>
                    <th scope="row" className="px-1 py-0.5 font-normal whitespace-nowrap text-left">
                      {nodeName(row.name)}
                    </th>
                    {matrixNodes.map((column) => {
                      const cellEdges = edgesByPair.get(`${row.name}\u0000${column.name}`) ?? [];
                      if (cellEdges.length === 0) {
                        return (
                          <td
                            key={column.name}
                            className="border border-border/40 px-1 py-0.5 text-center"
                          >
                            <span aria-hidden="true" className="text-muted-foreground/40">
                              ·
                            </span>
                          </td>
                        );
                      }
                      return (
                        <td
                          key={column.name}
                          className="border border-border/40 px-1 py-0.5 text-center"
                          aria-label={cellEdges.map(edgeTitle).join("；")}
                        >
                          {cellEdges.map((edge, index) => (
                            <span
                              key={`${edge.kind ?? "none"}:${index}`}
                              className={`rounded px-0.5 ${chipClass(edge.kind)}`}
                              title={edgeTitle(edge)}
                            >
                              {edge.kind === undefined
                                ? "•"
                                : english
                                  ? KIND_GLYPH_EN[edge.kind]
                                  : KIND_GLYPH_ZH[edge.kind]}
                            </span>
                          ))}
                        </td>
                      );
                    })}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <p className="text-[11px] text-muted-foreground">
            {tr(
              "格内：立场的单字（亲/盟/敌/情/师/属），• 为未标注；悬停或聚焦可读完整描述。",
              "Cells: one letter per stance (K/A/H/R/S/U), • = unlabeled; hover for the full description.",
            )}
          </p>
        </div>
      )}
      <p className="text-[11px] text-muted-foreground" data-testid="relationship-graph-summary">
        {tr(
          `${graph.nodes.length} 个实体 · ${graph.edges.length} 条关系${graph.chapter === null ? "" : ` · 截至第 ${graph.chapter} 章登记`}`,
          `${graph.nodes.length} entities · ${graph.edges.length} relationships${graph.chapter === null ? "" : ` · registered by chapter ${graph.chapter}`}`,
        )}
      </p>
    </div>
  );
}
