import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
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
  type AnnotationCandidatesFile,
} from "../utils/annotation-candidates.js";

/**
 * R103 批二（1802 号）：统一修改报告解析与候选留存共享向量（与 Rust
 * engine-rs/src/utils/annotation_candidates.rs 同读同一份 golden）。
 */
const VECTORS = JSON.parse(
  readFileSync(
    new URL("../../../studio/src/__tests__/golden/annotation-candidates-vectors.json", import.meta.url),
    "utf-8",
  ),
) as {
  constants: { perRevise: number; summary: number; find: number; replace: number };
  content: string;
  stripFence: Array<{ name: string; input: string; expect: string }>;
  parse: Array<{
    name: string;
    raw: string;
    expectOk?: boolean;
    expectBlocks?: Array<{ annotationId: string; findStart: number; findEnd: number; replace: string }>;
    expectError?: string;
  }>;
  apply: Array<{ name: string; contentId: string; block: { findStart: number; findEnd: number; replace: string }; expect: string }>;
  fileName: Array<{ chapter: number; expectName?: string; expectRelative?: string }>;
  parseCandidatesFile: Array<{
    name: string;
    text: string;
    chapter: number;
    expect?: AnnotationCandidatesFile;
    expectFallback?: boolean;
  }>;
};

const PENDING = [
  { id: "a-000001" },
  { id: "a-000002" },
  { id: "a-000003" },
];

describe("annotation candidates 共享向量（R103 批二/1802 号）", () => {
  it("常量与向量 constants 同值", () => {
    expect(MAX_ANNOTATIONS_PER_REVISE).toBe(VECTORS.constants.perRevise);
    expect(MAX_CANDIDATE_SUMMARY).toBe(VECTORS.constants.summary);
    expect(MAX_CANDIDATE_FIND).toBe(VECTORS.constants.find);
    expect(MAX_CANDIDATE_REPLACE).toBe(VECTORS.constants.replace);
  });

  it.each(VECTORS.stripFence.map((v) => [v.name, v] as const))(
    "stripFence %s",
    (_name, vector) => {
      expect(stripReportFence(vector.input)).toBe(vector.expect);
    },
  );

  it.each(VECTORS.parse.map((v) => [v.name, v] as const))(
    "parse %s",
    (_name, vector) => {
      const result = parseModificationReport(vector.raw, VECTORS.content, PENDING);
      if (vector.expectError !== undefined) {
        expect(result).toEqual({ ok: false, error: vector.expectError });
      } else {
        expect(result).toEqual({ ok: true, blocks: vector.expectBlocks });
      }
    },
  );

  it.each(VECTORS.apply.map((v) => [v.name, v] as const))(
    "apply %s",
    (_name, vector) => {
      expect(applyCandidateBlock(VECTORS.content, vector.block)).toBe(vector.expect);
    },
  );

  it.each(VECTORS.fileName.map((v) => [String(v.chapter), v] as const))(
    "fileName chapter %s",
    (_chapter, vector) => {
      if (vector.expectName) expect(candidatesFileName(vector.chapter)).toBe(vector.expectName);
      if (vector.expectRelative) {
        expect(candidatesRelativePath(vector.chapter)).toBe(vector.expectRelative);
      }
    },
  );

  it.each(VECTORS.parseCandidatesFile.map((v) => [v.name, v] as const))(
    "parseCandidatesFile %s",
    (_name, vector) => {
      const file = parseCandidatesFile(vector.text, vector.chapter);
      if (vector.expectFallback) {
        expect(file).toEqual({
          version: 1,
          revision: 0,
          chapter: vector.chapter,
          basedOnHash: "",
          createdAt: "",
          blocks: [],
        });
      } else {
        expect(file).toEqual(vector.expect);
      }
    },
  );

  // TS 专属语义（serde 丢弃未知键，不入共享 golden——批一 parseAnnotationsFile
  // extra-keys 先例）：宽松读原样往返，多余键保留。
  it("parseCandidatesFile 多余键容忍（TS 原样往返）", () => {
    const lenient = {
      version: 1,
      revision: 2,
      chapter: 3,
      basedOnHash: "0123456789abcdef",
      createdAt: "2026-12-07T08:00:00.000Z",
      blocks: [
        {
          annotationId: "a-000001",
          summary: "开场节奏",
          find: "林动睁开双眼",
          replace: "林动猛然睁开双眼",
          findStart: 10,
          findEnd: 16,
          status: "pending",
          extra: 1,
        },
      ],
      extraKey: true,
    };
    expect(parseCandidatesFile(JSON.stringify(lenient), 3)).toEqual(lenient);
  });

  it("回链规则：resolved 批注编号不在 pending 集内 = 整份拒绝", () => {
    const raw = JSON.stringify({
      blocks: [
        { annotationId: "a-000001", summary: "x", find: "林动睁开双眼", replace: "改", findStart: 10, findEnd: 16 },
      ],
    });
    expect(parseModificationReport(raw, VECTORS.content, [])).toEqual({
      ok: false,
      error: "modification report block references unknown annotation: a-000001",
    });
  });
});
