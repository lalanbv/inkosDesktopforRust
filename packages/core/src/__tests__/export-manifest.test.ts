import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  buildExportDraftManifest,
  TOC_CSS,
  type ExportDraftManifest,
} from "../state/export-draft-manifest.js";
import type { BookVolume } from "../models/book.js";
import type { ChapterMeta } from "../models/chapter.js";

/**
 * R96 批二（1741 号）：出稿清单与 TOC 页码 CSS——共享 golden 双端同读
 * （Rust utils/export_draft.rs include_str! 同文件逐值断言）。组织语义
 * 单源=projectVolumeGroups（R49 镜像），本测试证明清单投影消费该分组。
 */
describe("出稿清单 golden（R96 批二/1741 号）", () => {
  const here = dirname(fileURLToPath(import.meta.url));
  const golden = JSON.parse(
    readFileSync(join(here, "golden", "export-manifest-vectors.json"), "utf-8"),
  ) as {
    bookTitle: string;
    inputChapters: ReadonlyArray<Pick<ChapterMeta, "number" | "title"> & { volumeId?: string }>;
    inputVolumes: ReadonlyArray<BookVolume>;
    expectedManifest: ExportDraftManifest;
    tocCssCanonical: string;
  };

  it("夹具输入 → 清单（卷序/默认卷殿后/组内章升序+章题回填）", () => {
    const manifest = buildExportDraftManifest(
      golden.bookTitle,
      golden.inputChapters.map((c) => ({
        number: c.number,
        title: c.title,
        volumeId: c.volumeId ?? null,
      })),
      golden.inputVolumes,
    );
    expect(manifest).toEqual(golden.expectedManifest);
  });

  it("TOC CSS==canonical（字节钉定）", () => {
    expect(TOC_CSS).toBe(golden.tocCssCanonical);
    // target-counter 页码回填形态（Paged.js 约定）
    expect(TOC_CSS).toContain("content:target-counter(attr(href url),page)");
    // TOC 页后分页（正文起新页）
    expect(TOC_CSS).toContain("break-after:page");
  });
});
