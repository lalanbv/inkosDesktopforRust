// Models
export { type BookConfig, type Platform, type Genre, type BookStatus, type FanficMode, BookConfigSchema, PlatformSchema, GenreSchema, BookStatusSchema, FanficModeSchema } from "./models/book.js";
export { type ChapterMeta, ChapterMetaSchema, CHAPTER_STATUSES } from "./models/chapter.js";
export { type Observation, ObservationSchema } from "./models/observation.js";
export { type ProjectConfig, type LLMConfig, type NotifyChannel, type DetectionConfig, type AgentLLMOverride, type ResearchSearchConfig, ProjectConfigSchema, LLMConfigSchema, AgentLLMOverrideSchema, DetectionConfigSchema, ResearchSearchConfigSchema } from "./models/project.js";
export { type BookRules, type ParsedBookRules, BookRulesSchema } from "./models/book-rules.js";
export { type DetectionHistoryEntry, type DetectionStats } from "./models/detection.js";
export { type LengthCountingMode, type LengthSpec, type LengthTelemetry, LengthCountingModeSchema, LengthSpecSchema, LengthTelemetrySchema } from "./models/length-governance.js";
// 707 号：timeline 域回收——模型在树（181 号 C4-b），2.0 合并时 index 导出被裁，
// studio 动态导入消费倒查补齐（705 号同型）。
export { type Timeline, type TimelinePlotline, type TimelineCell, TimelineSchema } from "./models/timeline.js";
export {
  type RuntimeStateLanguage,
  type StateManifest,
  type HookStatus,
  type HookRecord,
  type HooksState,
  type ChapterSummaryRow,
  type ChapterSummariesState,
  type CurrentStateFact,
  type CurrentStateState,
  type StateFactInput,
  type StateFactSelector,
  type StateFactOps,
  type HookOps,
  type NewHookCandidate,
  type RuntimeStateDelta,
  RuntimeStateLanguageSchema,
  StateManifestSchema,
  HookStatusSchema,
  HookRecordSchema,
  HooksStateSchema,
  ChapterSummaryRowSchema,
  ChapterSummariesStateSchema,
  CurrentStateFactSchema,
  CurrentStateStateSchema,
  StateFactInputSchema,
  StateFactSelectorSchema,
  StateFactOpsSchema,
  HookOpsSchema,
  NewHookCandidateSchema,
  RuntimeStateDeltaSchema,
} from "./models/runtime-state.js";
export {
  type PlayActionKind,
  type PlayActionIntentInput,
  type PlayActionIntent,
  type PlayEntityType,
  type PlayEntityInput,
  type PlayEntity,
  type PlayVisibility,
  type PlayEdgeInput,
  type PlayEdge,
  type PlayStateSlotKind,
  type PlayStateSlotInput,
  type PlayStateSlot,
  type PlayEvidenceStatus,
  type PlayEvidenceTransitionInput,
  type PlayEvidenceTransition,
  type PlayEventInput,
  type PlayEvent,
  type PlayMutationInput,
  type PlayMutation,
  PlayActionKindSchema,
  PlayActionIntentSchema,
  PlayEntityTypeSchema,
  PlayEntitySchema,
  PlayVisibilitySchema,
  PlayEdgeSchema,
  PlayStateSlotKindSchema,
  PlayStateSlotSchema,
  PlayEvidenceStatusSchema,
  PlayEvidenceTransitionSchema,
  PlayEventSchema,
  PlayMutationSchema,
} from "./models/play.js";
export {
  PlayOpeningStateAgent,
  PlayTurnAgent,
  type PlayOpeningStateInput,
  type PlayTurnInput,
  type PlaySceneRender,
  type PlayTurnResult,
} from "./play/play-agents.js";
export { PlayDB } from "./play/play-db.js";
export { createPlayDB, type PlayGraphDB } from "./play/play-db-factory.js";
export { type PlayGraphSnapshot } from "./play/play-db.js";
export {
  applyPlayMutation,
  type PlayReducerDB,
  type ApplyPlayMutationInput,
  type ApplyPlayMutationResult,
} from "./play/play-reducer.js";
export {
  PlayRunner,
  type PlayOpeningStateLike,
  type PlayTurnLike,
  type PlayRunnerOptions,
  type PlayStepResult,
} from "./play/play-runner.js";
export { PlayStore, type PlayTranscriptTurn, type PlayWorld, type PlayWorldInput, type PlayRunSummary } from "./play/play-store.js";
export { createPlayImageTool } from './harness/tools/play-image.js';
export {
  buildPlayEntityImagePrompt,
  buildPlaySceneImagePrompt,
  playImageContext,
  playSceneImageKey,
  readPlayImageManifest,
  setPlayImageEntry,
  playImageFileName,
  generatePlayImage,
  readPlayImageSettings,
  writePlayImageSettings,
  DEFAULT_PLAY_IMAGE_SETTINGS,
  type PlayImageEntry,
  type PlayImageManifest,
  type PlayImageSettings,
} from "./play/play-image.js";
export {
  type ChapterMemo,
  type ChapterIntent,
  type ContextSource,
  type ContextPackage,
  type ChapterTrace,
  ChapterMemoSchema,
  ChapterIntentSchema,
  ContextSourceSchema,
  ContextPackageSchema,
  ChapterTraceSchema,
} from "./models/input-governance.js";
export {
  AgentSkillSchema,
  createSkillRegistry,
  loadAvailableAgentSkills,
  loadBuiltinAgentSkills,
  loadConfiguredAgentSkills,
  loadExternalAgentSkills,
  parseAgentSkillDocument,
  parseSkillContractVersion,
  skillContractSatisfied,
  SKILL_CONTRACT_VERSION,
  addTrustedSource,
  hasSkillManifestDirectOrBelow,
  isTrustedSource,
  normalizeTrustedSourcePath,
  readTrustedSources,
  removeTrustedSource,
  activatedSkillIds,
  mergeActivatedSkillGuidance,
  resolveProfileSkillActivations,
  type AgentSkill,
  type CreateSkillRegistryOptions,
  type ExternalSkillDiagnostic,
  type LoadConfiguredAgentSkillsInput,
  type LoadAvailableAgentSkillsResult,
  type LoadExternalAgentSkillsInput,
  type LoadExternalAgentSkillsResult,
  type ParseAgentSkillDocumentOptions,
  type SkillRegistry,
  type SkillResolutionInput,
  type SkillResolutionResult,
} from "./skills/index.js";
export type { ActivatedSkillGuidance } from "./agent/skill-tool.js";
export { PlannerAgent, type PlanChapterInput, type PlanChapterOutput } from "./agents/planner.js";
export {
  ComposerAgent,
  composeGovernedChapter,
  type ComposeChapterInput,
  type ComposeChapterOutput,
  type BookReferenceContextProvider,
} from "./agents/composer.js";
export {
  bindBookReference,
  listBookReferences,
  loadBookReferenceManifest,
  loadMaterialAsset,
  unbindBookReference,
  type BindBookReferenceInput,
  type BookReferenceBinding,
  type BookReferenceList,
  type BookReferenceManifest,
  type ResolvedBookReference,
} from "./references/book-references.js";
export {
  selectBookReferenceContext,
  type BookReferenceContextSelection,
  type BookReferenceSelectionTask,
  type ReferenceSectionCandidate,
  type ReferenceSectionSelectionRequest,
  type ReferenceSectionSelector,
} from "./references/reference-context.js";
export {
  buildPlannerUserMessage,
  getPlannerMemoSystemPrompt,
} from "./agents/planner-prompts.js";
export {
  buildProxyFetchInit,
  fetchWithProxy,
  resolveProxyUrl,
} from "./utils/proxy-fetch.js";
export { assertSafeBookId, deriveBookIdFromTitle, isSafeBookId } from "./utils/book-id.js";
export { sanitizeErrorText, REDACTED, DEFAULT_MAX_ERROR_CHARS } from "./utils/sanitize-error.js";
// R95/1733 号：数据库性质分类与损坏处置决定（备份快照化/打开即检消费）。
export {
  parseEventSeq,
  decideStreamGap,
  isServerSeqReset,
  STREAM_GAP_MESSAGE,
  streamGapLogLine,
  type StreamGapDecision,
} from "./state/stream-gap.js";
// R96 批二/1741 号：出稿清单与 TOC 页码 CSS（整书出稿结构面）。
export {
  buildExportDraftManifest,
  TOC_CSS,
  type ExportDraftManifest,
  type ManifestChapter,
  type ManifestVolume,
} from "./state/export-draft-manifest.js";
// R82/1750 号：文本编码自动探测与解码（WHATWG 标准，浏览器安全纯函数双端单源）。
export {
  decodeTextWithEncoding,
  detectAndDecodeText,
  SUPPORTED_TEXT_ENCODINGS,
  type DecodableTextEncoding,
  type EncodingConfidence,
  type TextEncodingDetection,
  type TextEncodingName,
} from "./utils/text-encoding.js";
// R118/1812 号：书名候选提示转义、双语提示构建与双层解析（浏览器安全纯函数双端单源）。
export {
  buildTitleCandidatesPrompt,
  DEFAULT_TITLE_CANDIDATE_COUNT,
  escapeForPrompt,
  isSafeGenreId,
  MAX_POSITIONING_LENGTH,
  MAX_PREMISE_PROMPT_LENGTH,
  MAX_TITLE_CANDIDATE_COUNT,
  MAX_TITLE_LENGTH,
  parseTitleCandidates,
  type TitleCandidate,
  type TitleCandidatesPrompt,
  type TitleCandidatesPromptInput,
} from "./utils/title-candidates.js";
// R84 批一/1745 + 批二/1749 号：AI 参与度报告估算与合规元数据序列化/读回（双端单源）。
export {
  AI_PROVENANCE_DISCLAIMER,
  AI_PROVENANCE_METHODOLOGY,
  buildAiDisclosureMetadata,
  buildAiProvenanceReport,
  classifyVersionSource,
  formatAiDisclosureCompanionJson,
  formatAiDisclosureDocxCustomXml,
  formatAiDisclosureEpubMetaXml,
  formatAiDisclosureMarkdownFrontmatter,
  parseAiDisclosureMarkdownFrontmatter,
  type AiDisclosureLabel,
  type AiDisclosureMetadata,
  type AiProvenanceReport,
  type AiProvenanceSummary,
  type ChapterAiClassification,
  type ChapterAiProvenance,
  type ChapterProvenanceInput,
} from "./state/ai-provenance.js";
// R96 批三/1743 号 + 1744 号加固：脚注解析与出稿渲染+结构校验（双端单源）。
export {
  buildFontFaceCss,
  collectFootnoteRefs,
  extractFootnoteDefs,
  FOOTNOTE_CSS,
  footnoteNumbering,
  isFootnoteDefLine,
  isValidFootnoteId,
  parseFootnoteDefLine,
  renderFootnoteRefs,
  renderFootnotesSection,
  validateOutdraftHtml,
  type FootnoteDef,
  type FootnoteRenderResult,
} from "./state/footnotes.js";
export {
  classifyDbKind,
  decideCorruptionAction,
  isSqliteCorruptionMessage,
  DB_INTEGRITY_GUIDE_MESSAGE,
  isolatedDbPath,
  SQLITE_MAIN_DB_EXTENSIONS,
  isSqliteMainDbName,
  isSqliteSidecarName,
  isolateDerivedDb,
  type CorruptionAction,
  type DbKind,
} from "./state/db-integrity.js";
// 707 号：series 域回收——R20/390 号契约真源（Rust series_canon.rs 1:1 镜像）。
export { SERIES_CANON_VERSION, isValidSeriesId, parseSeriesCanonFile, type SeriesCanonFile } from "./utils/series-canon.js";
export { safeChildPath } from "./utils/path-safety.js";
// R51/1653 号：写作目标纯函数 + 日产出账本存储（studio server 行面端点与
// 前端聚合消费）。
export {
  dailyWordDelta,
  expectedFinish,
  goalStreak,
  localDayKey,
  shiftDayKey,
  type DayDelta,
  type WritingLogRow,
} from "./utils/writing-goal.js";
export {
  appendWritingLog,
  loadWritingLog,
  writingLogPath,
} from "./utils/writing-log-store.js";
// R52/1656 号：实体命中集扫描（编辑器 overlay；golden 双端锁定）。
export {
  scanEntityHighlights,
  type EntityCardLike,
  type EntityHighlightHit,
} from "./utils/entity-highlight.js";
// R53/1657 + R83/1751 号：章版本比较 LCS diff 与修订逐块采纳（行级/句读级/冻结词；golden 双端锁定）。
export {
  applyDiffHunkDecisions,
  buildDiffHunks,
  buildSentenceDiffHunks,
  detectTouchedFrozenTerms,
  diffChapterText,
  diffSummary,
  splitChineseSentences,
  type DiffBlock,
  type HunkDecision,
  type TextDiffLine,
} from "./utils/text-diff.js";
// R89/1752 号：中文文本确定性检查——疑似误写成语与专名同音/形近误写（golden 双端锁定）。
export {
  detectEntityMiswrites,
  detectIdiomMiswrites,
  runChineseTextChecks,
  type ChineseTextHit,
} from "./utils/chinese-text.js";
// R55/1661 号：用量账本存储（server 行面端点消费）。
export {
  appendUsageRows,
  loadUsageLedger,
  usageLedgerPath,
} from "./utils/usage-ledger-store.js";
// R54/1662 号：prompt 覆盖与版本账本存储（Node 回退腿端点消费）。
export {
  BUILTIN_PROMPT_PACKS,
  BUILTIN_PROMPTS,
  type BuiltinPackDatum,
  type BuiltinPromptDatum,
} from "./prompts/builtin-prompts-data.js";
export {
  appendPromptVersion,
  listPromptVersions,
  loadPromptVersions,
  promptOverridePath,
  readPromptVersion,
  removePromptOverride,
  writePromptOverride,
  type PromptVersionRecord,
} from "./utils/prompt-pack-store.js";
export {
  budgetStatus,
  cacheHitRatio,
  serviceHostOf,
  usageProjection,
  type BudgetLevel,
  type BudgetStatus,
  type ServiceBudget,
  type ServiceUsage,
  type UsageLogRow,
} from "./utils/usage-budget.js";
// R80/1753 号：提示缓存命中 token 归一（各家字段形态 → 统一口径；golden 双端锁定）。
export {
  normalizeCacheUsage,
  type CacheUsageSplit,
} from "./utils/cache-usage.js";
// R87/1760 号：聊天工具突变分类与轮次回退计划（registry MutationKind 镜像；
// golden 双端锁定）。
export {
  mutationKindOf,
  mutationKindTableKeys,
  type MutationKind,
} from "./utils/mutation-kind.js";
export {
  turnRollbackPlan,
  type RollbackTurnMessage,
  type TurnRollbackPlan,
} from "./utils/turn-rollback.js";
export {
  chapterVersionChainKey,
  turnRollbackRestorePlan,
  TurnRollbackRestoreParamsError,
  type TurnRollbackRestoreAction,
  type TurnRollbackRestoreChapter,
  type TurnRollbackRestorePlan,
} from "./utils/turn-rollback-restore.js";
export { toPosixPath } from "./utils/posix-path.js";
export {
  STUDIO_PAGE_IDS,
  PAGE_PROGRESS_FACETS,
  MAX_PAGE_CHAPTER_NUMBER,
  MAX_PAGE_ANCHOR_LINE,
  MAX_PAGE_PROGRESS_FACETS_INPUT,
  StudioPageIdSchema,
  PageProgressFacetSchema,
  PageAnchorSchema,
  PageProgressSummarySchema,
  PageContextSchema,
  normalizePageContext,
  formatPageContextHeader,
  type StudioPageId,
  type PageProgressFacet,
  type PageAnchor,
  type PageProgressSummary,
  type PageContext,
} from "./utils/page-context.js";
export {
  MAX_EXPECTED_PAYOFF_CHAPTER,
  EXPECTED_PAYOFF_CHAPTER_HEADER_ZH,
  EXPECTED_PAYOFF_CHAPTER_HEADER_EN,
  isTerminalOrPausedHookStatus,
  isExpectedPayoffChapterHeader,
  parseExpectedPayoffChapterCell,
  clampExpectedPayoffChapter,
  assessExpectedPayoffChapter,
  isExpectedPayoffOverdue,
  formatExpectedPayoffChapterLabel,
  detectDuplicateHookPlantings,
  type PayoffChapterClampReason,
  type ClampedExpectedPayoffChapter,
  type ExpectedPayoffStatus,
  type ExpectedPayoffAssessment,
  type DuplicateHookPlanting,
  type DuplicatePlantingHookInput,
} from "./utils/hook-payoff-chapter.js";
export {
  ActionSourceSchema,
  ActionPayloadSchema,
  CreateBookActionPayloadSchema,
  ContinuationImportActionPayloadSchema,
  FanficCreateActionPayloadSchema,
  GenerateCoverActionPayloadSchema,
  ImitationCreateActionPayloadSchema,
  InteractiveFilmCreateActionPayloadSchema,
  PlayStartActionPayloadSchema,
  samePlayChoice,
  RequestedIntentSchema,
  SkillIdSchema,
  ScriptCreateActionPayloadSchema,
  ScriptTargetFormatSchema,
  ShortRunActionPayloadSchema,
  SpinoffCreateActionPayloadSchema,
  StoryboardCreateActionPayloadSchema,
  WriteNextActionPayloadSchema,
  type ActionSource,
  type ActionPayload,
  type RequestedIntent,
  normalizeActionSource,
  normalizeActionPayload,
  normalizeSkillIdList,
  normalizeRequestedIntent,
  normalizePlayMode,
} from "./interaction/action-envelope.js";
export {
  ExecutionStatusSchema,
  ExecutionStateSchema,
  type ExecutionStatus,
  type ExecutionState,
  isTerminalExecutionStatus,
} from "./interaction/events.js";
export {
  PendingProposedActionSchema,
  InteractionMessageSchema,
  InteractionSessionSchema,
  type PendingProposedAction,
  type InteractionMessage,
  type InteractionSession,
  bindActiveBook,
  appendInteractionMessage,
  BookSessionSchema,
  SessionKindSchema,
  PlayModeSchema,
  type BookSession,
  type SessionKind,
  type PlayMode,
  createBookSession,
  appendBookSessionMessage,
} from "./interaction/session.js";
export {
  resolveProjectSessionPath,
  createProjectSession,
  loadProjectSession,
  persistProjectSession,
  resolveSessionActiveBook,
} from "./interaction/project-session-store.js";
export {
  loadBookSession,
  persistBookSession,
  listBookSessions,
  renameBookSession,
  deleteBookSession,
  bindBookSessionToBook,
  transitionSessionToWork,
  createAndPersistBookSession,
  SessionAlreadyBoundError,
} from "./interaction/book-session-store.js";
export {
  appendManualSessionMessages,
  appendTranscriptEvent,
  activeChainEvents,
  sessionsDir,
  readTranscriptEvents,
  confirmedRequestInstruction,
  nextTranscriptSeq,
  transcriptPath,
} from "./interaction/session-transcript.js";
export {
  cleanRestoredAgentMessages,
  committedMessageEvents,
  deriveBookSessionFromTranscript,
  restoreAgentMessagesFromTranscript,
} from "./interaction/session-transcript-restore.js";
export {
  MessageEventSchema,
  RequestCommittedEventSchema,
  RequestFailedEventSchema,
  RequestStartedEventSchema,
  SessionCreatedEventSchema,
  SessionMetadataUpdatedEventSchema,
  TranscriptEventSchema,
} from "./interaction/session-transcript-schema.js";
export type {
  TranscriptEvent,
  MessageEvent,
  RequestCommittedEvent,
  RequestFailedEvent,
  RequestStartedEvent,
  SessionCreatedEvent,
  SessionMetadataUpdatedEvent,
} from "./interaction/session-transcript-schema.js";
export { buildExportArtifact, writeExportArtifact, ChapterExportSourceError } from "./interaction/export-artifact.js";
export {
  normalizeTruthFileName,
  classifyTruthAuthority,
  type TruthAuthority,
} from "./interaction/truth-authority.js";
export {
  executeEditTransaction,
  planEditTransaction,
  computeChapterImpactPreview,
  recordChapterImpact,
  type EditRequest,
  type EditExecutionDeps,
  type ExecutedEditTransaction,
  type PlannedEditTransaction,
} from "./interaction/edit-controller.js";
// ── R104 批一/1805 号：定稿重开影响清单（engine-rs impact_analysis.rs 镜像）──
export {
  acknowledgeImpactNotices,
  appendApprovedSupersededVersion,
  approvedSupersededFileName,
  approvedSupersededRelativePath,
  computeImpactAnalysis,
  entityHitNames,
  IMPACT_NOTICES_FILE_NAME,
  impactNoticesRelativePath,
  parseApprovedSupersededFile,
  parseImpactNoticesFile,
  upsertImpactNotice,
  type ApprovedSupersededFile,
  type ImpactAnalysisInput,
  type ImpactAnalysisResult,
  type ImpactEntry,
  type ImpactEntityDelta,
  type ImpactNotice,
  type ImpactNoticeFile,
  type ImpactReason,
} from "./utils/impact-analysis.js";
// ── R121 批一/1830 号：审校发现的处置账本（engine-rs review_ledger.rs 镜像）──
export {
  applyReviewDisposition,
  defaultReviewLedgerFile,
  filterFindingsByLedger,
  findingLedgerKey,
  normalizeFindingText,
  nextLedgerEntryId,
  parseEvidenceAnchor,
  parseReviewLedgerFile,
  projectLedgerEntries,
  quoteHashOf,
  resolveEvidenceAnchor,
  resolveEvidenceAnchorShape,
  REVIEW_DISPOSITION_STATUSES,
  REVIEW_LEDGER_FILE_NAME,
  reviewLedgerRelativePath,
  REVIEW_LEDGER_STATUSES,
  REVIEW_LEDGER_VERSION,
  revokeReviewDisposition,
  UNCATEGORIZED_FINDING_CATEGORY,
  type ApplyDispositionInput,
  type ApplyDispositionResult,
  type EvidenceAnchor,
  type EvidenceAnchorShape,
  type FilteredFindings,
  type FindingLedgerKey,
  type LedgerFinding,
  type ReportedFinding,
  type ReviewDispositionStatus,
  type ReviewLedgerEntry,
  type ReviewLedgerEntryView,
  type ReviewLedgerFile,
  type ReviewLedgerStatus,
  type RevokeDispositionResult,
} from "./utils/review-ledger.js";
export { chapterReviewContentHash } from "./utils/chapter-review-hash.js";
export {
  SHORT_FICTION_DEFAULT_CHAPTERS,
  SHORT_FICTION_DEFAULT_COVER_SIZE,
  SHORT_FICTION_DEFAULT_CHARS_PER_CHAPTER,
  SHORT_FICTION_EN_DEFAULT_WORDS_PER_CHAPTER,
  ShortFictionOutlineAgent,
  ShortFictionWriterAgent,
  ShortFictionDraftReviewerAgent,
  ShortFictionPackagingAgent,
  validateShortFictionDraftForFinal,
  renderShortFictionDraftMarkdown,
  // 887 号 M3a：纯函数层跨引擎金标准面（production/short_fiction.rs 对应）
  ShortFictionBatchDraftSchema,
  measureShortFictionDraft,
  buildShortFictionChapterBatches,
  formatShortFictionChapterHeading,
  type ShortFictionOutline,
  type ShortFictionBatchDraft,
  type ShortFictionChapter,
  type ShortFictionSalesPackage,
  type ShortFictionReference,
  type ShortFictionLanguage,
} from "./agents/short-fiction.js";
export {
  generateShortFictionCover,
  runShortFictionProduction,
  reviseShortFictionProduction,
  extractResponsesImageBase64,
  resolveCoverApiKey,
  type ShortFictionCoverOptions,
  type ShortFictionCoverResult,
  type ShortFictionRunOptions,
  type ShortFictionRunResult,
  type ShortFictionRunRuntimes,
} from "./pipeline/short-fiction-runner.js";

// Narrative forecast (issue #342): non-canonical multi-branch story projection
export {
  FORECAST_DEFAULT_BRANCHES,
  FORECAST_DEFAULT_HORIZON,
  NarrativeForecastSchema,
  ForecastBranchSchema,
  type NarrativeForecast,
  type ForecastBranch,
  type ForecastBeat,
  type ForecastRisk,
  type ForecastStatus,
  type ForecastModelOutput,
} from "./forecast/schema.js";
export { ForecastStore, assertSafeForecastId, type ForecastStoreOptions } from "./forecast/store.js";
export {
  buildForecastContext,
  computeContextFingerprint,
  renderForecastContextMarkdown,
  type ForecastContext,
  type ForecastContextSections,
} from "./forecast/context-builder.js";
export { NarrativeForecastAgent, type ForecastGenerationInput } from "./forecast/agent.js";
export { renderForecastComparisonMarkdown, renderSelectedBranchPlanMarkdown } from "./forecast/render.js";
export {
  createNarrativeForecast,
  getNarrativeForecast,
  selectNarrativeBranch,
  type CreateNarrativeForecastOptions,
  type GetNarrativeForecastOptions,
  type SelectNarrativeBranchOptions,
  type NarrativeForecastCreateResult,
  type NarrativeForecastGetResult,
  type NarrativeForecastSelectResult,
} from "./forecast/runner.js";

// Agent (pi-agent integration)
export * from "./agent/index.js";

// LLM
export { createLLMClient, chatCompletion, createStreamMonitor, wrapLLMError, PartialResponseError, clampTemperatureForModel, type LLMClient, type LLMResponse, type LLMMessage, type StreamProgress, type OnStreamProgress } from "./llm/provider.js";
export {
  SERVICE_TO_PI_PROVIDER,
  resolveServicePreset,
  resolveServiceProviderFamily,
  resolveServicePiProvider,
  resolveServiceModelsBaseUrl,
  guessServiceFromBaseUrl,
  listModelsForService,
  listServicesWithModelCount,
  type ServicePreset,
  type ModelInfo,
} from "./llm/service-presets.js";
export { resolveServiceModel, ServiceApiKeyNotFoundError, type ResolvedModel } from "./llm/service-resolver.js";
export { loadSecrets, saveSecrets, getServiceApiKey, type SecretsFile } from "./llm/secrets.js";
export {
  COVER_PROVIDER_PRESETS,
  coverSecretKey,
  normalizeCoverBaseUrl,
  resolveCoverProviderPreset,
  type CoverProviderId,
  type CoverProviderPreset,
} from "./llm/cover-providers.js";
export { getAllEndpoints, getEndpoint, type InkosEndpoint, type InkosModel, type EndpointGroup } from "./llm/providers/index.js";
export { probeModelsFromUpstream, type ProbedModel } from "./llm/providers/probe.js";

// Agents
export * from "./agents/short-drama.js";
export { BaseAgent, type AgentContext } from "./agents/base.js";
export { ArchitectAgent, type ArchitectOutput } from "./agents/architect.js";
export { WriterAgent, type WriteChapterInput, type WriteChapterOutput, type TokenUsage } from "./agents/writer.js";
export { ContinuityAuditor, type AuditResult } from "./agents/continuity.js";
export { ReviserAgent, DEFAULT_REVISE_MODE, type ReviseOutput, type ReviseMode } from "./agents/reviser.js";
// 707 号：选后再析恢复（G14a/335）——fetchRankings/filterRankingsBySelection/
// RadarSelection 随 radar 域回收补齐（2.0 合并裁撤、Rust radar.rs 全量保留）。
export { RadarAgent, fetchRankings, filterRankingsBySelection, type RadarResult, type RadarRecommendation, type RadarSelection } from "./agents/radar.js";
export { FanqieRadarSource, QidianRadarSource, TextRadarSource, type RadarSource, type PlatformRankings, type RankingEntry } from "./agents/radar-source.js";
export { readBookRules } from "./agents/rules-reader.js";
export { buildWriterSystemPrompt } from "./agents/writer-prompts.js";
export { detectAIContent, type DetectionResult } from "./agents/detector.js";
export { analyzeDetectionInsights } from "./agents/detection-insights.js";
// 1703 号：敏感词分析 1.x 原版复活（上游 2.0 b399a8d3 退役；Rust sensitive_words.rs 是其逐字移植）。
export { analyzeSensitiveWords, type SensitiveWordIssue, type SensitiveWordMatch, type SensitiveWordResult } from "./agents/sensitive-words.js";
export { buildSettlerSystemPrompt, buildSettlerUserPrompt } from "./agents/settler-prompts.js";
export { FanficCanonImporter, type FanficCanonOutput } from "./agents/fanfic-canon-importer.js";
export * from "./prompts/short-fiction.js";

// Utils
export { isBookFoundationComplete } from "./utils/outline-paths.js";
export { fetchUrl, searchWeb } from "./utils/web-search.js";
export {
  runResearchReport,
  type ResearchDepth,
  type ResearchInput,
  type ResearchPurpose,
  type ResearchReport,
} from "./agents/researcher.js";
export { StateValidatorAgent } from "./agents/state-validator.js";
export { createInitialRuntimeState, loadRuntimeStateSnapshot, buildRuntimeStateArtifacts, saveRuntimeStateSnapshot, type RuntimeStateArtifacts } from "./state/runtime-state-store.js";
export { applyAuthorFactDeclaration, authorPrecedenceFacts, AUTHOR_FACT_ACTIONS, type AuthorFactAction, type AuthorFactDeclaration } from "./models/runtime-state.js";
export { splitChapters, type SplitChapter } from "./utils/chapter-splitter.js";
export * from "./translation/index.js";
export { countChapterLength, resolveLengthCountingMode, formatLengthCount, buildLengthSpec, defaultChapterLength, DEFAULT_CHAPTER_LENGTH_ZH, DEFAULT_CHAPTER_LENGTH_EN, type LengthLanguage } from "./utils/length-metrics.js";
export { createLogger, createStderrSink, createJsonLineSink, nullSink, type Logger, type LogSink, type LogLevel, type LogEntry } from "./utils/logger.js";
export { loadProjectConfig, GLOBAL_CONFIG_DIR, GLOBAL_ENV_PATH, isApiKeyOptionalForEndpoint } from "./utils/config-loader.js";
export { resolveEffectiveLLMConfig, LLMConfigurationError, type EffectiveLLMConfigResult, type EffectiveLLMDiagnostics, type LLMConfigCliOverrides, type LLMConfigMode, type LLMConsumer, type LLMValueSource } from "./utils/effective-llm-config.js";
export { loadLLMEnvLayers, mergeEnvMaps, studioIgnoredEnv, mergedLLMEnv, type LLMEnvLayers, type LLMEnvMap } from "./utils/llm-env.js";
export type { ContextCompressionCallback, ContextCompressionCategory, ContextCompressionEvent, ContextCompressionPhase } from "./models/context-compression.js";
export { computeAnalytics, type AnalyticsData, type TokenStats } from "./utils/analytics.js";
export { arbitrateRuntimeStateDeltaHooks, type HookArbiterDecision } from "./utils/hook-arbiter.js";

// Pipeline
export { PipelineRunner, type PipelineConfig, type ChapterPipelineResult, type WriteChaptersOptions, type ReviseResult, type ImportChaptersInput, type ImportChaptersResult, type TokenUsageSummary } from "./pipeline/runner.js";
export { commitAtomicFileSet, recoverAtomicFileSets } from "./utils/atomic-file-set.js";
// 707 号：timeline/series 域回收——199 号单文件原子替换 helper（Rust
// write_file_atomic 同构；2.0 合并时 index 导出被裁）。
export { writeTextAtomic } from "./utils/atomic-write.js";
export { Scheduler, type SchedulerConfig } from "./pipeline/scheduler.js";
export { detectChapter, loadDetectionHistory, type DetectChapterResult } from "./pipeline/detection-runner.js";
export { runScriptCreation, runStoryboardCreation, runInteractiveFilmCreation, createStoryboardAssetsManifest, type ScriptCreationRunOptions, type ScriptCreationRunResult, type StoryboardAssetsManifest, type StoryboardCreationRunOptions, type StoryboardCreationRunResult, type InteractiveFilmCreationRunOptions, type InteractiveFilmCreationRunResult, type StoryboardImageAsset, type StoryboardImageAssetVariant } from "./pipeline/script-storyboard-runner.js";
export { ScriptCreationAgent, StoryboardCreationAgent, InteractiveFilmCreationAgent, renderScriptSpec, renderStoryboardSpec, renderInteractiveFilmSpec, type ScriptCreationInput, type ScriptTargetFormat, type StoryboardCreationInput, type InteractiveFilmCreationInput } from "./agents/script-storyboard.js";

// State
export { BookWriteLockError, StateManager } from "./state/manager.js";
export { syncChapterWordCounts, type ChapterWordCountChange, type ChapterWordSyncDeps, type ChapterWordSyncResult } from "./state/chapter-word-sync.js";
export { deleteLatestChapter, type ChapterDeleteDeps, type DeleteLatestChapterOptions, type DeleteLatestChapterResult } from "./state/chapter-delete.js";
// R58/1676 号：回滚与删书的回收站（名称规则与产品引擎 state/trash.rs 同一条）。
export { ROLLBACK_TRUTH_FILES, pruneTrashBatchName, reserveRollbackBatch, reserveTrashDir, trashBatchName, trashBatchWrites, trashBook, trashedBookName } from "./state/trash.js";
// R60/1679 号：回收站的列出 / 恢复 / 清空（路由与错误码和产品引擎 server/trash_routes.rs 同口径）。
export {
  DEFAULT_TRASH_RETENTION_DAYS,
  MAX_TRASH_RETENTION_DAYS,
  TrashError,
  bookIdOfTrashEntry,
  listBookTrash,
  listChapterTrash,
  normalizeTrashRetentionDays,
  originalPathOfTrashEntry,
  purgeBookTrash,
  purgeChapterTrash,
  restoreBookFromTrash,
  restoreChapterTrash,
  sweepExpiredTrash,
  trashedAtOfRollbackBatch,
  trashedAtOfTrashEntry,
  trashDaysLeft,
  trashRetentionDaysFromRaw,
  trashSweepExpired,
  type BookTrashEntry,
  type ChapterTrashEntry,
  type RestoredTrashEntry,
  type SweptTrash,
  type TrashErrorCode,
  type TrashPathInfo,
} from "./state/trash.js";
// ── R91/1729 号：编辑会话耐久性（草稿恢复判定纯函数 + IndexedDB 值形态）──
export { shouldOfferDraft, draftStorageKey, editorBaselineHash, type EditorDraft, type DraftOfferDecision } from "./state/editor-draft.js";
// ── R103 批一/1799 号：正文批注（锚定四级重定位 + 按章边车形态）─────────
export {
  ANCHOR_FUZZY_HEAD,
  ANCHOR_PREFIX_TAIL,
  ANCHOR_SUFFIX_HEAD,
  MAX_ANNOTATION_CONTENT,
  MAX_ANNOTATION_CONTEXT,
  MAX_ANNOTATION_QUOTE,
  MAX_ANNOTATIONS_PER_CHAPTER,
  annotateView,
  annotationTrashFileName,
  annotationTrashRelativePath,
  annotationsFileName,
  annotationsRelativePath,
  locateAnchor,
  nextAnnotationId,
  nextReplyId,
  parseAnnotationsFile,
  parseAnnotationTrashFile,
  validateAnnotationInput,
  validateAnnotationReplyInput,
  type AnchorLocation,
  type AnchorStatus,
  type AnnotationAnchor,
  type AnnotationFile,
  type AnnotationItem,
  type AnnotationReply,
  type AnnotationStatus,
  type AnnotationTrashEntry,
  type AnnotationTrashFile,
  type AnnotationView,
} from "./utils/annotations.js";
// ── R103 批二/1802 号：批注统一修改（候选留存与修改报告解析）──
export {
  MAX_ANNOTATIONS_PER_REVISE,
  MAX_CANDIDATE_FIND,
  MAX_CANDIDATE_REPLACE,
  MAX_CANDIDATE_SUMMARY,
  applyCandidateBlock,
  candidatesFileName,
  candidatesRelativePath,
  parseCandidatesFile,
  parseModificationReport,
  stripReportFence,
  type AnnotationCandidateBlock,
  type AnnotationCandidateStatus,
  type AnnotationCandidatesFile,
  type ModificationReportBlock,
  type ParseModificationReportResult,
} from "./utils/annotation-candidates.js";
// ── R48a/1641 号：章节结构操作事务（engine-rs chapter_structure.rs 镜像）──
export {
  chapterSetRevision,
  mergeChapters,
  mergeContent,
  reorderChapters,
  reorderPlan,
  renumberAfterMerge,
  renumberAfterSplit,
  splitChapter,
  splitUtf16,
  ChapterStructureError,
  REVISION_CONFLICT_CODE,
  contentFingerprint,
  structureInvariant,
  assertStructureInvariants,
  appendStructureOpsLog,
  undoEligible,
  migrateDoubleDotArtifacts,
  undoLastStructureOperation,
  structureUndoStatus,
  type ChapterFingerprint,
  type StructureOp,
  type StructureOperationRecord,
  type RenumberedEntry,
  type StructureOutcome,
} from "./state/chapter-structure.js";
export {
  archiveChapterVersion,
  listChapterVersions,
  readChapterPlanDocument,
  readChapterUserBrief,
  readChapterVersion,
  saveChapterUserBrief,
  type ChapterVersion,
  type ChapterVersionSource,
} from "./state/chapter-workspace.js";
// ── R67/1712 号：版本保留计划纯函数（engine-rs state/version_prune.rs 镜像，
// golden/version-prune-vectors.json 双端同读）──
export {
  versionPrunePlan,
  VersionPruneParamsError,
  type VersionPruneInput,
  type VersionPruneParams,
  type VersionPrunePlan,
} from "./state/version-prune.js";
// ── R49/1644 号：卷/幕元数据纯函数（engine-rs state/volumes.rs 镜像）──
export {
  migrateChaptersOnVolumeDelete,
  projectVolumeGroups,
  sortVolumes,
  volumeIdsUnique,
  type VolumeGroup,
} from "./state/volumes.js";
export { loadChaptersFromPath, compareChapterSourceNames } from "./agent/chapter-import-source.js";
export { renderCurrentStateProjection, renderHooksProjection, renderChapterSummariesProjection } from "./state/state-projections.js";
export { applyRuntimeStateDelta, type RuntimeStateSnapshot } from "./state/state-reducer.js";
export { validateRuntimeState, type RuntimeStateValidationIssue } from "./state/state-validator.js";

// Notify
export { dispatchNotification, dispatchWebhookEvent, type NotifyMessage } from "./notify/dispatcher.js";
export type { NotifyFormat } from "./notify/format.js";
export type { TelegramConfig } from "./notify/telegram.js";
export type { FeishuConfig } from "./notify/feishu.js";
export type { WechatWorkConfig } from "./notify/wechat-work.js";
export type { WebhookConfig, WebhookEvent, WebhookPayload } from "./notify/webhook.js";

export async function sendTelegram(
  config: import("./notify/telegram.js").TelegramConfig,
  message: string,
  format?: import("./notify/format.js").NotifyFormat,
): Promise<void> {
  const transport = await import("./notify/telegram.js");
  await transport.sendTelegram(config, message, format);
}

export async function sendFeishu(
  config: import("./notify/feishu.js").FeishuConfig,
  title: string,
  text: string,
  format?: import("./notify/format.js").NotifyFormat,
): Promise<void> {
  const transport = await import("./notify/feishu.js");
  await transport.sendFeishu(config, title, text, format);
}

export async function sendWechatWork(
  config: import("./notify/wechat-work.js").WechatWorkConfig,
  text: string,
  format?: import("./notify/format.js").NotifyFormat,
): Promise<void> {
  const transport = await import("./notify/wechat-work.js");
  await transport.sendWechatWork(config, text, format);
}

export async function sendWebhook(
  config: import("./notify/webhook.js").WebhookConfig,
  payload: import("./notify/webhook.js").WebhookPayload,
): Promise<void> {
  const transport = await import("./notify/webhook.js");
  await transport.sendWebhook(config, payload);
}

// ── Interactive Film (story graph) ──
export {
  StoryGraphSchema,
  StoryNodeSchema,
  ChoiceSchema,
  VariableSchema,
  EndingSchema,
  ConditionSchema,
  EffectSchema,
  type StoryGraph,
  type StoryNode,
  type Choice,
  type Variable,
  type Ending,
  type Condition,
  type Effect,
  type VarValue,
  type NodeType,
} from "./interactive-film/graph-schema.js";
export {
  evaluateCondition,
  applyEffects,
  visibleChoices,
  initVarState,
  type VarState,
} from "./interactive-film/evaluator.js";
export {
  validateStoryGraph,
  reviewStoryGraph,
  type ValidationReport,
  type ValidationIssue,
} from "./interactive-film/validation.js";
export {
  loadStoryGraph,
  saveStoryGraph,
  storyGraphPath,
} from "./interactive-film/graph-store.js";
export {
  materializeStoryGraph,
  type MaterializeStoryGraphInput,
} from "./interactive-film/generate.js";
export {
  WorldAnchorSchema,
  CharacterSchema,
  VoiceProfileSchema,
  type WorldAnchor,
  type Character,
  type VoiceProfile,
} from "./interactive-film/graph-schema.js";
export {
  StoryGraphDeltaSchema,
  applyStoryGraphDelta,
  type StoryGraphDelta,
} from "./interactive-film/delta.js";
export {
  applyGraphDelta,
  loadAuthoringState,
  revertToSnapshot,
  authoringStatePath,
  type AuthoringState,
} from "./interactive-film/authoring-store.js";
export {
  buildWorldAnchorDelta,
  buildAddVariableDelta,
  buildDefineEndingDelta,
  buildRemoveNodeDelta,
  buildConnectChoiceDelta,
  buildUpsertCharactersDelta,
} from "./interactive-film/authoring-tools.js";
export { summarizeStoryGraph, buildFilmAuthoringContext } from "./interactive-film/film-context.js";
export {
  generateNodeImage,
  defaultNodeImageDeps,
  type NodeImageDeps,
} from "./interactive-film/node-image.js";
export {
  enumerateRuntimePaths,
  type RuntimePath,
} from "./interactive-film/paths.js";
export { analyzePathDistribution } from "./interactive-film/path-analysis.js";
export { exportInk } from "./interactive-film/export-ink.js";
export { buildPlayableHtml } from "./interactive-film/export-html.js";
export { ingestMaterial, type IngestMaterialInput, type MaterialAsset } from "./materials/ingest.js";
export { runWorkerAgent, type WorkerAgentOptions } from "./agent/worker-agent.js";
export { compileStyleGuide } from "./agents/style-guide.js";
export { LLM_API_FORMATS, isLLMApiFormat, toPiApi, type LLMApiFormat } from "./llm/api-format.js";
export * from "./harness/index.js";

// ── R36 会话树化（636-639 号；692 号重施——studio 分支切换器消费面）──
export {
  branchBookSession,
  deriveSessionBranchPoints,
  projectSessionTree,
  sessionTreeProjection,
  BranchTargetNotFoundError,
  type BranchBookSessionResult,
  type SessionBranchPoint,
  type SessionBranchPointsResult,
  type SessionTreeProjection,
} from "./interaction/session-branch.js";

// ── 702 号：只读 MemoryDB Mini 端口（legacy memory.db SELECT 面）──
export { MemoryDBReadonly, type StoredSummary, type StoredReviewMetric, type StoredQualityDebt } from "./state/memory-db-readonly.js";
export { extractCharacterCandidates, parseEntityRoster, resolveRosterCandidates, renderEntityRoster, applyRosterConfirmation, type RosterEntity } from "./utils/entity-roster.js";

// ── 701 号：fork 分析投影面回收（承诺账本/张力/遥测/反AI 种子——studio 路由消费）──
export { globalRunLog, projectRunLog, recordRunLogCall, type RunLogRecordInput } from "./utils/run-log.js";
export {
  buildPromiseTimeline,
  detectPacingDebts,
  detectWeakHookRuns,
  resolvePromiseUrgency,
} from "./utils/promise-ledger.js";
export { buildQualityTrend } from "./utils/quality-trend.js";
export { listAvailableGenres, readGenreProfile, getBuiltinGenresDir } from "./agents/genre-reader.js";
export type { GenreProfile } from "./models/genre-profile.js";
export { analyzeTensionCurve, parseChapterSummariesMarkdown, buildTensionCurve, detectTensionWarnings } from "./utils/tension-curve.js";
export {
  ANTI_AI_RULE_SEEDS,
  validateAntiAiRule,
  type AntiAiRule,
  type RuleValidateResult,
} from "./utils/rule-experience-engine.js";
// ── 705 号：fork 导出恢复（G5/351 拆书 + G13 经验合并；2.0 合并时模块存活而 index 导出被裁，
// studio 写面路由经 @actalk/inkos-core 动态导入消费）──
export {
  analyzePacingStats,
  buildDeconstructionExport,
  buildEvidenceIndex,
  deriveCharacterDossier,
  renderDeconstructionExport,
  DECONSTRUCTION_DEPTHS,
  type DeconstructionDepth,
  type DeconChapter,
  type PacingStats,
} from "./utils/deconstruction.js";
export {
  antiAiRuleCanonicalForm,
  antiAiRuleContentHash,
  antiAiRulePackHash,
  composeAntiAiGuidance,
  mergeExperienceEntries,
  renderAntiAiFixGuidance,
  renderExperienceGuidance,
  resolveAntiAiRulesWithSeeds,
  scanAntiAiRules,
  type AntiAiHit,
  type AntiAiRuleType,
  type AntiAiRulesWithSeeds,
  type AntiAiSeverity,
  type ExperienceEntry,
  type ExperienceKind,
} from "./utils/rule-experience-engine.js";

// ── fork 资产库（G4/339 号系列；2.0 无此面，studio asset-library-store 消费）──
export {
  assetContentHash,
  buildAssetLibraryExport,
  GENRE_BASE_SEEDS,
  PROGRESSION_MODE_SEEDS,
  mergeAssetLibrary,
  parseAssetLibraryImport,
  previewAssetLibraryImport,
  renderAdoptionHeader,
  renderAssetGuidanceBlock,
  sortAssets,
  validateLibraryAsset,
  ASSET_LIBRARY_VERSION,
  type AssetImportResult,
  type AssetKind,
  type AssetLibraryPackage,
  type AssetMergeResult,
  type AssetValidateResult,
  type LibraryAsset,
} from "./utils/asset-library.js";

// ── 自动导演产品化契约（G6/352 号系列；DirectorPanel/directions 面消费）──
export {
  InspirationCardSchema,
  buildDirectionCandidatesPrompt,
  parseDirectionCandidates,
  resolveDirectorRunPlan,
  nextDirectorStage,
  DIRECTOR_CONTRACT,
  DIRECTOR_RUN_MODES,
  DIRECTOR_STAGES,
  type DirectionCandidate,
  type DirectorContract,
  type DirectorRunMode,
  type DirectorRunPlan,
  type DirectorStage,
  type InspirationCard,
} from "./models/director.js";

// ── 续跑建议（G9/344 号；GET /books/:id/director 的 resumeAdvice 消费面）──
export {
  formatResumeHint,
  resolveResumeAdvice,
  RESUME_ACTIONS,
  type ResumeAction,
  type ResumeAdvice,
  type ResumeAdviceInput,
} from "./utils/resume-advice.js";

// R41/564 号：token 计量服务（TS 镜像，563 号 Rust 侧同批语义；双端共享 golden）。
export { TokenMeter } from "./utils/token-meter.js";
export type {
  MeterSource,
  SurfaceNode,
  UsageAnchor,
  TokenMeterSnapshot,
} from "./utils/token-meter.js";

// ── 715 号：卷级归并 + story 台账 Markdown 族（ConsolidatorAgent 消费面；
//    双端对照 leaf.json render_*_snapshot 向量）──
export { ConsolidatorAgent, type ConsolidationResult } from "./agents/consolidator.js";
// parseChapterSummariesMarkdown 不在此重复导出——tension-curve.js 已有同构
// 版本在导出面（2.0 独立演进），story-markdown 内部版本供模块族自洽。
export {
  renderSummarySnapshot,
  renderHookSnapshot,
  parsePendingHooksMarkdown,
  parseCurrentStateFacts,
} from "./utils/story-markdown.js";
export { rerunPromotionPass, type PromotionPassResult } from "./utils/hook-promotion.js";

// ── 716 号：实体卡 Codex 化（R10/375 系；CodexPanel 消费面）+ Context Lens
//    （R21/391 上下文装配透明投影；ContextLensPanel 消费面）——模块在树导出被裁。──
export {
  deriveCodexCards,
  matchCodexCards,
  renderCodexBlock,
  reviseCodexCard,
  CODEX_LIMITS,
  type CodexMatch,
  type CodexRelationship,
  type EntityCodexCard,
  // R107/1826 号：关系立场闭集 + 读面单源（GET codex 双腿共用）+ 图谱度量层。
  RELATIONSHIP_KIND_IDS,
  normalizeRelationshipKind,
  relationshipKindLabel,
  relationshipKindSuffix,
  mergeCodexView,
  buildRelationshipGraph,
  type RelationshipKind,
  type RelationshipGraph,
  type RelationshipGraphEdge,
  type RelationshipGraphNode,
} from "./utils/entity-codex.js";
export {
  buildContextLens,
  CONTEXT_LENS_VERSION,
  type ContextLens,
  type ContextLensCompression,
  type ContextLensEntry,
  type ContextLensRank,
} from "./utils/context-lens.js";

// ── 717 号：写作质量面（BookDetail 重修设定/质量评估/反检测消费）——
//    ai-tells 结构规则检测（零 LLM）+ book-eval 启发式质量评估 + 生产能力
//    绑定表（draft 管线激活透传）。双端对偶 ai_tells.rs / book_eval.rs。──
export { analyzeAITells, type AITellIssue, type AITellResult } from "./agents/ai-tells.js";
export {
  evaluateBookQuality,
  computeChapterEvalScore,
  type ChapterEval,
  type BookEval,
  type EvaluateBookQualityOptions,
} from "./utils/book-eval.js";
export {
  resolveProductionSkillActivations,
  PRODUCTION_SKILL_IDS,
  NON_LONG_PRODUCTION_CAPABILITIES,
  type ProductionSkillCapability,
} from "./skills/production-bindings.js";
export { compareByCodePoint, findChapterFileByNumber } from "./utils/chapter-files.js";

// ── 718 号：混合检索面（RecallTestCard 召回测试消费）——FTS 索引当前演进版
//    在树 + RRF 融合/向量相似度/嵌入客户端；MemoryDB 语义缓存 2.0 未接线
//    （hybrid-search 路由语义面降级 fts5-fallback，接线后自动升级）。──
export { LocalSearchIndex, tokenizeSearchText, type SearchDocument, type SearchHit } from "./retrieval/local-search.js";
// ── R47/1640 号：全局搜索纯函数核（engine-rs global_search.rs 镜像）──
export {
  buildHighlightSnippet,
  findQueryMatch,
  findWeightedFieldMatch,
  queryTokens,
  SEARCH_CONTEXT_AFTER,
  SEARCH_CONTEXT_BEFORE,
  SNIPPET_ELLIPSIS,
  type HighlightSnippet,
  type WeightedFieldMatch,
} from "./retrieval/global-search.js";
export { createEmbeddingClient, type EmbeddingConfig } from "./retrieval/embedding-client.js";
export type { EmbeddingClient } from "./retrieval/semantic-retrieval.js";
export { topKBySimilarity, reciprocalRankFusion } from "./retrieval/semantic-retrieval.js";
