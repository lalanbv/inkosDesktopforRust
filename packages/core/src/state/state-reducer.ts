import {
  ChapterSummariesStateSchema,
  CurrentStateStateSchema,
  HooksStateSchema,
  RuntimeStateDeltaSchema,
  StateManifestSchema,
  isFactActiveAt,
  type HookRecord,
  type ChapterSummariesState,
  type CurrentStateState,
  type HooksState,
  type RuntimeStateDelta,
  type StateManifest,
} from "../models/runtime-state.js";
import { validateRuntimeState } from "./state-validator.js";

export interface RuntimeStateSnapshot {
  readonly manifest: StateManifest;
  readonly currentState: CurrentStateState;
  readonly hooks: HooksState;
  readonly chapterSummaries: ChapterSummariesState;
}

export function applyRuntimeStateDelta(params: {
  readonly snapshot: RuntimeStateSnapshot;
  readonly delta: RuntimeStateDelta;
  readonly allowReapply?: boolean;
  /** R104 批二/1807 号：结算应用当时来源章正文的 contentFingerprint——本
   * delta 新写入/更新/推进的派生记录（hook/事实/章摘要）打上此指纹（精确档
   * 过期判定的底座）。缺省=不打（存量形态零变化）。LLM delta 里自带的同名
   * 字段一律覆盖（指纹是程序注入面，不可由模型供给）。 */
  readonly sourceFingerprint?: string;
}): RuntimeStateSnapshot {
  const snapshot = {
    manifest: StateManifestSchema.parse(params.snapshot.manifest),
    currentState: CurrentStateStateSchema.parse(params.snapshot.currentState),
    hooks: HooksStateSchema.parse(params.snapshot.hooks),
    chapterSummaries: ChapterSummariesStateSchema.parse(params.snapshot.chapterSummaries),
  };
  const delta = RuntimeStateDeltaSchema.parse(params.delta);
  const allowReapply = params.allowReapply ?? false;

  if (delta.chapter > snapshot.manifest.lastAppliedChapter + 1) {
    throw Object.assign(new Error("The previous chapter has no applied state projection."), {
      code: "STATE_PROJECTION_GAP", lastAppliedChapter: snapshot.manifest.lastAppliedChapter, requestedChapter: delta.chapter,
      firstPendingChapter: snapshot.manifest.lastAppliedChapter + 1,
    });
  }
  if (allowReapply ? delta.chapter < snapshot.manifest.lastAppliedChapter : delta.chapter <= snapshot.manifest.lastAppliedChapter) {
    throw new Error(`delta chapter ${delta.chapter} goes backwards`);
  }

  if (delta.chapterSummary && delta.chapterSummary.chapter !== delta.chapter) {
    throw new Error(`chapter summary ${delta.chapterSummary.chapter} does not match delta chapter ${delta.chapter}`);
  }

  if (
    delta.chapterSummary
    && snapshot.chapterSummaries.rows.some((row) => row.chapter === delta.chapterSummary?.chapter)
    && !allowReapply
  ) {
    throw new Error(`duplicate summary row for chapter ${delta.chapterSummary.chapter}`);
  }

  const hooks = applyHookOps(snapshot.hooks, delta, params.sourceFingerprint);
  const currentState = applyFactOps(snapshot.currentState, delta, params.sourceFingerprint);
  const chapterSummaries = applySummaryDelta(snapshot.chapterSummaries, delta, allowReapply, params.sourceFingerprint);

  const next: RuntimeStateSnapshot = {
    manifest: {
      ...snapshot.manifest,
      lastAppliedChapter: delta.chapter,
    },
    currentState,
    hooks,
    chapterSummaries,
  };

  const issues = validateRuntimeState(next);
  if (issues.length > 0) {
    throw new Error(issues.map((issue) => `${issue.code}: ${issue.message}`).join("; "));
  }

  // 803 号：插桩——reducer 输出 hooks startChapter（arbitrate 后/reducer 后对照）。
  if (process.env.WALKTHROUGH_MOCK_DEBUG === "1") {
    console.error(`[reducer-out] hooks sc: ${next.hooks.hooks.map((hook) => `${hook.hookId}:${hook.startChapter}`).join(",")}`);
  }

  return next;
}

function applyHookOps(hooksState: HooksState, delta: RuntimeStateDelta, sourceFingerprint?: string): HooksState {
  const hooksById = new Map(hooksState.hooks.map((hook) => [hook.hookId, { ...hook }]));

  for (const hook of delta.hookOps.upsert) {
    const sameHook = hooksById.get(hook.hookId);
    if (sameHook) {
      hooksById.set(sameHook.hookId, { ...mergeHookRecord(sameHook, hook), sourceFingerprint });
      continue;
    }

    // 指纹是程序注入面：覆盖 delta（LLM 供给）里的同名键。
    hooksById.set(hook.hookId, { ...hook, sourceFingerprint });
  }

  for (const hookId of delta.hookOps.resolve) {
    const existing = hooksById.get(hookId);
    if (!existing) {
      throw new Error(`cannot resolve unknown hook ${hookId}`);
    }
    if (existing.status === "superseded") throw Object.assign(new Error(`Cannot resolve superseded hook ${hookId}`), { code: "HOOK_SUPERSEDED" });
    hooksById.set(hookId, {
      ...existing,
      status: "resolved",
      lastAdvancedChapter: Math.max(existing.lastAdvancedChapter, delta.chapter),
      // 推进（resolve）发生在此章——精确档指纹随推进更新。
      sourceFingerprint,
    });
  }

  for (const hookId of delta.hookOps.defer) {
    const existing = hooksById.get(hookId);
    if (!existing) {
      throw new Error(`cannot defer unknown hook ${hookId}`);
    }
    if (existing.status === "superseded") throw Object.assign(new Error(`Cannot defer superseded hook ${hookId}`), { code: "HOOK_SUPERSEDED" });
    hooksById.set(hookId, {
      ...existing,
      status: "deferred",
      // Postponing a promise is not evidence that its narrative advanced.
      // Keep the last supported advancement rather than inventing one here.
    });
  }

  return {
    hooks: [...hooksById.values()].sort((left, right) => (
      left.startChapter - right.startChapter
      || left.lastAdvancedChapter - right.lastAdvancedChapter
      || left.hookId.localeCompare(right.hookId)
    )),
  };
}

function mergeHookRecord(existing: HookRecord, incoming: HookRecord): HookRecord {
  if (existing.status === "superseded") return existing;
  if (incoming.status === "superseded") {
    if (existing.status === "resolved") throw Object.assign(new Error(`Cannot withdraw resolved history ${existing.hookId}`), { code: "HOOK_RESOLVED_HISTORY" });
    if (!incoming.notes.trim()) throw Object.assign(new Error(`Withdrawal authority is required for ${existing.hookId}`), { code: "HOOK_WITHDRAWAL_REASON_REQUIRED" });
    return { ...existing, status: "superseded", notes: `${existing.notes}\n${incoming.notes.trim()}`.trim() };
  }
  const advanced = Math.max(existing.lastAdvancedChapter, incoming.lastAdvancedChapter);
  // R119/1819 号：预计回收章号合并——取新值，无则留旧值（无值不出键，杜绝合并丢键）。
  const expectedPayoffChapter = incoming.expectedPayoffChapter ?? existing.expectedPayoffChapter;

  return {
    ...existing,
    startChapter: Math.min(existing.startChapter, incoming.startChapter),
    type: incoming.type.trim() || existing.type,
    status: existing.status === "resolved" ? "resolved" : incoming.status,
    lastAdvancedChapter: advanced,
    expectedPayoff: incoming.expectedPayoff.trim() || existing.expectedPayoff,
    ...(expectedPayoffChapter !== undefined ? { expectedPayoffChapter } : {}),
    notes: incoming.notes.trim() || existing.notes,
  };
}

function applyFactOps(
  currentState: CurrentStateState,
  delta: RuntimeStateDelta,
  sourceFingerprint?: string,
): CurrentStateState {
  const nextFacts = currentState.facts.map((fact) => ({ ...fact }));
  const sameKey = (
    fact: CurrentStateState["facts"][number],
    selector: { readonly subject: string; readonly predicate: string; readonly object?: string },
  ) => fact.subject === selector.subject.trim()
    && fact.predicate === selector.predicate.trim()
    && (selector.object === undefined || fact.object === selector.object.trim());

  for (const selector of delta.factOps.expire) {
    for (const fact of nextFacts) {
      // R122 批二/1844 号：结算不覆寫作者聲明——作者正典優先於模型推斷。
      if (fact.declaredBy === "author") continue;
      if (isFactActiveAt(fact, delta.chapter) && sameKey(fact, selector)) fact.validUntilChapter = Math.max(0, delta.chapter - 1);
    }
  }

  for (const input of delta.factOps.upsert) {
    const fact = {
      subject: input.subject.trim(),
      predicate: input.predicate.trim(),
      object: input.object.trim(),
    };
    const exact = nextFacts.some((candidate) => isFactActiveAt(candidate, delta.chapter) && sameKey(candidate, fact));
    if (exact) continue;
    for (const candidate of nextFacts) {
      // R122 批二/1844 号：同主謂的作者聲明不被結算關斷（作者事實持續開放，
      // 投影層 authorPrecedenceFacts 壓制模型推斷）。
      if (candidate.declaredBy === "author") continue;
      if (isFactActiveAt(candidate, delta.chapter) && candidate.subject === fact.subject && candidate.predicate === fact.predicate) {
        candidate.validUntilChapter = Math.max(0, delta.chapter - 1);
      }
    }
    nextFacts.push({
      ...fact,
      validFromChapter: delta.chapter,
      validUntilChapter: null,
      sourceChapter: delta.chapter,
      sourceFingerprint,
    });
  }

  return {
    chapter: delta.chapter,
    facts: nextFacts.sort((left, right) => (
      left.predicate.localeCompare(right.predicate)
      || left.object.localeCompare(right.object)
    )),
  };
}

function applySummaryDelta(
  state: ChapterSummariesState,
  delta: RuntimeStateDelta,
  allowReapply = false,
  sourceFingerprint?: string,
): ChapterSummariesState {
  if (!delta.chapterSummary) {
    return {
      rows: [...state.rows].sort((left, right) => left.chapter - right.chapter),
    };
  }

  return {
    rows: [
      ...(allowReapply ? state.rows.filter((row) => row.chapter !== delta.chapterSummary!.chapter) : state.rows),
      { ...delta.chapterSummary, sourceFingerprint },
    ].sort((left, right) => left.chapter - right.chapter),
  };
}
