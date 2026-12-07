import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import { computeImpactAnalysis, entityHitNames, type ImpactAnalysisInput } from "../utils/impact-analysis.js";

const goldenRoot = join(fileURLToPath(new URL(".", import.meta.url)), "golden");
const vectors = JSON.parse(readFileSync(join(goldenRoot, "impact-vectors.json"), "utf-8")) as {
  compute: ReadonlyArray<{ name: string; input: ImpactAnalysisInput; expected: unknown }>;
};

describe("impact analysis shared vectors", () => {
  for (const vector of vectors.compute) {
    it(vector.name, () => {
      expect(computeImpactAnalysis(vector.input)).toEqual(vector.expected);
    });
  }
});

describe("entityHitNames", () => {
  it("matches canonical names via aliases and dedupes in codepoint order", () => {
    const entities = [
      { name: "林动", aliases: ["林少爷"] },
      { name: "应欢欢", aliases: [] },
    ];
    expect(entityHitNames("林少爷与应欢欢同行", entities)).toEqual(["应欢欢", "林动"]);
    expect(entityHitNames("无人出场", entities)).toEqual([]);
  });

  it("ignores empty names and blank aliases", () => {
    expect(entityHitNames("任意文本", [{ name: "", aliases: ["", " "] }])).toEqual([]);
  });

  it("sorts ASCII mixed-case names by codepoint", () => {
    const entities = [
      { name: "alice", aliases: [] },
      { name: "Alice", aliases: [] },
    ];
    expect(entityHitNames("alice and Alice", entities)).toEqual(["Alice", "alice"]);
  });
});
