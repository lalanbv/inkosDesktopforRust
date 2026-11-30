/**
 * R95（1733 号）：数据库性质分类与损坏处置决定——纯函数双端单源。
 *
 * 施工图 v14 §3.4「纯函数双端：损坏处置决定（库的性质、检查结果 → 隔离
 * 重建或引导恢复）；共享 golden」。数据文件清单见 v14 深化三 §4.1（本轮
 * 核清结论已回写进各打开点注释）：
 *
 * - `worlds/<w>/runs/<r>/play.db` 互动叙事库 → **用户数据**（逐轮生成累积，
 *   自动重建等价丢稿）
 * - `works/<w>/source/story/memory.db` 故事记忆（legacy 书形态
 *   `books/<w>/story/memory.db` 同性质）→ **用户数据**（有显式用户触发
 *   重置面〔runner 删库重建〕，但内容是创作上下文，不得自动隔离）
 * - `.inkos/retrieval.db` 本地检索索引 → **派生可重建**（works 全文的
 *   FTS5 投影，replace_scope 即全量重建）
 * - 任意目录下的 snapshot.db 同步快照 → **派生**（重新同步即重建）
 * - 其他 → **按用户数据对待**（核清前保守——施工图原话）
 *
 * 处置决定：派生库 → 隔离重建（改名隔离旧库 + 重建 + 诊断一条）；用户库
 * → 引导恢复（不自动修，明确文案指向备份恢复）。
 */

import { renameSync } from "node:fs";

export type DbKind =
  | "user-play"
  | "user-memory"
  | "derived-retrieval"
  | "derived-snapshot"
  | "other";

export type CorruptionAction = "healthy" | "isolate-rebuild" | "guide-recovery";

/**
 * 库性质分类（输入 = POSIX 相对路径；Windows 反斜杠调用方先归一）。
 * 段数不定的形态用首段加尾段判：worlds 首段、play.db 尾段即互动库，
 * 中间层（world/run id）不参与判定。
 */
export function classifyDbKind(relativePath: string): DbKind {
  const normalized = relativePath.replaceAll("\\", "/");
  const segments = normalized.split("/").filter((segment) => segment.length > 0);
  const fileName = segments[segments.length - 1] ?? "";
  if (segments[0] === "worlds" && fileName === "play.db") return "user-play";
  if (fileName === "memory.db" && isStoryMemoryPath(segments)) return "user-memory";
  if (normalized === ".inkos/retrieval.db") return "derived-retrieval";
  if (fileName === "snapshot.db") return "derived-snapshot";
  return "other";
}

function isStoryMemoryPath(segments: readonly string[]): boolean {
  // 2.0 原生书：works/<id>/source/story/memory.db；legacy 书：books/<id>/story/memory.db
  if (segments[0] === "works") {
    return (
      segments.length === 5 &&
      segments[2] === "source" &&
      segments[3] === "story"
    );
  }
  if (segments[0] === "books") {
    return segments.length === 4 && segments[2] === "story";
  }
  return false;
}

/**
 * 损坏处置决定：库性质 → 处置动作。checkOk=false（quick_check/打开失败
 * 确认损坏）时才调用；healthy 仅为向量完整性保留。
 */
export function decideCorruptionAction(kind: DbKind): CorruptionAction {
  if (kind === "derived-retrieval" || kind === "derived-snapshot") {
    return "isolate-rebuild";
  }
  return "guide-recovery";
}

/** 用户库损坏引导文案（双腿逐字同文；测试钉定）。 */
export const DB_INTEGRITY_GUIDE_MESSAGE =
  "Data integrity check failed for this database. Your data was NOT modified automatically. Restore from a backup to recover.";

/** 隔离库的旧名后缀：`<原名>.corrupt-<UTC紧凑毫秒>`（隔离不删除）。 */
export function isolatedDbPath(originalPath: string, nowMs: number): string {
  return originalPath + ".corrupt-" + nowMs.toString(36).toUpperCase();
}

/** sqlite 损坏类错误消息判定（与 Rust is_sqlite_corruption_message 同判据）。 */
export function isSqliteCorruptionMessage(message: string): boolean {
  const lower = message.toLowerCase();
  return ["corrupt", "malformed", "not a database", "encrypted"].some((needle) =>
    lower.includes(needle),
  );
}

// ── 1745 号：SQLite 主库按后缀集识别（与 Rust db_snapshot 同集）────────────
//
// 只认 `.db` 时 `<root>/.inkos/harness.sqlite`（创作片段存储，WAL 模式）在备份
// 快照化与还原清附属两处都漏网。附属文件形态恒为 `<主库名>-wal`/`<主库名>-shm`。

/** SQLite 主库文件后缀集。 */
export const SQLITE_MAIN_DB_EXTENSIONS: readonly string[] = [".db", ".sqlite", ".sqlite3"];

/** 文件名是否 sqlite 主库文件（后缀集内，大小写不敏感）。 */
export function isSqliteMainDbName(fileName: string): boolean {
  const lower = fileName.toLowerCase();
  return SQLITE_MAIN_DB_EXTENSIONS.some((suffix) => lower.endsWith(suffix));
}

/** 文件名是否 sqlite 附属文件（`<主库名>-wal` / `<主库名>-shm`）。 */
export function isSqliteSidecarName(fileName: string): boolean {
  const lower = fileName.toLowerCase();
  const base = lower.endsWith("-wal")
    ? lower.slice(0, -4)
    : lower.endsWith("-shm")
      ? lower.slice(0, -4)
      : null;
  return base !== null && isSqliteMainDbName(base);
}

/**
 * 派生库隔离：把库文件与附属（-wal/-shm）改名 `corrupt-<毫秒>`（隔离不删除）。
 * 返回首个成功隔离的旧名（诊断用）；全部不存在/改名失败返回 null。
 * 与 Rust isolate_derived_db 同形。
 */
export function isolateDerivedDb(dbPath: string, nowMs: number): string | null {
  const stamp = isolatedDbPath(dbPath, nowMs);
  let first: string | null = null;
  for (const suffix of ["", "-wal", "-shm"]) {
    const source = dbPath + suffix;
    const isolated = stamp + suffix;
    try {
      renameSync(source, isolated);
      if (first === null) first = isolated;
    } catch {
      /* 不存在或无法改名 */
    }
  }
  return first;
}
