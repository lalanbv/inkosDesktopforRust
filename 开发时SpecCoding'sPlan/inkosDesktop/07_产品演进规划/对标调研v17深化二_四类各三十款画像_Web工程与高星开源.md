# 对标调研 v17 深化二：四类各三十款画像（AM Web 工程 / AN 高星开源）

> 系列归属同深化一。AM 与 AN 两组只取与本轮立项（R103–R114）直接相关的件：批注锚定、朗读、历法与时间、图与地图、指纹与幂等、远端备份、运行可观测。
> 调研与核对于 2026-12-05。证据分级：A＝一手出处已核；B＝检索摘要或多源一致但未逐字核；C＝常识或推断。
> **浏览器支持面的取法**：以 `@mdn/browser-compat-data` 的 npm 发布包 8.1.12 为准，本地查询。Safari 一列即本仓 macOS 壳的网页内核，Chrome 一列即 Windows 壳的内核。本仓最低系统是 macOS 11.0 与 Windows 10（用户指南「系统要求」），对应的内核版本远低于现行版本，**凡支持版本晚于最低系统对应内核的能力，都只能做特性检测后的渐进增强**。

## AM. Web 工程：标准、平台能力与官方文档（30 款）

### AM1 W3C Web Annotation Data Model（w3.org/TR/annotation-model/）——证据 A（原文）

引文选择器「通过引用一段文本、外加其前后的段落来描述文本片段」，必含被引原文；位置选择器「基于起止位置描述文本范围」。判定：**R103 的锚定模型照此设计**——引文为主、位置为辅。

### AM2 W3C Web Annotation Protocol（w3.org/TR/annotation-protocol/）——证据 A（原文）

「为批注客户端与服务器提供一组标准交互，使二者无缝互操作」。判定：本仓批注是单机侧车文件，不需要协议端点；只取其数据形状，便于将来导入导出。

### AM3 W3C Selection API（w3.org/TR/selection-api/）——证据 A（原文）+ A（兼容数据：StaticRange 为 Safari 10.1、Chrome 60）

接口里有返回静态范围的 `getComposedRanges`。判定：网页侧把文本框选区换算成锚点时用到；静态范围在两内核均在位。

### AM4 CSS Custom Highlight API（MDN）——证据 A（原文）+ A（兼容数据：Highlight 与 HighlightRegistry 为 Safari 17.2、Chrome 105）

步骤是建范围、建高亮对象、在高亮登记表里注册、再用 `::highlight()` 伪元素上色。判定：**本仓最低系统的内核早于 17.2，不能假定在位**；R103 沿用既有的正文高亮叠层做法。

### AM5 Web Speech API 的语音合成（BCD：SpeechSynthesis 与 SpeechSynthesisUtterance 为 Safari 7、Chrome 33；`boundary` 事件同版本）——证据 A（兼容数据）

判定：R108 第一批零依赖朗读的平台面；按句切块与边界事件在两内核都在位。声音列表异步加载的注意事项本轮未抓到正文（MDN 页面只返回导航），施工时活体核。

### AM6 W3C 语音合成标记语言 SSML 1.1（W3C 推荐标准，2010-09-07）——证据 A（原文）

判定：浏览器的语音接口不接受标记语言，只在对服务端语音服务时有用；R108 第二批参考。

### AM7 W3C EPUB 3.3 的媒体覆盖（第 9 章，基于 SMIL）——证据 A（目录原文）

判定：朗读与文字同步高亮的成熟模型；R108 第一批只做句级高亮，不实现。

### AM8 W3C 发音词典规范 PLS 1.0（W3C 推荐标准，2008-10-14）——证据 A（原文）

判定：角色名与地名读音的词典格式；R108 的观察项。

### AM9 W3C WebVTT（候选推荐草案，2026-05-20）——证据 A（原文）

判定：带时间的文本轨模型，可作第二批服务端语音的词边界载体。

### AM10 Intl 支持的历法值（MDN `supportedValuesOf` 一览：chinese 传统中国历、buddhist、coptic、dangi、ethioaa 等）——证据 A（原文）+ A（兼容数据：Safari 15.4、Chrome 99）

判定：现实历法由平台提供；**虚构历法不在这个闭集里**，R105 的自定义历法必须自绘。

### AM11 `Intl.DateTimeFormat` 的 calendar 选项（MDN 示例里 `resolvedOptions().calendar` 返回 "chinese"）——证据 A（原文）

判定：R105 可先接现成历法，再补自定义历法。

### AM12 `Intl.Segmenter`（BCD：Safari 14.1、Chrome 87）——证据 A（兼容数据）/ B（MDN 正文未抓到）

判定：R108 朗读按句切块可用；最低系统的内核上需特性检测，缺失则回退到标点正则。

### AM13 RFC 9457 HTTP API 的问题详情（废止 7807）——证据 A（原文）

「在 HTTP 响应里携带机器可读的错误细节，避免为每个接口另定错误格式」。判定：本仓错误体是自有形状且两腿已对齐，不迁移，对照。

### AM14 RFC 6902 JSON Patch——证据 A（原文）

「定义一种 JSON 文档结构，表达对另一 JSON 文档依次施加的操作」。判定：R103 批注历史的增量表达可参考；不引入。

### AM15 Idempotency-Key 头字段草案（-09，活动草案）——证据 A（datatracker）

判定：本仓的结果未知不重发是调用侧纪律；若将来对插件开放写接口再评估。

### AM16 RFC 4918 WebDAV——证据 A（原文）

判定：R111 的协议依据；只需 PUT、MKCOL、PROPFIND 三个基本操作。

### AM17 npm `webdav` 5.12.0（MIT，仓库 perry-mitchell/webdav-client）——证据 A（registry）

判定：Node 回退腿的备选；第一批手写，遇兼容问题再引入。

### AM18 crate `reqwest_dav` 0.4.0（niuhuan/reqwest_dav）——证据 A（crates.io）

判定：Rust 腿的备选；第一批用既有 reqwest 手写，零新依赖。

### AM19 `AbortSignal.any()` 与 `AbortSignal.timeout()`（BCD：any 为 Safari 17.4、Chrome 116；timeout 为 Safari 16、Chrome 124）——证据 A（兼容数据）

判定：朗读与远端备份的取消与超时可用；`any` 在最低系统的内核上不在位，需回退。

### AM20 Web Locks API（BCD：Safari 15.4、Chrome 69）——证据 A（兼容数据）

判定：多标签页同时触发同一章的批注统一修改时可用它互斥；最低系统内核上不在位，改用现有的章集合版本号做并发控制。

### AM21 Broadcast Channel API（MDN；BCD：Safari 15.4、Chrome 54）——证据 A（原文片段与兼容数据）

判定：批注侧栏与正文区的跨标签同步可用；不在位时回退到现有事件流。

### AM22 Long Tasks API（BCD：Safari 不支持、Chrome 58）——证据 A（兼容数据）

判定：**不可依赖**；R109 的无进展计时只看事件流，不看主线程任务耗时。

### AM23 Scheduler API（BCD：Safari 不支持、Chrome 94）——证据 A（兼容数据）

判定：不可依赖。

### AM24 Popover 属性（BCD：Safari 17、Chrome 114）——证据 A（兼容数据）

判定：批注气泡需特性检测，否则自绘。

### AM25 CSS 锚点定位（BCD：anchor-name 为 Safari 26、Chrome 125；position-anchor 为 Safari 27）——证据 A（兼容数据）

判定：太新，不采。

### AM26 上游错误格式三家——证据 A（Anthropic、DeepSeek）/ B（OpenAI）

Anthropic：400 的 invalid_request_error 指「请求的格式或内容有问题」。DeepSeek 错误码页：400 指请求体格式无效，按报错提示修改。OpenAI 的错误码页本轮未抓到正文。判定：**R110 的报错解析必须先用回环探针抓真实文案，再定正则**，不凭记忆写。

### AM27 OpenAI 结构化输出的 strict 模式——证据 A（文档代码样本）

判定：「结构归一化加协议校验」的平台面；本仓写作链的输出协议校验现状本轮未核，观察。

### AM28 Codex app-server（openai/codex 仓库内的说明）——证据 A（原文）

集成的客户端须以实验接口与人工作业审批两个标志初始化。判定：R113 决策单的硬事实之一——通道是实验性协议。

### AM29 Claude Agent SDK for Python——证据 A（存在与安装）/ B（能力面）

判定：R113 决策单的另一候选通道。

### AM30 Web Speech 的语音识别（BCD：Safari 14.1 带前缀、Chrome 139 无前缀）——证据 A（兼容数据）

判定：口述写作不在本轮范围，观察。

### AM 组小结

- 本轮六项立项落在网页侧的部分都受同一条约束：**最低系统的内核太老**。Custom Highlight、Popover、`AbortSignal.any`、Web Locks 的支持版本都在 Safari 15.4 到 17.4 之间，而 macOS 11.0 的内核是 Safari 14 一系。做法统一为「先看能力在不在，不在就走已有做法」。
- 两项能力在 Safari 一列直接是不支持（Long Tasks、Scheduler），R109 的设计据此定为只看事件流。
- 虚构历法没有平台支持，Intl 只能借来显示现实历法。

## AN. 高星开源：图、语音、差异、检索与评测（30 款）

### AN1 mermaid（mermaid-js/mermaid，开源 91,345★，MIT，2026-12）——证据 A（API）/ B（图类型清单）

文本转图库。判定：关系图谱与时间轴若只要静态渲染可评估；具体图类型本轮未逐项核。

### AN2 React Flow（xyflow/xyflow，开源 39,291★，MIT，2026-12）——证据 A

React 的节点画布库，同仓含另两个框架的版本。判定：**R106 地图画布与 R107 图谱画布第二批的首选候选**。

### AN3 XState（statelyai/xstate，开源 30,609★，MIT，2026-12）——证据 A

用状态机、状态图与 actor 模型写可预测的逻辑，可在官方编辑器里可视化建模。判定：运行账本若要重建成状态机可参考；本仓现有状态够用，不引入。

### AN4 G6（antvis/G6，开源 12,413★，MIT，2026-12）——证据 A

图可视化引擎，十多种布局，部分用到 GPU 与 Rust 并行。判定：大图性能候选。

### AN5 Cytoscape.js（cytoscape/cytoscape.js，开源 11,326★，MIT，2026-12）——证据 A（API）/ B（描述）

图论库，AK21 的关系图谱用它。判定：不绑框架，适合第一批的派生图渲染。

### AN6 Leaflet（Leaflet/Leaflet，开源 46,039★，BSD-2-Clause，2026-12）——证据 A

约 40 kB 的脚本加 2.4 kB 的样式，跨主流桌面与移动平台。判定：在手绘地图图片上叠行程可用它的图片图层；R106 第二批候选。

### AN7 ELK 的 JS 版（kieler/elkjs，开源 2,940★，许可字段未被 API 识别，2026-12）——证据 A

分层布局算法，适合有方向、带连接点的节点连线图。判定：自动布局备选；许可施工时核。

### AN8 ChatTTS（2noise/ChatTTS，开源 40,062★，AGPL-3.0，2026-04 后无推送）——证据 A

面向对话场景的生成式语音。判定：AGPL 只对照；R108 第二批不选。

### AN9 Fish Speech（fishaudio/fish-speech，开源 34,021★）——证据 A

代码与权重采用厂商自定义的社区许可。判定：非标准许可，不采。

### AN10 edge-tts（rany2/edge-tts，开源 12,716★，许可字段未被 API 识别，2026-12）——证据 A

从命令行调用微软 Edge 的在线语音服务，可同时写字幕文件。判定：词边界字幕是同步高亮的现成做法；依赖联网与第三方服务，R108 第二批观察。

### AN11 Piper（OHF-Voice/piper1-gpl，开源 6,525★，GPL-3.0，2026-12）——证据 A

快速、本地的神经语音引擎，内嵌音素化。判定：**R108 第二批「本机语音」的首选评估对象**（v12 的 U11 画的是 Kokoro，此处补 Piper）。

### AN12 faster-whisper（SYSTRAN/faster-whisper，开源 27,235★，MIT，2026-11）——证据 A

用另一套推理引擎重实现的 Whisper，官方自述同精度下最多快四倍。判定：语音识别方向，观察。

### AN13 diff-match-patch（google/diff-match-patch，开源 8,130★，Apache-2.0，2024-05 起归档）——证据 A

文本差异、模糊匹配与补丁三件。判定：本仓差异走 R83 的自研纯函数，不引入；它的模糊匹配思路与批注失锚后的重定位相近。

### AN14 JSON-Patch（Starcounter-Jack/JSON-Patch，开源 1,988★，MIT，2026-11）——证据 A

应用、校验、观察、比较、生成补丁。判定：对照 AM14。

### AN15 Hypothesis 客户端（hypothesis/client，开源 743★，2026-11）——证据 A

在网页上做批注的浏览器端工具。判定：网页批注的成熟实现，R103 的交互参考。

### AN16 USearch（unum-cloud/USearch，开源 4,416★，Apache-2.0，2026-12）——证据 A（API）/ B（描述）

向量索引库。判定：与本仓的向量方案同族，对照。

### AN17 Qdrant（qdrant/qdrant，开源 35,886★，Apache-2.0，2026-12）——证据 A

向量加载荷，强过滤。判定：服务端形态，本仓单机不引入。

### AN18 LanceDB（lancedb/lancedb，开源 12,041★，Apache-2.0，2026-12）——证据 A

嵌入式，零拷贝与自动版本化。判定：嵌入式的版本化数据思路可参考。

### AN19 HippoRAG（OSU-NLP-Group/HippoRAG，开源 4,168★，MIT，2026-10）——证据 A

面向大模型的记忆框架，评测含叙事问答。判定：与本仓混合检索同域的研究件，观察。

### AN20 DeepEval（confident-ai/deepeval，开源 19,904★，Apache-2.0，2026-12）——证据 A

像单元测试框架一样评大模型系统，指标可用任意模型或本地模型。判定：R54 评测回归门的工具参考，Python 栈，不引入。

### AN21 OpenAI Evals（openai/evals，开源 19,836★，2026-04 后无推送）——证据 A

评测框架加评测登记表。判定：同上，对照。

### AN22 WebNovelBench（OedonLestrange42/WebNovelBench，开源 16★，MIT，2025-07 后无推送）——证据 A

论文《把大模型小说家放到网络小说分布上》的代码与数据集。判定：英文网文的分布评测，语料参考。

### AN23 trafilatura（adbar/trafilatura，开源 7,292★，Apache-2.0，2026-12）——证据 A

抓取并抽取网页正文，可带元数据输出。判定：本仓调研检索的正文抽取可对照（现状本轮未核）。

### AN24 Readability（mozilla/readability，开源 11,575★，Apache-2.0，2026-08）——证据 A

Firefox 阅读视图用的正文抽取库。判定：对照。

### AN25 Defuddle（kepano/defuddle，开源 10,277★，MIT，2026-11）——证据 A

抽取网页主体内容，输出 HTML 或 Markdown，为笔记软件的剪藏器而写，可替代上一件。判定：三件里最新，输出 Markdown 最合用。

### AN26 Plate（udecode/plate，开源 16,735★，许可字段未被 API 识别，2026-12）——证据 A

给 slate-react 的插件体系，带无样式的基础组件。判定：若将来自建富文本编辑器可评估；本仓正文编辑是纯文本框。

### AN27 Milkdown（Milkdown/milkdown，开源 12,116★，MIT，2026-12）——证据 A

插件驱动的所见即所得 Markdown 编辑器。判定：同上。

### AN28 dayjs（iamkun/dayjs，开源 48,626★，MIT，2026-11）——证据 A

约 2 kB 的日期库，语言包按需加载。判定：本仓已用 Intl（R73），不引入。

### AN29 lunar-typescript（6tail/lunar-typescript，开源 379★，MIT，2026-11）——证据 A

公历与农历、佛历、道历互转，含干支、节气、八字，无第三方依赖。判定：R105 若要「农历式」的虚构历法，可参考其换算结构；不直接引入。

### AN30 proselint（amperser/proselint，开源 4,608★，BSD，2026-09）——证据 A

英文文风检查器，把散落的写作建议收成规则。判定：与 v8 的 vale 同域，本仓走自研规则，对照。

### AN 组小结

- 画布两件（AN2、AN5）足够覆盖 R106、R107 第二批，第一批都不引入。
- 语音两件可用（AN11 本机、AN10 在线），两件不可用（AN8 的 AGPL、AN9 的非标准许可）。
- 差异、检索、评测三类本仓都已有同族实现，只作对照。
- 检索类里 Meilisearch 在 v8 的 E6 条目里已与 Tantivy 一并画过，本轮换成 USearch。
