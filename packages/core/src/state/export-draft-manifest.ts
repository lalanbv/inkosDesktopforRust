/**
 * R96 批二（1741 号）：出稿清单与目录页码 CSS——纯函数双端单源。
 *
 * 出稿清单 = 整书/按卷出稿的结构面（章序列+卷分组+章题），供前端组装
 * 整书 HTML（TOC 锚点 id=ch-{number}）与批三产物校验。卷分组语义单源 =
 * projectVolumeGroups（R49，state/volumes.ts；Rust state/volumes.rs 镜像）
 * ——本函数内部调用它并补章题投影。
 *
 * TOC 页码回填：Paged.js `target-counter(attr(href url), page)`——目录锚
 * `href="#ch-{number}"` 对应章题 `id="ch-{number}"`，页码由分页引擎求值。
 */
import { projectVolumeGroups } from "./volumes.js";
import type { BookVolume } from "../models/book.js";

/** 章（出稿面最小投影；卷归属由分组函数承接）。 */
export interface ManifestChapter {
  readonly number: number;
  readonly title: string;
  readonly volumeId?: string | null;
}

/** 卷元数据最小投影。 */
export interface ManifestVolume {
  readonly id: string;
  readonly title: string;
  readonly order: number;
}

/** 出稿清单（整书/按卷出稿结构面；键面与 Rust serde struct 对齐）。 */
export interface ExportDraftManifest {
  readonly bookTitle: string;
  readonly volumes: ReadonlyArray<{
    readonly volumeId: string | null;
    readonly title: string | null;
    readonly chapters: ReadonlyArray<{ readonly number: number; readonly title: string }>;
  }>;
}

/**
 * 出稿清单生成：卷按 order 升序各一组、未分组归默认卷（title=null）殿后、
 * 组内章 number 升序——组织语义单源复用 projectVolumeGroups，章题由输入
 * 元数据映射回填。
 */
export function buildExportDraftManifest(
  bookTitle: string,
  chapters: ReadonlyArray<ManifestChapter>,
  volumes: ReadonlyArray<ManifestVolume>,
): ExportDraftManifest {
  const titleByNumber = new Map(chapters.map((c) => [c.number, c.title] as const));
  const groups = projectVolumeGroups(
    volumes.map((v) => ({ id: v.id, title: v.title, order: v.order })),
    chapters.map((c) => ({
      number: c.number,
      volumeId: c.volumeId == null ? undefined : c.volumeId,
    })),
  );
  return {
    bookTitle,
    volumes: groups.map((group) => ({
      volumeId: group.volumeId,
      title: group.title,
      chapters: group.chapters.map(
        (number) => ({ number, title: titleByNumber.get(number) ?? "" }),
      ),
    })),
  };
}

/** TOC 页码回填 CSS（Paged.js target-counter；整书模式组件注入）。 */
export const TOC_CSS =
  "nav.toc{break-after:page}nav.toc a{text-decoration:none;color:inherit}nav.toc a::after{content:target-counter(attr(href url),page)}\n";
