import { readFileSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import JSZip from "jszip";
import { describe, expect, it } from "vitest";
import { buildExportArtifact } from "../interaction/export-artifact.js";
import {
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
  type AiDisclosureMetadata,
  type ChapterProvenanceInput,
} from "../state/ai-provenance.js";

/**
 * R84 批一（1745 号）+ 批二（1749 号）：AI 参与度报告估算与四格式合规元数据写入/读回
 * ——共享 golden 双端同读（Rust `engine-rs/src/state/ai_provenance.rs` `include_str!` 逐字节断言）。
 */
describe("AI 参与度报告 golden（R84 批一/1748 + 批二/1749）", () => {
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
    exportSerializationVectors: ReadonlyArray<{
      name: string;
      metadata: AiDisclosureMetadata;
      markdownFrontmatter: string;
      epubMetaXml: string;
      docxCustomXml: string;
      companionJson: string;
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

  it("R84 批二：四格式合规元数据逐字节锁死 + Markdown 写入读回往返无损", () => {
    expect(golden.exportSerializationVectors.length).toBeGreaterThanOrEqual(2);
    for (const vector of golden.exportSerializationVectors) {
      const md = formatAiDisclosureMarkdownFrontmatter(vector.metadata);
      expect(md, `md frontmatter 漂移: ${vector.name}`).toBe(vector.markdownFrontmatter);
      expect(
        parseAiDisclosureMarkdownFrontmatter(`${md}# 标题\n\n正文`),
        `md roundtrip 漂移: ${vector.name}`,
      ).toEqual(vector.metadata);
      expect(
        formatAiDisclosureEpubMetaXml(vector.metadata),
        `epub meta 漂移: ${vector.name}`,
      ).toBe(vector.epubMetaXml);
      expect(
        formatAiDisclosureDocxCustomXml(vector.metadata),
        `docx custom xml 漂移: ${vector.name}`,
      ).toBe(vector.docxCustomXml);
      expect(
        formatAiDisclosureCompanionJson(vector.metadata),
        `companion json 漂移: ${vector.name}`,
      ).toBe(vector.companionJson);
    }
    expect(parseAiDisclosureMarkdownFrontmatter("# 无头部正文")).toBeNull();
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

  it("R84 批二：TS buildExportArtifact 解包验证 EPUB OPF/DOCX custom.xml/md-zip 写入且关开关零变化", async () => {
    const root = await mkdtemp(join(tmpdir(), "r84-export-core-"));
    try {
      const bookDir = join(root, "b1");
      await mkdir(join(bookDir, "chapters", ".versions", "0001"), { recursive: true });
      await writeFile(join(bookDir, "chapters", "0001_起风.md"), "# 起风\n\n第一段。", "utf-8");
      await writeFile(
        join(bookDir, "chapters", ".versions", "0001", "1767225601000_agent_00000000-0000-4000-8000-000000000001.md"),
        "AI",
        "utf-8",
      );
      const state = {
        bookDir: () => bookDir,
        loadBookConfig: async () => ({ title: "试作", language: "zh" }),
        loadChapterIndex: async () => [{ number: 1, title: "起风", wordCount: 100, status: "approved" }],
      };

      const epubOff = await buildExportArtifact(state, "b1", { format: "epub" });
      const epubOffZip = await JSZip.loadAsync(epubOff.payload as Uint8Array);
      const offOpfName = Object.keys(epubOffZip.files).find((n) => n.endsWith(".opf"))!;
      expect(await epubOffZip.file(offOpfName)!.async("string")).not.toContain(
        "inkos:ai-disclosure-label",
      );

      const epubOn = await buildExportArtifact(state, "b1", {
        format: "epub",
        includeAiDisclosure: true,
      });
      const epubOnZip = await JSZip.loadAsync(epubOn.payload as Uint8Array);
      const onOpfName = Object.keys(epubOnZip.files).find((n) => n.endsWith(".opf"))!;
      const onOpfText = await epubOnZip.file(onOpfName)!.async("string");
      expect(onOpfText).toMatch(
        /<package\b[^>]*\bprefix="[^"]*inkos: https:\/\/inkos\.app\/ns\/ai-disclosure#[^"]*"/u,
      );
      expect(onOpfText).toContain('<meta property="inkos:ai-disclosure-label">ai_generated</meta>');
      expect(onOpfText).toContain('<meta property="inkos:ai-produce-id">b1</meta>');
      expect(epubOnZip.file("mimetype")).not.toBeNull();

      const docxOn = await buildExportArtifact(state, "b1", {
        format: "docx",
        includeAiDisclosure: true,
      });
      const docxZip = await JSZip.loadAsync(docxOn.payload as Uint8Array);
      const customXml = await docxZip.file("docProps/custom.xml")?.async("string");
      expect(customXml).toContain("inkos:aiDisclosureLabel");
      expect(customXml).toContain(">ai_generated</vt:lpwstr>");

      const zipOn = await buildExportArtifact(state, "b1", {
        format: "md-zip",
        includeAiDisclosure: true,
      });
      const bundleZip = await JSZip.loadAsync(zipOn.payload as Uint8Array);
      const manifest = JSON.parse(await bundleZip.file("manifest.json")!.async("string")) as {
        aiDisclosure?: { label: string };
      };
      expect(manifest.aiDisclosure?.label).toBe("ai_generated");
      expect(await bundleZip.file("ai-disclosure.json")?.async("string")).toContain(
        '"label": "ai_generated"',
      );
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("R84 复验回归：导出 estimatedAiWordRatio 严格对齐 index.wordCount（与 Rust 及 GET /ai-provenance 同口径）且 EPUB 抵抗 $& 替换注入", async () => {
    const root = await mkdtemp(join(tmpdir(), "r84-export-parity-"));
    try {
      const bookId = "book-$&-1";
      const bookDir = join(root, bookId);
      await mkdir(join(bookDir, "chapters", ".versions", "0001"), { recursive: true });
      await mkdir(join(bookDir, "chapters", ".versions", "0002"), { recursive: true });
      // 两章盘面正文长度相近，但 index.wordCount 权重为 3000 (manual) vs 1000 (agent) → 期望 0.25。
      await writeFile(join(bookDir, "chapters", "0001_甲.md"), "# 甲\n\n短正文。", "utf-8");
      await writeFile(join(bookDir, "chapters", "0002_乙.md"), "# 乙\n\n短正文。", "utf-8");
      await writeFile(
        join(bookDir, "chapters", ".versions", "0001", "1767225601000_manual_00000000-0000-4000-8000-000000000001.md"),
        "人工",
        "utf-8",
      );
      await writeFile(
        join(bookDir, "chapters", ".versions", "0002", "1767225602000_agent_00000000-0000-4000-8000-000000000002.md"),
        "AI",
        "utf-8",
      );
      const state = {
        bookDir: () => bookDir,
        loadBookConfig: async () => ({ title: "口径校验", language: "zh" }),
        loadChapterIndex: async () => [
          { number: 1, title: "甲", wordCount: 3000, status: "approved" },
          { number: 2, title: "乙", wordCount: 1000, status: "approved" },
        ],
      };

      const mdOn = await buildExportArtifact(state, bookId, {
        format: "md",
        includeAiDisclosure: true,
      });
      const parsed = parseAiDisclosureMarkdownFrontmatter(mdOn.payload as string);
      expect(parsed).not.toBeNull();
      expect(parsed!.estimatedAiWordRatio).toBe(0.25);

      const epubOn = await buildExportArtifact(state, bookId, {
        format: "epub",
        includeAiDisclosure: true,
      });
      const epubZip = await JSZip.loadAsync(epubOn.payload as Uint8Array);
      const opfName = Object.keys(epubZip.files).find((n) => n.endsWith(".opf"))!;
      const opfText = await epubZip.file(opfName)!.async("string");
      expect(opfText).toMatch(
        /<package\b[^>]*\bprefix="[^"]*inkos: https:\/\/inkos\.app\/ns\/ai-disclosure#[^"]*"/u,
      );
      expect(opfText).toContain('<meta property="inkos:ai-produce-id">book-$&amp;-1</meta>');
      expect(opfText.split("</metadata>").length - 1).toBe(1);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
