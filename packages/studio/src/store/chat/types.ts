import type { ActionPayload, ActionSource, PlayMode, RequestedIntent, SessionKind } from "@actalk/inkos-core";
import type { PageContext } from "@actalk/inkos-core/utils/page-context";
import type { TaskProgressSnapshot } from "../../lib/task-progress.js";

// -- Data types --

export interface ToolCall {
  readonly name: string;
  readonly arguments: Record<string, unknown>;
}

export interface PipelineStage {
  label: string;
  status: "pending" | "active" | "completed";
  progress?: {
    status?: string;          // "thinking" | "streaming" | ...
    elapsedMs: number;
    totalChars: number;
    chineseChars: number;
  };
}

export interface ToolExecution {
  id: string;
  tool: string;
  agent?: string;
  label: string;
  status: "running" | "processing" | "completed" | "error";
  args?: Record<string, unknown>;
  result?: string;
  details?: unknown;
  error?: string;
  stages?: PipelineStage[];
  logs?: string[];
  startedAt: number;
  completedAt?: number;
  // R109/1795 号：最近一次有效信号锚（判据表见 lib/task-progress.ts；纯界面
  // 运行时字段，不落盘、任务快照重放不带它——恢复后等待行重新从 0 计时）。
  progressSignal?: TaskProgressSnapshot;
  // R109/1796 号：任务快照恢复锚——服务端落盘的最近有效信号时刻（任务快照
  // `lastSignalAt`）。重载后等待行据此立即显示等待时长，不再从 0 计时。
  lastSignalAt?: number;
  // R109/1796 号：错误终态诊断（九字段两腿同形；失败卡据此显示
  // 「上游 N 秒无输出后中止」）。
  diagnostics?: {
    readonly startedAt: number;
    readonly elapsedMs: number;
    readonly firstResponseMs: number | null;
    readonly lastResponseMs: number | null;
    readonly lastOutputMs: number | null;
    readonly phase: string | null;
    readonly endReason: string;
    readonly visibleEvents: number;
    readonly reasoningEvents: number;
  };
  // 后台生产任务的工具卡（来自带 background 标记的 tool:start 或任务快照恢复）。
  // 无 executionId 事件的回退路由据此跳过任务卡，只挂聊天轮工具卡。
  background?: boolean;
}

// -- Message parts (chronologically ordered for rendering) --

export type MessagePart =
  | { type: "thinking"; content: string; streaming: boolean }
  | { type: "text"; content: string }
  | { type: "tool"; execution: ToolExecution };

export interface Message {
  readonly role: "user" | "assistant";
  /** 2.0 消息类别（message/error；fork 存储不产，恒 undefined）。 */
  readonly kind?: "message" | "error";
  readonly content: string;
  readonly thinking?: string;
  readonly thinkingStreaming?: boolean;
  readonly timestamp: number;
  readonly toolCall?: ToolCall;
  readonly toolExecutions?: ToolExecution[];
  readonly parts?: MessagePart[];              // chronological parts for interleaved rendering
  readonly usage?: MessageUsage;               // G8a/333 号 AI 实况：本条消息 token
  readonly timings?: MessageTimings;           // G8a/333 号 AI 实况：本条消息耗时
}

/** G8a/333 号 AI 实况：消息级 token（上游 usage 权威值）。 */
export interface MessageUsage {
  readonly input: number;
  readonly output: number;
  readonly totalTokens: number;
}

/** G8a/333 号 AI 实况：首包/总耗时（毫秒）。 */
export interface MessageTimings {
  readonly firstTokenMs: number;
  readonly totalMs: number;
}

export interface SessionMessage {
  readonly role: "user" | "assistant" | "system";
  readonly content: string;
  readonly thinking?: string;
  readonly toolExecutions?: ReadonlyArray<ToolExecution>;
  readonly timestamp: number;
}

export interface SessionSummary {
  readonly sessionId: string;
  readonly bookId: string | null;
  readonly sessionKind?: ChatSessionKind;
  readonly playMode?: PlayMode;
  /** 2.0 work 绑定面（fork 存储不产，恒 undefined）。 */
  readonly workId?: string | null;
  readonly profileId?: string | null;
  readonly title: string | null;
  readonly messageCount: number;
  readonly createdAt: number;
  readonly updatedAt: number;
}

/** R36 分支点读面（638 号）：GET /sessions/:id/branches 的单个可回退点。 */
export interface SessionBranchPoint {
  readonly seq: number;
  readonly requestId: string;
  readonly timestamp: number;
  readonly preview: string;
  readonly onActiveChain: boolean;
}

export interface SessionBranchPointsResponse {
  readonly sessionId: string;
  readonly head: number | null;
  readonly branchCount: number;
  readonly points: ReadonlyArray<SessionBranchPoint>;
}

export interface AgentResponse {
  readonly response?: string;
  readonly error?: string | { code?: string; message?: string };
  readonly usage?: MessageUsage;
  readonly thinking?: string;
  readonly timings?: MessageTimings;
  readonly details?: {
    readonly draftRaw?: string;
    readonly toolCall?: ToolCall;
    readonly toolExecutions?: ReadonlyArray<ToolExecution>;
  };
  readonly session?: {
    readonly sessionId?: string;
    readonly bookId?: string | null;
    readonly sessionKind?: ChatSessionKind;
    readonly playMode?: PlayMode;
    readonly title?: string | null;
    readonly activeBookId?: string;
    readonly creationDraft?: unknown;
    readonly messages?: ReadonlyArray<SessionMessage>;
  };
  readonly request?: unknown;
}

export interface SessionResponse {
  readonly session?: {
    readonly sessionId?: string;
    readonly bookId?: string | null;
    readonly sessionKind?: ChatSessionKind;
    readonly playMode?: PlayMode;
    readonly title?: string | null;
    readonly activeBookId?: string;
    readonly messages?: ReadonlyArray<SessionMessage>;
    // 878 号：恢复 2.0 合并时丢失的 fork 恢复特性（2e839afb）——这些字段
    // 是会话身份/恢复链（work 绑定重定向、失败重试）的读取前提。
    readonly profileId?: string;
    readonly workId?: string | null;
    readonly proposalAction?: ChatRequestedIntent;
    readonly modelOverride?: string | null;
    readonly serviceOverride?: string | null;
  };
  readonly activeBookId?: string;
  readonly task?: StudioTaskSnapshot;
  /** 878 号：服务端聊天请求快照（/sessions/:id 附带）——恢复失败重试、
   *  脱管检测与工具执行合并的数据源（合并时丢失，878 恢复）。 */
  readonly chatRequest?: {
    readonly status: "running" | "completed" | "failed" | "cancelled";
    readonly requestId: string;
    readonly startedAt?: number;
    readonly completedAt?: number | null;
    readonly error?: { readonly code?: string; readonly message?: string };
    readonly retry?: FailedSendRecord;
    readonly toolExecutions?: ReadonlyArray<ToolExecution>;
  };
}

export interface StudioTaskSnapshot {
  readonly version: 1;
  readonly sessionId: string;
  readonly sourceRequestId?: string;
  readonly requestedIntent: RequestedIntent;
  readonly execution: ToolExecution;
  readonly updatedAt: number;
}

// -- State interfaces --

export interface BookSummary {
  world: string;
  protagonist: string;
  cast: string;
}

export type ChatSessionKind = SessionKind;
export type ChatActionSource = ActionSource;
export type ChatRequestedIntent = RequestedIntent;
export type ChatActionPayload = ActionPayload;

export interface SendMessageOptions {
  readonly activeBookId?: string;
  readonly sessionKind?: ChatSessionKind;
  readonly actionSource?: ChatActionSource;
  readonly requestedIntent?: ChatRequestedIntent;
  readonly actionPayload?: ChatActionPayload;
  readonly requestedSkills?: ReadonlyArray<string>;
  readonly disabledSkills?: ReadonlyArray<string>;
  readonly attachments?: ReadonlyArray<ChatAttachmentPayload>;
  readonly playMode?: PlayMode;
  readonly pageContext?: PageContext;
  /** 2.0 work 绑定（work-chat 模式发送；fork 引擎忽略）。 */
  readonly workId?: string;
  readonly profileId?: string;
}

// 一次失败的聊天轮发送的原样参数（sendMessage 的 text 与 options），
// 供"重试"按钮一键重发。
export interface FailedSendRecord {
  readonly text: string;
  readonly options?: SendMessageOptions;
}

// R87 批三（1765 号）：rollback-turn execute 响应形态（双腿端点契约，TS
// 腿 = packages/studio/src/api/server.ts rollback-turn）。
export interface RollbackTurnFileAction {
  readonly bookId: string;
  readonly chapterNumber: number;
  readonly action: "restore" | "skip";
  readonly versionId?: string;
  readonly reason?: string;
  readonly path?: string;
}

export interface RollbackTurnUnrestorableMutation {
  readonly tool: string;
  readonly reason: string;
  readonly count: number;
}

export interface RollbackTurnResult {
  readonly ok: boolean;
  readonly head: number | null;
  readonly branchCount: number;
  readonly rolledBackTurns: number;
  readonly touchedFiles: readonly string[];
  readonly hasMutatingTools: boolean;
  readonly hasUnknownMutation: boolean;
  /** execute:true = 还原章文件数；false = 未执行（批二形态）。 */
  readonly filesRolledBack: number | false;
  readonly fileActions?: ReadonlyArray<RollbackTurnFileAction>;
  readonly unrestorableMutations?: ReadonlyArray<RollbackTurnUnrestorableMutation>;
}

export interface ChatAttachmentPayload {
  readonly id: string;
  readonly filename: string;
  readonly mediaType: string;
  readonly size: number;
  readonly dataUrl: string;
}

export interface SessionRuntime {
  readonly sessionId: string;
  readonly bookId: string | null;
  readonly sessionKind?: ChatSessionKind;
  readonly playMode?: PlayMode;
  readonly title: string | null;
  readonly messages: ReadonlyArray<Message>;
  readonly stream: EventSource | null;
  // isStreaming = 聊天轮流式中 或 后台生产任务运行中（面向"会话是否忙"的读取方）。
  readonly isStreaming: boolean;
  // isChatStreaming 只表示聊天轮本身在流式中；后台任务运行期间它是 false，
  // 用户仍可继续发消息。
  readonly isChatStreaming: boolean;
  readonly lastError: string | null;
  // 上一条失败的聊天轮发送记录：请求失败（fetch 拒绝、/agent 返回 error 等）时写入，
  // 新一轮发送开始时清除。用户主动停止与后台生产任务轮的失败不记录
  //（任务卡有自己的失败展示）。存在且非聊天流式中时 UI 显示"重试"按钮。
  readonly lastFailedSend?: FailedSendRecord;
  // R109 批三/1797 号：上一条失败的**生产任务**发送原样参数——失败卡
  // 「从上一检查点继续」按钮的数据源（intent ∈ RESUME_SAFE 白名单才显示；
  // 重发语义=能力自身的耐久检查点续作）。新生产任务发送开始即清除；
  // 用户主动中止的任务轮不记录。
  readonly lastFailedProductionSend?: FailedSendRecord;
  // 624 号：最近一次用户主动中止（stop 按钮/换向重发）的时刻。被中止轮的
  // POST /agent 稍后以 500 "aborted" 拒绝时，sendMessage 的 catch 用它判定
  // "这轮是被中止的"（此刻新一轮可能已把 isChatStreaming 置回 true，不能
  // 再用 isChatStreaming 区分失败与中止）——丢弃错误痕迹、不记重试。
  readonly chatAbortedAt?: number;
  // 仅前端存在、尚未持久化到磁盘的草稿会话。发送第一条消息时才调 POST /sessions 把它落盘。
  readonly isDraft: boolean;
  // ── 2.0 work 绑定面（上游合并加法；fork 存储不产这些字段，恒 undefined）──
  readonly workId?: string | null;
  readonly profileId?: string | null;
  readonly modelOverride?: string | null;
  readonly serviceOverride?: string | null;
  /** 上游 session:target 事件的目标 work（fork 引擎不发该事件，UI 恒走 fork 面板）。 */
  readonly pendingWorkTarget?: { workId: string; profileId: string; fromWorkId?: string } | null;
  /** 上游 detached chat 请求 id（2.0 chat-request-store 面；fork 存储不产）。 */
  readonly detachedChatRequestId?: string | null;
}

export interface MessageState {
  sessions: Record<string, SessionRuntime>;
  sessionIdsByBook: Record<string, ReadonlyArray<string>>;
  activeSessionId: string | null;
  input: string;
  selectedModel: string | null;
  selectedService: string | null;
}

export interface CreateState {
  bookDataVersion: number;
  sidebarView: "panel" | "artifact";
  artifactBookId: string | null;       // 1817 号（R117 G1）：侧栏/dock 打开文件的归属书籍 ID，切书防串态
  artifactFile: string | null;         // foundation file name, e.g. "story_bible.md"
  artifactChapter: number | null;      // chapter number, e.g. 1
  projectArtifactPath: string | null;  // generated project artifact, e.g. "interactive-films/demo/script.md"
  bookSummary: BookSummary | null;
  // Proposed-action cards (propose_action) are one-shot: once confirmed or
  // rejected, the card locks so the user can't re-fire the production action.
  // Keyed by the proposal's ToolExecution id.
  resolvedProposals: Record<string, "confirmed" | "rejected">;
}

export type ChatState = MessageState & CreateState;

// -- Action interfaces --

export interface MessageActions {
  activateSession: (sessionId: string | null) => void;
  setInput: (text: string) => void;
  addUserMessage: (sessionId: string, content: string) => void;
  appendStreamChunk: (sessionId: string, text: string, streamTs: number) => void;
  finalizeStream: (
    sessionId: string,
    streamTs: number,
    content: string,
    toolCall?: ToolCall,
    live?: { usage?: MessageUsage; timings?: MessageTimings; thinking?: string },
  ) => void;
  replaceStreamWithError: (sessionId: string, streamTs: number, errorMsg: string) => void;
  addErrorMessage: (sessionId: string, errorMsg: string) => void;
  // 624 号：用户中止的聊天轮回收——移除无工具卡的流气泡（服务端从未持久化
  // 部分增量），不写任何错误消息、不记重试；有工具卡时保留（已标"已由用户停止"）。
  discardAbortedStream: (sessionId: string, streamTs: number) => void;
  loadSessionMessages: (sessionId: string, msgs: ReadonlyArray<SessionMessage>) => void;
  loadSessionList: (bookId: string | null) => Promise<ReadonlyArray<SessionSummary>>;
  createSession: (bookId: string | null, sessionKind?: ChatSessionKind, playMode?: PlayMode) => Promise<string>;
  // 第 4 参双形态：fork proposalAction 选项 | 上游 2.0 work 绑定。
  createDraftSession: (bookId: string | null, sessionKind?: ChatSessionKind, playMode?: PlayMode, opts?: { proposalAction?: ChatRequestedIntent } | { workId: string; profileId: string }) => string;
  setSessionPlayMode: (sessionId: string, playMode: PlayMode) => void;
  renameSession: (sessionId: string, title: string) => Promise<void>;
  deleteSession: (sessionId: string) => Promise<void>;
  // opts 兼容两种形态：fork { forceReplace? }；上游合并区传 boolean/第三参快照
  //（2.0 reconcile 面，fork 存储忽略非 forceReplace 形态）。
  loadSessionDetail: (sessionId: string, opts?: { forceReplace?: boolean } | boolean, snapshot?: unknown) => Promise<void>;
  // R36 分支切换（638 号）：branch 到指定提交点后强替重拉会话详情
  //（forceReplace：active 链投影整体替换本地消息，639 号 D1 修复——缺省
  // merge 守卫会把视图留在弃用路径上）。轮进行中服务端 409、目标非法
  // 400——抛错由调用方展示。
  branchSession: (sessionId: string, toSeq: number) => Promise<{ head: number | null; branchCount: number }>;
  // R87 聊天轮次检查点（1760 批一数据面/1762 批二端点/1765 批三文件还原）：
  // 「回到本轮之前」= branch 撤销该轮及其后全部轮次；`execute` 形态同时把
  // 章文件字节面从版本链写回（无法还原的改动逐条备案在
  // unrestorableMutations）。强替重拉同 branchSession。
  rollbackTurn: (sessionId: string, turnIndex: number) => Promise<RollbackTurnResult>;
  sendMessage: (sessionId: string, text: string, options?: SendMessageOptions) => Promise<void>;
  // 用 lastFailedSend 记录的原样参数重发上一条失败的消息；无记录或聊天轮流式中时不做任何事。
  retryLastSend: (sessionId: string) => Promise<void>;
  // R109 批三/1797 号：用 lastFailedProductionSend 的原样参数重发失败的
  // 生产任务（「从上一检查点继续」）——intent 在恢复白名单外、无记录、
  // 会话忙（聊天流式中或任务运行中）时不做任何事。
  resumeFromCheckpoint: (sessionId: string) => Promise<void>;
  // User stop aborts the complete workflow; navigation uses chat scope so a
  // background production task can keep running after its Pi turn is cancelled.
  abortSession: (sessionId: string, scope?: "all" | "chat") => Promise<void>;
  setSelectedModel: (model: string, service: string) => void;
}

export interface CreateActions {
  bumpBookDataVersion: () => void;
  openArtifact: (file: string, bookId?: string | null) => void;
  openChapterArtifact: (chapterNum: number, bookId?: string | null) => void;
  closeArtifact: () => void;
  openProjectArtifact: (path: string) => void;
  closeProjectArtifact: () => void;
  setBookSummary: (summary: BookSummary | null) => void;
  markProposalResolved: (execId: string, resolution: "confirmed" | "rejected") => void;
}

// -- Composed store type --

export type ChatStore = ChatState & MessageActions & CreateActions;
