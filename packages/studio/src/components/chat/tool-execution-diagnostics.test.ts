import { describe, expect, it } from "vitest";
import { failureDiagnosticsCopy } from "./ToolExecutionSteps";

/**
 * R109 批三/1797 号：失败卡诊断文案按 endReason 分中止原因——首事件超时/
 * 输出中断/已停止/其它。必红变异靶：把首事件与中断两分支合并成同一文案，
 * 「首事件超时」用例红（错误面不再区分两种原因）。
 */
describe("failureDiagnosticsCopy", () => {
  const base = {
    startedAt: 0,
    firstResponseMs: null,
    lastResponseMs: null,
    phase: null,
    visibleEvents: 0,
    reasoningEvents: 0,
  };

  it("first-event-timeout：全程无输出（elapsedMs 锚）", () => {
    const copy = failureDiagnosticsCopy({ ...base, elapsedMs: 42_000, lastOutputMs: null, endReason: "first-event-timeout" });
    expect(copy).toContain("未返回任何输出");
    expect(copy).toContain("42");
  });

  it("output-interrupted：有过输出后停摆（lastOutputMs 锚）", () => {
    const copy = failureDiagnosticsCopy({ ...base, elapsedMs: 60_000, lastOutputMs: 15_000, endReason: "output-interrupted" });
    expect(copy).toContain("输出中断");
    expect(copy).toContain("15");
    expect(copy).not.toContain("60");
  });

  it("stopped：用户中止不冠失败语义", () => {
    const copy = failureDiagnosticsCopy({ ...base, elapsedMs: 5_000, lastOutputMs: 1_000, endReason: "stopped" });
    expect(copy).toContain("已按您的请求停止");
  });

  it("error 兜底：有输出证据给无输出时长，无证据给通用中止", () => {
    const withOutput = failureDiagnosticsCopy({ ...base, elapsedMs: 30_000, lastOutputMs: 12_000, endReason: "error" });
    expect(withOutput).toContain("无输出后中止");
    expect(withOutput).toContain("12");
    const bare = failureDiagnosticsCopy({ ...base, elapsedMs: 30_000, lastOutputMs: null, endReason: "error" });
    expect(bare).toContain("已中止");
  });
});
