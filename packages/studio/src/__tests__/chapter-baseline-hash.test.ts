import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createStudioServer } from "../api/server.js";

/**
 * R91（1729 号）：PUT 章节 baseHash 基线校验端点语义（TS 腿；Rust
 * books_state_routes put_chapter 镜像同水位测试）。缺省零行为变化；
 * 不匹配 409 两腿同文案同码带回 currentContent。
 */
describe("chapter PUT baseHash 基线校验（R91/1729 号）", () => {
  let root: string;
  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "r91-basehash-"));
    const dir = join(root, "works", "b1", "source", "chapters");
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, "0001_灯下.md"), "# 第一章 灯下\n\n墨迹未干，故事已开。", "utf-8");
  });
  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  const put = async (body: Record<string, unknown>) => {
    const app = createStudioServer({} as never, root);
    return app.request("/api/v1/books/b1/chapters/1", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
  };

  it("baseHash 匹配盘面 → 200 正常保存", async () => {
    const { readFile } = await import("node:fs/promises");
    const { editorBaselineHash } = await import("@actalk/inkos-core");
    const disk = await readFile(
      join(root, "works", "b1", "source", "chapters", "0001_灯下.md"),
      "utf-8",
    );
    const okResponse = await put({
      content: "# 第一章 灯下\n\n改后的正文。",
      baseHash: editorBaselineHash(disk),
    });
    expect(okResponse.status).toBe(200);
    expect(((await okResponse.json()) as { ok: boolean }).ok).toBe(true);
  });

  it("baseHash 不匹配盘面 → 409 同文案同码带回 currentContent", async () => {
    const { readFile } = await import("node:fs/promises");
    const diskPath = join(root, "works", "b1", "source", "chapters", "0001_灯下.md");
    const disk = await readFile(diskPath, "utf-8");

    const response = await put({
      content: "# 第一章 灯下\n\n我的编辑。",
      baseHash: "0000000000000000",
    });
    expect(response.status).toBe(409);
    const body = (await response.json()) as {
      error: string;
      code: string;
      currentContent: string;
    };
    expect(body.code).toBe("CHAPTER_BASELINE_CONFLICT");
    expect(body.currentContent).toBe(disk);
    expect(body.error).toBe(
      "Chapter was modified outside the editor. Reload the chapter to compare changes before saving.",
    );
    // 盘面未被 409 请求改动
    expect(await readFile(diskPath, "utf-8")).toBe(disk);
  });

  it("缺省 baseHash → 零行为变化（直接保存成功）", async () => {
    const response = await put({ content: "# 第一章 灯下\n\n无基线直存。" });
    expect(response.status).toBe(200);
    const { readFile } = await import("node:fs/promises");
    expect(
      await readFile(
        join(root, "works", "b1", "source", "chapters", "0001_灯下.md"),
        "utf-8",
      ),
    ).toContain("无基线直存。");
  });

  it("baseHash 空串 → 视同缺省（不触发校验）", async () => {
    const response = await put({
      content: "# 第一章 灯下\n\n空基线直存。",
      baseHash: "",
    });
    expect(response.status).toBe(200);
  });
});
