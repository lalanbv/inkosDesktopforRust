import { chmod, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { openRetrievalIndexWithIsolation } from "../materials/retrieve.js";
import { LocalSearchIndex } from "../retrieval/local-search.js";
import {
  SQLITE_MAIN_DB_EXTENSIONS,
  isSqliteMainDbName,
  isSqliteSidecarName,
  isolateDerivedDb,
} from "../state/db-integrity.js";

/**
 * 1745 号：派生索引「打开即检」的设门（TS 腿；Rust local_search
 * derived_open_* 同水位）——损坏类才隔离，非损坏类原样抛出。
 */
describe("派生索引打开即检（1745 号）", () => {
  let root: string;
  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "r1742-isolate-"));
  });
  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it("后缀集：.db/.sqlite/.sqlite3 判主库；其 -wal/-shm 判附属", () => {
    expect([...SQLITE_MAIN_DB_EXTENSIONS]).toEqual([".db", ".sqlite", ".sqlite3"]);
    for (const name of ["harness.sqlite", "x.sqlite3", "HARNESS.SQLITE", "play.db"]) {
      expect(isSqliteMainDbName(name)).toBe(true);
    }
    for (const name of ["harness.sqlite-wal", "harness.sqlite-shm", "memory.db-wal"]) {
      expect(isSqliteSidecarName(name)).toBe(true);
      expect(isSqliteMainDbName(name)).toBe(false);
    }
    for (const name of ["harness.sqlite", "chapter.md", "notes-wal", ""]) {
      expect(isSqliteSidecarName(name)).toBe(false);
    }
  });

  it("健康库：不隔离", async () => {
    const dbPath = join(root, "retrieval.db");
    new LocalSearchIndex(dbPath).close();
    const outcome = openRetrievalIndexWithIsolation(dbPath);
    expect(outcome.isolated).toBeNull();
    expect(outcome.error).toBeNull();
    outcome.index.close();
    expect((await readdir(root)).filter((name) => name.includes(".corrupt-"))).toEqual([]);
  });

  it("真损坏（非数据库字节）：隔离旧库与附属后重开空库，隔离不删除", async () => {
    const dbPath = join(root, "retrieval.db");
    await writeFile(dbPath, "this is definitely not a sqlite database");
    await writeFile(dbPath + "-wal", "stale-wal");
    const outcome = openRetrievalIndexWithIsolation(dbPath, 1_000);
    // 1000 的 base36 = "RS"（与 Rust isolated_db_path 同形）。
    expect(outcome.isolated?.endsWith("retrieval.db.corrupt-RS")).toBe(true);
    expect(outcome.error).toMatch(/not a database|malformed|corrupt/);
    expect((await readdir(root)).sort()).toContain("retrieval.db.corrupt-RS");
    // 重开的是空库且可写可查（重建由调用方 replaceScope 完成）。
    outcome.index.replaceScope("archived-materials", [
      { id: "material:a:0", scope: "archived-materials", kind: "material:world", source: "a.md", title: "T", body: "snowblade body", metadata: undefined },
    ]);
    expect(outcome.index.search("snowblade", { scope: "archived-materials", limit: 10 }).length).toBe(1);
    outcome.index.close();
  });

  it("非损坏类打开失败（文件不可读）：不隔离、原样抛出", async () => {
    const dbPath = join(root, "retrieval.db");
    const index = new LocalSearchIndex(dbPath);
    index.replaceScope("chapters:b1", [
      { id: "chapter:1", scope: "chapters:b1", kind: "chapter", source: "1.md", title: "T", body: "snowblade body", metadata: undefined },
    ]);
    index.close();
    await chmod(dbPath, 0o000);
    try {
      expect(() => openRetrievalIndexWithIsolation(dbPath)).toThrow();
    } finally {
      await chmod(dbPath, 0o644);
    }
    expect((await readdir(root)).filter((name) => name.includes(".corrupt-"))).toEqual([]);
    // 内容完好——另一作用域的索引数据没有被丢。
    const reopened = new LocalSearchIndex(dbPath);
    expect(reopened.search("snowblade", { scope: "chapters:b1", limit: 10 }).length).toBe(1);
    reopened.close();
  });

  it("isolateDerivedDb：主库不存在时返回 null；存在时连同附属改名", async () => {
    expect(isolateDerivedDb(join(root, "missing.db"), 7)).toBeNull();
    await writeFile(join(root, "x.sqlite"), "main");
    await writeFile(join(root, "x.sqlite-wal"), "wal");
    const isolated = isolateDerivedDb(join(root, "x.sqlite"), 7);
    expect(isolated?.endsWith("x.sqlite.corrupt-7")).toBe(true);
    expect((await readdir(root)).sort()).toEqual(["x.sqlite.corrupt-7", "x.sqlite.corrupt-7-wal"]);
  });
});
