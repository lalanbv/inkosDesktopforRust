# 1773号：R77 件六——前端 Vite 6→7 三包统一去重 + 清理过期 vite@<7 override + Zod v4 上游合流评估备案

- **日期**：2026-12-04
- **轮号**：1773（`pnpm change-no` 三源核查定号，无并行会话冲突）
- **对标项**：v12/v14 R77 依赖升级窗口件六（前端件；紧承 1767–1772 Rust 侧五大件 + 1770 门禁闭环加固）

## 一、考古与交付摘要

1. **三包 `vite` 统一收敛至 `^7.3.8`（消除 `pnpm-lock.yaml` 双份 Vite/Vitest 实例）**：
   - 考古发现 `packages/core` 与 `packages/cli` 早已升级至 `vite ^7.3.8`，唯有 `packages/studio` 停留在 `vite ^6.4.6`，导致 `pnpm-lock.yaml` 重复实例化双份 `vite`、`vitest`、`@vitest/mocker`、`@tailwindcss/vite`、`@vitejs/plugin-react` Peer 依赖图，且根 `package.json` 被迫保留 `"vite@<7": "^6.4.5"` 补丁 override；
   - 核对全部插件真实 `peerDependencies`：`@vitejs/plugin-react 4.7.0`（支持 `^7.0.0`）、`@tailwindcss/vite 4.3.5`（支持 `^7`）、`vitest 5.1.2`（支持 `^7.0.0`），且 `packages/studio/vite.config.ts` 与 `vitest.config.ts` 无 Vite 6 私有 API 依赖；
   - `packages/studio/package.json` 升级 `"vite": "^7.3.8"`，根 `package.json` 删除已无对象的 `"vite@<7": "^6.4.5"` override；运行 `CI=true pnpm install --no-frozen-lockfile` 后，`pnpm-lock.yaml` 中 `vite@6.` 引用从 10 处清零至 **0**，锁文件净减 **361 行**（4 files changed, +17/−378），npm 总包数 **1058 → 1055**（净删 3 份重复包）。
2. **1770 门禁实证 + 许可证指纹同步**：
   - 安装去重后未刷新清单前，1770 刚接入的 `node scripts/generate-licenses.mjs --check` 当场精准捕获 `pnpm-lock.yaml` 指纹漂移（`PRE_REGEN_RC=1`）；运行 `node scripts/generate-licenses.mjs` 刷新 `docs/THIRD_PARTY_LICENSES.md`（1055 包 + 新指纹）后复绿。
3. **`zod v3 → v4` 评估备案（暂缓，随上游 2.0 节拍）**：
   - `packages/core` 当前在 `zod ^3.25.76`（同步自上游 `Narcooo/inkos` 2.0），包含数十处 Zod v3 写法（单参 `z.record(...)`、`.errors` 等）；抢先于上游切换 `zod v4` 将导致每次 `git merge upstream/master` 触发全量模型文件冲突，性价比远低于随上游统一迁入，故备案延后至上游切 v4 窗口再同步推进。

## 二、五关门禁终链实证

- `fmt:gate` rc=0（双 crate 0 漂移）
- `clippy:gate` rc=0（双 crate 0 告警）
- `cargo:ignored-sweep` rc=0（6 组全绿：lib 7/7、sync_watcher_io 3/3、e2e_updater 1/1、supervisor_integration 1/1、e2e_startup 2/2、e2e_secrets 9/9）
- `gate:ts` **二十一腿全绿** rc=0（`build` 21.0s、`typecheck` 20.9s、`test` 170.6s、`audit:npm` 0 漏洞、`check-licenses` 0.1s、`rust-bin`、三活体冒烟、`engine-contract-diff`、`work-alternation`、`route-parity`、`schema-parity` 等全绿）
- `INKOS_DUEL=1 cargo:testgate` rc=0：engine-rs **96 目标 2555 passed** · duel 真跑 **31/2 恰地板 31** · `schema-export` 2 passed · src-tauri **26 目标 618 passed** · 双锁 **0 漏洞**
- `commit-hygiene` 与 `U+FFFD` 扫描全净。

## 三、出口与下一号

- **R77 依赖升级窗口本阶段六件全收官**（Rust 侧五大主件 1767/1768/1769/1771/1772 + 前端 Vite 7 去重 1773；另 1770 补齐主门禁闭环；`zod v4` 备案随上游 2.0 节奏）。
- 下号自 **1774** 起（以收口实查为准）。
