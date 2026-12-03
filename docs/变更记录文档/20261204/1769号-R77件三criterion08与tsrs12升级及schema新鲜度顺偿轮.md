# 1769号：R77 件三——双 crate criterion 0.5→0.8 与 ts-rs 10→12 升级 + 1726 schema-parity 潜伏漂移顺偿

- **日期**：2026-12-04
- **轮号**：1769（`pnpm change-no` 三源核查定号，无并行会话冲突）
- **对标项**：v12/v14 R77 依赖升级窗口件三（紧承 1767 件一 `axum 0.8`、1768 件二 `rusqlite 0.43` + 三对去重）

## 一、交付摘要

1. **双 crate 基准框架升级（`criterion 0.5.1 → 0.8.2`）**：
   - `engine-rs/Cargo.toml` 与 `src-tauri/Cargo.toml` `[dev-dependencies]` 统一升级至 `criterion = "0.8"`（`src-tauri` 保持 `features = ["async_tokio"]`），两把锁收敛为 `criterion 0.8.2` + `criterion-plot 0.8.2` + `itertools 0.13.0`；
   - 核验全部 3 个 bench 目标（`engine-rs/benches/hot_paths.rs`、`src-tauri/benches/scanner.rs`、`src-tauri/benches/plugin_execute.rs`）已全部使用 `std::hint::black_box`，零废弃 API；
   - 双 crate 活体实跑：`hot_paths` 的 `sse_broadcast/dispatch/1` 实跑通过（`ALLOC-BUDGET` 2 allocs 恰预算，且 `target/criterion/.../new/estimates.json` `mean.point_estimate` 字段形状与 `scripts/bench-gate.mjs` 100% 兼容）；`src-tauri` `scanner` 实跑通过（`async_tokio` 1.26 ms）。
2. **TS 类型绑定生成器升级（`ts-rs 10.1.0 → 12.0.1`）**：
   - `engine-rs/Cargo.toml` optional `ts-rs` 升至 `"12"`（保持 `features = ["serde-json-impl"]`），`ts-rs` 与 `ts-rs-macros` 同步收敛至 `12.0.1`；
   - 活体运行 `pnpm verify:engine-bindings`：230 passed（0 failed，1 ignored 为 `export_mutation_kind_table`），产出 187 份 `.ts` 绑定文件完整落盘。
3. **活体门禁意外捕获并顺偿 43 轮潜伏漂移（R79/1726 `maxInFlight`）**：
   - 执行 `pnpm verify:engine-bindings` 第 3 步 `schema_export::tests::exported_schema_parity_files_fresh` 必红（exit 101）：`1726 号`（R79）给 Rust `LLMServiceEntry` 与 TS `LLMServiceEntrySchema` 同步新增了 `maxInFlight` 字段，但未重导出 `schema-parity` golden 快照（因 `verify:engine-bindings` 未纳入常规 `gate:ts` 二十腿，漂移潜伏 43 轮）；
   - 通过 `INKOS_SCHEMA_EXPORT_WRITE=1 cargo test --features=schema-export --lib -- schema_export` 重新导出并核对 `packages/core/src/__tests__/golden/schema-parity/llmConfig.json` 与 `projectConfig.json`（仅增量补入 `maxInFlight` 字段，TS 侧 `packages/core/src/models/project.ts:24` 同名在位）；复跑 `pnpm verify:engine-bindings` 与 `gate:ts` `schema-parity` 双绿，形成真实红→绿闭环。
4. **许可证清单指纹同步**：
   - 运行 `node scripts/generate-licenses.mjs` 刷新 `docs/THIRD_PARTY_LICENSES.md` 两锁指纹头（`--check` 绿）。

## 二、五关门禁终链实证

- `pnpm verify:engine-bindings` rc=0（187 bindings + schema-parity 新鲜度全绿）
- 双 crate `criterion 0.8.2` 活体 bench 实跑绿（`hot_paths` `sse_broadcast/dispatch/1` + `src-tauri` `scanner`）
- `fmt:gate` rc=0（双 crate 0 漂移）
- `clippy:gate` rc=0（双 crate 0 告警）
- `cargo:ignored-sweep` rc=0（6 组全绿：lib 7/7、sync_watcher_io 3/3、e2e_updater 1/1、supervisor_integration 1/1、e2e_startup 2/2、e2e_secrets 9/9）
- `INKOS_DUEL=1 cargo:testgate` rc=0：engine-rs **96 目标 2554 passed** · duel 真跑 **31/2 恰地板 31** · src-tauri **26 目标 616 passed** · 双锁 **0 漏洞**
- `gate:ts` 二十腿全绿 rc=0（含 `schema-parity` / `generate-licenses:test` / 三活体冒烟等）
- `commit-hygiene` 与 `U+FFFD` 扫描全净。

## 三、出口与下一号

- **R77 件三收官**；源码与清单修改全程走 Edit/Write，无越线。
- R77 后续剩余大件：`reqwest 0.12→0.13`（需核查 rustls feature 与回环 no_proxy/超时契约）、`ureq 2→3`（插件白名单同步 HTTP 代理大版本迁移）、前端依赖升级（`zod v4` / `vite` 等）；及待用户裁决的 R74/R75/R76/R88/R59a/R98/R99。
- 下号自 **1770** 起（以收口实查为准）。
