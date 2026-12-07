import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  ANCHOR_FUZZY_HEAD,
  ANCHOR_PREFIX_TAIL,
  ANCHOR_SUFFIX_HEAD,
  annotateView,
  annotationTrashFileName,
  annotationTrashRelativePath,
  annotationsFileName,
  annotationsRelativePath,
  locateAnchor,
  nextAnnotationId,
  nextReplyId,
  parseAnnotationTrashFile,
  parseAnnotationsFile,
  validateAnnotationInput,
  validateAnnotationReplyInput,
  type AnnotationAnchor,
  type AnnotationTrashFile,
} from "../utils/annotations.js";

/**
 * R103 批一（1799 号）：锚定四级重定位共享向量（与 Rust
 * engine-rs/src/utils/annotations.rs 同读同一份 golden）。批三/1803 扩展：
 * allowFuzzy 严格用例、trash 文件名、replies/trash 形态、nextReplyId。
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
    allowFuzzy?: boolean;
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
  repliesForm: Array<{
    name: string;
    text: string;
    chapter: number;
    expectRevision?: number;
    expectReplyCount?: number;
    expectFallback?: boolean;
  }>;
  trashFile: Array<{ name: string; text: string; chapter: number; expect?: AnnotationTrashFile; expectFallback?: boolean }>;
  nextReplyId: Array<{ name: string; replies: Array<{ id: string }>; expect: string }>;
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
      const options = vector.allowFuzzy === undefined ? undefined : { allowFuzzy: vector.allowFuzzy };
      expect(locateAnchor(vector.content, vector.anchor, options)).toEqual(vector.expect);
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

  it.each(VECTORS.fileName.filter((v) => !v.expectName?.includes("annotation-trash")).map((v) => [String(v.chapter), v] as const))(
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

  // ── R103 批三/1803：回复 / 回收站 / 模糊重定位可选 ──────────────

  it("validateAnnotationReplyInput 空与超限（双端同文）", () => {
    expect(validateAnnotationReplyInput("")).toBe("annotation reply must not be empty");
    expect(validateAnnotationReplyInput("改".repeat(2001))).toBe(
      "annotation reply exceeds 2000 code units",
    );
    expect(validateAnnotationReplyInput("合理的回复")).toBeNull();
  });

  it.each(VECTORS.nextReplyId.map((v) => [v.name, v] as const))("nextReplyId %s", (_name, vector) => {
    expect(nextReplyId(vector.replies)).toBe(vector.expect);
  });

  it.each(VECTORS.repliesForm.map((v) => [v.name, v] as const))(
    "parseAnnotationsFile repliesForm %s",
    (_name, vector) => {
      const file = parseAnnotationsFile(vector.text, vector.chapter);
      if (vector.expectFallback) {
        expect(file).toEqual({ version: 1, revision: 0, chapter: vector.chapter, items: [] });
      } else {
        expect(file.revision).toBe(vector.expectRevision);
        expect(file.items[0]!.replies.length).toBe(vector.expectReplyCount);
      }
    },
  );

  it.each(VECTORS.trashFile.map((v) => [v.name, v] as const))(
    "parseAnnotationTrashFile %s",
    (_name, vector) => {
      const file = parseAnnotationTrashFile(vector.text, vector.chapter);
      if (vector.expectFallback) {
        expect(file).toEqual({ version: 1, revision: 0, chapter: vector.chapter, items: [] });
      } else {
        expect(file).toEqual(vector.expect);
      }
    },
  );

  it.each(
    VECTORS.fileName.filter((v) => v.expectName?.includes("annotation-trash")).map((v) => [String(v.chapter), v] as const),
  )("trash fileName chapter %s", (_chapter, vector) => {
    if (vector.expectName) expect(annotationTrashFileName(vector.chapter)).toBe(vector.expectName);
    if (vector.expectRelative) {
      expect(annotationTrashRelativePath(vector.chapter)).toBe(vector.expectRelative);
    }
  });
});

/**
 * 1799 审查轮 A：按章边车宽松读——解析失败或任何必需键形态不符统一兜默认
 * 空表（与 Rust serde unwrap_or_else 同语义；此前形态错误会把 TypeError 送
 * 进 GET 变 500，而 Rust 兜住=跨腿不对称）。
 */
describe("parseAnnotationsFile 宽松读（1799 审查轮 A）", () => {
  const goodFile = {
    version: 1,
    revision: 2,
    chapter: 3,
    items: [
      {
        id: "a-000001",
        status: "pending",
        content: "节奏可以再紧一点",
        anchor: { quote: "墨迹未干", prefix: "灯下的", suffix: "。", start: 3, end: 7 },
        basedOnHash: "0123456789abcdef",
        createdAt: "2026-12-07T08:00:00.000Z",
        resolvedAt: null,
        resolution: null,
      },
    ],
  };

  it("好形态原样返回", () => {
    const file = parseAnnotationsFile(JSON.stringify(goodFile), 3);
    expect(file.revision).toBe(2);
    expect(file.items).toHaveLength(1);
  });

  it.each([
    ["broken-json", "{not json"],
    ["items-not-array", JSON.stringify({ ...goodFile, items: "x" })],
    ["missing-revision", JSON.stringify({ version: 1, chapter: 3, items: [] })],
    ["item-missing-anchor", JSON.stringify({ ...goodFile, items: [{ ...goodFile.items[0], anchor: undefined }] })],
    ["item-anchor-quote-not-string", JSON.stringify({ ...goodFile, items: [{ ...goodFile.items[0], anchor: { ...goodFile.items[0]!.anchor, quote: 7 } }] })],
    ["item-anchor-start-negative", JSON.stringify({ ...goodFile, items: [{ ...goodFile.items[0], anchor: { ...goodFile.items[0]!.anchor, start: -5 } }] })],
    ["item-anchor-end-float", JSON.stringify({ ...goodFile, items: [{ ...goodFile.items[0], anchor: { ...goodFile.items[0]!.anchor, end: 7.5 } }] })],
    ["item-anchor-start-over-u32", JSON.stringify({ ...goodFile, items: [{ ...goodFile.items[0], anchor: { ...goodFile.items[0]!.anchor, start: 4294967296 } }] })],
    ["item-bad-status", JSON.stringify({ ...goodFile, items: [{ ...goodFile.items[0], status: "nope" }] })],
    ["item-resolution-mode-not-string", JSON.stringify({ ...goodFile, items: [{ ...goodFile.items[0], resolution: { mode: 9 } }] })],
  ])("形态不符兜默认空表（%s）", (_name, text) => {
    const file = parseAnnotationsFile(text, 3);
    expect(file).toEqual({ version: 1, revision: 0, chapter: 3, items: [] });
  });

  it("多余键容忍；resolvedAt 字符串与 resolution 对象放行", () => {
    const lenient = {
      ...goodFile,
      extraKey: true,
      items: [
        {
          ...goodFile.items[0],
          extra: 1,
          resolvedAt: "2026-12-07T09:00:00.000Z",
          resolution: { mode: "manual" },
        },
      ],
    };
    const file = parseAnnotationsFile(JSON.stringify(lenient), 3);
    expect(file.items).toHaveLength(1);
    expect(file.revision).toBe(2);
  });
});
