import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  ChapterSummariesStateSchema,
  ChapterSummaryRowSchema,
  CurrentStateFactSchema,
  CurrentStateStateSchema,
  HooksStateSchema,
  HookRecordSchema,
  StateManifestSchema,
} from "../models/runtime-state.js";

// 1704：runtime-state 键面 parity 快照守卫（1699 立案 (b) 机制化）。
// golden 双腿同读——TS 断 zod shape 逐格，Rust 断 serde 序列化实跑
//（engine-rs/tests/golden_runtime_state_key_parity_diff.rs）。交叉规则表内
// 两腿各自断：ts.required ⊆ rust.always；rust.conditional ⊆ ts.optional；
// rust.never 与 ts 全列不相交。

const here = dirname(fileURLToPath(import.meta.url));

interface ParityFile {
  readonly rust: {
    readonly always: ReadonlyArray<string>;
    readonly conditional: ReadonlyArray<string>;
    readonly never: ReadonlyArray<string>;
  };
  readonly ts: {
    readonly required: ReadonlyArray<string>;
    readonly optional: ReadonlyArray<string>;
    readonly absent: ReadonlyArray<string>;
  };
}

interface ParityGolden {
  readonly files: Readonly<Record<string, ParityFile>>;
  readonly samples: {
    readonly rustShapedHook: Record<string, unknown>;
    readonly upstreamShapedHook: Record<string, unknown>;
  };
}

const golden = JSON.parse(
  readFileSync(join(here, "golden", "runtime-state-key-parity.json"), "utf-8"),
) as ParityGolden;

const SCHEMAS: Readonly<Record<string, { shape: Record<string, { safeParse(value: unknown): { success: boolean } }> }>> = {
  manifest: StateManifestSchema,
  hookRecord: HookRecordSchema,
  hooksState: HooksStateSchema,
  chapterSummaryRow: ChapterSummaryRowSchema,
  chapterSummariesState: ChapterSummariesStateSchema,
  currentStateFact: CurrentStateFactSchema,
  currentStateState: CurrentStateStateSchema,
};

function schemaShape(file: string): ReadonlyArray<string> {
  return Object.keys(SCHEMAS[file]!.shape);
}

function optionalKeys(file: string): ReadonlyArray<string> {
  return Object.entries(SCHEMAS[file]!.shape)
    .filter(([, schema]) => schema.safeParse(undefined).success)
    .map(([key]) => key);
}

describe("runtime-state key parity (1703)", () => {
  it("each file's ts.required matches the zod schema exactly", () => {
    for (const [file, parity] of Object.entries(golden.files)) {
      const optional = optionalKeys(file);
      const required = schemaShape(file).filter((key) => !optional.includes(key));
      expect(
        [...required].sort(),
        `${file}.ts.required 与 zod shape 实测不符`,
      ).toEqual([...parity.ts.required].sort());
    }
  });

  it("each file's ts.optional matches the zod schema exactly", () => {
    for (const [file, parity] of Object.entries(golden.files)) {
      expect(
        [...optionalKeys(file)].sort(),
        `${file}.ts.optional 与 zod shape 实测不符`,
      ).toEqual([...parity.ts.optional].sort());
    }
  });

  it("cross rules: ts.required ⊆ rust.always; rust.conditional ⊆ ts.optional; never disjoint", () => {
    for (const [file, parity] of Object.entries(golden.files)) {
      for (const key of parity.ts.required) {
        expect(
          parity.rust.always.includes(key),
          `${file}: ts.required ${key} 不在 rust.always——读产品引擎文件必缺键`,
        ).toBe(true);
      }
      for (const key of parity.rust.conditional) {
        expect(
          parity.ts.optional.includes(key),
          `${file}: rust.conditional ${key} 不在 ts.optional——strict 拒收产品引擎文件`,
        ).toBe(true);
      }
      const tsAll = [...parity.ts.required, ...parity.ts.optional];
      for (const key of parity.rust.never) {
        expect(
          tsAll.includes(key) || parity.ts.absent.includes(key) === false,
          `${file}: rust.never ${key} 不该出现在 ts 列`,
        ).toBe(false);
      }
    }
  });

  it("accepts the product engine's full-shaped hook (six fork keys live)", () => {
    const parsed = HooksStateSchema.safeParse({ hooks: [golden.samples.rustShapedHook] });
    expect(parsed.success).toBe(true);
    if (!parsed.success) return;
    const hook = parsed.data.hooks[0]!;
    expect(hook.kind).toBe("crisis");
    expect(hook.payoffTiming).toBe("mid-arc");
    expect(hook.coreHook).toBe(true);
    expect(hook.halfLifeChapters).toBe(30);
    expect(hook.advancedCount).toBe(2);
    expect(hook.promoted).toBe(true);
    expect(hook.expectedPayoffChapter).toBe(12);
  });

  it("still accepts the upstream-shaped hook without fork keys", () => {
    const parsed = HooksStateSchema.safeParse({ hooks: [golden.samples.upstreamShapedHook] });
    expect(parsed.success).toBe(true);
    if (!parsed.success) return;
    const hook = parsed.data.hooks[0]!;
    expect(hook.kind).toBeUndefined();
    expect(hook.payoffTiming).toBeUndefined();
    expect(hook.expectedPayoffChapter).toBeUndefined();
  });

  it("still rejects statusRaw (memory-only field must never round-trip)", () => {
    const parsed = HooksStateSchema.safeParse({
      hooks: [{ ...golden.samples.rustShapedHook, statusRaw: "pressured" }],
    });
    expect(parsed.success).toBe(false);
  });

  it("still rejects out-of-vocabulary enum values on fork keys", () => {
    const badKind = HooksStateSchema.safeParse({
      hooks: [{ ...golden.samples.rustShapedHook, kind: "garbage" }],
    });
    expect(badKind.success).toBe(false);
    const badTiming = HooksStateSchema.safeParse({
      hooks: [{ ...golden.samples.rustShapedHook, payoffTiming: "whenever" }],
    });
    expect(badTiming.success).toBe(false);
  });
});
