#!/usr/bin/env node
// 端口选取（scripts/live-ports.mjs）的真 socket 测试（node 直跑）。
//   node scripts/live-ports.test.mjs
import assert from "node:assert/strict";
import { createServer } from "node:net";
import { freePort, freePortPair, isPortFree, resolvePort } from "./live-ports.mjs";

// ① freePort：返回的端口当下可绑定。
const port = await freePort();
assert.ok(Number.isInteger(port) && port > 0 && port < 65536, `freePort 返回非法端口：${port}`);
assert.equal(await isPortFree(port), true, "freePort 返回的端口须可绑定");

// ② isPortFree：已占用的端口判 false（真 socket 占位）。
const holder = createServer();
await new Promise((resolve) => holder.listen(0, "127.0.0.1", resolve));
const busy = holder.address().port;
try {
  assert.equal(await isPortFree(busy), false, "已占用端口须判为不空闲");
} finally {
  await new Promise((resolve) => holder.close(resolve));
}
assert.equal(await isPortFree(busy), true, "释放后须判为空闲");

// ③ freePortPair(10)：[base, base+10] 相距 10 且都空闲。
const [base, shifted] = await freePortPair(10);
assert.equal(shifted, base + 10, "端口对须相距 10（冒烟 rust 腿位移）");
assert.ok((await isPortFree(base)) && (await isPortFree(shifted)), "端口对两个端口须都空闲");

// ④ resolvePort：显式数值原样、`auto`/未指定自动取、非法即抛。
assert.equal(await resolvePort("8899"), 8899, "显式端口须原样返回");
assert.ok((await resolvePort(undefined)) > 0, "未指定须自动取空闲端口");
assert.ok((await resolvePort("auto")) > 0, "auto 须自动取空闲端口");
await assert.rejects(() => resolvePort("not-a-port"), /端口实参非法/, "非法端口须抛");
await assert.rejects(() => resolvePort("70000"), /端口实参非法/, "越界端口须抛");
const autoWithOffset = await resolvePort(undefined, { offset: 10 });
assert.ok(await isPortFree(autoWithOffset + 10), "offset 形态须保证位移端口也空闲");

console.log(`✓ 端口选取：freePort=${port} / pair=[${base},${shifted}] / 占用判定=${busy} / resolvePort 四形态`);
