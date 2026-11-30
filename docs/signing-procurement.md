# engine bundle 签名密钥采购指引（M4c 立项；994 号对齐本地发版口径）

> 作用：给 engine 通道（自定义 updater）配置端到端 Ed25519 签名，防 MITM 替换 bundle。
> 与 shell 通道（`tauri-plugin-updater` 的 `TAURI_SIGNING_PRIVATE_KEY`）独立，可共用或分用密钥对。
>
> **994 号勘误**：本指引原为 GitHub Actions CI 自动签名而写（secret 配置 +
> `desktop-build.yml` gated 步骤）。本仓 2026-08-23 起全量移除 workflows
> （发版走本地脚本），签名相应改为**发布方本地手动签名**——工具链不变
> （gen-keypair / sign-bundle / sig::verify / secure_update_integration 端到端
> 测试全部健在），仅「谁在何时调用 sign-bundle」从 CI 变为发布者本人。

## 一、生成密钥对（发布方，一次性）

在 `src-tauri` 下运行：

```bash
cargo run --example gen-keypair
```

输出（示例）：

```
私钥（保密，切勿入仓）:
a1b2c3...（64 hex 字符）

公钥 → 编译期 INKOS_ENGINE_PUBKEY（公开，内嵌客户端验证用）:
d4e5f6...（64 hex 字符）
```

**私钥保管约束（安全红线）**：
- 私钥**绝对不入仓**、不进 shell 历史（避免明文落盘到 `~/.bash_history`）；
- 从**环境变量或本机密钥服务**读取传入 sign-bundle（一次性 `read -s` 或
  密钥管理工具注入），不要写进任何脚本/配置文件；
- 公钥可公开（内嵌客户端二进制）。

## 二、本地签名发布流程（994 号口径）

发版打包产出 `engine-*.tar.gz` 后，发布方本机手动签名：

```bash
cd src-tauri
cargo build --release --bin sign-bundle

# 私钥经 env 注入（勿写进命令行字面量——防 shell 历史泄漏）
read -rs INKOS_SIGNING_KEY && export INKOS_SIGNING_KEY
target/release/sign-bundle /path/to/engine-2.x.y.tar.gz "$INKOS_SIGNING_KEY"
unset INKOS_SIGNING_KEY
```

产出 `engine-2.x.y.tar.gz.sig`（签名 hex 文本，与 `.sha256` 资产格式一致）。
发布时 **bundle + `.sha256` + `.sig` 三件同传 release 附件**。

不带 `.sig` 发布 = 客户端降级为仅 SHA256 校验（过渡期语义，见下）——正式
release 应始终签名。

## 三、配置客户端（强制验证）

构建客户端时注入公钥：

```bash
INKOS_ENGINE_PUBKEY=d4e5f6... cargo build --release
```

`updater/engine.rs` 的 `apply_inner` 用 `option_env!("INKOS_ENGINE_PUBKEY")` 读取：
- 公钥已配置 + release 有 `.sig` → **强制验证**，签名不匹配拒绝更新
- 公钥未配置 或 release 无 `.sig` → 过渡期跳过 + `tracing::warn`（不阻断既有更新）

部署侧配置公钥后即从「过渡期」转为「强制模式」（fail-closed：配置公钥即
表达「只接受签名 bundle」）。

## 四、密钥轮换

1. `cargo run --example gen-keypair` 生成新密钥对
2. 发布方本机保管新私钥（替换旧私钥保管位；旧私钥销毁）
3. 更新客户端构建的 `INKOS_ENGINE_PUBKEY`（新公钥）→ 发新版客户端
4. 新版客户端发布后，旧 release 的 `.sig`（旧私钥签）对新客户端（新公钥）失效——
   故轮换需**先发新版客户端**，再切换签名私钥。过渡期可让新客户端同时接受新旧公钥
   （未来增强：`INKOS_ENGINE_PUBKEY` 支持逗号分隔多公钥）。

## 五、验证链路

```
发布方：gen-keypair → 私钥(本地保管) + 公钥(pubkey)
发版：  sign-bundle(engine.tar.gz, 私钥) → engine.tar.gz.sig → release 附件
客户端：下载 bundle + .sha256 + .sig
        SHA256 校验 → 完整性（防损坏）
        Ed25519 verify(bundle, .sig, 公钥) → 来源认证（防篡改）
        通过 → 原子替换；失败 → 拒绝该 bundle
```

`tests/secure_update_integration.rs` 已端到端验证此链路（delta + 签名组合）。

## 六、工具清单

| 工具 | 位置 | 用途 |
|---|---|---|
| `gen-keypair` | `src-tauri/examples/gen-keypair.rs` | 生成密钥对（发布方本地） |
| `sign-bundle` | `src-tauri/src/bin/sign-bundle.rs` | 签 bundle（发布方本地发版时手动调用） |
| `sig::verify` | `src-tauri/src/updater/sig.rs` | 客户端验证（运行时） |


## 七、壳更新件产出三步（R97/1739 号；tauri-plugin-updater 通道）

> 壳通道（`tauri.conf.json` `plugins.updater`）与上文的 engine 通道独立。
> R97 起配置已开 `bundle.createUpdaterArtifacts: true`——`tauri build` 的
> bundle 步骤会产出壳更新件与对应 `.sig`。
>
> **1742 号勘误**（逐条按源码核实：锁定版 tauri-plugin-updater 2.14.1
> `src/updater.rs`、minisign-verify 0.3.0 `src/lib.rs`；tauri-cli v2.8.4
> `crates/tauri-bundler/src/bundle/updater_bundle.rs`——仓内未钉 CLI 版本，
> 产物命名按该版）：
>
> | 平台 | 更新件文件名（构建产物 `bundle/` 下） |
> |---|---|
> | macOS | `<产品名>.app.tar.gz`（名不含版本） |
> | Linux | `<产品名>_<版本>_<arch>.AppImage.tar.gz` |
> | Windows NSIS | `<产品名>_<版本>_<arch>-setup.exe.nsis.zip` |
> | Windows MSI | `<产品名>_<版本>_<arch>_<语言>.msi.wix.zip` |
>
> - `.msu` 不是 Tauri 产物形态。
> - **`latest.json` 不是 `tauri build` 生成的**——v2.8.4 CLI 的 `build.rs`/
>   `bundle.rs` 没有清单写出点，只产出更新件与 `.sig`；清单要自己写或由
>   CI 侧工具生成。
> - 清单平台条目的键是 `url` 与 `signature`（**不是 `update_url`**——插件
>   `ReleaseManifestPlatform` 只认 `url`，键名写错=整份清单反序列化失败、
>   客户端检查更新报错）；`notes`、`pub_date` 可选（`pub_date` 若给须
>   RFC 3339）。
> - `.sig` 文件内容=签名的 base64 文本，原样填进清单的 `signature`（不要
>   带换行/空格：插件用严格 base64 解码）。

1. **构建（需签名私钥）**：`TAURI_SIGNING_PRIVATE_KEY` 环境变量注入私钥
   （勿写命令行字面量；`tauri dev` 不走 bundle，开发期无需私钥）。签名私钥
   必须与 `tauri.conf.json` `plugins.updater.pubkey` 成对——minisign 校验先比
   密钥 ID，拿错私钥签的更新件**全体客户端拒装**（第 3 步的核验会拦）。
2. **上传**：更新件 + `.sig` 上传 release 附件；手写 `latest.json`（每个
   平台条目的 `url` 指向该平台更新件、`signature` 填对应 `.sig` 内容）一并
   上传（`endpoints` 指向 `releases/latest/download/latest.json`——路径固定，
   latest release 替换即生效）。清单骨架：

   ```json
   {
     "version": "2.0.0",
     "notes": "本次发布说明",
     "pub_date": "2026-11-30T00:00:00Z",
     "platforms": {
       "darwin-aarch64": {
         "url": "https://github.com/<owner>/<repo>/releases/download/vX.Y.Z/<产品名>.app.tar.gz",
         "signature": "<对应 .sig 文件内容>"
       },
       "windows-x86_64": {
         "url": "https://github.com/<owner>/<repo>/releases/download/vX.Y.Z/<产品名>_<版本>_<arch>-setup.exe.nsis.zip",
         "signature": "<对应 .sig 文件内容>"
       }
     }
   }
   ```

   `version` 须等于根 `package.json` 版本（真源），平台键=更新器目标串
   （`darwin-aarch64`/`darwin-x86_64`/`linux-x86_64`/`windows-x86_64` 等），
   只列实际产出更新件的平台。
3. **核验**：`node scripts/release-check.mjs --tag vX.Y.Z --artifacts-dir
   <产物目录> --manifest <latest.json>`——版本三处一致且等于标签 / 端点
   HTTPS / 内置公钥可解析 / 更新件与 `.sig` 存在且签名四行结构完整 /
   签名密钥 ID 与内置公钥一致 / 清单键名与版本=真源。只给 `--tag` 不给产物
   与清单=判红（零产物证据不放行）；参数错误退出 2。版本真源=根
   `package.json`，壳两处经 `node scripts/sync-versions.mjs` 同步（门禁
   check-versions 腿常驻；两个脚本自身的必红夹具自检亦在 `gate:ts` 常驻）。
   本脚本只做结构核验，不替代真机更新一轮（随 R59a 真壳冒烟窗口顺带核）。

**WebView2 安装模式（1742 号勘误）**：已设 `embedBootstrapper`——内嵌的是
WebView2 **引导程序**（安装包 +约 1.8MB），运行时本体仍需联网下载
（tauri-utils 2.10.4 `config.rs` 对该模式的注释原文是 “Requires an internet
connection”）；它的实际收益是 Windows 7 支持更好、少一次引导程序下载。真正
离线只有 `offlineInstaller`（+约 127MB）。另：更新通道用的安装器固定以
`downloadBootstrapper` 重新打包（同一注释：“for the updater bundle
DownloadBootstrapper is used”），本配置只影响独立安装器。已装 WebView2
运行时的机器不会触发下载。离线安装包是否作为默认=R99 平台策略待定。

**密钥位置口径**：私钥只走环境变量或系统钥匙串；源码、文档、测试零凭据
字面量（本文件只描述流程不含密钥）。内置公钥在 `tauri.conf.json`
`plugins.updater.pubkey`（公钥可公开），与签名私钥成对。

### Windows 直接出 PDF 评估（R96 批三/1743 号，决策单）

**平台事实（wry 0.57 锁定版源码核对）**：

1. wry 提供的是**打印对话框**能力（`WebView::print()` / `print_with_options`），
   **没有**程序化 `print_to_pdf` API——WebView2 的 `PrintToPdf`（ICoreWebView2_16
   COM 接口）未被 wry 封装；macOS WKWebView 的 `createPDF` 同样未暴露。
2. Tauri 2.12（锁定版）webview 层同样无 `print_to_pdf`。
3. 默认 WebView2 启动参数已禁用 `msPdfOOUI`（PDF 工具条 UI）。

**决策**：出 PDF 主路径维持「Paged.js 分页 → 系统 `window.print()` / 壳
`print()` 对话框 → 用户选『另存为 PDF』」——跨平台一致且零新依赖。程序化
出 PDF 三候选均不立项：a) 等 wry 上游暴露 `print_to_pdf`（观察清单）；
b) 自写 WebView2 COM 封装（维护成本高）；c) Rust 侧 HTML→PDF 库（headless
浏览器依赖过重）。产物结构校验（qpdf 本机路径
`~/.zcode/preinstalled-tools/production/bin/qpdf`；lopdf 暂不进依赖）在
真实 PDF 产物接线后启用——当前出稿产物为 HTML 分页预览，结构完整性由
双端 `validate_outdraft_html` 纯函数护栏承接（1743 号）。
