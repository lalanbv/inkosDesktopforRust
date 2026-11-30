import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  appendRendererDiagnosticLine,
  createStudioServer,
  projectRendererDiagnosticReport,
  RENDERER_DIAG_FIELD_MAX_CHARS,
  RENDERER_DIAG_LOG_MAX_BYTES,
} from "../api/server.js";

/**
 * R94 批一（1731 号）：渲染进程诊断端点（TS 腿；Rust diagnostics_routes
 * 镜像同水位测试）。投影白名单 + R92 脱敏（哨兵：写盘行不含密钥）+ 400
 * 语义 + 1 MiB 轮转。回退腿 POST 与壳 cmd_r94 双通道共同上游。
 */
describe("POST /api/v1/diagnostics/renderer（R94/1731 号）", () => {
  let root: string;
  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "r94-diag-"));
  });
  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  const post = async (body: unknown) => {
    const app = createStudioServer({} as never, root);
    return app.request("/api/v1/diagnostics/renderer", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
  };

  it("合法信封 → 200 ok，JSONL 落盘 .inkos/diagnostics/renderer.log", async () => {
    const response = await post({
      ts: 1700000000000,
      kind: "react-boundary",
      message: "render error in book page",
      componentStack: "in ChapterReader",
      route: "#/book/b1",
      sessionId: "s1",
      appVersion: "2.0.0",
      userAgent: "vitest",
    });
    expect(response.status).toBe(200);
    expect(((await response.json()) as { ok: boolean }).ok).toBe(true);
    const line = await readFile(
      join(root, ".inkos", "diagnostics", "renderer.log"),
      "utf-8",
    );
    const parsed = JSON.parse(line.trim()) as { kind: string; ts: number };
    expect(parsed.kind).toBe("react-boundary");
    expect(parsed.ts).toBe(1700000000000);
  });

  it("哨兵：写盘行经 sanitizeErrorText，密钥值不落盘", async () => {
    const response = await post({
      kind: "window-error",
      message: "fetch failed: https://api.example.com/v1?key=INKOS_TEST_LLM_KEY_value99",
      stack: "at fetch (https://x/?api_key=INKOS_TEST_LLM_KEY_value99)",
    });
    expect(response.status).toBe(200);
    const line = await readFile(
      join(root, ".inkos", "diagnostics", "renderer.log"),
      "utf-8",
    );
    expect(line).toContain("[REDACTED]");
    expect(line).not.toContain("INKOS_TEST_LLM_KEY_value99");
  });

  it("未知键投影丢弃；缺省字段落空串不落 undefined", async () => {
    const response = await post({
      kind: "window-error",
      message: "m",
      attackerControlled: "junk-value-should-not-land",
    });
    expect(response.status).toBe(200);
    const line = await readFile(
      join(root, ".inkos", "diagnostics", "renderer.log"),
      "utf-8",
    );
    expect(line).not.toContain("attackerControlled");
    expect(line).not.toContain("junk-value-should-not-land");
    const parsed = JSON.parse(line.trim()) as Record<string, unknown>;
    expect(parsed.route).toBe("");
    expect("stack" in parsed).toBe(false);
  });

  it("kind 白名单外 / 缺 message / 空 message / 非对象 → 400", async () => {
    expect((await post({ kind: "bogus", message: "m" })).status).toBe(400);
    expect((await post({ kind: "window-error" })).status).toBe(400);
    expect((await post({ kind: "window-error", message: "" })).status).toBe(400);
    expect((await post("just a string")).status).toBe(400);
    expect((await post(null)).status).toBe(400);
    const line = await readFile(
      join(root, ".inkos", "diagnostics", "renderer.log"),
      "utf-8",
    ).catch(() => null);
    expect(line).toBeNull();
  });

  it("长字段按 8000 截断（含省略号）", async () => {
    const response = await post({
      kind: "window-error",
      message: "x".repeat(RENDERER_DIAG_FIELD_MAX_CHARS + 100),
    });
    expect(response.status).toBe(200);
    const line = await readFile(
      join(root, ".inkos", "diagnostics", "renderer.log"),
      "utf-8",
    );
    const parsed = JSON.parse(line.trim()) as { message: string };
    expect(parsed.message.length).toBeLessThanOrEqual(RENDERER_DIAG_FIELD_MAX_CHARS + 1);
    expect(parsed.message.endsWith("…")).toBe(true);
  });

  it("ts 非法回落服务端时钟", () => {
    const projected = projectRendererDiagnosticReport({
      kind: "window-error",
      message: "m",
      ts: -5,
    });
    expect(projected).not.toBeNull();
    expect((projected as { ts: number }).ts).toBeGreaterThan(0);
    expect(
      projectRendererDiagnosticReport({ kind: "window-error", message: "m", ts: "bogus" }),
    ).not.toBeNull();
  });

  it("轮转：≥1 MiB 触发 renderer.log.1 单代保留", async () => {
    const { mkdir } = await import("node:fs/promises");
    const logPath = join(root, ".inkos", "diagnostics", "renderer.log");
    await mkdir(dirname(logPath), { recursive: true });
    await writeFile(logPath, "y".repeat(RENDERER_DIAG_LOG_MAX_BYTES), "utf-8");
    const projected = projectRendererDiagnosticReport({
      kind: "window-error",
      message: "after rotate",
    });
    expect(projected).not.toBeNull();
    await appendRendererDiagnosticLine(logPath, projected as NonNullable<typeof projected>);
    const rotated = await readFile(logPath + ".1", "utf-8");
    expect(rotated).toBe("y".repeat(RENDERER_DIAG_LOG_MAX_BYTES));
    const fresh = await readFile(logPath, "utf-8");
    expect(fresh).toContain("after rotate");
  });
});
