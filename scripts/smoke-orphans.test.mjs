#!/usr/bin/env node
// 清场判据（scripts/smoke-orphans.mjs）的真进程测试（node 直跑）。
//   node scripts/smoke-orphans.test.mjs
// smoke 脚本起跑时的必红自检是同一函数（selfCheckOrphanCleanup）——本文件多覆盖
// 纯解析面（PPID≠1 不算孤儿 / 本进程不算 / 特征未命中不算）。
import assert from "node:assert/strict";
import { listOrphans, selfCheckOrphanCleanup } from "./smoke-orphans.mjs";

// ① 纯解析：判据 = 命中特征 ∧ PPID=1。
const psOutput = [
  "  101 1 101 node walkthrough-fixture.mjs /T/inkos-smoke-rust-a 8909", // 孤儿（组长）
  "  102 50 102 node walkthrough-fixture.mjs /T/inkos-smoke-rust-b 8910", // 父活着 → 不算
  "  103 1 7 node src/api/index.ts /tmp/x.tmp", // 孤儿但特征未命中 → 不算
  "  104 1 9 node /repo/scripts/walkthrough-mock.mjs 1234", // 孤儿、非组长
  "  105 1 105 node scripts/smoke-orphans.test.mjs inkos-smoke-rust-self", // 本进程 → 不算
  "",
].join("\n");
assert.deepEqual(
  listOrphans(["inkos-smoke-rust-", "walkthrough-mock\\.mjs"], { psOutput, selfPid: 105 }).map((o) => o.pid),
  [101, 104],
  "孤儿判定须为「命中特征 ∧ PPID=1 ∧ 非本进程」",
);
assert.deepEqual(listOrphans(["inkos-smoke-node-"], { psOutput, selfPid: 999 }), [], "特征未命中零回收");

// ② 真进程对：孤儿被回收、存活子进程完好（跑的是 smoke 脚本清场用的同一 killOrphans）。
const result = await selfCheckOrphanCleanup();
assert.equal(result.ok, true, result.detail);
console.log(`✓ 清场判据（命中特征 ∧ PPID=1）：${result.detail}`);
