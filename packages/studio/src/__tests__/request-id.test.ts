import { mkdtemp, rm } from "node:fs/promises";
import { once } from "node:events";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AddressInfo } from "node:net";
import type { ServerType } from "@hono/node-server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { serve } from "@hono/node-server";
import { createStudioServer } from "../api/server.js";

/**
 * R94 批二（1732 号）：X-Request-Id 请求关联号中间件（TS 腿；Rust
 * request_id_middleware 同语义镜像测试在 engine-rs server::tests）。
 * 生成/透传/非法回退/404 回显/异常日志行统一字段。透传裁决：非空且
 * ≤128 可见 ASCII 原样透传，否则生成 randomUUID（日志伪造注入面）。
 *
 * 1737 号补强：`app.request` 只锁 dispatch 层语义——1455/1456 定案的坑正是
 * 「app.request 绿而真 HTTP 丢头」（@hono/node-server 的 Response2 与 Hono
 * `set res` 回写叠加）。故另起**真 socket** 组：JSON 端点 / 404 / 守卫 403 /
 * SSE（helper 自设头=独立轴）全矩阵锁活体面。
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

  it("异常面记一行 warn：单行 JSON，统一字段 component/requestId/method/path/status/durationMs", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      const app = makeApp();
      const response = await app.request("/api/v1/definitely-not-a-route", {
        headers: { "x-request-id": "log-line-42" },
      });
      expect(response.status).toBe(404);
      const call = warnSpy.mock.calls.find((args) => String(args[0]).includes("request failed"));
      expect(call).toBeTruthy();
      expect(call).toHaveLength(1);
      const line = String(call![0]);
      // 1737 号：单行——按关联号 grep 时 status/path 与 requestId 同行可见。
      expect(line.split("\n")).toHaveLength(1);
      expect(line.startsWith("[studio] request failed ")).toBe(true);
      const fields = JSON.parse(line.slice("[studio] request failed ".length)) as {
        component: string;
        requestId: string;
        method: string;
        path: string;
        status: number;
        durationMs: number;
      };
      expect(Object.keys(fields).sort()).toEqual(
        ["component", "durationMs", "method", "path", "requestId", "status"].sort(),
      );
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

/** 真 socket 组：`serve({ fetch: app.fetch })` 与 startStudioServer 同装配。 */
describe("X-Request-Id 中间件——真 @hono/node-server socket（1737 号活体轴）", () => {
  let root: string;
  let server: ServerType | undefined;
  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "r94-reqid-live-"));
  });
  afterEach(async () => {
    const live = server;
    server = undefined;
    if (live) {
      // 先断连接再关监听：SSE 长连接会让 close() 永远等不到（ServerType
      // 联合里的 Http2Server 成员没有 closeAllConnections，按成员判型）。
      if ("closeAllConnections" in live) live.closeAllConnections();
      await new Promise<void>((resolve) => live.close(() => resolve()));
    }
    await rm(root, { recursive: true, force: true });
  });

  const startLive = async (): Promise<string> => {
    const app = createStudioServer({} as never, root);
    // 局部常量持句柄：对外层可变 `server` 赋值后跨 await，TS 不保留收窄。
    const live = serve({ fetch: app.fetch, port: 0, hostname: "127.0.0.1" });
    server = live;
    await once(live, "listening");
    const { port } = live.address() as AddressInfo;
    return `http://127.0.0.1:${port}`;
  };

  it("JSON 端点：透传 / 生成 回显，响应体与 no-store 头经外层重建后完好", async () => {
    const base = await startLive();
    const body = JSON.stringify({ kind: "window-error", message: "live" });
    const passed = await fetch(`${base}/api/v1/diagnostics/renderer`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-request-id": "live-trace-1" },
      body,
    });
    expect(passed.status).toBe(200);
    expect(passed.headers.get("x-request-id")).toBe("live-trace-1");
    expect(passed.headers.get("cache-control")).toBe("no-store");
    expect(await passed.json()).toEqual({ ok: true });

    const generated = await fetch(`${base}/api/v1/diagnostics/renderer`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body,
    });
    const echoed = generated.headers.get("x-request-id") ?? "";
    expect(echoed.length).toBeGreaterThan(8);
    expect(/^[\x21-\x7e]+$/.test(echoed)).toBe(true);
    expect(await generated.json()).toEqual({ ok: true });
  });

  it("404 与回环守卫 403 拒收面同样回显（关联号在守卫之外）", async () => {
    const base = await startLive();
    const notFound = await fetch(`${base}/api/v1/definitely-not-a-route`, {
      headers: { "x-request-id": "live-404" },
    });
    expect(notFound.status).toBe(404);
    expect(notFound.headers.get("x-request-id")).toBe("live-404");

    const forbidden = await fetch(`${base}/api/v1/project`, {
      headers: { origin: "http://evil.example", "x-request-id": "live-403" },
    });
    expect(forbidden.status).toBe(403);
    expect(forbidden.headers.get("x-request-id")).toBe("live-403");
  });

  it("带回环 Origin（浏览器 POST 真实形态）：cors 中间件在场时四类端点全部回显", async () => {
    // 1455 定案坑族=「cors 中间件 before-next 的 c.res getter 副作用」——
    // 浏览器同源 POST / 跨口 dev server 请求都带 Origin，是生产的真实形态。
    const base = await startLive();
    const origin = "http://127.0.0.1:5173";
    const body = JSON.stringify({ kind: "window-error", message: "with-origin" });

    const json = await fetch(`${base}/api/v1/diagnostics/renderer`, {
      method: "POST",
      headers: {
        origin,
        "content-type": "application/json",
        "x-request-id": "origin-json",
      },
      body,
    });
    expect(json.status).toBe(200);
    expect(json.headers.get("x-request-id")).toBe("origin-json");
    expect(json.headers.get("access-control-allow-origin")).toBe(origin);
    expect(await json.json()).toEqual({ ok: true });

    const notFound = await fetch(`${base}/api/v1/definitely-not-a-route`, {
      headers: { origin, "x-request-id": "origin-404" },
    });
    expect(notFound.status).toBe(404);
    expect(notFound.headers.get("x-request-id")).toBe("origin-404");

    // 成功面 GET：选不依赖项目配置字段的读端点（夹具配置为空对象）。
    const books = await fetch(`${base}/api/v1/books`, {
      headers: { origin, "x-request-id": "origin-get" },
    });
    expect(books.status).toBe(200);
    expect(books.headers.get("x-request-id")).toBe("origin-get");
    expect(books.headers.get("access-control-allow-origin")).toBe(origin);

    const events = await fetch(`${base}/api/v1/events`, {
      headers: { origin, "x-request-id": "origin-sse" },
    });
    expect(events.status).toBe(200);
    expect(events.headers.get("x-request-id")).toBe("origin-sse");
    expect(events.headers.get("cache-control")).toBe("no-store");
    await events.body?.cancel().catch(() => undefined);
  });

  it("SSE 端点（helper 自设头轴）：回显关联号、保留 text/event-stream 与 no-store、流照常出事件", async () => {
    const base = await startLive();
    const response = await fetch(`${base}/api/v1/events`, {
      headers: { "x-request-id": "live-sse-1" },
    });
    expect(response.status).toBe(200);
    expect(response.headers.get("x-request-id")).toBe("live-sse-1");
    expect(response.headers.get("content-type")).toContain("text/event-stream");
    // 1456 不变量：外层重建不得把 SSE 的 no-store 盖回 no-cache。
    expect(response.headers.get("cache-control")).toBe("no-store");
    const reader = response.body!.getReader();
    const decoder = new TextDecoder();
    let text = "";
    while (!text.includes("event: ping")) {
      const { value, done } = await reader.read();
      if (done) break;
      text += decoder.decode(value, { stream: true });
    }
    expect(text).toContain("event: ping");
    await reader.cancel().catch(() => undefined);
  });
});
