# 1711 号——R66 打印导出与 EPUB 样式 part（打印双入口+导出面收口）

日期：2026-11-29。v11 立项、v12 §2.5 修订施工图（双入口+R72 令牌边界）延续项首件。
**真壳走查项全部留 R59a 清单**（本轮交付代码面+腿内结构活体）。

## ① 打印双入口

- **浏览器入口**：ChapterReader 工具条新增「打印」按钮（`data-testid="reader-print"`）
  → `window.print()`；工具条与字数页脚 `print:hidden` 不进纸面。
- **壳侧入口**：文件菜单新增「打印…」（`menu:print`，CmdOrCtrl+P）→ on_menu_event
  **壳能力面直处理**（不经 menu://command 前端注册表）：macOS 走 wry `print()`
  （NSPrintOperation，tauri 2.12.7 `WebviewWindow::print`——文档「Currently only
  supported on macOS on wry」）；其他平台降级 `eval("window.print()")`（Tauri 文档
  称全平台可用、真壳未取证——**R59a 清单验证项**）；wry print 失败也降级 eval。
- **打印样式表**（`packages/studio/src/print.css`，main.tsx 导入）：@media print
  去暗色/隐藏 chrome（aside/header/skeleton 槽位）+ 纯阅读版式（`line-break: strict`
  避头尾、段首缩进 2em、行高 1.9、12pt、章起分页 break-before、链接去装饰）。
  **WKWebView 硬约束表全部遵守**（v11 施工图：不用 @page size、不用页边距盒、
  text-spacing-trim 不做）。**R72 边界**：排版令牌硬编码，令牌落地时收敛为消费面。
- i18n：`reader.print`。

## ② EPUB 样式 part（两腿）

- **共享常量 `EPUB_STYLE_CSS`**（正文字族 CJK 回退栈/行高 1.9/段首缩进 2em/标题
  层级；两腿**同值字面**；R72 边界注释在位）：
  - Rust `build_epub`：`OEBPS/style.css` part（stored zip 尾部追加，mimetype
    首位不变）+ OPF manifest `<item id="style" href="style.css" media-type=
    "text/css"/>` + 章节 head `<link rel="stylesheet">`。
  - TS：epub-gen-memory `css` 选项——lib 产出 `OEBPS/style.css` + OPF manifest
    `<item id="css" href="style.css">`（与 Rust 同名同位，验证见③）。
- **duel 条目集定性**（v11 验收「duel 条目集含新 part」的落地形态）：两腿 EPUB
  产物结构**不同形**（epub-gen-memory 带 title page/ncx/lib 自有 spine 序 vs Rust
  手写最小结构），跨腿条目集逐条对比不可比；处置=**腿内结构断言**（各自钉
  style.css 在位+manifest 引用+内容=共享常量）+ 既有 export e2e（内容类型/文件名/
  zip 魔数）覆盖。新增 duel 端点面为否决项（记录在案）。

## ③ 测试

- Rust（export_artifact tests）：`epub_includes_style_part_referenced_by_manifest_
  and_chapters`——stored zip 本地头扫描助手（30 字节定长头，StoredZipWriter 无
  extra/无 descriptor）+ 断言 mimetype 恒首位、OEBPS/style.css 在位、OPF 引用、
  章节 link、css 内容=共享常量。
- TS（golden-export.test.ts）：epub style part 腿内断言（genEpub → JSZip.loadAsync
  → css 条目在位+内容=EPUB_STYLE_CSS+OPF 引用）——22 绿（含既有 markdown→html
  向量与导出源差分面）。
- BookDetail 三测试文件 19 绿（旧下拉退役零回归）；export-save 前端消费面清零
  （端点保留供 CLI/测试消费）。

## ④ 旧导出入口退役

`BookDetail.tsx` 三格式下拉（TXT/MD/EPUB select + approvedOnly 复选 + export-save
按钮）下线——统一走 R50/1645 五格式 `ExportPreviewCard`（approvedOnly 语义由
ExportPreviewCard 承接，`server.ts:8970` 查询参数面不变）。相关 state/类型
（ExportFormat/exportFormat/exportApprovedOnly）随删；Download 图标他处仍在用
（asset 库）不动。export-save 端点保留（CLI/测试消费面）。

## ⑤ 真壳验收清单（留 R59a，本轮未取证项）

1. 文件菜单「打印…」出系统打印对话框（macOS wry print()）；2. 非 macOS 壳内
eval 降级路径；3. 打印对话框「存储为 PDF」产物版式（避头尾/缩进/章起分页）；
4. EPUB 阅读器打开样式生效（style part 被阅读器应用）；5. 旧下拉退役后导出面
无回归（ExportPreviewCard 单一入口）。

## ⑥ 验证

studio typecheck 净；Rust EPUB 结构测 1 绿；TS golden-export 22 绿；BookDetail
19 绿；shell cargo check 净；终版门禁五关（结果以提交信息为准）。

## ⑦ 出口

R67 版本保留（同批延续项）、R72 排版令牌单源（打印样式/EPUB 样式收敛为令牌
消费面）、R59a 真壳冒烟（等用户，清单增补本⑤五项）、R64 批三（对方认领）。
下号自 1712 起。
