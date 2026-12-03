# 1767号：R77 件一——axum 0.7→0.8 升级 + 全仓 294 处路由语法迁移 + OptionalJson 宽容提取器按族收口 + route-parity 八夹具守卫

- **日期**：2026-12-04
- **轮号**：1767（`pnpm change-no` 三源核查定号；并行会话刚落 1766 `2946877f` 与我方 1765 零冲突语义合流，本轮 1767 独占）
- **对标项**：v12/v14 R77 依赖升级窗口件一（axum 0.7→0.8，v14 清单：路由语法迁 `{id}`/`{*rest}`、`Option<Query>`/`Host`/`FromRequest` 核查、`check-route-parity.mjs` 正则同步）

## 一、交付摘要

1. **依赖升级**：`engine-rs/Cargo.toml` 升 `axum = "0.8"`，锁文件收敛为 `axum 0.7.9→0.8.9`、`axum-core 0.4.5→0.5.6`、`matchit 0.7.3→0.8.4`（`tower-http 0.5` 与 `tower 0.5` 直接兼容，`src-tauri` 零 `axum` 依赖；零新第三方包）。同步运行 `node scripts/generate-licenses.mjs` 刷新 `docs/THIRD_PARTY_LICENSES.md` 两锁 sha256 指纹头（`--check` 绿）。
2. **全仓 15 文件 294 处 `.route()` 语法迁移（零残留）**：
   - axum 0.8 移除了 `:param` / `*rest` 路径语法（未迁移时注册即运行期 panic，迁移前跑 `rollback_turn_route` 10/10 复现 panic 实证）；
   - 全部 15 个文件（`src/server/mod.rs` 133、`tests/e2e_write_next_contract.rs` 112、`src/server/books_state_routes.rs` 19、`src/server/books_routes.rs` 9、`src/server/ops_routes.rs` 3、`src/server/segment_guard.rs` 3、`src/server/trash_routes.rs` 3、`tests/chapter_workspace_not_found.rs` 3、`src/server/audit_route.rs` 2、`src/server/series_backfill_routes.rs` 2、`src/llm/cover.rs` 1、`src/server/genre_routes.rs` 1、`src/server/loopback_guard.rs` 1、`src/server/static_routes.rs` 1、`src/server/write_next_route.rs` 1）全数迁为 `{param}` / `{*rest}`，全仓 `.route()` 扫描 0 残留（零 `.nest()` / 零 `MatchedPath` / 零 `extract::Host`）。
3. **关键真缺陷按族捕获并根治——`OptionalJson<T>` 宽容提取器（15 处全收敛）**：
   - 定向跑 `server::` 单测咬出 `books_routes::tests::check_requires_content` 失败——归因：**axum 0.8 将 `Option<Json<T>>` 改走 `OptionalFromRequest`**，请求带 `content-type: application/json` 但 body 为空或非法 JSON 时，框架直接回 400 纯文本 rejection，不再进入 handler 的 `body.unwrap_or_default()` / `let Some(Json(body)) = body else { ... }`，破坏了 TS `c.req.json().catch(() => ({}))`（及无局部 catch 时 500 固定文案）的双腿契约；
   - 按族全仓普查命中 **15 处 `Option<Json<T>>`**（0 处 `Option<Query<`）：`books_routes.rs` 7 处（plan/draft/revise/rewrite/compose/resync/check）、`work_routes.rs` 3 处（post_adopt_work_revision/post_profile/put_profile）、`write_next_route.rs` 1 处、`audit_route.rs` 1 处、`ops_routes.rs` 1 处、`interactive_film_routes.rs` 1 处、`skill_routes.rs` 1 处；
   - 在 `engine-rs/src/server/mod.rs` 新增零额外分配提取器 `pub struct OptionalJson<T>(pub Option<T>)`（实现 axum 0.8 原生 RPITIT `FromRequest`，`Rejection = Infallible`，吞掉 JSON 解析 rejection 返回 `None`），全部 15 处统一切换，并新增 `optional_json_tolerates_missing_empty_and_malformed_bodies` 四形态契约测试（正常 JSON / 缺 header / 带 header 空 body / 畸形 JSON）。
4. **跨腿路由守卫升级（`scripts/check-route-parity.mjs`）**：
   - `normalize` 适配 axum 0.8：`/{*x}` ≡ `:x{.+}` → `/*WILDCARD`、`/{x}` → `/:x`（与 TS Hono 路径与既有 `route-parity-baseline.json` 零基线漂移无缝对拍，TS=191 / Rust=198 / 基线 10+3 / 0 新不对称 / 0 stale）；
   - 新增 **axum 0.7 旧语法静态守卫** `findLegacyAxum07Routes`（若 `mod.rs` 混入 `/:x` 或 `/*x`，在静态门禁即 exit 1，把运行期 panic 前移到静态检查）；
   - 新增 **`#[cfg(test)]` 生产段截断** `stripRustTestSection`（`gate:ts` 首跑咬出 `mod.rs` 测试模块里 `/probe` 路由误报 `NEW RUST-ONLY /probe`；`parseRust` 只采生产段、`findLegacyAxum07Routes` 仍扫全文不放过测试残渣）；自检七夹具扩至九夹具全过。

## 二、变异验证与定向复验

- **迁移前必红实证**：升 `axum = "0.8"` 后未迁路径语法时 `rollback_turn_route` 10/10 注册期 panic（`Path segments must not start with ':'`）；迁移后 10/10 全绿。
- **定向全绿**：`e2e_write_next_contract` 236/236、`chapter_workspace_not_found` 2/2、`llm::cover` 21/21、`server::` 285/285（含新 `OptionalJson` 四形态契约测试）。
- **必红变异 4/4 全咬红还原**：
  - M1 摘除 `check-route-parity.mjs` 的 `/{x}`→`/:x` 归一 → 自检绿例 rc=3 必红 → 还原；
  - M2 `findLegacyAxum07Routes` 恒返空 → 自检旧语法哨 rc=3 必红 → 还原；
  - M3 `books_routes::check` 退回原生 axum 0.8 `Option<Json<CheckBody>>` → `check_requires_content` 必红（还原了本次升级咬出的真实回归）→ 还原；
  - M4 摘除 `stripRustTestSection` → 自检 `cfg(test)` 隔离夹具 rc=3 必红 → 还原；
  - 残渣 `MUTANT-M` grep 零命中。

## 三、五关门禁终链实证

- `fmt:gate` rc=0（双 crate 0 漂移）
- `clippy:gate` rc=0（双 crate 0 告警）
- `cargo:ignored-sweep` rc=0（6 组全绿：lib 7/7、sync_watcher_io 3/3、e2e_updater 1/1、supervisor_integration 1/1、e2e_startup 2/2、e2e_secrets 9/9）
- `cargo:testgate`（`INKOS_DUEL=1`）rc=0：engine-rs **96 目标 2554 passed**（+1=`optional_json` 四形态契约测试）·duel 真跑 **31/2 恰地板 31**·src-tauri 26 目标 616·双锁 0 漏洞
- `gate:ts` 二十腿 rc=0（含 build/typecheck/test/audit:npm/rust-bin/node-fallback-smoke/engine-contract-diff/export-epub-smoke/work-alternation/check-routes/route-parity 九夹具/schema-parity/generate-licenses:test 等全绿）
- `U+FFFD` 扫描：全改面 22 文件 0 命中

## 四、出口与下一号

- **R77 件一（axum 0.7→0.8）收官**；源码全程严格用 Edit/Write 工具修改零越线。
- R77 后续可独立按件推进（`rusqlite 0.41→0.43` / `ts-rs 10→12` / `criterion 0.5→0.8` / 前端 `zod v4` / `vite` 等）；未推送提交待用户在 Fork 图形端推送；R59a 真壳冒烟、R64 批三、R98 签名决策单、R99 跨平台产物策略继续等用户确认。
- 下号自 **1768** 起（以收口实查为准）。
