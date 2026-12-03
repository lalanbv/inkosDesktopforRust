import { once } from "node:events";
import { createServer, request as httpRequest, type IncomingMessage, type ServerResponse } from "node:http";
import { type AddressInfo } from "node:net";
import { expect, it } from "vitest";
import { fetchWithProxy } from "../utils/proxy-fetch.js";

// fork 1572/1573：回环目标恒旁路代理（本地推理端点不被代理守护进程降级窗口
// 全灭；Rust is_loopback_base_url 镜像同语义）。上游原测试以 127.0.0.1 为目标
// 断言「恒走代理」——与本仓回环旁路安全语义相抵触，且本仓 undici 已升 8
// （1573 号 Node 26 实证 6/7 ProxyAgent 全接口挂死）：8 对 http 目标不再建
// CONNECT 隧道，改走**绝对 URI 转发式**。改写为双面钉：
// ①非回环形态（IPv4-mapped，不落 isLoopbackTarget 任一分支）必经代理（绝对 URI）；
// ②回环目标（127.0.0.1）在代理拒连的情况下仍须直连成功。
it("delivers a non-loopback request through the configured HTTP proxy using this Node runtime", async () => {
  const origin = createServer((_req, res) => {
    res.writeHead(201, { "content-type": "application/json" });
    res.end(JSON.stringify({ accepted: true }));
  });
  const proxy = createServer((req: IncomingMessage, res: ServerResponse) => {
    destinations.push(req.url!);
    const target = new URL(req.url!);
    const fwd = httpRequest(
      { hostname: target.hostname.replace(/^\[|\]$/g, ""), port: target.port, path: target.pathname + target.search, method: req.method, headers: req.headers },
      (up) => {
        res.writeHead(up.statusCode ?? 502, up.headers);
        up.pipe(res);
      },
    );
    fwd.on("error", () => { res.writeHead(502); res.end(); });
    req.pipe(fwd);
  });
  const destinations: string[] = [];
  try {
    origin.listen(0, "127.0.0.1");
    await once(origin, "listening");
    const port = (origin.address() as AddressInfo).port;
    proxy.listen(0, "127.0.0.1");
    await once(proxy, "listening");
    const proxyPort = (proxy.address() as AddressInfo).port;
    const response = await fetchWithProxy(`http://[::ffff:127.0.0.1]:${port}/test`, { method: "POST" }, `http://127.0.0.1:${proxyPort}`);
    // undici 8 将 IPv4-mapped 归一为十六进制压缩形（[::ffff:7f00:1]）。
    expect(destinations).toEqual([`http://[::ffff:7f00:1]:${port}/test`]);
    expect(response.status).toBe(201);
    expect(await response.json()).toEqual({ accepted: true });
  } finally {
    await Promise.all([proxy, origin].filter(server => server.listening).map(server =>
      new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()))));
  }
});

it("bypasses the proxy for loopback targets so local inference survives proxy outages", async () => {
  const origin = createServer((_req, res) => {
    res.writeHead(201, { "content-type": "application/json" });
    res.end(JSON.stringify({ accepted: true }));
  });
  // 代理监听即关闭：回环目标若被错误地送进代理，请求必失败——旁路语义下直连成功。
  const proxy = createServer();
  try {
    origin.listen(0, "127.0.0.1");
    await once(origin, "listening");
    const port = (origin.address() as AddressInfo).port;
    proxy.listen(0, "127.0.0.1");
    await once(proxy, "listening");
    const proxyPort = (proxy.address() as AddressInfo).port;
    proxy.close();
    await once(proxy, "close");
    const response = await fetchWithProxy(`http://127.0.0.1:${port}/test`, { method: "POST" }, `http://127.0.0.1:${proxyPort}`);
    expect(response.status).toBe(201);
    expect(await response.json()).toEqual({ accepted: true });
  } finally {
    await Promise.all([proxy, origin].filter(server => server.listening).map(server =>
      new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()))));
  }
});
