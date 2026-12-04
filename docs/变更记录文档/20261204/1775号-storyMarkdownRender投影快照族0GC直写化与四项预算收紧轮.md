# 1775号：story_markdown_render 投影/快照族 0GC 直写化重构（分配 −86%~−99.6% / 耗时 −24.6%~−76.8%）+ 四项预算收紧锁定

- **日期**：2026-12-04
- **轮号**：1775（`pnpm change-no` 三源核查定号，无并行会话冲突）
- **定位**：高性能 / 0GC 热路径第二选点（1774 号 session_read_face 之后，由 1769 号 `hot_paths` 实测剖析浮出：`story_markdown_render` 投影/快照族共 7,927 次分配 / 100 条钩子或摘要，且 `projections` 三投影是**每章 settle 落盘**热路径——三个真相文件每次章节收尾都重写一遍）

## 一、按族重构（三文件，转义面与既有 `escape_table_cell` 单源逐字节一致）

1. **`engine-rs/src/utils/markdown_table.rs` 新增零分配直写层 `write_escaped_table_cell`**：把转义后的单元格追加进既有缓冲区（trim 语义 + `|`→`\|`、`\r\n`/`\n`→`<br>` 转义序列逐字节一致；常见无转义单元格只做一次字节扫描 + trim，零堆分配；UTF-8 按字符边界整字符写入）；新增 9 向量恒等单测 `write_escaped_matches_escape_byte_for_byte`（含空缓冲复用调用序）。
2. **`engine-rs/src/state/projections.rs` 三投影全部直写化**（对齐 `story_markdown::render_hook_snapshot` 719 号单缓冲形态）：
   - `render_hooks_projection`：消除每行 14 格 `clone`/`to_string` → `escaped Vec<String>` → `join` → `format!` 四段中间分配；`depends_on`/`core_hook`/`half_life`/`promoted` 四格由返 `String` helper 改为行内直写/`write!`；诊断 marker 保持 `render_hook_diagnostic_marker` 真源直写嵌入；废弃 4 个返 `String` helper；
   - `render_chapter_summaries_projection`：同族直写化（`2,110 → 2` 次分配，**−99.9%**）；
   - `render_current_state_projection`：逐行 `format!` 与 3 次 `to_string()` 中间分配消除（`1,284 → 7` 次，**−99.5%**）。
3. **`engine-rs/src/utils/story_markdown.rs`**：
   - `render_summary_snapshot` 同族直写化（转义面走 `write_escaped_table_cell` 单源）；
   - `render_hook_snapshot` 残余 4 处返 `String` helper（`depends_on`/`core_hook`/`half_life`/`promoted`）行内直写化（`357 → 21` 次，**−94.1%**），退役 4 个 helper；
   - 清理 `escape_table_cell` 死导入（渲染侧全部转直写形态，仅测试模块保留消费）。

## 二、实测对比与预算收紧（`engine-rs/benches/hot_paths.rs`）

| 基准 | 旧分配 → 新分配 | 旧预算 → 新预算 | 耗时变化 |
| --- | --- | --- | --- |
| `render_hook_snapshot_100` | 357 → **21**（−94.1%） | 392 → **25** | **−24.6%**（19.2→14.2 µs，`p=0.00`） |
| `projections_hooks_100` | 4,168 → **566**（−86.4%） | 4,584 → **620** | 基线持平（hooks 投影含 `compute_hook_diagnostics` 建图面，+诊断面在位） |
| `projections_summaries_100` | 2,110 → **2**（−99.9%） | 2,321 → **8** | 基线持平 |
| `projections_current_state_100` | 1,284 → **7**（−99.5%） | 1,412 → **10** | **−76.8%**（21.9→5.0 µs，`p=0.00`） |

- **合计**：投影/快照族 7,927 → 596 次分配（**−92.5%**）；全仓 32 条基准预算无一越线（`ALLOC-BUDGET` 全集复核）。

## 三、必红变异验证（2/2 全咬红并还原）

- **M1（转义绕过必红）**：`escape_table_cell` 提前返回未转义串 → `escape_covers_pipe_crlf_and_trims` / `write_escaped_matches_escape_byte_for_byte` / `escape_table_cell_pipes` 三测必红（`a|b` vs `a\\|b`，`M1_RC=101`）——锁死直写层与分配层转义契约不漂移；
- **M2（直写回退必红）**：`render_hooks_projection` 混入旧 `rows: Vec<String>` 形态 → `projections_hooks_100` 精确 panic（`872 > 620`，`M2_RC=101`）——锁死直写化不被无声回退；
- 双双还原后零残渣。

## 四、五关门禁终链实证

- `fmt:gate` rc=0（双 crate 0 漂移）
- `clippy:gate` rc=0（双 crate 0 告警；顺带消除 zh/en 分隔行同串 `if` 块）
- `cargo:ignored-sweep` rc=0（6 组全绿）
- `INKOS_DUEL=1 cargo:testgate` rc=0：engine-rs **96 目标 2559 passed**（+1=`write_escaped_matches_escape_byte_for_byte`）· duel 真跑 **31/2 恰地板 31** · `schema-export` 2 passed · src-tauri **26 目标 618 passed** · 双锁 **0 漏洞**
- `gate:ts` **二十一腿全绿** rc=0（含 `rust-bin` 增量重建、三活体冒烟、`engine-contract-diff`、`work-alternation`、`check-licenses`、`route-parity`、`schema-parity`）
- `commit-hygiene` 与 `U+FFFD` 扫描全净。

## 五、出口与下一号

- `story_markdown_render` 投影/快照族 0GC 重构收官并经四项预算锁死；下号自 **1776** 起（以收口实查为准）。
