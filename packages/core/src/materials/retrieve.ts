import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { safeChildPath } from "../utils/path-safety.js";
import { toPosixPath } from "../utils/posix-path.js";
import { MaterialAssetSchema, type MaterialAsset, type MaterialPurpose } from "./ingest.js";
import { isolateDerivedDb, isSqliteCorruptionMessage } from "../state/db-integrity.js";
import {
  LocalSearchIndex,
  splitMarkdownForSearch,
  type SearchDocument,
} from "../retrieval/local-search.js";

/**
 * 派生索引「打开即检」（1745 号；与 Rust `LocalSearchIndex::open_derived_with_isolation`
 * 同语义）。打开失败且错误属损坏类（file is not a database / disk image is
 * malformed …）→ 旧库连同附属改名 `<原名>.corrupt-<毫秒>`（隔离不删除）后重开；
 * 非损坏类失败（锁竞争 / IO / 权限 …）原样抛出——库是健康的。返回实际可用的索引
 * 与隔离诊断（未隔离时 null）。
 */
export function openRetrievalIndexWithIsolation(
  dbPath: string,
  nowMs: number = Date.now(),
): { index: LocalSearchIndex; isolated: string | null; error: string | null } {
  try {
    return { index: new LocalSearchIndex(dbPath), isolated: null, error: null };
  } catch (error) {
    if (!isSqliteCorruptionMessage(String(error))) throw error;
    const isolated = isolateDerivedDb(dbPath, nowMs);
    return { index: new LocalSearchIndex(dbPath), isolated, error: String(error) };
  }
}

export interface RetrieveMaterialsInput {
  readonly query: string;
  readonly purpose?: MaterialPurpose;
  readonly limit?: number;
}

export interface RetrievedMaterial {
  readonly id: string;
  readonly title: string;
  readonly kind: MaterialAsset["kind"];
  readonly purpose: MaterialPurpose;
  readonly source: string;
  readonly markdownPath: string;
  readonly score: number;
  readonly excerpt: string;
  readonly charStart: number;
  readonly charEnd: number;
}

const DEFAULT_LIMIT = 5;
const MAX_LIMIT = 12;
const MATERIAL_SCOPE = "archived-materials";

export async function retrieveMaterials(
  projectRoot: string,
  input: RetrieveMaterialsInput,
): Promise<RetrievedMaterial[]> {
  const assets = await listMaterialAssets(projectRoot);
  const documents: SearchDocument[] = [];
  for (const asset of assets) {
    const markdownPath = safeChildPath(projectRoot, asset.markdownPath);
    const markdown = await readFile(markdownPath, "utf-8");
    const normalizedPath = toPosixPath(asset.markdownPath);
    splitMarkdownForSearch(markdown).forEach((segment, index) => {
      documents.push({
        id: `material:${asset.id}:${index}`,
        scope: MATERIAL_SCOPE,
        kind: `material:${asset.purpose}`,
        source: `${normalizedPath}:${segment.charStart}-${segment.charEnd}`,
        title: [asset.title, segment.heading].filter(Boolean).join(" · "),
        body: segment.body,
        metadata: {
          assetId: asset.id,
          assetTitle: asset.title,
          assetKind: asset.kind,
          purpose: asset.purpose,
          source: asset.source,
          markdownPath: normalizedPath,
          charStart: segment.charStart,
          charEnd: segment.charEnd,
        },
      });
    });
  }

  // 1745 号（与 Rust LocalSearchIndex::open_derived_with_isolation 同语义）：
  // `.inkos/retrieval.db` 是派生索引——打开失败且属**损坏类**才隔离重建（旧库
  // 连同附属改名 corrupt-<毫秒>，隔离不删除；重建由下方 replaceScope 完成）。
  // 非损坏类失败原样抛出（库是健康的，隔离=丢掉整本多作用域索引）。TS 腿此前
  // 没有任何处置：真损坏时每次检索都抛，自愈面缺失。
  const opened = openRetrievalIndexWithIsolation(join(projectRoot, ".inkos", "retrieval.db"));
  const searchIndex = opened.index;
  if (opened.isolated !== null || opened.error !== null) {
    console.warn(
      `[core] retrieval.db 损坏：旧库已隔离并重建（派生库，重建不丢用户数据）: ${opened.isolated ?? "隔离失败"} (${opened.error ?? ""})`,
    );
  }
  try {
    searchIndex.replaceScope(MATERIAL_SCOPE, documents);
    const limit = normalizeLimit(input.limit);
    const ranked = searchIndex.search(input.query, {
      scope: MATERIAL_SCOPE,
      kinds: input.purpose ? [`material:${input.purpose}`] : undefined,
      limit: Math.min(MAX_LIMIT * 4, limit * 4),
    }).map((hit) => materialFromHit(hit.metadata, hit.score, hit.body));
    const seen = new Set<string>();
    return ranked.filter((result) => {
      if (seen.has(result.id)) return false;
      seen.add(result.id);
      return true;
    }).slice(0, limit);
  } finally {
    searchIndex.close();
  }
}

async function listMaterialAssets(projectRoot: string): Promise<MaterialAsset[]> {
  const materialsDir = join(projectRoot, ".inkos", "materials");
  let entries: string[] = [];
  try {
    entries = await readdir(materialsDir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
  const assets: MaterialAsset[] = [];
  for (const entry of entries) {
    if (!entry.endsWith(".json")) continue;
    const raw = await readFile(join(materialsDir, entry), "utf-8");
    assets.push(MaterialAssetSchema.parse(JSON.parse(raw)));
  }
  return assets;
}

function normalizeLimit(limit: number | undefined): number {
  if (!Number.isFinite(limit ?? DEFAULT_LIMIT)) return DEFAULT_LIMIT;
  return Math.max(1, Math.min(MAX_LIMIT, Math.floor(limit ?? DEFAULT_LIMIT)));
}

function materialFromHit(
  metadata: Readonly<Record<string, unknown>> | undefined,
  score: number,
  excerpt: string,
): RetrievedMaterial {
  const value = metadata ?? {};
  return {
    id: String(value.assetId ?? ""),
    title: String(value.assetTitle ?? ""),
    kind: String(value.assetKind ?? "text") as MaterialAsset["kind"],
    purpose: String(value.purpose ?? "general") as MaterialPurpose,
    source: String(value.source ?? ""),
    markdownPath: String(value.markdownPath ?? ""),
    score,
    excerpt,
    charStart: Number(value.charStart ?? 0),
    charEnd: Number(value.charEnd ?? excerpt.length),
  };
}
