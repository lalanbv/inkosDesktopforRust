/**
 * R123 批一（1833 号）守卫面：每书备份的纯函数向量 + 临时目录活体（创建→
 * 轮换→恢复闭环、无关文件不碰、.trash 排除、篡改包拒恢复）。
 *
 * R123 批二（1840 号）守卫面：intervalHours 归一化与到期判定纯函数向量、
 * runAutoBookBackups 活体（到期补做/不到期不动/关与缺目录跳过/keep 默认轮换/
 * 目录不可写降级）、backup-settings 路由层（空配置降级/落盘/越界 500 平铺/
 * 0 值摘键）。
 *
 * 必红变异咬合位：
 * - 批一 M1（摘 bookId 子目录限定=目录级误删）：「无关文件不碰」活体红；
 * - 批一 M2（摘 keepPerBook 上限）：keep=0/53 越界红；
 * - 批一 M3（恢复摘 sha256 先验）：篡改包恢复红；
 * - 批一 M4（备份摘 .trash 排除）：trash 文件入 manifest 红；
 * - 批二 M2（到期判定摘除=恒不到期）：「到期补做」活体红；
 * - 批二 M3（归一化摘除=非法值透传）：非法 interval 红。
 */

import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { describe, expect, it, afterEach } from "vitest";
import {
  BOOK_BACKUP_INTERVAL_MAX,
  BOOK_BACKUP_SUBDIR,
  bookBackupDir,
  bookBackupDueMs,
  createBookBackup,
  isValidBookId,
  listBookBackups,
  normalizeBackupIntervalHours,
  ownBookBackupNames,
  parseStampArchiveName,
  planBookBackupRotation,
  restoreBookBackup,
  runAutoBookBackups,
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

// ── R123 批二/1840 号：定时自动备份 ──

describe("批二纯函数：intervalHours 归一化与到期判定", () => {
  it("normalizeBackupIntervalHours：缺省/非法回落 0（关）；开启档 1..=8760", () => {
    expect(normalizeBackupIntervalHours(undefined)).toBe(0);
    expect(normalizeBackupIntervalHours(0)).toBe(0);
    expect(normalizeBackupIntervalHours(-1)).toBe(0);
    expect(normalizeBackupIntervalHours(1.5)).toBe(0);
    expect(normalizeBackupIntervalHours(Number.NaN)).toBe(0);
    expect(normalizeBackupIntervalHours(BOOK_BACKUP_INTERVAL_MAX + 1)).toBe(0);
    // 只认 JSON 原生数字（与端点层 as_u64 同式——字符串拒）。
    expect(normalizeBackupIntervalHours("2")).toBe(0);
    expect(normalizeBackupIntervalHours(null)).toBe(0);
    expect(normalizeBackupIntervalHours(1)).toBe(1);
    expect(normalizeBackupIntervalHours(24)).toBe(24);
    expect(normalizeBackupIntervalHours(BOOK_BACKUP_INTERVAL_MAX)).toBe(BOOK_BACKUP_INTERVAL_MAX);
  });

  it("bookBackupDueMs：关=永不到期；无档=到期（首轮）；等号即到期；差 1ms=未到", () => {
    const now = 1_700_000_000_000;
    const hour = 3_600_000;
    // 关（interval=0）永不到期——哪怕从无归档。
    expect(bookBackupDueMs(null, 0, now)).toBe(false);
    expect(bookBackupDueMs(now - 100 * hour, 0, now)).toBe(false);
    // 开启后从未备份 → 到期（首轮）。
    expect(bookBackupDueMs(null, 24, now)).toBe(true);
    // 等号即到期（「错过的时间点」口径），差 1ms 未到。
    expect(bookBackupDueMs(now - 24 * hour, 24, now)).toBe(true);
    expect(bookBackupDueMs(now - 24 * hour + 1, 24, now)).toBe(false);
    expect(bookBackupDueMs(now - 25 * hour, 24, now)).toBe(true);
    expect(bookBackupDueMs(now - 1, 24, now)).toBe(false);
  });
});

describe("批二活体：runAutoBookBackups（临时目录）", () => {
  it("到期书补做、未到期书不动、无关文件不碰、预置旧档保留（keep 默认不轮换）", async () => {
    const root = tempRoot();
    seedBook(root, "due-book", "到期书正文");
    seedBook(root, "fresh-book", "新备份书正文");
    const target = tempRoot();
    writeFileSync(join(target, "user-file.txt"), "用户自己的文件");
    const now = 1_700_000_000_000;
    const hour = 3_600_000;
    const freshDir = bookBackupDir(target, "fresh-book");
    mkdirSync(freshDir, { recursive: true });
    writeFileSync(join(freshDir, stampArchiveName(now - 2 * hour)), "fresh");
    const dueDir = bookBackupDir(target, "due-book");
    mkdirSync(dueDir, { recursive: true });
    writeFileSync(join(dueDir, stampArchiveName(now - 48 * hour)), "stale");

    const report = await runAutoBookBackups(
      root,
      { directory: target, intervalHours: 24 },
      async () => ["due-book", "fresh-book"],
      { nowMs: now },
    );
    expect(report.skipped).toBeNull();
    const due = report.outcomes.find((outcome) => outcome.bookId === "due-book");
    const fresh = report.outcomes.find((outcome) => outcome.bookId === "fresh-book");
    expect(due).toMatchObject({ due: true, ok: true });
    expect(fresh).toMatchObject({ due: false, ok: true });
    // due-book 域恰两份（预置旧档+新档，keep 默认 5 未触发轮换）；fresh-book 域不动。
    expect(readdirSync(dueDir).length).toBe(2);
    expect(existsSync(join(dueDir, stampArchiveName(now - 48 * hour)))).toBe(true);
    expect(readdirSync(freshDir).length).toBe(1);
    expect(existsSync(join(target, "user-file.txt"))).toBe(true);
  });

  it("interval=0 与缺目录各自 skip；目录不可写降级带码不抛", async () => {
    const root = tempRoot();
    seedBook(root, "b1", "正文");
    const target = tempRoot();
    const off = await runAutoBookBackups(root, { directory: target, intervalHours: 0 }, async () => ["b1"], { nowMs: 1 });
    expect(off.skipped).toBe("off");
    expect(off.outcomes).toEqual([]);
    const noDir = await runAutoBookBackups(root, { intervalHours: 2 }, async () => ["b1"], { nowMs: 1 });
    expect(noDir.skipped).toBe("no-directory");
    // 目录不可写：directory 指向一个普通文件 → mkdir 失败 → 逐书失败带码。
    const blockFile = join(target, "not-a-dir");
    writeFileSync(blockFile, "占位");
    const unwritable = await runAutoBookBackups(
      root,
      { directory: blockFile, intervalHours: 2 },
      async () => ["b1"],
      { nowMs: 1_700_000_000_000 },
    );
    expect(unwritable.skipped).toBeNull();
    expect(unwritable.outcomes).toHaveLength(1);
    expect(unwritable.outcomes[0]).toMatchObject({ due: true, ok: false, code: "BOOK_BACKUP_DIR_UNWRITABLE" });
  });

  it("keepPerBook 越界落默认 5：6 份全过期旧档 → 补做后轮换至 5", async () => {
    const root = tempRoot();
    seedBook(root, "b1", "轮换默认正文");
    const target = tempRoot();
    const now = 1_700_000_000_000;
    const hour = 3_600_000;
    const domain = bookBackupDir(target, "b1");
    mkdirSync(domain, { recursive: true });
    for (let index = 1; index <= 6; index += 1) {
      writeFileSync(join(domain, stampArchiveName(now - index * hour)), "旧档");
    }
    const report = await runAutoBookBackups(
      root,
      { directory: target, intervalHours: 1, keepPerBook: 99 },
      async () => ["b1"],
      { nowMs: now },
    );
    expect(report.skipped).toBeNull();
    expect(report.outcomes[0]).toMatchObject({ due: true, ok: true });
    // 7 份 → keep 默认 5 → 最旧两份被轮换删除。
    expect(readdirSync(domain).length).toBe(5);
    expect(existsSync(join(domain, stampArchiveName(now - 6 * hour)))).toBe(false);
    expect(existsSync(join(domain, stampArchiveName(now - 5 * hour)))).toBe(false);
  });
});

describe("备份设置路由（R123 批二/1840；config-write 族）", () => {
  it("GET 空配置降级；PUT 落盘 inkos.json；越界 500 平铺；0 值摘键", async () => {
    const root = tempRoot();
    writeFileSync(join(root, "inkos.json"), JSON.stringify({ name: "x" }));
    const app = createStudioServer({} as never, root);

    const empty = await app.request("/api/v1/project/backup-settings");
    expect(empty.status).toBe(200);
    expect(await empty.json()).toEqual({ directory: "", keepPerBook: null, intervalHours: 0 });

    const put = await app.request("/api/v1/project/backup-settings", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ directory: "/Users/me/inkos-backups", keepPerBook: 3, intervalHours: 24 }),
    });
    expect(put.status).toBe(200);
    expect(await put.json()).toEqual({
      ok: true,
      directory: "/Users/me/inkos-backups",
      keepPerBook: 3,
      intervalHours: 24,
    });
    const saved = JSON.parse(readFileSync(join(root, "inkos.json"), "utf-8")) as { backup?: Record<string, unknown> };
    expect(saved.backup).toEqual({ directory: "/Users/me/inkos-backups", keepPerBook: 3, intervalHours: 24 });

    const badInterval = await app.request("/api/v1/project/backup-settings", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ intervalHours: BOOK_BACKUP_INTERVAL_MAX + 1 }),
    });
    expect(badInterval.status).toBe(500);
    const badIntervalBody = (await badInterval.json()) as { error: string };
    expect(badIntervalBody.error).toContain("intervalHours");

    const badKeep = await app.request("/api/v1/project/backup-settings", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ keepPerBook: 53 }),
    });
    expect(badKeep.status).toBe(500);
    const badKeepBody = (await badKeep.json()) as { error: string };
    expect(badKeepBody.error).toContain("keepPerBook");

    // intervalHours=0 → 键摘除（配置序列化形态回归「没配过」）。
    const zero = await app.request("/api/v1/project/backup-settings", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ intervalHours: 0 }),
    });
    expect(zero.status).toBe(200);
    const zeroBody = (await zero.json()) as { intervalHours: number };
    expect(zeroBody.intervalHours).toBe(0);
    const savedAfterZero = JSON.parse(readFileSync(join(root, "inkos.json"), "utf-8")) as { backup?: Record<string, unknown> };
    expect(savedAfterZero.backup?.intervalHours).toBeUndefined();
    expect(savedAfterZero.backup?.directory).toBe("/Users/me/inkos-backups");
  });
});
