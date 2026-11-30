/**
 * R94 批一（1731 号）：渲染进程诊断通道——错误统一收口上报。
 *
 * 收口面（v14 §3.3）：createRoot 三回调（onUncaughtError/onCaughtError/
 * onRecoverableError，React 19）+ window error / unhandledrejection 全局监听 +
 * ErrorBoundary componentDidCatch，统一走 reportRendererDiagnostic。
 *
 * 传输面：
 * - 壳内（__TAURI__.invoke 可用）：经自有壳命令 cmd_r94_report_renderer_diagnostic
 *   转发到壳日志（tracing 滚动日志）+ app_data/diagnostics/renderer.log JSONL。
 *   前端不引入 tauri-plugin-log 网页侧绑定（v11 T3 / v12 W19 裁定；壳侧已有
 *   tracing 滚动日志 M4a——再装插件即第三套滚动文件，违背「不另写第三份」约束）。
 * - 回退腿（浏览器）：POST /api/v1/diagnostics/renderer（双腿同路径端点，
 *   落 <root>/.inkos/diagnostics/renderer.log JSONL）。
 *
 * 隐私：message/stack/componentStack 先经 R92 sanitizeErrorText 清洗（查询串
 * 密钥/Bearer 脱敏 + 截断）再出端；双腿服务端写盘前再做同款脱敏（不信任
 * 传输层，哨兵测试钉住）。
 *
 * 依赖纪律：本模块刻意不 import 任何应用模块（ErrorBoundary 同款纪律——崩溃
 * 源可能是任意 import 链）；仅依赖 core 纯函数工具（叶子模块）。
 */

// 浏览器安全面子路径导入（同 ChapterTrashPanel/PromptPacksPanel 先例）：
// 不走 core 全 barrel——barrel 的服务端导出（agent-trajectory 的
// AsyncLocalStorage 等）会把 node:* 模块拖进 client 打包图。
import { sanitizeErrorText } from "@actalk/inkos-core/utils/sanitize-error";

/** 应用版本（与 packages/studio/package.json version 钉定——测试锁漂移）。 */
export const RENDERER_DIAGNOSTICS_APP_VERSION = "2.0.0";

/** 诊断端点路径（双腿同路径；相对根 = 同源 /api/v1）。 */
export const RENDERER_DIAGNOSTICS_ENDPOINT = "/api/v1/diagnostics/renderer";
/** 壳命令名（src-tauri cmd_r94_report_renderer_diagnostic）。 */
export const RENDERER_DIAGNOSTICS_COMMAND = "cmd_r94_report_renderer_diagnostic";

export type RendererDiagnosticKind =
  | "window-error"
  | "unhandled-rejection"
  | "react-uncaught"
  | "react-caught"
  | "react-recoverable"
  | "react-boundary";

/** 服务端投影白名单同源（双腿/壳写盘面只接受这六种 kind）。 */
export const RENDERER_DIAGNOSTIC_KINDS: readonly RendererDiagnosticKind[] = [
  "window-error",
  "unhandled-rejection",
  "react-uncaught",
  "react-caught",
  "react-recoverable",
  "react-boundary",
];

export interface RendererDiagnosticEntry {
  readonly kind: RendererDiagnosticKind;
  readonly message: string;
  readonly stack?: string;
  readonly componentStack?: string;
}

/** 信封（双腿/壳三方共同 JSONL 行形态；键面投影在服务端执行）。 */
export interface RendererDiagnosticReport {
  readonly ts: number;
  readonly kind: string;
  readonly message: string;
  readonly stack?: string;
  readonly componentStack?: string;
  readonly route: string;
  readonly sessionId: string;
  readonly appVersion: string;
  readonly userAgent: string;
}

/** 同签名去重窗口：同一条错误 30s 内只报一次（边界回调+根回调双通道同源收敛）。 */
export const DEDUP_WINDOW_MS = 30_000;
/** 全局限流：60s 滑动窗口最多 20 条——崩溃风暴不得打爆服务端/写爆文件。 */
export const RATE_WINDOW_MS = 60_000;
export const RATE_MAX_REPORTS = 20;
/** 单字段截断上限（双腿/壳写盘面同一数值）。 */
export const RENDERER_FIELD_MAX_CHARS = 8000;

/** 限流状态机（纯数据；工厂创建，测试可隔离实例化）。 */
export interface ReporterRateState {
  readonly lastSentAtBySignature: ReadonlyMap<string, number>;
  readonly sentAt: readonly number[];
}

export function createReporterRateState(): ReporterRateState {
  return { lastSentAtBySignature: new Map(), sentAt: [] };
}

/** 签名=message 前 200 字符（跨通道同源错误收敛到一条）。 */
export function reportSignature(message: string): string {
  return message.slice(0, 200);
}

/**
 * 时间戳是否仍在窗口内。「未来」时间戳（`sentAt > now`）视为已过期——时钟
 * 回拨（休眠唤醒 / NTP 校正 / 双系统切换）后裸比较 `now - sentAt < window`
 * 对全部既有记录恒真，上报会被整体抑制到时钟追平为止（1737 号）。
 */
function isWithinWindow(sentAt: number, now: number, windowMs: number): boolean {
  return sentAt <= now && now - sentAt < windowMs;
}

export function shouldSendReport(
  state: ReporterRateState,
  signature: string,
  now: number,
): boolean {
  const last = state.lastSentAtBySignature.get(signature);
  if (last !== undefined && isWithinWindow(last, now, DEDUP_WINDOW_MS)) return false;
  const inWindow = state.sentAt.filter((ts) => isWithinWindow(ts, now, RATE_WINDOW_MS)).length;
  return inWindow < RATE_MAX_REPORTS;
}

export function recordReportSent(
  state: ReporterRateState,
  signature: string,
  now: number,
): ReporterRateState {
  const nextMap = new Map(state.lastSentAtBySignature);
  nextMap.set(signature, now);
  // 剪枝：出窗或「未来」（时钟回拨前记下的）的签名不再参与判定，防长会话
  // 无界增长。
  const keepMs = Math.max(DEDUP_WINDOW_MS, RATE_WINDOW_MS);
  for (const [key, ts] of nextMap) {
    if (!isWithinWindow(ts, now, keepMs)) nextMap.delete(key);
  }
  const sentAt = [
    ...state.sentAt.filter((ts) => isWithinWindow(ts, now, RATE_WINDOW_MS)),
    now,
  ];
  return { lastSentAtBySignature: nextMap, sentAt };
}

let sessionSeq = 0;

export function createSessionId(): string {
  const c = globalThis.crypto;
  if (c && typeof c.randomUUID === "function") return c.randomUUID();
  if (c && typeof c.getRandomValues === "function") {
    const bytes = new Uint8Array(8);
    c.getRandomValues(bytes);
    let out = "rd-";
    for (const b of bytes) out += b.toString(16).padStart(2, "0");
    return out;
  }
  // 非加密语境回退：会话关联号仅用于日志归并，时间戳+进程内序号足够。
  sessionSeq += 1;
  return "rd-" + Date.now().toString(36) + "-" + sessionSeq;
}

export interface ReportContext {
  readonly now: number;
  readonly route: string;
  readonly sessionId: string;
  readonly appVersion: string;
  readonly userAgent: string;
}

export function buildRendererReport(
  entry: RendererDiagnosticEntry,
  ctx: ReportContext,
): RendererDiagnosticReport {
  const report: RendererDiagnosticReport = {
    ts: ctx.now,
    kind: entry.kind,
    message: sanitizeErrorText(entry.message, [], RENDERER_FIELD_MAX_CHARS),
    route: ctx.route,
    sessionId: ctx.sessionId,
    appVersion: ctx.appVersion,
    userAgent: ctx.userAgent,
    ...(entry.stack
      ? { stack: sanitizeErrorText(entry.stack, [], RENDERER_FIELD_MAX_CHARS) }
      : {}),
    ...(entry.componentStack
      ? { componentStack: sanitizeErrorText(entry.componentStack, [], RENDERER_FIELD_MAX_CHARS) }
      : {}),
  };
  return report;
}

/** React 19 ErrorInfo 的结构面（避免 import react 保持零依赖纪律）。 */
export interface ComponentStackCarrier {
  readonly componentStack?: string | null;
}

export function errorMessageOf(error: unknown): string {
  if (error instanceof Error && error.message) return error.message;
  if (typeof error === "string" && error) return error;
  return "unknown error";
}

export function stackOf(error: unknown): string | undefined {
  return error instanceof Error && typeof error.stack === "string" && error.stack
    ? error.stack
    : undefined;
}

export function componentStackOf(info: ComponentStackCarrier | null | undefined): string | undefined {
  return typeof info?.componentStack === "string" && info.componentStack
    ? info.componentStack
    : undefined;
}

interface TauriInvokeScope {
  __TAURI__?: {
    invoke?: (command: string, args?: Record<string, unknown>) => Promise<unknown>;
  };
}

export type DiagnosticsTransport = (report: RendererDiagnosticReport) => Promise<void> | void;

/**
 * 壳内走自有命令转发；回退腿 POST 双腿诊断端点。两路都 fire-and-forget：
 * 上报失败静默（诊断通道自己绝不能成为新的错误源）。
 */
export function defaultDiagnosticsTransport(report: RendererDiagnosticReport): Promise<void> | void {
  const invoke = (window as TauriInvokeScope).__TAURI__?.invoke;
  if (invoke) {
    return Promise.resolve(
      invoke(RENDERER_DIAGNOSTICS_COMMAND, { report: JSON.stringify(report) }),
    ).then(
      () => undefined,
      () => undefined,
    );
  }
  const payload = JSON.stringify(report);
  // keepalive：页面卸载瞬间（崩溃常伴随刷新/关闭）也尽量把这一条发出去。
  return fetch(RENDERER_DIAGNOSTICS_ENDPOINT, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: payload,
    keepalive: true,
  }).then(
    () => undefined,
    () => undefined,
  );
}

export interface RendererDiagnosticsReporterOptions {
  readonly transport?: DiagnosticsTransport;
  readonly now?: () => number;
  readonly route?: () => string;
  readonly sessionId?: string;
  readonly appVersion?: string;
  readonly userAgent?: string;
}

export interface RendererDiagnosticsReporter {
  report(entry: RendererDiagnosticEntry): void;
  installGlobalListeners(): () => void;
}

export function createRendererDiagnosticsReporter(
  options: RendererDiagnosticsReporterOptions = {},
): RendererDiagnosticsReporter {
  let rateState = createReporterRateState();
  const transport = options.transport ?? defaultDiagnosticsTransport;
  const now = options.now ?? (() => Date.now());
  const sessionId = options.sessionId ?? createSessionId();

  const report = (entry: RendererDiagnosticEntry): void => {
    try {
      const at = now();
      const signature = reportSignature(entry.message);
      if (!shouldSendReport(rateState, signature, at)) return;
      rateState = recordReportSent(rateState, signature, at);
      const ctx: ReportContext = {
        now: at,
        route: options.route ? options.route() : currentRouteHash(),
        sessionId,
        appVersion: options.appVersion ?? RENDERER_DIAGNOSTICS_APP_VERSION,
        userAgent: options.userAgent ?? (typeof navigator !== "undefined" ? navigator.userAgent : ""),
      };
      const payload = buildRendererReport(entry, ctx);
      void Promise.resolve(transport(payload)).catch(() => undefined);
    } catch {
      // 上报永不产生新错误
    }
  };

  const installGlobalListeners = (): (() => void) => {
    const onError = (event: ErrorEvent): void => {
      const err = event.error;
      const message =
        err instanceof Error && err.message
          ? err.message
          : typeof event.message === "string" && event.message
            ? event.message
            : "unknown error";
      report({ kind: "window-error", message, stack: stackOf(err) });
    };
    const onRejection = (event: PromiseRejectionEvent): void => {
      const reason: unknown = event.reason;
      const message =
        reason instanceof Error
          ? errorMessageOf(reason)
          : typeof reason === "string" && reason
            ? reason
            : "unhandled rejection";
      report({ kind: "unhandled-rejection", message, stack: stackOf(reason) });
    };
    window.addEventListener("error", onError);
    window.addEventListener("unhandledrejection", onRejection);
    return () => {
      window.removeEventListener("error", onError);
      window.removeEventListener("unhandledrejection", onRejection);
    };
  };

  return { report, installGlobalListeners };
}

function currentRouteHash(): string {
  try {
    return typeof window !== "undefined" && window.location ? window.location.hash : "";
  } catch {
    return "";
  }
}

// 应用单例：main.tsx 安装全局监听 + 根回调，ErrorBoundary 复用同一限流状态。
const appReporter = createRendererDiagnosticsReporter();

export function reportRendererDiagnostic(entry: RendererDiagnosticEntry): void {
  appReporter.report(entry);
}

export function installGlobalErrorReporting(): () => void {
  return appReporter.installGlobalListeners();
}
