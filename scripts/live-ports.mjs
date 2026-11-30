#!/usr/bin/env node
// 活体脚本的端口选取：未显式指定时自动取空闲端口（1741 号）。
//
// 背景：node-fallback-smoke / export-epub-smoke / engine-contract-diff 的端口
// 缺省值都是固定数（引擎 8899/8893/8901/8902、mock 1234）——两个会话并发跑
// gate:ts 活体腿时：后起一方的 mock 绑不上 1234 却能探活到先起一方的 mock
// （探活 URL 相同），照常推进；先跑完的一方收尸自己的 mock，另一方后续 LLM
// 调用 fetch failed（实证：差分腿 317s 后「异常中断：fetch failed」）。引擎端口
// 同理——后起一方探活到先起一方的引擎（夹具根不同）即误判。清场会话作用域化
// （smoke-orphans.mjs）拆掉了「互杀」，本模块拆掉「撞端口」。
//
// 取法：bind 127.0.0.1:0 读端口后立即释放（与 strangler_duel 的
// next_sidecar_port 同法）。释放到被测进程绑定之间的竞态窗口在本机测试语境
// 可忽略。显式给值时行为与旧版一致（冒烟两腿仍按 +10 位移）。

import { createServer } from "node:net";

const listen = (port) =>
  new Promise((resolve, reject) => {
    const server = createServer();
    server.unref();
    server.once("error", reject);
    server.listen(port, "127.0.0.1", () => resolve(server));
  });

const close = (server) => new Promise((resolve) => server.close(resolve));

/** 端口当前是否可绑定（空闲）。 */
export async function isPortFree(port) {
  try {
    await close(await listen(port));
    return true;
  } catch (error) {
    if (error?.code === "EADDRINUSE") return false;
    throw error;
  }
}

/** 取一个当前空闲的回环端口。 */
export async function freePort() {
  const server = await listen(0);
  const { port } = server.address();
  await close(server);
  return port;
}

/**
 * 取一对彼此相距 `offset` 且都空闲的端口 `[base, base + offset]`（冒烟多腿
 * 位移用：node=base、rust=base+10）。
 */
export async function freePortPair(offset = 10, attempts = 32) {
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    const base = await freePort();
    if (await isPortFree(base + offset)) return [base, base + offset];
  }
  throw new Error(`freePortPair: ${attempts} 次内未取到相距 ${offset} 的一对空闲端口`);
}

/**
 * 解析端口实参：未指定或 `auto` → 自动取空闲端口（`offset > 0` 时保证
 * `port + offset` 也空闲）；显式数值原样返回（非法即抛）。
 */
export async function resolvePort(rawValue, { offset = 0 } = {}) {
  if (rawValue === undefined || rawValue === "auto") {
    return offset > 0 ? (await freePortPair(offset))[0] : freePort();
  }
  const port = Number(rawValue);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`端口实参非法：${rawValue}`);
  }
  return port;
}
