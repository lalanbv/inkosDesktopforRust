import { describe, expect, it } from "vitest";
import { applyRuntimeStateDelta, type RuntimeStateSnapshot } from "../state/state-reducer.js";
import { clampExpectedPayoffChapter } from "../utils/hook-payoff-chapter.js";

describe("runtime state reducer contract", () => {
  it("keeps advancement history when a hook is deferred and advances it on resolution", () => {
    const operations={chapter:1,factOps:{upsert:[],expire:[]},hookOps:{upsert:[],mention:[],resolve:[],defer:["ledger"]},newHookCandidates:[]};
    const deferred=applyRuntimeStateDelta({snapshot:snapshot(),delta:operations});
    expect(deferred.hooks.hooks[0]).toMatchObject({status:"deferred",lastAdvancedChapter:0});
    const repeated=applyRuntimeStateDelta({snapshot:deferred,delta:{...operations,chapter:2}});
    expect(repeated.hooks).toEqual(deferred.hooks);
    const resolved=applyRuntimeStateDelta({snapshot:repeated,delta:{...operations,chapter:3,hookOps:{upsert:[],mention:[],resolve:["ledger"],defer:[]}}});
    expect(resolved.hooks.hooks[0]).toMatchObject({status:"resolved",lastAdvancedChapter:3});
  });

  it("applies facts, exact hook operations, and one chapter summary", () => {
    const next = applyRuntimeStateDelta({
      snapshot: snapshot(),
      delta: {
        chapter: 1,
        factOps: { upsert: [{ subject: "Lin", predicate: "location", object: "archive" }], expire: [] },
        hookOps: { upsert: [], mention: ["ledger"], resolve: [], defer: [] },
        newHookCandidates: [],
        chapterSummary: {
          chapter: 1,
          title: "Archive",
          characters: "Lin",
          events: "Lin enters the archive.",
          stateChanges: "location changed",
          hookActivity: "ledger mentioned",
          mood: "tense",
          chapterType: "investigation",
        },
      },
    });

    expect({
      chapter: next.manifest.lastAppliedChapter,
      fact: next.currentState.facts[0]?.object,
      hookStatus: next.hooks.hooks[0]?.status,
      summaries: next.chapterSummaries.rows.map((row) => row.chapter),
    }).toEqual({ chapter: 1, fact: "archive", hookStatus: "open", summaries: [1] });
  });

  it("rejects replay unless the caller explicitly re-applies the chapter", () => {
    const current = { ...snapshot(), manifest: { ...snapshot().manifest, lastAppliedChapter: 1 } };
    const delta = {
      chapter: 1,
      factOps: { upsert: [], expire: [] },
      hookOps: { upsert: [], mention: [], resolve: [], defer: [] },
      newHookCandidates: [],
    };
    expect(() => applyRuntimeStateDelta({ snapshot: current, delta })).toThrow(/goes backwards/);
    expect(applyRuntimeStateDelta({ snapshot: current, delta, allowReapply: true }).manifest.lastAppliedChapter).toBe(1);
  });

  it("rejects hook operations that do not name an existing canonical id", () => {
    expect(() => applyRuntimeStateDelta({
      snapshot: snapshot(),
      delta: {
        chapter: 1,
        factOps: { upsert: [], expire: [] },
        hookOps: { upsert: [], mention: [], resolve: ["unknown"], defer: [] },
        newHookCandidates: [],
      },
    })).toThrow(/unknown hook/);
  });

  // R104 批二/1807 号：结算指纹注入——带 sourceFingerprint 归约时，本 delta
  // 新写入/更新/推进的 hook、事实与章摘要行都打上该指纹；缺省=不打（存量
  // 形态零变化）。LLM delta 自带同名键被程序注入覆盖。
  it("stamps source fingerprint onto new derivatives and stays absent when omitted", () => {
    const base = snapshot();
    const next = applyRuntimeStateDelta({
      snapshot: base,
      delta: {
        chapter: 1,
        factOps: { upsert: [{ subject: "Lin", predicate: "location", object: "archive" }], expire: [] },
        hookOps: { upsert: [], mention: ["ledger"], resolve: ["ledger"], defer: [] },
        newHookCandidates: [],
        chapterSummary: {
          chapter: 1,
          title: "Archive",
          characters: "Lin",
          events: "Lin enters the archive.",
          stateChanges: "location changed",
          hookActivity: "ledger mentioned",
          mood: "tense",
          chapterType: "transition",
        },
      },
      sourceFingerprint: "aaaa1111aaaa1111",
    });
    expect(next.hooks.hooks[0].sourceFingerprint).toBe("aaaa1111aaaa1111");
    expect(next.currentState.facts[0]?.sourceFingerprint).toBe("aaaa1111aaaa1111");
    expect(next.chapterSummaries.rows[0]?.sourceFingerprint).toBe("aaaa1111aaaa1111");

    const unstamped = applyRuntimeStateDelta({
      snapshot: base,
      delta: {
        chapter: 1,
        factOps: { upsert: [{ subject: "Lin", predicate: "location", object: "archive" }], expire: [] },
        hookOps: { upsert: [], mention: ["ledger"], resolve: ["ledger"], defer: [] },
        newHookCandidates: [],
        chapterSummary: {
          chapter: 1,
          title: "Archive",
          characters: "Lin",
          events: "Lin enters the archive.",
          stateChanges: "location changed",
          hookActivity: "ledger mentioned",
          mood: "tense",
          chapterType: "transition",
        },
      },
    });
    expect(unstamped.hooks.hooks[0].sourceFingerprint).toBeUndefined();
    expect(unstamped.currentState.facts[0]?.sourceFingerprint).toBeUndefined();
    expect(unstamped.chapterSummaries.rows[0]?.sourceFingerprint).toBeUndefined();
  });

  // R119/1819 号：预计回收章号合并保真——「取新值，无则留旧值」，合并不丢键。
  it("preserves expectedPayoffChapter across hook merge (take new, keep old)", () => {
    const base = snapshot();
    base.hooks.hooks[0] = {
      ...base.hooks.hooks[0]!,
      expectedPayoffChapter: 12,
    };

    // 新值在场 → 取新值。
    const updated = applyRuntimeStateDelta({
      snapshot: base,
      delta: {
        chapter: 1,
        factOps: { upsert: [], expire: [] },
        hookOps: {
          upsert: [{
            hookId: "ledger",
            startChapter: 0,
            type: "mystery",
            status: "progressing",
            lastAdvancedChapter: 1,
            expectedPayoff: "Reveal the ledger origin.",
            expectedPayoffChapter: 18,
            notes: "Advanced.",
          }],
          mention: [],
          resolve: [],
          defer: [],
        },
        newHookCandidates: [],
      },
    });
    expect(updated.hooks.hooks[0]!.expectedPayoffChapter).toBe(18);

    // 新值缺席 → 留旧值（不丢键、不洗成 undefined）。
    const untouched = applyRuntimeStateDelta({
      snapshot: base,
      delta: {
        chapter: 1,
        factOps: { upsert: [], expire: [] },
        hookOps: {
          upsert: [{
            hookId: "ledger",
            startChapter: 0,
            type: "mystery",
            status: "progressing",
            lastAdvancedChapter: 1,
            expectedPayoff: "Reveal the ledger origin.",
            notes: "Advanced without a plan update.",
          }],
          mention: [],
          resolve: [],
          defer: [],
        },
        newHookCandidates: [],
      },
    });
    expect(untouched.hooks.hooks[0]!.expectedPayoffChapter).toBe(12);
  });

  // R119/1819 号：写入前范围夹紧（范围守卫不拒绝整条记录；非法输入静默忽略）。
  it("clamps expectedPayoffChapter at the write boundary without rejecting", () => {
    expect(clampExpectedPayoffChapter(3, 5, 100)).toEqual({ value: 5, clampReason: "below_current" });
    expect(clampExpectedPayoffChapter(150, 5, 100)).toEqual({ value: 100, clampReason: "above_target" });
    expect(clampExpectedPayoffChapter(250000, 5, null)).toEqual({ value: 100000, clampReason: "above_max" });
    expect(clampExpectedPayoffChapter(8, 5, 100)).toEqual({ value: 8 });
    expect(clampExpectedPayoffChapter("8", 5, 100)).toEqual({});
  });
});

function snapshot(): RuntimeStateSnapshot {
  return {
    manifest: { schemaVersion: 2, language: "en", lastAppliedChapter: 0, projectionVersion: 1 },
    currentState: { chapter: 0, facts: [] },
    hooks: { hooks: [{
      hookId: "ledger",
      startChapter: 0,
      type: "mystery",
      status: "open",
      lastAdvancedChapter: 0,
      expectedPayoff: "Reveal the ledger origin.",
      notes: "Unresolved.",
    }] },
    chapterSummaries: { rows: [] },
  };
}
