import { z } from "zod";
import { LengthTelemetrySchema, LengthSpecSchema } from "./length-governance.js";
import { ObservationSchema } from "./observation.js";

// 714 号：审改流域章态（Rust models/chapter.rs ChapterStatus 14 态为真源镜像，
// serde rename 同名串）。可选键——2.0 索引存量文件无此键；approve/reject 写
// 面落盘后须可被本 schema 再读（709 号「strict 裁剪自毁键」教训：写入成功
// ≠ 产物可再消费）。
export const CHAPTER_STATUSES = [
  "card-generated",
  "drafting",
  "drafted",
  "auditing",
  "audit-passed",
  "audit-failed",
  "state-degraded",
  "revising",
  "ready-for-review",
  "approved",
  "rejected",
  "published",
  "imported",
  "needs-revision",
] as const;

// R115/1794 号：从行内对象抽成具名 schema——schema-parity 守卫按配对名取
// zod 面（Rust 侧登记名 pendingStateProjection），形状不变。
export const PendingStateProjectionSchema = z.object({
  status: z.literal("degraded"), lastAppliedChapter: z.number().int().min(0),
  missingStages: z.array(z.literal("state-projection")).length(1), code: z.string().min(1),
}).strict();

export const ChapterMetaSchema = z.object({
  number: z.number().int().min(1),
  title: z.string(),
  status: z.enum(CHAPTER_STATUSES).optional(),
  wordCount: z.number().int(),
  createdAt: z.string().datetime(),
  updatedAt: z.string().datetime(),
  // 792 号：observations/provenance——R115/1794 号起 Rust 结构体已补齐二字段
  //（读进再写出逐字保留，792「读宽容、写保留」的写侧兑现）。
  observations: z.array(ObservationSchema).optional(),
  // 717 号：审查问题清单（Rust ChapterMeta.audit_issues serde default 空 vec
  // 镜像；book-eval 质量评估消费，存量索引文件无此键完全兼容）。
  auditIssues: z.array(z.string()).optional(),
  // 792 号：length_warnings 镜像（Rust serde default 空 vec 恒序列化——
  // bookDetail 响应行键对齐；存量索引无此键完全兼容）。
  lengthWarnings: z.array(z.string()).optional(),
  // R49/1644 号：卷归属（book.json.writing.volumes 的卷 id；null 不落键=
  // 未分组归「正文」默认卷）。组织面键，不进装配注入。
  volumeId: z.string().optional(),
  provenance: z.enum(["generated", "imported", "edited"]).optional(),
  // 上游 2.0：状态投影降级标记（STATE_PROJECTION_GAP 恢复契约；缺省不落键
  // =健康态零漂移，与上方 optional 家族同一宽容读/保守写口径）。
  pendingStateProjection: PendingStateProjectionSchema.optional(),
  lengthTelemetry: LengthTelemetrySchema.optional(),
  lengthSpec: LengthSpecSchema.optional(),
  tokenUsage: z.object({
    promptTokens: z.number().int(),
    completionTokens: z.number().int(),
    totalTokens: z.number().int(),
  }).strict().optional(),
  // R115/1794 号：Rust 腿独有键转 optional（approve/检测面写）。此前 strict
  // 拒收 → Rust 写的索引在 Node 腿 ZodError → 容忍重建 → 审计元数据静默丢失
  //（1699 族反向：strict 拒收的容忍读放大）。读宽容；TS 写面不发这些键。
  reviewNote: z.string().optional(),
  detectionScore: z.number().optional(),
  detectionProvider: z.string().optional(),
  detectedAt: z.string().optional(),
}).strict();

export type ChapterMeta = z.infer<typeof ChapterMetaSchema>;
