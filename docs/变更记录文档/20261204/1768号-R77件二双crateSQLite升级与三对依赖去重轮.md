# 1768号：R77 件二——双 crate rusqlite 0.41→0.43 升级 + 三对重复大版本依赖去重（tower-http / dirs / toml）与未用特性裁剪

- **日期**：2026-12-04
- **轮号**：1768（`pnpm change-no` 三源核查定号，无并行会话冲突）
- **对标项**：v12/v14 R77 依赖升级窗口件二（紧承 1767 件一 `axum 0.7→0.8`）

## 一、交付摘要

1. **双 crate 核心 SQLite 底座对齐升级（`rusqlite 0.41.1 → 0.43.0`）**：
   - `engine-rs/Cargo.toml`（`bundled` + `backup`）与 `src-tauri/Cargo.toml`（`bundled`）同步升至 `rusqlite = "0.43"`，两把锁统一收敛为 `rusqlite 0.43.0` + `libsqlite3-sys 0.40.0`（内嵌 SQLite `3.54.1`）；
   - 核对 `rusqlite 0.41.1 → 0.43.0` 源码变更：`busy_handler` 空回调判定与 `sqlite3_set_clientdata` 悬空指针/重置边界进一步加固，默认 `busy_timeout = 5000ms` 与 `Backup`/`OpenFlags`/FTS5/错误枚举对本仓全调用面 100% 兼容。
2. **三对重复大版本依赖图去重与未用特性裁剪（零新包，净减重）**：
   - `engine-rs`：`tower-http` 从 `0.5`（`features = ["cors", "trace"]`）升级为 `0.6`（`features = ["cors"]`）——与锁中 `reqwest 0.12.28` 已引入的 `tower-http 0.6.11` 合并去重，净删 `tower-http 0.5.2`，并裁剪全仓零消费的 `trace` feature（全仓仅 `server/mod.rs` 使用 `tower_http::cors::*`）；核对 `tower-http 0.5.2 → 0.6.11` `src/cors` 源码 `AllowOrigin::predicate` / `AllowHeaders::mirror_request` 行为完全兼容；
   - `src-tauri`：`dirs` 从 `5` 升至 `7`——与 `tauri 2.12.7` / `wry` / 全部 tauri 插件已引入的 `dirs 7.0.0` 合并去重，从锁文件净删 `dirs 5.0.1` + `dirs-sys 0.4.1`；核对 `dirs 5.0.1 → 7.0.0` 源码，三平台 `data_dir()` 实现逐字一致；
   - `src-tauri`：`toml` 从 `0.8` 升至 `1`——与 `tauri-utils 2.10.4` / `wasmtime-internal-cache 50.0.3` 已引入的 `toml 1.2.1+spec-1.1.0` 合并去重（`toml 0.8.2` 仅在 Linux 目标 GTK `system-deps` build-dependency 中残留，macOS/Windows 宿主与全部运行时二进制零编入）。
3. **许可证清单指纹同步**：
   - 运行 `node scripts/generate-licenses.mjs` 刷新 `docs/THIRD_PARTY_LICENSES.md` 两锁 sha256 指纹头，`--check` 与 `generate-licenses:test` 全绿。

## 二、定向验证与五关门禁终链实证

- **双 crate 定向单测全绿**：
  - `engine-rs` SQLite/CORS 定向面（`memory_db` / `local_search` / `play_graph` / `play` / `db_snapshot` / `episode_store` / `source_sync` / `backup_routes` / `loopback_guard` / `cors`）：158 passed, 0 failed；
  - `src-tauri` 索引/配置/插件/路径定向面（`project::` / `config::` / `plugin::` / `paths::` / `commands::registry`）：268 passed, 0 failed。
- **五关门禁终链 rc=0**：
  - `fmt:gate` rc=0（双 crate 0 漂移）
  - `clippy:gate` rc=0（双 crate 0 告警）
  - `cargo:ignored-sweep` rc=0（6 组全绿：lib 7/7、sync_watcher_io 3/3、e2e_updater 1/1、supervisor_integration 1/1、e2e_startup 2/2、e2e_secrets 9/9）
  - `INKOS_DUEL=1 cargo:testgate` rc=0：engine-rs **96 目标 2554 passed** · duel 真跑 **31/2 恰地板 31** · src-tauri **26 目标 616 passed** · 双锁 **0 漏洞**
  - `gate:ts` 二十腿全绿 rc=0（含 build/typecheck/test/audit:npm/rust-bin/node-fallback-smoke/engine-contract-diff/export-epub-smoke/work-alternation/check-routes/route-parity/schema-parity/generate-licenses:test 等）
  - `commit-hygiene` 与 `U+FFFD` 扫描全净。

## 三、出口与下一号

- **R77 件二收官**；源码与清单修改全程走 Edit/Write，无越线。
- R77 后续可继续独立按件推进：`criterion 0.5→0.8`（双 crate bench 对齐）、`ts-rs 10→12`（`export-bindings` 绑定生成校验）、`reqwest 0.12→0.13`（需核查 rustls feature 与代理/超时契约）、`ureq 2→3`（插件白名单同步 HTTP 代理大版本迁移）、前端依赖升级（`zod v4` / `vite` 等）。
- 下号自 **1769** 起（以收口实查为准）。
