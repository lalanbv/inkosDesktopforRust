# 对标调研 v13 深化二：四类各二十款画像（W Web 相关工程 / X 高星开源项目）

> 日期：2026-11-28 ｜ 主文档：[对标调研分析与改进规划_v13](对标调研分析与改进规划_v13.md) ｜ 姊妹篇：[深化一（U 相关开源 / V 商业案例）](对标调研v13深化一_四类各二十款画像_相关开源与商业案例.md)。
> 证据分级沿 [v12 深化一](对标调研v12深化一_四类各二十款画像_相关开源与商业案例.md)。「本仓在位情况」一栏的数据来自本仓依赖清单、源码检索与按锁定版本读取的 Tauri 与 wry 源码，均为 A 级。
> W 类的取材面向 v12 没碰过的面：服务端调用层的限流与重试、导入解码、前端性能预算与视觉回归、浏览器扩展与插件运行时；X 类面向验证工具链、供应链、崩溃诊断、声音与多模态、加密与同步。

## W. Web 相关工程（20 款）

### W1 TanStack Query（TanStack/query，开源 50.7k★，MIT）——证据 A

- 核心机制：「An async state management library built to simplify fetching, caching, synchronizing, and updating server state.」
- 本仓在位情况：Studio 的请求经 `fetchJson` 与 `postApi` 两个封装（`packages/studio/src/hooks/use-api.ts:121`、`:214`），由 33 个文件调用；状态层是 zustand，没有服务端状态库。
- 判定：**观察**。集中封装已经是引入缓存层的前置条件，但七万七千行界面一次性迁移的代价高于收益；触发条件是出现「列表不随写操作刷新」一类缺陷成族。

### W2 TanStack Virtual 与 TanStack Table（开源 7.2k★ / 28.6k★，MIT）——证据 A

- 核心机制：表是「A headless table library for building powerful datagrids with full control over markup, styles, and behavior」，「Lightweight, virtualizable & server‑side friendly」。
- 本仓在位情况：章列表全量渲染（`packages/studio/src/pages/BookDetail.tsx:1254`），未测量。
- 判定：**观察**（先测量）。超过千章的书才可能需要虚拟化；表头的排序、筛选、分组是「多视图」观察项的一部分。

### W3 dnd-kit（clauderic/dnd-kit，开源 17.8k★，MIT）——证据 A

- 核心机制：「Built-in support for multiple input methods: Pointer, mouse, touch and keyboard sensors.」；「Keyboard support, sensible default aria attributes, customizable screen reader instructions and live regions built-in.」；Sortable 预设。
- 本仓在位情况：章列表重排用 HTML5 拖放（`BookDetail.tsx:1259-1262`）。按锁定版本的源码注释，**Windows 上要在前端用 HTML5 拖放，必须关闭壳的拖放处理器**（`dragDropEnabled`），而本仓 `src-tauri/tauri.conf.json` 未设该项（默认开启）。macOS 是否同样受限，注释未提。
- 判定：**改造采 → R69 增补**。两条路：改一行配置关闭壳的拖放处理器（本仓壳侧没有文件拖放需求，零代价），或换成指针事件实现（顺带得到键盘与触屏可达）。

### W4 MSW（mswjs/msw，开源 18.4k★，MIT）——证据 A

- 核心机制：在请求拦截层模拟接口，「Keep your application's code and tests unaware of whether something is mocked or not」；浏览器里走 Service Worker。
- 本仓在位情况：界面测试用手写替身（检索计数 `fetchJsonMock(` 40 处）。
- 判定：**观察**（R86 的第二步）。未登记的请求即报错的严格模式，正好对「界面调了两腿都没有的端点」这类问题。

### W5 Comlink（GoogleChromeLabs/comlink，开源 12.8k★，Apache-2.0）——证据 A

- 核心机制：「Comlink makes WebWorkers enjoyable. Comlink is a tiny library (1.1kB)」，是 `postMessage` 之上的 RPC；README 的理由是「The UI thread ought to be for UI work」。
- 本仓在位情况：Web Worker 零使用。
- 判定：**观察**。R74 的拼音索引、R83 的差异计算都可下放到 Worker；等这两项落地时再评估。

### W6 size-limit（ai/size-limit，开源 7.1k★，MIT）——证据 A

- 核心机制：「Size Limit is a performance budget tool for JavaScript. It checks every commit on CI, calculates the real cost of your JS for end-users and throws an error if the cost exceeds the limit.」
- 本仓在位情况：界面产物随包烤入（内存有「不可摇树的导入把服务端代码卷进界面包」的先例）。
- 判定：**改造采 → R86 增补**。本地脚本形态，预算只许下降。

### W7 Playwright 截图断言（Playwright 在仓内，1.65 版）——证据 A（官方文档）

- 核心机制：首次运行生成基线；颜色阈值默认 0.2；用 `npx playwright test --update-snapshots` 更新；基线名含浏览器与平台，因为「Screenshots differ between browsers and platforms due to different rendering, fonts and more」。
- 本仓在位情况：端到端测试 37 条、`screenshot: "only-on-failure"`，没有基线断言。
- 判定：**改造采 → R86**。只在 macOS 一台机器上建基线，遮罩易变区域。

### W8 odiff 与 Lost Pixel（开源 3.3k★；后者 1.7k★ 已于 2026-04 归档）——证据 A

- 判定：**不采**。像素比较用测试框架自带的即可；独立工具多一道安装面。

### W9 react-scan 与 React Compiler（开源 21.9k★，MIT；编译器 1.0 于 2025-10-07 发布，B）——证据 A / B

- 核心机制：「React Scan automatically detects performance issues in your React app.」「Highlights exactly the components you need to optimize」，可挂 `onRender` 钩子；编译器在构建期自动插入细粒度记忆化，经 `@vitejs/plugin-react` 的 Babel 插件接入，另有 `react-compiler-healthcheck` 预检。
- 本仓在位情况：React 19.3，没有用编译器，也没有渲染计数工具。
- 判定：**改造采 → R86 增补**。先跑健康检查，再在关键流程上数重渲染。

### W10 react-hook-form（开源 44.9k★，MIT）——证据 A

- 核心机制：「Embraces native HTML form validation」；「Small size and no dependencies」；支持 Zod 等校验器接入。
- 本仓在位情况：表单是手写状态；R68 落地后，表单校验可与后端共用同一份 schema。
- 判定：**观察**。等 R68 之后再评估，避免表单校验先长出第二套口径。

### W11 Temporal（tc39/proposal-temporal，开源 3.7k★）——证据 A

- 事实（README）：已到 Stage 4；Firefox 139（2025-05-27）、Chrome 144（2026-01-13）、Node 26（2026-05-05）已出货；Safari 一栏只列了问题链接，未记出货。
- 本仓在位情况：Node 声明版本 22（`.nvmrc`）；日键由消费端按本地日期分量计算（`packages/core/src/utils/writing-goal.ts:103-109`）。
- 判定：**不采**。WKWebView 与声明的 Node 版本都还没有它，而现有日键算法是纯字符串运算、已对齐。

### W12 jiff（BurntSushi/jiff，开源 3.3k★，MIT 或 Unlicense）——证据 A

- 判定：**不采**。理由同上。

### W13 encoding_rs 与 chardetng（hsivonen，开源 477★ / 132★，Apache-2.0 与多重许可）——证据 A

- 核心机制：encoding_rs 是「Encoding Standard written in Rust」，自 Firefox 56 起用于 Gecko；chardetng 是「A character encoding detector for legacy Web content」。
- 本仓在位情况：导入成书只有粘贴文本一条路（`packages/studio/src/pages/ImportManager.tsx:76-90`）；agent 读文件只认 UTF-8，失败即报「This file is not UTF-8 text or a supported image.」（`packages/core/src/agent/agent-tools.ts:3158-3161`）。
- 判定：**改造采 → R82**。网页标准里的 `TextDecoder` 本身支持 gb18030 与 big5，Rust 腿用 encoding_rs 即是同一套算法。

### W14 OpenCC（BYVoid/OpenCC，开源 10.1k★，Apache-2.0）——证据 A

- 核心机制：「high-quality conversion between Traditional Chinese, Simplified Chinese, Japanese Shinjitai, and regional wording across Mainland China, Taiwan, and Hong Kong」；用字原则是「能分則不合」；转换地区用词（如「鼠標」对「滑鼠」）。Rust 绑定 `opencc-rs` 与纯 Rust 的 `opencc-fmmseg` 均已发布，网页侧有 `opencc-js`。
- 本仓在位情况：繁体只作为翻译目标语种出现，没有简繁转换。
- 判定：**观察**。触发条件是繁体读者或港台平台的需求反馈。

### W15 lefthook 与 commitlint（开源 9.1k★ / 18.9k★，MIT）——证据 A

- 核心机制：「A Git hooks manager… Fast. It is written in Go. Can run commands in parallel.」；commitlint「Lint commit messages」。
- 本仓在位情况：仓内没有任何钩子配置文件，提交前检查全靠外部安全钩子。
- 判定：**观察**。R78 的提交净化守卫可以由 lefthook 承载；commitlint 与本仓「超长主题行」的提交文化冲突，不采。

### W16 Extism 与 ComponentizeJS（开源 5.8k★ BSD-3 / 403★ Apache-2.0）——证据 A

- 核心机制：Extism 是「a lightweight framework for building with WebAssembly」，「host-controlled HTTP without WASI, runtime limiters & timers」；ComponentizeJS 是「ESM -> WebAssembly Component creator, via a SpiderMonkey JS engine embedding」。
- 本仓在位情况：插件是 WASM 组件模型加接口定义文件，实际上只有 Rust 能写。
- 判定：**观察**。让插件作者用 JavaScript 写、跑在同一份接口定义上，是扩大插件生态的低成本方向。

### W17 WXT 与 Plasmo（开源 10.8k★ / 13.3k★，MIT）——证据 A

- 核心机制：WXT 自述「Next-gen framework for developing web extensions」，「Supports all browsers」，兼容 MV2 与 MV3；Plasmo 同类。
- 本仓在位情况：没有浏览器扩展形态；引擎只监听回环地址。
- 判定：**观察**。「在平台的网页编辑器里直接用本仓的检查与设定查询」是新的产品方向，需要用户提出。

### W18 Zola、Hexo 与 JSON Feed（开源 17.6k★ EUPL-1.2 与 MIT 混合 / 41.8k★ MIT / 976★ CC0）——证据 A

- 核心机制：Zola 是「A fast static site generator in a single binary with everything built-in」，自带不依赖第三方的站内搜索；Hexo 是「A fast, simple & powerful blog framework, powered by Node.js」。
- 本仓在位情况：已有 Markdown 打包导出，没有静态站与订阅源。
- 判定：**观察**。作者自建作品站与订阅源是绕开平台的发行方式，现有导出已可喂给这类生成器。

### W19 OpenRouter 模型目录与 LiteLLM 价格表（开源 64.1k★）——证据 A（接口实测）/ B（价格表许可）

- 事实：`GET /api/v1/models` 公开可访问、无需密钥，本次返回 475 个模型，字段含 `context_length`、`pricing`、`supported_parameters`、`created`、`expiration_date`；样本里有 Kimi K3.1、DeepSeek V4.1、Qwen 4 等新模型，上下文窗口多为 100 万 token 级。
- 本仓在位情况：服务商预设 44 家（`packages/core/src/llm/providers/endpoints/`），模型清单与上下文窗口手工维护，没有价格字段。
- 判定：**改造采 → R81**。目录只作开发期的对照源，不进运行时。

### W20 DOMPurify（cure53/DOMPurify，开源 17.6k★，MPL-2.0 或 Apache-2.0）——证据 A

- 核心机制：「a DOM-only, super-fast, uber-tolerant XSS sanitizer for HTML, MathML and SVG」。
- 本仓在位情况：`dangerouslySetInnerHTML` 零使用；流式文稿经 Streamdown 的硬化渲染输出。
- 判定：**已对齐**。浏览器原生的 HTML 清洗接口已陆续出货（DOMPurify README 记载），跟进观察。

## X. 高星开源项目（20 款）

### X1 CodeMirror（codemirror/dev，7.8k★；GitHub 仓库 2026-04 归档）——证据 A

- 事实：README 首行「This repository has moved to https://code.haverbeke.berlin/codemirror/dev」。
- 本仓在位情况：章编辑器是原生 `textarea`，实体高亮用覆盖层（R52）。
- 判定：**不采**（沿 v8 E 类裁定）。记一条纪律：开发仓库迁往作者 forge 之后，星数与活跃度在 GitHub 上不可见。

### X2 SQLite（sqlite/sqlite，开源 11.2k★，公有领域）——证据 A（文档与本仓）

- 核心机制：全文检索的 trigram 分词器「extends FTS5 to support substring matching in general」，并支持走索引的 GLOB 与 LIKE，但「Substrings consisting of fewer than 3 unicode characters do not match any」行；默认分词器把连续的 token 字符当成一个词，所以中文要先分词再入库；外部内容表与 3.43 起的无内容删除表。
- 本仓在位情况：Rust 腿捆绑的 SQLite 是 3.54.1（libsqlite3-sys 0.39.1）；Node 腿随运行时，本机 Node 26.13.1 同为 3.54.1。
- 判定：**已对齐 + 一条注记**。本仓的检索热路径用了 ICU 分词（`engine-rs/src/utils/local_search.rs`）；章节检索索引是否同样先分词再入库，本轮未核。

### X3 ripgrep（BurntSushi/ripgrep，开源 70.4k★，Unlicense）——证据 A

- 判定：**观察**。免索引的字面检索在「设定文件、提示词目录」这类小集合上比维护索引省心；现有检索轴未逐条核实，不立项。

### X4 ONNX Runtime 的 Rust 绑定与 fastembed（pykeio/ort 2.6k★、anush008/fastembed-rs 1.1k★，Apache-2.0）——证据 A

- 核心机制：ort 是「a Rust interface for performing hardware-accelerated inference」；fastembed 是「Rust library for generating vector embeddings, reranking locally」，内置 `bge-small-zh-v1.5`、`bge-m3` 等模型。
- 本仓在位情况：语义检索默认关闭，要用户自配嵌入服务。
- 判定：**观察**。「开箱即用的语义检索」价值明确，代价是原生运行时与模型体积；先做评估再定。

### X5 whisper.cpp（ggml-org/whisper.cpp，开源 55.6k★，MIT；Rust 绑定 whisper-rs 0.16）——证据 A

- 核心机制：「Plain C/C++ implementation without dependencies」，Apple Silicon 优先优化。
- 判定：**观察**（口述输入评估，与 U9 同门控）。

### X6 CosyVoice、GPT-SoVITS 与 IndexTTS（开源 24.6k★ Apache-2.0 / 64.3k★ MIT，现属 bilibili 组织 / 25.3k★）——证据 A

- 核心机制：Fun-CosyVoice 3.0 覆盖 9 种语言与 18 种以上汉语方言，支持拼音发音纠正；GPT-SoVITS「Input a 5-second vocal sample and experience instant text-to-speech conversion」；IndexTTS 2.5 支持中、英、日、西、阿，带情绪、语速与发音控制。
- 本仓在位情况：互动影游域有生图，没有配音。
- 判定：**观察**（角色配音，数据门控）。都是重模型，只适合接外部服务。

### X7 Wan2.2（Wan-Video/Wan2.2，开源 19.0k★，Apache-2.0）——证据 A

- 核心机制：混合专家架构；5B 的文生视频与图生视频模型出 720P；另有语音驱动视频与角色动画模型。
- 判定：**观察**（分镜生视频，数据门控）。

### X8 age 与 rage（开源 24.5k★ BSD-3 / 3.7k★ Apache-2.0；crate 0.12.1）——证据 A

- 核心机制：age 是「a simple, modern and secure file encryption tool, format, and Go library」，「small explicit keys, post-quantum support, no config options」；rage 是 Rust 实现。
- 本仓在位情况：备份是明文压缩包，密钥默认不进备份（`engine-rs/src/server/backup_routes.rs:8`）。
- 判定：**改造采 → R88**。

### X9 any-sync 与 Anytype（开源 1.8k★ MIT / 9.2k★，后者为 source-available 许可）——证据 A

- 核心机制：「an open-source protocol… enabling high-speed, peer-to-peer synchronization of encrypted communication channels」；「Seamless provider switching」。
- 判定：**观察**（多端同步沿前序）。Anytype 的许可是「Any Source Available License 1.0」，不是 OSI 开源。

### X10 Servo（servo/servo，开源 38.7k★，MPL-2.0）——证据 A

- 核心机制：「Servo is a prototype web browser engine written in the Rust」，支持 macOS、Linux、Windows、OpenHarmony 与 Android。
- 本仓在位情况：Linux 上用系统自带的 WebKitGTK。
- 判定：**观察**。自带引擎能消除各发行版内核不一致，但 README 里没有与 Tauri 集成的证据。

### X11 cargo-fuzz（rust-fuzz/cargo-fuzz，开源 1.9k★，Apache-2.0）——证据 A

- 核心机制：libFuzzer 的 cargo 子命令；需要 nightly 编译器，只在类 Unix 系统可用。
- 本仓在位情况：没有模糊测试目标（`engine-rs/Cargo.toml` 对相关依赖零命中）。
- 判定：**改造采 → R85**。

### X12 loom（tokio-rs/loom，开源 2.9k★，MIT）——证据 A

- 核心机制：「Loom is a testing tool for concurrent Rust code. It runs a test many times」，用等价类技术避免组合爆炸。
- 判定：**改造采 → R85**。

### X13 Miri（rust-lang/miri，开源 6.8k★，Apache-2.0）——证据 A

- 核心机制：「an Undefined Behavior detection tool for Rust」，可跑测试套件，检测违反安全要求的危险代码与数据竞争。
- 本仓在位情况：`unsafe` 面很小——引擎 1 处、壳 4 处。
- 判定：**改造采（低频卫生项）→ R85**。

### X14 rust-minidump 与 tokio-console（开源 518★ / 4.6k★，MIT）——证据 A

- 核心机制：minidump 库「provides type definitions, parsing, and analysis for the minidump file format」，仿 Breakpad；tokio-console 是「a diagnostics and debugging tool for asynchronous Rust programs」。
- 本仓在位情况：引擎崩溃时输出走 stderr，而壳把引擎的 stdio 置空（v12 已记）。
- 判定：**改造采 → R70 增补**。

### X15 cargo-vet（mozilla/cargo-vet，开源 1.0k★，Apache-2.0 或 MIT）——证据 A

- 核心机制：「a tool to help projects ensure that third-party Rust dependencies have been audited by a trusted entity」。
- 判定：**观察**。先落 v12 的 cargo-deny，人工审查流程等依赖变更频率上来再说。

### X16 cargo-auditable 与 CycloneDX（开源 883★ / 187★，Apache-2.0）——证据 A

- 核心机制：「Know the exact crate versions used to build your Rust executable」，做法是「embedding data about the dependency tree in JSON format into a dedicated linker section of the compiled executable」。
- 判定：**改造采 → R78 增补**。

### X17 git-cliff（orhun/git-cliff，开源 12.4k★，Apache-2.0）——证据 A

- 本仓在位情况：`CHANGELOG.md` 停在 v1.8.0，顶上是 Unreleased 段；产品版本号已是 2.0.0。
- 判定：**改造采 → R90**。

### X18 Material for MkDocs 与 VitePress（开源 27.7k★ / 18.5k★，MIT）——证据 A

- 核心机制：前者自述可在几分钟内建「searchable, customizable」的文档站；后者是「a Vue-powered static site generator… built on top of Vite」。
- 本仓在位情况：用户文档是三份 Markdown，界面语言三种（中文、英文、日文）。
- 判定：**观察**。中文站内检索要额外配分词，先不计。

### X19 Ratatui（ratatui/ratatui，开源 23.5k★，MIT）——证据 A

- 核心机制：「a Rust crate for cooking up terminal user interfaces」。
- 本仓在位情况：命令行界面是 Node 侧的 Ink。
- 判定：**观察**。触发条件是 Node 回退腿的分发成本成为痛点。

### X20 tldraw 与 n8n（开源 51.6k★ / 21.2万★，均非 OSI 许可）——证据 A

- 核心机制：tldraw 是「feature-complete infinite canvas engine」；n8n 是「Fair-code platform to build and deploy AI agents and workflows」。
- 判定：**不采**。许可有附加条款；可视化工作流引擎与「无工作流引擎」的既有裁定相抵。

## §汇总表

| 类 | 款数 | 采 | 改造采 | 已对齐 | 不采 | 观察 | 立项去向 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| W Web 工程 | 20 | 0 | 6 | 1 | 3 | 10 | R69 增补（W3）、R81（W19）、R82（W13）、R86（W6、W7、W9） |
| X 高星开源 | 20 | 0 | 7 | 1 | 2 | 10 | R70 增补（X14）、R78 增补（X16）、R85（X11–X13）、R88（X8）、R90（X17） |

> 40 款的净产出：产品依赖新增候选一个（R82 的编码探测件，Rust 腿 `encoding_rs`，网页侧用浏览器自带的 `TextDecoder`）；开发与测试面新增四个（cargo-fuzz、loom、Miri、git-cliff），另有 cargo-auditable 并入 v12 的 R78。本篇最要紧的一条是 W3：按锁定版本的源码注释，Windows 壳内的章列表拖拽重排默认不可用，而修法只是配置里的一行。
