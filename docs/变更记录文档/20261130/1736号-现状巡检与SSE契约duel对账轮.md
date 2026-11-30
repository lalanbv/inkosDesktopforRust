# 1736 号——自主立项：现状巡检（0GC/热路径五面定性台账）+ R93 SSE 帧序号契约 duel 对账补缺

日期：2026-11-30。/goal 持续开发轮：v14 出口清单与备份域批二均已收官
（1734/1735），本轮按「按软件现状分析自主立项」授权做现状巡检+守卫补缺。
**裁决**：v15 对标调研轮顺延下一轮（本轮提示两候选——选性能/0GC 审计面
专项：用户硬词「0GC/高性能」直击+实跑可验证+为 v15 提供新鲜差距基线）。

## ① 现状巡检：0GC/热路径五面定性台账

逐面实读定性（判定基准：674 号约束=bench 面零装配零格式化；热路径分配
在 IO 阴影内且量级有界者定性可接受，不硬凑改造）：

| 面 | 分配点 | 量级 | 判定 |
| --- | --- | --- | --- |
| `segment_guard` 每请求 | percent_decode_str→Cow（无百分号编码时**零分配借用**）；format!/json! 仅错误冷路径 | 每请求 | **0GC ✓** |
| `agent_router` chat_once 取号 | `Arc<AtomicU64>` fetch_add + Semaphore acquire_owned（R79 设计） | 每请求 | **0GC ✓** |
| `sse.rs` 广播帧 | `serde_json::to_string(data)` 每广播一次（全消费者共享同一 SsePayload clone）；`seq.to_string()` 每帧一次小分配 | 事件率有界（写作 delta 百帧/秒级） | 可接受（IO 阴影内，axum Event id 需 String 不可避免） |
| `request_id_middleware` | path.to_string + uuid 格式化 | 每请求一次 | 可接受（请求级非帧级） |
| `diag_log` 日志行 | `sanitize_log_line` 0GC 快路径（R92 既有——无敏感标记字节零分配借用） | 每行 | **0GC ✓** |

**结论**：热路径经 711-725 五选点收敛+674 号约束+R92 快路径后，当前形态
无新增可改造点——巡检定性全绿，0GC 负债维持清偿态。

## ② 守卫补缺：R93 SSE 帧序号契约 duel 对账（真缺口）

巡检发现真缺口：**R93 新契约面（stream:anchor/stream:gap/帧 id:）无跨腿
对账守卫**——既有 `sse_event_face_duel`（128 号）只对账事件负载面且采集
器丢弃 `id:` 行。补 `sse_frame_anchor_duel` 对跑（tests/strangler_duel.rs）：
- 双腿各自订阅 `/api/v1/events`（不发起回合，轻量）；
- 断言：连接建立帧序列 **ping 先行 + stream:anchor 存在 + anchor 帧 `id:`
  行与负载 `seq` 恒等**（0=无广播基线合法）+ 契约负面**连接建立帧面无
  `retry:` 行**（不做服务端重放语义的一半——重放由 task:snapshot/replay
  承担）；
- 双腿帧内字段序不同（hono event→data→id / axum 按调用序）属引擎既定事
  实——**按行解析与序无关**（对账面=三字段都在帧内）。
- **duel 台账地板 25→26**（scripts/cargo-test-gate.mjs，注释链追加 1736）；
  自检推导 DUEL_CURRENT_TOTAL=地板+豁免上限=28。
- 实跑修正一次：首版断言 `anchor_id > 0` 误判——空 hub 时 anchor seq=0
  是合法基线（无广播），恒等性才是契约核心。

## ③ 测试与门禁

- duel 对跑真跑绿（INKOS_DUEL=1，双腿 anchor 契约成立）；testgate rc=0
  地板 26 判定通过（engine-rs 95 目标 2491 passed〔+2〕、duel 真跑 26/
  豁免 2 恰地板、src-tauri 26 目标 609、双锁 0 漏洞）。
- 门禁五关终链全绿：fmt 双 0 / clippy 双 0（首链一红：unwrap_or_else
  闭包→unwrap_or）/ ignored-sweep rc=0 / gate:ts 十四腿 rc=0。
- U+FFFD 净。

## ④ 出口

现状巡检定性全绿（0GC 负债清偿态维持）+ R93 契约对账守卫补缺入台账。
**下一轮候选：v15 对标调研轮**（顺延惯例——v 号加一、画像字母自 AC 起、
80 款避开全部已画像、R 号接登记表；本轮巡检台账为其新鲜差距基线）。
沿前序：R59a 真壳冒烟（等用户）/ R64 批三（对方认领）。下号自 1737 起。
