# 对标调研 v14 深化二：四类各二十款画像（AA Web 相关工程 / AB 高星开源项目）

> 日期：2026-11-30 ｜ 主文档：[对标调研分析与改进规划_v14](对标调研分析与改进规划_v14.md) ｜ 姊妹篇：[深化一（Y 相关开源 / Z 商业案例）](对标调研v14深化一_四类各二十款画像_相关开源与商业案例.md)。
> 字段与证据分级沿 [v13 深化二](对标调研v13深化二_四类各二十款画像_Web工程与高星开源.md)。星数、许可证、最近推送、归档状态均为 2026-11-30 匿名 GitHub API 实查；「许可证接口未判定」表示接口没有返回标准标识，文档里不猜。
> 本类的取证手法沿 v12、v13：规范与官方文档抓原文后本地检索；Rust 库的事实按**本机锁定版本**的源码读（reqwest 0.12.28）；迁移类事实读变更日志原文（axum）。

## AA. Web 相关工程（20 款）

### AA1 WHATWG HTML 标准「Server-Sent Events」一节——证据 A（规范原文）

- 核心条文：连接对象的「last event ID string. This must initially be the empty string」；规范另有专节「The `Last-Event-ID` header」；「Clients will reconnect if the connection is closed; a client can be told to stop reconnecting using the HTTP 204 No Content response code.」
- 本仓在位情况：两腿的事件帧都不写 `id:` 与 `retry:` 字段（Rust 腿 `engine-rs/src/server/sse.rs:140/145/149` 只设事件名与数据；TS 腿 `packages/studio/src/api/server.ts` 五处 `streamSSE` 同样不写）。
- 判定：**改造采（序号与续传语义）→ R93**。规范把「重连时带最后收到的事件号」定为浏览器行为；服务端不给号，这条通路就是空的。

### AA2 eventsource-parser（rexxars/eventsource-parser，开源 526★，MIT）——证据 A（README）

- 核心机制：给基于 `fetch` 的自建事件流客户端用的解析器；「Use `onId` if you need to track event IDs for reconnection. The parser calls it once when a blank line ends a block containing a valid `id` field」；另有 `retry` 字段回调。
- 判定：**不采**。本仓网页侧用的是原生 `EventSource`，解析在浏览器里完成；它印证了同一件事——`id` 字段是续传的唯一载体。

### AA3 @microsoft/fetch-event-source（Azure/fetch-event-source，开源 2,892★，MIT；2026-02 后无推送）——证据 A（README）

- 核心机制：用 `fetch` 重实现事件流消费，支持 POST、自定义请求头与请求体、`AbortSignal`。README 直言原生接口的短板：「If the connection is cut, you don't have any control over the retry strategy: the browser will silently retry for you a few times and then stop, which is not good enough for any sort of robust application.」
- 判定：**观察**。触发条件：事件流需要自定义请求头或可控重试策略时再评估；当前的原生 `EventSource` 加「连接即发快照」够用。

### AA4 tower（tower-rs/tower，开源 4,399★，MIT）——证据 B

- 定位：Rust 网络服务的中间件库，是 axum 的底层依赖；重试、超时、限流、过载保护各是一个子模块（B 级，模块清单在文档页，本轮未核原文）。
- 判定：**观察**。R79 的 Rust 腿若发现「手写信号量不够用」再回到它；现在不引入。

### AA5 governor（boinkor-net/governor，开源 945★，MIT；仓库自 antifuchs 迁入）——证据 A（文档摘要）

- 核心机制：文档首页自述「governor - a rate-limiting library for rust.」「It implements the Generic Cell Rate Algorithm」，提供可替换的时钟源；拒绝结果带「需等到何时」的时间点（`NotUntil`）。
- 判定：**观察**。R79 要的是「同一服务在途请求数上限」（并发数，不是速率），信号量更贴切；按分钟计的配额型限制才用得上它。

### AA6 backon（Xuanwo/backon，开源 1,074★，Apache-2.0）——证据 A（README）

- 核心机制：「Use built-in backoff strategies (exponential, constant) or define custom ones. Also supports dynamic backoff, such as using the HTTP `Retry-After` header.」；「Works everywhere Rust does, including `wasm` & `no_std`」。
- 本仓在位情况：429 判为瞬态（`engine-rs/src/llm/provider.rs:178`），但不读 `Retry-After`，退避为手写（v13 R79）。
- 判定：**改造采（Retry-After 驱动的动态退避）→ R79（Rust 腿选型）**。

### AA7 tokio 的信号量、`select!` 与 tokio-util 取消令牌（tokio-rs/tokio，开源 33,833★，MIT）——证据 A（源码注释、官方教程、文档）

- 核心机制：`semaphore.rs` 首注释「Counting semaphore performing asynchronous permit acquisition. A semaphore maintains a set of permits. Permits are used to synchronize access to a shared resource.」；官方教程「In asynchronous Rust, cancellation is performed by dropping a future.」「The `select!` macro randomly picks branches to check first for readiness.」；取消令牌「A token which can be used to signal a cancellation request to one or more tasks.」，守卫「will cancel this token (and all its children) on drop unless disarmed」。
- 本仓在位情况：在途取消已对齐（`engine-rs/src/interaction/agent_loop.rs:229-240` 用 `select!` 丢弃在飞调用），但取消旗标靠 50 毫秒轮询（`:221-228`）；全树无信号量与取消令牌。
- 判定：**改造采 → R79**。信号量做每服务在途上限（许可随 future 被丢弃而释放，取消即让出名额）；令牌替代轮询。

### AA8 p-limit（sindresorhus/p-limit，开源 2,948★，MIT）——证据 A（README）

- 核心机制：「Run multiple promise-returning & async functions with limited concurrency *Works in Node.js and browsers.*」，并发下限 1。
- 判定：**改造采 → R79（TS 腿最小实现）**。二十行量级；比引入队列库更符合本仓「依赖新增从严」的口径。

### AA9 p-queue（sindresorhus/p-queue，开源 4,308★，MIT）——证据 A（README）

- 核心机制：「Promise queue with concurrency control」；功能清单「Concurrency limit - Priorities - Rate limiting - Timeouts - Cancellation with `AbortSignal` - Events - Zero dependencies」。
- 判定：**改造采 → R79（TS 腿完整形态）**。若 R79 需要「排队不计入请求预算」（v13 风险表的口径）与优先级，它的 `timeout` 与 `priority` 正对应。

### AA10 fast-redact（davidmarkclements/fast-redact，开源 338★，MIT；npm 包 fast-redact 3.5.0）——证据 A（README）

- 核心机制：「very fast object redaction」，按路径列表把对象序列化成脱敏后的字符串；仓库现登记在作者个人名下，pinojs 组织下的同名仓库已不可见。
- 判定：**改造采（路径式脱敏的形态）→ R92**。本仓脱敏对象是「错误串」而不是对象，TS 腿写一个纯函数即可，不引入依赖。

### AA11 chokidar（paulmillr/chokidar，开源 12,279★，MIT）——证据 A（README）

- 核心机制：「Raw `fs.watch` / `fs.watchFile` are useless: `fs.watch` reports many changes as an non-transparent `rename`, can fire twice for one change, and recursive watching differs across platforms. Chokidar normalizes all of that」。
- 本仓在位情况：TS 腿无任何文件监听（`fs.watch` 零命中）。
- 判定：**观察**。Node 回退腿需要外部修改检测时再用；它与 Y17（Rust 的 notify）是同一件事的两条腿。

### AA12 zustand 的 persist 中间件（pmndrs/zustand，开源 59,073★，MIT）——证据 A（README）

- 核心机制：「Persist middleware You can persist your store's data using any kind of storage.」
- 判定：**改造采 → R91**。本仓状态库就是 zustand；「编辑会话状态」（当前书、章、光标、是否在编辑）用 persist 中间件落盘是最省事的路径。

### AA13 Dexie.js（dexie/Dexie.js，开源 14,693★，Apache-2.0）——证据 A（定位）/ 未核（持久化语义）

- 核心机制：「Dexie.js is a wrapper library for indexedDB - the standard database in the browser.」IndexedDB 的持久化与崩溃语义本轮未核到原文，不作依据。
- 判定：**改造采 → R91**。草稿正文可达几十万字，超出 `localStorage` 的容量量级；IndexedDB 是网页侧合适的落点，Dexie 是它的薄封装。

### AA14 页面生命周期：pagehide 与 beforeunload（MDN）——证据 A（MDN）

- 核心事实：MDN 对 `pagehide` 的说明里写明它「is not reliably fired by browsers, especially on mobile」，并举例某些场景完全不触发。
- 判定：**改造采 → R91**。结论是反着的：不能依赖网页侧的离开事件做最后一刻的落盘；退出前的落盘必须由壳侧驱动（见 AB1）。

### AA15 Storage API 的 navigator.storage.persist()（MDN）——证据 A（MDN）

- 核心事实：「requests permission to use persistent storage, and returns a Promise that resolves to true if permission is granted and bucket mode is persistent, and false otherwise. The browser may or may not honor the request」。
- 判定：**改造采 → R91**。草稿落 IndexedDB 之后要申请持久化，否则磁盘紧张时浏览器可以先清掉它。

### AA16 W3C Input Events（Level 2）与 execCommand——证据 A（规范文本、MDN）

- 核心事实：规范的输入类型里有「`"historyUndo"`、`"historyRedo"`」；「all `beforeinput` events apart from those being emited within an IME composition process are cancelable」。MDN：`execCommand()` 已标 Deprecated，但「modifications performed by `execCommand()` preserve the undo buffer (edit history). For these use cases, you can still use this method, but test to ensure cross-browser compatibility」。
- 本仓在位情况：章编辑器是受控的原生文本域；程序化改写正文（整章接受修订）会重置撤销栈；`execCommand`、`beforeinput`、`insertText` 全树零命中。
- 判定：**改造采 → R83 增补**。逐块采纳（R83）会让「程序化改写正文」从偶发变成高频：每次采纳都必须可撤销，且要避开输入法组合态。

### AA17 Window.reportError()（MDN）——证据 A（MDN）

- 核心事实：「The `reportError()` method of the Window interface may be used to report errors to the console or event handlers of global scopes, emulating an uncaught JavaScript exception.」
- 判定：**改造采 → R94**。渲染进程里「捕获了但不该吞」的错误用它统一上抛，全局钩子只需挂一处。

### AA18 axum 0.8 迁移面（tokio-rs/axum，开源 28,042★，MIT）——证据 A（变更日志原文）

- 核心变更（`axum/CHANGELOG.md` 0.8.0 段）：「Upgrade matchit to 0.8, changing the path parameter syntax from `/:single` and `/*many`」；「Move `Host` extractor to `axum-extra`」；「Remove `OptionalFromRequestParts` impl for `Query`」；「`Option<Path<T>>` no longer swallows all error conditions」；「Require `Sync` for all handlers and services added to `Router`」。
- 本仓在位情况：锁定 0.7.9；带冒号参数的路由去重后 11 条；`async_trait` 在服务目录 5 处；`Host` 提取器 0 处。
- 判定：**改造采（迁移清单）→ R77 增补**。规模小，但路由 parity 守卫（`scripts/check-routes.mjs`）解析的正是路由字符串，改语法必须同步改正则。

### AA19 tracing-subscriber 与 tracing-appender（tokio-rs/tracing 仓库，开源 7,060★，MIT）——证据 A（README）

- 核心机制：订阅者由可叠加的层组成（`Layer`、`env-filter`、`registry`、`fmt`）；`tracing-appender` 提供「rolling」按时间轮转与「non-blocking」异步写入。
- 本仓在位情况：R70（1707 号）没用 appender 的轮转器，理由是它只有按日轮转、没有大小上限与保留期，于是自写了滚动文件（`engine-rs/src/utils/diag_log.rs:14-16`）；引擎日志的脱敏靠「调用面纪律」加哨兵测试，通道内没有脱敏层。
- 判定：**改造采（在层上做脱敏）→ R92**。字段访问器这一层能同时服务文本与 JSON 两种输出格式。

### AA20 secrecy（secrecy 0.10.3，仓库在 iqlusioninc/crates 总仓的子目录）——证据 A（README）

- 核心机制：「the `SecretBox<T>` type for wrapping another value in a "secret cell" which attempts to limit exposure (only available through a special `ExposeSecret` trait)」。
- 判定：**观察**。R92 的可选件：若后续要堵「密钥被顺手格式化进日志」的类型面再评估；当前缺口在错误串，不在类型。

## AB. 高星开源项目（20 款）

### AB1 Electron（electron/electron，开源 124,196★，MIT）——证据 A（文档原文）

- 核心机制：窗口的 `close` 事件「It's emitted before the `beforeunload` and `unload` event of the DOM. Calling `event.preventDefault()` will cancel the close.」；应用的 `before-quit` 事件「Calling `event.preventDefault()` will prevent the default behavior, which is terminating the application.」
- 本仓在位情况：壳的关窗已拦截（`src-tauri/src/main.rs:432-441`，拦截后隐藏窗口）；但托盘「退出」走 `app.exit(0)`（`src-tauri/src/lifecycle.rs:388-411`），渲染进程没有机会落盘。
- 判定：**改造采（可取消的退出协议）→ R91**。退出前先通知渲染进程、等草稿落盘的确认（带超时），再真正退出。库本身不采（壳已选 Tauri）。

### AB2 Notepad++（notepad-plus-plus/notepad-plus-plus，开源 30,009★，GPL-3.0）——证据 A（用户手册）

- 核心机制：「This will auto-save your changed file once every N seconds to the listed directory … auto-saving will not happen for a given file if that file has not been changed during that interval」；手册另设「重要提示」一栏：「Notepad++ will allow you to exit with unsaved changes without asking you to save, and unless an error occurs, the next time you run Notepad++, your unsaved changes will still be there」。
- 判定：**改造采（快照模型）→ R91**。三件事它都给了定型：只存改动过的文件、按秒计的周期、退出不追问而靠快照恢复。

### AB3 Vim（vim/vim，开源 41,321★，Vim License）——证据 A（参考手册）

- 核心机制：持久撤销——「By setting the 'undofile' option, Vim will automatically save your undo history when you write a file and restore undo history when you edit the file again」；崩溃恢复——「Your computer crashes. DON'T PANIC! You can recover most of your changes from the [swap file]」。
- 判定：**改造采 → R91、R83**。保存之后撤销历史还在，是本仓「存档即终局」之外可以借的体验；交换文件对应 R91 的草稿。

### AB4 GNU Emacs（emacs-mirror/emacs，镜像仓库开源 5,262★，GPL-3.0）——证据 A（手册）

- 核心机制：「If you want auto-saving to be done in the visited file rather than in a separate auto-save file, enable the global minor mode `auto-save-visited-mode`. In this mode, auto-saving is identical to explicit saving.」
- 判定：**改造采（两种模型并存）→ R91**。「存到文件本身」与「存到旁边的自动保存文件」是两种模型；写作软件更适合后者（不污染章版本），但选择权给用户。

### AB5 Anki（ankitects/anki，开源 33,111★，AGPL-3.0）——证据 A（手册）

- 核心机制：「When you run Tools>Check Database, you will receive a message if Anki detects the file has been corrupted. The best way to recover from this is to restore from the most recent automatic backup, but if your backup is too old, then you can attempt to repair the corruption instead.」
- 判定：**改造采（自检与恢复的次序）→ R95**。检查、从备份恢复、最后才是修复——这个次序与本仓的数据面现状正好相反（现在打开失败只有一条原始错误串）。

### AB6 Logseq（logseq/logseq，开源 45,749★，AGPL-3.0）——证据 A（README）

- 核心机制：「The Database version (DB version) of Logseq introduces DB graphs」；「The DB version also has a new sync approach, RTC (Real Time Collaboration)! You can use it to sync graphs between multiple devices」。
- 判定：**观察**。一个纯文本笔记产品把真源迁到 SQLite，与本仓「纯文本真源、SQLite 做派生」的方向相反；多设备同步立项时参考它的迁移说明。

### AB7 AppFlowy（AppFlowy-IO/AppFlowy，开源 79,755★，AGPL-3.0）——证据 A（技术栈）/ B（存储）

- 定位：Rust 加 Flutter 的本地优先笔记产品（README「Built With - Flutter - Rust」）；以 SQLite 为本地库、带同步与加密为 B 级。
- 判定：**观察**（多设备同步）。产品形态与本仓差异大，不在功能上对标。

### AB8 Zotero（zotero/zotero，开源 16,078★，许可证接口未判定）——证据 A（官方文档）

- 核心机制：「`zotero.sqlite.bak` and `zotero.sqlite.1.bak` — automatic backups of `zotero.sqlite`, made at most once a day by default. On most Mac systems, backups are cloned files (APFS copy-on-write) that don't take up additional disk space」；并提醒自动备份不等于真正的备份。
- 判定：**改造采（滚动库备份）→ R95**。每天至多一份、保留两份——比「每次备份留一串快照」克制得多，适合数据库文件。

### AB9 React 19 的根选项（react/react，开源 252,936★，MIT）——证据 A（文档原文）

- 核心机制：`createRoot` 可传三个回调——`onCaughtError`「Callback called when React catches an error in an Error Boundary」、`onUncaughtError`、`onRecoverableError`「Callback called when React automatically recovers from errors」，均带含 `componentStack` 的 `errorInfo`。
- 本仓在位情况：根上挂了错误边界（`packages/studio/src/main.tsx:12-14`），边界内只 `console.error`（`components/ErrorBoundary.tsx:27`）；三个根选项零使用；全局的 `error` 与 `unhandledrejection` 监听零命中；发布形态下没有开发工具可看控制台。
- 判定：**改造采 → R94**。三处入口收拢到一个上报函数。

### AB10 reqwest（seanmonstar/reqwest，开源 11,995★，Apache-2.0）——证据 A（本机锁定版 0.12.28 源码）

- 核心事实：`Error` 的文档注释——「Errors may include the full URL used to make the `Request`. If the URL contains sensitive information (e.g. an API key as a query parameter), be sure to remove it (`without_url`)」；显示实现末尾写「` for url ({url})`」。
- 本仓在位情况：Gemini 封面生成把密钥拼进查询串，发送失败时直接格式化错误串（`engine-rs/src/llm/cover.rs:390-403`）。
- 判定：**改造采 → R92**。库本身在用；缺的是照它的文档做。

### AB11 rusqlite（rusqlite/rusqlite，开源 4,552★，MIT）——证据 A（README）

- 核心机制：特性清单里「`backup` … allows use of SQLite's online backup API」。
- 判定：**改造采 → R95（Rust 腿）**。本仓已依赖 rusqlite（捆绑版），只差开一个特性。

### AB12 Node.js 的 node:sqlite（nodejs/node，开源 124,030★）——证据 A（主干文档）

- 核心事实：模块标注「Stability: 2 - Stable」，引入于 v22.5.0；`sqlite.backup(sourceDb, path[, options])` 的版本注记为 v23.8.0 与 v22.16.0。
- 判定：**改造采 → R95（TS 腿）**；同时给 v13 的勘误四补一条事实：`.nvmrc` 声明的 22 只有在 22.16 及以上才带备份接口，R77 评估运行时版本时要看这一行。

### AB13 Jujutsu（jj-vcs/jj，开源 32,693★，Apache-2.0；仓库自 martinvonz 迁入）——证据 A（README）

- 核心机制：「**Operation log & undo**: Jujutsu records every operation that is performed on the repository, from commits, to pulls, to pushes … And because everything is recorded, you can undo that mistake you just made with ease.」
- 判定：**改造采（操作日志即撤销面）→ R87**。本仓结构操作日志（R61）与互动叙事回合检查点已有；R87 的聊天轮次检查点按同样的思路做——每一轮记一条可回退的操作记录，而不是另造一套。

### AB14 delta（dandavison/delta，开源 32,928★，MIT）——证据 A（README）

- 核心机制：功能清单——「Word-level diff highlighting」「Side-by-side view with line-wrapping」「Line numbering」「`n` and `N` keybindings to move between files in large diffs」。
- 判定：**改造采（逐块导航）→ R83**。中文没有词边界，「词级」在本仓落成「句内字符级」高亮；「跳到上一块、下一块」是逐块采纳的键盘主线。

### AB15 difftastic（Wilfred/difftastic，开源 26,292★，MIT）——证据 A（README）

- 核心机制：「Difftastic is a structural diff tool that compares files based on their syntax.」
- 判定：**改造采（思路）→ R83**。中文小说一段就是一行，行级差异会把整段标成改动；本仓的「结构」是句号与段落——按句切块、按段分组。

### AB16 DB Browser for SQLite（sqlitebrowser/sqlitebrowser，开源 24,846★，许可证接口未判定）——证据 B

- 定位：图形化的数据库浏览与编辑工具；README 以徽章为主，功能在维基（B 级）。
- 判定：**不采**（不进产品）。维护指南把它与 Y14 并列为手工排障工具。

### AB17 cargo-about（EmbarkStudios/cargo-about，开源 808★，Apache-2.0）——证据 A（README）

- 核心机制：「Cargo plugin for generating a license listing for all dependencies of a crate」，按模板生成清单页。
- 判定：**改造采 → R78 增补**。v12 R78 记的「无第三方许可证清单」由它补齐；与 cargo-auditable 的物料清单（v13 增补）是发版物料的两半。

### AB18 insta（mitsuhiko/insta，开源 2,992★，Apache-2.0）——证据 A（定位）/ B（审阅工作流）

- 定位：「insta: a snapshot testing library for Rust」。它的「待审快照」工作流（新快照先落为待审文件，人工过目后接受）为 B 级，本轮未核到原文。
- 判定：**观察**。本仓的 golden 目标是自建的「两腿同值」比对，不含人工审阅环节；R86 的视觉回归基线若要做「重取基线须过目」，可参考它。

### AB19 tracing（tokio-rs/tracing，开源 7,060★，MIT）——证据 A（README）

- 定位：「a framework for instrumenting Rust programs to collect structured, event-based diagnostic information」；不依赖 tokio 运行时。
- 本仓在位情况：引擎与壳都在用（宏 59 处与 88 处）；引擎的订阅者在 1707 号接上，壳仍没有。
- 判定：**已对齐（在用）**。壳的缺口归 R94。

### AB20 GitButler（gitbutlerapp/gitbutler，开源 22,054★，许可证接口未判定）——证据 A（README）

- 核心机制：「**Undo Timeline** - Logs all operations and changes and allows you to easily undo or revert any operation」；卖点是「unlimited undo」。基于 Tauri 一节为 B 级（README 未载）。
- 判定：**改造采（撤销时间线界面）→ R87**。与 AB13 是同一个模型的产品化形态；R61 已有的操作日志可以直接喂给这样一个时间线。

## 汇总表

| 类 | 采 | 改造采 | 已对齐 | 不采 | 观察 | 合计 |
| --- | --- | --- | --- | --- | --- | --- |
| AA Web 工程 | 0 | 14 | 0 | 1 | 5 | 20 |
| AB 高星开源 | 0 | 15 | 1 | 1 | 3 | 20 |

- AA 改造采 14：AA1、AA6、AA7、AA8、AA9、AA10、AA12、AA13、AA14、AA15、AA16、AA17、AA18、AA19；不采 1：AA2；观察 5：AA3、AA4、AA5、AA11、AA20。
- AB 改造采 15：AB1、AB2、AB3、AB4、AB5、AB8、AB9、AB10、AB11、AB12、AB13、AB14、AB15、AB17、AB20；已对齐 1：AB19；不采 1：AB16；观察 3：AB6、AB7、AB18。

## 证据分级小结（本篇）

- **A 级**：AA1、AA2、AA3、AA5、AA6、AA7、AA8、AA9、AA10、AA11、AA12、AA13（定位）、AA14、AA15、AA16、AA17、AA18、AA19、AA20；AB1、AB2、AB3、AB4、AB5、AB6、AB7（技术栈）、AB8、AB9、AB10、AB11、AB12、AB13、AB14、AB15、AB17、AB18（定位）、AB19、AB20。
- **B 级**：AA4；AB7（存储）、AB16、AB18（工作流）、AB20（Tauri）；AA13 的持久化语义未核，不作依据。
