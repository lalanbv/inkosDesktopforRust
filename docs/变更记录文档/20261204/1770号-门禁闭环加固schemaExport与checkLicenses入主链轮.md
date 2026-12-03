# 1770号：门禁闭环加固——schema-export 新鲜度入 cargo:testgate + check-licenses 入 gate:ts 二十一腿

- **日期**：2026-12-04
- **轮号**：1770（`pnpm change-no` 三源核查定号，无并行会话冲突）
- **背景**：1769 轮实跑 `pnpm verify:engine-bindings` 时捕获 1726 号（R79）给 `LLMServiceEntry` 新增 `maxInFlight` 后未重导出 `golden/schema-parity/{llmConfig,projectConfig}.json` 的漂移——归因：`verify:engine-bindings` 孤立在五关主门禁链之外，导致漂移潜伏 43 轮无人察觉；同族排查发现 `generate-licenses.mjs --check` 也仅在发版 `release-check` 调用、未入常规 `gate:ts`。按 1671 号纪律「检测器不在门禁链里 = 不存在」，本轮将两项轻量化新鲜度守卫机制化并入主门禁。

## 一、交付摘要

1. **`scripts/cargo-test-gate.mjs` 接入 R68 `schema-export` 新鲜度常驻守卫**：
   - 在 `crate === "engine-rs"` 分支内紧接 duel 地板验证之后，串行执行 `cargo test --features schema-export --lib -- schema_export`（增量 ~0.1s）；
   - 新增正向确认解析器 `checkSchemaExportResult`（退出码 0 + `FAILED === 0` + `passed >= SCHEMA_EXPORT_MIN_PASSED (=2)`，按 848 号纪律杜绝过滤词漂移导致 `0 passed; N filtered out` 假绿），失败时明确给出 `INKOS_SCHEMA_EXPORT_WRITE=1` 重导出指引；
   - 新增 4 夹具必红自检 `schemaExportSelfCheck`（正常 2 passed 放行 / 0 passed 过滤漂移拦截 / FAILED 漂移拦截 / 非零退出无 result 行拦截），纳入主跑前置与 `--self-check-only`。
2. **`scripts/gate-ts.mjs` 接入第 21 腿 `check-licenses`（`--fast` 亦跑）**：
   - 新增 `["check-licenses", ["node", ["scripts/generate-licenses.mjs", "--check"]]]`（纯文件读 + 两锁 sha256 比对，0.1s 零外部工具依赖，受 1761 内容指纹化保护不依赖 mtime）；
   - 从此修改 `engine-rs/Cargo.lock` 或 `pnpm-lock.yaml` 而忘记刷新 `docs/THIRD_PARTY_LICENSES.md` 时，常规 `gate:ts` / `gate:ts:fast` 当场拦截，不再等到发版期。

## 二、必红变异验证（3/3 全咬红并还原）

- **M1（正向地板退化）**：`cargo-test-gate.mjs` 绕过 `passed < SCHEMA_EXPORT_MIN_PASSED` → `--self-check-only` exit 1（「0 passed 过滤漂移假绿拦截」失败）→ 还原；
- **M2（schema-export 漂移活体）**：临时改 `golden/schema-parity/llmConfig.json` 的 `maxInFlight` 为 `maxInFlightMutant` → `cargo test --features=schema-export --lib -- schema_export` exit 101 咬红 → 还原；
- **M3（许可证指纹篡改活体）**：临时改 `docs/THIRD_PARTY_LICENSES.md` 指纹头末位字符 → `node scripts/generate-licenses.mjs --check` exit 1 咬红 → 还原；
- 残渣扫描 0 命中。

## 三、五关门禁终链实证

- `fmt:gate` rc=0（双 crate 0 漂移）
- `clippy:gate` rc=0（双 crate 0 告警）
- `cargo:ignored-sweep` rc=0（6 组全绿）
- `INKOS_DUEL=1 cargo:testgate` rc=0：含新 `schema-export` 4 夹具自检 + 真实输出 `schema-export 新鲜度全绿（2 passed，≥ 地板 2）` · engine-rs 96 目标 2554 passed · duel 真跑 31/2 恰地板 · src-tauri 26 目标 616 passed · 双锁 0 漏洞
- `gate:ts` **二十一腿全绿** rc=0（含新增 `check-licenses` 0.1s）
- `commit-hygiene` 与 `U+FFFD` 扫描全净。

## 四、出口与下一号

- 五关门禁闭环加固收官（`gate:ts` 二十腿→二十一腿、`cargo:testgate` 增 `schema-export` 常驻守卫与 4 夹具自检）。
- 下号自 **1771** 起（以收口实查为准）。
