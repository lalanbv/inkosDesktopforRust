# 1777号：book_search 热路径 local_search 流式 0GC 重构（warm 分配 1,679→142 −91.5% / 字节 −70.1% / 耗时 −6.7%）+ 两项预算收紧锁定

- **日期**：2026-12-04
- **轮号**：1777（`pnpm change-no` 三源核查定号，无并行会话冲突）
- **定位**：高性能 / 0GC 热路径第四选点（`book_search/warm_300ch` 1,679 次分配——磁盘投影已建、内容未变的热路径单次检索仍要「全量预建 fingerprints + metadata_json 序列化 + existing_rows 收集 + 整表二次克隆」）

## 一、流式单遍重构（`engine-rs/src/utils/local_search.rs`，语义与既有测试全量保真）

1. **`replace_scope` 流式化**：
   - 借用 `documents` 建 `incoming: HashMap<&str, usize>`（零 `String` 键），SQLite 逐行流式读取经 `row.get_ref` **借用** `document_id`/`content_hash` 与栈上 `[u8; 64]` SHA-256 ASCII 十六进制摘要直接比对（原 `Vec<(String,String)>` 收集 + `iter().cloned().collect()` 整表二次克隆全消）；
   - `metadata_json` 不再全量预序列化——新增 `Sha256Writer`（`std::io::Write` 适配器）+ `serde_json::to_writer` 把元数据**直写哈希器**零堆分配（仅哈希失配真正 upsert 时才 `to_string` 落堆）；摘要编入栈上 `[u8; 64]`（原 `format!("{:x}")` 每章一次堆分配）；
   - `upsert`/`remove` 语句**懒编译**（热路径零变更时零 prepare）；变更文档按引用直传 `params!`（消除 `NormalizedDocument` 5 字段克隆——`tokenize_document_fields` 仅产出两段分词串）；同 id 重复取末条（与原顺序逐条 upsert 终态一致）；`stale_ids` 删除语义保持。
2. **`search` 零中间拷贝**：无 `kinds` 过滤（热路径主形态）走静态 SQL 常量 + `params!` 直传（免 `Vec<&str>`/`Vec<String>`/`Vec<Value>` 三次逐项拷贝）；`metadataJson` 经 `row.get_ref` 借用反序列化（免整列 `String` 中转）；有 `kinds` 过滤分支保持 `format!` 动态 SQL（保留 TS 语义与既有测试覆盖）。
3. 退役 `NormalizedDocument` 结构与 `document_hash` 返 `String` 形态（`document_hash_hex` 返栈上数组）。

## 二、实测与预算收紧（`engine-rs/benches/hot_paths.rs`）

| 基准 | 旧分配 → 新分配 | 旧预算 → 新预算 | 耗时变化 |
| --- | --- | --- | --- |
| `book_search/warm_300ch` | 1,679 → **142**（**−91.5%**） | 2,098 → **170** | **−6.7%**（`p=0.00`） |
| `book_search/cold_300ch` | 253,367 → **250,939**（−1.0%） | 316,708 → **262,000** | 持平（分词主导） |

- `warm` 字节 213,360 → **63,832 B（−70.1%）**；`local_search` 10/10 单测全绿（含 `replace_scope_tokenizes_only_changed_documents` 分词计数锁与 `replace_scope_removes_missing_ids` 删除语义锁）。

## 三、必红变异验证（2/2 全咬红并还原）

- **M1（哈希比对恒失配）**：`existing_hash` 比较恒为 false → `replace_scope_tokenizes_only_changed_documents` 必红（`6 ≠ 3`——未变化文档被重新分词，`M1_RC=101`）——锁死「内容未变零分词」核心语义；
- **M2（摘除 stale 删除）**：`stale_ids` 删除分支禁用 → `replace_scope_removes_missing_ids` 必红（已删文档 `b` 仍被检索命中，`M2_RC=101`）——锁死作用域收缩删除语义；
- 双双还原后残渣扫描 0 命中。

## 四、五关门禁终链实证

- `fmt:gate` rc=0（双 crate 0 漂移）
- `clippy:gate` rc=0（双 crate 0 告警）
- `cargo:ignored-sweep` rc=0（6 组全绿）
- `INKOS_DUEL=1 cargo:testgate` rc=0：engine-rs **96 目标 2560 passed** · duel 真跑 **31/2 恰地板 31** · `schema-export` 2 passed · src-tauri **26 目标 618 passed** · 双锁 **0 漏洞**
- `gate:ts` **二十一腿全绿** rc=0（含 `rust-bin` 增量重建、三活体冒烟、`engine-contract-diff`、`work-alternation`、`check-licenses`、`route-parity`、`schema-parity`）
- `commit-hygiene` 与 `U+FFFD` 扫描全净。

## 五、出口与下一号

- `book_search` 热路径 0GC 重构收官并经两项预算锁死；下号自 **1778** 起（以收口实查为准）。
