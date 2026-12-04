# 1774号：会话读面 session_restore 热路径 0GC 重构（分配 −32.3% / 字节 −34.2% / 耗时 −21.3%）+ 预算收紧锁定（5,500→3,750）

- **日期**：2026-12-04
- **轮号**：1774（`pnpm change-no` 三源核查定号，无并行会话冲突）
- **定位**：高性能 / 0GC 热路径专项优化（由 1769 跑 `hot_paths` 时 `session_read_face` 实测剖析浮出：每次 `GET /api/v1/sessions/:id` 投影 398 条消息竟触发 5,416 次堆分配 / ~1 MB，其中 99.3% 集中在 `message_events_to_interaction_messages`）

## 一、7 类热路径冗余堆分配根治（`engine-rs/src/interaction/session_restore.rs`）

1. **`content_blocks` 零分配借用切片**：原返 `Vec<&Value>`（每条助手消息在 `skill_request_ids` 扫描、`toolCall` 遍历、`has_tool_call_content` 三处各分配一次）；改返 `&[Value]` 直接零拷贝借用底层 `Vec<Value>`。
2. **助手消息正文单次提取零 `clone()`**：原对同一正文连调 2 次 `text_from_content` + 1 次 `.trim().to_string()` + 1 次 `raw_text.clone()`（单消息 4 次堆分配）；新增零分配空检 `has_non_empty_text` + 精确预估容量两遍扫描 `text_from_content`，仅提取一次并直接所有权移入 `content` 或 `suppressed_text`（`Option<Cow<'_, str>>`，完整保持 `completion_message && suppress_text` 共存边界语义）。
3. **思考段零中间 `Vec` 拼接（`join_thinking_strs`）**：原无条件执行 `pending_thinking.clone()` + `Vec<Option<String>>` + `Vec<String>` + 逐项 `.trim().to_string()` + `join`；改为 `pending_thinking: Vec<String>` + `&str` 迭代器直接写入单缓冲区 `join_thinking_strs`，无思考段时零分配。
4. **`RestoredToolCall::args` `Cow<'a, Value>` 借用**：原入表先深克隆 `Value::Object`，配对时二次克隆；改 `Cow::Borrowed` 直接借用事件内 JSON 对象，免去入表克隆。
5. **`toolResult` 正文单次 trimmed 提取 + 尾部 pending 原地扩写**：新增 `text_from_content_trimmed`（单块直 `trim().to_string()`，多块原地 `truncate`+`drain`，消除双重分配）；尾部挂工具卡直接 `obj.get_mut("toolExecutions")` 原地 `extend` 移入 `pending_tool_executions`，零数组克隆；跳过 `json!` 宏中间开销直接构造 `serde_json::Map`。
6. **`committed_message_events` 按需建 `request_kinds` + 预分配**：`session_kind.is_none()`（会话读面 99% 场景）时直接跳过整张 `request_kinds` `HashMap` 构建，同时预分配 `committed` 与 `messages` 缓冲区（`24 → 4` 次分配，**−83.3%**）。
7. **`user_input_content` 单 `String` 预分配写入 + `skill_request_ids` 懒零分配**：`user_input_content` 改为按精确长度一次 `String::with_capacity` 拼接；无 `use_skill` 时 `skill_request_ids` 保持 0 容量零堆分配。

## 二、实测性能与分配对比（`hot_paths/session_read_face` 200 轮 / 398 消息）

| 指标 | 优化前（1671 基线） | 优化后（1774） | 改善 |
| --- | --- | --- | --- |
| 总堆分配次数 | 5,416 | **3,667** | **−32.3%**（逼近 `Vec<Value>` 理论下界 ~3,460） |
| 总分配字节数 | 999,909 B | **658,210 B** | **−34.2%**（单次省 341 KB） |
| `committed_message_events` 分配 | 24 / 47,160 B | **4 / 27,544 B** | **−83.3% / −41.6%** |
| `message_events_to_interaction_messages` 分配 | 5,379 / 867,061 B | **3,650 / 544,978 B** | **−32.1% / −37.1%** |
| Criterion 耗时（200 轮） | 212.1 µs | **163.2–165.5 µs** | **−21.3%**（吞吐 **+27.0%**，`p=0.00`） |

- `engine-rs/benches/hot_paths.rs` 收紧 `SESSION_READ_FACE_ALLOC_BUDGET`：**`5_500 → 3_750`**（仅留 ~2.2% 余量，永久锁死防回归）。

## 三、新增单测、必红变异与五关门禁终链

- **新增边角单测 3 枚**（`session_restore` 14/14 全绿）：`text_and_thinking_helpers_preserve_trim_and_multiblock_semantics`、`user_input_content_formats_zh_and_en_attachments`、`committed_message_events_respects_session_kind_and_none`。
- **必红变异 2/2 全咬红并还原**：
  - M1（预算回归必红）：助手消息分支模拟多做一次 `text_from_content` → `hot_paths -- session_read_face` 精确 panic（`3800 > 3750`，`M1_RC=101`）→ 还原；
  - M2（`session_kind` 过滤退化必红）：绕过 `session_kind.is_some()` 分支 → `committed_message_events_respects_session_kind_and_none` 必红（`left: 2, right: 1`，`M2_RC=101`）→ 还原。
- **五关门禁终链 rc=0**：
  - `fmt:gate` rc=0（双 crate 0 漂移）
  - `clippy:gate` rc=0（双 crate 0 告警）
  - `cargo:ignored-sweep` rc=0（6 组全绿）
  - `INKOS_DUEL=1 cargo:testgate` rc=0：engine-rs **96 目标 2558 passed**（+3）· duel 真跑 **31/2 恰地板 31**（会话读面双腿逐键全等）· `schema-export` 2 passed · src-tauri **26 目标 618 passed** · 双锁 **0 漏洞**
  - `gate:ts` **二十一腿全绿** rc=0（含 `rust-bin` 增量重建最新引擎二进制、三活体冒烟、`engine-contract-diff`、`work-alternation`、`check-licenses`、`route-parity`、`schema-parity`）
  - `commit-hygiene` 与 `U+FFFD` 扫描全净。

## 四、出口与下一号

- 会话读面 0GC 热路径优化收官并经预算锁死；下号自 **1775** 起（以收口实查为准）。
