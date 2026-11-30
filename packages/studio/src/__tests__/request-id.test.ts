import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createStudioServer } from "../api/server.js";

/**
 * R94 批二（1732 号）：X-Request-Id 请求关联号中间件（TS 腿；Rust
 * request_id_middleware 同语义镜像测试在 engine-rs server::tests）。
 * 生成/透传/非法回退/404 回显/异常日志行统一字段。透传裁决：非空且
 * ≤128 可见 ASCII 原样透传，否则生成 randomUUID（日志伪造注入面）。
 */
describe("X-Request-Id 中间件（R94 批二/1732 号）", () => {
  let root: string;
  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "r94-reqid-"));
  });
  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  const makeApp = () => createStudioServer({} as never, root);

  const diagnose = async (app: ReturnType<typeof createStudioServer>, headers: Record<string, string> = {}) => {
    return app.request("/api/v1/diagnostics/renderer", {
      method: "POST",
      headers: { "content-type": "application/json", ...headers },
      body: JSON.stringify({ kind: "window-error", message: "m" }),
    });
  };

  it("缺头 → 生成合法关联号并回显；200 正常面业务语义零变化", async () => {
    const response = await diagnose(makeApp());
    expect(response.status).toBe(200);
    const echoed = response.headers.get("x-request-id");
    expect(echoed).toBeTruthy();
    expect(echoed!.length).toBeGreaterThan(8);
    expect(/^[\x21-\x7e]+$/.test(echoed!)).toBe(true);
    expect(((await response.json()) as { ok: boolean }).ok).toBe(true);
  });

  it("合法头原样透传回显", async () => {
    const response = await diagnose(makeApp(), { "x-request-id": "trace-abc-123" });
    expect(response.headers.get("x-request-id")).toBe("trace-abc-123");
  });

  it("非法形态（含空格/超长）→ 生成新值 ≠ 传入值", async () => {
    const response = await diagnose(makeApp(), { "x-request-id": "bad id with spaces" });
    const echoed = response.headers.get("x-request-id");
    expect(echoed).not.toBe("bad id with spaces");
    expect(/^[\x21-\x7e]+$/.test(echoed!)).toBe(true);

    const long = "x".repeat(200);
    const response2 = await diagnose(makeApp(), { "x-request-id": long });
    expect(response2.headers.get("x-request-id")).not.toBe(long);
  });

  it("404 面也回显关联号（外层覆盖）", async () => {
    const app = makeApp();
    const response = await app.request("/api/v1/definitely-not-a-route", {
      headers: { "x-request-id": "lookup-me-404" },
    });
    expect(response.status).toBe(404);
    expect(response.headers.get("x-request-id")).toBe("lookup-me-404");
  });

  it("异常面记一行 warn：统一字段 component/requestId/method/path/status/durationMs", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      const app = makeApp();
      const response = await app.request("/api/v1/definitely-not-a-route", {
        headers: { "x-request-id": "log-line-42" },
      });
      expect(response.status).toBe(404);
      const call = warnSpy.mock.calls.find((args) => String(args[0]).includes("request failed"));
      expect(call).toBeTruthy();
      const fields = call![1] as {
        component: string;
        requestId: string;
        method: string;
        path: string;
        status: number;
        durationMs: number;
      };
      expect(fields.component).toBe("studio");
      expect(fields.requestId).toBe("log-line-42");
      expect(fields.method).toBe("GET");
      expect(fields.path).toBe("/api/v1/definitely-not-a-route");
      expect(fields.status).toBe(404);
      expect(fields.durationMs).toBeTypeOf("number");
      expect(fields.durationMs).toBeGreaterThanOrEqual(0);
    } finally {
      warnSpy.mockRestore();
    }
  });

  it("成功面不记访问日志（轮询噪声防线）", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      await diagnose(makeApp());
      const requestFailedCalls = warnSpy.mock.calls.filter((args) =>
        String(args[0]).includes("request failed"),
      );
      expect(requestFailedCalls).toHaveLength(0);
    } finally {
      warnSpy.mockRestore();
    }
  });
});
