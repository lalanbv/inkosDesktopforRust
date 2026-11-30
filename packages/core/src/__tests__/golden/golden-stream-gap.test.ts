import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  decideStreamGap,
  isServerSeqReset,
  parseEventSeq,
  streamGapLogLine,
  STREAM_GAP_MESSAGE,
} from "../../state/stream-gap.js";

/**
 * R93（1734 号）：SSE 序号解析与缺口计算——共享 golden 双端同读
 * （Rust utils/stream_gap.rs include_str! 同文件逐值断言）。
 */
describe("golden stream-gap（R93/1734 号）", () => {
  it("向量逐值锁死解析/缺口/日志行", async () => {
    const goldenPath = join(import.meta.dirname, "stream-gap-vectors.json");
    const golden = JSON.parse(await readFile(goldenPath, "utf-8")) as {
      parseSeq: ReadonlyArray<{ lastEventId: string; expected: number }>;
      gapDecisions: ReadonlyArray<{
        localSeen: number;
        announcedSeq: number;
        missed: number;
        isFirstConnect: boolean;
      }>;
      gapLogLines: ReadonlyArray<{ skipped: number; expected: string }>;
      // 1745 号：服务端重启判定（序号进程内单调，公告号回退=纪元更换）——
      // 纯客户端消费面（Rust 无镜像函数），向量段 TS 单读。
      seqResetDecisions: ReadonlyArray<{
        localSeen: number;
        announcedSeq: number;
        expected: boolean;
      }>;
    };
    for (const vector of golden.parseSeq) {
      expect(parseEventSeq(vector.lastEventId), `parseSeq 漂移: ${vector.lastEventId}`).toBe(
        vector.expected,
      );
    }
    for (const vector of golden.gapDecisions) {
      const decision = decideStreamGap(vector.localSeen, vector.announcedSeq);
      expect(decision.missed, `missed 漂移: ${vector.localSeen}/${vector.announcedSeq}`).toBe(
        vector.missed,
      );
      expect(
        decision.isFirstConnect,
        `firstConnect 漂移: ${vector.localSeen}/${vector.announcedSeq}`,
      ).toBe(vector.isFirstConnect);
    }
    for (const vector of golden.gapLogLines) {
      expect(streamGapLogLine(vector.skipped)).toBe(vector.expected);
    }
    // 1745 号变异备案：恒 false 突变曾在此无向量段+连接层夹具前提失真双缺口
    // 下存活——向量段钉纯函数判据，连接层夹具（注册数据帧监听）钉消费面。
    for (const vector of golden.seqResetDecisions) {
      expect(
        isServerSeqReset(vector.localSeen, vector.announcedSeq),
        `seqReset 漂移: ${vector.localSeen}/${vector.announcedSeq}`,
      ).toBe(vector.expected);
    }
    expect(STREAM_GAP_MESSAGE).toBe("事件流曾中断，已按快照对齐");
  });
});
