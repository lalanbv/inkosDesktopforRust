# 1746 号——常驻网页版 LaunchAgent 轮（4567 再打不开的治本修复）

日期：2026-12-01。用户报障（第二次）：`localhost:4567` 又打不开。取证→
治本（常驻服务）→验证。

## ① 取证（本轮诊断）

- 直接原因：4567 无人监听、引擎/启动器进程全无——**网页面不是常驻面**，
  任何一方退出（桌面 App 关闭/终端关闭/测试互杀）后端口即死，而用户预期
  「随时可开」。1719 号修的是「入口缺失」，本轮修的是「存在性脆弱」。
- 非代码回归实证：引擎 bin 自 1719 后的变更（1737 号层序收进库函数+
  1731 号崩溃钩子）为良性重构，我方默认端口/exe 相邻兜底原样在位；烤入
  副本（11-26 旧版）手动拉起正常监听。
- 壳日志观察项（**未完全定性，备案**）：11-30 当天 24 次 sidecar spawn
  中 2 次选择了 `"program":"node"`（回退腿），且该两次启动均无
  health_probe 成功行、node sidecar 快速死亡。回退条件=engine.backend
  配置翻转或 rust 二进制三候选同时 miss（cargo 重建窗口竞态是候选解释
  之一），两者均无直接实跑证据——后续轮若复现，先抓 `resolve_server_bin`
  返回 None 时刻的现场（三候选存在性+config merged().engine.backend）
  再定性。另：00:42 启动的 `single_instance File exists` 证明彼时另有
  app 实例存活（测试装置第二实例形态，1719 号已知模式）。

## ② 治本：LaunchAgent 常驻网页面（com.inkos.webface）

- `~/Library/LaunchAgents/com.inkos.webface.plist`：launchd KeepAlive
  守护 `scripts/web-server.mjs`（默认仓库根项目+4567 起自动探测端口）；
  RunAtLoad+KeepAlive+ThrottleInterval 10s；日志 `~/Library/Logs/
  inkos-webface.log`。
- **自愈实证**：SIGKILL 引擎子进程 → launchd 自动重拉（新 pid）→ 4567
  全程 200。
- **兼容性核查三件**：①门禁清场特征（SMOKE_ORPHAN_PATTERNS）只匹配
  smoke 夹具 tmp 根名 ∧ PPID=1 孤儿判据——常驻面 argv 不命中=门禁免疫；
  ②门禁腿零 4567 硬编码（1741 号自动端口惯例）——常驻占 4567 不破坏
  门禁；③桌面 App 并存：壳层 `pick_free_port` 自动跳 4568+，App 窗口
  跟随实际端口，浏览器 4567 恒为常驻面。
- **引擎新鲜度**：release 引擎重编（含 1744 全部变更）+两处烤入面同步
  （`src-tauri/engine-rust/` 与 `src-tauri/target/release/engine-rust/`
  二进制，11-26→12-01）——常驻面与桌面壳同源同新。

## ③ 回归面适配

- `web_face_direct_run.rs` T2 占口判据适配常驻态：自持 / 稳定持有者
  （TCP 探活 500ms 可连=常驻面在位）直接裸跑 / 不可连（并行兄弟竞态窗）
  短重试自持——常驻面在位时测试不再永久软跳（1741 号软跳=零测试路径
  族教训），且断言语义不变（引擎对 4567 恒 AddrInUse）。常驻存活态
  实测 2/2 绿（TCP 探活分支真实走到）。
- `pnpm web:test` 9/9 绿（启动器面零变化）。

## ④ 文档与运维面

- docs/TROUBLESHOOTING.md「网页版」节增「常驻网页版（LaunchAgent）」：
  状态/日志/重启/停止/卸载五命令+并存语义+引擎重编后的刷新提醒。

## ⑤ 出口

- 用户侧：`localhost:4567` 从此开机常在、崩溃自愈；卸载=`launchctl
  bootout`+删 plist（文档已记）。
- 未推送 1719–1724+1746 等提交等用户 Fork 推送；沿前序出口不变
  （R59a/R64 批三/v13 批一余件/R91 批三评估/R92-R95）。
