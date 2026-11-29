#!/usr/bin/env node
/**
 * web-server.mjs 逐功能测试装置（1722 号轮；1719 号启动器的回归面）。
 *
 * 特性面：F1 参数解析（--key value / --key=value / 缺失 / 尾悬空）、
 * F2 项目根解析（优先级+inkos.json 门双语报错）、F3 引擎二进制三候选
 * 顺序解析、F4 静态面三候选顺序解析（1722 新鲜度修正=dist 优先）、
 * F5 端口 bind 探测（空闲=port/被占=null）、F6 端口扫描回退（base 被占
 * → base+1）、F7 CLI 集成（真子进程跑启动器：inkos.json 门退出码 1+
 * 双语 stderr；F1–F6 全部经 import 路径跑通本身即 main-guard 活体——
 * guard 破损时 import 会触发 main 直接退出杀掉本装置）。F0=tmp 清理
 * 对账（1669 号伪清理钩子教训）。
 *
 * 运行：pnpm web:test（或 node scripts/web-server.test.mjs）
 *   argv[2] = 被测启动器路径覆盖——供必红变异使用：对启动器副本做单点
 *   变异后跑本装置，必须红且红在对应特性上（变异存活=断言没咬住）。
 *
 * 不在 gate:ts 门禁链：被测对象是启动器（非产品面），运行时机=改动本
 * 启动器时必跑或手工。退出码：0=全过；1=任一特性红（门禁语义）。
 */

import { spawnSync } from "node:child_process";
import { createServer } from "node:net";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const launcherPath = process.argv[2] ?? join(dirname(fileURLToPath(import.meta.url)), "web-server.mjs");
if (!existsSync(launcherPath)) {
  console.error(`被测启动器不存在：${launcherPath}`);
  process.exit(1);
}
const launcher = await import(launcherPath); // main-guard 活体：import 不触发 main

const results = [];
const ok = (id, name, cond, detail = "") => {
  results.push({ id, name, ok: !!cond, detail });
  if (!cond) console.error(`✗ [${id}] ${name}${detail ? ` —— ${detail}` : ""}`);
};

// ── tmp 夹具（前后计数对账）────────────────────────────────────────────
const prefix = "inkos-web-server-test-";
const tmpRoot = tmpdir();
const countFixtureDirs = () => readdirSync(tmpRoot).filter((n) => n.startsWith(prefix)).length;
const baseline = countFixtureDirs();

const mkFixture = () => mkdtempSync(join(tmpRoot, prefix));
const write = (p, content = "") => {
  mkdirSync(dirname(p), { recursive: true });
  writeFileSync(p, content);
};

try {
  // ── F1 参数解析 ─────────────────────────────────────────────────────
  const f1a = launcher.parseArg(["--root", "/tmp/x"], "root");
  const f1b = launcher.parseArg(["--port=4570"], "port");
  const f1c = launcher.parseArg([], "root");
  const f1d = launcher.parseArg(["--root"], "root"); // 尾悬空（无值）
  ok(
    "F1",
    "参数解析两形态+缺失+尾悬空",
    f1a === "/tmp/x" && f1b === "4570" && f1c === undefined && f1d === undefined,
    `space=${f1a} eq=${f1b} absent=${f1c} dangling=${f1d}`,
  );

  // ── F2 项目根解析 ───────────────────────────────────────────────────
  const fx = mkFixture();
  const projWith = join(fx, "proj-ok");
  const projWithout = join(fx, "proj-bad");
  const fallback = join(fx, "proj-fallback");
  write(join(projWith, "inkos.json"), "{}");
  write(join(fallback, "inkos.json"), "{}");
  mkdirSync(projWithout, { recursive: true });
  let threw = null;
  try {
    launcher.resolveProjectRoot(projWithout, undefined, projWith);
  } catch (err) {
    threw = err;
  }
  const precedence = launcher.resolveProjectRoot(projWith, join(fx, "nope"), fallback) === projWith;
  const envFallback = launcher.resolveProjectRoot(undefined, fallback, projWith) === fallback;
  ok(
    "F2",
    "项目根 inkos.json 门+优先级",
    !!threw &&
      threw.message.includes("inkos.json") &&
      threw.message.includes("启动失败") &&
      threw.message.includes("Pass --root") &&
      precedence &&
      envFallback,
    `throw=${threw ? "yes" : "no"} precedence=${precedence} env=${envFallback}`,
  );

  // ── F3 引擎二进制三候选顺序 ─────────────────────────────────────────
  const repoF3 = mkFixture();
  const rel = "src-tauri/target/release/engine-rust/inkos-engine-server";
  const devRel = "engine-rs/target/release/inkos-engine-server";
  const devDbg = "engine-rs/target/debug/inkos-engine-server";
  write(join(repoF3, devDbg), "b");
  const f3only = launcher.resolveEngineBin(repoF3);
  write(join(repoF3, rel), "a");
  write(join(repoF3, devRel), "b");
  const f3all = launcher.resolveEngineBin(repoF3);
  ok(
    "F3",
    "引擎候选顺序解析",
    f3only === join(repoF3, devDbg) && f3all === join(repoF3, rel),
    `only=${f3only} all=${f3all}`,
  );
  const f3none = launcher.resolveEngineBin(mkFixture());
  ok("F3n", "引擎候选全缺 → null", f3none === null, `got=${f3none}`);

  // ── F4 静态面三候选顺序（1722：dist 优先=新鲜度修正） ───────────────
  const repoF4 = mkFixture();
  const engineDirF4 = join(repoF4, "engine-rs/target/debug");
  write(join(repoF4, "packages/studio/dist/index.html"), "d");
  write(join(engineDirF4, "static/index.html"), "e");
  write(join(repoF4, "src-tauri/engine-rust/static/index.html"), "f");
  const f4dist = launcher.resolveStaticDir(repoF4, engineDirF4);
  rmSync(join(repoF4, "packages/studio/dist/index.html"));
  const f4exe = launcher.resolveStaticDir(repoF4, engineDirF4);
  rmSync(join(engineDirF4, "static/index.html"));
  const f4baked = launcher.resolveStaticDir(repoF4, engineDirF4);
  rmSync(join(repoF4, "src-tauri/engine-rust/static/index.html"));
  const f4none = launcher.resolveStaticDir(repoF4, engineDirF4);
  ok(
    "F4",
    "静态面 dist 优先+逐级回退+全缺 null",
    f4dist === join(repoF4, "packages/studio/dist") &&
      f4exe === join(engineDirF4, "static") &&
      f4baked === join(repoF4, "src-tauri/engine-rust/static") &&
      f4none === null,
    `dist=${f4dist} exe=${f4exe} baked=${f4baked} none=${f4none}`,
  );

  // ── F5 端口 bind 探测 ───────────────────────────────────────────────
  const holder = createServer();
  const heldPort = await new Promise((res) => {
    holder.listen(0, "127.0.0.1", () => res(holder.address().port));
  });
  const f5busy = await launcher.probeFree(heldPort);
  const freePort = await new Promise((res) => {
    const s = createServer();
    s.listen(0, "127.0.0.1", () => {
      const p = s.address().port;
      s.close(() => res(p));
    });
  });
  const f5free = await launcher.probeFree(freePort);
  holder.close();
  ok(
    "F5",
    "端口探测：被占 null / 空闲 port",
    f5busy === null && f5free === freePort,
    `busy=${f5busy} free=${f5free} expect=${freePort}`,
  );

  // ── F6 端口扫描回退 ─────────────────────────────────────────────────
  const holder6 = createServer();
  const basePort = await new Promise((res) => {
    holder6.listen(0, "127.0.0.1", () => res(holder6.address().port));
  });
  const f6next = await launcher.pickFreePort(basePort, 50);
  holder6.close();
  const f6base = await launcher.pickFreePort(freePort, 50);
  ok(
    "F6",
    "扫描：base 被占 → base+1；base 空闲 → base",
    f6next === basePort + 1 && f6base === freePort,
    `next=${f6next}(base=${basePort}) base=${f6base}`,
  );

  // ── F7 CLI 集成：真子进程跑启动器（inkos.json 门） ──────────────────
  const badProj = join(mkFixture(), "bad");
  mkdirSync(badProj, { recursive: true });
  const run = spawnSync(process.execPath, [launcherPath, "--root", badProj], {
    encoding: "utf8",
    timeout: 15000,
  });
  ok(
    "F7",
    "CLI 集成：inkos.json 门退出码 1+双语指引",
    run.status === 1 && run.stderr.includes("inkos.json") && run.stderr.includes("启动失败"),
    `status=${run.status} stderr=${String(run.stderr).slice(0, 120)}`,
  );
} catch (err) {
  results.push({ id: "FX", name: "夹具构建/执行异常", ok: false, detail: err.message });
  console.error(`✗ [FX] 夹具构建/执行异常 —— ${err.message}`);
} finally {
  // ── F0 tmp 清理对账 ─────────────────────────────────────────────────
  for (const name of readdirSync(tmpRoot)) {
    if (name.startsWith(prefix)) rmSync(join(tmpRoot, name), { recursive: true, force: true });
  }
  const after = countFixtureDirs();
  if (after !== baseline) {
    results.push({ id: "F0", name: "tmp 清理对账", ok: false, detail: `残存 ${after - baseline} 个夹具目录` });
    console.error(`✗ [F0] tmp 清理对账 —— 残存 ${after - baseline} 个 ${prefix}* 目录`);
  }
}

if (!results.some((r) => r.id === "F0")) {
  results.push({ id: "F0", name: "tmp 清理对账", ok: true, detail: "" });
}
const failed = results.filter((r) => !r.ok);
console.log(`── 逐功能 ${results.length - failed.length}/${results.length} 通过 ──`);
process.exit(failed.length > 0 ? 1 : 0);
