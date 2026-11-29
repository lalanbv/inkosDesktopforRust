# 1726 号——R79：模型调用的服务级并发上限与 Retry-After 遵从（v13 批一首件）

日期：2026-11-30。/goal 持续开发轮：清偿 v13 §3.1 R79 施工图 + v14 §3.6
增补验收条目（取消令牌替代轮询→Semaphore 语义天然覆盖；`p-limit`/`Semaphore`
形态；Retry-After 驱动退避）。2025 号出口清单顺延首件。

## ① 纯函数双端 + 共享 golden

- TS `packages/core/src/llm/retry-after.ts`：`parseRetryAfterDelayMs(header,
  nowMs, capMs)`（秒数/严格 RFC 1123 日期双形态——**双端手写同构日期解析**
  含星期一致性校验〔1970-01-01 周四锚点〕，不依赖各自引擎的 `Date.parse`
  差异；缺省/空白/非法 → null；负偏差 → 0；封顶 `RETRY_AFTER_CAP_MS=60_000`）
  + `serviceSlotKey(baseUrl)`（并发槽位键：只归一尾斜杠，其余逐字）。
  经 core barrel 导出。
- Rust `engine-rs/src/llm/retry_after.rs`：逐数值同构（`parse_http_date`
  用 days-from-civil 同一算法）。
- 共享 golden `packages/core/src/__tests__/golden/retry-after-vectors.json`
  14 向量（秒数简单/0/封顶 3600s→60s/负数非法/带空格/非整数非法/日期 30s 内
  未来→29000〔nowMs=00:00:01 锚〕/过去→0/远期→封顶/星期错→null/月份非法→
  null/null 头/空头/垃圾串）——TS `golden-retry-after.test.ts` 与 Rust
  `golden_retry_after_diff.rs` 双端同读逐数值锁死（含 capMs=60000 常量钉定）。

## ② schema 键 `maxInFlight`（双腿四层同步）

- TS `LLMServiceEntrySchema.maxInFlight`（int ≥1 optional）+ Rust
  `LLMServiceEntry.max_in_flight`（skip_serializing_if none）——R68/schema-parity
  守卫键面自动跟走。
- **services 配置写入面四层同步**（「归一不丢键」族跟走）：
  1. TS `studio/api/server.ts`：`ServiceConfigEntry` 接口 + `maxInFlightFieldOf`
     helper + 归一投影四处（数组形态/对象 custom:/custom/内置）全部接线；
  2. Rust `ServiceConfigEntry`（service_routes.rs）：结构体 + `from_json`
     （正整数 ≥1 过滤）+ `to_json`（缺省不落盘）+ `merged_with` + 三个
     `normalize_service_entry` 分支字面量 + `service_config_entry_full_key_sample`
     全键夹具（键集守卫哨兵同步置值——R68 守卫两腿同时给信号）。

## ③ Rust 并发上限（tokio Semaphore + 取消即释）

- `AgentRouter` 增 `max_in_flight: Option<usize>`（builder `with_max_in_flight`）
  + `service_limiters: Mutex<HashMap<槽位键, Arc<ServiceLimiter>>>`（惰性建槽；
  Router 为 Arc 共享句柄跨书跨 agent）。
- `ServiceLimiter`：`Semaphore`（在途上限）+ `in_flight`/`waiting` AtomicUsize
  （排队可观测）+ `acquire`（排队等待；owned permit）+ `stats(limit)` 快照；
  **`ServicePermitGuard`**：Drop 即释放许可并递减在途计数——被取消的 future
  drop 即时归还名额（v14 验收条「被取消的请求立即释放名额」本体）。
- 接线：`chat_once` 入口 `acquire_service_slot(&endpoint.base_url)`（permit
  存活至函数返回——覆盖 send+流消费全程；`None` 直通零开销）。全部 agent
  聊天（含 R25 接管链各轮）与 `chat_maintenance` 汇聚于此单点。
- 装配：`resolve_project_llm` 从 `llm.services` 匹配生效服务名条目读
  `maxInFlight` → `ProjectLlm.max_in_flight` → `build_project_router`
  `.with_max_in_flight(...)`。env 启动路由器缺省不限。
- 读面：`service_concurrency_stats()`（每槽位 limit/in_flight/waiting——
  「排队数可观测」；端点暴露随后续遥测轮）。

## ④ TS 并发上限（abort-aware FIFO 队列）

- 新模块 `packages/core/src/llm/service-limiter.ts`：模块级 Map（槽位键→
  {limit, inFlight, queue}）；`acquireServiceSlot(baseUrl, limit, signal)`：
  无上限直通零开销；上限内即占；满则 FIFO 入队（等待者持 signal——abort 时
  **立即从队列 splice 移除并 reject**，不占名额；首实现漏移除被镜像测试咬出
  「幽灵条目吞名额」真缺陷即修）；返回幂等 release。`serviceConcurrencyStats()`
  观测读面。
- 接线：`createLLMClient` 从 `config.services` 按服务名匹配解析
  `_maxInFlight`（LLMClient 新字段）；`chatCompletion` 的 `withTransientLLMRetry`
  run 回调入口统一取号（覆盖 anthropic/openai-custom/pi-ai 全部分支链；permit
  持有覆盖发送与流消费全程，try/finally release）。

## ⑤ Retry-After 遵从

- **Rust**：`StreamError::BadStatus` 二元组 → 结构体 `{code, body,
  retry_after_ms}`（构造点统一 `bad_status_from_response`——Retry-After 头在
  body 消费 move 前提取，头名单源）；`retry_after_ms()` 方法；`chat_once`
  返回 `ChatAttemptError { text, retry_after_ms }`（Display 文本形态零变化）；
  `chat_transient` 退避：有值 → `min(ms, 60s)` 封顶等待（tracing::warn 带
  delay_ms），无值 → 既有线性 800ms×attempt。
- **TS**：`throwLlmHttpError(response, errorCtx)` 统一非 2xx 出口（脱敏照旧 +
  `Retry-After` 头解析挂 `error.retryAfterMs`）；anthropic/openai-custom 两处
  throw 点换用；`withTransientLLMRetry` 退避分支同款封顶替换。
- 备案：pi-ai SDK 传输分支（非 custom native 链）错误经 SDK 内部，头不可达，
  本轮不接（custom native 是全部 agent 生产链）。

## ⑥ 测试与必红变异

- **镜像并发测试**：Rust `agent_router` tests +2（`spawn_slow_llm` 慢 mock 带
  在途峰值计数——limit=2 并发 4 → 服务端峰值恰 ≤2、stats 收口归零；取消释放
  ——持证 chat 被 abort 后 stats 归零、后续 chat ≈2s 完成〔名额泄漏形态 =
  ≈3.8s〕）；TS `service-concurrency.test.ts` 8 测（limit=2 并发 4 峰值≤2、
  取消出队让位〔waiting 2→1〕、release 幂等、无上限直通不建槽、
  `createLLMClient` 解析、**chatCompletion 接线面**〔stub fetch limit=1 两并发
  fetch 峰值=1 且槽位收口归零〕、Retry-After 封顶等待 50ms≪800ms、无值走线性
  ≥780ms）。
- **必红变异 4 连全咬**：M1 摘 Rust 取号 → 峰值测试红；M2 摘 TS 取号
  （**首跑存活**——既有测试只咬模块函数不咬接线面 → 补 chatCompletion 接线面
  测试后复测立红：接线无测试=不存在的纪律三度验证）；M3 摘 Rust Retry-After
  退避 → 行为测试红（`Retry-After: 0` 重试 808ms ≫ 500ms 断言窗）；M4 摘 TS
  Retry-After 退避 → 50ms 用例红（806ms）。逐一还原 grep 零残留。
- 既有回归全绿：`llm-retry-behavior.test.ts`（206 号双端对跑 5 测）零变化。

## ⑦ duel 与门禁

- duel 新增 `service_concurrency_config_duel`：PUT services/config 带
  `maxInFlight:3`+预算键并存 → 两腿 GET services/config 读回恒等（归一响应
  逐键全等）→ 二次 PUT 只带 models → merge 不回退 maxInFlight（「归一不丢键」
  跨腿活体）。首跑即咬出 **Rust GET services/config 读面缺 `maxInFlight`
  透传**（to_json 已加但 duel 用例驱动补全后绿）——duel 的价值实锤。
  `DUEL_EXECUTED_FLOOR` **24→25**（26 测形态自检自动推导）；INKOS_DUEL=1
  真跑 1.02s 一次过。
- **五关一次性全绿**（`caffeinate -s -i`；首链三红=clippy `sort_by_key`/
  drop-only 字段/R68 键面夹具值面——逐一清偿后终链复跑全绿；门禁期
  `find -newer` 零漂移，U+FFFD 净 20 文件 0 处）：
  - `fmt:gate` 双 0；`clippy:gate` 双 0；
  - `cargo:ignored-sweep` rc=0（挂起 6 组全绿）；
  - `cargo:testgate` rc=0：`engine-rs` **94 目标 2462 passed**（+1 目标
    `golden_retry_after_diff` +6 测；`service_concurrency*` 3 测入既有目标；
    duel 真跑 **25 / 豁免 2** 恰在新地板 25）、`src-tauri` **26 目标 606
    passed**、双锁 0 漏洞、全部必红自检绿（duel 地板自检自动推导 26 测形态）；
  - `gate:ts` 十三腿 rc=0（build 20.4s / typecheck 20.5s / test 134.6s /
    audit:npm 2.9s / audit:semantic-patterns 0.3s / rust-bin 12.5s /
    node-fallback-smoke 36.0s / engine-contract-diff 36.3s /
    export-epub-smoke 35.0s / work-alternation 5.2s / check-routes /
    route-parity / schema-parity 全 ✓；core 全量随 test 腿全绿——新增
    `service-concurrency` 8 测 + `golden-retry-after` 3 测；R68 族
    `config-keyset-parity` 6 / `schema-parity` 100 / `book-config-keyset-parity`
    7 全绿=键面自动跟走）。

## ⑧ 出口

R79 收官。沿 v14 出口：v13 批一余件 R81（模型卡数据外源化守卫）→ R90（变更
日志/平台声明/嵌入预设三小件）→ R91（编辑会话耐久性）→ R94 → R95 → R93；
沿前序 R59a 真壳冒烟（等用户）/ R64 批三（对方认领）。下号自 1727 起。
