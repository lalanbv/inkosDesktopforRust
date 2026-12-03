//! 静态前端面（124 号）——TS sidecar `startStudioServer` 静态服务的 Rust 对应物。
//!
//! TS 语义（server.ts L6820-6857）逐字对齐：
//! - `GET /assets/*`：`staticDir + 请求路径` 读文件；扩展名映射 content-type
//!   （js/css/svg/png/ico/json，其余 `application/octet-stream`）；读失败 404。
//! - SPA 回退：`GET *` 非 `/api/v1/` 路径 → index.html（**mtime 校验缓存**：
//!   每请求一次 `stat`，文件变化才重读——445 号备案修复，重建 dist 无需重启
//!   引擎；index 缺失走 404 分支，事后补建也会被拾取）；`/api/v1/*` 一律 404
//!   （不吞 API 未知路由）。
//!
//! 差异防护：路径分量含 `..` 直接 404（Rust 侧安全加固，TS 端 URL 解析已归一
//! 的等价面）；asset 路径 percent 解码后落盘。
//!
//! 装配：`with_static_face(router, Some(dir))` 合并到既有全量路由——bin 经
//! `INKOS_STATIC_DIR` 注入；未设/目录缺失为纯 API 服务（Tauri 壳内嵌前端场景）。

use std::path::PathBuf;
use std::time::SystemTime;

use axum::extract::State;
use axum::http::{header, StatusCode, Uri};
use axum::response::{IntoResponse, Response};
use axum::routing::get;
use axum::Router;

use crate::server::sse::BroadcastHub;
use crate::server::{write_next_route::WriteNextRuntime, AppState};

/// 静态面共享态：目录 + index.html mtime 校验缓存（445 号备案修复）。
///
/// 缓存体仍为 [`Bytes`](axum::body::Bytes)（170 号 W-B1）：命中路径零拷贝
/// 引用计数克隆；未命中（启动首次/文件变化）才 `fs::read` 重读。每请求一次
/// `stat` 换取「重建 dist 无需重启引擎」的热加载语义。
struct StaticFace {
    dir: PathBuf,
    index: std::sync::RwLock<CachedIndex>,
}

struct CachedIndex {
    mtime: Option<SystemTime>,
    body: Option<axum::body::Bytes>,
}

/// 给全量路由挂静态前端面。
///
/// `static_dir` 为 None 时原样返回（纯 API 模式）。目录存在但无 index.html
/// 时仍注册 `/assets/*` 与回退（回退走 404 分支）——与 TS「assets 路由无条件
/// 注册、index 缺失不注册回退」的可观察差异仅为未知 GET 路径 404，行为等价。
pub fn with_static_face(router: Router, static_dir: Option<PathBuf>) -> Router {
    let Some(dir) = static_dir else {
        return router;
    };
    let index_path = dir.join("index.html");
    let mtime = std::fs::metadata(&index_path)
        .ok()
        .and_then(|m| m.modified().ok());
    let body = std::fs::read(&index_path).ok().map(axum::body::Bytes::from);
    let face = std::sync::Arc::new(StaticFace {
        dir,
        index: std::sync::RwLock::new(CachedIndex { mtime, body }),
    });
    let static_router: Router = Router::new()
        .route("/assets/{*path}", get(serve_asset))
        .fallback(spa_fallback)
        .with_state(face);
    router.merge(static_router)
}

/// TS contentTypes 映射（server.ts L6832-6838）逐字。
fn asset_content_type(file_name: &str) -> &'static str {
    let extension = file_name.rsplit('.').next().unwrap_or_default();
    match extension {
        "js" => "application/javascript",
        "css" => "text/css",
        "svg" => "image/svg+xml",
        "png" => "image/png",
        "ico" => "image/x-icon",
        "json" => "application/json",
        _ => "application/octet-stream",
    }
}

async fn serve_asset(
    State(face): State<std::sync::Arc<StaticFace>>,
    axum::extract::Path(path): axum::extract::Path<String>,
) -> Response {
    let decoded = percent_encoding::percent_decode_str(&path).decode_utf8_lossy();
    if decoded.split('/').any(|segment| segment == "..") {
        return (StatusCode::NOT_FOUND, "404 Not Found").into_response();
    }
    // TS joinPath(staticDir, "/assets/<path>")：wild 段落回 assets/ 子目录。
    let file = face.dir.join("assets").join(decoded.as_ref());
    match tokio::fs::read(&file).await {
        Ok(bytes) => {
            let name = file
                .file_name()
                .and_then(|name| name.to_str())
                .unwrap_or_default();
            (
                StatusCode::OK,
                [
                    (header::CONTENT_TYPE, asset_content_type(name)),
                    (header::X_CONTENT_TYPE_OPTIONS, "nosniff"),
                    (header::REFERRER_POLICY, "no-referrer"),
                    (header::X_FRAME_OPTIONS, "DENY"),
                ],
                bytes,
            )
                .into_response()
        }
        Err(_) => (StatusCode::NOT_FOUND, "404 Not Found").into_response(),
    }
}

impl StaticFace {
    /// index.html 当前体（mtime 校验：未变化走缓存克隆，变化则重读）。
    fn index_body(&self) -> Option<axum::body::Bytes> {
        let index_path = self.dir.join("index.html");
        let mtime = std::fs::metadata(&index_path)
            .ok()
            .and_then(|m| m.modified().ok());
        {
            let cached = self
                .index
                .read()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            if cached.mtime == mtime {
                return cached.body.clone();
            }
        }
        let body = std::fs::read(&index_path).ok().map(axum::body::Bytes::from);
        let mut cached = self
            .index
            .write()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if cached.mtime != mtime {
            *cached = CachedIndex {
                mtime,
                body: body.clone(),
            };
        }
        cached.body.clone()
    }
}

async fn spa_fallback(
    State(face): State<std::sync::Arc<StaticFace>>,
    method: axum::http::Method,
    uri: Uri,
) -> Response {
    // TS app.get("*")：非 GET 不落入回退（Hono 404）。
    if method != axum::http::Method::GET && method != axum::http::Method::HEAD {
        return (StatusCode::NOT_FOUND, "404 Not Found").into_response();
    }
    // TS 回退内显式排除 API 前缀（server.ts L6853）。
    if uri.path().starts_with("/api/v1/") {
        return (StatusCode::NOT_FOUND, "404 Not Found").into_response();
    }
    match face.index_body() {
        Some(html) => (
            StatusCode::OK,
            [
                (header::CONTENT_TYPE, "text/html; charset=utf-8"),
                (header::X_CONTENT_TYPE_OPTIONS, "nosniff"),
                (header::REFERRER_POLICY, "no-referrer"),
                (header::X_FRAME_OPTIONS, "DENY"),
                // 469 号：index.html 禁缓存——SPA 入口陈旧会让整站跑旧 bundle
                //（445 no-store 只盖 /api/v1；assets 为内容寻址可长缓存）。
                (header::CACHE_CONTROL, "no-store"),
            ],
            // Bytes 克隆 = 引用计数递增（170 号 W-B1：替代 Vec 整页 memcpy）。
            html,
        )
            .into_response(),
        None => (StatusCode::NOT_FOUND, "404 Not Found").into_response(),
    }
}

/// 生产装配出口（bin 唯一调用点）——层序由内到外固定为：
///
/// `books 域全量路由` → `静态前端面` → `CORS` → `回环守卫` → `请求关联号`。
///
/// - 关联号必须在**最后**挂（axum `Router::layer` 只覆盖调用时已存在的路由，
///   且挂在守卫之外才罩得住守卫 403 拒收面）——1737 号勘误 1732：此前挂在
///   base `router()` 上，生产组合里 books 域/未路由 404/守卫 403 全部无关联号。
/// - 守卫/CORS 自此归入本函数（bin 只读 env 组装配置传入）——生产层序成为
///   可直接单测的库函数（测试按与 bin 相同的调用构造）。`guard` 由调用方
///   给值，库函数不读 env。
pub fn router_books_with_static(
    state: AppState,
    hub: std::sync::Arc<BroadcastHub>,
    write_next: WriteNextRuntime,
    audit: crate::server::audit_route::AuditRuntime,
    books: crate::server::books_routes::BooksRuntime,
    static_dir: Option<PathBuf>,
    guard: crate::server::loopback_guard::LoopbackGuardConfig,
) -> Router {
    use crate::server::loopback_guard::with_loopback_guard;

    let app = with_static_face(
        super::books_domain_router(state, hub, write_next, audit, books),
        static_dir,
    );
    // CORS（125 号引入，173 号 W-A4a 收紧为回环 Origin 反射）：跨源前端
    // （vite dev server / 浏览器直连）经 API base 的场景；在最终组合路由
    // （含静态面）之上一次性施加。
    let app = app.layer(crate::server::sidecar_cors_layer());
    // 回环守卫（170 号 W-A1）：后加的 layer 在外——请求先过守卫再过 CORS，
    // 远端 Origin / DNS rebinding Host 在 CORS 放大面之前被 403 短路。
    // `router_books` 本身不挂（duel/单测零扰动）。
    let guarded = with_loopback_guard(app, guard);
    super::with_request_id(guarded)
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::body::Body;
    use axum::http::Request;
    use tower::ServiceExt;

    fn base_router() -> Router {
        crate::server::router(AppState {
            version: "test".into(),
        })
    }

    fn dist() -> tempfile::TempDir {
        let dir = tempfile::tempdir().unwrap();
        std::fs::create_dir_all(dir.path().join("assets")).unwrap();
        std::fs::write(
            dir.path().join("index.html"),
            "<!doctype html><title>t</title>",
        )
        .unwrap();
        std::fs::write(dir.path().join("assets").join("app.js"), b"console.log(1)").unwrap();
        std::fs::write(dir.path().join("assets").join("style.css"), b"body{}").unwrap();
        std::fs::write(dir.path().join("assets").join("logo.svg"), b"<svg/>").unwrap();
        std::fs::write(dir.path().join("assets").join("data.bin"), b"\x00\x01").unwrap();
        dir
    }

    async fn response_parts(
        app: &mut Router,
        method: &axum::http::Method,
        uri: &str,
    ) -> (u16, Option<String>, Vec<u8>) {
        let response = app
            .clone()
            .oneshot(
                Request::builder()
                    .method(method.clone())
                    .uri(uri)
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        let status = response.status().as_u16();
        let content_type = response
            .headers()
            .get(header::CONTENT_TYPE)
            .and_then(|value| value.to_str().ok())
            .map(String::from);
        let bytes = axum::body::to_bytes(response.into_body(), usize::MAX)
            .await
            .unwrap()
            .to_vec();
        (status, content_type, bytes)
    }

    #[tokio::test]
    async fn assets_content_type_map_matches_ts() {
        let dir = dist();
        let mut app = with_static_face(base_router(), Some(dir.path().to_path_buf()));
        for (name, expected) in [
            ("app.js", "application/javascript"),
            ("style.css", "text/css"),
            ("logo.svg", "image/svg+xml"),
            ("data.bin", "application/octet-stream"),
        ] {
            let (status, content_type, bytes) = response_parts(
                &mut app,
                &axum::http::Method::GET,
                &format!("/assets/{name}"),
            )
            .await;
            assert_eq!(status, 200, "{name}");
            assert_eq!(content_type.as_deref(), Some(expected), "{name}");
            assert!(!bytes.is_empty(), "{name}");
        }
    }

    #[tokio::test]
    async fn missing_asset_is_404() {
        let dir = dist();
        let mut app = with_static_face(base_router(), Some(dir.path().to_path_buf()));
        let (status, _, _) =
            response_parts(&mut app, &axum::http::Method::GET, "/assets/missing.js").await;
        assert_eq!(status, 404);
    }

    #[tokio::test]
    async fn traversal_is_rejected() {
        let dir = dist();
        let mut app = with_static_face(base_router(), Some(dir.path().to_path_buf()));
        let (status, _, _) = response_parts(
            &mut app,
            &axum::http::Method::GET,
            "/assets/..%2F..%2Fsecrets.json",
        )
        .await;
        assert_eq!(status, 404);
    }

    #[tokio::test]
    async fn spa_fallback_serves_index_for_non_api_get() {
        let dir = dist();
        let mut app = with_static_face(base_router(), Some(dir.path().to_path_buf()));
        for uri in ["/", "/editor/chapter/2"] {
            let (status, content_type, bytes) =
                response_parts(&mut app, &axum::http::Method::GET, uri).await;
            assert_eq!(status, 200, "{uri}");
            assert_eq!(content_type.as_deref(), Some("text/html; charset=utf-8"));
            assert_eq!(bytes, b"<!doctype html><title>t</title>");
        }
    }

    #[tokio::test]
    async fn api_paths_fall_through_to_404_not_index() {
        let dir = dist();
        let mut app = with_static_face(base_router(), Some(dir.path().to_path_buf()));
        let (status, _, bytes) =
            response_parts(&mut app, &axum::http::Method::GET, "/api/v1/nonexistent").await;
        assert_eq!(status, 404);
        assert_ne!(bytes, b"<!doctype html><title>t</title>");
        // 已注册 API 路由不受回退干扰。
        let (status, _, _) =
            response_parts(&mut app, &axum::http::Method::GET, "/api/v1/health").await;
        assert_eq!(status, 200);
    }

    #[tokio::test]
    async fn non_get_fallback_is_404() {
        let dir = dist();
        let mut app = with_static_face(base_router(), Some(dir.path().to_path_buf()));
        let (status, _, _) =
            response_parts(&mut app, &axum::http::Method::POST, "/some/route").await;
        assert_eq!(status, 404);
    }

    #[tokio::test]
    async fn none_dir_keeps_router_pure_api() {
        let mut app = with_static_face(base_router(), None);
        let (status, _, _) = response_parts(&mut app, &axum::http::Method::GET, "/").await;
        assert_eq!(status, 404);
    }

    #[tokio::test]
    async fn missing_index_still_serves_assets() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::create_dir_all(dir.path().join("assets")).unwrap();
        std::fs::write(dir.path().join("assets").join("app.js"), b"x").unwrap();
        let mut app = with_static_face(base_router(), Some(dir.path().to_path_buf()));
        let (status, _, _) =
            response_parts(&mut app, &axum::http::Method::GET, "/assets/app.js").await;
        assert_eq!(status, 200);
        let (status, _, _) = response_parts(&mut app, &axum::http::Method::GET, "/").await;
        assert_eq!(status, 404);
    }

    /// 445 号备案修复：重建 dist（index.html 变化）后无需重启引擎——
    /// SPA 回退按 mtime 校验重读，热加载生效。
    #[tokio::test]
    async fn index_hot_reload_picks_up_rewrite_without_restart() {
        let dir = dist();
        let mut app = with_static_face(base_router(), Some(dir.path().to_path_buf()));
        let (status, _, body) = response_parts(&mut app, &axum::http::Method::GET, "/").await;
        assert_eq!(status, 200);
        assert_eq!(body, b"<!doctype html><title>t</title>".to_vec());

        std::fs::write(
            dir.path().join("index.html"),
            "<!doctype html><title>t2</title>",
        )
        .unwrap();
        let (status, _, body) = response_parts(&mut app, &axum::http::Method::GET, "/").await;
        assert_eq!(status, 200);
        assert_eq!(body, b"<!doctype html><title>t2</title>".to_vec());
    }

    /// 445 号改进面：启动时 index 缺失走 404，事后补建也会被拾取（旧实现
    /// 永久 404）。
    #[tokio::test]
    async fn late_created_index_is_picked_up() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::create_dir_all(dir.path().join("assets")).unwrap();
        let mut app = with_static_face(base_router(), Some(dir.path().to_path_buf()));
        let (status, _, _) = response_parts(&mut app, &axum::http::Method::GET, "/").await;
        assert_eq!(status, 404);

        std::fs::write(
            dir.path().join("index.html"),
            "<!doctype html><title>late</title>",
        )
        .unwrap();
        let (status, _, body) = response_parts(&mut app, &axum::http::Method::GET, "/").await;
        assert_eq!(status, 200);
        assert_eq!(body, b"<!doctype html><title>late</title>".to_vec());
    }

    /// 170 号 W-A3：静态面（assets + SPA 回退）三安全头；API 面不加（契约不扰动）。
    #[tokio::test]
    async fn static_face_carries_security_headers() {
        let dir = dist();
        let app = with_static_face(base_router(), Some(dir.path().to_path_buf()));

        for uri in ["/assets/app.js", "/", "/editor/chapter/2"] {
            let response = app
                .clone()
                .oneshot(Request::builder().uri(uri).body(Body::empty()).unwrap())
                .await
                .unwrap();
            assert_eq!(response.status().as_u16(), 200, "{uri}");
            assert_eq!(
                response
                    .headers()
                    .get(header::X_CONTENT_TYPE_OPTIONS)
                    .and_then(|v| v.to_str().ok()),
                Some("nosniff"),
                "{uri}"
            );
            assert_eq!(
                response
                    .headers()
                    .get(header::REFERRER_POLICY)
                    .and_then(|v| v.to_str().ok()),
                Some("no-referrer"),
                "{uri}"
            );
            assert_eq!(
                response
                    .headers()
                    .get(header::X_FRAME_OPTIONS)
                    .and_then(|v| v.to_str().ok()),
                Some("DENY"),
                "{uri}"
            );
        }
        // API 面对照：健康端点不带静态面安全头（保持既有契约响应面）。
        let response = app
            .oneshot(
                Request::builder()
                    .uri("/api/v1/health")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(response.status().as_u16(), 200);
        assert!(response.headers().get(header::X_FRAME_OPTIONS).is_none());
    }
    /// 469 号：SPA 入口 index.html 带 no-store——防浏览器缓存旧入口导致整站
    /// 跑旧 bundle（assets 内容寻址可长缓存，不受影响）。
    #[tokio::test]
    async fn spa_fallback_index_carries_no_store() {
        let dir = dist();
        let app = with_static_face(base_router(), Some(dir.path().to_path_buf()));
        let response = app
            .oneshot(Request::builder().uri("/").body(Body::empty()).unwrap())
            .await
            .unwrap();
        assert_eq!(response.status().as_u16(), 200);
        assert_eq!(
            response
                .headers()
                .get(header::CACHE_CONTROL)
                .and_then(|v| v.to_str().ok()),
            Some("no-store")
        );
    }
}
