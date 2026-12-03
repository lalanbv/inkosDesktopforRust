#!/usr/bin/env node
// R97（1739 号）：只检查不发布的发版检查脚本（施工图 v15 §3.1-5）。
//
// 逐项核：
//   1. 版本三处一致（根 package.json / src-tauri/tauri.conf.json /
//      src-tauri/Cargo.toml；解析与 sync-versions.mjs 同源）；--tag vX.Y.Z 时
//      另核等于标签版本，且要求同时给 --artifacts-dir 与 --manifest（给了
//      发布标签却只核版本号=零产物证据的「全部通过」）。
//   2. 更新端点（tauri.conf.json plugins.updater.endpoints）非空、可解析、HTTPS。
//   3. 内置公钥（plugins.updater.pubkey）是合法 minisign 公钥文本。
//   4. --artifacts-dir：更新件存在 + 同名 .sig 存在 + 签名结构完整 +
//      签名密钥 ID 与内置公钥一致。
//   5. --manifest：latest.json 可被插件反序列化（version / platforms.<target>.{url,
//      signature}；notes、pub_date 可选）+ 签名同第 4 项 + 清单版本=真源版本 +
//      签名内记录的版本（若有）=清单版本。
//
// 判据来源（锁定版源码，不凭印象；1745 号审查把旧形态的错判一次性钉死）：
//   - tauri-plugin-updater 2.14.1 src/updater.rs：ReleaseManifestPlatform{url,
//     signature}（键是 url——旧检查器强制 update_url，照它写出的清单客户端整体
//     反序列化失败）；notes/pub_date 为 Option（旧检查器把 pub_date 当必填）；
//     外层签名用 base64::STANDARD 解码（不容空白、须规范补位）；manifest.version
//     去前导 v 后按 semver 解析；trusted comment 含 version: 时必须等于公告版本。
//   - minisign-verify 0.3.0 src/lib.rs：Signature::decode=4 行（注释/74 字节签名/
//     "trusted comment: " 前缀/64 字节全局签名，算法字节 Ed|ED）；PublicKey::verify
//     密钥 ID 不一致=UnexpectedKeyId（拿错私钥签的更新件全体客户端拒装）。
//   - tauri-cli v2.8.4 crates/tauri-bundler src/bundle/updater_bundle.rs：
//     更新件命名 <App>.app.tar.gz / <产品>_<版本>_<arch>.AppImage.tar.gz /
//     <产品>_<版本>_<arch>-setup.exe.nsis.zip / <产品>_<版本>_<arch>_<语言>.msi.wix.zip
//     （.msu 不是 Tauri 产物形态）；CLI 自身不生成 latest.json。
//
// 用法：node scripts/release-check.mjs [--tag vX.Y.Z --artifacts-dir DIR --manifest FILE]
//       node scripts/release-check.mjs --self-test   （必红夹具自检，临时目录夹具）
// 退出码：0 全过 / 1 有失败项 / 2 参数错误。
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import process from "node:process";
import { checkFreshness, lockFingerprintOf, renderFingerprintLine } from "./generate-licenses.mjs";
import { isValidVersion, packageVersionOf } from "./sync-versions.mjs";

const root = fileURLToPath(new URL("..", import.meta.url));

/** 更新件后缀（tauri-cli v2.8.4 updater_bundle.rs 产出形态）。 */
export const UPDATER_ARTIFACT_SUFFIXES = Object.freeze([
  ".app.tar.gz",
  ".AppImage.tar.gz",
  ".deb.tar.gz",
  ".msi.wix.zip",
  "-setup.exe.nsis.zip",
]);

const TAG_PATTERN = /^v(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[0-9A-Za-z.-]+)?$/;
const RFC3339_PATTERN =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:[Zz]|[+-]\d{2}:\d{2})$/;
const TRUSTED_COMMENT_PREFIX = "trusted comment: ";

function readJson(path) {
  return JSON.parse(readFileSync(path, "utf-8"));
}

function stripLeadingV(version) {
  return version.replace(/^v+/, "");
}

/** 三处版本一致（可导入：单测/门禁复用）。返回不一致清单（空=一致）。 */
/**
 * R78 件四/1759 号 + 1761 号复验改判据：第三方许可证清单新鲜度——内容
 * 指纹单源（`generate-licenses.mjs` `checkFreshness` 薄委托）：清单存在、
 * 带指纹头、指纹与 Cargo.lock / pnpm-lock.yaml 的 sha256 逐对一致。
 * mtime 先后在全新 clone/worktree 随机红（git 检出序不定），内容指纹与
 * 检出/归档无关。
 */
export function checkLicensesFresh({ rootDir = root } = {}) {
  return checkFreshness({
    output: join(rootDir, "docs", "THIRD_PARTY_LICENSES.md"),
    cargoLock: join(rootDir, "engine-rs", "Cargo.lock"),
    pnpmLock: join(rootDir, "pnpm-lock.yaml"),
  }).problems;
}

export function checkVersions({ rootDir = root, tag } = {}) {
  const rootVersion = readJson(join(rootDir, "package.json")).version;
  const confVersion = readJson(join(rootDir, "src-tauri", "tauri.conf.json")).version;
  const cargoVersion = packageVersionOf(readFileSync(join(rootDir, "src-tauri", "Cargo.toml"), "utf-8"));
  const problems = [];
  if (!isValidVersion(rootVersion)) {
    problems.push(`根 package.json 版本非法（须为严格 semver）: ${rootVersion}`);
  }
  if (confVersion !== rootVersion) {
    problems.push(`tauri.conf.json 版本 ${confVersion} ≠ 根 ${rootVersion}`);
  }
  if (cargoVersion !== rootVersion) {
    problems.push(`Cargo.toml [package] 版本 ${cargoVersion ?? "缺失"} ≠ 根 ${rootVersion}`);
  }
  if (tag !== undefined && rootVersion !== tag.slice(1)) {
    problems.push(`根版本 ${rootVersion} ≠ 标签版本 ${tag.slice(1)}`);
  }
  return problems;
}

/**
 * 单个 URL：非空字符串、可解析、HTTPS。返回违规清单（空=合规）。
 * 不单列「缺主机名」——WHATWG 解析器对 https: 要么抛错要么给出主机
 * （`https:///x` 被折成 host=x），该分支不可达。
 */
export function urlProblems(url, noun = "更新端点") {
  if (typeof url !== "string" || url.length === 0) {
    return [`${noun}缺失或不是非空字符串`];
  }
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    return [`${noun}无法解析: ${url}`];
  }
  return parsed.protocol === "https:" ? [] : [`${noun}非 HTTPS: ${url}`];
}

/** 更新端点列表：非空数组，逐项 urlProblems。返回违规清单（空=合规）。 */
export function endpointProblems(endpoints) {
  if (!Array.isArray(endpoints) || endpoints.length === 0) {
    return ["未配置更新端点（plugins.updater.endpoints 为空）"];
  }
  return endpoints.flatMap((entry, index) => urlProblems(entry, `更新端点 #${index} `));
}

/** 更新端点校验（读 tauri.conf.json）。返回违规清单（空=合规）。 */
export function checkEndpoints({ rootDir = root } = {}) {
  const conf = readJson(join(rootDir, "src-tauri", "tauri.conf.json"));
  return endpointProblems(conf?.plugins?.updater?.endpoints);
}

/** 外层 base64（对齐插件 base64::STANDARD：标准字母表、规范补位、不容空白）。 */
export function decodeCanonicalBase64(text) {
  if (typeof text !== "string" || text.length === 0 || text.length % 4 !== 0) return null;
  const padding = text.endsWith("==") ? 2 : text.endsWith("=") ? 1 : 0;
  const body = padding === 0 ? text : text.slice(0, -padding);
  if (!/^[A-Za-z0-9+/]+$/.test(body)) return null;
  if (padding === 2 && body.length % 4 !== 2) return null;
  if (padding === 1 && body.length % 4 !== 3) return null;
  const decoded = Buffer.from(text, "base64");
  return decoded.toString("base64") === text ? decoded : null;
}

function utf8Text(buffer) {
  const text = buffer.toString("utf-8");
  // 插件用 std::str::from_utf8（非法 UTF-8 即错）；Node 解码会替换成 U+FFFD，
  // 往返不等=非法 UTF-8。
  return Buffer.from(text, "utf-8").equals(buffer) ? text : null;
}

function algorithmOf(bytes) {
  const algorithm = bytes.subarray(0, 2).toString("latin1");
  return algorithm === "Ed" || algorithm === "ED" ? algorithm : null;
}

/**
 * minisign 签名文本 → { keyId, trustedComment }；不合规=null。
 * 判据=minisign-verify 0.3.0 Signature::decode：4 行；第 2 行解码恰 74 字节
 * （算法 Ed|ED + 8 字节密钥 ID + 64 字节签名）；第 3 行以 "trusted comment: "
 * 起头；第 4 行解码恰 64 字节。
 */
export function parseMinisignSignatureText(text) {
  const lines = text.split(/\r?\n/);
  if (lines.length < 4) return null;
  const signatureBytes = Buffer.from(lines[1].trim(), "base64");
  if (signatureBytes.length !== 74 || algorithmOf(signatureBytes) === null) return null;
  if (!lines[2].startsWith(TRUSTED_COMMENT_PREFIX)) return null;
  if (Buffer.from(lines[3].trim(), "base64").length !== 64) return null;
  return {
    keyId: Buffer.from(signatureBytes.subarray(2, 10)),
    trustedComment: lines[2].slice(TRUSTED_COMMENT_PREFIX.length),
  };
}

/** minisign 公钥文本 → { keyId }；不合规=null（2 行；第 2 行解码恰 42 字节）。 */
export function parseMinisignPublicKeyText(text) {
  const lines = text.split(/\r?\n/);
  if (lines.length < 2) return null;
  const keyBytes = Buffer.from(lines[1].trim(), "base64");
  if (keyBytes.length !== 42 || algorithmOf(keyBytes) === null) return null;
  return { keyId: Buffer.from(keyBytes.subarray(2, 10)) };
}

/**
 * 更新件签名字符串（清单里的 signature / .sig 文件内容）→ { keyId, trustedComment }；
 * 不合规=null。外层 base64 严格形态（插件 STANDARD 解码不容空白——清单里带
 * 换行/空格即客户端拒验，这里不 trim）。
 */
export function parseUpdaterSignature(signatureText) {
  const decoded = decodeCanonicalBase64(signatureText);
  if (decoded === null) return null;
  const text = utf8Text(decoded);
  return text === null ? null : parseMinisignSignatureText(text);
}

/** 签名结构完整（旧接口名保留：语义从「解码 ≥64 字节」收紧为上面的结构判定）。 */
export function signatureLooksIntact(signatureText) {
  return parseUpdaterSignature(signatureText) !== null;
}

function signedVersionOf(trustedComment) {
  for (const field of trustedComment.split("\t")) {
    if (field.startsWith("version:")) return field.slice("version:".length);
  }
  return null;
}

/**
 * 一条签名的全部判据（产物目录与清单共用）。返回问题清单（空=合规）。
 * pubKey 给出时核密钥 ID；expectedVersion 给出且签名记录了版本时核相等。
 */
export function signatureProblems(signatureText, { label, pubKey, expectedVersion } = {}) {
  const parsed = parseUpdaterSignature(signatureText);
  if (parsed === null) {
    return [`${label} 签名结构不合规（外层 base64 非规范或内层 minisign 四行不完整）`];
  }
  const problems = [];
  if (pubKey && !pubKey.keyId.equals(parsed.keyId)) {
    problems.push(`${label} 签名密钥 ID 与内置公钥不一致（拿错私钥签的更新件全体客户端拒装）`);
  }
  if (expectedVersion !== undefined) {
    const signedVersion = signedVersionOf(parsed.trustedComment);
    if (signedVersion !== null && stripLeadingV(signedVersion) !== stripLeadingV(expectedVersion)) {
      problems.push(`${label} 签名记录的版本 ${signedVersion} ≠ 公告版本 ${expectedVersion}`);
    }
  }
  return problems;
}

/** 一条平台条目（静态格式的 platforms.<target> 或动态格式的清单顶层）。 */
function platformEntryProblems(target, entry, context) {
  const label = target === null ? "清单顶层" : `platforms.${target}`;
  if (entry === null || typeof entry !== "object" || Array.isArray(entry)) {
    return [`${label} 不是对象`];
  }
  const problems = [];
  if (entry.update_url !== undefined) {
    problems.push(`${label} 用了 update_url 键——插件读取的是 url（照此清单客户端整体反序列化失败）`);
  }
  problems.push(...urlProblems(entry.url, `${label} url `));
  if (typeof entry.signature !== "string" || entry.signature.length === 0) {
    problems.push(`${label} 缺 signature`);
  } else {
    problems.push(...signatureProblems(entry.signature, { label, ...context }));
  }
  return problems;
}

/**
 * 清单 latest.json 校验（对齐插件 RemoteRelease 反序列化）。返回缺失/违规清单
 * （空=合规）。expectedVersion 给出时清单版本必须等于它；pubKey 给出时核密钥 ID。
 * 静态格式（platforms 表）与动态格式（顶层 url+signature）都接受。
 */
export function checkLatestManifest(manifest, { expectedVersion, pubKey } = {}) {
  if (manifest === null || typeof manifest !== "object" || Array.isArray(manifest)) {
    return ["清单不是 JSON 对象"];
  }
  const problems = [];
  if (typeof manifest.version !== "string" || !isValidVersion(stripLeadingV(manifest.version))) {
    problems.push("清单缺 version 或不是合法 semver（可带一个前导 v）");
  } else if (
    expectedVersion !== undefined &&
    stripLeadingV(manifest.version) !== stripLeadingV(expectedVersion)
  ) {
    problems.push(`清单版本 ${manifest.version} ≠ 发布版本 ${expectedVersion}`);
  }
  if (manifest.notes !== undefined && typeof manifest.notes !== "string") {
    problems.push("清单 notes 须为字符串（可选键）");
  }
  if (manifest.pub_date !== undefined) {
    const date = manifest.pub_date;
    if (typeof date !== "string" || !RFC3339_PATTERN.test(date) || Number.isNaN(Date.parse(date))) {
      problems.push("清单 pub_date 须为 RFC 3339 字符串（可选键）");
    }
  }
  const platforms = manifest.platforms;
  if (platforms !== undefined) {
    if (platforms === null || typeof platforms !== "object" || Array.isArray(platforms)) {
      problems.push("清单 platforms 须为对象");
    } else {
      const targets = Object.keys(platforms);
      if (targets.length === 0) problems.push("清单 platforms 为空");
      for (const target of targets) {
        problems.push(...platformEntryProblems(target, platforms[target], { pubKey, expectedVersion }));
      }
    }
  } else {
    problems.push(...platformEntryProblems(null, manifest, { pubKey, expectedVersion }));
  }
  return problems;
}

/** 产物目录核验：更新件 + 同名 .sig + 签名结构 + 密钥 ID。返回缺失清单（空=齐全）。 */
export function checkArtifacts(artifactsDir, { pubKey, expectedVersion } = {}) {
  if (!existsSync(artifactsDir)) {
    return [`产物目录不存在: ${artifactsDir}`];
  }
  const names = readdirSync(artifactsDir);
  const updaters = names.filter(
    (name) => !name.endsWith(".sig") && UPDATER_ARTIFACT_SUFFIXES.some((suffix) => name.endsWith(suffix)),
  );
  const problems = [];
  if (updaters.length === 0) {
    problems.push(
      `产物目录无更新件（${UPDATER_ARTIFACT_SUFFIXES.join(" / ")}；.msu 不是 Tauri 更新件形态）`,
    );
  }
  for (const updater of updaters) {
    const sigName = `${updater}.sig`;
    if (!names.includes(sigName)) {
      problems.push(`更新件缺签名: ${sigName}`);
      continue;
    }
    // .sig 文件内容=外层 base64 文本；文件尾换行不进清单，读出后 trim。
    const signature = readFileSync(join(artifactsDir, sigName), "utf-8").trim();
    if (signature.length === 0) {
      problems.push(`签名文件为空: ${sigName}`);
      continue;
    }
    problems.push(...signatureProblems(signature, { label: updater, pubKey, expectedVersion }));
  }
  return problems;
}

/** 读取内置公钥（tauri.conf.json plugins.updater.pubkey）→ { keyId } 或 null。 */
export function readBuiltInPublicKey({ rootDir = root } = {}) {
  const conf = readJson(join(rootDir, "src-tauri", "tauri.conf.json"));
  const decoded = decodeCanonicalBase64(conf?.plugins?.updater?.pubkey);
  if (decoded === null) return null;
  const text = utf8Text(decoded);
  return text === null ? null : parseMinisignPublicKeyText(text);
}

export function parseArgs(argv) {
  if (argv.includes("--self-test")) {
    if (argv.length !== 1) throw new Error("--self-test 不与其他参数并用");
    return { selfTest: true };
  }
  const options = { selfTest: false, tag: undefined, artifactsDir: undefined, manifestPath: undefined };
  const takeValue = (index, name) => {
    const value = argv[index + 1];
    if (value === undefined || value.startsWith("--")) throw new Error(`${name} 缺少取值`);
    return value;
  };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--tag") {
      options.tag = takeValue(index, arg);
      if (!TAG_PATTERN.test(options.tag)) {
        throw new Error(`--tag 形态须为 vX.Y.Z（可带预发布后缀）: ${options.tag}`);
      }
      index += 1;
    } else if (arg === "--artifacts-dir") {
      options.artifactsDir = takeValue(index, arg);
      index += 1;
    } else if (arg === "--manifest") {
      options.manifestPath = takeValue(index, arg);
      index += 1;
    } else {
      throw new Error(`未知参数: ${arg}（可用：--tag / --artifacts-dir / --manifest / --self-test）`);
    }
  }
  return options;
}

/** 全部检查项（纯收集，不打印；selfTest 直接断言它）。返回问题清单（空=全过）。 */
export function collectProblems(options, { rootDir = root } = {}) {
  const problems = checkVersions({ rootDir, tag: options.tag });
  problems.push(...checkEndpoints({ rootDir }));
  // R78 件四/1759 号：第三方许可证清单存在且不早于两把锁文件（依赖树变更后
  // 必须重生成；scripts/generate-licenses.mjs 的 checkFreshness 同判定）。
  problems.push(...checkLicensesFresh({ rootDir }));
  const pubKey = readBuiltInPublicKey({ rootDir });
  if (pubKey === null) {
    problems.push("内置公钥 plugins.updater.pubkey 缺失或不是合法 minisign 公钥文本");
  }
  // 清单/签名里记录的版本以真源版本为准（--tag 时另由 checkVersions 核过标签=真源）。
  const expectedVersion = readJson(join(rootDir, "package.json")).version;
  if (options.tag !== undefined) {
    const missing = [
      ...(options.artifactsDir === undefined ? ["--artifacts-dir"] : []),
      ...(options.manifestPath === undefined ? ["--manifest"] : []),
    ];
    if (missing.length > 0) {
      problems.push(`给了发布标签 ${options.tag} 但未指定 ${missing.join(" / ")}（发布核验须有产物与清单证据）`);
    }
  }
  if (options.artifactsDir !== undefined) {
    problems.push(...checkArtifacts(options.artifactsDir, { pubKey, expectedVersion }));
  }
  if (options.manifestPath !== undefined) {
    if (!existsSync(options.manifestPath)) {
      problems.push(`清单文件不存在: ${options.manifestPath}`);
    } else {
      try {
        const manifest = JSON.parse(readFileSync(options.manifestPath, "utf-8"));
        problems.push(...checkLatestManifest(manifest, { pubKey, expectedVersion }));
      } catch (error) {
        problems.push(`清单文件解析失败: ${error.message}`);
      }
    }
  }
  return problems;
}

// 直接执行才跑 CLI。两侧 realpath 化：Node 对 import.meta.url 做符号链接
// 解析（/tmp→/private/tmp、/var→/private/var 等）而 argv[1] 不做——不对齐则
// 经符号链接路径调用时守卫恒假、检查静默退出 0=零检查的「全过」（1745 号
// 变异验证咬出；与 web-server.mjs invokedDirectly 同形）。
function isMainModule() {
  if (!process.argv[1]) return false;
  try {
    return pathToFileURL(realpathSync(process.argv[1])).href === import.meta.url;
  } catch {
    return false;
  }
}

export function main(
  argv = process.argv.slice(2),
  { errorLog = console.error, log = console.log } = {},
) {
  let options;
  try {
    options = parseArgs(argv);
  } catch (error) {
    errorLog(`[release-check] ${error.message}`);
    return 2;
  }
  if (options.selfTest) {
    return selfTest({ errorLog, log });
  }
  const problems = collectProblems(options);
  if (problems.length > 0) {
    errorLog(`[release-check] ${problems.length} 项失败:\n  ${problems.join("\n  ")}`);
    return 1;
  }
  const checked = [
    "版本",
    "端点",
    "内置公钥",
    ...(options.artifactsDir === undefined ? [] : ["更新件与签名"]),
    ...(options.manifestPath === undefined ? [] : ["清单"]),
  ].join("/");
  log(`[release-check] 发版检查全部通过（${checked}${options.tag === undefined ? "" : `；标签 ${options.tag}`}）`);
  return 0;
}

/** 必红夹具自检（846 号惯例：喂必红用例证明校验非恒绿；夹具全部落临时目录）。 */
export function selfTest({ errorLog = console.error, log = console.log } = {}) {
  const failures = [];
  const check = (name, actual, expectation) => {
    const ok = expectation === "empty" ? actual.length === 0 : actual.length > 0;
    if (!ok) {
      failures.push(`${name}: 期望${expectation === "empty" ? "空" : "非空"}，实际 ${JSON.stringify(actual)}`);
    }
  };
  const checkTrue = (name, ok) => {
    if (!ok) failures.push(`${name}: 期望 true`);
  };
  // 钉到问题文案：同一输入可能带出多条问题，只断言「非空」区分不出目标判据
  // 是否还在（例如 update_url 夹具同时缺 url、.msu 夹具同时缺 .sig）。
  const checkIncludes = (name, actual, fragment) => {
    if (!actual.some((problem) => problem.includes(fragment))) {
      failures.push(`${name}: 期望含「${fragment}」，实际 ${JSON.stringify(actual)}`);
    }
  };
  const checkThrows = (name, run, pattern) => {
    try {
      run();
      failures.push(`${name}: 期望抛出 ${pattern}`);
    } catch (error) {
      if (!pattern.test(error.message)) failures.push(`${name}: 抛出信息不匹配: ${error.message}`);
    }
  };

  const keyId = Buffer.from([1, 2, 3, 4, 5, 6, 7, 8]);
  const otherKeyId = Buffer.from([9, 9, 9, 9, 9, 9, 9, 9]);
  const pubKeyTextOf = (id) =>
    `untrusted comment: minisign public key: FIXTURE\n${Buffer.concat([Buffer.from("Ed"), id, Buffer.alloc(32, 3)]).toString("base64")}\n`;
  const pubKey = parseMinisignPublicKeyText(pubKeyTextOf(keyId));
  const makeSignature = ({ id = keyId, version, globalBytes = 64, algorithm = "Ed", trustedPrefix = TRUSTED_COMMENT_PREFIX } = {}) => {
    const signatureBytes = Buffer.concat([Buffer.from(algorithm), id, Buffer.alloc(64, 1)]).toString("base64");
    const trusted = version === undefined ? "timestamp:0\tfile:fixture" : `timestamp:0\tfile:fixture\tversion:${version}`;
    const text = `untrusted comment: fixture signature\n${signatureBytes}\n${trustedPrefix}${trusted}\n${Buffer.alloc(globalBytes, 2).toString("base64")}`;
    return Buffer.from(text, "utf-8").toString("base64");
  };
  const entryOf = (overrides = {}) => ({
    url: "https://example.invalid/app.app.tar.gz",
    signature: makeSignature(),
    ...overrides,
  });
  const manifestOf = (overrides = {}) => ({
    version: "2.0.0",
    notes: "fixture",
    pub_date: "2026-11-30T00:00:00Z",
    platforms: { "darwin-aarch64": entryOf() },
    ...overrides,
  });

  // ① 版本：真仓三处一致；标签不一致=红。
  check("真仓三处版本一致", checkVersions(), "empty");
  check("标签不一致夹具", checkVersions({ tag: "v0.0.1" }), "nonempty");
  // ② 端点：真仓全 HTTPS；非 HTTPS/空/缺省/非字符串/无法解析=红。
  check("真仓端点全 HTTPS", checkEndpoints(), "empty");
  check("端点非 HTTPS 夹具", endpointProblems(["http://example.invalid/latest.json"]), "nonempty");
  check("端点为空夹具", endpointProblems([]), "nonempty");
  check("端点缺省夹具", endpointProblems(undefined), "nonempty");
  check("端点非字符串夹具", endpointProblems([42]), "nonempty");
  check("端点无法解析夹具", endpointProblems(["example.invalid/latest.json"]), "nonempty");
  check("端点合法形态", endpointProblems(["https://example.invalid/latest.json"]), "empty");
  // ③ 内置公钥：真仓可解析；长度不足的夹具=null。
  checkTrue("真仓内置公钥可解析", readBuiltInPublicKey() !== null);
  checkTrue("公钥夹具可解析", pubKey !== null);
  checkTrue("公钥长度不足判 null", parseMinisignPublicKeyText("c\nQUJD\n") === null);
  // ④ 签名结构：四行齐全=绿；旧判据「解码 ≥64 字节即过」的夹具现在必须=红。
  checkTrue("签名正常形态", signatureLooksIntact(makeSignature()));
  checkTrue("签名空串夹具", !signatureLooksIntact(""));
  checkTrue("签名非 minisign 文本夹具（旧判据放行）", !signatureLooksIntact(Buffer.alloc(72, 7).toString("base64")));
  checkTrue("签名解码过短夹具", !signatureLooksIntact("c2hvcnQ="));
  checkTrue("签名全局签名字节不足夹具", !signatureLooksIntact(makeSignature({ globalBytes: 63 })));
  checkTrue("签名算法字节非法夹具", !signatureLooksIntact(makeSignature({ algorithm: "XX" })));
  checkTrue("签名缺 trusted comment 前缀夹具", !signatureLooksIntact(makeSignature({ trustedPrefix: "x" })));
  checkTrue("签名外层含空白夹具", !signatureLooksIntact(`${makeSignature()}\n`));
  checkTrue("签名外层非规范补位夹具", !signatureLooksIntact(`${makeSignature()}=`));
  // ⑤ 清单：update_url 形态=红（插件读 url）；齐全=绿；动态格式=绿。
  const updateUrlForm = checkLatestManifest({
    version: "2.0.0",
    platforms: { "darwin-aarch64": { signature: makeSignature(), update_url: "https://example.invalid/a" } },
  });
  checkIncludes("清单 update_url 形态夹具（插件读 url）", updateUrlForm, "update_url");
  checkIncludes("清单缺 version", checkLatestManifest({ platforms: { "darwin-aarch64": entryOf() } }), "缺 version");
  checkIncludes("清单签名截断夹具", checkLatestManifest({
    version: "2.0.0",
    platforms: { "darwin-aarch64": entryOf({ signature: "c2hvcnQ=" }) },
  }), "签名结构不合规");
  check("清单齐全正形态（静态格式）", checkLatestManifest(manifestOf(), { pubKey }), "empty");
  check(
    "清单动态格式正形态",
    checkLatestManifest({ version: "2.0.0", url: "https://example.invalid/a", signature: makeSignature() }, { pubKey }),
    "empty",
  );
  checkIncludes(
    "清单版本不等于发布版本夹具",
    checkLatestManifest(manifestOf({ version: "2.0.1" }), { expectedVersion: "2.0.0" }),
    "清单版本 2.0.1 ≠ 发布版本 2.0.0",
  );
  checkIncludes("清单签名密钥 ID 不一致夹具", checkLatestManifest(
    manifestOf({ platforms: { "darwin-aarch64": entryOf({ signature: makeSignature({ id: otherKeyId }) }) } }),
    { pubKey },
  ), "密钥 ID 与内置公钥不一致");
  checkIncludes(
    "清单签名记录版本不一致夹具",
    checkLatestManifest(
      manifestOf({ platforms: { "darwin-aarch64": entryOf({ signature: makeSignature({ version: "1.9.0" }) }) } }),
      { pubKey, expectedVersion: "2.0.0" },
    ),
    "签名记录的版本 1.9.0",
  );
  checkIncludes("清单 pub_date 非 RFC3339 夹具", checkLatestManifest(manifestOf({ pub_date: "2026/11/30" })), "pub_date 须为 RFC 3339");
  checkIncludes("清单 platforms 为空夹具", checkLatestManifest({ version: "2.0.0", platforms: {} }), "platforms 为空");
  checkIncludes("清单平台 url 非 HTTPS 夹具", checkLatestManifest(manifestOf({
    platforms: { "darwin-aarch64": entryOf({ url: "http://example.invalid/a" }) },
  })), "url 非 HTTPS");
  check(
    "清单 notes/pub_date 可选（缺省=绿）",
    checkLatestManifest({ version: "2.0.0", platforms: { "darwin-aarch64": entryOf() } }),
    "empty",
  );
  // ⑥ 产物目录（临时目录夹具）：.msu 不被认作更新件；缺 .sig=红；齐全=绿；
  //    密钥 ID 不一致/签名截断=红。
  const artifacts = mkdtempSync(join(tmpdir(), "release-check-artifacts-"));
  try {
    checkIncludes("产物目录不存在夹具", checkArtifacts(join(artifacts, "missing")), "产物目录不存在");
    writeFileSync(join(artifacts, "Fixture_2.0.0_x64.msu"), "msu");
    checkIncludes("仅 .msu 的产物目录夹具（不被认作更新件）", checkArtifacts(artifacts), "无更新件");
    rmSync(join(artifacts, "Fixture_2.0.0_x64.msu"));
    const names = [
      "Fixture.app.tar.gz",
      "Fixture_2.0.0_amd64.AppImage.tar.gz",
      "Fixture_2.0.0_x64-setup.exe.nsis.zip",
      "Fixture_2.0.0_x64_en-US.msi.wix.zip",
    ];
    for (const name of names) writeFileSync(join(artifacts, name), "artifact");
    checkIncludes("更新件缺 .sig 夹具", checkArtifacts(artifacts), "更新件缺签名: Fixture.app.tar.gz.sig");
    for (const name of names) writeFileSync(join(artifacts, `${name}.sig`), `${makeSignature({ version: "2.0.0" })}\n`);
    check("产物目录齐全正形态", checkArtifacts(artifacts, { pubKey, expectedVersion: "2.0.0" }), "empty");
    writeFileSync(join(artifacts, "Fixture.app.tar.gz.sig"), makeSignature({ id: otherKeyId }));
    checkIncludes("产物签名密钥 ID 不一致夹具", checkArtifacts(artifacts, { pubKey }), "密钥 ID 与内置公钥不一致");
    writeFileSync(join(artifacts, "Fixture.app.tar.gz.sig"), "c2hvcnQ=\n");
    checkIncludes("产物签名截断夹具", checkArtifacts(artifacts, { pubKey }), "签名结构不合规");
    writeFileSync(join(artifacts, "Fixture.app.tar.gz.sig"), makeSignature({ version: "1.9.0" }));
    checkIncludes("产物签名记录版本不一致夹具", checkArtifacts(artifacts, { pubKey, expectedVersion: "2.0.0" }), "签名记录的版本 1.9.0");
  } finally {
    rmSync(artifacts, { recursive: true, force: true });
  }
  // ⑥' R78 件四/1759 号 + 1761 号复验改判据：第三方许可证清单内容指纹
  //    新鲜度（真实 sha256 路径，checkLicensesFresh 薄委托同一路径）——
  //    缺清单红 / 缺指纹头红（旧格式）/ 指纹不匹配红 / 新鲜绿。
  const licensesRoot = mkdtempSync(join(tmpdir(), "release-check-licenses-"));
  try {
    mkdirSync(join(licensesRoot, "docs"), { recursive: true });
    mkdirSync(join(licensesRoot, "engine-rs"), { recursive: true });
    const licenseManifest = join(licensesRoot, "docs", "THIRD_PARTY_LICENSES.md");
    const cargoLockPath = join(licensesRoot, "engine-rs", "Cargo.lock");
    const pnpmLockPath = join(licensesRoot, "pnpm-lock.yaml");
    checkIncludes(
      "许可证清单缺失夹具",
      checkLicensesFresh({ rootDir: licensesRoot }),
      "第三方许可证清单不存在",
    );
    writeFileSync(cargoLockPath, "cargo-lock-v1");
    writeFileSync(pnpmLockPath, "pnpm-lock-v1");
    // 旧格式清单（无指纹头）——mtime 判据时代合法的清单现在必须重生成。
    writeFileSync(licenseManifest, "# licenses\n");
    checkIncludes(
      "许可证清单缺指纹头夹具",
      checkLicensesFresh({ rootDir: licensesRoot }),
      "缺指纹头",
    );
    // 指纹不匹配（清单指纹对的是旧锁内容，Cargo.lock 已变）。
    writeFileSync(
      licenseManifest,
      `# licenses\n\n${renderFingerprintLine({
        cargoLockHash: lockFingerprintOf("cargo-lock-v0"),
        pnpmLockHash: lockFingerprintOf("pnpm-lock-v1"),
      })}\n`,
    );
    checkIncludes(
      "许可证清单指纹不匹配夹具",
      checkLicensesFresh({ rootDir: licensesRoot }),
      "指纹与 Cargo.lock 不符",
    );
    // 新鲜绿：指纹行按当前锁内容实算（真实 hash 路径）。
    writeFileSync(
      licenseManifest,
      `# licenses\n\n${renderFingerprintLine({
        cargoLockHash: lockFingerprintOf("cargo-lock-v1"),
        pnpmLockHash: lockFingerprintOf("pnpm-lock-v1"),
      })}\n`,
    );
    check("许可证清单指纹新鲜正形态", checkLicensesFresh({ rootDir: licensesRoot }), "empty");
  } finally {
    rmSync(licensesRoot, { recursive: true, force: true });
  }
  // ⑦ 参数：旧形态静默忽略/静默置空的写法现在都=退出 2。
  checkThrows("--tag 缺值", () => parseArgs(["--tag"]), /缺少取值/);
  checkThrows("--tag 不带 v 前缀", () => parseArgs(["--tag", "2.0.0"]), /vX\.Y\.Z/);
  checkThrows("未知参数", () => parseArgs(["--bogus"]), /未知参数/);
  checkThrows("--artifacts-dir 缺值", () => parseArgs(["--artifacts-dir"]), /缺少取值/);
  checkThrows("--self-test 与其他参数并用", () => parseArgs(["--self-test", "--tag", "v1.0.0"]), /不与其他参数并用/);
  checkTrue("--tag 合法形态", parseArgs(["--tag", "v2.0.0-rc.1"]).tag === "v2.0.0-rc.1");
  // ⑧ 主流程：只给 --tag 不给产物与清单=红（旧形态零产物证据放行）。
  const rootVersion = readJson(join(root, "package.json")).version;
  const tagOnly = collectProblems({ tag: `v${rootVersion}` });
  checkTrue("仅 --tag（缺产物与清单）须判红", tagOnly.some((problem) => problem.includes("未指定 --artifacts-dir / --manifest")));
  check("无参数真仓基础项全过", collectProblems({}), "empty");
  // ⑨ 组合路径（临时根目录夹具）：真源版本=清单/签名版本的比对基准；
  //    --tag 三件齐备全绿；清单版本≠真源、清单非 JSON=红。
  const repoDir = mkdtempSync(join(tmpdir(), "release-check-repo-"));
  try {
    mkdirSync(join(repoDir, "src-tauri"));
    writeFileSync(join(repoDir, "package.json"), JSON.stringify({ name: "fixture", version: "2.0.0" }));
    writeFileSync(
      join(repoDir, "src-tauri", "tauri.conf.json"),
      JSON.stringify({
        productName: "Fixture",
        version: "2.0.0",
        plugins: {
          updater: {
            pubkey: Buffer.from(pubKeyTextOf(keyId), "utf-8").toString("base64"),
            endpoints: ["https://example.invalid/fixtures/latest.json"],
          },
        },
      }),
    );
    writeFileSync(join(repoDir, "src-tauri", "Cargo.toml"), '[package]\nname = "fixture"\nversion = "2.0.0"\n');
    // R78 件四/1759 号 + 1761 号复验改判据：夹具仓补许可证清单三件——
    // 清单带按两把锁内容实算的指纹头（内容寻址，与写入时序无关）。
    mkdirSync(join(repoDir, "docs"), { recursive: true });
    mkdirSync(join(repoDir, "engine-rs"), { recursive: true });
    writeFileSync(join(repoDir, "engine-rs", "Cargo.lock"), "lock");
    writeFileSync(join(repoDir, "pnpm-lock.yaml"), "lock");
    writeFileSync(
      join(repoDir, "docs", "THIRD_PARTY_LICENSES.md"),
      `# licenses\n\n${renderFingerprintLine({
        cargoLockHash: lockFingerprintOf("lock"),
        pnpmLockHash: lockFingerprintOf("lock"),
      })}\n`,
    );
    check("夹具仓基础项全过", collectProblems({}, { rootDir: repoDir }), "empty");
    const outDir = join(repoDir, "out");
    mkdirSync(outDir);
    const manifestPath = join(outDir, "latest.json");
    writeFileSync(join(outDir, "Fixture.app.tar.gz"), "artifact");
    writeFileSync(join(outDir, "Fixture.app.tar.gz.sig"), `${makeSignature()}\n`);
    writeFileSync(manifestPath, JSON.stringify({ version: "2.0.0", platforms: { "darwin-aarch64": entryOf() } }));
    const full = { tag: "v2.0.0", artifactsDir: outDir, manifestPath };
    check("夹具仓 --tag 三件齐备全过", collectProblems(full, { rootDir: repoDir }), "empty");
    writeFileSync(manifestPath, JSON.stringify({ version: "2.0.1", platforms: { "darwin-aarch64": entryOf() } }));
    checkIncludes("夹具仓清单版本≠真源=红", collectProblems(full, { rootDir: repoDir }), "清单版本 2.0.1 ≠ 发布版本 2.0.0");
    writeFileSync(manifestPath, "{ not json");
    checkIncludes("夹具仓清单非 JSON=红", collectProblems(full, { rootDir: repoDir }), "清单文件解析失败");
  } finally {
    rmSync(repoDir, { recursive: true, force: true });
  }

  if (failures.length > 0) {
    errorLog(`[release-check] 自检失败 ${failures.length} 项:\n  ${failures.join("\n  ")}`);
    return 1;
  }
  log("[release-check] 必红夹具自检全过（校验面非恒绿）");
  return 0;
}

if (isMainModule()) {
  process.exitCode = main();
}
