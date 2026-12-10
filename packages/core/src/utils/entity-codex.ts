/**
 * R10 实体卡 Codex 化（375 号契约批，三轮 P0；v3 §3 R10）。
 *
 * 实体卡 = 名册条目的**视图扩展**（同源派生，非第二真相源）：名册
 * （G7b entity_roster.md）仍是唯一身份真相，卡片在视图层补充摘要/
 * 硬事实/关系供写作注入。核心契约：
 *
 * 1. `deriveCodexCards`：名册 → 卡片视图（同源派生，作者编辑只发生在
 *    卡片扩展字段上，name/aliases/kind 永远以名册为准）；
 * 2. `matchCodexCards`：场景文本（正文/备忘）按 name+aliases 命中卡片，
 *    命中数降序稳定排序（禁 localeCompare）；
 * 3. `renderCodexBlock`：命中卡片 → 「## 实体卡」注入块（双语）。
 *
 * 双端：`engine-rs/src/utils/entity_codex.rs` 1:1 镜像；共享向量
 * `src/__tests__/golden/entity-codex-vectors.json`（TS 断言
 * `golden-entity-codex.test.ts`；Rust 差分 `tests/golden_entity_codex_diff.rs`）。
 *
 * R107/1826 号（人物关系图谱批一）：关系边是三元组（对方、立场、短描述）——
 * `CodexRelationship.kind` 可选立场闭集；`buildRelationshipGraph` 把实体卡的
 * 关系字段派生成图谱投影（节点 / 有向边 / 邻接矩阵 / 按登记章过滤）。图谱是
 * **派生投影**，不建第二真相源：边的唯一来源仍是实体卡的关系字段（卡的主人 →
 * 对方，天然有向；甲对乙与乙对甲是两条独立的边）。`mergeCodexView` 是读面
 * 单源（文件卡 + 名册派生卡合并、`firstChapter` 自名册 registeredAt 派生/补齐）
 * ——双腿 GET codex 共用同一规则。
 */

import { compareByCodePoint } from "./chapter-files.js";
import { parseEntityRoster, type RosterEntity } from "./entity-roster.js";

/**
 * 关系立场闭集（v19 深化三 §4）。语义：**对方相对本卡人物**的关系立场——
 * 「师长」= 对方是本卡人物的师长/上级，「属从」= 对方是本卡人物的属从/下级；
 * 其余四类对称。缺键 = 未标注。id 小写英文（落盘形态），展示标签双语。
 * 双端契约：Rust `RelationshipKind` 1:1 镜像，共享向量 `kind` 段锁全集与标签。
 */
export const RELATIONSHIP_KIND_IDS = [
  "kin",
  "ally",
  "hostile",
  "romantic",
  "superior",
  "subordinate",
] as const;

export type RelationshipKind = (typeof RELATIONSHIP_KIND_IDS)[number];

const RELATIONSHIP_KIND_SET: ReadonlySet<string> = new Set<string>(RELATIONSHIP_KIND_IDS);

const RELATIONSHIP_KIND_LABEL_ZH: Readonly<Record<RelationshipKind, string>> = {
  kin: "亲族",
  ally: "同盟",
  hostile: "敌对",
  romantic: "情缘",
  superior: "师长",
  subordinate: "属从",
};

const RELATIONSHIP_KIND_LABEL_EN: Readonly<Record<RelationshipKind, string>> = {
  kin: "Kin",
  ally: "Ally",
  hostile: "Hostile",
  romantic: "Romantic",
  superior: "Superior",
  subordinate: "Subordinate",
};

/** 任意值 → 规范立场：id 精确匹配（trim + 小写化）；闭集外/非字符串 → undefined（不臆测归类）。 */
export function normalizeRelationshipKind(raw: unknown): RelationshipKind | undefined {
  if (typeof raw !== "string") return undefined;
  const key = raw.trim().toLowerCase();
  return RELATIONSHIP_KIND_SET.has(key) ? (key as RelationshipKind) : undefined;
}

/** 双语展示标签（图谱视图 / 注入渲染）。 */
export function relationshipKindLabel(kind: RelationshipKind, language: "zh" | "en" = "zh"): string {
  return language === "en" ? RELATIONSHIP_KIND_LABEL_EN[kind] : RELATIONSHIP_KIND_LABEL_ZH[kind];
}

/** 注入渲染用的立场后缀：zh `（敌对）`、en ` (Hostile)`；未标注返回空串（存量逐字节零回归）。 */
export function relationshipKindSuffix(kind: RelationshipKind | undefined, isEn: boolean): string {
  if (kind === undefined) return "";
  return isEn ? ` (${relationshipKindLabel(kind, "en")})` : `（${relationshipKindLabel(kind, "zh")}）`;
}

export interface CodexRelationship {
  readonly target: string;
  readonly note: string;
  /** R107/1826 号：立场闭集（可选；缺 = 未标注）。语义见 {@link RELATIONSHIP_KIND_IDS}。 */
  readonly kind?: RelationshipKind;
}

export interface EntityCodexCard {
  /** 与名册 name 一致（同源键）。 */
  readonly name: string;
  readonly aliases: ReadonlyArray<string>;
  readonly kind: RosterEntity["kind"];
  /** 卡片摘要（谁/什么，≤300 码元；名册派生时为空，作者可编辑）。 */
  readonly summary: string;
  /** 硬事实（正典约束，≤10 条 × ≤200 码元）。 */
  readonly facts: ReadonlyArray<string>;
  /** 关系（≤10 条）。 */
  readonly relationships: ReadonlyArray<CodexRelationship>;
  /** 首次出场章（名册 registeredAt 不可用时缺省）。 */
  readonly firstChapter?: number;
  /**
   * R112 批二/1842 号：书域圈定（可选；仅系列正典条目消费——绑定的书 id 列表，
   * 在列表内的书注入、圈外的书记 book-mismatch 关闭观测）。书内文件卡与名册
   * 派生卡不写本键（书内卡天然属于本书）；缺省 = 系列全书适用（存量零回归）。
   */
  readonly books?: ReadonlyArray<string>;
}

export const CODEX_LIMITS = {
  summary: 300,
  facts: 10,
  fact: 200,
  relationships: 10,
  relationshipNote: 200,
} as const;

/** 名册 registeredAt → 登记章：正整数才算已知（0 = 名册手写缺省 = 未知，不落键）。 */
const registeredChapterOf = (value: number): number | undefined =>
  Number.isInteger(value) && value >= 1 ? value : undefined;

/**
 * 名册 → 卡片视图（同源派生）：summary/facts 置空，身份字段以名册为准。
 * R107/1826 号：`firstChapter` 自名册 registeredAt 派生（此前全仓无写入面——
 * 图谱「按登记章过滤」的数据源）；排序走码点序（Rust `&str` 字节序恒等，
 * 1684 号定线：凡与产品引擎逐项同序的文本排序不用 `<`）。
 */
export function deriveCodexCards(roster: ReadonlyArray<RosterEntity>): EntityCodexCard[] {
  return roster
    .map((entity) => {
      const firstChapter = registeredChapterOf(entity.registeredAt);
      return {
        name: entity.name,
        aliases: [...entity.aliases],
        kind: entity.kind,
        summary: "",
        facts: [] as string[],
        relationships: [] as CodexRelationship[],
        ...(firstChapter !== undefined ? { firstChapter } : {}),
      };
    })
    .sort((a, b) => compareByCodePoint(a.name, b.name));
}

const clampList = (items: ReadonlyArray<string>, maxItems: number, maxChars: number): string[] =>
  items
    .map((item) => item.trim())
    .filter(Boolean)
    .slice(0, maxItems)
    .map((item) => (item.length > maxChars ? item.slice(0, maxChars) : item));

/** 形如关系条目的原样对象：`target` 是字符串（其余键原样，不臆测类型）。 */
interface RelationshipLike {
  readonly target: string;
  readonly [key: string]: unknown;
}

const isRelationshipLike = (relation: unknown): relation is RelationshipLike =>
  !!relation && typeof relation === "object" && typeof (relation as Record<string, unknown>).target === "string";

/**
 * 关系条目消费面补缺省（Rust `relationship_from_value` 的 TS 对应物）：note 缺/非串
 * 补 ""（只丢坏字段，不丢这条关系）；kind 闭集外摘除该键、大小写归一；其余键原样保留。
 * R107/1826 号前这里要求 note 必须是字符串——缺 note 的关系被整条丢弃。
 */
function normalizeCodexRelationshipFields(relation: RelationshipLike): CodexRelationship {
  const { kind: rawKind, target, ...rest } = relation;
  const kind = normalizeRelationshipKind(rawKind);
  return {
    target,
    ...rest,
    note: typeof relation.note === "string" ? relation.note : "",
    ...(kind !== undefined ? { kind } : {}),
  };
}

/**
 * 518 号：**消费面**卡归一化（Rust 侧 EntityCodexCard 全字段 `#[serde(default)]`
 * 的 TS 对应物；读写端点双端均 Value 原样透传，容差只发生在进管线前）。
 * 缺 aliases 的卡此前在 matchCodexCards 展开 `...card.aliases` 即崩
 * （差分器实证：PUT codex 200 → resync 500）。未知字段（如 Rust 回显的 id）
 * spread 保留；kind 仅补缺省不校验取值（Rust 侧为 String 无枚举约束）。
 */
export function normalizeCodexCards(cards: ReadonlyArray<unknown>): EntityCodexCard[] {
  const out: EntityCodexCard[] = [];
  for (const card of cards) {
    if (!card || typeof card !== "object") continue;
    const raw = card as Record<string, unknown>;
    if (typeof raw.name !== "string" || raw.name.length === 0) continue;
    out.push({
      ...raw,
      name: raw.name,
      aliases: Array.isArray(raw.aliases)
        ? raw.aliases.filter((alias): alias is string => typeof alias === "string")
        : [],
      kind: (typeof raw.kind === "string" ? raw.kind : "other") as EntityCodexCard["kind"],
      summary: typeof raw.summary === "string" ? raw.summary : "",
      facts: Array.isArray(raw.facts)
        ? raw.facts.filter((fact): fact is string => typeof fact === "string")
        : [],
      relationships: Array.isArray(raw.relationships)
        ? raw.relationships.filter(isRelationshipLike).map(normalizeCodexRelationshipFields)
        : [],
    } as EntityCodexCard);
  }
  return out;
}

/** 卡片修订：以名册同源卡为底座合并作者扩展（summary/facts/relationships）。 */
export function reviseCodexCard(
  base: EntityCodexCard,
  revision: Partial<Pick<EntityCodexCard, "summary" | "facts" | "relationships">>,
): EntityCodexCard {
  return {
    ...base,
    summary: (revision.summary ?? base.summary).slice(0, CODEX_LIMITS.summary),
    facts: clampList(revision.facts ?? base.facts, CODEX_LIMITS.facts, CODEX_LIMITS.fact),
    relationships: (revision.relationships ?? base.relationships)
      .slice(0, CODEX_LIMITS.relationships)
      .map((relation) => {
        // R107/1826 号：显式投影携带立场键（读后回写防丢键）；闭集外摘除。
        const kind = normalizeRelationshipKind(relation.kind);
        return {
          target: relation.target,
          note: relation.note.slice(0, CODEX_LIMITS.relationshipNote),
          ...(kind !== undefined ? { kind } : {}),
        };
      }),
  };
}

export interface CodexMatch<T> {
  readonly card: T;
  /** 命中次数（name 与 alias 合并计）。 */
  readonly hits: number;
}

/** 场景命中：text 含 name 或任一 alias 的卡片（0 命中不返回）。 */
export function matchCodexCards<T extends EntityCodexCard>(
  text: string,
  cards: ReadonlyArray<T>,
): Array<CodexMatch<T>> {
  const matches: Array<CodexMatch<T>> = [];
  for (const card of cards) {
    let hits = 0;
    for (const term of [card.name, ...card.aliases]) {
      if (!term) continue;
      let from = 0;
      while (from <= text.length) {
        const index = text.indexOf(term, from);
        if (index < 0) break;
        hits += 1;
        from = index + Math.max(1, term.length);
      }
    }
    if (hits > 0) matches.push({ card, hits });
  }
  // 命中数相同按 name 码点序（Rust `&str` 字节序恒等；1684 号定线——不用 `<`）。
  return matches.sort(
    (a, b) => b.hits - a.hits || compareByCodePoint(a.card.name, b.card.name),
  );
}

const CODEX_EXCERPT_MAX = 400;

/** 注入渲染：命中卡片 → 「## 实体卡」块（无命中返回 undefined）。 */
export function renderCodexBlock(
  matches: ReadonlyArray<CodexMatch<EntityCodexCard>>,
  language: "zh" | "en" = "zh",
): string | undefined {
  if (matches.length === 0) return undefined;
  const isEn = language === "en";
  const sections = matches.map(({ card }) => {
    const aliasPart = card.aliases.length > 0 ? `（${card.aliases.join("、")}）` : "";
    const lines = [`### ${card.name}${aliasPart}`];
    if (card.summary) {
      lines.push(card.summary.length > CODEX_EXCERPT_MAX ? `${card.summary.slice(0, CODEX_EXCERPT_MAX)}…` : card.summary);
    }
    if (card.facts.length > 0) {
      lines.push(isEn ? "Canon facts:" : "正典事实：");
      for (const fact of card.facts) lines.push(`- ${fact}`);
    }
    if (card.relationships.length > 0) {
      lines.push(isEn ? "Relationships:" : "关系：");
      for (const relation of card.relationships) {
        lines.push(`- ${relation.target}${relationshipKindSuffix(relation.kind, isEn)}: ${relation.note}`);
      }
    }
    return lines.join("\n");
  });
  return [
    isEn ? "## Entity cards (scene cast — follow canon facts)" : "## 实体卡（本场出场——遵循正典事实）",
    ...sections,
  ].join("\n");
}

/**
 * R107/1826 号：读面单源（双腿 GET codex 共用同一规则）——文件卡原样在前，名册里
 * 没有文件卡的实体按 {@link deriveCodexCards} 派生卡在后（同 name 派生卡被文件卡
 * 遮蔽）；文件卡缺 `firstChapter`（无键或 null）时自名册 registeredAt 补齐——只补
 * 缺，作者写了的值不覆盖。非对象/无字符串 name 的元素原样透传（不崩、不参与遮蔽）。
 * 磁盘零写入：派生与补齐都只发生在视图层。
 */
export function mergeCodexView(fileCards: ReadonlyArray<unknown>, rosterMarkdown: string): unknown[] {
  const roster = parseEntityRoster(rosterMarkdown);
  const registered = new Map<string, number>();
  for (const entity of roster) {
    const chapter = registeredChapterOf(entity.registeredAt);
    if (chapter !== undefined && !registered.has(entity.name)) registered.set(entity.name, chapter);
  }
  const known = new Set<string>();
  const out: unknown[] = [];
  for (const card of fileCards) {
    if (!card || typeof card !== "object") {
      out.push(card);
      continue;
    }
    const raw = card as Record<string, unknown>;
    if (typeof raw.name !== "string") {
      out.push(card);
      continue;
    }
    known.add(raw.name);
    const chapter = registered.get(raw.name);
    const firstChapterAbsent = !("firstChapter" in raw) || raw.firstChapter == null;
    out.push(chapter !== undefined && firstChapterAbsent ? { ...raw, firstChapter: chapter } : card);
  }
  for (const card of deriveCodexCards(roster)) {
    if (!known.has(card.name)) out.push(card);
  }
  return out;
}

export interface RelationshipGraphNode {
  readonly name: string;
  /** 实体类别（名册闭集；词表外与名册外节点归 other）。 */
  readonly entityKind: RosterEntity["kind"];
  /** 登记章（名册 registeredAt；未知缺省——名册外节点恒缺省）。 */
  readonly firstChapter?: number;
  /** 是否解析到实体卡（false = 关系指向名册外的名字）。 */
  readonly resolved: boolean;
  /** 出边数（本卡登记的关系，过滤后）。 */
  readonly outDegree: number;
  /** 入边数（其他卡指向本节点的关系，过滤后）。 */
  readonly inDegree: number;
}

export interface RelationshipGraphEdge {
  readonly from: string;
  readonly to: string;
  /** 关系 target 原文（经别名解析时与 to 不同，保留作者写法）。 */
  readonly target: string;
  readonly kind?: RelationshipKind;
  readonly note: string;
  /** 对方是否解析到实体卡。 */
  readonly resolved: boolean;
}

export interface RelationshipGraph {
  /** 生效的登记章过滤（null = 未过滤）。 */
  readonly chapter: number | null;
  /** 节点按 name 码点序（与 Rust `&str` 字节序恒等）。 */
  readonly nodes: ReadonlyArray<RelationshipGraphNode>;
  /** 有向边：按 from 码点序，同一主人内保持作者书写顺序。 */
  readonly edges: ReadonlyArray<RelationshipGraphEdge>;
  /** 邻接矩阵（nodes.length × nodes.length）：matrix[i][j] = 节点 i → 节点 j 的边数。 */
  readonly matrix: ReadonlyArray<ReadonlyArray<number>>;
}

const CODEX_ENTITY_KINDS: ReadonlySet<string> = new Set<string>(["person", "place", "faction", "item", "other"]);

/** 图谱口径的章号：非负整数才算（NaN/负数/小数/非数 = 未知）。 */
const graphChapterOf = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isInteger(value) && value >= 0 ? value : undefined;

interface GraphCard {
  readonly name: string;
  readonly entityKind: RosterEntity["kind"];
  readonly firstChapter?: number;
  readonly aliases: ReadonlyArray<unknown>;
  readonly relationships: ReadonlyArray<unknown>;
}

/**
 * R107/1826 号：实体卡 → 人物关系图谱（派生投影，邻接表与矩阵同出一源——
 * 「同一条边在列表与图谱里类型一致」由构造保证）。
 *
 * - 节点：通过登记章过滤的实体卡 + 保留下来的边的两端（关系指向名册外的名字时
 *   作为未解析节点，`resolved: false`）；
 * - 边：卡的主人 → 对方。对方先按卡名、再按别名**精确**解析（大小写敏感，
 *   与场景命中同口径）；空白 target / 非对象的关系条目跳过；
 * - 按登记章过滤：`chapter` 给定（非负整数）时，登记章晚于它的卡连同其关系
 *   整体不出现（截至该章尚未登记）；登记章未知的卡恒在。被指向的对方不受此限
 *   （边已在主人的卡上登记）；
 * - 输入是 GET codex 的原样卡片（未归一化）：无字符串 name 的卡跳过。
 */
export function buildRelationshipGraph(
  cards: ReadonlyArray<unknown>,
  options: { readonly chapter?: number } = {},
): RelationshipGraph {
  const chapter = graphChapterOf(options.chapter) ?? null;
  const parsed: GraphCard[] = [];
  for (const card of cards) {
    if (!card || typeof card !== "object") continue;
    const raw = card as Record<string, unknown>;
    if (typeof raw.name !== "string" || raw.name.length === 0) continue;
    const entityKindRaw = typeof raw.kind === "string" ? raw.kind : "other";
    parsed.push({
      name: raw.name,
      entityKind: (CODEX_ENTITY_KINDS.has(entityKindRaw) ? entityKindRaw : "other") as RosterEntity["kind"],
      firstChapter: graphChapterOf(raw.firstChapter),
      aliases: Array.isArray(raw.aliases) ? raw.aliases : [],
      relationships: Array.isArray(raw.relationships) ? raw.relationships : [],
    });
  }

  const cardByName = new Map<string, GraphCard>();
  const aliasOwner = new Map<string, string>();
  for (const card of parsed) {
    if (!cardByName.has(card.name)) cardByName.set(card.name, card);
    for (const alias of card.aliases) {
      if (typeof alias === "string" && alias.length > 0 && !aliasOwner.has(alias)) aliasOwner.set(alias, card.name);
    }
  }

  const nodeNames = new Set<string>();
  const edges: RelationshipGraphEdge[] = [];
  for (const card of parsed) {
    if (chapter !== null && card.firstChapter !== undefined && card.firstChapter > chapter) continue;
    nodeNames.add(card.name);
    for (const relation of card.relationships) {
      if (!isRelationshipLike(relation)) continue;
      const target = relation.target.trim();
      if (target.length === 0) continue;
      const resolvedName = cardByName.has(target) ? target : aliasOwner.get(target);
      const to = resolvedName ?? target;
      nodeNames.add(to);
      const kind = normalizeRelationshipKind(relation.kind);
      edges.push({
        from: card.name,
        to,
        target: relation.target,
        note: typeof relation.note === "string" ? relation.note : "",
        ...(kind !== undefined ? { kind } : {}),
        resolved: resolvedName !== undefined,
      });
    }
  }
  edges.sort((a, b) => compareByCodePoint(a.from, b.from));

  const names = [...nodeNames].sort(compareByCodePoint);
  const indexOf = new Map<string, number>();
  for (let index = 0; index < names.length; index += 1) indexOf.set(names[index]!, index);
  const outDegree: number[] = new Array<number>(names.length).fill(0);
  const inDegree: number[] = new Array<number>(names.length).fill(0);
  const matrix: number[][] = names.map(() => new Array<number>(names.length).fill(0));
  for (const edge of edges) {
    const from = indexOf.get(edge.from)!;
    const to = indexOf.get(edge.to)!;
    outDegree[from]! += 1;
    inDegree[to]! += 1;
    matrix[from]![to]! += 1;
  }
  const nodes = names.map((name, index): RelationshipGraphNode => {
    const card = cardByName.get(name);
    return {
      name,
      entityKind: card?.entityKind ?? "other",
      ...(card?.firstChapter !== undefined ? { firstChapter: card.firstChapter } : {}),
      resolved: card !== undefined,
      outDegree: outDegree[index]!,
      inDegree: inDegree[index]!,
    };
  });
  return { chapter, nodes, edges, matrix };
}
