# 1776号：read_chain/list_genres 二次读+二次解析消除（分配 880→487 −44.7% / 耗时 −29.5%）+ 预算收紧 1091→560 + 项目覆盖守卫边角钉死

- **日期**：2026-12-04
- **轮号**：1776（`pnpm change-no` 三源核查定号，无并行会话冲突）
- **定位**：高性能 / 0GC 热路径第三选点（`read_chain/list_genres` 880 次分配——全链路考古发现**算法级浪费**：`list_available_genres` 扫描期已逐文件读取+解析（取 `name`），handler 又对每个条目调 `read_genre_profile` **二次读取+二次 frontmatter 解析**整份 md 仅为取 `language` 字段）

## 一、实施（语义逐字节保真的消除方案）

1. **`engine-rs/src/agents/rules_reader.rs`**：`GenreInfo` 增 `language: String` 字段，`scan_genre_dir` 扫描期解析时一并捕获（`parse_genre_profile` 恒产出 `String`——frontmatter 缺省走 serde default `"zh"`，与重读同一文件取值恒等）。
2. **`engine-rs/src/server/genre_routes.rs::list_genres`** 分源处理（对齐 TS `listGenres` 的 `readGenreProfile` 语义）：
   - **Project 条目**：扫描期读的恰是三级查找第一优先路径 `genres/{id}.md`（解析成功才入表），捕获值与重读恒等 → 直接复用，免去整份 md 二次读+二次解析；
   - **Builtin 条目保留重读守卫**：项目级同 id 文件存在时（含**扫描阶段被更靠前的坏文件中断、覆盖文件未入表**的中断形态——TS try/catch 整段吞错语义），language 须取自项目级文件 → 此时走 `read_genre_profile` 全路径；项目级无覆盖时 `read_genre_profile` 必命中扫描期读过的 `builtin/{id}.md`（含 `id="other"` 自身），捕获值恒等 → 直接复用。
3. **新增边角契约测试** `genres_list_builtin_entry_language_follows_project_override`（`e2e_write_next_contract.rs`）：构造「项目级坏文件 `a_bad.md` 按码点序先于 `xianxia.md` → 项目扫描阶段中断 → 列表仅内置 xianxia（Builtin 来源）+ 项目级覆盖文件带 `language: "en"`」形态，钉死响应 language 必取项目级 `"en"` 而非内置快照 `"zh"`（现有 `genres_crud_full_cycle` 全周期回归同跑绿）。

## 二、实测与预算收紧

| 指标 | 优化前 | 优化后 | 改善 |
| --- | --- | --- | --- |
| `read_chain/list_genres` 分配 | 880（字节 228,229） | **487**（字节 119,911） | **−44.7% / −47.5%** |
| Criterion 耗时 | ~139 µs | **97.9 µs** | **−29.5%**（`p=0.00`） |

- `engine-rs/benches/hot_paths.rs` 收紧 `read_chain/list_genres` 预算：**`1,091 → 560`**（留 ~15% 余量永久锁死；`verify:engine-bindings` 全绿确认带新字段的 `export_bindings_genreinfo` 重导出与 `schema-export` 新鲜度 2 passed）。

## 三、必红变异验证（2/2 全咬红并还原）

- **M1（守卫摘除必红）**：`list_genres` 摘除 Builtin 项目覆盖守卫（无条件用扫描快照）→ `genres_list_builtin_entry_language_follows_project_override` 必红（`left: "zh" / right: "en"`，`M1_RC=101`）——锁死中断形态语义；
- **M2（二次读回退必红）**：恢复 1776 前的「无条件 `read_genre_profile` 重读」形态 → `read_chain/list_genres` 预算精确 panic（`881 > 560`，`M2_RC=101`）——锁死优化不被无声回退；
- 双双还原后残渣扫描 0 命中。

## 四、五关门禁终链实证

- `fmt:gate` rc=0（双 crate 0 漂移）
- `clippy:gate` rc=0（双 crate 0 告警）
- `cargo:ignored-sweep` rc=0（6 组全绿）
- `INKOS_DUEL=1 cargo:testgate` rc=0：engine-rs **96 目标 2560 passed**（+1）· duel 真跑 **31/2 恰地板 31** · `schema-export` 2 passed · src-tauri **26 目标 618 passed** · 双锁 **0 漏洞**
- `gate:ts` **二十一腿全绿** rc=0（含 `rust-bin` 增量重建、三活体冒烟、`engine-contract-diff`、`work-alternation`、`check-licenses`、`route-parity`、`schema-parity`）
- `pnpm verify:engine-bindings` rc=0（187 bindings + schema-parity 新鲜度）
- `commit-hygiene` 与 `U+FFFD` 扫描全净。

## 五、出口与下一号

- `list_genres` 0GC 重构收官并经预算锁死；下号自 **1777** 起（以收口实查为准）。
