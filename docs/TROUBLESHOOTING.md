# InkOS Desktop 故障排查

> 常见问题诊断与解决方案。
>
> **本文已按当前形态全面复审（179 号 2026-09-07 首轮，776 号 2026-10-30 复核）**：默认 **Rust 引擎直启**（164 号，包内资源零下载）；Node sidecar 仅作回退。涉及 174–178 号新能力（任务检查点恢复、停止写作、bench 门禁）与 768–775 号能力（技能外部来源信任门、一键确认）的条目见「任务与写作问题」。叙事以根 README 与最新变更记录为准。

## 目录

- [启动问题](#启动问题)
- [Linux 依赖缺失](#linux-依赖缺失)
- [引擎问题](#引擎问题)
- [任务与写作问题](#任务与写作问题)
- [权限问题](#权限问题)
- [更新问题](#更新问题)
- [性能问题](#性能问题)
- [数据问题](#数据问题)
- [日志收集](#日志收集)

---

## 启动问题

### 应用无法启动（无响应）

**症状**： 双击图标后无反应，Dock/任务栏闪烁后消失

**诊断步骤**：

1. **检查应用日志**（tracing 输出，目录为 `应用数据目录/inkosDesktop/logs`）

   ```bash
   # macOS
   tail -50 ~/Library/Application\ Support/inkosDesktop/logs/*.log

   # Windows（PowerShell）
   Get-Content "$env:APPDATA\inkosDesktop\logs\*.log" -Tail 50

   # Linux
   tail -50 ~/.local/share/inkosDesktop/logs/*.log
   ```

2. **查找 panic 信息**（panic hook 会把崩溃快照写入 `crashes/` 子目录）

   ```bash
   grep -i "panic" ~/Library/Application\ Support/inkosDesktop/logs/*.log
   ls -lt ~/Library/Application\ Support/inkosDesktop/crashes/
   ```

**常见原因与解决**：

| 错误信息 | 原因 | 解决方案 |
|---------|------|---------|
| `init_logging 失败` | 应用数据目录无写权限 | 检查 `~/Library/Application Support/inkosDesktop/`（Win: `%APPDATA%\inkosDesktop`，Linux: `~/.local/share/inkosDesktop`）权限 |
| `WebView2 not found` (Windows) | 缺少 WebView2 运行时 | 下载安装 [WebView2 Runtime](https://developer.microsoft.com/microsoft-edge/webview2/) |
| `libwebkit2gtk not found` (Linux) | 缺少 GTK 依赖 | `sudo apt install libwebkit2gtk-4.1-0` |
| `Address already in use` | 默认端口 4567 被占用 | 壳层会自动探测下一个空闲端口；若手工固定端口被占，请释放该端口（见「引擎问题 → 端口」） |

### 启动时闪退（崩溃转储）

**症状**： 应用启动几秒后崩溃

**诊断**：

```bash
# macOS: 系统崩溃报告
open ~/Library/Logs/DiagnosticReports/
ls -lt ~/Library/Logs/DiagnosticReports/ | grep -i inkos

# 应用内 panic 快照（panic hook 产物）
ls -lt ~/Library/Application\ Support/inkosDesktop/crashes/
```

**解决**：

1. **重置应用数据**（先备份）

   ```bash
   mv ~/Library/Application\ Support/inkosDesktop \
      ~/Desktop/inkosDesktop-backup-$(date +%Y%m%d)
   # 重新启动应用（会创建默认配置）
   ```

2. **检查磁盘空间**

   ```bash
   df -h ~   # 确保至少有 500MB 可用空间
   ```

3. **更新到最新版本**：从 [GitHub Releases](https://github.com/lalanbv/inkosDesktopforRust/releases) 下载覆盖安装。

---

## 引擎问题

> 后台知识：壳层默认直接拉起 **Rust 引擎**（`inkos-engine-server`，包内 `engine-rust/` 资源，零 Node）；仅当 Rust 二进制缺失或显式配置 `node` 时走 Node sidecar 回退。选择序：环境变量 `INKOS_ENGINE_BACKEND`（rust\|node）> 设置面板「引擎后端」> 默认 `rust`。**侧栏「环境诊断」页可随时查看当前生效后端**（`engine_backend: rust / node / unknown`）。

### 端口

- 引擎默认端口 **4567**（`DEFAULT_STUDIO_PORT`）。壳层启动引擎前用 `pick_free_port` 从默认端口起探测空闲端口，被占时自动后移——**一般无需手工处理**。
- 手动排查端口占用：

  ```bash
  lsof -i :4567   # macOS/Linux
  netstat -ano | findstr 4567   # Windows
  ```

### 网页版（浏览器直连）

**关键语义**：4567 上的服务**只在启动方运行期间存在**——桌面壳活着时是壳拉起的引擎，`pnpm web` 活着时是网页版进程；两者都退出后端口无人监听，浏览器开 `localhost:4567` 必然 `ERR_CONNECTION_REFUSED`（这不是故障，是「没有服务在跑」）。先启动，再开浏览器。

**一键网页版（推荐）**：

```bash
pnpm web        # 仓库根执行；端口从 4567 起自动探测，实际地址启动后打印
pnpm web -- --port 4570 --root /path/to/project   # 显式指定端口与项目根
```

**直接跑引擎二进制**（同效；打包布局 `engine-rust/` 内 `static/` 与二进制同目录，引擎会自动挂网页面）：

```bash
./src-tauri/target/release/engine-rust/inkos-engine-server
# INKOS_PORT（默认 4567）/ INKOS_PROJECT_ROOT（默认 CWD）/ INKOS_STATIC_DIR（未设时探测二进制同目录 static/）
```

**仍拒绝连接时**：先确认启动方进程在跑（`lsof -i :4567` 有 LISTEN 行）；壳的窗口关掉是**隐藏保活**（托盘图标仍在，引擎不下线），彻底退出（托盘 → 退出）引擎才随壳停止。

### 一键网页版（推荐日常使用）

**桌面双击 `InkOS网页版.command`**（`~/Desktop/` 快捷方式，指向 `scripts/inkos-web.command`）：已运行 → 直接弹浏览器；未运行 → 启动+等就绪+弹浏览器。**关闭弹出的终端窗口即停止服务**（按需形态，不常驻）。也可把 `scripts/inkos-web.command` 拖到程序坞（Dock）点按一键开。

终端形态等价命令：

```bash
pnpm web        # 仓库根执行；端口从 4567 起自动探测，实际地址启动后打印
pnpm web -- --port 4570 --root /path/to/project   # 显式指定端口与项目根
```

**仍拒绝连接时**：先确认启动方进程在跑（`lsof -i :4567` 有 LISTEN 行）；壳的窗口关掉是**隐藏保活**（托盘图标仍在，引擎不下线），彻底退出（托盘 → 退出）引擎才随壳停止。开机常驻形态（launchd LaunchAgent）曾于 1746 号实现后按用户偏好撤出，如需恢复见 1746 号档案的 plist 形态。

### Rust 引擎启动失败（默认链路）

**症状**： 窗口打开但停在 picker/加载页，诊断页 `engine_backend` 显示 `unknown` 或告警提示已回退 Node

**诊断**：

```bash
# 1. 看壳层日志中的引擎段（supervisor / rustbin 关键字）
grep -iE "rustbin|engine|supervisor" ~/Library/Application\ Support/inkosDesktop/logs/*.log | tail -30

# 2. 确认 Rust 引擎资源目录存在
ls ~/Library/Application\ Support/inkosDesktop/engine-rust/   # updater 替换后的运行态副本（若更新过）
# 打包形态在应用资源内：InkOS Desktop.app/Contents/Resources/engine-rust/
```

**常见错误**：

| 现象 | 原因 | 解决 |
|------|------|------|
| `engine_backend: node`（非主动配置） | Rust 二进制缺失/损坏，自动回退 | 重装最新版（覆盖安装即恢复包内 `engine-rust/`）；或检查 `engine-rust/inkos-engine-server` 是否有执行权限 |
| 健康探测超时（30s） | 引擎起但 `/api/v1/health` 不通 | 查引擎日志段有无 panic；确认杀毒软件未拦截 `inkos-engine-server` |
| updater 更新引擎后启动失败 | 替换后的 `app_data/engine-rust` 损坏 | 删除 `app_data/engine-rust/`（壳层会回退到包内资源；`.bak` 备份可手工还原） |

### Node 回退链路问题

> 仅适用于回退链路。Node 引擎代码（`packages/cli/dist`）随应用打包在本地，**不需要下载**；bootstrap 需要下载的只是 **Node 运行时**（nodejs.org 官方 LTS 22.x，SHASUMS256 校验）。

**症状**： 回退链路上状态提示引擎未就绪

**诊断**：

```bash
# 1. Node 引擎目录（项目内）
ls -la /path/to/project/.inkos/engine/
# 应包含 manifest.json 与引擎产物；cat manifest.json 可看版本

# 2. Node 运行时缓存（bootstrap 产物；应用缓存目录）
ls ~/Library/Caches/com.inkos.desktop/node/   # macOS
ls "$env:LOCALAPPDATA\com.inkos.desktop\node" # Windows

# 3. 手动验证（有系统 node 时）
cd /path/to/project/.inkos/engine/ && node dist/cli/index.js studio --port 4567
```

**常见错误**：

| 错误 | 原因 | 解决 |
|------|------|------|
| bootstrap 下载失败 | 无网 / nodejs.org 不可达 | bootstrap 失败会自动回退系统 `node`（PATH 中装好 Node 22+ 即可）；或恢复网络后重启 |
| `ENOENT: no such file` | `.inkos/engine/` 不完整 | 重装应用（引擎代码随包分发，不单独下载） |
| `MODULE_NOT_FOUND` | 引擎产物损坏 | 同上 |

### CORS / 远程访问

- 引擎带**回环守卫 + CORS 回环反射**（170/173 号）：仅回环 Origin（localhost / 127.0.0.1 / [::1]）或 `INKOS_ENGINE_ALLOWED_ORIGINS` 白名单可访问；远端 Origin 直接 403。从局域网其他设备访问被拒属**预期安全行为**；确需放行时设置白名单环境变量（值为允许的完整 Origin，逗号分隔）。

---

## Linux 依赖缺失

### 应用装完启动即退或白屏（缺 webkit2gtk-4.1）

**背景**：Linux 桌面壳依赖 `webkit2gtk-4.1`，该包 **Ubuntu 自 22.04、Debian 自 12 起**才提供（README 系统要求据此声明）；更老的发行版装不上依赖，属系统不支持而非应用缺陷。Fedora 的逐版本可用性未核证（Tauri 官方依赖清单为准）。

**症状识别**：

- 命令行启动（`.deb` 安装后 `inkos-desktop` / `.AppImage` 直接运行）立刻退出，stderr 提示 `error while loading shared libraries: libwebkit2gtk-4.1.so.0: cannot open shared object file`——典型的缺 `webkit2gtk-4.1`。
- 图标点击无反应/闪退且无窗口：先在终端启动看 stderr（桌面启动器会吞输出）。
- 应用能启动但网页内容空白、右键「检查」打不开：WebView 运行时缺位（同因），而非引擎问题（引擎问题见上节）。

**依赖检查与安装**：

```bash
# 1. 确认缺哪个库（找 not found 行）
ldd /usr/bin/inkos-desktop 2>&1 | grep "not found"
# （AppImage 解包后对 AppRun 同理）

# 2. Debian / Ubuntu（22.04+/12+）安装 Tauri 运行时依赖
sudo apt update
sudo apt install -y libwebkit2gtk-4.1-dev libgtk-3-dev libayatana-appindicator3-dev librsvg2-dev

# 3. 验证
ldd /usr/bin/inkos-desktop 2>&1 | grep -c "not found"   # 应为 0
```

**仍无法启动**：确认发行版版本（`lsb_release -a`）——Ubuntu 20.04 / Debian 11 及更早版本不提供 webkit2gtk-4.1，请升级发行版或改用其他平台。

---

## 任务与写作问题

> 174–178 号引入的任务检查点与停止能力。write-next 的检查点/停止随 `sessionId` 激活：书籍详情页/首页发起的写作使用稳定伪会话 `book:{书id}:write`；聊天工作台内 agent 发起的生产任务有独立（且更早就有）的检查点机制。

### 写作任务在应用重启后显示「已中断」

**现象**： 任务运行期间应用/引擎重启，任务卡显示 error 终态「任务已中断：Studio 服务在任务运行期间重启，任务未能继续。请重新发起。」

**说明**： 这是**预期行为**（174 号重启对账）——旧进程随任务一起消失，快照被改写为中断终态而不是永远转圈。章节内容不会被破坏（管线在安全点落盘，未完成的章不写入章节索引）。直接重新发起即可。

**手动清理残留快照**（如需）：

```bash
# 任务快照按会话存放（.inkos/tasks/，文件名为 URL 编码的 sessionId）
ls /path/to/project/.inkos/tasks/
rm "/path/to/project/.inkos/tasks/book%3Amy-book%3Awrite.json"
```

### 「停止写作」点了之后任务还在跑

**现象**： 书籍详情页点「停止写作」后，任务过一会儿才停（Rust 引擎），或提示未停止（Node 回退端）

**说明**：

- **Rust 引擎（默认）**：停止是**阶段边界语义**——在途的 LLM 调用完成后，管线在下一个安全检查点退出（不会硬杀导致章节写一半）。每路 LLM 调用可能耗时数十秒，请稍候；停止后任务卡显示 `Operation aborted` 终态，章节索引不受影响。
- **Node 回退端**：管线不支持取消，「停止」诚实返回未停止、任务会跑完（176 号语义）。需要立即停可重启应用。
- 聊天工作台内 agent 生产任务的「停止」走确认任务中止链路，与上述 REST 面相互独立。

### 技能导入后列表没有出现？

技能导入/删除会通过实时事件**自动热刷新**所有已打开的技能列表，无需手动刷新。若仍未出现：

1. 确认导入的是含 `SKILL.md` 的文件夹（AgentSkills / OpenClaw 兼容格式），导入时诊断信息会显示解析失败原因；
2. 该技能若被标记为模型专用（`user-invocable: false`），不会出现在用户列表（仅供 Agent 自主调用）；
3. 项目设置 → Agent Skills 顶部的诊断区会列出解析失败的定义文件。

### 外部目录（INKOS_SKILL_DIRS）的技能没有载入？

外部来源需**先确认信任**才会载入（项目内 `skills/` 与 `~/.agents` 等惯例目录默认信任）：

1. 项目设置 → Agent Skills 顶部诊断区出现「pending trust confirmation」条目即待确认——点条目右侧**「信任此来源」**一键确认（目录含 SKILL.md，或两层内有技能子目录的容器形态均可）；
2. 确认后列表自动热刷新；已信任清单在「外部 Skill 来源信任」区，可随时撤销（撤销后该目录技能回到待确认态）；
3. 若条目带 `min-engine-version` 提示，说明技能要求的引擎版本高于当前契约版本，待引擎升级后可用。

### 封面生成或下载报 `COVER_DOWNLOAD_ORIGIN_BLOCKED`（912 号文档对齐补条）

**现象**： 封面生成成功但下载图片阶段失败，错误信息含 `cover image download blocked by origin policy (原因)`。

**说明**： 这是**预期安全策略**（900 号）——封面图片 URL 由模型/提供方返回，属不可信数据：与作品配置的 provider 同源一律放行（本地推理网关场景不受影响）；其余地址仅当 host 为公网时放行，环回/私有/保留地址与「公网域名解析到私网」一律拒绝；部署方可用两个环境变量调整：

```bash
# 显式放行特定来源（逗号分隔 origin，如 provider 返回异源 CDN/本地辅助服务）
INKOS_COVER_DOWNLOAD_EXTRA_ORIGINS="https://cdn.example,http://127.0.0.1:8189"
# 收紧模式：跨 origin 一律拒绝（仅同源 + allowlist），适合服务端部署
INKOS_COVER_DOWNLOAD_ORIGIN_POLICY=strict
```

相关预算：封面生成总窗 600 秒（`INKOS_COVER_REQUEST_TIMEOUT_MS`）、写作完成通知 15 秒（`INKOS_NOTIFY_TIMEOUT_MS`）——超时错误各自带标签可溯源。

### LLM 请求报 `LLM_REQUEST_TIMEOUT`（约 300 秒后被终止）

**现象**： 任务失败，错误含 `LLM request did not complete within 300000ms`（毫秒数随配置）。

**说明**： 这是**预期看门狗**（898 号）——LLM 请求默认 300 秒无响应即终止并标注（非流式与流式同族有界），不再无限挂死任务。处理：

1. 多数为模型端点停摆/极慢：先确认端点可达（浏览器或 curl 直连 baseUrl）；
2. 确属长耗时请求（超大上下文慢模型）可放宽：

```bash
INKOS_LLM_REQUEST_TIMEOUT_MS=600000   # 毫秒；未设置=默认 300000
```

3. 该错误**不进入自动重试**（898 号语义）：修复端点后直接重新发起任务即可。

### 任务完成后书籍列表/详情未刷新

写作完成事件（`write:complete`）经 SSE 推送驱动刷新。若 SSE 断连（状态栏「实时」标识变灰）：

1. 检查引擎是否存活（环境诊断页 / `curl http://127.0.0.1:<port>/api/v1/health`）
2. 切换页面或刷新窗口触发重连；重连时服务端会补发对账后的任务快照（174 号），写作态会自动恢复

---

## 权限问题

### Keychain 访问被拒绝 (macOS)

**症状**： 提示无法访问 Keychain 或密码保存失败；日志出现 `keyring Entry::new(service=inkosDesktop, …) 失败`

**背景**： LLM 密钥存放在系统 Keychain，service 名为 **`inkosDesktop`**（macOS Keychain / Windows Credential Manager / Linux Secret Service），启动期与项目 `.inkos/secrets.json` 双向同步。Keychain 不可用时应用**降级为警告，不阻塞使用**（仅文件存储）。

**解决**：

```bash
# 方法 1: 首次访问弹窗时点「始终允许」

# 方法 2: 解锁登录 Keychain
security unlock-keychain ~/Library/Keychains/login.keychain-db

# 方法 3: 删除旧条目后重新授权（service 固定为 inkosDesktop）
security delete-generic-password -s "inkosDesktop" -a "<业务key>"
# 查看现存条目：
security dump-keychain | grep -A2 inkosDesktop
```

### 文件读写权限错误

**症状**： 「无法写入项目文件」或 `Permission denied`

**诊断与解决**：

```bash
ls -la /path/to/project/
touch /path/to/project/.write-test && rm /path/to/project/.write-test

# macOS/Linux: 修复所有权与写权限
sudo chown -R $USER /path/to/project/
chmod -R u+w /path/to/project/

# Windows: 右键项目目录 → 属性 → 安全 → 编辑，给当前用户「完全控制」
```

---

## 更新问题

> 应用与引擎都用 tauri-plugin-updater（Ed25519 签名）。引擎资产按生效后端分流：Rust 引擎替换 `app_data/engine-rust/`（166 号），替换前留 `.bak` 备份。

### 自动更新失败

**诊断**：

```bash
grep -i "update" ~/Library/Application\ Support/inkosDesktop/logs/*.log | tail -20
df -h /Applications   # 至少需要 200MB
```

**解决**：

1. **手动更新**：退出应用 → 从 [GitHub Releases](https://github.com/lalanbv/inkosDesktopforRust/releases) 下载最新版覆盖安装。
2. **清理更新缓存**：`~/Library/Caches/com.inkos.desktop/updates/`（Win: `%LOCALAPPDATA%\com.inkos.desktop\updates`）。

### 更新后无法启动 / 引擎更新后异常

```bash
# Rust 引擎回滚：还原 updater 备份
ls ~/Library/Application\ Support/inkosDesktop/
mv ~/Library/Application\ Support/inkosDesktop/engine-rust \
   ~/Library/Application\ Support/inkosDesktop/engine-rust.broken
mv ~/Library/Application\ Support/inkosDesktop/engine-rust.bak \
   ~/Library/Application\ Support/inkosDesktop/engine-rust

# 应用整体回滚：从 Releases 下载上一个稳定版本覆盖安装
```

---

## 性能问题

### 应用卡顿或响应慢

**诊断**：

```bash
top -pid $(pgrep -f "inkos-desktop")   # macOS（Linux 用 pidof）
tasklist /FI "IMAGENAME eq inkos-desktop.exe"   # Windows
```

**优化方案**：

1. **清理日志**（tracing 日志在应用数据目录）

   ```bash
   find ~/Library/Application\ Support/inkosDesktop/logs/ -name "*.log" -mtime +30 -delete
   ```

2. **降低日志级别**：`RUST_LOG=warn` 环境变量启动（默认 info）。
3. **使用更快的模型**：设置 → 模型配置，切换到低延迟模型；写作耗时主要在 LLM 侧，与引擎性能无关。

### 引擎基准与性能回归

引擎热路径（敏感词审计扫描、SSE 广播分发、导出/备份、渲染投影）有 criterion 基准与本地门禁（177 号，763 号扩至 21 基线入库）：`pnpm bench:gate`。怀疑引擎层性能回退时运行它，与入库基线对比；写作耗时问题优先排查 LLM 服务端。**注意**：criterion 采样对 CPU 竞争极敏感——机器满载时各基准会大幅"回退"（假回退）。1822 号起门禁自己消化这件事：负载超过阈值（默认 20%/核）时先在门禁内部**最多等 2 分钟**让负载回落，期满仍高则照跑；超阈值的基准**自动隔离复测**最多 2 轮、取各轮最优值判定，复测后仍超阈值才是真回退或持续负载——**跑一次出结论，不需要等「静默窗口」反复重跑**，更严禁据此刷新基线。确要「负载超阈即拒跑」的旧语义用 `--strict-load`。

**基线覆盖面是硬约束**（1822 号）：`bench:gate` 要求「本轮实测的基准集合 == 基线里的键集合」，双向对不上即判 **2**（退出码 2）——有基准没登记、或基线里有本轮没测到的键（已删 / 改名），这些基准就不参与回退检测而门禁照绿（1800 号手工登记的一条基准曾因此 22 轮没被对比）。新增基准的做法：先跑一次，按红报给出的**键名**与**实测纳秒值**登记进 `scripts/bench-baseline.json` 的 `benches`，再重跑确认全绿；基线文件形状（顶层只许 `collectedAt` / `host` / `benches`，值为有限正数）同样是硬校验。

### 开发门禁卡死 / 挂死拦截（1822 号）

**症状**：`pnpm gate:ts` / `pnpm cargo:testgate` / `pnpm cargo:ignored-sweep` / `pnpm bench:gate` 长时间不结束，子进程零输出。

**现状**：四条门禁的全部子进程都经有界运行器（`scripts/gate-runner.mjs`）执行，**不会无限等**：

| 防护 | 行为 |
| --- | --- |
| 墙钟预算 | 每步默认 45 分钟（testgate 的 engine-rs 90 分钟、bench 60 分钟、sweep 沿用各 scope 预算）；到点先取证后击杀 |
| 零输出看门狗 | 连续 10 分钟零输出即判挂死（cargo 编译期不计——冷编译合法静默） |
| 子进程退出即返回 | 输出落盘到日志文件而非管道；测试拉起的引擎 / sidecar 泄漏时门禁照样返回并回收泄漏 |
| 整树回收 | 挂死或 Ctrl-C 时按进程组 + 后代快照 SIGTERM→SIGKILL，不留孤儿 |
| 心跳 | 步骤超 60 秒每 60 秒打一行「已运行 / 距上次输出 / 日志路径」 |
| 下游关管道不崩溃 | `pnpm bench:gate \| head`、IDE 收走输出管道时门禁照常收尾（否则 EPIPE 会炸掉门禁、子进程树失管） |

**被拦截时**：门禁以退出码 **124** 结束，并打印红报——含击杀前进程树（哪个测试二进制 / 服务挂着）、日志尾部、挂起进程堆栈采样文件路径（macOS `sample`）。真实门禁上的样子（假 cargo 垫片演示）：

```
✗ [clippy-engine-rs] 挂死拦截——零输出静默超限（5.4s；cargo 编译期不计）
  命令：cargo clippy --all-targets -- -D warnings
  进程树（击杀前）：
  94511  node …/bin/cargo clippy --all-targets -- -D warnings
    94512  node -e setInterval(() => {}, 1000)
  挂起堆栈采样：…/inkos-gate-logs/…/clippy-engine-rs.sample-94512.txt
  已回收 2 个进程，残留 0。
```

同样的情形在旧门禁里是无限等且零输出。

**主动停止（Ctrl-C / SIGTERM）不是挂死**：门禁回收整棵进程树后同样按 124 退出，红报标注「外部信号中止——本步未完成，重跑即可（这不是挂死）」，不带挂死排查提示——直接重跑即可。

**退出码速查**：`0` 通过；`1` 真失败（测试失败 / 基准真回退）；`2` 门禁自身的数据或配置错误（如 bench 基线未登记、形状非法、复测过滤器未命中）；`3` 各门禁自己的「前置条件不满足」（`bench:gate --strict-load` 负载超阈拒跑、clippy / fmt 的工具缺失或必红自检失效）；`124` 挂死被拦截或外部信号中止。

排查顺序：

1. 看红报里的**进程树**定位挂在哪一步（如 `strangler_duel-xxxx`、`node tsx src/api/index.ts`、`rustc`）。
2. 看**日志尾部**与**堆栈采样**：前者给出最后的输出位置，后者给出挂起线程的调用栈。
3. 若是**cargo 等锁**（红报或心跳提示「cargo 已等锁」）：另一 cargo 实例占着构建目录，先处理占用者。
4. 确认是预算不足而非挂死（如首次冷编译）时，放宽后重跑：`INKOS_GATE_TIMEOUT_SCALE=3 pnpm cargo:testgate`。

**环境变量**：

```bash
INKOS_GATE_TIMEOUT_SCALE=3      # 全局预算 ×3（冷编译 / 慢机器；须 ≥ 0.1）
INKOS_GATE_STALL_MS=0           # 关闭零输出看门狗（默认 600000）
INKOS_GATE_VERBOSE=1            # gate:ts 实时转写各步骤输出
BENCH_GATE_REMEASURE_ROUNDS=0   # 关闭 bench 噪声复测（默认 2）
BENCH_GATE_LOAD_WAIT_MS=0       # bench 负载超阈时不等待、直接照跑（默认 120000）
```

**日志位置**：gate:ts 的步骤日志在系统 tmp 的 `inkos-gate-logs/<本地时间戳>-gate-ts-*/`（汇总末行也会打印该目录）；testgate / sweep 沿用各自的 `cargo-test-gate-*` / `cargo-ignored-sweep-*` 目录，其中新增 `<步骤>.out.log` / `<步骤>.err.log`。运行中可随时 `tail -f`。

**红报里的「残留 N 个后代进程，已回收」**：某步正常退出后仍有它拉起的进程活着（生命周期缺陷）。门禁已代为回收并逐个点名——应修该测试 / 套件的根因（退出前关掉自己拉起的服务），而不是依赖门禁兜底。

### 工作树里工具链起不来 / 共享依赖的检出禁 `pnpm install`（1826 号）

**症状**（三种，先分清是哪一种）：

1. 在 git worktree 里 `tsc` / `vitest` / `tsx` 报 `command not found`，或 `Cannot find module …/.pnpm/…`。
2. src-tauri crate 在 worktree 里 `cargo build` / `clippy` / `test` 于 build.rs 倒在 `resource path engine-rust doesn't exist`。
3. **主仓** `pnpm install` 提示 node_modules 将被删除并从头重装（输出里有 `Recreating <主仓>/node_modules`）。

**归因**：

| 情形 | 判别 | 处置 |
| --- | --- | --- |
| 主仓悬空 | `find -L packages/<pkg>/node_modules -maxdepth 2 -type l` 数出悬空软链——通常是刚删掉某个 worktree / 检出 | 只对悬空链重建相对链（零安装，所需包都还在主仓 `node_modules/.pnpm`） |
| 供给缺口 | `node scripts/dev-worktree.mjs <name> --plan` 的步骤里缺对应项 | 重跑 `node scripts/dev-worktree.mjs <name>`（1826 号起五处缺口已修：包级 `.bin`、非 core 的 workspace 包链、`src-tauri/engine-rust` 快照、预构建含 cli、供给台账已忽略） |
| 自己的改动 | 以上都不是 | 按常规排查 |

**为什么第 3 种最危险**：worktree 的 `node_modules` 若是软链到主仓的，worktree 里的**任何** pnpm 写操作都落在主仓上。触发的不一定是人——`pnpm cargo:ignored-sweep` 的前置组装 `scripts/desktop-package-engine.sh` 在 `packages/cli/dist/index.js` 缺失时会自己「安装依赖 + 构建」。

**现状**（1826 号）：组装脚本加了硬闸——检出的 `node_modules` 是指向仓库外的软链时直接退出、不安装，并打印修法：

```
FAIL: 本检出的 node_modules 是指向仓库外的软链（与其他检出共享）——此处禁止 pnpm install
      修复：在主树执行 pnpm build 后重试（产物齐备即走跳过分支），
            或重新执行 node scripts/dev-worktree.mjs <name>（预构建含 cli）；
            独立检出需要自己的依赖时，在检出内离线自建 node_modules，不要整目录软链
```

**跑完会调用组装脚本的门禁后顺手核一眼**：

```bash
grep -n '^virtualStoreDir:' node_modules/.modules.yaml                 # 应为 virtualStoreDir: .pnpm
pnpm install --offline --frozen-lockfile --lockfile-only </dev/null    # 应秒过，且不出现 Recreating
```

被改了就把那一行改回 `.pnpm`。独立检出（要单独取证的）需要自己的依赖时，在检出内 `pnpm install --offline` 自建，不要整目录软链主仓的 `node_modules`。

### 内存占用过高

1. **重启应用**（释放 webview 与引擎缓存）。
2. 检查是否同时开着多个大书项目（多项目 = 多引擎进程）。

---

## 数据问题

### 数据库完整性与备份（R95/1733 号）

应用的数据面有三类 SQLite 库，损坏后的处置**按性质分流**（打开即检自动执行）：

| 库 | 位置 | 性质 | 损坏后行为 |
| --- | --- | --- | --- |
| 互动叙事库 | `worlds/<w>/runs/<r>/play.db` | **用户数据**（逐轮生成累积） | 不自动修——错误文案引导从备份恢复 |
| 故事记忆 | `works/<w>/source/story/memory.db` | **用户数据**（创作上下文） | 同上 |
| 检索索引 | `.inkos/retrieval.db` | **派生可重建**（works 全文的 FTS5 投影） | 自动隔离旧库（改名 `*.corrupt-<时间戳>`，不删除）并重建索引 |

用户库的引导文案：`Data integrity check failed for this database. Your data was NOT
modified automatically. Restore from a backup to recover.`——看到此文案请从
**备份恢复**（设置 → 备份）找回最近可用版本。

**备份包里的库是快照产物**（R95 起两腿同语义）：导出备份时对包内 `.db` 走
SQLite 在线备份接口（Rust rusqlite `backup` / Node `node:sqlite` `backup()`，
Node 版本过低时回退字节拷贝），产物是自洽单文件、不再连带 `-wal`/`-shm`
预写日志；**恢复（导入）时应用会先清掉目标位置的旧日志文件**再写回——旧日志
混进新库会把陈旧事务「恢复」回来。

**滚动库快照**：每次导出备份成功后，用户数据库另留最近两份独立快照
（每日至多一次），落 `<项目根>/.inkos/backups/db-snapshots/<YYYYMMDD>/`——
包内备份是「导出时刻」单点，滚动快照给「最近两日」时间梯度（单点损坏时仍有
前一日可退）。手工恢复某一份：把对应 `.db` 文件复制回原路径（**先删原路径的
`-wal`/`-shm`**）。

**知识入库三条**（SQLite 官方文档口径）：

1. `PRAGMA synchronous = NORMAL` 只在**预写日志（WAL）模式**下安全——回滚
   日志模式下 NORMAL 意味着掉电可能损坏库；应用两侧库均运行在 WAL 模式。
2. WAL 检查点期间的写锁冲突要配**忙等待**（`busy_timeout`）——应用两腿均设
   5000ms；手写脚本操作这些库时同样建议先设。
3. **同步盘托管工程目录有风险**（OneDrive/iCloud Drive 等）：同步器对
   `-wal`/`-shm` 的半写状态会造成库损坏，且可能与应用的原子写竞争。建议把
   工程目录放在本地盘、用应用自带的备份/恢复做迁移。

### 项目损坏无法打开

**诊断与修复**：

```bash
# 验证项目配置格式
jq . /path/to/project/inkos.json

# 修复前先备份整个项目目录
cp -r /path/to/project /path/to/project.backup
# 手动修正 inkos.json 后重试
```

### 章节数据丢失

**诊断**：

```bash
# 章节正文与索引
ls -la /path/to/project/books/*/chapters/
cat /path/to/project/books/*/chapters/index.json | jq .
```

**说明**： 引擎写章采用「安全点落盘」——只有完整通过撰写/审计/落盘装配的章才进入章节索引；中断的任务不会产生半章文件。引擎对真相文件更新使用原子替换（写临时文件后 rename），进程崩溃不会留下半写状态。若索引与正文不一致，可用 git 等版本管理恢复（建议对项目目录做版本管理）。

---

## 日志收集

### 收集完整诊断信息

提交 Issue 前，请收集以下信息：

```bash
mkdir ~/inkos-diagnostics-$(date +%Y%m%d) && cd ~/inkos-diagnostics-$(date +%Y%m%d)

# 1. 系统信息
uname -a > system-info.txt && sw_vers >> system-info.txt   # macOS

# 2. 应用版本：应用内「环境诊断」页可直接查看
#    （版本/平台/路径/engine manifest/最近崩溃/生效引擎后端）

# 3. 最近日志
tail -1000 ~/Library/Application\ Support/inkosDesktop/logs/*.log > recent-logs.txt

# 4. panic 快照（如有）
cp ~/Library/Application\ Support/inkosDesktop/crashes/*.json ./

# 5. 项目配置（移除敏感信息！）
cp /path/to/project/inkos.json ./
# 手动删除 apiKey 等字段；.inkos/secrets.json 永远不要附带

# 6. 打包
cd .. && tar -czf inkos-diagnostics-$(date +%Y%m%d).tar.gz inkos-diagnostics-$(date +%Y%m%d)/
```

### 启用详细日志

```bash
# macOS
RUST_LOG=debug RUST_BACKTRACE=1 /Applications/InkOS\ Desktop.app/Contents/MacOS/inkos-desktop

# Windows (cmd)
set RUST_LOG=debug && set RUST_BACKTRACE=1 && inkos-desktop.exe

# Linux
RUST_LOG=debug RUST_BACKTRACE=1 inkos-desktop
```

### 三份日志合并成一条时间线（lnav，R94/1732 号）

排查跨进程问题时，**壳日志**、**引擎诊断日志**、**渲染进程诊断**三份文件可以
用 [lnav](https://lnav.org) 合并成一条按时间排序的统一时间线：

| 日志 | 落点 | 格式 |
| --- | --- | --- |
| 壳日志 | `app_data/logs/inkos.YYYY-MM-DD.log`（macOS：`~/Library/Application Support/inkosDesktop/logs/`；Linux：`~/.local/share/inkosDesktop/logs/`） | tracing 文本行 |
| 引擎诊断日志 | `<项目根>/.inkos/logs/engine-*.log`（`INKOS_LOG_FORMAT=json` 时为 JSON 行） | 文本 / JSON 行 |
| 渲染进程诊断 | 壳内：`app_data/diagnostics/renderer.log`；网页版：`<项目根>/.inkos/diagnostics/renderer.log` | JSON 行 |

```bash
# 三份并一条时间线（lnav 按每行的时间戳自动归并排序）
lnav ~/Library/Application\ Support/inkosDesktop/logs/inkos.*.log \
     /path/to/project/.inkos/logs/engine-*.log \
     ~/Library/Application\ Support/inkosDesktop/diagnostics/renderer.log

# 只看错误级以上
lnav -c 'filter-in level >= warning' <上述文件...>
```

**按请求关联号归并（X-Request-Id，R94 批二/1732 号）**：所有 API 响应都带
`X-Request-Id` 响应头（客户端自带头会原样透传；非法形态自动换成新 UUID）。
浏览器 DevTools「网络」面板复制某条失败请求的 `X-Request-Id`，即可在三份
日志里串起同一请求的完整轨迹（引擎腿对失败请求还会写一行含同号的 warn）：

```bash
grep -r "01890c1e-6f2e-7d40-9f31-9a4a2f4f4f10" \
     ~/Library/Application\ Support/inkosDesktop/logs/ \
     /path/to/project/.inkos/logs/ \
     ~/Library/Application\ Support/inkosDesktop/diagnostics/
```

日志行统一字段约定：**时间 / 级别 / 部件（壳=`inkos_desktop`·引擎=各模块
target·请求访问日志=`request_log`·渲染进程=`renderer_diagnostic`）/
请求关联号 / 会话号（渲染进程信封 `sessionId`）/ 事件 / 说明**。

---

## 联系支持

如果以上方案都无法解决问题，请到 **[GitHub Issues](https://github.com/lalanbv/inkosDesktopforRust/issues)** 提交：

- 附上诊断报告压缩包（**务必先移除 secrets/apiKey**）
- 描述复现步骤与预期/实际行为
- 标注操作系统、应用版本（环境诊断页可查）与生效引擎后端

---

**相关文档**：
- [用户指南](./USER_GUIDE.md)
- [快速开始](./QUICK_START.md)
