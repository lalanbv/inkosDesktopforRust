//! 1581 号红路活体：`health_probe` 回环旁路（1572 号最初修复面，八站中
//! src-tauri 三站此前无死代理行为级活体——当时只有真环境红转绿实证）。死代
//! 理 env 下回环探活必须直连成功；若 `.no_proxy()` 回潮被删，探活请求经死
//! 代理连接即败 → deadline 内全败返回 false → 红。独立测试文件 = 独立进程，
//! env 注入不外泄（同 engine-rs 1573 起活体形态）。
//!
//! 1826 号：mock 改用 `common::serve_ok_empty`（协议同形，见该模块文档）。原先
//! 手写的「accept 即写 200」mock 让本用例约一至三成假红——门禁全量跑时红过
//! 一次，隔离复跑却绿；把测试二进制直接循环 60 次失败 5 次才坐实。下方第二条
//! 用例是 mock 的确定性锁。

mod common;

use std::time::Duration;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};

#[tokio::test]
async fn health_probe_loopback_bypasses_dead_proxy() {
    // ── 死代理 env 注入（须在任何 client 构建前）──────────────────
    // 127.0.0.1:1 本机必拒绝连接；reqwest 构建时 from_env 读 HTTPS_PROXY，
    // 未旁路请求连接即失败（1572 号「启动门恒超时」形态的恒定化）。
    std::env::set_var("HTTPS_PROXY", "http://127.0.0.1:1");
    std::env::set_var("HTTP_PROXY", "http://127.0.0.1:1");

    // ── 回环 mock（协议同形：读完请求再应答）───────────────────────
    let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind 失败");
    let port = listener.local_addr().unwrap().port();
    tokio::spawn(common::serve_ok_empty(listener));

    assert!(
        inkos_desktop::supervisor::health_probe(port, Duration::from_secs(3), "/").await,
        "死代理 env 下回环探活必须直连成功（.no_proxy() 旁路生效，1572 号面）"
    );
}

/// 1826 号：mock 的协议同形锁——客户端连上后**不发请求**，mock 不得抢先应答。
/// 旧形态（accept 即写 200）在这里必然红（响应毫秒内到达）；应答抢跑正是上面
/// 那条用例约一至三成假红的根因（hyper 把「请求还没发出就到的响应」判成
/// `received unexpected message from connection` 并取消请求）。
#[tokio::test]
async fn loopback_mock_never_answers_before_the_request() {
    let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind 失败");
    let port = listener.local_addr().unwrap().port();
    tokio::spawn(common::serve_ok_empty(listener));

    let mut client = TcpStream::connect(("127.0.0.1", port))
        .await
        .expect("connect 失败");
    // 静默 300ms：此刻不得有任何字节到达。
    let mut first = [0u8; 1];
    let early = tokio::time::timeout(Duration::from_millis(300), client.read(&mut first)).await;
    assert!(
        early.is_err(),
        "mock 抢在请求之前应答了（与协议不同形；首字节 {:?}）",
        early.ok()
    );

    // 随后发出请求，须收到完整的 200——mock 只是在等请求，不是没在服务。
    client
        .write_all(b"GET / HTTP/1.1\r\nhost: 127.0.0.1\r\n\r\n")
        .await
        .expect("写请求失败");
    let mut response = Vec::new();
    let mut chunk = [0u8; 256];
    let answered = loop {
        let read = tokio::time::timeout(Duration::from_secs(2), client.read(&mut chunk))
            .await
            .expect("发出请求后 2s 内未收到响应")
            .expect("读响应失败");
        assert!(read > 0, "mock 在应答前关闭了连接");
        response.extend_from_slice(&chunk[..read]);
        if response.ends_with(b"\r\n\r\n") {
            break response;
        }
    };
    assert!(
        answered.starts_with(b"HTTP/1.1 200 OK\r\n"),
        "响应首行不符：{answered:?}"
    );
    assert_eq!(answered, b"HTTP/1.1 200 OK\r\nContent-Length: 0\r\n\r\n");
}
