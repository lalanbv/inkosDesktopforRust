import { readFile } from "node:fs/promises";
import { join } from "node:path";
import {
  ChapterSummariesStateSchema,
  CurrentStateStateSchema,
  HooksStateSchema,
  StateManifestSchema,
  type RuntimeStateDelta,
  type HookRecord,
} from "../models/runtime-state.js";
import { renderChapterSummariesProjection, renderCurrentStateProjection, renderHooksProjection } from "./state-projections.js";
import { applyRuntimeStateDelta, type RuntimeStateSnapshot } from "./state-reducer.js";
import { bootstrapStructuredStateFromMarkdown, readStateJsonTolerant } from "./state-bootstrap.js";
import { validateRuntimeState } from "./state-validator.js";
import { arbitrateRuntimeStateDeltaHooks } from "../utils/hook-arbiter.js";
import { commitAtomicFileSet, type AtomicFileWrite } from "../utils/atomic-file-set.js";

export interface RuntimeStateArtifacts {
  readonly snapshot: RuntimeStateSnapshot;
  readonly resolvedDelta: RuntimeStateDelta;
  readonly currentStateMarkdown: string;
  readonly hooksMarkdown: string;
  readonly chapterSummariesMarkdown: string;
}

export type RuntimeStateProjection = Omit<RuntimeStateArtifacts, "resolvedDelta">;

/** The live projection and the historical checkpoint contain the same seven files. */
export function runtimeProjectionWrites(directory: string, projection: RuntimeStateProjection): AtomicFileWrite[] {
  const {snapshot} = projection;
  return [
    {relativePath:join(directory,"state","manifest.json"), content:JSON.stringify(snapshot.manifest,null,2)},
    {relativePath:join(directory,"state","current_state.json"), content:JSON.stringify(snapshot.currentState,null,2)},
    {relativePath:join(directory,"state","hooks.json"), content:JSON.stringify(snapshot.hooks,null,2)},
    {relativePath:join(directory,"state","chapter_summaries.json"), content:JSON.stringify(snapshot.chapterSummaries,null,2)},
    {relativePath:join(directory,"current_state.md"), content:projection.currentStateMarkdown},
    {relativePath:join(directory,"pending_hooks.md"), content:projection.hooksMarkdown},
    {relativePath:join(directory,"chapter_summaries.md"), content:projection.chapterSummariesMarkdown},
  ];
}

export async function createInitialRuntimeState(input: {
  readonly bookDir: string;
  readonly language: "zh" | "en";
  readonly hooks?: ReadonlyArray<HookRecord>;
}): Promise<RuntimeStateSnapshot> {
  const snapshot: RuntimeStateSnapshot = {
    manifest: StateManifestSchema.parse({
      schemaVersion: 2,
      language: input.language,
      lastAppliedChapter: 0,
      projectionVersion: 1,
    }),
    currentState: CurrentStateStateSchema.parse({ chapter: 0, facts: [] }),
    hooks: HooksStateSchema.parse({ hooks: input.hooks ?? [] }),
    chapterSummaries: ChapterSummariesStateSchema.parse({ rows: [] }),
  };
  await saveRuntimeStateSnapshot(input.bookDir, snapshot);
  return snapshot;
}

export async function loadRuntimeStateSnapshot(bookDir: string): Promise<RuntimeStateSnapshot> {
  const stateDir = join(bookDir, "story", "state");

  const [manifest, currentState, hooks, chapterSummaries] = await Promise.all([
    readStateJsonTolerant(join(stateDir, "manifest.json"), StateManifestSchema),
    readStateJsonTolerant(join(stateDir, "current_state.json"), CurrentStateStateSchema),
    readStateJsonTolerant(join(stateDir, "hooks.json"), HooksStateSchema),
    readStateJsonTolerant(join(stateDir, "chapter_summaries.json"), ChapterSummariesStateSchema),
  ]);

  if (manifest && currentState && hooks && chapterSummaries) {
    const snapshot = {
      manifest,
      currentState,
      hooks,
      chapterSummaries,
    };

    return validateLoadedSnapshot(snapshot, "persisted runtime state");
  }

  // 788 号：legacy 书（状态四件缺失或损坏）→ ensure 补齐——Rust
  // load_runtime_state_snapshot 先 bootstrap 再读的同语义镜像（此前 ENOENT
  // 直抛，Node 回退腿上 legacy 书写链失败而 Rust 腿自愈=双栈发散）。
  // 790 号审计修正：Rust 在 bootstrap 后仍走 validate_runtime_state（issues 非空
  // 即 Constraint）——镜像同款，bootstrap 派生产物不过业务校验即返回=发散残留。
  const bootstrapped = await bootstrapStructuredStateFromMarkdown({ bookDir });
  return validateLoadedSnapshot(bootstrapped, "persisted runtime state");
}

export async function loadRuntimeStateSnapshotAtChapter(params: {
  readonly bookDir: string;
  readonly chapterNumber: number;
  readonly language: "zh" | "en";
}): Promise<RuntimeStateSnapshot> {
  const snapshotDir = join(
    params.bookDir,
    "story",
    "snapshots",
    String(params.chapterNumber),
  );
  const stateDir = join(snapshotDir, "state");
  const [manifest, currentState, hooks, chapterSummaries] = await Promise.all([
    readJsonOrNull(join(stateDir, "manifest.json"), StateManifestSchema),
    readJsonOrNull(join(stateDir, "current_state.json"), CurrentStateStateSchema),
    readJsonOrNull(join(stateDir, "hooks.json"), HooksStateSchema),
    readJsonOrNull(join(stateDir, "chapter_summaries.json"), ChapterSummariesStateSchema),
  ]);

  if (manifest && currentState && hooks && chapterSummaries) {
    return validateLoadedSnapshot(
      { manifest, currentState, hooks, chapterSummaries },
      `runtime snapshot at chapter ${params.chapterNumber}`,
    );
  }

  throw new Error(`Structured runtime snapshot is incomplete at chapter ${params.chapterNumber}`);
}

export async function buildRuntimeStateArtifacts(params: {
  readonly bookDir: string;
  readonly delta: RuntimeStateDelta;
  readonly language: "zh" | "en";
  readonly allowReapply?: boolean;
  readonly allowNewHooks?: boolean;
  /** R104 批二/1807 号：结算应用当时来源章 contentFingerprint（透传 reducer
   * 打进新写入/更新/推进的派生记录）。 */
  readonly sourceFingerprint?: string;
}): Promise<RuntimeStateArtifacts> {
  const snapshot = await loadRuntimeStateSnapshot(params.bookDir);
  return buildRuntimeStateArtifactsFromSnapshot({
    snapshot,
    delta: params.delta,
    language: params.language,
    allowReapply: params.allowReapply,
    allowNewHooks: params.allowNewHooks,
    sourceFingerprint: params.sourceFingerprint,
  });
}

export function buildRuntimeStateArtifactsFromSnapshot(params: {
  readonly snapshot: RuntimeStateSnapshot;
  readonly delta: RuntimeStateDelta;
  readonly language: "zh" | "en";
  readonly allowReapply?: boolean;
  readonly allowNewHooks?: boolean;
  /** R104 批二/1807 号：结算应用当时来源章 contentFingerprint（透传 reducer）。 */
  readonly sourceFingerprint?: string;
}): RuntimeStateArtifacts {
  const { resolvedDelta } = arbitrateRuntimeStateDeltaHooks({
    hooks: params.snapshot.hooks.hooks,
    delta: params.delta,
    allowNewHooks: params.allowNewHooks,
  });
  const next = applyRuntimeStateDelta({
    snapshot: params.snapshot,
    delta: resolvedDelta,
    allowReapply: params.allowReapply,
    sourceFingerprint: params.sourceFingerprint,
  });

  return {
    snapshot: next,
    resolvedDelta,
    // 状态文档面全量（R65 1b 消费点②）：失效行带失效章，JSON 损坏走 bootstrap
    // 从 md 重建时历史无损；LLM 上下文面（forecast/真相校验）各自渲染时仍默认
    // active-only（上游 7e60e13f 语义）。
    currentStateMarkdown: renderCurrentStateProjection(next.currentState, params.language, {
      includeExpired: true,
    }),
    hooksMarkdown: renderHooksProjection(next.hooks, params.language),
    chapterSummariesMarkdown: renderChapterSummariesProjection(next.chapterSummaries, params.language),
  };
}

function validateLoadedSnapshot(
  snapshot: RuntimeStateSnapshot,
  label: string,
): RuntimeStateSnapshot {
  const issues = validateRuntimeState(snapshot);
  if (issues.length > 0) {
    const summary = issues
      .map((issue) => `${issue.code}${issue.path ? `@${issue.path}` : ""}`)
      .join(", ");
    throw new Error(`Invalid ${label}: ${summary}`);
  }
  return snapshot;
}

export async function saveRuntimeStateSnapshot(
  bookDir: string,
  snapshot: RuntimeStateSnapshot,
): Promise<void> {
  const parsed = validateLoadedSnapshot(snapshot, "runtime state save");
  // 802 号：插桩（WALKTHROUGH_MOCK_DEBUG=1）——hooks startChapter 落盘值追踪
  //（802 号 diff 环境实锤 state hooks startChapter 全被覆写为 1，upsert 携带
  // 值 3/2 消失——定位覆写发生的 save 调用点）。
  if (process.env.WALKTHROUGH_MOCK_DEBUG === "1") {
    console.error(`[state-save] ${bookDir} hooks sc: ${parsed.hooks.hooks.map((hook) => `${hook.hookId}:${hook.startChapter}`).join(",")} chapter: ${parsed.currentState.chapter}`);
  }
  const language = parsed.manifest.language;
  await commitAtomicFileSet({
    rootDir: bookDir,
    writes: [
      { relativePath: join("story", "state", "manifest.json"), content: `${JSON.stringify(parsed.manifest, null, 2)}\n` },
      { relativePath: join("story", "state", "current_state.json"), content: `${JSON.stringify(parsed.currentState, null, 2)}\n` },
      { relativePath: join("story", "state", "hooks.json"), content: `${JSON.stringify(parsed.hooks, null, 2)}\n` },
      { relativePath: join("story", "state", "chapter_summaries.json"), content: `${JSON.stringify(parsed.chapterSummaries, null, 2)}\n` },
      { relativePath: join("story", "current_state.md"), content: renderCurrentStateProjection(parsed.currentState, language, { includeExpired: true }) },
      { relativePath: join("story", "pending_hooks.md"), content: renderHooksProjection(parsed.hooks, language) },
      { relativePath: join("story", "chapter_summaries.md"), content: renderChapterSummariesProjection(parsed.chapterSummaries, language) },
    ],
  });
}

async function readJson<T>(
  path: string,
  schema: { parse(value: unknown): T },
): Promise<T> {
  const raw = await readFile(path, "utf-8");
  return schema.parse(JSON.parse(raw));
}

async function readJsonOrNull<T>(
  path: string,
  schema: { parse(value: unknown): T },
): Promise<T | null> {
  try {
    return await readJson(path, schema);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}
