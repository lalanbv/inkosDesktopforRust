#!/usr/bin/env node
// 版本同步（scripts/sync-versions.mjs）的真文件测试（node 直跑；夹具落临时目录）。
//   node scripts/sync-versions.test.mjs
// 1745 号：旧形态四处缺陷各配一枚必红夹具——根目录 pathname 解码、源版本只卡
// 前缀、Cargo.toml 改错表、已一致文件被重写（含 CRLF→LF 整体漂移）。
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import {
  isValidVersion,
  main,
  packageVersionOf,
  planVersionSync,
  readVersions,
  renderCargoToml,
  renderTauriConf,
} from "./sync-versions.mjs";

const silent = { log() {}, errorLog() {} };

// ⓪ 可导入：import 不执行 CLI、不碰退出码（旧形态 import 即 main()+process.exit）。
assert.equal(process.exitCode, undefined, "import sync-versions.mjs 不得改 process.exitCode");

// ① 源版本严格 semver：旧 `/^\d+\.\d+\.\d+/` 只卡前缀的四种漏网形态现在=非法。
for (const valid of ["2.0.0", "0.1.2", "1.0.0-rc.1", "1.0.0-alpha.0+build.5"]) {
  assert.equal(isValidVersion(valid), true, `${valid} 须判合法`);
}
for (const invalid of ["2.0.0.1", "2.0.00", "2.0.0garbage", "02.0.0", "v2.0.0", "2.0.0-", "2.0.0+", "", 2, null, undefined]) {
  assert.equal(isValidVersion(invalid), false, `${String(invalid)} 须判非法`);
}

// ② Cargo.toml：只认 [package] 表内的 version；别处的 version 键不参与。
const cargoRaw = [
  "[package.metadata.winx]",
  'version = "9.9.9"',
  "",
  "[package]",
  'name = "fixture"',
  'version = "1.2.3" # 行内注释随行保留',
  "",
  "[dependencies]",
  'serde = { version = "1", features = ["derive"] }',
  "",
].join("\r\n");
assert.equal(packageVersionOf(cargoRaw), "1.2.3", "须读 [package] 表的 version（前面别的表也有 version 键）");
assert.equal(packageVersionOf("[package]\nname = \"x\"\n"), null, "[package] 无 version 键=null");
const cargoOut = renderCargoToml(cargoRaw, "2.0.0");
assert.equal(packageVersionOf(cargoOut), "2.0.0", "写回后 [package] version=新版本");
assert.equal(cargoOut, cargoRaw.replace('version = "1.2.3"', 'version = "2.0.0"'), "除目标行外逐字节不变（含 CRLF 与行内注释）");
assert.ok(cargoOut.includes('version = "9.9.9"') && cargoOut.includes('serde = { version = "1"'), "别处的 version 键不得被改");
assert.throws(() => renderCargoToml("[package]\nname = \"x\"\n", "2.0.0"), /\[package\] 表内未找到 version 键/, "无 version 键须抛");

// ③ tauri.conf.json 写回：保序 + 2 空格缩进 + 尾换行；行尾跟随原文件。
const confRaw = '{\r\n  "productName": "Fixture",\r\n  "version": "0.2.0",\r\n  "bundle": {\r\n    "active": true\r\n  }\r\n}';
const confOut = renderTauriConf(confRaw, { ...JSON.parse(confRaw), version: "2.0.0" });
assert.equal(
  confOut,
  '{\r\n  "productName": "Fixture",\r\n  "version": "2.0.0",\r\n  "bundle": {\r\n    "active": true\r\n  }\r\n}\r\n',
  "CRLF 文件写回仍是 CRLF、键序不变、只补一个尾换行",
);
assert.equal(renderTauriConf('{"a":1}', { a: 1 }), '{\n  "a": 1\n}\n', "LF 文件写回仍是 LF");

// ④ 同步计划：已一致=两份目标文本皆 null（零写入）；单边过期只动过期的那份。
const consistent = { version: "2.0.0", confVersion: "2.0.0", cargoVersion: "2.0.0", confRaw, cargoRaw: "[package]\nversion = \"2.0.0\"\n" };
const consistentPlan = planVersionSync(consistent);
assert.deepEqual(consistentPlan, { mismatches: [], confOut: null, cargoOut: null }, "已一致=零写入计划");
const cargoOnly = planVersionSync({ ...consistent, cargoVersion: "0.2.0", cargoRaw: "[package]\nversion = \"0.2.0\"\n" });
assert.equal(cargoOnly.confOut, null, "仅 Cargo.toml 过期时 tauri.conf.json 不得进写回计划（旧形态连带动 mtime）");
assert.ok(cargoOnly.cargoOut !== null && cargoOnly.mismatches.length === 1, "Cargo.toml 过期须进计划");
const confOnly = planVersionSync({ ...consistent, confVersion: "0.2.0" });
assert.equal(confOnly.cargoOut, null, "仅 tauri.conf.json 过期时 Cargo.toml 不得进写回计划");

// ⑤ 完整 CLI 路径（临时根目录夹具）。
const rootDir = mkdtempSync(join(tmpdir(), "sync-versions-test-"));
const pkgPath = join(rootDir, "package.json");
const confPath = join(rootDir, "src-tauri", "tauri.conf.json");
const cargoPath = join(rootDir, "src-tauri", "Cargo.toml");
try {
  mkdirSync(join(rootDir, "src-tauri"));
  writeFileSync(pkgPath, JSON.stringify({ name: "fixture", version: "2.0.0" }, null, 2));
  writeFileSync(confPath, confRaw);
  writeFileSync(cargoPath, cargoRaw);

  // --check：不一致=1，且不写盘。
  const before = [readFileSync(confPath), readFileSync(cargoPath)];
  assert.equal(main(["--check"], { rootDir, ...silent }), 1, "--check 不一致须 exit 1");
  assert.deepEqual([readFileSync(confPath), readFileSync(cargoPath)], before, "--check 不得写盘");

  // 同步：exit 0，三处一致。
  assert.equal(main([], { rootDir, ...silent }), 0, "同步须 exit 0");
  const synced = readVersions(rootDir);
  assert.equal(`${synced.version}|${synced.confVersion}|${synced.cargoVersion}`, "2.0.0|2.0.0|2.0.0", "三处须一致");
  assert.equal(readFileSync(confPath, "utf-8"), confOut, "tauri.conf.json 写回文本=计划文本");
  assert.equal(main(["--check"], { rootDir, ...silent }), 0, "同步后 --check 须 exit 0");

  // 幂等：再跑一次零写入（mtime 不变）。
  const mtimes = [statSync(confPath).mtimeMs, statSync(cargoPath).mtimeMs];
  assert.equal(main([], { rootDir, ...silent }), 0, "幂等重跑须 exit 0");
  assert.deepEqual([statSync(confPath).mtimeMs, statSync(cargoPath).mtimeMs], mtimes, "已一致时不得重写任何文件");

  // 源版本非法（旧前缀正则放行的 2.0.0.1）=exit 1，且不写盘。
  writeFileSync(cargoPath, cargoRaw);
  writeFileSync(pkgPath, JSON.stringify({ name: "fixture", version: "2.0.0.1" }));
  assert.equal(main([], { rootDir, ...silent }), 1, "源版本非法须 exit 1");
  assert.equal(readFileSync(cargoPath, "utf-8"), cargoRaw, "源版本非法不得写盘");

  // 未知参数=exit 2（旧形态静默忽略后照常同步）。
  writeFileSync(pkgPath, JSON.stringify({ name: "fixture", version: "2.0.0" }));
  assert.equal(main(["--force"], { rootDir, ...silent }), 2, "未知参数须 exit 2");
  assert.equal(readFileSync(cargoPath, "utf-8"), cargoRaw, "参数错误不得写盘");
} finally {
  rmSync(rootDir, { recursive: true, force: true });
}

// ⑥ 主模块判定须 realpath 对齐：Node 对 import.meta.url 做符号链接解析而 argv[1]
//    不做（/tmp→/private/tmp、/var→/private/var）。经符号链接目录调用时三个 CLI
//    都必须真执行并给出成功输出——旧 `===`/`resolve` 形态下守卫恒假、脚本静默
//    退出 0（1745 号变异验证咬出：release-check 的 12 个变异全部"存活"即此因；
//    ensure-rust-bin 为同族，门禁腿 rust-bin 经别名路径调用时空转放行）。
const scriptsDir = dirname(fileURLToPath(import.meta.url));
const aliasDir = mkdtempSync(join(tmpdir(), "sync-versions-alias-"));
const alias = join(aliasDir, "scripts-link");
symlinkSync(scriptsDir, alias);
try {
  // INKOS_SMOKE_RUST_BIN：让 ensure-rust-bin 走 override 短路（不触发 cargo build）。
  const env = { ...process.env, INKOS_SMOKE_RUST_BIN: "/nonexistent/bin/inkos-engine-server" };
  const viaAlias = [
    ["sync-versions.mjs", [], "三处版本一致"],
    ["release-check.mjs", ["--self-test"], "必红夹具自检全过"],
    ["ensure-rust-bin.mjs", [], "[rust-bin] INKOS_SMOKE_RUST_BIN 已设"],
  ];
  for (const [script, args, successText] of viaAlias) {
    const res = spawnSync(process.execPath, [join(alias, script), ...args], { encoding: "utf-8", env, timeout: 120_000 });
    const output = `${res.stdout ?? ""}${res.stderr ?? ""}`;
    assert.equal(res.status, 0, `${script} 经符号链接路径调用须 exit 0：\n${output}`);
    assert.ok(output.includes(successText), `${script} 经符号链接路径调用须真执行（输出须含「${successText}」）：\n${output}`);
  }
} finally {
  unlinkSync(alias);
  rmSync(aliasDir, { recursive: true, force: true });
}

console.log("✓ 版本同步：semver 严格 13 形态 / [package] 表定位 / CRLF 保序写回 / 零写入幂等 / CLI 退出码 0·1·2 / import 无副作用 / 三 CLI 经符号链接路径真执行");
