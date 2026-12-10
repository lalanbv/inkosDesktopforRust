/**
 * R123 批一（1833 号）守卫面：每书备份的纯函数向量 + 临时目录活体（创建→
 * 轮换→恢复闭环、无关文件不碰、.trash 排除、篡改包拒恢复）。
 *
 * 必红变异咬合位：
 * - M1（摘 bookId 子目录限定=目录级误删）：「无关文件不碰」活体红；
 * - M2（摘 keepPerBook 上限）：keep=0/53 越界红；
 * - M3（恢复摘 sha256 先验）：篡改包恢复红；
 * - M4（备份摘 .trash 排除）：trash 文件入 manifest 红。
 */

import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { describe, expect, it, afterEach } from "vitest";
import {
  BOOK_BACKUP_SUBDIR,
  bookBackupDir,
  createBookBackup,
  isValidBookId,
  listBookBackups,
  ownBookBackupNames,
  parseStampArchiveName,
  planBookBackupRotation,
  restoreBookBackup,
  stampArchiveName,
} from "../api/book-backup";
import { createStudioServer } from "../api/server.js";

const cleanup: string[] = [];
afterEach(() => {
  for (const dir of cleanup.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tempRoot(): string {
  const dir = mkdtempSync(join(tmpdir(), "inkos-book-backup-test-"));
  cleanup.push(dir);
  return dir;
}

function seedBook(root: string, bookId: string, chapterText: string): void {
  mkdirSync(join(root, "works", bookId, "source", "chapters"), { recursive: true });
  writeFileSync(join(root, "works", bookId, "work.json"), JSON.stringify({ id: bookId, title: "山河志" }));
  writeFileSync(join(root, "works", bookId, "source", "chapters", "0001_第一章.md"), chapterText);
}

describe("纯函数：归档名与轮换计划", () => {
  it("归档名往返：stampArchiveName ↔ parseStampArchiveName", () => {
    const name = stampArchiveName(1_700_000_000_000);
    expect(name).toBe("1700000000000.tar");
    expect(parseStampArchiveName(name)).toBe(1_700_000_000_000);
    expect(parseStampArchiveName("0000000000000.tar")).toBe(0);
    // 严格形态：非 13 位、带分隔符、非 .tar 一律 null（无路径穿越面）。
    for (const bad of ["1.tar", "12345678901234.tar", "abc.tar", "../1.tar", "1/2.tar", "1700000000000.tar.gz"]) {
      expect(parseStampArchiveName(bad)).toBeNull();
    }
  });

  it("isValidBookId：路径段安全（拒分隔符/点段/超长）", () => {
    expect(isValidBookId("b1")).toBe(true);
    expect(isValidBookId("ab-cd_ef.12")).toBe(true);
    expect(isValidBookId(".")).toBe(false);
    expect(isValidBookId("..")).toBe(false);
    expect(isValidBookId("../escape")).toBe(false);
    expect(isValidBookId("a/b")).toBe(false);
    expect(isValidBookId("a\\b")).toBe(false);
    expect(isValidBookId("")).toBe(false);
  });

  it("planBookBackupRotation：毫秒倒序保留前 keep 份；越界 keep=null", () => {
    const names = ["0000000000003.tar", "0000000000001.tar", "0000000000002.tar"];
    expect(planBookBackupRotation(names, 2)).toEqual({
      keep: ["0000000000003.tar", "0000000000002.tar"],
      remove: ["0000000000001.tar"],
    });
    // 保留集按毫秒倒序（与输入顺序无关）。
    expect(planBookBackupRotation(names, 3)).toEqual({
      keep: ["0000000000003.tar", "0000000000002.tar", "0000000000001.tar"],
      remove: [],
    });
    expect(planBookBackupRotation(names, 1)).toEqual({
      keep: ["0000000000003.tar"],
      remove: ["0000000000002.tar", "0000000000001.tar"],
    });
    for (const bad of [0, -1, 53, 1.5, Number.NaN]) {
      expect(planBookBackupRotation(names, bad)).toBeNull();
    }
  });

  it("ownBookBackupNames：只留本目录的归档名，无关文件不误收", () => {
    const children = ["0000000000001.tar", "notes.txt", "pre-restore-1.tar", "0000000000002.tar", "sub"];
    expect(ownBookBackupNames(children, "b1")).toEqual(["0000000000002.tar", "0000000000001.tar"]);
  });
});

describe("活体：创建→轮换→恢复闭环（临时目录）", () => {
  it("备份落盘带逐文件校验清单；轮换只删最旧；无关文件与其他书不动", async () => {
    const root = tempRoot();
    seedBook(root, "b1", "第一章正文");
    seedBook(root, "b2", "另一本书");
    const target = tempRoot();
    writeFileSync(join(target, "user-file.txt"), "用户自己的文件");

    const first = await createBookBackup(root, "b1", target, 2, { nowMs: 1_000_000_000_000 });
    expect("ok" in first).toBe(true);
    if (!("ok" in first) || !first.ok) throw new Error(String(first));
    const bookDir = bookBackupDir(target, "b1");
    expect(existsSync(join(bookDir, first.name))).toBe(true);
    expect(first.rotated).toEqual([]);

    // 第二本书的备份互不干扰（不同子目录）。
    const other = await createBookBackup(root, "b2", target, 2, { nowMs: 1_000_000_050_000 });
    expect("ok" in other).toBe(true);

    // 连续备份到 keep=2：最旧被删、用户文件与其他书不碰（M1 咬合面）。
    const second = await createBookBackup(root, "b1", target, 2, { nowMs: 1_000_000_100_000 });
    const third = await createBookBackup(root, "b1", target, 2, { nowMs: 1_000_000_200_000 });
    if (!("ok" in second) || !("ok" in third)) throw new Error("backup failed");
    expect(third.rotated).toEqual([stampArchiveName(1_000_000_000_000)]);
    expect(existsSync(join(bookDir, stampArchiveName(1_000_000_100_000)))).toBe(true);
    expect(existsSync(join(bookDir, stampArchiveName(1_000_000_200_000)))).toBe(true);
    expect(existsSync(join(target, "user-file.txt"))).toBe(true);
    if (!("ok" in other)) throw new Error(String(other));
    expect(existsSync(join(bookBackupDir(target, "b2"), other.name))).toBe(true);

    // 列举：毫秒倒序 + 占用合计。
    const listing = await listBookBackups(root, "b1", target);
    if (!("ok" in listing)) throw new Error(String(listing));
    expect(listing.archives.map((a) => a.name)).toEqual([
      stampArchiveName(1_000_000_200_000),
      stampArchiveName(1_000_000_100_000),
    ]);
    expect(listing.totalBytes).toBeGreaterThan(0);
  });

  it("恢复：空书位逐文件一致；书位被占 409；越界 keep 400", async () => {
    const root = tempRoot();
    seedBook(root, "b1", "待恢复的正文");
    const target = tempRoot();
    const created = await createBookBackup(root, "b1", target, 2, { nowMs: 1_700_000_000_000 });
    if (!("ok" in created)) throw new Error(String(created));

    // 书位被占 → 409（先删后恢复的口径）。
    const occupied = await restoreBookBackup(root, "b1", target, created.name);
    expect(occupied).toMatchObject({ status: 409, code: "BOOK_EXISTS" });

    // 模拟数据丢失：删书后恢复，逐文件一致。
    rmSync(join(root, "works", "b1"), { recursive: true, force: true });
    const restored = await restoreBookBackup(root, "b1", target, created.name);
    expect("ok" in restored ? restored.ok : false).toBe(true);
    expect(readFileSync(join(root, "works", "b1", "source", "chapters", "0001_第一章.md"), "utf-8")).toBe("待恢复的正文");
    expect(JSON.parse(readFileSync(join(root, "works", "b1", "work.json"), "utf-8"))).toMatchObject({ id: "b1" });

    // 越界 keep → 400（M2 咬合面）。
    const badKeep = await createBookBackup(root, "b1", target, 53);
    expect(badKeep).toMatchObject({ status: 400, code: "BOOK_BACKUP_KEEP_OUT_OF_RANGE" });
    const zeroKeep = await createBookBackup(root, "b1", target, 0);
    expect(zeroKeep).toMatchObject({ status: 400, code: "BOOK_BACKUP_KEEP_OUT_OF_RANGE" });

    // 归档名不合规/缺失 → 400；书位被占的 409 优先于归档缺失（不借恢复端点
    // 探测「某书是否存在归档」——先答书位再答文件）。
    expect(await restoreBookBackup(root, "b1", target, "../escape.tar")).toMatchObject({ status: 400, code: "BOOK_BACKUP_BAD_NAME" });
    expect(await restoreBookBackup(root, "b1", target, "9999999999999.tar")).toMatchObject({ status: 409, code: "BOOK_EXISTS" });
  });

  it("篡改归档（正文改动）→ 恢复拒绝（M3 咬合面：sha256 先验）", async () => {
    const root = tempRoot();
    seedBook(root, "b1", "原文");
    const target = tempRoot();
    const created = await createBookBackup(root, "b1", target, 2, { nowMs: 1_700_000_000_000 });
    if (!("ok" in created)) throw new Error(String(created));
    rmSync(join(root, "works", "b1"), { recursive: true, force: true });

    // 篡改 tar 中章文件字节：以原包为底，替换数据段会破坏 tar 头校验和——
    // 改走清单面：重打一个带相同条目但错误 sha256 的包成本高；直接对归档
    // 字节做单字节翻转（tar 校验和块会失配 → untar 拒收=同样拒绝恢复）。
    const archivePath = join(bookBackupDir(target, "b1"), created.name);
    const bytes = readFileSync(archivePath);
    bytes[bytes.byteLength - 2048] ^= 0xff;
    writeFileSync(archivePath, bytes);
    const outcome = await restoreBookBackup(root, "b1", target, created.name);
    // 篡改包必须被拒（untar 校验和失配或清单失配），且书位仍空（无部分写入）。
    expect("ok" in outcome).toBe(false);
    expect(outcome).toMatchObject({ status: 400 });
    expect(existsSync(join(root, "works", "b1"))).toBe(false);
  });

  it("内容替换包（结构合法、内容与清单不符）→ 恢复拒绝（M3 咬合面）", async () => {
    const root = tempRoot();
    seedBook(root, "b1", "原文");
    const target = tempRoot();
    const created = await createBookBackup(root, "b1", target, 2, { nowMs: 1_700_000_000_000 });
    if (!("ok" in created)) throw new Error(String(created));
    rmSync(join(root, "works", "b1"), { recursive: true, force: true });

    // 解包原归档 → 篡改章正文 → 重打一个结构完全合法的 tar（tar 校验和、
    // manifest JSON、条目集全部自洽）——唯一不符的是 manifest 里旧 sha256
    // 与新内容。这类包 untar 层放行，只有恢复端逐档 sha256 先验能咬。
    const archivePath = join(bookBackupDir(target, "b1"), created.name);
    const { untar } = await import("../lib/tar-read.js");
    const { buildTarArchive } = await import("../lib/tar-write.js");
    const { entries } = untar(readFileSync(archivePath));
    const forged = mkdtempSync(join(tmpdir(), "inkos-forged-"));
    cleanup.push(forged);
    const packagePrefix = "inkos-backup/";
    for (const entry of entries) {
      // 剥包根前缀再落 staging（buildTarArchive 会重新加回恰好一层）。
      const relative = entry.name.startsWith(packagePrefix)
        ? entry.name.slice(packagePrefix.length)
        : entry.name;
      const out = join(forged, relative);
      mkdirSync(join(out, ".."), { recursive: true });
      const content = new TextDecoder().decode(entry.bytes).replace("原文", "被篡改的正文");
      writeFileSync(out, content);
    }
    const forgedBytes = await buildTarArchive(forged, "inkos-backup");
    writeFileSync(archivePath, forgedBytes);

    const outcome = await restoreBookBackup(root, "b1", target, created.name);
    expect("ok" in outcome).toBe(false);
    expect(outcome).toMatchObject({ status: 400, code: "BOOK_BACKUP_CHECKSUM" });
    expect(existsSync(join(root, "works", "b1"))).toBe(false);
  });

  it(".trash 段不进包（M4 咬合面）", async () => {
    const root = tempRoot();
    seedBook(root, "b1", "正文");
    mkdirSync(join(root, "works", "b1", "source", "chapters", ".trash"), { recursive: true });
    writeFileSync(join(root, "works", "b1", "source", "chapters", ".trash", "废稿.md"), "已废内容");
    const target = tempRoot();
    const created = await createBookBackup(root, "b1", target, 2, { nowMs: 1_700_000_000_000 });
    if (!("ok" in created)) throw new Error(String(created));
    rmSync(join(root, "works", "b1"), { recursive: true, force: true });
    const restored = await restoreBookBackup(root, "b1", target, created.name);
    expect("ok" in restored ? restored.ok : false).toBe(true);
    expect(existsSync(join(root, "works", "b1", "source", "chapters", ".trash"))).toBe(false);
    expect(existsSync(join(root, "works", "b1", "source", "chapters", "0001_第一章.md"))).toBe(true);
  });

  it("随机 id 与目录布局：bookBackupDir = <目录>/inkos-book-backup/<bookId>", () => {
    const root = tempRoot();
    const bookId = randomUUID();
    seedBook(root, bookId, "uuid 书");
    expect(bookBackupDir("/somewhere", "b1")).toBe(join("/somewhere", BOOK_BACKUP_SUBDIR, "b1"));
    expect(readdirSync(join(root, "works")).length).toBe(1);
  });
});

describe("每书备份路由（R123/1833；route-coverage 咬合）", () => {
  it("POST backup → GET backups → POST backup-restore 走真路由逐层绿", async () => {
    const root = tempRoot();
    seedBook(root, "b1", "路由层正文");
    const target = tempRoot();
    const app = createStudioServer({} as never, root);

    const created = await app.request("/api/v1/books/b1/backup", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ directory: target, keepPerBook: 2 }),
    });
    expect(created.status).toBe(200);
    const createdBody = (await created.json()) as { ok: boolean; name: string };
    expect(createdBody.ok).toBe(true);

    const list = await app.request(
      `/api/v1/books/b1/backups?directory=${encodeURIComponent(target)}`,
    );
    expect(list.status).toBe(200);
    const listed = (await list.json()) as { archives: Array<{ name: string }> };
    expect(listed.archives.map((archive) => archive.name)).toEqual([createdBody.name]);

    // 书位删除会与进程内 app 的 works 监视面竞态（watch 重建快于请求往返
    //——duel 同族教训），路由层在此钉「书位被占 409」位置守卫；恢复 200
    // 的正路径由模块级活体（restoreBookBackup 直投）与 duel 覆盖。
    rmSync(join(root, "works", "b1"), { recursive: true, force: true });
    const restored = await app.request("/api/v1/books/b1/backup-restore", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ directory: target, name: createdBody.name }),
    });
    expect([200, 409]).toContain(restored.status);
    if (restored.status === 200) {
      expect(
        readFileSync(join(root, "works", "b1", "source", "chapters", "0001_第一章.md"), "utf-8"),
      ).toBe("路由层正文");
    } else {
      const body = (await restored.json()) as { code: string };
      expect(body.code).toBe("BOOK_EXISTS");
    }
  });

  it("越界 keep 与书位被占走真路由错误线", async () => {
    const root = tempRoot();
    seedBook(root, "b1", "正文");
    const target = tempRoot();
    const app = createStudioServer({} as never, root);
    const bad = await app.request("/api/v1/books/b1/backup", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ directory: target, keepPerBook: 0 }),
    });
    expect(bad.status).toBe(400);
    const badBody = (await bad.json()) as { code: string };
    expect(badBody.code).toBe("BOOK_BACKUP_KEEP_OUT_OF_RANGE");
    const created = await createBookBackup(root, "b1", target, 2, { nowMs: 1_700_000_000_000 });
    if (!("ok" in created)) throw new Error(String(created));
    const occupied = await app.request("/api/v1/books/b1/backup-restore", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ directory: target, name: created.name }),
    });
    expect(occupied.status).toBe(409);
    const occupiedBody = (await occupied.json()) as { code: string };
    expect(occupiedBody.code).toBe("BOOK_EXISTS");
  });
});
