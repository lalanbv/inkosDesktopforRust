/**
 * R91（1729 号）：编辑草稿 IndexedDB 存取（浏览器侧；同一章只留一份草稿）。
 *
 * - 节流写（2 秒）由消费方（ChapterReader）调度；本模块只负责原子读写删除。
 * - 测试注入：`configureEditorDraftDb` 允许换掉底层工厂（jsdom 无 IndexedDB；
 *   生产默认走 window.indexedDB）。
 * - 隐私：草稿只落浏览器本地 IndexedDB，不进工程目录、不经网络上传。
 */

import {
  draftStorageKey,
  type EditorDraft,
} from "@actalk/inkos-core/state/editor-draft";

const DB_NAME = "inkos-editor-drafts";
const STORE_NAME = "drafts";
const DB_VERSION = 1;

export type DraftDbFactory = () => Promise<IDBDatabase>;

let dbFactory: DraftDbFactory | null = null;
let cachedDb: IDBDatabase | null = null;

/** 测试注入（传 null 恢复默认 IndexedDB 工厂并清缓存连接）。 */
export function configureEditorDraftDb(factory: DraftDbFactory | null): void {
  dbFactory = factory;
  cachedDb = null;
}

function defaultFactory(): Promise<IDBDatabase> {
  if (typeof indexedDB === "undefined") {
    return Promise.reject(new Error("IndexedDB unavailable"));
  }
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, DB_VERSION);
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains(STORE_NAME)) {
        db.createObjectStore(STORE_NAME);
      }
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error("indexedDB open failed"));
  });
}

async function withStore<T>(
  mode: IDBTransactionMode,
  run: (store: IDBObjectStore) => IDBRequest<T>,
): Promise<T> {
  if (!cachedDb) {
    cachedDb = await (dbFactory ? dbFactory() : defaultFactory());
  }
  const db = cachedDb;
  return new Promise<T>((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, mode);
    const request = run(tx.objectStore(STORE_NAME));
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error("indexedDB request failed"));
  });
}

function keyOf(bookId: string, chapterNumber: number): string {
  return draftStorageKey(bookId, chapterNumber);
}

export async function saveEditorDraft(draft: EditorDraft): Promise<void> {
  await withStore("readwrite", (store) =>
    store.put(draft, keyOf(draft.bookId, draft.chapterNumber)),
  );
}

export async function loadEditorDraft(
  bookId: string,
  chapterNumber: number,
): Promise<EditorDraft | null> {
  const value = await withStore<EditorDraft | undefined>("readonly", (store) =>
    store.get(keyOf(bookId, chapterNumber)),
  );
  return value ?? null;
}

export async function deleteEditorDraft(
  bookId: string,
  chapterNumber: number,
): Promise<void> {
  await withStore("readwrite", (store) => store.delete(keyOf(bookId, chapterNumber)));
}

// ── R91/1729 号：壳退出前 flush 注册表 ─────────────────────────
// 编辑器（ChapterReader）在编辑态挂载 flusher（立即写当前节流中的草稿），
// 卸载/退出编辑态时注销；App 在 `r91://flush-drafts` 事件里 flush 全部后
// invoke cmd_r91_exit_confirm（800ms 兜底由壳侧保证）。

const pendingFlushers = new Set<() => Promise<void>>();

/** 注册/注销即时 flush 回调（返回注销函数）。 */
export function registerDraftFlusher(flush: () => Promise<void>): () => void {
  pendingFlushers.add(flush);
  return () => pendingFlushers.delete(flush);
}

/** flush 全部已注册编辑器的节流草稿（壳退出前由 App 调用）。 */
export async function flushAllEditorDrafts(): Promise<void> {
  await Promise.allSettled(Array.from(pendingFlushers, (flush) => flush()));
}
