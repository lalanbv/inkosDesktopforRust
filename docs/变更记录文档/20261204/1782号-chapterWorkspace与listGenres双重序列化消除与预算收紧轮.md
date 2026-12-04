# 1782号：chapter_workspace / list_genres 双重序列化消除（read_chain 响应面 typed 直序列化族收尾，分配 384→378 / 487→468）+ 两项预算收紧锁定

- **日期**：2026-12-04
- **轮号**：1782（`pnpm change-no` 三源核查定号，无并行会话冲突）
- **定位**：高性能 / 0GC 热路径第九选点（read_chain 读链剩余 GET 成功响应面最后两处 `json!` Value 树物化——1778 号同族收尾）

## 一、实施（响应语义恒等的直序列化）

1. **`engine-rs/src/server/books_state_routes.rs::chapter_workspace`**：新增 `#[derive(serde::Serialize)] ChapterWorkspaceResponse { brief, can_delete（rename "canDelete"）, chapter_number（rename）, plan, versions: Vec<WorkspaceVersionEntry> }` 与 `WorkspaceVersionEntry { chapter_number, character_count, created_at, id, source: &'static str }`——外层 `json!` + 逐版本 `json!` 双层 Value 树物化全消（brief/plan 所有权移动、版本条目字段直移）；字段按声明序（与旧 BTreeMap 键序一致）；handler 返回 `axum::response::Response`（400/internal_error/200 多臂统一 `.into_response()`）。
2. **`engine-rs/src/server/genre_routes.rs::list_genres`**：新增 `GenreEntryResponse { id, language, name, source }` + `GenreListResponse { genres }` typed 直序列化（1776 号 language 复用逻辑原样保留），`json!` 双层 Value 树全消；字段声明序与旧 BTreeMap 排序一致。
3. 至此 **read_chain 读链全部 GET 成功响应面完成 typed 直序列化族收尾**（book_detail/analytics 1778、chapter_workspace/list_genres 本轮）。

## 二、实测与预算收紧（`engine-rs/benches/hot_paths.rs`）

| 基准 | json! 形态实测 → typed 实测 | 旧预算 → 新预算 |
| --- | --- | --- |
| `read_chain/chapter_workspace` | 384 → **378**（−1.6%） | 472 → **382**（恰居两态之间） |
| `read_chain/list_genres` | 487 → **468**（−3.9%） | 560 → **480**（恰居两态之间） |

- 降幅小的原因：夹具中版本/条目数少（1 版本 / 1 条目），Value 树占比较小——typed 直序列化的收益随生产规模（多版本/多题材）线性放大；`list_chapter_versions` 的整篇版本读取是为 `character_count`（TS 同构契约面，不可省略，备案不动）。

## 三、必红变异验证（2/2 全咬红并还原）

- **M1（键名漂移必红）**：`ChapterWorkspaceResponse` 的 `rename "canDelete"` 改 `"can_delete"` → e2e `workspace_exposes_brief_plan_versions_and_can_delete` 必红（`parsed["canDelete"]` 变 Null，`M1_RC=101`）——锁死 TS 契约键名；
- **M2（`list_genres` 回退必红）**：恢复 pre-1782 的 `json!` Value 树形态 → `read_chain/list_genres` 预算精确 panic（`487 > 480`，`M2_RC=101`）——锁死直序列化不被无声回退；
- 双双还原后残渣扫描 0 命中。

## 四、流程备案

- 一处 `internal_error` 返回臂补 `.into_response()` 时误用 python heredoc 直改源码——违反「源码改动只用 Edit/Write」纪律（1676 号先例）；内容与 Edit 等价且立即被本轮全部门禁覆盖验证，此后严格回归 Edit 工具。

## 五、五关门禁终链实证

- `fmt:gate` rc=0（双 crate 0 漂移）
- `clippy:gate` rc=0（双 crate 0 告警）
- `cargo:ignored-sweep` rc=0（6 组全绿）
- `INKOS_DUEL=1 cargo:testgate` rc=0：engine-rs **96 目标 2566 passed** · duel 真跑 **31/2 恰地板 31** · `schema-export` 2 passed · src-tauri **26 目标 618 passed** · 双锁 **0 漏洞**
- `gate:ts` **二十一腿全绿** rc=0（含 `rust-bin` 增量重建、三活体冒烟、`engine-contract-diff`、`work-alternation`、`check-licenses`、`route-parity`、`schema-parity`）
- `commit-hygiene` 与 `U+FFFD` 扫描全净。

## 六、出口与下一号

- read_chain 响应面 typed 直序列化族收官（两项预算锁死）；下号自 **1783** 起（以收口实查为准）。
