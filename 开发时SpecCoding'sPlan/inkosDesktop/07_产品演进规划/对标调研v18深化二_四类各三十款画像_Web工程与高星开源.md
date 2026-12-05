# 对标调研 v18 深化二：四类各三十款画像（AQ Web 工程 / AR 高星开源）

> 系列归属：v18 接 v17 的 AN 之后，四组为 AO 相关开源、AP 商业案例、AQ Web 工程、AR 高星开源，各三十款。本篇是 AQ 与 AR；AO 与 AP 在 [深化一](对标调研v18深化一_四类各三十款画像_相关开源与商业案例.md)。
> 去重口径：以 v8–v17 全部画像的条目标题为准（脚本查重加人工核对）。带「原」字的五款是本轮取元数据时发现仓库已迁移，按匿名 GitHub API 跳转后的 `full_name` 记。
> 调研与核对于 2026-12-06。证据分级：A＝一手出处已核（匿名 GitHub API、README 原文、规范或备忘单原文、兼容数据发布包）；B＝自述或多源一致但未逐字核；C＝常识或推断。星数为 2026-12-06 的匿名 API 取值。
> 兼容数据取 `@mdn/browser-compat-data` 8.1.12 发布包。Safari 一列即 macOS 壳的网页视图内核，Chrome 一列即 Windows 壳的网页视图内核（常青版）。本仓最低 macOS 11.0 的内核是 Safari 14 一系，所以凡是标了较高 Safari 版本的能力，在 macOS 侧都只能做特性检测后的渐进增强。
> 本仓基线 `6001570b`（1788 号）；界面代码的检索范围是 `packages/studio/src`，并对照了 `packages/core/src`、`engine-rs/src`、`src-tauri/src`。

## AQ. Web 工程：平台能力与规范（30 款）

本组挑的是 v17 的 AM 组没有覆盖、又与本轮四个新缺口及既有 P1 项相接的网页平台能力。v12–v15 已画像的输入事件、文件系统访问、文本排印、调度器、长任务等不再重列。结论分布：已在位 5 款，进既有项增补 5 款，进维护建议 2 款，观察 10 款，不采 8 款。

### AQ1 EditContext API（W3C 草案）——证据 A（规范原文、兼容数据）

- 规范原文：「an API that allows authors to more directly participate in the text input process」。兼容数据：`EditContext()` 构造器 Safari 不支持、Chrome 121。
- 它面向自绘编辑器（画布渲染、自己管文本布局）接入输入法。本仓正文编辑用的是可编辑文本域。
- 判定：**不采**——壳的 macOS 侧不可用，也不解决现有问题。

### AQ2 `contenteditable` 的 `plaintext-only` 状态（WHATWG HTML）——证据 A（规范原文、兼容数据）

- 规范原文：「Only the element's raw text content is editable; rich formatting is disabled」。兼容数据：Safari 5.1、Chrome 51。
- 本仓在位情况：四个源码目录检索 `plaintext-only` 与 `contentEditable` 均零命中，没有启用可编辑富文本面。
- 判定：**观察**——将来批注或聊天输入框要「粘贴多行但不要富文本」时可用，现在不动。

### AQ3 文本片段地址（Scroll to Text Fragment，WICG 草案）——证据 A（规范目录、兼容数据）

- 草案目录：「Finding Ranges in a Document」「Word Boundaries」「Indicating The Text Match」。兼容数据：链接的文本片段 Safari 16.1、Chrome 80。
- 本仓在位情况：检索 `text-fragment` 零命中。
- 判定：**R103 增补**——批注的定位链接可用「滚动到正文片段」的地址形态直达原文；macOS 11 的内核不支持，所以滚动加高亮的原方案是底线，片段地址只做增强。

### AQ4 `field-sizing`（CSS 表单控件外观 1 级）——证据 A（规范目录、兼容数据）

- 规范目录：「7.1 Switching form control sizing: the field-sizing property」。兼容数据：Safari 26.2、Chrome 123。
- 判定：**观察**——聊天输入框自适应高度现在靠脚本；Windows 侧可用，macOS 侧要很新的系统，只能渐进增强。

### AQ5 `inert` 属性（WHATWG HTML 第 6.3 节）——证据 A（规范目录、兼容数据）

- 规范结构：6.3「Inert subtrees」、6.3.1「Modal dialogs and inert subtrees」、6.3.2「The inert attribute」。兼容数据：Safari 15.5、Chrome 102。
- 本仓在位情况：界面代码零使用（两处命中是无关的英文单词）。
- 判定：**进维护建议**——模态弹层打开时把背景置为 inert，键盘与读屏就不会落到弹层之外；低于 Safari 15.5 的系统自动退化为现状。

### AQ6 `dialog` 的 `closedby`（WHATWG HTML）——证据 A（规范原文、兼容数据）

- 规范属性表：「closedby — Which user actions will close the dialog」。兼容数据：Safari 27.3、Chrome 134。
- 判定：**不采**（太新）。记下用途：分别控制 Esc、点遮罩、关闭请求三类动作是否关掉对话框。

### AQ7 调用命令（`commandfor` 与 `command`，WHATWG HTML）——证据 A（规范原文、兼容数据）

- 规范属性表：「commandfor — Targets another element to be invoked」「command — Indicates to the targeted element which action to take」。兼容数据：两者均 Safari 26.2、Chrome 135。
- 判定：**不采**（太新）。价值在于少写脚本：按钮直接开合对话框与弹出层。

### AQ8 `<details name>` 互斥手风琴（WHATWG HTML）——证据 A（规范原文、兼容数据）

- 规范提醒（大意）：互斥手风琴能减少占用空间，也可能让用户为了找内容多点开好几项。兼容数据：Safari 17.2、Chrome 120。
- 判定：**观察**——设定面板可用原生实现互斥分组；低于 17.2 时各组独立展开，无害。

### AQ9 `popover="hint"`（WHATWG HTML）——证据 A（规范原文、兼容数据）

- 规范原文：「Closes other hint popovers when opened, but not other auto popovers; has light dismiss and responds to close requests」。兼容数据：Safari 27.3、Chrome 151。
- 判定：**不采**（太新）；提示气泡继续用现有组件。

### AQ10 视图转场（View Transitions）——证据 A（兼容数据）

- 兼容数据：`document.startViewTransition` Safari 18、Chrome 111。
- 判定：**观察**——书页之间切换可做淡入；低版本直接跳过。

### AQ11 `@starting-style` 与 `interpolate-size`（CSS 过渡 2 级等）——证据 A（规范目录、兼容数据）

- 规范原文：css-transitions-2 第 3.3 节「Defining before-change style: the @starting-style rule」；css-values-5 的变更记录写明 `calc-size()` 与 `interpolate-size` 已移到 css-sizing-4。兼容数据：`@starting-style` Safari 17.5、Chrome 117；`interpolate-size` Safari 仅预览版、Chrome 129。
- 判定：`@starting-style` **观察**；`interpolate-size` **不采**。

### AQ12 `@scope`（CSS 级联 6 级）——证据 A（规范原文、兼容数据）

- 规范原文：「New in this level is §3.5 Scoping Styles: the @scope rule」。兼容数据：Safari 26.4、Chrome 118。
- 判定：**不采**（太新）；样式作用域现有方案够用。

### AQ13 `:has()`（选择器 4 级）——证据 A（规范目录、兼容数据）

- 规范目录：4.5「The Relational Pseudo-class: :has()」。兼容数据：Safari 15.4、Chrome 105。
- 本仓在位情况：`packages/studio/src/components/ui/button-group.tsx:14` 已在用（组件库生成的样式）。
- 判定：**已在位**——这是现存的「最低 Safari 15.4」依赖点，只影响按钮组圆角，低版本表现略有差异，无害。

### AQ14 `color-mix()` 与 `light-dark()`（CSS 颜色 5 级）——证据 A（兼容数据）

- 兼容数据：`color-mix()` Safari 16.2、Chrome 111；`light-dark()` Safari 17.5、Chrome 123。
- 本仓在位情况：`packages/studio/src/index.css:251` 已在用 `color-mix(in oklch, …)`；`light-dark()` 零使用。
- 判定：`color-mix()` **已在位**；`light-dark()` 可选。

### AQ15 `scrollend` 事件（CSSOM View）——证据 A（规范原文、兼容数据）

- 规范原文（滚动算法）：「If the scroll position changed as a result of this call, emit the scrollend event」。兼容数据：Safari 26.2、Chrome 114。
- 判定：**观察**——阅读位置等滚动落定再保存可少算几次；低版本用防抖兜底。

### AQ16 滚动驱动动画（CSS Scroll-driven Animations 1 级）——证据 A（规范原文、兼容数据）

- 规范标题：「Scroll-driven Animations Module Level 1，Editor's Draft，2026-09-25」。兼容数据：`ScrollTimeline` Safari 26、Chrome 115。
- 判定：**观察**——阅读进度条可以零脚本；macOS 侧多数在用系统不支持。

### AQ17 `scrollbar-gutter`（CSS 溢出 3 级）——证据 A（规范目录、兼容数据）

- 规范目录：5.2「Reserving space for the scrollbar: the scrollbar-gutter property」。兼容数据：Safari 18.2、Chrome 94。
- 本仓在位情况：`packages/studio/src/pages/ChatPage.tsx:1042` 已在用 `[scrollbar-gutter:stable]`。
- 判定：**已在位**；阅读视图可同法避免滚动条出现时的横向抖动。

### AQ18 实时区属性（WAI-ARIA 1.2 的 `aria-live` 一族）——证据 A（规范原文、兼容数据）

- 规范原文：「…identify these live regions and process them: aria-live, aria-relevant, aria-atomic, and aria-busy」。兼容数据：Safari 12.1、Chrome 81。
- 本仓在位情况：`packages/studio/src/components/EngineStatusBanner.tsx:33` 用了 `aria-live="assertive"`；`role="status"` 在十余个界面文件里出现。
- 判定：**R109 增补**——流式进度、卡住提示与恢复结果用礼貌级实时区播报，断言级只留给错误。

### AQ19 WCAG 2.2（W3C 推荐标准）——证据 A（目录原文）

- 目录里可见 2.2 新增的 2.4.11「Focus Not Obscured (Minimum)」与 2.4.12「Focus Not Obscured (Enhanced)」。
- 判定：**进维护建议**——弹层与吸底工具条不得遮住焦点元素；R109 的无进展横幅出现时不能盖住正在编辑的位置。

### AQ20 长动画帧 API（Long Animation Frames API）——证据 A（规范原文、兼容数据）

- 规范标题：「Editor's Draft，2026-10-20」。兼容数据：`PerformanceLongAnimationFrameTiming` Safari 不支持、Chrome 123。
- 判定：**壳内不采**——与 v17 的长任务 API 同一结论；R94 诊断包的界面卡顿归因继续靠现有通道。

### AQ21 `requestIdleCallback`——证据 A（兼容数据）

- 兼容数据：Safari 仅预览版且需旗标、Chrome 47。本仓在位情况：零使用。
- 判定：**不采**——与调度器 API（v17 AM23）同一结论，界面侧的延后工作继续用现有的计时器让出写法。

### AQ22 媒体会话 API 与播放速率（W3C Media Session）——证据 A（规范原文、兼容数据）

- 规范接口：`setActionHandler(action, handler)`、`setPositionState(state)`、`setMicrophoneActive(active)`。兼容数据：`navigator.mediaSession` Safari 15、Chrome 73；`preservesPitch` Safari 17.2、Chrome 86。
- 本仓在位情况：`mediaSession`、`preservesPitch` 零命中（朗读尚未开工）。
- 判定：**R108 增补**——倍速用 `playbackRate` 并保音高；系统媒体键控制可选（macOS 12 起的内核才有）。

### AQ23 `crypto.randomUUID`——证据 A（兼容数据）

- 兼容数据：Safari 15.4、Chrome 92。本仓在位情况：二十个文件在用。
- 判定：**已在位**。

### AQ24 `structuredClone`——证据 A（兼容数据）

- 兼容数据：Safari 15.4、Chrome 98。本仓在位情况：Node 腿在用（`packages/core/src/agent/tool-arguments.ts:133`、`packages/core/src/agent/request-delivery.ts:216`）。
- 判定：**已在位**（服务端）。

### AQ25 迭代器帮助方法（Iterator helpers）——证据 A（兼容数据）

- 兼容数据：`Iterator.map` Safari 18.4、Chrome 122。
- 判定：**观察**——壳内最低内核不支持；服务端可用。

### AQ26 `Promise.try` 与 `Array.fromAsync`——证据 A（兼容数据）

- 兼容数据：`Promise.try` Safari 18.2、Chrome 128；`Array.fromAsync` Safari 16.4、Chrome 121。
- 判定：**观察**（同 AQ25）。

### AQ27 `RegExp.escape`——证据 A（兼容数据）

- 兼容数据：Safari 18.2、Chrome 136。本仓在位情况：零使用。
- 判定：**观察**——在此之前正则转义继续用现有写法。

### AQ28 显式资源管理（`using` 声明与 `Symbol.dispose`）——证据 A（兼容数据）

- 兼容数据：`Symbol.dispose` Safari 27.3、Chrome 125；`using` 声明 Safari 27.3、Chrome 134。
- 判定：**不采**（壳内太新）。

### AQ29 OWASP《服务端请求伪造预防备忘单》——证据 A（备忘单原文）

- 原文：验证目标地址要覆盖私有网段，「including also *localhost* and *IPv4/v6 Link-Local* addresses」；并建议「Alert when any allowlisted domain resolves to loopback, link-local, non-global, or other special-purpose addresses」。
- 本仓在位情况：入站面有主机头校验（`engine-rs/src/server/loopback_guard.rs`，v12 已核两腿同水位）；出站面已有一处同类判定——封面图抓取的 `engine-rs/src/llm/cover_origin.rs:70` 与 `:88`（IPv4 与 IPv6 的私有与保留地址判定）。
- 判定：**R111 的定线依据**——WebDAV 目标默认拒绝环回、私有与保留地址，与入站守卫同水位，判定函数复用封面图那一处。局域网 NAS 的场景与这条正面冲突，见深化三 §3.8 的决策单。

### AQ30 RFC 9110 的条件请求与 `Retry-After`（IETF 互联网标准）——证据 A（规范原文）

- 原文：`If-Match` 的求值（13.2 节）——值为 `*` 时当且仅当源站有当前表示则条件为真，否则比对实体标签列表；临时性条件下「the server SHOULD generate a Retry-After header field to indicate that it is temporary and after what time the client MAY try again」。
- 本仓在位情况：`Retry-After` 六个文件在用（R79，1726 号）；`If-Match`、`ETag` 零命中。
- 判定：**R111 增补**——远端覆盖写带 `If-Match`，网盘回 412 时转成冲突提示而不是重传；退避沿用 R79。

### 简提（不入画像）

- Sanitizer API 与 `setHTML`：Safari 不支持、Chrome 146。壳内不可用，粘贴净化继续用 DOMPurify（v13 W20）。
- `queryLocalFonts`：Safari 不支持、Chrome 103。字体选择器在壳内做不了。
- 文档画中画：Safari 不支持、Chrome 116。「助手悬浮窗」在 macOS 侧不可行。
- 唤醒锁：Safari 16.4、Chrome 84。批量写作期间防休眠可选。
- CSS 原生嵌套：Safari 17.2、Chrome 120。
- `list-style-type` 的中文数字关键字（`simp-chinese-informal` 等）：Safari 15、Chrome 45。章号的中文数字可由样式表生成；本仓章号现有写法未核，暂不立项。

### AQ 组小结

| 判定 | 数量 | 条目 |
| --- | --- | --- |
| 已在位 | 5 | AQ13 `:has()`、AQ14 `color-mix()`、AQ17 `scrollbar-gutter`、AQ23 `randomUUID`、AQ24 `structuredClone` |
| 进既有项增补 | 5 | AQ3 文本片段地址→R103、AQ18 实时区→R109、AQ22 媒体会话→R108、AQ29 伪造请求预防→R111、AQ30 条件请求→R111 |
| 进维护建议 | 2 | AQ5 `inert`、AQ19 WCAG 2.2 |
| 观察 | 10 | AQ2、AQ4、AQ8、AQ10、AQ11、AQ15、AQ16、AQ25、AQ26、AQ27 |
| 不采 | 8 | AQ1、AQ6、AQ7、AQ9、AQ12、AQ20、AQ21、AQ28 |

一句话结论：**这三十款里没有一项需要新立项**。能直接用的是三条老标准（实时区、条件请求、伪造请求预防），新能力在 macOS 侧普遍因内核版本用不上。

## AR. 高星开源：时间线、图谱、语音、中文处理、阅读与契约（30 款）

本组按本轮缺口挑主题：时间线（R105）、图与布局（R106、R107）、语音（R108）、中文处理、阅读器、接口契约。此前各轮已画像的 mermaid、React Flow、G6、Cytoscape.js、ELK、ChatTTS、Fish Speech、edge-tts、Piper、faster-whisper、dayjs、lunar-typescript、 Kokoro、CosyVoice、IndexTTS、whisper.cpp、jieba、OpenCC、pinyin-pro、Readest、Koodo Reader、Temporal、Loro、Automerge、MCP、Ink 等不再重列。

### AR1 vis-timeline（visjs/vis-timeline，开源 2,589★，许可字段未被 API 识别，2026-12 推送）——证据 A（API）/ C（能力面）

- README 目录只有安装与构建，能力面没有取到原文。
- 判定：**R105 视图层候选**——引用能力面之前须补读官方文档；许可字段未被识别，采用前先核许可证文件。

### AR2 Ante Meridiem（mark-when/antemeridiem，原 markwhen，开源 4,883★，MIT，2026-12 推送）——证据 A（API、README）

- README 原文：「`.mw` and `.md` files locally on your device and render them as interactive timelines, calendars, and resumes without requiring an account or cloud service」；同一宿主应用也供在线版复用，另有桌面打包。
- 判定：**R105 参照**——时间线是「从文本文件渲染出来的视图」，文件是唯一真源，与本仓「文件即存储」同构。仓库已改名，引用用新名。

### AR3 Timelinize（timelinize/timelinize，开源 3,721★，AGPL-3.0，2026-05 后无推送）——证据 A（API、README）

- README：四步用法（取数据、导入、探索整理、可重复导入且跳过已有数据）；有命令行与原生界面。
- 判定：**只对照**（AGPL）——把多来源的异构条目汇到一条时间线上的产品形态。它的日期模型（精确、区间、模糊）本轮没取到原文，不作依据。

### AR4 rrule（jkbrzt/rrule，原 jakubroztocil/rrule，开源 3,759★，许可字段未被 API 识别，2026-11 推送）——证据 A（README）

- README 有「Important: Use UTC dates」「Timezone Support」两节；原文：「`RRule` has no `byday` keyword. The equivalent keyword has been replaced by …」；另有一条说明起始时间 `dtstart` 的行为与 RFC 文档不同（后文未取到）。
- 判定：**R105 设计增补**——虚构历法上的「循环事件」（每隔若干年一次的宗门大比）按循环规则的子集建模（频率、间隔、次数或截止、月份），只借数据形状，不引库。它的两条坑（时区、关键字名）正好说明为什么不能直接套现实历法的库。

### AR5 d3-force（d3/d3-force，开源 2,017★，ISC，2026-12 推送）——证据 A（API）/ C（能力面）

- README 只有资源链接（文档、示例、发布）。
- 判定：**R107 增补**——力导向布局的算法层，不带渲染、体量小；渲染与算法解耦，正好满足本仓「浏览器组件不从核心桶导入」的约束。采用前读官方文档。

### AR6 Graphology（graphology/graphology，开源 1,778★，MIT，2026-12 推送）——证据 A（API、README）

- README 原文：`Graph` 对象加一套「standard library」，含图论算法与常用工具（生成器、布局、遍历），并能发出事件。
- 判定：**R107 增补**——关系图的度量层候选：按中心度找核心人物、按社区发现给阵营着色；只做度量，不做渲染。

### AR7 force-graph（vasturiano/force-graph，开源 2,178★，MIT，2026-11 推送）——证据 A（API、README）

- README 示例规模：约 4 千元素的中图、约 7.5 万元素的大图；章节含数据输入、节点样式、连线样式。
- 判定：**R107 第二批的对照**——本仓已依赖 React Flow（v17 AN2）做流程视图，v17 把 R107 的第一批定为零依赖视图、第二批再评估画布库；force-graph 是第二批的比照对象。人物关系图通常在百级以内，规模不是约束，样式可控性才是。

### AR8 dagre（dagrejs/dagre，开源 5,876★，MIT，2026-11 推送）——证据 A（API、README）

- README 首行：「dagre - Graph layout for JavaScript」。
- 判定：**R106 与 R107 候选**——层级布局，适合地点树（大陆→国家→城市）与人物从属关系。

### AR9 Fantasy Map Generator（Azgaar/Fantasy-Map-Generator，开源 6,269★，许可字段未被 API 识别，2026-12 推送）——证据 A（API、README）

- README：桌面应用形态；算法承接三篇公开研究（Martin O'Leary 的地图生成、Amit Patel 的多边形地图生成等）；架构约束原文：「Renderer must be pure visualization step and not modify world data」，渲染器把世界状态转成 SVG 或 WebGL。
- 判定：**R106 架构参照**——地图数据与渲染分离，导出用 SVG。v17 只把它列进候选池（只核了元数据），本轮入画像；许可字段未被识别，采用前核许可证。

### AR10 Qwen3-TTS（QwenLM/Qwen3-TTS，开源 14,907★，Apache-2.0，2026-03 后无推送）——证据 A（API、README）

- README 新闻原文：「2026.1.22: … We have released Qwen3-TTS series (0.6B/1.7B) based on Qwen3-TTS-Toke…」；有 ModelScope 下载渠道。
- 判定：**R108 本地语音的对照项**——与 Kokoro（v13 U11）、Piper（v17 AN11）同台比较后再选。只到 README 层，中文效果未核。

### AR11 Moonshine（moonshine-ai/moonshine，原 UsefulSensors/moonshine，开源 11,673★，许可字段未被 API 识别，2026-11 推送）——证据 A（README）

- README 原文：全部在设备端运行、无账号无密钥；为实时流优化、边说边算；一个库覆盖 Python、JavaScript/WASM 与各桌面移动平台。自称准确率高于 Whisper Large（其自述，B）。
- 判定：**观察**——「口述写作」的端侧识别候选，与 sherpa-onnx（v13 U9）、faster-whisper（v17 AN12）同族。

### AR12 MeloTTS（myshell-ai/MeloTTS，开源 7,740★，MIT，2024-12 后无推送）——证据 A（API、README）

- README：中文说话人支持中英混读；CPU 可实时推断。
- 判定：**历史锚点**——近两年无推送，R108 选型不作主候选，只记作「轻量、CPU 可实时」的参照线。

### AR13 HanLP（hankcs/HanLP，开源 36,558★，Apache-2.0，2026-11 推送）——证据 A（API、README）

- README：RESTful 与原生两类接口；分语种的单语模型；发布了抽象意义表示（AMR）模型。
- 判定：**观察**——人物关系抽取若要从「共现」升到句法层面，HanLP 是中文候选；先看 R107 上线后的缺口再议。

### AR14 中文技术文档写作风格指南（yikeke/zh-style-guide，开源 1,054★，MIT，2025-01 后无推送）——证据 A（API、README）

- README 首行：「Call for a Maintainer! 招募一名仓库维护者」。
- 判定：**规则来源参照**——中文句式、标点、数值的写法可供本地检查层（R64）扩规则；引用时钉定提交。

### AR15 中文写作指南（ruanyf/document-style-guide，开源 13,109★，许可证未声明，2025-12 推送）——证据 A（API、README）

- README 只有目录与许可证两节。许可证字段为空。
- 判定：**规则来源参照**（同 AR14）——许可证未声明，只读不搬。

### AR16 Charabia（meilisearch/charabia，开源 359★，MIT，2026-08 推送）——证据 A（API）/ C

- API 元数据：Rust 项目；README 在主分支上取不到正文。
- 判定：**观察**——Rust 侧的 CJK 分词与归一化库；本仓分词已在位，不替换。

### AR17 unicode-segmentation（unicode-rs/unicode-segmentation，开源 688★，许可字段未被 API 识别，2026-12 推送）——证据 A（API、README）

- README 变更记录含「Support Unicode 17.0.0」「Set explicit 1.85 MSRV」。
- 判定：**观察**——字数口径（码点还是字素簇）在表情与组合字符上不同；两腿字数是否同口径以现有对照测试为准，有用户反馈再立项。

### AR18 KOReader（koreader/koreader，开源 31,593★，AGPL-3.0，2026-12 推送）——证据 A（API、README）

- README：便携，跑在电子墨水设备与 Android、Linux 上；支持固定版式与可重排版式电子书；多语言界面与高度可定制的阅读视图。
- 判定：**只对照**（AGPL）——阅读设置项的参照；R72 已收官，不重开。

### AR19 epub.js（futurepress/epub.js，开源 6,966★，许可字段未被 API 识别，2026-03 后无推送）——证据 A（API、README）

- README 目录：渲染方法有 Default、Continuous、Flow Overrides、Auto。
- 判定：**观察**——本仓出稿是生成 EPUB 而不是在应用内渲染 EPUB，暂无需求。

### AR20 Transformers.js（huggingface/transformers.js，开源 16,477★，Apache-2.0，2026-12 推送）——证据 A（API、README）

- README 任务面：自然语言处理（含命名实体识别）、计算机视觉、语音（识别与合成）。
- 判定：**观察**——网页端跑小模型的现成通道；本仓的重活都在服务端，壳内不做推理。

### AR21 hnswlib（nmslib/hnswlib，开源 5,376★，Apache-2.0，2026-09 推送）——证据 A（API、README）

- README：支持多种距离；里面留有一条发布说明草稿：「Package version is `0.10.0rc2` (PEP 440); do not upload as final `0.10.0` yet」。
- 判定：**不采**——向量检索已在 sqlite-vec（v14 Y13）与 USearch（v17 AN16）的比较线上，不引第三套。

### AR22 mlx-lm（ml-explore/mlx-lm，开源 7,850★，MIT，2026-12 推送）——证据 A（API、README）

- README：与模型仓库集成；支持量化并回传；章节含长提示生成。
- 判定：**观察**——苹果芯片上的本地模型运行时；用户若要「断网也能写」，它是本机推理候选，目前不在路线图。

### AR23 Turso（tursodatabase/turso，原 limbo，开源 25,449★，MIT，2026-12 推送）——证据 A（API、README）

- README 原文：「SQLite compatibility for SQL dialect, file formats, and the C API, tracking SQLite version 3.50.4」；`BEGIN CONCURRENT` 用多版本并发；有变更数据捕获。
- 判定：**观察**——纯 Rust 的 SQLite 兼容引擎；本仓用 rusqlite 加向量扩展，换引擎会牵动向量扩展，不跟。

### AR24 Ragas（vibrantlabsai/ragas，开源 16,548★，Apache-2.0，2026-11 推送）——证据 A（API、README）

- README：客观指标（基于模型与传统指标两类）、自动生成测试数据、与主流框架集成。
- 判定：**观察**——写作质量评测本仓已有 golden 与对跑；检索类评测若 R112 做深再引入。

### AR25 Arize Phoenix（Arize-ai/phoenix，开源 12,551★，许可字段未被 API 识别，2026-12 推送）——证据 A（API、README）

- README 三块：追踪（基于 OpenTelemetry 的仪表化）、评估（响应与检索两类）、带版本的数据集。
- 判定：**不采**——可观测性域 v16 已定线「本地文件诊断面」；许可字段未被识别，自宿前先核。

### AR26 Effect（Effect-TS/effect，开源 17,868★，MIT，2026-12 推送）——证据 A（API、README）

- README 要求：TypeScript 5.9 或更新（推荐 7）、Node 22.19 或更新、必须开严格类型检查。
- 判定：**不采整库**——R110 要的是错误面的类型化与统一措辞，整库迁移成本远超收益；只借鉴它「错误是值」的建模思路。

### AR27 ArkType（arktypeio/arktype，开源 7,918★，MIT，2026-12 推送）——证据 A（API）/ C

- README 未取到正文。
- 判定：**不采**——本仓校验层已单源于 JSON Schema 守卫（v13 W9），换校验库是无收益改动。

### AR28 Valibot（open-circle/valibot，原 fabian-hiller/valibot，开源 9,179★，MIT，2026-12 推送）——证据 A（API）/ C

- README 未取到正文。仓库已迁移，引用用新路径。
- 判定：**不采**（同 ArkType）。

### AR29 ts-rest（ts-rest/ts-rest，开源 3,338★，MIT，2026-10-26 起归档）——证据 A（API、README）

- README「Maintenance status」原文：「ts-rest is no longer maintained. There are no planned releases, including V4, bug fixes, security updates, or support.」
- 判定：**排除**——「接口契约优先」的方案里不再考虑它；本仓两腿契约由路由 parity 守卫与对跑约束，这条路线本来也不需要新库。这一例是「归档＝确实停更」：归档标记与 README 原文一致，区别于 v12 以来的三例「归档但未停更」。

### AR30 ICU4X（unicode-org/icu4x，开源 1,885★，许可字段未被 API 识别，2026-12 推送）——证据 A（API、README）

- README 目标：小而模块化的代码、可插拔的区域数据、多语言可用。
- 判定：**观察**——Rust 腿的展示层本地化（R73，1756 号已落地）目前是自管文案；需要复数与日期格式规则时再评估。虚构历法不在它的范围（v17 结论不变）。

### AR 组小结

| 判定 | 数量 | 条目 |
| --- | --- | --- |
| 进既有项增补或参照 | 8 | AR2、AR4→R105；AR9→R106；AR5、AR6、AR7、AR8→R107 与 R106；AR10→R108 |
| 规则来源参照 | 2 | AR14、AR15 |
| 观察 | 10 | AR11、AR13、AR16、AR17、AR19、AR20、AR22、AR23、AR24、AR30 |
| 候选待补读 | 1 | AR1 |
| 只对照、历史锚点、不采 | 9 | AR3、AR12、AR18、AR21、AR25、AR26、AR27、AR28、AR29 |

一句话结论：**本组不产生新立项**，产出的是既有项的选型补充（R105 的循环事件形状与文件即时间线、R106 的数据与渲染分离、R107 的布局与度量两层、R108 的语音对照项）与一条排除记录（ts-rest 停更）。
