//! R79（1726 号）：模型调用的服务级并发上限与 Retry-After 遵从——纯函数面。
//!
//! 与 `packages/core/src/llm/retry-after.ts` 逐数值同构，共享 golden
//! `packages/core/src/__tests__/golden/retry-after-vectors.json` 双端锁死。

use std::sync::OnceLock;

use regex::Regex;

pub const RETRY_AFTER_CAP_MS: u64 = 60_000;

fn rfc1123_re() -> &'static Regex {
    static R: OnceLock<Regex> = OnceLock::new();
    R.get_or_init(|| {
        Regex::new(r"^([A-Za-z]{3}), (\d{2}) ([A-Za-z]{3}) (\d{4}) (\d{2}):(\d{2}):(\d{2}) GMT$")
            .expect("valid RFC1123 regex")
    })
}

const MONTHS: [&str; 12] = [
    "Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec",
];

const DAYS: [&str; 7] = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

/// 严格 RFC 1123 形态（`Ddd, DD Mon YYYY HH:MM:SS GMT`）→ UTC 纪元毫秒。
fn parse_http_date(value: &str) -> Option<i64> {
    let caps = rfc1123_re().captures(value)?;
    let day_name = caps.get(1)?.as_str();
    let day: i64 = caps.get(2)?.as_str().parse().ok()?;
    let month_str = caps.get(3)?.as_str();
    let year: i64 = caps.get(4)?.as_str().parse().ok()?;
    let hour: i64 = caps.get(5)?.as_str().parse().ok()?;
    let minute: i64 = caps.get(6)?.as_str().parse().ok()?;
    let second: i64 = caps.get(7)?.as_str().parse().ok()?;
    let month_index = MONTHS.iter().position(|m| *m == month_str)?;
    if !(1..=31).contains(&day) || hour > 23 || minute > 59 || second > 59 {
        return None;
    }
    // UTC 纪元毫秒（days-from-civil 算法，与 TS 侧同一实现）
    let y = if month_index <= 1 { year - 1 } else { year };
    let era = y.div_euclid(400);
    let yoe = y - era * 400;
    let mp = (month_index as i64 + 10) % 12;
    let doy = (153 * mp + 2) / 5 + day - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    let days = era * 146_097 + doe - 719_468;
    let date_ms = ((days * 24 + hour) * 60 + minute) * 60_000 + second * 1000;
    // 星期一致性校验（1970-01-01 是周四）：不一致=非法日期
    let expected_day = DAYS[(((days % 7) + 11) % 7) as usize];
    if !day_name.eq_ignore_ascii_case(expected_day) {
        return None;
    }
    Some(date_ms)
}

/// 解析 `Retry-After` 响应头到「距离当前时刻的等待毫秒数」。
/// 缺席/空白/非法 → `None`（调用方走既有线性退避）；负偏差 → 0；结果封顶。
pub fn parse_retry_after_delay_ms(header: Option<&str>, now_ms: i64, cap_ms: u64) -> Option<u64> {
    let trimmed = header?.trim();
    if trimmed.is_empty() {
        return None;
    }
    // 纯数字 = 秒数形态
    if !trimmed.is_empty() && trimmed.bytes().all(|b| b.is_ascii_digit()) {
        let seconds: u64 = trimmed.parse().ok()?;
        return Some(seconds.saturating_mul(1000).min(cap_ms));
    }
    let date_ms = parse_http_date(trimmed)?;
    let delta = date_ms - now_ms;
    if delta <= 0 {
        return Some(0);
    }
    Some(u64::try_from(delta).unwrap_or(u64::MAX).min(cap_ms))
}

/// 并发上限槽位键：只归一尾斜杠，其余逐字（两腿同形）。
pub fn service_slot_key(base_url: &str) -> String {
    let trimmed = base_url.trim_end_matches('/');
    trimmed.to_string()
}
