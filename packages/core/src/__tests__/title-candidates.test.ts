import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  buildTitleCandidatesPrompt,
  DEFAULT_TITLE_CANDIDATE_COUNT,
  escapeForPrompt,
  isSafeGenreId,
  MAX_POSITIONING_LENGTH,
  MAX_PREMISE_PROMPT_LENGTH,
  MAX_TITLE_CANDIDATE_COUNT,
  MAX_TITLE_LENGTH,
  parseTitleCandidates,
  type TitleCandidate,
} from "../utils/title-candidates.js";

const goldenPath = join(
  import.meta.dirname ?? ".",
  "golden",
  "title-candidates-vectors.json",
);
const golden = JSON.parse(readFileSync(goldenPath, "utf-8")) as {
  constants: {
    defaultCount: number;
    maxCount: number;
    maxTitleLength: number;
    maxPositioningLength: number;
    maxPremisePromptLength: number;
  };
  escapeVectors: Array<{ name: string; input: string; expected: string }>;
  promptVectors: Array<{
    name: string;
    input: { premise: string; genreLabel?: string; count: number; language: "zh" | "en" };
    expectedUserContains: string[];
    expectedUserNotContains?: string[];
    expectedSystemContains: string[];
    expectedSystemNotContains: string[];
  }>;
  parseVectors: Array<{
    name: string;
    maxCount: number;
    raw: string;
    expected: TitleCandidate[];
  }>;
};

describe("R118 title-candidates golden contract", () => {
  it("matches golden constants", () => {
    expect(DEFAULT_TITLE_CANDIDATE_COUNT).toBe(golden.constants.defaultCount);
    expect(MAX_TITLE_CANDIDATE_COUNT).toBe(golden.constants.maxCount);
    expect(MAX_TITLE_LENGTH).toBe(golden.constants.maxTitleLength);
    expect(MAX_POSITIONING_LENGTH).toBe(golden.constants.maxPositioningLength);
    expect(MAX_PREMISE_PROMPT_LENGTH).toBe(golden.constants.maxPremisePromptLength);
  });

  it("matches all escapeForPrompt vectors", () => {
    for (const vec of golden.escapeVectors) {
      expect(escapeForPrompt(vec.input), vec.name).toBe(vec.expected);
    }
  });

  it("matches all buildTitleCandidatesPrompt vectors", () => {
    for (const vec of golden.promptVectors) {
      const built = buildTitleCandidatesPrompt(vec.input);
      for (const needle of vec.expectedUserContains) {
        expect(built.user, `${vec.name} user`).toContain(needle);
      }
      for (const needle of vec.expectedUserNotContains ?? []) {
        expect(built.user, `${vec.name} user not`).not.toContain(needle);
      }
      for (const needle of vec.expectedSystemContains) {
        expect(built.system, `${vec.name} system`).toContain(needle);
      }
      for (const needle of vec.expectedSystemNotContains) {
        expect(built.system, `${vec.name} system static`).not.toContain(needle);
      }
    }
  });

  it("matches all parseTitleCandidates vectors", () => {
    for (const vec of golden.parseVectors) {
      expect(parseTitleCandidates(vec.raw, vec.maxCount), vec.name).toEqual(vec.expected);
    }
  });

  it("validates genreId against path traversal", () => {
    expect(isSafeGenreId("xuanhuan")).toBe(true);
    expect(isSafeGenreId("sci-fi_01")).toBe(true);
    expect(isSafeGenreId("")).toBe(false);
    expect(isSafeGenreId("   ")).toBe(false);
    expect(isSafeGenreId("../secret")).toBe(false);
    expect(isSafeGenreId("a/b")).toBe(false);
    expect(isSafeGenreId("a\\b")).toBe(false);
    expect(isSafeGenreId("a\0b")).toBe(false);
  });
});
