import type { TaskProgressEventInput, TaskProgressState } from "../lib/task-progress";
import { deriveTaskProgress } from "../lib/task-progress";
import type { SSEMessage } from "./use-sse";

const START_EVENTS = new Set(["write:start", "draft:start"]);
const TERMINAL_EVENTS = new Set(["write:complete", "write:error", "draft:complete", "draft:error"]);
const BOOK_REFRESH_EVENTS = new Set([
  "write:complete",
  "write:error",
  "draft:complete",
  "draft:error",
  "rewrite:complete",
  "rewrite:error",
  "revise:complete",
  "revise:error",
  "audit:complete",
  "audit:error",
  // 961 号：TS 2.0 回退端审阅完成名（Rust 仍发 audit:complete）。
  "review:complete",
  // 965 号：书籍状态变更类——章节删除/恢复、卷归并、地基修订、状态修复（双端带
  // bookId；经聊天/代理外部触发时已打开的书籍视图须刷新）。
  "chapter:deleted",
  "chapter:restored",
  "chapter:restructured",
  "consolidate:complete",
  "consolidate:error",
  "foundation:revised",
  "foundation:error",
  "repair-state:complete",
  "repair-state:error",
]);

const BOOK_COLLECTION_REFRESH_EVENTS = new Set([
  "book:created",
  "book:deleted",
  "book:error",
  "write:complete",
  "write:error",
  "draft:complete",
  "draft:error",
  "rewrite:complete",
  "rewrite:error",
  "revise:complete",
  "revise:error",
  "audit:complete",
  "audit:error",
  "review:complete",
  // 965 号：章节数变化类（书目卡「N 章」须同步；归并/地基/修复不改章数不入此集）。
  "chapter:deleted",
  "chapter:restored",
]);

const DAEMON_STATUS_REFRESH_EVENTS = new Set([
  "daemon:started",
  "daemon:stopped",
  "daemon:error",
]);

export interface BookActivity {
  readonly writing: boolean;
  readonly drafting: boolean;
  readonly lastError: string | null;
  /** R109/1795 号：write 任务的信号面（判据表派生；lib/task-progress.ts 单源）。 */
  readonly progress: TaskProgressState;
}

export interface SidebarBookSummary {
  readonly id: string;
  readonly title: string;
  readonly genre: string;
  readonly status: string;
  readonly chaptersWritten: number;
}

function getBookId(message: SSEMessage): string | null {
  const data = message.data as { bookId?: unknown } | null;
  return typeof data?.bookId === "string" ? data.bookId : null;
}

function getBookSummary(message: SSEMessage): SidebarBookSummary | null {
  const data = message.data as { book?: unknown } | null;
  const book = data?.book;
  if (!book || typeof book !== "object") return null;
  const candidate = book as Partial<SidebarBookSummary>;
  if (
    typeof candidate.id !== "string" ||
    typeof candidate.title !== "string" ||
    typeof candidate.genre !== "string" ||
    typeof candidate.status !== "string" ||
    typeof candidate.chaptersWritten !== "number"
  ) {
    return null;
  }
  return {
    id: candidate.id,
    title: candidate.title,
    genre: candidate.genre,
    status: candidate.status,
    chaptersWritten: candidate.chaptersWritten,
  };
}

export function deriveActiveBookIds(messages: ReadonlyArray<SSEMessage>): ReadonlySet<string> {
  const active = new Set<string>();

  for (const message of messages) {
    const bookId = getBookId(message);
    if (!bookId) continue;

    if (START_EVENTS.has(message.event)) {
      active.add(bookId);
      continue;
    }

    if (TERMINAL_EVENTS.has(message.event)) {
      active.delete(bookId);
    }
  }

  return active;
}

export function deriveBookActivity(messages: ReadonlyArray<SSEMessage>, bookId: string): BookActivity {
  let writing = false;
  let drafting = false;
  let lastError: string | null = null;

  // R109/1795 号：write 任务的进度/日志/文本增量事件不带 bookId，按 176 号
  // 伪会话 id（`book:{bookId}:write`，write-next 请求体 sessionId 与 SSE 归属
  // 同锚）归因到本书；生命周期事件仍按 bookId。判据表与派生单源在
  // lib/task-progress.ts（ping 永不、progress 等值不推进、*:error 终态）。
  const writeSession = writeTaskSessionId(bookId);
  const signalEvents: TaskProgressEventInput[] = [];
  let startedAt: number | null = null;

  for (const message of messages) {
    const data = message.data as
      | { error?: unknown; sessionId?: unknown; totalChars?: unknown; text?: unknown }
      | null;
    const bookMatches = getBookId(message) === bookId;
    const sessionMatches = typeof data?.sessionId === "string" && data.sessionId === writeSession;
    if (!bookMatches && !sessionMatches) continue;

    if (bookMatches && START_EVENTS.has(message.event) && startedAt === null) {
      startedAt = message.timestamp;
    }
    signalEvents.push({
      event: message.event,
      timestamp: message.timestamp,
      totalChars: data?.totalChars,
      text: typeof data?.text === "string" ? data.text : undefined,
    });

    switch (message.event) {
      case "write:start":
        writing = true;
        lastError = null;
        break;
      case "write:complete":
        writing = false;
        lastError = null;
        break;
      case "write:error":
        writing = false;
        lastError = typeof data?.error === "string" ? data.error : "Unknown error";
        break;
      case "draft:start":
        drafting = true;
        lastError = null;
        break;
      case "draft:complete":
        drafting = false;
        lastError = null;
        break;
      case "draft:error":
        drafting = false;
        lastError = typeof data?.error === "string" ? data.error : "Unknown error";
        break;
      default:
        break;
    }
  }

  return { writing, drafting, lastError, progress: deriveTaskProgress(signalEvents, startedAt ?? undefined) };
}

/**
 * 书籍页 write-next 的稳定伪会话 id（176 号）：write-next 请求体 sessionId 与
 * SSE 快照恢复/停止按钮共用同一锚点——引擎侧检查点（174 号）与真实可停止
 * （175 号）在此激活。形如 `book:{bookId}:write`，不对应聊天会话目录
 * （task-store 只按它做文件名键；abort 端点对无会话条目自然无害）。
 */
export function writeTaskSessionId(bookId: string): string {
  return `book:${bookId}:write`;
}

/**
 * 用户主动停止 write-next 的双端中性文案与判定（642/188 号语义）——
 * 649 号起定义收敛到 shared/write-stopped.ts（端内单一事实源，api/server.ts
 * 同源消费），此处 re-export 保持既有 import 面不变。
 */
export { WRITE_STOPPED_MESSAGE, isWriteStoppedMessage } from "../shared/write-stopped.js";

export function shouldRefetchBookView(message: SSEMessage, bookId: string): boolean {
  return getBookId(message) === bookId && BOOK_REFRESH_EVENTS.has(message.event);
}

export function shouldRefetchBookCollections(message: SSEMessage | undefined): boolean {
  return Boolean(message && BOOK_COLLECTION_REFRESH_EVENTS.has(message.event));
}

export function shouldRefetchDaemonStatus(message: SSEMessage | undefined): boolean {
  return Boolean(message && DAEMON_STATUS_REFRESH_EVENTS.has(message.event));
}

export function applyBookCollectionEvent(
  books: ReadonlyArray<SidebarBookSummary>,
  message: SSEMessage | undefined,
): ReadonlyArray<SidebarBookSummary> | null {
  if (!message) return null;

  if (message.event === "book:created") {
    const book = getBookSummary(message);
    if (!book) return null;
    const existingIndex = books.findIndex((candidate) => candidate.id === book.id);
    if (existingIndex < 0) {
      return [...books, book];
    }
    return books.map((candidate, index) => index === existingIndex ? book : candidate);
  }

  if (message.event === "book:deleted") {
    const bookId = getBookId(message);
    if (!bookId) return null;
    return books.filter((book) => book.id !== bookId);
  }

  return null;
}
