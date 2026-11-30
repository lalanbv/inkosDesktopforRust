import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  buildRendererReport,
  createRendererDiagnosticsReporter,
  createReporterRateState,
  createSessionId,
  DEDUP_WINDOW_MS,
  errorMessageOf,
  RATE_MAX_REPORTS,
  RATE_WINDOW_MS,
  recordReportSent,
  RENDERER_DIAGNOSTICS_APP_VERSION,
  RENDERER_DIAGNOSTICS_COMMAND,
  RENDERER_DIAGNOSTICS_ENDPOINT,
  RENDERER_FIELD_MAX_CHARS,
  reportSignature,
  shouldSendReport,
} from "./renderer-diagnostics";

/**
 * R94 批一（1731 号）：渲染进程诊断通道单元测试——限流状态机 / 信封构造
 * （R92 脱敏）/ 传输选择（壳 invoke vs 回退腿 POST）/ 版本钉定。
 */
describe("渲染进程诊断状态机（R94/1731 号）", () => {
  it("同签名 30s 内只报一次，窗口外放行", () => {
    let state = createReporterRateState();
    expect(shouldSendReport(state, "boom", 1000)).toBe(true);
    state = recordReportSent(state, "boom", 1000);
    expect(shouldSendReport(state, "boom", 1000 + DEDUP_WINDOW_MS - 1)).toBe(false);
    expect(shouldSendReport(state, "boom", 1000 + DEDUP_WINDOW_MS)).toBe(true);
    // 不同签名不受同签名去重影响
    expect(shouldSendReport(state, "other", 1001)).toBe(true);
  });

  it("60s 滑动窗口最多 20 条，超出全拒", () => {
    let state = createReporterRateState();
    for (let i = 0; i < RATE_MAX_REPORTS; i += 1) {
      expect(shouldSendReport(state, `sig-${i}`, 2000 + i)).toBe(true);
      state = recordReportSent(state, `sig-${i}`, 2000 + i);
    }
    expect(shouldSendReport(state, "overflow", 5000)).toBe(false);
    // 最早的记录滑出 60s 窗口后放行
    expect(shouldSendReport(state, "after-window", 2000 + RATE_WINDOW_MS)).toBe(true);
  });

  // 1737 号：时钟回拨防护——「未来」时间戳（now < ts：系统休眠唤醒 / NTP 校正 /
  // 双系统切换后的墙钟回跳）一律视为已过期；否则裸比较 `now - ts < window` 对
  // 全部既有记录恒真，上报被整体抑制到时钟追平为止（回拨多久就哑多久）。
  it("时钟回拨后限流窗口里的『未来』时间戳视为过期，上报不被整体抑制", () => {
    const STEP_BACK = 3_600_000; // 回拨 1 小时
    let state = createReporterRateState();
    const beforeJump = 10_000_000;
    for (let i = 0; i < RATE_MAX_REPORTS; i += 1) {
      state = recordReportSent(state, `sig-${i}`, beforeJump + i);
    }
    const afterJump = beforeJump - STEP_BACK;
    expect(shouldSendReport(state, "fresh-after-clock-step", afterJump)).toBe(true);
    // 下一次记账把「未来」条目清出窗口与签名表（不随回拨累积）
    state = recordReportSent(state, "fresh-after-clock-step", afterJump);
    expect(state.sentAt).toEqual([afterJump]);
    expect(state.lastSentAtBySignature.has("sig-0")).toBe(false);
  });

  it("时钟回拨后同签名去重窗口同样不抑制；正常时间轴既有语义零变化", () => {
    let state = createReporterRateState();
    state = recordReportSent(state, "boom", 5_000);
    // 回拨到该记录之前 → 视为过期，放行
    expect(shouldSendReport(state, "boom", 1_000)).toBe(true);
    // 正常时间轴：窗口内仍然抑制
    expect(shouldSendReport(state, "boom", 5_000 + DEDUP_WINDOW_MS - 1)).toBe(false);
    expect(shouldSendReport(state, "boom", 5_000 + DEDUP_WINDOW_MS)).toBe(true);
  });

  it("reportSignature 取 message 前 200 字符（跨通道同源收敛）", () => {
    const long = "x".repeat(500);
    expect(reportSignature(long)).toHaveLength(200);
    expect(reportSignature(long)).toBe(reportSignature("x".repeat(300)));
  });
});

describe("信封构造（R92 脱敏）", () => {
  it("message/stack/componentStack 经 sanitizeErrorText 清洗查询串密钥", () => {
    const report = buildRendererReport(
      {
        kind: "react-boundary",
        message: "render failed at https://api.example.com/?key=test-key-qq1",
        stack: "at fn (https://x/?api_key=test-key-qq2)",
        componentStack: "in ChapterReader",
      },
      {
        now: 1700000000000,
        route: "#/book/b1",
        sessionId: "s1",
        appVersion: "2.0.0",
        userAgent: "ua",
      },
    );
    expect(report.ts).toBe(1700000000000);
    expect(report.kind).toBe("react-boundary");
    expect(report.message).toContain("[REDACTED]");
    expect(report.message).not.toContain("test-key-qq1");
    expect(report.stack).toContain("[REDACTED]");
    expect(report.stack).not.toContain("test-key-qq2");
    expect(report.componentStack).toBe("in ChapterReader");
    expect(report.route).toBe("#/book/b1");
    expect(report.appVersion).toBe("2.0.0");
  });

  it("缺省字段不出现在信封上（投影面不带空键）", () => {
    const report = buildRendererReport(
      { kind: "window-error", message: "plain" },
      { now: 1, route: "", sessionId: "s", appVersion: "v", userAgent: "" },
    );
    expect("stack" in report).toBe(false);
    expect("componentStack" in report).toBe(false);
  });

  it("RENDERER_FIELD_MAX_CHARS 与双腿服务端/壳同值 8000", () => {
    expect(RENDERER_FIELD_MAX_CHARS).toBe(8000);
  });

  it("appVersion 钉定 studio package.json version（防常量漂移）", () => {
    const pkg = JSON.parse(
      readFileSync(join(__dirname, "../../package.json"), "utf-8"),
    ) as { version: string };
    expect(RENDERER_DIAGNOSTICS_APP_VERSION).toBe(pkg.version);
  });
});

describe("传输与工厂（R94/1731 号）", () => {
  it("命令/端点常量钉定（传输分流契约面）", () => {
    // 默认传输在 __TAURI__ 存在时走 invoke（壳命令），否则 POST 端点——
    // 契约常量在此钉死，改名即红。
    expect(RENDERER_DIAGNOSTICS_COMMAND).toBe("cmd_r94_report_renderer_diagnostic");
    expect(RENDERER_DIAGNOSTICS_ENDPOINT).toBe("/api/v1/diagnostics/renderer");
  });

  it("工厂链路：注入 transport 收到信封", () => {
    const transportCalls: string[] = [];
    const reporter = createRendererDiagnosticsReporter({
      transport: (report) => {
        transportCalls.push(report.kind);
        return undefined;
      },
      now: () => 1000,
    });
    reporter.report({ kind: "window-error", message: "boom" });
    expect(transportCalls).toEqual(["window-error"]);
  });

  it("限流命中时 transport 不被调用", () => {
    let now = 1000;
    const transport = vi.fn();
    const reporter = createRendererDiagnosticsReporter({
      transport,
      now: () => now,
      sessionId: "s-test",
    });
    reporter.report({ kind: "window-error", message: "same error" });
    reporter.report({ kind: "react-caught", message: "same error" });
    expect(transport).toHaveBeenCalledTimes(1);
    now += DEDUP_WINDOW_MS + 1;
    reporter.report({ kind: "react-caught", message: "same error" });
    expect(transport).toHaveBeenCalledTimes(2);
  });

  it("transport 抛错不上抛（诊断通道不产生新错误）", () => {
    const reporter = createRendererDiagnosticsReporter({
      transport: () => {
        throw new Error("transport down");
      },
      now: () => 1000,
    });
    expect(() =>
      reporter.report({ kind: "window-error", message: "boom" }),
    ).not.toThrow();
  });

  it("errorMessageOf 三形态归一", () => {
    expect(errorMessageOf(new Error("m1"))).toBe("m1");
    expect(errorMessageOf("m2")).toBe("m2");
    expect(errorMessageOf(undefined)).toBe("unknown error");
    expect(errorMessageOf(new Error())).toBe("unknown error");
  });

  it("createSessionId 在无 crypto 环境也有值且互异", () => {
    const a = createSessionId();
    const b = createSessionId();
    expect(a).not.toBe(b);
    expect(a.length).toBeGreaterThan(4);
  });
});
