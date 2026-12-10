import { z } from "zod";

export const ChapterMemoSchema = z.object({
  chapter: z.number().int().min(1),
  goal: z.string().min(1),
  body: z.string().min(1),
  threadRefs: z.array(z.string()),
}).strict();

export type ChapterMemo = z.infer<typeof ChapterMemoSchema>;

export const ChapterIntentSchema = z.object({
  chapter: z.number().int().min(1),
  goal: z.string().min(1),
}).strict();

export type ChapterIntent = z.infer<typeof ChapterIntentSchema>;

export const ContextSourceSchema = z.object({
  source: z.string().min(1),
  reason: z.string().min(1),
  excerpt: z.string().optional(),
  // R112/1828 号宽容化：Rust 侧 ContextSource 无此字段（deny_unknown_fields），
  // Rust 写出的 context.json 恒不带本键——TS 读面必填即拒收双腿共享工件。
  // 保护判定不依赖本键（isProtectedContextSource 按 source 查保护集，与 Rust
  // `is_protected_context_source` 1:1 同构）；TS 装配写入面仍照写。
  protection: z.enum(["protected", "compressible"]).optional(),
  // R112/1828 号：条目内容指纹（沿用 R104 批二的结构化状态键名——来源章正文
  // 指纹）。可选：装配面按来源可用性携带；Lens 条目透传，缺省即缺失清单口径。
  sourceFingerprint: z.string().min(1).optional(),
  // R112 批二/1842 号：装配时新鲜度（状态行携带指纹时，与来源章当前正文指纹
  // 比对的结论）。缺省 = 行未携带指纹，不判定不臆测；unknown = 指纹在场但来源
  // 章文件不可读（无法核实）。Lens 条目透传。
  freshnessStatus: z.enum(["fresh", "stale", "unknown"]).optional(),
}).strict();

export type ContextSource = z.infer<typeof ContextSourceSchema>;

export const ContextPackageSchema = z.object({
  chapter: z.number().int().min(1),
  selectedContext: z.array(ContextSourceSchema),
}).strict();

export type ContextPackage = z.infer<typeof ContextPackageSchema>;

export const ChapterTraceSchema = z.object({
  chapter: z.number().int().min(1),
  plannerInputs: z.array(z.string()),
  composerInputs: z.array(z.string()),
  selectedSources: z.array(z.string()),
  contextTiers: z.object({
    protectedSources: z.array(z.string()),
    compressibleSources: z.array(z.string()),
  }).strict(),
  tokenBudget: z.object({
    protectedTokens: z.number().int().nonnegative(),
    compressibleTokens: z.number().int().nonnegative(),
    totalSelectedTokens: z.number().int().nonnegative(),
  }).strict(),
  compression: z.object({
    compiledSource: z.string().min(1),
    protectedSources: z.array(z.string()),
    compressedSources: z.array(z.string()),
    protectedTokens: z.number().int().nonnegative(),
    compressibleTokens: z.number().int().nonnegative(),
    budgetTokens: z.number().int().nonnegative(),
    // R112/1828 号：压缩前被编译的原始来源与逐源 token（Lens 的
    // preCompressionSources 透传数据源——Rust TraceCompression 同键既有；此前
    // TS strict 缺键，端点对带键工件恒 ZodError 500）。
    sourceTokens: z.array(z.object({
      source: z.string().min(1),
      tokens: z.number(),
    }).strict()).optional(),
  }).strict().optional(),
  retrieval: z.object({
    engine: z.literal("sqlite-fts5-bm25"),
    query: z.string(),
    selectionMode: z.enum(["semantic", "complete"]),
    candidates: z.array(z.object({
      id: z.string(),
      kind: z.string(),
      source: z.string(),
      score: z.number(),
    }).strict()),
    semanticSelectedIds: z.array(z.string()),
  }).strict().optional(),
  // R112 批二/1842 号：实体卡注入的关闭观测（AW9 分组已关闭/书不匹配两类的
  // 产生点留痕）。closed = 场景命中却未注入的卡片（容量封顶/同名覆盖/书域圈
  // 定）；Lens 按闭集映射为 group-closed / book-mismatch。空关闭面不带键。
  codex: z.object({
    closed: z.array(z.object({
      /** 卡名（codex/<name> 或 codex-series/<name> 的来源标识）。 */
      name: z.string().min(1),
      layer: z.enum(["book", "series"]),
      /** capacity = 命中数前 8 封顶被裁；override = book 同名条目覆盖；
       *  book-scope = 条目 books 绑定不含当前书。 */
      kind: z.enum(["capacity", "override", "book-scope"]),
      /** book-scope 专属：条目绑定的书 id 列表（detail 面数据源）。 */
      books: z.array(z.string().min(1)).optional(),
    }).strict()),
  }).strict().optional(),
  notes: z.array(z.string()),
}).strict();

export type ChapterTrace = z.infer<typeof ChapterTraceSchema>;
