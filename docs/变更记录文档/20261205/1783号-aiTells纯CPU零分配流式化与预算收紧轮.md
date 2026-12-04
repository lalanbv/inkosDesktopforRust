# 1783号：ai_tells 纯 CPU 0GC（scan_zh 分配 62→27 −56.5% / scan_en 364→174 −52.2%，耗时 zh −7.5%）+ 两项预算收紧锁定

- **日期**：2026-12-05
- **轮号**：1783（`pnpm change-no` 三源核查定号，无并行会话冲突；前一日高峰期暂停中断后续跑完成）
- **定位**：高性能 / 0GC 热路径第十选点（`ai_tells` 纯 CPU 纯函数族——`analyze_ai_tells` 四维度 AI 痕迹扫描，写作/审计链每章消费）

## 一、实施（`engine-rs/src/agents/ai_tells.rs`，语义与既有 8 测全量保真）

1. **dim20 段长流式化**：原 `paragraph_split_re().split().map(trim.to_string()).collect::<Vec<String>>` 只为产出 `Vec<f64>` 段长——段落 String 物化全消，惰性切分直接产出长度流（空段过滤语义不变）。
2. **dim23 惰性迭代 + 滚动前缀**：原句子 `Vec<String>` collect + 前缀 `Vec<String>` collect + 逐对比较三段式——句子 String 物化与前缀 Vec 全消，改为惰性切分逐句维护「句数 + 滚动前缀（EN 首词小写 / ZH 前 2 字符）+ 连续计数器」，空句（UTF-16 ≤2）跳过语义逐例一致；出口条件合并为 `sentence_count >= 3 && max_consecutive >= 3`。
3. **dim22 键直用 `&'static str`**：词表本就是 const（ZH 词原样 / EN 词纯 ASCII 小写，720 号注释锚定）——键直用词原文，免逐命中词 `to_lowercase()`/`to_string()` 分配（`transition_counts: Vec<(&'static str, usize)>`）。

## 二、实测与预算收紧（`engine-rs/benches/hot_paths.rs`）

| 基准 | 旧分配 → 新分配 | 旧预算 → 新预算 | 耗时变化 |
| --- | --- | --- | --- |
| `ai_tells/scan_3000zh` | 62 → **27**（**−56.5%**） | 68 → **30** | **−7.5%**（`p=0.00`） |
| `ai_tells/scan_en` | 364 → **174**（**−52.2%**） | 400 → **195** | 持平（EN 成本由整文 `to_lowercase` 单源主导，1586 号锚定） |

- `ai_tells` 8/8 单测全绿（dim20/21/22/23、hedge 大小写不敏感、varied 文本、空内容）。

## 三、必红变异验证（2/2 全咬红并还原）

- **M1（dim20 段落 String 物化回退必红）**：恢复 pre-1783 的段落 `Vec<String>` collect 形态 → `ai_tells/scan_3000zh` 预算精确 panic（`32 > 30`，`M1_RC=101`）——锁死段长流式化不被无声回退；
- **M2（dim23 句子/前缀物化回退必红）**：恢复 pre-1783 的句子 `Vec<String>` + 前缀 `Vec<String>` collect 形态 → `ai_tells/scan_en` 预算精确 panic（`494 > 195`，`M2_RC=101`）——锁死惰性滚动前缀不被无声回退；
- 双双还原后残渣扫描 0 命中（临时 helper `trimmed_chars_two` 一并退役）。

## 四、流程备案

- 本轮跨 2026-12-04/05 两日：1783 号立项考古于 04 日高峰期硬拦截前，续跑完成于 05 日——轮号以立项当日实查定号 1783（并发五条排队请求同指令合并执行一次闭环）。

## 五、五关门禁终链实证

- `fmt:gate` rc=0（双 crate 0 漂移）
- `clippy:gate` rc=0（双 crate 0 告警）
- `cargo:ignored-sweep` rc=0（6 组全绿）
- `INKOS_DUEL=1 cargo:testgate` rc=0：engine-rs **96 目标 2566 passed** · duel 真跑 **31/2 恰地板 31** · `schema-export` 2 passed · src-tauri **26 目标 618 passed** · 双锁 **0 漏洞**
- `gate:ts` **二十一腿全绿** rc=0（含 `rust-bin` 增量重建、三活体冒烟、`engine-contract-diff`、`work-alternation`、`check-licenses`、`route-parity`、`schema-parity`）
- `commit-hygiene` 与 `U+FFFD` 扫描全净。

## 六、出口与下一号

- `ai_tells` 纯 CPU 热路径收官并经两项预算锁死；下号自 **1784** 起（以收口实查为准）。
