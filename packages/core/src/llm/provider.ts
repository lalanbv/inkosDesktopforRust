import {TextModelCall, type TextModelAttempt} from './text-call-evidence.js';
import type { LLMConfig } from "../models/project.js";
// 1792 号（R120 批二）：streamSimple/completeSimple 是旧全局分发器别名，
// 1.8.0 只在 /compat 兼容入口提供（与 getModel 同批，终态走 api 工厂/模型集合）。
import {
  streamSimple as piStreamSimple,
  completeSimple as piCompleteSimple,
} from "@earendil-works/pi-ai/compat";
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai";
import type {
  Api as PiApi,
  Model as PiModel,
  Context as PiContext,
  AssistantMessage,
  AssistantMessageEvent,
  AssistantMessageEventStream,
} from "@earendil-works/pi-ai";
import { resolveServicePreset } from "./service-presets.js";
import { getEndpoint } from "./providers/index.js";
import { lookupModel } from "./providers/lookup.js";
import { applyModelRequestCapabilities, resolveChatCompat } from "./model-request-capabilities.js";
import { fetchWithProxy } from "../utils/proxy-fetch.js";
import { isApiKeyOptionalForEndpoint } from "../utils/llm-endpoint-auth.js";
import { recordRunLogCall } from "../utils/run-log.js";
import { sanitizeErrorText } from "../utils/sanitize-error.js";
import {
  parseRetryAfterDelayMs,
  RETRY_AFTER_CAP_MS,
} from "./retry-after.js";
import { acquireServiceSlot } from "./service-limiter.js";
import { createLeadingThinkTagStripper, stripLeadingThinkBlock } from "./think-tag-stripper.js";
import {
  agentTrajectoryHeaders,
  beginAgentModelCall,
} from "./agent-trajectory.js";
import type { LLMApiFormat } from "./api-format.js";


// === Streaming Monitor Types ===

export interface StreamProgress {
  readonly elapsedMs: number;
  readonly totalChars: number;
  readonly chineseChars: number;
  readonly status: "streaming" | "done";
  /**
   * R109/1796 号：服务端记录的最近一次产出（非空增量）时刻（epoch ms）；
   * 尚无产出时为 null。界面「距最近一次有效输出」以它为准，不依赖事件到达时刻。
   */
  readonly lastOutputAt: number | null;
}

export type OnStreamProgress = (progress: StreamProgress) => void;

/**
 * R110/1835 号：输出上限撞顶的有界补救通知（v20 深化三 §4.5）。
 *
 * 撞顶（finish_reason=length/max_tokens）且空正文时，放大输出额度并把推理
 * 档降为关闭后重试**恰好一次**；本回调在重试发起前通知（attempt 从 1 起，
 * 带重试用的放大额度）。验收口径：补救成功的事件带「第几次重试」；只重试
 * 一次。
 */
export interface LLMRetryNotice {
  readonly attempt: number;
  readonly kind: "output-limit";
  readonly maxTokens: number;
}

const INKOS_USER_AGENT = "InkOS/2.0.0";
const UNKNOWN_MODEL_FALLBACK_MAX_TOKENS = 8192 * 3;
const TRANSIENT_LLM_RETRIES = 2;
const DEFAULT_FIRST_STREAM_EVENT_TIMEOUT_MS = 120_000;
const DEFAULT_STREAM_IDLE_TIMEOUT_MS = 90_000;
const DEFAULT_PIPELINE_FIRST_STREAM_EVENT_TIMEOUT_MS = 300_000;
const DEFAULT_PIPELINE_STREAM_IDLE_TIMEOUT_MS = 180_000;
// R110/1835 号：有界补救三常量（都有名字——AW8「写成有名字的量」）。
/** 撞顶补救只重试一次。 */
const OUTPUT_LIMIT_RETRY_ATTEMPTS = 1;
/** 重试的输出额度放大倍数。 */
const OUTPUT_LIMIT_RETRY_TOKEN_SCALE = 2;
/** 放大不足时的最小增量（原额度太小时保证有意义的扩容）。 */
const OUTPUT_LIMIT_RETRY_MIN_EXTRA_TOKENS = 4096;
/**
 * 首事件超时随提示规模自适应：每估算 token 的预填耗时（保守值——预填是
 * prompt 处理时间，量级随模型波动，10ms/token 只在长提示时显著抬升）。
 */
const FIRST_EVENT_ADAPTIVE_MS_PER_TOKEN = 10;
/** 自适应抬升的总上限（基线的倍数封顶——「预估预填耗时加余量，设总上限」）。 */
const FIRST_EVENT_ADAPTIVE_CAP_SCALE = 2;

export interface StreamDeadlineOptions {
  readonly firstEventTimeoutMs?: number;
  readonly idleTimeoutMs?: number;
}

export class LLMStreamInactivityError extends Error {
  constructor(
    readonly stage: "first-event" | "idle",
    readonly timeoutMs: number,
  ) {
    super(stage === "first-event"
      ? `LLM stream produced no event within ${timeoutMs}ms`
      : `LLM stream produced no new event for ${timeoutMs}ms`);
    this.name = "LLMStreamInactivityError";
  }
}

export class LLMRequestTimeoutError extends Error {
  readonly code = "LLM_REQUEST_TIMEOUT";
  constructor(readonly timeoutMs: number) {
    super(`LLM request did not complete within ${timeoutMs}ms`);
    this.name = "LLMRequestTimeoutError";
  }
}

/**
 * R110/1835 号：首事件超时的自适应公式（纯函数，单测钉：长提示抬升封顶基线
 * ×2；短提示/零估算恒基线——「长提示下不误杀，短提示下不放宽」）。
 */
export function adaptiveFirstEventTimeout(baseline: number, promptTokensEstimate: number): number {
  const estimate = promptTokensEstimate;
  if (!(estimate > 0)) return baseline;
  // 最小步进阈值：估算增量不足基线 5% 时维持基线（「短提示下不放宽」）。
  const delta = estimate * FIRST_EVENT_ADAPTIVE_MS_PER_TOKEN;
  if (delta < baseline * 0.05) return baseline;
  const cap = baseline * FIRST_EVENT_ADAPTIVE_CAP_SCALE;
  return Math.min(cap, baseline + delta);
}

/** Buffered responses have a total request deadline, not a stream inactivity clock. */
export function createRequestDeadline(callerSignal?: AbortSignal) {
  const timeoutMs = readPositiveTimeout(process.env.INKOS_LLM_REQUEST_TIMEOUT_MS, 300_000);
  const controller = new AbortController();
  let error: LLMRequestTimeoutError | undefined;
  const timer = setTimeout(() => {
    error = new LLMRequestTimeoutError(timeoutMs);
    controller.abort(error);
  }, timeoutMs);
  timer.unref?.();
  return {
    signal: callerSignal ? AbortSignal.any([callerSignal, controller.signal]) : controller.signal,
    timeoutError: () => error,
    // No-op on the buffered path (no stream-activity clock); keeps the
    // chatCompletion deadline call sites uniform across both deadline families.
    activity: () => {},
    stop: () => clearTimeout(timer),
  };
}

export interface StreamActivityDeadline {
  readonly signal: AbortSignal;
  readonly activity: () => void;
  readonly stop: () => void;
  readonly timeoutError: () => LLMStreamInactivityError | undefined;
}

export function createStreamActivityDeadline(
  callerSignal?: AbortSignal,
  defaults: Required<StreamDeadlineOptions> = {
    firstEventTimeoutMs: DEFAULT_FIRST_STREAM_EVENT_TIMEOUT_MS,
    idleTimeoutMs: DEFAULT_STREAM_IDLE_TIMEOUT_MS,
  },
  overrides?: StreamDeadlineOptions,
  /** R110/1835 号：提示规模估算（tokens）——缺省档的首事件超时随它自适应。 */
  promptTokensEstimate?: number,
): StreamActivityDeadline {
  // R110/1835 号：自适应只作用于**缺省档**（env 与显式 override 都未给时）：
  // 首事件 = 基线 + 估算预填耗时（每 token 10ms），封顶基线 ×2（总上限）。
  // 长提示不误杀、短提示（增量可忽略）不放宽；env/override 显式即完全尊重
  // 操作者意图，不自适应。
  const adaptiveFirstEvent = (baseline: number): number =>
    adaptiveFirstEventTimeout(baseline, promptTokensEstimate ?? 0);
  const envFirstEvent = readPositiveTimeout(process.env.INKOS_LLM_FIRST_EVENT_TIMEOUT_MS, 0);
  const overrideFirstEvent = readPositiveTimeout(overrides?.firstEventTimeoutMs, 0);
  const explicitFirstEvent = envFirstEvent > 0 ? envFirstEvent : overrideFirstEvent > 0 ? overrideFirstEvent : 0;
  const firstEventTimeoutMs = explicitFirstEvent > 0
    ? explicitFirstEvent
    : adaptiveFirstEvent(defaults.firstEventTimeoutMs);
  const idleTimeoutMs = readPositiveTimeout(
    process.env.INKOS_LLM_STREAM_IDLE_TIMEOUT_MS,
    readPositiveTimeout(overrides?.idleTimeoutMs, defaults.idleTimeoutMs),
  );
  const controller = new AbortController();
  const signal = callerSignal
    ? AbortSignal.any([callerSignal, controller.signal])
    : controller.signal;
  let timeoutError: LLMStreamInactivityError | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;

  const arm = (stage: "first-event" | "idle", timeoutMs: number) => {
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => {
      timeoutError = new LLMStreamInactivityError(stage, timeoutMs);
      controller.abort(timeoutError);
    }, timeoutMs);
    timer.unref?.();
  };
  arm("first-event", firstEventTimeoutMs);

  return {
    signal,
    activity: () => {
      if (!signal.aborted) arm("idle", idleTimeoutMs);
    },
    stop: () => {
      if (timer) clearTimeout(timer);
      timer = undefined;
    },
    timeoutError: () => timeoutError,
  };
}

function readPositiveTimeout(value: string | number | undefined, fallback: number): number {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : fallback;
}

export function guardAssistantMessageStream<TApi extends PiApi>(
  model: PiModel<TApi>,
  start: (signal: AbortSignal) => AssistantMessageEventStream,
  callerSignal?: AbortSignal,
  deadlineOptions?: StreamDeadlineOptions,
): AssistantMessageEventStream {
  const guarded = createAssistantMessageEventStream();

  void (async () => {
    let lastError: unknown;
    for (let attempt = 0; attempt <= TRANSIENT_LLM_RETRIES; attempt += 1) {
      const deadline = createStreamActivityDeadline(callerSignal, undefined, deadlineOptions);
      let terminalSeen = false;
      let externallyVisibleEvents = 0;
      try {
        const upstream = start(deadline.signal);
        const iterator = upstream[Symbol.asyncIterator]();
        while (true) {
          const next = await nextWithAbort(iterator, deadline.signal);
          if (next.done) break;
          const event = next.value;
          if (("delta" in event && event.delta.length > 0)
            || event.type === "toolcall_start" || event.type === "toolcall_end"
            || event.type === "done" || event.type === "error") deadline.activity();
          if (event.type === "error" && externallyVisibleEvents === 0
            && isTransientLLMHttpError(new Error(event.error.errorMessage ?? ""))) {
            throw new Error(event.error.errorMessage);
          }
          if (((event.type === "text_delta" || event.type === "toolcall_delta") && event.delta.length > 0)
            || event.type === "toolcall_start" || event.type === "toolcall_end") {
            externallyVisibleEvents += 1;
          }
          terminalSeen ||= event.type === "done" || event.type === "error";
          guarded.push(event.type === "done" && event.reason === "length"
            ? { ...event, message: { ...event.message, content: event.message.content.filter((part) => part.type !== "toolCall") } }
            : event);
        }
        if (!terminalSeen) throw new Error("LLM stream ended without a terminal event");
        return;
      } catch (error) {
        lastError = deadline.timeoutError() ?? error;
        const retryableZeroEventFailure = externallyVisibleEvents === 0
          && !(lastError instanceof LLMStreamInactivityError)
          && (isTransientLLMHttpError(lastError) || isTransientLLMTransportError(lastError))
          && !callerSignal?.aborted
          && attempt < TRANSIENT_LLM_RETRIES;
        if (!retryableZeroEventFailure) break;
        deadline.stop();
        if (!(lastError instanceof LLMStreamInactivityError)) {
          try { await abortableDelay(800 * (attempt + 1), callerSignal); }
          catch (error) { lastError = error; break; }
        }
      } finally {
        deadline.stop();
      }
    }
    const message: AssistantMessage & {errorCode?: string} = {
      role: "assistant", content: [], api: model.api, provider: model.provider, model: model.id,
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
      stopReason: callerSignal?.aborted ? "aborted" : "error",
      errorMessage: lastError instanceof Error ? lastError.message : String(lastError),
      ...(lastError instanceof LLMStreamInactivityError ? {errorCode:"MODEL_STREAM_INACTIVITY"} : {}),
      timestamp: Date.now(),
    };
    guarded.push({ type: "error", reason: message.stopReason === "aborted" ? "aborted" : "error", error: message });
  })();

  return guarded;
}

async function nextWithAbort<T>(
  iterator: AsyncIterator<T>,
  signal: AbortSignal,
): Promise<IteratorResult<T>> {
  if (signal.aborted) throw signal.reason;
  return new Promise<IteratorResult<T>>((resolve, reject) => {
    const onAbort = () => reject(signal.reason ?? new Error("LLM stream aborted"));
    signal.addEventListener("abort", onAbort, { once: true });
    void iterator.next().then(resolve, reject).finally(() => {
      signal.removeEventListener("abort", onAbort);
    });
  });
}

function isByteString(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    if (value.charCodeAt(i) > 255) return false;
  }
  return true;
}

function isValidHeaderName(value: string): boolean {
  return /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/.test(value);
}

function sanitizeHttpHeaders(headers?: Record<string, string>): Record<string, string> | undefined {
  if (!headers) return undefined;
  const sanitized: Record<string, string> = {};
  for (const [key, value] of Object.entries(headers)) {
    if (!isValidHeaderName(key)) continue;
    if (!isByteString(value)) continue;
    sanitized[key] = value;
  }
  return Object.keys(sanitized).length > 0 ? sanitized : undefined;
}

function mergeUserAgent(headers?: Record<string, string>): Record<string, string> {
  return { "User-Agent": INKOS_USER_AGENT, ...(sanitizeHttpHeaders(headers) ?? {}) };
}

export function createStreamMonitor(
  onProgress?: OnStreamProgress,
  intervalMs: number = 10000,
): { readonly onChunk: (text: string) => void; readonly stop: () => void } {
  let totalChars = 0;
  let chineseChars = 0;
  // R109/1796 号：最近一次产出（非空增量）的服务端时刻；首字即发一次
  // （首字信号），此后按 intervalMs 墙钟续发（无新字也发——等值不推进
  // 的判定在客户端判据表）。
  let lastOutputAt: number | null = null;
  const startTime = Date.now();
  let timer: ReturnType<typeof setInterval> | undefined;

  const emit = (status: "streaming" | "done"): void => {
    onProgress?.({
      elapsedMs: Date.now() - startTime,
      totalChars,
      chineseChars,
      status,
      lastOutputAt,
    });
  };

  if (onProgress) {
    timer = setInterval(() => emit("streaming"), intervalMs);
  }

  return {
    onChunk(text: string): void {
      totalChars += text.length;
      chineseChars += (text.match(/[\u4e00-\u9fff]/g) || []).length;
      if (text.length === 0 || !onProgress) return;
      const firstOutput = lastOutputAt === null;
      lastOutputAt = Date.now();
      if (firstOutput) emit("streaming");
    },
    stop(): void {
      if (timer !== undefined) {
        clearInterval(timer);
        timer = undefined;
      }
      emit("done");
    },
  };
}

// === Shared Types ===

export interface LLMResponse {
  readonly content: string;
  readonly usage: {
    readonly promptTokens: number;
    readonly completionTokens: number;
    readonly totalTokens: number;
  };
}

/** Pi separates uncached input from cache reads and writes. InkOS reports total prompt tokens. */
export function piPromptTokens(usage: AssistantMessage["usage"]): number {
  return usage.input + usage.cacheRead + usage.cacheWrite;
}

export interface LLMMessage {
  readonly role: "system" | "user" | "assistant";
  readonly content: string;
}

export interface LLMClient {
  readonly provider: "openai" | "anthropic";
  readonly service?: string;
  readonly configSource?: LLMConfig["configSource"];
  readonly apiFormat: LLMApiFormat;
  readonly stream: boolean;
  readonly proxyUrl?: string;
  readonly _piModel?: PiModel<PiApi>;
  readonly _apiKey?: string;
  /** R79/1726 号：服务级在途上限（inkos.json 服务条目 `maxInFlight`；缺省不限）。 */
  readonly _maxInFlight?: number;
  readonly defaults: {
    readonly temperature?: number;
    /**
     * Per-call fallback: 当 agent 调 chat() 不传 options.maxTokens 时用这个值。
     * 命中模型卡时来自 providers bank 的 modelCard.maxOutput；未知模型走写作兜底预算。
     */
    readonly maxTokens: number;
    readonly thinkingBudget: number;
    readonly extra: Record<string, unknown>;
  };
}

// === Factory ===

function modelProperties(service: string, model: string) {
  const card = lookupModel(service, model);
  return {id: card?.deploymentName ?? model, name: model, contextWindow: card?.contextWindowTokens ?? 128_000,
    maxTokens: card?.maxOutput ?? UNKNOWN_MODEL_FALLBACK_MAX_TOKENS};
}

/** Change the selected model while retaining this client's transport and credentials. */
export function withLLMModel(client: LLMClient, model: string): LLMClient {
  const base = client._piModel;
  // Embedders can provide a transport without a registered Pi model.
  if (!base || base.name === model || base.id === model) return client;
  const properties = modelProperties(client.service ?? "custom", model);
  return {...client, _piModel: {...base, ...properties}, defaults: {...client.defaults, maxTokens: properties.maxTokens}};
}

export function createLLMClient(config: LLMConfig): LLMClient {
  const properties = modelProperties(config.service ?? "custom", config.model);
  const defaults = {
    temperature: config.temperature,
    maxTokens: properties.maxTokens,
    thinkingBudget: config.thinkingBudget ?? 0,
    extra: config.extra ?? {},
  };

  const apiFormat = config.apiFormat ?? "chat";
  const stream = config.stream ?? true;

  // --- Build pi-ai Model object ---
  const serviceName = config.service ?? "custom";
  const preset = resolveServicePreset(serviceName);
  const inkosProvider = getEndpoint(serviceName);

  const piApi = resolvePiApi(serviceName, config.apiFormat, (inkosProvider?.api ?? preset?.api) as PiApi) as PiApi;
  const baseUrl = config.baseUrl || inkosProvider?.baseUrl || preset?.baseUrl || "";
  const extraHeaders = sanitizeHttpHeaders(config.headers ?? parseEnvHeaders());
  const compat = piApi === "openai-completions"
    ? resolveChatCompat(inkosProvider?.compat)
    : undefined;

  const provider = config.provider === "anthropic" || piApi === "anthropic-messages" ? "anthropic" : "openai";
  // pi-ai provider 字段：大多数情况 pi-ai 会按 baseUrl 自动嗅探（openrouter.ai / api.z.ai /
  // api.x.ai / deepseek.com / anthropic.com 等）。这里只列 pi-ai 嗅探不到、需要显式指定的少数情况。
  let piProvider: string;
  if (inkosProvider?.id === "google") piProvider = "google";
  else if (inkosProvider?.id === "zhipu") piProvider = "zai";
  else if (inkosProvider?.id === "openrouter") piProvider = "openrouter";
  else if (inkosProvider?.id === "githubCopilot") piProvider = "githubCopilot";
  else if (inkosProvider?.id === "ollama") piProvider = "ollama";
  else if (inkosProvider?.api === "anthropic-messages") piProvider = "anthropic";
  else piProvider = provider;

  const piModel: PiModel<PiApi> = {
    ...properties,
    api: piApi,
    provider: piProvider,
    baseUrl,
    // 注意：piModel.reasoning 是"激活 reasoning 模式"标志（会让 pi-ai 把 system 改成 developer role 等），
    // 不是"模型能力"标签。只有用户显式配了 thinkingBudget > 0 才启用 reasoning mode。
    // 千万不要从 lobe abilities.reasoning 自动推导，否则 Moonshot 这类不支持 developer role 的服务
    // 会把 content 吃掉，只返回 reasoning_content（见 R4 bug 1 诊断）。
    reasoning: (config.thinkingBudget ?? 0) > 0,
    input: ["text"] as ("text" | "image")[],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    ...(extraHeaders ? { headers: extraHeaders } : {}),
    ...(compat ? { compat } : {}),
  };

  return {
    provider,
    service: serviceName,
    configSource: config.configSource,
    apiFormat,
    stream,
    proxyUrl: config.proxyUrl,
    _piModel: piModel,
    _apiKey: config.apiKey,
    // R79/1726 号：服务条目（按服务名匹配）的 maxInFlight——chatCompletion
    // 两条链入口据此取服务槽位（缺省 undefined = 不限，直通零开销）。
    _maxInFlight: config.services?.find((entry) => entry.service === serviceName)
      ?.maxInFlight,
    defaults,
  };
}

function resolvePiApi(
  serviceName: string,
  apiFormat: LLMConfig["apiFormat"] | undefined,
  presetApi: PiApi | undefined,
): PiApi {
  if (serviceName === "custom") {
    if (apiFormat === "anthropic") return "anthropic-messages";
    return apiFormat === "responses" ? "openai-responses" : "openai-completions";
  }
  return (presetApi ?? "openai-completions") as PiApi;
}

function parseEnvHeaders(): Record<string, string> | undefined {
  const raw = process.env.INKOS_LLM_HEADERS;
  if (!raw) return undefined;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, string>;
    }
  } catch {
    // not JSON — treat as single "Key: Value" pair
    const idx = raw.indexOf(":");
    if (idx > 0) {
      return { [raw.slice(0, idx).trim()]: raw.slice(idx + 1).trim() };
    }
  }
  return undefined;
}

// === Partial Response（流式生成中途被掐断）===
// 语义：内容不完整、不可信。由 withTransientLLMRetry 整体重新生成；
// 重试耗尽后如实抛错。绝不把半截内容当成功返回（那会产出写到一半就
// 结束的章节/设定文件）。partialContent 仅用于错误诊断。

export class PartialResponseError extends Error {
  readonly partialContent: string;
  readonly code: "MODEL_OUTPUT_LIMIT" | "LLM_STREAM_INTERRUPTED";
  readonly reason: "output-limit" | "interrupted";

  constructor(
    partialContent: string,
    cause: unknown,
    reason: "output-limit" | "interrupted" = "interrupted",
  ) {
    super(`Stream interrupted after ${partialContent.length} chars: ${String(cause)}`, { cause });
    this.code = reason === "output-limit" ? "MODEL_OUTPUT_LIMIT" : "LLM_STREAM_INTERRUPTED";
    this.name = "PartialResponseError";
    this.partialContent = partialContent;
    this.reason = reason;
  }
}

export class ContextWindowExceededError extends Error {
  readonly estimatedInputTokens: number;
  readonly reservedOutputTokens: number;
  readonly contextWindow: number;

  constructor(params: {
    readonly estimatedInputTokens: number;
    readonly reservedOutputTokens: number;
    readonly contextWindow: number;
    readonly model: string;
  }) {
    super(
      `InkOS context window guard: estimated input ${params.estimatedInputTokens} tokens + ` +
      `reserved output ${params.reservedOutputTokens} tokens exceeds context window ${params.contextWindow} ` +
      `for model "${params.model}". Please compress the active book/session context before retrying; ` +
      `InkOS will not truncate semantic text automatically.`,
    );
    this.name = "ContextWindowExceededError";
    this.estimatedInputTokens = params.estimatedInputTokens;
    this.reservedOutputTokens = params.reservedOutputTokens;
    this.contextWindow = params.contextWindow;
  }
}

/** Keys managed by the provider layer — prevent extra from overriding them. */
const RESERVED_KEYS = new Set(["max_tokens", "temperature", "model", "messages", "stream"]);

function stripReservedKeys(extra: Record<string, unknown>): Record<string, unknown> {
  const result: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(extra)) {
    if (!RESERVED_KEYS.has(key)) result[key] = value;
  }
  return result;
}

// === Fixed-Temperature Model Clamp ===
//
// 部分 thinking 模型（如 Moonshot kimi-k2.5/k2.6、kimi-k2-thinking）的 API
// 硬要求 temperature === 1，其他值会被直接 400 拒绝（Moonshot 返回
// `invalid temperature: only 1 is allowed for this model`）。
//
// 仅处理调用方显式指定的温度；未指定时使用服务端默认值。
// 如果模型卡标了服务端固定温度约束，就统一 clamp 并提示一次。
//
// 这个字段只表达"服务端硬约束"，普通模型不要标，避免误伤 per-call 调参。

const warnedFixedTemperatureModels = new Set<string>();

/**
 * 模型卡固定温度钳制。`chatCompletion` 在客户端边界调用；交互聊天的 agent
 * 传输（pi-agent）不经过 `chatCompletion`，由调用方在把配置的「随机性」交给
 * 会话前调用（两腿同一规则：配置了就发并按卡钳制，没配置就不发）。
 */
export function clampTemperatureForModel(
  service: string | undefined,
  model: string,
  requested: number | undefined,
): number | undefined {
  if (requested === undefined) return undefined;
  const card = service ? lookupModel(service, model) : undefined;
  if (card?.temperature === undefined) return requested;
  const locked = card.temperature;
  if (requested === locked) return locked;
  if (!warnedFixedTemperatureModels.has(model)) {
    warnedFixedTemperatureModels.add(model);
    console.warn(
      `[inkos] 模型 "${model}" API 要求 temperature=${locked}，已 clamp（原值 ${requested}）`,
    );
  }
  return locked;
}

// 仅测试用：清空 warning 去重集合。
export function __resetFixedTemperatureWarnings(): void {
  warnedFixedTemperatureModels.clear();
}

export function estimateTextTokens(text: string): number {
  if (!text) return 0;
  const cjk = text.match(/[\u3400-\u9fff]/g)?.length ?? 0;
  const nonCjk = text.length - cjk;
  return Math.ceil(cjk + nonCjk / 4);
}

function estimateJsonTokens(value: unknown): number {
  try {
    return estimateTextTokens(JSON.stringify(value) ?? "");
  } catch {
    return estimateTextTokens(String(value));
  }
}

function estimateLLMMessagesTokens(messages: ReadonlyArray<LLMMessage>): number {
  return messages.reduce((total, message) => total + estimateTextTokens(message.content), 0);
}

type PiMessageContent = PiContext["messages"][number]["content"];

// A conservative visual-input allowance, not a billing estimate. Base64 is
// transport encoding and must never be counted as natural-language tokens.
export const ESTIMATED_IMAGE_TOKENS = 4096;

function estimatePiContentTokens(content: PiMessageContent): number {
  if (typeof content === "string") return estimateTextTokens(content);
  let total = 0;
  for (const block of content) {
    if (block.type === "text") {
      total += estimateTextTokens(typeof block.text === "string" ? block.text : "");
      continue;
    }
    if (block.type === "thinking") {
      total += estimateTextTokens(typeof block.thinking === "string" ? block.thinking : "");
      continue;
    }
    if (block.type === "toolCall") {
      total += estimateTextTokens(typeof block.name === "string" ? block.name : "");
      total += estimateTextTokens(typeof block.id === "string" ? block.id : "");
      total += estimateJsonTokens(block.arguments);
      continue;
    }
    if (block.type === "image") {
      total += estimateTextTokens(typeof block.mimeType === "string" ? block.mimeType : "");
      total += ESTIMATED_IMAGE_TOKENS;
      continue;
    }
    total += estimateJsonTokens(block);
  }
  return total;
}

export function estimatePiContextTokens(context: PiContext): number {
  let total = estimateTextTokens(context.systemPrompt ?? "");
  for (const message of context.messages) {
    total += estimateTextTokens(message.role);
    if (message.role === "assistant") {
      total += estimatePiContentTokens(message.content);
      total += estimateTextTokens(message.model ?? "");
      total += estimateTextTokens(message.provider ?? "");
      total += estimateTextTokens(message.api ?? "");
      continue;
    }
    if (message.role === "toolResult") {
      total += estimateTextTokens(message.toolCallId);
      total += estimateTextTokens(message.toolName);
      total += estimatePiContentTokens(message.content);
      continue;
    }
    total += estimatePiContentTokens(message.content);
  }
  if (context.tools && context.tools.length > 0) {
    total += estimateJsonTokens(context.tools);
  }
  return total;
}

export function assertWithinContextWindow(params: {
  readonly piModel: PiModel<PiApi>;
  readonly model: string;
  readonly estimatedInputTokens: number;
  readonly reservedOutputTokens: number;
}): void {
  const contextWindow = params.piModel.contextWindow;
  if (!Number.isFinite(contextWindow) || contextWindow <= 0) return;
  if (params.estimatedInputTokens + params.reservedOutputTokens <= contextWindow) return;
  throw new ContextWindowExceededError({
    estimatedInputTokens: params.estimatedInputTokens,
    reservedOutputTokens: params.reservedOutputTokens,
    contextWindow,
    model: params.model,
  });
}

// === Error Wrapping ===

class LLMProviderRequestError extends Error {
  constructor(readonly code: string, message: string, cause: unknown, readonly status?: number) {
    super(message, { cause });
    this.name = "LLMProviderRequestError";
  }
}

function providerHttpStatus(error: unknown): number | undefined {
  if (error && typeof error === "object" && "status" in error && typeof error.status === "number") return error.status;
  const message = error instanceof Error ? error.message : String(error);
  const match = /^(?:HTTP(?: error)?[: ]+|Request failed with status code )?([45]\d\d)\b/i.exec(message);
  return match ? Number(match[1]) : undefined;
}

// 1007 号：导出——studio error-copy.test 以本函数派生 zh 映射活体样例（与生产
// 字面同源；手打样例漂移曾致 5xx 无 detail 映射静默失效）。行为不变，仅扩公开面。
// 1762 号融合：上游结构化错误码（LLMProviderRequestError.status/cause 携带）
// × fork EN 错误协议（1006 号：文案 EN 基准、zh 由 studio error-copy 行级映射；
// 「Upstream details: 」跨端解析标记 engine-rs/studio 双点已认）。
export function wrapLLMError(error: unknown, context?: { readonly baseUrl?: string; readonly model?: string; readonly service?: string }): Error {
  if (error instanceof LLMProviderRequestError || error instanceof PartialResponseError) return error;
  const status = providerHttpStatus(error);
  const msg = String(error);
  const httpError = (message: string) => new LLMProviderRequestError(`LLM_PROVIDER_HTTP_${status}`, message, error, status);
  const ctxLine = context
    ? `\n  (baseUrl: ${context.baseUrl}, model: ${context.model})`
    : "";

  if (status === 400) {
    // 抽上游 error body 的 message / reason / code（和下方 5xx 一致），让真实错因浮到用户面前
    let detail = "";
    if (error && typeof error === "object") {
      const err = error as { error?: unknown; body?: unknown; message?: string };
      const bodyLike = err.error ?? err.body;
      if (bodyLike && typeof bodyLike === "object") {
        const b = bodyLike as { reason?: string; message?: string; code?: number | string; type?: string };
        if (b.message) detail = sanitizeErrorText(b.type ? `${b.type}: ${b.message}` : b.message);
        else if (b.reason) detail = sanitizeErrorText(b.reason);
      }
    }
    // 1006 号：错误协议面 EN 基准化（对齐 effective-llm-config INKOS_LLM_API_KEY
    // 消息与 1004/1005 号错误协议全 EN 族判据）；zh 展示由 studio error-copy
    // 行级映射承接。「Upstream details: 」为跨端解析标记（engine-rs
    // service_routes 与 studio server 双解析点已认两形）。
    return httpError(
      `API returned 400 (invalid request parameters). ${detail ? `Upstream details: ${detail}.\n` : ""}` +
      `Common causes:\n` +
      `  1. temperature / max_tokens exceed the model's constraints (e.g. Moonshot kimi-k2.X forces temperature=1)\n` +
      `  2. Model name is incorrect or not available\n` +
      `  3. Incompatible message format (some services do not support the system or developer role)${ctxLine}`,
    );
  }
  // 上游修：状态码从解析出的 status 判定（请求 id 含其它状态串不再误判分派）。
  if (status === 403) {
    return httpError(
      `API returned 403 (request rejected). Possible causes:\n` +
      `  1. API key is invalid or expired\n` +
      `  2. The provider's content moderation blocked the request (common with free/community APIs)\n` +
      `  3. Insufficient account balance\n` +
      `  Suggestion: run inkos doctor to test API connectivity, or switch to a provider without content restrictions${ctxLine}`,
    );
  }
  if (status === 401) {
    return httpError(
      `API returned 401 (unauthorized). Check INKOS_LLM_API_KEY in the project .env file.${ctxLine}`,
    );
  }
  if (status === 429) {
    return httpError(
      `API returned 429 (too many requests). Retry later or check your API quota.${ctxLine}`,
    );
  }
  // R4 Bug 2: 5xx "status code (no body)" — 尝试从 OpenAI SDK APIError 里抽 body 给用户看具体原因
  // （如 PPIO 的 {"code":500,"reason":"MODEL_NOT_AVAILABLE","message":"model not available"}）
  if (status !== undefined && status >= 500 && msg.includes("status code") && msg.includes("no body")) {
    let detail = "";
    if (error && typeof error === "object") {
      const err = error as { error?: unknown; body?: unknown; message?: string };
      const bodyLike = err.error ?? err.body;
      if (bodyLike && typeof bodyLike === "object") {
        const b = bodyLike as { reason?: string; message?: string; code?: number | string };
        if (b.reason) detail = sanitizeErrorText(`${b.reason}${b.message ? `: ${b.message}` : ""}`);
        else if (b.message) detail = sanitizeErrorText(b.message);
      }
    }
    return httpError(
      `API returned 5xx (upstream service error). ${detail ? `Upstream details: ${detail}.` : ""}\n` +
      `Possible causes:\n` +
      `  1. Model listed in /models but inference unavailable (e.g. PPIO returns MODEL_NOT_AVAILABLE)\n` +
      `  2. Temporary server-side failure; retry later\n` +
      `  3. The current API key lacks permission for this model${ctxLine}`,
    );
  }
  if (status !== undefined) return httpError(sanitizeErrorText(error instanceof Error ? error.message : msg));
  const visited = new Set<Error>();
  let cause = error;
  while (cause instanceof Error && !visited.has(cause)) {
    visited.add(cause);
    const code = (cause as NodeJS.ErrnoException).code;
    if (code === 'UND_ERR_HEADERS_TIMEOUT') {
      // 1006 号协议：文案 EN 基准；studio error-copy 行级映射承接 zh 展示。
      return new LLMProviderRequestError('LLM_RESPONSE_HEADERS_TIMEOUT', 'Timed out waiting for the model service response headers.', error);
    }
    if (code === 'UND_ERR_BODY_TIMEOUT') {
      return new LLMProviderRequestError('LLM_RESPONSE_BODY_TIMEOUT', 'Response headers received; timed out while reading the model reply.', error);
    }
    cause = cause.cause;
  }
  const transport = collectErrorText(error);
  if (
    transport.includes("Connection error")
    || transport.includes("ECONNREFUSED")
    || transport.includes("ENOTFOUND")
    || transport.includes("fetch failed")
    || transport.includes("terminated")
    || transport.includes("UND_ERR_SOCKET")
    || transport.includes("ECONNRESET")
    || transport.includes("ETIMEDOUT")
    || transport.includes("EPIPE")
  ) {
    return new LLMProviderRequestError("LLM_TRANSPORT_ERROR",
      `Cannot connect to the API service. Possible causes:\n` +
      `  1. Incorrect baseUrl (current: ${context?.baseUrl ?? "unknown"})\n` +
      `  2. Network unreachable or blocked by a firewall\n` +
      `  3. The API service is temporarily unavailable\n` +
      `  Suggestion: check that INKOS_LLM_BASE_URL includes the full path (e.g. /v1)${ctxLine}`,
      error,
    );
  }
  // R92/1724：兜底脱敏——上游错误串可能携带密钥形态（查询串/Bearer/头回显），
  // wrapLLMError 是全部模型调用错误的统一出口，此处兜一层默认规则
  // （原始 error 挂 cause，结构化属性照抄，上游 cause 链诊断不丢）。
  return error instanceof Error
    ? Object.assign(new Error(sanitizeErrorText(error.message), { cause: error }), error as unknown as Record<string, unknown>)
    : new Error(sanitizeErrorText(msg));
}

function collectErrorText(error: unknown, depth = 0): string {
  if (depth > 4 || error === null || error === undefined) return "";
  const parts = [String(error)];
  if (error instanceof Error) {
    parts.push(error.name, error.message);
    if ("code" in error) parts.push(String(error.code));
    const cause = (error as Error & { cause?: unknown }).cause;
    if (cause) parts.push(collectErrorText(cause, depth + 1));
  } else if (typeof error === "object") {
    const err = error as { code?: unknown; cause?: unknown; message?: unknown; name?: unknown };
    if (err.name) parts.push(String(err.name));
    if (err.message) parts.push(String(err.message));
    if (err.code) parts.push(String(err.code));
    if (err.cause) parts.push(collectErrorText(err.cause, depth + 1));
  }
  return parts.join("\n");
}

function isTransientLLMTransportError(error: unknown): boolean {
  const text = collectErrorText(error);
  return [
    "terminated",
    "UND_ERR_SOCKET",
    "ECONNRESET",
    "ETIMEDOUT",
    "EPIPE",
    "socket hang up",
    "other side closed",
    "network socket disconnected",
  ].some((needle) => text.includes(needle));
}

/**
 * Transient *HTTP-level* upstream failures worth retrying: 429 (rate limit),
 * 502/503/504 (gateway / temporarily unavailable / overloaded). These are the
 * aggregator blips that previously aborted whole architect/writer/short runs
 * because only transport-level errors were retried.
 *
 * Deliberately does NOT match a bare 500 / "MODEL_NOT_AVAILABLE": on providers
 * like PPIO a 500 means the model isn't on inference at all — retrying is futile
 * and just delays the real error.
 */
export function isTransientLLMHttpError(error: unknown): boolean {
  const text = collectErrorText(error).toLowerCase();
  if (text.includes("model_not_available") || text.includes("model not available")) {
    return false;
  }
  const status = providerHttpStatus(error);
  if (status !== undefined) return [429, 502, 503, 504].includes(status);
  const statusHit = /\b(429|502|503|504)\b/.test(text);
  const phraseHit = [
    "temporarily unavailable",
    "service unavailable",
    "bad gateway",
    "gateway timeout",
    "too many requests",
    "rate limit",
    "overloaded",
    "please retry",
    "try again later",
  ].some((needle) => text.includes(needle));
  return statusHit || phraseHit;
}

function isIncompleteLLMResponseError(error: unknown): boolean {
  const text = collectErrorText(error).toLowerCase();
  return text.includes("llm returned reasoning without a final answer")
    || text.includes("llm returned empty response");
}

export function isRetryableLLMError(error: unknown): boolean {
  // PartialResponseError = 流在生成中途被掐断（网关切长连接等）。重试会完整
  // 重新生成一次，比把半截内容当成功交付（截断的章节/设定文件）要正确。
  if (error instanceof LLMStreamInactivityError || error instanceof LLMRequestTimeoutError) return false;
  return error instanceof PartialResponseError
    || isIncompleteLLMResponseError(error)
    || isTransientLLMTransportError(error)
    || isTransientLLMHttpError(error);
}

/**
 * 1793 号（R120 批三）重试面定线总注（对照表：studio golden/llm-retry-parity.json，
 * 两腿测试同读）——本仓重试共五层，职责与预算以实查为准：
 * ①上游传输层（provider-retry）：maxRetries 缺省 0=关（本仓不传；openai SDK 亦被
 *   适配器关死；retryAssistantCall 无调用点）——「语义层留本仓、传输层交上游」
 *   的施工图定线经实查落形为「上游传输重试保持关闭」。
 * ②chatCompletion 语义层（本函数）：TRANSIENT_LLM_RETRIES=2，判据 isRetryableLLMError，
 *   Retry-After 头优先退避、否则线性 800ms×n。
 * ③pi-stream 非流式 HTTP 内层（guardedPiNonStreaming 的 JSON 拉取）：同预算同判据；
 *   仅会话/worker 非流式路径（无外层包裹，叠乘不发生——1793 探针实测 chatCompletion
 *   buffered pi 路走 piCompleteSimple 不经它，502 恰 3 次）。
 * ④observe 传输级（pi-stream observeModelStream）：emptyRetries=1，空响应/缺必需
 *   工具/参数截断/流僵死/空流抛错（1792 增）同上下文重试一次。
 * ⑤guard 零事件传输层（guardAssistantMessageStream）：TRANSIENT_LLM_RETRIES=2，
 *   仅零可见事件时启用，800ms×attempt 退避。
 * 两腿预算对账：Rust 会话路 stream_chat 直连零重试（205 号 transient 环只包管线
 * chat_transient）——duel `chat_retry_budget_duel` 按表钉现状；管线 chat 面两腿
 * 语义层同值 2（Rust TRANSIENT_RETRIES=2）。
 */
export async function withTransientLLMRetry<T>(
  run: (attempt: number) => Promise<T>,
  options?: { readonly enabled?: boolean; readonly signal?: AbortSignal; readonly canReplay?: (error:unknown)=>boolean },
): Promise<T> {
  const enabled = options?.enabled ?? true;
  let lastError: unknown;
  for (let attempt = 0; attempt <= TRANSIENT_LLM_RETRIES; attempt++) {
    options?.signal?.throwIfAborted();
    try {
      return await run(attempt + 1);
    } catch (error) {
      lastError = error;
      if (
        !enabled
        || attempt >= TRANSIENT_LLM_RETRIES
        || !isRetryableLLMError(error)
        || options?.canReplay?.(error) === false
      ) {
        throw error;
      }
      // R79/1726 号：上游带 Retry-After 头（chatCompletion 非 2xx 出口经
      // throwLlmHttpError 解析挂载）时按其毫秒数封顶等待替代线性退避——
      // 对「按套餐限并发」的服务商立即再发等于继续加压。
      const retryAfterMs = (error as { retryAfterMs?: unknown } | null)?.retryAfterMs;
      if (typeof retryAfterMs === "number" && Number.isFinite(retryAfterMs) && retryAfterMs >= 0) {
        await abortableDelay(Math.min(retryAfterMs, RETRY_AFTER_CAP_MS), options?.signal);
      } else {
        // Back off before retrying — immediate re-fire on a 429/503 just makes it
        // worse. Linear is enough for a 2-retry budget (~0.8s, ~1.6s).
        await abortableDelay(800 * (attempt + 1), options?.signal);
      }
    }
  }
  throw lastError;
}

async function abortableDelay(delayMs: number, signal?: AbortSignal): Promise<void> {
  if (!signal) {
    await new Promise((resolveDelay) => setTimeout(resolveDelay, delayMs));
    return;
  }
  signal.throwIfAborted();
  await new Promise<void>((resolveDelay, rejectDelay) => {
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolveDelay();
    }, delayMs);
    const onAbort = () => {
      clearTimeout(timer);
      rejectDelay(signal.reason ?? new Error("LLM request aborted"));
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

function shouldUseNativeCustomTransport(client: LLMClient): boolean {
  if (client.service === "minimax" && client.provider === "openai") {
    return true;
  }
  if (client.service === "kkaiapi" && client.provider === "openai") {
    return true;
  }
  if (client.service === "custom") {
    if (
      client.configSource === "studio"
      && (client.provider === "openai" || client.provider === "anthropic")
    ) {
      return true;
    }
    return client.provider === "openai" && shouldUseNativeLocalOpenAICompatibleTransport(client);
  }
  return (client.service === "ollama" || client.service === "lmstudio")
    && client.provider === "openai"
    && shouldUseNativeLocalOpenAICompatibleTransport(client);
}

function shouldUseNativeLocalOpenAICompatibleTransport(client: LLMClient): boolean {
  return !client._apiKey
    && isApiKeyOptionalForEndpoint({
      provider: client.provider,
      baseUrl: client._piModel?.baseUrl,
    });
}

function buildCustomHeaders(client: LLMClient, traceHeaders: Record<string, string>): Record<string, string> {
  const apiKey = sanitizeHeaderApiKey(client._apiKey);
  return sanitizeHttpHeaders({
    "Content-Type": "application/json",
    ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}),
    ...(client._piModel?.headers ?? {}),
    ...traceHeaders,
  }) ?? { "Content-Type": "application/json" };
}

function defaultOpenAIChatExtra(client: LLMClient, model: string): Record<string, unknown> {
  if (client.service !== "minimax") return {};
  // MiniMax OpenAI 兼容端点（issue #329）：
  // - reasoning_split: true 让 thinking 拆分到 reasoning_content / reasoning_details，
  //   不再以 <think>...</think> 内联在 content 里。M2.x 系列的 thinking 无法关闭，
  //   不拆分的话思考内容会混进章节/对话正文。
  // - M3 系列额外默认关闭 thinking（M2.x 不支持 thinking 参数，不能发送）。
  return {
    reasoning_split: true,
    ...(/^minimax-m3(?:$|[-_.])/i.test(model) ? { thinking: { type: "disabled" } } : {}),
  };
}

function sanitizeHeaderApiKey(apiKey: string | undefined): string {
  const trimmed = apiKey?.trim() ?? "";
  if (!trimmed) return "";
  if (!/^[\x20-\x7e]+$/.test(trimmed)) {
    throw new Error("API Key contains non-ASCII characters; please remove any pasted Chinese notes or whitespace.");
  }
  return trimmed;
}

function joinSystemPrompt(messages: ReadonlyArray<LLMMessage>): string | undefined {
  const systemParts = messages
    .filter((message) => message.role === "system" && message.content.trim().length > 0)
    .map((message) => message.content.trim());
  return systemParts.length > 0 ? systemParts.join("\n\n") : undefined;
}

function buildChatMessages(messages: ReadonlyArray<LLMMessage>): Array<{ role: string; content: string }> {
  return messages
    .filter((message) => message.role !== "system")
    .map((message) => ({
      role: message.role,
      content: message.content,
    }));
}

function buildAnthropicMessages(messages: ReadonlyArray<LLMMessage>): Array<{ role: "user" | "assistant"; content: string }> {
  return messages
    .filter((message): message is Readonly<LLMMessage> & { role: "user" | "assistant" } => message.role === "user" || message.role === "assistant")
    .map((message) => ({
      role: message.role,
      content: message.content,
    }));
}

function buildResponsesInput(messages: ReadonlyArray<LLMMessage>): Array<{ role: string; content: Array<{ type: "input_text"; text: string }> }> {
  return messages
    .filter((message) => message.role !== "system")
    .map((message) => ({
      role: message.role,
      content: [{ type: "input_text", text: message.content }],
    }));
}

function hasSystemMessages(messages: ReadonlyArray<LLMMessage>): boolean {
  return messages.some((message) => message.role === "system" && message.content.trim().length > 0);
}

function foldSystemMessagesIntoFirstUser(messages: ReadonlyArray<LLMMessage>): LLMMessage[] {
  const system = joinSystemPrompt(messages);
  const nonSystemMessages = messages.filter((message) => message.role !== "system");
  if (!system) return [...nonSystemMessages];

  const firstUserIndex = nonSystemMessages.findIndex((message) => message.role === "user");
  const prefix = `System instructions:\n${system}\n\nUser request:\n`;
  if (firstUserIndex < 0) {
    return [{ role: "user", content: `System instructions:\n${system}` }, ...nonSystemMessages];
  }

  return nonSystemMessages.map((message, index) => index === firstUserIndex
    ? { ...message, content: `${prefix}${message.content}` }
    : message);
}

function isSystemRoleUnsupportedErrorText(text: string): boolean {
  const normalized = text.toLowerCase();
  const mentionsSystemRole = normalized.includes("system") && normalized.includes("role");
  if (!mentionsSystemRole) return false;
  return normalized.includes("unsupported")
    || normalized.includes("not support")
    || normalized.includes("does not support")
    || normalized.includes("invalid")
    || normalized.includes("不支持")
    || normalized.includes("不允许");
}

async function readErrorResponse(res: Response): Promise<string> {
  const text = await res.text().catch(() => "");
  // R92/1724：上游错误体可能回显请求内容（含密钥形态），出口统一脱敏。
  const sanitize = (value: string): string => sanitizeErrorText(value);
  try {
    const json = JSON.parse(text) as { error?: { message?: string } | string; detail?: string };
    if (typeof json.error === "string" && json.error) return sanitize(`${res.status} ${json.error}`);
    if (json.error && typeof json.error === "object" && typeof json.error.message === "string") {
      return sanitize(`${res.status} ${json.error.message}`);
    }
    if (typeof json.detail === "string" && json.detail) return sanitize(`${res.status} ${json.detail}`);
  } catch {
    // fall through
  }
  return sanitize(`${res.status} ${text || res.statusText}`).trim();
}

/**
 * R79/1726 号：非 2xx 统一出口——错误串经既有脱敏面，并把 `Retry-After` 头
 * （秒数/HTTP 日期双形态，封顶 60s）解析成 `retryAfterMs` 挂上 Error 对象，
 * 供 `withTransientLLMRetry` 驱动封顶等待。
 */
async function throwLlmHttpError(
  response: Response,
  errorCtx: { readonly baseUrl?: string; readonly model?: string; readonly service?: string },
): Promise<never> {
  const retryAfterMs = parseRetryAfterDelayMs(
    response.headers.get("retry-after"),
    Date.now(),
    RETRY_AFTER_CAP_MS,
  );
  const error = wrapLLMError(new Error(await readErrorResponse(response)), errorCtx);
  if (retryAfterMs !== null) {
    Object.assign(error, { retryAfterMs });
  }
  throw error;
}

type ParsedSseEvent = {
  readonly event?: string;
  readonly data?: string;
};

function parseSseEvents(buffer: string): { readonly events: ParsedSseEvent[]; readonly rest: string } {
  const chunks = buffer.split(/\n\n/);
  const rest = chunks.pop() ?? "";
  const events: ParsedSseEvent[] = [];

  for (const chunk of chunks) {
    const lines = chunk.split(/\r?\n/);
    let eventName: string | undefined;
    const dataLines: string[] = [];
    for (const line of lines) {
      if (line.startsWith("event:")) {
        eventName = line.slice("event:".length).trim();
      } else if (line.startsWith("data:")) {
        dataLines.push(line.slice("data:".length).trimStart());
      }
    }
    if (eventName || dataLines.length > 0) {
      events.push({
        ...(eventName ? { event: eventName } : {}),
        ...(dataLines.length > 0 ? { data: dataLines.join("\n") } : {}),
      });
    }
  }

  return { events, rest };
}

function extractOpenAITextPart(value: any): string {
  if (typeof value === "string") return value;
  if (Array.isArray(value)) {
    return value
      .map((item) => typeof item?.text === "string" ? item.text : typeof item?.content === "string" ? item.content : "")
      .join("");
  }
  return "";
}

function extractChatContent(json: any): string {
  const message = json?.choices?.[0]?.message;
  return extractOpenAITextPart(message?.content);
}

function extractChatReasoningContent(json: any): string {
  return extractOpenAITextPart(json?.choices?.[0]?.message?.reasoning_content)
    || extractOpenAITextPart(json?.choices?.[0]?.message?.reasoning_details);
}

function extractChatDeltaContent(json: any): string {
  return extractOpenAITextPart(json?.choices?.[0]?.delta?.content);
}

function extractChatDeltaReasoningContent(json: any): string {
  const delta = json?.choices?.[0]?.delta;
  // MiniMax reasoning_split 模式下流式 thinking 走 delta.reasoning_details
  //（[{ text: "..." }] 数组）；其它服务走 delta.reasoning_content。
  return extractOpenAITextPart(delta?.reasoning_content)
    || extractOpenAITextPart(delta?.reasoning_details);
}

function extractResponsesContent(json: any): string {
  const output = Array.isArray(json?.output) ? json.output : [];
  return output
    .flatMap((item: any) => Array.isArray(item?.content) ? item.content : [])
    .map((part: any) => {
      if (typeof part?.text === "string") return part.text;
      if (typeof part?.content === "string") return part.content;
      if (typeof part?.output_text === "string") return part.output_text;
      return "";
    })
    .join("");
}

function extractAnthropicContent(json: any): string {
  const content = Array.isArray(json?.content) ? json.content : [];
  return content
    .map((part: any) => typeof part?.text === "string" ? part.text : "")
    .join("");
}

async function chatCompletionViaCustomAnthropicCompatible(
  client: LLMClient,
  model: string,
  messages: ReadonlyArray<LLMMessage>,
  resolved: { readonly temperature?: number; readonly maxTokens: number; readonly extra: Record<string, unknown> },
  evidence: TextModelAttempt,
  onStreamProgress?: OnStreamProgress,
  onTextDelta?: (text: string) => void,
  signal?: AbortSignal,
  traceHeaders: Record<string, string> = {},
  onStreamActivity?: () => void,
): Promise<LLMResponse> {
  const baseUrl = client._piModel?.baseUrl ?? "";
  const errorCtx = { baseUrl, model, service: client.service };
  const extra = stripReservedKeys(resolved.extra);
  const payload: Record<string, unknown> = {
    model,
    messages: buildAnthropicMessages(messages),
    stream: client.stream,
    max_tokens: resolved.maxTokens,
    temperature: resolved.temperature,
    ...extra,
  };
  const system = joinSystemPrompt(messages);
  if (system) payload.system = system;

  const apiKey = sanitizeHeaderApiKey(client._apiKey);
  const response = await fetchWithProxy(`${baseUrl.replace(/\/$/, "")}/messages`, {
    method: "POST",
    headers: sanitizeHttpHeaders({
      "User-Agent": INKOS_USER_AGENT,
      "x-api-key": apiKey,
      "anthropic-version": "2023-06-01",
      "Content-Type": "application/json",
      ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}),
      ...(client._piModel?.headers ?? {}),
      ...traceHeaders,
    }) ?? { "Content-Type": "application/json" },
    body: evidence.serializedRequest(applyModelRequestCapabilities(payload, client._piModel!), 'http_body'),
    signal,
  }, client.proxyUrl);

  evidence.receivedHttpResponse(response.status);
  if (!response.ok) {
    await throwLlmHttpError(response, errorCtx);
  }

  if (!client.stream) {
    const json = await response.json() as any;
    evidence.observeUsage('anthropic',json.usage);
    const content = extractAnthropicContent(json);
    if (!content) {
      throw wrapLLMError(new Error("LLM returned empty response"), errorCtx);
    }
    return {
      content,
      usage: {
        promptTokens: json?.usage?.input_tokens ?? 0,
        completionTokens: json?.usage?.output_tokens ?? 0,
        totalTokens: (json?.usage?.input_tokens ?? 0) + (json?.usage?.output_tokens ?? 0),
      },
    };
  }

  const reader = response.body?.getReader();
  if (!reader) throw wrapLLMError(new Error("Streaming body unavailable"), errorCtx);
  const decoder = new TextDecoder();
  let buffer = "";
  let content = "";
  let usage = { promptTokens: 0, completionTokens: 0, totalTokens: 0 };
  let sawMessageStop = false;
  const monitor = createStreamMonitor(onStreamProgress);

  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      onStreamActivity?.();
      buffer += decoder.decode(value, { stream: true });
      const parsed = parseSseEvents(buffer);
      buffer = parsed.rest;
      for (const event of parsed.events) {
        if (!event.data) continue;
        const json = JSON.parse(event.data);
        if (json.type === "message_start" && json.message?.usage) {
          evidence.observeUsage('anthropic',json.message.usage);
          usage.promptTokens = json.message.usage.input_tokens ?? usage.promptTokens;
        }
        if (json.type === "content_block_delta" && json.delta?.type === "text_delta" && typeof json.delta.text === "string") {
          content += json.delta.text;
          monitor.onChunk(json.delta.text);
          onTextDelta?.(json.delta.text);
        }
        if (json.type === "message_delta" && json.usage) {
          evidence.observeUsage('anthropic',json.usage);
          usage.completionTokens = json.usage.output_tokens ?? usage.completionTokens;
        }
        if (json.type === "message_stop") {
          sawMessageStop = true;
          usage.totalTokens = usage.promptTokens + usage.completionTokens;
        }
      }
    }
  } finally {
    monitor.stop();
  }

  if (!content) {
    throw wrapLLMError(new Error("LLM returned empty response from stream"), errorCtx);
  }
  if (!sawMessageStop) {
    // Anthropic 协议的正常结束必须有 message_stop；没有就是流被中途掐断
    throw new PartialResponseError(content, new Error("stream closed without message_stop"));
  }
  if (!usage.totalTokens) {
    usage.totalTokens = usage.promptTokens + usage.completionTokens;
  }
  return { content, usage };
}

async function chatCompletionViaCustomOpenAICompatible(
  client: LLMClient,
  model: string,
  messages: ReadonlyArray<LLMMessage>,
  resolved: { readonly temperature?: number; readonly maxTokens: number; readonly extra: Record<string, unknown> },
  evidence: TextModelAttempt,
  onStreamProgress?: OnStreamProgress,
  onTextDelta?: (text: string) => void,
  signal?: AbortSignal,
  traceHeaders: Record<string, string> = {},
  onStreamActivity?: () => void,
  allowSystemRoleFallback = true,
): Promise<LLMResponse> {
  if (client.provider === "anthropic") {
    return chatCompletionViaCustomAnthropicCompatible(
      client,
      model,
      messages,
      resolved,
      evidence,
      onStreamProgress,
      onTextDelta,
      signal,
      traceHeaders,
      onStreamActivity,
    );
  }
  const baseUrl = client._piModel?.baseUrl ?? "";
  const headers = buildCustomHeaders(client, traceHeaders);
  const errorCtx = { baseUrl, model, service: client.service };
  const extra = stripReservedKeys(resolved.extra);

  if (client.apiFormat === "responses") {
    const payload: Record<string, unknown> = {
      model,
      input: buildResponsesInput(messages),
      stream: client.stream,
      store: false,
      max_output_tokens: resolved.maxTokens,
      temperature: resolved.temperature,
      ...extra,
    };
    const instructions = joinSystemPrompt(messages);
    if (instructions) payload.instructions = instructions;

    const response = await fetchWithProxy(`${baseUrl.replace(/\/$/, "")}/responses`, {
      method: "POST",
      headers,
      body: evidence.serializedRequest(applyModelRequestCapabilities(payload, client._piModel!), 'http_body'),
      signal,
    }, client.proxyUrl);
    evidence.receivedHttpResponse(response.status);
    if (!response.ok) {
      await throwLlmHttpError(response, errorCtx);
    }

    if (!client.stream) {
      const json = await response.json() as any;
      evidence.observeUsage('responses',json.usage);
      const content = extractResponsesContent(json);
      if (!content) {
        throw wrapLLMError(new Error("LLM returned empty response"), errorCtx);
      }
      return {
        content,
        usage: {
          promptTokens: json?.usage?.input_tokens ?? 0,
          completionTokens: json?.usage?.output_tokens ?? 0,
          totalTokens: json?.usage?.total_tokens ?? 0,
        },
      };
    }

    const reader = response.body?.getReader();
    if (!reader) throw wrapLLMError(new Error("Streaming body unavailable"), errorCtx);
    const decoder = new TextDecoder();
    let buffer = "";
    let content = "";
    let usage = { promptTokens: 0, completionTokens: 0, totalTokens: 0 };
    let sawResponseTerminal = false;
    let sawResponseIncomplete = false;
    const monitor = createStreamMonitor(onStreamProgress);

    try {
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        onStreamActivity?.();
        buffer += decoder.decode(value, { stream: true });
        const parsed = parseSseEvents(buffer);
        buffer = parsed.rest;
        for (const event of parsed.events) {
          if (!event.data) continue;
          const json = JSON.parse(event.data);
          if (json.type === "response.output_text.delta" && typeof json.delta === "string") {
            content += json.delta;
            monitor.onChunk(json.delta);
            onTextDelta?.(json.delta);
          }
          if (json.type === "response.completed" || json.type === "response.incomplete") {
            evidence.observeUsage('responses',json.response?.usage);
            sawResponseTerminal = true;
            if (json.type === "response.incomplete") sawResponseIncomplete = true;
            usage = {
              promptTokens: json.response?.usage?.input_tokens ?? 0,
              completionTokens: json.response?.usage?.output_tokens ?? 0,
              totalTokens: json.response?.usage?.total_tokens ?? 0,
            };
            if (!content) {
              content = extractResponsesContent(json.response);
            }
          }
        }
      }
    } finally {
      monitor.stop();
    }

    if (!content) {
      throw wrapLLMError(new Error("LLM returned empty response from stream"), errorCtx);
    }
    if (!sawResponseTerminal) {
      // Responses 协议的正常结束必须有 response.completed/incomplete 终止事件
      throw new PartialResponseError(content, new Error("stream closed without response.completed"));
    }
    if (sawResponseIncomplete) {
      throw new PartialResponseError(content, new Error("response ended before the final answer was complete"));
    }
    return { content, usage };
  }

  const payload: Record<string, unknown> = {
    model,
    messages: [
      ...messages
        .filter((message) => message.role === "system")
        .map((message) => ({ role: "system", content: message.content })),
      ...buildChatMessages(messages),
    ],
    stream: client.stream,
    temperature: resolved.temperature,
    max_tokens: resolved.maxTokens,
    ...defaultOpenAIChatExtra(client, model),
    ...extra,
  };
  if (client.stream) {
    payload.stream_options = { include_usage: true };
  }

  const response = await fetchWithProxy(`${baseUrl.replace(/\/$/, "")}/chat/completions`, {
    method: "POST",
    headers,
    body: evidence.serializedRequest(applyModelRequestCapabilities(payload, client._piModel!), 'http_body'),
    signal,
  }, client.proxyUrl);
  evidence.receivedHttpResponse(response.status);
  if (!response.ok) {
    const detail = await readErrorResponse(response);
    if (allowSystemRoleFallback && hasSystemMessages(messages) && isSystemRoleUnsupportedErrorText(detail)) {
      evidence.systemRoleRetry(response.status);
      return chatCompletionViaCustomOpenAICompatible(
        client,
        model,
        foldSystemMessagesIntoFirstUser(messages),
        resolved,
        evidence,
        onStreamProgress,
        onTextDelta,
        signal,
        traceHeaders,
        onStreamActivity,
        false,
      );
    }
    throw wrapLLMError(new Error(detail), errorCtx);
  }

  if (!client.stream) {
    const json = await response.json() as any;
    // MiniMax M2.x 等模型可能把思考内容以 <think>...</think> 内联在 content 开头，
    // 剥掉起始处的完整 think 块，防止思考内容混进章节/对话正文（issue #329）。
    evidence.observeUsage('chat',json.usage);
    const content = stripLeadingThinkBlock(extractChatContent(json));
    const finishReason = json?.choices?.[0]?.finish_reason;
    if (finishReason === "length" || finishReason === "max_tokens") {
      throw new PartialResponseError(
        content || extractChatReasoningContent(json),
        new Error(`model reached the output limit (${finishReason})`),
        "output-limit",
      );
    }
    if (!content) {
      if (extractChatReasoningContent(json)) {
        throw wrapLLMError(new Error("LLM returned reasoning without a final answer"), errorCtx);
      }
      throw wrapLLMError(new Error("LLM returned empty response"), errorCtx);
    }
    return {
      content,
      usage: {
        promptTokens: json?.usage?.prompt_tokens ?? 0,
        completionTokens: json?.usage?.completion_tokens ?? 0,
        totalTokens: json?.usage?.total_tokens ?? 0,
      },
    };
  }

  const reader = response.body?.getReader();
  if (!reader) throw wrapLLMError(new Error("Streaming body unavailable"), errorCtx);
  const decoder = new TextDecoder();
  let buffer = "";
  let content = "";
  let reasoningContent = "";
  let usage = { promptTokens: 0, completionTokens: 0, totalTokens: 0 };
  // OpenAI 协议的正常结束必须出现 [DONE] 哨兵或带 finish_reason 的 chunk。
  // 网关掐断长连接时流会"干净地"关闭但没有任何终止信号——那是截断，不是完成。
  let sawTerminal = false;
  let terminalFinishReason: string | undefined;
  const monitor = createStreamMonitor(onStreamProgress);
  // 内联 <think>...</think> 的模型（如 MiniMax M2.x）：剥掉响应起始处的完整
  // think 块，思考内容既不并入正文也不通过 onTextDelta 发给 UI（issue #329）。
  const thinkStripper = createLeadingThinkTagStripper();

  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      onStreamActivity?.();
      buffer += decoder.decode(value, { stream: true });
      const parsed = parseSseEvents(buffer);
      buffer = parsed.rest;
      for (const event of parsed.events) {
        if (!event.data) continue;
        if (event.data === "[DONE]") {
          sawTerminal = true;
          continue;
        }
        const json = JSON.parse(event.data);
        if (json?.choices?.[0]?.finish_reason) {
          sawTerminal = true;
          terminalFinishReason = String(json.choices[0].finish_reason);
        }
        const delta = extractChatDeltaContent(json);
        if (delta) {
          monitor.onChunk(delta);
          const emittable = thinkStripper.push(delta);
          if (emittable) {
            content += emittable;
            onTextDelta?.(emittable);
          }
        } else {
          const reasoningDelta = extractChatDeltaReasoningContent(json);
          if (reasoningDelta) {
            reasoningContent += reasoningDelta;
            monitor.onChunk(reasoningDelta);
          }
        }
        if (json?.usage) {
          evidence.observeUsage('chat',json.usage);
          usage = {
            promptTokens: json.usage.prompt_tokens ?? usage.promptTokens,
            completionTokens: json.usage.completion_tokens ?? usage.completionTokens,
            totalTokens: json.usage.total_tokens ?? usage.totalTokens,
          };
        }
      }
    }
  } finally {
    monitor.stop();
  }

  // 流结束仍缓冲在剥离器里的文本（未闭合的 think 块等）原样并回，避免数据丢失。
  content += thinkStripper.flush();
  if (terminalFinishReason === "length" || terminalFinishReason === "max_tokens") {
    throw new PartialResponseError(
      content || reasoningContent,
      new Error(`model reached the output limit (${terminalFinishReason})`),
      "output-limit",
    );
  }
  if (!content) {
    if (reasoningContent) {
      throw wrapLLMError(new Error("LLM returned reasoning without a final answer"), errorCtx);
    }
    throw wrapLLMError(new Error("LLM returned empty response from stream"), errorCtx);
  }
  if (!sawTerminal) {
    throw new PartialResponseError(content, new Error("stream closed without [DONE]/finish_reason"));
  }
  return { content, usage };
}

// === Simple Chat (used by all agents via BaseAgent.chat()) ===

export async function chatCompletion(
  client: LLMClient,
  model: string,
  messages: ReadonlyArray<LLMMessage>,
  options?: {
    readonly temperature?: number;
    readonly maxTokens?: number;
    readonly webSearch?: boolean;
    readonly onStreamProgress?: OnStreamProgress;
    readonly onTextDelta?: (text: string) => void;
    readonly signal?: AbortSignal;
    readonly firstEventTimeoutMs?: number;
    readonly streamIdleTimeoutMs?: number;
    // Diagnostics / connectivity checks want a fast pass-or-fail — set false to
    // skip the transient 502/503/429 retry+backoff (e.g. the doctor probe).
    readonly retry?: boolean;
    // 1663 号：运行遥测标签（R26 run-log 的 agent 列）。缺省取轨迹角色
    // （main/subagent/workflow），无轨迹作用域时为 "chat"。
    readonly agentLabel?: string;
    // R110/1835 号：输出上限撞顶有界补救通知（重试发起前调用；attempt 从 1 起）。
    readonly onRetryNotice?: (notice: LLMRetryNotice) => void;
  },
): Promise<LLMResponse> {
  client = withLLMModel(client, model);
  const resolved = {
    temperature: clampTemperatureForModel(
      client.service,
      model,
      options?.temperature ?? client.defaults.temperature,
    ),
    maxTokens: options?.maxTokens ?? client.defaults.maxTokens,
    extra: client.defaults.extra,
  };
  // R110/1835 号：补救重试的生效参数（可变——补救时放大输出额度并关闭推理档，
  // 让预算全给输出；transport/evidence/context-window 断言一律读生效值）。
  let effectiveMaxTokens = resolved.maxTokens;
  let effectiveThinkingBudget = client.defaults.thinkingBudget;
  const onStreamProgress = options?.onStreamProgress;
  const consumer = options?.onTextDelta;
  let publishedText = false;
  const onTextDelta = consumer && ((delta:string) => {
    if (delta.length) publishedText = true;
    consumer(delta);
  });
  const signal = options?.signal;
  const errorCtx = { baseUrl: client._piModel?.baseUrl ?? "(unknown)", model, service: client.service };
  const modelCall = beginAgentModelCall();
  const runLogAgent = options?.agentLabel ?? modelCall?.agentRole ?? "chat";
  const evidence = new TextModelCall(modelCall,model,resolved.maxTokens);
  const failureFacts = (error:unknown) => {
    const wrapped=wrapLLMError(error,errorCtx);
    const status=providerHttpStatus(wrapped);
    return {code:'code' in wrapped ? String(wrapped.code) : wrapped.name,...(status!==undefined?{httpStatus:status}:{})};
  };
  // R110/1835 号：有界补救状态。withTransientLLMRetry 环对撞顶（output-limit）
  // 的「完整重新生成」不带放大——armed 标志让**下一次** transport 放大额度并
  // 降推理档（notice 只发一次；「只重试一次〔放大〕」由 noticeSent 锁定）。
  let outputLimitRetryArmed = false;
  let retryNoticeSent = false;
  const transport = async (attempt: number): Promise<LLMResponse> => {
    const amplify = outputLimitRetryArmed && !retryNoticeSent;
    if (amplify) {
      retryNoticeSent = true;
      effectiveMaxTokens = Math.max(
        effectiveMaxTokens * OUTPUT_LIMIT_RETRY_TOKEN_SCALE,
        effectiveMaxTokens + OUTPUT_LIMIT_RETRY_MIN_EXTRA_TOKENS,
      );
      effectiveThinkingBudget = 0;
      // 推理档降为关闭：pi-ai 激活面（reasoning）随生效预算翻转——重试把预算
      // 全让给输出。（client 是本函数局部的 withLLMModel 包装，重包一层新对象，
      // 不回写调用方原引用。）
      if (client._piModel) {
        client = withLLMModel(
          { ...client, _piModel: { ...client._piModel, reasoning: false } },
          model,
        );
      }
      // 验收口径：补救成功的事件带「第几次重试」（attempt=1）；只重试一次。
      options?.onRetryNotice?.({ attempt: 1, kind: "output-limit", maxTokens: effectiveMaxTokens });
    }
    const traceHeaders = agentTrajectoryHeaders(client._piModel?.baseUrl, modelCall, attempt, {
      effort: effectiveThinkingBudget > 0 ? "enabled" : "disabled",
      ...(effectiveThinkingBudget > 0
        ? { budgetTokens: effectiveThinkingBudget }
        : {}),
    });
    // Pipeline agents often perform long-form generation before yielding the
    // first token. Keep that path bounded, but do not apply the tighter
    // interactive-chat deadline to it. 898: buffered requests previously had
    // NO deadline here — the fetch went out with a signal-less init, so a
    // stalled endpoint hung the call until undici's own 5-min headers
    // timeout, once per pipeline turn (suite-saturation flow-test victims
    // lingered ~900s+ before worker teardown). Arm the same total-request
    // deadline the pi-stream path already uses (300s default +
    // INKOS_LLM_REQUEST_TIMEOUT_MS knob; non-retryable by design).
    const deadline = client.stream
      ? createStreamActivityDeadline(
          signal,
          {
            firstEventTimeoutMs: DEFAULT_PIPELINE_FIRST_STREAM_EVENT_TIMEOUT_MS,
            idleTimeoutMs: DEFAULT_PIPELINE_STREAM_IDLE_TIMEOUT_MS,
          },
          {
            firstEventTimeoutMs: options?.firstEventTimeoutMs,
            idleTimeoutMs: options?.streamIdleTimeoutMs,
          },
          // R110/1835 号：首事件超时随提示规模自适应（缺省档生效）。
          estimateLLMMessagesTokens(messages),
        )
      : createRequestDeadline(signal);
    assertWithinContextWindow({
      piModel: client._piModel!,
      model,
      estimatedInputTokens: estimateLLMMessagesTokens(messages),
      reservedOutputTokens: effectiveMaxTokens,
    });
    const attemptEvidence = evidence.start();
    try {
      const transmit = shouldUseNativeCustomTransport(client) ? chatCompletionViaCustomOpenAICompatible : chatCompletionViaPiAi;
      const result = await transmit(client, model, messages, { ...resolved, maxTokens: effectiveMaxTokens }, attemptEvidence, onStreamProgress,
        onTextDelta, deadline?.signal ?? signal, traceHeaders, deadline?.activity);
      attemptEvidence.finish('done');
      return result;
    } catch (error) {
      const failure = deadline?.timeoutError() ?? error;
      // R110/1835 号：空正文撞顶 → 武装下一次 transport 的放大重试（带 reasoning
      // 或半截正文的不武装，宁少补；武装后的放大重试恰一次由 noticeSent 锁定）。
      outputLimitRetryArmed =
        error instanceof PartialResponseError
        && error.reason === "output-limit"
        && error.partialContent.trim().length === 0;
      attemptEvidence.finish('error',failureFacts(failure));
      throw failure;
    } finally {
      deadline?.stop();
    }
  };

  // 1666 号（勘误 1663 口径备案）：R26 运行遥测——**一次逻辑调用一条**，记在
  // withTransientLLMRetry **之外**。1663 备案「Rust 逐次 chat_once 记」并据此
  // 逐轮记账；实读 agent_router.rs 并活体锁定（tests/run_log_call_site.rs）：
  // Rust 在 (chain_idx, round) 层记，chat_transient 内环的同模型 429/5xx
  // 退避重试**不单列**（折叠进一条，耗时覆盖全部尝试，took_over=false）。
  // 逐轮记会把同模型重试记成「接管」、把已恢复的调用记成「失败」——同一
  // 工作负载两条腿的 total/tookOverCount/failureCount 各说各话。403 号
  // runAndRecord 原语义同为「包在瞬态重试之外」。2.0 无模型链 → round 恒 1。
  // 失败类按**最终失败的性质**划分（瞬态耗尽 = transient）。预先中止的
  // 调用未发起任何尝试不计。
  const startedAt = Date.now();
  let attempted = false;
  // 一次完整逻辑调用（瞬态重试环在内；R26 run-log/遥测的「一条」口径）。
  // R110/1835 号：record/evidence 移到补救层外——补救重试是同一逻辑调用，
  // 首次撞顶失败不单记一条失败。
  const attemptFull = async (): Promise<LLMResponse> => {
    return await withTransientLLMRetry(
      async (attempt) => {
        signal?.throwIfAborted();
        attempted = true;
        // R79/1726 号：服务级在途上限取号（覆盖全部分支链；无上限直通零开销；
        // permit 持有覆盖发送与流消费全程，被取消/完成即释放）。
        const releaseServiceSlot = await acquireServiceSlot(
          client._piModel?.baseUrl ?? "",
          client._maxInFlight,
          signal,
        );
        try {
          return await transport(attempt);
        } finally {
          releaseServiceSlot();
        }
      },
      {
        enabled:options?.retry, signal,
        // A connected listener can still be waiting for its first text.
        // Partial documents remain the caller's responsibility to continue.
        canReplay:consumer ? error => !publishedText && !(error instanceof PartialResponseError)
          && (isTransientLLMTransportError(error) || isTransientLLMHttpError(error)) : undefined,
      },
    );
  };
  const finishFailure = (error: unknown) => {
    if (attempted) {
      recordRunLogCall({
        agent: runLogAgent,
        model,
        startedAt,
        ok: false,
        errorKind: isRetryableLLMError(error) ? "transient" : "fatal",
      });
    }
    evidence.finish('error',failureFacts(error));
  };
  try {
    const response = await attemptFull();
    recordRunLogCall({ agent: runLogAgent, model, startedAt, ok: true });
    evidence.finish('done');
    return response;
  } catch (error) {
    // R110/1835 号：兜底补救——瞬态环耗尽后仍为空正文撞顶（canReplay 排除
    // PartialResponseError 的 consumer 在场路径；环内自愈路径已在 transport
    // 的 armed 放大里走完）→ 外层再补救一次。doctor 探针（retry:false）快
    // 失败口径不补救。放大/降档/notice 全部经 transport 的 armed 面执行
    // （retryNoticeSent 锁定「只重试一次〔放大〕」）。
    const recoverable = options?.retry !== false
      && error instanceof PartialResponseError
      && error.reason === "output-limit"
      && error.partialContent.trim().length === 0
      && !retryNoticeSent;
    if (!recoverable) {
      finishFailure(error);
      throw wrapLLMError(error, errorCtx);
    }
    try {
      const retried = await attemptFull();
      recordRunLogCall({ agent: runLogAgent, model, startedAt, ok: true });
      evidence.finish('done');
      return retried;
    } catch (retryError) {
      finishFailure(retryError);
      throw wrapLLMError(retryError, errorCtx);
    }
  }
}

// === pi-ai Unified Implementation ===

/** Convert inkos LLMMessage[] to pi-ai Context. */
function toPiContext(messages: ReadonlyArray<LLMMessage>): PiContext {
  const systemParts = messages.filter((m) => m.role === "system").map((m) => m.content);
  const systemPrompt = systemParts.length > 0 ? systemParts.join("\n\n") : undefined;
  const piMessages = messages
    .filter((m) => m.role !== "system")
    .map((m) => {
      if (m.role === "user") {
        return { role: "user" as const, content: m.content, timestamp: Date.now() };
      }
      // assistant
      return {
        role: "assistant" as const,
        content: [{ type: "text" as const, text: m.content }],
        api: "openai-completions" as PiApi,
        provider: "openai",
        model: "",
        usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
        stopReason: "stop" as const,
        timestamp: Date.now(),
      };
    });
  return { systemPrompt, messages: piMessages };
}

async function chatCompletionViaPiAi(
  client: LLMClient,
  model: string,
  messages: ReadonlyArray<LLMMessage>,
  resolved: { readonly temperature?: number; readonly maxTokens: number; readonly extra: Record<string, unknown> },
  evidence: TextModelAttempt,
  onStreamProgress?: OnStreamProgress,
  onTextDelta?: (text: string) => void,
  signal?: AbortSignal,
  traceHeaders: Record<string, string> = {},
  onStreamActivity?: () => void,
): Promise<LLMResponse> {
  const piModel = client._piModel!;
  const context = toPiContext(messages);
  const streamOpts = {
    temperature: resolved.temperature,
    maxTokens: resolved.maxTokens,
    apiKey: client._apiKey,
    headers: mergeUserAgent({ ...(piModel.headers ?? {}), ...traceHeaders }),
    signal,
    onPayload: (payload: unknown) => {
      const prepared=applyModelRequestCapabilities(payload,piModel);
      evidence.serializedRequest(prepared,'sdk_payload');
      return prepared;
    },
  };

  if (!client.stream) {
    const response = await piCompleteSimple(piModel, context, streamOpts);
    evidence.observeUsage('pi',response.usage);
    if (response.stopReason === "error" && response.errorMessage) {
      throw new Error(response.errorMessage);
    }
    const content = response.content
      .filter((block): block is { type: "text"; text: string } => block.type === "text")
      .map((block) => block.text)
      .join("");
    if (response.stopReason === "length") {
      throw new PartialResponseError(
        content,
        new Error("model reached the output limit (length)"),
        "output-limit",
      );
    }
    if (!content) {
      const diag = `usage=${piPromptTokens(response.usage)}+${response.usage.output}`;
      console.warn(`[inkos] LLM 非流式响应无文本内容 (${diag})`);
      throw new Error(`LLM returned empty response (${diag})`);
    }
    return {
      content,
      usage: {
        promptTokens: piPromptTokens(response.usage),
        completionTokens: response.usage.output,
        totalTokens: response.usage.totalTokens,
      },
    };
  }

  const eventStream = piStreamSimple(piModel, context, streamOpts);
  const chunks: string[] = [];
  const monitor = createStreamMonitor(onStreamProgress);
  let inputTokens = 0;
  let outputTokens = 0;
  let sawDone = false;
  let stoppedAtOutputLimit = false;

  try {
    const iterator = eventStream[Symbol.asyncIterator]();
    while (true) {
      const next = signal
        ? await nextWithAbort(iterator, signal)
        : await iterator.next();
      if (next.done) break;
      const event = next.value;
      onStreamActivity?.();
      if (event.type === "text_delta") {
        chunks.push(event.delta);
        monitor.onChunk(event.delta);
        onTextDelta?.(event.delta);
      }
      if (event.type === "done" || event.type === "error") {
        const msg = event.type === "done" ? event.message : event.error;
        evidence.observeUsage('pi',msg.usage);
        inputTokens = piPromptTokens(msg.usage);
        outputTokens = msg.usage.output;
        if (event.type === "done") {
          sawDone = true;
          stoppedAtOutputLimit = msg.stopReason === "length";
        }
        if (event.type === "error" && msg.errorMessage) {
          const partial = chunks.join("");
          if (partial) {
            throw new PartialResponseError(partial, new Error(msg.errorMessage));
          }
          throw new Error(msg.errorMessage);
        }
      }
    }
  } catch (streamError) {
    monitor.stop();
    if (streamError instanceof PartialResponseError) throw streamError;
    const partial = chunks.join("");
    if (partial) {
      // 带着已收到的部分内容抛 PartialResponseError，让瞬时重试整体重新生成
      throw new PartialResponseError(partial, streamError);
    }
    throw streamError;
  } finally {
    monitor.stop();
  }

  const content = chunks.join("");
  if (stoppedAtOutputLimit) {
    throw new PartialResponseError(
      content,
      new Error("model reached the output limit (length)"),
      "output-limit",
    );
  }
  if (!content) {
    const diag = `usage=${inputTokens}+${outputTokens}`;
    console.warn(`[inkos] LLM 流式响应无文本内容 (${diag})`);
    throw new Error(`LLM returned empty response from stream (${diag})`);
  }
  if (!sawDone) {
    // 事件流没有以 done 收尾就结束 = 上游把流掐断了，内容不可信
    throw new PartialResponseError(content, new Error("stream ended without done event"));
  }

  return {
    content,
    usage: {
      promptTokens: inputTokens,
      completionTokens: outputTokens,
      totalTokens: inputTokens + outputTokens,
    },
  };
}
