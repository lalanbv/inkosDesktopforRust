# 1771号：R77 件四——双 crate reqwest 0.12→0.13 升级 + rustls-no-provider/ring 统一收敛 + 消除 src-tauri 重复 reqwest 0.12/native-tls 树

- **日期**：2026-12-04
- **轮号**：1771（`pnpm change-no` 三源核查定号，无并行会话冲突）
- **对标项**：v12/v14 R77 依赖升级窗口件四（紧承 1767 `axum 0.8`、1768 `rusqlite 0.43` + 三对去重、1769 `criterion 0.8` + `ts-rs 12`、1770 门禁闭环加固）

## 一、考古结论与架构选型

1. **发现隐藏双版本树**：`src-tauri/Cargo.lock` 中 `tauri-plugin-updater 2.14.1` 已使用 `reqwest 0.13.5`（特性 `rustls-no-provider` + `rustls/ring` + `system-proxy` + `json` + `stream`），而 `src-tauri/Cargo.toml` 仍钉在 `reqwest 0.12`（默认 `native-tls` + 全仓零消费的 `blocking` feature），导致锁中同时拖着 `reqwest 0.12.28` + `native-tls` + `hyper-tls` + `tokio-native-tls` 与 `reqwest 0.13.5` 两套 HTTP/TLS 栈。
2. **TLS 后端选型（`rustls-no-provider` + `rustls/ring`，零 `aws-lc-rs`）**：
   - `reqwest 0.13` 默认的 `default-tls`（`rustls`）拉入 `aws-lc-rs`/`aws-lc-sys`（需要跨平台 CMake/Clang 构建链且带 OpenSSL 许可条款，不在 `engine-rs/about.toml` 白名单内）；
   - 双 crate 统一采用与 `tauri-plugin-updater 2.14.1` 完全一致的 `rustls-no-provider` + `rustls = { version = "0.23", default-features = false, features = ["ring"] }`——纯 Rust `ring` + `rustls-platform-verifier`，零 `native-tls`、零 `aws-lc-rs`、`cargo-about` 许可白名单零变更。
3. **代理与特性精确保真**：
   - `engine-rs`：`default-features = false, features = ["rustls-no-provider", "charset", "http2", "json", "stream", "multipart"]`（保持不启 `system-proxy`：外网保留 env 代理、回环经 `no_proxy_if_loopback` 旁路，与 `dev-dependencies` 同 spec）；
   - `src-tauri`：`default-features = false, features = ["rustls-no-provider", "charset", "http2", "system-proxy", "stream", "json"]`（裁剪未使用的 `blocking`，`Cargo.lock` 净删 164 行）。

## 二、实施与全仓普查覆盖

- **`engine-rs`**（零分配单源初始化）：在 `src/utils/loopback_proxy.rs` 新增幂等 `pub fn ensure_rustls_ring_provider()`（稳态仅一次 `CryptoProvider::get_default()` 原子读，零分配），于 `no_proxy_if_loopback` 内自动调用（覆盖 8 处生产站点），并全覆盖其余 4 处生产构造点（`materials.rs`、`agents/radar.rs`、`utils/web_search.rs` ×2）、`bin/inkos-engine-server.rs` `main()` 及 6 个集成测试文件（`strangler_duel.rs`、`short_capability_router_smoke.rs`、`semantic_loopback_no_proxy_live.rs`、`llm_loopback_no_proxy_live.rs`、`web_face_direct_run.rs`、`diag_log_bin.rs`）；新增单测 `ensure_rustls_ring_provider_is_idempotent_and_builds_client`。
- **`src-tauri`**（lib/bin 双树全覆盖）：在 `src/lib.rs` 新增幂等 `pub fn ensure_rustls_ring_provider()`，于 `main.rs`、全部 6 处生产构造点（`supervisor.rs` ×2、`updater/engine.rs`、`plugin/registry.rs`、`engine/node/mod.rs`、`observer/sse.rs`）及 `tests/rust_backend_launch.rs` 全数接入。
- **许可证清单同步**：运行 `node scripts/generate-licenses.mjs` 刷新 `docs/THIRD_PARTY_LICENSES.md` 两锁指纹，`--check` 与 `gate:ts` `check-licenses` 腿双绿。

## 三、定向活体、必红变异与五关门禁终链

- **双 crate 全部 9 个 HTTP/回环代理/SSE/启动集成测试一次全绿**：
  - `engine-rs`：`llm_loopback_no_proxy_live`（1/1）、`doctor_loopback_no_proxy_live`（1/1）、`semantic_loopback_no_proxy_live`（3/3）、`web_face_direct_run`（2/2）、`diag_log_bin`（4/4）、`short_capability_router_smoke`（1/1）；
  - `src-tauri`：`health_probe_loopback_no_proxy_live`（1/1）、`observer_integration`（3/3）、`rust_backend_launch`（2/2）。
- **必红变异 2/2 全咬红并还原**：
  - M1 摘除 `engine-rs` `ensure_rustls_ring_provider()` 实现 → `llm_loopback_no_proxy_live` `exit 101`（`reqwest-0.13.5/src/async_impl/client.rs:2501: No rustls crypto provider is configured`）→ 还原；
  - M2 摘除 `src-tauri` `ensure_rustls_ring_provider()` 实现 → `health_probe_loopback_no_proxy_live` `exit 101`（同精确 panic）→ 还原；
  - `MUTANT-M` 残渣扫描 0 命中。
- **五关门禁终链 rc=0**：
  - `fmt:gate` rc=0（双 crate 0 漂移）
  - `clippy:gate` rc=0（双 crate 0 告警）
  - `cargo:ignored-sweep` rc=0（6 组全绿：lib 7/7、sync_watcher_io 3/3、e2e_updater 1/1、supervisor_integration 1/1、e2e_startup 2/2、e2e_secrets 9/9）
  - `INKOS_DUEL=1 cargo:testgate` rc=0：engine-rs **96 目标 2555 passed**（+1）· duel 真跑 **31/2 恰地板 31** · `schema-export` 2 passed · src-tauri **26 目标 616 passed** · 双锁 **0 漏洞**
  - `gate:ts` **二十一腿全绿** rc=0（含 `check-licenses`、`rust-bin` 增量重建最新引擎二进制、三活体冒烟、`engine-contract-diff`、`work-alternation`、`route-parity`、`schema-parity`）
  - `commit-hygiene` 与 `U+FFFD` 扫描全净。

## 四、出口与下一号

- **R77 件四（双 crate `reqwest 0.13`）收官**；源码全程严格走 Edit/Write，无越线。
- R77 后续可独立按件推进：`ureq 2→3`（需专项核验 `host_api.rs` 自定义 Resolver 与 URL 解析一致性）、前端依赖升级（`zod v4` / `vite` 等）。
- 下号自 **1772** 起（以收口实查为准）。
