//! SSE 序号解析与缺口计算（R93/1734 号）——TS `core/state/stream-gap.ts`
//! 逐值同构；共享 golden `stream-gap-vectors.json` 双端同读锁死。
//!
//! 语义见施工图 v14 §3.5：帧 `id:` 单调序号 + 连接建立 `stream:anchor` +
//! 积压 `stream:gap`；客户端缺口计算只告知不重放（不做服务端重放、不下发
//! `retry:`、不引入 fetch 事件流库）。

/// 从 SSE 帧 `lastEventId` 解析序号（非数字/空串/非正 → 0）。
pub fn parse_event_seq(last_event_id: &str) -> u64 {
    match last_event_id.trim().parse::<f64>() {
        Ok(value) if value.is_finite() && value > 0.0 => value as u64,
        _ => 0,
    }
}

/// 缺口决定（与 TS decideStreamGap 同语义）。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct StreamGapDecision {
    pub missed: u64,
    pub is_first_connect: bool,
}

pub fn decide_stream_gap(local_seen: u64, announced_seq: u64) -> StreamGapDecision {
    if local_seen == 0 {
        return StreamGapDecision {
            missed: 0,
            is_first_connect: true,
        };
    }
    let missed = announced_seq.saturating_sub(local_seen);
    StreamGapDecision {
        missed,
        is_first_connect: false,
    }
}

/// 任务卡日志区一行文案（与 TS STREAM_GAP_MESSAGE 逐字同文）。
pub const STREAM_GAP_MESSAGE: &str = "事件流曾中断，已按快照对齐";

/// 带丢弃条数的完整日志行。
pub fn stream_gap_log_line(skipped: u64) -> String {
    if skipped > 0 {
        format!("{STREAM_GAP_MESSAGE}（丢弃 {skipped} 条）")
    } else {
        STREAM_GAP_MESSAGE.to_string()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::Value;

    const GOLDEN: &str =
        include_str!("../../../packages/core/src/__tests__/golden/stream-gap-vectors.json");

    #[test]
    fn golden_vectors_lock_parse_and_gap_and_lines() {
        let golden: Value = serde_json::from_str(GOLDEN).expect("valid golden json");
        for vector in golden["parseSeq"].as_array().expect("parseSeq") {
            let input = vector["lastEventId"].as_str().expect("lastEventId");
            let expected = vector["expected"].as_u64().expect("expected");
            assert_eq!(parse_event_seq(input), expected, "parseSeq 漂移: {input}");
        }
        for vector in golden["gapDecisions"].as_array().expect("gapDecisions") {
            let local_seen = vector["localSeen"].as_u64().expect("localSeen");
            let announced = vector["announcedSeq"].as_u64().expect("announcedSeq");
            let decision = decide_stream_gap(local_seen, announced);
            assert_eq!(
                decision.missed,
                vector["missed"].as_u64().expect("missed"),
                "missed 漂移: {local_seen}/{announced}"
            );
            assert_eq!(
                decision.is_first_connect,
                vector["isFirstConnect"].as_bool().expect("isFirstConnect"),
                "firstConnect 漂移: {local_seen}/{announced}"
            );
        }
        for vector in golden["gapLogLines"].as_array().expect("gapLogLines") {
            let skipped = vector["skipped"].as_u64().expect("skipped");
            let expected = vector["expected"].as_str().expect("expected");
            assert_eq!(stream_gap_log_line(skipped), expected);
        }
    }
}
