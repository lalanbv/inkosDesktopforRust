# 1784号：sse_parse 0GC（full 分配 371→128 −65.5% / chunked 488→130 −73.4%，full 耗时 −28.4%）+ 两项预算收紧锁定

- **日期**：2026-12-05
- **轮号**：1784（工作树干净、当日目录实查最大号 1783，无并行会话占用信号）
- **定位**：高性能 / 0GC 热路径第十一选点——SSE 流式解析器（streaming_client 每
  网络块必经的最热纯 CPU 路径，627 号锚定「每 token 数次」；LLM 流式全链入口）

## 一、实施（`engine-rs/src/llm/sse_parser.rs` + `streaming_client.rs`，语义与既有 13 测逐例保真）

1. **事件直写调用方复用缓冲**：`push`/`finish` 签名改为
   `(&mut self, chunk, events: &mut Vec<SseEvent>)`——旧形态每帧一次块级结果
   Vec、每 push 一次事件 Vec（约 2 分配/帧）全消；`parse_sse_block`/
   `parse_openai_chunk` 同步直写。消费方 `streaming_client` 以跨块复用的
   `sse_events` 缓冲 + `drain(..)` 逐个交出所有权，match 臂按值语义逐字节
   不变。
2. **头指针扫描 + 单次出队**：旧逐帧 `drain(..end_abs)` 把剩余缓冲反复前移
   （整流形态 O(n²) 搬移，13KB×122 帧 ≈ 800KB）；改为 head 偏移扫描、每
   push 至多一次 `drain(..head)`。`\n\n`→`\r\n\r\n` 搜索序与 sep 判定逐字节
   保持旧形态（含混排分隔符折叠语义）。
3. **choices 首元素 seq visitor**：`FirstChoice` 自定义
   `Deserialize`（`deserialize_seq`）——首元素照常解析、其余 `IgnoredAny`
   跳过，免去每帧一次 choices Vec 分配。null/非数组/元素类型不符/顶层 seq
   形态载荷全部走 serde `invalid_type` 报错 → 整帧跳过，与旧 `Vec` 形态逐例
   等价（`malformed_or_mismatched_payloads_are_skipped` 7 形态活体覆盖）。

## 二、实测与预算收紧（`engine-rs/benches/hot_paths.rs`）

| 基准 | 旧分配 → 新分配 | 旧预算 → 新预算 | 耗时变化（bench:gate 工况，优化后已 `--update` 刷新基线） |
| --- | --- | --- | --- |
| `sse_parse/parse_full_stream` | 371 → **128**（**−65.5%**） | 408 → **140** | **−28.4%**（31.55→22.57µs） |
| `sse_parse/push_chunked_64b` | 488 → **130**（**−73.4%**） | 536 → **145** | −10.4%（34.09→30.53µs；chunked 时间由逐 push 扫描主导） |

- `sse_parser` 13/13 单测全绿（新增 `crlf_separator_split_across_chunks`：
  4 字节分隔符劈在 chunk 边界逐字符喂入的回归锁定）；`streaming_client`
  34/34 全绿。

## 三、变异咬合验证

- 预算压到实测之下（140→120）→ bench 精确 panic
  `分配越预算：sse_parse/parse_full_stream 单次 128 次 > 预算 120`——
  预算棘轮真红实锤，防「预算只提示不红」假守卫；还原后旧形态 371/488 均
  越新预算（371>140 / 488>145），三件优化任一回退即红。

## 四、五关门禁终链实证

- `fmt:gate` rc=0（双 crate 0 漂移；中途抓出 visitor 代码 4 处漂移并按门禁
  点名的 `cargo fmt` 清偿后复绿）
- `clippy:gate` rc=0（双 crate 0 告警；中途抓出文档列表缩进 +
  `impl Default` 可 derive 两处并修复后复绿）
- `cargo:ignored-sweep` rc=0（6 组全绿）
- `cargo:testgate` rc=0：engine-rs **96 目标 2567 passed**（+1=新增跨块 CRLF
  回归测试）· duel 真跑 **31/2 恰地板 31** · `schema-export` 2 passed ·
  src-tauri **26 目标 618 passed** · 双锁 **0 漏洞**
- `bench:gate` rc=0（32 基准对基线全过；sse_parse −28.4%/−10.4% 后已
  `--update` 刷新时间基线）
- `gate:ts` **二十一腿全绿** rc=0（含 `rust-bin` 增量重建、三活体冒烟、
  `engine-contract-diff`、`work-alternation`、`check-licenses`、
  `route-parity`、`schema-parity`）
- 注释精确化（模块文档 ~125→实测 128）为终树最后一处源码改动，其后
  fmt/clippy/全量 lib 测试（1932 passed）+ 上列终链均跑在该终树上。

## 五、出口与下一号

- `sse_parse` 纯 CPU 热路径收官并经两项预算锁死；下号自 **1785** 起（以收口实查为准）。
