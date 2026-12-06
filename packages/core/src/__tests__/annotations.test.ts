import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  ANCHOR_FUZZY_HEAD,
  ANCHOR_PREFIX_TAIL,
  ANCHOR_SUFFIX_HEAD,
  annotateView,
  annotationsFileName,
  annotationsRelativePath,
  locateAnchor,
  nextAnnotationId,
  validateAnnotationInput,
  type AnnotationAnchor,
} from "../utils/annotations.js";

/**
 * R103 批一（1799 号）：锚定四级重定位共享向量（与 Rust
 * engine-rs/src/utils/annotations.rs 同读同一份 golden）。
 */
const VECTORS = JSON.parse(
  readFileSync(
    new URL("../../../studio/src/__tests__/golden/annotation-anchor-vectors.json", import.meta.url),
    "utf-8",
  ),
) as {
  constants: { prefixTail: number; suffixHead: number; fuzzyHead: number };
  locate: Array<{
    name: string;
    content: string;
    anchor: AnnotationAnchor;
    expect: { status: string; start: number; end: number };
  }>;
  annotateView: {
    content: string;
    file: never;
    expect: {
      currentHashWouldBe: string;
      staleCount: number;
      items: Array<{ id: string; stale: boolean; location: { status: string; start: number; end: number } }>;
    };
  };
  nextId: Array<{ name: string; items: Array<{ id: string }>; expect: string }>;
  fileName: Array<{ chapter: number; expectName?: string; expectRelative?: string }>;
  validate: Array<{
    name: string;
    input: { content: string; quote: string; prefix: string; suffix: string };
    expect: string | null;
  }>;
};

describe("annotation anchor 共享向量（R103 批一/1799 号）", () => {
  it("常量与向量 constants 同值", () => {
    expect(ANCHOR_PREFIX_TAIL).toBe(VECTORS.constants.prefixTail);
    expect(ANCHOR_SUFFIX_HEAD).toBe(VECTORS.constants.suffixHead);
    expect(ANCHOR_FUZZY_HEAD).toBe(VECTORS.constants.fuzzyHead);
  });

  it.each(VECTORS.locate.map((v) => [v.name, v] as const))(
    "locate %s",
    (_name, vector) => {
      expect(locateAnchor(vector.content, vector.anchor)).toEqual(vector.expect);
    },
  );

  it("annotateView 派生 stale 与 location", () => {
    const { items, staleCount } = annotateView(VECTORS.annotateView.content, VECTORS.annotateView.file);
    expect(staleCount).toBe(VECTORS.annotateView.expect.staleCount);
    for (const [index, expectItem] of VECTORS.annotateView.expect.items.entries()) {
      const actual = items[index]!;
      expect(actual.id).toBe(expectItem.id);
      expect(actual.stale).toBe(expectItem.stale);
      expect(actual.location).toEqual(expectItem.location);
    }
  });

  it.each(VECTORS.nextId.map((v) => [v.name, v] as const))("nextId %s", (_name, vector) => {
    expect(nextAnnotationId(vector.items)).toBe(vector.expect);
  });

  it.each(VECTORS.fileName.map((v) => [String(v.chapter), v] as const))(
    "fileName chapter %s",
    (_chapter, vector) => {
      if (vector.expectName) expect(annotationsFileName(vector.chapter)).toBe(vector.expectName);
      if (vector.expectRelative) {
        expect(annotationsRelativePath(vector.chapter)).toBe(vector.expectRelative);
      }
    },
  );

  it.each(VECTORS.validate.map((v) => [v.name, v] as const))("validate %s", (_name, vector) => {
    expect(validateAnnotationInput(vector.input)).toBe(vector.expect);
  });
});
