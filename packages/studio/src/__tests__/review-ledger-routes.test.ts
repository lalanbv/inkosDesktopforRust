import { mkdtemp, mkdir, rm, writeFile, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createStudioServer } from "../api/server.js";
import { parseReviewLedgerFile, reviewLedgerRelativePath } from "@actalk/inkos-core";

/**
 * R121 批一/1830 号：审校发现处置账本四路由端到端（TS 腿路由面——组件层
 * mock 之外的真路由断言；engine-rs books_state_routes.rs 同水位对偶）。
 * 覆盖：空账本宽松读、处置 upsert（服务端算正文指纹）、修订号 409、四类
 * 400 文案、filter 吞/报（含尾随空白变体命中）、缺章 404、撤销与 removed:false、
 * 落盘形态回读。
 */
describe("review-ledger routes (R121/1830)", () => {
  let root: string;
  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "review-ledger-"));
  });
  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  const seedBookWithChapter = async (bookId = "b1") => {
    const dir = join(root, "works", bookId, "source");
    await mkdir(join(dir, "chapters"), { recursive: true });
    await writeFile(join(dir, "book.json"), JSON.stringify({ id: bookId, title: "镜花缘" }), "utf-8");
    await writeFile(join(dir, "chapters", "0001_风起.md"), "# 第1章 风起\n\n林动睁开双眼。");
    return dir;
  };

  const app = () => createStudioServer({} as never, root);

  it("GET returns the loose-read default when no ledger exists", async () => {
    await seedBookWithChapter();
    const res = await app().request("/api/v1/books/b1/review-ledger");
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, version: 1, revision: 0, entries: [] });
  });

  it("disposition upserts with a server-computed content hash; stale revision conflicts with 409", async () => {
    await seedBookWithChapter();
    const server = app();
    const post = (body: unknown) =>
      server.request("/api/v1/books/b1/review-ledger/dispositions", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
    const ok = await post({ chapter: 1, category: "timeline", text: "时间线断裂", status: "ignored", reason: "有意保留", revision: 0 });
    expect(ok.status).toBe(200);
    const okBody = (await ok.json()) as { revision: number; entry: { id: string; contentHash: string; reason?: string } };
    expect(okBody.revision).toBe(1);
    expect(okBody.entry.id).toBe("a-000001");
    expect(okBody.entry.reason).toBe("有意保留");
    expect(okBody.entry.contentHash.startsWith("sha256:")).toBe(true);

    // 同键再处置 = 原位改（id 不变、revision 递增）。
    const upsert = await post({ chapter: 1, category: "timeline", text: "时间线断裂 ", status: "author-intent", revision: 1 });
    expect(upsert.status).toBe(200);
    const upsertBody = (await upsert.json()) as { revision: number; entry: { id: string; status: string } };
    expect(upsertBody.entry.id).toBe("a-000001");
    expect(upsertBody.entry.status).toBe("author-intent");
    expect(upsertBody.revision).toBe(2);

    // 旧修订号 → 409 回执携带当前修订号。
    const conflict = await post({ chapter: 1, text: "时间线断裂", status: "ignored", revision: 0 });
    expect(conflict.status).toBe(409);
    expect(await conflict.json()).toEqual({ error: "review-ledger revision conflict", revision: 2 });
  });

  it("批二：处置携带 evidenceQuote → 服务端定锚落盘；定位不到 400 同文案；三段缺省保留既有", async () => {
    await seedBookWithChapter();
    const server = app();
    const post = (body: unknown) =>
      server.request("/api/v1/books/b1/review-ledger/dispositions", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });

    // 带引文处置：服务端在章正文里定锚（段落/偏移/引文哈希/编码/锚版本）。
    const ok = await post({
      chapter: 1,
      text: "视角漂移",
      status: "ignored",
      revision: 0,
      evidenceQuote: "林动睁开双眼。",
      alternativeExplanation: "视角切换或为有意",
      fixSuggestion: "统一为第三人称限知",
    });
    expect(ok.status).toBe(200);
    const okBody = (await ok.json()) as {
      entry: { evidence?: { paragraph: number; start: number; end: number; encoding: string; quote: string; quoteHash: string; anchorVersion: number }; alternativeExplanation?: string; readerImpact?: string; fixSuggestion?: string };
    };
    const content = "# 第1章 风起\n\n林动睁开双眼。";
    const start = content.indexOf("林动睁开双眼。");
    expect(okBody.entry.evidence).toEqual({
      paragraph: 2,
      start,
      end: start + 7,
      encoding: "utf-16",
      quote: "林动睁开双眼。",
      quoteHash: okBody.entry.evidence?.quoteHash ?? "",
      anchorVersion: 1,
    });
    expect(okBody.entry.evidence?.quoteHash).toMatch(/^[0-9a-f]{16}$/);
    expect(okBody.entry.alternativeExplanation).toBe("视角切换或为有意");
    expect(okBody.entry.fixSuggestion).toBe("统一为第三人称限知");
    expect(okBody.entry.readerImpact).toBeUndefined();

    // 定位不到 → 400 跨引擎同文案（宁可无锚不臆测）。
    const missing = await post({
      chapter: 1,
      text: "视角漂移",
      status: "ignored",
      revision: 1,
      evidenceQuote: "正文里没有这句话",
    });
    expect(missing.status).toBe(400);
    expect(await missing.json()).toEqual({ error: "evidence quote not found in chapter" });

    // 再处置缺省（不带 evidenceQuote/三段）→ 保留既有；GET 读面在场。
    const keep = await post({ chapter: 1, text: "视角漂移 ", status: "verified", revision: 1 });
    expect(keep.status).toBe(200);
    const list = await server.request("/api/v1/books/b1/review-ledger");
    const listBody = (await list.json()) as { entries: Array<Record<string, unknown>> };
    expect(listBody.entries).toHaveLength(1);
    expect(listBody.entries[0]?.evidence).toEqual(okBody.entry.evidence);
    expect(listBody.entries[0]?.alternativeExplanation).toBe("视角切换或为有意");
    expect(listBody.entries[0]?.readerImpact).toBeUndefined();
  });

  it("rejects malformed dispositions with the cross-engine literal copy", async () => {
    await seedBookWithChapter();
    const server = app();
    const post = (body: unknown) =>
      server.request("/api/v1/books/b1/review-ledger/dispositions", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
    expect((await post({ chapter: 0, text: "x", status: "ignored", revision: 0 })).status).toBe(400);
    expect((await post({ chapter: 1, text: "　", status: "ignored", revision: 0 })).status).toBe(400);
    expect((await post({ chapter: 1, text: "x", status: "candidate", revision: 0 })).status).toBe(400);
    expect((await post({ chapter: 1, text: "x", status: "ignored" })).status).toBe(400);
    const text = await (await post({ chapter: 1, text: "　", status: "ignored", revision: 0 })).json();
    expect(text).toEqual({ error: "text must be a non-empty string" });
    const status = await (await post({ chapter: 1, text: "x", status: "bogus", revision: 0 })).json();
    expect(status).toEqual({ error: "status must be one of verified|author-intent|planned|ignored" });
  });

  it("filter suppresses ledgered findings without a client hash and 404s on missing chapters", async () => {
    await seedBookWithChapter();
    const server = app();
    const dispose = await server.request("/api/v1/books/b1/review-ledger/dispositions", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ chapter: 1, category: "timeline", text: "时间线断裂", status: "ignored", revision: 0 }),
    });
    expect(dispose.status).toBe(200);
    const filter = await server.request("/api/v1/books/b1/review-ledger/filter", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        chapter: 1,
        findings: [
          { category: "timeline", text: "时间线断裂" },
          { category: "timeline", text: "时间线断裂  " },
          { category: "pacing", text: "节奏拖沓" },
        ],
      }),
    });
    expect(filter.status).toBe(200);
    const body = (await filter.json()) as {
      reported: ReadonlyArray<{ index: number; disposition?: string }>;
      swallowed: ReadonlyArray<{ normalizedText: string }>;
      staleEntryIds: ReadonlyArray<string>;
    };
    expect(body.swallowed).toHaveLength(2);
    expect(body.reported).toEqual([{ index: 2 }]);
    expect(body.staleEntryIds).toEqual([]);

    const missing = await server.request("/api/v1/books/b1/review-ledger/filter", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ chapter: 9, findings: [{ text: "任意" }] }),
    });
    expect(missing.status).toBe(404);
    expect(await missing.json()).toEqual({ error: "chapter not found" });
  });

  it("revoke removes by id, keeps revision on a miss, and the on-disk shape round-trips", async () => {
    const dir = await seedBookWithChapter();
    const server = app();
    const post = async (path: string, body: unknown) =>
      server.request(path, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
    await post("/api/v1/books/b1/review-ledger/dispositions", { chapter: 1, category: "timeline", text: "时间线断裂", status: "ignored", revision: 0 });
    const miss = await post("/api/v1/books/b1/review-ledger/revoke", { id: "a-999999", revision: 1 });
    expect(miss.status).toBe(200);
    expect((await miss.json())).toEqual({ ok: true, revision: 1, removed: false });
    const hit = await post("/api/v1/books/b1/review-ledger/revoke", { id: "a-000001", revision: 1 });
    expect(hit.status).toBe(200);
    expect((await hit.json())).toEqual({ ok: true, revision: 2, removed: true });
    const ledgerPath = join(dir, reviewLedgerRelativePath());
    const onDisk = parseReviewLedgerFile(await readFile(ledgerPath, "utf-8"));
    expect(onDisk.revision).toBe(2);
    expect(onDisk.entries).toEqual([]);
  });
});
