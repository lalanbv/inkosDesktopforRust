/**
 * R91 批二（1730 号）：会话恢复——上次编辑位置持久化（localStorage）。
 * 重开应用时 Dashboard 显示「回到上次编辑」链接，点击即回原处。
 */

const LAST_POSITION_KEY = "inkos:studio:last-position";

export interface LastEditorPosition {
  readonly bookId: string;
  readonly chapterNumber: number;
  readonly savedAt: number;
}

export function saveLastPosition(bookId: string, chapterNumber: number): void {
  try {
    const value: LastEditorPosition = { bookId, chapterNumber, savedAt: Date.now() };
    localStorage.setItem(LAST_POSITION_KEY, JSON.stringify(value));
  } catch {
    // 隐私模式或配额满：静默降级
  }
}

export function readLastPosition(
  storage: Pick<Storage, "getItem"> | null,
): LastEditorPosition | null {
  try {
    const raw = storage?.getItem(LAST_POSITION_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<LastEditorPosition>;
    if (
      typeof parsed.bookId === "string" &&
      typeof parsed.chapterNumber === "number" &&
      Number.isInteger(parsed.chapterNumber) &&
      parsed.chapterNumber >= 1
    ) {
      return { bookId: parsed.bookId, chapterNumber: parsed.chapterNumber, savedAt: parsed.savedAt ?? 0 };
    }
    return null;
  } catch {
    return null;
  }
}

export function clearLastPosition(storage: Pick<Storage, "removeItem"> | null): void {
  try {
    storage?.removeItem(LAST_POSITION_KEY);
  } catch {
    // 静默
  }
}
