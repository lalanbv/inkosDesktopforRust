# 1781号：title_dedup 纯 CPU 0GC（no_dup 分配 582→381 −34.5% / hit 1,262→245 −80.6%，耗时 −7.6% / −9.8%）+ 两项预算收紧锁定

- **日期**：2026-12-04
- **轮号**：1781（`pnpm change-no` 三源核查定号，无并行会话冲突）
- **定位**：高性能 / 0GC 热路径第八选点（`title_dedup` 纯 CPU 纯函数族——每次 write-next settle 调用两次的 `resolve_duplicate_title`：writer 输出 + 持久化面）

## 一、实施（`engine-rs/src/agents/post_write_validator.rs`，语义恒等）

1. **`strip_punct` `Cow::to_string()` → `into_owned()`**：regex `replace_all` 命中时返回 `Cow::Owned`，`.to_string()` 对 Owned 分支多一次整串克隆——`into_owned()`（Owned 移交 / Borrowed 分配）语义恒等且免克隆（no_dup 路径 200 标题全量 strip，−200 次）。
2. **`extract_chinese_title_terms` 流式化**（711 号 `extract_chinese_title_qualifier` 同型收尾）：
   - `segments: Vec<&str>` 全量 collect → `cjk_segment_re().find_iter` 惰性流式；
   - 逐段 `chars: Vec<char>` 收集 → 单缓冲 `clear()` 复用（200 标题 ~100+ 段各一次 Vec 分配 + 增长重分配全消）；
   - `terms: HashSet::with_capacity(text.chars().count() / 2 + 8)` 容量一次预保留（免多次扩表 rehash 重分配）。
3. 新增 2 枚语义恒等测试（`post_write_validator` 29/29 全绿）：
   - `extract_chinese_title_terms_matches_reference_on_edge_cases`（7 向量：空串/纯 ASCII/单字/ab/标点夹心/全角空格混合/重复——流式形态与旧 segments-collect 参考实现逐例集合相等）；
   - `strip_punct_semantics_unchanged`（7 向量：CJK+数字/全角标点/竖线/空格 trim/空串/纯中文/英文——`[^\p{L}\p{N}]` 全滤逐例一致）。

## 二、实测与预算收紧（`engine-rs/benches/hot_paths.rs`）

| 基准 | 旧分配 → 新分配 | 旧预算 → 新预算 | 耗时变化 |
| --- | --- | --- | --- |
| `title_dedup/resolve_no_duplicate_200` | 582 → **381**（**−34.5%**） | 640 → **440** | **−7.6%**（`p=0.00`） |
| `title_dedup/resolve_duplicate_hit_200` | 1,262 → **245**（**−80.6%**） | 1,388 → **290** | **−9.8%**（`p=0.00`） |

## 三、必红变异验证（2/2 全咬红并还原）

- **M1（`into_owned` 回退必红）**：恢复 `Cow::to_string()` 克隆形态 → `resolve_no_duplicate_200` 预算精确 panic（`582 > 440`，`M1_RC=101`）——锁死去克隆不被无声回退；
- **M2（terms 流式回退必红）**：恢复 pre-1781 的 segments-collect + 逐段 chars Vec 形态 → `resolve_duplicate_hit_200` 预算精确 panic（`1,060 > 290`，`M2_RC=101`）——锁死流式化不被无声回退；
- 双双还原后残渣扫描 0 命中（两枚恒等测试全程护住语义面）。

## 四、五关门禁终链实证

- `fmt:gate` rc=0（双 crate 0 漂移）
- `clippy:gate` rc=0（双 crate 0 告警）
- `cargo:ignored-sweep` rc=0（6 组全绿）
- `INKOS_DUEL=1 cargo:testgate` rc=0：engine-rs **96 目标 2566 passed**（+2）· duel 真跑 **31/2 恰地板 31** · `schema-export` 2 passed · src-tauri **26 目标 618 passed** · 双锁 **0 漏洞**
- `gate:ts` **二十一腿全绿** rc=0（含 `rust-bin` 增量重建、三活体冒烟、`engine-contract-diff`、`work-alternation`、`check-licenses`、`route-parity`、`schema-parity`）
- `commit-hygiene` 与 `U+FFFD` 扫描全净。

## 五、出口与下一号

- `title_dedup` 纯 CPU 热路径收官并经两项预算锁死；下号自 **1782** 起（以收口实查为准）。
