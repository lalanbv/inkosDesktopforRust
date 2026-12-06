import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import {
  createLogger,
  createStderrSink,
  createJsonLineSink,
  nullSink,
  type LogEntry,
} from "../utils/logger.js";
import { createStreamMonitor } from "../llm/provider.js";

describe("createStderrSink", () => {
  const originalWrite = process.stderr.write;
  const captured: string[] = [];

  beforeEach(() => {
    captured.length = 0;
    process.stderr.write = ((chunk: unknown) => {
      captured.push(String(chunk));
      return true;
    }) as typeof process.stderr.write;
  });

  afterEach(() => {
    process.stderr.write = originalWrite;
  });

  it("filters entries below minLevel", () => {
    const sink = createStderrSink({ minLevel: "warn", enableColors: false });
    const logger = createLogger({ tag: "test", sinks: [sink] });

    logger.info("should be filtered");
    expect(captured).toHaveLength(0);

    logger.warn("should pass");
    expect(captured).toHaveLength(1);
    expect(captured[0]).toContain("should pass");
  });

  it("includes ANSI escape codes when enableColors=true", () => {
    const sink = createStderrSink({ minLevel: "info", enableColors: true });
    const logger = createLogger({ tag: "color-test", sinks: [sink] });

    logger.info("colored message");
    expect(captured[0]).toContain("\x1b[36m"); // cyan for info
    expect(captured[0]).toContain("\x1b[0m");  // reset
  });

  it("omits ANSI escape codes when enableColors=false", () => {
    const sink = createStderrSink({ minLevel: "info", enableColors: false });
    const logger = createLogger({ tag: "no-color", sinks: [sink] });

    logger.info("plain message");
    expect(captured[0]).not.toContain("\x1b[");
    expect(captured[0]).toContain("plain message");
    expect(captured[0]).toContain("[no-color]");
  });
});

describe("createJsonLineSink", () => {
  it("outputs parseable JSON, one entry per line", () => {
    const chunks: string[] = [];
    const writable = {
      write(data: string) {
        chunks.push(data);
        return true;
      },
    } as unknown as NodeJS.WritableStream;

    const sink = createJsonLineSink(writable);
    const logger = createLogger({ tag: "json-test", sinks: [sink] });

    logger.info("first message");
    logger.warn("second message", { key: "value" });

    expect(chunks).toHaveLength(2);

    const entry1 = JSON.parse(chunks[0]!) as LogEntry;
    expect(entry1.level).toBe("info");
    expect(entry1.tag).toBe("json-test");
    expect(entry1.message).toBe("first message");
    expect(entry1.timestamp).toBeTruthy();

    const entry2 = JSON.parse(chunks[1]!) as LogEntry;
    expect(entry2.level).toBe("warn");
    expect(entry2.ctx).toEqual({ key: "value" });
  });
});

describe("nullSink", () => {
  it("does not throw", () => {
    const logger = createLogger({ tag: "null-test", sinks: [nullSink] });
    expect(() => {
      logger.debug("ignored");
      logger.info("ignored");
      logger.warn("ignored");
      logger.error("ignored");
    }).not.toThrow();
  });
});

describe("Logger.child()", () => {
  it("replaces tag and merges context", () => {
    const entries: LogEntry[] = [];
    const sink = {
      write(entry: LogEntry) {
        entries.push(entry);
      },
    };

    const parent = createLogger({
      tag: "parent",
      sinks: [sink],
      baseCtx: { parentKey: "pv" },
    });

    const child = parent.child("child", { childKey: "cv" });
    child.info("from child");

    expect(entries).toHaveLength(1);
    expect(entries[0]!.tag).toBe("child");
    expect(entries[0]!.ctx).toEqual({ parentKey: "pv", childKey: "cv" });
  });
});

describe("createStreamMonitor", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-06T00:00:00Z"));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("calls onProgress at interval with correct counts", () => {
    const calls: Array<{ totalChars: number; chineseChars: number; status: string; lastOutputAt: number | null }> = [];
    const monitor = createStreamMonitor((progress) => {
      calls.push({
        totalChars: progress.totalChars,
        chineseChars: progress.chineseChars,
        status: progress.status,
        lastOutputAt: progress.lastOutputAt,
      });
    }, 1000);

    // R109/1796 号：首个非空增量立即发一次（首字信号）——不等墙钟。
    monitor.onChunk("hello");
    expect(calls).toHaveLength(1);
    expect(calls[0]!.status).toBe("streaming");
    expect(calls[0]!.totalChars).toBe(5);
    monitor.onChunk("世界你好");

    // Advance past one interval（墙钟续发——无新字也发）
    vi.advanceTimersByTime(1000);
    expect(calls).toHaveLength(2);
    expect(calls[1]!.totalChars).toBe(9); // 5 + 4
    expect(calls[1]!.chineseChars).toBe(4);
    expect(calls[1]!.status).toBe("streaming");

    // More chunks（未达首字条件、未到墙钟——不发）
    monitor.onChunk("abc");
    vi.advanceTimersByTime(1000);
    expect(calls).toHaveLength(3);
    expect(calls[2]!.totalChars).toBe(12);

    monitor.stop();
    // stop() emits a final "done" event
    expect(calls).toHaveLength(4);
    expect(calls[3]!.status).toBe("done");
    expect(calls[3]!.totalChars).toBe(12);
  });

  it("1796：lastOutputAt=最近一次产出的服务端时刻（产出时记，非发射时记）", () => {
    // 必红变异靶：把 lastOutputAt 取发射时刻（emit 里 Date.now()）而非产出
    // 时刻（onChunk 里记）——本用例红（12000 ≠ 2000）。
    const calls: Array<{ totalChars: number; lastOutputAt: number | null }> = [];
    const monitor = createStreamMonitor((progress) => {
      calls.push({ totalChars: progress.totalChars, lastOutputAt: progress.lastOutputAt });
    }, 10_000);

    monitor.onChunk("第一段");
    const firstAt = Date.now();
    vi.advanceTimersByTime(2_000);
    monitor.onChunk("第二段");
    const secondAt = Date.now();
    expect(secondAt).toBe(firstAt + 2_000);
    // 首字信号只在首个非空增量发一次——第二段产出不再立即发。
    expect(calls).toHaveLength(1);
    expect(calls[0]!.lastOutputAt).toBe(firstAt);
    // 长静默后墙钟发射（t=+12s）：lastOutputAt 仍是最近产出时刻，不是发射时刻。
    vi.advanceTimersByTime(10_000);
    expect(calls).toHaveLength(2);
    expect(calls[1]!.totalChars).toBe(6);
    expect(calls[1]!.lastOutputAt).toBe(secondAt);
    monitor.stop();
    expect(calls).toHaveLength(3);
    expect(calls[2]!.lastOutputAt).toBe(secondAt);
    // 无产出发射（墙钟先到）→ null。
    const silent: Array<{ lastOutputAt: number | null }> = [];
    const idle = createStreamMonitor((progress) => {
      silent.push({ lastOutputAt: progress.lastOutputAt });
    }, 1_000);
    vi.advanceTimersByTime(1_000);
    expect(silent).toHaveLength(1);
    expect(silent[0]!.lastOutputAt).toBe(null);
    idle.stop();
  });

  it("1796：空增量不算产出（不触发首字信号、不更新 lastOutputAt）", () => {
    const calls: Array<{ lastOutputAt: number | null }> = [];
    const monitor = createStreamMonitor((progress) => {
      calls.push({ lastOutputAt: progress.lastOutputAt });
    }, 10_000);
    monitor.onChunk("");
    expect(calls).toHaveLength(0);
    monitor.onChunk("字");
    expect(calls).toHaveLength(1);
    monitor.stop();
  });

  it("works without onProgress (undefined)", () => {
    const monitor = createStreamMonitor(undefined);
    expect(() => {
      monitor.onChunk("test data");
      monitor.onChunk("更多数据");
      monitor.stop();
    }).not.toThrow();
  });
});
