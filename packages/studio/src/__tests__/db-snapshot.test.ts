import { DatabaseSync } from "node:sqlite";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { untar } from "../lib/tar-read.js";
import { createStudioServer } from "../api/server.js";
import {
  collectUserDbPaths,
  isExcludedInkosChild,
  isSqliteMainDb,
  sizeWarnLine,
  snapshotSqliteDb,
  snapshotStagingDatabases,
  utcDateCompact,
  writeDailyDbSnapshots,
} from "../api/backup-snapshot.js";

/**
 * R95（1733 号）：SQLite 快照化备份与滚动库快照（TS 腿；Rust
 * utils/db_snapshot.rs + backup_routes 集成夹具镜像同水位）。
 * hot WAL（autocheckpoint=0、写连接保持打开）下：快照产物含已提交行
 * （在线备份语义）、字节拷贝缺 wal 行（必红语义本体）、附属文件不进包。
 */
describe("SQLite 快照化备份（R95/1733 号）", () => {
  let root: string;
  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "r95-tssnap-"));
  });
  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  function seedDb(path: string, rows: number, opts: { keepWal?: boolean } = {}): DatabaseSync {
    return seedDbFrom(root, path, rows, opts);
  }

  it("isSqliteMainDb 区分主库与附属", () => {
    expect(isSqliteMainDb("play.db")).toBe(true);
    expect(isSqliteMainDb("memory.db")).toBe(true);
    expect(isSqliteMainDb("play.db-wal")).toBe(false);
    expect(isSqliteMainDb("memory.db-shm")).toBe(false);
  });

  it("utcDateCompact UTC 语义钉定（与 Rust civil 算法同值）", () => {
    expect(utcDateCompact(1_795_000_000_000)).toBe("20261118");
    expect(utcDateCompact(0)).toBe("19700101");
  });

  it("快照产物单文件自洽；staging pass 快照主库并剔除 wal/shm", async () => {
    const source = join(root, "src", "x.db");
    const writer = seedDb(source, 7);
    const target = join(root, "dst", "x.db");
    await snapshotSqliteDb(source, target);
    writer.close();
    // 先验「产物无附属」再开只读验证连接——WAL 头的库被只读连接打开时会
    // 自身物化 -shm/-wal（验证动作的副产物，不是快照产物的一部分）。
    expect(await stat(target + "-wal").then(() => true).catch(() => false)).toBe(false);
    expect(await stat(target + "-shm").then(() => true).catch(() => false)).toBe(false);
    const check = new DatabaseSync(target, { readOnly: true });
    const count = check.prepare("SELECT COUNT(*) AS n FROM t").get() as { n: number };
    expect(count.n).toBe(7);
    const integrity = check.prepare("PRAGMA quick_check").get() as { quick_check: string };
    expect(integrity.quick_check).toBe("ok");
    check.close();
  });

  it("回退语义：backup 不可用→暂停写入拷贝+quick_check 校验（R95 批二/1735）", async () => {
    const dbRel = join("works", "b1", "source", "story", "memory.db");
    const writer = seedDb(join(root, dbRel), 9);
    const staging = join(root, "staging-fallback");
    const stagingDb = join(staging, dbRel);
    await mkdir(join(stagingDb, ".."), { recursive: true });
    writeFileSync(stagingDb, await readFile(join(root, dbRel)));
    // 注入 backup 不可用 → 走 copyWithPausedWrites（BEGIN IMMEDIATE 持锁拷贝）
    const { snapshotted, fallbackCopied } = await snapshotStagingDatabases(root, staging, {
      backupAvailable: false,
    });
    expect(snapshotted).toBe(0);
    expect(fallbackCopied).toBe(1);
    // 拷贝产物可被全新连接校验（quick_check ok + 行数一致）
    const check = new DatabaseSync(stagingDb, { readOnly: true });
    const count = check.prepare("SELECT COUNT(*) AS n FROM t").get() as { n: number };
    expect(count.n).toBe(9);
    const integrity = check.prepare("PRAGMA quick_check").get() as { quick_check: string };
    expect(integrity.quick_check).toBe("ok");
    check.close();
    writer.close();
  });

  it("体积守卫：sizeWarnLine 阈值判定与超阈文案（告警不阻断）", () => {
    expect(sizeWarnLine(100, 256 * 1024 * 1024, "x")).toBeNull();
    const warning = sizeWarnLine(256 * 1024 * 1024 + 3 * 1024 * 1024, 256 * 1024 * 1024, "backup archive staging");
    expect(warning).toContain("3MB over");
    expect(warning).toContain("backup archive staging");
  });

  it("staging pass：主库快照替换、wal/shm 剔除", async () => {
    const dbRel = join("works", "b1", "source", "story", "memory.db");
    const writer = seedDb(join(root, dbRel), 3);
    const staging = join(root, "staging");
    const stagingDb = join(staging, dbRel);
    await mkdir(join(stagingDb, ".."), { recursive: true });
    writeFileSync(stagingDb, await readFile(join(root, dbRel)));
    await writeFile(stagingDb + "-wal", "stale-wal");
    await writeFile(stagingDb + "-shm", "stale-shm");
    writer.close();

    const { snapshotted, dropped } = await snapshotStagingDatabases(root, staging);
    expect(snapshotted).toBe(1);
    expect(dropped).toBe(2);
    expect(await stat(stagingDb + "-wal").then(() => true).catch(() => false)).toBe(false);
    const check = new DatabaseSync(stagingDb, { readOnly: true });
    const count = check.prepare("SELECT COUNT(*) AS n FROM t").get() as { n: number };
    expect(count.n).toBe(3);
    check.close();
  });

  it("滚动快照：每日一份留两份轮转、同日跳过", async () => {
    const w1 = seedDb(join(root, "worlds", "w1", "runs", "main", "play.db"), 2);
    const m1 = seedDb(join(root, "works", "b1", "source", "story", "memory.db"), 1);
    void w1;
    void m1;
    expect((await collectUserDbPaths(root)).length).toBe(2);

    const day1 = 1_795_000_000_000;
    const message = await writeDailyDbSnapshots(root, day1);
    expect(message).toContain("wrote 2");
    const snapshotDir = join(root, ".inkos", "backups", "db-snapshots");
    expect(await stat(join(snapshotDir, "20261118", "worlds__w1__runs__main__play.db")).then(() => true).catch(() => false)).toBe(true);
    expect(await stat(join(snapshotDir, "20261118", "works__b1__source__story__memory.db")).then(() => true).catch(() => false)).toBe(true);

    const sameDay = await writeDailyDbSnapshots(root, day1 + 1_000);
    expect(sameDay).toContain("skipped");

    await writeDailyDbSnapshots(root, day1 + 86_400_000);
    await writeDailyDbSnapshots(root, day1 + 2 * 86_400_000);
    expect(await stat(join(snapshotDir, "20261118")).then(() => true).catch(() => false)).toBe(false);
    expect(await stat(join(snapshotDir, "20261119")).then(() => true).catch(() => false)).toBe(true);
    expect(await stat(join(snapshotDir, "20261120")).then(() => true).catch(() => false)).toBe(true);
  });

  it("hot-WAL 导出集成：包内库含已提交行、quick_check 过、附属不进包", async () => {
    const playDb = join(root, "worlds", "w1", "runs", "main", "play.db");
    await mkdir(join(playDb, ".."), { recursive: true });
    const writer = new DatabaseSync(playDb);
    writer.exec("PRAGMA journal_mode = WAL");
    writer.exec("PRAGMA wal_autocheckpoint = 0");
    writer.exec("CREATE TABLE t (v TEXT NOT NULL);");
    const insert = writer.prepare("INSERT INTO t (v) VALUES (?)");
    for (let i = 0; i < 30; i += 1) insert.run(`row-${i}`);
    // 夹具自检：字节拷贝（主文件）确实缺 wal 内容——必红语义本体。
    writeFileSync(join(root, "byte-copy.db"), await readFile(playDb));
    // 字节拷贝缺 wal 内容：表都在 wal 里 → 查询报 no such table（与 Rust
    // 夹具同容忍形态——缺表或空表都算缺）。
    const byteCheck = new DatabaseSync(join(root, "byte-copy.db"), { readOnly: true });
    let byteRows = -1;
    try {
      byteRows = (byteCheck.prepare("SELECT COUNT(*) AS n FROM t").get() as { n: number }).n;
    } catch {
      byteRows = 0;
    }
    byteCheck.close();
    expect(byteRows).toBe(0);

    const app = createStudioServer({} as never, root);
    const response = await app.request("/api/v1/backup/export");
    expect(response.status).toBe(200);
    const archive = Buffer.from(await response.arrayBuffer());
    const { entries } = untar(archive);
    const entry = entries.find((item) => item.name === "inkos-backup/worlds/w1/runs/main/play.db");
    expect(entry).toBeTruthy();
    const extracted = join(root, "extracted.db");
    await writeFile(extracted, entry!.bytes);
    const check = new DatabaseSync(extracted, { readOnly: true });
    const count = check.prepare("SELECT COUNT(*) AS n FROM t").get() as { n: number };
    expect(count.n).toBeGreaterThanOrEqual(30);
    const integrity = check.prepare("PRAGMA quick_check").get() as { quick_check: string };
    expect(integrity.quick_check).toBe("ok");
    check.close();
    expect(entries.some((item) => item.name.endsWith(".db-wal"))).toBe(false);
    writer.close();
  });

  // ── 1745 号：备份域五处补缺（真引擎活体实证后的 TS 腿镜像回归钉）──────

  it("后缀集：`.sqlite`/`.sqlite3` 判主库、其 -wal/-shm 判附属（harness.sqlite 不再漏网）", () => {
    for (const name of ["harness.sqlite", "x.sqlite3", "HARNESS.SQLite"]) {
      expect(isSqliteMainDb(name)).toBe(true);
    }
    expect(isSqliteMainDb("harness.sqlite-wal")).toBe(false);
    expect(isSqliteMainDb("chapter.md")).toBe(false);
    expect(isExcludedInkosChild("backups", false)).toBe(true);
    expect(isExcludedInkosChild("logs", true)).toBe(true);
    expect(isExcludedInkosChild("secrets.json", false)).toBe(true);
    expect(isExcludedInkosChild("secrets.json", true)).toBe(false);
    expect(isExcludedInkosChild("asset-library", false)).toBe(false);
  });

  it("staging pass：`.sqlite` 主库被快照、其附属文件被剔除（旧形态三件套原样进包）", async () => {
    const dbRel = join(".inkos", "harness.sqlite");
    const writer = seedDb(join(root, dbRel), 5);
    const staging = join(root, "staging-sqlite");
    const stagingDb = join(staging, dbRel);
    await mkdir(join(stagingDb, ".."), { recursive: true });
    writeFileSync(stagingDb, await readFile(join(root, dbRel)));
    await writeFile(stagingDb + "-wal", "stale-wal");
    await writeFile(stagingDb + "-shm", "stale-shm");
    writer.close();
    const { snapshotted, dropped } = await snapshotStagingDatabases(root, staging);
    expect(snapshotted).toBe(1);
    expect(dropped).toBe(2);
    expect(await stat(stagingDb + "-wal").then(() => true).catch(() => false)).toBe(false);
    expect(await stat(stagingDb + "-shm").then(() => true).catch(() => false)).toBe(false);
    const check = new DatabaseSync(stagingDb, { readOnly: true });
    expect((check.prepare("SELECT COUNT(*) AS n FROM t").get() as { n: number }).n).toBe(5);
    check.close();
  });

  it("回退拷贝的终态是自洽单文件：热 WAL 行合并进拷贝主库、附属文件不残留（与遍历顺序无关）", async () => {
    const dbRel = join("works", "b1", "source", "story", "memory.db");
    const source = join(root, dbRel);
    mkdirSync(dirname(source), { recursive: true });
    // 热 WAL：事务只在 WAL 里，写连接保持打开（字节拷贝主库缺行）。
    const writer = new DatabaseSync(source);
    writer.exec("PRAGMA journal_mode = WAL");
    writer.exec("PRAGMA wal_autocheckpoint = 0");
    writer.exec("CREATE TABLE t (v TEXT NOT NULL);");
    const insert = writer.prepare("INSERT INTO t (v) VALUES (?)");
    for (let i = 0; i < 12; i += 1) insert.run(`hot-${i}`);
    const staging = join(root, "staging-fallback");
    const stagingDb = join(staging, dbRel);
    await mkdir(join(stagingDb, ".."), { recursive: true });
    writeFileSync(stagingDb, await readFile(source));
    // 让附属文件先于主库出现在 staging（模拟字节拷贝已带三件套）：旧形态的
    // 终态取决于 readdir 顺序——遍历先删附属再拷、或先拷再删，结果不同。
    await writeFile(stagingDb + "-wal", "stale-wal");
    await writeFile(stagingDb + "-shm", "stale-shm");

    const { fallbackCopied } = await snapshotStagingDatabases(root, staging, { backupAvailable: false });
    expect(fallbackCopied).toBe(1);
    // 终态：无附属文件 + 单文件即含全部热 WAL 行（还原后不丢事务）。
    expect(await stat(stagingDb + "-wal").then(() => true).catch(() => false)).toBe(false);
    expect(await stat(stagingDb + "-shm").then(() => true).catch(() => false)).toBe(false);
    const check = new DatabaseSync(stagingDb, { readOnly: true });
    expect((check.prepare("SELECT COUNT(*) AS n FROM t").get() as { n: number }).n).toBe(12);
    expect((check.prepare("PRAGMA quick_check").get() as { quick_check: string }).quick_check).toBe("ok");
    check.close();
    writer.close();
  });

  it("滚动快照：当日首次无用户库不占当日，同日有库后能补上；空日期目录不占保留名额", async () => {
    const day = 1_795_000_000_000;
    const first = await writeDailyDbSnapshots(root, day);
    expect(first).toContain("no user databases");
    const snapshotDir = join(root, ".inkos", "backups", "db-snapshots");
    expect(await stat(join(snapshotDir, "20261118")).then(() => true).catch(() => false)).toBe(false);
    const writer = seedDb(join(root, "works", "b1", "source", "story", "memory.db"), 1);
    const retry = await writeDailyDbSnapshots(root, day + 3_600_000);
    expect(retry).toContain("wrote 1");
    writer.close();
    const snapshotFile = join(snapshotDir, "20261118", "works__b1__source__story__memory.db");
    expect(await stat(snapshotFile).then(() => true).catch(() => false)).toBe(true);
    // 快照目标位不留附属文件。
    expect(await stat(snapshotFile + "-wal").then(() => true).catch(() => false)).toBe(false);
    expect(await stat(snapshotFile + "-shm").then(() => true).catch(() => false)).toBe(false);
    expect(await writeDailyDbSnapshots(root, day + 7_200_000)).toContain("skipped");
    // 空日期目录：轮转时顺手清掉。
    await mkdir(join(snapshotDir, "20261117"), { recursive: true });
    await writeDailyDbSnapshots(root, day + 86_400_000);
    expect(await stat(join(snapshotDir, "20261117")).then(() => true).catch(() => false)).toBe(false);
  });

  it("导出集成：滚动快照目录不进包、`.sqlite` 热 WAL 库快照化且附属不进包", async () => {
    // 包根先有滚动快照目录（旧形态第二次导出起每包多带最近两日全部用户库）。
    const rolling = join(root, ".inkos", "backups", "db-snapshots", "20261118", "works__b1__source__story__memory.db");
    const rollingWriter = seedDb(rolling, 2);
    rollingWriter.close();
    await mkdir(join(root, ".inkos", "asset-library"), { recursive: true });
    await writeFile(join(root, ".inkos", "asset-library", "data.json"), '{"a":1}');
    // 热 WAL 的 harness.sqlite（WAL 模式用户库）。
    const harness = join(root, ".inkos", "harness.sqlite");
    const writer = new DatabaseSync(harness);
    writer.exec("PRAGMA journal_mode = WAL");
    writer.exec("PRAGMA wal_autocheckpoint = 0");
    writer.exec("CREATE TABLE t (v TEXT NOT NULL);");
    const insert = writer.prepare("INSERT INTO t (v) VALUES (?)");
    for (let i = 0; i < 8; i += 1) insert.run(`h-${i}`);

    const app = createStudioServer({} as never, root);
    const response = await app.request("/api/v1/backup/export");
    expect(response.status).toBe(200);
    const { entries } = untar(Buffer.from(await response.arrayBuffer()));
    const names = entries.map((item) => item.name);
    expect(names.some((name) => name.includes("/.inkos/backups/"))).toBe(false);
    expect(names).toContain("inkos-backup/.inkos/asset-library/data.json");
    expect(names).toContain("inkos-backup/.inkos/harness.sqlite");
    expect(names.some((name) => name.includes("harness.sqlite-wal") || name.includes("harness.sqlite-shm"))).toBe(false);
    const packaged = entries.find((item) => item.name === "inkos-backup/.inkos/harness.sqlite")!;
    const extracted = join(root, "harness-extracted.sqlite");
    await writeFile(extracted, packaged.bytes);
    const check = new DatabaseSync(extracted, { readOnly: true });
    expect((check.prepare("SELECT COUNT(*) AS n FROM t").get() as { n: number }).n).toBe(8);
    check.close();
    writer.close();
  });
});

function seedDbFrom(
  root: string,
  path: string,
  rows: number,
  opts: { keepWal?: boolean } = {},
): DatabaseSync {
  void opts;
  void root;
  // node:sqlite 不建父目录——与 Rust 夹具 create_dir_all(parent) 同前置。
  mkdirSync(dirname(path), { recursive: true });
  const sync = new DatabaseSync(path);
  sync.exec("PRAGMA journal_mode = WAL");
  sync.exec("CREATE TABLE IF NOT EXISTS t (v TEXT NOT NULL);");
  const insert = sync.prepare("INSERT INTO t (v) VALUES (?)");
  for (let i = 0; i < rows; i += 1) insert.run(`row-${i}`);
  return sync;
}
