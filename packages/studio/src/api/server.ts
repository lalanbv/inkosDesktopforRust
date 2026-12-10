import { createHash } from "node:crypto";
import { Hono, type Context } from "hono";
import { cors } from "hono/cors";
import { streamSSE } from "hono/streaming";
import { serve } from "@hono/node-server";
import { gzipSync } from "node:zlib";
import { randomUUID } from "node:crypto";
import { recoverSessionAfterAgentFailure, workSessionResponseMetadata } from "./work-session.js";
import { ChatRequestStore } from "./chat-request-store.js";
import { insertWithOldestEviction } from "./bounded-map.js";
import type { ChatAttachmentPayload, StudioCompletionStatus, StudioChatRequestSnapshot } from "../shared/session-request.js";
import {
  StateManager,
  inspectPackageSources,
  isWorkPackagePath,
  recoverAtomicFileSets,
  commitAtomicFileSet,
  PipelineRunner,
  createLLMClient,
  createLogger,
  computeAnalytics,
  loadProjectConfig,
  listBookSessions,
  loadBookSession,
  appendManualSessionMessages,
  readTranscriptEvents,
  activeChainEvents,
  turnRollbackPlan,
  mutationKindOf,
  type RollbackTurnMessage,
  turnRollbackRestorePlan,
  chapterVersionChainKey,
  deriveBookSessionFromTranscript,
  confirmedRequestInstruction,
  createAndPersistBookSession,
  renameBookSession,
  deleteBookSession,
  transitionSessionToWork,
  SessionAlreadyBoundError,
  abortAgentSession,
  runAgentSession,
  resolveServicePreset,
  resolveServiceProviderFamily,
  resolveServiceModelsBaseUrl,
  guessServiceFromBaseUrl,
  resolveServiceModel,
  ServiceApiKeyNotFoundError,
  LLMConfigurationError,
  loadSecrets,
  saveSecrets,
  listModelsForService,
  isApiKeyOptionalForEndpoint,
  getAllEndpoints,
  probeModelsFromUpstream,
  fetchWithProxy,
  chatCompletion,
  runWorkerAgent,
  appendActivatedSkillGuidance,
  hydrateActivatedSkillGuidance,
  buildExportArtifact,
  ChapterExportSourceError,
  DetectionConfigSchema,
  ResearchSearchConfigSchema,
  GLOBAL_ENV_PATH,
  COVER_PROVIDER_PRESETS,
  createPlayDB,
  PlayStore,
  playSceneImageKey,
  playImageContext,
  createPlayImageTool,
  readPlayImageManifest,
  readPlayImageSettings,
  writePlayImageSettings,
  type PlayImageSettings,
  Scheduler,
  coverSecretKey,
  normalizeCoverBaseUrl,
  resolveCoverProviderPreset,
  SessionKindSchema,
  normalizeActionSource as normalizeCoreActionSource,
  samePlayChoice,
  normalizeActionPayload as normalizeCoreActionPayload,
  normalizePlayMode as normalizeCorePlayMode,
  normalizeRequestedIntent as normalizeCoreRequestedIntent,
  normalizeSkillIdList as normalizeCoreSkillIdList,
  normalizePageContext as normalizeCorePageContext,
  type PageContext,
  isLLMApiFormat,
  ingestMaterial,
  createSkillRegistry,
  loadAvailableAgentSkills,
  mergeActivatedSkillGuidance,
  resolveProfileSkillActivations,
  confirmedCapabilityBinding,
  capabilityActionId,
  createBuiltInWorkProfileRegistry,
  executeExplicitCapabilityTool,
  createExportBookTool,
  resolveSessionHarnessBinding,
  parseAgentSkillDocument,
  hasSkillManifestDirectOrBelow,
  toPosixPath,
  type ActionPayload,
  type ActionSource,
  type AgentSkill,
  type WorkManifest,
  createGenerateCoverTool,
  createInteractiveFilmCreationTool,
  createPlayStartTool,
  createScriptCreationTool,
  createShortFictionRunTool,
  createStoryboardCreationTool,
  createTranslationCreateTool,
  createTranslationRunTool,
  createTranslationExportTool,
  createReplaceWorkArtifactTool,
  createAdoptWorkRevisionTool,
  WorkProfileSchema,
  createFanficBookTool,
  createContinuationImportTool,
  createSpinoffBookTool,
  createImitationBookTool,
  createBookFoundationTool,
  createWriteChaptersTool,
  createFoundationRevisionTool,
  createReviewChapterTool,
  createReviseChapterTool,
  createGenerateStyleGuideTool,
  createResyncChapterStateTool,
  createImportChaptersTool,
  createImportCanonTool,
  createRefreshFanficCanonTool,
  DEFAULT_REVISE_MODE,
  createDraftStructureTool,
  createConnectChoiceTool,
  createRemoveNodeTool,
  deleteLatestChapter,
  executeEditTransaction,
  editorBaselineHash,
  listChapterVersions,
  versionPrunePlan,
  VersionPruneParamsError,
  pruneTrashBatchName,
  reserveTrashDir,
  type VersionPruneInput,
  readChapterPlanDocument,
  readChapterUserBrief,
  readChapterVersion,
  saveChapterUserBrief,
  loadTranslationChapter,
  loadTranslationManifest,
  translationProjectDir,
  listWorkManifests,
  loadWorkManifest,
  CreativeEpisodeStore,
  filmLLMDepsFromClient,
  applyGraphDelta,
  loadStoryGraph,
  storyGraphPath,
  workDirectory,
  safeChildPath,
  reviewStoryGraph,
  exportInk,
  buildPlayableHtml,
  analyzePathDistribution,
  generateNodeImage,
  defaultNodeImageDeps,
  type NodeImageDeps,
  type ResolvedModel,
  type PipelineConfig,
  type PlayMode,
  type ProjectConfig,
  type LogSink,
  type LogEntry,
  type LLMApiFormat,
  type RequestedIntent,
  type SessionKind,
  type AgentSessionAttachment,
  type AgentSessionConfig,
  type ActionResult,
  type ConfirmedCapabilityBinding,
  type TokenMeterSnapshot,
  findChapterFileByNumber,
  annotateView,
  annotationTrashFileName,
  annotationTrashRelativePath,
  annotationsFileName,
  annotationsRelativePath,
  nextAnnotationId,
  nextReplyId,
  parseAnnotationsFile,
  parseAnnotationTrashFile,
  validateAnnotationInput,
  validateAnnotationReplyInput,
  MAX_ANNOTATIONS_PER_CHAPTER,
  // R103 批二/1802 号：统一修改候选（报告解析/候选留存/采纳应用）。
  MAX_ANNOTATIONS_PER_REVISE,
  applyCandidateBlock,
  candidatesFileName,
  candidatesRelativePath,
  parseCandidatesFile,
  parseModificationReport,
  type AnnotationCandidatesFile,
  type AnnotationCandidateStatus,
  type AnnotationFile,
  type AnnotationItem,
  type AnnotationTrashFile,
  addTrustedSource,
  readTrustedSources,
  removeTrustedSource,
  clampTemperatureForModel,
} from "@actalk/inkos-core";
import { isConfirmedProductionAction } from "../shared/confirmed-production.js";
import { summarizeToolResult } from "../shared/tool-result.js";
// 691 号：三库资产路由族重施（R4/363-366 号；store 模块 688 号随树保全，路由随 server 切 2.0 丢失）。
import { deleteAsset, isLibraryKind, listAssets, saveAssets, upsertAsset } from "./asset-library-store.js";
// 701 号：fork 分析投影面回收第一批（零 SQLite 族）——承诺/张力/遥测/路由/写作统计。
import {
  ANTI_AI_RULE_SEEDS,
  analyzeTensionCurve,
  applyRosterConfirmation,
  buildPromiseTimeline,
  buildQualityTrend,
  buildHighlightSnippet,
  detectPacingDebts,
  detectWeakHookRuns,
  extractCharacterCandidates,
  findWeightedFieldMatch,
  globalRunLog,
  MemoryDBReadonly,
  parseChapterSummariesMarkdown,
  parseEntityRoster,
  projectRunLog,
  queryTokens,
  renderEntityRoster,
  resolvePromiseUrgency,
  resolveRosterCandidates,
  listAvailableGenres,
  readGenreProfile,
  validateAntiAiRule,
  // R48a/1641 号：章节结构操作三事务（Rust interaction/chapter_structure.rs 镜像）。
  splitChapter,
  mergeChapters,
  reorderChapters,
  undoLastStructureOperation,
  structureUndoStatus,
  ChapterStructureError,
  // R49/1644 号：卷/幕元数据面（Rust state/volumes.rs 镜像）。
  sortVolumes as sortVolumesCore,
  volumeIdsUnique,
  migrateChaptersOnVolumeDelete,
  // 707 号：timeline 域 + series 域回收（第五批）——模型/工具在树，index 导出补齐。
  TimelineSchema,
  isValidSeriesId,
  parseSeriesCanonFile,
  sanitizeErrorText,
  writeTextAtomic,
  buildExportDraftManifest,
  buildAiProvenanceReport,
  runChineseTextChecks,
  // R118/1812 号：书名候选纯函数（engine-rs utils/title_candidates.rs 镜像）。
  buildTitleCandidatesPrompt,
  DEFAULT_TITLE_CANDIDATE_COUNT,
  isSafeGenreId,
  MAX_TITLE_CANDIDATE_COUNT,
  parseTitleCandidates,
} from "@actalk/inkos-core";
import { parsePendingHooks } from "../lib/truth-display.js";
// 692 号：R36 会话树化重施（fork 会话分支面；store 模块独立于 2.0 book-session-store）。
import { BranchTargetNotFoundError, branchBookSession, deriveSessionBranchPoints, sessionTreeProjection, syncWorkSourceArtifacts, loadWritingLog, promptOverridePath, writePromptOverride, removePromptOverride, appendPromptVersion, listPromptVersions, readPromptVersion, trashBook,
  TrashError, listBookTrash, listChapterTrash, purgeBookTrash, purgeChapterTrash, restoreBookFromTrash, restoreChapterTrash,
  MAX_TRASH_RETENTION_DAYS, sweepExpiredTrash, trashRetentionDaysFromRaw, compareByCodePoint,
} from "@actalk/inkos-core";
import { normalizeTrashRetentionDays } from "@actalk/inkos-core";
import { analyzeSensitiveWords } from "@actalk/inkos-core";
// R104 批一/1805 号：定稿重开影响清单（engine-rs impact_analysis.rs 镜像）。
import {
  acknowledgeImpactNotices,
  approvedSupersededRelativePath,
  computeChapterImpactPreview,
  contentFingerprint,
  impactNoticesRelativePath,
  parseApprovedSupersededFile,
  parseImpactNoticesFile,
  upsertImpactNotice,
} from "@actalk/inkos-core";
// R121 批一/1830 号：审校发现的处置账本（engine-rs review_ledger.rs 镜像）。
import {
  applyReviewDisposition,
  chapterReviewContentHash,
  filterFindingsByLedger,
  normalizeFindingText,
  parseReviewLedgerFile,
  projectLedgerEntries,
  resolveEvidenceAnchor,
  REVIEW_DISPOSITION_STATUSES,
  reviewLedgerRelativePath,
  revokeReviewDisposition,
  type EvidenceAnchor,
  type LedgerFinding,
  type ReviewLedgerFile,
} from "@actalk/inkos-core";
import { BUILTIN_PROMPT_PACKS, BUILTIN_PROMPTS } from "@actalk/inkos-core/prompts/builtin-prompts-data";
import { access, appendFile, cp, mkdir, readFile, readdir, rename, rm, stat, lstat, writeFile } from "node:fs/promises";
import { buildTarArchive, listArchiveFiles } from "../lib/tar-write.js";
import {
  BACKUP_EXPORT_WARN_BYTES,
  isExcludedInkosChild,
  listBackupSnapshots,
  runBackupImport,
  runBackupRollback,
  sizeWarnLine,
  snapshotStagingDatabases,
  writeDailyDbSnapshots,
} from "./backup-snapshot.js";
import {
  BOOK_BACKUP_INTERVAL_MAX,
  BOOK_BACKUP_KEEP_MAX,
  BOOK_BACKUP_KEEP_MIN,
  createBookBackup,
  listBookBackups,
  normalizeBackupIntervalHours,
  restoreBookBackup,
  runAutoBookBackups,
} from "./book-backup.js";
import {
  applyAuthorFactDeclaration,
  AUTHOR_FACT_ACTIONS,
  loadRuntimeStateSnapshot,
  saveRuntimeStateSnapshot,
} from "@actalk/inkos-core";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { isSafeBookId } from "./safety.js";
import { analyzeStyleFingerprint } from "./style-fingerprint.js";
import { ApiError } from "./errors.js";
import { buildStudioBookConfig, normalizeStudioPlatform } from "./book-create.js";
import {
  deleteStudioTaskSnapshot,
  loadStudioTaskSnapshot,
  saveStudioTaskSnapshot,
  type StudioTaskSnapshot,
} from "./task-store.js";
import { classifyAbortReason, feedTaskSignal, TaskSignalTracker, type TaskDiagnostics, type TaskSignalInput } from "./task-diagnostics.js";

// -- Studio server language (read per request from the project config's `language`) --

type StudioLanguage = "zh" | "en";

function normalizeStudioLanguage(value: unknown): StudioLanguage {
  return value === "en" ? "en" : "zh";
}

function pick(lang: StudioLanguage, zh: string, en: string): string {
  return lang === "en" ? en : zh;
}

async function resolveStudioProfileSkills(
  root: string,
  profileId: string,
  options: {
    readonly includeRecommended?: boolean;
    readonly extraSkillIds?: ReadonlyArray<string>;
  } = {},
) {
  const available = await loadAvailableAgentSkills({ projectRoot: root });
  const profiles = createBuiltInWorkProfileRegistry(root);
  const profileSkills = resolveProfileSkillActivations(
    available.skills,
    profiles.require(profileId),
    { includeRecommended: options.includeRecommended },
  );
  const extras = (options.extraSkillIds ?? []).flatMap((id) => {
    const skill = available.skills.find((candidate) => candidate.id === id);
    return skill ? [{ skill, resources: [] }] : [];
  });
  return mergeActivatedSkillGuidance(profileSkills, extras);
}

// -- Pipeline stage definitions per agent type --

interface BilingualLabel {
  readonly zh: string;
  readonly en: string;
}

function attachmentDisposition(fileName: string): string {
  const safeAscii = fileName.replace(/[^A-Za-z0-9._-]+/g, "_") || "download";
  return `attachment; filename="${safeAscii}"; filename*=UTF-8''${encodeURIComponent(fileName)}`;
}

const TOOL_LABELS: Record<string, BilingualLabel> = {
  read: { zh: "读取文件", en: "Read file" },
  edit: { zh: "编辑文件", en: "Edit file" },
  grep: { zh: "搜索", en: "Search" },
  ls: { zh: "列目录", en: "List directory" },
  propose_action: { zh: "确认动作", en: "Confirm action" },
  short_fiction_run: { zh: "短篇生产", en: "Short fiction" },
  script_create: { zh: "剧本创作", en: "Script creation" },
  storyboard_create: { zh: "分镜创作", en: "Storyboard creation" },
  interactive_film_create: { zh: "互动影游", en: "Interactive film" },
  translation_create: { zh: "翻译项目", en: "Translation" },
  fanfic_create: { zh: "同人创作", en: "Fanfiction" },
  continuation_import: { zh: "导入续写", en: "Continuation import" },
  spinoff_create: { zh: "番外创作", en: "Side story" },
  imitation_create: { zh: "仿写创作", en: "Style imitation" },
  generate_cover: { zh: "生成封面", en: "Cover generation" },
  play_edit: { zh: "编辑互动世界", en: "Edit interactive world" },
  play_start: { zh: "启动互动世界", en: "Start interactive world" },
  play_revise: { zh: "重做互动回合", en: "Redo interactive turn" },
  generate: { zh: "生成当前作品", en: "Generate current work" },
  play_step: { zh: "推进互动世界", en: "Advance interactive world" },
  create_book: { zh: "创建长篇", en: "Create long-form Work" },
  revise_foundation: { zh: "重建设定", en: "Revise foundation" },
  write_chapters: { zh: "写作章节", en: "Write chapters" },
  review_chapter: { zh: "审查章节", en: "Review chapter" },
  revise_chapter: { zh: "修订章节", en: "Revise chapter" },
  export_book: { zh: "导出作品", en: "Export Work" },
  export_work: { zh: "导出文稿", en: "Export manuscript" },
  export_work_package: { zh: "导出交付包", en: "Export delivery package" },
  create_narrative_forecast: { zh: "剧情多线推演", en: "Narrative forecast" },
  get_narrative_forecast: { zh: "核验剧情推演", en: "Recheck forecast" },
  select_narrative_branch: { zh: "采用候选分支", en: "Select candidate branch" },
};

function resolveToolLabel(tool: string, _agent?: string, lang: StudioLanguage = "zh"): string {
  const label = TOOL_LABELS[tool];
  return label ? pick(lang, label.zh, label.en) : tool;
}

function formatTaskElapsed(ms: number, lang: StudioLanguage): string {
  const totalSeconds = Math.max(0, Math.floor(ms / 1000));
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  if (minutes === 0) return pick(lang, `${seconds} 秒`, `${seconds}s`);
  return pick(lang, `${minutes} 分 ${seconds} 秒`, `${minutes}m ${seconds}s`);
}

/**
 * 把正在后台运行的生产任务状态渲染成一段系统提示词附录，注入聊天 agent 的上下文。
 * 没有这段信息时，用户在任务运行期间问"在写吗"，agent 会答"没有任务在运行"。
 */
function buildRunningTaskContextBlock(task: StudioTaskSnapshot, lang: StudioLanguage): string {
  const exec = task.execution;
  const elapsed = formatTaskElapsed(Date.now() - exec.startedAt, lang);
  const status = exec.status === "processing"
    ? pick(lang, "处理中", "processing")
    : pick(lang, "运行中", "running");
  const logsTail = (exec.logs ?? []).slice(-3);
  const logsBlock = logsTail.length > 0
    ? `\n${pick(lang, "- 最近日志：", "- Recent logs:")}\n${logsTail.map((line) => `  - ${line}`).join("\n")}`
    : "";
  return pick(
    lang,
    [
      "## 后台任务状态",
      "本会话有一个正在后台运行的生产任务：",
      `- 任务：${exec.label}（${exec.tool}）`,
      `- 状态：${status}`,
      `- 已运行：${elapsed}${logsBlock}`,
      "该任务在后台独立运行，本轮对话不会打断它。用户询问任务进展时，基于以上信息如实回答。不要再次发起同类生产任务，也不要声称没有任务在运行。生产类工具已临时不可用，任务结束后恢复。",
    ].join("\n"),
    [
      "## Background task status",
      "A production task is currently running in the background of this session:",
      `- Task: ${exec.label} (${exec.tool})`,
      `- Status: ${status}`,
      `- Elapsed: ${elapsed}${logsBlock}`,
      "The task runs independently in the background; this chat turn does not interrupt it. When the user asks about its progress, answer truthfully from the information above. Do not start another production task of the same kind, and do not claim that no task is running. Production tools are temporarily unavailable and will be restored when the task finishes.",
    ].join("\n"),
  );
}

function compareServiceListItems(
  left: { readonly service: string },
  right: { readonly service: string },
): number {
  const priority = ["kkaiapi", "openrouter", "newapi", "siliconcloud"];
  const leftPriority = priority.indexOf(left.service);
  const rightPriority = priority.indexOf(right.service);
  if (leftPriority !== -1 || rightPriority !== -1) {
    return (leftPriority === -1 ? 999 : leftPriority) - (rightPriority === -1 ? 999 : rightPriority);
  }
  return 0;
}

// 954 号：tar 写侧（buildTarArchive/appendTarEntry/长路径三通道等）迁出至
// lib/tar-write.ts——与 lib/tar-read.ts 对偶的独立打包面模块，备份 export、
// pre-restore 快照构造（api/backup-snapshot.ts）与交互电影 source 导出共用。

function isHeaderSafeApiKey(value: string): boolean {
  if (!value) return true;
  return /^[\x21-\x7E]+$/.test(value);
}

const NON_TEXT_MODEL_ID_PARTS = [
  "image",
  "embedding",
  "embed",
  "rerank",
  "tts",
  "speech",
  "audio",
  "moderation",
] as const;

const SERVICE_MODELS_PROBE_TIMEOUT_MS = 4_000;
const SERVICE_CHAT_PROBE_TIMEOUT_MS = 8_000;
// Hard ceiling for the whole /doctor connectivity probe (models + chat fallback
// loop) so the diagnostics page never spins on a slow/rate-limited upstream.
const DOCTOR_LLM_PROBE_BUDGET_MS = 9_000;
const MAX_DISCOVERED_MODELS_TO_PING = 2;
const MAX_GENERIC_FALLBACK_MODELS_TO_PING = 2;

function isTextChatModelId(modelId: string): boolean {
  const normalized = modelId.trim().toLowerCase();
  if (!normalized) return false;
  return !NON_TEXT_MODEL_ID_PARTS.some((part) => normalized.includes(part));
}

function filterTextChatModels<T extends { readonly id: string }>(models: ReadonlyArray<T>): T[] {
  return models.filter((model) => isTextChatModelId(model.id));
}

function normalizeApiBookId(value: unknown, fieldName: string): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== "string") {
    throw new ApiError(400, "INVALID_BOOK_ID", `${fieldName} must be a string`);
  }
  const bookId = value.trim();
  if (!bookId) {
    throw new ApiError(400, "INVALID_BOOK_ID", `${fieldName} cannot be blank`);
  }
  if (!isSafeBookId(bookId)) {
    throw new ApiError(400, "INVALID_BOOK_ID", `Invalid ${fieldName}: "${bookId}"`);
  }
  return bookId;
}

/// R64 批二/1703 号：book_rules.json 的 sensitiveWords 容错点读（check 端点用）。
/// 镜像 engine-rs `read_sensitive_custom_words`：缺文件/坏 JSON/缺键/非数组→
/// undefined；非字符串项静默剔除；空表→undefined。
async function readSensitiveCustomWords(bookDir: string): Promise<string[] | undefined> {
  let raw: string;
  try {
    raw = await readFile(join(bookDir, "story", "book_rules.json"), "utf-8");
  } catch {
    return undefined;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return undefined;
  }
  if (typeof parsed !== "object" || parsed === null) return undefined;
  const list = (parsed as { sensitiveWords?: unknown }).sensitiveWords;
  if (!Array.isArray(list)) return undefined;
  const words = list.filter((word): word is string => typeof word === "string");
  return words.length > 0 ? words : undefined;
}

/// R89/1752 号：读取本书 `story/entity_roster.md` 专名列表（check 端点在调用方未显式传
/// `entityNames` 时回退消费）。缺文件/不可读→空表；按名册顺序去重。镜像 engine-rs
/// `read_book_entity_names`。
async function readBookEntityNames(bookDir: string): Promise<string[]> {
  let raw: string;
  try {
    raw = await readFile(join(bookDir, "story", "entity_roster.md"), "utf-8");
  } catch {
    return [];
  }
  const seen = new Set<string>();
  const names: string[] = [];
  for (const entry of parseEntityRoster(raw)) {
    if (entry.name && !seen.has(entry.name)) {
      seen.add(entry.name);
      names.push(entry.name);
    }
  }
  return names;
}

function nonTextModelMessage(modelId: string, lang: StudioLanguage = "zh"): string {
  return pick(
    lang,
    `模型 ${modelId} 不适合文本聊天/写作。请在模型选择器中改用文本模型，例如 gemini-2.5-flash、gemini-2.5-pro 或对应服务的 chat 模型。`,
    `Model ${modelId} is not suitable for text chat/writing. Pick a text model in the model selector, e.g. gemini-2.5-flash, gemini-2.5-pro, or the service's chat model.`,
  );
}

function extractToolError(result: unknown): string {
  return summarizeToolResult(result);
}

function resolveProjectImageFile(root: string, rawPath: string): { readonly resolved: string; readonly contentType: string } {
  let relPath: string;
  try {
    relPath = decodeURIComponent(rawPath).replace(/^\/+/u, "");
  } catch {
    throw new ApiError(400, "INVALID_PROJECT_FILE_PATH", "Invalid project file path");
  }

  if (
    !relPath
    || relPath.includes("\0")
    || isAbsolute(relPath)
    || relPath.split(/[\\/]+/u).includes("..")
  ) {
    throw new ApiError(400, "INVALID_PROJECT_FILE_PATH", "Invalid project file path");
  }
  if (!relPath.startsWith("works/")) {
    throw new ApiError(400, "INVALID_PROJECT_FILE_PATH", "Only generated work images can be previewed");
  }

  const ext = relPath.split(".").pop()?.toLowerCase() ?? "";
  const contentTypes: Record<string, string> = {
    png: "image/png",
    jpg: "image/jpeg",
    jpeg: "image/jpeg",
    webp: "image/webp",
  };
  const contentType = contentTypes[ext];
  if (!contentType) {
    throw new ApiError(415, "UNSUPPORTED_PROJECT_FILE_TYPE", "Unsupported project file type");
  }

  const resolved = resolve(root, relPath);
  const rel = relative(root, resolved);
  if (!rel || rel.startsWith("..") || isAbsolute(rel)) {
    throw new ApiError(400, "INVALID_PROJECT_FILE_PATH", "Invalid project file path");
  }
  return { resolved, contentType };
}

function normalizeProjectGeneratedPath(root: string, rawPath: string, code: string): { readonly relPath: string; readonly resolved: string } {
  let relPath: string;
  try {
    relPath = decodeURIComponent(rawPath).replace(/^\/+/u, "");
  } catch {
    throw new ApiError(400, code, "Invalid project artifact path");
  }

  if (
    !relPath
    || relPath.includes("\0")
    || isAbsolute(relPath)
    || relPath.split(/[\\/]+/u).includes("..")
  ) {
    throw new ApiError(400, code, "Invalid project artifact path");
  }

  const allowedRoots = ["works/"];
  if (!allowedRoots.some((prefix) => relPath.startsWith(prefix))) {
    throw new ApiError(400, code, "Only generated writing artifacts can be opened");
  }

  const resolved = resolve(root, relPath);
  const rel = relative(root, resolved);
  if (!rel || rel.startsWith("..") || isAbsolute(rel)) {
    throw new ApiError(400, code, "Invalid project artifact path");
  }

  return { relPath, resolved };
}

function resolveProjectTextArtifactFile(root: string, rawPath: string): { readonly relPath: string; readonly resolved: string; readonly contentType: string } {
  const file = normalizeProjectGeneratedPath(root, rawPath, "INVALID_PROJECT_ARTIFACT_PATH");
  const ext = file.relPath.split(".").pop()?.toLowerCase() ?? "";
  const contentTypes: Record<string, string> = {
    md: "text/markdown; charset=utf-8",
    markdown: "text/markdown; charset=utf-8",
    txt: "text/plain; charset=utf-8",
    json: "application/json; charset=utf-8",
  };
  const contentType = contentTypes[ext];
  if (!contentType) {
    throw new ApiError(415, "UNSUPPORTED_PROJECT_ARTIFACT_TYPE", "Unsupported project artifact type");
  }
  return { ...file, contentType };
}

function hasSuccessfulToolExec(
  execs: ReadonlyArray<CollectedToolExec>,
  tool: string,
): boolean {
  return execs.some((exec) =>
    exec.tool.split("__").at(-1) === tool.split("__").at(-1)
    && exec.status === "completed"
  );
}

function normalizeStudioSessionKind(value: unknown, fallback: SessionKind): SessionKind {
  if (value === undefined || value === null || value === "") return fallback;
  const parsed = SessionKindSchema.safeParse(value);
  if (!parsed.success) {
    throw new ApiError(400, "INVALID_SESSION_KIND", `Invalid sessionKind: ${String(value)}`);
  }
  return parsed.data;
}

function normalizeStudioActionSource(value: unknown): ActionSource {
  try {
    return normalizeCoreActionSource(value);
  } catch {
    throw new ApiError(400, "INVALID_ACTION_SOURCE", `Invalid actionSource: ${String(value)}`);
  }
}

function normalizeStudioRequestedIntent(value: unknown): RequestedIntent | undefined {
  try {
    return normalizeCoreRequestedIntent(value);
  } catch {
    throw new ApiError(400, "INVALID_REQUESTED_INTENT", `Invalid requestedIntent: ${String(value)}`);
  }
}

const CREATION_ENTRY_PROPOSAL_ACTIONS: ReadonlySet<RequestedIntent> = new Set([
  "fanfic_init",
  "spinoff_create",
  "style_imitation",
  "continuation_import",
  "translation_create",
]);

function normalizeStudioProposalAction(value: unknown): RequestedIntent | undefined {
  if (value === undefined || value === null || value === "") return undefined;
  const action = normalizeStudioRequestedIntent(value);
  if (!action || !CREATION_ENTRY_PROPOSAL_ACTIONS.has(action)) {
    throw new ApiError(400, "INVALID_PROPOSAL_ACTION", `Invalid proposalAction: ${String(value)}`);
  }
  return action;
}

function normalizeStudioActionPayload(value: unknown): ActionPayload | undefined {
  try {
    return normalizeCoreActionPayload(value);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new ApiError(400, "INVALID_ACTION_PAYLOAD", `Invalid actionPayload: ${message}`);
  }
}

function normalizeStudioPageContext(value: unknown): PageContext | undefined {
  try {
    return normalizeCorePageContext(value);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new ApiError(400, "INVALID_PAGE_CONTEXT", `Invalid pageContext: ${message}`);
  }
}

function normalizeStudioSkillIdList(value: unknown, field: string): string[] {
  try {
    return normalizeCoreSkillIdList(value);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new ApiError(400, "INVALID_SKILL_ID", `Invalid ${field}: ${message}`);
  }
}

function normalizeStudioSkillId(value: unknown, field = "skillId"): string {
  const [id] = normalizeStudioSkillIdList([value], field);
  if (!id) throw new ApiError(400, "INVALID_SKILL_ID", `Invalid ${field}: empty`);
  return id;
}

type StudioAgentAttachmentPayload = {
  readonly id?: string;
  readonly filename?: string;
  readonly mediaType?: string;
  readonly size?: number;
  readonly dataUrl?: string;
};

const MAX_AGENT_ATTACHMENTS = 8;
const MAX_AGENT_ATTACHMENT_BYTES = 4 * 1024 * 1024;
const MAX_AGENT_INLINE_TEXT_CHARS = 120_000;
const MAX_TRANSLATION_UPLOAD_BYTES = 80 * 1024 * 1024;
const MAX_CANON_UPLOAD_BYTES = 18 * 1024 * 1024;
const MAX_SKILL_IMPORT_FILES = 128;
const MAX_SKILL_IMPORT_FILE_BYTES = 2 * 1024 * 1024;
const MAX_SKILL_IMPORT_TOTAL_BYTES = 8 * 1024 * 1024;

function safeUploadFileName(value: string): string {
  const trimmed = value.trim().replace(/[/\\\0]/g, "_").replace(/\s+/g, " ");
  const safe = trimmed.replace(/[^\p{L}\p{N}._ -]+/gu, "_").slice(0, 120).trim();
  return safe || "upload";
}

function isTextAttachment(filename: string, mimeType: string): boolean {
  const lower = filename.toLowerCase();
  return mimeType.startsWith("text/")
    || [
      ".txt",
      ".md",
      ".markdown",
      ".json",
      ".csv",
      ".tsv",
      ".yaml",
      ".yml",
      ".log",
    ].some((suffix) => lower.endsWith(suffix));
}

function parseDataUrl(dataUrl: string): { mimeType: string; buffer: Buffer } {
  // 877 号：String.prototype.match（非全局正则，返回值与 RegExp 原型的提取方法
  // 逐项相同）——静态扫描器把正则提取方法的词形误判为命令执行 sink，经调用链
  // 把全部上传端点标成命令注入（860 号 sink 级定性：真 sink=狱内 writeFile）。
  // 换写法从根消除误报形状（855/861 号「消除形状不建模规则」）。
  const match = dataUrl.match(/^data:([^;,]+)?(?:;[^,]*)?;base64,(.*)$/s);
  if (!match) {
    throw new ApiError(400, "INVALID_ATTACHMENT_DATA_URL", "Attachment must be a base64 data URL");
  }
  const mimeType = match[1]?.trim() || "application/octet-stream";
  return { mimeType, buffer: Buffer.from(match[2] ?? "", "base64") };
}

async function normalizeAgentAttachments(
  root: string,
  sessionId: string,
  value: unknown,
): Promise<AgentSessionAttachment[]> {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) {
    throw new ApiError(400, "INVALID_ATTACHMENTS", "attachments must be an array");
  }
  if (value.length > MAX_AGENT_ATTACHMENTS) {
    throw new ApiError(413, "TOO_MANY_ATTACHMENTS", `At most ${MAX_AGENT_ATTACHMENTS} files can be attached to one message`);
  }

  const uploadDir = join(root, ".inkos", "uploads", safeUploadFileName(sessionId));
  const out: AgentSessionAttachment[] = [];
  for (const [index, raw] of value.entries()) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      throw new ApiError(400, "INVALID_ATTACHMENT", "Each attachment must be an object");
    }
    const payload = raw as StudioAgentAttachmentPayload;
    const filename = safeUploadFileName(payload.filename || `upload-${index + 1}`);
    if (!payload.dataUrl) {
      throw new ApiError(400, "INVALID_ATTACHMENT", `Attachment ${filename} is missing dataUrl`);
    }
    const parsed = parseDataUrl(payload.dataUrl);
    const mimeType = payload.mediaType?.trim() || parsed.mimeType;
    if (parsed.buffer.byteLength > MAX_AGENT_ATTACHMENT_BYTES) {
      throw new ApiError(413, "ATTACHMENT_TOO_LARGE", `${filename} exceeds ${MAX_AGENT_ATTACHMENT_BYTES} bytes`);
    }
    await mkdir(uploadDir, { recursive: true });
    const storedName = `${Date.now()}-${index + 1}-${filename}`;
    const storedPath = join(uploadDir, storedName);
    await writeFile(storedPath, parsed.buffer);
    const relPath = toPosixPath(relative(root, storedPath));

    if (mimeType.startsWith("image/")) {
      out.push({
        id: payload.id || `${Date.now()}-${index}`,
        filename,
        mimeType,
        size: parsed.buffer.byteLength,
        storedPath: relPath,
        image: {
          data: parsed.buffer.toString("base64"),
          mimeType,
        },
      });
      continue;
    }

    if (isTextAttachment(filename, mimeType)) {
      const text = parsed.buffer.toString("utf-8");
      out.push({
        id: payload.id || `${Date.now()}-${index}`,
        filename,
        mimeType,
        size: parsed.buffer.byteLength,
        storedPath: relPath,
        ...(text.length <= MAX_AGENT_INLINE_TEXT_CHARS ? { text } : {}),
      });
      continue;
    }

    out.push({
      id: payload.id || `${Date.now()}-${index}`,
      filename,
      mimeType,
      size: parsed.buffer.byteLength,
      storedPath: relPath,
    });
  }
  return out;
}

async function storeTranslationUpload(
  root: string,
  payload: { readonly filename?: string; readonly dataUrl?: string },
): Promise<{ readonly storedPath: string; readonly size: number; readonly mimeType: string }> {
  return storeProjectUpload(root, payload, {
    scope: "translation",
    fallbackName: "translation-source",
    maxBytes: MAX_TRANSLATION_UPLOAD_BYTES,
    errorCode: "INVALID_TRANSLATION_UPLOAD",
  });
}

async function storeProjectUpload(
  root: string,
  payload: { readonly filename?: string; readonly dataUrl?: string },
  options: {
    readonly scope: string;
    readonly fallbackName: string;
    readonly maxBytes: number;
    readonly errorCode: string;
  },
): Promise<{ readonly storedPath: string; readonly size: number; readonly mimeType: string }> {
  const filename = safeUploadFileName(payload.filename || options.fallbackName);
  if (!payload.dataUrl) {
    throw new ApiError(400, options.errorCode, "Upload is missing dataUrl");
  }
  const parsed = parseDataUrl(payload.dataUrl);
  if (parsed.buffer.byteLength > options.maxBytes) {
    throw new ApiError(413, `${options.errorCode}_TOO_LARGE`, `${filename} exceeds ${options.maxBytes} bytes`);
  }
  const uploadDir = join(root, ".inkos", "uploads", safeUploadFileName(options.scope));
  await mkdir(uploadDir, { recursive: true });
  const storedName = `${Date.now()}-${filename}`;
  const storedPath = join(uploadDir, storedName);
  await writeFile(storedPath, parsed.buffer);
  return {
    storedPath: toPosixPath(relative(root, storedPath)),
    size: parsed.buffer.byteLength,
    mimeType: parsed.mimeType,
  };
}

function projectSkillsDir(root: string): string {
  return join(root, ".agents", "skills");
}

function projectSkillDir(root: string, id: string): string {
  return join(projectSkillsDir(root), id);
}

function projectSkillPath(root: string, id: string): string {
  return join(projectSkillDir(root, id), "SKILL.md");
}

function toStudioSkill(skill: AgentSkill, root: string, projectSkillIds: ReadonlySet<string>) {
  const projectPath = projectSkillPath(root, skill.id);
  const isProjectFile = projectSkillIds.has(skill.id);
  return {
    id: skill.id,
    name: skill.name,
    description: skill.description,
    body: skill.body,
    source: isProjectFile ? "project" : skill.source,
    editable: isProjectFile,
    path: isProjectFile ? relative(root, projectPath) : undefined,
  };
}

interface StudioSkillImportFile {
  readonly path: string;
  readonly buffer: Buffer;
}

function normalizeSkillImportPath(value: unknown): string {
  if (typeof value !== "string") {
    throw new ApiError(400, "INVALID_SKILL_IMPORT_PATH", "Skill import file path must be a string");
  }
  const normalized = value.trim().replaceAll("\\", "/").replace(/^\.\/+/, "");
  if (
    !normalized
    || normalized.startsWith("/")
    || /^[a-zA-Z]:\//.test(normalized)
    || normalized.includes("\0")
  ) {
    throw new ApiError(400, "INVALID_SKILL_IMPORT_PATH", `Unsafe skill import path: ${value}`);
  }
  const parts = normalized.split("/");
  if (parts.some((part) => !part || part === "." || part === "..")) {
    throw new ApiError(400, "INVALID_SKILL_IMPORT_PATH", `Unsafe skill import path: ${value}`);
  }
  return parts.join("/");
}

function normalizeSkillImportFiles(value: unknown): {
  readonly files: ReadonlyArray<StudioSkillImportFile>;
  readonly manifestPath: string;
} {
  if (!Array.isArray(value) || value.length === 0) {
    throw new ApiError(400, "INVALID_SKILL_IMPORT", "Skill import requires at least one file");
  }
  if (value.length > MAX_SKILL_IMPORT_FILES) {
    throw new ApiError(413, "SKILL_IMPORT_TOO_MANY_FILES", `A skill may contain at most ${MAX_SKILL_IMPORT_FILES} files`);
  }

  const files: StudioSkillImportFile[] = [];
  const seenPathKeys = new Set<string>();
  let totalBytes = 0;
  for (const item of value) {
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      throw new ApiError(400, "INVALID_SKILL_IMPORT", "Each skill import entry must be an object");
    }
    const record = item as Record<string, unknown>;
    const path = normalizeSkillImportPath(record.path);
    const pathKey = path.toLowerCase();
    if (seenPathKeys.has(pathKey)) {
      throw new ApiError(400, "INVALID_SKILL_IMPORT", `Duplicate skill import path: ${path}`);
    }
    if (typeof record.dataUrl !== "string") {
      throw new ApiError(400, "INVALID_SKILL_IMPORT", `Missing dataUrl for ${path}`);
    }
    const { buffer } = parseDataUrl(record.dataUrl);
    if (buffer.byteLength > MAX_SKILL_IMPORT_FILE_BYTES) {
      throw new ApiError(413, "SKILL_IMPORT_FILE_TOO_LARGE", `${path} exceeds ${MAX_SKILL_IMPORT_FILE_BYTES} bytes`);
    }
    totalBytes += buffer.byteLength;
    if (totalBytes > MAX_SKILL_IMPORT_TOTAL_BYTES) {
      throw new ApiError(413, "SKILL_IMPORT_TOO_LARGE", `Skill folder exceeds ${MAX_SKILL_IMPORT_TOTAL_BYTES} bytes`);
    }
    seenPathKeys.add(pathKey);
    files.push({ path, buffer });
  }

  const manifests = files.filter((file) => file.path === "SKILL.md" || file.path.endsWith("/SKILL.md"));
  if (manifests.length !== 1) {
    throw new ApiError(400, "INVALID_SKILL_IMPORT", "Skill import must contain exactly one SKILL.md");
  }
  const manifestPath = manifests[0]!.path;
  const folder = manifestPath === "SKILL.md"
    ? ""
    : manifestPath.slice(0, -"/SKILL.md".length);
  for (const file of files) {
    if (folder && !file.path.startsWith(`${folder}/`)) {
      throw new ApiError(400, "INVALID_SKILL_IMPORT_PATH", "All imported files must be inside the SKILL.md folder");
    }
  }
  return { files, manifestPath };
}

async function importStudioSkillFolder(
  root: string,
  payload: unknown,
): Promise<AgentSkill> {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    throw new ApiError(400, "INVALID_SKILL_IMPORT", "Skill import payload must be an object");
  }
  const record = payload as Record<string, unknown>;
  const { files, manifestPath } = normalizeSkillImportFiles(record.files);
  const manifest = files.find((file) => file.path === manifestPath)!;
  let parsed: AgentSkill;
  try {
    parsed = parseAgentSkillDocument(manifest.buffer.toString("utf-8"), {
      skillPath: join(root, manifestPath),
      source: "project",
    });
  } catch (error) {
    throw new ApiError(
      400,
      "INVALID_SKILL_MANIFEST",
      error instanceof Error ? error.message : String(error),
    );
  }

  const targetDir = projectSkillDir(root, parsed.id);
  try {
    await access(targetDir);
    throw new ApiError(409, "SKILL_EXISTS", `Project skill already exists: ${parsed.id}`);
  } catch (error) {
    if (error instanceof ApiError) throw error;
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }

  await mkdir(projectSkillsDir(root), { recursive: true });
  const stagingDir = join(projectSkillsDir(root), `.import-${randomUUID()}`);
  const folder = manifestPath === "SKILL.md"
    ? ""
    : manifestPath.slice(0, -"/SKILL.md".length);
  try {
    await mkdir(stagingDir, { recursive: true });
    for (const file of files) {
      const relativePath = folder ? file.path.slice(folder.length + 1) : file.path;
      const destination = join(stagingDir, relativePath);
      await mkdir(dirname(destination), { recursive: true });
      await writeFile(destination, file.buffer);
    }
    await rename(stagingDir, targetDir);
  } catch (error) {
    await rm(stagingDir, { recursive: true, force: true });
    throw error;
  }
  return { ...parsed, source: "project", baseDir: targetDir };
}

async function loadStudioSkills(root: string) {
  const configured = await loadAvailableAgentSkills({ projectRoot: root });
  const projectSkillIds = await listProjectSkillIds(root);
  const registry = createSkillRegistry({ skills: configured.skills });
  return {
    skills: registry.listSkills().map((skill) => toStudioSkill(skill, root, projectSkillIds)),
    diagnostics: configured.diagnostics,
  };
}

async function listProjectSkillIds(root: string): Promise<Set<string>> {
  try {
    const entries = await readdir(projectSkillsDir(root), { withFileTypes: true });
    const ids = new Set<string>();
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const id = normalizeStudioSkillId(entry.name, "skillId");
      try {
        const info = await stat(projectSkillPath(root, id));
        if (info.isFile()) ids.add(id);
      } catch {
        // Ignore incomplete project skill directories.
      }
    }
    return ids;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return new Set();
    throw error;
  }
}

function normalizeStudioPlayMode(value: unknown): PlayMode | undefined {
  try {
    return normalizeCorePlayMode(value);
  } catch {
    throw new ApiError(400, "INVALID_PLAY_MODE", `Invalid playMode: ${String(value)}`);
  }
}

function validateAgentActionExecution(args: {
  readonly instruction: string;
  readonly agentBookId: string | null | undefined;
  readonly requestedIntent?: RequestedIntent;
  readonly collectedToolExecs: ReadonlyArray<CollectedToolExec>;
  readonly language?: StudioLanguage;
}): string | undefined {
  const lang = args.language ?? "zh";
  const binding = args.requestedIntent
    ? confirmedCapabilityBinding(args.requestedIntent)
    : undefined;
  if (binding && !hasSuccessfulToolExec(args.collectedToolExecs, binding.actionId)) {
    return pick(
      lang,
      `已确认动作 ${binding.actionId}，但模型没有执行对应 capability action。请重试或检查模型工具调用支持。`,
      `Action ${binding.actionId} was confirmed, but the model did not execute the matching capability action. Retry or check model tool-call support.`,
    );
  }

  return undefined;
}

/**
 * 1669 号：处理器 catch 的失败归一化单源。「模型调用**之前**就能检出的 LLM
 * 配置问题」（`LLMConfigurationError`：缺 API key / 无 inkos.json / 配置不是
 * 合法 JSON）是客户端可纠正的配置错误，不是内部错误 → 400 `LLM_CONFIG_ERROR`
 * 信封（与 Rust 腿同码同形）。此前只有冒泡到全局 `onError` 的才被映射；处理器
 * 自带 try/catch 的一律转成 500 裸串。message 是 UI 文案表（core
 * llm/error-copy）的逐字锚文本，勿改写。
 *
 * 用法：`return llmConfigResponse(c, e) ?? c.json({ error: String(e) }, 500);`
 * ——非 LLM 配置错误返回 null，各处原有的失败口径逐字保留。
 */
function llmConfigErrorBody(error: unknown): { code: "LLM_CONFIG_ERROR"; message: string } | null {
  if (!(error instanceof LLMConfigurationError)) return null;
  return { code: "LLM_CONFIG_ERROR", message: error.message };
}

function llmConfigResponse(c: Context, error: unknown): Response | null {
  const body = llmConfigErrorBody(error);
  return body ? c.json({ error: body }, 400) : null;
}

function formatAgentFailure(
  error: unknown,
  lang: StudioLanguage = "zh",
  origin: "model" | "host" = "host",
): { readonly code: string; readonly message: string; readonly status: 409 | 500 | 502 } {
  const message = error instanceof Error ? error.message : String(error);
  if (error instanceof Error && "code" in error && typeof error.code === "string"
      && ["PLAY_CHOICE_STALE", "PLAY_CHOICE_MISMATCH", "PLAY_CHOICE_SCOPE_INVALID", "SESSION_ACTION_UNAVAILABLE"].includes(error.code)) {
    return { code: error.code, message, status: 409 };
  }
  if (error instanceof Error && error.name === "BookWriteLockError") {
    return { code: "BOOK_BUSY", message, status: 409 };
  }
  if (origin === "model") {
    return { code: "AGENT_LLM_ERROR", message, status: 502 };
  }
  return {
    code: "INKOS_ACTION_ERROR",
    message: pick(lang, `InkOS 动作失败：${message}`, `InkOS action failed: ${message}`),
    status: 500,
  };
}

function formatAgentActionFailure(
  error: unknown,
  lang: StudioLanguage,
): { readonly code: string; readonly message: string; readonly status: 409 | 500 } {
  const failure = formatAgentFailure(error, lang, "host");
  return failure.code === "BOOK_BUSY"
    ? { code: failure.code, message: failure.message, status: 409 }
    : { code: failure.code, message: failure.message, status: 500 };
}

interface CollectedToolExec {
  deliveryState?: AgentSessionConfig['deliveryState'];
  id: string;
  tool: string;
  agent?: string;
  label: string;
  status: "running" | "completed" | "error";
  args?: Record<string, unknown>;
  result?: string;
  details?: unknown;
  error?: string;
  stages?: Array<{ label: string; status: "pending" | "completed" }>;
  logs?: string[];
  startedAt: number;
  completedAt?: number;
  /** R109/1796 号：最近有效信号 epoch ms（快照/卡片载荷同键面）。 */
  lastSignalAt?: number;
  /** R109/1796 号：终态诊断（九字段两腿同形，api/task-diagnostics.ts）。 */
  diagnostics?: TaskDiagnostics;
}

class ConfirmedActionExecutionError extends Error {
  readonly exec: CollectedToolExec;

  constructor(message: string, exec: CollectedToolExec, cause?: unknown) {
    super(message);
    this.name = "ConfirmedActionExecutionError";
    this.exec = exec;
    if (cause !== undefined) {
      (this as { cause?: unknown }).cause = cause;
    }
  }
}

function hasSuccessfulToolOwnedResponse(execs: ReadonlyArray<CollectedToolExec>): boolean {
  return execs.some((exec) =>
    exec.status === "completed"
    && hasDomainOwnedResult(exec.details)
  );
}

function hasDomainOwnedResult(details: unknown): boolean {
  if (!details || typeof details !== "object") return false;
  const record = details as Record<string, unknown>;
  return record.kind === "proposed_action" || record.presentation === "immersive-scene";
}

function manualToolAssistantMessage(
  responseText: string,
  exec: CollectedToolExec,
  provider: string,
  model: string,
): any {
  return {
    role: "assistant",
    content: [{ type: "text", text: hasDomainOwnedResult(exec.details) ? "" : responseText }],
    api: "anthropic-messages",
    provider,
    model,
    usage: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: "toolUse",
    timestamp: Date.now(),
  };
}

function manualToolAppendOptions(sessionKind: SessionKind, exec: CollectedToolExec): {
  readonly sessionKind: SessionKind;
  readonly display: { readonly toolExecutions: readonly CollectedToolExec[] };
} {
  return {
    sessionKind,
    display: { toolExecutions: [exec] },
  };
}

function requirePayloadText(value: string | undefined, message: string): string {
  const text = value?.trim();
  if (!text) {
    throw new ApiError(400, "CONFIRMED_ACTION_PAYLOAD_INCOMPLETE", message);
  }
  return text;
}

function toolResultText(result: unknown, lang: StudioLanguage = "zh"): string {
  const text = extractToolError(result).trim();
  return text || pick(lang, "已完成。", "Done.");
}

async function executeConfirmedProductionAction(args: {
  readonly pipeline: PipelineRunner;
  readonly root: string;
  readonly sessionId: string;
  readonly bookId: string | null;
  readonly streamSessionId: string;
  readonly instruction: string;
  readonly requestedIntent: RequestedIntent;
  readonly actionPayload?: ActionPayload;
  readonly requestedSkills?: ReadonlyArray<string>;
  readonly disabledSkills?: ReadonlyArray<string>;
  readonly playMode?: PlayMode;
  readonly language?: StudioLanguage;
  readonly taskId: string;
  readonly sourceRequestId?: string;
  readonly signal: AbortSignal;
  readonly onTaskChange: (exec: CollectedToolExec) => Promise<void>;
  /** 1827 复验轮：write_next 组参须取 durable 链权威下一章（794 号契约）。 */
  readonly getNextChapterNumber: (bookId: string) => Promise<number>;
}): Promise<{
  readonly execution: CollectedToolExec;
  readonly actionResult: ActionResult;
  readonly binding: ConfirmedCapabilityBinding;
}> {
  const lang = args.language ?? "zh";
  const id = args.taskId;
  const actionPayload = args.actionPayload;
  const configuredSkills = await loadAvailableAgentSkills({ projectRoot: args.root });
  const skillResolution = createSkillRegistry({ skills: configuredSkills.skills }).resolveSkills({
    requestedSkills: args.requestedSkills,
    disabledSkills: args.disabledSkills,
  });
  const requestedSkillActivations = skillResolution.usedSkills.map((skill) => ({ skill, resources: [] }));
  const profileRegistry = createBuiltInWorkProfileRegistry(args.root);
  const profileSkills = (profileId: string, includeRecommended = false) => mergeActivatedSkillGuidance(
    resolveProfileSkillActivations(
      skillResolution.availableSkills,
      profileRegistry.require(profileId),
      { includeRecommended },
    ),
    requestedSkillActivations,
  );
  const namedSkills = (...skillIds: ReadonlyArray<string>) => skillIds.flatMap((id) => {
    const skill = skillResolution.availableSkills.find((candidate) => candidate.id === id);
    return skill ? [{ skill, resources: [] }] : [];
  });
  let tool: ReturnType<typeof createBookFoundationTool>
    | ReturnType<typeof createWriteChaptersTool>
    | ReturnType<typeof createShortFictionRunTool>
    | ReturnType<typeof createGenerateCoverTool>
    | ReturnType<typeof createScriptCreationTool>
    | ReturnType<typeof createStoryboardCreationTool>
    | ReturnType<typeof createInteractiveFilmCreationTool>
    | ReturnType<typeof createTranslationCreateTool>
    | ReturnType<typeof createFanficBookTool>
    | ReturnType<typeof createContinuationImportTool>
    | ReturnType<typeof createSpinoffBookTool>
    | ReturnType<typeof createImitationBookTool>
    | ReturnType<typeof createPlayStartTool>
    | ReturnType<typeof createDraftStructureTool>
    | ReturnType<typeof createConnectChoiceTool>
    | ReturnType<typeof createRemoveNodeTool>;
  let params: Record<string, unknown>;

  if (args.requestedIntent === "create_book") {
    const payload = actionPayload?.createBook;
    const title = requirePayloadText(payload?.title, pick(lang, "确认建书缺少书名，请重新生成确认卡。", "The book creation confirmation is missing a title. Regenerate the confirmation card."));
    tool = createBookFoundationTool(args.pipeline, {
      language: lang,
      actionPayload,
      workerSkills: (worker) => worker === "architect" ? profileSkills("longform-novel") : [],
    });
    params = {
      instruction: args.instruction,
      title,
      ...(payload?.genre ? { genre: payload.genre } : {}),
      ...(payload?.platform ? { platform: payload.platform } : {}),
      ...(payload?.language ? { language: payload.language } : {}),
      ...(payload?.targetChapters ? { targetChapters: payload.targetChapters } : {}),
      ...(payload?.chapterWordCount ? { chapterWordCount: payload.chapterWordCount } : {}),
    };
  } else if (args.requestedIntent === "short_run") {
    const payload = actionPayload?.shortRun;
    const direction = payload?.direction?.trim() || args.instruction.trim();
    if (!direction) throw new ApiError(400, "CONFIRMED_ACTION_PAYLOAD_INCOMPLETE", pick(lang, "确认短篇缺少方向，请重新生成确认卡。", "The short fiction confirmation is missing a direction. Regenerate the confirmation card."));
    tool = createShortFictionRunTool(args.pipeline, args.root, {
      actionPayload,
      language: lang,
      defaultSkills: profileSkills("short-fiction"),
    });
    params = {
      direction,
      ...(payload?.reference ? { reference: payload.reference } : {}),
      ...(payload?.storyId ? { storyId: payload.storyId } : {}),
      ...(payload?.chapters ? { chapters: payload.chapters } : {}),
      ...(payload?.charsPerChapter ? { charsPerChapter: payload.charsPerChapter } : {}),
      ...(payload?.cover !== undefined ? { cover: payload.cover } : {}),
    };
  } else if (args.requestedIntent === "write_next") {
    if (!args.bookId) {
      throw new ApiError(400, "BOOK_ID_REQUIRED", pick(lang, "写下一章需要先打开一本书。", "Writing the next chapter requires an active book."));
    }
    const chapterCount = actionPayload?.writeNext?.chapterCount ?? 1;
    tool = createWriteChaptersTool(args.pipeline, args.bookId, {
      language: lang,
      workerSkills: (worker) => (
        worker === "auditor" || worker === "reviser"
          ? profileSkills("longform-novel", true)
          : profileSkills("longform-novel")
      ),
    });
    params = {
      bookId: args.bookId,
      instruction: args.instruction,
      // 794 号：startChapterNumber 必填（WriteChaptersParams 契约）。write-next
      // 路由落了同款补法，本分支漏补——对话页快速动作「写下一章」自 794 起
      // capability decode 恒拒（活体走查实证 0s 失败卡）。1827 复验轮补齐。
      startChapterNumber: await args.getNextChapterNumber(args.bookId),
      chapterCount,
    };
  } else if (args.requestedIntent === "generate_cover") {
    const payload = actionPayload?.generateCover;
    const title = requirePayloadText(payload?.title, pick(lang, "确认生成封面缺少标题，请重新生成确认卡。", "The cover generation confirmation is missing a title. Regenerate the confirmation card."));
    tool = createGenerateCoverTool(args.root, { actionPayload });
    params = {
      title,
      ...(payload?.intro ? { intro: payload.intro } : {}),
      ...(payload?.sellingPoints ? { sellingPoints: payload.sellingPoints } : {}),
      ...(payload?.coverPrompt ? { coverPrompt: payload.coverPrompt } : {}),
      ...(payload?.outputDir ? { outputDir: payload.outputDir } : {}),
    };
  } else if (args.requestedIntent === "script_create") {
    const payload = actionPayload?.scriptCreate;
    const title = requirePayloadText(payload?.title, pick(lang, "确认创建剧本缺少标题，请重新生成确认卡。", "The script creation confirmation is missing a title. Regenerate the confirmation card."));
    tool = createScriptCreationTool(args.pipeline, args.root, {
      actionPayload,
      language: lang,
      defaultSkills: profileSkills("script"),
    });
    params = {
      title,
      instruction: args.instruction,
      ...(payload?.sourceKind ? { sourceKind: payload.sourceKind } : {}),
      ...(payload?.targetFormat ? { targetFormat: payload.targetFormat } : {}),
      ...(payload?.sourceText ? { sourceText: payload.sourceText } : {}),
      ...(payload?.sourcePath ? { sourcePath: payload.sourcePath } : {}),
      ...(payload?.requirements ? { requirements: payload.requirements } : {}),
      ...(payload?.episodeCount ? { episodeCount: payload.episodeCount } : {}),
      ...(payload?.episodeDuration ? { episodeDuration: payload.episodeDuration } : {}),
      ...(payload?.projectId ? { projectId: payload.projectId } : {}),
    };
  } else if (args.requestedIntent === "storyboard_create") {
    const payload = actionPayload?.storyboardCreate;
    const title = requirePayloadText(payload?.title, pick(lang, "确认创建分镜缺少标题，请重新生成确认卡。", "The storyboard creation confirmation is missing a title. Regenerate the confirmation card."));
    tool = createStoryboardCreationTool(args.pipeline, args.root, {
      actionPayload,
      language: lang,
      defaultSkills: profileSkills("storyboard"),
    });
    params = {
      title,
      instruction: args.instruction,
      ...(payload?.sourceKind ? { sourceKind: payload.sourceKind } : {}),
      ...(payload?.sourceText ? { sourceText: payload.sourceText } : {}),
      ...(payload?.sourcePath ? { sourcePath: payload.sourcePath } : {}),
      ...(payload?.requirements ? { requirements: payload.requirements } : {}),
      ...(payload?.visualStyle ? { visualStyle: payload.visualStyle } : {}),
      ...(payload?.aspectRatio ? { aspectRatio: payload.aspectRatio } : {}),
      ...(payload?.granularity ? { granularity: payload.granularity } : {}),
      ...(payload?.maxShots ? { maxShots: payload.maxShots } : {}),
      ...(payload?.projectId ? { projectId: payload.projectId } : {}),
    };
  } else if (args.requestedIntent === "interactive_film_create") {
    const payload = actionPayload?.interactiveFilmCreate;
    const title = requirePayloadText(payload?.title, pick(lang, "确认创建互动影游缺少标题，请重新生成确认卡。", "The interactive film confirmation is missing a title. Regenerate the confirmation card."));
    tool = createInteractiveFilmCreationTool(args.pipeline, args.root, {
      actionPayload,
      language: lang,
      defaultSkills: profileSkills("interactive-film"),
    });
    params = {
      title,
      instruction: args.instruction,
      ...(payload?.sourceKind ? { sourceKind: payload.sourceKind } : {}),
      ...(payload?.sourceText ? { sourceText: payload.sourceText } : {}),
      ...(payload?.sourcePath ? { sourcePath: payload.sourcePath } : {}),
      ...(payload?.requirements ? { requirements: payload.requirements } : {}),
      ...(payload?.targetAudience ? { targetAudience: payload.targetAudience } : {}),
      ...(payload?.episodeCount ? { episodeCount: payload.episodeCount } : {}),
      ...(payload?.episodeDuration ? { episodeDuration: payload.episodeDuration } : {}),
      ...(payload?.budget ? { budget: payload.budget } : {}),
      ...(payload?.referenceMode ? { referenceMode: payload.referenceMode } : {}),
      ...(payload?.projectId ? { projectId: payload.projectId } : {}),
    };
  } else if (args.requestedIntent === "translation_create") {
    const payload = actionPayload?.translationCreate;
    const filePath = payload?.filePath;
    if (!filePath && !payload?.sourceText) throw new ApiError(400, "TRANSLATION_SOURCE_REQUIRED", "Provide source text or a source file");
    const sourceLanguage = requirePayloadText(payload?.sourceLanguage, pick(lang, "确认创建翻译项目缺少源语言，请重新生成确认卡。", "The translation confirmation is missing a source language. Regenerate the confirmation card."));
    const targetLanguage = requirePayloadText(payload?.targetLanguage, pick(lang, "确认创建翻译项目缺少目标语言，请重新生成确认卡。", "The translation confirmation is missing a target language. Regenerate the confirmation card."));
    tool = createTranslationCreateTool(args.root, { actionPayload });
    params = {
      filePath, sourceText: payload?.sourceText, glossary: payload?.glossary,
      sourceLanguage,
      targetLanguage,
      ...(payload?.title ? { title: payload.title } : {}),
      ...(payload?.segmentMaxChars ? { segmentMaxChars: payload.segmentMaxChars } : {}),
    };
  } else if (args.requestedIntent === "fanfic_init") {
    const payload = actionPayload?.fanficCreate;
    const title = requirePayloadText(payload?.title, pick(lang, "确认创建同人缺少书名，请补充后重新确认。", "The fanfiction confirmation is missing a title."));
    if (!payload?.source && !payload?.sources?.length && !payload?.sourceText?.trim() && !payload?.sourcePath?.trim()) {
      throw new ApiError(400, "CONFIRMED_ACTION_PAYLOAD_INCOMPLETE", pick(lang, "创建同人需要原作资料或上传文件。", "Fanfiction creation requires source material or an uploaded file."));
    }
    tool = createFanficBookTool(args.pipeline, args.root, {
      defaultSkills: mergeActivatedSkillGuidance(
        profileSkills("longform-novel"),
        namedSkills("inkos-story-import", "inkos-fanfic-writing"),
      ),
    });
    params = {
      ...payload,
      title,
      ...(payload.sourceText ? { sourceText: payload.sourceText } : {}),
      ...(payload.sourcePath ? { sourcePath: payload.sourcePath } : {}),
      ...(payload.sourceName ? { sourceName: payload.sourceName } : {}),
      mode: payload.mode ?? "canon",
      ...(payload.genre ? { genre: payload.genre } : {}),
      ...(payload.platform ? { platform: payload.platform } : {}),
      language: payload.language ?? lang,
      ...(payload.targetChapters ? { targetChapters: payload.targetChapters } : {}),
      ...(payload.chapterWordCount ? { chapterWordCount: payload.chapterWordCount } : {}),
    };
  } else if (args.requestedIntent === "continuation_import") {
    const payload = actionPayload?.continuationImport;
    const sourcePath = requirePayloadText(payload?.sourcePath, pick(lang, "导入续写需要上传文件或章节目录。", "Continuation import requires an uploaded file or chapter directory."));
    const targetBookId = payload?.bookId ?? args.bookId ?? undefined;
    if (!targetBookId && !payload?.title?.trim()) {
      throw new ApiError(400, "CONFIRMED_ACTION_PAYLOAD_INCOMPLETE", pick(lang, "导入续写需要选择已有书籍或填写新书名。", "Continuation import requires an existing book or a new title."));
    }
    tool = createContinuationImportTool(args.pipeline, args.bookId, args.root, {
      defaultSkills: mergeActivatedSkillGuidance(
        profileSkills("longform-novel"),
        namedSkills("inkos-story-import", "inkos-continuation-writing"),
      ),
    });
    params = {
      ...payload,
      ...(targetBookId ? { bookId: targetBookId } : {}),
      ...(payload?.title ? { title: payload.title } : {}),
      sourcePath,
      instruction: payload?.instruction?.trim() || args.instruction,
      ...(payload?.splitPattern ? { splitPattern: payload.splitPattern } : {}),
      ...(payload?.resumeFrom ? { resumeFrom: payload.resumeFrom } : {}),
      ...(payload?.genre ? { genre: payload.genre } : {}),
      ...(payload?.platform ? { platform: payload.platform } : {}),
      language: payload?.language ?? lang,
      ...(payload?.targetChapters ? { targetChapters: payload.targetChapters } : {}),
      ...(payload?.chapterWordCount ? { chapterWordCount: payload.chapterWordCount } : {}),
    };
  } else if (args.requestedIntent === "spinoff_create") {
    const payload = actionPayload?.spinoffCreate;
    const title = requirePayloadText(payload?.title, pick(lang, "确认创建番外缺少书名。", "The side-story confirmation is missing a title."));
    const parentBookId = requirePayloadText(payload?.parentBookId ?? args.bookId ?? undefined, pick(lang, "创建番外需要指定正传书籍。", "Side-story creation requires a parent book."));
    tool = createSpinoffBookTool(args.pipeline, args.root, {
      defaultSkills: mergeActivatedSkillGuidance(
        profileSkills("longform-novel"),
        namedSkills("inkos-spinoff-writing"),
      ),
    });
    params = {
      ...payload,
      title,
      parentBookId,
      ...(payload?.direction ? { direction: payload.direction } : {}),
      ...(payload?.genre ? { genre: payload.genre } : {}),
      ...(payload?.platform ? { platform: payload.platform } : {}),
      ...(payload?.language ? { language: payload.language } : {}),
      ...(payload?.targetChapters ? { targetChapters: payload.targetChapters } : {}),
      ...(payload?.chapterWordCount ? { chapterWordCount: payload.chapterWordCount } : {}),
    };
  } else if (args.requestedIntent === "style_imitation") {
    const payload = actionPayload?.imitationCreate;
    const title = requirePayloadText(payload?.title, pick(lang, "确认创建仿写缺少书名。", "The imitation confirmation is missing a title."));
    const storyIdea = requirePayloadText(payload?.storyIdea, pick(lang, "仿写需要一个原创故事方向。", "Style imitation requires an original story idea."));
    if (!payload?.source && !payload?.sources?.length && !payload?.referenceText?.trim() && !payload?.referencePath?.trim()) {
      throw new ApiError(400, "CONFIRMED_ACTION_PAYLOAD_INCOMPLETE", pick(lang, "仿写需要参考文本或上传文件。", "Style imitation requires reference text or an uploaded file."));
    }
    tool = createImitationBookTool(args.pipeline, args.root, {
      defaultSkills: mergeActivatedSkillGuidance(
        profileSkills("longform-novel"),
        namedSkills("inkos-imitation-writing"),
      ),
    });
    params = {
      ...payload,
      title,
      storyIdea,
      ...(payload.referenceText ? { referenceText: payload.referenceText } : {}),
      ...(payload.referencePath ? { referencePath: payload.referencePath } : {}),
      ...(payload.sourceName ? { sourceName: payload.sourceName } : {}),
      ...(payload.genre ? { genre: payload.genre } : {}),
      ...(payload.platform ? { platform: payload.platform } : {}),
      language: payload.language ?? lang,
      ...(payload.targetChapters ? { targetChapters: payload.targetChapters } : {}),
      ...(payload.chapterWordCount ? { chapterWordCount: payload.chapterWordCount } : {}),
    };
  } else if (args.requestedIntent === "play_start") {
    const payload = actionPayload?.playStart;
    const title = requirePayloadText(payload?.title, pick(lang, "确认启动互动世界缺少标题，请重新生成确认卡。", "The interactive world start confirmation is missing a title. Regenerate the confirmation card."));
    const fallbackScene = [payload?.premise, args.instruction].filter((part): part is string => typeof part === "string" && part.trim().length > 0).join("\n\n");
    const initialScene = payload?.initialScene?.trim() || fallbackScene.trim();
    const confirmedActionPayload: ActionPayload | undefined = actionPayload
      ? {
        ...actionPayload,
        playStart: {
          ...payload,
          title,
          ...(initialScene ? { initialScene } : {}),
        },
      }
      : undefined;
    tool = createPlayStartTool(args.pipeline, args.root, args.sessionId, args.playMode, {
      actionPayload: confirmedActionPayload,
      language: lang,
      defaultSkills: profileSkills("interactive-world"),
    });
    params = {
      title,
      ...(payload?.premise ? { premise: payload.premise } : {}),
      ...(payload?.worldContract ? { worldContract: payload.worldContract } : {}),
      ...(payload?.visualContract ? { visualContract: payload.visualContract } : {}),
      ...(payload?.mode ? { mode: payload.mode } : {}),
      ...(initialScene ? { initialScene } : {}),
      ...(payload?.suggestedActions ? { suggestedActions: payload.suggestedActions } : {}),
    };
  } else if (args.requestedIntent === "draft_structure") {
    const payload = actionPayload?.draftStructure;
    const projectId = payload?.projectId ?? args.bookId;
    if (!projectId) throw new ApiError(400, "INVALID_ID", "interactive-film action requires a project id (bookId)");
    const agentCtx = args.pipeline.createAgentContext("film-authoring", projectId);
    const deps = filmLLMDepsFromClient(agentCtx.client, agentCtx.model, {
      activatedSkills: () => profileSkills("interactive-film"),
    });
    tool = createDraftStructureTool(args.root, projectId, deps, lang);
    params = {
      instruction: payload?.instruction?.trim() || args.instruction,
    };
  } else if (args.requestedIntent === "connect_choice") {
    const payload = actionPayload?.connectChoice;
    if (!payload?.node) {
      throw new ApiError(400, "CONFIRMED_ACTION_PAYLOAD_INCOMPLETE", pick(lang, "确认连接选择缺少节点数据，请重新生成确认卡。", "The connect-choice confirmation is missing node data. Regenerate the confirmation card."));
    }
    const projectId = payload?.projectId ?? args.bookId;
    if (!projectId) throw new ApiError(400, "INVALID_ID", "interactive-film action requires a project id (bookId)");
    tool = createConnectChoiceTool(args.root, projectId);
    params = {
      node: payload.node,
    };
  } else if (args.requestedIntent === "remove_node") {
    const payload = actionPayload?.removeNode;
    if (!payload?.nodeId) {
      throw new ApiError(400, "CONFIRMED_ACTION_PAYLOAD_INCOMPLETE", pick(lang, "确认删除节点缺少 nodeId，请重新生成确认卡。", "The remove-node confirmation is missing a nodeId. Regenerate the confirmation card."));
    }
    const projectId = payload?.projectId ?? args.bookId;
    if (!projectId) throw new ApiError(400, "INVALID_ID", "interactive-film action requires a project id (bookId)");
    tool = createRemoveNodeTool(args.root, projectId);
    params = {
      nodeId: payload.nodeId,
    };
  } else {
    throw new ApiError(400, "UNSUPPORTED_CONFIRMED_ACTION", `Unsupported confirmed action: ${args.requestedIntent}`);
  }

  const binding = confirmedCapabilityBinding(args.requestedIntent);
  if (!binding) {
    throw new ApiError(400, "UNSUPPORTED_CONFIRMED_ACTION", `Unsupported confirmed action: ${args.requestedIntent}`);
  }
  const toolName = `${binding.capabilityId}__${binding.actionId}`;
  const exec: CollectedToolExec = {
    id,
    tool: toolName,
    label: resolveToolLabel(binding.actionId, undefined, lang),
    status: "running",
    args: params,
    stages: undefined,
    startedAt: Date.now(),
  };

  await args.onTaskChange(exec);
  broadcast("tool:start", {
    sessionId: args.streamSessionId,
    id,
    tool: toolName,
    args: params,
    stages: exec.stages?.map(stage => stage.label),
    background: true,
    ...(args.sourceRequestId ? { sourceRequestId: args.sourceRequestId } : {}),
  });

  try {
    const actionResult = await executeExplicitCapabilityTool({
      projectRoot: args.root,
      binding,
      tool,
      parameters: params,
      workId: args.bookId,
      authorRequest: args.instruction,
      episodeId: `episode-${id}`,
      conversationId: args.sessionId,
      signal: args.signal,
      onUpdate: (partialResult) => {
        const progress = toolResultText(partialResult, lang);
        if (progress) exec.logs = [...(exec.logs ?? []), progress].slice(-80);
        void args.onTaskChange(exec).catch(() => undefined);
      },
    });
    exec.status = "completed";
    exec.completedAt = Date.now();
    exec.result = actionResult.content ?? actionResult.summary;
    exec.details = {
      ...(actionResult.data && typeof actionResult.data === "object"
        ? actionResult.data as Record<string, unknown>
        : { actionResult: actionResult.data ?? actionResult }),
      requestedIntent: args.requestedIntent,
    };
    exec.stages = exec.stages?.map(stage => ({ ...stage, status: "completed" as const }));
    await args.onTaskChange(exec);
    const result = {
      content: [{ type: "text", text: exec.result }],
      details: exec.details,
      isError: false,
      harnessResult: actionResult,
    };
    broadcast("tool:end", {
      sessionId: args.streamSessionId,
      id,
      tool: toolName,
      result,
      details: exec.details,
      isError: false,
    });
    return { execution: exec, actionResult, binding };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const result = { content: [{ type: "text", text: message }] };
    exec.status = "error";
    exec.completedAt = Date.now();
    exec.error = message;
    await args.onTaskChange(exec);
    broadcast("tool:end", {
      sessionId: args.streamSessionId,
      id,
      tool: toolName,
      result,
      isError: true,
    });
    throw new ConfirmedActionExecutionError(message, exec, error);
  }
}

interface StudioBookListSummary {
  readonly id: string;
  readonly title: string;
  readonly genre: string;
  readonly status: string;
  readonly chaptersWritten: number;
  readonly [key: string]: unknown;
}

// --- Event bus for SSE ---

// R93/1734 号：SSE 全局单调序号——每帧 `id:` 与 anchor/gap 公告号同源。
// 进程内单调即可（跨重启由 task:snapshot / session replay 对齐）。
let sseEventSeq = 0;
type EventHandler = (event: string, data: unknown, seq: number) => void;
const subscribers = new Set<EventHandler>();
const bookCreateStatus = new Map<string, { status: "creating" | "error"; error?: string }>();
// 985 号：写入面有界（cap 64 最旧逐出，contextMeterRegistry/引擎侧 984 同族）
// ——成功终态已有 delete；error 终态此前无删除路径（读者 404 歧义消解走磁盘
// isBookFoundationComplete 兜底），逐出安全。
const BOOK_CREATE_STATUS_CAP = 64;
function setBookCreateStatus(
  bookId: string,
  status: { status: "creating" | "error"; error?: string },
): void {
  insertWithOldestEviction(bookCreateStatus, bookId, status, BOOK_CREATE_STATUS_CAP);
}

// ── R41/564 号（713 号回收）：会话 token 计量观测面（与 Rust agent_route
// context_meter_registry 同构）——sessionId → 末轮快照；cap 64 逐出最旧；
// 内存观测面，重启即清。
const CONTEXT_METER_REGISTRY_CAP = 64;
const contextMeterRegistry = new Map<string, TokenMeterSnapshot>();

function storeContextMeterSnapshot(sessionId: string, snapshot: TokenMeterSnapshot): void {
  // 985 号：内联逐出收敛到 bounded-map helper（语义与 713 号原形逐字等价
  // ——delete+超 cap 逐最旧+set；同文件双轨统一，bounded-map.test.ts 锁形）。
  insertWithOldestEviction(contextMeterRegistry, sessionId, snapshot, CONTEXT_METER_REGISTRY_CAP);
}

// 内存缓存：service -> 模型列表 + 更新时间戳；避免每次 sidebar 挂载时都打真实 LLM /models
const modelListCache = new Map<string, { models: Array<{ id: string; name: string }>; at: number }>();

interface ServiceConfigEntry {
  service: string;
  name?: string;
  baseUrl?: string;
  models?: string[];
  temperature?: number;
  /** 1666 号：服务级 maxTokens（Rust ServiceConfigEntry 持久化键——归一透传，防跨腿保存丢键）。 */
  maxTokens?: number;
  apiFormat?: LLMApiFormat;
  stream?: boolean;
  /** R55/1661 号：用量预算软顶（token/日、token/月；无=不限）。 */
  dailyTokenBudget?: number;
  monthlyTokenBudget?: number;
  /** 100% 发送前确认门（可关闭=仅告警；缺省开）。 */
  confirmAtBudget?: boolean;
  /** R79/1726 号：服务级在途上限（缺省不限——并发上限挂 AgentRouter）。 */
  maxInFlight?: number;
}

type LLMConfigSource = "env" | "studio";

interface EnvConfigSummary {
  detected: boolean;
  provider: string | null;
  service?: string | null;
  baseUrl: string | null;
  model: string | null;
  hasApiKey: boolean;
}

interface EnvConfigValues extends EnvConfigSummary {
  apiKey: string | null;
}

interface EnvConfigStatus {
  project: EnvConfigSummary;
  global: EnvConfigSummary;
  effectiveSource: "project" | "global" | null;
  runtimeUsesEnv: false;
}

interface ServiceProbeResult {
  ok: boolean;
  models: Array<{ id: string; name: string }>;
  selectedModel?: string;
  apiFormat?: LLMApiFormat;
  stream?: boolean;
  baseUrl?: string;
  modelsSource?: "api" | "fallback";
  error?: string;
}

function broadcast(event: string, data: unknown): void {
  sseEventSeq += 1;
  const seq = sseEventSeq;
  for (const handler of subscribers) {
    handler(event, data, seq);
  }
}

function deriveBookIdFromTitle(title: string): string {
  return title
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9\u4e00-\u9fff]/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 30);
}

async function completeBookExists(bookDir: string): Promise<boolean> {
  const { isBookFoundationComplete } = await import("@actalk/inkos-core");
  return isBookFoundationComplete(bookDir);
}

function resolveCreatedBookIdFromArgs(args?: Record<string, unknown>): string | null {
  if (!args) return null;
  if (typeof args.bookId === "string" && args.bookId.trim()) return args.bookId.trim();
  if (typeof args.title === "string" && args.title.trim()) {
    return deriveBookIdFromTitle(args.title) || null;
  }
  return null;
}

function resolveCreatedBookIdFromToolExecs(execs: ReadonlyArray<CollectedToolExec>): string | null {
  for (let i = execs.length - 1; i >= 0; i -= 1) {
    const exec = execs[i];
    if (exec.status !== "completed") continue;

    const details = exec.details as { kind?: unknown; bookId?: unknown } | undefined;
    if (details?.kind === "book_created" && typeof details.bookId === "string" && details.bookId.trim()) {
      return details.bookId.trim();
    }
  }
  return null;
}

function resolveCreatedBookIdFromDetails(details: Readonly<Record<string, unknown>> | undefined): string | null {
  if (details?.kind === "book_created" && typeof details.bookId === "string" && details.bookId.trim()) {
    return details.bookId.trim();
  }
  return null;
}

function resolveCreatedWorkIdFromToolExec(exec: CollectedToolExec): string | null {
  if (exec.status !== "completed" || !exec.details || typeof exec.details !== "object") return null;
  const details = exec.details as Record<string, unknown>;
  return typeof details.workId === "string" && details.workId.trim()
    ? details.workId.trim()
    : null;
}

async function loadStudioBookListSummary(
  state: StateManager,
  bookId: string,
): Promise<StudioBookListSummary> {
  const book = await state.loadBookConfig(bookId);
  const nextChapter = await state.getNextChapterNumber(bookId);
  return { ...book, chaptersWritten: nextChapter - 1 };
}

async function loadWorkIfExists(root: string, workId: string): Promise<WorkManifest | null> {
  try {
    return await loadWorkManifest(root, workId);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

function isCustomServiceId(serviceId: string): boolean {
  return serviceId === "custom" || serviceId.startsWith("custom:");
}

function serviceConfigKey(entry: ServiceConfigEntry): string {
  return entry.service === "custom" ? `custom:${entry.name ?? "Custom"}` : entry.service;
}

function normalizeServiceModelIds(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const seen = new Set<string>();
  const models: string[] = [];
  for (const item of value) {
    if (typeof item !== "string") continue;
    const model = item.trim();
    const key = model.toLowerCase();
    if (!model || seen.has(key) || !isTextChatModelId(model)) continue;
    seen.add(key);
    models.push(model);
  }
  return models;
}

function mergeServiceModelIds(...groups: ReadonlyArray<readonly string[] | undefined>): string[] {
  return normalizeServiceModelIds(groups.flatMap((group) => group ?? []));
}

/**
 * R55 预算软顶键归一——**四个归一分支共用的单源**（对象形态三分支 + 数组
 * 形态分支）。1666 号：数组形态分支此前漏透传预算键，数组形态配置在 Node 腿
 * 经任何「归一 → 落盘」路径（如 PUT /services/config）都会被静默抹掉
 * dailyTokenBudget 等设置。正整数才算已配置（0 / 负 / 小数 = 未设；Rust
 * `budget_field` 同款——Rust 此前 `as_u64` 放行 0，零预算会除零得 inf）。
 */
function budgetFieldsOf(value: Record<string, unknown>): Pick<ServiceConfigEntry, "dailyTokenBudget" | "monthlyTokenBudget" | "confirmAtBudget"> {
  return {
    ...(typeof value.dailyTokenBudget === "number" && Number.isInteger(value.dailyTokenBudget) && value.dailyTokenBudget > 0 ? { dailyTokenBudget: value.dailyTokenBudget } : {}),
    ...(typeof value.monthlyTokenBudget === "number" && Number.isInteger(value.monthlyTokenBudget) && value.monthlyTokenBudget > 0 ? { monthlyTokenBudget: value.monthlyTokenBudget } : {}),
    ...(typeof value.confirmAtBudget === "boolean" ? { confirmAtBudget: value.confirmAtBudget } : {}),
  };
}

/**
 * 服务级 `maxTokens` 归一透传（四分支共用单源）。1666 号：Rust
 * `ServiceConfigEntry` 会持久化该键；Node 腿归一若不带它，一次 PUT 就把它抹掉
 * （「归一不丢键」同族）。数值宽松——非法值由消费方忽略，不在归一层裁决。
 */
function maxTokensFieldOf(value: Record<string, unknown>): Pick<ServiceConfigEntry, "maxTokens"> {
  return typeof value.maxTokens === "number" ? { maxTokens: value.maxTokens } : {};
}

/**
 * R79/1726 号：服务级在途上限归一透传（四分支共用单源——「归一不丢键」同族，
 * Rust `ServiceConfigEntry` 持久化该键）。非法值由消费方钳制，不在归一层裁决。
 */
function maxInFlightFieldOf(value: Record<string, unknown>): Pick<ServiceConfigEntry, "maxInFlight"> {
  return typeof value.maxInFlight === "number" && Number.isInteger(value.maxInFlight) && value.maxInFlight >= 1
    ? { maxInFlight: value.maxInFlight }
    : {};
}

function normalizeServiceEntry(serviceId: string, value: Record<string, unknown>): ServiceConfigEntry {
  if (serviceId.startsWith("custom:")) {
    return {
      service: "custom",
      name: decodeURIComponent(serviceId.slice("custom:".length)),
      ...(typeof value.baseUrl === "string" && value.baseUrl.length > 0 ? { baseUrl: value.baseUrl } : {}),
      ...(Array.isArray(value.models) ? { models: normalizeServiceModelIds(value.models) } : {}),
      ...(typeof value.temperature === "number" ? { temperature: value.temperature } : {}),
      ...(isLLMApiFormat(value.apiFormat) ? { apiFormat: value.apiFormat } : {}),
      ...(typeof value.stream === "boolean" ? { stream: value.stream } : {}),
      ...budgetFieldsOf(value), ...maxTokensFieldOf(value), ...maxInFlightFieldOf(value),
    };
  }

  if (serviceId === "custom") {
    return {
      service: "custom",
      ...(typeof value.name === "string" && value.name.length > 0 ? { name: value.name } : {}),
      ...(typeof value.baseUrl === "string" && value.baseUrl.length > 0 ? { baseUrl: value.baseUrl } : {}),
      ...(Array.isArray(value.models) ? { models: normalizeServiceModelIds(value.models) } : {}),
      ...(typeof value.temperature === "number" ? { temperature: value.temperature } : {}),
      ...(isLLMApiFormat(value.apiFormat) ? { apiFormat: value.apiFormat } : {}),
      ...(typeof value.stream === "boolean" ? { stream: value.stream } : {}),
      ...budgetFieldsOf(value), ...maxTokensFieldOf(value), ...maxInFlightFieldOf(value),
    };
  }

  return {
    service: serviceId,
    // 1666 号：内置服务的自定义端点同样透传（Rust `ServiceConfigEntry::from_json`
    // / `to_json` 不分内置与 custom；数组形态分支与两个 custom 分支也带）——此前
    // 只有对象形态的内置分支漏了它：GET 归一后读面看不到，一次 PUT 就把它从盘上
    // 抹掉，顶层镜像随之回落到预设端点（「归一不丢键」同族）。
    ...(typeof value.baseUrl === "string" && value.baseUrl.length > 0 ? { baseUrl: value.baseUrl } : {}),
    ...(Array.isArray(value.models) ? { models: normalizeServiceModelIds(value.models) } : {}),
    ...(typeof value.temperature === "number" ? { temperature: value.temperature } : {}),
    ...(isLLMApiFormat(value.apiFormat) ? { apiFormat: value.apiFormat } : {}),
    ...(typeof value.stream === "boolean" ? { stream: value.stream } : {}),
    ...budgetFieldsOf(value), ...maxTokensFieldOf(value),
  };
}

function normalizeConfigSource(value: unknown): LLMConfigSource {
  return value === "studio" ? "studio" : "env";
}

function normalizeServiceConfig(raw: unknown): ServiceConfigEntry[] {
  if (Array.isArray(raw)) {
    return raw
      .filter((entry): entry is Record<string, unknown> => Boolean(entry) && typeof entry === "object")
      .map((entry) => ({
        service: typeof entry.service === "string" && entry.service.length > 0 ? entry.service : "custom",
        ...(typeof entry.name === "string" && entry.name.length > 0 ? { name: entry.name } : {}),
        ...(typeof entry.baseUrl === "string" && entry.baseUrl.length > 0 ? { baseUrl: entry.baseUrl } : {}),
        ...(Array.isArray(entry.models) ? { models: normalizeServiceModelIds(entry.models) } : {}),
        ...(typeof entry.temperature === "number" ? { temperature: entry.temperature } : {}),
        ...(isLLMApiFormat(entry.apiFormat) ? { apiFormat: entry.apiFormat } : {}),
        ...(typeof entry.stream === "boolean" ? { stream: entry.stream } : {}),
        // 1666 号：数组形态分支此前漏透传预算键（对象形态三分支与 Rust
        // from_json 都有）——数组形态配置在 Node 腿经任何「归一→落盘」路径
        // （如 PUT /services/config）会被静默抹掉 dailyTokenBudget 等设置。
        ...budgetFieldsOf(entry), ...maxTokensFieldOf(entry), ...maxInFlightFieldOf(entry),
      }));
  }

  if (raw && typeof raw === "object") {
    return Object.entries(raw as Record<string, unknown>)
      .filter(([, value]) => value && typeof value === "object")
      .map(([serviceId, value]) => normalizeServiceEntry(serviceId, value as Record<string, unknown>));
  }

  return [];
}

function mergeServiceConfig(existing: ServiceConfigEntry[], updates: ServiceConfigEntry[]): ServiceConfigEntry[] {
  const merged = new Map(existing.map((entry) => [serviceConfigKey(entry), entry]));
  for (const update of updates) {
    const key = serviceConfigKey(update);
    const previous = merged.get(key);
    merged.set(key, {
      ...previous,
      ...update,
      ...(update.models === undefined && previous?.models ? { models: previous.models } : {}),
    });
  }
  return [...merged.values()];
}

function appendModelToServiceCatalog(
  llm: Record<string, unknown>,
  serviceId: string | undefined,
  modelId: string,
): void {
  const trimmedService = serviceId?.trim() ?? "";
  const trimmedModel = modelId.trim();
  if (!trimmedService || !trimmedModel || !isTextChatModelId(trimmedModel)) return;

  const existing = normalizeServiceConfig(llm.services);
  const previous = existing.find((entry) => serviceConfigKey(entry) === trimmedService);
  const nextEntry: ServiceConfigEntry = previous
    ? { ...previous, models: mergeServiceModelIds(previous.models, [trimmedModel]) }
    : isCustomServiceId(trimmedService)
      ? {
          service: "custom",
          name: decodeURIComponent(trimmedService.slice("custom:".length)),
          models: [trimmedModel],
        }
      : { service: trimmedService, models: [trimmedModel] };

  llm.services = mergeServiceConfig(existing, [nextEntry]);
}

function normalizeCoverConfig(raw: unknown): { service: string; model: string; baseUrl?: string } | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const record = raw as Record<string, unknown>;
  const service = typeof record.service === "string" ? record.service : "";
  const preset = resolveCoverProviderPreset(service);
  if (!preset) return undefined;
  const requestedModel = typeof record.model === "string" ? record.model.trim() : "";
  const model = requestedModel && preset.models.includes(requestedModel)
    ? requestedModel
    : preset.defaultModel;
  const baseUrl = normalizeCoverBaseUrl(record.baseUrl);
  return {
    service: preset.service,
    model,
    ...(baseUrl ? { baseUrl } : {}),
  };
}

function syncTopLevelLlmMirror(llm: Record<string, unknown>): void {
  const selectedService = typeof llm.service === "string" ? llm.service : undefined;
  if (!selectedService) return;

  const services = normalizeServiceConfig(llm.services);
  const selectedEntry = services.find((entry) => serviceConfigKey(entry) === selectedService)
    ?? (!isCustomServiceId(selectedService) ? { service: selectedService } : undefined);
  if (!selectedEntry) return;

  const preset = resolveServicePreset(selectedEntry.service);
  llm.provider = resolveServiceProviderFamily(selectedEntry.service) ?? "openai";
  llm.baseUrl = selectedEntry.baseUrl ?? preset?.baseUrl ?? "";

  const defaultModel = typeof llm.defaultModel === "string" ? llm.defaultModel.trim() : "";
  if (defaultModel) llm.model = defaultModel;
  if (selectedEntry.temperature !== undefined) llm.temperature = selectedEntry.temperature;
  if (selectedEntry.apiFormat !== undefined) llm.apiFormat = selectedEntry.apiFormat;
  if (selectedEntry.stream !== undefined) llm.stream = selectedEntry.stream;
}

async function loadRawConfig(root: string): Promise<Record<string, unknown>> {
  const configPath = join(root, "inkos.json");
  const raw = await readFile(configPath, "utf-8");
  return JSON.parse(raw) as Record<string, unknown>;
}

/** inkos.json 已存在却不可用（读不出 / 无法解析 / 根不是对象）——写入点据此拒绝。 */
class RawConfigUnusable extends Error {
  constructor(readonly reason: "unreadable" | "not-json" | "not-object") {
    super(reason);
    this.name = "RawConfigUnusable";
  }
}

const RAW_CONFIG_REASONS = {
  unreadable: "it could not be read",
  "not-json": "it is not valid JSON",
  "not-object": "its root is not a JSON object",
} as const;

/** 配置不可用于写入 → 500 `PROJECT_CONFIG_INVALID`（与产品引擎 `config_refused` 同文）。 */
function configRefusal(reason: string): ApiError {
  return new ApiError(
    500,
    "PROJECT_CONFIG_INVALID",
    `Refusing to overwrite inkos.json: ${reason}. Fix or remove the file, then retry.`,
  );
}

function isJsonObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** 读 inkos.json：文件缺失 → `{}`；已存在却不可用 → 抛 `RawConfigUnusable`。 */
async function loadRawConfigObject(root: string): Promise<Record<string, unknown>> {
  let raw: string;
  try {
    raw = await readFile(join(root, "inkos.json"), "utf-8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException | null)?.code === "ENOENT") return {};
    throw new RawConfigUnusable("unreadable");
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new RawConfigUnusable("not-json");
  }
  // 数组 / 标量等合法 JSON 同样算「不可用」：往数组上挂键再序列化等于原样写回。
  if (!isJsonObject(parsed)) {
    throw new RawConfigUnusable("not-object");
  }
  return parsed;
}

/**
 * 配置文件状态契约（两个引擎同码同文；产品引擎侧 =
 * `engine-rs/tests/config_file_state_contract.rs`）：
 * - **文件缺失**：读面降级为「未配置」；写入即新建。
 * - **文件损坏**：读面同样降级；**写入一律拒绝**——500
 *   `PROJECT_CONFIG_INVALID`，文件逐字节不动。
 *
 * 读面用：缺失 / 损坏一律按空配置（产品引擎读面一直是这个口径；此前 Node 腿
 * 这几个读面在损坏时 500，两腿不一致）。诊断面由 `/doctor` 的 `inkosJson`
 * 报告文件不健康。
 */
async function loadRawConfigForRead(root: string): Promise<Record<string, unknown>> {
  return loadRawConfigObject(root).catch(() => ({}));
}

/**
 * 写入点用：文件缺失 → `{}`（写入即新建）；已存在却不可用 → 抛
 * `ApiError`，调用方经全局 onError 回 500 `PROJECT_CONFIG_INVALID`。
 *
 * 此前 Node 腿写入点直接 `readFile`：缺失时 500（而「保存配置」恰是能建出该
 * 文件的操作），损坏时裸 500。产品引擎那侧则更糟——把损坏文件当成空配置，
 * 随后整文件被覆盖（取证：损坏文件 + `PUT /services/config` → 200 + 43 字节
 * 新文件）。两腿统一为「读不出来就不写」。
 */
async function loadRawConfigForUpdate(root: string): Promise<Record<string, unknown>> {
  try {
    return await loadRawConfigObject(root);
  } catch (error) {
    if (error instanceof RawConfigUnusable) throw configRefusal(RAW_CONFIG_REASONS[error.reason]);
    throw error;
  }
}

/**
 * `/project` 族写入点用（错误经全局 onError 回）：合并目标必须是 JSON 对象。
 * 文件缺失 / 损坏仍是既有形态；根不是对象（数组、标量、`null`）按契约拒绝——
 * 数组根上挂键不会被 `JSON.stringify` 序列化，此前照常回 200 `{ok:true}` 却
 * 什么都没存（产品引擎同一请求 500）。
 */
async function loadRawConfigForObjectWrite(root: string): Promise<Record<string, unknown>> {
  const raw: unknown = await loadRawConfig(root);
  if (!isJsonObject(raw)) throw configRefusal(RAW_CONFIG_REASONS["not-object"]);
  return raw;
}

/**
 * 服务配置写入点落盘失败（读不出来就不写由 `loadRawConfigForUpdate` 负责，这里
 * 管写不进去）：500 平铺文案，与产品引擎同文。不包住的话是全局 onError 的
 * `INTERNAL_ERROR` 信封，两腿不同文。
 */
async function saveServiceConfig(c: Context, root: string, config: Record<string, unknown>): Promise<Response | null> {
  try {
    await saveRawConfig(root, config);
    return null;
  } catch {
    return c.json({ error: INKOS_JSON_SAVE_FAILED }, 500);
  }
}

/**
 * `/project` 族里两个自带 catch 的平铺错误端点（`PUT /project`、
 * `POST /project/language`）的稳定文案——与产品引擎同文。此前读失败走
 * `String(e)`：绝对路径（ENOENT）与 V8 解析器原文（SyntaxError）被原样回显，
 * 合并目标形态异常时回显 V8 的 TypeError 原话，两腿同一请求不同文。
 */
const INKOS_JSON_READ_FAILED = "inkos.json read failed";
const INKOS_JSON_SAVE_FAILED = "failed to save inkos.json";
const INKOS_LLM_NOT_OBJECT = "inkos.json llm section is not an object";

/**
 * 诊断面：inkos.json 存在且可解析为对象（与产品引擎 `inkos_json_healthy`
 * 同判据）。此前只看文件是否存在——损坏的配置在诊断页上显示为健康，而读面
 * 已降级、写入面全部拒绝。
 */
async function inkosJsonHealthy(root: string): Promise<boolean> {
  try {
    const parsed: unknown = JSON.parse(await readFile(join(root, "inkos.json"), "utf-8"));
    return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed);
  } catch {
    return false;
  }
}

/**
 * 落盘 inkos.json：原子替换写（临时文件落盘后 rename 就位，镜像产品引擎
 * `save_raw_config`）。此前是裸 `writeFile`——写到一半崩溃留下截断的文件，而
 * 损坏的配置会让之后的写入全部被拒（见上），只能手工修文件。
 */
async function saveRawConfig(root: string, config: Record<string, unknown>): Promise<void> {
  await writeTextAtomic(join(root, "inkos.json"), JSON.stringify(config, null, 2));
}

function unquoteEnvValue(value: string): string {
  const trimmed = value.trim();
  if ((trimmed.startsWith("\"") && trimmed.endsWith("\"")) || (trimmed.startsWith("'") && trimmed.endsWith("'"))) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

function toEnvConfigSummary(values: EnvConfigValues): EnvConfigSummary {
  return {
    detected: values.detected,
    provider: values.provider,
    service: values.service ?? null,
    baseUrl: values.baseUrl,
    model: values.model,
    hasApiKey: values.hasApiKey,
  };
}

async function readEnvConfigValues(path: string): Promise<EnvConfigValues> {
  try {
    const raw = await readFile(path, "utf-8");
    const values = new Map<string, string>();

    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith("#")) continue;
      const match = trimmed.match(/^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/);
      if (!match) continue;
      const [, key, value] = match;
      values.set(key, unquoteEnvValue(value));
    }

    const provider = values.get("INKOS_LLM_PROVIDER") ?? null;
    const service = values.get("INKOS_LLM_SERVICE") ?? null;
    const baseUrl = values.get("INKOS_LLM_BASE_URL") ?? null;
    const model = values.get("INKOS_LLM_MODEL") ?? null;
    const apiKey = values.get("INKOS_LLM_API_KEY") ?? "";
    const detected = Boolean(provider || service || baseUrl || model || apiKey);

    return {
      detected,
      provider,
      service,
      baseUrl,
      model,
      hasApiKey: apiKey.length > 0,
      apiKey: apiKey.length > 0 ? apiKey : null,
    };
  } catch {
    return {
      detected: false,
      provider: null,
      service: null,
      baseUrl: null,
      model: null,
      hasApiKey: false,
      apiKey: null,
    };
  }
}

async function readEnvConfigStatus(root: string): Promise<EnvConfigStatus> {
  const project = await readEnvConfigValues(join(root, ".env"));
  const global = await readEnvConfigValues(GLOBAL_ENV_PATH);
  return {
    project: toEnvConfigSummary(project),
    global: toEnvConfigSummary(global),
    effectiveSource: project.detected ? "project" : global.detected ? "global" : null,
    runtimeUsesEnv: false,
  };
}

async function readEffectiveEnvConfigValues(root: string): Promise<{ source: "project" | "global"; values: EnvConfigValues } | null> {
  const project = await readEnvConfigValues(join(root, ".env"));
  if (project.detected) return { source: "project", values: project };
  const global = await readEnvConfigValues(GLOBAL_ENV_PATH);
  if (global.detected) return { source: "global", values: global };
  return null;
}

async function resolveConfiguredServiceBaseUrl(root: string, serviceId: string, inlineBaseUrl?: string): Promise<string | undefined> {
  if (inlineBaseUrl?.trim()) return inlineBaseUrl.trim();

  if (!isCustomServiceId(serviceId)) {
    return resolveServicePreset(serviceId)?.baseUrl;
  }

  try {
    const config = await loadRawConfig(root);
    const services = normalizeServiceConfig((config.llm as Record<string, unknown> | undefined)?.services);
    const matched = services.find((entry) => serviceConfigKey(entry) === serviceId);
    return matched?.baseUrl;
  } catch {
    return undefined;
  }
}

async function resolveConfiguredServiceEntry(root: string, serviceId: string): Promise<ServiceConfigEntry | undefined> {
  try {
    const config = await loadRawConfig(root);
    const services = normalizeServiceConfig((config.llm as Record<string, unknown> | undefined)?.services);
    return services.find((entry) => serviceConfigKey(entry) === serviceId);
  } catch {
    return undefined;
  }
}

function buildProbePlans(
  preferredApiFormat: LLMApiFormat | undefined,
  preferredStream: boolean | undefined,
): Array<{ apiFormat: LLMApiFormat; stream: boolean }> {
  const candidates: Array<{ apiFormat: LLMApiFormat; stream: boolean }> = [];
  const seen = new Set<string>();
  const push = (apiFormat: LLMApiFormat, stream: boolean) => {
    const key = `${apiFormat}:${stream ? "1" : "0"}`;
    if (seen.has(key)) return;
    seen.add(key);
    candidates.push({ apiFormat, stream });
  };

  if (preferredApiFormat) {
    push(preferredApiFormat, preferredStream ?? false);
    if (preferredStream) push(preferredApiFormat, false);
    return candidates;
  }

  push("chat", false);
  push("responses", false);
  return candidates;
}

function buildModelCandidates(args: {
  preferredModel?: string;
  configModel?: string;
  envModel?: string | null;
  discoveredModels: Array<{ id: string; name: string }>;
  includeGenericFallbacks?: boolean;
}): string[] {
  const seen = new Set<string>();
  const candidates: string[] = [];
  const push = (value: string | null | undefined) => {
    if (!value || value.trim().length === 0) return;
    const id = value.trim();
    if (seen.has(id)) return;
    seen.add(id);
    candidates.push(id);
  };

  push(args.preferredModel);
  push(args.configModel);
  push(args.envModel ?? undefined);
  for (const model of args.discoveredModels.slice(0, MAX_DISCOVERED_MODELS_TO_PING)) push(model.id);
  if (args.includeGenericFallbacks === false) return candidates;
  for (const fallback of [
    "gpt-5.4",
    "gpt-4o",
    "claude-sonnet-4-6",
    "MiniMax-M2.7",
    "kimi-k2.5",
  ].slice(0, MAX_GENERIC_FALLBACK_MODELS_TO_PING)) {
    push(fallback);
  }
  return candidates;
}

function yamlScalar(value: unknown): string {
  return JSON.stringify(String(value ?? ""));
}

function radarTimestampForFilename(value: string | undefined): string {
  const date = value ? new Date(value) : new Date();
  const safeDate = Number.isNaN(date.getTime()) ? new Date() : date;
  return safeDate.toISOString().replace(/[:.]/g, "-");
}

async function saveRadarScan(root: string, result: unknown): Promise<string> {
  const radarDir = join(root, "radar");
  await mkdir(radarDir, { recursive: true });
  const timestamp = typeof result === "object" && result !== null && "timestamp" in result
    ? String((result as { timestamp?: unknown }).timestamp ?? "")
    : "";
  const fileName = `scan-${radarTimestampForFilename(timestamp)}.json`;
  const filePath = join(radarDir, fileName);
  await writeFile(filePath, JSON.stringify(result, null, 2), "utf-8");
  return filePath;
}

async function loadRadarHistory(root: string): Promise<Array<{
  readonly file: string;
  readonly timestamp: string;
  readonly marketSummary: string;
  readonly summaryPreview: string;
  readonly result: unknown;
}>> {
  const radarDir = join(root, "radar");
  let files: string[] = [];
  try {
    files = await readdir(radarDir);
  } catch {
    return [];
  }

  const scans = await Promise.all(
    files
      .filter((file) => /^scan-.+\.json$/.test(file))
      .map(async (file) => {
        try {
          const raw = await readFile(join(radarDir, file), "utf-8");
          const result = JSON.parse(raw) as { timestamp?: unknown; marketSummary?: unknown };
          const timestamp = typeof result.timestamp === "string"
            ? result.timestamp
            : file.replace(/^scan-/, "").replace(/\.json$/, "");
          const marketSummary = typeof result.marketSummary === "string" ? result.marketSummary : "";
          return {
            file,
            timestamp,
            marketSummary,
            summaryPreview: marketSummary.slice(0, 100),
            result,
          };
        } catch {
          return null;
        }
      }),
  );

  return scans
    .filter((item): item is NonNullable<typeof item> => item !== null)
    // 1684 号：码点降序（Rust ops_routes `b.cmp(a)` 字节序同口径；localeCompare
    // 连 ASCII 大小写都与码点序不同）。
    .sort((a, b) => compareByCodePoint(b.file, a.file));
}

function fallbackTextModelsForEndpoint(
  endpoint: ReturnType<typeof getAllEndpoints>[number] | undefined,
): Array<{ id: string; name: string }> {
  const endpointModels = endpoint?.models
    .filter((model) => model.enabled !== false)
    .filter((model) => isTextChatModelId(model.id))
    .map((model) => ({ id: model.id, name: model.id }))
    ?? [];
  return endpointModels;
}

function shouldTrustStaticModelsWhenLiveListUnavailable(endpoint: ReturnType<typeof getAllEndpoints>[number] | undefined): boolean {
  return endpoint?.group === "aggregator";
}

async function withTimeout<T>(promise: Promise<T>, timeoutMs: number, label: string, lang: StudioLanguage = "zh"): Promise<T> {
  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timeout = setTimeout(
          () => reject(new Error(pick(lang, `${label} 超时（${timeoutMs}ms）`, `${label} timed out (${timeoutMs}ms)`))),
          timeoutMs,
        );
      }),
    ]);
  } finally {
    if (timeout) clearTimeout(timeout);
  }
}

function formatServiceProbeError(args: {
  readonly service: string;
  readonly label?: string;
  readonly baseUrl: string;
  readonly model?: string;
  readonly apiFormat?: LLMApiFormat;
  readonly stream?: boolean;
  readonly error: string;
  readonly language?: StudioLanguage;
}): string {
  const lang = args.language ?? "zh";
  const rawDetail = args.error
    .replace(/\n\s*\(baseUrl:[\s\S]*?\)$/m, "")
    .trim();
  // 1006 号：provider.ts 诊断块 EN 基准化后解析标记转「Upstream details: 」，
  // 保留 zh 旧标记识别（旧快照/旧日志数据兼容）。
  const upstreamDetail = rawDetail.includes("Upstream details: ") || rawDetail.includes("上游详情：")
    ? rawDetail
    : "";
  const protocol = args.apiFormat === "anthropic"
    ? "Anthropic Messages"
    : args.apiFormat === "responses"
      ? "Responses"
      : "Chat / Completions";
  const streamSuffix = typeof args.stream === "boolean"
    ? pick(lang, `，${args.stream ? "流式" : "非流式"}`, `, ${args.stream ? "streaming" : "non-streaming"}`)
    : "";
  const context = [
    pick(lang, `服务商：${args.label ?? args.service}`, `Service: ${args.label ?? args.service}`),
    pick(lang, `测试模型：${args.model ?? "未确定"}`, `Test model: ${args.model ?? "undetermined"}`),
    pick(lang, `协议：${protocol}${streamSuffix}`, `Protocol: ${protocol}${streamSuffix}`),
    pick(lang, `Base URL：${args.baseUrl}`, `Base URL: ${args.baseUrl}`),
  ].join("\n");
  const upstreamPrefix = (detail: string): string =>
    pick(lang, `\n上游返回：${detail}`, `\nUpstream response: ${detail}`);

  if (args.service === "google") {
    return [
      pick(lang, "Google Gemini 测试连接失败。", "Google Gemini connection test failed."),
      context,
      "",
      pick(lang, "请优先检查：", "Check these first:"),
      pick(
        lang,
        "1. API Key 是否来自 Google AI Studio 的 Gemini API key，而不是 OAuth、Vertex AI 或其它 Google 服务凭据。",
        "1. The API Key is a Gemini API key from Google AI Studio, not an OAuth, Vertex AI, or other Google service credential.",
      ),
      pick(
        lang,
        "2. 该 key 所属项目是否已启用 Gemini API，并且没有被限制到其它 API、来源或服务。",
        "2. The key's project has the Gemini API enabled and is not restricted to other APIs, origins, or services.",
      ),
      pick(
        lang,
        "3. 当前地区/账号是否允许访问 Gemini API。",
        "3. Your region/account is allowed to access the Gemini API.",
      ),
      pick(
        lang,
        "4. 如果 key 曾经泄露，请在 AI Studio 重新生成后再保存。",
        "4. If the key was ever leaked, regenerate it in AI Studio before saving.",
      ),
      upstreamDetail ? upstreamPrefix(upstreamDetail) : "",
    ].filter(Boolean).join("\n");
  }

  if (args.service === "moonshot" || args.service === "kimiCodingPlan" || args.service === "kimicode") {
    return [
      pick(lang, `${args.label ?? args.service} 测试连接失败。`, `${args.label ?? args.service} connection test failed.`),
      context,
      "",
      pick(
        lang,
        "请优先检查模型是否可用，以及 kimi-k2.x 这类模型是否需要 temperature=1。",
        "Check first whether the model is available, and whether models like kimi-k2.x require temperature=1.",
      ),
      rawDetail ? upstreamPrefix(rawDetail) : "",
    ].filter(Boolean).join("\n");
  }

  return [
    pick(lang, `${args.label ?? args.service} 测试连接失败。`, `${args.label ?? args.service} connection test failed.`),
    context,
    "",
    pick(
      lang,
      "请检查 API Key、模型可用性、账号额度，以及协议类型是否匹配该服务商。",
      "Check the API Key, model availability, account quota, and whether the protocol type matches this service.",
    ),
    rawDetail ? upstreamPrefix(rawDetail) : "",
  ].filter(Boolean).join("\n");
}

async function fetchModelsFromServiceBaseUrl(
  serviceId: string,
  baseUrl: string,
  apiKey: string,
  proxyUrl?: string,
  lang: StudioLanguage = "zh",
): Promise<{ models: Array<{ id: string; name: string }>; error?: string; authFailed?: boolean }> {
  const endpoint = isCustomServiceId(serviceId)
    ? undefined
    : getAllEndpoints().find((ep) => ep.id === serviceId);
  const modelsBaseUrl = isCustomServiceId(serviceId)
    ? baseUrl
    : endpoint?.modelsBaseUrl ?? (endpoint ? baseUrl : resolveServiceModelsBaseUrl(serviceId) ?? baseUrl);
  const modelsUrl = modelsBaseUrl.replace(/\/$/, "") + "/models";
  try {
    const res = await fetchWithProxy(modelsUrl, {
      headers: buildBearerAuthHeaders(apiKey, lang),
      signal: AbortSignal.timeout(SERVICE_MODELS_PROBE_TIMEOUT_MS),
    }, proxyUrl);
    if (!res.ok) {
      const body = await res.text().catch(() => "");
      return {
        models: [],
        error: pick(
          lang,
          `服务商返回 ${res.status}: ${body}`,
          `Service returned ${res.status}: ${body}`,
        ),
        authFailed: res.status === 401 || res.status === 403,
      };
    }
    const json = await res.json() as { data?: Array<{ id: string }> };
    return {
      models: (json.data ?? []).map((m) => ({ id: m.id, name: m.id })),
    };
  } catch (error) {
    return {
      models: [],
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

function buildBearerAuthHeaders(apiKey: string | undefined, lang: StudioLanguage = "zh"): Record<string, string> {
  const trimmed = apiKey?.trim() ?? "";
  if (!trimmed) return {};
  if (!/^[\x20-\x7e]+$/.test(trimmed)) {
    throw new Error(pick(
      lang,
      "API Key 只能包含英文、数字和常见 ASCII 符号，请检查是否误粘贴了中文说明。",
      "API Key may only contain ASCII letters, digits, and common symbols. Check whether you pasted explanatory text by mistake.",
    ));
  }
  return { Authorization: `Bearer ${trimmed}` };
}

async function probeServiceCapabilities(args: {
  root: string;
  service: string;
  apiKey: string;
  baseUrl: string;
  preferredApiFormat?: LLMApiFormat;
  preferredStream?: boolean;
  preferredModel?: string;
  proxyUrl?: string;
  language?: StudioLanguage;
}): Promise<ServiceProbeResult> {
  const lang = args.language ?? "zh";
  const rawConfig = await loadRawConfig(args.root).catch(() => ({} as Record<string, unknown>));
  const llm = (rawConfig.llm as Record<string, unknown> | undefined) ?? {};
  const envConfig = await readEnvConfigStatus(args.root);
  const envModel = envConfig.effectiveSource === "project"
    ? envConfig.project.model
    : envConfig.effectiveSource === "global"
      ? envConfig.global.model
      : null;

  const baseService = isCustomServiceId(args.service) ? "custom" : args.service;
  const modelsResponse = await fetchModelsFromServiceBaseUrl(baseService, args.baseUrl, args.apiKey, args.proxyUrl, lang);
  if (modelsResponse.authFailed) {
    return {
      ok: false,
      models: [],
      error: modelsResponse.error ?? pick(
        lang,
        "API Key 无效或无权访问模型列表。",
        "API Key is invalid or has no access to the model list.",
      ),
    };
  }
  const discoveredModels = modelsResponse.models;
  const endpoint = getAllEndpoints().find((ep) => ep.id === baseService);
  const preset = resolveServicePreset(baseService);
  const discoveredFirstModel =
    discoveredModels.find((model) => isTextChatModelId(model.id))?.id
    ?? discoveredModels[0]?.id;
  if (discoveredModels.length > 0) {
    if (!discoveredFirstModel || !isTextChatModelId(discoveredFirstModel)) {
      return {
        ok: false,
        models: discoveredModels,
        error: pick(
          lang,
          "模型列表可访问，但没有发现可用于文本对话的模型。",
          "The model list is reachable, but no model usable for text chat was found.",
        ),
      };
    }
    return {
      ok: true,
      models: discoveredModels,
      selectedModel: discoveredFirstModel,
      apiFormat: args.preferredApiFormat ?? "chat",
      stream: args.preferredStream ?? false,
      baseUrl: args.baseUrl,
      modelsSource: "api",
    };
  }
  if (shouldTrustStaticModelsWhenLiveListUnavailable(endpoint)) {
    const models = fallbackTextModelsForEndpoint(endpoint);
    const selectedModel =
      endpoint?.checkModel && models.some((model) => model.id === endpoint.checkModel)
        ? endpoint.checkModel
        : models[0]?.id;
    if (selectedModel) {
      return {
        ok: true,
        models,
        selectedModel,
        apiFormat: args.preferredApiFormat ?? "chat",
        stream: args.preferredStream ?? false,
        baseUrl: args.baseUrl,
        modelsSource: "fallback",
      };
    }
  }
  // Prefer live /models results; if unavailable, probe with the service's own check model before global defaults.
  const serviceFirstModel =
    endpoint?.checkModel
    ?? endpoint?.models.find((model) => model.enabled !== false)?.id;
  const useDynamicLocalModels = baseService === "ollama" || baseService === "lmstudio";
  const useEndpointCheckModel = !useDynamicLocalModels
    && !isCustomServiceId(args.service)
    && discoveredModels.length === 0
    && Boolean(endpoint?.checkModel);
  const configService = typeof llm.service === "string" ? llm.service : undefined;
  const configModel = !useEndpointCheckModel && configService === args.service
    ? typeof llm.defaultModel === "string"
      ? llm.defaultModel
      : typeof llm.model === "string"
        ? llm.model
        : undefined
    : undefined;
  const useCustomFallbacks = false;
  const modelCandidates = buildModelCandidates({
    preferredModel: args.preferredModel ?? serviceFirstModel,
    configModel,
    envModel: useCustomFallbacks ? envModel : undefined,
    discoveredModels: useEndpointCheckModel ? [] : discoveredModels,
    includeGenericFallbacks: useCustomFallbacks,
  });

  if (modelCandidates.length === 0) {
    return {
      ok: false,
      models: [],
      error: pick(
        lang,
        "无法自动确定模型，请先填写可用模型或提供支持 /models 的服务端点。",
        "Could not determine a model automatically. Fill in an available model first, or provide a service endpoint that supports /models.",
      ),
    };
  }

  let lastError = modelsResponse.error ?? pick(lang, "自动探测失败", "Automatic probing failed");

  for (const model of modelCandidates) {
    for (const plan of buildProbePlans(args.preferredApiFormat, args.preferredStream)) {
      const client = createLLMClient({
        provider: resolveServiceProviderFamily(baseService) ?? "openai",
        service: baseService,
        configSource: "studio",
        baseUrl: args.baseUrl,
        apiKey: args.apiKey.trim(),
        model,

        thinkingBudget: 0,
        proxyUrl: args.proxyUrl,
        apiFormat: plan.apiFormat,
        stream: plan.stream,
      } as ProjectConfig["llm"]);

      try {
        await withTimeout(
          // A connectivity probe wants a fast pass/fail — never the transient
          // retry+backoff, which would multiply the time when the upstream is
          // rate-limiting (and make the diagnostics page hang).
          chatCompletion(client, model, [{ role: "user", content: "Reply with OK only." }], { maxTokens: 16, retry: false, agentLabel: "service-probe" }),
          SERVICE_CHAT_PROBE_TIMEOUT_MS,
          "service connection test",
          lang,
        );
        const models = discoveredModels.length > 0
          ? discoveredModels
          : fallbackTextModelsForEndpoint(endpoint);
        return {
          ok: true,
          models: models.length > 0 ? models : [{ id: model, name: model }],
          selectedModel: model,
          apiFormat: plan.apiFormat,
          stream: plan.stream,
          baseUrl: args.baseUrl,
          modelsSource: discoveredModels.length > 0 ? "api" : "fallback",
        };
      } catch (error) {
        lastError = formatServiceProbeError({
          service: baseService,
          label: endpoint?.label ?? preset?.label,
          baseUrl: args.baseUrl,
          model,
          apiFormat: plan.apiFormat,
          stream: plan.stream,
          error: error instanceof Error ? error.message : String(error),
          language: lang,
        });
      }
    }
  }

  return {
    ok: false,
    models: discoveredModels,
    error: lastError,
  };
}

// --- Server factory ---

export function createStudioServer(initialConfig: ProjectConfig, root: string, overrides: { readonly nodeImageGenerator?: NodeImageDeps; readonly hostname?: string; readonly allowedOrigins?: readonly string[] } = {}) {
  const app = new Hono();
  const state = new StateManager(root);
  const recoveryStore = new CreativeEpisodeStore(join(root, ".inkos", "harness.sqlite"));
  try {
    const recovered = recoveryStore.recoverInterruptedEpisodes();
    if (recovered > 0) {
      console.warn(`[studio] Recovered ${recovered} interrupted creative episode${recovered === 1 ? "" : "s"}.`);
    }
  } finally {
    recoveryStore.close();
  }
  let cachedConfig = initialConfig;
  const activeConfirmedTasks = new Map<string, AbortController>();
  // HTTP connectivity is not execution state. Retain the current chat request
  // until its handler finishes so refresh/reconnect can observe and stop it.
  const chatRequests = new Map<string, {
    snapshot: import("../shared/session-request.js").StudioChatRequestSnapshot;
    controller: AbortController;
  }>();
  const chatRequestStore = new ChatRequestStore(root);
  const loadChatRequest = async (sessionId: string) => {
    const live = chatRequests.get(sessionId);
    if (live) return live.snapshot;
    const saved = await chatRequestStore.load(sessionId);
    // Recheck after I/O: a new request may have acquired the session meanwhile.
    if (chatRequests.has(sessionId)) return chatRequests.get(sessionId)!.snapshot;
    if (!saved || saved.status !== "running") return saved;
    return { ...saved, status: "failed" as const, error: {
      code: "CHAT_REQUEST_INTERRUPTED",
      message: "Studio restarted before this request finished. Continue from the saved results.",
    } };
  };
  // 确认式生产任务的单任务名额（sessionId → taskId）。原来的检查是"await 读快照
  // → 之后才 set controller"的 check-then-act：两个并发确认请求都能通过检查，
  // 双任务同时启动、快照互相覆盖。这里在任何 await 之前同步占位，占位失败的
  // 请求直接 409；任务结束（成功/失败）后在 finally 释放。
  // 值记 taskId：controller 注册与首次快照持久化之间有多个 await 间隙，删除/
  // 中止在这个窗口内从磁盘读不到快照，必须先经内存 sessionId → taskId →
  // controller 找到刚启动的任务。
  const reservedProductionSessions = new Map<string, string>();
  // 已删除会话的 sessionId：删除会话时中止其生产任务，任务随后的错误持久化
  // 不能把快照文件重新写回来（给已删除的会话"还魂"）。同名会话重新创建时移除标记。
  const deletedSessionIds = new Set<string>();

  // 已删除会话不再追加 transcript 消息：appendManualSessionMessages 底层的
  // appendTranscriptEvents 是 mkdir + appendFile，会把已删除会话的 sessions
  // 目录条目和 transcript 文件重建出来（任务成功/失败的收尾追加正好落在删除
  // 之后）。所有手动追加统一走这个守卫。
  const appendSessionMessagesUnlessDeleted: typeof appendManualSessionMessages = async (
    projectRoot,
    sessionId,
    messages,
    input,
    options,
  ) => {
    if (deletedSessionIds.has(sessionId)) return;
    await appendManualSessionMessages(projectRoot, sessionId, messages, input, options);
  };

  const persistConfirmedTask = async (
    sessionId: string,
    requestedIntent: RequestedIntent,
    exec: CollectedToolExec,
    sourceRequestId?: string,
  ): Promise<void> => {
    if (deletedSessionIds.has(sessionId)) return;
    const snapshot: StudioTaskSnapshot = {
      version: 1,
      sessionId,
      ...(sourceRequestId ? { sourceRequestId } : {}),
      requestedIntent,
      updatedAt: Date.now(),
      execution: {
        ...exec,
        ...(exec.stages ? { stages: exec.stages.map((stage) => ({ ...stage })) } : {}),
        ...(exec.logs ? { logs: [...exec.logs] } : {}),
      },
    };
    await saveStudioTaskSnapshot(root, snapshot);
  };

  const loadReconciledTaskSnapshot = async (sessionId: string): Promise<StudioTaskSnapshot | null> => {
    const task = await loadStudioTaskSnapshot(root, sessionId);
    if (!task) return null;
    const running = task.execution.status === "running" || task.execution.status === "processing";
    if (!running || activeConfirmedTasks.has(task.execution.id)) return task;
    // running 快照但本进程没有对应的 AbortController，只可能是任务运行期间
    // server 进程退出过（正常流程里 controller 先于首次持久化进入 Map、晚于
    // 终态持久化删除）。任务本体已随旧进程消失，这里把快照改写为终态并保存，
    // 否则前端每次刷新都会恢复出一个永远运行中的任务卡，停止按钮也无法终结它。
    const lang = await currentProjectLanguage();
    const completedAt = Date.now();
    const reconciled: StudioTaskSnapshot = {
      ...task,
      updatedAt: completedAt,
      execution: {
        ...task.execution,
        status: "error",
        error: pick(
          lang,
          "任务已中断：Studio 服务在任务运行期间重启，任务未能继续。请重新发起。",
          "Task interrupted: the Studio server restarted while this task was running. Please start it again.",
        ),
        completedAt,
      },
    };
    await saveStudioTaskSnapshot(root, reconciled);
    return reconciled;
  };

  // 判断"该会话是否真有生产任务在跑"的唯一入口：
  // 对账后的快照是 running/processing，且本进程还持有对应的 AbortController。
  const findActiveRunningTask = async (sessionId: string): Promise<StudioTaskSnapshot | null> => {
    const task = await loadReconciledTaskSnapshot(sessionId);
    if (!task) return null;
    const running = task.execution.status === "running" || task.execution.status === "processing";
    return running && activeConfirmedTasks.has(task.execution.id) ? task : null;
  };

  // 找该会话正在运行的任务控制器：优先查内存（预留表 sessionId → taskId →
  // controller），磁盘快照只作回退。controller 注册与首次快照持久化之间有多个
  // await 间隙，窗口内删除/中止只靠磁盘快照会漏掉刚启动的任务。
  const findRunningTaskController = async (sessionId: string): Promise<AbortController | undefined> => {
    const reservedTaskId = reservedProductionSessions.get(sessionId);
    const reserved = reservedTaskId ? activeConfirmedTasks.get(reservedTaskId) : undefined;
    if (reserved) return reserved;
    const task = await loadReconciledTaskSnapshot(sessionId);
    return task ? activeConfirmedTasks.get(task.execution.id) : undefined;
  };

  const loopbackHosts = new Set(["localhost", "127.0.0.1", "::1", "[::1]"]);
  const bindHostname = overrides.hostname?.trim().toLowerCase() || "127.0.0.1";
  const allowedOrigins = new Set((overrides.allowedOrigins ?? []).map(origin => new URL(origin).origin));
  const allowedHosts = new Set([...loopbackHosts, ...[...allowedOrigins].map(origin => new URL(origin).hostname)]);
  // R94 批二/1732 号：X-Request-Id 请求关联号——生成/透传+响应头回显+异常
  // 请求日志行（Rust 腿 request_id_middleware 同语义镜像；施工图 R94 §3.3）。
  // - 透传裁决：请求头为非空且 ≤128 字符可见 ASCII（0x21-0x7E）时原样透传，
  //   否则生成 randomUUID——控制字符/超长值回显进日志是日志伪造注入面。
  // - 挂最外（loopback 守卫之前）：403/500 拒收路径也有关联号可查。
  // - after-next 回显必须走 1455/1456 三步形态（固化 body→重建 Response）——
  //   after-next 直接 set 头在 @hono/node-server 下对「无 Origin+裸 Response」
  //   组合静默失效。X-Request-Id 无端点自设形态，无需摘旧键。
  // - 异常（非 2xx/3xx）一行 warn，统一字段=时间/级别/部件/请求关联号/
  //   method/path/status/durationMs——三份日志按关联号归并时间线
  //   （docs/TROUBLESHOOTING「日志合并时间线（lnav）」节）。200 面不记访问
  //   日志：轮询噪声 + SSE 长连接恒 200 会把 duration 误报成天级。
  // - 失败行是**单行 JSON**（1737 号）：`console.warn(label, object)` 的
  //   util.inspect 输出每个字段各占一行，按关联号 grep 只能命中
  //   `requestId: 'x',` 一行、看不到 status/path；单行 JSON 才 grep/lnav 可用。
  const REQUEST_ID_HEADER = "X-Request-Id";
  const isValidRequestId = (value: string): boolean =>
    value.length > 0 && value.length <= 128 && /^[\x21-\x7e]+$/.test(value);
  app.use("/*", async (c, next) => {
    const passed = c.req.header(REQUEST_ID_HEADER);
    const requestId = passed && isValidRequestId(passed) ? passed : randomUUID();
    const startedAt = Date.now();
    await next();
    const res = c.res;
    const status = res.status;
    if (!(status >= 200 && status < 400)) {
      const failureLog = {
        component: "studio",
        requestId,
        method: c.req.method,
        path: new URL(c.req.url).pathname,
        status,
        durationMs: Date.now() - startedAt,
      };
      console.warn(`[studio] request failed ${JSON.stringify(failureLog)}`);
    }
    const headers = new Headers(res.headers);
    headers.set(REQUEST_ID_HEADER, requestId);
    const body = res.body;
    c.res = new Response(body, { status, statusText: res.statusText, headers });
  });
  app.use("/*", async (c, next) => {
    const url = new URL(c.req.url);
    // A loopback listener must not become an API for an arbitrary DNS name.
    // Explicit network binding retains its configured network scope.
    if (loopbackHosts.has(bindHostname) && !allowedHosts.has(url.hostname)) {
      throw new ApiError(403, "STUDIO_HOST_FORBIDDEN", "This host is not allowed for the local Studio server.");
    }
    const origin = c.req.header("Origin");
    if (origin && origin !== url.origin && !allowedOrigins.has(origin)) {
      // W-A4a（173 号）：回环 Origin 放行——vite dev（localhost:5173/4567）
      // → studio API 跨口为本地双工具链合法形态（Rust 腿同语义，duel
      // bin_process_static_face 回环反射断言）。上游 2.0 重铺时该分支遗失，
      // 1662 号 duel 真跑逼出、1663 号随端点族回座。
      let originHostname = "";
      try {
        originHostname = new URL(origin).hostname;
      } catch {
        // 非 URL 形态 Origin 维持拒绝。
      }
      if (!loopbackHosts.has(originHostname)) {
        throw new ApiError(403, "STUDIO_ORIGIN_FORBIDDEN", "This browser origin is not allowed to access Studio.");
      }
    }
    await next();
  });
  // Only origins admitted above receive CORS headers; rejected requests never
  // reach readers, mutations or preflight handling.
  app.use("/*", cors({ origin: origin => origin || undefined }));

  // 445 号 TS 对称：API 响应统一 no-store——读取/遥测面（run-log 等）响应缺
  // 缓存头时，浏览器启发式缓存会把跨会话的陈旧响应当新鲜用（Rust 腿实测
  // RunLogPanel 间歇消失机制）。Rust 腿 api_no_store 中间件（engine-rs
  // server/mod.rs）行为级对称：覆盖语义（端点自设同值被覆盖无害，如
  // project/files 单点），assets 面不盖（内容寻址可长缓存）。
  // 实现形态注记（1455 活体定案）：after-next 直接 `c.res.headers.set`
  // 在 @hono/node-server 下对「无 Origin 请求 + 裸 new Response 端点」组合
  // 静默失效（cors 中间件 before-next 的 c.res getter 副作用竞态）——单测
  // app.request 绿而真 HTTP 丢。重建 Response（换对象身份）是全组合可靠形，
  // 四案例矩阵（origin 有无 × c.json/裸 Response）实证。
  // 1456 补洞（SSE 形态）：重建形仍盖不住 streamSSE——helper 自设
  // `Cache-Control: no-cache`，而 @hono/node-server 的 Response2 `body`
  // getter 会丢弃头缓存快照并按 #init 原始头重建，Hono `set res` 又用旧
  // 响应头逐键回写覆盖新响应——旧值 no-cache 恰把 no-store 盖回。修复=
  // 顺序敏感三步：①先固化 body（此后旧响应的头操作落在重建后的实例上）；
  // ②从旧响应摘除该键（回写链无旧值可写）；③再重建。端点自设同值
  // （project/files 单点）走早退零开销。
  app.use("/api/v1/*", async (c, next) => {
    await next();
    const res = c.res;
    if (res.headers.get("Cache-Control") === "no-store") return;
    const body = res.body;
    res.headers.delete("Cache-Control");
    const headers = new Headers(res.headers);
    headers.set("Cache-Control", "no-store");
    c.res = new Response(body, { status: res.status, statusText: res.statusText, headers });
  });

  // Structured error handler — ApiError returns typed JSON, others return 500
  app.onError((error, c) => {
    if (error instanceof ApiError) {
      return c.json({ error: { code: error.code, message: error.message } }, error.status as 400);
    }
    const llmConfigFailure = llmConfigResponse(c, error);
    if (llmConfigFailure) return llmConfigFailure;
    console.error("[studio] Unexpected server error", { method: c.req.method, path: new URL(c.req.url).pathname, aborted: c.req.raw.signal.aborted }, error);
    return c.json(
      { error: { code: "INTERNAL_ERROR", message: "Unexpected server error." } },
      500,
    );
  });

  // BookId validation middleware — blocks path traversal on all book routes
  app.use("/api/v1/books/:id/*", async (c, next) => {
    const bookId = c.req.param("id");
    if (!isSafeBookId(bookId)) {
      throw new ApiError(400, "INVALID_BOOK_ID", `Invalid book ID: "${bookId}"`);
    }
    await next();
  });
  app.use("/api/v1/books/:id", async (c, next) => {
    const bookId = c.req.param("id");
    if (!isSafeBookId(bookId)) {
      throw new ApiError(400, "INVALID_BOOK_ID", `Invalid book ID: "${bookId}"`);
    }
    await next();
  });

  // Logger sink that broadcasts to SSE
  const sseSink: LogSink = {
    write(entry: LogEntry): void {
      broadcast("log", { level: entry.level, tag: entry.tag, message: entry.message });
    },
  };

  // Logger sink that prints to server terminal
  const consoleSink: LogSink = {
    write(entry: LogEntry): void {
      const prefix = `[${entry.tag}]`;
      if (entry.level === "warn") console.warn(prefix, entry.message);
      else if (entry.level === "error") console.error(prefix, entry.message);
      else console.log(prefix, entry.message);
    },
  };

  async function loadCurrentProjectConfig(
    options?: { readonly requireApiKey?: boolean },
  ): Promise<ProjectConfig> {
    const freshConfig = await loadProjectConfig(root, { ...options, consumer: "studio" });
    cachedConfig = freshConfig;
    return freshConfig;
  }

  // 1669 号：模型调用前的 LLM 配置前置检查。与管线同一条解析路径
  // （requireApiKey 缺省）——`/agent` 自身按 requireApiKey:false 加载，缺 key
  // 此前要等到请求发出才以模型错误失败。配置问题以 core
  // `LLMConfigurationError` 原文返回（文案表逐字锚）；非配置错误不在此吞。
  async function llmConfigProblem(): Promise<unknown> {
    try {
      await loadProjectConfig(root, { consumer: "studio" });
      return null;
    } catch (error) {
      return error instanceof LLMConfigurationError ? error : null;
    }
  }

  // 1670 号：即发即忘面（仿写 / 番外创建）的前置配置检查。这类面 HTTP 立刻回
  // 200「creating」、模型在后台任务里才被调用——配置错误此前只能走 SSE，与 Rust
  // 腿（组合层守卫同步 400）不同码。与 write-next 同口径：未配置就同步回 400，
  // 不留一个注定失败的后台任务与「创建中」状态。
  async function llmConfigPrecheck(c: Context): Promise<Response | null> {
    return llmConfigResponse(c, await llmConfigProblem());
  }

  // Read the project language fresh from inkos.json on every call, so a language
  // switch takes effect on the next request instead of being frozen at startup.
  // A missing/corrupt inkos.json means "no project language configured" -> zh.
  async function currentProjectLanguage(): Promise<StudioLanguage> {
    const raw = await loadRawConfig(root).catch(() => ({} as Record<string, unknown>));
    return normalizeStudioLanguage(raw.language);
  }

  async function buildPipelineConfig(
    overrides?: Partial<Pick<PipelineConfig, "externalContext" | "client" | "model">> & {
      readonly currentConfig?: ProjectConfig;
      readonly sessionIdForSSE?: string;
      // 确认式生产任务的 execution id。给任务构建 pipeline 时传入，该 pipeline
      // 广播的 log / llm:progress / context:compression 事件都会带上 executionId，
      // 前端据此把事件精确附加到任务卡；同会话聊天轮构建的 pipeline 不传，
      // 事件维持只带 sessionId，走"最近一张运行中卡"的回退。
      readonly executionIdForSSE?: string;
      readonly bookIdForSettings?: string;
      // R109/1796 号：任务层信号馈入点——进度/日志/压缩在广播之外喂给
      // 调用面的 TaskSignalTracker（终态 diagnostics 与 lastSignalAt 的来源）。
      readonly taskSignalTap?: (signal: TaskSignalInput) => void;
    },
  ): Promise<PipelineConfig> {
    const currentConfig = overrides?.currentConfig ?? await loadCurrentProjectConfig();
    const sseExecutionTag = overrides?.executionIdForSSE
      ? { executionId: overrides.executionIdForSSE }
      : {};
    const taskSignalTap = overrides?.taskSignalTap;
    const scopedSseSink: LogSink = overrides?.sessionIdForSSE
      ? {
          write(entry) {
            broadcast("log", {
              sessionId: overrides.sessionIdForSSE,
              ...sseExecutionTag,
              level: entry.level,
              tag: entry.tag,
              message: entry.message,
            });
            taskSignalTap?.({ kind: "log", message: entry.message });
          },
        }
      : sseSink;
    const logger = createLogger({ tag: "studio", sinks: [scopedSseSink, consoleSink] });
    return {
      client: overrides?.client ?? createLLMClient(currentConfig.llm),
      model: overrides?.model ?? currentConfig.llm.model,
      projectRoot: root,
      defaultLLMConfig: currentConfig.llm,
      modelOverrides: currentConfig.modelOverrides,
      notifyChannels: currentConfig.notify,
      logger,
      onContextCompression: (event) => {
        broadcast("context:compression", {
          ...(overrides?.sessionIdForSSE ? { sessionId: overrides.sessionIdForSSE } : {}),
          ...sseExecutionTag,
          ...event,
        });
        taskSignalTap?.({ kind: "compression" });
      },
      onStreamProgress: (progress) => {
        broadcast("llm:progress", {
          ...(overrides?.sessionIdForSSE ? { sessionId: overrides.sessionIdForSSE } : {}),
          ...sseExecutionTag,
          status: progress.status,
          elapsedMs: progress.elapsedMs,
          totalChars: progress.totalChars,
          chineseChars: progress.chineseChars,
          // R109/1796 号：服务端记录的最近一次产出时刻（epoch ms，无产出
          // null）——界面「距最近一次有效输出」不再依赖事件到达时刻。
          lastOutputAt: progress.lastOutputAt,
        });
        taskSignalTap?.({ kind: "progress", totalChars: progress.totalChars });
      },
      externalContext: overrides?.externalContext,
    };
  }

  // --- Books ---

  app.get("/api/v1/works", async (c) => {
    const profileId = c.req.query("profileId")?.trim() || undefined;
    const works = await listWorkManifests(root, profileId);
    return c.json({
      works: works.map((work) => ({
        ...work,
        artifactCount: work.artifacts.length,
      })),
    });
  });

  app.get("/api/v1/works/:id", async (c) => {
    const id = c.req.param("id");
    try {
      const work = await loadWorkManifest(root, id);
      const episodes = new CreativeEpisodeStore(join(root, ".inkos", "harness.sqlite"));
      try {
        return c.json({
          work,
          episodes: episodes.listEpisodes({ workId: id, limit: 50 }),
        });
      } finally {
        episodes.close();
      }
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      return c.json({ error: error instanceof Error ? error.message : String(error) }, code === "ENOENT" ? 404 : 400);
    }
  });

  app.get("/api/v1/works/:id/artifacts", async (c) => {
    const id = c.req.param("id");
    try {
      const work = await loadWorkManifest(root, id);
      return c.json({ workId: id, artifacts: work.artifacts });
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      return c.json({ error: error instanceof Error ? error.message : String(error) }, code === "ENOENT" ? 404 : 400);
    }
  });

  app.get("/api/v1/works/:id/artifacts/:artifactId/revisions/:revisionId", async (c) => {
    const id = c.req.param("id");
    try {
      const work = await loadWorkManifest(root, id);
      const artifact = work.artifacts.find((candidate) => candidate.id === c.req.param("artifactId"));
      const revision = artifact?.revisions.find((candidate) => candidate.id === c.req.param("revisionId"));
      if (!artifact || !revision) return c.json({ error: "Artifact revision not found" }, 404);
      const bytes = await readFile(safeChildPath(workDirectory(root, id), revision.snapshotPath ?? revision.path));
      if (`sha256:${createHash("sha256").update(bytes).digest("hex")}` !== revision.checksum) throw new ApiError(409, "ARTIFACT_SNAPSHOT_UNAVAILABLE", "Revision content does not match its recorded checksum");
      if(c.req.query('download')==='1')return new Response(new Uint8Array(bytes),{headers:{
        'Content-Type':revision.contentType,
        'Content-Disposition':attachmentDisposition(revision.path.split('/').pop()||artifact.id),
      }});
      const textLike = revision.contentType.startsWith("text/")
        || revision.contentType === "application/json";
      return c.json({
        workId: id,
        artifactId: artifact.id,
        revision,
        ...(isWorkPackagePath(revision.path) ? { packageSources: await inspectPackageSources(work, bytes) } : {}),
        ...(textLike
          ? { content: bytes.toString("utf-8") }
          : { dataUrl: `data:${revision.contentType};base64,${bytes.toString("base64")}` }),
      });
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      return c.json({ error: error instanceof Error ? error.message : String(error), code }, code === "ENOENT" ? 404 : code === "DELIVERY_ARCHIVE_INVALID" ? 409 : 400);
    }
  });

  app.post("/api/v1/works/:id/artifacts/:artifactId/revisions/:revisionId/adopt", async (c) => {
    const workId = c.req.param("id");
    const work = await loadWorkManifest(root, workId);
    const body = await c.req.json<{ expectedCurrentRevisionId: string | null }>();
    const action = await executeExplicitCapabilityTool({ projectRoot: root, workId,
      binding: { capabilityId: "workspace", actionId: "adopt_work_revision", profileId: work.profileId, risk: "recoverable-write" },
      tool: createAdoptWorkRevisionTool(root, workId),
      parameters: { artifactId: c.req.param("artifactId"), revisionId: c.req.param("revisionId"), expectedCurrentRevisionId: body.expectedCurrentRevisionId },
    });
    return c.json({ action });
  });

  app.get("/api/v1/episodes/:id", async (c) => {
    const store = new CreativeEpisodeStore(join(root, ".inkos", "harness.sqlite"));
    try { return c.json({ episode: store.requireEpisode(c.req.param("id")), events: store.listEvents(c.req.param("id")) }); }
    finally { store.close(); }
  });

  app.get("/api/v1/profiles", async (c) => c.json({ profiles: createBuiltInWorkProfileRegistry(root).list() }));
  app.post("/api/v1/profiles", async (c) => {
    const profile = WorkProfileSchema.parse(await c.req.json());
    if (createBuiltInWorkProfileRegistry(root).get(profile.id)) throw new ApiError(409, "PROFILE_EXISTS", "Choose a new profile ID");
    await commitAtomicFileSet({ rootDir: root, writes: [{ relativePath: `.inkos/profiles/${profile.id}.json`, content: JSON.stringify(profile, null, 2) }] });
    return c.json({ profile }, 201);
  });

  app.put("/api/v1/profiles/:id", async (c) => {
    const profile = WorkProfileSchema.parse(await c.req.json());
    if (profile.id !== c.req.param("id")) throw new ApiError(400, "PROFILE_ID_MISMATCH", "Profile identity cannot change");
    await commitAtomicFileSet({ rootDir: root, writes: [{ relativePath: `.inkos/profiles/${profile.id}.json`, content: JSON.stringify(profile, null, 2) }] });
    return c.json({ profile });
  });

  app.get("/api/v1/episodes", async (c) => {
    const episodes = new CreativeEpisodeStore(join(root, ".inkos", "harness.sqlite"));
    try {
      const rawLimit = Number(c.req.query("limit") ?? "100");
      const status = c.req.query("status")?.trim();
      return c.json({
        episodes: episodes.listEpisodes({
          ...(c.req.query("workId")?.trim() ? { workId: c.req.query("workId")!.trim() } : {}),
          ...(c.req.query("profileId")?.trim() ? { profileId: c.req.query("profileId")!.trim() } : {}),
          ...(status ? { status: status as "running" | "completed" | "failed" | "cancelled" } : {}),
          limit: Number.isFinite(rawLimit) ? rawLimit : 100,
        }),
      });
    } catch (error) {
      return c.json({ error: error instanceof Error ? error.message : String(error) }, 400);
    } finally {
      episodes.close();
    }
  });

  app.get("/api/v1/books", async (c) => {
    const bookIds = await state.listBooks();
    const entries = await Promise.all(bookIds.map(async (id) => {
      try {
        return { book: await loadStudioBookListSummary(state, id) };
      } catch (error) {
        // A canonical Work can exist before its book foundation is written.
        // Keep it in /works without making every initialized book unavailable.
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return { incompleteWorkId: id };
        throw error;
      }
    }));
    return c.json({
      books: entries.flatMap((entry) => entry.book ? [entry.book] : []),
      incompleteWorkIds: entries.flatMap((entry) => entry.incompleteWorkId ? [entry.incompleteWorkId] : []),
    });
  });

  app.get("/api/v1/books/:id", async (c) => {
    const id = c.req.param("id");
    try {
      const book = await state.loadBookConfig(id);
      const chapters = await state.loadChapterIndex(id);
      const nextChapter = await state.getNextChapterNumber(id);
      return c.json({ book, chapters, nextChapter });
    } catch {
      return c.json({ error: `Book "${id}" not found` }, 404);
    }
  });

  // --- Book Title Candidates (R118/1812) ---

  app.post("/api/v1/books/title-candidates", async (c) => {
    // 1815 F3：顶层 JSON 可能是合法的 null / [] / 标量（不触发 .catch），
    // 非对象载荷须归一化为空对象再进 400 校验（避免 body.premise 抛 TypeError 500，对齐 Rust Value::get）。
    const rawBody: unknown = await c.req.json().catch(() => null);
    const body: { premise?: unknown; genreId?: unknown; count?: unknown } =
      rawBody && typeof rawBody === "object" && !Array.isArray(rawBody)
        ? (rawBody as { premise?: unknown; genreId?: unknown; count?: unknown })
        : {};

    if (typeof body.premise !== "string" || !body.premise.trim()) {
      return c.json({ error: "premise must be a non-empty string" }, 400);
    }

    let genreId: string | undefined;
    if (body.genreId !== undefined && body.genreId !== null) {
      if (typeof body.genreId !== "string") {
        return c.json({ error: "genreId must be a string" }, 400);
      }
      const trimmed = body.genreId.trim();
      if (trimmed) {
        if (!isSafeGenreId(trimmed)) {
          return c.json({ error: "Invalid genreId" }, 400);
        }
        genreId = trimmed;
      }
    }

    let count = DEFAULT_TITLE_CANDIDATE_COUNT;
    if (body.count !== undefined && body.count !== null) {
      if (
        typeof body.count !== "number"
        || !Number.isSafeInteger(body.count)
        || body.count < 1
      ) {
        return c.json({ error: "count must be a positive integer" }, 400);
      }
      count = Math.min(body.count, MAX_TITLE_CANDIDATE_COUNT);
    }

    try {
      const [language, pipelineConfig] = await Promise.all([
        currentProjectLanguage(),
        buildPipelineConfig(),
      ]);

      let genreLabel: string | undefined;
      if (genreId) {
        const genres = await listAvailableGenres(root).catch(() => []);
        const hit = genres.find((g) => g.id === genreId);
        genreLabel = hit?.name || genreId;
      }

      const prompt = buildTitleCandidatesPrompt({
        premise: body.premise,
        genreLabel,
        count,
        language,
      });

      const response = await runWorkerAgent(
        pipelineConfig.client,
        pipelineConfig.model,
        [
          { role: "system", content: prompt.system },
          { role: "user", content: prompt.user },
        ],
        { maxTokens: 1200, signal: c.req.raw.signal },
      );

      const candidates = parseTitleCandidates(response.content, count);
      if (candidates.length === 0) {
        return c.json({ error: "Failed to parse title candidates from model response" }, 500);
      }
      return c.json({ candidates });
    } catch (e) {
      return llmConfigResponse(c, e) ?? c.json({ error: e instanceof Error ? e.message : String(e) }, 500);
    }
  });

  // --- Book Create ---

  app.post("/api/v1/books/create", async (c) => {
    const body = await c.req.json<{
      title: string;
      genre: string;
      language?: string;
      platform?: string;
      chapterWordCount?: number;
      targetChapters?: number;
      blurb?: string;
    }>();

    const now = new Date().toISOString();
    const bookConfig = buildStudioBookConfig(body, now);
    const bookId = bookConfig.id;
    const bookDir = state.bookDir(bookId);

    if (!bookId) {
      return c.json({ error: "Could not derive a valid book id from title" }, 400);
    }
    if (await completeBookExists(bookDir)) {
      return c.json({ error: `Book "${bookId}" already exists` }, 409);
    }

    broadcast("book:creating", { bookId, title: body.title });
    setBookCreateStatus(bookId, { status: "creating" });

    const pipeline = new PipelineRunner(await buildPipelineConfig());
    const foundationSkills = await resolveStudioProfileSkills(root, "longform-novel");
    const actionPayload: ActionPayload = {
      createBook: {
        title: body.title,
        ...(body.genre ? { genre: body.genre } : {}),
        ...(body.language === "en" || body.language === "zh" ? { language: body.language } : {}),
        ...(body.platform ? { platform: normalizeStudioPlatform(body.platform) } : {}),
        ...(body.chapterWordCount ? { chapterWordCount: body.chapterWordCount } : {}),
        ...(body.targetChapters ? { targetChapters: body.targetChapters } : {}),
      },
    };
    const tool = createBookFoundationTool(pipeline, {
      actionPayload,
      language: body.language === "en" ? "en" : "zh",
      workerSkills: () => foundationSkills,
    });
    const binding = confirmedCapabilityBinding("create_book")!;
    executeExplicitCapabilityTool({
      projectRoot: root,
      binding,
      tool,
      parameters: {
        instruction: body.blurb?.trim() || `Create ${body.title}`,
        title: body.title,
        ...(body.genre ? { genre: body.genre } : {}),
        ...(body.platform ? { platform: normalizeStudioPlatform(body.platform) } : {}),
        ...(body.language === "en" || body.language === "zh" ? { language: body.language } : {}),
        ...(body.targetChapters ? { targetChapters: body.targetChapters } : {}),
        ...(body.chapterWordCount ? { chapterWordCount: body.chapterWordCount } : {}),
      },
    }).then(
      async (result) => {
        const details = result.data as Readonly<Record<string, unknown>> | undefined;
        const createdBookId = resolveCreatedBookIdFromDetails(details);
        if (!createdBookId) {
          const error = "Book creation did not produce a completed book artifact.";
          setBookCreateStatus(bookId, { status: "error", error });
          broadcast("book:error", { bookId, error });
          return;
        }
        if (!await completeBookExists(join(workDirectory(root, createdBookId), "source"))) {
          const error = "Book creation artifact is incomplete on disk.";
          setBookCreateStatus(createdBookId, { status: "error", error });
          broadcast("book:error", { bookId: createdBookId, error });
          return;
        }
        const book = await loadStudioBookListSummary(state, createdBookId);
        bookCreateStatus.delete(createdBookId);
        broadcast("book:created", { bookId: createdBookId, ...(book ? { book } : {}) });
      },
      (e: unknown) => {
        const error = e instanceof Error ? e.message : String(e);
        setBookCreateStatus(bookId, { status: "error", error });
        broadcast("book:error", { bookId, error });
      },
    );

    return c.json({ status: "creating", bookId });
  });

  app.get("/api/v1/books/:id/create-status", async (c) => {
    const id = c.req.param("id");
    const status = bookCreateStatus.get(id);
    if (status) {
      return c.json(status);
    }
    // No in-memory entry. On success the entry is deleted, and a long architect
    // run (or a server restart) can also drop it — so a bare 404 is ambiguous
    // ("done" vs "never existed"). Check disk: if the foundation is fully
    // written, the book really is ready; report that truthfully.
    const { isBookFoundationComplete } = await import("@actalk/inkos-core");
    if (await isBookFoundationComplete(state.bookDir(id))) {
      return c.json({ status: "ready" });
    }
    return c.json({ status: "missing" }, 404);
  });

  // --- Chapters ---

  app.get("/api/v1/books/:id/chapters/:num", async (c) => {
    const id = c.req.param("id");
    const num = parseInt(c.req.param("num"), 10);
    const bookDir = state.bookDir(id);
    const chaptersDir = join(bookDir, "chapters");

    try {
      const files = await readdir(chaptersDir);
      // 845 号：682 号点名的「studio 详情路由」终于归一到共享真源 findChapterFileByNumber
      //（数值等值 + 正典优先）——此前 startsWith(补零串) 既前缀碰撞又在双形态下按 readdir
      // 顺序取首个；与 Rust books_routes resolve_chapter_file 同胜者，契约 /chapters/1 双形态
      // 面从「靠目录顺序巧合恒等」变为确定性恒等。
      const match = findChapterFileByNumber(files, num);
      if (!match) return c.json({ error: "Chapter not found" }, 404);
      const content = await readFile(join(chaptersDir, match), "utf-8");
      return c.json({ chapterNumber: num, filename: match, content });
    } catch {
      return c.json({ error: "Chapter not found" }, 404);
    }
  });

  app.get("/api/v1/books/:id/chapters/:num/workspace", async (c) => {
    const id = c.req.param("id");
    const num = parseInt(c.req.param("num"), 10);
    if (!Number.isInteger(num) || num < 1) {
      return c.json({ error: "Invalid chapter number" }, 400);
    }
    try {
      const bookDir = state.bookDir(id);
      const [brief, plan, versions, index] = await Promise.all([
        readChapterUserBrief(bookDir, num),
        readChapterPlanDocument(bookDir, num),
        listChapterVersions(bookDir, num),
        state.loadChapterIndex(id),
      ]);
      const latestChapter = index.reduce((latest, chapter) => Math.max(latest, chapter.number), 0);
      // R104 批一/1805 号：版本历史「已被替换的定稿」展示标签（深化三 §3.2.5
      // ——替换前盘上章状态 approved 的版本 id 集合由事务层记入边车，此处只
      // 读合并；版本来源枚举不变）。
      const supersededRaw = await readFile(join(bookDir, approvedSupersededRelativePath(num)), "utf-8").catch(() => "");
      const supersededIds = parseApprovedSupersededFile(supersededRaw, num).versionIds;
      const taggedVersions = versions.map((version) => (
        supersededIds.includes(version.id) ? { ...version, supersededApproved: true } : version
      ));
      return c.json({
        chapterNumber: num,
        brief,
        plan,
        versions: taggedVersions,
        canDelete: num === latestChapter,
      });
    } catch (e) {
      return llmConfigResponse(c, e) ?? c.json({ error: e instanceof Error ? e.message : String(e) }, 500);
    }
  });

  app.put("/api/v1/books/:id/chapters/:num/workspace/brief", async (c) => {
    const id = c.req.param("id");
    const num = parseInt(c.req.param("num"), 10);
    const body: { brief?: unknown } = await c.req.json<{ brief?: unknown }>().catch(() => ({}));
    if (!Number.isInteger(num) || num < 1 || typeof body.brief !== "string") {
      return c.json({ error: "A valid chapter number and brief string are required" }, 400);
    }
    // 1668 号：书不存在 → 404（Rust put_workspace_brief 同码）。此前直接落盘——在
    // 不存在的书下写出一棵只有 brief 的目录树（幽灵书写入；1664 号立案 (a)）。
    const bookExists = await state.loadBookConfig(id).then(() => true).catch(() => false);
    if (!bookExists) return c.json({ error: "Book not found" }, 404);
    try {
      await saveChapterUserBrief(state.bookDir(id), num, body.brief);
      return c.json({ ok: true, chapterNumber: num, brief: body.brief.trim() });
    } catch (e) {
      return llmConfigResponse(c, e) ?? c.json({ error: e instanceof Error ? e.message : String(e) }, 500);
    }
  });

  app.post("/api/v1/books/:id/chapters/:num/workspace/inspiration", async (c) => {
    const id = c.req.param("id");
    const num = parseInt(c.req.param("num"), 10);
    const body: { brief?: unknown } = await c.req.json<{ brief?: unknown }>().catch(() => ({}));
    if (!Number.isInteger(num) || num < 1 || (body.brief !== undefined && typeof body.brief !== "string")) {
      return c.json({ error: "A valid chapter number and optional brief string are required" }, 400);
    }
    try {
      const bookDir = state.bookDir(id);
      const chaptersDir = join(bookDir, "chapters");
      // 1664 号：书/章目录不存在 = 章节不存在 → 404（Rust resolve_chapter_file
      // 返回 None 同径）。此前 readdir 的 ENOENT 落外层 catch → 500 裸串，
      // 对不存在的书与「章不存在」同因却异码。
      const files = await readdir(chaptersDir).catch((error: unknown) => {
        const code = (error as NodeJS.ErrnoException | null)?.code;
        if (code === "ENOENT" || code === "ENOTDIR") return [] as string[];
        throw error;
      });
      const paddedNum = String(num).padStart(4, "0");
      const chapterFile = files.find((file) => file.startsWith(paddedNum) && file.endsWith(".md"));
      if (!chapterFile) {
        return c.json({ error: "Chapter not found" }, 404);
      }
      const [chapter, persistedBrief, plan, book, pipelineConfig] = await Promise.all([
        readFile(join(chaptersDir, chapterFile), "utf-8"),
        readChapterUserBrief(bookDir, num),
        readChapterPlanDocument(bookDir, num),
        state.loadBookConfig(id),
        buildPipelineConfig({ bookIdForSettings: id }),
      ]);
      const language = book.language === "en" ? "en" : "zh";
      const requestedBrief = typeof body.brief === "string" ? body.brief.trim() : "";
      const inspirationSkills = await hydrateActivatedSkillGuidance(
        await resolveStudioProfileSkills(root, "longform-novel", { includeRecommended: true }),
        [requestedBrief || persistedBrief, plan, chapter].filter(Boolean).join("\n\n"),
      );
      const response = await runWorkerAgent(
        pipelineConfig.client,
        pipelineConfig.model,
        appendActivatedSkillGuidance([
          {
            role: "system",
            content: language === "en"
              ? "Generate one optional Markdown inspiration card for revising the supplied chapter with the activated Skills. This is read-only advice: do not rewrite the chapter, alter canon, or claim persistence."
              : "按已激活的 Skills，为所给章节生成一张可选的 Markdown 修订灵感卡。这是只读建议：不要代写整章、改变正典或声称已经落盘。",
          },
          {
            role: "user",
            content: [
              language === "en" ? `Book: ${book.title}` : `书名：${book.title}`,
              language === "en" ? `Chapter: ${num}` : `章节：第${num}章`,
              requestedBrief || persistedBrief
                ? `${language === "en" ? "Current user brief" : "当前用户提示"}:\n${requestedBrief || persistedBrief}`
                : "",
              plan ? `${language === "en" ? "Generated chapter plan" : "系统章节计划"}:\n${plan}` : "",
              `${language === "en" ? "Current chapter" : "当前章节"}:\n${chapter}`,
            ].filter(Boolean).join("\n\n"),
          },
        ], inspirationSkills),
        {  maxTokens: 600, signal: c.req.raw.signal },
      );
      const card = response.content.trim();
      if (!card) {
        throw new Error("The model returned an empty inspiration card");
      }
      return c.json({ chapterNumber: num, card });
    } catch (e) {
      return llmConfigResponse(c, e) ?? c.json({ error: e instanceof Error ? e.message : String(e) }, 500);
    }
  });

  app.get("/api/v1/books/:id/chapters/:num/versions/:versionId", async (c) => {
    const id = c.req.param("id");
    const num = parseInt(c.req.param("num"), 10);
    try {
      const content = await readChapterVersion(
        state.bookDir(id),
        num,
        c.req.param("versionId"),
      );
      return c.json({ chapterNumber: num, versionId: c.req.param("versionId"), content });
    } catch (e) {
      return c.json({ error: e instanceof Error ? e.message : String(e) }, 404);
    }
  });

  app.post("/api/v1/books/:id/chapters/:num/versions/:versionId/restore", async (c) => {
    const id = c.req.param("id");
    const num = parseInt(c.req.param("num"), 10);
    const releaseLock = await state.acquireBookLock(id);
    try {
      let fullText: string;
      try {
        fullText = await readChapterVersion(
          state.bookDir(id),
          num,
          c.req.param("versionId"),
        );
      } catch (error) {
        // 1668 号：版本**查找**失败（非法章节号/非法版本 id/缺文件）= 资源不存在 →
        // 404，与 GET …/versions/:versionId 及 Rust restore_chapter_version 同码。
        // 此前与替换事务错误一并落 500（忠实移植 1.x 的外层 catch 形态）。
        return c.json({ error: error instanceof Error ? error.message : String(error) }, 404);
      }
      const result = await executeEditTransaction(
        {
          bookDir: (bookId) => state.bookDir(bookId),
          loadChapterIndex: (bookId) => state.loadChapterIndex(bookId),
          saveChapterIndex: (bookId, index) => state.saveChapterIndex(bookId, index),
        },
        {
          kind: "chapter-replace",
          bookId: id,
          chapterNumber: num,
          fullText,
          versionSource: "restore",
        },
      );
      broadcast("chapter:restored", { bookId: id, chapterNumber: num });
      return c.json({ ok: true, chapterNumber: num, versionId: c.req.param("versionId"), result });
    } catch (e) {
      return llmConfigResponse(c, e) ?? c.json({ error: e instanceof Error ? e.message : String(e) }, 500);
    } finally {
      await releaseLock();
    }
  });

  // --- R67/1712 版本保留（首版恒 dry-run：只报告不清理，存量书零行为变化） ---
  //
  // 共享契约（engine-rs books_state_routes.rs versions_stats/versions_prune 镜像）：
  // GET …/versions/stats?keepRecent=&maxPerChapter=&minKeepPerChapter= 与
  // POST …/versions/prune（body 同三参数）。参数经 versionPrunePlan 校验
  // （VersionPruneParamsError → 400，消息两腿同文、校验顺序同位——三全缺落
  // minKeep 消息）；字节=stat.size（文件字节数）；deletableBytes=deleteIds
  // 集合字节和。prune 响应额外 executed:false + reason；同输入同计划
  // （dry-run 确定性由共享 golden 向量双端钉死）。默认值按施工图「等磁盘
  // 占用反馈后再定」——不发明默认，三参数显式传入。

  const versionPruneStats = async (
    bookId: string,
    params: { keepRecent: unknown; maxPerChapter: unknown; minKeepPerChapter: unknown },
  ) => {
    const bookDir = state.bookDir(bookId);
    const versionsRoot = join(bookDir, "chapters", ".versions");
    const dirEntries = await readdir(versionsRoot).catch(() => [] as string[]);
    const chapterNumbers = dirEntries
      .filter((entry) => /^\d+$/.test(entry))
      .map((entry) => Number(entry))
      .filter((n) => Number.isInteger(n) && n >= 1)
      .sort((a, b) => a - b);
    const totals = { versionCount: 0, totalBytes: 0, keepCount: 0, deleteCount: 0, deletableBytes: 0 };
    const chapters: Array<{
      chapterNumber: number;
      versionCount: number;
      bytes: number;
      keepIds: string[];
      deleteIds: string[];
      deletableBytes: number;
    }> = [];
    const pruneInputs: VersionPruneInput[] = [];
    const bytesById = new Map<string, number>();
    for (const chapterNumber of chapterNumbers) {
      const dir = join(versionsRoot, String(chapterNumber).padStart(4, "0"));
      const versions = await listChapterVersions(bookDir, chapterNumber);
      let bytes = 0;
      for (const version of versions) {
        const size = await stat(join(dir, `${version.id}.md`)).then((s) => s.size).catch(() => 0);
        bytes += size;
        bytesById.set(version.id, size);
        pruneInputs.push({
          chapterNumber: version.chapterNumber,
          id: version.id,
          source: version.source,
          createdAt: version.createdAt,
          characterCount: version.characterCount,
        });
      }
      chapters.push({ chapterNumber, versionCount: versions.length, bytes, keepIds: [], deleteIds: [], deletableBytes: 0 });
      totals.versionCount += versions.length;
      totals.totalBytes += bytes;
    }
    const plan = versionPrunePlan(pruneInputs, {
      keepRecent: params.keepRecent as number,
      maxPerChapter: params.maxPerChapter as number,
      minKeepPerChapter: params.minKeepPerChapter as number,
    });
    const planByChapter = new Map(plan.chapters.map((chapter) => [chapter.chapterNumber, chapter]));
    // 空章（目录在但零有效版本）plan 无此章——不进响应（与 Rust 侧查表同形）。
    const enriched: typeof chapters = [];
    for (const row of chapters) {
      const chapterPlan = planByChapter.get(row.chapterNumber);
      if (!chapterPlan) continue;
      row.keepIds = [...chapterPlan.keepIds];
      row.deleteIds = [...chapterPlan.deleteIds];
      row.deletableBytes = row.deleteIds.reduce((sum, id) => sum + (bytesById.get(id) ?? 0), 0);
      totals.keepCount += row.keepIds.length;
      totals.deleteCount += row.deleteIds.length;
      totals.deletableBytes += row.deletableBytes;
      enriched.push(row);
    }
    return {
      bookId,
      params: {
        keepRecent: params.keepRecent,
        maxPerChapter: params.maxPerChapter,
        minKeepPerChapter: params.minKeepPerChapter,
      },
      totals,
      chapters: enriched,
    };
  };

  app.get("/api/v1/books/:id/versions/stats", async (c) => {
    try {
      const payload = await versionPruneStats(c.req.param("id"), {
        keepRecent: Number(c.req.query("keepRecent")),
        maxPerChapter: Number(c.req.query("maxPerChapter")),
        minKeepPerChapter: Number(c.req.query("minKeepPerChapter")),
      });
      return c.json(payload);
    } catch (e) {
      if (e instanceof VersionPruneParamsError) return c.json({ error: e.message }, 400);
      return c.json({ error: e instanceof Error ? e.message : String(e) }, 500);
    }
  });

  app.post("/api/v1/books/:id/versions/prune", async (c) => {
    // TS c.req.json().catch(() => ({})) 惯例：无效 JSON 视同缺参数 → 400。
    let body: Record<string, unknown> = {};
    try {
      body = await c.req.json<Record<string, unknown>>();
    } catch {
      body = {};
    }
    // R67/1722 执行面：`execute === true`（严格布尔——字符串 "true"/1 等一律
    // 视同 dry-run，防误触）时按计划真实执行：先把每个 deleteId 的版本文件
    // rename 进回收站批次 `chapters/.trash/prune-{14位UTC}/chapters/.versions/
    // {NNNN}/`（原子移动=归档与移除同时成立，R58「永不硬删」惯例；批次语法
    // 由 trash.ts PRUNE_BATCH_RE 接管——列示/恢复/清空/保留期清扫全部生效），
    // 再按实际移动数回报。缺省/false 保持 1712 dry-run 契约零行为变化。
    // execute 的读取必须在 keepRecent 之后：字面 null body 的 V8 报错键位
    // 契约是 (reading 'keepRecent')（1713 钉定，属性访问序不得前移）。
    try {
      const payload = await versionPruneStats(c.req.param("id"), {
        keepRecent: body.keepRecent,
        maxPerChapter: body.maxPerChapter,
        minKeepPerChapter: body.minKeepPerChapter,
      });
      const execute = body.execute === true;
      if (!execute) {
        return c.json({
          executed: false,
          reason: "first version reports only; no versions are deleted",
          ...payload,
        });
      }
      if (payload.totals.deleteCount === 0) {
        return c.json({
          executed: true,
          archivedTo: null,
          removedCount: 0,
          removedBytes: 0,
          skippedIds: [],
          ...payload,
        });
      }
      const bookDir = state.bookDir(c.req.param("id"));
      const trashRoot = join(bookDir, "chapters", ".trash");
      const batchName = await reserveTrashDir(trashRoot, pruneTrashBatchName(Date.now()));
      const batchPosix = `chapters/.trash/${batchName}`;
      const batchDir = join(trashRoot, batchName);
      const movedPairs: Array<{ source: string; target: string }> = [];
      const movedIds: string[] = [];
      const skippedIds: string[] = [];
      let removedBytes = 0;
      try {
        for (const chapter of payload.chapters) {
          for (const id of chapter.deleteIds) {
            const chapterDir = String(chapter.chapterNumber).padStart(4, "0");
            const source = join(bookDir, "chapters", ".versions", chapterDir, `${id}.md`);
            const target = join(batchDir, "chapters", ".versions", chapterDir, `${id}.md`);
          try {
            await mkdir(dirname(target), { recursive: true });
            await rename(source, target);
          } catch (error) {
              const code = (error as NodeJS.ErrnoException | null)?.code;
              if (code === "ENOENT") {
                // 计划与盘面竞态（报告后文件已被别处移除）：显式跳过并如实回报。
                skippedIds.push(id);
                continue;
              }
              throw error;
            }
            movedPairs.push({ source, target });
            movedIds.push(id);
            removedBytes += await stat(target).then((s) => s.size).catch(() => 0);
          }
        }
      } catch (error) {
            // 归档失败回位已移条目（对齐产品引擎 undo_moves 语义，绝不留半截移动态）。
            for (const pair of movedPairs.reverse()) {
              await rename(pair.target, pair.source).catch(() => {});
            }
            throw error;
      }
      return c.json({
        executed: true,
        archivedTo: movedIds.length > 0 ? batchPosix : null,
        removedCount: movedIds.length,
        removedBytes,
        skippedIds,
        ...payload,
      });
    } catch (e) {
      if (e instanceof VersionPruneParamsError) return c.json({ error: e.message }, 400);
      return c.json({ error: e instanceof Error ? e.message : String(e) }, 500);
    }
  });

  app.delete("/api/v1/books/:id/chapters/:num", async (c) => {
    const id = c.req.param("id");
    const num = parseInt(c.req.param("num"), 10);
    const releaseLock = await state.acquireBookLock(id);
    try {
      const result = await deleteLatestChapter(state, id, { chapterNumber: num });
      broadcast("chapter:deleted", { bookId: id, chapterNumber: result.deletedChapter });
      return c.json({ ok: true, ...result });
    } catch (e) {
      return c.json({ error: e instanceof Error ? e.message : String(e) }, 400);
    } finally {
      await releaseLock();
    }
  });

  // --- Chapter Save ---

  app.put("/api/v1/books/:id/chapters/:num", async (c) => {
    const id = c.req.param("id");
    const num = parseInt(c.req.param("num"), 10);
    const body = await c.req.json<{ content: string; baseHash?: string }>();
    const { content } = body;

    const releaseLock = await state.acquireBookLock(id);
    try {
      // R91/1729 号：保存基线校验（可选 baseHash——缺省零行为变化，存量调用
      // 方不受影响）。提供时先读盘当前正文比对 contentFingerprint：不一致回
      // 409 {error, code:"CHAPTER_BASELINE_CONFLICT", currentContent}（前端走
      // 差异提示与显式覆盖选择），一致则照常保存。盘上读不到文件（章不存在）
      // 时跳过校验——交给既有保存路径按原语义报错。
      if (typeof body.baseHash === "string" && body.baseHash.length > 0) {
        const bookDir = state.bookDir(id);
        const chaptersDir = join(bookDir, "chapters");
        const files = await readdir(chaptersDir).catch(() => [] as string[]);
        const match = findChapterFileByNumber(files, num);
        if (match) {
          const diskContent = await readFile(join(chaptersDir, match), "utf-8");
          const currentHash = editorBaselineHash(diskContent);
          if (currentHash !== body.baseHash) {
            return c.json(
              {
                error:
                  "Chapter was modified outside the editor. Reload the chapter to compare changes before saving.",
                code: "CHAPTER_BASELINE_CONFLICT",
                currentContent: diskContent,
              },
              409,
            );
          }
        }
      }
      const result = await executeEditTransaction(
        {
          bookDir: (bookId) => state.bookDir(bookId),
          loadChapterIndex: (bookId) => state.loadChapterIndex(bookId),
          saveChapterIndex: (bookId, index) => state.saveChapterIndex(bookId, index),
        },
        {
          kind: "chapter-replace",
          bookId: id,
          chapterNumber: num,
          fullText: content,
          versionSource: "manual",
        },
      );
      return c.json({ ok: true, chapterNumber: num, result });
    } catch (e) {
      return llmConfigResponse(c, e) ?? c.json({ error: String(e) }, 500);
    } finally {
      await releaseLock();
    }
  });

  // ── R103 批一/1799 号：正文批注（按章边车 CRUD；Rust books_state_routes
  // 镜像）——存储 story/runtime/chapter-NNNN.annotations.json（与上下文边车
  // 同目录族：章合并/重排产物重编号按 chapter-NNNN.* 前缀整族跟走）。GET 对
  // 盘上正文逐条派生锚定位四级与 stale（basedOnHash ≠ editorBaselineHash，
  // 与保存基线 409 同族）；写面 revision 递增 + 可选 expectedRevision（不符
  // 409 ANNOTATION_REVISION_CONFLICT，缺省跳过）。锚存储态两值 pending/
  // resolved；「已失锚」= location.status missing 的呈现态（失锚不清除）。

  const readAnnotationsFile = async (id: string, num: number): Promise<AnnotationFile> => {
    const path = join(state.bookDir(id), annotationsRelativePath(num));
    try {
      const text = await readFile(path, "utf-8");
      // 宽松读走 core 纯函数（1799 审查轮 A：形态错误与解析失败统一兜默认
      // 空表，与 Rust serde unwrap_or_else 同语义——不再把 TypeError 送进 GET）。
      return parseAnnotationsFile(text, num);
    } catch {
      return { version: 1, revision: 0, chapter: num, items: [] };
    }
  };

  const writeAnnotationsFile = async (id: string, file: AnnotationFile): Promise<void> => {
    await commitAtomicFileSet({
      rootDir: state.bookDir(id),
      writes: [
        {
          relativePath: annotationsRelativePath(file.chapter),
          content: `${JSON.stringify(file, null, 2)}\n`,
        },
      ],
    });
  };

  const readChapterDiskContent = async (
    id: string,
    num: number,
  ): Promise<string | null> => {
    const chaptersDir = join(state.bookDir(id), "chapters");
    const files = await readdir(chaptersDir).catch(() => [] as string[]);
    const match = findChapterFileByNumber(files, num);
    if (!match) return null;
    try {
      return await readFile(join(chaptersDir, match), "utf-8");
    } catch {
      return null;
    }
  };

  const chapterParam = (raw: string): number | null => {
    const num = Number.parseInt(raw, 10);
    return Number.isInteger(num) && num >= 1 ? num : null;
  };

  // ── R104 批一/1805 号：定稿重开影响清单（深化三 §3.2 + 深化四 §5.3 启发
  // 档）。预览只读（改前确认框数据源；body 带 content 新稿或 versionId 回滚
  // 目标稿，旧稿=盘上正文；检索命中由 computeChapterImpactPreview 注入）；
  // 未处理清单书级边车 story/runtime/impact-notices.json（入口拦截在 core
  // executeChapterReplace 事务内落盘——人工保存/版本恢复/代理整章替换三入
  // 口自动全覆盖，修订/重写链在各自回写段另挂）+「已知悉」消项。
  app.post("/api/v1/books/:id/chapters/:num/impact-preview", async (c) => {
    const id = c.req.param("id");
    const num = parseInt(c.req.param("num"), 10);
    const body = await c.req.json<{ content?: unknown; versionId?: unknown; mode?: unknown }>().catch(() => ({}) as { content?: unknown; versionId?: unknown; mode?: unknown });
    if (!Number.isInteger(num) || num < 1) {
      return c.json({ error: "Invalid chapter number" }, 400);
    }
    // R104 批四/1810 号：mode="static"=重写发起前的静态依赖提示——oldContent
    // 置空，差集=（body.content ?? 盘上正文）的实体全集，五类判定与精确档
    // 照常（newContent 基准=正文指纹）；只读预览不落账。content/versionId
    // 双缺省仅 static 模式允许（正文基准=盘上正文）。
    const isStatic = body.mode === "static";
    if (!isStatic && typeof body.content !== "string" && typeof body.versionId !== "string") {
      return c.json({ error: "impact preview requires content or versionId" }, 400);
    }
    try {
      let newContent: string;
      if (typeof body.content === "string") {
        newContent = body.content;
      } else if (typeof body.versionId === "string") {
        try {
          newContent = await readChapterVersion(state.bookDir(id), num, body.versionId as string);
        } catch (error) {
          // 版本查找失败（非法版本 id/缺文件）= 资源不存在 → 404（与版本
          // 恢复路由同码同文族）。
          return c.json({ error: error instanceof Error ? error.message : String(error) }, 404);
        }
      } else {
        const disk = await readChapterDiskContent(id, num);
        if (disk === null) {
          return c.json({ error: `Chapter ${num} not found.` }, 404);
        }
        newContent = disk;
      }
      let oldContent: string | null = "";
      if (!isStatic) {
        oldContent = await readChapterDiskContent(id, num);
        if (oldContent === null) {
          return c.json({ error: `Chapter ${num} not found.` }, 404);
        }
      }
      const index = await state.loadChapterIndex(id);
      const analysis = await computeChapterImpactPreview(state.bookDir(id), num, oldContent, newContent, index);
      return c.json({
        ok: true,
        chapterNumber: num,
        // 差集空且无过期派生物时派生零条目形态（第零道门：确认框不出现）。
        // R104 批三/1808 号：兜底补 staleDerivatives 空表——正常结果恒带此键
        // （computeImpactAnalysis 全量返回），Rust 腿 serde 默认对象同带空表，
        // 两腿纯润色响应键面一致。
        result: analysis ?? { highImpact: false, entityDelta: { added: [], removed: [] }, entries: [], staleDerivatives: [] },
      });
    } catch (e) {
      return llmConfigResponse(c, e) ?? c.json({ error: e instanceof Error ? e.message : String(e) }, 500);
    }
  });

  // GET 未处理清单（宽松读兜默认空表——坏 JSON/缺键不出 500）。
  app.get("/api/v1/books/:id/impact-notices", async (c) => {
    const id = c.req.param("id");
    try {
      const text = await readFile(join(state.bookDir(id), impactNoticesRelativePath()), "utf-8").catch(() => "");
      const file = parseImpactNoticesFile(text);
      return c.json({ ok: true, notices: file.notices });
    } catch (e) {
      return llmConfigResponse(c, e) ?? c.json({ error: e instanceof Error ? e.message : String(e) }, 500);
    }
  });

  // POST「已知悉」消项：body {sourceChapter?} 缺省=全部；返回移除数。
  app.post("/api/v1/books/:id/impact-notices/acknowledge", async (c) => {
    const id = c.req.param("id");
    const body = await c.req.json<{ sourceChapter?: unknown }>().catch(() => ({}) as { sourceChapter?: unknown });
    if (
      body.sourceChapter !== undefined &&
      (typeof body.sourceChapter !== "number" || !Number.isInteger(body.sourceChapter))
    ) {
      return c.json({ error: "sourceChapter must be an integer chapter number" }, 400);
    }
    const releaseLock = await state.acquireBookLock(id);
    try {
      const path = join(state.bookDir(id), impactNoticesRelativePath());
      const text = await readFile(path, "utf-8").catch(() => "");
      const { file, acknowledged } = acknowledgeImpactNotices(
        parseImpactNoticesFile(text),
        body.sourceChapter as number | undefined,
      );
      if (acknowledged > 0) {
        await writeTextAtomic(path, `${JSON.stringify(file, null, 2)}\n`);
      }
      return c.json({ ok: true, acknowledged });
    } catch (e) {
      return llmConfigResponse(c, e) ?? c.json({ error: e instanceof Error ? e.message : String(e) }, 500);
    } finally {
      await releaseLock();
    }
  });

  // ── R121 批一/1830 号：审校发现的处置账本（story/runtime/review-ledger.json）──
  // GET    /books/:id/review-ledger                 列表（宽松读 + stale 读面派生）
  // POST   /books/:id/review-ledger/dispositions    处置（修订号冲突 409）
  // POST   /books/:id/review-ledger/revoke          撤销（修订号冲突 409）
  // POST   /books/:id/review-ledger/filter          复跑过滤投影（审查管线与对跑共用）
  const readReviewLedgerFile = async (bookId: string): Promise<ReviewLedgerFile> => {
    const path = join(state.bookDir(bookId), reviewLedgerRelativePath());
    const text = await readFile(path, "utf-8").catch(() => "");
    return parseReviewLedgerFile(text);
  };

  const writeReviewLedgerFile = async (bookId: string, file: ReviewLedgerFile): Promise<void> => {
    const path = join(state.bookDir(bookId), reviewLedgerRelativePath());
    await mkdir(dirname(path), { recursive: true });
    await writeTextAtomic(path, `${JSON.stringify(file, null, 2)}\n`);
  };

  /** 章正文指纹；章文件缺失/读不到 → null（读面不臆测）。 */
  const ledgerChapterContent = async (
    bookId: string,
    chapter: number,
  ): Promise<string | null> => {
    const chaptersDir = join(state.bookDir(bookId), "chapters");
    const files = await readdir(chaptersDir).catch(() => [] as string[]);
    const match = findChapterFileByNumber(files, chapter);
    if (!match) return null;
    return readFile(join(chaptersDir, match), "utf-8").catch(() => null);
  };

  const ledgerChapterContentHash = async (
    bookId: string,
    chapter: number,
  ): Promise<string | null> => {
    const content = await ledgerChapterContent(bookId, chapter);
    return content === null ? null : chapterReviewContentHash(content, chapter);
  };

  const reviewLedgerRevisionConflict = (file: ReviewLedgerFile, expected: number) =>
    expected !== file.revision;

  app.get("/api/v1/books/:id/review-ledger", async (c) => {
    const id = c.req.param("id");
    try {
      const file = await readReviewLedgerFile(id);
      const hashByChapter = new Map<number, string>();
      for (const entry of file.entries) {
        if (hashByChapter.has(entry.chapter)) continue;
        const hash = await ledgerChapterContentHash(id, entry.chapter);
        if (hash !== null) hashByChapter.set(entry.chapter, hash);
      }
      return c.json({
        ok: true,
        version: file.version,
        revision: file.revision,
        entries: projectLedgerEntries(file.entries, hashByChapter),
      });
    } catch (e) {
      return llmConfigResponse(c, e) ?? c.json({ error: String(e) }, 500);
    }
  });

  app.post("/api/v1/books/:id/review-ledger/dispositions", async (c) => {
    const id = c.req.param("id");
    const body = await c.req.json<Record<string, unknown>>().catch(() => ({}) as Record<string, unknown>);
    const chapter = body.chapter;
    if (typeof chapter !== "number" || !Number.isInteger(chapter) || chapter < 1) {
      return c.json({ error: "chapter must be a positive integer" }, 400);
    }
    const text = body.text;
    if (typeof text !== "string" || normalizeFindingText(text).length === 0) {
      return c.json({ error: "text must be a non-empty string" }, 400);
    }
    const status = body.status;
    if (
      typeof status !== "string" ||
      !(REVIEW_DISPOSITION_STATUSES as readonly string[]).includes(status)
    ) {
      return c.json({ error: "status must be one of verified|author-intent|planned|ignored" }, 400);
    }
    const revision = body.revision;
    if (typeof revision !== "number" || !Number.isInteger(revision) || revision < 0) {
      return c.json({ error: "revision must be a non-negative integer" }, 400);
    }
    const category = typeof body.category === "string" ? body.category : undefined;
    const reason =
      typeof body.reason === "string" && normalizeFindingText(body.reason).length > 0
        ? body.reason
        : undefined;
    // R121 批二/1841 号：证据锚引文与三段说明（可选；缺省=保留既有）。引文由
    // 服务端在章正文里定位落锚——定位不到 400 同文案（两腿逐字同），宁可无锚
    // 不臆测；三段说明缺省保留既有、携带新值原位替换（apply 合并语义）。
    const evidenceQuote =
      typeof body.evidenceQuote === "string" && body.evidenceQuote.length > 0
        ? body.evidenceQuote
        : undefined;
    const nonEmptyText = (value: unknown): string | undefined =>
      typeof value === "string" && normalizeFindingText(value).length > 0 ? value : undefined;
    const alternativeExplanation = nonEmptyText(body.alternativeExplanation);
    const readerImpact = nonEmptyText(body.readerImpact);
    const fixSuggestion = nonEmptyText(body.fixSuggestion);
    const releaseLock = await state.acquireBookLock(id);
    try {
      const file = await readReviewLedgerFile(id);
      if (reviewLedgerRevisionConflict(file, revision)) {
        return c.json({ error: "review-ledger revision conflict", revision: file.revision }, 409);
      }
      // 带引文处置时一次读取正文：指纹与锚定位共用同一份内容（读取面一致）。
      const content =
        evidenceQuote === undefined
          ? null
          : await ledgerChapterContent(id, chapter);
      const contentHash = content === null
        ? await ledgerChapterContentHash(id, chapter)
        : chapterReviewContentHash(content, chapter);
      if (contentHash === null) {
        return c.json({ error: "chapter not found" }, 404);
      }
      let evidence: EvidenceAnchor | undefined;
      if (evidenceQuote !== undefined) {
        const resolved = content === null ? null : resolveEvidenceAnchor(content, evidenceQuote);
        if (resolved === null) {
          return c.json({ error: "evidence quote not found in chapter" }, 400);
        }
        evidence = resolved;
      }
      const { file: next, entry } = applyReviewDisposition(file, {
        chapter,
        category,
        text,
        status: status as (typeof REVIEW_DISPOSITION_STATUSES)[number],
        reason,
        contentHash,
        now: new Date().toISOString(),
        evidence,
        alternativeExplanation,
        readerImpact,
        fixSuggestion,
      });
      await writeReviewLedgerFile(id, next);
      return c.json({ ok: true, revision: next.revision, entry });
    } catch (e) {
      return llmConfigResponse(c, e) ?? c.json({ error: String(e) }, 500);
    } finally {
      await releaseLock();
    }
  });

  app.post("/api/v1/books/:id/review-ledger/revoke", async (c) => {
    const id = c.req.param("id");
    const body = await c.req.json<Record<string, unknown>>().catch(() => ({}) as Record<string, unknown>);
    const entryId = body.id;
    if (typeof entryId !== "string" || entryId.length === 0) {
      return c.json({ error: "id must be a non-empty string" }, 400);
    }
    const revision = body.revision;
    if (typeof revision !== "number" || !Number.isInteger(revision) || revision < 0) {
      return c.json({ error: "revision must be a non-negative integer" }, 400);
    }
    const releaseLock = await state.acquireBookLock(id);
    try {
      const file = await readReviewLedgerFile(id);
      if (reviewLedgerRevisionConflict(file, revision)) {
        return c.json({ error: "review-ledger revision conflict", revision: file.revision }, 409);
      }
      const { file: next, removed } = revokeReviewDisposition(file, { id: entryId });
      if (removed) await writeReviewLedgerFile(id, next);
      return c.json({ ok: true, revision: next.revision, removed });
    } catch (e) {
      return llmConfigResponse(c, e) ?? c.json({ error: String(e) }, 500);
    } finally {
      await releaseLock();
    }
  });

  app.post("/api/v1/books/:id/review-ledger/filter", async (c) => {
    const id = c.req.param("id");
    const body = await c.req.json<Record<string, unknown>>().catch(() => ({}) as Record<string, unknown>);
    const chapter = body.chapter;
    if (typeof chapter !== "number" || !Number.isInteger(chapter) || chapter < 1) {
      return c.json({ error: "chapter must be a positive integer" }, 400);
    }
    const rawFindings = body.findings;
    if (!Array.isArray(rawFindings)) {
      return c.json({ error: "findings must be an array" }, 400);
    }
    const findings: LedgerFinding[] = [];
    for (const item of rawFindings) {
      const record = (item && typeof item === "object" ? item : {}) as Record<string, unknown>;
      const text = record.text;
      if (typeof text !== "string" || normalizeFindingText(text).length === 0) {
        return c.json({ error: "finding.text must be a non-empty string" }, 400);
      }
      findings.push({
        text,
        ...(typeof record.category === "string" ? { category: record.category } : {}),
      });
    }
    try {
      let contentHash = typeof body.contentHash === "string" && body.contentHash.length > 0
        ? body.contentHash
        : undefined;
      if (contentHash === undefined) {
        contentHash = (await ledgerChapterContentHash(id, chapter)) ?? undefined;
        if (contentHash === undefined) {
          return c.json({ error: "chapter not found" }, 404);
        }
      }
      const file = await readReviewLedgerFile(id);
      const result = filterFindingsByLedger(findings, file.entries, chapter, contentHash);
      return c.json({
        ok: true,
        reported: result.reported,
        swallowed: result.swallowed,
        staleEntryIds: result.staleEntryIds,
      });
    } catch (e) {
      return llmConfigResponse(c, e) ?? c.json({ error: String(e) }, 500);
    }
  });

  const annotationRevisionConflict = (
    file: AnnotationFile,
    expected: number | undefined,
  ): { error: string; code: string; revision: number } | null => {
    if (expected !== undefined && expected !== file.revision) {
      return {
        error: "Annotations were modified elsewhere. Reload the list before saving.",
        code: "ANNOTATION_REVISION_CONFLICT",
        revision: file.revision,
      };
    }
    return null;
  };

  app.get("/api/v1/books/:id/chapters/:num/annotations", async (c) => {
    const id = c.req.param("id");
    const num = chapterParam(c.req.param("num"));
    if (num === null) {
      return c.json({ error: `Chapter ${c.req.param("num")} not found.` }, 404);
    }
    const content = await readChapterDiskContent(id, num);
    if (content === null) {
      return c.json({ error: `Chapter ${num} not found.` }, 404);
    }
    const file = await readAnnotationsFile(id, num);
    // R103 批三/1803 模糊重定位可选：?fuzzy=0 → 严格呈现面（fuzzy 级视为
    // 失锚；stale 派生不受影响）。缺省行为与批一完全一致。
    const strictAnchors = c.req.query("fuzzy") === "0";
    const { items, staleCount } = annotateView(
      content,
      file,
      strictAnchors ? { allowFuzzy: false } : undefined,
    );
    return c.json({
      version: file.version,
      revision: file.revision,
      chapter: file.chapter,
      items,
      staleCount,
    });
  });

  app.post("/api/v1/books/:id/chapters/:num/annotations", async (c) => {
    const id = c.req.param("id");
    const num = chapterParam(c.req.param("num"));
    if (num === null) {
      return c.json({ error: `Chapter ${c.req.param("num")} not found.` }, 404);
    }
    const body = await c.req
      .json<{
        content?: string;
        quote?: string;
        prefix?: string;
        suffix?: string;
        start?: number;
        end?: number;
        basedOnHash?: string;
      }>()
      .catch(() => ({}) as Record<string, never>);
    const content = typeof body.content === "string" ? body.content : "";
    const quote = typeof body.quote === "string" ? body.quote : "";
    const prefix = typeof body.prefix === "string" ? body.prefix : "";
    const suffix = typeof body.suffix === "string" ? body.suffix : "";
    const invalid = validateAnnotationInput({ content, quote, prefix, suffix });
    if (invalid) return c.json({ error: invalid }, 400);
    const start = typeof body.start === "number" && Number.isInteger(body.start) && body.start >= 0 ? body.start : 0;
    const end = typeof body.end === "number" && Number.isInteger(body.end) && body.end >= 0 ? body.end : 0;
    const diskContent = await readChapterDiskContent(id, num);
    if (diskContent === null) {
      return c.json({ error: `Chapter ${num} not found.` }, 404);
    }
    const basedOnHash =
      typeof body.basedOnHash === "string" && body.basedOnHash.length > 0
        ? body.basedOnHash
        : editorBaselineHash(diskContent);
    const releaseLock = await state.acquireBookLock(id);
    try {
      const file = await readAnnotationsFile(id, num);
      if (file.items.length >= MAX_ANNOTATIONS_PER_CHAPTER) {
        return c.json({ error: "annotation count exceeds the per-chapter limit" }, 400);
      }
      const item: AnnotationItem = {
        id: nextAnnotationId(file.items),
        status: "pending",
        content,
        anchor: { quote, prefix, suffix, start, end },
        basedOnHash,
        createdAt: new Date().toISOString(),
        resolvedAt: null,
        resolution: null,
        replies: [],
      };
      const nextFile: AnnotationFile = {
        version: 1,
        revision: file.revision + 1,
        chapter: num,
        items: [...file.items, item],
      };
      await writeAnnotationsFile(id, nextFile);
      return c.json({ item, revision: nextFile.revision }, 201);
    } finally {
      await releaseLock();
    }
  });

  app.patch("/api/v1/books/:id/chapters/:num/annotations/:annotationId", async (c) => {
    const id = c.req.param("id");
    const num = chapterParam(c.req.param("num"));
    const annotationId = c.req.param("annotationId");
    if (num === null) {
      return c.json({ error: `Chapter ${c.req.param("num")} not found.` }, 404);
    }
    const body = await c.req
      .json<{ content?: string; status?: string; expectedRevision?: number }>()
      .catch(() => ({}) as Record<string, never>);
    const releaseLock = await state.acquireBookLock(id);
    try {
      const file = await readAnnotationsFile(id, num);
      const conflict = annotationRevisionConflict(file, body.expectedRevision);
      if (conflict) return c.json(conflict, 409);
      const index = file.items.findIndex((item) => item.id === annotationId);
      if (index < 0) {
        return c.json({ error: `Annotation ${annotationId} not found` }, 404);
      }
      const current = file.items[index]!;
      let item: AnnotationItem = { ...current, anchor: { ...current.anchor } };
      if (typeof body.content === "string") {
        const invalid = validateAnnotationInput({
          content: body.content,
          quote: item.anchor.quote,
          prefix: "",
          suffix: "",
        });
        if (invalid) return c.json({ error: invalid }, 400);
        item = { ...item, content: body.content };
      }
      if (body.status !== undefined) {
        if (body.status === "resolved") {
          item = {
            ...item,
            status: "resolved",
            resolvedAt: new Date().toISOString(),
            resolution: { mode: "manual" },
          };
        } else if (body.status === "pending") {
          item = { ...item, status: "pending", resolvedAt: null, resolution: null };
        } else {
          return c.json({ error: "status must be pending or resolved" }, 400);
        }
      }
      const items = file.items.map((entry, at) => (at === index ? item : entry));
      const nextFile: AnnotationFile = { ...file, revision: file.revision + 1, items };
      await writeAnnotationsFile(id, nextFile);
      return c.json({ item, revision: nextFile.revision });
    } finally {
      await releaseLock();
    }
  });

  app.delete("/api/v1/books/:id/chapters/:num/annotations/:annotationId", async (c) => {
    const id = c.req.param("id");
    const num = chapterParam(c.req.param("num"));
    const annotationId = c.req.param("annotationId");
    if (num === null) {
      return c.json({ error: `Chapter ${c.req.param("num")} not found.` }, 404);
    }
    const expectedRaw = c.req.query("expectedRevision");
    const expectedRevision =
      typeof expectedRaw === "string" && /^\d+$/u.test(expectedRaw)
        ? Number.parseInt(expectedRaw, 10)
        : undefined;
    const releaseLock = await state.acquireBookLock(id);
    try {
      const file = await readAnnotationsFile(id, num);
      const conflict = annotationRevisionConflict(file, expectedRevision);
      if (conflict) return c.json(conflict, 409);
      const index = file.items.findIndex((item) => item.id === annotationId);
      if (index < 0) {
        return c.json({ error: `Annotation ${annotationId} not found` }, 404);
      }
      // R103 批三/1803 回收站（R60 惯用形）：删除迁入批注回收站边车
      // （chapter-NNNN.annotation-trash.json，同族前缀整族跟走），可恢复
      // 不真删；trash 同 id 互斥由「现存与 trash 无交集」保证（restore
      // 时才可能撞 id，撞则 409 不覆盖）。
      const removed = file.items[index]!;
      const items = file.items.filter((_, at) => at !== index);
      const nextFile: AnnotationFile = { ...file, revision: file.revision + 1, items };
      const trash = await readTrashFile(id, num);
      const nextTrash: AnnotationTrashFile = {
        ...trash,
        revision: trash.revision + 1,
        items: [...trash.items, { item: removed, trashedAt: new Date().toISOString() }],
      };
      await writeAnnotationsFile(id, nextFile);
      await writeTrashFile(id, nextTrash);
      return c.json({ ok: true, revision: nextFile.revision, removedId: annotationId });
    } finally {
      await releaseLock();
    }
  });

  // ── R103 批三/1803：批注回复 + 回收站（R60 惯用形；Rust 同契约）────
  //
  // POST   …/annotations/:annotationId/replies                加回复（201）
  // DELETE …/annotations/:annotationId/replies/:replyId       删回复
  // GET    …/annotations/trash                                回收站列表
  // POST   …/annotations/trash/:annotationId/restore          恢复（id 冲突 409 不覆盖）
  // DELETE …/annotations/trash/:annotationId                  清除单项
  // POST   …/annotations/trash/purge                          清空（只清现存条目）
  //
  // 回复存批注条目 replies（r-NNNNNN 批注内递增；批一落盘文件缺键容忍默认
  // 空表）。DELETE 批注=迁入回收站；恢复保留原 id 与状态，撞现存 id 409。

  const readTrashFile = async (id: string, num: number): Promise<AnnotationTrashFile> => {
    const path = join(state.bookDir(id), annotationTrashRelativePath(num));
    try {
      return parseAnnotationTrashFile(await readFile(path, "utf-8"), num);
    } catch {
      return { version: 1, revision: 0, chapter: num, items: [] };
    }
  };

  const writeTrashFile = async (id: string, file: AnnotationTrashFile): Promise<void> => {
    await commitAtomicFileSet({
      rootDir: state.bookDir(id),
      writes: [
        {
          relativePath: annotationTrashRelativePath(file.chapter),
          content: `${JSON.stringify(file, null, 2)}\n`,
        },
      ],
    });
  };

  app.post("/api/v1/books/:id/chapters/:num/annotations/:annotationId/replies", async (c) => {
    const id = c.req.param("id");
    const num = chapterParam(c.req.param("num"));
    const annotationId = c.req.param("annotationId");
    if (num === null) {
      return c.json({ error: `Chapter ${c.req.param("num")} not found.` }, 404);
    }
    const body = await c.req
      .json<{ content?: string; expectedRevision?: number }>()
      .catch(() => ({}) as Record<string, never>);
    const content = typeof body.content === "string" ? body.content : "";
    const invalid = validateAnnotationReplyInput(content);
    if (invalid) return c.json({ error: invalid }, 400);
    const releaseLock = await state.acquireBookLock(id);
    try {
      const file = await readAnnotationsFile(id, num);
      const conflict = annotationRevisionConflict(file, body.expectedRevision);
      if (conflict) return c.json(conflict, 409);
      const index = file.items.findIndex((item) => item.id === annotationId);
      if (index < 0) {
        return c.json({ error: `Annotation ${annotationId} not found` }, 404);
      }
      const current = file.items[index]!;
      const reply = {
        id: nextReplyId(current.replies),
        content,
        createdAt: new Date().toISOString(),
      };
      const item: AnnotationItem = { ...current, replies: [...current.replies, reply] };
      const items = file.items.map((entry, at) => (at === index ? item : entry));
      const nextFile: AnnotationFile = { ...file, revision: file.revision + 1, items };
      await writeAnnotationsFile(id, nextFile);
      return c.json({ item, reply, revision: nextFile.revision }, 201);
    } finally {
      await releaseLock();
    }
  });

  app.delete(
    "/api/v1/books/:id/chapters/:num/annotations/:annotationId/replies/:replyId",
    async (c) => {
      const id = c.req.param("id");
      const num = chapterParam(c.req.param("num"));
      const annotationId = c.req.param("annotationId");
      const replyId = c.req.param("replyId");
      if (num === null) {
        return c.json({ error: `Chapter ${c.req.param("num")} not found.` }, 404);
      }
      const expectedRaw = c.req.query("expectedRevision");
      const expectedRevision =
        typeof expectedRaw === "string" && /^\d+$/u.test(expectedRaw)
          ? Number.parseInt(expectedRaw, 10)
          : undefined;
      const releaseLock = await state.acquireBookLock(id);
      try {
        const file = await readAnnotationsFile(id, num);
        const conflict = annotationRevisionConflict(file, expectedRevision);
        if (conflict) return c.json(conflict, 409);
        const index = file.items.findIndex((item) => item.id === annotationId);
        if (index < 0) {
          return c.json({ error: `Annotation ${annotationId} not found` }, 404);
        }
        const current = file.items[index]!;
        const replyIndex = current.replies.findIndex((reply) => reply.id === replyId);
        if (replyIndex < 0) {
          return c.json({ error: `Reply ${replyId} not found` }, 404);
        }
        const item: AnnotationItem = {
          ...current,
          replies: current.replies.filter((_, at) => at !== replyIndex),
        };
        const items = file.items.map((entry, at) => (at === index ? item : entry));
        const nextFile: AnnotationFile = { ...file, revision: file.revision + 1, items };
        await writeAnnotationsFile(id, nextFile);
        return c.json({ ok: true, revision: nextFile.revision, removedId: replyId });
      } finally {
        await releaseLock();
      }
    },
  );

  app.get("/api/v1/books/:id/chapters/:num/annotations/trash", async (c) => {
    const id = c.req.param("id");
    const num = chapterParam(c.req.param("num"));
    if (num === null) {
      return c.json({ error: `Chapter ${c.req.param("num")} not found.` }, 404);
    }
    const diskContent = await readChapterDiskContent(id, num);
    if (diskContent === null) {
      return c.json({ error: `Chapter ${num} not found.` }, 404);
    }
    const file = await readTrashFile(id, num);
    return c.json({
      version: file.version,
      revision: file.revision,
      chapter: file.chapter,
      items: file.items,
    });
  });

  app.post("/api/v1/books/:id/chapters/:num/annotations/trash/purge", async (c) => {
    const id = c.req.param("id");
    const num = chapterParam(c.req.param("num"));
    if (num === null) {
      return c.json({ error: `Chapter ${c.req.param("num")} not found.` }, 404);
    }
    const diskContent = await readChapterDiskContent(id, num);
    if (diskContent === null) {
      return c.json({ error: `Chapter ${num} not found.` }, 404);
    }
    const releaseLock = await state.acquireBookLock(id);
    try {
      const trash = await readTrashFile(id, num);
      // R60 惯用形：清空只清现存条目（重置空表；不做快照外删除）。
      const purgedCount = trash.items.length;
      const nextTrash: AnnotationTrashFile = {
        ...trash,
        revision: trash.revision + 1,
        items: [],
      };
      await writeTrashFile(id, nextTrash);
      return c.json({ ok: true, revision: nextTrash.revision, purgedCount });
    } finally {
      await releaseLock();
    }
  });

  app.post("/api/v1/books/:id/chapters/:num/annotations/trash/:annotationId/restore", async (c) => {
    const id = c.req.param("id");
    const num = chapterParam(c.req.param("num"));
    const annotationId = c.req.param("annotationId");
    if (num === null) {
      return c.json({ error: `Chapter ${c.req.param("num")} not found.` }, 404);
    }
    const releaseLock = await state.acquireBookLock(id);
    try {
      const trash = await readTrashFile(id, num);
      const entryIndex = trash.items.findIndex((entry) => entry.item.id === annotationId);
      if (entryIndex < 0) {
        return c.json({ error: `Trashed annotation ${annotationId} not found` }, 404);
      }
      const restored = trash.items[entryIndex]!.item;
      const file = await readAnnotationsFile(id, num);
      // 恢复不覆盖：撞现存 id → 409（一个不移，R60 惯用形）。
      if (file.items.some((item) => item.id === annotationId)) {
        return c.json(
          {
            error: `Annotation ${annotationId} already exists`,
            code: "ANNOTATION_TRASH_RESTORE_CONFLICT",
          },
          409,
        );
      }
      const nextFile: AnnotationFile = {
        ...file,
        revision: file.revision + 1,
        items: [...file.items, restored],
      };
      const nextTrash: AnnotationTrashFile = {
        ...trash,
        revision: trash.revision + 1,
        items: trash.items.filter((_, at) => at !== entryIndex),
      };
      await writeAnnotationsFile(id, nextFile);
      await writeTrashFile(id, nextTrash);
      return c.json({
        ok: true,
        revision: nextFile.revision,
        restoredId: annotationId,
        item: restored,
      });
    } finally {
      await releaseLock();
    }
  });

  app.delete("/api/v1/books/:id/chapters/:num/annotations/trash/:annotationId", async (c) => {
    const id = c.req.param("id");
    const num = chapterParam(c.req.param("num"));
    const annotationId = c.req.param("annotationId");
    if (num === null) {
      return c.json({ error: `Chapter ${c.req.param("num")} not found.` }, 404);
    }
    const releaseLock = await state.acquireBookLock(id);
    try {
      const trash = await readTrashFile(id, num);
      const entryIndex = trash.items.findIndex((entry) => entry.item.id === annotationId);
      if (entryIndex < 0) {
        return c.json({ error: `Trashed annotation ${annotationId} not found` }, 404);
      }
      const nextTrash: AnnotationTrashFile = {
        ...trash,
        revision: trash.revision + 1,
        items: trash.items.filter((_, at) => at !== entryIndex),
      };
      await writeTrashFile(id, nextTrash);
      return c.json({ ok: true, revision: nextTrash.revision, removedId: annotationId });
    } finally {
      await releaseLock();
    }
  });

  // ── R103 批二/1802 号：批注统一修改（候选留存 + 逐块采纳）────────
  //
  // POST  …/annotations/revise                            LLM 修改报告 → 回链校验 → 覆写候选边车（201）
  // GET   …/annotations/candidates                        候选读取（含 contentStale 派生）
  // POST  …/annotations/candidates/:annotationId/adopt    块采纳（正文替换 + 批注转 adopted + 块标 adopted）
  // POST  …/annotations/candidates/:annotationId/dismiss  块忽略（仅候选边车）
  //
  // 候选边车 story/runtime/chapter-NNNN.annotation-candidates.json（与批注
  // 边车同族前缀：章合并/重排产物重编号整族跟走；章替换事务 clear 保留名单
  // 同族补该后缀——1800 号「保存删光批注」教训不重演）。basedOnHash 记生成
  // 时正文指纹；采纳前盘上正文指纹必须与之相等，否则 409
  // ANNOTATION_CANDIDATE_BASELINE_CONFLICT（正文已变的候选不被采纳）。

  const readCandidatesFile = async (id: string, num: number): Promise<AnnotationCandidatesFile> => {
    const path = join(state.bookDir(id), candidatesRelativePath(num));
    try {
      return parseCandidatesFile(await readFile(path, "utf-8"), num);
    } catch {
      return { version: 1, revision: 0, chapter: num, basedOnHash: "", createdAt: "", blocks: [] };
    }
  };

  const writeCandidatesFile = async (id: string, file: AnnotationCandidatesFile): Promise<void> => {
    await commitAtomicFileSet({
      rootDir: state.bookDir(id),
      writes: [
        {
          relativePath: candidatesRelativePath(file.chapter),
          content: `${JSON.stringify(file, null, 2)}\n`,
        },
      ],
    });
  };

  const candidateBaselineConflict = (file: AnnotationCandidatesFile, diskContent: string) =>
    file.basedOnHash.length > 0 && file.basedOnHash !== editorBaselineHash(diskContent)
      ? {
          error:
            "Chapter was modified since these suggestions were generated. Re-run annotation revise.",
          code: "ANNOTATION_CANDIDATE_BASELINE_CONFLICT",
          basedOnHash: file.basedOnHash,
        }
      : null;

  app.post("/api/v1/books/:id/chapters/:num/annotations/revise", async (c) => {
    const id = c.req.param("id");
    const num = chapterParam(c.req.param("num"));
    if (num === null) {
      return c.json({ error: `Chapter ${c.req.param("num")} not found.` }, 404);
    }
    const releaseLock = await state.acquireBookLock(id);
    try {
      const diskContent = await readChapterDiskContent(id, num);
      if (diskContent === null) {
        return c.json({ error: `Chapter ${num} not found.` }, 404);
      }
      const annotations = await readAnnotationsFile(id, num);
      const pending = annotations.items.filter((item) => item.status === "pending");
      if (pending.length === 0) {
        return c.json({ error: "no pending annotations to revise" }, 400);
      }
      if (pending.length > MAX_ANNOTATIONS_PER_REVISE) {
        return c.json(
          { error: `annotation revise supports at most ${MAX_ANNOTATIONS_PER_REVISE} pending annotations per call` },
          400,
        );
      }
      // 全程书锁（回链校验所对的 pending 集在 LLM 调用期间不许变）。
      const existing = await readCandidatesFile(id, num);
      const book = await state.loadBookConfig(id);
      const language = book.language === "en" ? "en" : "zh";
      const pipelineConfig = await buildPipelineConfig({ bookIdForSettings: id });
      const annotationLines = pending
        .map((item) => `- ${item.id}: ${item.content}（${language === "en" ? "quote" : "引文"}：${item.anchor.quote}）`)
        .join("\n");
      const system = language === "en"
        ? [
            "You are a fiction editor making targeted revisions to chapter content based on reader annotations.",
            'Output only one JSON object, nothing else: {"blocks":[{"annotationId":"annotation id","summary":"one-line rationale","find":"verbatim source text from the chapter","replace":"revised text","findStart":start,"findEnd":end}]}',
            "findEnd is exclusive, in UTF-16 code units, counting the title line from 0.",
            "Rules: annotationId must be one of the given annotation ids, at most one block per annotation; find must match the chapter verbatim and agree with findStart/findEnd exactly; omit annotations you do not change; blocks may be empty.",
          ].join("\n")
        : [
            "你是小说编辑，针对读者批注对章节正文做定点修改。",
            '只输出一个 JSON 对象，不要输出其他文字：{"blocks":[{"annotationId":"批注编号","summary":"一句话修改说明","find":"要替换的原文字面（逐字来自正文）","replace":"改后的文字","findStart":起始下标,"findEnd":结束下标}]}',
            "findEnd 不含端点，UTF-16 码元下标，含标题行从 0 起算。",
            "规则：annotationId 必须使用给出的批注编号，每条批注至多一块；find 必须逐字来自正文且与 findStart/findEnd 完全一致；不需要修改的批注不要输出块；blocks 可以为空数组。",
          ].join("\n");
      const user = language === "en"
        ? [`Book: ${book.title}`, `Chapter: ${num}`, "Pending annotations:", annotationLines, "Chapter content:", diskContent].join("\n")
        : [`书名：${book.title}`, `章节：第${num}章`, "未决批注：", annotationLines, "正文：", diskContent].join("\n");
      const response = await runWorkerAgent(
        pipelineConfig.client,
        pipelineConfig.model,
        [
          { role: "system", content: system },
          { role: "user", content: user },
        ],
        { maxTokens: 4096, signal: c.req.raw.signal },
      );
      // 回链校验：任一块引用未知/非未决编号或 find 未逐字命中 → 整份失败不落盘。
      const report = parseModificationReport(response.content, diskContent, pending);
      if (!report.ok) {
        return c.json({ error: report.error }, 500);
      }
      const candidatesFile: AnnotationCandidatesFile = {
        version: 1,
        revision: existing.revision + 1,
        chapter: num,
        basedOnHash: editorBaselineHash(diskContent),
        createdAt: new Date().toISOString(),
        blocks: report.blocks.map((block) => ({ ...block, status: "pending" as AnnotationCandidateStatus })),
      };
      await writeCandidatesFile(id, candidatesFile);
      return c.json({ ...candidatesFile, contentStale: false }, 201);
    } catch (e) {
      return llmConfigResponse(c, e) ?? c.json({ error: e instanceof Error ? e.message : String(e) }, 500);
    } finally {
      await releaseLock();
    }
  });

  app.get("/api/v1/books/:id/chapters/:num/annotations/candidates", async (c) => {
    const id = c.req.param("id");
    const num = chapterParam(c.req.param("num"));
    if (num === null) {
      return c.json({ error: `Chapter ${c.req.param("num")} not found.` }, 404);
    }
    const diskContent = await readChapterDiskContent(id, num);
    if (diskContent === null) {
      return c.json({ error: `Chapter ${num} not found.` }, 404);
    }
    const file = await readCandidatesFile(id, num);
    const contentStale =
      file.basedOnHash.length > 0 && file.basedOnHash !== editorBaselineHash(diskContent);
    return c.json({ ...file, contentStale });
  });

  app.post("/api/v1/books/:id/chapters/:num/annotations/candidates/:annotationId/adopt", async (c) => {
    const id = c.req.param("id");
    const num = chapterParam(c.req.param("num"));
    const annotationId = c.req.param("annotationId");
    if (num === null) {
      return c.json({ error: `Chapter ${c.req.param("num")} not found.` }, 404);
    }
    const releaseLock = await state.acquireBookLock(id);
    try {
      const diskContent = await readChapterDiskContent(id, num);
      if (diskContent === null) {
        return c.json({ error: `Chapter ${num} not found.` }, 404);
      }
      const candidates = await readCandidatesFile(id, num);
      if (candidates.revision === 0) {
        return c.json({ error: "annotation candidates not found" }, 404);
      }
      const block = candidates.blocks.find((entry) => entry.annotationId === annotationId);
      if (!block || block.status !== "pending") {
        return c.json({ error: `Candidate block for annotation ${annotationId} not found` }, 404);
      }
      // 基线守卫：盘上正文指纹 ≠ 生成时指纹 → 409（正文已变的候选不被采纳）。
      const conflict = candidateBaselineConflict(candidates, diskContent);
      if (conflict) return c.json(conflict, 409);
      // 双保险：find 区间逐字核实（基线相等下不可达，防写入面漂移）。
      if (diskContent.slice(block.findStart, block.findEnd) !== block.find) {
        return c.json(
          {
            error:
              "Chapter was modified since these suggestions were generated. Re-run annotation revise.",
            code: "ANNOTATION_CANDIDATE_BASELINE_CONFLICT",
            basedOnHash: candidates.basedOnHash,
          },
          409,
        );
      }
      const annotations = await readAnnotationsFile(id, num);
      const annotationIndex = annotations.items.findIndex((item) => item.id === annotationId);
      if (annotationIndex < 0) {
        return c.json({ error: `Annotation ${annotationId} not found` }, 404);
      }
      const newContent = applyCandidateBlock(diskContent, block);
      // 章替换事务（版本账本 versionSource=revision；clear 保留名单含批注/候选边车）。
      await executeEditTransaction(
        {
          bookDir: (bookId) => state.bookDir(bookId),
          loadChapterIndex: (bookId) => state.loadChapterIndex(bookId),
          saveChapterIndex: (bookId, index) => state.saveChapterIndex(bookId, index),
        },
        {
          kind: "chapter-replace",
          bookId: id,
          chapterNumber: num,
          fullText: newContent,
          versionSource: "revision",
        },
      );
      // 批注转已解决（resolution.mode="adopted"）。
      const now = new Date().toISOString();
      const nextItems = annotations.items.map((entry, at) =>
        at === annotationIndex
          ? { ...entry, status: "resolved" as const, resolvedAt: now, resolution: { mode: "adopted" as const } }
          : entry,
      );
      const nextAnnotations: AnnotationFile = {
        ...annotations,
        revision: annotations.revision + 1,
        items: nextItems,
      };
      await writeAnnotationsFile(id, nextAnnotations);
      // 候选块标 adopted 并重定基线：三块可独立采纳——采纳一块后正文已变，
      // 其余 pending 块按本块替换的长度差平移区间、basedOnHash 更新为盘上
      // 新正文指纹（事务补尾换行——基线哈希必须对盘上真值取，否则下轮
      // GET contentStale 与文件级 409 守卫恒误报）；与本块区间重叠的 pending
      // 块随采纳自动忽略（该区域已被改写，保留只会产出误导性 409）。
      const persistedContent = await readChapterDiskContent(id, num);
      if (persistedContent === null) {
        return c.json({ error: `Chapter ${num} not found.` }, 404);
      }
      const delta = block.replace.length - (block.findEnd - block.findStart);
      const nextCandidates: AnnotationCandidatesFile = {
        ...candidates,
        revision: candidates.revision + 1,
        basedOnHash: editorBaselineHash(persistedContent),
        blocks: candidates.blocks.map((entry) => {
          if (entry.annotationId === annotationId) {
            return { ...entry, status: "adopted" as const };
          }
          if (entry.status !== "pending") return entry;
          if (entry.findStart >= block.findEnd) {
            return {
              ...entry,
              findStart: entry.findStart + delta,
              findEnd: entry.findEnd + delta,
            };
          }
          if (entry.findEnd <= block.findStart) return entry;
          return { ...entry, status: "dismissed" as const };
        }),
      };
      await writeCandidatesFile(id, nextCandidates);
      return c.json({
        ok: true,
        annotationId,
        revision: nextAnnotations.revision,
        candidatesRevision: nextCandidates.revision,
        content: newContent,
      });
    } finally {
      await releaseLock();
    }
  });

  app.post("/api/v1/books/:id/chapters/:num/annotations/candidates/:annotationId/dismiss", async (c) => {
    const id = c.req.param("id");
    const num = chapterParam(c.req.param("num"));
    const annotationId = c.req.param("annotationId");
    if (num === null) {
      return c.json({ error: `Chapter ${c.req.param("num")} not found.` }, 404);
    }
    const releaseLock = await state.acquireBookLock(id);
    try {
      const diskContent = await readChapterDiskContent(id, num);
      if (diskContent === null) {
        return c.json({ error: `Chapter ${num} not found.` }, 404);
      }
      const candidates = await readCandidatesFile(id, num);
      if (candidates.revision === 0) {
        return c.json({ error: "annotation candidates not found" }, 404);
      }
      const block = candidates.blocks.find((entry) => entry.annotationId === annotationId);
      if (!block || block.status !== "pending") {
        return c.json({ error: `Candidate block for annotation ${annotationId} not found` }, 404);
      }
      const nextCandidates: AnnotationCandidatesFile = {
        ...candidates,
        revision: candidates.revision + 1,
        blocks: candidates.blocks.map((entry) =>
          entry.annotationId === annotationId ? { ...entry, status: "dismissed" as const } : entry,
        ),
      };
      await writeCandidatesFile(id, nextCandidates);
      return c.json({ ok: true, annotationId, candidatesRevision: nextCandidates.revision });
    } finally {
      await releaseLock();
    }
  });

  // ── R48a/1641 号：章节结构操作三事务（Rust interaction/chapter_structure.rs
  // 镜像）：staging 两相原子（core commitAtomicFileSet 单提交）+ 章集合
  // revision 乐观并发（expectedRevision 不符 409 CHAPTER_SET_CONFLICT，缺省
  // 跳过）+ 事务完成后单事件广播 chapter:restructured（防重编号窗口期事件
  // 风暴——1638 号风险对策）。负路径文案与状态码与 Rust 逐字对齐。

  const structureDeps = (id: string) => ({
    bookDir: state.bookDir(id),
    loadChapterIndex: () => state.loadChapterIndex(id),
  });

  const structureErrorResponse = (
    c: Context,
    e: unknown,
  ) => {
    if (e instanceof ChapterStructureError) {
      return c.json(
        { error: e.message, ...(e.code ? { code: e.code } : {}) },
        e.status as 400 | 404 | 409,
      );
    }
    return llmConfigResponse(c, e) ?? c.json({ error: String(e) }, 500);
  };

  app.post("/api/v1/books/:id/chapters/:num/split", async (c) => {
    const id = c.req.param("id");
    const num = parseInt(c.req.param("num"), 10);
    const body = await c.req
      .json<{ offset?: number; expectedRevision?: string }>()
      .catch(() => ({}) as { offset?: number; expectedRevision?: string });
    // Rust ts_parse_int NaN 同款：非法章号 500 逐字文案。
    if (!Number.isInteger(num) || num < 1) {
      return c.json({ error: `Chapter ${c.req.param("num")} not found.` }, 500);
    }
    if (typeof body.offset !== "number" || !Number.isInteger(body.offset) || body.offset < 0) {
      return c.json({ error: "Split offset is required." }, 400);
    }
    const releaseLock = await state.acquireBookLock(id);
    try {
      const outcome = await splitChapter(
        structureDeps(id),
        id,
        num,
        body.offset,
        body.expectedRevision,
      );
      broadcast("chapter:restructured", { bookId: id, op: outcome.op });
      return c.json({ ok: true, ...outcome });
    } catch (e) {
      return structureErrorResponse(c, e);
    } finally {
      await releaseLock();
    }
  });

  app.post("/api/v1/books/:id/chapters/:num/merge", async (c) => {
    const id = c.req.param("id");
    const num = parseInt(c.req.param("num"), 10);
    const body = await c.req
      .json<{ mergeWith?: number; separator?: string; expectedRevision?: string }>()
      .catch(() => ({}) as { mergeWith?: number; separator?: string; expectedRevision?: string });
    if (!Number.isInteger(num) || num < 1) {
      return c.json({ error: `Chapter ${c.req.param("num")} not found.` }, 500);
    }
    if (typeof body.mergeWith !== "number" || !Number.isInteger(body.mergeWith) || body.mergeWith < 1) {
      return c.json({ error: "Merge target chapter is required." }, 400);
    }
    const releaseLock = await state.acquireBookLock(id);
    try {
      const outcome = await mergeChapters(
        structureDeps(id),
        id,
        num,
        body.mergeWith,
        body.separator,
        body.expectedRevision,
      );
      broadcast("chapter:restructured", { bookId: id, op: outcome.op });
      return c.json({ ok: true, ...outcome });
    } catch (e) {
      return structureErrorResponse(c, e);
    } finally {
      await releaseLock();
    }
  });

  app.post("/api/v1/books/:id/chapters/reorder", async (c) => {
    const id = c.req.param("id");
    const body = await c.req
      .json<{ order?: number[]; expectedRevision?: string }>()
      .catch(() => ({}) as { order?: number[]; expectedRevision?: string });
    const order = Array.isArray(body.order) ? body.order : [];
    if (
      order.length === 0
      || !order.every((n) => Number.isInteger(n) && n >= 1)
    ) {
      return c.json({ error: "Reorder order is required." }, 400);
    }
    const releaseLock = await state.acquireBookLock(id);
    try {
      const outcome = await reorderChapters(
        structureDeps(id),
        id,
        order,
        body.expectedRevision,
      );
      broadcast("chapter:restructured", { bookId: id, op: outcome.op });
      return c.json({ ok: true, ...outcome });
    } catch (e) {
      return structureErrorResponse(c, e);
    } finally {
      await releaseLock();
    }
  });

  // R61 批三/1689 号：可撤销状态查询（UI「可撤销上一笔」数据源）。
  app.get("/api/v1/books/:id/chapters/structure/undo", async (c) => {
    const id = c.req.param("id");
    try {
      return c.json(await structureUndoStatus(structureDeps(id)));
    } catch (e) {
      return structureErrorResponse(c, e);
    }
  });

  // R61 批二/1688 号：撤销上一笔结构事务（undoEligible 守卫 + 回位来源链
  // 现盘→.trash→.versions structure 存档；撤销本身是一笔新结构事务记日志）。
  app.post("/api/v1/books/:id/chapters/structure/undo", async (c) => {
    const id = c.req.param("id");
    const body = await c.req
      .json<{ expectedRevision?: string }>()
      .catch(() => ({}) as { expectedRevision?: string });
    const releaseLock = await state.acquireBookLock(id);
    try {
      const outcome = await undoLastStructureOperation(
        structureDeps(id),
        id,
        body.expectedRevision,
      );
      broadcast("chapter:restructured", { bookId: id, op: outcome.op });
      return c.json({ ok: true, ...outcome });
    } catch (e) {
      return structureErrorResponse(c, e);
    } finally {
      await releaseLock();
    }
  });

  // ── R49/1644 号：卷/幕元数据面（book.json.writing.volumes；Rust
  // get_volumes/put_volumes/put_chapter_volume 镜像）。全量事务：新建/
  // 改名/重排/删卷合一；删卷时其章归「正文」默认卷（volumeId 键清除）。

  app.get("/api/v1/books/:id/volumes", async (c) => {
    const id = c.req.param("id");
    if (!isSafeBookId(id)) return c.json({ error: "Invalid book id" }, 400);
    try {
      const config = await state.loadBookConfig(id);
      return c.json({ volumes: sortVolumesCore(config.writing?.volumes ?? []) });
    } catch {
      return c.json({ volumes: [] });
    }
  });

  app.put("/api/v1/books/:id/volumes", async (c) => {
    const id = c.req.param("id");
    if (!isSafeBookId(id)) return c.json({ error: "Invalid book id" }, 400);
    const body = await c.req
      .json<{ volumes?: ReadonlyArray<{ id: string; title: string; order: number }> }>()
      .catch(() => ({}) as { volumes?: ReadonlyArray<{ id: string; title: string; order: number }> });
    if (!Array.isArray(body.volumes)) {
      return c.json({ error: "Volumes list is required." }, 400);
    }
    if (!volumeIdsUnique(body.volumes)) {
      return c.json({ error: "Volume ids must be unique." }, 400);
    }
    const releaseLock = await state.acquireBookLock(id);
    try {
      // 删卷迁移：读旧 book.json 对比被删卷 → index 行 volumeId 清除。
      const oldConfig = await state.loadBookConfig(id);
      const oldIds = new Set((oldConfig.writing?.volumes ?? []).map((volume) => volume.id));
      const newIds = new Set(body.volumes.map((volume) => volume.id));
      const removedIds = [...oldIds].filter((oldId) => !newIds.has(oldId));
      const index = await state.loadChapterIndex(id);
      const migratedIndex = removedIds.reduce(
        (current, removedId) => migrateChaptersOnVolumeDelete(current, removedId),
        [...index],
      );
      // 顺序：先章迁移（index）后卷列表（book.json）——幂等重跑收敛。
      await state.saveChapterIndex(id, migratedIndex);
      const bookPath = join(state.bookDir(id), "book.json");
      const rawBook = JSON.parse(await readFile(bookPath, "utf-8")) as {
        writing?: Record<string, unknown>;
      };
      rawBook.writing = { ...(rawBook.writing ?? {}), volumes: body.volumes };
      await writeTextAtomic(bookPath, JSON.stringify(rawBook, null, 2));
      return c.json({ ok: true, volumes: sortVolumesCore(body.volumes) });
    } catch (e) {
      return llmConfigResponse(c, e) ?? c.json({ error: String(e) }, 500);
    } finally {
      await releaseLock();
    }
  });

  app.put("/api/v1/books/:id/chapters/:num/volume", async (c) => {
    const id = c.req.param("id");
    const num = parseInt(c.req.param("num"), 10);
    if (!Number.isInteger(num) || num < 1) {
      return c.json({ error: `Chapter ${c.req.param("num")} not found.` }, 500);
    }
    const body = await c.req
      .json<{ volumeId?: string }>()
      .catch(() => ({}) as { volumeId?: string });
    if (typeof body.volumeId !== "string" || !body.volumeId) {
      return c.json({ error: "Volume id is required." }, 400);
    }
    const releaseLock = await state.acquireBookLock(id);
    try {
      const config = await state.loadBookConfig(id);
      if (!(config.writing?.volumes ?? []).some((volume) => volume.id === body.volumeId)) {
        return c.json({ error: `Volume ${body.volumeId} not found` }, 400);
      }
      const index = await state.loadChapterIndex(id);
      const row = index.find((meta) => meta.number === num);
      if (!row) return c.json({ error: `Chapter ${num} not found` }, 404);
      const nextIndex = index.map((meta) =>
        meta.number === num ? { ...meta, volumeId: body.volumeId } : meta,
      );
      await state.saveChapterIndex(id, nextIndex);
      return c.json({ ok: true, chapterNumber: num, volumeId: body.volumeId });
    } catch (e) {
      return llmConfigResponse(c, e) ?? c.json({ error: String(e) }, 500);
    } finally {
      await releaseLock();
    }
  });

  // --- Truth files ---

  const TRUTH_FLAT_FILES = [
    "author_intent.md", "current_focus.md",
    "book_rules.md", "current_state.md", "pending_hooks.md", "chapter_summaries.md",
    "style_guide.md", "parent_canon.md", "fanfic_canon.md",
  ];

  const TRUTH_OUTLINE_FILES = [
    "outline/story_frame.md",
    "outline/volume_map.md",
  ];

  const RUNTIME_DIAGNOSTIC_FILE_RE = /^runtime\/chapter-\d{4}\.(?:intent\.md|plan\.json|context\.json|trace\.json)$/;

  /**
   * Validate a requested truth-file path:
   *   1. Must be one of the declared flat files, an outline/* allow-listed
   *      entry, a runtime chapter trace file, or a roles/**\/*.md file under
   *      主要角色/ | 次要角色/.
   *   2. Must resolve to a path inside bookDir/story/ (no `..`, no absolute
   *      paths, no traversal via the tier-name segment).
   */
  function resolveTruthFilePath(bookDir: string, file: string): string | null {
    // Reject absolute paths, traversal, null bytes outright.
    if (!file || file.includes("\0") || isAbsolute(file) || file.includes("..")) {
      return null;
    }

    // Phase hotfix 3: accept both Chinese and English locale role dirs so
    // English-layout books (roles/major, roles/minor) are reachable through
    // Studio. The runtime reader (utils/outline-paths.ts:75) already scans
    // both — Studio used to drop English books to read-only.
    const allowed =
      TRUTH_FLAT_FILES.includes(file)
      || TRUTH_OUTLINE_FILES.includes(file)
      || RUNTIME_DIAGNOSTIC_FILE_RE.test(file)
      || /^roles\/(主要角色|次要角色|major|minor)\/[^/]+\.md$/.test(file);

    if (!allowed) return null;

    const storyDir = resolve(bookDir, "story");
    const resolved = resolve(storyDir, file);
    const relativePath = relative(storyDir, resolved);
    if (relativePath === "" || relativePath.startsWith("..") || isAbsolute(relativePath)) {
      return null;
    }
    return resolved;
  }

  async function fileExists(path: string): Promise<boolean> {
    try {
      await access(path);
      return true;
    } catch {
      return false;
    }
  }

  // Use `:file{.+}` wildcard so nested paths (outline/..., roles/.../...) match.
  app.get("/api/v1/books/:id/truth/:file{.+}", async (c) => {
    const file = c.req.param("file");
    const id = c.req.param("id");

    const bookDir = state.bookDir(id);
    const resolved = resolveTruthFilePath(bookDir, file);
    if (!resolved) {
      return c.json({ error: "Invalid truth file" }, 400);
    }

    try {
      const content = await readFile(resolved, "utf-8");
      const runtimeDiagnostic = RUNTIME_DIAGNOSTIC_FILE_RE.test(file);
      return c.json({
        file,
        content,
        ...(runtimeDiagnostic ? { readonly: true, readonlyReason: "runtime-diagnostic" } : {}),
      });
    } catch {
      const runtimeDiagnostic = RUNTIME_DIAGNOSTIC_FILE_RE.test(file);
      return c.json({
        file,
        content: null,
        ...(runtimeDiagnostic ? { readonly: true, readonlyReason: "runtime-diagnostic" } : {}),
      });
    }
  });

  // --- Analytics ---

  app.get("/api/v1/books/:id/analytics", async (c) => {
    const id = c.req.param("id");
    try {
      const chapters = await state.loadChapterIndex(id);
      return c.json(computeAnalytics(id, chapters));
    } catch {
      return c.json({ error: `Book "${id}" not found` }, 404);
    }
  });

  // --- Actions ---

  app.post("/api/v1/books/:id/write-next", async (c) => {
    const id = c.req.param("id");
    const body = await c.req
      .json<{ wordCount?: number; sessionId?: unknown }>()
      .catch((): { wordCount?: number; sessionId?: unknown } => ({}));
    // R109/1796 号：书面任务归属——客户端带伪会话 id（`book:{id}:write`，
    // 与 task-store 快照键/abort 端点同锚）；此前本面收下但忽略，进度/日志
    // 事件不带 sessionId，前端只能按 bookId 生命周期事件粗归因。trim+限长
    // 与聊天会话 id 同宽。
    const writeSessionId = typeof body.sessionId === "string"
      ? body.sessionId.trim().slice(0, 200) || undefined
      : undefined;
    // R109/1796 号：任务层信号账本——终态 write:error 附 diagnostics
    // （九字段两腿同形；停止定性 stopped）。
    const writeTracker = new TaskSignalTracker();

    broadcast("write:start", { bookId: id });

    const pipeline = new PipelineRunner(await buildPipelineConfig({
      bookIdForSettings: id,
      ...(writeSessionId ? { sessionIdForSSE: writeSessionId } : {}),
      taskSignalTap: (signal) => feedTaskSignal(writeTracker, signal),
    }));
    const [writingSkills, reviewSkills] = await Promise.all([
      resolveStudioProfileSkills(root, "longform-novel"),
      resolveStudioProfileSkills(root, "longform-novel", { includeRecommended: true }),
    ]);
    const tool = createWriteChaptersTool(pipeline, id, {
      workerSkills: (worker) => worker === "auditor" || worker === "reviser" ? reviewSkills : writingSkills,
    });
    // 794 号：startChapterNumber 必填（WriteChaptersParams 契约——"must match
    // the next unwritten chapter"），capability decode 此前恒拒：write-next 在
    // 2.0 TS 腿静默失败（698 号间隙的真根因）。取 durable 链权威下一章。
    const startChapterNumber = await state.getNextChapterNumber(id);
    executeExplicitCapabilityTool({
      projectRoot: root,
      binding: confirmedCapabilityBinding("write_next")!,
      tool,
      parameters: {
        instruction: "Write the next chapter for the active Work.",
        bookId: id,
        startChapterNumber,
        chapterCount: 1,
        ...(body.wordCount ? { chapterWordCount: body.wordCount } : {}),
      },
      workId: id,
    }).then(
      (result) => {
        const data = result.data as { chapters?: ReadonlyArray<{ chapterNumber: number; title: string; wordCount: number; observations?: unknown[] }> } | undefined;
        const chapter = data?.chapters?.at(-1);
        broadcast("write:complete", {
          bookId: id,
          ...(chapter ? { chapterNumber: chapter.chapterNumber, title: chapter.title, wordCount: chapter.wordCount, observationCount: chapter.observations?.length ?? 0 } : {}),
        });
      },
      (e) => {
        // 794 号：写链失败的服务端栈日志（此前仅广播 message——栈只在客户端
        // SSE 面，服务端排障无据；含 TypeBox decode 类框架错误的定位栈）。
        console.error(`[studio] write-next 失败（${id}）:`, e instanceof Error ? e.stack : e);
        const message = e instanceof Error ? e.message : String(e);
        // R109/1796 号：终态 diagnostics（与 Rust write_next_route 同形）。
        // R109/1797 号：终态原因分类（stopped/首事件超时/输出中断/error）。
        broadcast("write:error", {
          bookId: id,
          error: message,
          diagnostics: writeTracker.diagnostics(classifyAbortReason(message)),
        });
      },
    );

    return c.json({ status: "writing", bookId: id });
  });

  app.post("/api/v1/books/:id/foundation/revise", async (c) => {
    const id = c.req.param("id");
    const { feedback } = await c.req.json<{ feedback?: string }>().catch(() => ({ feedback: undefined }));
    if (!feedback?.trim()) {
      return c.json({ error: "feedback is required" }, 400);
    }
    try {
      const pipeline = new PipelineRunner(await buildPipelineConfig({ bookIdForSettings: id }));
      const skills = await resolveStudioProfileSkills(root, "longform-novel");
      await executeExplicitCapabilityTool({
        projectRoot: root,
        binding: { capabilityId: "longform", actionId: "revise_foundation", profileId: "longform-novel", risk: "recoverable-write" },
        tool: createFoundationRevisionTool(pipeline, id, { workerSkills: () => skills }),
        parameters: { instruction: feedback.trim(), bookId: id },
        workId: id,
      });
      broadcast("foundation:revised", { bookId: id });
      return c.json({ ok: true });
    } catch (e) {
      broadcast("foundation:error", { bookId: id, error: String(e) });
      return llmConfigResponse(c, e) ?? c.json({ error: String(e) }, 500);
    }
  });

  // R64 批二/1703 号：独立内容检查端点（v1=sensitive 维度，纯规则分析无
  // LLM——不挂 llmConfigPrecheck；validate_post_write 全量维度移植留批三）。
  // 契约镜像 engine-rs books_routes::check（穿越 id 由上方 BookId 校验中间件
  // 统一拦 400 INVALID_BOOK_ID；packages/core 复活的 analyzeSensitiveWords 与
  // Rust analyze_sensitive_words 逐字同构，共享 golden 双腿同读）。
  app.post("/api/v1/books/:id/check", async (c) => {
    const id = c.req.param("id");
    const body = await c.req
      .json<{
        content?: unknown;
        language?: unknown;
        includeChineseChecks?: unknown;
        entityNames?: unknown;
      }>()
      .catch(
        () =>
          ({}) as {
            content?: unknown;
            language?: unknown;
            includeChineseChecks?: unknown;
            entityNames?: unknown;
          },
      );
    if (typeof body.content !== "string") {
      return c.json({ error: "content is required" }, 400);
    }
    let book: { language?: string };
    try {
      book = await state.loadBookConfig(id);
    } catch {
      return c.json({ error: `Book "${id}" not found` }, 404);
    }
    // 语言：请求覆盖 > book.json language 字段（"en" → en，否则 zh）。
    const requested = typeof body.language === "string" ? body.language : undefined;
    const language = (requested ?? book.language) === "en" ? "en" : "zh";
    const bookDir = state.bookDir(id);
    const customWords = await readSensitiveCustomWords(bookDir);
    const result = analyzeSensitiveWords(body.content, customWords, language);
    const ok = !result.issues.some((issue) => issue.severity === "critical");
    // R89/1752 号：显式开启中文文本检查时附带 chineseHits（恒 warning，不改写 ok 阻断语义）；
    // 缺省关闭以保持 R64 既有响应键集零变化。
    if (body.includeChineseChecks === true) {
      const entityNames = Array.isArray(body.entityNames)
        ? body.entityNames.filter((item): item is string => typeof item === "string")
        : await readBookEntityNames(bookDir);
      const chineseHits = runChineseTextChecks(body.content, entityNames);
      return c.json({ ok, issues: result.issues, matches: result.found, chineseHits });
    }
    return c.json({ ok, issues: result.issues, matches: result.found });
  });

  // --- SSE ---

  app.get("/api/v1/events", (c) => {
    return streamSSE(c, async (stream) => {
      const handler: EventHandler = (event, data, seq) => {
        // R93/1734 号：帧带 `id:`（全局单调序号）——客户端缺口计算数据源。
        stream.writeSSE({ id: String(seq), event, data: JSON.stringify(data) });
      };
      subscribers.add(handler);
      await stream.writeSSE({ event: "ping", data: "" });
      // R93/1734 号：连接建立发 `stream:anchor`（当前公告号）——客户端用
      // 它与本端已见号做缺口计算（首连=基线，重连=缺口判定）。不做服务端
      // 重放（缺口只告知）；不下发 `retry:`。TS 腿无积压队列（subscribers
      // 同步遍历），`stream:gap` 帧仅 Rust 腿产生——客户端缺口判定主要走
      // anchor 对比路径。
      await stream.writeSSE({
        id: String(sseEventSeq),
        event: "stream:anchor",
        data: JSON.stringify({ seq: sseEventSeq }),
      });
      const sessionId = c.req.query("sessionId");
      if (sessionId) {
        const task = await loadReconciledTaskSnapshot(sessionId);
        if (task) await stream.writeSSE({ event: "task:snapshot", data: JSON.stringify(task) });
      }

      // Keep alive
      const keepAlive = setInterval(() => {
        stream.writeSSE({ event: "ping", data: "" });
      }, 30000);

      stream.onAbort(() => {
        subscribers.delete(handler);
        clearInterval(keepAlive);
      });

      // Block until aborted
      await new Promise(() => {});
    });
  });

  // --- Model discovery ---

  app.get("/api/v1/services", async (c) => {
    const secrets = await loadSecrets(root);
    const endpoints = getAllEndpoints().filter((ep) => ep.id !== "custom");
    let configuredServices: ReturnType<typeof normalizeServiceConfig> = [];
    try {
      const config = await loadRawConfig(root);
      configuredServices = normalizeServiceConfig(
        (config.llm as Record<string, unknown> | undefined)?.services,
      );
    } catch { /* no config file */ }
    const configuredBankServices = new Set(
      configuredServices
        .filter((service) => service.service !== "custom")
        .map((service) => service.service),
    );

    // Fast: only check connection status from secrets, no external API calls.
    const services = endpoints.map((ep) => {
      const apiKeyOptional = isApiKeyOptionalForEndpoint({
        provider: resolveServiceProviderFamily(ep.id) ?? "openai",
        baseUrl: resolveServicePreset(ep.id)?.baseUrl ?? ep.baseUrl,
      });
      return {
        service: ep.id,
        label: ep.label,
        group: ep.group,
        apiKeyOptional,
        connected: Boolean(secrets.services[ep.id]?.apiKey)
          || (apiKeyOptional && configuredBankServices.has(ep.id)),
      };
    }).sort(compareServiceListItems);

    // Add custom services from inkos.json
    for (const svc of configuredServices) {
      if (svc.service === "custom") {
        const secretKey = `custom:${svc.name}`;
        const apiKeyOptional = isApiKeyOptionalForEndpoint({
          provider: "openai",
          baseUrl: svc.baseUrl,
        });
        services.push({
          service: secretKey,
          label: svc.name ?? "Custom",
          group: undefined,
          apiKeyOptional,
          connected: Boolean(secrets.services[secretKey]?.apiKey) || apiKeyOptional,
        });
      }
    }

    return c.json({ services });
  });

  app.get("/api/v1/services/config", async (c) => {
    const config = await loadRawConfigForRead(root);
    const llm = (config.llm as Record<string, unknown> | undefined) ?? {};
    const services = normalizeServiceConfig(llm.services);
    const envConfig = await readEnvConfigStatus(root);
    return c.json({
      services,
      service: typeof llm.service === "string" ? llm.service : null,
      defaultModel: llm.defaultModel ?? null,
      configSource: "studio" satisfies LLMConfigSource,
      storedConfigSource: normalizeConfigSource(llm.configSource),
      envConfig,
    });
  });

  app.post("/api/v1/services/config/import-env", async (c) => {
    const env = await readEffectiveEnvConfigValues(root);
    if (!env || !env.values.apiKey) {
      return c.json({
        error: pick(
          await currentProjectLanguage(),
          "未检测到可导入的 LLM 环境变量配置，或缺少 INKOS_LLM_API_KEY。",
          "No importable LLM environment variable configuration was detected, or INKOS_LLM_API_KEY is missing.",
        ),
      }, 400);
    }

    const config = await loadRawConfigForUpdate(root);
    config.llm = config.llm ?? {};
    const llm = config.llm as Record<string, unknown>;
    const existingServices = normalizeServiceConfig(llm.services);
    const explicitService = env.values.service?.trim();
    const guessedService = env.values.baseUrl ? guessServiceFromBaseUrl(env.values.baseUrl) : null;
    const service = explicitService || guessedService || "custom";

    const entry: ServiceConfigEntry = service === "custom"
      ? {
          service: "custom",
          name: "Env LLM",
          ...(env.values.baseUrl ? { baseUrl: env.values.baseUrl } : {}),
        }
      : { service };
    const serviceKey = serviceConfigKey(entry);

    llm.services = mergeServiceConfig(existingServices, [entry]);
    llm.service = serviceKey;
    llm.configSource = "studio";
    if (env.values.model) llm.defaultModel = env.values.model;
    syncTopLevelLlmMirror(llm);

    const secrets = await loadSecrets(root);
    secrets.services[serviceKey] = { apiKey: env.values.apiKey };
    await saveSecrets(root, secrets);
    const failed = await saveServiceConfig(c, root, config);
    if (failed) return failed;

    return c.json({
      ok: true,
      source: env.source,
      service: serviceKey,
      defaultModel: env.values.model ?? null,
    });
  });

  app.put("/api/v1/services/config", async (c) => {
    let body: { services?: unknown; defaultModel?: string; configSource?: LLMConfigSource; service?: string };
    try {
      body = await c.req.json<typeof body>();
    } catch {
      // 请求体不是 JSON → 400（与产品引擎同码同文；框架默认是 500 INTERNAL_ERROR）。
      return c.json({ error: "invalid JSON body" }, 400);
    }
    const config = await loadRawConfigForUpdate(root);
    config.llm = config.llm ?? {};
    const llm = config.llm as Record<string, unknown>;
    if (body.services !== undefined) {
      const existingServices = normalizeServiceConfig(llm.services);
      const incomingServices = normalizeServiceConfig(body.services);
      const resetsTemperature = (entry: unknown) => Boolean(entry && typeof entry === "object" && (entry as Record<string, unknown>).temperature === null);
      const resetInput = Array.isArray(body.services)
        ? body.services.filter(resetsTemperature)
        : Object.fromEntries(Object.entries(body.services && typeof body.services === "object" ? body.services : {}).filter(([, entry]) => resetsTemperature(entry)));
      const resetKeys = new Set(normalizeServiceConfig(resetInput).map(serviceConfigKey));
      llm.services = mergeServiceConfig(existingServices, incomingServices).map((entry) => {
        if (!resetKeys.has(serviceConfigKey(entry))) return entry;
        const {temperature: _temperature, ...defaults} = entry;
        return defaults;
      });
      if (resetKeys.has(String(body.service ?? llm.service))) delete llm.temperature;
    }
    if (body.defaultModel !== undefined) {
      llm.defaultModel = body.defaultModel;
    }
    if (body.configSource === "env") {
      return c.json({
        error: pick(
          await currentProjectLanguage(),
          "Studio 运行时不支持切换到 env；env 只在 CLI/daemon/部署运行时作为覆盖层使用。",
          "The Studio runtime does not support switching to env; env only acts as an override layer in the CLI/daemon/deployment runtimes.",
        ),
      }, 400);
    }
    if (body.configSource !== undefined) {
      llm.configSource = normalizeConfigSource(body.configSource);
    }
    if (body.service !== undefined) {
      llm.service = body.service;
    }
    syncTopLevelLlmMirror(llm);
    const failed = await saveServiceConfig(c, root, config);
    if (failed) return failed;
    return c.json({ ok: true });
  });

  app.get("/api/v1/cover/config", async (c) => {
    const config = await loadRawConfigForRead(root);
    const llm = (config.llm as Record<string, unknown> | undefined) ?? {};
    const cover = normalizeCoverConfig(llm.cover);
    const secrets = await loadSecrets(root);
    const keyFor = (service: string): boolean =>
      Boolean(secrets.services[coverSecretKey(service)]?.apiKey || secrets.services[service]?.apiKey);
    // "Configured" = a cover service is selected AND has a key, OR a cover
    // endpoint is provided via env (the CLI/power-user path). This is the gate
    // for the Play auto-illustration toggles.
    const envConfigured = Boolean(
      (process.env.INKOS_COVER_BASE_URL || process.env.INKOS_COVER_ENDPOINT)
      && (process.env.INKOS_COVER_API_KEY || keyFor("kkaiapi")),
    );
    const configured = Boolean(cover?.service && keyFor(cover.service)) || envConfigured;
    return c.json({
      service: cover?.service ?? null,
      model: cover?.model ?? null,
      baseUrl: cover?.baseUrl ?? null,
      configured,
      providers: COVER_PROVIDER_PRESETS.map((provider) => ({
        service: provider.service,
        label: provider.label,
        baseUrl: provider.baseUrl,
        defaultModel: provider.defaultModel,
        models: provider.models,
        connected: keyFor(provider.service),
      })),
    });
  });

  app.put("/api/v1/cover/config", async (c) => {
    const body = await c.req.json<{ service?: string; model?: string; baseUrl?: string }>();
    const preset = resolveCoverProviderPreset(body.service);
    if (!preset) {
      return c.json({ error: "Unsupported cover service" }, 400);
    }
    const model = typeof body.model === "string" && preset.models.includes(body.model)
      ? body.model
      : preset.defaultModel;
    const requestedBaseUrl = typeof body.baseUrl === "string" ? body.baseUrl.trim() : "";
    const baseUrl = normalizeCoverBaseUrl(requestedBaseUrl);
    if (requestedBaseUrl && !baseUrl) {
      return c.json({
        error: pick(
          await currentProjectLanguage(),
          "封面 Base URL 必须是有效的 HTTP(S) 地址，且不能包含账号、查询参数或锚点。",
          "Cover Base URL must be a valid HTTP(S) URL without credentials, query parameters, or fragments.",
        ),
      }, 400);
    }

    const config = await loadRawConfigForUpdate(root);
    config.llm = config.llm ?? {};
    const llm = config.llm as Record<string, unknown>;
    llm.cover = {
      service: preset.service,
      model,
      ...(baseUrl ? { baseUrl } : {}),
    };
    const failed = await saveServiceConfig(c, root, config);
    if (failed) return failed;
    return c.json({ ok: true, service: preset.service, model, baseUrl: baseUrl ?? null });
  });

  app.get("/api/v1/cover/secret/:service", async (c) => {
    const service = c.req.param("service");
    if (!resolveCoverProviderPreset(service)) {
      return c.json({ error: "Unsupported cover service" }, 400);
    }
    const secrets = await loadSecrets(root);
    return c.json({ apiKey: secrets.services[coverSecretKey(service)]?.apiKey ?? "" });
  });

  app.put("/api/v1/cover/secret/:service", async (c) => {
    const service = c.req.param("service");
    if (!resolveCoverProviderPreset(service)) {
      return c.json({ error: "Unsupported cover service" }, 400);
    }
    const body = await c.req.json<{ apiKey?: string }>();
    const trimmedKey = body.apiKey?.trim() ?? "";
    if (trimmedKey && !isHeaderSafeApiKey(trimmedKey)) {
      return c.json({
        error: pick(
          await currentProjectLanguage(),
          "API Key 包含不能放入 HTTP Authorization header 的字符，请只粘贴原始密钥。",
          "API Key contains characters that cannot go into an HTTP Authorization header. Paste only the raw key.",
        ),
      }, 400);
    }

    const secrets = await loadSecrets(root);
    const key = coverSecretKey(service);
    if (trimmedKey) {
      secrets.services[key] = { apiKey: trimmedKey };
    } else {
      delete secrets.services[key];
    }
    await saveSecrets(root, secrets);
    return c.json({ ok: true, service });
  });

  app.delete("/api/v1/services/:service", async (c) => {
    const service = c.req.param("service");
    const config = await loadRawConfigForUpdate(root);
    const llm = (config.llm as Record<string, unknown> | undefined) ?? {};
    const existingServices = normalizeServiceConfig(llm.services);
    const nextServices = existingServices.filter((entry) => serviceConfigKey(entry) !== service);

    if (!config.llm) config.llm = {};
    const nextLlm = config.llm as Record<string, unknown>;
    nextLlm.services = nextServices;
    if (nextLlm.service === service) {
      delete nextLlm.service;
      delete nextLlm.defaultModel;
    }
    // 配置落盘失败就停在这里：不回 200，也不继续动 secrets.json。
    const failed = await saveServiceConfig(c, root, config);
    if (failed) return failed;

    const secrets = await loadSecrets(root);
    delete secrets.services[service];
    await saveSecrets(root, secrets);
    modelListCache.clear();
    return c.json({ ok: true, service });
  });

  app.post("/api/v1/services/:service/test", async (c) => {
    const service = c.req.param("service");
    const { apiKey, baseUrl, apiFormat, stream, preferredModel } = await c.req.json<{
      apiKey: string;
      baseUrl?: string;
      apiFormat?: LLMApiFormat;
      stream?: boolean;
      preferredModel?: string;
    }>();

    const language = await currentProjectLanguage();
    const resolvedBaseUrl = await resolveConfiguredServiceBaseUrl(root, service, baseUrl);
    if (!resolvedBaseUrl) {
      return c.json({
        ok: false,
        error: pick(language, `未知服务商: ${service}`, `Unknown service: ${service}`),
      }, 400);
    }

    const baseService = isCustomServiceId(service) ? "custom" : service;
    const apiKeyOptional = isApiKeyOptionalForEndpoint({
      provider: resolveServiceProviderFamily(baseService) ?? "openai",
      baseUrl: resolvedBaseUrl,
    });
    if (!apiKey?.trim() && !apiKeyOptional) {
      return c.json({
        ok: false,
        error: pick(language, "API Key 不能为空", "API Key must not be empty"),
      }, 400);
    }

    const rawConfig = await loadRawConfig(root).catch(() => ({} as Record<string, unknown>));
    const llm = (rawConfig.llm as Record<string, unknown> | undefined) ?? {};
    const probe = await probeServiceCapabilities({
      root,
      service,
      apiKey: apiKey?.trim() ?? "",
      baseUrl: resolvedBaseUrl,
      preferredModel: preferredModel?.trim() || undefined,
      preferredApiFormat: apiFormat,
      preferredStream: stream,
      proxyUrl: typeof llm.proxyUrl === "string" ? llm.proxyUrl : undefined,
      language,
    });

    // B12: 升级响应 shape 为 { probe, chat, ... }，同时保留老字段供 UI 过渡期兼容
    const connectionFailed = pick(language, "连接失败", "Connection failed");
    const probeStatus = {
      ok: probe.ok,
      models: probe.models?.length ?? 0,
      ...(probe.ok ? {} : { error: probe.error ?? connectionFailed }),
    };

    if (!probe.ok) {
      return c.json({
        ok: false,
        error: probe.error ?? connectionFailed,
        probe: probeStatus,
        chat: null,
      }, 400);
    }

    return c.json({
      ok: true,
      modelCount: probe.models.length,
      models: probe.models,
      selectedModel: probe.selectedModel,
      detected: {
        apiFormat: probe.apiFormat,
        stream: probe.stream,
        baseUrl: probe.baseUrl,
        modelsSource: probe.modelsSource,
      },
      // B12 新字段：两步验证状态
      probe: probeStatus,
      chat: null,  // probeServiceCapabilities 本身只做 probe，chat hello 在 Studio 的 follow-up 调用里单独触发
    });
  });

  app.put("/api/v1/services/:service/secret", async (c) => {
    const service = c.req.param("service");
    const { apiKey } = await c.req.json<{ apiKey: string }>();
    const secrets = await loadSecrets(root);
    const trimmedKey = apiKey?.trim() ?? "";
    if (trimmedKey) {
      if (!isHeaderSafeApiKey(trimmedKey)) {
        return c.json({
          ok: false,
          error: pick(
            await currentProjectLanguage(),
            "API Key 只能包含可放进 HTTP Authorization header 的非空白 ASCII 字符；请不要粘贴连接失败提示或诊断文本。",
            "API Key may only contain non-whitespace ASCII characters that fit in an HTTP Authorization header; do not paste connection failure hints or diagnostic text.",
          ),
        }, 400);
      }
      secrets.services[service] = { apiKey: trimmedKey };
    } else {
      delete secrets.services[service];
    }
    await saveSecrets(root, secrets);
    return c.json({ ok: true });
  });

  app.get("/api/v1/services/:service/secret", async (c) => {
    const service = c.req.param("service");
    const secrets = await loadSecrets(root);
    return c.json({
      apiKey: secrets.services[service]?.apiKey ?? "",
    });
  });

  app.get("/api/v1/services/models", async (c) => {
    const secrets = await loadSecrets(root);
    const config = await loadRawConfig(root).catch(() => ({} as Record<string, unknown>));
    const configuredServices = normalizeServiceConfig(
      (config.llm as Record<string, unknown> | undefined)?.services,
    );
    const configuredById = new Map(configuredServices.map((entry) => [serviceConfigKey(entry), entry]));
    const endpoints = getAllEndpoints()
      .filter((ep) => {
        if (ep.id === "custom") return false;
        const configured = configuredById.has(ep.id);
        const optional = isApiKeyOptionalForEndpoint({
          provider: resolveServiceProviderFamily(ep.id) ?? "openai",
          baseUrl: resolveServicePreset(ep.id)?.baseUrl ?? ep.baseUrl,
        });
        return Boolean(secrets.services[ep.id]?.apiKey) || (optional && configured);
      });

    const llm = (config.llm as Record<string, unknown> | undefined) ?? {};
    const defaultModel = typeof llm.defaultModel === "string" ? llm.defaultModel.trim() : "";
    const defaultService = typeof llm.service === "string" ? llm.service.trim() : "";

    const groups = endpoints.map((ep) => {
      const staticModels = ep.models
        .filter((m) => m.enabled !== false)
        .filter((m) => isTextChatModelId(m.id));
      const configuredModels = configuredById.get(ep.id)?.models ?? [];
      const preferredModel = defaultService === ep.id && defaultModel ? [defaultModel] : [];
      const models = mergeServiceModelIds(staticModels.map((model) => model.id), configuredModels, preferredModel)
        .map((id) => {
          const known = staticModels.find((model) => model.id.toLowerCase() === id.toLowerCase());
          return {
            id,
            name: id,
            ...(typeof known?.maxOutput === "number" ? { maxOutput: known.maxOutput } : {}),
            ...(known && known.contextWindowTokens > 0 ? { contextWindow: known.contextWindowTokens } : {}),
          };
        });
      return { service: ep.id, label: ep.label, models };
    });

    return c.json({ groups });
  });

  app.get("/api/v1/services/models/custom", async (c) => {
    const secrets = await loadSecrets(root);
    let config: Record<string, unknown> = {};
    try {
      config = await loadRawConfig(root);
    } catch {
      // no config file
    }

    const customs = normalizeServiceConfig((config.llm as Record<string, unknown> | undefined)?.services)
      .filter((s) => s.service === "custom")
      .map((s) => ({
        id: `custom:${s.name ?? "Custom"}`,
        baseUrl: s.baseUrl ?? "",
        label: s.name ?? "Custom",
        models: s.models ?? [],
        apiFormat: s.apiFormat,
      }))
      .filter((s) => s.baseUrl && Boolean(secrets.services[s.id]?.apiKey));

    const groups = await Promise.all(customs.map(async (s) => ({
      service: s.id,
      label: s.label,
      models: filterTextChatModels(
        // Explicit model choices belong to this service/protocol. A shared
        // gateway catalog may advertise models that this protocol cannot call.
        s.models.length > 0
          ? mergeServiceModelIds(s.models).map(id => ({ id, name: id }))
          : await probeModelsFromUpstream(
              s.apiFormat === "anthropic" && !/\/v1\/?$/.test(s.baseUrl)
                ? `${s.baseUrl.replace(/\/$/, "")}/v1` : s.baseUrl,
              secrets.services[s.id].apiKey, 10_000,
            ),
      ),
    })));

    return c.json({ groups });
  });

  app.get("/api/v1/services/:service/models", async (c) => {
    const service = c.req.param("service");
    const refresh = c.req.query("refresh") === "1";
    const secrets = await loadSecrets(root);
    const apiKey = c.req.query("apiKey") || secrets.services[service]?.apiKey || "";
    const configuredEntry = await resolveConfiguredServiceEntry(root, service);
    const configuredModels = configuredEntry?.models ?? [];

    const resolvedBaseUrl = await resolveConfiguredServiceBaseUrl(root, service);
    const baseService = isCustomServiceId(service) ? "custom" : service;
    const apiKeyOptional = isApiKeyOptionalForEndpoint({
      provider: resolveServiceProviderFamily(baseService) ?? "openai",
      baseUrl: resolvedBaseUrl,
    });

    // No key = no models, except local/self-hosted endpoints such as Ollama.
    if (!apiKey && !apiKeyOptional) {
      return c.json({ models: configuredModels.map((id) => ({ id, name: id })) });
    }

    // Cache by service + resolved baseUrl + apiKey fingerprint; valid for 10 min unless ?refresh=1
    const cacheKey = `${service}::${resolvedBaseUrl ?? ""}::${apiKey.slice(-8)}`;
    if (!refresh) {
      const cached = modelListCache.get(cacheKey);
      if (cached && Date.now() - cached.at < 10 * 60 * 1000) {
        const models = mergeServiceModelIds(cached.models.map((model) => model.id), configuredModels)
          .map((id) => cached.models.find((model) => model.id.toLowerCase() === id.toLowerCase()) ?? { id, name: id });
        return c.json({ models });
      }
    }

    // B13: 走 listModelsForService 走 live probe + bank 交叉，返回带元数据的 models
    const enriched = await listModelsForService(
      isCustomServiceId(service) ? "custom" : service,
      apiKey,
      isCustomServiceId(service) ? resolvedBaseUrl ?? undefined : undefined,
    );
    const liveModels = filterTextChatModels(enriched).map((m) => ({
      id: m.id,
      name: m.name,
      ...(m.maxOutput !== undefined ? { maxOutput: m.maxOutput } : {}),
      ...(m.contextWindow > 0 ? { contextWindow: m.contextWindow } : {}),
    }));
    const models = mergeServiceModelIds(liveModels.map((model) => model.id), configuredModels)
      .map((id) => liveModels.find((model) => model.id.toLowerCase() === id.toLowerCase()) ?? { id, name: id });
    modelListCache.set(cacheKey, { models, at: Date.now() });
    return c.json({ models });
  });

  // --- Project info ---

  app.get("/api/v1/project", async (c) => {
    let currentConfig: ProjectConfig;
    let raw: Record<string, unknown>;
    try {
      currentConfig = await loadCurrentProjectConfig({ requireApiKey: false });
      // Check if language was explicitly set in inkos.json (not just the schema default)
      raw = JSON.parse(await readFile(join(root, "inkos.json"), "utf-8")) as Record<string, unknown>;
    } catch (error) {
      throw new ApiError(
        500,
        "PROJECT_CONFIG_INVALID",
        `Failed to load inkos.json: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    const languageExplicit = "language" in raw && raw.language !== "";

    return c.json({
      name: currentConfig.name,
      language: currentConfig.language,
      languageExplicit,
      model: currentConfig.llm.model,
      provider: currentConfig.llm.provider,
      baseUrl: currentConfig.llm.baseUrl,
      stream: currentConfig.llm.stream,
      temperature: currentConfig.llm.temperature,
    });
  });

  app.get("/api/v1/skills", async (c) => {
    const result = await loadStudioSkills(root);
    return c.json(result);
  });

  // 768 号决策①A：外部技能来源信任管理（external=INKOS_SKILL_DIRS 显式目录
  // 需确认；user/project 惯例目录默认信任不在此列）。注册在 :skillId 参数路由
  // 之前，防 `/skills/trust` 被 `/skills/:skillId` 吞并。
  app.get("/api/v1/skills/trust", async (c) => {
    return c.json({ entries: await readTrustedSources(root) });
  });

  app.post("/api/v1/skills/trust", async (c) => {
    const body = await c.req.json<{ path?: unknown }>().catch(() => {
      throw new ApiError(400, "INVALID_SKILL_TRUST", "Skill trust payload must be JSON");
    });
    const rawPath = typeof body.path === "string" ? body.path.trim() : "";
    if (!rawPath || !isAbsolute(rawPath)) {
      throw new ApiError(400, "INVALID_SKILL_TRUST_PATH", "Skill trust path must be absolute");
    }
    let dirStat;
    try {
      dirStat = await stat(rawPath);
    } catch {
      throw new ApiError(404, "SKILL_TRUST_PATH_NOT_FOUND", `Skill source directory not found: ${rawPath}`);
    }
    if (!dirStat.isDirectory()) {
      throw new ApiError(400, "INVALID_SKILL_TRUST_PATH", "Skill trust path must be a directory");
    }
    // 775 号：可装载判定与载入器发现语义一致（根上或两层内子目录有
    // SKILL.md）——此前硬性要求根上有，容器形态被误拒（活体探针实锤）。
    if (!(await hasSkillManifestDirectOrBelow(rawPath))) {
      throw new ApiError(400, "INVALID_SKILL_TRUST_PATH", "Skill source directory has no loadable SKILL.md (direct or within 2 levels below)");
    }
    const entries = await addTrustedSource(root, rawPath);
    broadcast("skills:change", { reason: "trust-added" });
    return c.json({ ok: true, entries });
  });

  app.delete("/api/v1/skills/trust", async (c) => {
    const rawPath = (c.req.query("path") ?? "").trim();
    if (!rawPath) throw new ApiError(400, "INVALID_SKILL_TRUST", "path query is required");
    const entries = await removeTrustedSource(root, rawPath);
    broadcast("skills:change", { reason: "trust-removed" });
    return c.json({ ok: true, entries });
  });

  app.get("/api/v1/skills/:skillId/documents", async (c) => {
    const id = normalizeStudioSkillId(c.req.param("skillId"), "skillId");
    const available = await loadAvailableAgentSkills({ projectRoot: root });
    const skill = new Map(available.skills.map(skill => [skill.id, skill])).get(id);
    if (!skill?.baseDir) throw new ApiError(404, "SKILL_NOT_FOUND", "Skill documents unavailable");
    const documents: Array<{ path: string; content: string }> = [];
    const visit = async (directory: string) => {
      for (const entry of await readdir(directory, { withFileTypes: true })) {
        const path = join(directory, entry.name);
        if (entry.isSymbolicLink()) continue;
        if (entry.isDirectory()) await visit(path);
        else if (entry.isFile() && [".md", ".txt"].some(extension => entry.name.endsWith(extension))) {
          if ((await stat(path)).size > MAX_SKILL_IMPORT_FILE_BYTES) throw new ApiError(413, "SKILL_FILE_TOO_LARGE", "Skill file exceeds editor limit");
          documents.push({ path: relative(skill.baseDir!, path).replaceAll("\\", "/"), content: await readFile(path, "utf8") });
        }
      }
    };
    await visit(skill.baseDir);
    // 884 号双端对齐：原为 readdir 顺序——顺序对编辑器 UI 无语义；排序使双端
    // 契约确定性（engine-contract-diff works 域活体 body 对比前提）。1684 号：
    // `<` 是 UTF-16 码元序，增补平面文件名与产品引擎（字节序=码点序）相反——
    // 换 compareByCodePoint。
    documents.sort((a, b) => compareByCodePoint(a.path, b.path));
    return c.json({ id, documents });
  });

  app.put("/api/v1/skills/:skillId/documents", async (c) => {
    const id = normalizeStudioSkillId(c.req.param("skillId"), "skillId");
    const body = await c.req.json<{ documents: Array<{ path: string; content: string }> }>();
    const { files } = normalizeSkillImportFiles(body.documents.map(document => ({
      path: document.path, dataUrl: `data:text/plain;base64,${Buffer.from(document.content, "utf8").toString("base64")}`,
    })));
    const manifest = files.find(file => file.path === "SKILL.md");
    if (!manifest) throw new ApiError(400, "INVALID_SKILL_MANIFEST", "SKILL.md must be at the folder root");
    const parsed = parseAgentSkillDocument(manifest.buffer.toString("utf8"), { skillPath: projectSkillPath(root, id), source: "project" });
    if (parsed.id !== id) throw new ApiError(400, "SKILL_ID_MISMATCH", "Skill identity cannot change");
    for (const file of files) {
      let parent = projectSkillDir(root, id);
      for (const part of ["", ...file.path.split("/")]) {
        if (part) parent = join(parent, part);
        try { if ((await lstat(parent)).isSymbolicLink()) throw new ApiError(400, "INVALID_SKILL_PATH", "Skill editor cannot follow symlinks"); }
        catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
      }
    }
    await commitAtomicFileSet({ rootDir: root, writes: files.map(file => ({
      relativePath: relative(root, join(projectSkillDir(root, id), file.path)), content: file.buffer,
    })) });
    return c.json({ id, saved: files.map(file => file.path) });
  });

  app.post("/api/v1/skills/import", async (c) => {
    const payload = await c.req.json().catch(() => {
      throw new ApiError(400, "INVALID_SKILL_IMPORT", "Skill import payload must be JSON");
    });
    const skill = await importStudioSkillFolder(root, payload);
    // R44/566 号（689 号重施）：skills:change 失效事件——UI 打开中的技能面板热刷新。
    broadcast("skills:change", { reason: "imported" });
    return c.json({ skill: toStudioSkill(skill, root, new Set([skill.id])) });
  });

  app.delete("/api/v1/skills/:skillId", async (c) => {
    const id = normalizeStudioSkillId(c.req.param("skillId"), "skillId");
    try {
      await access(projectSkillPath(root, id));
    } catch {
      throw new ApiError(404, "SKILL_NOT_FOUND", `Project skill not found: ${id}`);
    }
    await rm(projectSkillDir(root, id), { recursive: true, force: true });
    // R44/566 号（689 号重施）：skills:change 失效事件（同 import）。
    broadcast("skills:change", { reason: "deleted" });
    return c.json({ ok: true });
  });

  // ── 691 号：三库资产路由族重施（R4/363-366 号；fork server.ts → 2.0 架构移植）──
  // 项目级 .inkos/asset-library/{kind}.json（种子兜底）；消费方 AssetLibraryPanel
  // （BookDetail 渲染）。upsert/import 走 core validate/merge；export 走
  // attachmentDisposition（684 号 RFC 6266/5987 契约）。

  app.get("/api/v1/asset-library/:kind", async (c) => {
    const kind = c.req.param("kind");
    if (!isLibraryKind(kind)) return c.json({ error: "invalid kind" }, 400);
    const snapshot = await listAssets(root, kind);
    return c.json(snapshot);
  });

  app.put("/api/v1/asset-library/:kind/assets", async (c) => {
    const kind = c.req.param("kind");
    if (!isLibraryKind(kind)) return c.json({ error: "invalid kind" }, 400);
    const body = await c.req.json<{ asset?: unknown }>();
    const outcome = await upsertAsset(root, kind, body.asset);
    if (outcome.errors) return c.json({ errors: outcome.errors }, 400);
    return c.json(outcome.result);
  });

  app.delete("/api/v1/asset-library/:kind/assets/:id", async (c) => {
    const kind = c.req.param("kind");
    if (!isLibraryKind(kind)) return c.json({ error: "invalid kind" }, 400);
    const outcome = await deleteAsset(root, kind, c.req.param("id"));
    if (!outcome.ok) return c.json({ error: outcome.reason }, outcome.reason?.includes("builtin") ? 400 : 404);
    return c.json({ ok: true, assets: outcome.assets });
  });

  app.get("/api/v1/asset-library/:kind/export", async (c) => {
    const kind = c.req.param("kind");
    if (!isLibraryKind(kind)) return c.json({ error: "invalid kind" }, 400);
    const core = await import("@actalk/inkos-core");
    const snapshot = await listAssets(root, kind);
    return c.body(core.buildAssetLibraryExport(snapshot.assets), 200, {
      "Content-Type": "application/json; charset=utf-8",
      "Content-Disposition": attachmentDisposition(`asset-library-${kind}.json`),
    });
  });

  app.post("/api/v1/asset-library/:kind/import", async (c) => {
    const kind = c.req.param("kind");
    if (!isLibraryKind(kind)) return c.json({ error: "invalid kind" }, 400);
    const core = await import("@actalk/inkos-core");
    const raw = await c.req.text();
    const parsed = core.parseAssetLibraryImport(raw);
    if (parsed.errors.length > 0 && parsed.assets.length === 0) {
      return c.json({ errors: parsed.errors }, 400);
    }
    const snapshot = await listAssets(root, kind);
    const merged = core.mergeAssetLibrary(snapshot.assets, parsed.assets);
    await saveAssets(root, kind, merged.merged);
    return c.json({
      added: merged.added,
      skipped: merged.skipped,
      overwritten: merged.overwritten,
      errors: parsed.errors,
      assets: merged.merged,
    });
  });

  app.post("/api/v1/asset-library/:kind/import-preview", async (c) => {
    const kind = c.req.param("kind");
    if (!isLibraryKind(kind)) return c.json({ error: "invalid kind" }, 400);
    const core = await import("@actalk/inkos-core");
    const raw = await c.req.text();
    const parsed = core.parseAssetLibraryImport(raw);
    if (parsed.errors.length > 0 && parsed.assets.length === 0) {
      return c.json({ errors: parsed.errors }, 400);
    }
    const snapshot = await listAssets(root, kind);
    const merged = core.mergeAssetLibrary(snapshot.assets, parsed.assets);
    return c.json({
      added: merged.added,
      overwritten: merged.overwritten,
      skipped: merged.skipped,
      errors: parsed.errors,
      samples: parsed.assets.map((asset) => ({ id: asset.id, name: asset.name, kind: asset.kind })),
    });
  });

  // R4/364 号：库资产两段式采用（通用样本≠本书世界——写入本书材料池，进 G1 召回链）。
  app.post("/api/v1/books/:id/adopt-library-assets", async (c) => {
    const id = c.req.param("id");
    const body = await c.req.json<{
      refs?: Array<{ kind: string; id: string }>;
      language?: "zh" | "en";
    }>().catch(() => ({}) as { refs?: Array<{ kind: string; id: string }>; language?: "zh" | "en" });
    const refs = Array.isArray(body.refs) ? body.refs.slice(0, 12) : [];
    if (refs.length === 0) return c.json({ error: "refs are required" }, 400);
    const core = await import("@actalk/inkos-core");
    const language = body.language === "en" ? "en" : "zh";
    const materialsDir = join(root, ".inkos", "materials");
    await mkdir(materialsDir, { recursive: true });
    const published: Array<{ materialId: string; kind: string; id: string }> = [];
    for (const ref of refs) {
      if (!isLibraryKind(ref.kind)) continue;
      const snapshot = await listAssets(root, ref.kind);
      const asset = snapshot.assets.find((item) => item.id === ref.id);
      if (!asset) continue;
      const header = core.renderAdoptionHeader(asset, id, language);
      const samplesBlock = asset.samples.length > 0
        ? `\n## Samples\n\n${asset.samples.map((sample) => `- ${sample}`).join("\n")}\n`
        : "";
      const markdown = `${header}\n${asset.body}\n${samplesBlock}`;
      const materialId = `lib-${ref.kind}-${asset.id}-${id}`.replace(/[^\w-]/g, "-").slice(0, 80);
      await writeFile(join(materialsDir, `${materialId}.md`), markdown, "utf-8");
      const manifest = {
        id: materialId,
        title: `${asset.name}（库资产）`,
        kind: "text",
        purpose: "reference",
        source: "library",
        mimeType: "text/markdown",
        markdownPath: `.inkos/materials/${materialId}.md`,
      };
      await writeFile(join(materialsDir, `${materialId}.json`), JSON.stringify(manifest, null, 2), "utf-8");
      published.push({ materialId, kind: ref.kind, id: asset.id });
    }
    return c.json({ published });
  });

  // ── 701 号：fork-only GET 面批量回收第一批（零 SQLite 族；691 号模式批量复用）──
  // 承诺/张力/遥测/路由/写作统计/反AI——后备引擎全部存活（promise-ledger/
  // tension-curve/run-log/rule-experience-engine + state + studio lib）。

  app.get("/api/v1/run-log", async (c) => {
    try {
      const limitRaw = Number(c.req.query("limit") ?? "");
      const limit = Number.isFinite(limitRaw) && limitRaw > 0 ? Math.trunc(limitRaw) : undefined;
      const projection = projectRunLog(globalRunLog.snapshot(), limit);
      return c.json(projection);
    } catch (e) {
      return llmConfigResponse(c, e) ?? c.json({ error: String(e) }, 500);
    }
  });

  app.get("/api/v1/books/:id/tension-curve", async (c) => {
    const id = c.req.param("id");
    // 796 号：活书数据面（state.bookDir=works/<id>/source）——旧 books/<id>
    // 硬编码读迁移前静态副本（写链产出在 works 面→tension 曲线丢点，
    // contract-diff 活体捕获）。
    const summariesPath = join(state.bookDir(id), "story", "chapter_summaries.md");
    if (!(await access(summariesPath).then(() => true).catch(() => false))) {
      return c.json({ curve: { points: [], scoredChapters: 0, unscoredChapters: 0 }, warnings: [] });
    }
    try {
      const markdown = await readFile(summariesPath, "utf-8");
      const rows = parseChapterSummariesMarkdown(markdown);
      const { curve, warnings } = analyzeTensionCurve(rows);
      return c.json({ curve, warnings });
    } catch (e) {
      return llmConfigResponse(c, e) ?? c.json({ error: String(e) }, 500);
    }
  });

  app.get("/api/v1/task-routing", async (c) => {
    const path = join(root, ".inkos", "task-routing.json");
    try {
      const routing = JSON.parse(await readFile(path, "utf-8"));
      return c.json({ routing });
    } catch {
      return c.json({ routing: null });
    }
  });

  app.put("/api/v1/task-routing", async (c) => {
    const body = await c.req.json<{ routing?: unknown }>();
    if (!body.routing || typeof body.routing !== "object" || Array.isArray(body.routing)) {
      return c.json({ error: "routing must be an object" }, 400);
    }
    const dir = join(root, ".inkos");
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, "task-routing.json"), JSON.stringify(body.routing, null, 2), "utf-8");
    return c.json({ ok: true, routing: body.routing });
  });

  app.get("/api/v1/style-profiles", async (c) => {
    const dir = join(root, ".inkos", "style-profiles");
    try {
      await mkdir(dir, { recursive: true });
      const files = (await readdir(dir)).filter((f) => f.endsWith(".json"));
      const items = await Promise.all(files.map(async (file) => {
        try {
          const profile = JSON.parse(await readFile(join(dir, file), "utf-8"));
          return { name: file.replace(/\.json$/, ""), profile };
        } catch {
          return null;
        }
      }));
      return c.json({ profiles: items.filter(Boolean) });
    } catch (e) {
      return llmConfigResponse(c, e) ?? c.json({ error: String(e) }, 500);
    }
  });

  app.post("/api/v1/style-profiles", async (c) => {
    const body = await c.req
      .json<{ name?: unknown; profile?: unknown; text?: unknown; language?: unknown }>()
      .catch(() => ({}) as { name?: unknown; profile?: unknown; text?: unknown; language?: unknown });
    const name = typeof body.name === "string" ? body.name.trim() : "";
    // 964 号：两种写入形态——`profile`（StyleProfile 全文，340 号原形态）或 `text`
    // （参考文本，服务端算统计指纹落池；文风页「保存为写法档案」入口）。Rust 同端点
    // 同判据同消息同次序。
    const profile = body.profile && typeof body.profile === "object" ? body.profile : null;
    const text = typeof body.text === "string" ? body.text.trim() : "";
    if (!name || (!profile && !text)) {
      return c.json({ error: "name and profile (or text) are required" }, 400);
    }
    // 957 号：档案名直拼 `{name}.json` 落盘——穿越名（`../../books/b1/book`）覆写项目
    // 内任意 .json、更深 `../` 写出项目根。复用 books id 段规范判据（201 号同一真源；
    // Rust 同端点同判据同消息）。
    if (!isSafeBookId(name)) return c.json({ error: "invalid profile name" }, 400);
    // 文本形态：sourceName=档案名（340 号「sourceName 即档案名」不变式）；语言=请求
    // language（"en" → en，其余 → zh）缺省回项目语言（958 号同规则）。
    const saved = profile ?? analyzeStyleFingerprint(
      text,
      name,
      body.language === undefined || body.language === null
        ? (await currentProjectLanguage()) === "en" ? "en" : "zh"
        : body.language === "en" ? "en" : "zh",
    );
    const dir = join(root, ".inkos", "style-profiles");
    await mkdir(dir, { recursive: true });
    await writeTextAtomic(join(dir, `${name}.json`), JSON.stringify(saved, null, 2));
    return c.json({ ok: true, name, profile: saved });
  });

  // R55/1661 号：用量预算状态——services 预算键 + usage 账本 → per-service
  // 投影与级别（Rust service_routes get_usage_budget_status 镜像）。
  //
  // 1666 号勘误三处（1661 的 studio 测试用默认端口 + 对象形态夹具，照不见）：
  // ① 条目枚举只按对象形态取**原始键**——Node 腿 PUT services 后盘上是数组
  //    形态（`llm.services = mergeServiceConfig(...)` 直落条目数组），此时
  //    serviceKey 成了 "0"/"1"；`custom:Name` 键与裸 `custom` 也与 Rust
  //    `service_config_key` 不一致。改走同一套归一 + serviceConfigKey。
  // ② host 匹配用 `URL.host`（**含端口**），账本行按写点口径是不含端口的
  //    host——本地模型/自定义网关这类带端口的 baseUrl 永远匹配不上。
  //    改用 serviceHostOf（写点同函数）。
  // ③ 顺序对齐 Rust：数组=配置序，对象=键序（serde_json Map 为 BTreeMap）。
  app.get("/api/v1/usage/budget-status", async (c) => {
    try {
      const core = await import("@actalk/inkos-core");
      const loadUsageLedger = core.loadUsageLedger;
      const usageProjection = core.usageProjection;
      const budgetStatus = core.budgetStatus;
      const cacheHitRatio = core.cacheHitRatio;
      const serviceHostOf = core.serviceHostOf;

      // 读面：配置缺失 / 损坏一律按未配置（产品引擎同口径；此前缺失时 500 并把
      // 绝对路径原样回显）。
      const raw = await loadRawConfigForRead(root);
      const llm = (raw.llm ?? {}) as Record<string, unknown>;
      const rows = await loadUsageLedger(root);
      const todayKey = new Date().toISOString().slice(0, 10);
      const projection = usageProjection(rows, (row) => row.ts.slice(0, 10), todayKey);
      const serviceItems: Array<[string | undefined, Record<string, unknown>]> = Array.isArray(llm.services)
        ? llm.services
          .filter((item): item is Record<string, unknown> => Boolean(item) && typeof item === "object")
          .map((item) => [undefined, item] as [undefined, Record<string, unknown>])
        : llm.services && typeof llm.services === "object"
          ? Object.entries(llm.services as Record<string, unknown>)
            .filter((pair): pair is [string, Record<string, unknown>] => Boolean(pair[1]) && typeof pair[1] === "object")
            // 1684 号：码点序对齐产品引擎（serde_json Map 无 preserve_order =
            // BTreeMap 字节序；`<` 是 UTF-16 码元序，增补平面键相反）。
            .sort(([a], [b]) => compareByCodePoint(a, b))
          : [];
      // R80/1755 号：可选 `?includeUnbudgeted=true`（严格布尔字面——缺省/
      // 其他值恒 false，与 Rust service_routes 同语义）展开为全部条目 +
      // 纯账本行服务（配置无键但有账本行，按 serviceKey 码点序追加）。
      // 缺省路径响应字节零变化；账本面板（ServiceDetailPage 用量节）是
      // 唯一消费方。
      const includeUnbudgeted = c.req.query("includeUnbudgeted") === "true";
      const emptyUsage = { daily: 0, monthly: 0, total: 0, promptTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 };
      const matchedKeys = new Set<string>();
      const statuses = serviceItems.flatMap(([serviceId, value]) => {
        const entry = serviceId === undefined ? normalizeServiceConfig([value])[0] : normalizeServiceEntry(serviceId, value);
        if (!entry) return [];
        const hasBudget = entry.dailyTokenBudget !== undefined || entry.monthlyTokenBudget !== undefined;
        if (!hasBudget && !includeUnbudgeted) return [];
        const key = serviceConfigKey(entry);
        // 匹配键：条目 key 精确 → **原始条目** baseUrl 的 host（chat 写点
        // serviceKey 同函数）。直接取原始值，不依赖归一化条目的键集。
        const baseUrl = typeof value.baseUrl === "string" && value.baseUrl.length > 0 ? value.baseUrl : undefined;
        const hostOfBaseUrl = baseUrl ? serviceHostOf(baseUrl) : undefined;
        const usage = projection.get(key)
          ?? (hostOfBaseUrl ? projection.get(hostOfBaseUrl) : undefined)
          ?? emptyUsage;
        const status = budgetStatus(
          key,
          usage,
          hasBudget
            ? {
              ...(entry.dailyTokenBudget !== undefined ? { dailyTokenBudget: entry.dailyTokenBudget } : {}),
              ...(entry.monthlyTokenBudget !== undefined ? { monthlyTokenBudget: entry.monthlyTokenBudget } : {}),
              ...(entry.confirmAtBudget !== undefined ? { confirmAtBudget: entry.confirmAtBudget } : {}),
            }
            : undefined,
        );
        matchedKeys.add(key);
        if (hostOfBaseUrl) matchedKeys.add(hostOfBaseUrl);
        // R80/1753 号：缓存命中面（旧行缺列按 0 读；命中率 = cacheRead/prompt，
        // Rust service_routes cache_hit_ratio 镜像）。
        return [{
          serviceKey: status.serviceKey,
          daily: status.daily,
          monthly: status.monthly,
          ratio: status.ratio,
          level: status.level,
          confirmRequired: status.confirmRequired,
          promptTokens: usage.promptTokens,
          cacheReadTokens: usage.cacheReadTokens,
          cacheWriteTokens: usage.cacheWriteTokens,
          cacheHitRatio: cacheHitRatio(usage.promptTokens, usage.cacheReadTokens),
        }];
      });
      if (includeUnbudgeted) {
        // 纯账本行服务（配置枚举与 host 匹配都未命中）：无预算 → ok/0/不确认；
        // 按 serviceKey 码点序追加（与 Rust 字节序在 ASCII 段一致；非 ASCII
        // 键两侧序差是既有 1684 备案形态，账本 serviceKey=host 恒 ASCII）。
        for (const key of [...projection.keys()].filter((k) => !matchedKeys.has(k)).sort(compareByCodePoint)) {
          const usage = projection.get(key) ?? emptyUsage;
          const status = budgetStatus(key, usage, undefined);
          statuses.push({
            serviceKey: status.serviceKey,
            daily: status.daily,
            monthly: status.monthly,
            ratio: status.ratio,
            level: status.level,
            confirmRequired: status.confirmRequired,
            promptTokens: usage.promptTokens,
            cacheReadTokens: usage.cacheReadTokens,
            cacheWriteTokens: usage.cacheWriteTokens,
            cacheHitRatio: cacheHitRatio(usage.promptTokens, usage.cacheReadTokens),
          });
        }
      }
      return c.json({ statuses, todayKey });
    } catch (e) {
      return llmConfigResponse(c, e) ?? c.json({ error: String(e) }, 500);
    }
  });

  // ── R54/1662-1663 号：prompt-packs 端点族（Node 回退腿；Rust
  // skill_routes 镜像）——builtin 数据单源（core builtin-prompts-data
  // 双环守卫）。duel 侧 688 守卫判据已迁 /api/v1/health（1663），本族
  // 不再意外复活 2.0 迁移欠账豁免。
  const promptOverrideProjection = async (promptId: string) => {
    const builtin = BUILTIN_PROMPTS.find((entry) => entry.id === promptId);
    if (!builtin) return null;
    const path = promptOverridePath(root, promptId);
    let overridden = false;
    let content = builtin.content;
    try {
      content = await readFile(path, "utf-8");
      overridden = true;
    } catch {
      // 无覆盖 → builtin 默认。
    }
    return {
      id: builtin.id,
      packId: builtin.packId,
      title: builtin.title,
      source: overridden ? "project" : "builtin",
      overridden,
      ...(overridden ? { path: relative(root, path) } : {}),
      content,
      defaultContent: builtin.content,
    };
  };

  app.get("/api/v1/prompt-packs", async (c) => {
    const prompts = await Promise.all(BUILTIN_PROMPTS.map((entry) => promptOverrideProjection(entry.id)));
    return c.json({ packs: BUILTIN_PROMPT_PACKS, prompts: prompts.filter((entry) => entry !== null) });
  });

  // 1666 号：promptId 归一 + builtin 白名单（Rust normalize_studio_prompt_id
  // 镜像）。四个 :promptId 端点共用——此前 versions 端点漏了白名单（未知 id
  // 返回 200 空列表，Rust 为 404）；404 消息回显**原值**（Rust 同款）。
  const resolvePromptPackId = (raw: string): string | null => {
    const promptId = raw.trim().toLowerCase();
    return promptId && BUILTIN_PROMPTS.some((entry) => entry.id === promptId) ? promptId : null;
  };
  const promptPackNotFound = (c: Context, raw: string) =>
    c.json({ error: { code: "PROMPT_PACK_PROMPT_NOT_FOUND", message: `Prompt pack prompt not found: ${raw}` } }, 404);
  // JSON 解析失败须与「解析成功但形状不对」区分：Rust 对非 JSON 体单独报
  // 「... must be JSON」。解析结果 null 是合法 JSON，不能用 null 兼作失败标记。
  const parseJsonBody = async (c: Context) =>
    c.req.json<unknown>().then((value) => ({ value }), () => undefined);

  app.put("/api/v1/prompt-packs/:promptId", async (c) => {
    const rawId = c.req.param("promptId");
    const promptId = resolvePromptPackId(rawId);
    if (!promptId) return promptPackNotFound(c, rawId);
    const parsed = await parseJsonBody(c);
    if (!parsed) {
      return c.json({ error: { code: "INVALID_PROMPT_PACK_PAYLOAD", message: "Prompt pack payload must be JSON" } }, 400);
    }
    const content = parsed.value && typeof parsed.value === "object"
      ? (parsed.value as Record<string, unknown>).content
      : undefined;
    if (typeof content !== "string") {
      return c.json({ error: { code: "INVALID_PROMPT_PACK_PAYLOAD", message: "content must be a string" } }, 400);
    }
    await writePromptOverride(root, promptId, content);
    await appendPromptVersion(root, promptId, "put", content, new Date().toISOString());
    return c.json({ prompt: await promptOverrideProjection(promptId), regressionHint: "prompt-changed" });
  });

  app.delete("/api/v1/prompt-packs/:promptId", async (c) => {
    const rawId = c.req.param("promptId");
    const promptId = resolvePromptPackId(rawId);
    if (!promptId) return promptPackNotFound(c, rawId);
    await removePromptOverride(root, promptId);
    await appendPromptVersion(root, promptId, "delete", "", new Date().toISOString());
    return c.json({ prompt: await promptOverrideProjection(promptId), regressionHint: "prompt-changed" });
  });

  app.get("/api/v1/prompt-packs/:promptId/versions", async (c) => {
    const rawId = c.req.param("promptId");
    const promptId = resolvePromptPackId(rawId);
    if (!promptId) return promptPackNotFound(c, rawId);
    const versions = await listPromptVersions(root, promptId);
    return c.json({
      versions: versions.map((record) => ({
        ts: record.ts,
        action: record.action,
        preview: Array.from(record.content).slice(0, 80).join(""),
        content: record.content,
      })),
    });
  });

  app.post("/api/v1/prompt-packs/:promptId/versions/restore", async (c) => {
    const rawId = c.req.param("promptId");
    const promptId = resolvePromptPackId(rawId);
    if (!promptId) return promptPackNotFound(c, rawId);
    const parsed = await parseJsonBody(c);
    if (!parsed) {
      return c.json({ error: { code: "INVALID_PROMPT_VERSION_PAYLOAD", message: "Restore payload must be JSON" } }, 400);
    }
    const ts = parsed.value && typeof parsed.value === "object"
      ? (parsed.value as Record<string, unknown>).ts
      : undefined;
    if (typeof ts !== "string") {
      return c.json({ error: { code: "INVALID_PROMPT_VERSION_PAYLOAD", message: "ts must be a string" } }, 400);
    }
    const record = await readPromptVersion(root, promptId, ts);
    if (!record) {
      return c.json({ error: { code: "PROMPT_VERSION_NOT_FOUND", message: "Prompt version not found" } }, 400);
    }
    // 回滚到 delete 行 = 移除覆盖（回 builtin）。
    const toBuiltin = record.action === "delete";
    if (toBuiltin) {
      await removePromptOverride(root, promptId);
    } else {
      await writePromptOverride(root, promptId, record.content);
    }
    // 1666 号：历史行的 action = 对覆盖文件的效果（put=写 / delete=移除 /
    // restore=按历史内容写）——(action, content) 须唯一决定回滚到该行的结果
    //（Rust restore_prompt_pack_version 同款）。回滚到 delete 版的效果是
    // 「移除」，故记 delete 行。此前恒记 `restore` + 空 content，与「回滚到
    // 空 put 版」同形：对这条新行再回滚会走写覆盖分支，写入 0 字节覆盖文件
    //（提示词被静默清空）。空覆盖是合法状态，不能拿「空内容」当「回
    // builtin」的判据。
    await appendPromptVersion(root, promptId, toBuiltin ? "delete" : "restore", record.content, new Date().toISOString());
    return c.json({ prompt: await promptOverrideProjection(promptId), regressionHint: "prompt-changed" });
  });

  app.get("/api/v1/writing-stats", async (c) => {
    try {
      const books = await state.listBooks();
      const rows: Array<{ bookId: string; updatedAt: string; wordCount: number; status: string; totalTokens?: number }> = [];
      for (const bookId of books) {
        try {
          const index = await state.loadChapterIndex(bookId);
          for (const meta of index) {
            rows.push({
              bookId,
              updatedAt: meta.updatedAt,
              wordCount: meta.wordCount,
              // 2.0 ChapterMeta 无 status 章 — 行状态恒 active（列表面展示用）。
              status: "active",
              totalTokens: meta.tokenUsage?.totalTokens,
            });
          }
        } catch {
          // 单书索引缺失跳过
        }
      }
      const stats = await import("../lib/writing-stats.js");
      const aggregate = stats.aggregateWritingStats(rows, new Date().toISOString());
      const perBook = stats.passRateByBook(rows, 30, new Date().toISOString());
      return c.json({ ...aggregate, passRateByBook: perBook });
    } catch (e) {
      return llmConfigResponse(c, e) ?? c.json({ error: String(e) }, 500);
    }
  });

  // R51/1653 号：日产出账本行面（Rust ops_routes get_writing_log_rows 同构
  // ——双端行面对称，dayKey 由前端本地时区计算，服务端零时区依赖）。
  app.get("/api/v1/writing-log-rows", async (c) => {
    try {
      const rows: Array<{ bookId: string; ts: string; chapterNum: number; before: number; after: number }> = [];
      for (const bookId of await state.listBooks()) {
        const log = await loadWritingLog(state.bookDir(bookId));
        for (const entry of log) {
          rows.push({ bookId, ts: entry.ts, chapterNum: entry.chapterNum, before: entry.before, after: entry.after });
        }
      }
      return c.json({ rows });
    } catch (e) {
      return llmConfigResponse(c, e) ?? c.json({ error: String(e) }, 500);
    }
  });

  // ── 1667 号：fork 读/写面（701-707 号批次回收的 1.x 处理器）书内数据定位 ──
  // 2.0 规范书目录 = state.bookDir(id)（works/<id>/source）。这批处理器沿用
  // 1.x 的 join(root,"books",id,…)——对 2.0 书读写一棵幽灵树：roster/confirm
  // 写 legacy 而 roster-candidates 读 works（确认即丢失）；timeline API 与管线
  // timeline-settle（bookDir/story/timeline.json）各读各的文件；best-of-n /
  // auto-beats / series-id 对存在的书报 not found，或把配置写进残缺幽灵文件。
  // 差分器抓不到——其 TS 夹具是 legacy 书经迁移注册，读写恰好在同一棵树。
  // 规则：读 = works 优先、legacy 兜底（迁移书存量数据不丢）；写 = 恒 works。
  const legacyBookPath = (bookId: string, ...segments: string[]): string =>
    join(root, "books", bookId, ...segments);
  const bookDataPath = (bookId: string, ...segments: string[]): string =>
    join(state.bookDir(bookId), ...segments);
  const readBookDataFile = async (bookId: string, ...segments: string[]): Promise<string | null> => {
    const primary = await readFile(bookDataPath(bookId, ...segments), "utf-8").catch(() => null);
    if (primary !== null) return primary;
    return readFile(legacyBookPath(bookId, ...segments), "utf-8").catch(() => null);
  };
  const writeBookDataFile = async (bookId: string, content: string, ...segments: string[]): Promise<void> => {
    const path = bookDataPath(bookId, ...segments);
    await mkdir(dirname(path), { recursive: true });
    // 199 号同因：截断的 book.json / timeline.json = 整本书不可加载——原子替换写。
    await writeTextAtomic(path, content);
  };

  app.get("/api/v1/books/:id/best-of-n", async (c) => {
    const id = c.req.param("id");
    const raw = await readBookDataFile(id, "book.json");
    if (raw === null) return c.json({ enabled: false });
    try {
      const book = JSON.parse(raw);
      return c.json(book?.governance?.bestOfN ?? { enabled: false });
    } catch {
      return c.json({ enabled: false });
    }
  });

  app.put("/api/v1/books/:id/best-of-n", async (c) => {
    const id = c.req.param("id");
    const body = await c.req.json<{ enabled?: boolean; candidates?: number; minScore?: number }>();
    // 1667 号：书不存在 → 404（此前在幽灵树写出只含 governance 的残缺 book.json）；
    // 配置损坏 → 拒写（此前把损坏文件覆写成残缺配置 = 静默丢书）。
    const raw = await readBookDataFile(id, "book.json");
    if (raw === null) return c.json({ error: "Book not found" }, 404);
    let book: Record<string, unknown>;
    try {
      book = JSON.parse(raw) as Record<string, unknown>;
    } catch {
      return c.json({ error: "Book config is not valid JSON" }, 500);
    }
    // 704 号审查对齐 fork 契约：clamp 归一（candidates 2-3 截断 / minScore 0-100 截断），
    // enabled 恒布尔归一——701 graft 缺此三面（活体审查捕获）。
    const bestOfN: Record<string, unknown> = { enabled: Boolean(body.enabled) };
    if (typeof body.candidates === "number") {
      bestOfN.candidates = Math.min(3, Math.max(2, Math.trunc(body.candidates)));
    }
    if (typeof body.minScore === "number") {
      bestOfN.minScore = Math.min(100, Math.max(0, Math.trunc(body.minScore)));
    }
    const governance = (book.governance as Record<string, unknown> | undefined) ?? {};
    governance.bestOfN = bestOfN;
    book.governance = governance;
    await writeBookDataFile(id, JSON.stringify(book, null, 2), "book.json");
    return c.json(bestOfN);
  });

  app.get("/api/v1/books/:id/anti-ai-rules", async (c) => {
    const id = c.req.param("id");
    const raw = await readBookDataFile(id, "story", "anti_ai_rules.json");
    try {
      const parsed = JSON.parse(raw ?? "");
      if (Array.isArray(parsed.rules)) return c.json({ rules: parsed.rules, seeded: false });
      return c.json({ rules: ANTI_AI_RULE_SEEDS, seeded: true });
    } catch {
      return c.json({ rules: ANTI_AI_RULE_SEEDS, seeded: true });
    }
  });

  app.put("/api/v1/books/:id/anti-ai-rules", async (c) => {
    const id = c.req.param("id");
    const body = await c.req.json<{ rules?: unknown[] }>();
    if (!Array.isArray(body.rules)) return c.json({ error: "rules array required" }, 400);
    const errors: string[] = [];
    const valid: unknown[] = [];
    body.rules.forEach((raw, index) => {
      const result = validateAntiAiRule(raw);
      if (result.rule) valid.push(result.rule);
      else errors.push(...(result.errors ?? []).map((message) => `rules[${index}] ${message}`));
    });
    if (errors.length > 0) return c.json({ errors }, 400);
    await writeBookDataFile(id, JSON.stringify({ version: 1, rules: valid }, null, 2), "story", "anti_ai_rules.json");
    return c.json({ ok: true, rules: valid });
  });

  // ── 702 号：fork-only 面回收第二批（MemoryDB 只读 Mini 端口族 + genre 读面）──
  // promises/quality-trend/quality-debts/roster-candidates/roster-confirm：legacy
  // memory.db 的只读 SELECT（MemoryDBReadonly，state/memory-db-readonly.ts）；
  // genres：genre-reader（697 迁移保留的 packages/core/genres 内置种子）。

  app.get("/api/v1/books/:id/promises", async (c) => {
    const id = c.req.param("id");
    // 798 号：正典 hooks state 派生（works/<id>/source/story/state/hooks.json
    // + chapter_summaries.json——794 号确立 state 为正典真源；rust ledger 亦
    // 同源投影）。旧 books/<id>/memory.db 硬编码=legacy 副本路径且 2.0 写链
    // 不产账本表（仅检索表）→ promises 恒空（contract-diff 活体捕获）。
    try {
      const storyDir = join(state.bookDir(id), "story");
      const hooksParsed = JSON.parse(
        await readFile(join(storyDir, "state", "hooks.json"), "utf-8"),
      ) as { hooks?: ReadonlyArray<Record<string, unknown>> };
      // 801 号：kind enrich 源=books/<id>/原始台账（14 列含分类；works 树的
      // pending_hooks.md 是渲染投影——7 列无分类列，enrich 必落空）。rust
      // get_promises 同源（book_dir/books 布局原始台账）；books 副本缺失
      // （node 原生书）降级 works 树（无分类列→无 kind，优雅缺省）。
      const hooksMarkdown = await readFile(
        join(root, "books", id, "story", "pending_hooks.md"),
        "utf-8",
      ).catch(() => readFile(join(storyDir, "pending_hooks.md"), "utf-8").catch(() => ""));
      const parsedMdHooks = parsePendingHooks(hooksMarkdown);
      const kindById = new Map(
        parsedMdHooks
          .filter((hook) => hook.kind)
          .map((hook) => [hook.id, hook.kind]),
      );
      const payoffChapterById = new Map(
        parsedMdHooks
          .filter((hook) => hook.expectedPayoffChapter !== undefined)
          .map((hook) => [hook.id, hook.expectedPayoffChapter!]),
      );
      const enrichedHooks = (hooksParsed.hooks ?? []).map((hook) => {
        const hookId = String(hook.hookId ?? "");
        const kind = kindById.get(hookId);
        const jsonPayoffChapter =
          typeof hook.expectedPayoffChapter === "number"
          && Number.isSafeInteger(hook.expectedPayoffChapter)
          && hook.expectedPayoffChapter >= 1
            ? hook.expectedPayoffChapter
            : undefined;
        const expectedPayoffChapter = jsonPayoffChapter ?? payoffChapterById.get(hookId);
        return {
          hookId,
          startChapter: Number(hook.startChapter ?? 0),
          type: String(hook.type ?? ""),
          status: String(hook.status ?? "open"),
          lastAdvancedChapter: Number(hook.lastAdvancedChapter ?? 0),
          expectedPayoff: String(hook.expectedPayoff ?? ""),
          ...(expectedPayoffChapter !== undefined ? { expectedPayoffChapter } : {}),
          notes: String(hook.notes ?? ""),
          ...(kind ? { kind } : {}),
        };
      });
      const summariesParsed = JSON.parse(
        await readFile(join(storyDir, "state", "chapter_summaries.json"), "utf-8"),
      ) as { rows?: ReadonlyArray<{ chapter: number; hookActivity?: string }> };
      const summaryRows = (summariesParsed.rows ?? [])
        .filter((row) => Number.isInteger(row.chapter))
        .map((row) => ({ chapter: row.chapter, hookActivity: row.hookActivity ?? "" }));
      const currentChapter = summaryRows.length > 0
        ? summaryRows[summaryRows.length - 1]!.chapter + 1
        : 1;
      const timeline = buildPromiseTimeline(enrichedHooks, currentChapter);
      const pacingDebts = detectPacingDebts({ hooks: enrichedHooks, currentChapter });
      const weakRuns = detectWeakHookRuns({ summaries: summaryRows });
      return c.json({ timeline, pacingDebts, weakRuns, currentChapter });
    } catch (e) {
      return llmConfigResponse(c, e) ?? c.json({ error: String(e) }, 500);
    }
  });

  app.get("/api/v1/books/:id/quality-trend", async (c) => {
    const id = c.req.param("id");
    // 805/808 号：承诺紧迫度排除终态——resolved 组 + superseded 组（已撤回前提
    // 不再是未来承诺；与 Rust ops_routes get_quality_trend 同集）。
    // R119/1821 号（F7 连带）：延后族排除——延后是显式写作决策，预计章已过不构成
    // 紧迫债置顶（与 timeline F6 豁免同语义；Rust matches! 同集）。
    const TERMINAL_HOOK_STATUS = /^(resolved|closed|done|已回收|已解决|superseded|withdrawn|已撤回|撤回|deferred|defer|paused|hold|dormant|sleeping|inactive|搁置|延后|延期|暂缓|休眠|未激活)$/i;
    let targetChapters: number | undefined;
    try {
      const book = await state.loadBookConfig(id);
      targetChapters = book?.targetChapters;
    } catch {
      targetChapters = undefined;
    }
    const rankUrgency = (hooks: ReadonlyArray<Parameters<typeof resolvePromiseUrgency>[0]["hook"]>, currentChapter: number) =>
      hooks
        .filter((hook) => !TERMINAL_HOOK_STATUS.test((hook.status ?? "").trim()))
        .map((hook) => resolvePromiseUrgency({
          hook,
          currentChapter,
          ...(typeof targetChapters === "number" ? { targetChapters } : {}),
        }))
        // 1684 号：hookId 平手裁决走码点序（Rust ops_routes `a.hook_id.cmp` 同口径）。
        .sort((a, b) => b.urgency - a.urgency || compareByCodePoint(a.hookId, b.hookId));

    const dbPath = join(root, "books", id, "story", "memory.db");
    if (await access(dbPath).then(() => true).catch(() => false)) {
      // legacy 账本在位（1.x 迁移书）：review_metrics 含审稿人数值分，照常消费。
      try {
        const memory = new MemoryDBReadonly(join(root, "books", id));
        const metrics = memory.listReviewMetrics();
        const trend = buildQualityTrend(metrics);
        const currentChapter = metrics.length > 0
          ? metrics[metrics.length - 1]!.chapter + 1
          : 1;
        // R119/1821 号（F7）：sqlite 8 列不落结构化章号——从 pending_hooks.md 台账
        // 第 15 列补齐（与 promises 路由 801 号 kind 同源策略同款；Rust ops_routes
        // get_quality_trend db 分支镜像）。
        const mdHooks = await readFile(
          join(root, "books", id, "story", "pending_hooks.md"),
          "utf-8",
        ).catch(() => readFile(join(state.bookDir(id), "story", "pending_hooks.md"), "utf-8").catch(() => ""));
        const payoffChapterById = new Map(
          parsePendingHooks(mdHooks)
            .filter((hook) => hook.expectedPayoffChapter !== undefined)
            .map((hook) => [hook.id, hook.expectedPayoffChapter!]),
        );
        const urgencyHooks = memory.getAllHooks().map((hook) => ({
          ...hook,
          ...(payoffChapterById.get(hook.hookId) !== undefined
            ? { expectedPayoffChapter: payoffChapterById.get(hook.hookId) }
            : {}),
        }));
        return c.json({ trend, urgency: rankUrgency(urgencyHooks, currentChapter), currentChapter });
      } catch (e) {
        return llmConfigResponse(c, e) ?? c.json({ error: String(e) }, 500);
      }
    }
    // 808 号：账本缺席（2.0 原生书——无 review_metrics 写链）改走正典派生，不再返回
    // 死空壳（currentChapter 0）。已审章=索引行带 observations 键（reviewChapter 写入；
    // 导入种子无该键=未审）；issueCount=assessment "issue" 观察数；passed=无 issue
    // 观察（2.0 审改语义：有 issue 即触发修订）。审稿人数值分 overallScore 与
    // verdict 在 2.0 审改协议中不存在——scoredChapters/averageScore 诚实为空，
    // 登记为协议扩展后再记录（795 号 submit_chapter_review 契约面）。
    try {
      const index = await state.loadChapterIndex(id);
      // 808 号契约维持：observations 键存在性=已审（显式 [] = 已审零发现；导入
      // 种子无键 = 未审）。R119/1821 号备案：works 树索引经迁移器恒补 observations
      // 键，books 树原始字节无键——两腿布局根不同（TS=works / Rust=books），键
      // 存在性判定各吃各树字节属既定双栈现实；跨腿 quality-trend 数值对跑因此
      // 改为「各自腿内硬编码 + 行为面断言」（duel 1821 F7 段）。
      const rows = index
        .filter((chapter) => chapter.observations !== undefined)
        .map((chapter) => {
          const issues = (chapter.observations ?? []).filter((observation) => observation.assessment === "issue");
          return {
            chapter: chapter.number,
            passed: issues.length === 0,
            criticalCount: 0,
            warningCount: issues.length,
            infoCount: 0,
            recordedAt: chapter.updatedAt,
          };
        })
        .sort((a, b) => a.chapter - b.chapter);
      const trend = buildQualityTrend(rows);
      const currentChapter = rows.length > 0 ? rows[rows.length - 1]!.chapter + 1 : 1;
      // hooks：正典 state（798 号 promises 同源；账本是投影，state 是真相）。
      // R119/1821 号（F7）：结构化 expectedPayoffChapter 之外再从 pending_hooks.md
      // 台账第 15 列补齐（与 Rust get_quality_trend F7b 正典派生分支同款，防双腿
      // 「JSON 无键 + 台账有键」场景分叉）。
      const hooks: Array<Parameters<typeof resolvePromiseUrgency>[0]["hook"]> = await readFile(
        join(state.bookDir(id), "story", "state", "hooks.json"),
        "utf-8",
      ).then((raw) => {
        const parsed = JSON.parse(raw) as { hooks?: unknown };
        return Array.isArray(parsed.hooks) ? parsed.hooks as Array<Parameters<typeof resolvePromiseUrgency>[0]["hook"]> : [];
      }).catch(() => []);
      const mdHooks = await readFile(
        join(root, "books", id, "story", "pending_hooks.md"),
        "utf-8",
      ).catch(() => readFile(join(state.bookDir(id), "story", "pending_hooks.md"), "utf-8").catch(() => ""));
      const payoffChapterById = new Map(
        parsePendingHooks(mdHooks)
          .filter((hook) => hook.expectedPayoffChapter !== undefined)
          .map((hook) => [hook.id, hook.expectedPayoffChapter!]),
      );
      const enrichedUrgencyHooks = hooks.map((hook) => ({
        ...hook,
        ...(hook.expectedPayoffChapter === undefined
          && payoffChapterById.get(String(hook.hookId ?? "")) !== undefined
          ? { expectedPayoffChapter: payoffChapterById.get(String(hook.hookId ?? "")) }
          : {}),
      }));
      return c.json({ trend, urgency: rankUrgency(enrichedUrgencyHooks, currentChapter), currentChapter });
    } catch (e) {
      return llmConfigResponse(c, e) ?? c.json({ error: String(e) }, 500);
    }
  });

  app.get("/api/v1/books/:id/quality-debts", async (c) => {
    const id = c.req.param("id");
    const status = c.req.query("status");
    const dbPath = join(root, "books", id, "story", "memory.db");
    if (!(await access(dbPath).then(() => true).catch(() => false))) {
      return c.json({ debts: [] });
    }
    try {
      const memory = new MemoryDBReadonly(join(root, "books", id));
      const valid = ["open", "deferred", "resolved"] as const;
      const statusFilter = valid.find((s) => s === status);
      const debts = memory.listDebts(undefined, statusFilter);
      return c.json({ debts });
    } catch (e) {
      return llmConfigResponse(c, e) ?? c.json({ error: String(e) }, 500);
    }
  });

  app.get("/api/v1/books/:id/roster-candidates", async (c) => {
    const id = c.req.param("id");
    // 候选派生：章摘要 characters 列 → extractCharacterCandidates → 对照名册出卡
    // （Rust ops_routes get_roster_candidates 同序同函数族）。
    const resolve = async (
      summaries: ReadonlyArray<{ readonly chapter: number; readonly characters: string }>,
      rosterPath: string,
    ) => {
      const currentChapter = summaries.length > 0
        ? Math.max(...summaries.map((s) => s.chapter)) + 1
        : 1;
      const candidates = extractCharacterCandidates(summaries);
      let roster: import("@actalk/inkos-core").RosterEntity[] = [];
      let rosterExists = false;
      try {
        roster = parseEntityRoster(await readFile(rosterPath, "utf-8"));
        rosterExists = true;
      } catch {
        rosterExists = false;
      }
      return { cards: resolveRosterCandidates(candidates, roster), candidates, rosterExists, currentChapter };
    };

    const dbPath = join(root, "books", id, "story", "memory.db");
    if (await access(dbPath).then(() => true).catch(() => false)) {
      // legacy 账本在位（1.x 迁移书）：summaries 与名册走 books/ 树。
      try {
        const memory = new MemoryDBReadonly(join(root, "books", id));
        const summaries = memory.getSummaries(1, 100_000)
          .map((s) => ({ chapter: s.chapter, characters: s.characters ?? "" }));
        return c.json(await resolve(summaries, join(root, "books", id, "story", "entity_roster.md")));
      } catch (e) {
        return llmConfigResponse(c, e) ?? c.json({ error: String(e) }, 500);
      }
    }
    // 809 号：账本缺席（2.0 原生书——无 MemoryDB 写链）改走正典派生，不再返回死空壳
    // （currentChapter 0）：summaries=state/chapter_summaries.json 行（798/808 同源），
    // 名册=works 树 story/entity_roster.md（716 正典读面）。
    try {
      const storyDir = join(state.bookDir(id), "story");
      const rows: Array<{ chapter: number; characters: string }> = await readFile(
        join(storyDir, "state", "chapter_summaries.json"),
        "utf-8",
      ).then((raw) => {
        const parsed = JSON.parse(raw) as { rows?: Array<{ chapter?: unknown; characters?: unknown }> };
        return (Array.isArray(parsed.rows) ? parsed.rows : [])
          .filter((row) => typeof row.chapter === "number")
          .map((row) => ({ chapter: row.chapter as number, characters: typeof row.characters === "string" ? row.characters : "" }));
      }).catch(() => []);
      return c.json(await resolve(rows, join(storyDir, "entity_roster.md")));
    } catch (e) {
      return llmConfigResponse(c, e) ?? c.json({ error: String(e) }, 500);
    }
  });

  app.get("/api/v1/genres", async (c) => {
    const rawGenres = await listAvailableGenres(root);
    const genres = await Promise.all(
      rawGenres.map(async (g) => {
        try {
          const { profile } = await readGenreProfile(root, g.id);
          return { ...g, language: profile.language ?? "zh" };
        } catch {
          return { ...g, language: "zh" };
        }
      }),
    );
    return c.json({ genres });
  });

  app.post("/api/v1/books/:id/roster/confirm", async (c) => {
    const id = c.req.param("id");
    const body = await c.req.json<{
      candidate?: string;
      action?: string;
      targetName?: string;
      chapter?: number;
    }>();
    const candidate = typeof body.candidate === "string" ? body.candidate.trim() : "";
    const action = body.action ?? "";
    if (!candidate || !["new-entity", "alias", "typo"].includes(action)) {
      return c.json({ error: "candidate and action (new-entity|alias|typo) are required" }, 400);
    }
    // 1667 号：与 roster-candidates 读面同分支——legacy 账本在位（1.x 迁移书）
    // 读面走 books/ 树，2.0 原生书读面走 works 树。此前恒写 books/<id>：原生书
    // 确认后读面永远看不到（候选恒为「新实体」），还多出一棵 books/<id> 杂树。
    const legacyLedger = await access(legacyBookPath(id, "story", "memory.db")).then(() => true).catch(() => false);
    const rosterPath = legacyLedger
      ? legacyBookPath(id, "story", "entity_roster.md")
      : bookDataPath(id, "story", "entity_roster.md");
    let roster: import("@actalk/inkos-core").RosterEntity[] = [];
    try {
      roster = parseEntityRoster(await readFile(rosterPath, "utf-8"));
    } catch {
      roster = [];
    }
    const result = applyRosterConfirmation(roster, {
      candidate,
      action: action as "new-entity" | "alias" | "typo",
      ...(typeof body.targetName === "string" ? { targetName: body.targetName } : {}),
      ...(typeof body.chapter === "number" ? { chapter: body.chapter } : {}),
    });
    // R104 批二/1807 号：新登记实体打来源章指纹（写入当时该章正文的
    // contentFingerprint；alias/typo 触及既有实体不重生=不打）。
    let rosterToWrite = result.roster;
    if (typeof body.chapter === "number") {
      const chapterContent = await readChapterDiskContent(id, body.chapter);
      if (chapterContent !== null) {
        const fingerprint = contentFingerprint(chapterContent);
        rosterToWrite = result.roster.map((entity) => (
          entity.registeredAt === body.chapter && !entity.sourceFingerprint
            ? { ...entity, sourceFingerprint: fingerprint }
            : entity
        ));
      }
    }
    await mkdir(dirname(rosterPath), { recursive: true });
    await writeTextAtomic(rosterPath, renderEntityRoster(rosterToWrite));
    return c.json({ ok: true, applied: result.applied });
  });

  app.get("/api/v1/genres", async (c) => {
    const rawGenres = await listAvailableGenres(root);
    const genres = await Promise.all(
      rawGenres.map(async (g) => {
        try {
          const { profile } = await readGenreProfile(root, g.id);
          return { ...g, language: profile.language ?? "zh" };
        } catch {
          return { ...g, language: "zh" };
        }
      }),
    );
    return c.json({ genres });
  });

  // ── 703 号：genre 写面 + experience 读面回收（第三批；fork-only 清单 40→37）──
  // genre 三写路由（create/PUT/copy）：项目级 genres/{id}.md 的 frontmatter 构建
  // （yamlScalar = JSON.stringify 字符串引号转义，YAML 标量契约）。

function yamlScalar(value: unknown): string {
  return JSON.stringify(String(value ?? ""));
}

  app.post("/api/v1/genres/create", async (c) => {
    const body = await c.req.json<{
      id: string; name: string; language?: string;
      chapterTypes?: string[]; fatigueWords?: string[];
      numericalSystem?: boolean; powerScaling?: boolean; eraResearch?: boolean;
      pacingRule?: string; satisfactionTypes?: string[]; auditDimensions?: number[];
      body?: string;
    }>();

    if (!body.id || !body.name) {
      return c.json({ error: "id and name are required" }, 400);
    }
    if (/[/\\\0]/.test(body.id) || body.id.includes("..")) {
      throw new ApiError(400, "INVALID_GENRE_ID", `Invalid genre ID: "${body.id}"`);
    }

    const { writeFile: writeFileFs, mkdir: mkdirFs } = await import("node:fs/promises");
    const genresDir = join(root, "genres");
    await mkdirFs(genresDir, { recursive: true });

    const frontmatter = [
      "---",
      `name: ${yamlScalar(body.name)}`,
      `id: ${yamlScalar(body.id)}`,
      `language: ${yamlScalar(body.language ?? "zh")}`,
      `chapterTypes: ${JSON.stringify(body.chapterTypes ?? [])}`,
      `fatigueWords: ${JSON.stringify(body.fatigueWords ?? [])}`,
      `numericalSystem: ${body.numericalSystem ?? false}`,
      `powerScaling: ${body.powerScaling ?? false}`,
      `eraResearch: ${body.eraResearch ?? false}`,
      `pacingRule: ${yamlScalar(body.pacingRule ?? "")}`,
      `satisfactionTypes: ${JSON.stringify(body.satisfactionTypes ?? [])}`,
      `auditDimensions: ${JSON.stringify(body.auditDimensions ?? [])}`,
      "---",
      "",
      body.body ?? "",
    ].join("\n");

    await writeFileFs(join(genresDir, `${body.id}.md`), frontmatter, "utf-8");
    return c.json({ ok: true, id: body.id });
  });

  app.put("/api/v1/genres/:id", async (c) => {
    const genreId = c.req.param("id");
    if (/[/\\\0]/.test(genreId) || genreId.includes("..")) {
      throw new ApiError(400, "INVALID_GENRE_ID", `Invalid genre ID: "${genreId}"`);
    }

    const body = await c.req.json<{ profile: Record<string, unknown>; body: string }>();
    const { writeFile: writeFileFs, mkdir: mkdirFs } = await import("node:fs/promises");
    const genresDir = join(root, "genres");
    await mkdirFs(genresDir, { recursive: true });

    const p = body.profile;
    const frontmatter = [
      "---",
      `name: ${yamlScalar(p.name ?? genreId)}`,
      `id: ${yamlScalar(p.id ?? genreId)}`,
      `language: ${yamlScalar(p.language ?? "zh")}`,
      `chapterTypes: ${JSON.stringify(p.chapterTypes ?? [])}`,
      `fatigueWords: ${JSON.stringify(p.fatigueWords ?? [])}`,
      `numericalSystem: ${p.numericalSystem ?? false}`,
      `powerScaling: ${p.powerScaling ?? false}`,
      `eraResearch: ${p.eraResearch ?? false}`,
      `pacingRule: ${yamlScalar(p.pacingRule ?? "")}`,
      `satisfactionTypes: ${JSON.stringify(p.satisfactionTypes ?? [])}`,
      `auditDimensions: ${JSON.stringify(p.auditDimensions ?? [])}`,
      "---",
      "",
      body.body ?? "",
    ].join("\n");

    await writeFileFs(join(genresDir, `${genreId}.md`), frontmatter, "utf-8");
    return c.json({ ok: true, id: genreId });
  });

  app.post("/api/v1/genres/:id/copy", async (c) => {
    const genreId = c.req.param("id");
    if (/[/\\\0]/.test(genreId) || genreId.includes("..")) {
      throw new ApiError(400, "INVALID_GENRE_ID", `Invalid genre ID: "${genreId}"`);
    }
    try {
      const { getBuiltinGenresDir } = await import("@actalk/inkos-core");
      const { mkdir: mkdirFs, copyFile } = await import("node:fs/promises");
      const builtinDir = getBuiltinGenresDir();
      const projectGenresDir = join(root, "genres");
      await mkdirFs(projectGenresDir, { recursive: true });
      await copyFile(join(builtinDir, `${genreId}.md`), join(projectGenresDir, `${genreId}.md`));
      return c.json({ ok: true, path: `genres/${genreId}.md` });
    } catch (e) {
      return llmConfigResponse(c, e) ?? c.json({ error: String(e) }, 500);
    }
  });

  app.get("/api/v1/books/:id/experience", async (c) => {
    const id = c.req.param("id");
    try {
      const parsed = JSON.parse((await readBookDataFile(id, "story", "experience.json")) ?? "");
      return c.json({ entries: Array.isArray(parsed.entries) ? parsed.entries : [] });
    } catch {
      return c.json({ entries: [] });
    }
  });

  // ── 705 号：experience 写/删面 + deconstruct 写面回收（第四批；fork-only 清单 37→35）──
  // G13 经验条目（PUT merge / DELETE 单条）与 G5/351 统一拆书面，
  // fork 原实现逐字对齐（engine-rs ops_routes.rs 同水位对偶）。

  app.put("/api/v1/books/:id/experience", async (c) => {
    const id = c.req.param("id");
    const body = await c.req.json<{ entries?: unknown[] }>();
    if (!Array.isArray(body.entries)) return c.json({ error: "entries array required" }, 400);
    const core = await import("@actalk/inkos-core");
    let existing: unknown[] = [];
    try {
      const parsed = JSON.parse((await readBookDataFile(id, "story", "experience.json")) ?? "");
      if (Array.isArray(parsed.entries)) existing = parsed.entries;
    } catch {
      existing = [];
    }
    let merged;
    try {
      // 495 号：条目级校验失败对齐 Rust typed-extractor 的 422（此前 500）。
      // 705 审查补强：逐条镜像 Rust serde 必填面（id/chapter 整数/kind 四值/
      // text/createdAt，enabled 缺省 true）——此前缺 text 靠 trim() TypeError
      // 兜底，缺其余必填字段会 200 落盘无 id 不可删除条目。
      for (const entry of body.entries) {
        const e = entry as Record<string, unknown> | null;
        if (!e || typeof e !== "object") throw new Error("entry must be an object");
        if (typeof e.id !== "string") throw new Error("entry.id must be a string");
        if (typeof e.chapter !== "number" || !Number.isInteger(e.chapter)) throw new Error("entry.chapter must be an integer");
        if (e.kind !== "technique" && e.kind !== "hook" && e.kind !== "pacing" && e.kind !== "dialogue") {
          throw new Error("entry.kind must be one of technique|hook|pacing|dialogue");
        }
        if (typeof e.text !== "string") throw new Error("entry.text must be a string");
        if (typeof e.createdAt !== "string") throw new Error("entry.createdAt must be a string");
        if (e.enabled !== undefined && typeof e.enabled !== "boolean") throw new Error("entry.enabled must be a boolean");
      }
      merged = core.mergeExperienceEntries(existing as never, body.entries as never);
    } catch (e) {
      return c.json({ error: e instanceof Error ? e.message : String(e) }, 422);
    }
    await writeBookDataFile(id, JSON.stringify({ version: 1, entries: merged }, null, 2), "story", "experience.json");
    return c.json({ ok: true, entries: merged });
  });

  app.delete("/api/v1/books/:id/experience/:entryId", async (c) => {
    const id = c.req.param("id");
    const entryId = c.req.param("entryId");
    let entries: Array<Record<string, unknown>> = [];
    try {
      const parsed = JSON.parse((await readBookDataFile(id, "story", "experience.json")) ?? "");
      if (Array.isArray(parsed.entries)) entries = parsed.entries;
    } catch {
      entries = [];
    }
    const remaining = entries.filter((entry) => entry.id !== entryId);
    if (remaining.length === entries.length) return c.json({ error: `entry not found: ${entryId}` }, 404);
    await writeBookDataFile(id, JSON.stringify({ version: 1, entries: remaining }, null, 2), "story", "experience.json");
    return c.json({ ok: true, entries: remaining });
  });

  // G5/351 号：统一拆书面——聚合 + 落盘 story/deconstruction/{name}.md。
  app.post("/api/v1/books/:id/deconstruct", async (c) => {
    const id = c.req.param("id");
    const body = await c.req.json<{
      name?: string;
      depth?: "brief" | "standard" | "deep" | "full";
      language?: "zh" | "en";
      topCharacters?: number;
      chapters?: Array<{ chapter: number; characters: string[]; events: string; chapterType?: string; hookActivity?: string }>;
      publish?: boolean;
    }>();
    const name = typeof body.name === "string" && body.name.trim() ? body.name.trim() : `decon-${Date.now()}`;
    const chapters = Array.isArray(body.chapters) ? body.chapters : [];
    if (chapters.length === 0) {
      return c.json({ error: "chapters is required" }, 400);
    }
    // 957 号：产物名直拼 `{name}.md`——穿越名写出项目根；同判据（与 Rust 同端点同消息
    // 同次序：chapters 守卫在前）。
    if (!isSafeBookId(name)) return c.json({ error: "invalid export name" }, 400);
    const core = await import("@actalk/inkos-core");
    const result = core.buildDeconstructionExport({
      chapters,
      ...(body.depth ? { depth: body.depth } : {}),
      ...(body.language ? { language: body.language } : {}),
      ...(typeof body.topCharacters === "number" ? { topCharacters: body.topCharacters } : {}),
    });
    const storyDir = join(root, "books", id, "story", "deconstruction");
    await mkdir(storyDir, { recursive: true });
    const outPath = join(storyDir, `${name}.md`);
    await writeFile(outPath, result.markdown, "utf-8");

    // 可选发布：产物写入项目材料池（.inkos/materials/），供参考资料绑定。
    let publishedMaterialId: string | undefined;
    if (body.publish) {
      const materialId = `decon-${id}-${name}`.replace(/[^\w-]/g, "-").slice(0, 64);
      const materialsDir = join(root, ".inkos", "materials");
      await mkdir(materialsDir, { recursive: true });
      await writeFile(join(materialsDir, `${materialId}.md`), result.markdown, "utf-8");
      const manifest = {
        id: materialId,
        title: name,
        kind: "text",
        purpose: "reference",
        source: "deconstruction",
        mimeType: "text/markdown",
        markdownPath: `.inkos/materials/${materialId}.md`,
      };
      await writeFile(join(materialsDir, `${materialId}.json`), JSON.stringify(manifest, null, 2), "utf-8");
      publishedMaterialId = materialId;
    }

    return c.json({
      dossiers: result.dossiers,
      pacing: result.pacing,
      markdown: result.markdown,
      path: `.inkos/../books/${id}/story/deconstruction/${name}.md`,
      ...(publishedMaterialId ? { publishedMaterialId } : {}),
    });
  });

  // ── 707 号：timeline 域 + series 域回收（第五批；fork-only 清单 35→24）──
  // 181 号 C4-b 书籍时间线读写 + 189 号 auto-beats 开关 + R20/390 系列正典/
  // 书级绑定 + 184 号 C3-b 系列回填三面；fork 原实现逐字对齐（engine-rs
  // books_state_routes.rs / ops_routes.rs / series_backfill_routes.rs 同水位对偶）。

  // fork server 同名 helper：原始 book.json 直读（loadBookConfig 强类型投影会
  // 裁掉 writing.autoTimelineBeats / seriesId 等未建模字段）。
  const loadRawBookConfig = async (bookId: string): Promise<Record<string, unknown>> => {
    // 1667 号：works 优先、legacy 兜底（此前恒读 books/<id>/book.json——2.0 书
    // 恒 not found，auto-beats / series-id 等开关对存在的书报 404）。
    const raw = await readBookDataFile(bookId, "book.json");
    if (raw === null) throw new Error(`Book "${bookId}" not found`);
    return JSON.parse(raw) as Record<string, unknown>;
  };

  app.get("/api/v1/books/:id/timeline", async (c) => {
    const id = c.req.param("id");
    try {
      const raw = (await readBookDataFile(id, "story", "timeline.json")) ?? "";
      const parsed = TimelineSchema.safeParse(JSON.parse(raw));
      if (!parsed.success) {
        console.warn(`[timeline] ${id} timeline.json 不可解析，按无时间线处理`);
        return c.json({ timeline: null });
      }
      return c.json({ timeline: parsed.data });
    } catch {
      return c.json({ timeline: null });
    }
  });

  app.put("/api/v1/books/:id/timeline", async (c) => {
    const id = c.req.param("id");
    const body = await c.req.json().catch(() => null);
    const parsed = TimelineSchema.safeParse(body);
    if (!parsed.success) {
      return c.json({ error: "Invalid timeline payload" }, 400);
    }
    if (parsed.data.bookId !== id) {
      return c.json({ error: "Timeline bookId does not match the route" }, 400);
    }
    // 1667 号：写 works 树——与管线 timeline-settle（bookDir/story/timeline.json）
    // 同一文件（此前 API 写 books/<id> 而管线读 works，用户编辑管线不可见）。
    await writeBookDataFile(id, `${JSON.stringify(parsed.data, null, 2)}\n`, "story", "timeline.json");
    return c.json({ ok: true });
  });

  // --- Timeline auto beats (189号: write-next 落盘后自动沉淀节拍，书籍级开关默认关) ---

  app.get("/api/v1/books/:id/timeline-auto-beats", async (c) => {
    const bookId = c.req.param("id");
    if (!isSafeBookId(bookId)) return c.json({ error: "Invalid book id" }, 400);
    try {
      const rawBook = await loadRawBookConfig(bookId);
      const writing = rawBook.writing as Record<string, unknown> | undefined;
      const bookEnabled = typeof writing?.autoTimelineBeats === "boolean" ? writing.autoTimelineBeats : null;
      return c.json({ enabled: bookEnabled ?? false, bookEnabled });
    } catch {
      return c.json({ error: `Book "${bookId}" not found` }, 404);
    }
  });

  app.put("/api/v1/books/:id/timeline-auto-beats", async (c) => {
    const bookId = c.req.param("id");
    if (!isSafeBookId(bookId)) return c.json({ error: "Invalid book id" }, 400);
    const { enabled } = await c.req.json<{ enabled?: boolean }>();
    const next = enabled === true;
    try {
      const rawBook = await loadRawBookConfig(bookId);
      if (next) {
        rawBook.writing = {
          ...(rawBook.writing && typeof rawBook.writing === "object" && !Array.isArray(rawBook.writing) ? rawBook.writing as Record<string, unknown> : {}),
          autoTimelineBeats: true,
        };
      } else {
        const writing = rawBook.writing && typeof rawBook.writing === "object" && !Array.isArray(rawBook.writing)
          ? { ...(rawBook.writing as Record<string, unknown>) }
          : {};
        delete writing.autoTimelineBeats;
        rawBook.writing = Object.keys(writing).length > 0 ? writing : undefined;
      }
      // 199 号：原子替换写（截断的 book.json = 整本书不可加载）。
      await writeBookDataFile(bookId, JSON.stringify(rawBook, null, 2), "book.json");
      return c.json({ ok: true, enabled: next });
    } catch {
      return c.json({ error: `Book "${bookId}" not found` }, 404);
    }
  });

  // R20/390 号：书级系列绑定（book.json seriesId 读写；null/缺省=解绑）。
  app.get("/api/v1/books/:id/series-id", async (c) => {
    const id = c.req.param("id");
    try {
      const book = JSON.parse((await readBookDataFile(id, "book.json")) ?? "");
      return c.json({ seriesId: typeof book?.seriesId === "string" ? book.seriesId : null });
    } catch {
      return c.json({ seriesId: null });
    }
  });

  app.put("/api/v1/books/:id/series-id", async (c) => {
    const id = c.req.param("id");
    const body = await c.req.json<{ seriesId?: string | null }>();
    let book: Record<string, unknown>;
    try {
      book = JSON.parse((await readBookDataFile(id, "book.json")) ?? "") as Record<string, unknown>;
    } catch {
      return c.json({ error: "Book not found" }, 404);
    }
    const raw = body.seriesId ?? null;
    if (raw !== null) {
      if (typeof raw !== "string" || !isValidSeriesId(raw)) {
        return c.json({ error: "Invalid series id" }, 400);
      }
      book.seriesId = raw;
    } else {
      delete book.seriesId;
    }
    // 199 号：原子替换写（Rust put_series_id write_file_atomic 同构；fork 时代
    // 为普通 writeFile，契约面不可观测，向 Rust 侧收敛）。
    await writeBookDataFile(id, JSON.stringify(book, null, 2), "book.json");
    return c.json({ ok: true, seriesId: raw });
  });

  // R20/390 号：系列正典共享存储（.inkos/series/{seriesId}.json；全局级不带 bookId）。
  app.get("/api/v1/series/:seriesId/canon", async (c) => {
    const seriesId = c.req.param("seriesId");
    if (!isValidSeriesId(seriesId)) return c.json({ error: "Invalid series id" }, 400);
    const path = join(root, ".inkos", "series", `${seriesId}.json`);
    try {
      const parsed = parseSeriesCanonFile(JSON.parse(await readFile(path, "utf-8")));
      return c.json(parsed ?? { version: 1, seriesId, entries: [] });
    } catch {
      return c.json({ version: 1, seriesId, entries: [] });
    }
  });

  app.put("/api/v1/series/:seriesId/canon", async (c) => {
    const seriesId = c.req.param("seriesId");
    if (!isValidSeriesId(seriesId)) return c.json({ error: "Invalid series id" }, 400);
    const body = await c.req.json<{ entries?: unknown[] }>();
    if (!Array.isArray(body.entries)) return c.json({ error: "entries array required" }, 400);
    const parsed = parseSeriesCanonFile({ version: 1, seriesId, entries: body.entries });
    if (!parsed) return c.json({ error: "Invalid series canon payload" }, 400);
    const dir = join(root, ".inkos", "series");
    await mkdir(dir, { recursive: true });
    await writeFile(
      join(dir, `${seriesId}.json`),
      JSON.stringify(parsed, null, 2),
      "utf-8",
    );
    return c.json({ ok: true, entries: parsed.entries.length });
  });

  // ── 系列书回填（184 号 C3-b）：抽取/应用，交互「预览+逐项勾选」 ──
  const readSourceCanonFiles = async (sourceBookId: string): Promise<Array<{ name: string; content: string }>> => {
    const files: Array<{ name: string; content: string }> = [];
    const rels = ["story/story_bible.md", "story/outline/story_frame.md"];
    for (const rel of rels) {
      // 1667 号：works 优先、legacy 兜底——此前恒读 books/<sourceBookId>，2.0
      // 源书恒「无正典文件」（路由前一步却用 works 布局的 loadBookConfig 判存在）。
      const content = await readBookDataFile(sourceBookId, ...rel.split("/"));
      if (content !== null) files.push({ name: rel, content });
    }
    return files;
  };

  app.post("/api/v1/books/:id/series-backfill/extract", async (c) => {
    const id = c.req.param("id");
    const body = await c.req.json<{ sourceBookId?: string }>().catch(() => ({ sourceBookId: undefined }));
    if (!body.sourceBookId) return c.json({ error: "sourceBookId is required" }, 400);
    if (body.sourceBookId === id) return c.json({ error: "Source and target books must differ" }, 400);
    try {
      await state.loadBookConfig(body.sourceBookId);
    } catch {
      return c.json({ error: "Source book not found" }, 400);
    }
    const sourceTitle = body.sourceBookId;
    const canon = await readSourceCanonFiles(body.sourceBookId);
    if (canon.length === 0) return c.json({ error: "Source book has no canon files" }, 400);
    const pipelineConfig = await buildPipelineConfig({ bookIdForSettings: id });
    const system = "你是网文系列的设定编辑。只输出纯 JSON，不要 markdown 围栏或任何解释文字。";
    let user = `以下是一部已完结系列作品《${sourceTitle}》的设定文件。请为同系列的新书抽取可迁移的设定，输出纯 JSON：{"items":[{"id":"it-1","category":"worldview","title":"标题","content":"50-200字描述"}]}；category 只能取 worldview/character/plot/style/faction/item/location（faction=势力组织，item=关键物品法宝，location=重要地点场景）；抽取 8-14 条。\n\n源书设定文件：\n`;
    for (const file of canon) user += `\n--- ${file.name} ---\n${file.content}\n`;
    const response = await chatCompletion(
      pipelineConfig.client,
      pipelineConfig.model,
      [
        { role: "system", content: system },
        { role: "user", content: user },
      ],
      { temperature: 0.3, maxTokens: 2000, agentLabel: "series-backfill" },
    );
    const content = response.content;
    const start = content.indexOf("{");
    const end = content.lastIndexOf("}");
    if (start === -1 || end === -1) return c.json({ error: "LLM output contains no JSON object" }, 500);
    let items: Array<{ id: string; category: string; title: string; content: string }>;
    try {
      items = (JSON.parse(content.slice(start, end + 1)) as { items: typeof items }).items;
    } catch {
      return c.json({ error: "LLM items JSON unparseable" }, 500);
    }
    if (!Array.isArray(items) || items.length === 0) return c.json({ error: "LLM returned zero backfill items" }, 500);
    const draft = { version: 1, bookId: id, sourceBookId: body.sourceBookId, updatedAt: new Date().toISOString(), items };
    // 199 号：原子替换写（抽取草稿是 apply 的唯一数据源）。
    await writeBookDataFile(id, `${JSON.stringify(draft, null, 2)}\n`, "story", "series_backfill_draft.json");
    return c.json({ draft });
  });

  app.get("/api/v1/books/:id/series-backfill/existing", async (c) => {
    const id = c.req.param("id");
    try {
      // 缺文件 = content:null（Rust 同形，差分器对拍面）——不可坍缩成空串。
      return c.json({ content: await readBookDataFile(id, "story", "series_backfill.md") });
    } catch {
      return c.json({ content: null });
    }
  });

  app.post("/api/v1/books/:id/series-backfill/apply", async (c) => {
    const id = c.req.param("id");
    const body = await c.req
      .json<{ itemIds?: string[]; mode?: string }>()
      .catch(() => ({}) as { itemIds?: string[]; mode?: string });
    let draft: { sourceBookId: string; updatedAt: string; items: Array<{ id: string; category: string; title: string; content: string }> };
    try {
      draft = JSON.parse((await readBookDataFile(id, "story", "series_backfill_draft.json")) ?? "");
    } catch {
      return c.json({ error: "No backfill draft found; run extract first" }, 400);
    }
    const items = body.itemIds ? draft.items.filter((item) => body.itemIds!.includes(item.id)) : draft.items;
    if (items.length === 0) return c.json({ error: "No items selected" }, 400);
    // 190 号：写入粒度——overwrite（默认，整体覆盖）| merge（保留既有条目，
    // 勾选项按 (category, title) 去重后追加）。解析/合并/渲染与 Rust 逐字对齐。
    const mode = body.mode ?? "overwrite";
    let merged = items;
    if (mode === "merge") {
      const existingItems: Array<{ id: string; category: string; title: string; content: string }> = [];
      try {
        const content = (await readBookDataFile(id, "story", "series_backfill.md")) ?? "";
        let current: { category: string; title: string; lines: string[] } | null = null;
        for (const line of content.split("\n")) {
          const match = /^## \[([^\]]*)\] (.*)$/.exec(line);
          if (match) {
            if (current) {
              existingItems.push({
                id: `existing-${existingItems.length + 1}`,
                category: current.category,
                title: current.title,
                content: current.lines.join("\n").trim(),
              });
            }
            current = { category: match[1], title: match[2], lines: [] };
          } else if (current) {
            current.lines.push(line);
          }
        }
        if (current) {
          existingItems.push({
            id: `existing-${existingItems.length + 1}`,
            category: current.category,
            title: current.title,
            content: current.lines.join("\n").trim(),
          });
        }
      } catch { /* 无既有文件 → 空合并基线 */ }
      merged = [...existingItems];
      for (const item of items) {
        const duplicate = merged.some((e) => e.category === item.category && e.title === item.title);
        if (!duplicate) merged = [...merged, item];
      }
    }
    // 头部与 Rust render_backfill_markdown 逐字对齐（来源 id 双写）。199 号：原子替换写。
    let markdown = `# 系列设定回填\n\n来源：《${draft.sourceBookId}》（${draft.sourceBookId}） · 抽取于 ${draft.updatedAt} · 勾选 ${merged.length} 条\n\n`;
    for (const item of merged) markdown += `## [${item.category}] ${item.title}\n\n${item.content}\n\n`;
    await writeBookDataFile(id, markdown, "story", "series_backfill.md");
    return c.json({ ok: true, path: "story/series_backfill.md", applied: items.length, total: merged.length, mode });
  });

  // ── 709 号：章节审核模式四路由回收（118 号三态；fork-only 清单 27→23）──
  // 前置=schema 收敛：BookConfigSchema/ProjectConfigSchema 补 writing 族可选键
  // （写键自由）——strict 根不再拒收写面落盘键，701 best-of-n / 707 auto-beats、
  // series-id 的「写入后 loadBookConfig/loadProjectConfig ZodError」潜伏自毁键
  // 随之清偿。fork 原实现逐字（engine-rs project_config_routes.rs /
  // books_state_routes.rs review-mode 同水位对偶）。

  // fork 同名 helper：normalize 仅 manual 精确命中（Rust normalize_review_mode 镜像）。
  const normalizeChapterReviewMode = (mode: unknown): "auto" | "manual" =>
    mode === "manual" ? "manual" : "auto";

  const readProjectChapterReviewMode = (config: Record<string, unknown>): "auto" | "manual" => {
    const writing = config.writing && typeof config.writing === "object" && !Array.isArray(config.writing)
      ? config.writing as Record<string, unknown>
      : {};
    return normalizeChapterReviewMode(writing.reviewMode);
  };

  const readBookChapterReviewMode = (rawBook: Record<string, unknown>): "auto" | "manual" | undefined => {
    const writing = rawBook.writing && typeof rawBook.writing === "object" && !Array.isArray(rawBook.writing)
      ? rawBook.writing as Record<string, unknown>
      : undefined;
    if (!writing || writing.reviewMode !== "manual" && writing.reviewMode !== "auto") return undefined;
    return writing.reviewMode;
  };

  app.get("/api/v1/project/chapter-review-mode", async (c) => {
    const raw = await loadRawConfig(root);
    return c.json({ mode: readProjectChapterReviewMode(raw) });
  });

  app.put("/api/v1/project/chapter-review-mode", async (c) => {
    const { mode } = await c.req.json<{ mode?: string }>();
    const next = normalizeChapterReviewMode(mode);
    const raw = await loadRawConfigForObjectWrite(root);
    raw.writing = { ...((raw.writing as Record<string, unknown> | undefined) ?? {}), reviewMode: next };
    await saveRawConfig(root, raw);
    return c.json({ ok: true, mode: next });
  });

  // R51/1654 号：应用级日目标字数（project config writing.dailyGoalWords，
  // 正整数；缺省 500——Rust project_config_routes get/put_writing_goal 镜像）。
  app.get("/api/v1/project/writing-goal", async (c) => {
    const raw = await loadRawConfig(root);
    const writing = raw.writing as Record<string, unknown> | undefined;
    const parsed = typeof writing?.dailyGoalWords === "number" ? writing.dailyGoalWords : Number.NaN;
    const goal = Number.isInteger(parsed) && parsed > 0 ? parsed : 500;
    return c.json({ dailyGoalWords: goal });
  });

  app.put("/api/v1/project/writing-goal", async (c) => {
    const { dailyGoalWords } = await c.req.json<{ dailyGoalWords?: number }>();
    const goal = Number(dailyGoalWords);
    if (!Number.isInteger(goal) || goal <= 0) {
      return c.json({ error: "dailyGoalWords must be a positive integer" }, 500);
    }
    const raw = await loadRawConfigForObjectWrite(root);
    raw.writing = { ...((raw.writing as Record<string, unknown> | undefined) ?? {}), dailyGoalWords: goal };
    await saveRawConfig(root, raw);
    return c.json({ ok: true, dailyGoalWords: goal });
  });

  // R60 第三批/1685 号：回收站保留期（project config trash.retentionDays，正整数
  // 天 ≤36500；缺省 30——启动清扫与 TrashPanel/ChapterTrashPanel 倒计时共用这一
  // 读面，产品引擎 server/project_config_routes.rs get/put_trash_retention 镜像）。
  // GET 读面降级：缺失/损坏一律按空配置（配置文件状态契约注释同款——清扫绝不因
  // 配置缺失/损坏而拒跑）；PUT 是 /project 族写入点（错误形态与 writing-goal 同
  // 位，config-write-parity.json 登记；非法值平铺 500，两腿同文）。
  app.get("/api/v1/project/trash-retention", async (c) => {
    const raw = await loadRawConfigForRead(root);
    return c.json({ retentionDays: trashRetentionDaysFromRaw(raw) });
  });

  app.put("/api/v1/project/trash-retention", async (c) => {
    const { retentionDays } = await c.req.json<{ retentionDays?: unknown }>();
    // 只认 JSON 数字（与产品引擎 Value::as_u64 同式——不 Number() 强转，字符串拒）。
    const days = retentionDays;
    if (typeof days !== "number" || !Number.isInteger(days) || days <= 0 || days > MAX_TRASH_RETENTION_DAYS) {
      return c.json({ error: "retentionDays must be an integer between 1 and 36500" }, 500);
    }
    const raw = await loadRawConfigForObjectWrite(root);
    raw.trash = { ...((raw.trash as Record<string, unknown> | undefined) ?? {}), retentionDays: days };
    await saveRawConfig(root, raw);
    return c.json({ ok: true, retentionDays: days });
  });

  app.get("/api/v1/books/:id/chapter-review-mode", async (c) => {
    const bookId = c.req.param("id");
    if (!isSafeBookId(bookId)) return c.json({ error: "Invalid book id" }, 400);
    try {
      const [projectConfig, rawBook] = await Promise.all([
        // 这条路由报的是书：inkos.json 缺失 / 损坏按「项目未设置」降级（projectMode
        // = auto），404 只留给书本身不存在。此前配置读不出来也回 `Book not found`
        // ——118 号跨端对跑时照 TS 的怪癖镜像，误导（两腿同改）。
        loadRawConfigForRead(root),
        loadRawBookConfig(bookId),
      ]);
      const projectMode = readProjectChapterReviewMode(projectConfig);
      const bookMode = readBookChapterReviewMode(rawBook);
      return c.json({
        mode: bookMode ?? projectMode,
        bookMode: bookMode ?? null,
        projectMode,
      });
    } catch {
      return c.json({ error: `Book "${bookId}" not found` }, 404);
    }
  });

  app.put("/api/v1/books/:id/chapter-review-mode", async (c) => {
    const bookId = c.req.param("id");
    if (!isSafeBookId(bookId)) return c.json({ error: "Invalid book id" }, 400);
    const { mode } = await c.req.json<{ mode?: string }>();
    try {
      const [projectConfig, rawBook] = await Promise.all([
        // 这条路由报的是书：inkos.json 缺失 / 损坏按「项目未设置」降级（projectMode
        // = auto），404 只留给书本身不存在。此前配置读不出来也回 `Book not found`
        // ——118 号跨端对跑时照 TS 的怪癖镜像，误导（两腿同改）。
        loadRawConfigForRead(root),
        loadRawBookConfig(bookId),
      ]);
      const projectMode = readProjectChapterReviewMode(projectConfig);
      if (mode === "inherit") {
        const writing = rawBook.writing && typeof rawBook.writing === "object" && !Array.isArray(rawBook.writing)
          ? { ...(rawBook.writing as Record<string, unknown>) }
          : {};
        delete writing.reviewMode;
        rawBook.writing = Object.keys(writing).length > 0 ? writing : undefined;
      } else {
        rawBook.writing = {
          ...(rawBook.writing && typeof rawBook.writing === "object" && !Array.isArray(rawBook.writing) ? rawBook.writing as Record<string, unknown> : {}),
          reviewMode: normalizeChapterReviewMode(mode),
        };
      }
      // 199 号：book.json 损坏 = 整本书不可加载——原子替换写。
      await writeBookDataFile(bookId, JSON.stringify(rawBook, null, 2), "book.json");
      const bookMode = readBookChapterReviewMode(rawBook);
      return c.json({
        ok: true,
        mode: bookMode ?? projectMode,
        bookMode: bookMode ?? null,
        projectMode,
      });
    } catch {
      return c.json({ error: `Book "${bookId}" not found` }, 404);
    }
  });

  // ── 713 号：导演域三面回收（G6/353-354 号；DirectorPanel 活消费，fork-only 23→20）──
  // GET/PUT 与 Rust ops_routes.rs get_director/put_director 线格式对齐（patch
  // 六键白名单合并；updatedAt 对齐 Rust utc_now_ms 数字毫秒）；directions 为
  // LLM 面（DirectorAgent chat 编排，Runner.generateDirections）。

  app.post("/api/v1/director/directions", async (c) => {
    const body = await c.req.json<{
      inspiration?: unknown;
      count?: number;
      excludeTitles?: string[];
      language?: "zh" | "en";
      assetRefs?: Array<{ kind: string; id: string }>;
    }>().catch(() => ({}) as { inspiration?: unknown; count?: number; excludeTitles?: string[]; language?: "zh" | "en"; assetRefs?: Array<{ kind: string; id: string }> });
    const inspiration = body.inspiration as { premise?: unknown } | undefined;
    if (!inspiration || typeof inspiration.premise !== "string" || !inspiration.premise.trim()) {
      return c.json({ error: "inspiration.premise is required" }, 400);
    }
    // 713 号（709 写键教训同型）：prompt 构建消费 schema 态 InspirationCard
    // （keywords 缺省 []）——fork 旧版 `as never` 裸传跳过归一，keywords 缺席
    // 的载荷在 buildDirectionCandidatesPrompt 读 .length 即炸（UI 恒带 keywords
    // 掩盖；Rust serde default 同键容忍=双腿状态不对称的根因）。
    const core = await import("@actalk/inkos-core");
    const card = core.InspirationCardSchema.parse(inspiration);
    // R4/364 号：可选挂载三库资产 guidance（refs 命中库资产 → 渲染参考块）。
    let assetGuidance: string | undefined;
    if (Array.isArray(body.assetRefs) && body.assetRefs.length > 0) {
      const matched: import("@actalk/inkos-core").LibraryAsset[] = [];
      for (const ref of body.assetRefs.slice(0, 6)) {
        if (!isLibraryKind(ref.kind)) continue;
        const snapshot = await listAssets(root, ref.kind);
        const hit = snapshot.assets.find((asset) => asset.id === ref.id);
        if (hit) matched.push(hit);
      }
      assetGuidance = core.renderAssetGuidanceBlock(matched, body.language ?? "zh");
    }
    broadcast("director:start", {});
    try {
      const pipeline = new PipelineRunner(await buildPipelineConfig());
      const directions = await pipeline.generateDirections({
        inspiration: card,
        count: body.count,
        excludeTitles: body.excludeTitles,
        language: body.language,
        assetGuidance,
      });
      broadcast("director:complete", { count: directions.length });
      return c.json({ directions });
    } catch (e) {
      broadcast("director:error", { error: String(e) });
      return llmConfigResponse(c, e) ?? c.json({ error: String(e) }, 500);
    }
  });

  // G6/353 号：导演会话持久化 + G9 续跑建议注入（拉模式闭环）。
  app.get("/api/v1/books/:id/director", async (c) => {
    const id = c.req.param("id");
    if (!isSafeBookId(id)) return c.json({ error: "Invalid book id" }, 400);
    const dir = join(root, ".inkos", "director");
    const path = join(dir, `${id}.json`);
    let session: Record<string, unknown> | null = null;
    try {
      session = JSON.parse(await readFile(path, "utf-8")) as Record<string, unknown>;
    } catch {
      session = null;
    }
    let savedChapters = 0;
    try {
      savedChapters = (await state.loadChapterIndex(id)).length;
    } catch {
      savedChapters = 0;
    }
    const core = await import("@actalk/inkos-core");
    const resumeAdvice = core.formatResumeHint(savedChapters, "en");
    return c.json({ session, savedChapters, resumeAdvice });
  });

  app.put("/api/v1/books/:id/director", async (c) => {
    const id = c.req.param("id");
    if (!isSafeBookId(id)) return c.json({ error: "Invalid book id" }, 400);
    const body = await c.req.json<{ patch?: Record<string, unknown> }>();
    // 478 号：客户端与 Rust 端均以 { patch } 包裹合并键——此前读顶层导致本回退端
    // 保存静默 no-op（返回 ok 但什么都不合并）。对齐 patch 契约。
    // 713 号对齐 Rust put_director：patch 非对象跳过合并与 updatedAt（仍落盘
    // 现值）；updatedAt 对齐 utc_now_ms 数字毫秒（fork 旧版 ISO 串，线格式以
    // Rust 产品引擎为真源）。
    const patch = body.patch && typeof body.patch === "object" && !Array.isArray(body.patch)
      ? body.patch
      : null;
    const runMode = patch?.runMode;
    if (runMode !== undefined && !["ready-stop", "range", "full-book"].includes(String(runMode))) {
      return c.json({ error: "invalid runMode" }, 400);
    }
    const dir = join(root, ".inkos", "director");
    await mkdir(dir, { recursive: true });
    const path = join(dir, `${id}.json`);
    let session: Record<string, unknown> = {};
    try {
      session = JSON.parse(await readFile(path, "utf-8")) as Record<string, unknown>;
    } catch {
      session = { bookId: id };
    }
    if (patch) {
      for (const key of ["inspiration", "directions", "selectedDirection", "runMode", "stage", "plan"] as const) {
        if (patch[key] !== undefined) session[key] = patch[key];
      }
      session.updatedAt = Date.now();
      if (!session.bookId) session.bookId = id;
    }
    await writeFile(path, JSON.stringify(session, null, 2), "utf-8");
    return c.json({ ok: true, session });
  });

  // R41/564 号（713 号回收）：会话末轮 token 计量快照（与 Rust GET
  // /api/v1/context-meter 同构：无记录 404 / 缺参 400；内存观测面，重启即清）。
  app.get("/api/v1/context-meter", (c) => {
    const sessionId = c.req.query("sessionId")?.trim();
    if (!sessionId) {
      return c.json(
        { error: { code: "INVALID_SESSION_ID", message: "sessionId is required" } },
        400,
      );
    }
    const snapshot = contextMeterRegistry.get(sessionId);
    if (!snapshot) {
      return c.json(
        { error: { code: "SESSION_NOT_FOUND", message: "no context meter snapshot for this session" } },
        404,
      );
    }
    return c.json(snapshot);
  });

  // ── 714 号：章节管线五面回收（BookDetail 活消费；fork-only 20→16）──────
  // plan/compose/repair-state=LLM 管线面（Runner 三方法），approve/reject=
  // 审改流域（纯状态流转）。Rust 对偶 books_routes.rs（run_plan/run_compose/
  // run_repair_state）与 books_state_routes.rs（approve/reject_chapter）。
  // 715 号：consolidate 面接通（ConsolidatorAgent + story-markdown 族连片
  // 移植后嫁接；fork-only 清单 15→14）。

  app.post("/api/v1/books/:id/consolidate", async (c) => {
    const id = c.req.param("id");
    if (!isSafeBookId(id)) return c.json({ error: "Invalid book id" }, 400);
    try {
      const pipelineConfig = await buildPipelineConfig();
      const core = await import("@actalk/inkos-core");
      const consolidator = new core.ConsolidatorAgent({
        client: pipelineConfig.client,
        model: pipelineConfig.model,
        projectRoot: root,
      });
      const result = await consolidator.consolidate(state.bookDir(id));
      broadcast("consolidate:complete", { bookId: id, ...result });
      return c.json(result);
    } catch (e) {
      broadcast("consolidate:error", { bookId: id, error: String(e) });
      return llmConfigResponse(c, e) ?? c.json({ error: String(e) }, 500);
    }
  });

  app.post("/api/v1/books/:id/plan", async (c) => {
    const id = c.req.param("id");
    if (!isSafeBookId(id)) return c.json({ error: "Invalid book id" }, 400);
    const body = await c.req.json<{ context?: string }>().catch(() => ({ context: undefined }));
    try {
      const pipeline = new PipelineRunner(await buildPipelineConfig());
      return c.json(await pipeline.planChapter(id, body.context));
    } catch (e) {
      return llmConfigResponse(c, e) ?? c.json({ error: String(e) }, 500);
    }
  });

  app.post("/api/v1/books/:id/compose", async (c) => {
    const id = c.req.param("id");
    if (!isSafeBookId(id)) return c.json({ error: "Invalid book id" }, 400);
    const body = await c.req.json<{ context?: string }>().catch(() => ({ context: undefined }));
    try {
      const pipeline = new PipelineRunner(await buildPipelineConfig());
      return c.json(await pipeline.composeChapter(id, body.context));
    } catch (e) {
      return llmConfigResponse(c, e) ?? c.json({ error: String(e) }, 500);
    }
  });

  app.post("/api/v1/books/:id/repair-state/:chapter", async (c) => {
    const id = c.req.param("id");
    if (!isSafeBookId(id)) return c.json({ error: "Invalid book id" }, 400);
    const chapterNum = parseInt(c.req.param("chapter"), 10);
    try {
      const pipeline = new PipelineRunner(await buildPipelineConfig());
      const result = await pipeline.repairChapterState(id, chapterNum);
      broadcast("repair-state:complete", { bookId: id, chapter: chapterNum });
      return c.json(result);
    } catch (e) {
      broadcast("repair-state:error", { bookId: id, chapter: chapterNum, error: String(e) });
      return llmConfigResponse(c, e) ?? c.json({ error: String(e) }, 500);
    }
  });

  app.post("/api/v1/books/:id/chapters/:num/approve", async (c) => {
    const id = c.req.param("id");
    if (!isSafeBookId(id)) return c.json({ error: "Invalid book id" }, 400);
    const num = parseInt(c.req.param("num"), 10);
    try {
      const index = await state.loadChapterIndex(id);
      const updated = index.map((ch) =>
        ch.number === num ? { ...ch, status: "approved" as const } : ch,
      );
      await state.saveChapterIndex(id, updated);
      // R104 批二/1807 号：重审通过=作者确认该章改动波及已复核——未处理清单
      // 对应条目自动消项（持久化；best-effort 不 fail 审批）。
      let acknowledged = 0;
      try {
        const noticePath = join(state.bookDir(id), impactNoticesRelativePath());
        const raw = await readFile(noticePath, "utf-8").catch(() => "");
        const pruned = acknowledgeImpactNotices(parseImpactNoticesFile(raw), num);
        acknowledged = pruned.acknowledged;
        if (acknowledged > 0) {
          await writeTextAtomic(noticePath, `${JSON.stringify(pruned.file, null, 2)}\n`);
        }
      } catch {
        // best-effort。
      }
      return c.json({ ok: true, chapterNumber: num, status: "approved", acknowledgedImpactNotices: acknowledged });
    } catch (e) {
      return llmConfigResponse(c, e) ?? c.json({ error: String(e) }, 500);
    }
  });

  app.post("/api/v1/books/:id/chapters/:num/reject", async (c) => {
    const id = c.req.param("id");
    if (!isSafeBookId(id)) return c.json({ error: "Invalid book id" }, 400);
    const num = parseInt(c.req.param("num"), 10);
    try {
      const index = await state.loadChapterIndex(id);
      const target = index.find((ch) => ch.number === num);
      if (!target) {
        return c.json({ error: `Chapter ${num} not found` }, 404);
      }
      const rollbackTarget = num - 1;
      const discarded = await state.rollbackToChapter(id, rollbackTarget);
      return c.json({
        ok: true,
        chapterNumber: num,
        status: "rejected",
        rolledBackTo: rollbackTarget,
        discarded,
      });
    } catch (e) {
      return llmConfigResponse(c, e) ?? c.json({ error: String(e) }, 500);
    }
  });

  // ── 716 号：实体卡 + 上下文透视四路由回收（CodexPanel/ContextLensPanel
  // 活消费；fork-only 14→10）。fork 逐字 + 路径正典化：story 文件走
  // state.bookDir（works/{id}/source 正典树）而非 fork 硬编码 books/ legacy
  // （697 号迁移边界——books/ 是 legacy 副本，正典读面必须走 works 树）。

  app.get("/api/v1/books/:id/codex", async (c) => {
    const id = c.req.param("id");
    if (!isSafeBookId(id)) return c.json({ error: "Invalid book id" }, 400);
    // R10/377 号：名册确认自动派生——文件缺失的实体从名册同源派生合并
    // （文件卡优先）。R107/1826 号：合并规则收进 core.mergeCodexView 单源
    // （Rust get_codex 走同一规则的镜像——此前 Rust 腿只回文件卡，默认引擎上
    // 名册确认后面板恒空），并自名册 registeredAt 补 firstChapter（图谱按
    // 登记章过滤的数据源；只补缺、不落盘）。
    const core = await import("@actalk/inkos-core");
    const storyDir = join(state.bookDir(id), "story");
    let fileCards: unknown[] = [];
    try {
      const parsed = JSON.parse(await readFile(join(storyDir, "entity_codex.json"), "utf-8")) as { cards?: unknown };
      if (Array.isArray(parsed.cards)) fileCards = parsed.cards;
    } catch {
      fileCards = [];
    }
    const rosterMarkdown = await readFile(join(storyDir, "entity_roster.md"), "utf-8").catch(() => "");
    // 487 号：seeded 不入契约（对齐 Rust 形状——前端只读 cards，零消费）。
    return c.json({ cards: core.mergeCodexView(fileCards, rosterMarkdown) });
  });

  app.put("/api/v1/books/:id/codex", async (c) => {
    const id = c.req.param("id");
    if (!isSafeBookId(id)) return c.json({ error: "Invalid book id" }, 400);
    const body = await c.req.json<{ cards?: unknown[] }>();
    if (!Array.isArray(body.cards)) return c.json({ error: "cards array required" }, 400);
    const storyDir = join(state.bookDir(id), "story");
    await mkdir(storyDir, { recursive: true });
    await writeFile(
      join(storyDir, "entity_codex.json"),
      JSON.stringify({ version: 1, cards: body.cards }, null, 2),
      "utf-8",
    );
    return c.json({ ok: true, cards: body.cards });
  });

  app.get("/api/v1/books/:id/context-lens", async (c) => {
    const id = c.req.param("id");
    if (!isSafeBookId(id)) return c.json({ error: "Invalid book id" }, 400);
    let names: string[] = [];
    try {
      names = await readdir(join(state.bookDir(id), "story", "runtime"));
    } catch {
      return c.json({ chapters: [] });
    }
    const chapters = names
      .map((name) => /^chapter-(\d{4})\.trace\.json$/.exec(name)?.[1])
      .filter((value): value is string => Boolean(value))
      .map((value) => Number.parseInt(value, 10))
      .sort((left, right) => left - right);
    return c.json({ chapters });
  });

  app.get("/api/v1/books/:id/context-lens/:chapter", async (c) => {
    const id = c.req.param("id");
    if (!isSafeBookId(id)) return c.json({ error: "Invalid book id" }, 400);
    const chapter = Number.parseInt(c.req.param("chapter"), 10);
    if (!Number.isInteger(chapter) || chapter < 1) {
      return c.json({ error: "Invalid chapter" }, 400);
    }
    const runtimeDir = join(state.bookDir(id), "story", "runtime");
    const slug = `chapter-${String(chapter).padStart(4, "0")}`;
    let contextPackage: unknown;
    let trace: unknown;
    try {
      contextPackage = JSON.parse(await readFile(join(runtimeDir, `${slug}.context.json`), "utf-8"));
      trace = JSON.parse(await readFile(join(runtimeDir, `${slug}.trace.json`), "utf-8"));
    } catch {
      return c.json({ error: "Chapter runtime artifacts not found" }, 404);
    }
    const core = await import("@actalk/inkos-core");
    const lens = core.buildContextLens({
      contextPackage: core.ContextPackageSchema.parse(contextPackage),
      trace: core.ChapterTraceSchema.parse(trace),
    });
    return c.json(lens);
  });

  // ── 717 号：写作质量面四路由回收（BookDetail 重修设定/质量评估/反检测；
  // fork-only 11→7）。detect 双路由零 LLM（ai-tells 结构规则）；eval 零 LLM
  // （book-eval 启发式）；draft 为 LLM 管线（fire-and-forget + SSE 广播，
  // 激活经 runWithAgentContext 注入 production 绑定）。

  app.post("/api/v1/books/:id/draft", async (c) => {
    const id = c.req.param("id");
    if (!isSafeBookId(id)) return c.json({ error: "Invalid book id" }, 400);
    const body = await c.req.json<{ wordCount?: number; context?: string }>().catch(() => ({ wordCount: undefined, context: undefined }));

    broadcast("draft:start", { bookId: id });

    const pipeline = new PipelineRunner(await buildPipelineConfig({ bookIdForSettings: id }));
    const core = await import("@actalk/inkos-core");
    // R44/566 号：生产能力绑定激活（longWriting）经 operationContext 注入
    // draft 链（2.0 激活语义；fork 走 config 字段承载为旧形态）。
    const activatedSkills = core.resolveProductionSkillActivations(
      (await loadAvailableAgentSkills({ projectRoot: root })).skills,
      "longWriting",
    );
    pipeline.runWithAgentContext({ activatedSkills }, () => pipeline.writeDraft(id, body.context, body.wordCount)).then(
      (result) => {
        broadcast("draft:complete", { bookId: id, chapterNumber: result.chapterNumber, title: result.title, wordCount: result.wordCount });
      },
      (e) => {
        broadcast("draft:error", { bookId: id, error: e instanceof Error ? e.message : String(e) });
      },
    );

    return c.json({ status: "drafting", bookId: id });
  });

  app.get("/api/v1/books/:id/eval", async (c) => {
    const id = c.req.param("id");
    if (!isSafeBookId(id)) return c.json({ error: "Invalid book id" }, 400);
    const chapters = c.req.query("chapters");
    try {
      const core = await import("@actalk/inkos-core");
      return c.json(await core.evaluateBookQuality({ state, bookId: id, chapters }));
    } catch (e) {
      return llmConfigResponse(c, e) ?? c.json({ error: String(e) }, 500);
    }
  });

  app.post("/api/v1/books/:id/detect/:chapter", async (c) => {
    const id = c.req.param("id");
    if (!isSafeBookId(id)) return c.json({ error: "Invalid book id" }, 400);
    const chapterNum = parseInt(c.req.param("chapter"), 10);
    const bookDir = state.bookDir(id);

    try {
      const chaptersDir = join(bookDir, "chapters");
      const files = await readdir(chaptersDir);
      const match = findChapterFileByNumber(files, chapterNum);
      if (!match) return c.json({ error: "Chapter not found" }, 404);

      const content = await readFile(join(chaptersDir, match), "utf-8");
      const { analyzeAITells } = await import("@actalk/inkos-core");
      const result = analyzeAITells(content);
      return c.json({ chapterNumber: chapterNum, ...result });
    } catch (e) {
      return llmConfigResponse(c, e) ?? c.json({ error: String(e) }, 500);
    }
  });

  app.post("/api/v1/books/:id/detect-all", async (c) => {
    const id = c.req.param("id");
    if (!isSafeBookId(id)) return c.json({ error: "Invalid book id" }, 400);
    const bookDir = state.bookDir(id);

    try {
      const chaptersDir = join(bookDir, "chapters");
      const files = await readdir(chaptersDir);
      const mdFiles = files.filter((f) => f.endsWith(".md") && /^\d{4}/.test(f)).sort();
      const { analyzeAITells } = await import("@actalk/inkos-core");

      const results = await Promise.all(
        mdFiles.map(async (f) => {
          const num = parseInt(f.slice(0, 4), 10);
          const content = await readFile(join(chaptersDir, f), "utf-8");
          const result = analyzeAITells(content);
          return { chapterNumber: num, filename: f, ...result };
        }),
      );
      return c.json({ bookId: id, results });
    } catch (e) {
      return llmConfigResponse(c, e) ?? c.json({ error: String(e) }, 500);
    }
  });

  // ── 718 号：面板族尾批三路由回收（RecallTestCard/写法绑定面板/同人面板
  // 活消费；fork-only 7→4）。fork 逐字 + 路径正典化（state.bookDir）+
  // hybrid-search 语义面降级适配（2.0 无 MemoryDB 写链 → chunk 向量恒空，
  // mode 恒 fts5-fallback；FTS 面走当前演进版 LocalSearchIndex）。

  app.post("/api/v1/books/:id/hybrid-search", async (c) => {
    const id = c.req.param("id");
    if (!isSafeBookId(id)) return c.json({ error: "Invalid book id" }, 400);
    const body = await c.req.json<{
      query?: string;
      k?: number;
      embedding?: unknown;
    }>().catch(() => ({}) as { query?: string; k?: number; embedding?: unknown });
    const query = typeof body.query === "string" ? body.query : "";
    if (!query.trim()) return c.json({ error: "query is required" }, 400);
    const k = Math.max(1, Math.min(50, Math.floor(Number(body.k ?? 10) || 10)));
    const dbPath = join(state.bookDir(id), "story", "memory.db");
    if (!(await stat(dbPath).then(() => true).catch(() => false))) {
      return c.json({ fts: [], semantic: [], fused: [], mode: "fts5-fallback" });
    }
    const core = await import("@actalk/inkos-core");
    const { LocalSearchIndex, createEmbeddingClient, topKBySimilarity, reciprocalRankFusion, isSqliteCorruptionMessage, DB_INTEGRITY_GUIDE_MESSAGE } = core;
    // R95/1733 号：memory.db 是用户库——打开损坏不自动修，包装引导文案
    // （双腿同文）指向备份恢复；其他错误原样冒泡（500 形态不变）。
    let searchIndex: InstanceType<typeof LocalSearchIndex>;
    try {
      searchIndex = new LocalSearchIndex(dbPath);
    } catch (error) {
      if (isSqliteCorruptionMessage(String(error))) {
        throw new Error(
          DB_INTEGRITY_GUIDE_MESSAGE + " (database: " + dbPath + ")",
          { cause: error },
        );
      }
      throw error;
    }
    try {
      const fts = searchIndex.search(query, { scope: "story-memory", limit: k * 2 });
      const ftsRanked = fts.map((hit, index) => ({ id: hit.id, rank: index + 1 }));
      let semanticRanked: Array<{ id: string; rank: number }> = [];
      let mode: "semantic" | "fts5-fallback" = "fts5-fallback";
      const client = createEmbeddingClient(body.embedding ?? null);
      if (client) {
        try {
          // 718 号：语义面降级适配——2.0 无 MemoryDB 写链（chunk 向量写入随
          // fork 链退役），listChunkVectors 无数据源 → 语义恒空。FTS 面完整
          // 可用；语义缓存接线后本分支自动升级（fork 路由逐字形状保持）。
          const chunks: ReadonlyArray<{ chunkId: string; vector: ReadonlyArray<number> }> = [];
          const queryVector = (await client.embed([query]))[0] ?? [];
          const scored = topKBySimilarity(
            queryVector,
            chunks.map((chunk) => ({ id: chunk.chunkId, vector: chunk.vector })),
            k * 2,
          );
          semanticRanked = scored.map((hit, index) => ({ id: hit.id, rank: index + 1 }));
          mode = "semantic";
        } catch {
          mode = "fts5-fallback";
        }
      }
      // 959 号：①RRF 签名 (semanticRanking, ftsRanking, k=RRF_K)——349 号起实参倒置
      // （Rust 同患），纯词法命中被标 semantic；且 718 号回收时把请求 top-k 误作
      // RRF 常数（UI 发 k=10 → 1/(10+rank)，Rust 恒 60）。②响应形态回到 349 号
      // RecallTestCard 契约 {fts,semantic,fused,mode}（与无库分支、Rust 同形）——
      // 718 号改出的 {results,mode} 无 fused，2.0 写作链 memory-retrieval 建出
      // memory.db 后面板 result.fused.length 即 TypeError 崩溃。
      const fused = reciprocalRankFusion(semanticRanked, ftsRanked);
      return c.json({
        fts: fts.map((hit) => ({ id: hit.id, score: hit.score, source: hit.source, title: hit.title })),
        semantic: semanticRanked,
        fused,
        mode,
      });
    } finally {
      searchIndex.close();
    }
  });

  app.get("/api/v1/books/:id/style-binding", async (c) => {
    const id = c.req.param("id");
    if (!isSafeBookId(id)) return c.json({ error: "Invalid book id" }, 400);
    const path = join(state.bookDir(id), "story", "style_binding.json");
    try {
      const binding = JSON.parse(await readFile(path, "utf-8"));
      return c.json({ binding });
    } catch {
      return c.json({ binding: null });
    }
  });

  app.put("/api/v1/books/:id/style-binding", async (c) => {
    const id = c.req.param("id");
    if (!isSafeBookId(id)) return c.json({ error: "Invalid book id" }, 400);
    const body = await c.req.json<{
      profileName?: string;
      enabledIds?: string[];
      disabledIds?: string[];
      maxGuidanceChars?: number;
    }>();
    const profileName = typeof body.profileName === "string" ? body.profileName.trim() : "";
    if (!profileName) return c.json({ error: "profileName is required" }, 400);
    // 957 号：档案名直拼存在性探针路径——穿越名=盘外文件存在性预言机（200/404 区分），
    // 且名字落盘进 style_binding.json 由 composer 读面二次拼路径（存储型穿越）。与保存
    // 端点同判据同消息（合法档案名必然可绑定）。
    if (!isSafeBookId(profileName)) return c.json({ error: "invalid profile name" }, 400);
    const profilePath = join(root, ".inkos", "style-profiles", `${profileName}.json`);
    const profileExists = await stat(profilePath).then(() => true).catch(() => false);
    if (!profileExists) return c.json({ error: "profile not found" }, 404);
    const binding: Record<string, unknown> = { profileName };
    if (Array.isArray(body.enabledIds) && body.enabledIds.length > 0) binding.enabledIds = body.enabledIds;
    if (Array.isArray(body.disabledIds) && body.disabledIds.length > 0) binding.disabledIds = body.disabledIds;
    if (typeof body.maxGuidanceChars === "number" && body.maxGuidanceChars > 0) binding.maxGuidanceChars = body.maxGuidanceChars;
    const storyDir = join(state.bookDir(id), "story");
    await mkdir(storyDir, { recursive: true });
    await writeFile(join(storyDir, "style_binding.json"), JSON.stringify(binding, null, 2), "utf-8");
    return c.json({ ok: true, binding });
  });

  app.post("/api/v1/books/:id/fanfic/refresh", async (c) => {
    const id = c.req.param("id");
    if (!isSafeBookId(id)) return c.json({ error: "Invalid book id" }, 400);
    const { sourceText, sourceName } = await c.req.json<{ sourceText: string; sourceName?: string }>();
    if (!sourceText?.trim()) return c.json({ error: "sourceText is required" }, 400);

    broadcast("fanfic:refresh:start", { bookId: id });
    try {
      const book = await state.loadBookConfig(id);
      const pipeline = new PipelineRunner(await buildPipelineConfig());
      await pipeline.importFanficCanon(id, sourceText, sourceName ?? "source", (book.fanficMode ?? "canon") as "canon");
      broadcast("fanfic:refresh:complete", { bookId: id });
      return c.json({ ok: true });
    } catch (e) {
      broadcast("fanfic:refresh:error", { bookId: id, error: String(e) });
      return llmConfigResponse(c, e) ?? c.json({ error: String(e) }, 500);
    }
  });

  // ── 710 号：备份双端点回收（R18/386 → 443/444 号契约；fork-only 清单 25→23）──
  // BackupPanel 活消费（export=浏览器下载，import=两段式 preview→confirm）。
  // Rust backup_routes.rs 为 443 号逐字移植——本嫁接后双端线格式对齐。
  // staging 聚合 books/ + inkos.json + .inkos/（secrets 默认排除）+ prompt/ +
  // manifest → inkos-backup/ 前缀 tar.gz；sessions/ 默认排除（scope 仅记录）。

  // ── R123 批一/1833 号：每书备份到用户目录（手动备份+轮换+恢复；批二=定时与启动补做）──
  // POST /api/v1/books/:id/backup         {directory, keepPerBook} → 归档+轮换
  // GET  /api/v1/books/:id/backups?directory= → 归档清单与占用
  // POST /api/v1/books/:id/backup-restore {directory, name} → 校验后恢复（书位须空，409）
  app.post("/api/v1/books/:id/backup", async (c) => {
    const id = c.req.param("id");
    const body = await c.req
      .json<{ directory?: unknown; keepPerBook?: unknown }>()
      .catch(() => ({}) as { directory?: unknown; keepPerBook?: unknown });
    const outcome = await createBookBackup(
      root,
      id,
      typeof body.directory === "string" ? body.directory : "",
      typeof body.keepPerBook === "number" ? body.keepPerBook : Number.NaN,
    );
    if ("ok" in outcome) return c.json(outcome);
    return c.json({ error: outcome.error, code: outcome.code }, outcome.status);
  });

  app.get("/api/v1/books/:id/backups", async (c) => {
    const id = c.req.param("id");
    const outcome = await listBookBackups(root, id, c.req.query("directory") ?? "");
    if ("ok" in outcome) return c.json(outcome);
    return c.json({ error: outcome.error, code: outcome.code }, outcome.status);
  });

  app.post("/api/v1/books/:id/backup-restore", async (c) => {
    const id = c.req.param("id");
    const body = await c.req
      .json<{ directory?: unknown; name?: unknown }>()
      .catch(() => ({}) as { directory?: unknown; name?: unknown });
    const releaseLock = await state.acquireBookLock(id);
    try {
      const outcome = await restoreBookBackup(
        root,
        id,
        typeof body.directory === "string" ? body.directory : "",
        typeof body.name === "string" ? body.name : "",
      );
      if ("ok" in outcome) return c.json(outcome);
      return c.json({ error: outcome.error, code: outcome.code }, outcome.status);
    } finally {
      await releaseLock();
    }
  });

  // ── R123 批二/1840 号：定时备份设置（项目配置 backup 段的读写端点）──
  // GET 读面降级（缺失/损坏一律按「功能关」空设置——trash-retention 同款）；
  // PUT 是 project 配置族写入点（错误形态与 trash-retention 同位：非法值平铺
  // 500 两腿同文；配置文件状态契约由 config-write-parity.json 登记）。归一化
  // 口径：intervalHours 0..=8760（0/缺省=关）；keepPerBook null 或 1..=52；
  // directory 字符串（空串=清除）。
  app.get("/api/v1/project/backup-settings", async (c) => {
    const raw = await loadRawConfigForRead(root);
    const backup = (raw.backup ?? {}) as Record<string, unknown>;
    const directory = typeof backup.directory === "string" ? backup.directory : "";
    const keepRaw = backup.keepPerBook;
    const keepPerBook = typeof keepRaw === "number" && Number.isInteger(keepRaw) && keepRaw >= BOOK_BACKUP_KEEP_MIN && keepRaw <= BOOK_BACKUP_KEEP_MAX
      ? keepRaw
      : null;
    return c.json({
      directory,
      keepPerBook,
      intervalHours: normalizeBackupIntervalHours(backup.intervalHours),
    });
  });

  app.put("/api/v1/project/backup-settings", async (c) => {
    const body = await c.req
      .json<{ directory?: unknown; keepPerBook?: unknown; intervalHours?: unknown }>()
      .catch(() => ({}) as { directory?: unknown; keepPerBook?: unknown; intervalHours?: unknown });
    // 只认 JSON 原生类型（与产品引擎 as_u64/as_str 同式——不 Number()/String() 强转）。
    let directory: string | undefined;
    if (body.directory !== undefined) {
      if (typeof body.directory !== "string") {
        return c.json({ error: "directory must be a string" }, 500);
      }
      directory = body.directory;
    }
    let keepPerBook: number | null | undefined;
    if (body.keepPerBook !== undefined) {
      if (body.keepPerBook === null) {
        keepPerBook = null;
      } else if (
        typeof body.keepPerBook === "number"
        && Number.isInteger(body.keepPerBook)
        && body.keepPerBook >= BOOK_BACKUP_KEEP_MIN
        && body.keepPerBook <= BOOK_BACKUP_KEEP_MAX
      ) {
        keepPerBook = body.keepPerBook;
      } else {
        return c.json({ error: `keepPerBook must be null or an integer between ${BOOK_BACKUP_KEEP_MIN} and ${BOOK_BACKUP_KEEP_MAX}` }, 500);
      }
    }
    let intervalHours: number | undefined;
    if (body.intervalHours !== undefined) {
      if (typeof body.intervalHours !== "number" || !Number.isInteger(body.intervalHours) || body.intervalHours < 0 || body.intervalHours > BOOK_BACKUP_INTERVAL_MAX) {
        return c.json({ error: `intervalHours must be an integer between 0 and ${BOOK_BACKUP_INTERVAL_MAX}` }, 500);
      }
      intervalHours = body.intervalHours;
    }
    const raw = await loadRawConfigForObjectWrite(root);
    const backup = { ...((raw.backup as Record<string, unknown> | undefined) ?? {}) };
    if (directory !== undefined) {
      if (directory.trim().length === 0) delete backup.directory;
      else backup.directory = directory;
    }
    if (keepPerBook !== undefined) {
      if (keepPerBook === null) delete backup.keepPerBook;
      else backup.keepPerBook = keepPerBook;
    }
    if (intervalHours !== undefined) {
      if (intervalHours === 0) delete backup.intervalHours;
      else backup.intervalHours = intervalHours;
    }
    if (Object.keys(backup).length === 0) delete raw.backup;
    else raw.backup = backup;
    await saveRawConfig(root, raw);
    return c.json({
      ok: true,
      directory: typeof backup.directory === "string" ? backup.directory : "",
      keepPerBook: typeof backup.keepPerBook === "number" ? backup.keepPerBook : null,
      intervalHours: normalizeBackupIntervalHours(backup.intervalHours),
    });
  });


  // 938/939 号：备份域对照引擎数据目录全集补缺（works/translations/
  // genres/skills/radar/worlds——缺失即对应用户数据不进备份；import 为
  // 通用 staging 复制天然支持全部条目；assets 在 .inkos 内已覆盖）。
  const BACKUP_ROOT_ENTRIES = [
    "books",
    "inkos.json",
    ".inkos",
    "prompt",
    "works",
    "translations",
    "genres",
    "skills",
    "radar",
    "worlds",
  ] as const;
  // R58/1676 号：回收站（`.trash`）不进备份——章级 `chapters/.trash/`（删最新章、结构合并、
  // 回滚批次都在这里）留在盘上、不拷进 staging。备份保的是在用的数据；回收站带进包里只会
  // 让包变大、还原时把已废内容一并带回来。项目根顶层的书级回收站 .trash/ 不在白名单里，
  // 本就不进包。Rust `copy_recursive` 同一条规则。
  const withoutTrash = (source: string) => !source.split(/[\\/]/u).includes(".trash");

  app.get("/api/v1/backup/export", async (c) => {
    const includeSecrets = c.req.query("includeSecrets") === "1";
    const includeSessions = c.req.query("includeSessions") === "1";
    // 948/949 号：打包前 per-work source_sync 快照补齐（幂等，accept=false
    // 只快照不 accept）——防「手工放置/启动竞态」下 works 数据未同步即打包
    // 的完整性窗口（947 端到端验证发现备案）。949 号两点：①必须先于 staging
    // 复制执行——补齐产物（revisions 快照/重写的 work.json）才能进包；②逐
    // work 隔离（单 work 失败 warn 不中止循环）+ 只遍历目录条目（.DS_Store
    // 等杂散文件不是 work）——与 Rust sync_works_for_backup 对齐。
    const worksRoot = join(root, "works");
    const workEntries = await readdir(worksRoot, { withFileTypes: true }).catch(() => []);
    for (const entry of workEntries) {
      if (!entry.isDirectory()) continue;
      try {
        await syncWorkSourceArtifacts({ projectRoot: root, workId: entry.name, accept: false });
      } catch (error) {
        console.warn(`[studio] backup: works/${entry.name} source sync 失败（不阻断备份）:`, error instanceof Error ? error.message : error);
      }
    }
    const staging = join(root, ".inkos-backup-staging");
    await rm(staging, { recursive: true, force: true });
    await mkdir(staging, { recursive: true });
    // 复制范围内条目（.inkos 排除 secrets.json 除非显式含）。
    for (const entry of BACKUP_ROOT_ENTRIES) {
      const source = join(root, entry);
      if (!(await stat(source).then(() => true).catch(() => false))) continue;
      if (entry !== ".inkos") {
        await cp(source, join(staging, entry), { recursive: true, filter: withoutTrash });
        continue;
      }
      const inkosDir = join(staging, ".inkos");
      await mkdir(inkosDir, { recursive: true });
      for (const child of await readdir(source)) {
        // 1745 号：`.inkos/backups/`（R95 滚动库快照）不进包——备份不套备份
        //（第二次导出起每包多带最近两日全部用户库），还原还会用包内旧快照
        // 覆盖目标位新快照。secrets/logs 规则不变；与 Rust is_excluded_inkos_child 同集。
        if (isExcludedInkosChild(child, includeSecrets)) continue;
        await cp(join(source, child), join(inkosDir, child), { recursive: true, filter: withoutTrash });
      }
    }
    // 940 号：includeSessions=1 真正打包 sessions/（原形态参数仅进
    // manifest scope、打包范围静默忽略=参数骗人；sessions/ 为会话 JSONL
    // 用户创作上下文）。默认仍排除。
    if (includeSessions && (await access(join(root, "sessions")).then(() => true).catch(() => false))) {
      await cp(join(root, "sessions"), join(staging, "sessions"), { recursive: true, filter: withoutTrash });
    }
    // R95/1733 号：备份走快照——staging 内 `.db` 用 node:sqlite backup()
    // 从源库重新快照（WAL 活跃下字节拷贝是撕裂拷贝，包内库丢最近事务；
    // Node <22.16 无 backup() → 运行时探测后保留字节拷贝并计数），同时剔
    // 除 `*.db-wal`/`*.db-shm`。单库失败保留字节拷贝，不阻断导出（Rust 腿
    // backup_routes run_export 同位同语义）。
    try {
      const { snapshotted, dropped, fallbackCopied } = await snapshotStagingDatabases(root, staging);
      if (snapshotted > 0 || dropped > 0 || fallbackCopied > 0) {
        console.log(`[studio] backup: ${snapshotted} sqlite db(s) snapshotted, ${dropped} sidecar file(s) dropped${fallbackCopied > 0 ? `, ${fallbackCopied} via paused-write fallback` : ""}`);
      }
    } catch (error) {
      console.warn(`[studio] backup: staging db snapshot pass failed:`, error instanceof Error ? error.message : error);
    }
    let fileCount = 0;
    let totalBytes = 0;
    for (const file of await listArchiveFiles(staging)) {
      fileCount += 1;
      totalBytes += (await stat(join(staging, file))).size;
    }
    // R95 批二/1735 号：备份包体积守卫——超引导值告警不阻断（用户数据无价）。
    const sizeWarning = sizeWarnLine(totalBytes, BACKUP_EXPORT_WARN_BYTES, "backup archive staging");
    if (sizeWarning) console.warn("[studio] " + sizeWarning);
    await writeFile(
      join(staging, "backup-manifest.json"),
      JSON.stringify({
        version: 1,
        createdAt: new Date().toISOString(),
        generator: "inkos-desktop",
        scope: { includeSecrets, includeSessions },
        fileCount,
        totalBytes,
      }, null, 2),
      "utf-8",
    );
    const archive = gzipSync(await buildTarArchive(staging, "inkos-backup"));
    await rm(staging, { recursive: true, force: true });
    // R95/1733 号：滚动库快照——导出成功即对用户数据库另留最近两份独立
    // 快照（每日至多一次）。失败不阻断导出（warn 一条；Rust 同位）。
    try {
      const message = await writeDailyDbSnapshots(root, Date.now());
      if (!message.includes("skipped")) console.log(`[studio] backup: ${message}`);
    } catch (error) {
      console.warn(`[studio] backup: rolling db snapshots failed:`, error instanceof Error ? error.message : error);
    }
    return new Response(new Uint8Array(archive), {
      headers: {
        "Content-Type": "application/gzip",
        "Content-Disposition": 'attachment; filename="inkos-backup.tar.gz"',
      },
    });
  });

  app.post("/api/v1/backup/import", async (c) => {
    // 954 号：两段式执行体迁至 api/backup-snapshot.ts 的 runBackupImport——
    // 与 rollback（快照回滚）共用同一核心（安全三则+manifest 先验+快照构造）。
    const confirm = c.req.query("confirm") === "1";
    const bytes = new Uint8Array(await c.req.arrayBuffer());
    const outcome = await runBackupImport(root, bytes, confirm);
    if (outcome.status === 400) return c.json({ error: outcome.error }, 400);
    return c.json(outcome.body);
  });

  // 954 号：快照回滚用户可执行闭环——列举 backups/pre-restore-*.tar（951 的
  // 回滚保险此前只留档不可从 UI 执行）；回滚=服务端读快照字节走 import 同一
  // 执行体（两段式 preview/confirm 同构，回滚执行时对被覆盖文件再留快照）。
  // 956 号：deleteIntroduced=1=完全回滚（写回后一并删除快照记录的恢复期间
  // 新增文件——每份待删文件删除前留档；Rust backup_routes.rs 同参同语义）。
  app.get("/api/v1/backup/snapshots", async (c) => {
    return c.json({ snapshots: await listBackupSnapshots(root) });
  });
  app.post("/api/v1/backup/rollback", async (c) => {
    const confirm = c.req.query("confirm") === "1";
    const deleteIntroduced = c.req.query("deleteIntroduced") === "1";
    const outcome = await runBackupRollback(root, c.req.query("name") ?? "", confirm, deleteIntroduced);
    if (outcome.status === 400) return c.json({ error: outcome.error }, 400);
    return c.json(outcome.body);
  });

  app.get("/api/v1/project/files/:file{.+}", async (c) => {
    const file = resolveProjectImageFile(root, c.req.param("file"));

    try {
      const content = await readFile(file.resolved);
      return new Response(content, {
        headers: {
          "Content-Type": file.contentType,
          "Cache-Control": "no-store",
        },
      });
    } catch {
      return c.notFound();
    }
  });

  app.get("/api/v1/project/artifacts/:file{.+}", async (c) => {
    const file = resolveProjectTextArtifactFile(root, c.req.param("file"));

    try {
      const content = await readFile(file.resolved, "utf-8");
      return c.json({
        path: file.relPath,
        content,
        contentType: file.contentType,
        size: Buffer.byteLength(content, "utf-8"),
      });
    } catch {
      return c.notFound();
    }
  });

  app.put("/api/v1/project/artifacts/:file{.+}", async (c) => {
    const file = resolveProjectTextArtifactFile(root, c.req.param("file"));
    const body = await c.req.json<unknown>().catch(() => null);
    const content = body && typeof body === "object" && "content" in body
      ? (body as { readonly content?: unknown }).content
      : undefined;
    if (typeof content !== "string") {
      throw new ApiError(400, "INVALID_PROJECT_ARTIFACT_BODY", "content must be a string");
    }

    const [rootName, workId, ...workPathParts] = file.relPath.split("/");
    if (rootName !== "works" || !workId || workPathParts.length === 0) {
      throw new ApiError(400, "INVALID_PROJECT_ARTIFACT_PATH", "Artifact must belong to a Work");
    }
    const work = await loadWorkIfExists(root, workId);
    if (!work) throw new ApiError(404, "WORK_NOT_FOUND", `Work not found: ${workId}`);
    const path = workPathParts.join("/");
    const artifact = work.artifacts.find((candidate) => candidate.revisions.some((revision) => (
      revision.id === candidate.currentRevisionId && revision.path === path
    )));
    if (!artifact) throw new ApiError(409, "ARTIFACT_NOT_REGISTERED", `Current artifact is not registered: ${path}`);
    const result = await executeExplicitCapabilityTool({
      projectRoot: root,
      binding: { capabilityId: "workspace", actionId: "replace_work_artifact", profileId: work.profileId, risk: "recoverable-write" },
      tool: createReplaceWorkArtifactTool(root, workId),
      workId,
      parameters: { path, content, expectedRevisionId: (body as { expectedRevisionId?: string }).expectedRevisionId ?? artifact.currentRevisionId ?? undefined },
    });
    return c.json({
      ok: true,
      path: file.relPath,
      contentType: file.contentType,
      size: Buffer.byteLength(content, "utf-8"),
      action: result,
    });
  });

  // --- Config editing ---

  app.put("/api/v1/project", async (c) => {
    const updates = await c.req.json<Record<string, unknown>>();
    let existing: Record<string, unknown>;
    try {
      existing = await loadRawConfig(root);
    } catch {
      return c.json({ error: INKOS_JSON_READ_FAILED }, 500);
    }
    // 合并目标必须是 JSON 对象：数组根上挂键不会被序列化——此前照常回 200 却
    // 什么都没存。
    if (!isJsonObject(existing)) {
      return c.json({ error: INKOS_JSON_READ_FAILED }, 500);
    }
    // Merge LLM settings
    if (updates.temperature !== undefined || updates.stream !== undefined) {
      const llm = existing.llm;
      // 此前回显 V8 的 TypeError 原话；`llm` 是数组时同样是「回 200 却没存」。
      if (!isJsonObject(llm)) {
        return c.json({ error: INKOS_LLM_NOT_OBJECT }, 500);
      }
      if (updates.temperature !== undefined) {
        llm.temperature = updates.temperature;
      }
      if (updates.stream !== undefined) {
        llm.stream = updates.stream;
      }
    }
    if (updates.language === "zh" || updates.language === "en") {
      existing.language = updates.language;
    }
    try {
      await saveRawConfig(root, existing);
    } catch {
      return c.json({ error: INKOS_JSON_SAVE_FAILED }, 500);
    }
    return c.json({ ok: true });
  });

  app.get("/api/v1/project/detection", async (c) => {
    const raw = JSON.parse(await readFile(join(root, "inkos.json"), "utf-8"));
    return c.json({ detection: raw.detection ?? null });
  });

  app.put("/api/v1/project/detection", async (c) => {
    const { detection } = await c.req.json<{ detection?: unknown }>();
    const raw = await loadRawConfigForObjectWrite(root);
    if (detection === null) {
      delete raw.detection;
    } else {
      const parsed = DetectionConfigSchema.safeParse(detection);
      if (!parsed.success) {
        return c.json({ error: parsed.error.issues.map((issue) => issue.message).join("; ") }, 400);
      }
      raw.detection = parsed.data;
    }
    await saveRawConfig(root, raw);
    return c.json({ ok: true, detection: raw.detection ?? null });
  });

  // --- Truth files browser ---

  // R47/1640 号：真相域文件枚举单一来源（truth_list 与 search truth 轴共用，
  // 对齐 Rust truth_search_files；子清单序 = flat → outline → roles×4 → runtime）。
  async function listTruthSearchFiles(storyDir: string): Promise<string[]> {
    async function listDir(subdir: string): Promise<string[]> {
      try {
        const entries = await readdir(join(storyDir, subdir));
        return entries.filter((f) => f.endsWith(".md") || f.endsWith(".json") || f.endsWith(".yaml"));
      } catch {
        return [];
      }
    }
    // 792 号：各子清单排序（裸 readdir 序跨机不稳定——契约确定性）。1684 号：
    // 默认 `.sort()` 是 UTF-16 码元序——flat/outline 是 ASCII 白名单、runtime 名被
    // RUNTIME_DIAGNOSTIC_FILE_RE 钉在 ASCII，两序不可区分故维持原样；roles 四组
    // 文件名开放（模型/用户起名），与产品引擎 truth_search_files（字节序=码点序）
    // 相反——换 compareByCodePoint。
    const flatFiles = (await listDir(".")).filter((file) => TRUTH_FLAT_FILES.includes(file)).sort();
    const outlineFiles = (await listDir("outline"))
      .map((file) => `outline/${file}`)
      .filter((file) => TRUTH_OUTLINE_FILES.includes(file))
      .sort();
    // Phase 5 roles/主要角色 + roles/次要角色, plus Phase hotfix 3
    // English-locale equivalents so en-language books are visible.
    const majorRolesZh = (await listDir("roles/主要角色")).map((f) => `roles/主要角色/${f}`).sort(compareByCodePoint);
    const minorRolesZh = (await listDir("roles/次要角色")).map((f) => `roles/次要角色/${f}`).sort(compareByCodePoint);
    const majorRolesEn = (await listDir("roles/major")).map((f) => `roles/major/${f}`).sort(compareByCodePoint);
    const minorRolesEn = (await listDir("roles/minor")).map((f) => `roles/minor/${f}`).sort(compareByCodePoint);
    const runtimeFiles = (await listDir("runtime"))
      .map((f) => `runtime/${f}`)
      .filter((f) => RUNTIME_DIAGNOSTIC_FILE_RE.test(f))
      .sort();
    return [
      ...flatFiles,
      ...outlineFiles,
      ...majorRolesZh,
      ...minorRolesZh,
      ...majorRolesEn,
      ...minorRolesEn,
      ...runtimeFiles,
    ];
  }

  // ── R122 批一/1837 号：作者声明的时序事实（三动作与结算共用事实运算路径）──
  // GET  /api/v1/books/:id/state/facts  事实清单（含 declaredBy 标记；UI 事实表消费）
  // POST /api/v1/books/:id/state/declare
  //      {subject,predicate,object,action:declare|replace|expire,effectiveChapter,revision}
  //      revision=客户端所见 state.chapter（乐观并发）；不一致 409 STATE_REVISION_CONFLICT。
  app.get("/api/v1/books/:id/state/facts", async (c) => {
    const id = c.req.param("id");
    try {
      const snapshot = await loadRuntimeStateSnapshot(state.bookDir(id));
      return c.json({
        ok: true,
        chapter: snapshot.currentState.chapter,
        facts: snapshot.currentState.facts,
      });
    } catch (error) {
      return c.json({ error: error instanceof Error ? error.message : String(error) }, 404);
    }
  });

  app.post("/api/v1/books/:id/state/declare", async (c) => {
    const id = c.req.param("id");
    const body = await c.req
      .json<{
        subject?: unknown;
        predicate?: unknown;
        object?: unknown;
        action?: unknown;
        effectiveChapter?: unknown;
        revision?: unknown;
      }>()
      .catch(
        () =>
          ({}) as {
            subject?: unknown;
            predicate?: unknown;
            object?: unknown;
            action?: unknown;
            effectiveChapter?: unknown;
            revision?: unknown;
          },
      );
    const strings = [body.subject, body.predicate, body.object];
    if (strings.some((value) => typeof value !== "string" || value.trim().length === 0)) {
      return c.json(
        { error: "subject/predicate/object must be non-empty strings", code: "AUTHOR_FACT_INPUT" },
        400,
      );
    }
    if (
      typeof body.action !== "string" ||
      !(AUTHOR_FACT_ACTIONS as readonly string[]).includes(body.action)
    ) {
      return c.json(
        { error: `action must be one of ${AUTHOR_FACT_ACTIONS.join("/")}`, code: "AUTHOR_FACT_ACTION" },
        400,
      );
    }
    if (typeof body.effectiveChapter !== "number" || !Number.isInteger(body.effectiveChapter) || body.effectiveChapter < 1) {
      return c.json(
        { error: "effectiveChapter must be a positive integer", code: "AUTHOR_FACT_CHAPTER" },
        400,
      );
    }
    if (typeof body.revision !== "number" || !Number.isInteger(body.revision) || body.revision < 0) {
      return c.json(
        { error: "revision must be a non-negative integer (the state chapter you saw)", code: "AUTHOR_FACT_REVISION" },
        400,
      );
    }
    const releaseLock = await state.acquireBookLock(id);
    try {
      const snapshot = await loadRuntimeStateSnapshot(state.bookDir(id));
      if (snapshot.currentState.chapter !== body.revision) {
        return c.json(
          {
            error: `state revision mismatch (client ${String(body.revision)} vs current ${snapshot.currentState.chapter})`,
            code: "STATE_REVISION_CONFLICT",
          },
          409,
        );
      }
      const declaration = {
        subject: (body.subject as string).trim(),
        predicate: (body.predicate as string).trim(),
        object: (body.object as string).trim(),
        action: body.action as (typeof AUTHOR_FACT_ACTIONS)[number],
        effectiveChapter: body.effectiveChapter,
      };
      const nextCurrent = applyAuthorFactDeclaration(snapshot.currentState, declaration);
      await saveRuntimeStateSnapshot(state.bookDir(id), { ...snapshot, currentState: nextCurrent });
      return c.json({ ok: true, chapter: nextCurrent.chapter, facts: nextCurrent.facts });
    } finally {
      await releaseLock();
    }
  });

  app.get("/api/v1/books/:id/truth", async (c) => {
    const id = c.req.param("id");
    const bookDir = state.bookDir(id);
    const storyDir = join(bookDir, "story");

    async function describe(relPath: string): Promise<{ readonly name: string; readonly size: number; readonly preview: string; readonly readonly?: true; readonly readonlyReason?: string } | null> {
      try {
        const content = await readFile(join(storyDir, relPath), "utf-8");
        const isRuntimeDiagnostic = RUNTIME_DIAGNOSTIC_FILE_RE.test(relPath);
        const entry = isRuntimeDiagnostic
          ? { name: relPath, size: content.length, preview: content.slice(0, 200), readonly: true as const, readonlyReason: "runtime-diagnostic" }
          : { name: relPath, size: content.length, preview: content.slice(0, 200) };
        return entry;
      } catch {
        return null;
      }
    }

    // 792 号：各子清单排序（裸 readdir 序跨机不稳定——契约确定性，
    // Rust truth_list list_md_json_yaml 同款排序）。R47/1640 号：枚举面
    // 提为 listTruthSearchFiles 共用单一来源（search truth 轴同源消费）。
    try {
      const all = await listTruthSearchFiles(storyDir);
      const described = await Promise.all(all.map(describe));
      const result = described.filter((x): x is NonNullable<typeof x> => x !== null);
      return c.json({ files: result });
    } catch {
      return c.json({ files: [] });
    }
  });

  // ── R47/1640 号：全局搜索面（Rust server/search_routes.rs 镜像）──────
  // GET /api/v1/books/:id/search?q=&scope=&limit= —— chapters 轴走
  // .inkos/chapter-search.db FTS5 投影（materials retrieval.db 同惯用形，
  // content_hash 去重增量）；entity/hook/truth 轴直读名册/账本/真相文件。
  // 双端同构：strangler_duel 只读清单（score 剥离=词法实现面）+
  // engine-contract-diff 登记；golden highlight/ranking vectors 锁纯函数。

  type GlobalSearchHit = {
    kind: "chapter" | "entity" | "hook" | "truth";
    id: string;
    title: string;
    source: string;
    score: number;
    snippet: string;
    matchStart: number;
    matchLength: number;
    chapterNumber?: number;
  };

  async function searchChaptersFor(
    bookId: string,
    query: string,
    limit: number,
  ): Promise<GlobalSearchHit[]> {
    const chaptersDir = join(state.bookDir(bookId), "chapters");
    let metas: Awaited<ReturnType<typeof state.loadChapterIndex>>;
    try {
      metas = await state.loadChapterIndex(bookId);
    } catch {
      return [];
    }
    if (metas.length === 0) return [];
    let files: string[] = [];
    try {
      files = await readdir(chaptersDir);
    } catch {
      files = [];
    }
    const documents: import("@actalk/inkos-core").SearchDocument[] = [];
    for (const meta of metas) {
      const match = findChapterFileByNumber(files, meta.number);
      if (!match) continue;
      let content: string;
      try {
        content = await readFile(join(chaptersDir, match), "utf-8");
      } catch {
        continue;
      }
      documents.push({
        id: `chapter:${meta.number}`,
        scope: `chapters:${bookId}`,
        kind: "chapter",
        source: match,
        title: meta.title?.trim() ? meta.title : match,
        body: content,
        metadata: { chapterNumber: meta.number },
      });
    }
    if (documents.length === 0) return [];
    const core = await import("@actalk/inkos-core");
    const scopeKey = `chapters:${bookId}`;
    // 检索尽力而为面：打开/写/查失败降级空集（Rust spawn_blocking 同语义；
    // node:sqlite 同步 API 随事件循环，与 hybrid-search TS 腿同形态）。
    try {
      const index = new core.LocalSearchIndex(join(root, ".inkos", "chapter-search.db"));
      try {
        index.replaceScope(scopeKey, documents);
        const searched = index.search(query, { scope: scopeKey, limit });
        return searched.flatMap((hit) => {
          const snippet = buildHighlightSnippet(hit.body, query);
          if (!snippet) return [];
          const chapterNumber = (hit.metadata as { chapterNumber?: number } | undefined)
            ?.chapterNumber;
          return [{
            kind: "chapter" as const,
            id: hit.id,
            title: hit.title,
            source: hit.source,
            score: hit.score,
            snippet: snippet.text,
            matchStart: snippet.matchStart,
            matchLength: snippet.matchLength,
            ...(Number.isInteger(chapterNumber) ? { chapterNumber } : {}),
          }];
        });
      } finally {
        index.close();
      }
    } catch {
      return [];
    }
  }

  async function searchEntityFor(
    storyDir: string,
    query: string,
    limit: number,
  ): Promise<GlobalSearchHit[]> {
    // 名册源双面（get_codex 同源形态）：entity_codex.json 文件卡优先 +
    // entity_roster.md 派生卡——同 name 派生卡被文件卡遮蔽。
    const [fileRaw, rosterMarkdown] = await Promise.all([
      readFile(join(storyDir, "entity_codex.json"), "utf-8").catch(() => ""),
      readFile(join(storyDir, "entity_roster.md"), "utf-8").catch(() => ""),
    ]);
    let fileCards: ReadonlyArray<Record<string, unknown>> = [];
    try {
      const parsed = JSON.parse(fileRaw) as { cards?: unknown };
      if (Array.isArray(parsed.cards)) fileCards = parsed.cards as ReadonlyArray<Record<string, unknown>>;
    } catch {
      fileCards = [];
    }
    const core = await import("@actalk/inkos-core");
    const rosterCards = core.deriveCodexCards(core.parseEntityRoster(rosterMarkdown));
    const known = new Set(
      fileCards.map((card) => (typeof card.name === "string" ? card.name : "")),
    );
    const scans: Array<{ name: string; fields: Array<readonly [string, number]> }> = [];
    for (const card of fileCards) {
      const name = typeof card.name === "string" ? card.name : "";
      if (!name) continue;
      const fields: Array<readonly [string, number]> = [[name, 3]];
      for (const alias of Array.isArray(card.aliases) ? card.aliases : []) {
        if (typeof alias === "string" && alias) fields.push([alias, 2]);
      }
      if (typeof card.summary === "string" && card.summary) fields.push([card.summary, 1]);
      for (const fact of Array.isArray(card.facts) ? card.facts : []) {
        if (typeof fact === "string" && fact) fields.push([fact, 1]);
      }
      scans.push({ name, fields });
    }
    for (const card of rosterCards) {
      if (known.has(card.name)) continue;
      scans.push({ name: card.name, fields: [[card.name, 3]] });
    }
    const hits: GlobalSearchHit[] = [];
    for (const scan of scans) {
      const matched = findWeightedFieldMatch(scan.fields, query);
      if (!matched) continue;
      const matchedText = scan.fields[matched.fieldIndex]![0];
      const snippet = buildHighlightSnippet(matchedText, query);
      if (!snippet) continue;
      hits.push({
        kind: "entity",
        id: `entity:${scan.name}`,
        title: scan.name,
        source: "story/entity_codex.json",
        score: matched.weight,
        snippet: snippet.text,
        matchStart: snippet.matchStart,
        matchLength: snippet.matchLength,
      });
    }
    // 1684 号：score 平手裁决走码点序（Rust search_routes sort_roster_hits
    // `a.id.cmp` 字节序同口径；`<` 是 UTF-16 码元序，增补平面 id 相反）。
    hits.sort((a, b) => b.score - a.score || compareByCodePoint(a.id, b.id));
    return hits.slice(0, limit);
  }

  async function searchHooksFor(
    bookId: string,
    storyDir: string,
    query: string,
    limit: number,
  ): Promise<GlobalSearchHit[]> {
    // hooks state 正典派生（798 号——与 TS promises 端点同源；Rust 腿镜像
    // 其自身 promises 投影源 memory.db，数据源差异备案于 duel hook 轴）。
    try {
      const hooksParsed = JSON.parse(
        await readFile(join(storyDir, "state", "hooks.json"), "utf-8"),
      ) as { hooks?: ReadonlyArray<Record<string, unknown>> };
      const hooksMarkdown = await readFile(
        join(root, "books", bookId, "story", "pending_hooks.md"),
        "utf-8",
      ).catch(() => readFile(join(storyDir, "pending_hooks.md"), "utf-8").catch(() => ""));
      const parsedMdHooks = parsePendingHooks(hooksMarkdown);
      const kindById = new Map(
        parsedMdHooks
          .filter((hook) => hook.kind)
          .map((hook) => [hook.id, hook.kind]),
      );
      const payoffChapterById = new Map(
        parsedMdHooks
          .filter((hook) => hook.expectedPayoffChapter !== undefined)
          .map((hook) => [hook.id, hook.expectedPayoffChapter!]),
      );
      const enrichedHooks = (hooksParsed.hooks ?? []).map((hook) => {
        const hookId = String(hook.hookId ?? "");
        const jsonPayoffChapter =
          typeof hook.expectedPayoffChapter === "number"
          && Number.isSafeInteger(hook.expectedPayoffChapter)
          && hook.expectedPayoffChapter >= 1
            ? hook.expectedPayoffChapter
            : undefined;
        const expectedPayoffChapter = jsonPayoffChapter ?? payoffChapterById.get(hookId);
        return {
          hookId,
          startChapter: Number(hook.startChapter ?? 0),
          type: String(hook.type ?? ""),
          status: String(hook.status ?? "open"),
          lastAdvancedChapter: Number(hook.lastAdvancedChapter ?? 0),
          expectedPayoff: String(hook.expectedPayoff ?? ""),
          ...(expectedPayoffChapter !== undefined ? { expectedPayoffChapter } : {}),
          notes: String(hook.notes ?? ""),
          ...(kindById.get(hookId) ? { kind: kindById.get(hookId) } : {}),
        };
      });
      const summariesParsed = JSON.parse(
        await readFile(join(storyDir, "state", "chapter_summaries.json"), "utf-8"),
      ) as { rows?: ReadonlyArray<{ chapter: number; hookActivity?: string }> };
      const summaryRows = (summariesParsed.rows ?? [])
        .filter((row) => Number.isInteger(row.chapter))
        .map((row) => ({ chapter: row.chapter, hookActivity: row.hookActivity ?? "" }));
      const currentChapter = summaryRows.length > 0
        ? summaryRows[summaryRows.length - 1]!.chapter + 1
        : 1;
      const timeline = buildPromiseTimeline(enrichedHooks, currentChapter);
      const hits: GlobalSearchHit[] = [];
      for (const entry of timeline) {
        const fields: Array<readonly [string, number]> = [
          [entry.summary, 2],
          [entry.expectedPayoff, 1],
          [entry.hookId, 1],
        ];
        const matched = findWeightedFieldMatch(fields, query);
        if (!matched) continue;
        const matchedText = fields[matched.fieldIndex]![0];
        const snippet = buildHighlightSnippet(matchedText, query);
        if (!snippet) continue;
        hits.push({
          kind: "hook",
          id: `hook:${entry.hookId}`,
          title: entry.summary.trim() ? entry.summary : entry.hookId,
          source: "story/pending_hooks.md",
          score: matched.weight,
          snippet: snippet.text,
          matchStart: snippet.matchStart,
          matchLength: snippet.matchLength,
        });
      }
      // 1684 号：同上——hook 轴平手裁决码点序（sort_roster_hits 共用规则）。
      hits.sort((a, b) => b.score - a.score || compareByCodePoint(a.id, b.id));
      return hits.slice(0, limit);
    } catch {
      return [];
    }
  }

  async function searchTruthFor(
    storyDir: string,
    query: string,
    limit: number,
  ): Promise<GlobalSearchHit[]> {
    if (queryTokens(query).length === 0) return [];
    const files = await listTruthSearchFiles(storyDir);
    const hits: GlobalSearchHit[] = [];
    for (const rel of files) {
      let content: string;
      try {
        content = await readFile(join(storyDir, rel), "utf-8");
      } catch {
        continue;
      }
      // 行级扫描：首个命中行产一条命中（片段取行内窗，行已窄）。
      for (const line of content.split("\n")) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        const snippet = buildHighlightSnippet(trimmed, query);
        if (snippet) {
          hits.push({
            kind: "truth",
            id: `truth:${rel}`,
            title: rel,
            source: rel,
            score: 1,
            snippet: snippet.text,
            matchStart: snippet.matchStart,
            matchLength: snippet.matchLength,
          });
          break;
        }
      }
      if (hits.length >= limit) break;
    }
    return hits;
  }

  app.get("/api/v1/books/:id/search", async (c) => {
    const id = c.req.param("id");
    if (!isSafeBookId(id)) return c.json({ error: "Invalid book id" }, 400);
    const rawQuery = (c.req.query("q") ?? "").trim();
    if (!rawQuery) return c.json({ error: "query is required" }, 400);
    // 超长 query 负路径：按码点裁剪（Rust chars().take(200) 同规则）。
    const query = Array.from(rawQuery).slice(0, 200).join("");
    const scope = c.req.query("scope") ?? "chapters";
    // limit 契约：正整数字面（Rust i64 parse 同形态——"3.7"/" 3"/"-1" → 默认 20）。
    const rawLimit = c.req.query("limit") ?? "";
    const limit = /^[+-]?[0-9]+$/.test(rawLimit) && Number.parseInt(rawLimit, 10) > 0
      ? Math.min(50, Math.max(1, Number.parseInt(rawLimit, 10)))
      : 20;
    if (scope !== "chapters" && scope !== "entity" && scope !== "hook" && scope !== "truth") {
      return c.json({ error: "invalid scope" }, 400);
    }
    const storyDir = join(state.bookDir(id), "story");
    const hits = scope === "chapters"
      ? await searchChaptersFor(id, query, limit)
      : scope === "entity"
        ? await searchEntityFor(storyDir, query, limit)
        : scope === "hook"
          ? await searchHooksFor(id, storyDir, query, limit)
          : await searchTruthFor(storyDir, query, limit);
    return c.json({ query, scope, hits });
  });

  // --- Daemon control ---

  let schedulerInstance: Scheduler | null = null;

  app.get("/api/v1/daemon", (c) => {
    return c.json({
      running: schedulerInstance?.isRunning ?? false,
    });
  });

  app.post("/api/v1/daemon/start", async (c) => {
    if (schedulerInstance?.isRunning) {
      return c.json({ error: "Daemon already running" }, 400);
    }
    try {
      const currentConfig = await loadCurrentProjectConfig();
      const scheduler = new Scheduler({
        ...(await buildPipelineConfig()),
        radarCron: currentConfig.daemon.schedule.radarCron,
        writeCron: currentConfig.daemon.schedule.writeCron,
        maxConcurrentBooks: currentConfig.daemon.maxConcurrentBooks,
        chaptersPerCycle: currentConfig.daemon.chaptersPerCycle,
        retryDelayMs: currentConfig.daemon.retryDelayMs,
        cooldownAfterChapterMs: currentConfig.daemon.cooldownAfterChapterMs,
        maxChaptersPerDay: currentConfig.daemon.maxChaptersPerDay,
        onChapterComplete: (bookId, chapter) => {
          broadcast("daemon:chapter", { bookId, chapter });
        },
        onError: (bookId, error) => {
          broadcast("daemon:error", { bookId, error: error.message });
        },
      });
      schedulerInstance = scheduler;
      broadcast("daemon:started", {});
      void scheduler.start().catch((e) => {
        const error = e instanceof Error ? e : new Error(String(e));
        if (schedulerInstance === scheduler) {
          scheduler.stop();
          schedulerInstance = null;
          broadcast("daemon:stopped", {});
        }
        broadcast("daemon:error", { bookId: "scheduler", error: error.message });
      });
      return c.json({ ok: true, running: true });
    } catch (e) {
      return llmConfigResponse(c, e) ?? c.json({ error: String(e) }, 500);
    }
  });

  app.post("/api/v1/daemon/stop", (c) => {
    if (!schedulerInstance?.isRunning) {
      return c.json({ error: "Daemon not running" }, 400);
    }
    schedulerInstance.stop();
    schedulerInstance = null;
    broadcast("daemon:stopped", {});
    return c.json({ ok: true, running: false });
  });

  // --- Logs ---

  app.get("/api/v1/logs", async (c) => {
    const logPath = join(root, "inkos.log");
    try {
      const content = await readFile(logPath, "utf-8");
      const lines = content.trim().split("\n").slice(-100);
      const entries = lines.map((line) => {
        try { return JSON.parse(line); } catch { return { message: line }; }
      });
      return c.json({ entries });
    } catch {
      return c.json({ entries: [] });
    }
  });

  // --- Agent chat ---

  // A world is a Work shared by any number of conversations. Reads never
  // create a new run from a chat session ID.
  // 运行在不在看图谱：图谱库在，或产品引擎给新运行写的文件图谱在（1675 号——它在
  // sqlite 图谱第一次打开时导入成库，所以不再只认 play.db）。
  const playRunHasGraph = async (store: PlayStore, worldId: string, runId: string): Promise<boolean> => {
    for (const name of ["play.db", "play-graph.json"]) {
      const present = await access(join(store.runDir(worldId, runId), name)).then(() => true, (error: unknown) => {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
        throw error;
      });
      if (present) return true;
    }
    return false;
  };
  app.get("/api/v1/play/runs/:worldId/:runId", async (c) => {
    const worldId = normalizeApiBookId(c.req.param("worldId"), "worldId") ?? "default-world";
    const runId = normalizeApiBookId(c.req.param("runId"), "runId") ?? "default-run";
    const store = new PlayStore(root);
    const world = await store.loadWorld(worldId);
    if (!world) return c.json({ error: { code: "PLAY_WORLD_NOT_FOUND" } }, 404);
    if (!(await playRunHasGraph(store, worldId, runId))) {
      return c.json({ error: { code: "PLAY_RUN_NOT_FOUND" } }, 404);
    }
    const db = createPlayDB(store.runDir(worldId, runId));
    const [transcript, currentState] = await Promise.all([
      store.readTranscript(worldId, runId),
      store.loadCurrentState(worldId, runId).catch(() => null),
    ]);
    const graph = db.snapshot();
    db.close?.();

    // Merge generated illustrations (decoupled sidecar) onto entities so the
    // HUD can render portraits/stills without touching the event-sourced graph.
    const runDir = store.runDir(worldId, runId);
    const [manifest, imageSettings] = await Promise.all([
      readPlayImageManifest(runDir),
      readPlayImageSettings(runDir),
    ]);
    const imageUrlFor = (file?: string): string | undefined =>
      file ? `/api/v1/play/runs/${encodeURIComponent(worldId)}/${encodeURIComponent(runId)}/images/${encodeURIComponent(file)}` : undefined;
    const sceneImageUrls = Object.fromEntries(
      Object.entries(manifest)
        .filter(([key, entry]) => key.startsWith("scene-turn-") && entry.status === "ready" && entry.file)
        .map(([key, entry]) => [key, imageUrlFor(entry.file)]),
    );
    const entitiesWithImages = (graph.entities ?? []).map((entity: { id: string }) => {
      const entry = manifest[entity.id];
      return entry?.status === "ready" && entry.file
        ? { ...entity, imageUrl: imageUrlFor(entry.file) }
        : entity;
    });

    // Illustration of the current moment, if one was generated for this turn.
    const sceneTurn = (currentState as { turn?: number } | null)?.turn ?? 0;
    const currentPresentation = await store.readPresentation(worldId, runId);
    const sceneText = currentPresentation?.sceneText ?? await store.readProjection(worldId, runId, "projections/scene.md").catch(() => "");
    const sceneEntry = manifest[playSceneImageKey(sceneTurn, sceneText, playImageContext(world ?? undefined,graph,currentState))];
    const sceneImageUrl = sceneEntry?.status === "ready" ? imageUrlFor(sceneEntry.file) : undefined;
    // The current turn may have been replayed. Its old turn-only image cannot
    // identify which prose variant it illustrates.
    delete sceneImageUrls[`scene-turn-${sceneTurn}`];

    return c.json({
      worldId,
      runId,
      title: world?.title ?? null,
      mode: world?.mode ?? null,
      transcript,
      currentState,
      graph: { ...graph, entities: entitiesWithImages },
      imageSettings,
      sceneImageUrls,
      ...(sceneImageUrl ? { sceneImageUrl } : {}),
      currentSceneImage: { turn: sceneTurn, sceneText, url: sceneImageUrl ?? null },
      currentPresentation,
      ...(sceneEntry?.error ? { sceneImageError: sceneEntry.error } : {}),
    });
  });

  // --- Interactive-world illustration (Play auto-config images) ---

  app.put("/api/v1/play/runs/:worldId/:runId/image-settings", async (c) => {
    const worldId = normalizeApiBookId(c.req.param("worldId"), "worldId") ?? "default-world";
    const runId = normalizeApiBookId(c.req.param("runId"), "runId") ?? "default-run";
    const body = await c.req.json<Partial<PlayImageSettings>>().catch(() => ({} as Partial<PlayImageSettings>));
    const settings: PlayImageSettings = {
      actors: Boolean(body.actors),
      moments: Boolean(body.moments),
      inventory: Boolean(body.inventory),
    };
    // 先把产品引擎建的世界带进 works 再取路径：对一个只在 legacy 根的世界直接往
    // works/<id>/source 下写，会留下一份没有清单的孤儿目录，之后迁移判 conflict。
    const store = new PlayStore(root);
    await store.ensureWorldStorage(worldId).catch(() => null);
    const runDir = store.runDir(worldId, runId);
    await writePlayImageSettings(runDir, settings);
    return c.json({ ok: true, imageSettings: settings });
  });

  app.post("/api/v1/play/runs/:worldId/:runId/generate-image", async (c) => {
    const worldId = normalizeApiBookId(c.req.param("worldId"), "worldId") ?? "default-world";
    const runId = normalizeApiBookId(c.req.param("runId"), "runId") ?? "default-run";
    type GenerateImageBody = {
      target?: unknown;
      entityId?: unknown;
    };
    const body = await c.req.json<GenerateImageBody>().catch(() => ({} as GenerateImageBody));
    const target = body.target === "scene" ? "scene" : "entity";
    const entityId = typeof body.entityId === "string" ? body.entityId.trim() : "";

    // 1668 号：与 Rust post_play_generate_image 同次序的前置判定（1664 号立案 (d)）。
    // 此前请求体不校验即进工具锁域——缺 work 时 executeExplicitCapabilityTool 第一步
    // loadWorkManifest 的 ENOENT 以 400 裸串回显本地绝对路径。判定只读：不存在的
    // world/run 不得被建出来（工具内 PlayDB 构造会 mkdirSync(runDir)）。
    const store = new PlayStore(root);
    const isMissing = (error: unknown): boolean => {
      const code = (error as NodeJS.ErrnoException | undefined)?.code;
      return code === "ENOENT" || code === "ENOTDIR";
    };

    try {
      if (target === "entity" && !entityId) {
        return c.json({ error: "entityId is required for an entity image" }, 400);
      }
      if (target === "scene") {
        const scene = await store
          .readProjection(worldId, runId, "projections/scene.md")
          .then((text) => text.trim(), (error: unknown) => { if (isMissing(error)) return ""; throw error; });
        if (!scene) return c.json({ error: "no current scene to illustrate" }, 400);
      } else {
        const worldExists = await store
          .loadWorld(worldId)
          .then((world) => world !== null, (error: unknown) => { if (isMissing(error)) return false; throw error; });
        const graphExists = await playRunHasGraph(store, worldId, runId);
        // Rust 对缺 work/run 取空图 → 实体不存在；同码同文。
        if (!worldExists || !graphExists) return c.json({ error: `entity not found: ${entityId}` }, 404);
      }
      const result = await executeExplicitCapabilityTool({projectRoot:root,workId:worldId,conversationId:worldId,
        binding:{capabilityId:"interactive-world",actionId:"generate_play_image",profileId:"interactive-world",risk:"recoverable-write"},
        tool:createPlayImageTool(root,worldId,runId),parameters:body,signal:c.req.raw.signal});
      return c.json(result.data ?? {});
    } catch (e) {
      const code = (e as { code?: unknown } | null)?.code;
      const message = e instanceof Error ? e.message : String(e);
      if (target === "entity" && code === "PLAY_ENTITY_NOT_FOUND") {
        return c.json({ error: `entity not found: ${entityId}` }, 404);
      }
      if (code === "PLAY_WORLD_NOT_FOUND") return c.json({ error: message }, 404);
      if (target === "scene" && code === "PLAY_SCENE_REQUIRED") {
        return c.json({ error: "no current scene to illustrate" }, 400);
      }
      if (e instanceof Error && e.name === "BookWriteLockError") {
        return c.json({ error: { code: "BOOK_BUSY", message } }, 409);
      }
      // 文件系统错误只报类别，不回显本地路径。
      if (typeof code === "string" && /^E[A-Z]+$/u.test(code)) {
        return c.json({ error: `Play image generation failed (${code})` }, 500);
      }
      return c.json({ error: message }, 400);
    }
  });

  app.get("/api/v1/play/runs/:worldId/:runId/images/:file", async (c) => {
    const worldId = normalizeApiBookId(c.req.param("worldId"), "worldId") ?? "default-world";
    const runId = normalizeApiBookId(c.req.param("runId"), "runId") ?? "default-run";
    const file = c.req.param("file");
    if (!file || file.includes("/") || file.includes("..") || file.includes("\0")) {
      return c.json({ error: "Invalid image file" }, 400);
    }
    // 产品引擎建的世界先带进 works（1675 号），不然它生成的插图在 Node 腿上取不到。
    const store = new PlayStore(root);
    await store.ensureWorldStorage(worldId).catch(() => null);
    const runDir = store.runDir(worldId, runId);
    try {
      const { readFile: readFileFs } = await import("node:fs/promises");
      const content = await readFileFs(join(runDir, "images", file));
      const ext = file.split(".").pop()?.toLowerCase() ?? "";
      const contentType = ext === "jpg" || ext === "jpeg" ? "image/jpeg" : "image/png";
      return new Response(content, { headers: { "Content-Type": contentType } });
    } catch {
      return c.notFound();
    }
  });

  // -- Per-book session endpoints --

  app.get("/api/v1/sessions", async (c) => {
    const bookId = c.req.query("bookId");
    const sessions = await listBookSessions(root, bookId === undefined ? null : bookId === "null" ? null : bookId);
    // R36 树化（636 号；1663 号回座）：摘要透出 active 链 head / 分支计数
    // ——692 号重施遗漏的 derive/list 投影面（Rust BookSessionSummary 同形）。
    // 加法字段，不改 2.0 会话摘要形状。
    const trees = await Promise.all(sessions.map((session) => sessionTreeProjection(root, session.sessionId)));
    return c.json({ sessions: sessions.map((session, index) => ({ ...session, ...trees[index] })) });
  });

  app.get("/api/v1/sessions/:sessionId", async (c) => {
    const sessionId = c.req.param("sessionId");
    const session = await loadBookSession(root, sessionId);
    if (!session) return c.json({ error: "Session not found" }, 404);
    const task = await loadReconciledTaskSnapshot(sessionId);
    // R36 树化（636 号；1663 号回座）：derive 透出 active 链 head / 分支计数
    // ——692 号重施只回座了 branch 端点与 /branches 读面，本字段随 2.0 会话
    // 形状遗失（Node 腿会话探针活体抓出；Rust derive 一直在位）。
    return c.json({
      session: { ...session, ...(await sessionTreeProjection(root, sessionId)) },
      chatRequest: await loadChatRequest(sessionId),
      ...(task ? { task } : {}),
    });
  });

  app.post("/api/v1/sessions", async (c) => {
    type CreateSessionBody = {
      bookId?: string | null;
      workId?: string | null;
      profileId?: string;
      proposalAction?: string;
      sessionId?: string;
      sessionKind?: string;
      playMode?: string;
      modelOverride?: string;
      serviceOverride?: string;
    };
    const body = await c.req.json<CreateSessionBody>().catch(() => ({} as CreateSessionBody));
    const bookId = normalizeApiBookId((body as { bookId?: unknown }).bookId, "bookId");
    const sessionKind = normalizeStudioSessionKind(
      (body as { sessionKind?: unknown }).sessionKind,
      bookId ? "book" : "chat",
    );
    const playMode = normalizeStudioPlayMode((body as { playMode?: unknown }).playMode);
    const proposalAction = normalizeStudioProposalAction((body as { proposalAction?: unknown }).proposalAction);
    const modelOverride = typeof body.modelOverride === "string" && body.modelOverride.trim()
      ? body.modelOverride.trim()
      : undefined;
    const serviceOverride = typeof body.serviceOverride === "string" && body.serviceOverride.trim()
      ? body.serviceOverride.trim()
      : undefined;
    const sessionId = (body as { sessionId?: string }).sessionId;
    // sessionId 只允许 timestamp-random 格式；防止注入任意文件名
    const safeSessionId = sessionId && /^[0-9]+-[a-z0-9]+$/.test(sessionId) ? sessionId : undefined;
    const resolvedSessionId = safeSessionId ?? `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const surfaceBinding = resolveSessionHarnessBinding({ sessionKind, bookId, sessionId: resolvedSessionId });
    const requestedWorkId = (body as { workId?: unknown }).workId;
    const workId = requestedWorkId === null
      ? null
      : typeof requestedWorkId === "string" && requestedWorkId.trim()
        ? normalizeApiBookId(requestedWorkId, "workId")
        : surfaceBinding.workId;
    const boundWork = workId ? await loadWorkIfExists(root, workId) : null;
    if (typeof requestedWorkId === "string" && requestedWorkId.trim() && !boundWork) {
      return c.json({ error: `Work not found: ${requestedWorkId.trim()}` }, 404);
    }
    const requestedProfileId = (body as { profileId?: unknown }).profileId;
    const profileId = boundWork?.profileId
      ?? (typeof requestedProfileId === "string" && requestedProfileId.trim() ? requestedProfileId.trim() : surfaceBinding.profileId);
    createBuiltInWorkProfileRegistry(root).require(profileId);
    const session = await createAndPersistBookSession(
      root,
      bookId,
      resolvedSessionId,
      sessionKind,
      { ...(playMode ? { playMode } : {}), profileId, workId, ...(proposalAction ? { proposalAction } : {}), ...(modelOverride ? { modelOverride } : {}), ...(serviceOverride ? { serviceOverride } : {}) },
    );
    // 客户端可以用同一个 sessionId 重新创建会话：移除删除标记，
    // 让新会话的生产任务可以正常持久化快照。
    deletedSessionIds.delete(session.sessionId);
    return c.json({ session });
  });

  app.put("/api/v1/sessions/:sessionId/play-mode", async (c) => {
    const body = await c.req.json<{ playMode?: string }>().catch(() => ({}));
    const playMode = normalizeStudioPlayMode((body as { playMode?: unknown }).playMode);
    if (!playMode) {
      throw new ApiError(400, "INVALID_PLAY_MODE", "playMode is required");
    }
    const existing = await loadBookSession(root, c.req.param("sessionId"));
    if (!existing) return c.json({ error: "Session not found" }, 404);
    const session = await createAndPersistBookSession(
      root,
      existing.bookId,
      existing.sessionId,
      existing.sessionKind,
      { playMode, ...(existing.profileId ? { profileId: existing.profileId } : {}), ...(existing.workId !== undefined ? { workId: existing.workId } : {}) },
    );
    return c.json({ session });
  });

  app.put("/api/v1/sessions/:sessionId", async (c) => {
    const sessionId = c.req.param("sessionId");
    const body = await c.req.json<{ title?: string }>().catch(() => ({}) as { title?: string });
    const title = body.title?.trim();
    if (!title) {
      throw new ApiError(400, "INVALID_SESSION_TITLE", "Session title is required");
    }

    const session = await renameBookSession(root, sessionId, title);
    if (!session) {
      return c.json({ error: "Session not found" }, 404);
    }
    return c.json({ session });
  });

  app.delete("/api/v1/sessions/:sessionId", async (c) => {
    const sessionId = c.req.param("sessionId");
    // 先标记删除，再中止任务：任务被中止后的错误持久化会检查这个标记，
    // 不会把已删除会话的快照文件重建出来。
    deletedSessionIds.add(sessionId);
    chatRequests.get(sessionId)?.controller.abort();
    abortAgentSession(root, sessionId);
    chatRequests.delete(sessionId);
    const controller = await findRunningTaskController(sessionId);
    controller?.abort();
    await Promise.all([
      deleteBookSession(root, sessionId),
      deleteStudioTaskSnapshot(root, sessionId),
      chatRequestStore.delete(sessionId),
    ]);
    return c.json({ ok: true });
  });

  app.post("/api/v1/sessions/:sessionId/abort", async (c) => {
    const sessionId = c.req.param("sessionId");
    const chatOnly = c.req.query("scope") === "chat";
    const controller = chatOnly ? undefined : await findRunningTaskController(sessionId);
    controller?.abort();
    const taskAborted = Boolean(controller);
    const chat = chatRequests.get(sessionId);
    const chatRunning = chat?.snapshot.status === "running";
    if (chatRunning) chat.controller.abort();
    const aborted = abortAgentSession(root, sessionId) || taskAborted || chatRunning;
    broadcast("agent:aborted", { sessionId, aborted, scope: chatOnly ? "chat" : "all" });
    return c.json({ ok: true, aborted });
  });

  // ── 692 号：R36 会话树化重施（636-639 号；fork server → 2.0 架构移植）──
  // 分支 = 追加 branch_moved 事件 + head 指针移动；toSeq 缺省/null = resetLeaf。
  // 忙判定：2.0 面以 live chatRequest 为在飞判据（chatRequests Map）。
  app.post("/api/v1/sessions/:sessionId/branch", async (c) => {
    const sessionId = c.req.param("sessionId");
    const body = await c.req.json<{ toSeq?: unknown }>().catch(() => ({}) as { toSeq?: unknown });
    const rawToSeq = body.toSeq;
    let toSeq: number | null;
    if (rawToSeq === undefined || rawToSeq === null) {
      toSeq = null;
    } else if (typeof rawToSeq === "number" && Number.isInteger(rawToSeq) && rawToSeq >= 0) {
      toSeq = rawToSeq;
    } else {
      throw new ApiError(400, "INVALID_BRANCH_TARGET", "toSeq must be a non-negative integer or null");
    }
    // 忙判定：轮进行中拒绝分支——保证单个请求的事件整体落在同一条链上。
    if (chatRequests.has(sessionId)) {
      throw new ApiError(409, "SESSION_BUSY", "Session has an in-flight request; abort it before branching");
    }
    let result: Awaited<ReturnType<typeof branchBookSession>>;
    try {
      result = await branchBookSession(root, sessionId, toSeq);
    } catch (error) {
      if (error instanceof BranchTargetNotFoundError) {
        throw new ApiError(400, "INVALID_BRANCH_TARGET", error.message);
      }
      throw error;
    }
    if (!result) return c.json({ error: "Session not found" }, 404);
    return c.json({ ok: true, head: result.head, branchCount: result.branchCount });
  });

  // R36 分支点读面（638 号）：可回退分支点清单（request_committed 全集 +
  // preview + 是否在当前链上），供 studio 分支切换器渲染。
  app.get("/api/v1/sessions/:sessionId/branches", async (c) => {
    const sessionId = c.req.param("sessionId");
    const result = await deriveSessionBranchPoints(root, sessionId);
    if (!result) return c.json({ error: "Session not found" }, 404);
    return c.json(result);
  });

  // ── R87/1762 号：聊天轮次检查点——「回到本轮之前」端点（批二对话面）──
  // 会话回退 = R36 branch 底座复用（branch_moved append-only，弃用路径可切
  // 回）；轮锚 = activeChain 上 `request_started` 事件（一轮提交的起点）。
  // touchedFiles 仅**列出**受影响改动（施工图风险对策「回退前列出受影响的
  // 改动」）。
  // 1766 号修复（Rust 对偶腿同轮，1695 成对纪律）：①分支目标改取锚的**活跃
  // 链前驱**——此前取锚 seq-1（物理日志前驱），回退过一次再续聊的会话上该
  // 前驱是 branch_moved 元事件自身，branch 到它会让 head 落在元事件上、活跃
  // 链重建即断裂 = 整段会话读面静默清空（P0）；锚即链根时 resetLeaf（null，
  // 后续写入开新链根）。②损坏 display 原样透传 turnRollbackPlan（1763 三重
  // 防御跳过且不置 hasUnknownMutation，与 Rust 原样透传同构）——此前把非字
  // 符串 tool 折叠成 ""，损坏元素被误升格成「未知工具」警示位（跨腿分叉），
  // toolExecutions 非数组还会 .map TypeError → 500。③空活跃链与 Rust 同判：
  // 平铺 404 只看原始 transcript，链空走轮锚越界 TURN_NOT_FOUND。④turnIndex
  // 与 Rust 同以 MAX_SAFE_INTEGER 为界（`1.0` 与 `1` 同一数学值均收，越界
  // 400 对齐）。⑤core 符号改静态导入（此前每请求动态 import）。
  // 批三/1765 号：`execute: true` = 同时还原文件字节面（缺省 false = 批二
  // 行为零变化）。章文件走章版本链写回（.versions 按「本轮编辑次数」计数
  // 取改前版，见 turnRollbackRestorePlan）；白名单外写工具逐条降级备案
  // （unrestorableMutations），未知突变工具（表外名）显式 400 不猜不执行。
  // R61 互不干扰：还原只写章文件本体——不 archive（链长不变）、不碰
  // structure-ops / chapters/.trash / story/snapshots。1766 合流补强：透传
  // 后 toolExecutions 可为损坏形态——execute 聚合遍历加数组/元素对象性/
  // tool 字符串三重守卫（Rust as_array/get("tool")/as_str 同构）。
  app.post("/api/v1/sessions/:sessionId/rollback-turn", async (c) => {
    const sessionId = c.req.param("sessionId");
    const body = await c.req.json<{ turnIndex?: unknown; execute?: unknown }>().catch(
      () => ({}) as { turnIndex?: unknown; execute?: unknown },
    );
    const turnIndex = body.turnIndex;
    if (typeof turnIndex !== "number" || !Number.isInteger(turnIndex) || turnIndex < 0
      || turnIndex > Number.MAX_SAFE_INTEGER) {
      throw new ApiError(400, "INVALID_TURN_INDEX", "turnIndex must be a non-negative integer");
    }
    const execute = body.execute === true;
    // 忙判定：与 branch 同判据（轮进行中不回退——单请求事件整体在同一链上）。
    if (chatRequests.has(sessionId)) {
      throw new ApiError(409, "SESSION_BUSY", "Session has an in-flight request; abort it before rolling back");
    }
    // 缺会话判据与 Rust 同构：原始 transcript 不存在/空 = 平铺 404；活跃链
    // 空（如 resetLeaf 后）= 轮锚为空 → 越界 TURN_NOT_FOUND。
    const transcript = await readTranscriptEvents(root, sessionId);
    if (transcript.length === 0) return c.json({ error: "Session not found" }, 404);
    const events = activeChainEvents(transcript);
    // 轮锚 = request_started 事件（activeChain 顺序即 seq 升序）；同时记录
    // 链位——回退目标取锚的活跃链前驱（1766 号 P0 修复）。
    type TurnAnchor = { seq: number; requestId: string; chainPos: number };
    const turnAnchors: TurnAnchor[] = [];
    events.forEach((event, chainPos) => {
      if (event.type === "request_started") {
        turnAnchors.push({ seq: event.seq, requestId: (event as { requestId: string }).requestId, chainPos });
      }
    });
    if (turnIndex >= turnAnchors.length) {
      return c.json({
        error: { code: "TURN_NOT_FOUND", message: `turnIndex ${turnIndex} out of range (${turnAnchors.length} turns)` },
      }, 404);
    }
    // 消息面：activeChain 的 message 事件 → 批一 turnRollbackPlan 输入形态。
    // display.toolExecutions 原样透传（含损坏形态）——计划函数内部防御。
    const messages = events
      .filter((event) => event.type === "message")
      .map((event) => {
        const message = event as unknown as {
          role: unknown;
          display?: { toolExecutions?: unknown };
        };
        return {
          role: message.role,
          toolExecutions: message.display?.toolExecutions,
        };
      });
    const plan = turnRollbackPlan(messages as RollbackTurnMessage[], turnIndex, mutationKindOf);
    if (!plan) {
      return c.json({ error: { code: "TURN_NOT_FOUND", message: `turnIndex ${turnIndex} out of range (${turnAnchors.length} turns)` } }, 404);
    }

    // 批三：文件字节面还原执行（先文件后会话——还原失败时会话未动）。
    type RollbackFileAction = {
      bookId: string;
      chapterNumber: number;
      action: "restore" | "skip";
      versionId?: string;
      reason?: string;
      path?: string;
    };
    let fileActions: RollbackFileAction[] = [];
    let unrestorableMutations: ReadonlyArray<{ tool: string; reason: string; count: number }> = [];
    let filesRolledBack: number | false = false;
    if (execute) {
      if (plan.hasUnknownMutation) {
        throw new ApiError(
          400,
          "UNSUPPORTED_ROLLBACK",
          "Rolled-back turns contain unknown mutating tools; file restore is not attempted (use execute=false to roll back the conversation only)",
        );
      }
      // 会话绑定书（缺省 activeBookId 补全源）。derive 对损坏/简化 transcript
      // 会抛 schema 校验错（1763 同族纪律：损坏数据降级不炸端点）——失败按
      // 无绑定书处理（工具 args 缺 bookId 时逐条 no-active-book 备案）。
      const session = await deriveBookSessionFromTranscript(root, sessionId).catch(() => null);
      const sessionBookId = session?.bookId ?? null;
      // 白名单章编辑工具（章版本链底座覆盖面）：replace/patch——每次执行
      // 恰插一档「改前内容」；其余写工具（delete 走 .trash 复合回滚、
      // write_truth_file 真值文件无版本链、import 新增章无改前版等）逐条
      // 降级备案，不猜不执行。
      const chapterEditTools = new Set(["replace_chapter_text", "patch_chapter_text"]);
      const perChapter = new Map<string, { bookId: string; chapterNumber: number; editCount: number }>();
      const unrestorable = new Map<string, { tool: string; reason: string; count: number }>();
      const bump = (tool: string, reason: string) => {
        const key = `${tool}:${reason}`;
        const found = unrestorable.get(key);
        if (found) found.count += 1;
        else unrestorable.set(key, { tool, reason, count: 1 });
      };
      for (const message of messages.slice(plan.keepMessageCount)) {
        // 1766 合流：透传后 toolExecutions 可为损坏形态（非数组/元素非对象/
        // tool 非字符串）——与 Rust as_array/get("tool")/as_str 守卫同构，
        // 跳过不抛不计备案（无记录≠未知工具，1763 契约）。
        const executions = Array.isArray(message.toolExecutions) ? message.toolExecutions : [];
        for (const execution of executions) {
          const tool = (execution as { tool?: unknown } | null | undefined)?.tool;
          if (typeof tool !== "string") continue;
          const kind = mutationKindOf(tool);
          if (kind === null || kind === "ReadOnly") continue;
          if (!chapterEditTools.has(tool)) {
            bump(tool, "no-version-chain");
            continue;
          }
          const args = (execution as { args?: unknown }).args as { chapterNumber?: unknown; bookId?: unknown } | undefined;
          const chapterNumber = args?.chapterNumber;
          if (typeof chapterNumber !== "number" || !Number.isInteger(chapterNumber) || chapterNumber < 1) {
            bump(tool, "unresolvable-chapter");
            continue;
          }
          const bookId = typeof args?.bookId === "string" && args.bookId.length > 0 ? args.bookId : sessionBookId;
          if (!bookId) {
            bump(tool, "no-active-book");
            continue;
          }
          const key = `${bookId}:${chapterNumber}`;
          const entry = perChapter.get(key) ?? { bookId, chapterNumber, editCount: 0 };
          entry.editCount += 1;
          perChapter.set(key, entry);
        }
      }
      const state = new StateManager(root);
      const chains: Record<string, ReadonlyArray<{ id: string }>> = {};
      for (const entry of perChapter.values()) {
        const versions = await listChapterVersions(state.bookDir(entry.bookId), entry.chapterNumber);
        chains[chapterVersionChainKey(entry.bookId, entry.chapterNumber)] = versions.map((version) => ({
          id: version.id,
        }));
      }
      const restorePlan = turnRollbackRestorePlan({ editedChapters: [...perChapter.values()], chains });
      let restored = 0;
      for (const action of restorePlan.actions) {
        if (action.action !== "restore") {
          fileActions.push({ ...action });
          continue;
        }
        const bookDir = state.bookDir(action.bookId);
        const chaptersDir = join(bookDir, "chapters");
        const entries = await readdir(chaptersDir).catch(() => [] as string[]);
        const chapterFile = findChapterFileByNumber(entries, action.chapterNumber);
        if (!chapterFile) {
          fileActions.push({
            bookId: action.bookId,
            chapterNumber: action.chapterNumber,
            action: "skip",
            reason: "chapter-file-missing",
          });
          continue;
        }
        const content = await readChapterVersion(bookDir, action.chapterNumber, action.versionId!);
        // R61 互不干扰：直接写回章文件本体——不 archiveChapterVersion（链
        // 长不变是 R61「最近一笔 structure 永不清除」判定面前提），不碰
        // structure-ops / chapters/.trash / story/snapshots。
        await writeTextAtomic(join(chaptersDir, chapterFile), content);
        restored += 1;
        fileActions.push({
          bookId: action.bookId,
          chapterNumber: action.chapterNumber,
          action: "restore",
          versionId: action.versionId,
          path: `works/${action.bookId}/source/chapters/${chapterFile}`,
        });
      }
      unrestorableMutations = [...unrestorable.values()];
      filesRolledBack = restored;
    }

    // 会话回退 = branch 到该轮锚的活跃链前驱（该轮及其后事件全部弃链，
    // append-only 可再切回）；锚即链根 = resetLeaf（null）——物理 seq-1 在
    // 回退续写过的会话上是 branch_moved 元事件，branch 到它 = 活跃链整体
    // 清空（1766 号 P0）。
    const anchor = turnAnchors[turnIndex]!;
    const rawToSeq = anchor.chainPos > 0 ? events[anchor.chainPos - 1]!.seq : null;
    let branch: Awaited<ReturnType<typeof branchBookSession>>;
    try {
      branch = await branchBookSession(root, sessionId, rawToSeq);
    } catch (error) {
      if (error instanceof BranchTargetNotFoundError) {
        throw new ApiError(400, "INVALID_BRANCH_TARGET", error.message);
      }
      throw error;
    }
    if (!branch) return c.json({ error: "Session not found" }, 404);
    return c.json({
      ok: true,
      head: branch.head,
      branchCount: branch.branchCount,
      rolledBackTurns: turnAnchors.length - turnIndex,
      touchedFiles: plan.touchedFiles,
      hasMutatingTools: plan.hasMutatingTools,
      hasUnknownMutation: plan.hasUnknownMutation,
      filesRolledBack,
      ...(execute
        ? { fileActions, unrestorableMutations }
        : { filesNote: "文件字节面还原未执行（execute 未开启）；本响应仅列出受影响改动。" }),
    });
  });

  app.use("/api/v1/agent", async (c, next) => {
    if (c.req.method !== "POST") return next();
    const rawBody = await c.req.json().catch(() => ({}));
    const body = rawBody && typeof rawBody === "object" && !Array.isArray(rawBody)
      ? (rawBody as Record<string, unknown>)
      : {};
    const sessionId = typeof body.sessionId === "string" ? body.sessionId : "";
    const confirmed = isConfirmedProductionAction(
      normalizeStudioActionSource(body.actionSource),
      normalizeStudioRequestedIntent(body.requestedIntent),
    );
    if (!sessionId || confirmed) return next();
    const previous = chatRequests.get(sessionId);
    if (previous?.snapshot.status === "running") return c.json({
      // 1004 号：错误协议面以 EN 为基准（对齐 2509/5449/6733 族惯例），zh 展示由
      // error-copy 本地化映射承接（use-api/runtime 统一入口）。
      error: { code: "CHAT_REQUEST_ALREADY_RUNNING", message: "This session is still running. Wait for it to finish or stop it first." },
      chatRequest: previous.snapshot,
    }, 409);
    const request: NonNullable<ReturnType<typeof chatRequests.get>> = {
      snapshot: {
        sessionId,
        requestId: typeof body.clientRequestId === "string" && body.clientRequestId.trim()
          ? body.clientRequestId.trim().slice(0, 128) : randomUUID(),
        startedAt: Date.now(),
        status: "running" as "running" | "completed" | "failed" | "cancelled",
      },
      controller: new AbortController(),
    };
    chatRequests.set(sessionId, request);
    if (body.retryOfRequestId !== undefined) {
      try {
        const saved = previous?.snapshot ?? await chatRequestStore.load(sessionId);
        const interrupted = !previous && saved?.status === 'running';
        const bodyPlayChoice =
          body.actionPayload && typeof body.actionPayload === "object" && !Array.isArray(body.actionPayload)
            ? (body.actionPayload as { playChoice?: ActionPayload["playChoice"] }).playChoice
            : undefined;
        if (!saved || typeof body.retryOfRequestId !== 'string' || saved.requestId !== body.retryOfRequestId
          || (saved.status !== 'failed' && !interrupted) || saved.retry?.text !== body.instruction
          || !samePlayChoice(saved.retry?.options?.actionPayload?.playChoice, bodyPlayChoice)) {
          throw new ApiError(409, 'CHAT_RETRY_CONFLICT', 'The failed submission no longer matches this retry. Reload the saved request.');
        }
        if (saved.baselineWork === undefined) throw new ApiError(409, 'CHAT_RETRY_BASELINE_UNAVAILABLE', 'The original revision inventory is unavailable for this older request. Send a new instruction against the current version.');
        request.snapshot = { ...request.snapshot, baselineWork: saved.baselineWork, deliveryState:saved.deliveryState };
      } catch (error) {
        if (previous) chatRequests.set(sessionId, previous); else chatRequests.delete(sessionId);
        throw error;
      }
    }
    try {
      await chatRequestStore.save(request.snapshot);
      await next();
    } finally {
      const response = await c.res.clone().json().catch(() => null) as { error?: string | { code?: string; message?: string }; completionStatus?: StudioCompletionStatus; blockedEpisode?: StudioChatRequestSnapshot["blockedEpisode"] } | null;
      const failure = response?.error;
      const error = failure ? {
        code: typeof failure === "object" ? failure.code ?? "CHAT_REQUEST_FAILED" : "CHAT_REQUEST_FAILED",
        message: typeof failure === "string" ? failure : failure.message ?? "The request failed.",
      } : c.res.status >= 400 ? { code: "CHAT_REQUEST_FAILED", message: `Request failed (HTTP ${c.res.status}).` } : undefined;
      const { toolExecutions: _completedTools, ...identity } = request.snapshot;
      request.snapshot = { ...identity,
        status: request.controller.signal.aborted ? "cancelled" : error ? "failed" : "completed",
        completedAt: Date.now(),
        error,
        completionStatus: response?.completionStatus,
        ...(response?.blockedEpisode ? { blockedEpisode: response.blockedEpisode } : {}),
      };
      if (request.snapshot.status !== "failed") request.snapshot = { ...request.snapshot, retry: undefined };
      if (!deletedSessionIds.has(sessionId)) await chatRequestStore.save(request.snapshot);
      broadcast("request:snapshot", request.snapshot);
      // 985 号：终态即逐出（live=在飞 only）——快照已落盘（上一行 save），全
      // 部读面已核兜底安全：loadChatRequest 先 live 后磁盘双检、retry previous
      // 走 `previous?.snapshot ?? store.load`、abort/busy 只关心在飞条目。守卫
      // 防 retry 校验失败恢复形（previous 已 restore，map 指向≠request）误删。
      // 此前每会话终态条目永久滞留=长驻进程无界（984 号 Rust 同族镜像）。
      if (chatRequests.get(sessionId) === request) chatRequests.delete(sessionId);
    }
  });

  app.post("/api/v1/agent", async (c) => {
    const rawAgentBody = await c.req.json().catch(() => null);
    const parsedAgentBody = (
      rawAgentBody && typeof rawAgentBody === "object" && !Array.isArray(rawAgentBody)
        ? rawAgentBody
        : {}
    ) as {
      instruction?: unknown;
      activeBookId?: string;
      sessionId?: string;
      clientRequestId?: unknown;
      retryOfRequestId?: unknown;
      sessionKind?: string;
      profileId?: string;
      workId?: string | null;
      actionSource?: string;
      requestedIntent?: string;
      actionPayload?: unknown;
      requestedSkills?: unknown;
      disabledSkills?: unknown;
      attachments?: unknown;
      playMode?: string;
      pageContext?: unknown;
      model?: string;
      service?: string;
    };
    const {
      instruction: rawInstruction,
      activeBookId,
      sessionId: reqSessionId,
      clientRequestId: reqClientRequestId,
      retryOfRequestId: reqRetryOfRequestId,
      sessionKind: reqSessionKind,
      profileId: reqProfileId,
      workId: reqWorkId,
      actionSource: reqActionSource,
      requestedIntent: reqRequestedIntent,
      actionPayload: reqActionPayload,
      requestedSkills: reqRequestedSkills,
      disabledSkills: reqDisabledSkills,
      attachments: reqAttachments,
      playMode: reqPlayMode,
      pageContext: reqPageContext,
      model: reqModel,
      service: reqService,
    } = parsedAgentBody;
    const instruction = typeof rawInstruction === "string" ? rawInstruction : "";
    const sessionId = typeof reqSessionId === "string" ? reqSessionId : undefined;
    if (!instruction.trim()) {
      return c.json({ error: "No instruction provided" }, 400);
    }
    if (!sessionId?.trim()) {
      throw new ApiError(400, "SESSION_ID_REQUIRED", "sessionId is required");
    }
    const sourceRequestId = typeof reqClientRequestId === "string" && reqClientRequestId.trim()
      ? reqClientRequestId.trim().slice(0, 128)
      : undefined;
    const language = await currentProjectLanguage();
    if (reqModel && !isTextChatModelId(reqModel)) {
      const message = nonTextModelMessage(reqModel, language);
      return c.json({ error: message, response: message }, 400);
    }

    const actionSource = normalizeStudioActionSource(reqActionSource);
    const requestedIntent = normalizeStudioRequestedIntent(reqRequestedIntent);
    const actionPayload = normalizeStudioActionPayload(reqActionPayload);
    if (actionPayload?.playChoice && (actionSource !== "button" || requestedIntent || Object.keys(actionPayload).length !== 1)) {
      throw new ApiError(400, "PLAY_CHOICE_SCOPE_INVALID", "A scene choice supports one button action.");
    }
    const requestedSkills = normalizeStudioSkillIdList(reqRequestedSkills, "requestedSkills");
    const disabledSkills = normalizeStudioSkillIdList(reqDisabledSkills, "disabledSkills");
    const pageContext = normalizeStudioPageContext(reqPageContext);
    const attachments = await normalizeAgentAttachments(root, sessionId, reqAttachments);
    const playMode = normalizeStudioPlayMode(reqPlayMode);

    broadcast("agent:start", { instruction, activeBookId, sessionId, actionSource, requestedIntent, requestedSkills, attachments: attachments.length });
    const collectedToolExecs: CollectedToolExec[] = [];
    const chatRequest = requestedIntent && isConfirmedProductionAction(actionSource, requestedIntent)
      ? undefined : chatRequests.get(sessionId);
    if (chatRequest?.snapshot.status === "running") {
      chatRequest.snapshot = { ...chatRequest.snapshot, toolExecutions: collectedToolExecs };
    }

    try {
      // Load config + create LLM client (pipeline created after model resolution)
      const config = await loadCurrentProjectConfig({ requireApiKey: false });
      const client = createLLMClient(config.llm);

      const loadedBookSession = await loadBookSession(root, sessionId);
      if (!loadedBookSession) {
        throw new ApiError(404, "SESSION_NOT_FOUND", `Session not found: ${sessionId}`);
      }
      let bookSession = loadedBookSession;
      const publishExecutionTarget = (session: typeof bookSession) => {
        const previousWorkId = bookSession.workId ?? bookSession.bookId;
        bookSession = session;
        broadcast("session:target", { ...workSessionResponseMetadata(session), previousWorkId });
      };
      const requestedActiveBookId = normalizeApiBookId(activeBookId, "activeBookId");
      const persistedBookId = normalizeApiBookId(bookSession.bookId, "session.bookId");
      if (
        requestedActiveBookId
        && persistedBookId
        && persistedBookId !== requestedActiveBookId
      ) {
        return c.json({ error: { code: "SESSION_BOOK_MISMATCH", message: `Session ${bookSession.sessionId} is bound to ${persistedBookId}, not ${requestedActiveBookId}` },
          session: workSessionResponseMetadata(bookSession) }, 409);
      }
      const agentBookId = requestedActiveBookId ?? persistedBookId;
      const sessionKind = normalizeStudioSessionKind(
        reqSessionKind,
        bookSession.sessionKind ?? (agentBookId ? "book" : "chat"),
      );
      const surfaceBinding = resolveSessionHarnessBinding({
        sessionKind,
        bookId: agentBookId,
        sessionId: bookSession.sessionId,
      });
      const requestedWorkId = reqWorkId === null
        ? null
        : typeof reqWorkId === "string" && reqWorkId.trim()
          ? normalizeApiBookId(reqWorkId, "workId")
          : undefined;
      const persistedWorkId = bookSession.workId ?? bookSession.bookId;
      if (persistedWorkId && ((requestedWorkId !== undefined && requestedWorkId !== persistedWorkId)
        || (requestedActiveBookId && requestedActiveBookId !== persistedWorkId))) {
        return c.json({ error: { code: "SESSION_TARGET_CONFLICT", message: "This session has a different saved execution target." },
          session: workSessionResponseMetadata(bookSession) }, 409);
      }
      const candidateWorkId = reqWorkId === null
        ? null
        : requestedWorkId ?? bookSession.workId ?? surfaceBinding.workId;
      const boundWork = candidateWorkId
        ? await loadWorkIfExists(root, candidateWorkId)
        : null;
      if (candidateWorkId && !boundWork && sessionKind !== "play") {
        throw new ApiError(404, "WORK_NOT_FOUND", `Work not found: ${candidateWorkId}`);
      }
      const requestedProfileId = typeof reqProfileId === "string" && reqProfileId.trim()
        ? reqProfileId.trim()
        : undefined;
      if (boundWork && requestedProfileId && boundWork.profileId !== requestedProfileId) {
        return c.json({ error: { code: "WORK_PROFILE_MISMATCH", message: `Work ${boundWork.id} uses ${boundWork.profileId}, not ${requestedProfileId}` },
          session: workSessionResponseMetadata(bookSession) }, 409);
      }
      const profileId = boundWork?.profileId ?? requestedProfileId ?? bookSession.profileId ?? surfaceBinding.profileId;
      const workId = boundWork?.id ?? candidateWorkId;
      if (chatRequest) {
        // Keep the actual submission, including attachments and selected Skills;
        // reconstructing it from displayed prose loses these execution inputs.
        const retryAttachments: ChatAttachmentPayload[] = attachments.map((attachment, index) => ({
          id: attachment.id, filename: attachment.filename, mediaType: attachment.mimeType,
          size: attachment.size, dataUrl: (reqAttachments as Array<{ dataUrl: string }>)[index]!.dataUrl,
        }));
        chatRequest.snapshot = { ...chatRequest.snapshot,
          baselineWork: chatRequest.snapshot.baselineWork === undefined ? boundWork : chatRequest.snapshot.baselineWork,
          retry: { text: instruction, options: {
          retryOfRequestId: chatRequest.snapshot.requestId,
          activeBookId: agentBookId ?? undefined, sessionKind, profileId, workId,
          actionSource, requestedIntent, actionPayload, requestedSkills, disabledSkills,
          attachments: retryAttachments, playMode,
        } } };
        await chatRequestStore.save(chatRequest.snapshot);
      }
      const modelOverride = typeof reqModel === "string" && reqModel.trim()
        ? reqModel.trim()
        : bookSession.modelOverride;
      const serviceOverride = typeof reqService === "string" && reqService.trim() ? reqService.trim() : bookSession.serviceOverride;
      createBuiltInWorkProfileRegistry(root).require(profileId);
      if (
        bookSession.sessionKind !== sessionKind
        || (playMode && bookSession.playMode !== playMode)
        || bookSession.profileId !== profileId
        || bookSession.workId !== workId
        || bookSession.modelOverride !== modelOverride
        || bookSession.serviceOverride !== serviceOverride
      ) {
        const updatedSession = await createAndPersistBookSession(
          root,
          bookSession.bookId,
          bookSession.sessionId,
          sessionKind,
          { ...(playMode ? { playMode } : {}), profileId, workId, ...(modelOverride ? { modelOverride } : {}), ...(serviceOverride ? { serviceOverride } : {}) },
        );
        bookSession = updatedSession;
      }
      let activeBookConfig: { readonly language?: string } | null = null;
      if (boundWork && boundWork.profileId !== "longform-novel") {
        activeBookConfig = { language: boundWork.language };
      } else if (agentBookId && sessionKind !== "interactive-film-authoring") {
        try {
          activeBookConfig = await state.loadBookConfig(agentBookId);
        } catch {
          if (boundWork) activeBookConfig = { language: boundWork.language };
          else throw new ApiError(404, "BOOK_NOT_FOUND", `Book not found: ${agentBookId}`);
        }
      }
      const configLanguage = config.language === "en" ? "en" : "zh";
      const bookLanguage = activeBookConfig?.language === "en" ? "en" : activeBookConfig?.language === "zh" ? "zh" : undefined;
      const requestedLanguage = actionPayload?.shortRun?.language ?? actionPayload?.createBook?.language;
      const surfaceLanguage = agentBookId
        ? (bookLanguage ?? configLanguage)
        : (requestedLanguage ?? configLanguage);
      const streamSessionId = loadedBookSession.sessionId;
      const titleBeforeRun = bookSession.title;
      let sessionTitleBroadcasted = false;
      const refreshBookSessionFromTranscript = async (): Promise<void> => {
        // 会话已删除：磁盘上没有 transcript 可刷，也不该再广播它的标题。
        if (deletedSessionIds.has(bookSession.sessionId)) return;
        const refreshed = await loadBookSession(root, bookSession.sessionId);
        if (refreshed) {
          bookSession = refreshed;
        }
        if (!sessionTitleBroadcasted && titleBeforeRun === null && bookSession.title) {
          broadcast("session:title", { sessionId: bookSession.sessionId, title: bookSession.title });
          sessionTitleBroadcasted = true;
        }
      };

      // Resolve model — multi-service resolution
      let resolvedModel: ResolvedModel["model"] | undefined;
      let resolvedApiKey: string | undefined;
      // 所选服务与它配置的「随机性」：交互聊天按它发 temperature（没配置就不发）。
      let resolvedService: string | undefined;
      let resolvedTemperature: number | undefined;

      if (reqService && reqModel) {
        // 1. Frontend explicitly selected a service+model — fail loudly if no key
        try {
          const configuredEntry = await resolveConfiguredServiceEntry(root, reqService);
          const resolved = await resolveServiceModel(
            reqService,
            reqModel,
            root,
            await resolveConfiguredServiceBaseUrl(root, reqService),
            configuredEntry?.apiFormat,
          );
          resolvedModel = resolved.model;
          resolvedApiKey = resolved.apiKey;
          resolvedService = reqService;
          resolvedTemperature = typeof configuredEntry?.temperature === "number" ? configuredEntry.temperature : undefined;
        } catch (e: unknown) {
          if (e instanceof ServiceApiKeyNotFoundError) {
            return c.json({
              error: pick(language, `请先为 ${reqService} 配置 API Key`, `Configure an API Key for ${reqService} first`),
              response: pick(
                language,
                `请先在模型配置中为 ${reqService} 填写 API Key，然后再试。`,
                `Fill in an API Key for ${reqService} in the model settings, then try again.`,
              ),
            }, 400);
          }
          throw e;
        }
      }

      if (!resolvedModel) {
        // 2. Try defaultModel from new config format
        const rawConfig = config.llm as unknown as Record<string, unknown>;
        const defaultModel = rawConfig.defaultModel as string | undefined;
        const servicesArr = normalizeServiceConfig(rawConfig.services);
        const firstService = servicesArr[0];
        if (firstService?.service && defaultModel && isTextChatModelId(defaultModel)) {
          try {
            const resolved = await resolveServiceModel(
              serviceConfigKey(firstService),
              defaultModel,
              root,
              firstService.baseUrl,
              firstService.apiFormat,
            );
            resolvedModel = resolved.model;
            resolvedApiKey = resolved.apiKey;
            resolvedService = serviceConfigKey(firstService);
            resolvedTemperature = typeof firstService.temperature === "number" ? firstService.temperature : undefined;
          } catch { /* fall through */ }
        }
      }

      if (!resolvedModel) {
        // 3. Try first connected service from secrets
        const secrets = await loadSecrets(root);
        for (const [svcName, svcData] of Object.entries(secrets.services)) {
          if (svcData?.apiKey) {
            try {
              const models = await listModelsForService(svcName, svcData.apiKey);
              const textModels = filterTextChatModels(models);
              if (textModels.length > 0) {
                const configuredEntry = await resolveConfiguredServiceEntry(root, svcName);
                const resolved = await resolveServiceModel(
                  svcName,
                  textModels[0].id,
                  root,
                  await resolveConfiguredServiceBaseUrl(root, svcName),
                  configuredEntry?.apiFormat,
                );
                resolvedModel = resolved.model;
                resolvedApiKey = resolved.apiKey;
                resolvedService = svcName;
                resolvedTemperature = typeof configuredEntry?.temperature === "number" ? configuredEntry.temperature : undefined;
                break;
              }
            } catch { /* try next */ }
          }
        }
      }

      if (!resolvedModel) {
        // 4. Use the already resolved effective project client.
        resolvedModel = client._piModel
          ? client._piModel
          : { provider: config.llm.provider ?? "anthropic", modelId: config.llm.model } as any;
        resolvedApiKey = client._apiKey;
        resolvedService = client.service;
        resolvedTemperature = config.llm.temperature;
      }

      const model = resolvedModel!;
      // 交互聊天的「随机性」：所选服务项配置了就发，没配置就不发（模型默认）；
      // 模型卡标了固定温度的（kimi-k2.5 系列只接受 1）按卡钳制。此前交互聊天
      // 从不带 temperature——界面上的这项设置对聊天不生效。
      const chatTemperature = clampTemperatureForModel(resolvedService, model.id, resolvedTemperature);
      const agentApiKey = resolvedApiKey;
      const configuredEntry = reqService ? await resolveConfiguredServiceEntry(root, reqService) : undefined;

      // Create pipeline with the frontend-selected model for capability workers.
      // Don't spread config.llm — its baseUrl/provider belong to the old service.
      // Let createLLMClient resolve baseUrl from the service preset.
      const pipelineClient = (reqService && reqModel && resolvedModel)
        ? createLLMClient({
            ...config.llm,
            service: configuredEntry?.service ?? reqService,
            model: reqModel,
            apiKey: resolvedApiKey ?? "",
            ...(configuredEntry?.apiFormat ? { apiFormat: configuredEntry.apiFormat } : {}),
            ...(configuredEntry?.stream !== undefined ? { stream: configuredEntry.stream } : {}),
            baseUrl: configuredEntry?.baseUrl ?? "",
          } as any)
        : client;
      // Only a structured action request can start a production task. Free text
      // always stays in the Pi agent loop; the host never infers intent from prose.
      const confirmedIntent = requestedIntent && isConfirmedProductionAction(actionSource, requestedIntent)
        ? requestedIntent
        : undefined;
      // 任务的 execution id 在构建 pipeline 之前生成并传入 executionIdForSSE：
      // 该 pipeline 广播的进度事件（log / llm:progress / context:compression）
      // 由此带上任务 id。同会话并行聊天轮的 pipeline 是另一次请求单独构建的、
      // 不带这个 id，前端才能把任务日志与聊天轮工具日志分开归属。
      const confirmedTaskId = confirmedIntent ? `direct-${confirmedIntent}-${randomUUID()}` : undefined;

      // R109/1796 号：任务层信号账本——确认任务的进度/日志/压缩与本轮
      // draft/thinking 增量喂入；错误终态产出 diagnostics（进 exec 快照与
      // agent:error 载荷）。聊天轮（无确认意图）不喂。
      const taskTracker = new TaskSignalTracker();
      const confirmedTaskActive = Boolean(confirmedIntent && confirmedTaskId);

      const pipeline = new PipelineRunner(await buildPipelineConfig({
        client: pipelineClient,
        model: reqModel ?? config.llm.model,
        currentConfig: config,
        sessionIdForSSE: bookSession.sessionId,
        bookIdForSettings: activeBookId ?? undefined,
        ...(confirmedTaskId ? { executionIdForSSE: confirmedTaskId } : {}),
        taskSignalTap: confirmedTaskActive
          ? (signal) => feedTaskSignal(taskTracker, signal)
          : undefined,
      }));

      if (confirmedIntent && confirmedTaskId) {
        const productionTaskBusyResponse = () => {
          const message = pick(
            surfaceLanguage,
            "当前会话已有一个生产任务在运行，请等它完成，或先用停止按钮结束它，再发起新任务。",
            "A production task is already running in this session. Wait for it to finish, or stop it first, then start a new task.",
          );
          return c.json({
            error: { code: "PRODUCTION_TASK_ALREADY_RUNNING", message },
            response: message,
          }, 409);
        };

        // task-store 每会话只有一个任务快照，不支持并发生产任务。
        // 名额必须在任何 await 之前同步预留：并发的第二个确认请求在这里 409，
        // 不会与第一个请求一起通过后面的快照检查（check-then-act 竞态）。
        // 预留键固定为此刻的 sessionId：后面 bookSession 可能因建书迁移被重新
        // 赋值，finally 释放的必须是当初预留的那个键。
        const reservedSessionId = bookSession.sessionId;
        if (reservedProductionSessions.has(reservedSessionId)) {
          return productionTaskBusyResponse();
        }
        reservedProductionSessions.set(reservedSessionId, confirmedTaskId);

        const taskId = confirmedTaskId;
        const taskController = new AbortController();
        activeConfirmedTasks.set(taskId, taskController);
        let pendingBookId: string | null = null;
        try {
          // 预留成功后再走快照检查：本进程的任务都会占预留名额，这里防的是
          // 旧进程遗留的运行中快照（loadReconciledTaskSnapshot 会把它对账成
          // 终态）等边界情况，保证不覆盖一个仍被认为在运行的任务。
          const runningTask = await findActiveRunningTask(bookSession.sessionId);
          if (runningTask) {
            return productionTaskBusyResponse();
          }

          pendingBookId = confirmedIntent === "create_book" && actionPayload?.createBook?.title
            ? deriveBookIdFromTitle(actionPayload.createBook.title)
            : null;
          if (pendingBookId) {
            setBookCreateStatus(pendingBookId, { status: "creating" });
            broadcast("book:creating", {
              bookId: pendingBookId,
              title: actionPayload?.createBook?.title ?? pendingBookId,
              sessionId: streamSessionId,
            });
          }

          // 任务开始前先把用户指令作为 user 消息写进 transcript：任务运行期间
          // 刷新页面时，用户气泡能从 transcript 恢复；并行聊天随后写入的消息
          // 也会按真实时间排在指令之后。完成/失败路径只追加助手工具消息
          //（instruction 传空字符串），指令不会写第二遍。
          const originalInstruction = confirmedRequestInstruction(
            await readTranscriptEvents(root, bookSession.sessionId), confirmedIntent, instruction,
          );
          await appendSessionMessagesUnlessDeleted(root, bookSession.sessionId, [{
            role: "user",
            content: instruction,
            timestamp: Date.now(),
          }], instruction, { sessionKind });

          const confirmedOutcome = await executeConfirmedProductionAction({
            pipeline,
            root,
            sessionId: bookSession.sessionId,
            bookId: agentBookId,
            streamSessionId,
            instruction,
            requestedIntent: confirmedIntent,
            actionPayload,
            requestedSkills,
            disabledSkills,
            language: surfaceLanguage,
            taskId,
            sourceRequestId,
            signal: taskController.signal,
            getNextChapterNumber: (bookId) => state.getNextChapterNumber(bookId),
            onTaskChange: (taskExec) => persistConfirmedTask(
              bookSession.sessionId,
              confirmedIntent,
              taskExec,
              sourceRequestId,
            ),
            ...(playMode ? { playMode } : {}),
          });
          const exec = confirmedOutcome.execution;
          // R109/1796 号：管线运行期信号时刻并入 exec（此后增量/工具事件随手续写）。
          exec.lastSignalAt = taskTracker.lastSignalAt() ?? Date.now();

          let createdBookId: string | null = null;
          if (exec.status === "completed") {
            createdBookId = resolveCreatedBookIdFromToolExecs([exec]);
            if (createdBookId) {
              if (!await completeBookExists(join(workDirectory(root, createdBookId), "source"))) {
                const message = pick(surfaceLanguage, "创作工具返回了建书结果，但磁盘上的书籍工件不完整。", "The creation tool returned a book result, but the on-disk book artifact is incomplete.");
                setBookCreateStatus(createdBookId, { status: "error", error: message });
                broadcast("book:error", { bookId: createdBookId, sessionId: bookSession.sessionId, error: message });
                throw new ApiError(500, "BOOK_CREATION_INCOMPLETE", message);
              }
              publishExecutionTarget(await transitionSessionToWork(root, bookSession.sessionId, bookSession.workId ?? bookSession.bookId, createdBookId));
              const book = await loadStudioBookListSummary(state, createdBookId);
              bookCreateStatus.delete(createdBookId);
              broadcast("book:created", {
                bookId: createdBookId,
                sessionId: bookSession.sessionId,
                ...(book ? { book } : {}),
              });
            }

            if (!createdBookId) {
              const createdWorkId = resolveCreatedWorkIdFromToolExec(exec);
              if (createdWorkId) publishExecutionTarget(await transitionSessionToWork(root, bookSession.sessionId, bookSession.workId ?? bookSession.bookId, createdWorkId));
            }
          }

          const continuedToolExecs: CollectedToolExec[] = [];
          taskController.signal.throwIfAborted();
          exec.status = "running";
          exec.completedAt = undefined;
          exec.logs = [...(exec.logs ?? []), pick(surfaceLanguage, "继续完成确认请求中的剩余动作…", "Continuing the remaining confirmed request...")].slice(-80);
          await persistConfirmedTask(bookSession.sessionId, confirmedIntent, exec, sourceRequestId);
          const continuation = await runAgentSession({
            deliveryState:exec.deliveryState,
            onDeliveryStateChange:async deliveryState=>{exec.deliveryState=deliveryState;await persistConfirmedTask(bookSession.sessionId,confirmedIntent,exec,sourceRequestId);},
            onWorkTransition: publishExecutionTarget,
            signal: taskController.signal,
            model,
            apiKey: agentApiKey,
            temperature: chatTemperature,
            stream: pipelineClient.stream,
            proxyUrl: pipelineClient.proxyUrl,
            pipeline,
            projectRoot: root,
            bookId: bookSession.bookId,
            sessionKind: bookSession.sessionKind,
            profileId: bookSession.profileId ?? confirmedOutcome.binding.profileId,
            workId: bookSession.workId,
            playMode: bookSession.playMode,
            actionSource: "free-text",
            requestedSkills,
            disabledSkills,
            attachments: [],
            sessionId: bookSession.sessionId,
            language: surfaceLanguage,
            resumeAction: {
              toolCallId: exec.id,
              capabilityId: confirmedOutcome.binding.capabilityId,
              actionId: confirmedOutcome.binding.actionId,
              parameters: exec.args ?? {},
              result: confirmedOutcome.actionResult,
            },
            onContextCompression: (event) => {
              broadcast("context:compression", { sessionId: streamSessionId, ...event });
            },
            onEvent: (event) => {
              if (event.type === "message_update") {
                const update = event.assistantMessageEvent;
                if (update.type === "text_delta") {
                  broadcast("draft:delta", { sessionId: streamSessionId, text: update.delta });
                  // R109/1796 号：文本增量是可见输出信号（确认任务才有账本）。
                  if (update.delta) {
                    taskTracker.onVisibleDelta();
                    exec.lastSignalAt = Date.now();
                  }
                } else if (update.type === "thinking_delta") {
                  broadcast("thinking:delta", { sessionId: streamSessionId, text: (update as { delta?: string }).delta ?? "" });
                  if ((update as { delta?: string }).delta) {
                    taskTracker.onReasoningDelta();
                    exec.lastSignalAt = Date.now();
                  }
                } else if (update.type === "thinking_start") {
                  broadcast("thinking:start", { sessionId: streamSessionId });
                } else if (update.type === "thinking_end") {
                  broadcast("thinking:end", { sessionId: streamSessionId });
                }
              }
              if (event.type === "tool_execution_start") {
                const actionId = capabilityActionId(event.toolName);
                const toolExec: CollectedToolExec = {
                  id: event.toolCallId,
                  tool: actionId,
                  label: resolveToolLabel(actionId, undefined, surfaceLanguage),
                  status: "running",
                  args: event.args as Record<string, unknown> | undefined,
                  startedAt: Date.now(),
                };
                continuedToolExecs.push(toolExec);
                exec.logs = [...(exec.logs ?? []), `${toolExec.label}…`].slice(-80);
                // R109/1796 号：工具事件是信号——tracker 喂相位、exec 带信号时刻。
                feedTaskSignal(taskTracker, { kind: "log", message: `${toolExec.label}…` });
                exec.lastSignalAt = Date.now();
                void persistConfirmedTask(bookSession.sessionId, confirmedIntent, exec, sourceRequestId).catch(() => undefined);
                broadcast("tool:start", {
                  sessionId: streamSessionId,
                  id: event.toolCallId,
                  tool: event.toolName,
                  args: event.args,
                  stages: [],
                  background: true,
                  ...(sourceRequestId ? { sourceRequestId } : {}),
                });
              }
              if (event.type === "tool_execution_end") {
                const toolExec = continuedToolExecs.find((candidate) => candidate.id === event.toolCallId);
                if (toolExec) {
                  toolExec.status = event.isError ? "error" : "completed";
                  toolExec.completedAt = Date.now();
                  if (event.isError) toolExec.error = extractToolError(event.result);
                  else toolExec.result = summarizeToolResult(event.result);
                  toolExec.details = (event.result as { details?: unknown } | undefined)?.details;
                  exec.logs = [...(exec.logs ?? []), `${toolExec.label}: ${toolExec.status}`].slice(-80);
                  feedTaskSignal(taskTracker, { kind: "log", message: `${toolExec.label}: ${toolExec.status}` });
                  exec.lastSignalAt = Date.now();
                  void persistConfirmedTask(bookSession.sessionId, confirmedIntent, exec, sourceRequestId).catch(() => undefined);
                }
                broadcast("tool:end", {
                  sessionId: streamSessionId,
                  id: event.toolCallId,
                  tool: event.toolName,
                  result: event.result,
                  details: toolExec?.details,
                  isError: event.isError,
                  // R109/1796 号：失败工具的终态诊断（失败卡「上游 N 秒无输出后中止」）。
                  // R109/1797 号：终态原因分类（stopped/首事件超时/输出中断/error）。
                  ...(event.isError && confirmedTaskActive
                    ? { diagnostics: taskTracker.diagnostics(classifyAbortReason(extractToolError(event.result))) }
                    : {}),
                });
              }
            },
          }, originalInstruction === instruction ? instruction : `${originalInstruction}\n\nConfirmed action instruction:\n${instruction}`);
          const incomplete=Boolean(continuation.errorMessage)||!continuation.completion||continuation.completion.status==='blocked';
          exec.status = incomplete ? "error" : "completed";
          exec.completedAt = Date.now();
          exec.lastSignalAt = taskTracker.lastSignalAt() ?? exec.lastSignalAt ?? exec.completedAt;
          if (incomplete) {
            const reason=continuation.errorMessage??continuation.completion?.message??'Missing request completion evidence.';
            const message=continuation.responseText||pick(surfaceLanguage,'已完成的部分已保存；剩余交付步骤尚未完成。','Completed production is saved; the remaining requested steps are not complete.');
            exec.error=message;
            exec.logs = [
              ...(exec.logs ?? []),
              message,
            ].slice(-80);
            // R109/1796 号：错误终态 diagnostics（快照 + agent:error 载荷）。
            // R109/1797 号：终态原因分类（同上判序）。
            exec.diagnostics = taskTracker.diagnostics(
              classifyAbortReason(message),
              exec.completedAt,
            );
            exec.details = {
              ...(exec.details && typeof exec.details === "object" ? exec.details as Record<string, unknown> : {}),
              primaryExecutionStatus:'completed',continuationError:reason,
            };
            await persistConfirmedTask(bookSession.sessionId,confirmedIntent,exec,sourceRequestId);
            await refreshBookSessionFromTranscript();
            broadcast('agent:error',{instruction,activeBookId:bookSession.bookId,sessionId:bookSession.sessionId,sessionKind:bookSession.sessionKind,error:message,diagnostics:exec.diagnostics});
            return c.json({error:{code:'AGENT_TASK_INCOMPLETE',message},completionStatus:'blocked',response:message,
              ...(continuation.blockedEpisode ? {blockedEpisode:continuation.blockedEpisode} : {}),
              session:workSessionResponseMetadata(bookSession),details:{toolExecutions:[exec,...continuedToolExecs]}},continuation.errorMessage?502:422);
          }
          await persistConfirmedTask(bookSession.sessionId, confirmedIntent, exec, sourceRequestId);
          const responseText = continuation.responseText
            || exec.result
            || pick(surfaceLanguage, "已完成。", "Done.");
          const responseForUser = continuation.responseText
            ? continuation.responseText
            : hasDomainOwnedResult(exec.details) ? "" : responseText;
          await refreshBookSessionFromTranscript();
          broadcast("agent:complete", { instruction, activeBookId: bookSession.bookId, sessionId: bookSession.sessionId, sessionKind: bookSession.sessionKind });
          return c.json({
            response: responseForUser,
            completionStatus:continuation.completion?.status,
            details: { toolExecutions: [exec, ...continuedToolExecs] },
            session: {
              ...workSessionResponseMetadata(bookSession),
              ...(bookSession.bookId ? { activeBookId: bookSession.bookId } : {}),
            },
          });
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          const failure = formatAgentActionFailure(error, surfaceLanguage);
          if (pendingBookId) {
            setBookCreateStatus(pendingBookId, { status: "error", error: message });
            broadcast("book:error", { bookId: pendingBookId, sessionId: streamSessionId, error: message });
          }
          // 1669 号：需要模型的确认动作在模型调用前抛出的配置问题 → 400 同码同形
          // （确认动作不做统一前置检查——其中有不走文本模型的）。
          const confirmedConfigError = llmConfigErrorBody(error);
          if (confirmedConfigError) {
            broadcast("agent:error", { instruction, activeBookId: agentBookId, sessionId: bookSession.sessionId, sessionKind, error: confirmedConfigError.message });
            return c.json({ error: confirmedConfigError, response: confirmedConfigError.message }, 400);
          }
          if (error instanceof ApiError) {
            broadcast("agent:error", { instruction, activeBookId: agentBookId, sessionId: bookSession.sessionId, sessionKind, error: message });
            return c.json({
              error: { code: error.code, message: error.message },
              response: error.message,
            }, error.status as 400 | 401 | 403 | 404 | 409 | 413 | 415 | 422 | 429 | 500 | 502 | 503);
          }
          if (error instanceof ConfirmedActionExecutionError) {
            // 指令已在任务开始时写入 transcript，失败时同样只补助手工具消息。
            await appendSessionMessagesUnlessDeleted(root, bookSession.sessionId, [
              manualToolAssistantMessage(
                message,
                error.exec,
                configuredEntry?.service ?? reqService ?? config.llm.provider,
                reqModel ?? config.llm.model,
              ),
            ], "", manualToolAppendOptions(sessionKind, error.exec)).catch(() => undefined);
            await refreshBookSessionFromTranscript().catch(() => undefined);
          }
          broadcast("agent:error", { instruction, activeBookId: agentBookId, sessionId: bookSession.sessionId, sessionKind, error: message });
          return c.json({
            error: { code: failure.code, message: failure.message },
            response: failure.message,
          }, failure.status);
        } finally {
          activeConfirmedTasks.delete(taskId);
          reservedProductionSessions.delete(reservedSessionId);
        }
      }

      // 1669 号：模型调用前的 LLM 配置前置检查 → 400 LLM_CONFIG_ERROR（Rust 腿
      // 同码）。只守聊天轮——它必然调用模型；确认式生产动作里有不走文本模型的
      // （generate_cover 走封面服务、remove_node / connect_choice 是纯结构操作），
      // 不得被聊天模型的缺 key 误拦。免 key 端点（本地/回环）不拦。
      const chatConfigError = llmConfigErrorBody(await llmConfigProblem());
      if (chatConfigError) {
        broadcast("agent:error", { instruction, activeBookId: agentBookId, sessionId: bookSession.sessionId, sessionKind, error: chatConfigError.message });
        return c.json({ error: chatConfigError, response: chatConfigError.message }, 400);
      }

      // The surface agent should speak the user's language, not just the project default.
      // Pre-commitment surfaces (chat / play / short / book-create, no book yet) infer it
      // from the instruction; committed book/edit sessions keep the configured language.
      // Without this, an English request on a zh-default project gets Chinese replies — and
      // a Chinese play world, because play_start then infers from the rewritten premise.
      // Run pi-agent session
      // 后台生产任务与聊天并行时，把任务状态注入 agent 的系统提示词，
      // 让模型知道任务仍在运行、能回答进度、且不会重复发起同类任务；
      // 同时传 suppressProductionTools 在 host 层剔除会修改书籍/产物的
      // 生产工具（提示词只是软约束）。
      const backgroundTask = await findActiveRunningTask(bookSession.sessionId);
      const result = await runAgentSession(
        {
          signal: chatRequest?.controller.signal,
          baselineWork: chatRequest?.snapshot.baselineWork,
          deliveryState: chatRequest?.snapshot.deliveryState,
          onDeliveryStateChange: async deliveryState=>{
            if(chatRequest){chatRequest.snapshot={...chatRequest.snapshot,deliveryState};await chatRequestStore.save(chatRequest.snapshot);}
          },
          onWorkTransition: publishExecutionTarget,
          model,
          apiKey: agentApiKey,
          temperature: chatTemperature,
          stream: pipelineClient.stream,
          proxyUrl: pipelineClient.proxyUrl,
          pipeline,
          ...(backgroundTask
            ? {
                backgroundTaskContext: buildRunningTaskContextBlock(backgroundTask, surfaceLanguage),
                suppressProductionTools: true,
              }
            : {}),
          ...(pageContext ? { pageContext } : {}),
          projectRoot: root,
          bookId: agentBookId,
          sessionKind,
          profileId,
          workId,
          playMode,
          actionSource,
          requestedIntent,
          proposalAction: normalizeStudioProposalAction(bookSession.proposalAction),
          recoverIncompleteRequest: typeof reqRetryOfRequestId === 'string',
          actionPayload,
          requestedSkills,
          disabledSkills,
          attachments,
          sessionId: bookSession.sessionId,
          language: surfaceLanguage,
          onContextCompression: (event) => {
            broadcast("context:compression", {
              sessionId: streamSessionId,
              ...event,
            });
          },
          onEvent: (event) => {
            if (event.type === "message_update") {
              const ame = event.assistantMessageEvent;
              if (ame.type === "text_delta") {
                broadcast("draft:delta", { sessionId: streamSessionId, text: ame.delta });
              } else if (ame.type === "thinking_delta") {
                broadcast("thinking:delta", { sessionId: streamSessionId, text: (ame as any).delta });
              } else if (ame.type === "thinking_start") {
                broadcast("thinking:start", { sessionId: streamSessionId });
              } else if (ame.type === "thinking_end") {
                broadcast("thinking:end", { sessionId: streamSessionId });
              }
            }
            if (event.type === "tool_execution_start") {
              const toolName = capabilityActionId(event.toolName);
              const args = event.args as Record<string, unknown> | undefined;

              collectedToolExecs.push({
                id: event.toolCallId,
                tool: toolName,
                label: resolveToolLabel(toolName, undefined, language),
                status: "running",
                args,
                startedAt: Date.now(),
              });

              if (!agentBookId && toolName === "create_book") {
                const bookId = resolveCreatedBookIdFromArgs(args);
                if (bookId) {
                  const title = typeof args?.title === "string" && args.title.trim()
                    ? args.title.trim()
                    : bookId;
                  setBookCreateStatus(bookId, { status: "creating" });
                  broadcast("book:creating", { bookId, title, sessionId: streamSessionId });
                }
              }

              broadcast("tool:start", {
                sessionId: streamSessionId,
                id: event.toolCallId,
                tool: toolName,
                args,
                stages: [],
              });
            }
            if (event.type === "tool_execution_end") {
              const exec = collectedToolExecs.find(t => t.id === event.toolCallId);
              if (exec) {
                exec.status = event.isError ? "error" : "completed";
                exec.completedAt = Date.now();
                exec.stages = exec.stages?.map(s => ({ ...s, status: "completed" as const }));
                if (event.isError) exec.error = extractToolError(event.result);
                else exec.result = summarizeToolResult(event.result);
                exec.details = (event.result as { details?: unknown } | undefined)?.details;
                if (
                  event.isError &&
                  !agentBookId &&
                  exec.tool === "create_book"
                ) {
                  const bookId = resolveCreatedBookIdFromArgs(exec.args);
                  if (bookId) {
                    const error = exec.error ?? "Book creation failed";
                    setBookCreateStatus(bookId, { status: "error", error });
                    broadcast("book:error", { bookId, sessionId: streamSessionId, error });
                  }
                }
              }
              broadcast("tool:end", {
                sessionId: streamSessionId,
                id: event.toolCallId,
                tool: event.toolName,
                result: event.result,
                details: exec?.details,
                isError: event.isError,
              });
            }
          },
        },
        instruction,
      );

      // R41/564 号（713 号回收）：末轮计量快照留痕（与 Rust agent_route 同点
      // 尽力而为——观测面不阻断主链；错误路径无 result 自然缺席）。
      if (result.contextMeter) {
        storeContextMeterSnapshot(bookSession.sessionId, result.contextMeter);
      }

      bookSession = await loadBookSession(root, bookSession.sessionId) ?? bookSession;

      if (result.responseText && result.completion?.status !== "blocked") {
        const actionExecutionError = validateAgentActionExecution({
          instruction,
          agentBookId,
          requestedIntent,
          collectedToolExecs,
          language,
        });
        if (actionExecutionError) {
          return c.json({
            error: { code: "AGENT_ACTION_NOT_EXECUTED", message: actionExecutionError },
            response: actionExecutionError,
            session: workSessionResponseMetadata(bookSession),
          }, 502);
        }
      }

      let broadcastedCreatedBookId: string | null = null;
      const finalizeCreatedBook = async (): Promise<string | null> => {
        const createdBookId = resolveCreatedBookIdFromToolExecs(collectedToolExecs);
        if (!createdBookId || bookSession.workId !== createdBookId) return null;
        if (broadcastedCreatedBookId === createdBookId) return createdBookId;
        if (!await completeBookExists(join(workDirectory(root, createdBookId), "source"))) {
          const error = "Book creation artifact is incomplete on disk.";
          setBookCreateStatus(createdBookId, { status: "error", error });
          broadcast("book:error", { bookId: createdBookId, sessionId: bookSession.sessionId, error });
          throw new Error(error);
        }

        const book = await loadStudioBookListSummary(state, createdBookId);
        bookCreateStatus.delete(createdBookId);
        broadcast("book:created", {
          bookId: createdBookId,
          sessionId: bookSession.sessionId,
          ...(book ? { book } : {}),
        });
        broadcastedCreatedBookId = createdBookId;
        return createdBookId;
      };

      if (result.completion?.status === "blocked") {
        if (resolveCreatedBookIdFromToolExecs(collectedToolExecs)) await finalizeCreatedBook();
        await refreshBookSessionFromTranscript();
        return c.json({
          error: { code: "AGENT_TASK_INCOMPLETE", message: result.completion.message },
          completionStatus: result.completion.status,
          blockedEpisode: result.blockedEpisode,
          response: result.completion.message,
          session: workSessionResponseMetadata(bookSession),
          details: { toolExecutions: collectedToolExecs },
        }, 422);
      }

      if (!result.responseText) {
        if (hasSuccessfulToolExec(collectedToolExecs, "propose_action")) {
          await refreshBookSessionFromTranscript();
          broadcast("agent:complete", { instruction, activeBookId, sessionId: bookSession.sessionId, sessionKind });
          return c.json({
            response: "",
            session: {
              ...workSessionResponseMetadata(bookSession),
              ...(bookSession.bookId ? { activeBookId: bookSession.bookId } : {}),
            },
            details: { toolExecutions: collectedToolExecs },
          });
        }

        if (result.errorMessage) {
          if (resolveCreatedBookIdFromToolExecs(collectedToolExecs)) {
            await finalizeCreatedBook();
          }
          const failure = formatAgentFailure(result.errorMessage, language, "model");
          return c.json({
            error: { code: result.errorCode ?? failure.code, message: failure.message },
            response: failure.message,
            session: workSessionResponseMetadata(bookSession),
            details: { toolExecutions: collectedToolExecs },
          }, failure.status);
        }

        const actionExecutionError = validateAgentActionExecution({
          instruction,
          agentBookId,
          requestedIntent,
          collectedToolExecs,
          language,
        });
        if (actionExecutionError) {
          return c.json({
            error: { code: "AGENT_ACTION_NOT_EXECUTED", message: actionExecutionError },
            response: actionExecutionError,
          }, 502);
        }

        await refreshBookSessionFromTranscript();
        const createdBookId = await finalizeCreatedBook();
        if (requestedIntent || createdBookId || hasSuccessfulToolOwnedResponse(collectedToolExecs)) {
          const responseSessionKind = bookSession.sessionKind ?? sessionKind;
          broadcast("agent:complete", { instruction, activeBookId, sessionId: bookSession.sessionId, sessionKind: responseSessionKind });
          return c.json({
            response: "",
            session: {
              ...workSessionResponseMetadata(bookSession),
              ...(createdBookId ?? bookSession.bookId ? { activeBookId: createdBookId ?? bookSession.bookId } : {}),
            },
            details: { toolExecutions: collectedToolExecs },
          });
        }

        const emptyMessage = pick(
          language,
          "模型未返回文本内容。请检查协议类型（chat/responses）、流式开关或上游服务兼容性。",
          "The model returned no text content. Check the protocol type (chat/responses), the streaming switch, or upstream service compatibility.",
        );
        if (resolveCreatedBookIdFromToolExecs(collectedToolExecs)) {
          await finalizeCreatedBook();
        }
        return c.json({
          error: { code: "AGENT_EMPTY_RESPONSE", message: emptyMessage },
          response: emptyMessage,
        }, 502);
      }
      await refreshBookSessionFromTranscript();
      await finalizeCreatedBook();

      const responseSessionKind = bookSession.sessionKind ?? sessionKind;
      broadcast("agent:complete", { instruction, activeBookId, sessionId: bookSession.sessionId, sessionKind: responseSessionKind });

      return c.json({
        response: hasSuccessfulToolOwnedResponse(collectedToolExecs) ? "" : result.responseText,
        completionStatus: result.completion?.status,
        details: { toolExecutions: collectedToolExecs },
        session: {
          ...workSessionResponseMetadata(bookSession),
          ...(bookSession.bookId ? { activeBookId: bookSession.bookId } : {}),
        },
      });
    } catch (e) {
      if (e instanceof ApiError) {
        throw e;
      }
      if (e instanceof SessionAlreadyBoundError) {
        const boundMessage = e instanceof Error ? e.message : String(e);
        throw new ApiError(409, "SESSION_ALREADY_BOUND", boundMessage);
      }
      // 1669 号：模型调用前的 LLM 配置问题 → 400 LLM_CONFIG_ERROR（此前落
      // INKOS_ACTION_ERROR 500 信封）；response 文本照给聊天气泡。
      const llmConfigError = llmConfigErrorBody(e);
      if (llmConfigError) {
        broadcast("agent:error", { instruction, activeBookId, sessionId, sessionKind: reqSessionKind, error: llmConfigError.message });
        return c.json({ error: llmConfigError, response: llmConfigError.message }, 400);
      }
      const msg = e instanceof Error ? e.message : String(e);
      broadcast("agent:error", { instruction, activeBookId, sessionId, sessionKind: reqSessionKind, error: msg });

      const hostFailure = formatAgentFailure(e, language, "host");
      const failure = actionPayload?.playChoice && e instanceof Error && "code" in e && typeof e.code === "string"
        ? { ...hostFailure, code: e.code } : hostFailure;
      let recoveredSession: Awaited<ReturnType<typeof loadBookSession>> = null;
      try {
        recoveredSession = await recoverSessionAfterAgentFailure(root, sessionId);
      } catch {
        // Keep the original failure authoritative when best-effort session
        // recovery cannot be completed.
      }
      return c.json(
        {
          error: { code: failure.code, message: failure.message },
          response: failure.message,
          ...(recoveredSession ? {
            session: {
              ...workSessionResponseMetadata(recoveredSession),
              ...(recoveredSession.bookId ? { activeBookId: recoveredSession.bookId } : {}),
            },
          } : {}),
          ...(collectedToolExecs.length > 0 ? { details: { toolExecutions: collectedToolExecs } } : {}),
        },
        failure.status,
      );
    }
  });

  // --- Language setup ---

  app.post("/api/v1/project/language", async (c) => {
    const { language } = await c.req.json<{ language: "zh" | "en" }>();
    let existing: Record<string, unknown>;
    try {
      existing = await loadRawConfig(root);
    } catch {
      return c.json({ error: INKOS_JSON_READ_FAILED }, 500);
    }
    // 根不是对象：数组上挂键不会被序列化（此前回 200 却没存），标量 / `null` 上
    // 抛 TypeError（此前回显 V8 原话）。
    if (!isJsonObject(existing)) {
      return c.json({ error: INKOS_JSON_READ_FAILED }, 500);
    }
    existing.language = language;
    try {
      await saveRawConfig(root, existing);
    } catch {
      return c.json({ error: INKOS_JSON_SAVE_FAILED }, 500);
    }
    return c.json({ ok: true, language });
  });

  // --- Audit ---

  app.post("/api/v1/books/:id/audit/:chapter", async (c) => {
    const id = c.req.param("id");
    const chapterNum = parseInt(c.req.param("chapter"), 10);
    broadcast("audit:start", { bookId: id, chapter: chapterNum });
    try {
      const pipeline = new PipelineRunner(await buildPipelineConfig({ bookIdForSettings: id }));
      const skills = await resolveStudioProfileSkills(root, "longform-novel", { includeRecommended: true });
      const action = await executeExplicitCapabilityTool({
        projectRoot: root,
        binding: { capabilityId: "longform", actionId: "review_chapter", profileId: "longform-novel", risk: "recoverable-write" },
        tool: createReviewChapterTool(pipeline, id, { workerSkills: () => skills }),
        parameters: { bookId: id, chapterNumber: chapterNum },
        workId: id,
      });
      const result = action.data as { summary?: string; observations?: unknown[] } | undefined;
      broadcast("review:complete", { bookId: id, chapter: chapterNum, observationCount: result?.observations?.length ?? 0 });
      return c.json({ summary: result?.summary ?? action.summary, observations: result?.observations ?? [] });
    } catch (e) {
      broadcast("audit:error", { bookId: id, error: String(e) });
      return llmConfigResponse(c, e) ?? c.json({ error: String(e) }, 500);
    }
  });

  // --- Revise ---

  app.post("/api/v1/books/:id/revise/:chapter", async (c) => {
    const id = c.req.param("id");
    const chapterNum = parseInt(c.req.param("chapter"), 10);
    const body = await c.req.json<{ mode?: string; brief?: string }>();

    broadcast("revise:start", { bookId: id, chapter: chapterNum });
    try {
      const pipeline = new PipelineRunner(await buildPipelineConfig({
        externalContext: body.brief,
        bookIdForSettings: id,
      }));
      const skills = await resolveStudioProfileSkills(root, "longform-novel", { includeRecommended: true });
      const normalizedMode = body.mode ?? DEFAULT_REVISE_MODE;
      const action = await executeExplicitCapabilityTool({
        projectRoot: root,
        binding: { capabilityId: "longform", actionId: "revise_chapter", profileId: "longform-novel", risk: "recoverable-write" },
        tool: createReviseChapterTool(pipeline, id, { workerSkills: () => skills }),
        parameters: {
          instruction: body.brief?.trim() || "Revise the chapter using its current review observations.",
          bookId: id,
          chapterNumber: chapterNum,
          mode: normalizedMode,
        },
        workId: id,
      });
      broadcast("revise:complete", { bookId: id, chapter: chapterNum });
      return c.json(action.data ?? action);
    } catch (e) {
      broadcast("revise:error", { bookId: id, error: String(e) });
      return llmConfigResponse(c, e) ?? c.json({ error: String(e) }, 500);
    }
  });

  // R96 批二/1741 号 + 1744 号对账：出稿清单（整书/按卷出稿结构面——章序列+卷分组+
  // 章题）。非法 bookId 由上方 BookId 校验中间件统一拦 400 INVALID_BOOK_ID（Rust 腿
  // export_manifest 镜像同信封）；书缺失 404 与 books/:id 同文案。
  app.get("/api/v1/books/:id/export-manifest", async (c) => {
    const id = c.req.param("id");
    try {
      const book = await state.loadBookConfig(id);
      const chapters = await state.loadChapterIndex(id);
      const manifest = buildExportDraftManifest(
        book.title,
        chapters.map((ch) => ({ number: ch.number, title: ch.title, volumeId: ch.volumeId ?? null })),
        book.writing?.volumes ?? [],
      );
      return c.json(manifest);
    } catch {
      return c.json({ error: `Book "${id}" not found` }, 404);
    }
  });

  // R84 批一/1745 号：全书与分章 AI 参与度估算报告（依据既有章版本来源标签，
  // 非法 bookId 由上方 BookId 中间件统一拦 400 INVALID_BOOK_ID，书缺失 404
  // 与 books/:id 同文案；Rust books_state_routes::ai_provenance 逐键同构）。
  app.get("/api/v1/books/:id/ai-provenance", async (c) => {
    const id = c.req.param("id");
    try {
      const book = await state.loadBookConfig(id);
      const chapters = await state.loadChapterIndex(id);
      const bookDir = state.bookDir(id);
      const inputs = await Promise.all(
        chapters.map(async (ch) => {
          const versions = await listChapterVersions(bookDir, ch.number).catch(() => []);
          return {
            number: ch.number,
            title: ch.title,
            wordCount: ch.wordCount ?? 0,
            sources: versions.map((v) => v.source),
          };
        }),
      );
      return c.json(buildAiProvenanceReport(book.title, inputs));
    } catch {
      return c.json({ error: `Book "${id}" not found` }, 404);
    }
  });

  // --- Export ---

  app.get("/api/v1/books/:id/export", async (c) => {
    const id = c.req.param("id");
    const format = (c.req.query("format") ?? "txt") as string;
    // R50/1645 号：chapters CSV 勾选子集（Scrivener Compile 语义；缺省=全部）。
    const chaptersCsv = c.req.query("chapters");
    const chapterFilter = chaptersCsv
      ? chaptersCsv.split(",").map((s) => Number.parseInt(s.trim(), 10)).filter((n) => Number.isInteger(n) && n > 0)
      : undefined;
    // R50/1647 号：approvedOnly 回填（fb8c8e3e 状态机替换时 TS 侧遗失，
    // Rust 47 号移植体一直保留=同端点行为漂移；`=== "true"` 同 Rust 语义）。
    const approvedOnly = c.req.query("approvedOnly") === "true";
    // R84 批二/1749 号：可选写入生成合成内容元数据（缺省关闭，输出字节零变化）。
    const includeAiDisclosure = c.req.query("includeAiDisclosure") === "true";

    try {
      const artifact = await buildExportArtifact(state, id, {
        format: format as "txt" | "md" | "epub" | "md-zip" | "docx",
        chapterFilter,
        approvedOnly,
        includeAiDisclosure,
      });
      const responseBody = typeof artifact.payload === "string"
        ? artifact.payload
        : new Uint8Array(artifact.payload);
      const headers: Record<string, string> = {
        "Content-Type": artifact.contentType,
        "Content-Disposition": `attachment; filename="${artifact.fileName}"`,
      };
      if (artifact.companionDisclosureJson) {
        headers["X-Inkos-Ai-Disclosure"] = Buffer.from(
          artifact.companionDisclosureJson,
          "utf-8",
        ).toString("base64");
        headers["Access-Control-Expose-Headers"] =
          "Content-Disposition, X-Inkos-Ai-Disclosure";
      }
      return new Response(responseBody, { headers });
    } catch (error) {
      if (error instanceof ChapterExportSourceError) return c.json({error:error.message,code:error.code,details:error.details},409);
      return c.json({ error: "Export failed" }, 500);
    }
  });

  // --- Export to file (save to project dir) ---

  app.post("/api/v1/books/:id/export-save", async (c) => {
    const id = c.req.param("id");
    // R50/1647 号：approvedOnly 一并回填；R84 批二/1749 号：includeAiDisclosure 透传。
    const { format, chapters, approvedOnly, includeAiDisclosure } = await c.req
      .json<{
        format?: string;
        chapters?: ReadonlyArray<number>;
        approvedOnly?: boolean;
        includeAiDisclosure?: boolean;
      }>()
      .catch(
        () =>
          ({ format: "txt" }) as {
            format?: string;
            chapters?: ReadonlyArray<number>;
            approvedOnly?: boolean;
            includeAiDisclosure?: boolean;
          },
      );
    const fmt = format ?? "txt";
    // R50/1647 号：正整数过滤（GET /export `chapters` CSV 同语义；空数组=
    // 空子集——与 GET 垃圾段过滤后为空集同语义，双端对齐）。
    const chapterFilter = Array.isArray(chapters)
      ? chapters.filter((n) => Number.isInteger(n) && n > 0)
      : undefined;

    try {
      const bookDir = state.bookDir(id);
      // R50/1647 号：落盘扩展名=格式正典扩展名（md-zip→zip，对齐 GET 面
      // fileName 与 Rust ExportFormat::extension；此前 fmt 原样拼出 .md-zip）。
      const extension = fmt === "md-zip" ? "zip" : fmt === "epub" ? "epub" : fmt;
      const outputPath = join(bookDir, `${id}.${extension}`);
      const tool = createExportBookTool(state, id, { outputPath });
      const result = await executeExplicitCapabilityTool({
        projectRoot: root,
        binding: {
          capabilityId: "longform",
          actionId: "export_book",
          profileId: "longform-novel",
          risk: "recoverable-write",
        },
        tool,
        workId: id,
        parameters: {
          format: fmt,
          ...(chapterFilter ? { chapters: chapterFilter } : {}),
          ...(approvedOnly ? { approvedOnly: true } : {}),
          ...(includeAiDisclosure === true ? { includeAiDisclosure: true } : {}),
        },
      });
      const details = result.data as Readonly<Record<string, unknown>> | undefined;
      const companionDisclosurePath = details?.companionDisclosurePath as string | undefined;
      return c.json({
        ok: true,
        path: (details?.outputPath as string | undefined) ?? outputPath,
        format: fmt,
        chapters: (details?.chaptersExported as number | undefined) ?? 0,
        ...(companionDisclosurePath ? { companionDisclosurePath } : {}),
      });
    } catch (e) {
      if (e instanceof ChapterExportSourceError) return c.json({error:e.message,code:e.code,details:e.details},409);
      // 1647 号：message 裸形态（Rust export_save 返回裸错误串——此前
      // String(e) 带 "Error: " 前缀=同端点双端文案漂移，live 探针逼出）。
      return llmConfigResponse(c, e) ?? c.json({ error: e instanceof Error ? e.message : String(e) }, 500);
    }
  });

  // --- Model overrides ---

  app.get("/api/v1/project/model-overrides", async (c) => {
    const raw = JSON.parse(await readFile(join(root, "inkos.json"), "utf-8"));
    return c.json({ overrides: raw.modelOverrides ?? {} });
  });

  app.put("/api/v1/project/model-overrides", async (c) => {
    const { overrides } = await c.req.json<{ overrides: Record<string, unknown> }>();
    const raw = await loadRawConfigForObjectWrite(root);
    raw.modelOverrides = overrides;
    await saveRawConfig(root, raw);
    return c.json({ ok: true });
  });

  // --- Global default model ---

  app.get("/api/v1/project/default-model", async (c) => {
    const raw = await loadRawConfig(root);
    const llm = raw.llm && typeof raw.llm === "object" && !Array.isArray(raw.llm)
      ? raw.llm as Record<string, unknown>
      : {};
    return c.json({
      service: typeof llm.service === "string" ? llm.service : null,
      defaultModel: typeof llm.defaultModel === "string" && llm.defaultModel.trim()
        ? llm.defaultModel
        : typeof llm.model === "string" && llm.model.trim()
          ? llm.model
          : null,
    });
  });

  app.put("/api/v1/project/default-model", async (c) => {
    const body = await c.req.json<{ defaultModel?: string; service?: string }>();
    const defaultModel = typeof body.defaultModel === "string" ? body.defaultModel.trim() : "";
    if (!defaultModel) return c.json({ error: "defaultModel is required" }, 400);
    const raw = await loadRawConfigForObjectWrite(root);
    raw.llm = raw.llm && typeof raw.llm === "object" && !Array.isArray(raw.llm) ? raw.llm : {};
    const llm = raw.llm as Record<string, unknown>;
    llm.defaultModel = defaultModel;
    if (typeof body.service === "string" && body.service.trim()) {
      llm.service = body.service.trim();
    }
    appendModelToServiceCatalog(
      llm,
      typeof llm.service === "string" ? llm.service : undefined,
      defaultModel,
    );
    syncTopLevelLlmMirror(llm);
    await saveRawConfig(root, raw);
    return c.json({
      ok: true,
      service: typeof llm.service === "string" ? llm.service : null,
      defaultModel,
    });
  });

  // --- Research search provider ---

  app.get("/api/v1/project/research-search", async (c) => {
    const raw = await loadRawConfig(root);
    return c.json({ researchSearch: ResearchSearchConfigSchema.parse(raw.researchSearch ?? {}) });
  });

  app.put("/api/v1/project/research-search", async (c) => {
    const body = await c.req.json<{ researchSearch?: unknown }>();
    const researchSearch = ResearchSearchConfigSchema.parse(body.researchSearch ?? {});
    const raw = await loadRawConfigForObjectWrite(root);
    raw.researchSearch = researchSearch;
    await saveRawConfig(root, raw);
    return c.json({ ok: true, researchSearch });
  });

  // --- Notify channels ---

  app.get("/api/v1/project/notify", async (c) => {
    const raw = JSON.parse(await readFile(join(root, "inkos.json"), "utf-8"));
    return c.json({ channels: raw.notify ?? [] });
  });

  app.put("/api/v1/project/notify", async (c) => {
    const { channels } = await c.req.json<{ channels: unknown[] }>();
    const raw = await loadRawConfigForObjectWrite(root);
    raw.notify = channels;
    await saveRawConfig(root, raw);
    return c.json({ ok: true });
  });

  // --- Truth file edit ---

  app.put("/api/v1/books/:id/truth/:file{.+}", async (c) => {
    const id = c.req.param("id");
    const file = c.req.param("file");
    const bookDir = state.bookDir(id);
    const resolved = resolveTruthFilePath(bookDir, file);
    if (!resolved) {
      return c.json({ error: "Invalid truth file" }, 400);
    }
    if (RUNTIME_DIAGNOSTIC_FILE_RE.test(file)) {
      return c.json({ error: "Runtime diagnostic files are read-only" }, 400);
    }
    const { content } = await c.req.json<{ content: string }>();
    const { writeFile: writeFileFs, mkdir: mkdirFs } = await import("node:fs/promises");
    const { dirname: dirnameFs } = await import("node:path");
    await mkdirFs(dirnameFs(resolved), { recursive: true });
    await writeFileFs(resolved, content, "utf-8");
    if (file === "book_rules.md") {
      const { rm } = await import("node:fs/promises");
      await rm(join(bookDir, "story", "book_rules.json"), { force: true });
    }
    return c.json({ ok: true });
  });

  // =============================================
  // NEW ENDPOINTS — CLI parity
  // =============================================

  // --- Book Delete ---

  app.delete("/api/v1/books/:id", async (c) => {
    const id = c.req.param("id");
    try {
      // R58/1676 号：删书不硬删——整个作品目录（清单 + source/ + 导出产物）移进项目级回收站
      // `{root}/.trash/books/{id}--{ts}/`。此前只 rm 掉 source/、清单留在 works 里：书删了
      // 却还挂在「未完成初始化的作品」下。rename 失败直接报错，不降级为硬删。
      await trashBook(root, id);
      broadcast("book:deleted", { bookId: id });
      return c.json({ ok: true, bookId: id });
    } catch (e) {
      if ((e as { code?: unknown } | null)?.code === "NOT_A_BOOK") {
        return c.json({ error: e instanceof Error ? e.message : String(e) }, 400);
      }
      return llmConfigResponse(c, e) ?? c.json({ error: String(e) }, 500);
    }
  });

  // --- Trash (R60/1679 号) ---
  // 回收站是「把文件找回来」，不是撤销：目标已在原位 → 409，一个字节都不覆盖。六条路由与
  // 错误码和产品引擎 server/trash_routes.rs 同口径。书级回收站两腿共用一个目录，本腿只认
  // 自己删出来的形态（根上有 work.json，或只剩 source/ 的孤儿目录）。
  const TRASH_STATUS: Record<TrashError["code"], 400 | 404 | 409> = {
    INVALID_TRASH_REQUEST: 400,
    TRASH_ENTRY_NOT_FOUND: 404,
    TRASH_TARGET_EXISTS: 409,
  };
  // 盘上的操作失败（权限、磁盘满）两腿同码 500：Node 的系统错误都带字符串 `code`（EACCES、ENOSPC…）。
  const isSystemError = (error: unknown): error is NodeJS.ErrnoException =>
    typeof error === "object" && error !== null && typeof (error as { code?: unknown }).code === "string";
  const trashFailure = (c: Context, error: unknown): Response => {
    if (error instanceof TrashError) {
      return c.json(
        { error: { code: error.code, message: error.message, ...(error.conflicts.length > 0 ? { conflicts: error.conflicts } : {}) } },
        TRASH_STATUS[error.code],
      );
    }
    if (isSystemError(error)) {
      return c.json({ error: { code: "TRASH_IO_ERROR", message: `Trash operation failed: ${error.message}` } }, 500);
    }
    throw error;
  };
  /** 请求体必须是一个 JSON 对象；不是就按「请求不合法」处理。 */
  const trashBody = async (c: Context): Promise<Record<string, unknown>> => {
    const body: unknown = await c.req.json().catch(() => null);
    if (body === null || typeof body !== "object" || Array.isArray(body)) {
      throw new TrashError("INVALID_TRASH_REQUEST", "Expected a JSON object body");
    }
    return body as Record<string, unknown>;
  };
  const trashEntryField = (body: Record<string, unknown>): string => {
    if (typeof body.entry !== "string") throw new TrashError("INVALID_TRASH_REQUEST", "Expected { entry }");
    return body.entry;
  };
  const bookIsThere = async (id: string): Promise<boolean> => state.loadBookConfig(id).then(() => true, () => false);

  app.get("/api/v1/trash/books", async (c) => {
    try {
      return c.json({ entries: await listBookTrash(root) });
    } catch (e) {
      return trashFailure(c, e);
    }
  });

  app.post("/api/v1/trash/books/restore", async (c) => {
    try {
      const entry = trashEntryField(await trashBody(c));
      const { bookId } = await restoreBookFromTrash(root, entry);
      broadcast("book:restored", { bookId });
      return c.json({ ok: true, entry, bookId });
    } catch (e) {
      return trashFailure(c, e);
    }
  });

  app.post("/api/v1/trash/books/purge", async (c) => {
    try {
      const entry = trashEntryField(await trashBody(c));
      return c.json({ ok: true, ...(await purgeBookTrash(root, entry)) });
    } catch (e) {
      return trashFailure(c, e);
    }
  });

  app.get("/api/v1/books/:id/trash", async (c) => {
    const id = c.req.param("id");
    try {
      if (!(await bookIsThere(id))) return c.json({ error: `Book "${id}" not found` }, 404);
      return c.json({ entries: await listChapterTrash(state.bookDir(id)) });
    } catch (e) {
      return trashFailure(c, e);
    }
  });

  app.post("/api/v1/books/:id/trash/restore", async (c) => {
    const id = c.req.param("id");
    try {
      if (!(await bookIsThere(id))) return c.json({ error: `Book "${id}" not found` }, 404);
      // 找回的章文件登记进目录（目录里缺的章号才补；先写目录、后搬文件）。不补的话，进度
      // 守卫会把它判成孤儿，这本书在书架接口上就 500 了。状态与快照不动——找回的是文件，
      // 不是撤销一次回滚。
      const { restored } = await restoreChapterTrash(state.bookDir(id), await trashBody(c), (chapters) =>
        state.registerRestoredChapters(id, chapters),
      );
      return c.json({ ok: true, restored });
    } catch (e) {
      return trashFailure(c, e);
    }
  });

  app.post("/api/v1/books/:id/trash/purge", async (c) => {
    const id = c.req.param("id");
    try {
      if (!(await bookIsThere(id))) return c.json({ error: `Book "${id}" not found` }, 404);
      const { removed } = await purgeChapterTrash(state.bookDir(id), await trashBody(c));
      return c.json({ ok: true, removed });
    } catch (e) {
      return trashFailure(c, e);
    }
  });

  // --- Book Update ---

  app.put("/api/v1/books/:id", async (c) => {
    const id = c.req.param("id");
    const updates = await c.req.json<{
      chapterWordCount?: number;
      targetChapters?: number;
      status?: string;
      language?: string;
      /** R51/1654 号：number=设置、null=清除、undefined=不动（Rust 同语义）。 */
      targetWords?: number | null;
      deadline?: string | null;
      /** R118/1811 号：书名改名面——trim 后非空才生效，空串/纯空白 400。 */
      title?: string;
    }>();
    if (updates.title !== undefined && (typeof updates.title !== "string" || updates.title.trim() === "")) {
      return c.json({ error: "title must be a non-empty string" }, 400);
    }
    try {
      const book = await state.loadBookConfig(id);
      const updated = {
        ...book,
        ...(updates.chapterWordCount !== undefined ? { chapterWordCount: Number(updates.chapterWordCount) } : {}),
        ...(updates.targetChapters !== undefined ? { targetChapters: Number(updates.targetChapters) } : {}),
        ...(updates.status !== undefined ? { status: updates.status as typeof book.status } : {}),
        ...(updates.language !== undefined ? { language: updates.language as "zh" | "en" } : {}),
        ...(updates.targetWords !== undefined
          ? { targetWords: updates.targetWords === null ? undefined : Number(updates.targetWords) }
          : {}),
        ...(updates.deadline !== undefined
          ? { deadline: updates.deadline === null || updates.deadline === "" ? undefined : updates.deadline }
          : {}),
        ...(updates.title !== undefined ? { title: updates.title.trim() } : {}),
        updatedAt: new Date().toISOString(),
      };
      await state.saveBookConfig(id, updated);
      return c.json({ ok: true, book: updated });
    } catch (e) {
      return llmConfigResponse(c, e) ?? c.json({ error: String(e) }, 500);
    }
  });

  // --- Write Rewrite (specific chapter) ---

  app.post("/api/v1/books/:id/rewrite/:chapter", async (c) => {
    const id = c.req.param("id");
    const chapterNum = parseInt(c.req.param("chapter"), 10);
    const body: { brief?: string } = await c.req
      .json<{ brief?: string }>()
      .catch(() => ({}));

    broadcast("rewrite:start", { bookId: id, chapter: chapterNum });
    try {
      if (Object.prototype.hasOwnProperty.call(body, "brief")) {
        await saveChapterUserBrief(state.bookDir(id), chapterNum, body.brief ?? "");
      }
      const pipeline = new PipelineRunner(await buildPipelineConfig({
        externalContext: body.brief,
        bookIdForSettings: id,
      }));
      const skills = await resolveStudioProfileSkills(root, "longform-novel", { includeRecommended: true });
      const action = await executeExplicitCapabilityTool({
        projectRoot: root,
        binding: { capabilityId: "longform", actionId: "revise_chapter", profileId: "longform-novel", risk: "recoverable-write" },
        tool: createReviseChapterTool(pipeline, id, { workerSkills: () => skills }),
        parameters: {
          instruction: body.brief?.trim() || "Rework this chapter while preserving current Work authority.",
          bookId: id,
          chapterNumber: chapterNum,
          mode: "rework",
        },
        workId: id,
      });
      const result = action.data as { chapterNumber?: number; wordCount?: number; changed?: boolean } | undefined;
      broadcast("rewrite:complete", {
        bookId: id,
        chapterNumber: result?.chapterNumber ?? chapterNum,
        wordCount: result?.wordCount,
        changed: result?.changed,
      });
      return c.json({ status: "complete", bookId: id, chapter: chapterNum, result: action.data ?? action });
    } catch (e) {
      broadcast("rewrite:error", { bookId: id, error: String(e) });
      return llmConfigResponse(c, e) ?? c.json({ error: String(e) }, 500);
    }
  });

  app.post("/api/v1/books/:id/resync/:chapter", async (c) => {
    const id = c.req.param("id");
    const chapterNum = parseInt(c.req.param("chapter"), 10);
    const body: { brief?: string } = await c.req
      .json<{ brief?: string }>()
      .catch(() => ({}));

    try {
      const pipeline = new PipelineRunner(await buildPipelineConfig({
        externalContext: body.brief,
        bookIdForSettings: id,
      }));
      const action = await executeExplicitCapabilityTool({
        projectRoot: root,
        binding: { capabilityId: "longform", actionId: "resync_chapter_state", profileId: "longform-novel", risk: "recoverable-write" },
        tool: createResyncChapterStateTool(pipeline, id),
        parameters: { bookId: id, chapterNumber: chapterNum },
        workId: id,
      });
      // R104 批二/1807 号：状态重同步=作者确认下游派生已对齐——未处理清单
      // 对应条目自动消项（持久化；best-effort 不 fail 重同步）。
      let acknowledgedImpactNotices = 0;
      try {
        const noticePath = join(state.bookDir(id), impactNoticesRelativePath());
        const raw = await readFile(noticePath, "utf-8").catch(() => "");
        const pruned = acknowledgeImpactNotices(parseImpactNoticesFile(raw), chapterNum);
        acknowledgedImpactNotices = pruned.acknowledged;
        if (acknowledgedImpactNotices > 0) {
          await writeTextAtomic(noticePath, `${JSON.stringify(pruned.file, null, 2)}\n`);
        }
      } catch {
        // best-effort。
      }
      const payload = (action.data ?? action) as Record<string, unknown>;
      return c.json({ ...payload, acknowledgedImpactNotices });
    } catch (e) {
      return llmConfigResponse(c, e) ?? c.json({ error: String(e) }, 500);
    }
  });

  // --- Detect Stats ---

  app.get("/api/v1/books/:id/detect/stats", async (c) => {
    const id = c.req.param("id");
    try {
      const { loadDetectionHistory, analyzeDetectionInsights } = await import("@actalk/inkos-core");
      const bookDir = state.bookDir(id);
      const history = await loadDetectionHistory(bookDir);
      const insights = analyzeDetectionInsights(history);
      return c.json(insights);
    } catch (e) {
      return llmConfigResponse(c, e) ?? c.json({ error: String(e) }, 500);
    }
  });

  // --- Style Analyze ---

  app.post("/api/v1/style/analyze", async (c) => {
    const { text, sourceName, language } = await c.req.json<{ text: string; sourceName: string; language?: "zh" | "en" }>();
    if (!text?.trim()) return c.json({ error: "text is required" }, 400);

    try {
      const { compileStyleGuide } = await import("@actalk/inkos-core");
      const config = await loadCurrentProjectConfig();
      const guide = await compileStyleGuide({
        client: createLLMClient(config.llm),
        model: config.llm.model,
        projectRoot: root,
        referenceText: text,
        sourceName: sourceName ?? "unknown",
        language: language ?? (config.language === "en" ? "en" : "zh"),
      });
      return c.json({ guide });
    } catch (e) {
      return llmConfigResponse(c, e) ?? c.json({ error: String(e) }, 500);
    }
  });

  // --- Style Import to Book ---

  app.post("/api/v1/books/:id/style/import", async (c) => {
    const id = c.req.param("id");
    const { text, sourceName } = await c.req.json<{ text: string; sourceName: string }>();
    if (!text?.trim()) return c.json({ error: "text is required" }, 400);

    broadcast("style:start", { bookId: id });
    try {
      const pipeline = new PipelineRunner(await buildPipelineConfig({ bookIdForSettings: id }));
      const skills = await resolveStudioProfileSkills(root, "longform-novel", {
        extraSkillIds: ["inkos-long-story-analysis", "inkos-imitation-writing"],
      });
      const action = await executeExplicitCapabilityTool({
        projectRoot: root,
        binding: { capabilityId: "longform", actionId: "generate_style_guide", profileId: "longform-novel", risk: "recoverable-write" },
        tool: createGenerateStyleGuideTool(pipeline, id, { activeSkills: () => skills }),
        workId: id,
        parameters: { referenceText: text, sourceName: sourceName ?? "unknown" },
        signal: c.req.raw.signal,
      });
      broadcast("style:complete", { bookId: id });
      return c.json({ ok: true, result: action.data });
    } catch (e) {
      broadcast("style:error", { bookId: id, error: String(e) });
      return llmConfigResponse(c, e) ?? c.json({ error: String(e) }, 500);
    }
  });

  // --- Import Chapters ---

  app.post("/api/v1/books/:id/import/chapters", async (c) => {
    const id = c.req.param("id");
    const { text, splitRegex } = await c.req.json<{ text: string; splitRegex?: string }>();
    if (!text?.trim()) return c.json({ error: "text is required" }, 400);

    broadcast("import:start", { bookId: id, type: "chapters" });
    try {
      const pipeline = new PipelineRunner(await buildPipelineConfig());
      const skills = await resolveStudioProfileSkills(root, "longform-novel", {
        extraSkillIds: ["inkos-story-import"],
      });
      const action = await executeExplicitCapabilityTool({
        projectRoot: root,
        binding: { capabilityId: "longform", actionId: "import_chapters", profileId: "longform-novel", risk: "recoverable-write" },
        tool: createImportChaptersTool(pipeline, id, root, { defaultSkills: skills }),
        workId: id,
        parameters: { bookId: id, sourceText: text, sourceName: "Studio import", splitPattern: splitRegex },
        signal: c.req.raw.signal,
      });
      const result = action.data as { readonly importedCount: number };
      broadcast("import:complete", { bookId: id, type: "chapters", count: result.importedCount });
      return c.json(result);
    } catch (e) {
      broadcast("import:error", { bookId: id, error: String(e) });
      return llmConfigResponse(c, e) ?? c.json({ error: String(e) }, 500);
    }
  });

  // --- Import Canon ---

  app.post("/api/v1/books/:id/import/canon", async (c) => {
    const id = c.req.param("id");
    const { fromBookId } = await c.req.json<{ fromBookId: string }>();
    if (!fromBookId) return c.json({ error: "fromBookId is required" }, 400);

    broadcast("import:start", { bookId: id, type: "canon" });
    try {
      const pipeline = new PipelineRunner(await buildPipelineConfig());
      const action = await executeExplicitCapabilityTool({
        projectRoot: root,
        binding: { capabilityId: "longform", actionId: "import_canon", profileId: "longform-novel", risk: "recoverable-write" },
        tool: createImportCanonTool(pipeline, id),
        workId: id,
        parameters: { parentBookId: fromBookId },
        signal: c.req.raw.signal,
      });
      broadcast("import:complete", { bookId: id, type: "canon" });
      return c.json({ ok: true, result: action.data });
    } catch (e) {
      broadcast("import:error", { bookId: id, error: String(e) });
      return llmConfigResponse(c, e) ?? c.json({ error: String(e) }, 500);
    }
  });

  app.post("/api/v1/import/canon/upload", async (c) => {
    const body: { filename?: string; dataUrl?: string } = await c.req.json().catch(() => ({}));
    const result = await storeProjectUpload(root, body, {
      scope: "canon",
      fallbackName: "canon-source",
      maxBytes: MAX_CANON_UPLOAD_BYTES,
      errorCode: "INVALID_CANON_UPLOAD",
    });
    return c.json(result);
  });

  app.post("/api/v1/books/:id/import/canon-file", async (c) => {
    const id = c.req.param("id");
    const body: { filePath?: string; filename?: string } = await c.req.json().catch(() => ({}));
    if (!body.filePath?.trim()) return c.json({ error: "filePath is required" }, 400);

    broadcast("import:start", { bookId: id, type: "canon-file" });
    try {
      await state.loadBookConfig(id);
      const material = await ingestMaterial(root, {
        sourceKind: "file",
        filePath: body.filePath,
        filename: body.filename,
        title: body.filename?.replace(/\.[^.]+$/u, ""),
        purpose: "reference",
      });
      const sourceText = await readFile(join(root, material.markdownPath), "utf-8");
      const pipeline = new PipelineRunner(await buildPipelineConfig());
      const skills = await resolveStudioProfileSkills(root, "longform-novel", {
        extraSkillIds: ["inkos-story-import", "inkos-fanfic-writing"],
      });
      const action = await executeExplicitCapabilityTool({
        projectRoot: root,
        binding: { capabilityId: "longform", actionId: "refresh_fanfic_canon", profileId: "longform-novel", risk: "recoverable-write" },
        tool: createRefreshFanficCanonTool(pipeline, root, id, { defaultSkills: skills }),
        workId: id,
        parameters: { sourceText, sourceName: material.title, mode: "canon" },
        signal: c.req.raw.signal,
      });
      broadcast("import:complete", { bookId: id, type: "canon-file", materialId: material.id });
      return c.json({ ok: true, material, result: action.data });
    } catch (error) {
      broadcast("import:error", { bookId: id, type: "canon-file", error: String(error) });
      return llmConfigResponse(c, error) ?? c.json({ error: String(error) }, 500);
    }
  });

  // --- Fanfic Init ---

  app.post("/api/v1/fanfic/init", async (c) => {
    const body = await c.req.json<{
      title: string; sourceText: string; sourceName?: string;
      mode?: string; genre?: string; platform?: string;
      targetChapters?: number; chapterWordCount?: number; language?: string;
    }>();
    if (!body.title || !body.sourceText) {
      return c.json({ error: "title and sourceText are required" }, 400);
    }

    const now = new Date().toISOString();
    const bookId = body.title.toLowerCase().replace(/[^a-z0-9\u4e00-\u9fff]/g, "-").replace(/-+/g, "-").slice(0, 30);

    const bookConfig = {
      id: bookId,
      title: body.title,
      platform: (body.platform ?? "other") as "other",
      genre: (body.genre ?? "other") as "xuanhuan",
      status: "outlining" as const,
      targetChapters: body.targetChapters ?? 100,
      chapterWordCount: body.chapterWordCount ?? 3000,
      fanficMode: body.mode?.trim() || "canon",
      ...(body.language ? { language: body.language as "zh" | "en" } : {}),
      createdAt: now,
      updatedAt: now,
    };

    broadcast("fanfic:start", { bookId, title: body.title });
    try {
      const pipeline = new PipelineRunner(await buildPipelineConfig());
      const skills = await resolveStudioProfileSkills(root, "longform-novel", {
        extraSkillIds: ["inkos-story-import", "inkos-fanfic-writing"],
      });
      const action = await executeExplicitCapabilityTool({
        projectRoot: root,
        binding: { capabilityId: "adaptation", actionId: "fanfic_create", profileId: "workspace-default", risk: "recoverable-write" },
        tool: createFanficBookTool(pipeline, root, { defaultSkills: skills }),
        parameters: {
          title: bookConfig.title,
          sourceText: body.sourceText,
          sourceName: body.sourceName ?? "source",
          mode: body.mode ?? "canon",
          genre: bookConfig.genre,
          platform: bookConfig.platform,
          language: bookConfig.language,
          targetChapters: bookConfig.targetChapters,
          chapterWordCount: bookConfig.chapterWordCount,
        },
      });
      const createdBookId = (action.data as { bookId?: string } | undefined)?.bookId ?? bookId;
      broadcast("fanfic:complete", { bookId });
      return c.json({ ok: true, bookId: createdBookId });
    } catch (e) {
      broadcast("fanfic:error", { bookId, error: String(e) });
      return llmConfigResponse(c, e) ?? c.json({ error: String(e) }, 500);
    }
  });

  // --- Fanfic Show (read canon) ---

  app.get("/api/v1/books/:id/fanfic", async (c) => {
    const id = c.req.param("id");
    const bookDir = state.bookDir(id);
    try {
      const content = await readFile(join(bookDir, "story", "fanfic_canon.md"), "utf-8");
      return c.json({ bookId: id, content });
    } catch {
      return c.json({ bookId: id, content: null });
    }
  });

  // --- Side-story (番外) init: companion book inheriting a parent's canon ---

  app.post("/api/v1/spinoff/init", async (c) => {
    const body = await c.req.json<{
      title: string; parentBookId: string; direction?: string;
      genre?: string; platform?: string;
      targetChapters?: number; chapterWordCount?: number; language?: string;
    }>();
    if (!body.title?.trim() || !body.parentBookId?.trim()) {
      return c.json({ error: "title and parentBookId are required" }, 400);
    }
    let parent;
    try {
      parent = await state.loadBookConfig(body.parentBookId);
    } catch {
      return c.json({ error: `Parent book "${body.parentBookId}" not found` }, 404);
    }
    const language = (body.language ?? parent.language) as "zh" | "en" | undefined;
    const now = new Date().toISOString();
    const bookConfig = buildStudioBookConfig({
      title: body.title,
      genre: body.genre ?? parent.genre ?? "other",
      platform: body.platform ?? parent.platform,
      targetChapters: body.targetChapters ?? parent.targetChapters,
      chapterWordCount: body.chapterWordCount ?? parent.chapterWordCount,
      ...(language ? { language } : {}),
    }, now);
    const bookId = bookConfig.id;
    if (!bookId) {
      return c.json({ error: "Could not derive a valid book id from title" }, 400);
    }
    if (await completeBookExists(state.bookDir(bookId))) {
      return c.json({ error: `Book "${bookId}" already exists` }, 409);
    }
    const configFailure = await llmConfigPrecheck(c);
    if (configFailure) return configFailure;
    broadcast("spinoff:start", { bookId, title: body.title, parentBookId: body.parentBookId });
    setBookCreateStatus(bookId, { status: "creating" });
    void (async () => {
      try {
        const pipeline = new PipelineRunner(await buildPipelineConfig());
        const skills = await resolveStudioProfileSkills(root, "longform-novel", {
          extraSkillIds: ["inkos-spinoff-writing"],
        });
        await executeExplicitCapabilityTool({
          projectRoot: root,
          binding: { capabilityId: "adaptation", actionId: "spinoff_create", profileId: "workspace-default", risk: "recoverable-write" },
          tool: createSpinoffBookTool(pipeline, root, { defaultSkills: skills }),
          parameters: {
            title: bookConfig.title,
            parentBookId: body.parentBookId,
            direction: body.direction,
            genre: bookConfig.genre,
            platform: bookConfig.platform,
            language: bookConfig.language,
            targetChapters: bookConfig.targetChapters,
            chapterWordCount: bookConfig.chapterWordCount,
          },
        });
        const book = await loadStudioBookListSummary(state, bookId);
        bookCreateStatus.delete(bookId);
        broadcast("spinoff:complete", { bookId });
        broadcast("book:created", { bookId, ...(book ? { book } : {}) });
      } catch (e) {
        const error = e instanceof Error ? e.message : String(e);
        setBookCreateStatus(bookId, { status: "error", error });
        broadcast("spinoff:error", { bookId, error });
        broadcast("book:error", { bookId, error });
      }
    })();
    return c.json({ status: "creating", bookId });
  });

  // --- Imitation (仿写) init: original story imitating a reference work's style ---

  app.post("/api/v1/imitation/init", async (c) => {
    const body = await c.req.json<{
      title: string; referenceText: string; storyIdea: string; sourceName?: string;
      genre?: string; platform?: string;
      targetChapters?: number; chapterWordCount?: number; language?: string;
    }>();
    if (!body.title?.trim() || !body.referenceText?.trim() || !body.storyIdea?.trim()) {
      return c.json({ error: "title, referenceText and storyIdea are required" }, 400);
    }
    const now = new Date().toISOString();
    const bookConfig = buildStudioBookConfig({
      title: body.title,
      genre: body.genre ?? "other",
      platform: body.platform,
      targetChapters: body.targetChapters,
      chapterWordCount: body.chapterWordCount,
      ...(body.language ? { language: body.language as "zh" | "en" } : {}),
    }, now);
    const bookId = bookConfig.id;
    if (!bookId) {
      return c.json({ error: "Could not derive a valid book id from title" }, 400);
    }
    if (await completeBookExists(state.bookDir(bookId))) {
      return c.json({ error: `Book "${bookId}" already exists` }, 409);
    }
    const configFailure = await llmConfigPrecheck(c);
    if (configFailure) return configFailure;
    broadcast("imitation:start", { bookId, title: body.title });
    setBookCreateStatus(bookId, { status: "creating" });
    void (async () => {
      try {
        const pipeline = new PipelineRunner(await buildPipelineConfig());
        const skills = await resolveStudioProfileSkills(root, "longform-novel", {
          extraSkillIds: ["inkos-imitation-writing"],
        });
        await executeExplicitCapabilityTool({
          projectRoot: root,
          binding: { capabilityId: "adaptation", actionId: "imitation_create", profileId: "workspace-default", risk: "recoverable-write" },
          tool: createImitationBookTool(pipeline, root, { defaultSkills: skills }),
          parameters: {
            title: bookConfig.title,
            referenceText: body.referenceText,
            storyIdea: body.storyIdea,
            sourceName: body.sourceName,
            genre: bookConfig.genre,
            platform: bookConfig.platform,
            language: bookConfig.language,
            targetChapters: bookConfig.targetChapters,
            chapterWordCount: bookConfig.chapterWordCount,
          },
        });
        const book = await loadStudioBookListSummary(state, bookId);
        bookCreateStatus.delete(bookId);
        broadcast("imitation:complete", { bookId });
        broadcast("book:created", { bookId, ...(book ? { book } : {}) });
      } catch (e) {
        const error = e instanceof Error ? e.message : String(e);
        setBookCreateStatus(bookId, { status: "error", error });
        broadcast("imitation:error", { bookId, error });
        broadcast("book:error", { bookId, error });
      }
    })();
    return c.json({ status: "creating", bookId });
  });

  // --- Radar Scan ---

  app.post("/api/v1/radar/scan", async (c) => {
    broadcast("radar:start", {});
    try {
      const pipeline = new PipelineRunner(await buildPipelineConfig());
      const result = await pipeline.runRadar();
      await saveRadarScan(root, result);
      broadcast("radar:complete", { result });
      return c.json(result);
    } catch (e) {
      broadcast("radar:error", { error: String(e) });
      return llmConfigResponse(c, e) ?? c.json({ error: String(e) }, 500);
    }
  });

  // ── 707 号：选后再析两面回收（G14a/335；fork-only 清单 29→27）──
  // UI（RadarView）在位消费本两面——node 回退腿此前 404 断链。

  app.post("/api/v1/radar/rankings", async (c) => {
    // G14a/335 号"选后再析"第一步：免费扫榜，不调 LLM、不落历史。
    try {
      const { fetchRankings } = await import("@actalk/inkos-core");
      const rankings = await fetchRankings();
      return c.json({ rankings });
    } catch (e) {
      return llmConfigResponse(c, e) ?? c.json({ error: String(e) }, 500);
    }
  });

  app.post("/api/v1/radar/analyze", async (c) => {
    // G14a/335 号第二步：勾选范围后分析（selection 可省 = 全量）。
    const body = await c.req.json<{ selection?: { platforms?: string[]; categories?: string[]; titles?: string[] } }>().catch(() => ({ selection: undefined }));
    broadcast("radar:start", {});
    try {
      const pipeline = new PipelineRunner(await buildPipelineConfig());
      const result = await pipeline.runRadar({ selection: body?.selection });
      await saveRadarScan(root, result);
      broadcast("radar:complete", { result });
      return c.json(result);
    } catch (e) {
      broadcast("radar:error", { error: String(e) });
      return llmConfigResponse(c, e) ?? c.json({ error: String(e) }, 500);
    }
  });

  app.get("/api/v1/radar/history", async (c) => {
    try {
      const items = await loadRadarHistory(root);
      return c.json({ items });
    } catch (e) {
      return llmConfigResponse(c, e) ?? c.json({ error: String(e) }, 500);
    }
  });

  // --- Doctor (environment health check) ---

  app.get("/api/v1/doctor", async (c) => {
    const { existsSync } = await import("node:fs");
    const { GLOBAL_ENV_PATH } = await import("@actalk/inkos-core");

    const checks = {
      inkosJson: await inkosJsonHealthy(root),
      projectEnv: existsSync(join(root, ".env")),
      globalEnv: existsSync(GLOBAL_ENV_PATH),
      booksDir: existsSync(join(root, "works")),
      llmConnected: false,
      bookCount: 0,
    };

    try {
      const books = await state.listBooks();
      checks.bookCount = books.length;
    } catch { /* ignore */ }

    try {
      const currentConfig = await loadCurrentProjectConfig({ requireApiKey: false });
      const service = currentConfig.llm.service ?? currentConfig.llm.provider;
      // Hard overall budget so the diagnostics page never hangs on a slow /
      // rate-limited upstream — if we can't confirm connectivity quickly, report
      // it as not-connected rather than spinning.
      const probe = await withTimeout(
        probeServiceCapabilities({
          root,
          service,
          apiKey: currentConfig.llm.apiKey,
          baseUrl: currentConfig.llm.baseUrl,
          preferredApiFormat: currentConfig.llm.apiFormat,
          preferredStream: currentConfig.llm.stream,
          preferredModel: currentConfig.llm.model,
          proxyUrl: currentConfig.llm.proxyUrl,
          language: normalizeStudioLanguage(currentConfig.language),
        }),
        DOCTOR_LLM_PROBE_BUDGET_MS,
        "doctor llm probe",
      );
      checks.llmConnected = probe.ok;
    } catch { /* slow/unreachable upstream — leave llmConnected false */ }

    return c.json(checks);
  });

  app.get("/api/v1/interactive-films", async (c) => {
    const films: Array<{ projectId: string; title: string }> = [];
    for (const work of await listWorkManifests(root, "interactive-film")) {
      try {
        const graph = await loadStoryGraph(root, work.id);
        if (graph) films.push({ projectId: work.id, title: graph.title || work.title });
      } catch { /* skip dirs without valid story-graph */ }
    }
    // 1684 号：码点序收编（Rust interactive_film_routes `a.1.cmp(&b.1)` 字节序
    // 早已就位等这条收敛；localeCompare("zh") 要 ICU 拼音序，两腿不可复现）。
    films.sort((a, b) => compareByCodePoint(a.title, b.title));
    return c.json({ films });
  });

  app.get("/api/v1/translations", async (c) => {
    const translations: Array<{ projectId: string; title: string; sourceLanguage: string; targetLanguage: string; chapters: number }> = [];
    for (const work of await listWorkManifests(root, "translation")) {
      try {
        const manifest = await loadTranslationManifest(root, work.id);
        translations.push({
          projectId: work.id,
          title: manifest.title,
          sourceLanguage: manifest.sourceLanguage,
          targetLanguage: manifest.targetLanguage,
          chapters: manifest.chapters.length,
        });
      } catch {
        // Skip dirs without a valid translation manifest.
      }
    }
    // 1684 号：码点降序（Rust translation_routes `b.cmp(a)` 字节序同口径；
    // localeCompare 连 ASCII 大小写都与码点序不同）。
    translations.sort((a, b) => compareByCodePoint(b.projectId, a.projectId));
    return c.json({ translations });
  });

  app.post("/api/v1/translations/upload", async (c) => {
    const body: { filename?: string; dataUrl?: string } = await c.req.json().catch(() => ({}));
    const result = await storeTranslationUpload(root, body);
    return c.json(result);
  });

  app.post("/api/v1/translations/create", async (c) => {
    const body: {
      sources?: Array<{ workId?: string; artifactId?: string; revisionId?: string }>;
      filePath?: string;
      sourceText?: string;
      glossary?: Array<{ source?: string; target?: string; note?: string }>;
      sourceLanguage?: string;
      targetLanguage?: string;
      title?: string;
      segmentMaxChars?: number;
    } = await c.req.json().catch(() => ({}));
    // 981 号：TS HTTP 面对齐 Rust 972 三形态（漂移清偿——Rust translation
    // 路由先行支持 sources/sourceText/glossary，TS HTTP 面此前仅 filePath 单
    // 形态，三键被静默忽略）。形态判定按键存在性：`sources` 键在场（含空数
    // 组→工具链 CREATION_SOURCE_REQUIRED）、filePath/sourceText 非空串；全缺
    // → MISSING_FILE_PATH（70 号契约保留）；并给 → CREATION_SOURCE_CONFLICT；
    // 缺失检查先于语言（70 号契约序）。
    const filePath = body.filePath?.trim() || undefined;
    const sourceText = body.sourceText?.trim() || undefined;
    const sourcesKeyPresent = body.sources !== undefined;
    if (!filePath && !sourcesKeyPresent && !sourceText) {
      return c.json({ error: { code: "MISSING_FILE_PATH", message: "filePath is required" } }, 400);
    }
    if (filePath && (sourcesKeyPresent || sourceText)) {
      return c.json({ error: { code: "CREATION_SOURCE_CONFLICT", message: "Select one source input: a reference, ordered references, a file, or supplied text." } }, 400);
    }
    // 981 号：空 sources 在 handler 先拦（对齐 Rust load_creation_source 的
    // CREATION_SOURCE_REQUIRED 400）——工具链 schema minItems:1 会先行 500
    // 包装，取不到 REQUIRED 码面。
    if (sourcesKeyPresent && (!Array.isArray(body.sources) || body.sources.length === 0)) {
      return c.json({ error: { code: "CREATION_SOURCE_REQUIRED", message: "Select at least one source artifact." } }, 400);
    }
    // 982 号：registry 坏元素逐元素守卫（对齐 Rust serde 契约
    // deny_unknown_fields+camelCase 三键——坏元素在 handler 先拦
    // WORK_RESOURCE_ID_INVALID 404，Rust 面同码 404 双端对称；工具链 schema
    // 校验会 500 包装取不到码面。空串键放行=Rust serde 同语义，双腿同落
    // 工件查找面）。
    for (const item of body.sources ?? []) {
      const record = item as Record<string, unknown> | null;
      const invalid = record === null || typeof record !== "object" || Array.isArray(record)
        || typeof record.workId !== "string"
        || typeof record.artifactId !== "string"
        || ("revisionId" in record && typeof record.revisionId !== "string")
        || Object.keys(record).some((key) => !["workId", "artifactId", "revisionId"].includes(key));
      if (invalid) {
        return c.json({ error: { code: "WORK_RESOURCE_ID_INVALID", message: "invalid source reference" } }, 404);
      }
    }
    if (!body.sourceLanguage?.trim() || !body.targetLanguage?.trim()) {
      return c.json({ error: { code: "MISSING_LANGUAGES", message: "sourceLanguage and targetLanguage are required" } }, 400);
    }
    try {
      const result = await executeExplicitCapabilityTool({
        projectRoot: root,
        binding: { capabilityId: "translation", actionId: "translation_create", profileId: "translation", risk: "recoverable-write" },
        tool: createTranslationCreateTool(root),
        parameters: {
          filePath,
          sourceText,
          sources: body.sources,
          glossary: body.glossary,
          sourceLanguage: body.sourceLanguage,
          targetLanguage: body.targetLanguage,
          title: body.title,
          segmentMaxChars: body.segmentMaxChars,
        },
      });
      const details = result.data as {
        manifest: { id: string; title: string };
        manifestPath: string;
        sourcePath: string;
      };
      return c.json({
        ...details,
        projectId: details.manifest.id,
        title: details.manifest.title,
      });
    } catch (error) {
      // 981 号：creation-source 码面 → 状态码（对齐 Rust creation_source_error
      // 972 映射：守卫码 400 / 工件缺失 404 / 其余 500 兜底；此前 TS 面未捕
      // 获，非法 filePath 走全局 500 无码面）。
      const code = (error as { code?: string }).code ?? "";
      const message = error instanceof Error ? error.message : String(error);
      if (["CREATION_SOURCE_CONFLICT", "CREATION_SOURCE_REQUIRED", "CREATION_SOURCE_PATH_ABSOLUTE", "CREATION_SOURCE_PATH_INVALID", "SOURCE_NOT_TEXT"].includes(code)) {
        return c.json({ error: { code, message } }, 400);
      }
      if (["SOURCE_ARTIFACT_REQUIRED", "WORK_RESOURCE_ID_INVALID"].includes(code)) {
        return c.json({ error: { code, message } }, 404);
      }
      return c.json({ error: { code: "TRANSLATION_CREATE_FAILED", message } }, 500);
    }
  });

  app.get("/api/v1/translations/:id", async (c) => {
    const id = c.req.param("id");
    if (!isSafeBookId(id)) {
      return c.json({ error: { code: "INVALID_ID", message: `invalid translation id: ${id}` } }, 400);
    }
    try {
      const manifest = await loadTranslationManifest(root, id);
      const reportPath = join(translationProjectDir(root, id), "review-report.md");
      const report = await readFile(reportPath, "utf-8").catch(() => "");
      const chapters = await Promise.all(manifest.chapters.map(async (chapter) => {
        const source = await loadTranslationChapter(root, chapter.sourcePath);
        const translated = await loadTranslationChapter(root, chapter.translatedPath).catch(() => ({
          ...source,
          segments: [],
        }));
        const targets = new Map(translated.segments.map((segment) => [segment.index, segment]));
        return {
          number: chapter.number,
          title: chapter.title,
          translatedSegments: chapter.translatedSegments,
          reviewSummary: chapter.reviewSummary,
          observations: chapter.observations,
          segments: source.segments.map((segment) => ({
            index: segment.index,
            source: segment.source,
            target: targets.get(segment.index)?.target ?? "",
            notes: targets.get(segment.index)?.notes ?? "",
          })),
        };
      }));
      return c.json({ manifest, report, chapters });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        return c.json({ error: { code: "NOT_FOUND", message: `translation project not found for ${id}` } }, 404);
      }
      throw error;
    }
  });

  app.post("/api/v1/translations/:id/run", async (c) => {
    const id = c.req.param("id");
    if (!isSafeBookId(id)) {
      return c.json({ error: { code: "INVALID_ID", message: `invalid translation id: ${id}` } }, 400);
    }
    const body: { batchSize?: number; maxTokens?: number } = await c.req.json().catch(() => ({}));
    try {
      const configuredSkills = await loadAvailableAgentSkills({ projectRoot: root });
      const activatedSkills = resolveProfileSkillActivations(
        configuredSkills.skills,
        createBuiltInWorkProfileRegistry(root).require("translation"),
      );
      const pipeline = new PipelineRunner(await buildPipelineConfig());
      const result = await executeExplicitCapabilityTool({
        projectRoot: root,
        binding: { capabilityId: "translation", actionId: "translation_run", profileId: "translation", risk: "recoverable-write" },
        tool: createTranslationRunTool(pipeline, root, id, { defaultSkills: activatedSkills }),
        workId: id,
        parameters: { batchSize: body.batchSize, maxTokens: body.maxTokens },
        signal: c.req.raw.signal,
      });
      return c.json(result.data);
    } catch (error) {
      if (error instanceof ApiError) throw error;
      // 1669 号：模型调用前的 LLM 配置问题 → 400 LLM_CONFIG_ERROR（此前与动作
      // 失败一并落 500 INKOS_TRANSLATION_ACTION_FAILED 信封）。
      const llmConfigFailure = llmConfigResponse(c, error);
      if (llmConfigFailure) return llmConfigFailure;
      const message = error instanceof Error ? error.message : String(error);
      throw new ApiError(
        500,
        "INKOS_TRANSLATION_ACTION_FAILED",
        message || "Translation run failed.",
      );
    }
  });

  app.post("/api/v1/translations/:id/export", async (c) => {
    const id = c.req.param("id");
    if (!isSafeBookId(id)) {
      return c.json({ error: { code: "INVALID_ID", message: `invalid translation id: ${id}` } }, 400);
    }
    const body: { format?: "txt" | "md" | "epub"; outputPath?: string } = await c.req.json().catch(() => ({}));
    const result = await executeExplicitCapabilityTool({
      projectRoot: root,
      binding: { capabilityId: "translation", actionId: "translation_export", profileId: "translation", risk: "recoverable-write" },
      tool: createTranslationExportTool(root, id),
      workId: id,
      parameters: { format: body.format ?? "md", outputPath: body.outputPath },
    });
    return c.json(result.data);
  });

  app.post("/api/v1/projects/:id/story-graph/delta", async (c) => {
    const id = c.req.param("id");
    if (!isSafeBookId(id)) {
      return c.json({ error: { code: "INVALID_ID", message: `invalid project id: ${id}` } }, 400);
    }
    const { delta } = await c.req.json<{ delta: unknown }>();
    try {
      const { graph, rev } = await applyGraphDelta({ projectRoot: root, projectId: id, delta });
      return c.json({ rev, graph });
    } catch (error) {
      if (error instanceof Error && "code" in error && error.code === "INVALID_STORY_GRAPH_DELTA") {
        return c.json({ error: { code: error.code, message: error.message } }, 400);
      }
      throw error;
    }
  });

  app.get("/api/v1/projects/:id/story-graph", async (c) => {
    const id = c.req.param("id");
    if (!isSafeBookId(id)) {
      return c.json({ error: { code: "INVALID_ID", message: `invalid project id: ${id}` } }, 400);
    }
    const graphPath = storyGraphPath(root, id);
    try {
      const raw = await readFile(graphPath, "utf-8");
      return c.json(JSON.parse(raw));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        return c.json({ error: { code: "NOT_FOUND", message: `story graph not found for ${id}` } }, 404);
      }
      throw error;
    }
  });

  app.get("/api/v1/projects/:id/export", async (c) => {
    const id = c.req.param("id");
    if (!isSafeBookId(id)) {
      return c.json({ error: { code: "INVALID_ID", message: `invalid project id: ${id}` } }, 400);
    }
    const projectDir = join(workDirectory(root, id), "source");
    try {
      await access(projectDir);
      const archive = gzipSync(await buildTarArchive(projectDir, id));
      return new Response(new Uint8Array(archive), {
        headers: {
          "Content-Type": "application/gzip",
          "Content-Disposition": `attachment; filename="${encodeURIComponent(id)}.tar.gz"`,
        },
      });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        return c.json({ error: { code: "NOT_FOUND", message: `interactive film project not found for ${id}` } }, 404);
      }
      throw error;
    }
  });

  app.get("/api/v1/projects/:id/story-graph/validation", async (c) => {
    const id = c.req.param("id");
    if (!isSafeBookId(id)) {
      return c.json({ error: { code: "INVALID_ID", message: `invalid project id: ${id}` } }, 400);
    }
    const graph = await loadStoryGraph(root, id);
    if (!graph) {
      return c.json({ error: { code: "NOT_FOUND", message: `story graph not found for ${id}` } }, 404);
    }
    return c.json(reviewStoryGraph(graph));
  });

  app.get("/api/v1/projects/:id/story-graph/analysis", async (c) => {
    const id = c.req.param("id");
    if (!isSafeBookId(id)) return c.json({ error: { code: "INVALID_ID", message: `invalid project id: ${id}` } }, 400);
    const graph = await loadStoryGraph(root, id);
    if (!graph) return c.json({ error: { code: "NOT_FOUND", message: `story graph not found for ${id}` } }, 404);
    return c.json({ report: reviewStoryGraph(graph), distribution: analyzePathDistribution(graph) });
  });

  app.get("/api/v1/projects/:id/export/json", async (c) => {
    const id = c.req.param("id");
    if (!isSafeBookId(id)) return c.json({ error: { code: "INVALID_ID", message: `invalid project id: ${id}` } }, 400);
    const graph = await loadStoryGraph(root, id);
    if (!graph) return c.json({ error: { code: "NOT_FOUND", message: `story graph not found for ${id}` } }, 404);
    return new Response(JSON.stringify(graph, null, 2), {
      headers: {
        "Content-Type": "application/json; charset=utf-8",
        "Content-Disposition": attachmentDisposition(`${id}.story-graph.json`),
      },
    });
  });

  app.get("/api/v1/projects/:id/export/ink", async (c) => {
    const id = c.req.param("id");
    if (!isSafeBookId(id)) return c.json({ error: { code: "INVALID_ID", message: `invalid project id: ${id}` } }, 400);
    const graph = await loadStoryGraph(root, id);
    if (!graph) return c.json({ error: { code: "NOT_FOUND", message: `story graph not found for ${id}` } }, 404);
    return new Response(exportInk(graph), {
      headers: {
        "Content-Type": "text/plain; charset=utf-8",
        "Content-Disposition": attachmentDisposition(`${id}.ink`),
      },
    });
  });

  app.get("/api/v1/projects/:id/export/html", async (c) => {
    const id = c.req.param("id");
    if (!isSafeBookId(id)) return c.json({ error: { code: "INVALID_ID", message: `invalid project id: ${id}` } }, 400);
    const graph = await loadStoryGraph(root, id);
    if (!graph) return c.json({ error: { code: "NOT_FOUND", message: `story graph not found for ${id}` } }, 404);
    const assetDataUris: Record<string, string> = {};
    for (const node of graph.nodes) {
      const ref = node.imageSlot?.assetRef;
      if (!ref || assetDataUris[ref]) continue;
      try {
        const file = resolveProjectImageFile(root, ref);
        const buf = await readFile(file.resolved);
        assetDataUris[ref] = `data:${file.contentType};base64,${buf.toString("base64")}`;
      } catch (err) {
        console.warn(`[studio] export/html: skipping assetRef "${ref}" —`, err);
      }
    }
    return new Response(buildPlayableHtml(graph, { assetDataUris }), {
      headers: {
        "Content-Type": "text/html; charset=utf-8",
        "Content-Disposition": attachmentDisposition(`${id}.html`),
      },
    });
  });

  app.post("/api/v1/projects/:id/nodes/:nodeId/image", async (c) => {
    const id = c.req.param("id");
    const nodeId = c.req.param("nodeId");
    if (!isSafeBookId(id)) {
      return c.json({ error: { code: "INVALID_ID", message: `invalid project id: ${id}` } }, 400);
    }
    const graph = await loadStoryGraph(root, id);
    const node = graph?.nodes.find((n) => n.id === nodeId);
    if (!node) {
      return c.json({ error: { code: "NODE_NOT_FOUND", message: `node ${nodeId} not found` } }, 404);
    }
    const deps = overrides.nodeImageGenerator ?? (await defaultNodeImageDeps(root));
    const { assetRef, delta } = await generateNodeImage({ projectRoot: root, projectId: id, node, deps });
    const { rev } = await applyGraphDelta({ projectRoot: root, projectId: id, delta });
    return c.json({ assetRef, rev });
  });

  // R94 批一（1731 号）：渲染进程诊断端点（双腿同路径）。回退腿（浏览器）与
  // 壳 cmd_r94_report_renderer_diagnostic 的上游落点：<root>/.inkos/diagnostics/
  // renderer.log JSONL。信封投影 + 逐字段截断 + R92 脱敏在写盘前执行（不信任
  // 传输层，哨兵测试钉住写盘行不含密钥）。
  app.post("/api/v1/diagnostics/renderer", async (c) => {
    const raw: unknown = await c.req.json().catch(() => undefined);
    const projected = projectRendererDiagnosticReport(raw);
    if (!projected) {
      return c.json(
        { error: { code: "INVALID_REPORT", message: "invalid renderer diagnostic report" } },
        400,
      );
    }
    try {
      const logPath = join(root, ".inkos", "diagnostics", "renderer.log");
      await appendRendererDiagnosticLine(logPath, projected);
    } catch (error) {
      const reason = "[studio] renderer diagnostic write failed: " + String(error);
      console.warn(reason);
      return c.json({ ok: false }, 500);
    }
    return c.json({ ok: true });
  });

  return app;
}

// --- R94 渲染进程诊断（1731 号）---

const RENDERER_DIAGNOSTIC_KINDS_SERVER: readonly string[] = [
  "window-error",
  "unhandled-rejection",
  "react-uncaught",
  "react-caught",
  "react-recoverable",
  "react-boundary",
];

/** 单字段截断上限（与前端 RENDERER_FIELD_MAX_CHARS、Rust 腿、壳命令同值）。 */
export const RENDERER_DIAG_FIELD_MAX_CHARS = 8000;
/** renderer.log 单文件上限；超过轮转为 renderer.log.1（单代保留，磁盘 ~2 MiB 有界）。 */
export const RENDERER_DIAG_LOG_MAX_BYTES = 1024 * 1024;

export interface ProjectedRendererDiagnostic {
  readonly ts: number;
  readonly kind: string;
  readonly message: string;
  readonly route: string;
  readonly sessionId: string;
  readonly appVersion: string;
  readonly userAgent: string;
  readonly stack?: string;
  readonly componentStack?: string;
}

/**
 * 信封投影：kind 白名单 + message 必填非空字符串，未知键一律丢弃（日志行是
 * 结构化面，不收垃圾）；逐字段 sanitizeErrorText + 截断在投影时执行。
 */
export function projectRendererDiagnosticReport(raw: unknown): ProjectedRendererDiagnostic | null {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return null;
  const body = raw as Record<string, unknown>;
  const kind = body.kind;
  if (typeof kind !== "string" || !RENDERER_DIAGNOSTIC_KINDS_SERVER.includes(kind)) return null;
  if (typeof body.message !== "string" || body.message.length === 0) return null;
  const ts =
    typeof body.ts === "number" && Number.isFinite(body.ts) && body.ts > 0
      ? Math.floor(body.ts)
      : Date.now();
  const asText = (value: unknown): string | null =>
    typeof value === "string" && value.length > 0 ? value : null;
  const stack = asText(body.stack);
  const componentStack = asText(body.componentStack);
  const projected: ProjectedRendererDiagnostic = {
    ts,
    kind,
    message: sanitizeErrorText(body.message, [], RENDERER_DIAG_FIELD_MAX_CHARS),
    route: sanitizeErrorText(asText(body.route) ?? "", [], 500),
    sessionId: sanitizeErrorText(asText(body.sessionId) ?? "", [], 200),
    appVersion: sanitizeErrorText(asText(body.appVersion) ?? "", [], 100),
    userAgent: sanitizeErrorText(asText(body.userAgent) ?? "", [], 300),
    ...(stack ? { stack: sanitizeErrorText(stack, [], RENDERER_DIAG_FIELD_MAX_CHARS) } : {}),
    ...(componentStack
      ? { componentStack: sanitizeErrorText(componentStack, [], RENDERER_DIAG_FIELD_MAX_CHARS) }
      : {}),
  };
  return projected;
}

/** JSONL 追加（1 MiB 轮转 .1 单代——双腿/壳三方同一形态）。 */
export async function appendRendererDiagnosticLine(
  logPath: string,
  report: ProjectedRendererDiagnostic,
): Promise<void> {
  await mkdir(dirname(logPath), { recursive: true });
  try {
    const info = await stat(logPath);
    if (info.isFile() && info.size >= RENDERER_DIAG_LOG_MAX_BYTES) {
      await rename(logPath, logPath + ".1");
    }
  } catch {
    // 文件不存在（首次写）——直接追加
  }
  await appendFile(logPath, JSON.stringify(report) + "\n", "utf-8");
}

// --- Standalone runner ---

// R60 第三批/1685 号：启动装配点的一次性清扫。retentionDaysInput 由调用方从已
// 解析的项目配置传入（zod 校验后的 trash.retentionDays；undefined = 缺省 30，
// 归一化在 core 一侧统一兜底）；nowMillis 可注入（测试钉时钟，生产走真实时钟）。
// 书目录跟随书架同一枚举面（listBooks → bookDir）——本腿只清自己列得出来的书。
// 清扫失败的条目在 core 内逐条跳过，永不阻塞启动。
export async function startupTrashSweep(root: string, retentionDaysInput?: unknown, nowMillis: number = Date.now()) {
  const retentionDays = normalizeTrashRetentionDays(retentionDaysInput);
  const state = new StateManager(root);
  const bookDirs = (await state.listBooks()).map((bookId) => state.bookDir(bookId));
  return sweepExpiredTrash(root, bookDirs, retentionDays, nowMillis);
}

export async function startStudioServer(
  root: string,
  port = 4567,
  options?: { readonly staticDir?: string; readonly hostname?: string; readonly allowedOrigins?: readonly string[] },
): Promise<void> {
  await recoverAtomicFileSets(root, true);
  const config = await loadProjectConfig(root, { consumer: "studio", requireApiKey: false });

  // R60 第三批/1685 号：启动清扫（读端点零写，1682 号定线——清空只在装配点跑）。
  // 清扫本身吞掉逐条 IO 错；这里再兜一层，清扫出了任何意外也不阻启动。
  try {
    const swept = await startupTrashSweep(root, config.trash?.retentionDays);
    if (swept.books > 0 || swept.batches > 0) {
      console.log(`[studio] Trash sweep: purged ${swept.books} book(s), ${swept.batches} rollback batch(es) past retention.`);
    }
  } catch (error) {
    console.warn(`[studio] Trash sweep skipped: ${String(error)}`);
  }

  // R123 批二/1840 号：定时自动备份——启动补做（错过的时间点启动时补做一次）
  // 与运行期整点检查注册在与回收站清扫同一个装配点（1685 先例：该触发点不依赖
  // 壳生命周期钩子）。逐书失败吞掉带诊断，外层再兜一层——备份出任何意外不阻
  // 启动、不阻写作。tick 用真实时钟每小时醒一次；unref 不阻进程退出。每次醒
  // 都重读 inkos.json（与 Rust 腿 startup_auto_book_backups 同语义：设置改动
  // 不等重启即生效——启动补做用启动时的配置，之后跟走最新值）。
  const runScheduledBookBackups = async (reason: string): Promise<void> => {
    try {
      const settings = reason === "startup"
        ? config.backup
        : (await loadProjectConfig(root, { consumer: "studio", requireApiKey: false })).backup;
      const report = await runAutoBookBackups(root, settings, () => new StateManager(root).listBooks());
      const failures = report.outcomes.filter((outcome) => !outcome.ok);
      if (report.skipped === "no-directory" && reason === "startup") {
        // 缺目录诊断只在启动面告警（Rust bin 同位）；整点 tick 静默防刷屏。
        console.warn(`[studio] Auto book backup skipped (${reason}): backup.intervalHours set but backup.directory empty.`);
      } else if (failures.length > 0) {
        for (const failure of failures) {
          console.warn(`[studio] Auto book backup failed (${reason}) for ${failure.bookId}: ${failure.code ?? "unknown"}`);
        }
      } else if (report.outcomes.some((outcome) => outcome.due)) {
        console.log(`[studio] Auto book backup (${reason}): ${report.outcomes.filter((outcome) => outcome.due).length} book(s) backed up.`);
      }
    } catch (error) {
      console.warn(`[studio] Auto book backup skipped (${reason}): ${String(error)}`);
    }
  };
  await runScheduledBookBackups("startup");
  const autoBackupTick = setInterval(() => { void runScheduledBookBackups("schedule"); }, 3_600_000);
  autoBackupTick.unref();

  const app = createStudioServer(config, root, { hostname: options?.hostname, allowedOrigins: options?.allowedOrigins });

  // Serve frontend static files — single process for API + frontend
  if (options?.staticDir) {
    const { readFile: readFileFs } = await import("node:fs/promises");
    const { join: joinPath } = await import("node:path");
    const { existsSync } = await import("node:fs");

    // Serve static assets (js, css, etc.)
    app.get("/assets/*", async (c) => {
      const filePath = joinPath(options.staticDir!, c.req.path);
      try {
        const content = await readFileFs(filePath);
        const ext = filePath.split(".").pop() ?? "";
        const contentTypes: Record<string, string> = {
          js: "application/javascript",
          css: "text/css",
          svg: "image/svg+xml",
          png: "image/png",
          ico: "image/x-icon",
          json: "application/json",
        };
        return new Response(content, {
          // 1457：三安全头对齐 Rust serve_asset（static_routes.rs）——
          // assets 无 no-store（内容寻址可长缓存，与 Rust 同策略）。
          headers: {
            "Content-Type": contentTypes[ext] ?? "application/octet-stream",
            "X-Content-Type-Options": "nosniff",
            "Referrer-Policy": "no-referrer",
            "X-Frame-Options": "DENY",
          },
        });
      } catch {
        return c.notFound();
      }
    });

    // SPA fallback — serve index.html for all non-API routes
    const indexPath = joinPath(options.staticDir!, "index.html");
    if (existsSync(indexPath)) {
      const indexHtml = await readFileFs(indexPath, "utf-8");
      app.get("*", (c) => {
        if (c.req.path.startsWith("/api/v1/")) return c.notFound();
        // 469 号 TS 对称：SPA 入口禁缓存——陈旧入口会让整站跑旧 bundle
        //（assets 内容寻址可长缓存，不受影响；Rust 腿 spa_fallback 同款）。
        c.header("Cache-Control", "no-store");
        // 1457：三安全头对齐 Rust spa_fallback（static_routes.rs）——
        // nosniff 防 MIME 嗅探、no-referrer 防引用泄漏、DENY 防点击劫持
        // 嵌入；before-response c.header 形态（1455 活体定案可靠形）。
        c.header("X-Content-Type-Options", "nosniff");
        c.header("Referrer-Policy", "no-referrer");
        c.header("X-Frame-Options", "DENY");
        return c.html(indexHtml);
      });
    }
  }

  const hostname = options?.hostname?.trim() || "127.0.0.1";
  // 1431/1459 对称：parent-watchdog——壳（Tauri app）被 SIGKILL 时本 TS
  // server（Node 回退腿）自退。env INKOS_PARENT_PID 由壳 supervisor 注入
  // （与 Rust 引擎腿 parent_watchdog 同契约）；env 缺失=功能关闭（duel/
  // smoke/直跑零影响）。探测 process.kill(pid, 0) 抛 ESRCH=父亡（fail-open：
  // pid 复用最多漏判不退，不误杀；反向误判不存在）。
  const parentPid = Number(process.env.INKOS_PARENT_PID);
  if (Number.isInteger(parentPid) && parentPid > 0) {
    const watchdog = setInterval(() => {
      try {
        process.kill(parentPid, 0);
      } catch {
        console.error(`[studio] parent ${parentPid} gone, exiting`);
        process.exit(0);
      }
    }, 2000);
    // 不阻进程自然退出（无活跃句柄时 Node 可退）。
    watchdog.unref?.();
  }
  console.log(`InkOS Studio running on http://${hostname}:${port}`);
  serve({ fetch: app.fetch, port, hostname });
}
