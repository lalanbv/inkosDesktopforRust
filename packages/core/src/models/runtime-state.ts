import { z } from "zod";
import { HOOK_KIND_IDS } from "../utils/hook-kind.js";

// R23/393 规范分类（hook-kind.ts 单一事实源，7 值）。上游 2.0 runtime-state 不
// 承载 HookKind——本 schema 仅作持久化键面接受（1703），展示/归一化仍走 hook-kind。
const HookKindSchema = z.enum(HOOK_KIND_IDS);
export type HookKindId = (typeof HOOK_KIND_IDS)[number];

export const RuntimeStateLanguageSchema = z.enum(["zh", "en"]);
export type RuntimeStateLanguage = z.infer<typeof RuntimeStateLanguageSchema>;

export const StateManifestSchema = z.object({
  schemaVersion: z.literal(2),
  language: RuntimeStateLanguageSchema,
  lastAppliedChapter: z.number().int().min(0),
  projectionVersion: z.number().int().min(1),
  // migrationWarnings：上游 2.0 从 schema 删除，Rust 移植自 1.x 保留（承载迁移
  // 告警，恒序列化）。TS 以 optional 容错产品引擎写入的 manifest——strict 拒收
  // 会经 readStateJsonTolerant 把整份结构化状态当缺失静默重建（键面漂移族：
  // 考古=24b5c213 移植时 1.x 有 default([])→7e60e13f 删→Rust 对齐对象是消费端）。
  migrationWarnings: z.array(z.string()).optional(),
}).strict();

export type StateManifest = z.infer<typeof StateManifestSchema>;

export const HookStatusSchema = z.enum(["open", "progressing", "deferred", "resolved", "superseded"]);
export type HookStatus = z.infer<typeof HookStatusSchema>;

// 715 号：回收时序枚举（fork 逐字）——hook-lifecycle/hook-policy 消费面
// （resolveHookPayoffTiming/inferHookPayoffTiming/localizeHookPayoffTiming）。
export const HookPayoffTimingSchema = z.enum([
  "immediate",
  "near-term",
  "mid-arc",
  "slow-burn",
  "endgame",
]);
export type HookPayoffTiming = z.infer<typeof HookPayoffTimingSchema>;

export const HookRecordSchema = z.object({
  hookId: z.string().min(1),
  startChapter: z.number().int().min(0),
  type: z.string().min(1),
  status: HookStatusSchema,
  lastAdvancedChapter: z.number().int().min(0),
  // A stored hook may have an unspecified payoff. New candidates require one.
  expectedPayoff: z.string(),
  // R119/1819 号：可选预计回收章号（正整数计划值，不改变 payoffTiming 与半衰章数）。
  expectedPayoffChapter: z.number().int().min(1).optional(),
  notes: z.string(),
  dependsOn: z.array(z.string().min(1)).optional(),
  paysOffInArc: z.string().optional(),
  // 1704：fork 伏笔运营域六键（StoredHook 全形 / Rust HookRecord Phase 7/8 面镜像）。
  // 上游 7e60e13f 重铺为 strict 9 键时裁剪，Rust serde 照常产出（Option+skip_none
  // 有值才写）→ strict 拒收 → readStateJsonTolerant 吞成 null → hooks.json 整件被
  // 当缺失静默重建（1429/1699 strict 拒收同族；715 号补过 HookPayoffTiming 枚举却
  // 没接进本 schema=补了类型没补接线）。消费端容错：optional 镜像 Rust 序列化形态，
  // 枚举约束兜底 LLM 越权值。键面 parity 守卫：golden/runtime-state-key-parity.json。
  kind: HookKindSchema.optional(),
  payoffTiming: HookPayoffTimingSchema.optional(),
  // R104 批二/1807 号：精确档来源指纹（写入/推进当时来源章 contentFingerprint）。
  sourceFingerprint: z.string().min(1).optional(),
  coreHook: z.boolean().optional(),
  halfLifeChapters: z.number().int().min(0).optional(),
  advancedCount: z.number().int().min(0).optional(),
  promoted: z.boolean().optional(),
}).strict();

export type HookRecord = z.infer<typeof HookRecordSchema>;

export const HooksStateSchema = z.object({
  hooks: z.array(HookRecordSchema),
}).strict();

export type HooksState = z.infer<typeof HooksStateSchema>;

export const ChapterSummaryRowSchema = z.object({
  chapter: z.number().int().min(1),
  title: z.string().min(1),
  characters: z.string(),
  events: z.string(),
  stateChanges: z.string(),
  hookActivity: z.string(),
  mood: z.string(),
  chapterType: z.string(),
  // 796 号：张力评分镜像（R2/359 号；rust ChapterSummaryRow.conflict_level/
  // reveal_level Option+skip 序列化同语义）——缺失不渲染（8 列形态），在场时
  // 渲染 10 列张力行（tension-curve 派生面；旧摘要无此键完全兼容）。
  conflictLevel: z.number().int().min(1).max(10).optional(),
  revealLevel: z.number().int().min(1).max(10).optional(),
  // R104 批二/1807 号：精确档来源指纹（结算落行当时来源章 contentFingerprint）。
  sourceFingerprint: z.string().min(1).optional(),
}).strict();

export type ChapterSummaryRow = z.infer<typeof ChapterSummaryRowSchema>;

export const ChapterSummariesStateSchema = z.object({
  rows: z.array(ChapterSummaryRowSchema),
}).strict();

export type ChapterSummariesState = z.infer<typeof ChapterSummariesStateSchema>;

export const CurrentStateFactSchema = z.object({
  subject: z.string().min(1),
  predicate: z.string().min(1),
  object: z.string().min(1),
  validFromChapter: z.number().int().min(0),
  validUntilChapter: z.number().int().min(0).nullable(),
  sourceChapter: z.number().int().min(0),
  // R104 批二/1807 号：精确档来源指纹——写入（结算应用）当时来源章正文的
  // contentFingerprint（sha256 前 16 hex）。存量行无此键=落回启发档。
  sourceFingerprint: z.string().min(1).optional(),
  // R122 批一/1837 号：作者声明来源标记——值域先只有「作者」；缺省=结算
  // 事实。同主谓同章并存时作者声明优先（投影去重，state-projections）。
  declaredBy: z.enum(["author"]).optional(),
}).strict();

export type CurrentStateFact = z.infer<typeof CurrentStateFactSchema>;

/** R122 批一：作者声明的动作闭集（与结算共用同一条事实运算路径）。 */
export const AUTHOR_FACT_ACTIONS = ["declare", "replace", "expire"] as const;
export type AuthorFactAction = (typeof AUTHOR_FACT_ACTIONS)[number];

export const AuthorFactDeclarationSchema = z.object({
  subject: z.string().min(1),
  predicate: z.string().min(1),
  object: z.string().min(1),
  action: z.enum(AUTHOR_FACT_ACTIONS),
  effectiveChapter: z.number().int().min(1),
}).strict();

export type AuthorFactDeclaration = z.infer<typeof AuthorFactDeclarationSchema>;

/**
 * 事实在 `chapter` 是否有效：未失效或失效章等于当前章仍有效（`>=`）。
 *
 * R65 第一步：有效期判定单一真源——reducer 的失效写入（`applyFactOps` 的
 * active 判定）、投影过滤（`renderCurrentStateProjection`）与状态校验装配
 * （state-validator）三处共用本判定，语义与 Rust
 * `CurrentStateFact::is_active_at` 逐字对齐。边界向量共享 golden：
 * `__tests__/golden/state-fact-validity.json` 的 `activeAt` 表。
 */
export function isFactActiveAt(
  fact: Pick<CurrentStateFact, "validUntilChapter">,
  chapter: number,
): boolean {
  return fact.validUntilChapter === null || fact.validUntilChapter >= chapter;
}

/**
 * As-of 查询：`chapter` 章有效的事实（R65 第二步 `facts_at↔factsAt`）。
 * 失效端沿用 `isFactActiveAt` 单源判定（失效章等于当前章仍有效），
 * 生效端要求 `validFromChapter <= chapter`（未来事实未生效）。
 * 语义由共享 golden `state-facts-asof.json` 两腿同读锁定；Rust 镜像
 * `facts_at`（`engine-rs/src/models/runtime_state.rs`）。
 */
export function factsAt(
  facts: readonly CurrentStateFact[],
  chapter: number,
): CurrentStateFact[] {
  return facts.filter(
    (fact) => fact.validFromChapter <= chapter && isFactActiveAt(fact, chapter),
  );
}

/**
 * R122 批一/1837 号：作者声明三动作（增补/替换/失效）——与结算
 * （state-reducer `applyFactOps`）共用同一条事实运算路径的事实语义：
 * 失效写 `validUntilChapter`、新增关断同主谓的开放事实，排序约定一致。
 *
 * - `declare`（增补）：新事实自 `effectiveChapter` 起生效，带
 *   `declaredBy:"author"`；允许未来章（第 10 章声明第 20 章起的事实，写
 *   第 10 章时经 `factsAt` 的生效门自然不可见）。
 * - `replace`（替换）：同主谓的**开放**事实（`validUntilChapter === null`）
 *   一律关断到 `effectiveChapter - 1`，新事实自 `effectiveChapter` 起——
 *   「到某章为止」以关断章的前一章为末次有效章（与结算 expire 的
 *   `chapter - 1` 同语义）。
 * - `expire`（失效）：同主谓的开放事实一律失效于 `effectiveChapter`
 *   （含当日仍有效，`isFactActiveAt` 的 `>=` 语义——作者声明「到第 N 章
 *   为止」即第 N 章仍成立、N+1 起不成立）。
 *
 * `sourceChapter` 记声明发生的当前章（`state.chapter`），非生效章。
 * 纯函数：不改传入数组，返回新 `CurrentStateState`。
 */
export function applyAuthorFactDeclaration(
  state: CurrentStateState,
  declaration: AuthorFactDeclaration,
): CurrentStateState {
  const subject = declaration.subject.trim();
  const predicate = declaration.predicate.trim();
  const object = declaration.object.trim();
  const effectiveChapter = declaration.effectiveChapter;
  const nextFacts = state.facts.map((fact) => ({ ...fact }));
  const isOpenSameSubjectPredicate = (fact: CurrentStateFact): boolean =>
    fact.subject === subject
    && fact.predicate === predicate
    && fact.validUntilChapter === null;

  if (declaration.action === "expire") {
    for (const fact of nextFacts) {
      if (isOpenSameSubjectPredicate(fact)) fact.validUntilChapter = effectiveChapter;
    }
  } else {
    // declare / replace：关断同主谓开放事实到生效章的前一章，再追加作者事实。
    if (declaration.action === "replace") {
      for (const fact of nextFacts) {
        if (isOpenSameSubjectPredicate(fact)) {
          fact.validUntilChapter = Math.max(0, effectiveChapter - 1);
        }
      }
    }
    nextFacts.push({
      subject,
      predicate,
      object,
      validFromChapter: effectiveChapter,
      validUntilChapter: null,
      sourceChapter: state.chapter,
      declaredBy: "author",
    });
  }

  return {
    chapter: state.chapter,
    facts: nextFacts.sort((left, right) => (
      left.predicate.localeCompare(right.predicate)
      || left.object.localeCompare(right.object)
    )),
  };
}

/**
 * R122 批一/1837 号：作者声明优先——同一主谓在 `chapter` 章并存活跃的作者
 * 声明与模型推断时，只保留作者声明的最新一条（模型推断被压制）。非活跃
 * 事实与无作者声明的组不受影响。消费点：`renderCurrentStateProjection`
 * （真相 md 与 LLM 上下文装配共用）与状态读取面。
 */
export function authorPrecedenceFacts(
  facts: readonly CurrentStateFact[],
  chapter: number,
): CurrentStateFact[] {
  const active = facts.filter((fact) => isFactActiveAt(fact, chapter));
  const groups = new Map<string, CurrentStateFact[]>();
  for (const fact of active) {
    const key = `${fact.subject}\u0000${fact.predicate}`;
    const bucket = groups.get(key);
    if (bucket === undefined) groups.set(key, [fact]);
    else bucket.push(fact);
  }
  const suppressed = new Set<CurrentStateFact>();
  for (const bucket of groups.values()) {
    const authorFacts = bucket.filter((fact) => fact.declaredBy === "author");
    if (authorFacts.length === 0) continue;
    for (const fact of bucket) {
      if (fact.declaredBy !== "author") suppressed.add(fact);
    }
  }
  return active.filter((fact) => !suppressed.has(fact));
}

export const CurrentStateStateSchema = z.object({
  chapter: z.number().int().min(0),
  facts: z.array(CurrentStateFactSchema),
}).strict();

export type CurrentStateState = z.infer<typeof CurrentStateStateSchema>;

export const StateFactInputSchema = z.object({
  subject: z.string().min(1),
  predicate: z.string().min(1),
  object: z.string().min(1),
}).strict();

export type StateFactInput = z.infer<typeof StateFactInputSchema>;

export const StateFactSelectorSchema = z.object({
  subject: z.string().min(1),
  predicate: z.string().min(1),
  object: z.string().min(1).optional(),
}).strict();

export type StateFactSelector = z.infer<typeof StateFactSelectorSchema>;

export const StateFactOpsSchema = z.object({
  upsert: z.array(StateFactInputSchema),
  expire: z.array(StateFactSelectorSchema),
}).strict();

export type StateFactOps = z.infer<typeof StateFactOpsSchema>;

export const HookOpsSchema = z.object({
  upsert: z.array(HookRecordSchema),
  mention: z.array(z.string().min(1)),
  resolve: z.array(z.string().min(1)),
  defer: z.array(z.string().min(1)),
}).strict();

export type HookOps = z.infer<typeof HookOpsSchema>;

export const NewHookCandidateSchema = z.object({
  type: z.string().min(1),
  expectedPayoff: z.string().min(1),
  expectedPayoffChapter: z.number().int().min(1).optional(),
  notes: z.string(),
}).strict();

export type NewHookCandidate = z.infer<typeof NewHookCandidateSchema>;

export const RuntimeStateDeltaSchema = z.object({
  chapter: z.number().int().min(1),
  factOps: StateFactOpsSchema,
  hookOps: HookOpsSchema,
  newHookCandidates: z.array(NewHookCandidateSchema),
  chapterSummary: ChapterSummaryRowSchema.optional(),
}).strict();

export type RuntimeStateDelta = z.infer<typeof RuntimeStateDeltaSchema>;
