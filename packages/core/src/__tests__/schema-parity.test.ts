/**
 * R68：跨语言 schema 机械对拍（键面矩阵单源守卫）。
 *
 * Rust 生成面 = engine-rs/src/schema_export.rs（feature `schema-export`：
 * schemars draft-2020-12 + probe minimal/maximal 序列化面 → 三列矩阵
 * always/conditional/never，落盘 golden/schema-parity/<Name>.json——
 * probe 机理见该模块头注释：schemars 不知道 skip_serializing_if，
 * minimal 在场=always、maximal−minimal=conditional、两头缺席=never 候选）。
 *
 * TS 面 = 生产 zod schema（models/runtime-state.ts）经 zod-to-json-schema
 * 推导 required/optional/absent + 未知键策略 + nullable。
 * **施工图修正**：v12 原案写 zod/v4 的 `z.toJSONSchema`——实测 v4 API 拒收
 * v3 实例（`Cannot read properties of undefined (reading 'def')`），生产
 * schema 是 v3 构建，故走官方 `zod-to-json-schema` devDep（仅本测试消费，
 * 生产 import 不动，语义与施工图「混用只发生在测试文件」一致）；其 `Targets`
 * 无 2020-12（只有 jsonSchema7/2019-09/openApi3/openAi）——默认 jsonSchema7
 * 目标即够：比较面只读 properties/required/additionalProperties/nullable
 * 语义字段，meta-schema 不进比较（见 deriveTsSurface）。
 *
 * 断言面：
 * 1. 迁移一致：机械矩阵与 1704 手工表（golden/runtime-state-key-parity.json）
 *    逐格相同——验收原文；一致后手工表的角色收窄为「交叉规则的向量样本」，
 *    本守卫成为键面的机械事实源（新增字段/键不登记即红）。
 * 2. 交叉规则（R1–R6，与手工表头注释同源）：required⊆always、
 *    conditional⊆optional、never∩ts=∅、表面相等、未知键策略（baseline
 *    豁免登记制）、nullability（always 键双腿同 nullable；conditional 键
 *    baseline 豁免）。
 * 3. 豁免基线 golden/schema-parity-baseline.json 只许收缩（1664 惯例）。
 *
 * 新鲜度（serde 面改了没重导出）由 Rust 侧
 * `cargo test --features schema-export --lib schema_export` 咬（集成进
 * `pnpm verify:engine-bindings`）；本文件咬 TS 面漂移与两腿键面交叉。
 */

import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { zodToJsonSchema } from "zod-to-json-schema";
import type { ZodTypeAny } from "zod";
import { BookRulesSchema } from "../models/book-rules.js";
import { PendingStateProjectionSchema } from "../models/chapter.js";
import { LengthSpecSchema } from "../models/length-governance.js";
import { ObservationSchema } from "../models/observation.js";
import { BookConfigSchema } from "../models/book.js";
import { LLMConfigSchema, ProjectConfigSchema } from "../models/project.js";
import {
  PAGE_PROGRESS_FACETS,
  PageAnchorSchema,
  PageContextSchema,
  PageProgressSummarySchema,
  STUDIO_PAGE_IDS,
} from "../utils/page-context.js";
import {
  ChapterSummariesStateSchema,
  ChapterSummaryRowSchema,
  CurrentStateFactSchema,
  CurrentStateStateSchema,
  HookRecordSchema,
  HooksStateSchema,
  StateManifestSchema,
} from "../models/runtime-state.js";

const here = dirname(fileURLToPath(import.meta.url));
const goldenDir = join(here, "golden");

/** 配对表（手工登记一次；新增对象不登记即红——施工图「配对表」原案）。
 * 首批=1704 手工表七 schema（迁移一致）；批二=R68 四对（交叉规则+快照守卫，
 * 无手工表——migration-consistency 断言只对首批运行）。 */
const HAND_TABLE_PAIRS = new Set([
  "manifest",
  "hookRecord",
  "hooksState",
  "chapterSummaryRow",
  "chapterSummariesState",
  "currentStateFact",
  "currentStateState",
]);

const PAIRINGS: Record<string, ZodTypeAny> = {
  manifest: StateManifestSchema,
  hookRecord: HookRecordSchema,
  hooksState: HooksStateSchema,
  chapterSummaryRow: ChapterSummaryRowSchema,
  chapterSummariesState: ChapterSummariesStateSchema,
  currentStateFact: CurrentStateFactSchema,
  currentStateState: CurrentStateStateSchema,
  bookRules: BookRulesSchema,
  bookConfig: BookConfigSchema,
  projectConfig: ProjectConfigSchema,
  llmConfig: LLMConfigSchema,
  // R115/1794 号：章索引四键的内部结构三对（Rust 侧同轮登记 probes 与
  // golden）。ChapterMeta 顶层不进表——它有四个 TS schema 此前没有的键与
  // 未知键策略差（serde 忽略 vs strict），见 golden 生成面 registry 注释。
  observation: ObservationSchema,
  // 注意传裸 schema 不是 `.optional()` 包装——zodToJsonSchema 对 optional
  // 包装输出 anyOf（properties 空），配对面要求顶层 object 形态。
  pendingStateProjection: PendingStateProjectionSchema,
  chapterLengthSpec: LengthSpecSchema,
  // R117/1816 号：助手页面上下文闭集契约三对（deny_unknown_fields ↔ zod strict，零豁免）。
  pageAnchor: PageAnchorSchema,
  pageProgressSummary: PageProgressSummarySchema,
  pageContext: PageContextSchema,
};

type Columns = { always: string[]; conditional: string[]; never: string[] };
type RustEnvelope = {
  name: string;
  rustType: string;
  unknownKeys: string;
  jsonSchema: { properties: Record<string, unknown>; required?: string[] };
  probeMinimalKeys: string[];
  probeMaximalKeys: string[];
  columns: Columns;
  nullableKeys: string[];
};

type JsonSchemaNode = {
  type?: string | string[];
  const?: unknown;
  enum?: unknown[];
  anyOf?: JsonSchemaNode[];
  properties?: Record<string, JsonSchemaNode>;
  required?: string[];
  additionalProperties?: boolean;
};

const readJson = (p: string): unknown =>
  JSON.parse(readFileSync(p, "utf-8")) as unknown;

const handTable = readJson(
  join(goldenDir, "runtime-state-key-parity.json"),
) as {
  files: Record<string, { rust: Columns; ts: { required: string[]; optional: string[]; absent: string[] } }>;
};

const baseline = readJson(join(goldenDir, "schema-parity-baseline.json")) as {
  unknownKeyPolicy: Array<{ pair: string; rust: string; ts: string; reason: string }>;
  nullability: Array<{ scope: string; reason: string }>;
  surfaceExemptions?: Array<{ pair: string; tsOnly: string[]; reason: string }>;
  crossRuleExemptions?: Array<{ pair: string; rule: string; keys: string[]; reason: string }>;
};

/** schema 节点是否容 null（type 数组含 "null" 或 anyOf 含 null 臂）。 */
function allowsNull(node: JsonSchemaNode | undefined): boolean {
  if (!node || typeof node !== "object") return false;
  if (Array.isArray(node.type) && node.type.includes("null")) return true;
  if (node.type === "null") return true;
  if (Array.isArray(node.anyOf) && node.anyOf.some((arm) => allowsNull(arm))) return true;
  return false;
}

/** TS 面：zod → JSON Schema → 三列 + 策略列（与 Rust 信封同构）。 */
function deriveTsSurface(schema: ZodTypeAny, rustProps: string[]) {
  // 默认 jsonSchema7 目标——比较器只读 properties/required/
  // additionalProperties/nullable 形态（meta-schema 不进比较面；draft-7 的
  // nullable 走 type 数组含 "null"、strict 走 additionalProperties:false，
  // 与 schemars draft-2020-12 输出在语义字段上同构）。
  const js = zodToJsonSchema(schema) as JsonSchemaNode;
  const props = Object.keys(js.properties ?? {}).sort();
  const required = (js.required ?? []).slice().sort();
  const optional = props.filter((k) => !required.includes(k)).sort();
  const absent = rustProps.filter((k) => !props.includes(k)).sort();
  const unknownKeys =
    js.additionalProperties === false ? "deny" : "ignore";
  const nullable = props.filter((k) => allowsNull(js.properties?.[k])).sort();
  return { js, props, required, optional, absent, unknownKeys, nullable };
}

describe("R68 schema parity（跨语言键面机械对拍）", () => {
  const envelopes = Object.keys(PAIRINGS).map((name) => ({
    name,
    zod: PAIRINGS[name]!,
    rust: readJson(join(goldenDir, "schema-parity", `${name}.json`)) as RustEnvelope,
  }));

  it("配对表与 golden 文件一一对应（新增对象不登记即红）", () => {
    expect(Object.keys(PAIRINGS).sort()).toEqual(
      envelopes.map((e) => e.name).sort(),
    );
  });

  for (const { name, zod, rust } of envelopes) {
    describe(`pair: ${name}（${rust.rustType}）`, () => {
      const ts = deriveTsSurface(zod, Object.keys(rust.jsonSchema.properties ?? {}));
      const rustKeys = new Set([
        ...rust.columns.always,
        ...rust.columns.conditional,
      ]);

      // —— 交叉规则（与手工表头注释同源，两腿同表各自断）——————
      // R1/R2/R4 各有 baseline 登记通道（crossRuleExemptions/surfaceExemptions
      // ——豁免必须带 reason，只许收缩）。
      const crossExemptKeys = (rule: string) =>
        (baseline.crossRuleExemptions ?? [])
          .filter((e) => e.pair === name && e.rule.split("/").includes(rule))
          .flatMap((e) => e.keys);

      it("R1: ts.required ⊆ rust.always", () => {
        const exempt = new Set(crossExemptKeys("R1") ?? []);
        for (const key of ts.required) {
          if (exempt.has(key)) continue;
          expect(rust.columns.always).toContain(key);
        }
      });

      it("R2: rust.conditional ⊆ ts.optional", () => {
        const exempt = new Set(crossExemptKeys("R2") ?? []);
        for (const key of rust.columns.conditional) {
          if (exempt.has(key)) continue;
          expect(ts.optional).toContain(key);
        }
      });

      it("R3: rust.never ∩ ts 全列 = ∅", () => {
        for (const key of rust.columns.never) {
          expect(ts.props).not.toContain(key);
        }
      });

      it("R4: 表面相等（always∪conditional == required∪optional；never == absent）", () => {
        const tsSurface = new Set([...ts.required, ...ts.optional]);
        const exemptTsOnly = new Set(
          (baseline.surfaceExemptions ?? [])
            .filter((e) => e.pair === name)
            .flatMap((e) => e.tsOnly),
        );
        expect(
          [...rustKeys].sort(),
          `R4 键面差：rustOnly=${[...rustKeys].filter((k) => !tsSurface.has(k)).sort()} tsOnly=${[...tsSurface].filter((k) => !rustKeys.has(k) && !exemptTsOnly.has(k)).sort()}`,
        ).toEqual([...tsSurface].filter((k) => !exemptTsOnly.has(k)).sort());
        expect(rust.columns.never).toEqual(ts.absent);
      });

      it("R5: 未知键策略（rust=deny ⇒ ts=deny；rust=ignore+ts=deny 须 baseline 登记）", () => {
        if (rust.unknownKeys === "deny") {
          expect(ts.unknownKeys).toBe("deny");
        } else if (ts.unknownKeys === "deny") {
          const registered = baseline.unknownKeyPolicy.find(
            (e) => e.pair === name && e.rust === "ignore" && e.ts === "deny",
          );
          expect(
            registered,
            `pair ${name}: rust=ignore / ts=deny 未在 baseline.unknownKeyPolicy 登记（reason 必填）`,
          ).toBeDefined();
        }
      });

      it("R6: nullability（always 键 rust 容 null ⇒ ts 容 null；conditional 走 baseline 豁免）", () => {
        for (const key of rust.columns.always) {
          const rustAllows = rust.nullableKeys.includes(key);
          const tsAllows = ts.nullable.includes(key);
          if (rustAllows) {
            expect(tsAllows, `always 键 ${key}: rust 容 null 则 ts 必须 nullable`).toBe(true);
          } else {
            expect(tsAllows, `always 键 ${key}: rust 不容 null 则 ts 不得 nullable`).toBe(false);
          }
        }
        // conditional 键 nullability 差异走 baseline 豁免（见 baseline.nullability）。
        expect(baseline.nullability.length).toBeGreaterThan(0);
      });

      // —— 迁移一致（验收原文：自动矩阵与 1704 手工表逐格相同；仅首批七对，
      // 批二四对无手工表=交叉规则+快照守卫）——————
      it.skipIf(!HAND_TABLE_PAIRS.has(name))("迁移一致：rust 三列 == 手工表 rust 列（逐格）", () => {
        const hand = handTable.files[name];
        expect(hand, `手工表缺 ${name}`).toBeDefined();
        expect(rust.columns.always).toEqual([...hand.rust.always].sort());
        expect(rust.columns.conditional).toEqual([...hand.rust.conditional].sort());
        expect(rust.columns.never).toEqual([...hand.rust.never].sort());
      });

      it.skipIf(!HAND_TABLE_PAIRS.has(name))("迁移一致：ts 三列 == 手工表 ts 列（逐格）", () => {
        const hand = handTable.files[name]!;
        expect(ts.required).toEqual([...hand.ts.required].sort());
        expect(ts.optional).toEqual([...hand.ts.optional].sort());
        expect(ts.absent).toEqual([...hand.ts.absent].sort());
      });

      // —— 信封自洽（committed 文件三列与 probe/schema 面自洽）——————
      it("信封自洽：probe 面 ⊆ schema properties 且分区完备", () => {
        const props = Object.keys(rust.jsonSchema.properties ?? {});
        const surface = [
          ...rust.probeMinimalKeys,
          ...rust.probeMaximalKeys,
        ];
        for (const key of props) {
          const inSurface = surface.includes(key);
          const inNever = rust.columns.never.includes(key);
          expect(inSurface !== inNever, `键 ${key} 必须恰在（always∪conditional）与 never 之一`).toBe(true);
        }
        expect(rust.probeMinimalKeys).toEqual(rust.columns.always);
        expect(
          rust.probeMaximalKeys.filter((k) => !rust.probeMinimalKeys.includes(k)).sort(),
        ).toEqual(rust.columns.conditional);
      });
    });
  }

  it("R117 枚举值 parity：Rust StudioPageId(28) 与 PageProgressFacet(7) 枚举与 TS 逐项一致", () => {
    const pageContextEnv = envelopes.find((e) => e.name === "pageContext")!;
    const defs = (pageContextEnv.rust.jsonSchema as {
      $defs?: Record<string, { enum?: string[] }>;
    }).$defs;
    expect(defs?.StudioPageId?.enum).toEqual([...STUDIO_PAGE_IDS]);
    expect(defs?.PageProgressFacet?.enum).toEqual([...PAGE_PROGRESS_FACETS]);
  });
});
