# 1791号：RUSTSEC wasmtime 15 公告清偿（50.0.3→50.0.4，cranelift 同列车拖带）+ R120 批一 pi 运行时防回退守卫落地

- **日期**：2026-12-06
- **轮号**：1791（next-change-no 三源核查=1791；当日目录最大号 1790，工作树开工时干净、无并行 cargo/门禁进程实查）
- **定位**：/goal 实跑链首红清偿 + v19 排期头号项 R120 批一（纯 Node 腿机械项四件，v19 深化三 §3.3 施工图）

## 一、供应链：wasmtime 15 条 RUSTSEC 公告清偿（src-tauri/Cargo.lock）

- **归因**：testgate 首腿 audit:rust 红——src-tauri 15 个漏洞，全部 wasmtime（RUSTSEC-2026-0633…0648，含 9.8 critical 0637 Cranelift 跳转偏移溢出、7.5 high 0638 fuel 放大 / 0639 bulk memory 无 Spectre 守卫）。advisory-db「最新提交 1 天前」+ 十四项必红自检活 → 外部事件（新披露公告）非回归（1718 号惯用形）。
- **修复区间**：15 条 Solution 全部含 `>=50.0.4`——锁文件 50.0.3 恰差一个 patch；Cargo.toml 钉定是 caret `50.0.2`（88/90 行），50.0.4 在兼容区间，**无需动清单**。
- **动作**：`cargo update -p wasmtime@50.0.3 -p wasmtime-wasi@50.0.3` → 家族四件（wasmtime/wasmtime-wasi/wasmtime-wasi-io/wiggle 及 internal-*）升 50.0.4；diff 里另有 cranelift-* 13 件 0.137.3→0.137.4——`grep -B3 '+version'` 逐个核对确认系 wasmtime 50.0.4 同发布列车 lockstep 拖带，非无关更新。
- **验证**：cargo:testgate audit 腿复跑 src-tauri **0 漏洞**（engine-rs 0 漏洞不变；yanked 联网核验 312 次超时=网络抖动备案非漏洞）；两枚必红锁自检 9/1 条全活。
- **流程备案**：后台跑 testgate 首次接了 `| tail -40`，完成通知报 exit 0 而**门禁实际 exit 1 在 audit 腿早退**——1719 号「管道退出码取末命令」同形再犯（1741 号勘误后第三例）；此后本轮所有门禁一律裸跑，退出码保真。

## 二、R120 批一：pi 运行时防回退守卫 + 三件机械项

背景（v19 专题 §3，A 级）：548 号（R30）的 pi 双包作用域迁移被 688 号上游 2.0 合并整体铺回——合并前旧作用域引用 0、现在 41 个文件，弃用终版 0.73.1 与新作用域 1.6.0 双链并存七周无守卫。批一只做与作用域无关的机械项（守卫先于批二迁移落地）。

1. **防回退守卫入 gate:ts 常驻腿**（新 `scripts/audit-deprecated-deps.mjs`，静态 ~0s 零依赖零联网，`--fast` 亦跑）：
   - **四检测面**：各 package.json 六段（dependencies/devDependencies/optionalDependencies/peerDependencies/overrides/pnpm.overrides）键名；锁文件 importers 段依赖键（抓「改清单忘 install」漂移）；锁文件 packages/snapshots 段弃用条目；pi 三族（agent-core/ai/telemetry）锁文件 scope@version 去重链集合（「同一家族不得装两份」）。弃用名单=registry 事实真源（`@mariozechner/pi-agent-core`、`@mariozechner/pi-ai`，弃用终版 0.73.1）；锁文件自带 `deprecated:` 标记是派生面，不重复解析（冗余即负债，1671 号教训）。
   - **基线值级锚定双向红**（model-catalog-baseline 同型）：`scripts/deprecated-deps-baseline.json` 与实际严格相等——实际 ⊄ 基线（新出现点/新版本/链数升）红；基线 ⊄ 实际（批二收缩后忘刷新）红；唯一收缩通道=`--update` 从实际扫描面刷新。当前基线钉住批一后过渡态：core 清单+core importer 各 2 名、锁文件 2 条 0.73.1、家族链 2/2/1——批二作用域切换后须收缩到全空。
   - **必红夹具自检走同一解析路径**（847 号惯例）：`scripts/fixtures/audit-deprecated-deps/` 两枚——fixture-package.json（dependencies+overrides 两种声明形态）与 fixture-lock.yaml（importer 键/packages 条目+deprecated 标记/snapshots 峰后缀键三段 + pi-ai 两链「装两份」+ pi-agent-core 两段同版本去重钉）。每次运行先自检 3/3，自检不过=检测器退化 exit 2 作废本轮。
   - 门禁腿插在 `audit:semantic-patterns` 之后（gate:ts 二十一腿→**二十二腿**），根 package.json 加 `audit:deprecated-deps` 脚本入口。
2. **cli 残留声明清偿**：`packages/cli/package.json` 顶层 `overrides`（`@mariozechner/pi-ai`/`pi-agent-core` 0.67.1 两行）删除——pnpm 9 不读 workspace 子包的 overrides（死声明，v19 专题 §3.1 实证零引用零安装）；**pnpm-lock.yaml 零变动**（git diff 空）实证无解析面影响。
3. **workspace.yaml 覆写与豁免同步**：`pnpm-workspace.yaml` 的 overrides 两条与 minimumReleaseAgeExclude 三条 0.87.1→**1.6.0** 对齐清单实值（1637 号升 1.6.0 时此文件漏同步——合并漏保真族的配置形态）；注释补 1791 号备案：本机 pnpm 9.15.9 不读该文件（`pnpm why` 证装 1.6.0 而非 0.87.1=惰性休眠直接证据），同步是给未来 pnpm 11 迁移留一致状态，批二升 1.8.0 时随批再动。
4. **Node 下限上调**：根/cli/core/studio 四清单 `engines.node` `>=22.16.0`→`>=22.19.0`——锁文件 pi 1.6.0 四包 engines `>=22.19.0` 直接佐证（上游 0.75.0 起要求）；本机 node v26.14.0、壳内打包 Node 22.19.0（engine 组装输出）均在门内。

## 三、守卫变异验证（验收 §3.5 硬要求）

- **变异 A（新出现点）**：cli 重加 `@mariozechner/pi-ai: 0.67.1` overrides（模拟 688 号式回退）→ 守卫 exit 1，finding 精确到文件与包名：`新出现弃用包声明 @mariozechner/pi-ai @ packages/cli/package.json`。
- **变异 B（真实树另一维度）**：基线删 manifests 条目（实际出现仍在）→ exit 1 `新出现弃用包声明 … @ packages/core/package.json`——真实树 manifest 维度双向红实证。
- **基线过期方向**：自检③单元级咬死（空实际 vs 非空基线 → `基线过期：锁文件条目 …`，与真实扫描同走 `compareWithBaseline` 单函数）。
- 恢复后全绿；U+FFFD 十个触碰文件全零。

## 四、门禁终链实证（全部跑在终树上）

- `cargo:ignored-sweep` rc=0（终树复跑；首次 sweep 跑在 wasmtime 升级前，补课重跑——清单精确匹配五组全绿）。
- `cargo:testgate` rc=0（wasmtime 升级后）：必红自检十四项全活；audit 双锁 0 漏洞；duel 真跑 **31/豁免 2（恰地板 31/上限 2）**；schema-export 新鲜度 2 passed；engine-rs 96 目标 2567 passed；src-tauri 26 目标 618 passed。
- `gate:ts` rc=0 **二十二腿全绿**（新增 `audit:deprecated-deps 0.0s` 在链；build/typecheck/test/audit:npm/语义审计/模型卡/版本三处/五脚本自检/许可证指纹/rust-bin 新鲜度/三活体冒烟/work-alternation/check-routes/route-parity/schema-parity）。
- `clippy:gate` rc=0（双 crate 0 告警）；`fmt:gate` rc=0（双 crate 0 漂移）。
- bench:gate 未跑（/goal 默认链不含；满载误报备案见 bench-gate-load-noise 惯例）。

## 五、出口与下一号

- **R120 批二（作用域切换）**：41 文件 `@mariozechner/pi-*`→`@earendil-works/pi-*` 1.8.0、`getModel` 过渡走 `/compat` 入口、TypeBox `Type`/`Static` 改道 `@sinclair/typebox`（先核版本一致）、`streamFn`→`streamFunction` 改键、`shouldStopAfterTurn` 注释更正、回环探针请求体前后对拍；完成后基线 `--update` 收缩到全空。
- **批三（行为校准）**：与 `withTransientLLMRetry` 的重试分层定线、R109 可见事件判据、R110 错误面对照、R81 模型目录守卫先跑；对跑地板沿 v19 排到 39（以台账实数为准）。
- 本轮未推送提交累计二十五（1767–1791），推送请在 Fork 里操作。
- 下号自 **1792** 起（以收口实查为准）。
