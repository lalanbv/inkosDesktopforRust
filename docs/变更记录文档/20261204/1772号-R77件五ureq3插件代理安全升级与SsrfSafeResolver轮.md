# 1772号：R77 件五——ureq 2→3 插件同步 HTTP 代理安全升级 + SsrfSafeResolver IP pinning + WHATWG URL 规范化防解析分歧

- **日期**：2026-12-04
- **轮号**：1772（`pnpm change-no` 三源核查定号，无并行会话冲突）
- **对标项**：v12/v14 R77 依赖升级窗口件五（紧承 1767 `axum 0.8`、1768 `rusqlite 0.43` + 三对去重、1769 `criterion 0.8` + `ts-rs 12`、1770 门禁闭环加固、1771 双 crate `reqwest 0.13` + `rustls/ring`）

## 一、交付摘要

1. **依赖升级与 TLS 栈统一**：
   - `src-tauri/Cargo.toml` 升级 `ureq = { version = "3", default-features = false, features = ["rustls", "gzip"] }`（收敛 `ureq 2.12.1 → 3.5.2`、`ureq-proto 0.7.1`、`utf8-zero 0.8.1`），沿用 `rustls 0.23.46` (`ring`)，零 `native-tls`、零 `aws-lc-rs`，`src-tauri` `cargo-audit` unmaintained 警告从 10 条降至 9 条；`engine-rs/Cargo.lock` 与 `pnpm-lock.yaml` 未动，`docs/THIRD_PARTY_LICENSES.md` 指纹保持新鲜（`check-licenses` 绿）。
2. **`src-tauri/src/plugin/host_api.rs` SSRF/IP-pinning/协议安全保真与加固**：
   - **Scheme 白名单 + WHATWG 规范化防解析分歧**：`ureq 3` 内部改用 `http::Uri` 而非 `url::Url`；在 `http_get` 发请求前用 `url::Url::parse(url)` 强制校验 `scheme == "http" || scheme == "https"`（显式拒绝 `ftp:`/`file:`/`gopher:` 等非 HTTP 协议），并把 WHATWG 规范化后的 `parsed_url.as_str()` 同时喂给 `check_network_domain`、`is_internal_ip` 与 `agent.get(canonical_url)`，从根上消除 `url::Url` 校验面与 `http::Uri` 连接面之间的任何解析器分歧；
   - **零额外堆分配 `SsrfSafeResolver`（IP pinning）**：实现 `ureq::unversioned::resolver::Resolver` 包裹 `DefaultResolver::default()`（保留原生超时与端口处理），对解析出的全部 `SocketAddr` 过滤内网/回环/私有/链路本地/保留 IP 并写入栈上 `ResolvedSocketAddrs`（`ArrayVec<SocketAddr, 16>`），全内网返回 `ureq::Error::Io(PermissionDenied)`，关闭 DNS rebinding / TOCTOU 窗口；
   - **显式防绕过配置与超时预算**：经 `ureq::Agent::with_parts(config, DefaultConnector::default(), SsrfSafeResolver::default())` 装配，`max_redirects(0)` 禁跟随 3xx、`proxy(None)` 禁 `ureq 3` 默认读 env 代理（防代理绕过 SSRF 或打向本机代理口）、`timeout_global(Some(30s))` 补齐插件请求有界预算（898 无界请求族收口）；响应体读取迁 `resp.into_body().into_reader().take(read_cap)` 与 `resp.headers().get("content-length")` 预分配保持一致。
3. **新增安全单测（+2）**：
   - `test_ureq3_ssrf_safe_resolver_rejects_internal_and_allows_public`：直接调用 `SsrfSafeResolver::resolve(&Uri, ...)` 锁定 6 类内网/回环/云元数据/IPv6 ULA 拒绝与公网 `https://8.8.8.8/` 放行；
   - `test_http_get_rejects_non_http_schemes`：锁定即使持 `"*"` 通配权限，`ftp://` / `file://` / `gopher://` 亦在权限层拒绝且不进入网络执行层。

## 二、必红变异验证与五关门禁终链

- **定向测试**：`plugin::host_api` 43/43 passed。
- **必红变异 2/2 全咬红并还原**（`M1M2_RC=101`）：
  - M1 摘除 `SsrfSafeResolver` 的 `!is_internal_ip_addr` 过滤 → `test_ureq3_ssrf_safe_resolver_rejects_internal_and_allows_public` 必红（放行 `http://127.0.0.1/`）；
  - M2 摘除 `http_get` 的 `http/https` scheme 白名单 → `test_http_get_rejects_non_http_schemes` 必红（`ftp://` 漏入执行层回 `ExecutionFailed` 而非 `PermissionDenied`）；
  - 双双还原后零残渣。
- **五关门禁终链 rc=0**：
  - `fmt:gate` rc=0（双 crate 0 漂移）
  - `clippy:gate` rc=0（双 crate 0 告警）
  - `cargo:ignored-sweep` rc=0（6 组全绿：lib 7/7、sync_watcher_io 3/3、e2e_updater 1/1、supervisor_integration 1/1、e2e_startup 2/2、e2e_secrets 9/9）
  - `INKOS_DUEL=1 cargo:testgate` rc=0：engine-rs **96 目标 2555 passed** · duel 真跑 **31/2 恰地板 31** · `schema-export` 2 passed · src-tauri **26 目标 618 passed**（+2）· 双锁 **0 漏洞**（注：首跑 `audit-rust` 对 `src-tauri` 联网 yanked 核验遭遇瞬态网络抖动超 600s，重跑一次顺畅通过）
  - `gate:ts` **二十一腿全绿** rc=0（含 `check-licenses`、`rust-bin`、三活体冒烟、`engine-contract-diff`、`work-alternation`、`route-parity`、`schema-parity`）
  - `commit-hygiene` 与 `U+FFFD` 扫描全净。

## 三、出口与下一号

- **R77 Rust 侧全部五个主依赖升级件收官**（1767 `axum 0.8` / 1768 `rusqlite 0.43` + 三对去重 / 1769 `criterion 0.8` + `ts-rs 12` / 1771 双 crate `reqwest 0.13` + `rustls/ring` / 1772 `ureq 3.5` + `SsrfSafeResolver`；另 1770 补齐主门禁闭环）。
- 后续待推进：前端依赖评估与升级（`zod v4` / `vite` 等）及待用户裁决/冒烟项（R59a/R64 批三/R74/R75/R76/R88/R98/R99）；下号自 **1773** 起（以收口实查为准）。
