import { readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { TaskSignalTracker } from "../api/task-diagnostics.js";

const here = dirname(fileURLToPath(import.meta.url));
const golden = JSON.parse(
  readFileSync(join(here, "golden", "task-progress-diagnostics.json"), "utf-8"),
) as {
  comment: string;
  diagnostics: Record<string, unknown>;
  keys: string[];
};

/**
 * R109/1796 号：任务终态诊断双端同读（Rust 镜像
 * engine-rs/tests/task_progress_diagnostics.rs，include_str 同一文件）。
 * 两侧断言各自的序列化器与 golden 键序恰等、类型同形——键面漂移在两侧
 * 各自的门禁红。
 */
describe("task diagnostics shared golden (TS side)", () => {
  it("九字段键集与 golden 恰等（camelCase 两腿同形；Rust 侧键序化后同集合比对）", () => {
    const tracker = new TaskSignalTracker(1_000);
    tracker.onPhase("撰写第 3 章…");
    tracker.onProgress(42);
    tracker.onReasoningDelta();
    const diagnostics = tracker.diagnostics("error", 43_000) as unknown as Record<string, unknown>;
    expect([...Object.keys(diagnostics)].sort()).toEqual([...golden.keys].sort());
    expect([...Object.keys(golden.diagnostics)].sort()).toEqual([...golden.keys].sort());
  });

  it("字段类型与 golden 样本同形（时刻数/可空/计数）", () => {
    const tracker = new TaskSignalTracker(1_000);
    tracker.onPhase("撰写第 3 章…");
    tracker.onVisibleDelta();
    const diagnostics = tracker.diagnostics("stopped", 5_000);
    expect(typeof diagnostics.startedAt).toBe("number");
    expect(typeof diagnostics.elapsedMs).toBe("number");
    expect(diagnostics.firstResponseMs).toBeTypeOf("number");
    expect(diagnostics.lastOutputMs).toBeTypeOf("number");
    expect(diagnostics.phase).toBeTypeOf("string");
    expect(diagnostics.endReason).toBe("stopped");
    expect(diagnostics.visibleEvents).toBe(1);
    expect(diagnostics.reasoningEvents).toBe(0);
    // 无信号 → 三个时刻 null、phase null。
    const empty = new TaskSignalTracker(1_000).diagnostics("aborted", 2_000);
    expect(empty.firstResponseMs).toBeNull();
    expect(empty.lastResponseMs).toBeNull();
    expect(empty.lastOutputMs).toBeNull();
    expect(empty.phase).toBeNull();
  });

  it("tracker 信号语义：等值遥测不计可见事件、响应锚恒记", () => {
    const tracker = new TaskSignalTracker(0);
    tracker.onProgress(0);
    tracker.onProgress(0);
    expect(tracker.diagnostics("error", 10).visibleEvents).toBe(0);
    expect(tracker.diagnostics("error", 10).firstResponseMs).not.toBeNull();
    tracker.onProgress(12);
    expect(tracker.diagnostics("error", 20).visibleEvents).toBe(1);
    expect(tracker.lastSignalAt()).not.toBeNull();
  });
});
