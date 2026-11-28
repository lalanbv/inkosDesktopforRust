# 1708 号——R68 跨语言数据契约机械对拍（schema 键面单源守卫轮）

日期：2026-11-29。v12 批一 P0 首件（R69/R70 中 R70 已于 1707 清偿）。本轮把「双腿键面
漂移靠逐轮人工排查、每次补一张手工对照表」（1705 复盘定性=本周期最大成本面）机制化：
键面矩阵改由两腿 JSON Schema 机械生成，手工表退役为向量样本。

## ① 施工与设计

- **Rust 生成面**（`engine-rs/src/schema_export.rs`，feature `schema-export` 默认关、
  schemars 1.x 可选依赖零默认成本，沿 `export-bindings` 先例）：
  - 10 类型 `#[cfg_attr(feature = "schema-export", derive(schemars::JsonSchema))]`
    （StateManifest/HookStatus/HookPayoffTiming/HookKind/HookRecord/HooksState/
    ChapterSummaryRow/ChapterSummariesState/CurrentStateFact/CurrentStateState；
    HookStatus 的 `other` 变体 schemars 1.x 直接受）。
  - **probe(minimal/maximal) 序列化面推导三列**——schemars 不知道
    `skip_serializing_if`：minimal（Option=None）在场面=always（含 Option-无-skip
    的 null 恒产出）、maximal−minimal=conditional（Option+skip）、两头缺席=never
    候选（skip_serializing）。**自强制登记**：struct 新字段不更新 probe → 落 never
    候选 → 交叉规则红。信封（name/rustType/unknownKeys/jsonSchema/probeKeys/
    columns/nullableKeys）原子写盘到
    `packages/core/src/__tests__/golden/schema-parity/<Name>.json`（7 份）；
    重导出=`INKOS_SCHEMA_EXPORT_WRITE=1`。
  - 首导出即与 1704 手工表**逐格吻合**（migrationWarnings 恒产出、validUntilChapter
    always+nullable、statusRaw never 全部机械复现）。
- **TS 比较器**（`packages/core/src/__tests__/schema-parity.test.ts`，64 测）：
  - 配对表（zod ↔ Rust 类型名，手工登记一次）7 对；新增对象不登记即红。
  - 交叉规则 R1–R6：ts.required⊆rust.always / rust.conditional⊆ts.optional /
    rust.never∩ts=∅ / 表面相等（always∪conditional==required∪optional、
    never==absent）/ 未知键策略（rust=deny⇒ts=deny；rust=ignore+ts=deny 须
    baseline 登记）/ nullability（always 键 rust 容 null⇒ts 容 null，反向同咬；
    conditional 键走 baseline 通用豁免）。
  - **迁移一致**（验收原文）：机械矩阵与 1704 手工表
    （runtime-state-key-parity.json）rust/ts 各三列**逐格断言相同**；手工表退役为
    交叉规则的向量样本。
  - 豁免基线 `golden/schema-parity-baseline.json` 只许收缩（1664 惯例）：7 条
    unknownKeys（ts strict / serde 默认的有意不对称=1704 消费端容错姿态，键面由
    R1–R4 锁死）+ 1 条 conditional nullability（TS optional 只容缺席不收 null，
    写入面 skip_none 恒不产 null=观测面等价）。
- **Rust 免 feature 守卫**（`engine-rs/tests/golden_schema_parity_diff.rs`，2 测，
  cargo:testgate 常驻）：committed 信封三列==手工表 rust 列（逐格）+ 信封自洽
  （分区完备/always==minimal 面/conditional==maximal−minimal）+ unknownKeys 列域。
- **接线**：`gate:ts` 第十三腿 `schema-parity`（vitest 单文件）；`verify:engine-
  bindings.mjs` 扩展第三段=feature `schema-export` 新鲜度门（serde 面改了没重导出
  即红；与 187 bindings 健康门同脚本）。

## ② 施工图修正两处（v12 原案→实际）

1. **zod/v4 拒收 v3 实例**：原案 `z.toJSONSchema(schema, { io:"input",
   target:"draft-2020-12" })`（zod/v4 子路径）——实测 v4 API 对仓内 v3 构建的
   schema 抛 `Cannot read properties of undefined (reading 'def')`；且 v3 z 无
   toJSONSchema。改官方 **`zod-to-json-schema` devDep**（packages/core 测试面专用，
   生产 import 不动——与施工图「混用只发生在测试文件」语义一致）。
2. **Targets 无 2020-12**：其类型只有 jsonSchema7/2019-09/openApi3/openAi，原案的
   `target:"draft-2020-12"` TS2322（首轮 gate:ts build/typecheck/test 三腿级联红）。
   改默认 jsonSchema7 目标即够——比较面只读 properties/required/
   additionalProperties/nullable 语义字段（draft-7 的 nullable 走 type 数组含
   "null"、strict 走 additionalProperties:false，与 schemars draft-2020-12 输出
   在这些字段上同构），meta-schema 不进比较。

## ③ 验证

- **必红自检三连全咬**（验收原文）：A 摘 zod 可选键（halfLifeChapters）→
  R2/R4/迁移一致-ts 三红恰位；B 摘 serde `skip_serializing_if`
  （conflict_level）不重导出→新鲜度门红（chapterSummaryRow 漂移）；C 同变更重导出
  →TS 迁移一致-rust 列红+R6 红（conflictLevel 进 always 后其 null 容许面被咬）。
  逐个还原，golden 复导回正确态（新鲜度绿）。
- 单面绿：TS schema-parity 64 绿；Rust golden diff 2 绿；手工表既有 TS 测 7 绿
  （回归面完好）；clippy 双 0；fmt 双 0（cargo fmt 清 3 文件）；U+FFFD 净；
  `verify:engine-bindings` 端到端 187 bindings+schema-parity 新鲜度 47.5s 绿。
- **终版门禁**：sweep rc=0（23:47）/ cargo:testgate rc=0（engine-rs 88 目标
  2424+新目标、duel 真跑 23/豁免 2 恰在地板 23）/ gate:ts **十三腿** rc=0
  （修复 TS2322 后重跑，含新 schema-parity 腿 0.5s）/ clippy rc=0 / fmt rc=0。
  时序如实备案：testgate/clippy/fmt 跑在 TS 修正前的树上（Rust 面零变动），
  gate:ts 跑在终态树上（含 rust-bin 重建腿）。
- bench:gate 首跑负门拦（loadavg 4.31/18核=24%>20%，257 号纪律不硬跑）——
  静默重试环取真值（结果见提交信息附注；bench 面本轮零改动：schemars 可选依赖
  不进 bench 二进制编译图，probe 代码全在 feature 门后）。

## ④ 出口与边界

- 首批配对=1704 手工表七 schema（迁移一致验收对象）；施工图点名的 bookRules/
  ProjectConfig/LLM/BookConfig 四对**待下一批登记**（基线只许收缩方向：新对先在
  registry+PAIRINGS+baseline 登记，再逐对消化豁免）。
- ts-rs 187 绑定的逐文件比对（第三来源「Rust 类型面的 TS 投影」）本轮未做——
  绑定零前端消费、键面守卫已由 zod↔serde 直拍承担；绑定面进比较器留下一批。
- 下号自 1709 起；出口=R68 批二（四对+绑定面）、R69 真壳外链与下载接线（P0）、
  R59a 真壳冒烟（等用户）、R64 批三（并行会话认领）、R66、R67。
