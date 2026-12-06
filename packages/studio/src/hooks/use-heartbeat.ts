import { useEffect, useState } from "react";

// R109/1795 号：全应用共享一个 1 赫兹时钟——各等待面订阅它拿「现在」，
// 不各自起 setInterval（1788 深化四 §3.1：多个等待面各自起计时器会放大
// 重排；共享时钟只有一个定时器，订阅者归零即拆除）。

type Bump = () => void;

const subscribers = new Set<Bump>();
let timer: ReturnType<typeof setInterval> | null = null;

function ensureTimer(): void {
  if (timer !== null) return;
  timer = setInterval(() => {
    const now = Date.now();
    for (const bump of subscribers) bump();
    void now;
  }, 1_000);
  // 时钟只为 UI 重算服务，不该拖住进程退出。
  (timer as unknown as { unref?: () => void }).unref?.();
}

function releaseTimer(): void {
  if (timer !== null && subscribers.size === 0) {
    clearInterval(timer);
    timer = null;
  }
}

/** 每秒更新的 `Date.now()`（共享时钟；等待行、倒计时类的「现在」都取这里）。 */
export function useHeartbeatMs(): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const bump = (): void => setNow(Date.now());
    subscribers.add(bump);
    ensureTimer();
    return () => {
      subscribers.delete(bump);
      releaseTimer();
    };
  }, []);
  return now;
}
