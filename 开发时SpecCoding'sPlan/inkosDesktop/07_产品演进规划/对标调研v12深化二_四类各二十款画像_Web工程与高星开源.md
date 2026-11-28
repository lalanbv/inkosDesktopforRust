# 对标调研 v12 深化二：四类各二十款画像（W Web 相关工程 / X 高星开源项目）

> 日期：2026-11-28 ｜ 主文档：[对标调研分析与改进规划_v12](对标调研分析与改进规划_v12.md) ｜ 姊妹篇：[深化一（U 相关开源 / V 商业案例）](对标调研v12深化一_四类各二十款画像_相关开源与商业案例.md)。
> 字段与证据分级沿 [深化一](对标调研v12深化一_四类各二十款画像_相关开源与商业案例.md)（A 一手出处已核 / B 检索摘要级 / C 常识与推断）。本篇多数画像带「本仓在位情况」一栏——数据来自本仓依赖清单、源码检索与装机包直读，均为 A 级。
> 浏览器能力数据取自 MDN browser-compat-data 8.1.11（npm 发布包，2026-11-28 拉取）；「Safari」一列即 WKWebView 内核（桌壳三平台里只有 macOS 用它，Windows 走 WebView2、Linux 走 WebKitGTK，能力面另行核对）。

## W. Web 相关工程（20 款）

### W1 Hono（honojs/hono，开源 33.1k★，MIT；本仓 TS 腿在位依赖）——证据 A

- 核心机制：RPC 客户端零代码生成的端到端类型——「By accepting `AppType` as a generic parameter, the Hono Client can infer both the input type(s) specified by the Validator, and the output type(s) emitted by handlers」；限制是 `c.notFound()` 响应、全局错误处理器、直接返回 `.then` 链都会丢类型。`timeout` 中间件：「It allows you to set a maximum duration for requests」，但「cannot be used with stream」。
- 本仓在位情况：`hono@^4.13.19` + `@hono/node-server`（registry 显示后者已有 2.1.11 大版本）。
- 判定：**改造采（两项，观察）**。①Studio 到 Node 腿的调用若走类型化客户端，请求与响应形态的漂移可在 typecheck 期暴露（Rust 腿由 duel 兜底）——调用封装的现状本轮未取证；②TS 腿流式端点的服务端请求预算不能套 timeout 中间件，需 `stream.close` 加定时器，与「无界网络请求」族同族。不换框架。

### W2 Vercel AI SDK（vercel/ai，开源 28.3k★；本仓 `ai@^6.0.331`，registry latest 7.0.184）——证据 A

- 核心机制：界面消息流协议走 SSE，片段类型含文本、推理、工具输入与输出、来源、文件、自定义数据；以 `start-step`、`finish-step` 划分步骤边界，`finish`、`abort` 收尾，`data: [DONE]` 结束；工具审批片段在未标自动时「expects an explicit approval response from the client」；`useChat` 配 `TextStreamChatTransport` 做传输抽象。
- 判定：**已对齐 + 依赖卫生**。本仓自研的 SSE 事件面与确认动作链语义等价且更贴写作域；`ai` 6→7 归 R77。值得借的一点：以**步骤边界**组织事件流，前端重连后才判断得出「丢了哪几步」（见 W8）。

### W3 Streamdown 及其 cjk、mermaid 插件（vercel/streamdown，开源 5.8k★，Apache-2.0；本仓在位）——证据 A（README + 装机源码）

- 事实：「A drop-in replacement for react-markdown, designed for AI-powered streaming」；「Security-first - Built with rehype-harden for safe rendering」；插件 code、mermaid、math、cjk 按需引入。`@streamdown/cjk` 1.0.5 装机产物只有 1.8KB，实际做两件事：挂载 `remark-cjk-friendly` 与 `remark-cjk-friendly-gfm-strikethrough`（让强调、加粗、删除线的解析在中文标点旁可用），并把紧贴中文全角标点（。．，、？！：；（）【】「」『』〈〉《》）的网址自动链接在标点处断开。
- 本仓在位情况：渲染点 `SummarySection.tsx:72`、`ProjectArtifactDrawer.tsx:201`、`BookSidebar.tsx:66`；mermaid 插件 3 个文件。
- 判定：**已对齐 + 勘误**。它不是排版插件，不做断行也不加空格——后续文档不得把它当作中文排版能力引用。渲染点没有链接点击拦截，与 W7、W19 的真壳外链问题同源（R69）。mermaid 的安全级别设置未取证，随 R76 的 CSP 排查一并看。

### W4 MCP 与 ACP（modelcontextprotocol 9.8k★ MIT；agentclientprotocol/agent-client-protocol 4.8k★ Apache-2.0）——证据 A

- 核心机制：MCP 是应用向外部 agent 暴露工具、资源、提示的协议，当前规范 schema 目录为 `2026-07-28`。ACP「standardizes communication between code editors and coding agents」，「The current stable ACP protocol version is `1`」，提供 Rust schema crate 与运行时 crate。
- 判定：沿 v9「**活跃观察**」，触发条件不变（写作链 MCP 化待上游 pi 生态稳定，R38 工具注册表是地基）。v12 增补两点事实供判断：规范版本已到 2026-07-28；生态里出现了「小说结构化存储 + 检索的 MCP 后端」小样本（jktantan/novel-weaver，2★，自述「structured storage & retrieval via MCP, so AI remembers everything」）——需求存在、成熟件没有。ACP 面向代码编辑器，本仓不是编辑器客户端，不采。

### W5 Intl 本地化格式面（Web 标准）——证据 A（BCD + 本仓）

- 事实：Safari 支持——`Intl.ListFormat` 14.1、`Intl.Segmenter` 14.1、`Intl.RelativeTimeFormat` 14、`Intl.DurationFormat` 16.4、`Collator`/`NumberFormat`/`DateTimeFormat` 10；Node 侧 ListFormat 12、Segmenter 16。
- 本仓在位情况：`Intl.ListFormat`、`NumberFormat`、`DateTimeFormat`、`RelativeTimeFormat` 四项零使用；`toLocaleString(` 出现在 15 个文件（跟随宿主 locale）；只有 `Intl.Segmenter`（4 个文件）与 `Intl.Collator`（1 个文件）在用。
- 判定：**采 → R73**。中文枚举的顿号与「和」、字数的「12.3 万」紧凑计数、相对时间、「第 N 章」的序数，都应由 `Intl` 按界面当前语言生成，而不是手拼；WKWebView 与 Node 回退腿都支持。

### W6 WebKit 文本排印能力面（CSS）——证据 A（BCD）

- 事实：Safari 支持——`content-visibility` 18、`text-wrap` 17.4、`line-break: strict` 8、`text-autospace` 18.4、`font-variant-east-asian` 9.1。不支持——`text-spacing-trim`（false）、`word-break: auto-phrase`（仅预览）。`hanging-punctuation` 自 10 起部分支持、**26.5 移除**。
- 本仓在位情况：上述属性在 studio 源码零命中；章列表 `BookDetail.tsx:1254` 全量 `map` 渲染，无虚拟化（性能未测量）。
- 判定：**采（能力边界清单 v12 版）→ R72**。阅读视图与打印样式表可用的四项：避头尾、中西文自动间距、`content-visibility: auto`、`text-wrap`。不可用的两项：标点挤压、悬挂标点——样式里不要写。v11 R6 的四条约束逐条复核一致，新增「悬挂标点已移除」。

### W7 File System Access API 与 WebView 下载面（Web 标准 + wry 0.57.3 源码）——证据 A

- 事实：Safari 对 `showOpenFilePicker`、`showSaveFilePicker`、`showDirectoryPicker` 的支持均为 false；`FileSystemFileHandle.createWritable` 26；`<a download>` 10.1。wry 0.57.3 的 `download_started_handler` 文档：「[`Self::default()`] sets a handler allowing all downloads to match browser behavior」；下载完成回调在 macOS「The second parameter indicating the path the file was saved to, is always empty, due to API limitations」。
- 本仓在位情况：导出走 `<a download>` 加 blob（`ExportPreviewCard.tsx:83-86`、`AssetLibraryPanel.tsx:104-107`）；备份导出走 `window.open`（`BackupPanel.tsx:103`）。
- 判定：**采 → R69**。真壳里下载被放行，但落在默认目录，应用也拿不到落点；WKWebView 没有网页版的「另存为」路径，只能走壳侧保存对话框加下载处理器改写目标路径。浏览器与壳的行为因此不同，文档须写明（非 duel 面）。

### W8 SSE 健壮性（Web 标准；Azure/fetch-event-source 2.9k★ MIT、rexxars/eventsource-parser 524★ MIT）——证据 A（本仓 + 元数据）/ B（断线行为）

- 本仓在位情况：Studio 用原生 `EventSource(`（5 个文件）与 fetch 流（3 个文件），10 个文件有重连或退避逻辑；两腿 `Last-Event-ID` 零命中；Rust SSE 帧带 `id:`（4 个文件）但没有续传语义。断线重连后的事件缺口靠什么补齐，本轮未读各订阅点，未取证。
- 判定：**改造采（先取证）**。写作长链路的进度流在断线后若只靠重连，会丢中间事件。两条路：事件带单调序号、前端重连后向当前步游标对账；或标准 `Last-Event-ID` 加服务端环形缓冲回放。先用真实二进制加「收连接不应答」的夹具取证缺口是否真实可见，再定。不引入第三方 SSE 库。

### W9 JSON Schema 单源守卫（colinhacks/zod 44.5k★ MIT；GREsau/schemars 1.4k★ MIT；Stranger6667/jsonschema 839★ MIT；ajv-validator/ajv 14.9k★ MIT）——证据 A

- 事实：zod 文档「Introduced in zod@4」，`z.toJSONSchema` 的选项含 `target`、`io: "input"`、`unrepresentable`、`cycles`、`reused`；不可表示的类型（transform、bigint、date 等）默认抛错。本仓锁 `zod@3.25.76`，包内已带 `v4/` 子路径。`zod-to-json-schema`（1.2k★）2026-03-27 已归档。schemars：「Schemars will check for any #[serde(...)] attributes on types that derive JsonSchema, and adjust the generated schema accordingly」，输出 draft 2020-12。
- 本仓在位情况：core 里 198 处 `z.object`（41 个文件）、162 处 `.strict()`；Rust 腿无 schemars；键面守卫是手工对照表（1704 号）。
- 判定：**改造采 → R68（本周期 P0）**。两腿各导出一份 JSON Schema，守卫比较键集合、必填、未知键策略、枚举与可空，自动生成 1704 手工维护的键面矩阵并扩到全部对象。注意点：`.strict()` 对应禁止未知键，serde 默认忽略未知键，只有 `deny_unknown_fields` 才等价——比较器要把「严格度」单独成列。

### W10 Rust 与 JS 的绑定面（本仓 ts-rs 在位；napi-rs 8.1k★；wasm-bindgen 9.2k★ Apache-2.0；tauri-specta 823★ MIT）——证据 A

- 本仓在位情况：engine-rs 有 188 个类型派生 TS 导出，`engine-rs/bindings` 有 187 个文件，前端消费方 0 个——`scripts/verify-engine-bindings.mjs` 自述「bindings 目录被 engine-rs/.gitignore 有意忽略且前端暂零消费」。ts-rs 锁 10.1.0，最新 12.0.1。
- 判定：**改造采（给导出面找消费方）**。R68 的比较器可以直接吃这些导出的 `.ts`，作为 Rust 类型面的第三个来源，绑定导出门禁第一次有了比对对象。napi-rs、wasm-bindgen 不采（TS 腿必须保持上游 2.0 基底的可合并性）；fork 专属纯函数的 WASM 化留作观察。

### W11 OpenAPI 工具链（juhaku/utoipa 4.2k★ Apache-2.0；hey-api 5.6k★ MIT）——证据 A（元数据）/ B（机制）

- 判定：**不采（本轮）**。路由契约已由 1695、1696 号的 parity 守卫与 1664 号的覆盖棘轮钉住；改用注解式声明要动全部路由的定义方式，收益抵不过风险。W1 的类型化客户端以零改动方式先补类型面。触发条件是守卫再次出现解析器漏抓类的假阳性。

### W12 Vite、Rolldown 与 TypeScript 7（vitejs/vite 84.2k★；rolldown 14.1k★；microsoft/TypeScript 112k★；均 MIT 或 Apache-2.0）——证据 A（registry + 官方公告）/ B（Vite 8 日期）

- 事实：registry `vite` 最新 8.4.0（本仓 `^6.4.6`），Vite 8 稳定版 2026-03-12 发布、以 Rolldown 为默认打包器（B）；`typescript` 最新 **7.0.2**（2026-08-20 发布，本仓 `^5.9.3`）。TypeScript 7 公告：「a 10x faster native port」「speedups between 8x and 12x on full builds」；默认值变更——`strict` 默认 true、`module` 默认 esnext、`types` 默认 `[]`、`rootDir` 默认 `./`；移除——`target: es5`、`downlevelIteration`、`moduleResolution` 的 node、node10、classic，`module` 的 amd、umd、systemjs、none，以及 **`baseUrl`**；「It does not ship with an API」（应用接口待 7.1）。原 `typescript-go` 仓库已于 2026-08-31 归档并入主仓。
- 本仓在位情况：`packages/studio/tsconfig.json:21` 用了 `baseUrl`，其余移除项零命中；core 与根用 NodeNext、Node16。
- 判定：**改造采 → R77**。对本仓约 17 万行 TS 来说，typecheck 提速是 `gate:ts` 的直接收益；迁移面只有一处 `baseUrl`（去掉后 `paths` 相对 tsconfig 解析，施工时核实）。风险是依赖 TS 编译器接口的工具链与 7 的兼容性需逐个确认；Vite 6 到 8 跨一个大版本，插件面需回归。

### W13 oxlint 与 Biome（oxc-project/oxc 23.6k★ MIT；biomejs/biome 26.2k★ Apache-2.0；oxc-project/tsgolint 1.5k★ MIT）——证据 A（元数据 + 本仓）/ B（能力）

- 本仓在位情况：TS 面没有任何 linter——三个包都没有 eslint、biome、oxlint、prettier 的配置或脚本。
- 判定：**改造采 → R71**。oxlint 的类型感知规则已稳定（如悬空 Promise 检测，B），正对本仓出过事故的形态（即发即忘面里建管线，1669、1670 号修过）——静态检查比逐轮审查便宜。零配置起步、只报告、基线只许收缩。不引入 Biome 的格式化（格式面保持零工具，避免大面积改动）。

### W14 textlint 与 pangu.js（textlint/textlint 3.2k★ MIT；vinta/pangu.js 4.9k★ MIT；darkyzhou/textlint-rule-preset-zh-technical-writing 11★，已归档）——证据 A

- 判定：**不采**。唯一成体系的中文 textlint 预设只有 11 星且 2021 年归档；pangu 只做中西文加空格一件事。中文文本规范检查由深化一 U19 的 AutoCorrect 承接（Rust，双端同源）。

### W15 diff 引擎族（kpdecker/jsdiff 9.2k★ BSD-3；mitsuhiko/similar 1.3k★ Apache-2.0；pascalkuthe/imara-diff 229★；google/diff-match-patch 8.1k★，2024 年归档）——证据 A（元数据）

- 判定：**不采（维持 v10「字级比较挂观察」）**。R53 的行级比较在位；若做词级，Rust 的 similar 与 TS 的 jsdiff 语义接近，可做双端 golden。触发条件不变。diff-match-patch 已归档，引用它作对标源的文档应改引 jsdiff。

### W16 Markdown 解析器族（pulldown-cmark/pulldown-cmark 2.8k★ MIT；kivikakk/comrak 1.8k★；tree-sitter 27.6k★ MIT）——证据 A（元数据 + 本仓）

- 本仓在位情况：Rust 腿没有任何 Markdown crate，故事文稿与 frontmatter 全部手写解析；TS 腿也只有 CLI 渲染用的 marked。
- 判定：**观察（不采本体）**。手写解析器是忠实移植上游行为的结果，换库会改变边缘行为并冲掉既有 golden；1702 号修的「表格列位误读」正是手写表格解析的缺陷形态，对症的加固面是 R62 的属性语料——把「GFM 表格 + 中文标点 + 常见脏形态」做成语料族喂给现有解析器。

### W17 拼音与模糊检索（zh-lx/pinyin-pro 4.8k★ MIT；mozillazg/rust-pinyin 241★ MIT；junegunn/fzf 84.5k★ MIT）——证据 A（元数据 + 本仓）/ B（能力）

- 本仓在位情况：检索全部是子串匹配（`lib/tree-filter.ts:26`、`chat-page-state.ts:76`、`lib/commands.ts:266`）；命令面板靠手写别名兼顾拼音（`commands.ts:264` 注释「英文用户输拼音别名都能命中」）。
- 判定：**改造采 → R74**。首版只做 Studio 展示层（⌘P 快速打开、树过滤、实体卡）：pinyin-pro 提供全拼、首字母与多音字（B），命中条件为原文包含、全拼前缀或首字母前缀；不进引擎，不产生双腿镜像。fzf 的打分模型不采。

### W18 token 计量（openai/tiktoken 19.7k★ MIT）——证据 A（元数据 + 本仓）

- 本仓在位情况：token 估算为字符启发式（`engine-rs/src/interaction/session_compaction.rs:138`，测试名含 cjk_and_latin）；上下文徽章是估算与用量双来源；用量账本已有逐次调用的真实 token 数（`engine-rs/src/utils/usage_ledger.rs:25-27`）。
- 判定：**改造采（自校准估算）**。各家中文模型分词器不同，嵌 tiktoken 也对不上；可行的是用账本里「实际除以估算」的比值按模型做滑动平均，校正预检估算与徽章——纯函数、零新依赖。tiktoken 本体不采。

### W19 Tauri 官方插件面（tauri-apps/plugins-workspace 1.8k★ Apache-2.0；tauri 113k★）——证据 A

- 事实：官方插件共 30 个。本仓锁 `tauri 2.12.7`，即当前稳定版；crates.io 上 3.0.0-alpha.6 在预发布线，`tauri-plugin-window-state` 也已出 3.0.0-alpha.2。观察项复核：wry#707（静默打 PDF）仍 Open，最近更新 2026-05-01；tauri#5680（移入系统回收站）仍 Open，最近更新 2022-11-24。
- 本仓在位情况：壳用 5 个插件（notification、dialog、window-state、single-instance、updater）。与本轮直接相关的未用件：opener、log、fs、store、clipboard-manager、global-shortcut、cli、deep-link。
- 判定：**采**。opener 归 R69；deep-link（自定义 URL scheme 打开项目或导入技能）与 cli（从文件管理器「用 inkos 打开」）进观察。前端仍不引入任何 `@tauri-apps/plugin-*`（沿 v11 T3）。

### W20 W3C EPUB 3.x 规范与无障碍（w3c/epub-specs 406★）——证据 B

- 判定：**改造采（验收清单）**。R66 的 EPUB 最小样式落地时补三项：语言标识、结构语义标记、无障碍元数据——具体名称施工时核规范原文，本轮未逐字核。EPUBCheck 发布前校验的备案沿 v11。

## X. 高星开源项目（20 款）

### X1 Zed（zed-industries/zed，开源 95.9k★，GPL-3.0-or-later 加 Apache-2.0 组件）——证据 A（README）

- 核心机制：「high-performance, multiplayer code editor」。许可证合规自动化：用 cargo-about 生成第三方许可清单，「License information for third party dependencies must be correctly provided for CI to pass」。
- 本仓在位情况：无第三方许可证清单的生成面（scripts 与 src-tauri 零命中）。
- 判定：**改造采（许可证合规）→ R78**。AGPL-3.0 项目随安装包分发 100 多个 crate 与 npm 依赖，MIT 与 Apache 条款要求随分发附带声明。做成单机脚本，不写 workflow。

### X2 Helix（helix-editor/helix，开源 47.1k★，MPL-2.0）——证据 A

- 事实：「Smart, incremental syntax highlighting and code editing via tree-sitter」「Multiple selections」「Built-in language server support」。
- 判定：**不采**。编辑器内核方向与本仓「不换编辑器 + overlay」（v8 E 类）一致；多光标与树增量解析对小说编辑收益低。

### X3 WordCraft 与 ScriptCraft（storytold/wordcraft 18.7k★；NoJuanNobody/scriptcraft 30★；均 MIT OR Apache-2.0；2026-10 创建）——证据 A（README + crates.io）

- 事实：WordCraft 自述「an open-source, modern word processor, built in pure Rust」「No Electron, no Tauri: native egui on the GPU」；读写 .docx，另支持 odt、rtf、html、md、tex、txt，「exports PDF with real, selectable text, links and bookmarks」；布局层含「line breaking, pagination, tables, notes, hit testing」；「Agent-drivable over MCP」；拼写与语法离线。ScriptCraft 是纯 Rust 的 Final Draft 工作流复刻，读写 `.fdx` 与 Fountain、导出 PDF。**crate 未发布**：`wordcraft-docx`、`wordcraft-layout`、`wordcraft-pdf`、`wordcraft-engine`、`wordcraft-mcp` 等在 crates.io 均不存在。
- 判定：**观察（价值高、当前不可用）**。它是 R66「印刷就绪 PDF」与 R50 批三「docx 列表与表格」的潜在 Rust 件，但眼下只能做 git 依赖（不在安全通告覆盖内，审计面变差），项目也只有 7 周。触发条件是 crate 发布到 crates.io 并到 1.0。信号本身值得记：2026 年第四季度出现了一波「纯 Rust 写作软件」，与本项目 Rust 引擎路线同向。

### X4 思源笔记 SiYuan（siyuan-note/siyuan，开源 47.4k★，AGPL-3.0，中文团队）——证据 A

- 核心机制：「privacy-first personal knowledge management system, supporting fine-grained block-level reference and Markdown」；块级引用与双链、块嵌入、块缩放聚焦；数据库；闪卡；全平台 API。
- 判定：**已对齐 + 一处观察**。进程分离形态已在 06 文档裁定不重构；「块缩放聚焦」对长章里聚焦当前场景是有用的交互参照（观察，与 R57 同门控）。

### X5 AFFiNE 与 BlockSuite（toeverything/AFFiNE 79.6k★；blocksuite 6.1k★ MPL-2.0）——证据 A

- 核心机制：「A privacy-focused, local-first, open-source… alternative for Notion & Miro」；「Docs and whiteboard are now fully merged」；边缘画布上可放富文本、便签、网页与多视图数据库；「Summarize an article into a well-structured mindmap」。
- 判定：**改造采（多视图同源，与 V20 同向）**。大纲、人物关系、时间线若共用一份数据，就能在文档视图与画布视图之间切换——数据面属 R57 与图谱域的门控项，画布承载见 X15。不采编辑器。

### X6 Joplin（laurent22/joplin，开源 57.4k★；界面层已在 05 文档画像）——证据 A

- 核心机制：笔记「can be securely synchronised using end-to-end encryption with various cloud providers」；插件；导入导出；全平台全文本搜索。
- 判定：**改造采（备份到同步的演进路标）**。本仓备份为手动（R18），多端同步沿 v9 观察；Joplin 佐证「端到端加密 + 用户自带云盘」是个人数据同步的低门槛形态。触发条件不变。

### X7 Trilium Notes（TriliumNext/Trilium，开源 39.1k★，AGPL-3.0）——证据 A

- 核心机制：「Seamless note versioning」；笔记属性（标签与关系）用于组织、查询与脚本；自托管同步服务器；canvas 笔记基于 Excalidraw；「Relation maps and note/link maps for visualizing notes and their relations」；REST API。
- 判定：**改造采（关系是一等属性）**。本仓人物关系已有图谱数据；「关系可被查询、可被可视化」与「实体卡上的关系字段生成关系图」同构。其余不采。

### X8 PocketBase（原 pocketbase/pocketbase，61.6k★，MIT，Go；GitHub 仓库已归档）——证据 A（README + API）

- 事实：README 首行「⚠️ The repo has moved」——归档原因是迁到作者自托管 forge，不是停更。自述「an open source Go backend that includes: embedded database (SQLite) with realtime subscriptions, built-in files and users management, convenient Admin dashboard UI, and simple REST-ish API」，并提示 v1.0 前不保证向后兼容。
- 判定：**已对齐（形态佐证）**。`inkos-engine-server` 的「单二进制 + 内嵌静态界面 + REST/SSE」是同一种产品形态；其对契约稳定性的保留态度反衬出本仓 parity 守卫与 duel 的价值，R68 值得继续投入。无接线项。

### X9 Etherpad（ether/etherpad，开源 18.6k★，Apache-2.0）——证据 A

- 核心机制：「Every revision is preserved. The timeslider lets you scrub through a document's entire history, character by character.」；AI 是可选插件、「pointed at the model you choose」；README 明言「We are actively looking for maintainers.」
- 判定：**改造采（时间轴交互）**。本仓章版本是离散快照，做不了逐字回放，但「拖动时间轴、预览某一版、恢复」三步可平移到快照列表，作为 R67 的展示层参照（与 V5「时光机」同向）。治理面提醒：依赖开源件前看维护者状态。

### X10 Apache ECharts（apache/echarts，开源 67.8k★，Apache-2.0，中文优先）——证据 A（元数据 + README）/ B（图类型）

- 事实：「a free, powerful charting and visualization library… written in pure JavaScript」。
- 判定：**观察**（沿 v10 的年热图简提）。若做写作年热图、伏笔时间线或大纲旭日图，它是零学习成本的选择，按需引入。触发为 R51 批三。

### X11 结巴分词 jieba（fxsjy/jieba 35.3k★ MIT；messense/jieba-rs 996★ MIT；fengkx/jieba-wasm 101★ MIT）——证据 A

- 核心机制：jieba「支持搜索引擎模式，在精确模式的基础上，对长词再次切分，提高召回率」「支持繁体分词」「支持自定义词典」；jieba-rs 的 `tfidf`、`textrank` 特性提供关键词抽取，另有面向 Web 与 Node.js 的 WASM 绑定。
- 本仓在位情况：Rust 腿已用 `icu_segmenter`（`engine-rs/src/utils/local_search.rs`），TS 腿对应 `Intl.Segmenter`。
- 判定：**已对齐 + 观察**。分词不换——两腿同出 ICU 是最好的形态。「关键词抽取→章节标签自动建议」对检索与拆书有用，但会引入第二套分词器；触发为关键词抽取出现真实需求，届时先评估 ICU 系是否够用。

### X12 llama.cpp（ggml-org/llama.cpp，开源 136.5k★，MIT；ComfyUI 149k★ GPL-3.0 简提）——证据 A

- 事实：server 提供 OpenAI 兼容端点——`/v1/chat/completions`、`/v1/embeddings`（原生 `/embedding` 标注「not OAI-compatible. For OAI-compatible client, use `/v1/embeddings` instead」）、`/v1/responses`、`/v1/audio/speech`。
- 判定：**已对齐**。本仓 embedding 客户端支持 openai-compatible 与 ollama 两协议（`packages/core/src/retrieval/embedding-client.ts`），可直接对接 llama.cpp 的 `/v1/embeddings`——全离线的语义检索零改动可用，文档面补一行配置示例即可。ComfyUI（节点式图像、视频、音频工作流加 API）作分镜与封面生图后端的契约参照，不采本体。

### X13 GraphRAG 与 LightRAG（microsoft/graphrag 36.8k★ MIT；HKUDS/LightRAG 40.9k★ MIT）——证据 A（元数据 + README）/ B（机制）

- 判定：**观察**（沿 v11 P1 的不采本体裁定）。可取的只有一个概念：主题级摘要层——百万字级书的卷与主题粒度摘要，可回答跨百章的主题问题（B）。触发为出现百万字级的真实书。

### X14 开源阅读器三件：Readest（26.7k★ AGPL-3.0）、Koodo Reader（29k★ AGPL-3.0）、foliate-js（1.2k★ MIT）——证据 A

- 事实：Readest「Built as a modern rewrite of Foliate」，Tauri 应用，支持 EPUB、PDF、MOBI、KF8、FB2、CBZ、TXT、HTML、MD，「Customize Font and Layout: Adjust font, layout, theme mode, and theme colors」，Windows 上依赖 WebView2。Koodo「Adjust font size, font family, line-spacing, paragraph spacing, background color, text color, margins, and brightness」「Single-column, two-column or continuous scrolling layouts」「Support vertical layout book」，笔记与高亮可一键导出 CSV、Markdown、HTML、TXT、PDF，内置 50 多个插件。foliate-js「Library for rendering e-books in the browser」，原生 ES 模块、无构建步骤，尚无正式发布。
- 判定：**改造采（三项）**。①Koodo 那 9 项阅读设置直接做 R72 的验收表；②EPUB 回读——v11 记「本机无 Calibre，回读观察」，Readest 与本项目同为 Tauri 2 应用，装一次即可人工回读本仓导出的 EPUB（不进门禁）；③foliate-js 可作导出预览的浏览器内渲染件（观察，需先处理其无正式发布的问题）。竖排进观察。

### X15 Excalidraw 与 JSON Canvas（excalidraw/excalidraw 136.4k★ MIT；obsidianmd/jsoncanvas 4k★ MIT）——证据 A

- 核心机制：Excalidraw「embed the editor in your own app」，手绘风，端到端加密协作。JSON Canvas「An open file format for infinite canvas data」，「originally created for Obsidian… can be implemented freely as an import, export, and storage format for any app or tool」。
- 判定：**改造采（导出互操作）**。故事图谱、人物关系、分镜板导出为 `.canvas` 文件，Obsidian 用户零成本打开——纯导出端点、双端纯函数（节点与边到 JSON Canvas），与现有三种导出同族。数据门控随 R57 与剧本域；优先于嵌入 Excalidraw 组件。

### X16 cargo-nextest 与 cargo-deny（nextest-rs/nextest 3.4k★；EmbarkStudios/cargo-deny 2.5k★；均 Apache-2.0）——证据 A（官方文档）

- 核心机制：nextest——失败可重试（「The default configuration… tests are never retried」）、`slow-timeout`、`fail-fast` 配置，按测试进程隔离（机制细节 B）。cargo-deny 四类检查：advisories「Checks advisory databases for crates with security vulnerabilities, or that have been marked as Unmaintained, or which have been yanked」、licenses、bans（「specific crates in your graph, as well as duplicates」）、sources。
- 判定：**改造采 → R71**。nextest 的每测试超时与进程隔离，正对本仓「尸挂、假红」那一族（898、1670 号）；cargo-deny 的 advisories 含 yanked，正是 1703、1704 号出口挂着的「cargo-audit yanked 核验挂死」的替换件；bans 让依赖表里的同树多版本变成门禁可见项。

### X17 OpenTelemetry GenAI 语义约定（open-telemetry/semantic-conventions 696★；opentelemetry-rust 2.8k★；Apache-2.0）——证据 A（规范仓原文）

- 事实：GenAI 约定已迁到独立仓 semantic-conventions-genai，文档「Status: Development」；属性 `gen_ai.provider.name`（Required 或 Conditionally Required）、`gen_ai.request.model`；服务端指标 `gen_ai.server.time_to_first_token`、`gen_ai.server.time_per_output_token`。token 用量的上报形态本轮未逐字核。
- 判定：**改造采（命名，不采 SDK）**。R55 用量账本与运行遥测若扩列（缓存 token、首 token 延迟），属性名向它对齐，将来接任何后端都免映射。SDK 不引入。沿 v11「上下文构成遥测」的观察触发。

### X18 Loro 与 diamond-types（loro-dev/loro 6.3k★ MIT；josephg/diamond-types 1.9k★）——证据 A

- 核心机制：Loro 是「CRDTs library that makes building local-first and collaborative apps easier」，可用于 Rust、JS（经 WASM）与 Swift；「Fast Time Travel Through History」；「Shallow Snapshot… Works like Git Shallow Clone」。
- 判定：**不采**（沿 06 文档与 v8 E5 的裁定）。纯文本正典、章版本快照与 R61 撤销日志已覆盖单人场景；触发条件是同一章多设备并发编辑成真。

### X19 Harper（Automattic/harper，开源 18k★，Apache-2.0，Rust）——证据 A（README + registry）

- 核心机制：「Offline, privacy-first grammar checker」；「Harper currently only supports English, but the core is extensible to support other languages」；crate `harper-core` 3.2.0，WASM 包 `harper.js` 3.2.0。
- 判定：**改造采（英文面，先做评估）**。v11 O 类只看了 vale 与 LanguageTool（Go、Java 运行时，均不采）；Harper 是 Rust 原生、可嵌入，WASM 可供 Node 腿——英文书的本地语法与拼写检查第一次有了双端对称的低成本路径。触发为英文书用户反馈；先评估准确率与耗时。

### X20 rust-analyzer（rust-lang/rust-analyzer，开源 17k★，Apache-2.0）——证据 A（元数据）/ C（机制）

- 本仓在位情况：引擎是单 crate 20.6 万行，外加 83 个集成测试二进制（`engine-rs/tests/*.rs`）。
- 判定：**观察（先测量）**。多 crate 分层对增量编译与测试链接的影响没有测过，全链门禁当前约 8 分钟（1700 号记录），没有痛感证据。触发为门禁时长成为轮次瓶颈，届时先测量再决定。

## §汇总表

| 类 | 款数 | 采 | 改造采 | 已对齐 | 不采 | 观察 | 立项去向 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| W Web 工程 | 20 | 4 | 9 | 2 | 3 | 2 | R68（W9、W10）、R69（W7、W19）、R71（W13）、R72（W6）、R73（W5）、R74（W17）、R77（W12） |
| X 高星开源 | 20 | 0 | 10 | 4 | 2 | 4 | R71（X16）、R72（X14）、R78（X1）；其余进观察清单 |

> 40 款的净产出：产品依赖新增候选三个——`tauri-plugin-opener`（W19，R69）、`pinyin-pro`（W17，R74）、AutoCorrect（W14 所引的深化一 U19，R75）；开发与测试面新增四个——schemars（W9，feature 门控）、cargo-nextest、cargo-deny（X16）、oxlint（W13）。没有一项要求改变既定架构裁定。本篇最重要的四条事实都是「在位但没接线」：ts-rs 的 187 个导出零消费（W10）、原生 `EventSource` 不带回放（W8）、Tauri 的三类网页行为处理器一个都没注册（W7、W19）、TS 面没有 linter（W13）。
