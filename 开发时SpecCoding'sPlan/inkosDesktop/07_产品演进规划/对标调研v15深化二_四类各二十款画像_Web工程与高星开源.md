# 对标调研 v15 深化二：四类各二十款画像（AE Web 相关工程 / AF 高星开源项目）

> 日期：2026-11-30 ｜ 主文档：[对标调研分析与改进规划_v15](对标调研分析与改进规划_v15.md) ｜ 姊妹篇：[深化一（AC 相关开源 / AD 商业案例）](对标调研v15深化一_四类各二十款画像_相关开源与商业案例.md)。
> 字段与证据分级沿 [v14 深化二](对标调研v14深化二_四类各二十款画像_Web工程与高星开源.md)。星数、许可证、最近推送、归档状态均为 2026-11-30 匿名 GitHub API 实查；「许可证接口未判定」表示接口没有返回标准标识。
> 本类取证手法：规范抓 W3C 发布页原文；浏览器支持面取 `@mdn/browser-compat-data` 的 npm 发布包（8.1.11）本地查询；Tauri 的事实按**本机锁定版**的源码（tauri-utils 2.10.4）与官方文档页两路核对。兼容数据里的「Safari」一列即 macOS 壳的 WKWebView 内核，「Chrome」一列对应 Windows 壳的 WebView2。
> AE13–AE16 是对 Tauri 家族里四个此前没有讲过的切面的单拎（v8 G 画像讲的是框架本身，v12 W19 讲的是插件面）：macOS 签名与公证、Windows 签名、更新器插件的更新件、打包配置的默认值。

## AE. Web 相关工程（20 款）

### AE1 CSS 分页媒体模块第 3 级（W3C）——证据 A（规范原文）

- 结构：第 5 章「Page-Margin Boxes」与 5.1「At-rules for page-margin boxes」是页码、页眉、页脚的规范载体；另有跨页伪类「Spread pseudo-classes: `:left`, `:right`」、首页伪类 `:first`、8.1 节「Using named pages: the `page` property」。
- 本仓在位情况：`packages/studio/src/print.css` 只用了分页前的 `break-before`，没有页边距盒，也没有命名页。
- 判定：**采（规范依据）→ R96**。出稿样式的目标就是这份规范的一个子集：边距盒、左右页、命名页。

### AE2 CSS 分页媒体生成内容（W3C 工作草案，2024-01-25 更新）——证据 A（规范原文）

- 结构与定位：草案说明内容可「be moved to or generated for special areas of the page, such as running heads or footnotes」，并提到页内生成内容如引导点与交叉引用；章节有「Footnotes」与「The `string-set` property」。
- 判定：**改造采 → R96**。目录页码（交叉引用到页码）、页眉里的当前章名、脚注，三样都出自这份草案。它仍是工作草案，所以落地只能靠分页引擎的实现，不能指望浏览器原生（见 AE9）。

### AE3 CSS 分段模块（W3C）——证据 A（规范原文）

- 结构：摘要写明覆盖分页、可变分段尺寸与方向、孤行与寡行（widows and orphans）；另有「Fragmented Borders and Backgrounds: the `box-decoration-break` property」。
- 判定：**改造采 → R96**。孤行寡行进「出稿令牌」；`box-decoration-break` 在 Safari 上只有行内元素的带前缀的部分实现（AE9），不作为依赖。

### AE4 CSS 文本模块第 4 级（W3C）——证据 A（规范原文）

- 结构：8.4「Automatic Contextual Spacing: the `text-autospace` property」；8.5「CJK Punctuation Spacing: the `text-spacing-trim` property」。
- 判定：**改造采 → R96**。中西文自动间距与标点挤压在两端的可用性不同（AE9），出稿样式按「渐进增强、差异记录在案」处理。

### AE5 中文排版需求（W3C 中文排版规范）——证据 A（规范原文）

- 结构：目录列有「行首行尾禁则」「符号分离禁则」「行尾点号悬挂」「标点符号的宽度调整」「横排与直排的主要差异点」等节。
- 原则原文（简体版）：「排版时如果进行禁则处理，应遵守"先挤进，后推出"原则，即不希望标点符号出现在行首时，应在已经标点挤压的基础上再次检讨是否有机会将其挤到前一行，最后没有挤压机会再从前一行取最后一个字至下一行。」
- 判定：**采（规则来源）→ R96、R75 增补**。本仓现有的避头尾只靠一条 `line-break: strict`；出稿面按这份规范补齐挤压与悬挂的处理策略。

### AE6 CSS 书写模式（W3C 第 4 级）——证据 A（规范原文）

- 结构：取值含 `vertical-rl | vertical-lr | sideways-rl | sideways-lr`；8.2 节「Page Flow: the page progression direction」。
- 判定：**观察**。竖排出稿随 v13 的「繁体导出」观察项触发；届时连翻页方向一起定。

### AE7 CSS 注音排版第 1 级（W3C 工作草案，2022-12-31 更新）——证据 A（规范原文）

- 判定：**观察**。注音面向少儿读物与方言写作，使用反馈出现再评估。

### AE8 Unicode 行断开算法（UAX #14）——证据 A（规范原文）

- 事实：文档自述「Specifies the Unicode Line Breaking Algorithm」，规则分「Non-tailorable」与「Tailorable」两类。
- 本仓在位情况：引擎热路径的分词与网页的 `line-break: strict` 同出这套算法。
- 判定：**已对齐**。不另立项。

### AE9 MDN 兼容数据 8.1.11（分页与排版特性）——证据 A（npm 发布包本地查询）

- 关键数据（Safari / Chrome）：`@page` 的页边距盒（上、下、左、右各格与四角）Safari 为不支持、Chrome 自 131 起；`@page` 的 `size` 为 18.2 起 / 15 起；`page-orientation` 为不支持 / 85 起；`break-before`、`break-inside`、`break-after` 为 10 起 / 50 起；孤行寡行为 1.3 起 / 25 起；`line-break` 为 11 起 / 58 起；`text-spacing-trim` 为不支持 / 123 起；`text-autospace` 为 18.4 起 / 140 起；`writing-mode` 为 10.1 起 / 48 起；`ruby-position` 与 `ruby-align` 为 18.2 起 / 84 与 128 起；`box-decoration-break` Safari 为部分实现（仅行内元素、带前缀，7 起）。目录页码、脚注、命名字符串三项兼容数据无条目。
- 判定：**采（平台事实）→ R96 的设计依据**。两条结论：一、页码与页眉在 macOS 上不能靠浏览器原生，在 Windows 上可以——跨平台一致就得在网页里分页；二、两个平台在标点挤压上有差异，出稿只能渐进增强。

### AE10 Chromium 打印头尾模板（Puppeteer 的 PDF 选项文档）——证据 A（文档原文）

- 事实：`headerTemplate` 与 `footerTemplate` 是打印头尾的 HTML 模板，支持特殊类名如 `pageNumber`、`totalPages`；`preferCSSPageSize` 让页内声明的 `@page` 尺寸优先于接口参数。
- 判定：**观察**。这是 Chromium 无头打印的能力对照；本仓不引入无头浏览器。

### AE11 WebView2 的直接出 PDF 接口（Microsoft Learn）——证据 A（文档页）

- 事实：`CoreWebView2.PrintToPdfAsync(String, CoreWebView2PrintSettings)` 存在，带打印设置参数。
- 判定：**改造采（评估）→ R96 批三**。Windows 上可以不弹打印对话框直接落 PDF；但要经壳侧的自有命令暴露，而且 macOS 没有对等接口——跨平台一致仍以网页内分页加系统打印为主路径。

### AE12 PDF/A 与 PDF/UA 的校验（VeraPDF）——证据 A（站点原文）

- 事实：站点自述「The veraPDF project, definitive, open source PDF/A validation」。
- 判定：**观察**。归档级与无障碍级 PDF 是出稿的后续等级；触发条件：出版或图书馆场景的需求。

### AE13 Tauri 的 macOS 签名与公证文档——证据 A（官方文档页）

- 关键原文：「Code signing is required on macOS to allow your application to be listed in the Apple App Store and to prevent a warning that your application is broken」；「To configure an ad-hoc signature, provide the pseudo-identity -」；「Ad-hoc code signing does not prevent MacOS from requiring users to whitelist the installation in their Privacy & Security settings」；「Notarization is required when using a Developer ID Application certificate.」；设置 `APPLE_ID`、`APPLE_PASSWORD`、`APPLE_TEAM_ID` 后重跑构建即触发公证。
- 本仓在位情况：`src-tauri/tauri.conf.json` 的 `bundle` 段没有 macOS 子项，现行为临时签名。
- 判定：**采（决策单依据）→ R98**。

### AE14 Tauri 的 Windows 签名文档——证据 A（官方文档页）

- 关键原文：「When cross compiling Windows installers from Linux and macOS machines, you must use a custom sign command」；自定义签名命令可用于「any codesign tool that can sign Windows executables」，文档给了 Azure Key Vault 与 Azure Artifact Signing 的示例；时间戳地址是「a time server used to verify the time of the certificate signing」。
- 判定：**采（决策单依据）→ R97、R98**。本仓的发布者在 macOS 上出全平台包——若决定签名，Windows 这一半必须走自定义签名命令。

### AE15 Tauri 更新器插件文档——证据 A（官方文档页）

- 关键原文：「Tauri's updater needs a signature to verify that the update is from a trusted source. This cannot be disabled.」；对更新件开关：「Setting this to true tells Tauri's app bundler to create updater artifacts.」；「TLS is enforced in production mode.」；静态清单的必填键是「"version", "platforms.[target].url" and "platforms.[target].signature"」。
- 本仓在位情况：配置里只有公钥与端点，没有打开那个开关（见 AE16）。
- 判定：**采 → R97**。

### AE16 Tauri 打包配置的源码事实（tauri-utils 2.10.4 `src/config.rs`）——证据 A（本机锁定版源码）

- 关键事实：更新件开关字段注释为「Produce updaters and their signatures or not」，默认实现是 `Self::Bool(false)`；WebView2 安装模式的默认值是「下载引导程序」——注释写「Requires an internet connection」，另有「内嵌引导程序」（联网、安装包增大约 1.8MB）与「内嵌离线安装器」（不联网、增大约 127MB）两种；加固运行时默认开启，只在设了签名身份时才有意义；macOS 的签名身份、公证用的提供者短名、权限文件路径与 Windows 的摘要算法（「Required for code signing. SHA-256 is recommended」）、证书指纹、时间戳地址都是可选项。
- 判定：**采（事实来源）→ R97**。

### AE17 Microsoft SmartScreen 文档——证据 A（Microsoft Learn）

- 关键原文：SmartScreen 判断下载的应用或安装器是否可疑的做法之一是对照已知恶意软件站点与程序的清单，另一条是「Checking downloaded files against a list of well-known files. If the file is of a dangerous type and not well-known, SmartScreen displays a caution alert.」
- 判定：**采（决策单依据）→ R98**。「未知程序」的警告机制就在这里；本仓指引里写的 SmartScreen 一节是它的后果。

### AE18 Microsoft Learn 的签名服务概览（Artifact Signing）——证据 A（Microsoft Learn）

- 关键原文：「Certificate signing can be a challenge for organizations. The process involves getting certificates, securing them, and operationalizing a secure way to integrate certificates into build pipelines.」；证书存放在「Level 3 certified HSMs」；支持公有信任与私有信任。
- 判定：**改造采 → R98 决策单**。它是「证书托管加云签名」一档的代表；Tauri 文档给了接入示例。

### AE19 打印事件与打印方法（MDN 兼容数据）——证据 A（npm 发布包本地查询）

- 关键数据：`beforeprint` 与 `afterprint` 事件 Safari 为 13 起、Chrome 为 63 起；`window.print()` Safari 为 1.1 起。
- 判定：**改造采 → R96**。分页引擎在网页里常驻分页，或挂在 `beforeprint` 上临时分页，两种挂载方式的平台下限由此确定。

### AE20 SignTool（Microsoft Learn）——证据 B

- 概况：Windows 的签名与验证命令行工具；摘要算法与时间戳参数的用法为 B 级（抓到的页面是工具总览，未含用法）。
- 判定：**改造采（决策单的命令形态）→ R98**。施工时核官方用法页。

## AF. 高星开源项目（20 款）

### AF1 Puppeteer（puppeteer/puppeteer，开源 95,918★，Apache-2.0）——证据 A（PDF 选项文档）

- 判定：**改造采（能力对照）→ R96**。不引入无头浏览器；它的 PDF 选项是「Chromium 能做什么」的说明书（见 AE10）。

### AF2 PDF.js（mozilla/pdf.js，开源 54,205★，Apache-2.0）——证据 A（元数据）/ C（能力）

- 定位：Firefox 的 PDF 渲染库，可在网页里显示 PDF（常识级）。
- 判定：**改造采 → R96 批三**。出稿后的「在应用内预览 PDF」用它，省掉跳出应用。

### AF3 HarfBuzz（harfbuzz/harfbuzz，开源 6,265★）——证据 A（元数据）/ C（能力）

- 定位：文字整形引擎，浏览器内核自带（常识级）。
- 判定：**已对齐**。记一条知识：竖排出稿依赖字体的竖排替换特性，整形由内核完成。

### AF4 minisign（jedisct1/minisign，开源 2,907★，ISC）——证据 A（README）

- 事实：「Minisign uses the Ed25519 public-key signature system with small and fast signatures」；另有「trusted comment」机制。
- 判定：**已对齐**。本仓的引擎包签名与更新器签名同属 Ed25519 一族，公钥嵌在配置与二进制里。

### AF5 The Update Framework（theupdateframework/python-tuf，开源 1,733★，Apache-2.0）——证据 A（README）

- 定位：「A Framework for Securing Software Update Systems」。
- 判定：**观察**。触发条件：插件市场对外开放时，用它的角色分离与阈值签名做信任链。

### AF6 Sigstore Cosign（sigstore/cosign，开源 6,487★，Apache-2.0）——证据 A（README）

- 定位：「Signing OCI containers (and other artifacts) using Sigstore」；「Cosign also has built-in support for in-toto attestations」。
- 判定：**观察**。本地发版可用它的密钥模式给发布物签名；无证书的免密模式需要交互式身份登录，与无人值守的发版脚本不合。

### AF7 SLSA（slsa-framework/slsa，开源 1,974★）——证据 A（README）

- 定位：「Supply-chain Levels for Software Artifacts」——给供应链完整性分级的通用语言。
- 判定：**观察**。本仓的构建不在托管 CI 上，等级里的「托管构建平台」一条天然不满足；只借它的自查清单。

### AF8 in-toto（in-toto/in-toto，开源 1,059★）——证据 A（README）

- 定位：「a framework to protect the integrity of the software supply chain」，靠「layout」定义步骤与授权执行者。
- 判定：**观察**。与 AF7 同门。

### AF9 Velopack（velopack/velopack，开源 2,499★，MIT）——证据 A（README）

- 定位：「an installation and auto-update framework for cross-platform applications」；「generates an installer, updates, delta packages, and self-updating portable package in just one command」。
- 判定：**观察**。壳已用 Tauri 的更新器；它的「一条命令出安装器、全量包与差分包」是本仓发版清单的形态参照。

### AF10 Sparkle（sparkle-project/Sparkle，开源 10,000★）——证据 A（文档页）

- 事实：发布清单里放「delta update files for faster incremental updates」；更新包用「Sparkle's EdDSA」签名，私钥存登录钥匙串。
- 判定：**观察**。macOS 生态的差分更新与签名先例；本仓的引擎通道有差分，壳通道没有（触发条件见深化三 §5）。

### AF11 electron-builder（electron-userland/electron-builder，开源 14,730★，MIT）——证据 A（README）

- 事实：特性列有「Code Signing on a CI server or development machine」与「Auto Update ready application packaging」；目标格式含 NSIS、网页安装器、便携版、应用商店包与 MSI。
- 判定：**观察**。分阶段发布的百分比控制是它的成熟做法（B 级）；本仓用户量到需要灰度时再评估。

### AF12 WiX Toolset（wixtoolset/wix，开源 1,184★）——证据 A（元数据）/ B（定位）

- 定位：构建 Windows 安装包的工具集；README 主体是构建环境要求（.NET 与 C++ 工作负载）。
- 判定：**观察**。本仓没有启用 MSI 目标；企业集中部署需要时再开。

### AF13 NSIS（nsis-dev/NSIS，开源 903★）——证据 A（README）

- 事实：「a professional open source system to create Windows installers. It is designed to be as small and flexible as possible and is therefore very suitable for internet distribution」。
- 判定：**已对齐**。Tauri 在 Windows 上的默认安装器就是它。

### AF14 AppImage（AppImage/AppImageKit，开源 9,477★；2026 年 7 月后无推送）——证据 A（元数据）/ C（能力）

- 判定：**已对齐**。Tauri 在 Linux 上的默认目标之一；本仓指引里已有 AppImage 的安装说明。

### AF15 Flatpak（flatpak/flatpak，开源 5,130★，LGPL-2.1）——证据 A（README）

- 事实：「a system for building, distributing, and running sandboxed desktop applications on Linux」。
- 判定：**观察**。沙盒会改变应用访问用户工程目录的方式（门户接口）；上架 Flathub 之前要先评估。

### AF16 fastlane（fastlane/fastlane，开源 42,540★，MIT）——证据 A（元数据）/ C（能力）

- 判定：**观察**。它把证书同步与公证做成了自动化流程；本仓是本地脚本发版，用系统自带的公证命令即可，不必引入一整套 Ruby 工具链。

### AF17 wkhtmltopdf（wkhtmltopdf/wkhtmltopdf，开源 14,542★，LGPL-3.0；2022 年 11 月归档）——证据 A（README 与元数据）

- 事实：README 自述用「QT Webkit rendering engine」把 HTML 渲染成 PDF；仓库已归档。
- 判定：**不采**。记一条教训：把出稿绑死在一个不再更新的渲染引擎上，几年后就是今天这个局面。

### AF18 Changesets（changesets/changesets，开源 12,608★，MIT）——证据 A（元数据）/ B（定位）

- 定位：为多包仓库管理版本与变更日志的工作流（B 级；README 主体是 v3 开发分支说明）。
- 判定：**改造采（工作流对照）→ R97**。本仓的版本散在根包、四个工作区包与壳的两处配置里，需要同样的「一处改动、处处同步」纪律。

### AF19 Scoop（ScoopInstaller/Scoop，开源 24,849★）——证据 A（README）

- 事实：「Scoop is a command-line installer for Windows」；「You just need to compress your app to a `.zip` file and provide a JSON manifest that describes how to install it」；它免去用户账户控制弹窗与安装向导。
- 判定：**观察**。面向技术用户的免安装分发渠道；需要稳定的压缩包与清单文件。

### AF20 Windows 包管理器（microsoft/winget-cli，开源 26,664★，MIT）——证据 A（README）

- 事实：Windows 包管理器的客户端；软件来自微软维护的源与社区仓库（B 级）。
- 判定：**观察**。上架社区仓库要提交清单并过自动校验；触发条件同 AF19。

## 汇总表

| 类 | 采 | 改造采 | 已对齐 | 不采 | 观察 | 合计 |
| --- | --- | --- | --- | --- | --- | --- |
| AE Web 工程 | 8 | 7 | 1 | 0 | 4 | 20 |
| AF 高星开源 | 0 | 3 | 4 | 1 | 12 | 20 |

- AE 采 8：AE1、AE5、AE9、AE13、AE14、AE15、AE16、AE17；改造采 7：AE2、AE3、AE4、AE11、AE18、AE19、AE20；已对齐 1：AE8；观察 4：AE6、AE7、AE10、AE12。
- AF 改造采 3：AF1、AF2、AF18；已对齐 4：AF3、AF4、AF13、AF14；不采 1：AF17；观察 12：AF5、AF6、AF7、AF8、AF9、AF10、AF11、AF12、AF15、AF16、AF19、AF20。

## 证据分级小结（本篇）

- **A 级**：AE1–AE9、AE11、AE13–AE15、AE17、AE19（规范、文档与数据原文）；AE16（本机锁定版源码）；AF1、AF4–AF11、AF13、AF15、AF17–AF20（README 与文档原文）；其余 AF 条目的元数据。
- **B 级**：AE20；AF11（分阶段发布）、AF12（定位）、AF18（定位）、AF20（软件源）。
- **C 级**：AF2、AF3、AF14、AF16 的能力面。
