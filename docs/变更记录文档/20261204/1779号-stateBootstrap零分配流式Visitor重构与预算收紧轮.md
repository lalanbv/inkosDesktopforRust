# 1779号：state_bootstrap 零分配流式 Visitor 重构（list_books 分配 375→229 −38.9% / book_detail 593→447 −24.6%）+ 两项预算收紧锁定

- **日期**：2026-12-04
- **轮号**：1779（`pnpm change-no` 三源核查定号，无并行会话冲突）
- **定位**：高性能 / 0GC 热路径第六选点（`state_bootstrap.rs` 的 `load_durable_artifact_chapter_numbers` 与 `resolve_runtime_language`——durable 链权威进度的公共底座，被 `list_books` / `book_detail` / `write_next` / `plan`/`draft` 四类路径共同调用；此前 `serde_json::from_str::<Vec<serde_json::Value>>` 把整份 `index.json` 全量物化成动态 Value 树仅为取一个 `number: i64` 整数字段，`book.json` 同型仅为判 `language == "zh"`）

## 一、零分配流式 Visitor 重构（`engine-rs/src/state/state_bootstrap.rs`）

1. **`parse_index_chapter_numbers`**：`serde::de::Visitor` 流式解析——`EntryNumber` visitor 对数组元素直接遍历对象键（`IgnoredAny` 吞非 `number` 键），`OptionalI64` visitor 逐值形态消化（i64/u64 直取、f64/bool/str/null/嵌套数组/嵌套对象按 `Vec<Value>` 参考语义全走 `as_i64() → None`），正整数过滤后直入输出 `Vec<i64>`（消除每条目的 Map+多键+嵌套 Value 分配）；解析失败 `unwrap_or_default` 语义保持。
2. **`parse_book_language_is_zh`**：同型零分配 visitor 直判 `language` 字符串恰为 `"zh"`（消除整棵 `book.json` Value 树 + `language` String 中转）。
3. **`load_durable_artifact_chapter_numbers`**：目录章号直接 `all.reserve(entries.len())` 后追加（原第二份 `file_chapters` `Vec` + `extend` 合并消除）。

## 二、边界恒等实证与预算收紧

- **新增 2 枚边角恒等单测**（`state_bootstrap` 60/60 全绿，既有 12 枚 durable 链语义测试全绿）：`parse_index_chapter_numbers_matches_value_reference_on_all_edge_cases`（8 向量：空数组/嵌套对象/`[null,true,42,"bad",[1,2],{number:0},{number:-3},{number:"5"},{number:1.5},{number:null},{number:7}]`/**重复键末条胜出**/`\u006eumber` 转义键/`{}`/非法 JSON/半截数组）与 `parse_book_language_is_zh_matches_value_reference`（10 向量：zh/en/缺字段/数字/null/重复键两序/转义键/数组/非法）——流式 visitor 与 `Vec<Value>` 参考实现逐例断言相等；
- 实测：`read_chain/list_books` 分配 **375 → 229（−38.9%）**、字节 **33,225 → 23,246 B（−30.0%）**、耗时 **−4.9%**（`p=0.00`）；`read_chain/book_detail` 分配 **593 → 447（−24.6%**，较 1778 前 773 累计 −42.2%）；`engine-rs/benches/hot_paths.rs` 预算收紧 `list_books 812 → 265`、`book_detail 680 → 515` 永久锁死。

## 三、必红变异验证（2/2 全咬红并还原）

- **M1（重复键语义退化必红）**：`EntryNumber` 改取首个重复 `number` 键 → 边角恒等测试必红（`[1,4] ≠ [9]`，`M1_RC=101`）——锁死「重复键末条胜出」与 `Vec<Value>` 参考逐例等价；
- **M2（Value 树回退必红）**：`parse_index_chapter_numbers` 恢复 pre-1779 的 `Vec<serde_json::Value>` 全量物化形态 → `read_chain/list_books` 预算精确 panic（`372 > 265`，`M2_RC=101`）——锁死流式化不被无声回退；
- 双双还原后残渣扫描 0 命中。

## 四、五关门禁终链实证

- `fmt:gate` rc=0（双 crate 0 漂移）
- `clippy:gate` rc=0（双 crate 0 告警；顺带 `map_or` → `is_ok_and` 清偿）
- `cargo:ignored-sweep` rc=0（6 组全绿）
- `INKOS_DUEL=1 cargo:testgate` rc=0：engine-rs **96 目标 2562 passed**（+2）· duel 真跑 **31/2 恰地板 31** · `schema-export` 2 passed · src-tauri **26 目标 618 passed** · 双锁 **0 漏洞**
- `gate:ts` **二十一腿全绿** rc=0（含 `rust-bin` 增量重建、三活体冒烟、`engine-contract-diff`、`work-alternation`、`check-licenses`、`route-parity`、`schema-parity`）
- `commit-hygiene` 与 `U+FFFD` 扫描全净。

## 五、出口与下一号

- durable 链底座零分配流式化收官并经两项预算锁死；下号自 **1780** 起（以收口实查为准）。
