# 1830 号——css-what 三条新增 advisory 供应链清偿：css-select 升钉住者

日期：2026-12-10。缘起：1824 号（深浅底板闭环）落库前对新树（`3446f64c` + 16 档在途）复验六门禁，`gate:ts` 独红一腿 `audit:npm`。本轮为清偿该红的伴生供应链轮。

## ① 定性：外部 advisory 刷新事件，非代码回归

`audit:npm` 拦下 `css-what@6.2.2` 三条 **moderate** 新增 advisory（GHSA-4x64-245j-54h4「scope 逃逸/CSS 注入」、GHSA-2xp8-p559-r942 与 GHSA-9j36-46c5-8qff「深嵌套选择器调用栈溢出」，CVE-2026-141399/141400/141401）。1824 轮与其余并行轮均零依赖变更；OSV 查证三条 **fixed 均为 8.1.0**——上午 09:02 的 1829 复验还全绿、10:25 即红，时间窗与「advisory 库几小时前刚刷新」的外部事件特征吻合（1718 号 RUSTSEC 同判）。

## ② 依赖链与可达修复路径

消费链唯一：`epub-gen-memory@1.1.2`（EPUB 导出，packages/core+cli 直依赖，上游最新版即 1.1.2、css-select 区间 `^4.1.3`，**无可升的上游修复版**）→ `css-select@4.3.0` → `css-what@6.2.2`。

- `css-select@6.0.0` 带 `css-what ^7.0.0`——仍在漏洞区，不可选；
- `css-select@7.0.0` 带 `css-what ^8.0.0` → 落 **8.1.0**（唯一修复版）；
- 洗白名单被否：修复版存在且可达，按 1718 号惯用形「升钉住者」，不做风险豁免登记。

## ③ 处置

`package.json` pnpm.overrides 增补版本域钉定 **`"css-select@<7": "^7.0.0"`**（对齐仓内既有 38 条 override 惯例，如 `picomatch@<4`/`undici@<7` 同款；@<7 上界保证日后原生引入 css-select@7 时 override 自动退位）。`pnpm install --no-frozen-lockfile` 重解析：锁文件差集 = css 链闭包（css-select 4.3.0→7.0.0、css-what 6.2.2→8.1.0，连带 nth-check 2→3 / domhandler 4→6 / domutils 2→4 / boolbase 1→2 / domelementtype 新增），epub-gen-memory 自身的直依赖（dom-serializer@1 等）不受影响。模块形态核验：css-select 7 与 css-what 8 均 ESM-only（engines node ≥20.19），UMD 消费方经 Node 22.12+ `require(esm)` 加载。

**机械连锁**：依赖树变更触发 `check-licenses`（`THIRD_PARTY_LICENSES.md` 指纹头 = 两把锁文件 sha256，发版断言强一致）——`node scripts/generate-licenses.mjs` 重生成（npm 950 包清单+指纹头），`release-check:test` / `sync-versions:test` 两腿自检随之复位。

## ④ 实证

- `pnpm audit:npm` 单跑：**advisory 合计 4：白名单放行 4，拦截 0**（必红自检四夹具照常全过）；
- `packages/core` golden-export 单测 **22/22 passed**（epub-gen-memory 直接测试面）；
- `node scripts/export-epub-smoke.mjs` 双腿活体：**`[node]` 腿 export-save 200 + EPUB 落盘 + 结构校验全过**（UMD 打包件 require ESM-only css-select@7 在 Node 26 实跑无阻），`[rust]` 腿照常全过；
- `generate-licenses --check` rc=0（指纹一致）；`release-check:test` / `sync-versions:test` 单跑绿。

## ⑤ 门禁

`gate:ts` 24 腿在修复树上复跑全绿（首次复跑红三腿均为上节机械连锁，重生成清单后复位；audit:npm 腿即本轮要清偿的原红）。其余五道（fmt / clippy / ignored-sweep / cargo:testgate / bench:gate）与 npm 锁文件无交集，沿用 1824 号 10:21 复验树上的绿证据。

## ⑥ 备案

- GitHub advisories API 本机出口 403 限流，改走 OSV API（`api.osv.dev/v1/query` 带 version 精确查）取 fixed 区间——以后查「某锁内版本是否在漏洞区 + 修复版」直接 OSV，不必经 GHSA 页面；
- 调研面：`npm view <pkg> versions/dependencies/engines/type` 一次拉齐「上游有没有修、依赖区间、模块形态」四要素，再定升钉住者还是 override。

## ⑦ 出口

`css-what` 漏洞面清零（仓内仅此一条消费链），EPUB 导出双腿活体无回归。下号自 1831 起（以收口时 `change-no` 实查为准）。
