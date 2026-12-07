import { access, readdir, readFile, rename, unlink } from "node:fs/promises";
import { basename, dirname, join, relative } from "node:path";
import { findChapterFileByNumber } from "../utils/chapter-files.js";
import type { ChapterMeta } from "../models/chapter.js";
import {
  archiveChapterVersion,
  type ChapterVersionSource,
} from "../state/chapter-workspace.js";
import { classifyTruthAuthority, normalizeTruthFileName, type TruthAuthority } from "./truth-authority.js";
import { writeTextAtomic } from "../utils/atomic-write.js";
import { appendWritingLog } from "../utils/writing-log-store.js";

export type EditRequest =
  | {
      readonly kind: "entity-rename";
      readonly bookId: string;
      readonly entityType: "protagonist" | "character" | "location" | "organization";
      readonly oldValue: string;
      readonly newValue: string;
    }
  | {
      readonly kind: "chapter-rewrite";
      readonly bookId: string;
      readonly chapterNumber: number;
      readonly instruction: string;
    }
  | {
      readonly kind: "chapter-replace";
      readonly bookId: string;
      readonly chapterNumber: number;
      readonly fullText: string;
      readonly versionSource?: ChapterVersionSource;
    }
  | {
      readonly kind: "chapter-local-edit";
      readonly bookId: string;
      readonly chapterNumber: number;
      readonly instruction: string;
      readonly targetText?: string;
      readonly replacementText?: string;
    }
  | {
      readonly kind: "truth-file-edit";
      readonly bookId: string;
      readonly fileName: string;
      readonly instruction: string;
    }
  | {
      readonly kind: "focus-edit";
      readonly bookId: string;
      readonly instruction: string;
    };

export interface PlannedEditTransaction {
  readonly transactionType: EditRequest["kind"];
  readonly bookId: string;
  readonly chapterNumber?: number;
  readonly truthAuthority?: TruthAuthority;
  readonly normalizedFileName?: string;
  readonly affectedScope: "chapter" | "downstream" | "future" | "book";
  readonly requiresTruthRebuild: boolean;
}

export interface EditExecutionDeps {
  readonly bookDir: (bookId: string) => string;
  readonly loadChapterIndex: (bookId: string) => Promise<ReadonlyArray<ChapterMeta>>;
  readonly saveChapterIndex: (bookId: string, index: ReadonlyArray<ChapterMeta>) => Promise<void>;
}

export interface ExecutedEditTransaction {
  readonly transactionType: EditRequest["kind"];
  readonly bookId: string;
  readonly chapterNumber?: number;
  readonly touchedFiles: ReadonlyArray<string>;
  readonly summary: string;
}

function isMissingDirectoryError(error: unknown): boolean {
  return typeof error === "object"
    && error !== null
    && "code" in error
    && (error as { code?: unknown }).code === "ENOENT";
}

export function planEditTransaction(request: EditRequest): PlannedEditTransaction {
  switch (request.kind) {
    case "entity-rename":
      return {
        transactionType: request.kind,
        bookId: request.bookId,
        affectedScope: "book",
        requiresTruthRebuild: true,
      };
    case "chapter-rewrite":
      return {
        transactionType: request.kind,
        bookId: request.bookId,
        chapterNumber: request.chapterNumber,
        affectedScope: "downstream",
        requiresTruthRebuild: true,
      };
    case "chapter-replace":
      return {
        transactionType: request.kind,
        bookId: request.bookId,
        chapterNumber: request.chapterNumber,
        affectedScope: "chapter",
        requiresTruthRebuild: true,
      };
    case "chapter-local-edit":
      return {
        transactionType: request.kind,
        bookId: request.bookId,
        chapterNumber: request.chapterNumber,
        affectedScope: "chapter",
        requiresTruthRebuild: true,
      };
    case "truth-file-edit": {
      const normalizedFileName = normalizeTruthFileName(request.fileName);
      const truthAuthority = classifyTruthAuthority(normalizedFileName);
      return {
        transactionType: request.kind,
        bookId: request.bookId,
        normalizedFileName,
        truthAuthority,
        affectedScope: truthAuthority === "runtime-truth" ? "book" : truthAuthority === "memory" ? "book" : "book",
        requiresTruthRebuild: truthAuthority === "runtime-truth" || truthAuthority === "memory",
      };
    }
    case "focus-edit":
      return {
        transactionType: request.kind,
        bookId: request.bookId,
        truthAuthority: "direction",
        normalizedFileName: "current_focus.md",
        affectedScope: "future",
        requiresTruthRebuild: false,
      };
  }
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

async function collectEditableFiles(dir: string): Promise<ReadonlyArray<string>> {
  const entries = await readdir(dir, { withFileTypes: true }).catch((error) => {
    if (isMissingDirectoryError(error)) {
      return [];
    }
    throw error;
  });
  const files = await Promise.all(entries.map(async (entry) => {
    const fullPath = join(dir, entry.name);
    if (entry.isDirectory()) {
      // Snapshots are frozen history; dot-directories (e.g. chapters/.trash)
      // hold discarded content — neither may be rewritten by edits.
      if (entry.name === "snapshots" || entry.name.startsWith(".")) return [];
      return collectEditableFiles(fullPath);
    }
    if (!/\.(md|json|ya?ml|txt)$/i.test(entry.name)) {
      return [];
    }
    return [fullPath];
  }));
  return files.flat();
}

interface PlannedFileRename {
  readonly fromAbs: string;
  readonly toAbs: string;
  readonly from: string;
  readonly to: string;
}

// newValue is LLM-supplied (system boundary). A name embedded into a filename must stay a single
// path component — reject path separators so a rename target can never escape its directory.
function assertEntityRenameTargetIsSafe(newValue: string): void {
  if (/[/\\]/.test(newValue)) {
    throw new Error(`Invalid rename target "${newValue}": entity names cannot contain path separators.`);
  }
}

// Entity files are addressed by path elsewhere (e.g. roles/主要角色/<name>.md). When the content pass
// rewrites those path references from oldValue to newValue, the files themselves must be renamed too,
// or the references dangle. Plan the disk renames up front (before any write) so a name collision
// aborts the whole transaction cleanly instead of leaving content half-rewritten.
async function planEntityFileRenames(
  root: string,
  files: ReadonlyArray<string>,
  oldValue: string,
  newValue: string,
): Promise<ReadonlyArray<PlannedFileRename>> {
  const planned: PlannedFileRename[] = [];
  for (const filePath of files) {
    const base = basename(filePath);
    if (!base.includes(oldValue)) {
      continue;
    }
    const nextBase = base.split(oldValue).join(newValue);
    if (nextBase === base) {
      continue;
    }
    const toAbs = join(dirname(filePath), nextBase);
    const targetExists = await access(toAbs).then(
      () => true,
      (error: unknown) => {
        if (isMissingDirectoryError(error)) return false;
        throw error;
      },
    );
    if (targetExists) {
      throw new Error(
        `Cannot rename "${relative(root, filePath)}" to "${nextBase}": a file with that name already exists.`,
      );
    }
    planned.push({ fromAbs: filePath, toAbs, from: relative(root, filePath), to: relative(root, toAbs) });
  }
  return planned;
}

async function executeEntityRename(
  deps: EditExecutionDeps,
  request: Extract<EditRequest, { kind: "entity-rename" }>,
): Promise<ExecutedEditTransaction> {
  const root = deps.bookDir(request.bookId);
  assertEntityRenameTargetIsSafe(request.newValue);
  const files = await collectEditableFiles(root);
  const plannedRenames = await planEntityFileRenames(root, files, request.oldValue, request.newValue);
  const matcher = new RegExp(escapeRegExp(request.oldValue), "g");
  const touched = new Set<string>();

  for (const filePath of files) {
    const content = await readFile(filePath, "utf-8");
    const nextContent = content.replace(matcher, request.newValue);
    if (nextContent === content) {
      continue;
    }
    await writeTextAtomic(filePath, nextContent);
    touched.add(relative(root, filePath));
  }

  for (const planned of plannedRenames) {
    await rename(planned.fromAbs, planned.toAbs);
    touched.delete(planned.from);
    touched.add(planned.to);
  }

  if (touched.size === 0) {
    throw new Error(`No occurrences of "${request.oldValue}" were found in "${request.bookId}".`);
  }

  const touchedFiles = [...touched];
  const renameNote = plannedRenames.length > 0
    ? ` (${plannedRenames.length} file${plannedRenames.length === 1 ? "" : "s"} renamed on disk)`
    : "";
  return {
    transactionType: request.kind,
    bookId: request.bookId,
    touchedFiles,
    summary: `Renamed ${request.oldValue} to ${request.newValue} across ${touchedFiles.length} files${renameNote}.`,
  };
}

async function findChapterPath(root: string, chapterNumber: number): Promise<{ readonly chaptersDir: string; readonly chapterPath: string; readonly chapterFile: string }> {
  const chaptersDir = join(root, "chapters");
  const entries = await readdir(chaptersDir).catch((error) => {
    if (isMissingDirectoryError(error)) {
      return [];
    }
    throw error;
  });
  // 683 号：与 682 单一事实源统一（数值等值定位，前缀碰撞根除）；845 号：同号双形态改按
  // 共享择优（正典优先）而非 readdir 首个匹配——与索引重建 / 详情读侧改同一文件。
  const chapterFile = findChapterFileByNumber(entries, chapterNumber);

  if (!chapterFile) {
    throw new Error(`Chapter ${chapterNumber} not found.`);
  }
  return { chaptersDir, chapterPath: join(chaptersDir, chapterFile), chapterFile };
}

async function clearChapterRuntimeFiles(root: string, chapterNumber: number): Promise<ReadonlyArray<string>> {
  const paddedChapter = String(chapterNumber).padStart(4, "0");
  const runtimeDir = join(root, "story", "runtime");
  const runtimeFiles = (await readdir(runtimeDir).catch((error) => {
    if (isMissingDirectoryError(error)) {
      return [];
    }
    throw error;
  }))
    .filter((file) => (
      file.startsWith(`chapter-${paddedChapter}.`)
      // 作者持久数据不随章替换清除（R103/1800 审查轮：批注是作者数据而非
      // 写作管线交接物——正文修改恰是失锚高发场景，「失锚不清除」语义要求
      // 批注在保存后幸存；user-brief 同类先例）。候选边车同族幸存（R103 批二
      // /1802：候选是作者可见的评审状态，正文变化由采纳路由 basedOnHash 409
      // 守卫兜底，静默删除与「保存删光批注」同类）。
      && file !== `chapter-${paddedChapter}.user-brief.md`
      && file !== `chapter-${paddedChapter}.annotations.json`
      && file !== `chapter-${paddedChapter}.annotation-candidates.json`
      // R103 批三/1803：回收站边车同族幸存（删除的批注可恢复——静默删除
      // 与 1800「保存删光批注」同类）。
      && file !== `chapter-${paddedChapter}.annotation-trash.json`
    ));
  await Promise.all(runtimeFiles.map(async (file) => {
    try {
      await unlink(join(runtimeDir, file));
    } catch (error) {
      if (!isMissingDirectoryError(error)) throw error;
    }
  }));
  return runtimeFiles.map((file) => relative(root, join(runtimeDir, file)));
}

function recordManualEditObservation(
  index: ReadonlyArray<ChapterMeta>,
  chapterNumber: number,
  issue: string,
  wordCount?: number,
): ReadonlyArray<ChapterMeta> {
  const now = new Date().toISOString();
  return index.map((chapter) => chapter.number === chapterNumber
    ? {
        ...chapter,
        updatedAt: now,
        ...(typeof wordCount === "number" ? { wordCount } : {}),
        provenance: "edited" as const,
        observations: [
          ...(chapter.observations ?? []).filter((existing) => existing.code !== "manual-edit-review"),
          {
            code: "manual-edit-review",
            summary: issue,
            evidence: [],
          },
        ],
      }
    : chapter);
}

function roughChapterLength(content: string): number {
  return content
    .replace(/^---[\s\S]*?---\s*/m, "")
    .replace(/^#{1,6}\s+.*$/gm, "")
    .replace(/\s+/g, "")
    .length;
}

async function executeChapterReplace(
  deps: EditExecutionDeps,
  request: Extract<EditRequest, { kind: "chapter-replace" }>,
): Promise<ExecutedEditTransaction> {
  const root = deps.bookDir(request.bookId);
  const fullText = request.fullText.trim();
  if (!fullText) {
    throw new Error("Chapter replacement requires fullText.");
  }
  const { chapterPath } = await findChapterPath(root, request.chapterNumber);
  const previousContent = await readFile(chapterPath, "utf-8");
  const replacementContent = fullText.endsWith("\n") ? fullText : `${fullText}\n`;
  if (replacementContent === previousContent) {
    throw new Error(`Chapter ${request.chapterNumber} already has the supplied content.`);
  }
  await archiveChapterVersion(
    root,
    request.chapterNumber,
    previousContent,
    request.versionSource ?? "agent",
  );
  await writeTextAtomic(chapterPath, replacementContent);
  const removedRuntimeFiles = await clearChapterRuntimeFiles(root, request.chapterNumber);

  // R51/1653 号：日产出账本——编辑保存记 wordCount 净变化（Δ≠0；结构
  // 操作/纯保存零变化不记，施工图 §2.2；best-effort 不 fail 保存事务）。
  const previousIndex = await deps.loadChapterIndex(request.bookId);
  const before = previousIndex.find((chapter) => chapter.number === request.chapterNumber)?.wordCount ?? 0;
  const after = roughChapterLength(fullText);
  const updatedIndex = recordManualEditObservation(
    previousIndex,
    request.chapterNumber,
    "Chapter content was replaced by an explicit edit action.",
    after,
  );
  await deps.saveChapterIndex(request.bookId, updatedIndex);
  if (before !== after) {
    await appendWritingLog(root, [{
      ts: new Date().toISOString(),
      chapterNum: request.chapterNumber,
      before,
      after,
    }]).catch(() => undefined);
  }

  return {
    transactionType: request.kind,
    bookId: request.bookId,
    chapterNumber: request.chapterNumber,
    touchedFiles: [
      relative(root, chapterPath),
      ...removedRuntimeFiles,
      "chapters/index.json",
    ],
    summary: `Replaced chapter ${request.chapterNumber}.`,
  };
}

async function executeChapterLocalEdit(
  deps: EditExecutionDeps,
  request: Extract<EditRequest, { kind: "chapter-local-edit" }>,
): Promise<ExecutedEditTransaction> {
  const root = deps.bookDir(request.bookId);
  const { chapterPath } = await findChapterPath(root, request.chapterNumber);
  if (!request.targetText || request.replacementText === undefined) {
    throw new Error("Chapter-local edits require targetText and replacementText.");
  }

  const content = await readFile(chapterPath, "utf-8");
  const nextContent = replaceChapterTargetText(content, request.targetText, request.replacementText);
  if (nextContent === content) throw new Error("The replacement would not change the chapter.");
  await archiveChapterVersion(root, request.chapterNumber, content, "agent");
  await writeTextAtomic(chapterPath, nextContent);

  const removedRuntimeFiles = await clearChapterRuntimeFiles(root, request.chapterNumber);
  // R51/1653 号：日产出账本（同 chapter-replace 写点语义）。
  const previousIndex = await deps.loadChapterIndex(request.bookId);
  const before = previousIndex.find((chapter) => chapter.number === request.chapterNumber)?.wordCount ?? 0;
  const after = roughChapterLength(nextContent);
  const updatedIndex = recordManualEditObservation(
    previousIndex,
    request.chapterNumber,
    "Chapter content was changed by an explicit local edit action.",
    after,
  );
  await deps.saveChapterIndex(request.bookId, updatedIndex);
  if (before !== after) {
    await appendWritingLog(root, [{
      ts: new Date().toISOString(),
      chapterNum: request.chapterNumber,
      before,
      after,
    }]).catch(() => undefined);
  }

  return {
    transactionType: request.kind,
    bookId: request.bookId,
    chapterNumber: request.chapterNumber,
    touchedFiles: [
      relative(root, chapterPath),
      ...removedRuntimeFiles,
      "chapters/index.json",
    ],
    summary: `Patched chapter ${request.chapterNumber}.`,
  };
}

function replaceChapterTargetText(content: string, targetText: string, replacementText: string): string {
  const first = content.indexOf(targetText);
  if (first < 0) {
    throw new Error("Target text was not found in the chapter.");
  }
  if (content.indexOf(targetText, first + targetText.length) >= 0) {
    throw new Error("Target text appears more than once; provide a unique exact excerpt.");
  }
  return `${content.slice(0, first)}${replacementText}${content.slice(first + targetText.length)}`;
}

export async function executeEditTransaction(
  deps: EditExecutionDeps,
  request: EditRequest,
): Promise<ExecutedEditTransaction> {
  switch (request.kind) {
    case "entity-rename":
      return executeEntityRename(deps, request);
    case "chapter-replace":
      return executeChapterReplace(deps, request);
    case "chapter-local-edit":
      return executeChapterLocalEdit(deps, request);
    case "truth-file-edit": {
      const root = deps.bookDir(request.bookId);
      const normalizedFileName = normalizeTruthFileName(request.fileName);
      const filePath = join(root, "story", normalizedFileName);
      await writeTextAtomic(filePath, request.instruction);
      return {
        transactionType: request.kind,
        bookId: request.bookId,
        touchedFiles: [relative(root, filePath)],
        summary: `Updated ${normalizedFileName}.`,
      };
    }
    default:
      throw new Error(`Edit transaction "${request.kind}" is not executable yet.`);
  }
}
