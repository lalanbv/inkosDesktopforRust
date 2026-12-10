import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  applyReviewDisposition,
  defaultReviewLedgerFile,
  filterFindingsByLedger,
  findingLedgerKey,
  normalizeFindingText,
  parseReviewLedgerFile,
  projectLedgerEntries,
  quoteHashOf,
  resolveEvidenceAnchor,
  REVIEW_DISPOSITION_STATUSES,
  revokeReviewDisposition,
  type ReviewLedgerEntry,
  type ReviewLedgerStatus,
} from "../utils/review-ledger.js";
import { resolveEvidenceAnchorShape } from "../utils/review-ledger-text.js";
import { chapterReviewContentHash } from "../utils/chapter-review-hash.js";

/**
 * R121 批一/1830 号：处置账本共享 golden 的 TS 消费面。
 * 唯一事实源 = `__tests__/golden/review-ledger-vectors.json`（期望由 TS 实现
 * 实跑派生：scripts 派生脚本实跑后写盘，本测试只对拍）；Rust
 * `engine-rs/src/utils/review_ledger.rs` 读同一文件对拍（含 contentHash 组——
 * 两腿章正文指纹逐字节同构的咬合点）。
 */
const vectors = JSON.parse(
  readFileSync(new URL("./golden/review-ledger-vectors.json", import.meta.url), "utf-8"),
) as {
  version: number;
  normalize: ReadonlyArray<{ name: string; text: string; expected: string }>;
  key: ReadonlyArray<{ name: string; input: { chapter: number; category?: string; text: string }; expected: unknown }>;
  parse: ReadonlyArray<{ name: string; text: string; expected: unknown }>;
  apply: ReadonlyArray<{
    name: string;
    file: { version: number; revision: number; entries: ReadonlyArray<Record<string, unknown>> };
    input: { chapter: number; category?: string; text: string; status: string; reason?: string; contentHash: string; now: string };
    expected: { file: unknown; entry: unknown };
  }>;
  revoke: ReadonlyArray<{ name: string; file: unknown; id: string; expected: { file: unknown; removed: boolean } }>;
  filter: ReadonlyArray<{
    name: string;
    entries: ReadonlyArray<Record<string, unknown>>;
    chapter: number;
    contentHash: string;
    findings: ReadonlyArray<{ category?: string; text: string }>;
    expected: unknown;
  }>;
  projection: ReadonlyArray<{ name: string; entries: ReadonlyArray<Record<string, unknown>>; contentHashByChapter: ReadonlyArray<[number, string]>; expected: unknown }>;
  contentHash: ReadonlyArray<{ name: string; chapter: number; content: string; expected: string }>;
  anchor: ReadonlyArray<{ name: string; content: string; quote: string; hintStart?: number; expected: { paragraph: number; start: number; end: number } | null }>;
  quoteHash: ReadonlyArray<{ name: string; quote: string; expected: string }>;
};

describe("golden-review-ledger", () => {
  it("normalize / key surfaces match the shared vectors", () => {
    for (const c of vectors.normalize) {
      expect(normalizeFindingText(c.text), `normalize '${c.name}' drifted`).toBe(c.expected);
    }
    for (const c of vectors.key) {
      expect(findingLedgerKey(c.input), `key '${c.name}' drifted`).toEqual(c.expected);
    }
  });

  it("parse surface matches the shared vectors", () => {
    for (const c of vectors.parse) {
      const got = JSON.parse(JSON.stringify(parseReviewLedgerFile(c.text)));
      expect(got, `parse '${c.name}' drifted`).toEqual(c.expected);
    }
  });

  it("apply / revoke surfaces match the shared vectors", () => {
    for (const c of vectors.apply) {
      // 向量 JSON 的 file 是宽键面——经生产宽松读入口收窄为闭集类型（parse 本身
      // 也是被测面），不用 as 绕过。
      const file = parseReviewLedgerFile(JSON.stringify(c.file));
      const rawStatus = c.input.status as ReviewLedgerStatus;
      if (!REVIEW_DISPOSITION_STATUSES.includes(rawStatus as never)) {
        throw new Error(`apply 向量 '${c.name}' 的 status 越闭集：${rawStatus}`);
      }
      const got = applyReviewDisposition(file, { ...c.input, status: rawStatus as never });
      expect(JSON.parse(JSON.stringify(got)), `apply '${c.name}' drifted`).toEqual(c.expected);
    }
    for (const c of vectors.revoke) {
      const file = parseReviewLedgerFile(JSON.stringify(c.file));
      const got = revokeReviewDisposition(file, { id: c.id });
      expect(JSON.parse(JSON.stringify(got)), `revoke '${c.name}' drifted`).toEqual(c.expected);
    }
  });

  it("rerun filter matches the shared vectors (suppress/verify/stale surfaces)", () => {
    for (const c of vectors.filter) {
      const got = filterFindingsByLedger(
        c.findings,
        c.entries as never,
        c.chapter,
        c.contentHash,
      );
      expect(JSON.parse(JSON.stringify(got)), `filter '${c.name}' drifted`).toEqual(c.expected);
    }
  });

  it("stale projection matches the shared vectors (missing chapter never judged)", () => {
    for (const c of vectors.projection) {
      const got = projectLedgerEntries(c.entries as never, new Map(c.contentHashByChapter));
      expect(JSON.parse(JSON.stringify(got)), `projection '${c.name}' drifted`).toEqual(c.expected);
    }
  });

  it("content hashes match the shared vectors (byte-identical cross-engine fingerprint)", () => {
    for (const c of vectors.contentHash) {
      expect(chapterReviewContentHash(c.content, c.chapter), `contentHash '${c.name}' drifted`).toBe(c.expected);
    }
  });

  it("evidence anchors match the shared vectors (paragraph/UTF-16 offsets, hint nearest-hit)", () => {
    for (const c of vectors.anchor) {
      const got = resolveEvidenceAnchorShape(c.content, c.quote, c.hintStart);
      expect(got, `anchor '${c.name}' drifted`).toEqual(c.expected);
      // 包装组合面：shape+quoteHash/编码/锚版本一次成型；null 传播。
      const wrapped = resolveEvidenceAnchor(c.content, c.quote, c.hintStart);
      if (got === null) {
        expect(wrapped, `anchor wrap '${c.name}' drifted`).toBeNull();
      } else {
        expect(wrapped, `anchor wrap '${c.name}' drifted`).toEqual({
          ...c.expected,
          encoding: "utf-16",
          quote: c.quote,
          quoteHash: quoteHashOf(c.quote),
          anchorVersion: 1,
        });
      }
    }
  });

  it("quote hashes match the shared vectors (sha256 head-16 hex, byte domain)", () => {
    for (const c of vectors.quoteHash) {
      expect(quoteHashOf(c.quote), `quoteHash '${c.name}' drifted`).toBe(c.expected);
    }
  });

  it("filter is a pure rerun gate: suppressing dispositions swallow, verified marks, stale never applies", () => {
    // 语义守卫（不依赖向量）：账本空→全上报；抑制态处置换指纹后全部不再吞
    // （指纹比对缺失即自动套用——必红变异 M3 面）。条目自造完整形态，不走向量。
    const findings = vectors.filter[0]!.findings;
    const empty = filterFindingsByLedger(findings, [], 3, "sha256:same");
    expect(empty.reported.map((item) => item.index)).toEqual(findings.map((_, index) => index));
    expect(empty.swallowed).toEqual([]);
    const suppressing: ReviewLedgerEntry[] = [
      {
        id: "a-000001", chapter: 3, category: "timeline", normalizedText: "时间线断裂",
        status: "ignored", contentHash: "sha256:same", createdAt: "t0", updatedAt: "t1",
      },
      {
        id: "a-000002", chapter: 3, category: "quality", normalizedText: "视角漂移",
        status: "verified", contentHash: "sha256:same", createdAt: "t0", updatedAt: "t1",
      },
    ];
    const sameHash = filterFindingsByLedger(findings, suppressing, 3, "sha256:same");
    // 命中 a-000001 键面的两条（原文 + 尾随空白变体）吞；verified 面列出。
    expect(sameHash.swallowed).toHaveLength(2);
    expect(sameHash.reported.some((item) => item.disposition === "verified")).toBe(true);
    const otherHash = filterFindingsByLedger(findings, suppressing, 3, "sha256:rotated");
    expect(otherHash.swallowed).toEqual([]);
    expect(otherHash.staleEntryIds).toEqual(["a-000001", "a-000002"]);
    expect(defaultReviewLedgerFile()).toEqual({ version: 1, revision: 0, entries: [] });
  });
});
