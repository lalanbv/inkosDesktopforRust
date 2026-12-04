# 1778号：book_detail/analytics 双重序列化消除（book_detail 分配 773→593 −23.3% / analytics 388→376 −3.1%）+ 两项预算收紧锁定

- **日期**：2026-12-04
- **轮号**：1778（`pnpm change-no` 三源核查定号，无并行会话冲突）
- **定位**：高性能 / 0GC 热路径第五选点（`read_chain/book_detail` 773 次 / `analytics` 388 次——考古发现**双重序列化**：handler 对已解析的 typed 数据再经 `json!`/`to_value` 物化 Value 树，axum 又把 Value 序列化成字节）

## 一、实施（响应语义恒等的直序列化）

1. **`engine-rs/src/server/books_state_routes.rs::book_detail`**：新增 `#[derive(serde::Serialize)] struct BookDetailResponse { book: BookConfig, chapters: Vec<ChapterMeta>, next_chapter: u32（rename "nextChapter"） }`——serde 直接产字节跳过整棵 Value 树（`json!` 对 `BookConfig`/12 章 `Vec<ChapterMeta>` 的 `to_value` 深物化全消）；键序 `book`/`chapters`/`nextChapter` 与旧 BTreeMap 排序一致；两臂类型统一改 `axum::response::Response` + `.into_response()`（Ok 臂 `Json<BookDetailResponse>` vs Err 臂 `Json<Value>` 原不可共型）。
2. **`engine-rs/src/server/books_routes.rs::analytics`**：`Json(serde_json::to_value(&data).unwrap_or_default())` → `Json(data)` 直序列化（Value 树物化全消；键序 camelCase 声明序 vs 旧 BTreeMap 排序——JSON 键序无语义，TS 腿本就按 JS 插入序发射、两侧字节序此前即不同，消费方全走解析后比对）；同改 `Response` + `.into_response()`。
3. 既有覆盖：`books_state_routes` 31 测（含 `book_detail_returns_book_chapters_next` 钉 `nextChapter` 键）+ `books_routes::tests` + e2e `analytics_endpoint_returns_aggregates` 全绿，响应语义恒等实证。

## 二、实测与预算收紧（`engine-rs/benches/hot_paths.rs`）

| 基准 | 旧分配 → 新分配 | 旧预算 → 新预算 |
| --- | --- | --- |
| `read_chain/book_detail` | 773 → **593**（**−23.3%**，字节 142,990→131,625 −8.0%） | 1,311 → **680** |
| `read_chain/analytics` | 388 → **376**（−3.1%） | 477 → **430** |

- 耗时面持平（book_detail/analytics 由 durable 链解析与 index.json 读+解析主导，Value 树占比小）；book_detail 残余 593 次为 axum 链 + 三读三解析的固有面。

## 三、必红变异验证（2/2 全咬红并还原）

- **M1（键名漂移必红）**：`BookDetailResponse` 的 `rename "nextChapter"` 改 `"next_chapter"` → `book_detail_returns_book_chapters_next` 必红（`parsed["nextChapter"]` 变 Null，`M1_RC=101`）——锁死 TS 契约键名；
- **M2（双重序列化回退必红）**：恢复 pre-1778 的 `to_value` Value 树物化形态 → `read_chain/book_detail` 预算精确 panic（`773 > 680`，`M2_RC=101`）——锁死直序列化不被无声回退；
- 双双还原后残渣扫描 0 命中。

## 四、五关门禁终链实证

- `fmt:gate` rc=0（双 crate 0 漂移）
- `clippy:gate` rc=0（双 crate 0 告警）
- `cargo:ignored-sweep` rc=0（6 组全绿）
- `INKOS_DUEL=1 cargo:testgate` rc=0：engine-rs **96 目标 2560 passed** · duel 真跑 **31/2 恰地板 31** · `schema-export` 2 passed · src-tauri **26 目标 618 passed** · 双锁 **0 漏洞**
- `gate:ts` **二十一腿全绿** rc=0（含 `rust-bin` 增量重建、三活体冒烟、`engine-contract-diff`、`work-alternation`、`check-licenses`、`route-parity`、`schema-parity`）
- `commit-hygiene` 与 `U+FFFD` 扫描全净。

## 五、出口与下一号

- 双端点双重序列化消除收官并经两项预算锁死；下号自 **1779** 起（以收口实查为准）。
