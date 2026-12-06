/**
 * R115/1794 号：章索引键面回写保真——TS 腿对共享 golden 的parse面断言
 * （Rust 镜像 `engine-rs/tests/chapter_index_key_fidelity.rs`，两侧逐字同读
 * `golden/chapter-index-key-fidelity.json`）。
 *
 * 咬两口：
 * 1. Node 写的行（R115 四键在场）过 ChapterMetaSchema——生产 schema 接受
 *    双端样本（样本值取自生产写入点字面）。
 * 2. Rust 写的行（独有四键 reviewNote/detectionScore/detectionProvider/
 *    detectedAt）容忍读——此前 strict 拒收 → ZodError → 容忍重建 → 审计
 *    元数据静默丢失（1699 族反向）。变异咬合面：从 ChapterMetaSchema 摘掉
 *    任一新增可选键，本用例红。
 */
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { ChapterMetaSchema } from "../models/chapter.js";

const here = dirname(fileURLToPath(import.meta.url));
const golden = JSON.parse(
  readFileSync(join(here, "golden/chapter-index-key-fidelity.json"), "utf-8"),
) as {
  nodeWrittenRow: Record<string, unknown>;
  rustWrittenRow: Record<string, unknown>;
  plainRow: Record<string, unknown>;
  statuslessRow: Record<string, unknown>;
};

describe("R115 章索引键面回写保真（双端同读 golden）", () => {
  it("Node 写的行过 ChapterMetaSchema 且四键保留", () => {
    const parsed = ChapterMetaSchema.parse(golden.nodeWrittenRow);
    expect(parsed.observations?.map((observation) => observation.code)).toEqual([
      "manual-edit-review",
      "upstream-revision",
    ]);
    expect(parsed.provenance).toBe("edited");
    expect(parsed.pendingStateProjection?.code).toBe("STATE_PROJECTION_SOURCE_CHANGED");
    expect(parsed.lengthSpec?.target).toBe(3000);
    expect(parsed.lengthSpec?.countingMode).toBe("zh_chars");
  });

  it("Rust 写的行（独有四键）容忍读——不再 ZodError→重建丢审计元数据", () => {
    const parsed = ChapterMetaSchema.parse(golden.rustWrittenRow);
    expect(parsed.status).toBe("approved");
    expect(parsed.reviewNote).toContain("Rust 腿审注");
    expect(parsed.detectionScore).toBe(0.42);
    expect(parsed.detectionProvider).toBe("local-detector");
    expect(parsed.detectedAt).toBe("2026-08-18T00:00:00.000Z");
  });

  it("statusless 行 parse 行为不变；裸行照常", () => {
    expect(ChapterMetaSchema.parse(golden.statuslessRow).status).toBeUndefined();
    expect(ChapterMetaSchema.parse(golden.plainRow).status).toBe("ready-for-review");
  });

  it("strict 未松动：未知键仍拒收", () => {
    expect(() => ChapterMetaSchema.parse({ ...golden.plainRow, ghostKey: 1 })).toThrow();
  });
});
