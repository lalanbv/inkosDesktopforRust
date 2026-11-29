import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  draftStorageKey,
  shouldOfferDraft,
} from "../state/editor-draft.js";

/**
 * R91（1729 号）：编辑草稿恢复判定共享 golden（engine-rs
 * tests/golden_editor_draft_diff.rs 读同一份 JSON 向量，逐值锁死）。
 */
describe("shouldOfferDraft 共享 golden（与 Rust 双端同构）", () => {
  const here = dirname(fileURLToPath(import.meta.url));
  const file = JSON.parse(
    readFileSync(join(here, "golden", "editor-draft-vectors.json"), "utf-8"),
  ) as {
    vectors: ReadonlyArray<{
      readonly name: string;
      readonly currentHash: string;
      readonly baseHash: string;
      readonly draftHash: string | null;
      readonly expected: string;
    }>;
  };

  it("向量地板不少于 5 条且逐条精确匹配", () => {
    expect(file.vectors.length).toBeGreaterThanOrEqual(5);
    for (const v of file.vectors) {
      expect(shouldOfferDraft(v.currentHash, v.baseHash, v.draftHash), v.name).toBe(
        v.expected,
      );
    }
  });

  it("draftStorageKey：bookId 与章号双段（同一章只留一份草稿）", () => {
    expect(draftStorageKey("b1", 3)).toBe("b1::3");
    expect(draftStorageKey("镜花水月", 12)).toBe("镜花水月::12");
  });
});
