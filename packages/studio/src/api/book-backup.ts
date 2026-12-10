/**
 * R123 批一（1833 号）：每书备份到用户选定目录——手动备份、轮换、从归档恢复。
 * 施工图 v20 深化三 §3.3。佈局=<用户目录>/inkos-book-backup/<bookId>/<13位毫秒>.tar
 * （bookId 走路径段；spec 原文「文件名前缀」的施工轮改形，回填 §4）。轮换只删
 * 本目录下自己生成的归档；包与项目级备份同走 `inkos-backup/` 前缀约定，恢复复用
 * runBackupImport 全套执行体；manifest 带逐文件 sha256（恢复前逐档校验）。
 */

import { createHash, randomUUID } from "node:crypto";
import { cp as copyTree, lstat, mkdir, readdir, readFile, rename, rm, stat, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { buildTarArchive, listArchiveFiles } from "../lib/tar-write.js";
import { isSafeRelativePath, runBackupImport, snapshotStagingDatabases } from "./backup-snapshot.js";

/** 备份根子目录名（用户选定目录下；其后一层为 bookId 路径段）。 */
export const BOOK_BACKUP_SUBDIR = "inkos-book-backup";
/** keepPerBook 合法域：1..=52（spec「正整数，设上限」）。 */
export const BOOK_BACKUP_KEEP_MIN = 1;
export const BOOK_BACKUP_KEEP_MAX = 52;
const STAMP_NAME_PATTERN = /^(\d{13})\.tar$/;
const BOOK_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
/** 任何 `.trash` 段不进包（server.ts export 同一条规则）。 */
const withoutTrash = (source: string): boolean => !source.split(/[\\/]/u).includes(".trash");

/** bookId 作路径段的合法性（不合即拒，不归一化）。 */
export function isValidBookId(bookId: string): boolean {
  return bookId !== "." && bookId !== ".." && BOOK_ID_PATTERN.test(bookId);
}

/** 归档文件名（批次毫秒形态；bookId 走目录路径段）。 */
export function stampArchiveName(millis: number): string {
  const padded = String(millis).padStart(13, "0");
  return `${padded}.tar`;
}

/** 解析归档文件名（严格 13 位毫秒形态）；不合规返回 null。 */
export function parseStampArchiveName(name: string): number | null {
  const match = name.match(STAMP_NAME_PATTERN);
  if (match === null) return null;
  return Number(match[1]);
}

/** 书的备份目录：`<用户目录>/inkos-book-backup/<bookId>/`。 */
export function bookBackupDir(directory: string, bookId: string): string {
  return join(directory, BOOK_BACKUP_SUBDIR, bookId);
}

/** 目录里属于指定书的归档名（严格形态过滤；毫秒倒序=新→旧）。 */
export function ownBookBackupNames(directoryNames: readonly string[], bookId: string): string[] {
  void bookId;
  const own: Array<{ name: string; millis: number }> = [];
  for (const name of directoryNames) {
    const millis = parseStampArchiveName(name);
    if (millis !== null) own.push({ name, millis });
  }
  own.sort((a, b) => b.millis - a.millis);
  return own.map((entry) => entry.name);
}

/**
 * 轮换计划（纯函数）。输入书备份目录里的归档名与保留份数：越界 keep 返回
 * null（调用方转 400）；输出按毫秒倒序保留前 keep 份、其余删除。
 */
export function planBookBackupRotation(
  names: readonly string[],
  keep: number,
): { keep: string[]; remove: string[] } | null {
  if (!Number.isInteger(keep) || keep < BOOK_BACKUP_KEEP_MIN || keep > BOOK_BACKUP_KEEP_MAX) {
    return null;
  }
  const sorted = [...names].sort((a, b) => {
    const ma = parseStampArchiveName(a) ?? 0;
    const mb = parseStampArchiveName(b) ?? 0;
    return mb - ma;
  });
  return { keep: sorted.slice(0, keep), remove: sorted.slice(keep) };
}

function sha256Hex(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

/** 书目录存在性：`works/<id>/` 为目录（work.json 缺失的孤儿目录也算有书位）。 */
async function bookDirExists(root: string, bookId: string): Promise<boolean> {
  const info = await lstat(join(root, "works", bookId)).catch((): null => null);
  return info?.isDirectory() ?? false;
}

const STAGING_DIRNAME = ".inkos-book-backup-staging";

export type BookBackupFailure = { status: 400 | 404 | 409; error: string; code: string };
export type BookBackupCreated = {
  ok: true;
  name: string;
  size: number;
  fileCount: number;
  totalBytes: number;
  rotated: string[];
  kept: number;
};

/**
 * 创建每书备份：works/<id> 子树（排除 .trash 段）→ staging → sqlite 快照 →
 * 逐文件 sha256 清单 → tar（`inkos-backup/` 前缀）→ 目标目录 tmp+rename 原子
 * 落盘 → 按毫秒倒序轮换。目录不可写/磁盘满：写失败即整体失败并带诊断（不影响
 * 写作——本端点只读项目、只写用户目录）。
 */
export async function createBookBackup(
  root: string,
  bookId: string,
  directory: string,
  keepPerBook: number,
  opts?: { nowMs?: number },
): Promise<BookBackupCreated | BookBackupFailure> {
  if (!isValidBookId(bookId)) {
    return { status: 400, error: "invalid book id", code: "INVALID_BOOK_ID" };
  }
  if (!(await bookDirExists(root, bookId))) {
    return { status: 404, error: "book not found: " + bookId, code: "BOOK_NOT_FOUND" };
  }
  if (!Number.isInteger(keepPerBook) || keepPerBook < BOOK_BACKUP_KEEP_MIN || keepPerBook > BOOK_BACKUP_KEEP_MAX) {
    return {
      status: 400,
      error: "keepPerBook out of range (1..=52)",
      code: "BOOK_BACKUP_KEEP_OUT_OF_RANGE",
    };
  }
  if (typeof directory !== "string" || directory.trim().length === 0) {
    return { status: 400, error: "backup directory required", code: "BOOK_BACKUP_DIR_REQUIRED" };
  }

  const staging = join(root, STAGING_DIRNAME);
  await rm(staging, { recursive: true, force: true });
  await mkdir(join(staging, "works"), { recursive: true });
  try {
    await copyTree(join(root, "works", bookId), join(staging, "works", bookId), { recursive: true, filter: withoutTrash });
    try {
      await snapshotStagingDatabases(root, staging);
    } catch {
      // 快照失败保留字节拷贝（与项目级 export 同语义，不阻断备份）。
    }

    const entries: Array<{ path: string; sha256: string; size: number }> = [];
    let totalBytes = 0;
    for (const relative of await listArchiveFiles(staging)) {
      const bytes = await readFile(join(staging, relative));
      totalBytes += bytes.byteLength;
      entries.push({ path: relative, sha256: sha256Hex(bytes), size: bytes.byteLength });
    }
    if (entries.length === 0) {
      return { status: 404, error: "book has no backup-able files: " + bookId, code: "BOOK_NOT_FOUND" };
    }
    const manifest = {
      version: 1,
      createdAt: new Date().toISOString(),
      generator: "inkos-desktop",
      kind: "book-backup",
      fileCount: entries.length,
      totalBytes,
      bookBackup: { bookId, entries },
    };
    await writeFile(join(staging, "backup-manifest.json"), JSON.stringify(manifest, null, 2), "utf-8");
    const tarBytes = await buildTarArchive(staging, "inkos-backup");

    const millis = Math.max(0, opts?.nowMs ?? Date.now());
    const name = stampArchiveName(millis);
    let size = 0;
    const targetDir = bookBackupDir(directory, bookId);
    try {
      await mkdir(targetDir, { recursive: true });
      const tmp = join(targetDir, randomUUID() + ".tmp");
      await writeFile(tmp, tarBytes);
      size = tarBytes.byteLength;
      await rename(tmp, join(targetDir, name));
    } catch (error) {
      return {
        status: 400,
        error: "backup directory not writable: " + (error instanceof Error ? error.message : String(error)),
        code: "BOOK_BACKUP_DIR_UNWRITABLE",
      };
    }

    const children = await readdir(targetDir).catch((): string[] => []);
    const plan = planBookBackupRotation(ownBookBackupNames(children, bookId), keepPerBook);
    const rotated: string[] = [];
    if (plan !== null) {
      for (const stale of plan.remove) {
        if (await unlink(join(targetDir, stale)).then((): true => true).catch((): false => false)) rotated.push(stale);
      }
    }
    return { ok: true, name, size, fileCount: entries.length, totalBytes, rotated, kept: plan ? plan.keep.length : 1 };
  } finally {
    await rm(staging, { recursive: true, force: true }).catch((): undefined => undefined);
  }
}

export type BookBackupArchiveInfo = { name: string; size: number; millis: number };

export async function listBookBackups(
  root: string,
  bookId: string,
  directory: string,
): Promise<{ ok: true; archives: BookBackupArchiveInfo[]; totalBytes: number } | BookBackupFailure> {
  if (!isValidBookId(bookId)) {
    return { status: 400, error: "invalid book id", code: "INVALID_BOOK_ID" };
  }
  if (typeof directory !== "string" || directory.trim().length === 0) {
    return { status: 400, error: "backup directory required", code: "BOOK_BACKUP_DIR_REQUIRED" };
  }
  const children = await readdir(bookBackupDir(directory, bookId)).catch((): string[] | null => null);
  if (children === null) {
    // 目录不存在=尚无备份（非错误：设置页首次进入）。
    return { ok: true, archives: [], totalBytes: 0 };
  }
  const archives: BookBackupArchiveInfo[] = [];
  let totalBytes = 0;
  for (const name of ownBookBackupNames(children, bookId)) {
    const info = await stat(join(bookBackupDir(directory, bookId), name)).catch((): null => null);
    if (info === null || !info.isFile()) continue;
    const millis = parseStampArchiveName(name) ?? 0;
    archives.push({ name, size: info.size, millis });
    totalBytes += info.size;
  }
  return { ok: true, archives, totalBytes };
}

export type BookBackupRestored = { ok: true; restored: number; snapshot: boolean };

/**
 * 从归档恢复（spec 验收：空项目上恢复、逐文件一致）。顺序=先验全过才写盘：
 * ①文件名严格 13 位毫秒形态（无分隔符=无路径穿越面）；②书位不存在（409——
 * 恢复是覆盖写，已存在的书走回收站显式删除后才能恢复，R58 家族口径）；③包
 * 内 manifest 的 bookBackup.bookId 归属校验；④逐文件 sha256+size 校验（篡
 * 改包拒恢复，风险一）；⑤数据条目集==清单集（夹带未登记条目的包拒绝）。
 * 全过之后才交 runBackupImport（pre-restore 快照+原子写回）。
 */
export async function restoreBookBackup(
  root: string,
  bookId: string,
  directory: string,
  name: string,
): Promise<BookBackupRestored | BookBackupFailure> {
  if (!isValidBookId(bookId)) {
    return { status: 400, error: "invalid book id", code: "INVALID_BOOK_ID" };
  }
  const millis = parseStampArchiveName(typeof name === "string" ? name : "");
  if (millis === null) {
    return { status: 400, error: "invalid archive name (expect <13-digit>.tar)", code: "BOOK_BACKUP_BAD_NAME" };
  }
  if (typeof directory !== "string" || directory.trim().length === 0) {
    return { status: 400, error: "backup directory required", code: "BOOK_BACKUP_DIR_REQUIRED" };
  }
  if (await bookDirExists(root, bookId)) {
    return { status: 409, error: "book already exists: " + bookId, code: "BOOK_EXISTS" };
  }
  const archivePath = join(bookBackupDir(directory, bookId), name);
  const bytes = await readFile(archivePath).catch((): null => null);
  if (bytes === null) {
    return { status: 400, error: "archive not found: " + name, code: "BOOK_BACKUP_ARCHIVE_MISSING" };
  }

  const { untar } = await import("../lib/tar-read.js");
  let entries: ReadonlyArray<{ name: string; bytes: Uint8Array }>;
  let rejected: ReadonlyArray<string>;
  try {
    const result = untar(bytes);
    entries = result.entries;
    rejected = result.rejected;
  } catch (error) {
    return { status: 400, error: "unreadable archive: " + String(error), code: "BOOK_BACKUP_UNREADABLE" };
  }
  if (rejected.length > 0) {
    return { status: 400, error: "unsafe entries rejected: " + rejected.join(", "), code: "BOOK_BACKUP_UNSAFE_ENTRY" };
  }
  const manifestEntry = entries.find((entry) => entry.name === "inkos-backup/backup-manifest.json");
  if (!manifestEntry) {
    return { status: 400, error: "backup-manifest.json missing", code: "BOOK_BACKUP_MANIFEST_MISSING" };
  }
  let bookBackup: { bookId?: unknown; entries?: unknown };
  try {
    const parsedJson = JSON.parse(new TextDecoder().decode(manifestEntry.bytes)) as { bookBackup?: unknown };
    if (typeof parsedJson.bookBackup !== "object" || parsedJson.bookBackup === null) {
      return { status: 400, error: "manifest lacks bookBackup list", code: "BOOK_BACKUP_MANIFEST_MISSING" };
    }
    bookBackup = parsedJson.bookBackup as { bookId?: unknown; entries?: unknown };
  } catch {
    return { status: 400, error: "backup-manifest.json unreadable", code: "BOOK_BACKUP_MANIFEST_MISSING" };
  }
  if (bookBackup.bookId !== bookId) {
    return { status: 400, error: "manifest bookId mismatch", code: "BOOK_BACKUP_BAD_NAME" };
  }
  const listed = bookBackup.entries;
  if (!Array.isArray(listed) || listed.length === 0) {
    return { status: 400, error: "manifest bookBackup entries missing", code: "BOOK_BACKUP_MANIFEST_MISSING" };
  }
  const prefix = "works/" + bookId + "/";
  const seen = new Set<string>();
  for (const item of listed) {
    const entry = item as { path?: unknown; sha256?: unknown; size?: unknown };
    if (typeof entry.path !== "string" || typeof entry.sha256 !== "string" || typeof entry.size !== "number") {
      return { status: 400, error: "manifest entry malformed", code: "BOOK_BACKUP_CHECKSUM" };
    }
    if (!entry.path.startsWith(prefix) || !isSafeRelativePath(entry.path)) {
      return { status: 400, error: "unsafe entry path: " + entry.path, code: "BOOK_BACKUP_UNSAFE_ENTRY" };
    }
    const data = entries.find((candidate) => candidate.name === "inkos-backup/" + entry.path);
    if (!data) {
      return { status: 400, error: "listed entry missing from archive: " + entry.path, code: "BOOK_BACKUP_CHECKSUM" };
    }
    if (data.bytes.byteLength !== entry.size || sha256Hex(data.bytes) !== entry.sha256) {
      return { status: 400, error: "checksum mismatch: " + entry.path, code: "BOOK_BACKUP_CHECKSUM" };
    }
    seen.add("inkos-backup/" + entry.path);
  }
  for (const entry of entries) {
    if (entry.name === manifestEntry.name) continue;
    if (!seen.has(entry.name)) {
      return { status: 400, error: "unlisted archive entry: " + entry.name, code: "BOOK_BACKUP_CHECKSUM" };
    }
  }

  const outcome = await runBackupImport(root, bytes, true);
  if (outcome.status !== 200 || !("ok" in outcome.body)) {
    const error = "error" in outcome ? outcome.error : "restore into project failed";
    return { status: 400, error, code: "BOOK_BACKUP_RESTORE_FAILED" };
  }
  return { ok: true, restored: outcome.body.restored, snapshot: outcome.body.snapshot };
}
