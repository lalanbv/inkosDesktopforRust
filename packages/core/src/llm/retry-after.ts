/**
 * R79（1726 号）：模型调用的服务级并发上限与 Retry-After 遵从——纯函数面。
 *
 * 与 engine-rs/src/llm/retry_after.rs 逐数值同构，共享 golden
 * `__tests__/golden/retry-after-vectors.json` 双端锁死。
 *
 * - `parseRetryAfterDelayMs(header, nowMs, capMs)`：解析 `Retry-After` 响应头
 *   （RFC 7231）到「距离当前时刻的等待毫秒数」——秒数形态与 HTTP 日期形态
 *   （严格 RFC 1123，双端手写同构解析，不依赖各自引擎的日期解析差异）；
 *   缺席/空白/非法 → null（调用方走既有线性退避）；负偏差（过去时刻）→ 0；
 *   结果封顶 `capMs`。
 * - `serviceSlotKey(baseUrl)`：并发上限槽位键——只归一尾斜杠，其余逐字
 *   （URL path 大小写敏感，不做 host 折叠；两腿同形）。
 */

export const RETRY_AFTER_CAP_MS = 60_000;

const RFC1123_RE =
  /^([A-Za-z]{3}), (\d{2}) ([A-Za-z]{3}) (\d{4}) (\d{2}):(\d{2}):(\d{2}) GMT$/;

const MONTHS: ReadonlyArray<string> = [
  "Jan", "Feb", "Mar", "Apr", "May", "Jun",
  "Jul", "Aug", "Sep", "Oct", "Nov", "Dec",
];

const DAYS: ReadonlyArray<string> = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

/** 严格 RFC 1123 形态（`Ddd, DD Mon YYYY HH:MM:SS GMT`）→ UTC 纪元毫秒。 */
function parseHttpDate(value: string): number | null {
  const match = value.match(RFC1123_RE);
  if (!match) return null;
  const dayName = match[1]!;
  const day = Number(match[2]!);
  const monthStr = match[3]!;
  const year = Number(match[4]!);
  const hour = Number(match[5]!);
  const minute = Number(match[6]!);
  const second = Number(match[7]!);
  const monthIndex = MONTHS.indexOf(monthStr);
  if (monthIndex < 0) return null;
  if (day < 1 || day > 31 || hour > 23 || minute > 59 || second > 59) return null;
  // UTC 纪元毫秒（days-from-civil 算法，与 Rust 侧同一实现）
  const y = monthIndex <= 1 ? year - 1 : year;
  const era = Math.floor(y / 400);
  const yoe = y - era * 400;
  const mp = (monthIndex + 10) % 12;
  const doy = Math.floor((153 * mp + 2) / 5) + day - 1;
  const doe = yoe * 365 + Math.floor(yoe / 4) - Math.floor(yoe / 100) + doy;
  const days = era * 146_097 + doe - 719_468;
  const dateMs = ((days * 24 + hour) * 60 + minute) * 60_000 + second * 1000;
  if (!Number.isSafeInteger(dateMs)) return null;
  // 星期一致性校验（1970-01-01 是周四）：不一致=非法日期
  const expectedDayName = DAYS[((days % 7) + 11) % 7];
  if (dayName !== expectedDayName) return null;
  return dateMs;
}

export function parseRetryAfterDelayMs(
  header: string | null | undefined,
  nowMs: number,
  capMs: number = RETRY_AFTER_CAP_MS,
): number | null {
  if (header === null || header === undefined) return null;
  const trimmed = header.trim();
  if (trimmed === "") return null;
  if (/^\d+$/u.test(trimmed)) {
    const seconds = Number(trimmed);
    if (!Number.isSafeInteger(seconds)) return null;
    return Math.min(seconds * 1000, capMs);
  }
  const dateMs = parseHttpDate(trimmed);
  if (dateMs === null) return null;
  const delta = dateMs - nowMs;
  if (delta <= 0) return 0;
  return Math.min(delta, capMs);
}

/** 并发上限槽位键：只归一尾斜杠，其余逐字（两腿同形）。 */
export function serviceSlotKey(baseUrl: string): string {
  return baseUrl.replace(/\/+$/u, "");
}
