//! R92（1724 号）：Rust 腿密钥与错误面脱敏哨兵测试。
//!
//! 沿用 `INKOS_TEST_LLM_KEY` env 注入 + `test-key-` 回退惯例，验证：
//! ① Gemini 封面（普通路径）请求走 `x-goog-api-key` 请求头、URL 不含 `?key=` 或哨兵值；
//! ② 封面 / 嵌入 / 流式客户端在网关 500 回显密钥或连接断开时错误串绝不含哨兵值；
//! ③ `diag_log`（文本与 JSON 双格式）与 `log_file` 落盘日志行绝不含密钥值且 JSON 保持合法；
//! ④ 静态守卫：`cover.rs` 生产代码中不再出现 `:generateContent?key=`。

use std::io::Write;
use std::sync::{Arc, Mutex};

use inkos_engine::llm::cover::{generate_image_from_prompt, CoverApi, CoverGenerationRequest};
use inkos_engine::llm::streaming_client::StreamError;
use inkos_engine::utils::diag_log::{RollingFileWriter, RollingPolicy};
use inkos_engine::utils::log_file::append_log_event_checked;
use inkos_engine::utils::semantic_retrieval::{embed_batch, EmbeddingConfig, EmbeddingProvider};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpListener;

fn sentinel_key() -> String {
    std::env::var("INKOS_TEST_LLM_KEY")
        .ok()
        .map(|s| s.trim().to_string())
        .filter(|s| s.len() >= 6)
        .unwrap_or_else(|| "test-key-r92-sentinel-9f8e7d6c".to_string())
}

#[tokio::test]
async fn gemini_cover_uses_header_and_redacts_errors() {
    let sentinel = sentinel_key();
    let captured = Arc::new(Mutex::new(String::new()));
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();

    let captured_srv = Arc::clone(&captured);
    let sentinel_srv = sentinel.clone();
    let server = tokio::spawn(async move {
        let (mut socket, _) = listener.accept().await.unwrap();
        let mut buf = vec![0u8; 8192];
        let n = socket.read(&mut buf).await.unwrap_or(0);
        *captured_srv.lock().unwrap() = String::from_utf8_lossy(&buf[..n]).into_owned();
        let body = format!(
            r#"{{"error":"gateway echoed ?key={s} and Bearer {s} and raw {s}"}}"#,
            s = sentinel_srv
        );
        let resp = format!(
            "HTTP/1.1 500 Internal Server Error\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
            body.len(),
            body
        );
        let _ = socket.write_all(resp.as_bytes()).await;
    });

    let request = CoverGenerationRequest {
        api: CoverApi::Gemini,
        base_url: format!("http://{addr}"),
        endpoint: None,
        model: "gemini-3.1-flash-image-preview".to_string(),
        api_key: sentinel.clone(),
    };
    let err = generate_image_from_prompt(&request, "ink wash landscape", "1024x1024")
        .await
        .expect_err("500 must return Err");
    server.await.unwrap();

    let raw_req = captured.lock().unwrap().clone();
    let first_line = raw_req.lines().next().unwrap_or("");
    assert!(
        first_line.starts_with("POST /models/gemini-3.1-flash-image-preview:generateContent "),
        "unexpected request line: {first_line}"
    );
    assert!(!first_line.contains("?key="), "URL must not carry ?key=");
    assert!(!first_line.contains(&sentinel), "URL must not carry key");
    let lower = raw_req.to_ascii_lowercase();
    assert!(
        lower.contains(&format!(
            "x-goog-api-key: {}",
            sentinel.to_ascii_lowercase()
        )),
        "x-goog-api-key header missing in request:\n{raw_req}"
    );
    assert!(err.contains("HTTP 500"), "{err}");
    assert!(err.contains("[REDACTED]"), "{err}");
    assert!(!err.contains(&sentinel), "error leaked sentinel: {err}");
}

#[tokio::test]
async fn embedding_client_redacts_upstream_error_echo() {
    let sentinel = sentinel_key();
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();

    let sentinel_srv = sentinel.clone();
    let server = tokio::spawn(async move {
        let (mut socket, _) = listener.accept().await.unwrap();
        let mut buf = vec![0u8; 4096];
        let _ = socket.read(&mut buf).await;
        let body = format!("upstream rejected Bearer {sentinel_srv} raw={sentinel_srv}");
        let resp = format!(
            "HTTP/1.1 500 Internal Server Error\r\nContent-Type: text/plain\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
            body.len(),
            body
        );
        let _ = socket.write_all(resp.as_bytes()).await;
    });

    let cfg = EmbeddingConfig {
        provider: EmbeddingProvider::OpenAICompatible,
        base_url: format!("http://{addr}"),
        model: "text-embedding-3-small".to_string(),
        api_key_env: None,
        timeout_ms: Some(5000),
    };
    let err = embed_batch(&cfg, &["测试段落".to_string()], Some(&sentinel))
        .await
        .expect_err("500 must return Err");
    server.await.unwrap();

    assert!(err.contains("HTTP 500"), "{err}");
    assert!(err.contains("[REDACTED]"), "{err}");
    assert!(
        !err.contains(&sentinel),
        "embedding error leaked sentinel: {err}"
    );
}

#[test]
fn stream_error_display_redacts_secrets() {
    let sentinel = sentinel_key();
    let err = StreamError::BadStatus {
        code: 500,
        body: format!("gateway echoed ?key={sentinel} Authorization: Bearer {sentinel}"),
        retry_after_ms: None,
    };
    let text = err.to_string();
    assert!(text.contains("[REDACTED]"), "{text}");
    assert!(
        !text.contains(&sentinel),
        "StreamError leaked sentinel: {text}"
    );
}

#[test]
fn diag_log_and_log_file_redact_secrets_in_text_and_json() {
    let sentinel = sentinel_key();
    let dir = tempfile::tempdir().unwrap();

    // 1. diag_log RollingFileWriter（文本 + JSON 双形态）
    let mut writer = RollingFileWriter::new(
        dir.path().join("diag"),
        RollingPolicy {
            max_file_bytes: 1024 * 1024,
            retain_days: 7,
        },
    );
    let text_line = format!(
        "2026-11-30T00:00:00Z ERROR POST /models/x?key={sentinel} x-goog-api-key: {sentinel} Bearer {sentinel}\n"
    );
    let json_line = format!(
        r#"{{"level":"ERROR","msg":"failed ?api_key={sentinel} Bearer {sentinel}","header":"x-goog-api-key: {sentinel}"}}"#
    ) + "\n";
    writer.write_all(text_line.as_bytes()).unwrap();
    writer.write_all(json_line.as_bytes()).unwrap();
    writer.flush().unwrap();

    let diag_files: Vec<_> = std::fs::read_dir(dir.path().join("diag"))
        .unwrap()
        .map(|e| e.unwrap().path())
        .collect();
    assert_eq!(diag_files.len(), 1);
    let content = std::fs::read_to_string(&diag_files[0]).unwrap();
    assert!(content.contains("[REDACTED]"), "{content}");
    assert!(
        !content.contains(&sentinel),
        "diag_log leaked sentinel: {content}"
    );
    // JSON 行脱敏后依然是合法 JSON
    let second_line = content.lines().nth(1).expect("json line");
    let parsed: serde_json::Value = serde_json::from_str(second_line).expect("valid json");
    assert!(!parsed.to_string().contains(&sentinel));

    // 2. inkos.log 任务通道
    append_log_event_checked(
        dir.path(),
        "error",
        "r92",
        &format!("cover failed ?key={sentinel} Bearer {sentinel}"),
    )
    .unwrap();
    let task_log = std::fs::read_to_string(dir.path().join("inkos.log")).unwrap();
    assert!(task_log.contains("[REDACTED]"), "{task_log}");
    assert!(
        !task_log.contains(&sentinel),
        "inkos.log leaked sentinel: {task_log}"
    );
}

#[test]
fn static_guard_cover_rs_has_no_query_key_url() {
    let cover_src = include_str!("../src/llm/cover.rs");
    assert!(
        !cover_src.contains(":generateContent?key="),
        "cover.rs must not put Gemini API key in query string"
    );
    assert!(cover_src.contains("x-goog-api-key"));
}
