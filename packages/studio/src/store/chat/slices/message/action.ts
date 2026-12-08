import type { StateCreator } from "zustand";
import { nanoid } from "nanoid";
import type {
  AgentResponse,
  ChatAttachmentPayload,
  ChatSessionKind,
  ChatStore,
  MessageActions,
  RollbackTurnResult,
  SendMessageOptions,
  SessionResponse,
  SessionSummary,
} from "../../types";
import { fetchJson } from "../../../../hooks/use-api";
import { tr } from "../../../../lib/app-language";
import { isConfirmedProductionSend, isResumeSafeProductionIntent } from "../../message-policy";
import { attachSessionStreamListeners } from "./stream-events";
import {
  bookKey,
  createSessionRuntime,
  deriveResolvedProposals,
  deserializeMessages,
  extractErrorMessage,
  hasAnyInFlightExecution,
  markRunningToolsFailed,
  mergeToolExecution,
  mergeTaskExecution,
  mergeSessionIds,
  updateSession,
  upsertSessionSummary,
  withToolExecutions,
} from "./runtime";

const SKILL_DIRECTIVE_RE = /(^|\s)@([a-z][a-z0-9-]*)(?=\s|$)/gi;

function parseSkillDirectives(text: string): { instruction: string; requestedSkills: string[] } {
  const requestedSkills: string[] = [];
  const seen = new Set<string>();
  const instruction = text.replace(SKILL_DIRECTIVE_RE, (match, prefix: string, rawId: string) => {
    const id = rawId.toLowerCase();
    if (!seen.has(id)) {
      seen.add(id);
      requestedSkills.push(id);
    }
    return prefix;
  }).replace(/\s+/g, " ").trim();
  return { instruction: instruction || text.trim(), requestedSkills };
}

function mergeSkillIds(
  parsed: ReadonlyArray<string>,
  explicit: ReadonlyArray<string> | undefined,
): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const value of [...parsed, ...(explicit ?? [])]) {
    const id = value.trim().toLowerCase();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    out.push(id);
  }
  return out;
}

function formatAttachmentSize(size: number): string {
  if (size >= 1024 * 1024) return `${(size / (1024 * 1024)).toFixed(1)} MB`;
  if (size >= 1024) return `${Math.ceil(size / 1024)} KB`;
  return `${size} B`;
}

function formatUserMessageForDisplay(text: string, attachments: ReadonlyArray<ChatAttachmentPayload>): string {
  if (attachments.length === 0) return text;
  const heading = tr("附件：", "Attachments:");
  const lines = text ? [text, "", heading] : [heading];
  for (const attachment of attachments) {
    lines.push(`- ${attachment.filename} (${attachment.mediaType || "application/octet-stream"}, ${formatAttachmentSize(attachment.size)})`);
  }
  return lines.join("\n");
}

export const createMessageSlice: StateCreator<ChatStore, [], [], MessageActions> = (set, get) => {
  const abortPreviousChatRound = (nextSessionId: string | null): void => {
    const previousSessionId = get().activeSessionId;
    if (!previousSessionId || previousSessionId === nextSessionId) return;
    if (!get().sessions[previousSessionId]?.isChatStreaming) return;
    void get().abortSession(previousSessionId, "chat");
  };

  return {
    activateSession: (sessionId) => {
      abortPreviousChatRound(sessionId);
      set({ activeSessionId: sessionId });
    },

  setSessionPlayMode: (sessionId, playMode) => {
    const session = get().sessions[sessionId];
    set((state) => ({
      sessions: updateSession(state.sessions, sessionId, () => ({ playMode })),
    }));
    if (session?.isDraft) return;
    void fetchJson(`/sessions/${sessionId}/play-mode`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ playMode }),
    }).catch(() => undefined);
  },

  setInput: (text) => set({ input: text }),

  addUserMessage: (sessionId, content) =>
    set((state) => ({
      sessions: updateSession(state.sessions, sessionId, (session) => ({
        messages: [...session.messages, { role: "user", content, timestamp: Date.now() }],
        lastError: null,
      })),
    })),

  appendStreamChunk: (sessionId, text, streamTs) =>
    set((state) => ({
      sessions: updateSession(state.sessions, sessionId, (session) => {
        const last = session.messages[session.messages.length - 1];
        if (last?.timestamp === streamTs && last.role === "assistant") {
          return {
            messages: [...session.messages.slice(0, -1), { ...last, content: last.content + text }],
          };
        }
        return {
          messages: [...session.messages, { role: "assistant", content: text, timestamp: streamTs }],
        };
      }),
    })),

  finalizeStream: (sessionId, streamTs, content, toolCall, live) =>
    set((state) => ({
      sessions: updateSession(state.sessions, sessionId, (session) => ({
        messages: session.messages.map((message) => {
          if (message.timestamp !== streamTs || message.role !== "assistant") return message;
          const parts = [...(message.parts ?? [])];
          const lastPart = parts[parts.length - 1];
          if (lastPart?.type === "text") {
            parts[parts.length - 1] = { ...lastPart, content };
          } else if (content) {
            parts.push({ type: "text", content });
          }
          return {
            ...message,
            content,
            toolCall,
            parts,
            ...(live?.usage ? { usage: live.usage } : {}),
            ...(live?.timings ? { timings: live.timings } : {}),
          };
        }),
      })),
    })),

  replaceStreamWithError: (sessionId, streamTs, errorMsg) =>
    set((state) => ({
      sessions: updateSession(state.sessions, sessionId, (session) => {
        const streamMessage = session.messages.find(
          (message) => message.timestamp === streamTs && message.role === "assistant",
        );
        const streamExecutions = [
          ...(streamMessage?.toolExecutions ?? []),
          ...(streamMessage?.parts ?? []).flatMap((part) => (
            part.type === "tool" ? [part.execution] : []
          )),
        ];
        const hasActiveOrFailedTool = streamExecutions.some(
          (execution) => execution.status === "running"
            || execution.status === "processing"
            || execution.status === "error",
        );
        // 只把本轮（streamTs 消息）里的运行中工具标记为失败：并行运行的后台
        // 任务卡挂在更早的消息上，聊天轮出错不代表任务失败，不能连带标记。
        // isStreaming / stream 的收尾统一交给 sendMessage 的 finally 判断
        //（那里会检查是否还有任务在跑）。
        const messages = hasActiveOrFailedTool
          ? session.messages.map((message) => (
              message.timestamp === streamTs && message.role === "assistant"
                ? markRunningToolsFailed([message], errorMsg)[0]!
                : message
            ))
          : [
              ...session.messages.filter(
                (message) => !(message.timestamp === streamTs && message.role === "assistant"),
              ),
              { role: "assistant" as const, content: `\u2717 ${errorMsg}`, timestamp: Date.now() },
            ];
        return {
          messages,
          lastError: errorMsg,
        };
      }),
    })),

  addErrorMessage: (sessionId, errorMsg) =>
    set((state) => ({
      sessions: updateSession(state.sessions, sessionId, (session) => ({
        messages: [...session.messages, { role: "assistant", content: `\u2717 ${errorMsg}`, timestamp: Date.now() }],
        lastError: errorMsg,
      })),
    })),

  // 624 号：用户中止的聊天轮回收。引擎对中止轮返回 500 "aborted" 且不落盘
  //（217 号契约），客户端应丢弃这轮的一切痕迹：不写错误消息、不记重试。
  // 已产生增量文本且无工具卡的流气泡一并移除（服务端从未持久化它，刷新后
  // 本就会消失）；有工具卡时保留——abortSession 已把运行中工具标为
  // "已由用户停止"，那是用户需要的停止反馈。
  discardAbortedStream: (sessionId, streamTs) =>
    set((state) => ({
      sessions: updateSession(state.sessions, sessionId, (session) => {
        const streamMessage = session.messages.find(
          (message) => message.timestamp === streamTs && message.role === "assistant",
        );
        if (!streamMessage) return {};
        const hasToolCards =
          (streamMessage.toolExecutions?.length ?? 0) > 0 ||
          (streamMessage.parts ?? []).some((part) => part.type === "tool");
        if (hasToolCards) return {};
        return {
          messages: session.messages.filter(
            (message) => !(message.timestamp === streamTs && message.role === "assistant"),
          ),
        };
      }),
    })),

  loadSessionMessages: (sessionId, msgs) =>
    set((state) => {
      const session = state.sessions[sessionId];
      if (!session || session.messages.length > 0) return {};
      const messages = deserializeMessages(msgs);
      return {
        sessions: updateSession(state.sessions, sessionId, () => ({ messages })),
        resolvedProposals: {
          ...state.resolvedProposals,
          ...deriveResolvedProposals(messages),
        },
      };
    }),

  setSelectedModel: (model, service) => set({ selectedModel: model, selectedService: service }),

  loadSessionList: async (bookId) => {
    const query = bookId === null ? "null" : encodeURIComponent(bookId);
    try {
      const data = await fetchJson<{ sessions: ReadonlyArray<SessionSummary> }>(`/sessions?bookId=${query}`);
      set((state) => {
        let sessions = state.sessions;
        for (const summary of data.sessions) {
          sessions = upsertSessionSummary(sessions, summary);
        }
        return {
          sessions,
          sessionIdsByBook: {
            ...state.sessionIdsByBook,
            [bookKey(bookId)]: data.sessions.map((session) => session.sessionId),
          },
        };
      });
      return data.sessions;
    } catch {
      return [];
    }
  },

  createSession: async (bookId, sessionKind, playMode) => {
    abortPreviousChatRound(null);
    const data = await fetchJson<SessionResponse>("/sessions", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ bookId, sessionKind, playMode }),
    });
    const sessionId = data.session?.sessionId;
    if (!sessionId) {
      throw new Error("Failed to create session");
    }

    set((state) => {
      const runtime = createSessionRuntime({
        sessionId,
        bookId: data.session?.bookId ?? bookId ?? null,
        sessionKind: data.session?.sessionKind ?? sessionKind,
        playMode: data.session?.playMode,
        title: data.session?.title ?? null,
      });
      return {
        sessions: {
          ...state.sessions,
          [sessionId]: runtime,
        },
        sessionIdsByBook: {
          ...state.sessionIdsByBook,
          [bookKey(runtime.bookId)]: mergeSessionIds(
            state.sessionIdsByBook[bookKey(runtime.bookId)],
            [sessionId],
          ),
        },
        activeSessionId: sessionId,
      };
    });

    return sessionId;
  },

  createDraftSession: (bookId, sessionKind, playMode) => {
    abortPreviousChatRound(null);
    // 前端生成 sessionId（与后端 createBookSession 同格式），暂不持久化到磁盘，
    // 也暂不写入 sessionIdsByBook——侧边栏看不到这条 draft。
    // 发送第一条消息时 sendMessage 会调 POST /sessions { sessionId, bookId } 落盘
    // 并把 id 追加进 sessionIdsByBook，那一刻侧边栏才出现该会话（带着 title）。
    const sessionId = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    set((state) => {
      const runtime = createSessionRuntime({
        sessionId,
        bookId,
        sessionKind,
        playMode,
        title: null,
        isDraft: true,
      });
      return {
        sessions: {
          ...state.sessions,
          [sessionId]: runtime,
        },
        activeSessionId: sessionId,
      };
    });
    return sessionId;
  },

  renameSession: async (sessionId, title) => {
    const previous = get().sessions[sessionId]?.title ?? null;
    set((state) => ({
      sessions: updateSession(state.sessions, sessionId, () => ({ title })),
    }));

    try {
      await fetchJson(`/sessions/${sessionId}`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ title }),
      });
    } catch {
      set((state) => ({
        sessions: updateSession(state.sessions, sessionId, () => ({ title: previous })),
      }));
    }
  },

  deleteSession: async (sessionId) => {
    const session = get().sessions[sessionId];
    session?.stream?.close();
    // 草稿会话还没写到磁盘，跳过 DELETE 请求避免后端返回 404
    if (session && !session.isDraft) {
      try {
        await fetchJson(`/sessions/${sessionId}`, { method: "DELETE" });
      } catch {
        // ignore
      }
    }

    set((state) => {
      const { [sessionId]: deleted, ...rest } = state.sessions;
      const sessionIdsByBook = Object.fromEntries(
        Object.entries(state.sessionIdsByBook).map(([key, ids]) => [
          key,
          ids.filter((id) => id !== sessionId),
        ]),
      );

      let activeSessionId = state.activeSessionId;
      if (activeSessionId === sessionId) {
        const fallbackKey = bookKey(session?.bookId ?? null);
        activeSessionId = sessionIdsByBook[fallbackKey]?.[0] ?? null;
      }

      return {
        sessions: rest,
        sessionIdsByBook,
        activeSessionId,
      };
    });
  },

  abortSession: async (sessionId, scope = "all") => {
    const session = get().sessions[sessionId];
    const stoppedAt = Date.now();
    const stoppedMessage = tr("已由用户停止", "Stopped by user");
    const chatOnly = scope === "chat";
    const messages = markRunningToolsFailed(
      session?.messages ?? [],
      stoppedMessage,
      stoppedAt,
      (execution) => !chatOnly || execution.background !== true,
    );
    const keepProductionStream = chatOnly && hasAnyInFlightExecution(messages);
    if (!keepProductionStream) session?.stream?.close();
    set((state) => ({
      sessions: updateSession(state.sessions, sessionId, (runtime) => ({
        isStreaming: keepProductionStream,
        isChatStreaming: false,
        stream: keepProductionStream ? runtime.stream : null,
        lastError: null,
        // 624 号：记下本轮中止时刻——被中止轮的 POST /agent 稍后拒绝时，
        // sendMessage 的 catch 据此判定"这是中止不是失败"（此时新一轮可能
        // 已把 isChatStreaming 置回 true，isChatStreaming 不再可区分）。
        chatAbortedAt: stoppedAt,
        messages,
      })),
    }));
    try {
      await fetchJson(`/sessions/${sessionId}/abort${chatOnly ? "?scope=chat" : ""}`, {
        method: "POST",
      });
    } catch (error) {
      get().addErrorMessage(sessionId, error instanceof Error ? error.message : String(error));
    }
  },

  loadSessionDetail: async (sessionId, opts?: { forceReplace?: boolean }, snapshot?: unknown) => {
    // 草稿会话：磁盘上还没有文件，直接跳过远端拉取。
    const existing = get().sessions[sessionId];
    if (existing?.isDraft) return;
    if (existing?.isStreaming && existing.stream) return;

    try {
      // 调用方已持有同形状快照（ChatPage 深链恢复刚 fetch 的响应、
      // session:snapshot 对账事件的载荷）时直接采用，免一次重复 GET；
      // 形状/会话 id 不符一律回落真实拉取（SSE 载荷形状不可信面）。
      let data = snapshot as SessionResponse | undefined;
      if (data?.session?.sessionId !== sessionId) {
        data = await fetchJson<SessionResponse>(`/sessions/${sessionId}`);
      }
      const detail = data.session;
      if (!detail?.sessionId) return;
      const detailSessionId = detail.sessionId;
      const persistedMessages = detail.messages ? deserializeMessages(detail.messages) : [];
      const task = data.task;
      const taskRunning = task?.execution.status === "running" || task?.execution.status === "processing";
      // 878 号：恢复 2.0 合并时丢失的 fork 恢复特性（2e839afb）——chatRequest
      // 水合。running=脱管聊天轮（isChatStreaming）；toolExecutions 合并回消息
      // 流；failed=错误消息 + lastFailedSend（「重试上一条消息」按钮的数据源，
      // 服务端 loadChatRequest 已把重启残留的 running 降级为 failed）；
      // completed/cancelled=清除失败痕迹。
      const chatRequest = data.chatRequest;
      const chatRunning = chatRequest?.status === "running";
      const isRunning = taskRunning || chatRunning;
      let restoredMessages: ReadonlyArray<ReturnType<typeof deserializeMessages>[number]> = persistedMessages;
      if (task) restoredMessages = mergeTaskExecution(restoredMessages, task.execution);
      for (const execution of chatRequest?.toolExecutions ?? []) {
        restoredMessages = mergeToolExecution(restoredMessages, execution);
      }
      if (!isRunning && chatRequest !== undefined) {
        restoredMessages = markRunningToolsFailed(
          restoredMessages,
          tr("运行已中断，请从已保存结果继续。", "Execution stopped. Continue from the saved results."),
          Date.now(),
        );
      }
      const failedRequest = chatRequest?.status === "failed" ? chatRequest : undefined;
      const failureMessage = failedRequest
        ? failedRequest.error?.message ?? tr("上次请求未完成，请重试或从已保存结果继续。", "The previous request failed. Retry or continue from the saved results.")
        : undefined;
      const failureTimestamp = failedRequest?.completedAt ?? failedRequest?.startedAt;
      if (failureMessage && failureTimestamp !== undefined) {
        restoredMessages = [...restoredMessages, {
          role: "assistant", content: `✗ ${failureMessage}`, timestamp: failureTimestamp,
        } as ReturnType<typeof deserializeMessages>[number]];
      }
      const messages = restoredMessages;
      const restoredResolutions = deriveResolvedProposals(messages);

      set((state) => {
        const runtime = state.sessions[detailSessionId];
        const nextBookId = detail.bookId ?? runtime?.bookId ?? null;
        // forceReplace（639 号 D1）：分支切换后的重拉必须用磁盘 active 链投影
        // 整体替换本地消息——缺省守卫（runtime 已有消息则保留）是任务恢复
        // 场景防覆盖流式卡的，会让分支后视图停在弃用路径上与真实上下文脱节。
        // failedRequest 同样强制走磁盘（878 号恢复旧语义）：本地乐观消息已被
        // 失败取代，保留会遮住服务端投影。
        const baseMessages = !opts?.forceReplace && runtime?.messages.length && !failedRequest ? runtime.messages : messages;
        const nextMessages = task ? mergeTaskExecution(baseMessages, task.execution) : baseMessages;
        return {
          sessions: {
            ...state.sessions,
            [detailSessionId]: {
              ...(runtime ?? createSessionRuntime({
                sessionId: detailSessionId,
                bookId: nextBookId,
                sessionKind: detail.sessionKind,
                playMode: detail.playMode,
                title: detail.title ?? null,
              })),
              bookId: nextBookId,
              sessionKind: detail.sessionKind ?? runtime?.sessionKind,
              playMode: detail.playMode ?? runtime?.playMode,
              profileId: detail.profileId ?? runtime?.profileId,
              workId: detail.workId ?? runtime?.workId,
              modelOverride: detail.modelOverride ?? runtime?.modelOverride,
              serviceOverride: detail.serviceOverride ?? runtime?.serviceOverride,
              title: detail.title ?? runtime?.title ?? null,
              messages: nextMessages,
              isStreaming: taskRunning,
              isChatStreaming: chatRunning,
              detachedChatRequestId: chatRunning ? chatRequest.requestId : runtime?.detachedChatRequestId ?? null,
              ...(failedRequest ? {
                lastFailedSend: failedRequest.retry ?? runtime?.lastFailedSend,
                lastError: failureMessage,
              } : {}),
              ...(chatRequest?.status === "completed" || chatRequest?.status === "cancelled"
                ? { lastFailedSend: undefined, lastError: null } : {}),
            },
          },
          sessionIdsByBook: {
            ...state.sessionIdsByBook,
            [bookKey(nextBookId)]: mergeSessionIds(
              state.sessionIdsByBook[bookKey(nextBookId)],
              [detailSessionId],
            ),
          },
          resolvedProposals: {
            ...state.resolvedProposals,
            ...restoredResolutions,
          },
        };
      });

      if (taskRunning && task) {
        const current = get().sessions[detailSessionId];
        current?.stream?.close();
        const streamEs = new EventSource(`/api/v1/events?sessionId=${encodeURIComponent(detailSessionId)}`);
        set((state) => ({
          sessions: updateSession(state.sessions, detailSessionId, () => ({ stream: streamEs, isStreaming: true })),
        }));
        attachSessionStreamListeners({
          sessionId: detailSessionId,
          streamTs: task.execution.startedAt,
          streamEs,
          set,
          get,
        });
      }
    } catch {
      // ignore
    }
  },

  branchSession: async (sessionId, toSeq) => {
    // R36 分支切换（638 号）：head 指针移动是 append-only 的 branch_moved
    // 事件；成功后强替重拉详情——active 链投影（消息视图/压缩边界）立即
    // 生效。409 忙闸保证此刻无在飞请求/任务，强替不会打断任何流。
    const result = await fetchJson<{ ok: boolean; head: number | null; branchCount: number }>(
      `/sessions/${encodeURIComponent(sessionId)}/branch`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ toSeq }),
      },
    );
    await get().loadSessionDetail(sessionId, { forceReplace: true });
    return { head: result.head, branchCount: result.branchCount };
  },

  rollbackTurn: async (sessionId, turnIndex) => {
    // R87 批三（1765 号）：「回到本轮之前」含文件字节面还原（execute:true）。
    // 会话回退面与 branchSession 同底座（branch_moved append-only），强替
    // 重拉同款；文件面 = 章版本链写回，降级备案在 unrestorableMutations。
    const result = await fetchJson<RollbackTurnResult>(
      `/sessions/${encodeURIComponent(sessionId)}/rollback-turn`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ turnIndex, execute: true }),
      },
    );
    await get().loadSessionDetail(sessionId, { forceReplace: true });
    return result;
  },

  sendMessage: async (sessionId, text, options?: SendMessageOptions) => {
    const trimmed = text.trim();
    const attachments = options?.attachments ?? [];
    const session = get().sessions[sessionId];
    // 只挡"聊天轮流式中"：后台生产任务运行期间（isStreaming=true 但
    // isChatStreaming=false）允许继续发消息，聊天与任务并行。
    if ((!trimmed && attachments.length === 0) || !session || session.isChatStreaming) return;
    const userInstruction = trimmed || tr("请阅读我上传的文件。", "Please read the files I uploaded.");
    const activeBookId = options?.activeBookId ?? session.bookId ?? undefined;
    const sessionKind: ChatSessionKind = options?.sessionKind
      ?? session.sessionKind
      ?? (activeBookId ? "book" : "chat");
    const actionSource = options?.actionSource ?? "free-text";
    const playMode = options?.playMode ?? session.playMode;
    // 确认式生产任务的发送轮不是"聊天轮"：请求会挂起到任务结束，
    // 期间用户仍可继续聊天，所以不置 isChatStreaming。
    const isProductionTaskSend = isConfirmedProductionSend(actionSource, options?.requestedIntent);
    // 聊天轮失败时记录原样发送参数（text + options），供"重试"按钮一键重发。
    // 生产任务轮不记录：任务失败由任务卡自己展示，重试按钮只管聊天轮。
    const rememberFailedSend = () => {
      if (isProductionTaskSend) return;
      set((state) => ({
        sessions: updateSession(state.sessions, sessionId, () => ({
          lastFailedSend: options ? { text, options } : { text },
        })),
      }));
    };

    // 598 号：移除「未选择模型」前端硬拦——后端模型解析有 secrets 静默兜底
    // （首个有 key 服务，与 Rust 四层解析第三层同构，596 号双端直发对齐实证）。
    // 零配置时后端返回双语可行动错误（层 1「请先配置 API Key」指引 + 590 注解），
    // 经下方 catch 显示，引导不劣于前端拦截。

    // 草稿会话：第一条消息发送时才真正把 session 文件写到磁盘。
    // 后端 POST /sessions 支持接受客户端传入的 sessionId，所以 id 保持一致，
    // 前端 store 里的 runtime 不用 remount，只需要把 isDraft 翻成 false。
    if (session.isDraft) {
      try {
        await fetchJson<SessionResponse>("/sessions", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ sessionId, bookId: session.bookId, sessionKind, playMode }),
        });
        // 落盘成功：把 isDraft 翻成 false，同时把 sessionId 追加进 sessionIdsByBook
        // 让侧边栏现在才看到这条会话。
        set((state) => ({
          sessions: updateSession(state.sessions, sessionId, () => ({ isDraft: false, sessionKind, playMode })),
          sessionIdsByBook: {
            ...state.sessionIdsByBook,
            [bookKey(session.bookId)]: mergeSessionIds(
              state.sessionIdsByBook[bookKey(session.bookId)],
              [sessionId],
            ),
          },
        }));
      } catch (err) {
        get().addErrorMessage(sessionId, err instanceof Error ? err.message : String(err));
        rememberFailedSend();
        return;
      }
    }

    const skillDirectives = parseSkillDirectives(userInstruction);
    const instruction = skillDirectives.instruction;
    const requestedSkills = mergeSkillIds(skillDirectives.requestedSkills, options?.requestedSkills);
    const disabledSkills = mergeSkillIds([], options?.disabledSkills);
    const streamTs = Date.now() + 1;
    const sourceRequestId = nanoid();

    set((state) => ({
      input: "",
      activeSessionId: sessionId,
      sessions: updateSession(state.sessions, sessionId, () => ({
        isStreaming: true,
        isChatStreaming: !isProductionTaskSend,
        lastError: null,
        // 新一轮发送开始即清除上一条失败记录：本轮失败会重新记录，
        // 本轮成功则说明对话已继续，旧的重试入口不再保留。
        lastFailedSend: undefined,
        // R109 批三/1797 号：新一轮生产任务发送开始即清除上一条任务失败
        // 记录（「从上一检查点继续」）——重发即新一轮，旧入口作废。
        ...(isProductionTaskSend ? { lastFailedProductionSend: undefined } : {}),
      })),
    }));

    get().addUserMessage(sessionId, formatUserMessageForDisplay(userInstruction, attachments));
    // 单连接原则：任务恢复流等旧连接先关掉，换成本轮的新连接。
    // 运行中的任务卡不受影响——新连接建立时服务端会重放 running 快照，
    // 任务日志（log）与收尾（tool:end）都按 execution id 匹配，与 streamTs 无关。
    session.stream?.close();
    const streamEs = new EventSource(`/api/v1/events?sessionId=${encodeURIComponent(sessionId)}`);
    set((state) => ({
      sessions: updateSession(state.sessions, sessionId, () => ({ stream: streamEs })),
    }));
    attachSessionStreamListeners({ sessionId, streamTs, sourceRequestId, streamEs, set, get });

    try {
      const data = await fetchJson<AgentResponse>("/agent", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          instruction,
          activeBookId,
          sessionKind,
          playMode,
          actionSource,
          requestedIntent: options?.requestedIntent,
          actionPayload: options?.actionPayload,
          requestedSkills,
          disabledSkills,
          attachments,
          ...(options?.pageContext ? { pageContext: options.pageContext } : {}),
          sessionId,
          clientRequestId: sourceRequestId,
          model: get().selectedModel ?? undefined,
          service: get().selectedService ?? undefined,
        }),
      });

      const finalContent = data.details?.draftRaw || data.response || "";
      const toolCall = data.details?.toolCall ?? undefined;
      const responseToolExecutions = data.details?.toolExecutions ?? [];
      const responseBookId = data.session?.activeBookId ?? data.session?.bookId;
      const responseSessionKind = data.session?.sessionKind;
      if (responseBookId || responseSessionKind || data.session?.title || data.session?.playMode) {
        set((state) => {
          const runtime = state.sessions[sessionId];
          if (!runtime) return {};
          const nextBookId = responseBookId ?? runtime.bookId;
          return {
            sessions: updateSession(state.sessions, sessionId, () => ({
              bookId: nextBookId,
              sessionKind: responseSessionKind ?? runtime.sessionKind,
              playMode: data.session?.playMode ?? runtime.playMode,
              title: data.session?.title ?? runtime.title,
            })),
            sessionIdsByBook: {
              ...state.sessionIdsByBook,
              [bookKey(nextBookId)]: mergeSessionIds(
                state.sessionIdsByBook[bookKey(nextBookId)],
                [sessionId],
              ),
            },
          };
        });
      }
      // 623 号：role 检查必须与 finalizeStream/getOrCreateStream 同款——
      // 毫秒撞表（streamTs=Date.now()+1 与 addUserMessage 的 Date.now()
      // 相撞）时用户消息 timestamp===streamTs，缺 role 检查会把 hasStream
      // 误判 true，finalizeStream 只更新 assistant 消息 → 静默 no-op，
      // 成功回复被无声丢弃（真机走查 2/2 复现）。
      const hasStream = Boolean(
        get().sessions[sessionId]?.messages.some(
          (message) => message.timestamp === streamTs && message.role === "assistant",
        ),
      );
      const attachResponseTools = () => {
        if (responseToolExecutions.length === 0) return;
        set((state) => ({
          sessions: updateSession(state.sessions, sessionId, (runtime) => ({
            messages: responseToolExecutions.reduce<ReadonlyArray<(typeof runtime.messages)[number]>>(
              (messages, execution) => mergeToolExecution(messages, execution),
              runtime.messages,
            ),
          })),
        }));
      };

      if (data.error) {
        const errorMessage = extractErrorMessage(data.error);
        if (hasStream) {
          get().replaceStreamWithError(sessionId, streamTs, errorMessage);
        } else {
          get().addErrorMessage(sessionId, errorMessage);
        }
        // 用户中途主动停止（abortSession）会先把 isChatStreaming 置回 false：
        // 那不算失败，不记录重试。
        if (get().sessions[sessionId]?.isChatStreaming) rememberFailedSend();
        // R109 批三/1797 号：生产任务失败（AGENT_TASK_INCOMPLETE 502 等 error
        // 响应）→ 记录原样发送供失败卡「从上一检查点继续」。中止的任务轮
        // 不记录（624 号 chatAbortedAt 同判——中止后新一轮可能已发）。
        if (isProductionTaskSend) {
          const abortedAt = get().sessions[sessionId]?.chatAbortedAt;
          const abortedRound = typeof abortedAt === "number" && abortedAt >= streamTs;
          if (!abortedRound) {
            set((state) => ({
              sessions: updateSession(state.sessions, sessionId, () => ({
                lastFailedProductionSend: { text, options },
              })),
            }));
          }
        }
      } else if (finalContent) {
        // G8a/333 号 AI 实况：消息级 token + 首包/总耗时挂到助手消息。
        const live = {
          ...(data.usage ? { usage: data.usage } : {}),
          ...(data.timings ? { timings: data.timings } : {}),
        };
        if (hasStream) {
          get().finalizeStream(sessionId, streamTs, finalContent, toolCall, live);
          attachResponseTools();
        } else {
          const message = withToolExecutions({
            role: "assistant",
            content: finalContent,
            timestamp: Date.now(),
            toolCall,
            ...live,
          }, responseToolExecutions);
          set((state) => ({
            sessions: updateSession(state.sessions, sessionId, (runtime) => ({
              messages: [
                ...runtime.messages,
                message,
              ],
            })),
          }));
        }
      } else if (responseToolExecutions.length > 0) {
        if (hasStream) {
          get().finalizeStream(sessionId, streamTs, "", toolCall);
          attachResponseTools();
        } else {
          // A confirmed production task can be restored from task:snapshot before
          // tool:start arrives. That card uses the server-side startedAt timestamp,
          // not this request's streamTs, so hasStream is false even though the same
          // execution is already visible. Always merge by execution id here: it
          // updates the restored card, or appends one when no SSE event was observed.
          attachResponseTools();
        }
      } else {
        if (hasStream) {
          get().finalizeStream(sessionId, streamTs, "", toolCall);
        } else {
          const emptyMessage = tr(
            "模型未返回文本内容。请检查协议类型（chat/responses）、流式开关或上游服务兼容性。",
            "The model returned no text. Check the protocol type (chat/responses), the streaming toggle, or upstream service compatibility.",
          );
          get().addErrorMessage(sessionId, emptyMessage);
          // 空响应同样算这轮失败；用户主动停止的轮 isChatStreaming 已是 false，不记录。
          if (get().sessions[sessionId]?.isChatStreaming) rememberFailedSend();
        }
      }
      // R109 批三/1797 号：生产任务正常返回（非 error 响应）→ 清除恢复记录
      // （失败任务的 error 响应走上面记录分支；任务终态由卡片承载）。
      if (isProductionTaskSend && !data.error) {
        set((state) => ({
          sessions: updateSession(state.sessions, sessionId, () => ({
            lastFailedProductionSend: undefined,
          })),
        }));
      }
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : String(error);
      // 624 号：先于失败判定检查"这轮是否被用户中止"。stop 按钮与换向重发
      //（ChatPage onSend 先 abort 后 sendMessage）都会触发 abortSession；被
      // 中止轮随后以 500 "aborted" 拒绝到这里时，新一轮可能已把 isChatStreaming
      // 置回 true，下面的 isChatStreaming 判定会把中止误记为失败（幽灵重试
      // 按钮）——引擎不落盘中止轮，客户端同样不留下任何痕迹。
      const abortedRound = (() => {
        const abortedAt = get().sessions[sessionId]?.chatAbortedAt;
        return typeof abortedAt === "number" && abortedAt >= streamTs;
      })();
      if (abortedRound) {
        get().discardAbortedStream(sessionId, streamTs);
        return;
      }
      // 用户主动停止会先把 isChatStreaming 置回 false，被中止的请求随后 reject 到
      // 这里：那不算失败，不记录重试；真正的请求失败此刻 isChatStreaming 仍为 true。
      if (get().sessions[sessionId]?.isChatStreaming) rememberFailedSend();
      // R109 批三/1797 号：生产任务的网络级失败（fetch 拒绝等）→ 同样记录
      // 「从上一检查点继续」数据源（中止轮已在上面早退，不会到这里）。
      if (isProductionTaskSend) {
        set((state) => ({
          sessions: updateSession(state.sessions, sessionId, () => ({
            lastFailedProductionSend: { text, options },
          })),
        }));
      }
      const failureAlreadyShown = get().sessions[sessionId]?.messages.some((message) => {
        const executions = [
          ...(message.toolExecutions ?? []),
          ...(message.parts ?? []).flatMap((part) => (
            part.type === "tool" ? [part.execution] : []
          )),
        ];
        return executions.some(
          (execution) => execution.status === "error"
            && (execution.completedAt ?? 0) >= streamTs,
        );
      }) ?? false;
      if (failureAlreadyShown) return;
      // 623 号：与上方成功路径同款 role 收窄（replaceStreamWithError 内部
      // 同样按 timestamp+role 定位流消息，判定口径必须一致）。
      const hasStream = Boolean(
        get().sessions[sessionId]?.messages.some(
          (message) => message.timestamp === streamTs && message.role === "assistant",
        ),
      );
      if (hasStream) {
        get().replaceStreamWithError(sessionId, streamTs, errorMessage);
      } else {
        get().addErrorMessage(sessionId, errorMessage);
      }
    } finally {
      // 本轮请求已结束（成功/出错都走这里）。只有当会话的连接仍归本轮所有时
      // 才收尾：如果发新消息时旧连接已被替换（stream 指向更新一轮的连接），
      // 由新一轮负责后续状态。
      const runtime = get().sessions[sessionId];
      if (runtime && (runtime.stream === streamEs || runtime.stream === null)) {
        // 还有生产任务在跑：保持连接与 isStreaming，等任务自己的终态事件
        //（tool:end → agent:complete）到来时由 stream-events 收尾。
        const taskInFlight = hasAnyInFlightExecution(runtime.messages);
        if (!taskInFlight) streamEs.close();
        set((state) => ({
          sessions: updateSession(state.sessions, sessionId, () => ({
            isChatStreaming: false,
            isStreaming: taskInFlight,
            stream: taskInFlight ? streamEs : null,
          })),
        }));
      }
    }
  },

  retryLastSend: async (sessionId) => {
    const session = get().sessions[sessionId];
    const failed = session?.lastFailedSend;
    if (!session || !failed || session.isChatStreaming) return;
    // 先清除记录再重发：重复点击时第二次进来已无记录，直接返回，避免双发。
    set((state) => ({
      sessions: updateSession(state.sessions, sessionId, () => ({ lastFailedSend: undefined })),
    }));
    await get().sendMessage(sessionId, failed.text, failed.options);
    },

  // R109 批三/1797 号：「从上一检查点继续」——用失败生产任务的原样参数重发。
  // 恢复语义内建在能力自身（write_next=下一未写章、short_run=retryStages、
  // draft_structure=地基恢复、generate_cover=覆盖写）；白名单外意图（创建类
  // /状态机类）无记录也不重发。
  resumeFromCheckpoint: async (sessionId) => {
    const session = get().sessions[sessionId];
    const failed = session?.lastFailedProductionSend;
    if (!session || !failed || session.isChatStreaming || session.isStreaming) return;
    if (!isResumeSafeProductionIntent(failed.options?.requestedIntent)) return;
    // 先清除记录再重发：重复点击时第二次进来已无记录，直接返回，避免双发。
    set((state) => ({
      sessions: updateSession(state.sessions, sessionId, () => ({
        lastFailedProductionSend: undefined,
      })),
    }));
    await get().sendMessage(sessionId, failed.text, failed.options);
  },
  };
};
