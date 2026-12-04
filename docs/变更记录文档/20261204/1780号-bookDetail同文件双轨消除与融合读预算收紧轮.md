# 1780号：book_detail 同文件双轨消除（load_chapter_index_and_next 融合读，分配 447→429 / 耗时 −3.6%）+ 预算收紧 680→440

- **日期**：2026-12-04
- **轮号**：1780（`pnpm change-no` 三源核查定号，无并行会话冲突）
- **定位**：高性能 / 0GC 热路径第七选点（`book_detail` 残余 447 次分配的构成考古——同一请求内 `load_chapter_index` 与 `get_next_chapter_number`（durable 链）**各自读取+解析同一份 `chapters/index.json`**，即 1776 号「同文件双轨=漏网信号」族）

## 一、融合读实施（双面兜底语义各自保真）

1. **`engine-rs/src/state/manager.rs` 新增 `load_chapter_index_and_next`**：
   - 单次 `read_to_string(index.json)`（非 NotFound 读错误整体 `Err` → 路由 404 臂，与旧两读合取等价——旧形态 chapters 面重建可 Ok 但 next 面错误同样落 404）；
   - **ChapterMeta 面**（`load_chapter_index` 同语义）：解析成功非空=快照；解析失败/空数组/文件缺失 → `rebuild_chapter_index_from_files_at` 章文件重建兜底；
   - **durable 面**（`resolve_durable_story_progress` 同语义）：同一份 raw 经 1779 号流式 `parse_index_chapter_numbers` 取正整数 `number`（畸形逐条跳过）+ `FsStateStore::list_dir` 目录前导章号合并 → `resolve_contiguous_chapter_prefix` + 1；
   - `state_bootstrap::parse_index_chapter_numbers` 提为 `pub(crate)` 供融合读复用；其余单面调用方（`books_routes` ×2、`books_state_routes` ×1）继续用独立函数，语义不变。
2. **`engine-rs/src/server/books_state_routes.rs::book_detail`** 切换融合读。
3. **新增 2 枚融合语义边角测试**（`books_state_routes` 34/34 全绿）：
   - `book_detail_fused_read_keeps_both_faces_independent`：索引单条合法 `ChapterMeta`（`number: 9`，其自身前缀只到 1）+ 章文件 1/2/3 → ChapterMeta 面=解析快照 `[9]`、durable 面=合并 `{1,2,3,9}` 连续前缀 3 → `nextChapter 4`（若 durable 面错用解析快照或仅文件名面均得错值）；
   - `book_detail_fused_read_next_follows_index_without_files`：索引两条合法 ChapterMeta（number 1/2）、`chapters/` 无任何章文件 → durable 面仍从索引编号续链 → `nextChapter 3`。

## 二、实测与预算收紧

| 指标 | 融合前（双调用） | 融合后 | 预算 |
| --- | --- | --- | --- |
| `read_chain/book_detail` 分配 | 447（回退双调用形态实测） | **429**（−4.0%） | 680 → **440**（恰居两态之间：融合 429 绿 / 回退 447 红） |
| Criterion 耗时 | 502.4 µs（1778 后基线） | **501 µs（−3.6%** 首测 `p<0.05`） | — |

- 分配降幅小的原因：1779 号流式化后 durable 面的二次解析本身已很便宜——融合的**主要收益是每次 book_detail 请求少一次 `index.json` 文件 I/O 与一次全量解析调度**（生产 300 章索引 ~60KB），并消除同文件双轨族最后一处已知热点。

## 三、必红变异验证（2/2 全咬红并还原）

- **M1（durable 面丢索引编号必红）**：融合读 durable 面只用目录章号（丢 raw 流式解析）→ `book_detail_fused_read_next_follows_index_without_files` 必红（`nextChapter 1 ≠ 3`，`M1_RC=101`）——锁死「索引面独立于文件面」续链语义；
- **M2（回退双调用必红）**：handler 恢复 pre-1780 的 `load_chapter_index` + `get_next_chapter_number` 双调用 → `read_chain/book_detail` 预算精确 panic（`447 > 440`，`M2_RC=101`）——锁死融合读不被无声回退；
- 双双还原后残渣扫描 0 命中。

## 四、五关门禁终链实证

- `fmt:gate` rc=0（双 crate 0 漂移）
- `clippy:gate` rc=0（双 crate 0 告警；顺带 redundant closure 清偿）
- `cargo:ignored-sweep` rc=0（6 组全绿）
- `INKOS_DUEL=1 cargo:testgate` rc=0：engine-rs **96 目标 2564 passed**（+2）· duel 真跑 **31/2 恰地板 31** · `schema-export` 2 passed · src-tauri **26 目标 618 passed** · 双锁 **0 漏洞**
- `gate:ts` **二十一腿全绿** rc=0（含 `rust-bin` 增量重建、三活体冒烟、`engine-contract-diff`、`work-alternation`、`check-licenses`、`route-parity`、`schema-parity`）
- `commit-hygiene` 与 `U+FFFD` 扫描全净。

## 五、出口与下一号

- `book_detail` 同文件双轨消除收官并经预算锁死；下号自 **1781** 起（以收口实查为准）。
