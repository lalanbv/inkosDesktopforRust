import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  AI_PROVENANCE_DISCLAIMER,
  AI_PROVENANCE_METHODOLOGY,
  buildAiDisclosureMetadata,
  buildAiProvenanceReport,
  classifyVersionSource,
  type ChapterProvenanceInput,
} from "../state/ai-provenance.js";

/**
 * R84 批一（1745 号）：AI 参与度报告估算与合规元数据——共享 golden 双端同读
 * （Rust `engine-rs/src/state/ai_provenance.rs` `include_str!` 同文件逐格断言）。
 */
describe("AI 参与度报告 golden（R84 批一/1745 号）", () => {
  const here = dirname(fileURLToPath(import.meta.url));
  const golden = JSON.parse(
    readFileSync(join(here, "golden", "ai-provenance-vectors.json"), "utf-8"),
  ) as {
    vectors: ReadonlyArray<{
      name: string;
      bookTitle: string;
      chapters: ReadonlyArray<ChapterProvenanceInput>;
      disclosureInput: { contentProducer: string; produceId: string };
      expectedReport: unknown;
      expectedMetadata: unknown;
    }>;
  };

  it("6+ 向量逐格匹配报告与国标要素元数据（含半向上舍入/字数加权/中性来源隔离）", () => {
    expect(golden.vectors.length).toBeGreaterThanOrEqual(6);
    for (const vector of golden.vectors) {
      const report = buildAiProvenanceReport(vector.bookTitle, vector.chapters);
      expect(report, `report 漂移: ${vector.name}`).toEqual(vector.expectedReport);
      const metadata = buildAiDisclosureMetadata(
        report,
        vector.disclosureInput.contentProducer,
        vector.disclosureInput.produceId,
      );
      expect(metadata, `metadata 漂移: ${vector.name}`).toEqual(vector.expectedMetadata);
    }
  });

  it("六种 ChapterVersionSource 分桶全覆盖且常量在位", () => {
    expect(classifyVersionSource("agent")).toBe("ai");
    expect(classifyVersionSource("revision")).toBe("ai");
    expect(classifyVersionSource("regeneration")).toBe("ai");
    expect(classifyVersionSource("manual")).toBe("manual");
    expect(classifyVersionSource("restore")).toBe("neutral");
    expect(classifyVersionSource("structure")).toBe("neutral");
    expect(AI_PROVENANCE_METHODOLOGY).toBe("version-source-attribution-v1");
    expect(AI_PROVENANCE_DISCLAIMER).toContain("not legal advice");
  });
});
