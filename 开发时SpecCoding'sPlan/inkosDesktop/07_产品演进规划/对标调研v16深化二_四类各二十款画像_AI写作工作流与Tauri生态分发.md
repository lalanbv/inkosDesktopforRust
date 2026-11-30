# v16 深化二：四类各二十款画像（AI 长文本 AI 写作工作流 / AJ Tauri 生态与打包分发）

> 系列归属同深化一勘误：v16 接 v15（AC–AF）之后，自 AG/AH/AI/AJ 顺延。

> 调研与核对于 2026-11-30。证据分级同深化一。本篇覆盖 AI（长文本 AI 写作工作流，
> 核心域）与 AJ（Tauri 生态与打包分发，壳域）。

## AI. 长文本 AI 写作工作流（20 款）

### AI1 SillyTavern（SillyTavern/SillyTavern，开源 36,229★，AGPL-3.0，2026-11 推送）——证据 A（匿名 GitHub API）
角色扮演/故事前端（多后端 LLM）。判定：角色卡/世界书（lorebook）形态与本仓 world/角色域同构度高；AGPL=只观察不引入；其「提示词模板宏系统」与 R48a 章节结构操作、prompt override（692 号）同域，对照基线。

### AI2 KoboldCpp（KoboldAI/KoboldAI-Client 系，开源，AGPL-3.0）——证据 C（repo 名变体未核到 API）
本地 LLM 推理前端（GGUF）。判定：本仓走 Ollama/OpenAI 兼容协议（服务提供方），推理引擎不引入；其「轻量本地推理+故事模式」的本地优先形态是用户画像参照。

### AI3 Narralume（abligil/narralume，开源）——证据 B（搜索发现，未核 API）
AI 辅助长篇写作工作室（manual first, AI second）。判定：**理念与本仓完全同向**（AI 辅助非 AI 主导）——直接对标竞品，功能面持续跟踪，观察清单（首次入列）。

### AI4 Khoj（khoj-ai/khoj，开源，AGPL-3.0）——证据 B
个人 AI 助手（文档问答）。判定：文档 RAG 思想与本仓语义检索（materials/bge-m3）同域；AGPL 不引入依赖，观察其检索面 UX。

### AI5 Goose（block/goose，开源，Apache-2.0）——证据 B
本地 AI agent 执行器。判定：agent 工具调用面与本仓 agent 生产链同域；其「MCP 工具生态」形态与本仓 skills 域对照，观察。

### AI6 DeepWriter（arXiv 2507.14189，研究论文）——证据 B（arXiv 原文摘要）
事实接地多模态写作助手（离线知识+长文本生成上下文限制应对）。判定：其「检索接地生成」思想与本仓 truth 文件+设定检索同向；学术引用面，观察。

### AI7 NovelAI（novelai.net，商业，闭源）——证据 B
商业 AI 小说平台。判定：商业标杆（付费订阅+模型自研）；其「多分支故事树」UI 与本仓 session fork 树（692 号）同域，竞品对照。

### AI8 Sudowrite（sudowrite.com，商业）——证据 B
商业 AI 写作工具（描述/重写/脑暴）。判定：其「描述生成器」（五感描写）形态与本仓材料库/灵感卡（50 号）同域，竞品对照。

### AI9 NovelCrafter（novelcrafter.com，商业）——证据 B
商业小说工作台（AI 可插拔多供应商）。判定：**「BYO-key 多供应商」商业形态与本仓密钥面（多服务预设+apiKeyEnv）完全同向**——竞品对照，观察定价/功能梯度。

### AI10 Scrivener（literatureandlatte.com，商业标杆，闭源）——证据 B
长篇写作标准工具（binder/corkboard/compile）。判定：binder 树形态与本仓 books/章结构同构；compile（编译导出流水线）与本仓 export 域（EPUB/HTML/INK）同域——**长期竞品基线**，已多次对照，维持。

### AI11 manuskript（olivierkes/manuskript，开源 2,490★，GPL-3.0，2026-11 推送）——证据 A（匿名 GitHub API）
开源长篇写作工具（树+卡片+大纲）。判定：开源 Scrivener 形态；其「世界观卡片分层」与本仓 world 域对照，观察。

### AI12 novelWriter（novelWriter/novelWriter，开源，GPL-3.0）——证据 C（repo 名大小写未核到 API）
开源小说编辑器（纯文本+标签引用）。判定：其 `@` 标签引用系统（角色/地点自动索引）与本仓实体高亮（EntityHighlightOverlay）同域，观察。

### AI13 bibisco（bibisco，开源核心+商业增值）——证据 C（主仓形态未核）
开源小说写作（场景/人物访谈）。判定：其「人物访谈问卷」生成人物档案的形态与本仓角色域（agent 访谈式生成）同向，观察。

### AI14 oStorybook（storybook-o?，开源）——证据 C
manuskript 同族。判定：低活跃度预期，观察不施工。

### AI15 GPT-Author（mattshumer/GPT-Author，开源）——证据 B
一次成书实验（GPT 生成小说）。判定：「全自动成书」与本仓「AI 辅助人主导」理念相反——作**反面锚定**（why we don't：质量不可控+丢作者意图），维持理念记录。

### AI16 Longform（obsidian 插件，开源）——证据 B
Obsidian 长文写作插件（分块/字数目标）。判定：分块写作/字数目标与本仓 cadence（写作节奏）+章分割（R48a）同域，观察。

### AI17 StoryToolkitAI（开源）——证据 C
视频剧本 AI 工具。判定：跨媒体（影游域本仓有 play 域）远期参考，观察。

### AI18 iA Writer（ia.net，商业）——证据 B
专注写作+语法检查（NLP 规则本地）。判定：其「本地 NLP 语法高亮」（无云）形态与本仓 detect 域（纯规则检测 52 号）同向——对照基线，维持。

### AI19 Ulysses（ulysses.app，商业）——证据 B
macOS 写作套件（目标/发布流水线）。判定：发布流水线思想与导出域对照；非跨平台（Apple 系），竞品观察。

### AI20 笔灵 AI（ibiling.cn，商业，中文）——证据 C
中文 AI 写作商业平台。判定：中文市场竞品（网文场景）；功能面跟踪，观察。

### AI 组小结：核心域竞品格局=**商业标杆 Scrivener（结构）+NovelAI/Sudowrite（AI）+BYO-key 新贵 NovelCrafter**；开源侧理念同向者 Narralume（AI4/AI3 manual-first）。本仓差异化=本地优先+双栈引擎+可插拔多供应商+章节结构事务——持续沿此定位。

## AJ. Tauri 生态与打包分发（20 款）

### AJ1 Tauri Updater v2（官方插件，文档 A 级）——证据 A（v2.tauri.app/plugin/updater）
强制密钥签名更新（私钥签/公钥验）。判定：本壳 updater 双通道（M3d/166 号）已同语义（Ed25519 签名验签 Phase 6.5）——**形态一致确认**，对照基线。

### AJ2 CrabNebula Cloud（crabnebula.dev，商业+开源工具）——证据 A（官方文档）
Tauri 应用观测+更新托管。判定：DevTools 面（AJ3）与更新托管面（云）——云不适用本地优先；DevTools 观察清单。

### AJ3 CrabNebula DevTools（crabnebula-dev/devtools，开源）——证据 B
Tauri 应用调试器。判定：开发期工具（不进运行时）；观察其对 webview 事件流的调试形态。

### AJ4 create-tauri-app（官方脚手架，开源）——证据 A
模板脚手架。判定：本仓工程结构已定型，不适用；观察新模板的默认 CSP/安全配置趋势。

### AJ5 Awesome Tauri（tauri-apps/awesome-tauri，官方清单）——证据 A（清单原文）
生态工具目录。判定：**生态发现锚点**——每轮对标从这里扫新增插件，流程性引用。

### AJ6 tauri-specta（specta 面，开源）——证据 B
命令↔TS 类型生成。判定：本壳 commands→前端类型面手工维护（invoke 字段 interface）；specta 形态=若命令数量增长，类型生成可减漂移（R96 候选：命令类型面单源生成）。

### AJ7 keyring-rs（linux-rs? / keyring-rs/keyring，开源）——证据 B
OS 钥匙串（macOS Keychain/Windows Credential）。判定：本仓密钥面走 `.inkos/secrets.json`+环境变量（R92 裁决）；OS 钥匙串=若未来做系统级密钥存储（R96 候选：secrets.json 迁 keyring 可选），观察。

### AJ8 muda（tauri-apps/muda，官方，开源）——证据 A
跨平台菜单库（本壳 Menu 依赖）。判定：**已在用**（main.rs Menu/MenuItem/SubmenuBuilder）——在位依赖版本跟踪，非新立项。

### AJ9 global-hotkey（tauri-apps/global-hotkey，官方，开源）——证据 A
全局快捷键。判定：产品无全局热键需求（应用内快捷键已有），不立项。

### AJ10 tray-icon（tauri-apps/tray-icon，官方，开源）——证据 A
托盘图标（本壳在用——148 号托盘）。判定：**已在用**，在位跟踪。

### AJ11 cargo-dist（axo.dev，开源，MIT/Apache）——证据 B
Rust 发版打包自动化（per-platform artifacts+checksums）。判定：本仓发版走本地 .sh 三件套+手动流程（R90 备案）——**cargo-dist 是发版自动化的强候选**（R96 候选：发版面机械化），与本仓多平台声明（Ubuntu 22.04+/Debian 12+）契合。

### AJ12 axoupdater（axo.dev，开源）——证据 B
cargo-dist 生态的自更新器。判定：与本壳 updater 双通道对标（M3d updater 自研 vs axoupdater 生态）；本壳已有签名验签+双通道，形态成熟度更高，对照基线。

### AJ13 Pake（tw93/Pake，开源）——证据 B
网页→桌面壳（Tauri 底座）。判定：不同产品形态（网页包裹 vs 本仓完整双栈），观察其极简打包配置。

### AJ14 cargo-bundle（burtonageo/cargo-bundle，开源）——证据 C
Rust 二进制打包。判定：老旧（Tauri 生态已绕开），不采用。

### AJ15 Codemagic（nevercode，商业 CI）——证据 C
移动/桌面 CI。判定：**本仓无 CI 惯例（GitHub Actions 已全量移除，发版走本地脚本）**——不立项；记忆红线重申。

### AJ16 macOS notarytool 公证流程（Apple 官方，工具链）——证据 A（Apple 文档）
签名+公证自动化。判定：本仓 sign-bundle 脚本已有公证面（M3a/M3d 签名链）；对照基线维持。

### AJ17 tauri-plugin-single-instance（官方插件，开源）——证据 A
单实例守护。判定：本壳 supervisor 自管单实例（端口占用探测+pick_free_port）；插件形态对照（端口法 vs 插件 socket 法），已有等价物，对照基线。

### AJ18 tauri-plugin-store（官方插件，开源）——证据 A
键值存储。判定：本壳 config 域（config/ 目录全模块）已是全功能配置面，不引入。

### AJ19 tauri-plugin-log（官方插件，开源）——证据 A
**v12 W19 未用件在位核证（R94 裁决重申）**：壳已有 tracing 滚动日志（M4a），再装即第三套滚动文件——本轮核证其文档确认插件自带独立滚动实现（DesktopRotationStrategy），**维持不引入裁决**（R94/1731 号裁决复核成立）。

### AJ20 vite-plugin-tauri（社区，开源）——证据 C
Vite 集成插件。判定：本仓 vite 配置已直连 Tauri（devUrl/proxy 惯例 1427 号），插件冗余，不引入。

### AJ 组小结：Tauri 生态结论=**打包分发机械化（cargo-dist，AJ11）是唯一强立项候选**（R96 候选）；其余或已在用（muda/tray-icon/single-instance 等价物）、或与本地优先/无 CI 惯例冲突（云托管/CI 插件）、或裁决维持（log 插件）。tauri-specta（AJ6）类型面生成列观察。
