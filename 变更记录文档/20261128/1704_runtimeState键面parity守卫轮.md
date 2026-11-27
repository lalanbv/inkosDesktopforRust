# 1704 runtime-state 键面 parity 守卫轮(1699 立案 (b))

## ① 任务选点

连续轮同域在位补强：1699 立案 (b)「runtime-state 键面无 parity 快照守卫（config 键面守卫只盖 ProjectConfig/LLM/BookConfig；migrationWarnings drift 即其漏网实证）」。开工勘察：HEAD=2f2fe7d5（1702），对方会话停摆（1700 后无新轮），当日目录仅 1702，下号 1703。清场：1702 轮 duel 探针残留 tsx 孙进程（/tmp/duel-repro-1702，PID 31481）击杀；engine-rs/ 下 62 个 untracked 测试散落孤儿 md + xyzzy/ 沙箱 + mutants.out 系列产物 + packages/core/core 死软链清理（Nov 27 旧轮残渣，1699⑤ 伪清理钩子族）。
**撞号让号（㉓ 先例再现）**：写档期间对方会话复活落库 1703（18b6e086 R64 批二=POST /books/:id/check 双端+TS analyzeSensitiveWords 复活+book_rules 迁移投影透传）——让号改 1704，代码注释轮号全部回填。重叠面合并：对方触 16 文件中与我方在途重叠一处（legacy-migration.flow.test.ts——对方改 55 行 fixture+82-86 行 rules 断言、我方改 88-91 行 runtime hooks 断言，相邻区段）——按 ⑮ 流程 checkout 对方 HEAD 版后重新 apply 我方断言更新，零对方 hunk 回退；`engine-rs/README.md` 工作树 D 面（非对方提交内容、非我方动作=对方 worktree 操作残留）还原至 HEAD。对方 ⑥ 修 book_rules 投影与本轮 hooks 键面互补（其出口清单亦留 (b) 未做=无域撞车）。

## ② 探针实锤与考古定线

- **实锤**（tsx 探针）：Rust serde 全键形态 JSON 喂 TS `HooksStateSchema` → `Unrecognized key(s): 'kind', 'payoffTiming', 'coreHook', 'halfLifeChapters', 'advancedCount', 'promoted'`——六键全被 strict 拒收。
- **考古**：TS 1.x `StoredHook`（promise-ledger.ts）本有全部六键（fork 伏笔运营域：R23/393 kind、805 payoffTiming、Phase 7 hotfix 2 promoted/coreHook/halfLife）；上游 `7e60e13f`（2.0）重铺 `HookRecordSchema` 为 strict 9 键裁剪六键（上游无此功能，合理）；Rust 移植时六键随 fork 语义保留且 serde `Option+skip_serializing_if` 有值产出。
- **断链面三处**：①Rust bootstrap（读取面自愈物化 hooks.json 是普遍路径）恢复面带六键落盘 → TS 腿一读 strict 崩 → `readStateJsonTolerant` 吞 ZodError→null → **hooks.json 整件被当缺失静默 bootstrap 重建**（1429/1699 strict 拒收同族放大器）；②TS bootstrap（state-bootstrap.ts:246）从 markdown 恢复 hooks 时显式只投影 9 键——`parsePendingHooksMarkdown` 明明恢复了六键（story-markdown.ts Phase 7/8 分支），投影层洗掉，fork 键在 TS 2.0 持久化链整体断裂（markdown 有→JSON 恒丢）；③`legacy-book-migration.ts` 的 `strip().parse` 迁移时剥六键（1.x 书迁移丢运营域，709 号 writing 族「strip() 不再剥已知键」同构欠账）。
- **定线**：fork 自有增强保留（804/792 判例）→ 方向 rust→TS 消费端容错（1699 migrationWarnings 同款处置）：TS schema 补六键 optional 镜像 serde 形态+bootstrap 投影透传，产品引擎写入面不动。
- **715 号讽刺点**：当时在 runtime-state.ts 补过 `HookPayoffTimingSchema` 枚举却没接进 `HookRecordSchema`（补了类型没补接线）；hook-kind.ts 注释直言「上游 2.0 runtime-state 不再承载 HookKind，本模块成为单一事实源」。
- **LLM delta 面核实**：chapter_analyzer UPDATED_HOOKS 模板第 7 列本就是 payoff_timing——JSON delta 面补键是同一语义的正确化；Rust Raw deserialize 六键全 default 容忍（既有放宽），补键=双腿对齐，enum 约束兜底越权值。
- **键面全查（差集分析）**：manifest 5 键/summaries 10 键/fact 6 键/state 2 键双腿已对齐（1699/796 修过），唯 HookRecord 六键断链；`statusRaw` 双端一致不落盘（Rust skip_serializing+TS 不承载）。

## ③ 实现

TS core：`models/runtime-state.ts`（HookRecordSchema 补六键 optional：kind=z.enum(HOOK_KIND_IDS)〔hook-kind.ts 单一事实源，零 import 不引 zod〕/payoffTiming=HookPayoffTimingSchema/coreHook·promoted=boolean/halfLifeChapters·advancedCount=int.min(0)；`utils/promise-ledger.ts` StoredHook.payoffTiming 声明收窄 `string→HookPayoffTiming`〔写面=normalize 产物值域收窄；sqlite 面经 as 断言不受影响；否则 bootstrap 透传与持久化 schema 类型断开〕）；`state/state-bootstrap.ts` 投影透传六键（有值才带=对齐 Rust skip_none 丢键语义）。legacy-book-migration 的 strip() 随 schema 补键自动保留六键（零代码改动）。

## ④ 守卫（1699 立案机制化）

共享 golden `packages/core/src/__tests__/golden/runtime-state-key-parity.json` 双腿同读：四件七 schema 的键面双列对照表（`rust: always/conditional/never`×`ts: required/optional/absent`）+交叉规则（ts.required⊆rust.always；rust.conditional⊆ts.optional；rust.never∩ts 全列=∅）+两活体样本（rustShapedHook 六键全形态/upstreamShapedHook 上游原形）。**新增 serde 字段或 zod 键必须先登记本表——两腿读表逐格断言，未登记即红**（对齐 1674 config-write-parity「新增写入点须登记」惯例）。
TS 测试 `runtime-state-key-parity.test.ts` 七测：zod shape 逐格（safeParse(undefined) 判 optional）+交叉规则+Rust 形态样本 parse 接受（六键值活体）+上游原形接受+statusRaw 仍拒+枚举越权值仍拒。TS 读链活体 `runtime-state-store.test.ts` 两测：产品引擎形态 hooks.json load 不静默重建（六键值断言+上游原形共存）+Phase 7/8 台账 markdown bootstrap→hooks.json 物化含六键。
Rust 差分 `tests/golden_runtime_state_key_parity_diff.rs` 九测（新目标）：serde 实跑逐格（manifest 键集恰=always 且 migrationWarnings 空数组恒产出/full hook 键集恰=always∪conditional 且 statusRaw 设值不落盘/sparse hook 恰=always/fact null until 键恒产出/summary 张力键条件产出/两 state 键面）+共享样本 Rust 反序列化往返+交叉规则表内自断。state_bootstrap 直测 `parse_pending_hooks_state_markdown_restores_fork_keys`（14 列→六键恢复+物化序列化键面+advancedCount=None〔markdown 无该列=consolidator 写面〕）。

## ⑤ 量具与既有面更新

- parity 测试首版 3 红（六键缺位被守卫咬住）→ schema 补键转绿 7 绿。
- 量具自身两修：断言双侧统一 sort（golden 语义序 vs shape 声明序）；`toMatchObject({kind:undefined})` 对 zod optional 产出键不存在不成立→改直接属性断言。夹具修正：bootstrap 派生 manifest 从章索引重算 lastAppliedChapter（无章文件=0），seed chapter>0 触发业务校验 current_state_ahead_of_manifest——本域只咬键面，seed 归 0。
- typecheck 咬出 `StoredHook.payoffTiming: string` 宽声明与窄 schema 断开（bootstrap 透传 TS2322）→ 收窄声明（②已记）。
- `legacy-migration.flow.test.ts:91` 旧断言 `'promoted' in hooks[0]` 为 false **钉的是漂移行为本身**（迁移剥键=丢运营域）——1699 replaces_by_alias 先例同款，更新为保留语义断言（payoffTiming+promoted 逐值）+1704 考古注释（在对方 HEAD 版上重新 apply，与对方 82-86 行 hunk 共存）。

## ⑥ 验证

定向（合并树上复验）：TS parity 7+store 19+legacy-migration 2+sensitive-words 2（对方新测共存）=30 绿；core 全套 226 文件 1477 绿；三包 typecheck 净；Rust golden diff 9+sensitive_words_diff 2（对方）=11 绿+state_bootstrap 58 绿。

## ⑦ 门禁、变异与出口

- 全链门禁终跑全绿：gate:ts 十二腿（build 17.8s/typecheck 17.7s/test 130.5s/audit:npm/audit:semantic-patterns/rust-bin 同源/node-fallback-smoke/engine-contract-diff/export-epub-smoke/work-alternation/check-routes/route-parity）；cargo:testgate（必红自检全过、审计双 crate 0 漏洞、duel 真跑 23/豁免 2 地板 23〔对方 1703 加 sensitive_check_duel 后新地板在合并树达标〕、engine-rs **86 目标 2408 passed**〔84+对方 sensitive_words_diff+我方 golden_runtime_state_key_parity_diff〕、src-tauri 26 目标 600）；clippy --all-targets 双 0（首跑咬 golden diff:122 临时值借用 `&sparse_hook()`→去 & 清偿）；fmt:gate 双 0（首跑咬 engine-rs 4 处漂移→门禁点名 cargo fmt 清偿）；U+FFFD 全 0（11 文件）。定稿 e7000a15（父 18b6e086 线性）。
- 变异六连全咬（提交后真跑兑现，逐个 checkout 还原、tracked 面归零）：M1 TS 摘 kind optional→parity「ts.optional 键集+Rust 形态 parse」2 红；M2 bootstrap 摘透传 kind 行→物化锁红；M3 Rust kind 摘 skip_serializing_if→sparse 恰=always 红；M4 摘 statusRaw skip_serializing→full hook+sparse 双红（内存字段落盘被双测咬）；M5 golden 表摘 conditional promoted→TS ts.optional 键集+Rust full hook 两腿红；M6 Rust fact validUntilChapter 加 skip→null 键恒产出测红。
- 出口候选（下号自 1705）：R64 批三（validate_post_write 全量维度+hook 账本+导出前自查 UI；对方 1703 出口已领）、「测试产物散落 engine-rs 根卫生轮」（对方立案：chapter_workspace writer 散落 57 个 md——本轮已清 62 个同族残渣，成因面待对方处置）、R66 打印导出、R67 版本保留、R59a 真壳冒烟与推送（等用户）。
- 用户侧：origin 停在 1700，1701（7e3f2f2e）+1702（2f2fe7d5）+对方 1703（18b6e086）+本轮 1704 四个提交待 Fork 推送。
