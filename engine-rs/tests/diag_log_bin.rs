//! R70 诊断日志进程级活体：真实 bin + 真实日志文件断言（非 mock）。
//!
//! 钉四件事：
//! 1. 默认形态（壳生产路径同款 env）启动后 `{root}/.inkos/logs/engine-*.log`
//!    落盘且含启动/监听埋点；**隐私红线**：请求体里的哨兵串不进日志。
//! 2. `INKOS_LOG=warn` 级别过滤真咬（info 埋点不落盘）。
//! 3. `INKOS_LOG_FORMAT=json` 逐行可解析（LogViewer/机器消费面）。
//! 4. 无根契约：`INKOS_PROJECT_ROOT`/`INKOS_LOG_DIR` 都未设时不落盘
//!    （duel/冒烟/开发直跑不写工作树）。
//!
//! 装配形态：assert_cmd `cargo_bin`（与 parent_watchdog_e2e 同款静态字面量
//! 形态）。停机形态：瞬逝父（sleep 3）→ 引擎 watchdog ≤2s 自退（同 1459
//! 号活体）——不用 SIGTERM：watchdog 的 process::exit 虽可能丢最后一个
//! 事件，但被断言的事件（启动/监听/请求）早在退出前 ms 级排空（worker
//! recv→File 直写内核，无用户态缓冲）。

use std::process::Stdio;
use std::time::{Duration, Instant};

use assert_cmd::Command as BinCommand;

fn pick_port() -> u16 {
    std::net::TcpListener::bind(("127.0.0.1", 0))
        .unwrap()
        .local_addr()
        .unwrap()
        .port()
}

/// 长命父：`sleep 30`（静态字面量）——HTTP 相期间保持存活（父亡即引擎
/// ≤2s 自退）；收尾时 kill+reap 触发自退。**不可提前 reap**：僵尸态对
/// kill(pid,0) 探测仍呈存活（parent_watchdog_e2e 先 reap 后 output 的
/// 原因），活体全程需要引擎常驻，故反过来「先 HTTP 后 reap」。
fn long_parent() -> std::process::Child {
    std::process::Command::new("sleep")
        .arg("30")
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .unwrap()
}

/// 瞬逝父（0.3s，1459 号活体同款）：先 reap 后 output——引擎随探测轮自退。
fn short_lived_parent() -> std::process::Child {
    std::process::Command::new("sleep")
        .arg("0.3")
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .unwrap()
}

/// assert_cmd 装配（env 齐备、瞬逝父句柄外挂）。output() 须在**独立线程**
/// 跑（阻塞至自退），主线程做 HTTP 相。
fn build_engine(
    root: Option<&std::path::Path>,
    port: u16,
    extra_env: &[(&str, &str)],
) -> BinCommand {
    let mut engine = BinCommand::cargo_bin("inkos-engine-server").unwrap();
    if let Some(root) = root {
        engine.env("INKOS_PROJECT_ROOT", root.display().to_string());
    } else {
        engine.env_remove("INKOS_PROJECT_ROOT");
    }
    engine.env("INKOS_PORT", port.to_string());
    for (key, value) in extra_env {
        engine.env(key, value);
    }
    engine
}

/// 等进程退出（带截止）。
fn wait_exit(handle: std::thread::JoinHandle<std::process::Output>) -> std::process::Output {
    let deadline = Instant::now() + Duration::from_secs(20);
    loop {
        if handle.is_finished() {
            return handle.join().unwrap();
        }
        if Instant::now() > deadline {
            panic!("引擎 20s 未退出（watchdog 自退应 ~5s）");
        }
        std::thread::sleep(Duration::from_millis(100));
    }
}

/// 就绪探测：书架接口 200 即就绪；每请求自带限时（「收 TCP 不应答」类
/// 故障下截止断言必须还能执行——1435/1666 号纪律）。
async fn wait_ready(port: u16) {
    inkos_engine::utils::loopback_proxy::ensure_rustls_ring_provider();
    let client = reqwest::Client::new();
    let deadline = Instant::now() + Duration::from_secs(15);
    loop {
        if Instant::now() > deadline {
            panic!("引擎 15s 未就绪（GET /api/v1/books）");
        }
        let attempt = client
            .get(format!("http://127.0.0.1:{port}/api/v1/books"))
            .timeout(Duration::from_millis(1000))
            .send()
            .await;
        if let Ok(resp) = attempt {
            if resp.status().as_u16() == 200 {
                return;
            }
        }
        tokio::time::sleep(Duration::from_millis(250)).await;
    }
}

fn read_log_files(root: &std::path::Path) -> Vec<(String, String)> {
    let dir = root.join(".inkos").join("logs");
    let mut out = Vec::new();
    for entry in std::fs::read_dir(&dir).expect("日志目录应在") {
        let entry = entry.unwrap();
        let name = entry.file_name().to_string_lossy().to_string();
        let content = std::fs::read_to_string(entry.path()).unwrap();
        out.push((name, content));
    }
    out.sort_by(|a, b| a.0.cmp(&b.0));
    out
}

/// 1. 默认形态：落盘 + 启动/监听埋点在 + 隐私哨兵不在。
#[tokio::test(flavor = "multi_thread")]
async fn diag_log_persists_startup_and_keeps_content_out() {
    let root = tempfile::tempdir().unwrap();
    let port = pick_port();
    let mut parent = long_parent();
    let mut engine = build_engine(Some(root.path()), port, &[]);
    engine.env("INKOS_PARENT_PID", parent.id().to_string());

    // 盘面播种最小书（put_timeline 无守卫、写用户内容——比 guarded_post 的
    // 建书端点更适合当隐私哨兵载体：create 走 LLM 配置守卫，未配置即 400）。
    let book_dir = root.path().join("books").join("b1");
    std::fs::create_dir_all(&book_dir).unwrap();
    std::fs::write(
        book_dir.join("book.json"),
        r#"{"id":"b1","title":"t","platform":"other","genre":"other","status":"active","createdAt":"2026-11-28T00:00:00.000Z","updatedAt":"2026-11-28T00:00:00.000Z"}"#,
    )
    .unwrap();

    // output() 阻塞至引擎自退——独立线程承载，主线程做 HTTP。
    let runner = std::thread::spawn(move || engine.output().unwrap());
    wait_ready(port).await;

    // 隐私哨兵：请求体正文面（情节线名 + 章节注记）——任何「顺手把请求体
    // 打进日志」的实现都会被它咬住。
    let client = reqwest::Client::new();
    let resp = client
        .put(format!("http://127.0.0.1:{port}/api/v1/books/b1/timeline"))
        .timeout(Duration::from_secs(5))
        .json(&serde_json::json!({
            "version": 1,
            "bookId": "b1",
            "updatedAt": "2026-11-28T00:00:00.000Z",
            "plotlines": [{
                "id": "p1",
                "name": "SENTINEL-情节线名-不要出现在日志",
                "cells": [{"chapter": 1, "note": "SENTINEL-章节注记-不要出现在日志"}]
            }]
        }))
        .send()
        .await
        .unwrap();
    assert!(
        resp.status().is_success(),
        "存时间线应成功：{}",
        resp.status()
    );

    // 收尾：kill+reap 瞬逝化父进程 → 引擎 ≤2s 自退（先于 wait_exit，
    // 否则互等死锁——本活体首轮实证）。
    parent.kill().unwrap();
    parent.wait().unwrap();
    let output = wait_exit(runner);
    assert!(
        output.status.success(),
        "watchdog 自退应 exit 0，实得 {}（stderr:{}）",
        output.status,
        String::from_utf8_lossy(&output.stderr)
    );

    let files = read_log_files(root.path());
    assert_eq!(
        files.len(),
        1,
        "默认单进程一轮应只有一个日志文件：{:?}",
        files.iter().map(|f| &f.0).collect::<Vec<_>>()
    );
    let (name, content) = &files[0];
    assert!(name.starts_with("engine-"), "文件名前缀：{name}");
    assert!(name.ends_with(".log"), "文件名后缀：{name}");
    assert!(content.contains("启动"), "启动埋点应落盘：{content}");
    assert!(
        content.contains(&format!("listening on 127.0.0.1:{port}")),
        "监听埋点应落盘：{content}"
    );
    assert!(
        !content.contains("SENTINEL"),
        "隐私红线：哨兵串不得进日志，实得：{content}"
    );
}

/// 2. 级别过滤真咬：INKOS_LOG=warn 下 info 埋点不落盘（文件仍存在）。
#[tokio::test(flavor = "multi_thread")]
async fn diag_log_level_filter_bites() {
    let root = tempfile::tempdir().unwrap();
    let port = pick_port();
    let mut parent = long_parent();
    let mut engine = build_engine(Some(root.path()), port, &[("INKOS_LOG", "warn")]);
    engine.env("INKOS_PARENT_PID", parent.id().to_string());

    let runner = std::thread::spawn(move || engine.output().unwrap());
    wait_ready(port).await;

    parent.kill().unwrap();
    parent.wait().unwrap();
    let output = wait_exit(runner);
    assert!(output.status.success());

    let files = read_log_files(root.path());
    assert_eq!(files.len(), 1, "应仍落一个日志文件");
    let content = &files[0].1;
    assert!(
        !content.contains("启动") && !content.contains("listening"),
        "warn 级别下 info 埋点不应落盘：{content}"
    );
}

/// 3. JSON 格式：逐行可解析且带 level 字段。
#[tokio::test(flavor = "multi_thread")]
async fn diag_log_json_format_parseable() {
    let root = tempfile::tempdir().unwrap();
    let port = pick_port();
    let mut parent = long_parent();
    let mut engine = build_engine(
        Some(root.path()),
        port,
        &[("INKOS_LOG_FORMAT", "json"), ("INKOS_LOG", "info")],
    );
    engine.env("INKOS_PARENT_PID", parent.id().to_string());

    let runner = std::thread::spawn(move || engine.output().unwrap());
    wait_ready(port).await;

    parent.kill().unwrap();
    parent.wait().unwrap();
    let output = wait_exit(runner);
    assert!(output.status.success());

    let files = read_log_files(root.path());
    assert_eq!(files.len(), 1);
    let content = &files[0].1;
    let lines: Vec<&str> = content.trim().split('\n').collect();
    assert!(!lines.is_empty(), "JSON 模式应有日志行：{content:?}");
    for line in lines {
        let parsed: serde_json::Value =
            serde_json::from_str(line).unwrap_or_else(|e| panic!("行应为 JSON：{line}（{e}）"));
        assert!(parsed["level"].is_string(), "JSON 行应带 level：{line}");
    }
    assert!(
        content.contains("listening"),
        "info 埋点应以 JSON 形态在：{content}"
    );
}

/// 4. 无根契约：两个 env 都未设 → 不落盘。
#[test]
fn diag_log_no_root_no_file() {
    let port = pick_port();
    let mut parent = short_lived_parent();
    let mut engine = build_engine(None, port, &[]);
    engine.env("INKOS_PARENT_PID", parent.id().to_string());
    // 先 reap 后 output（1459 号活体形态——僵尸父对探测呈存活）。
    parent.wait().unwrap();
    let output = engine.output().unwrap();
    assert!(
        output.status.success(),
        "watchdog 自退应 exit 0，实得 {}",
        output.status
    );
    // 测试进程 cwd = engine-rs/（cargo test 约定）；契约=引擎不在 cwd 写
    // `.inkos/logs`（工作树零污染——既有 engine-rs 根测试产物卫生轮先例）。
    let cwd_logs = std::path::PathBuf::from(".inkos").join("logs");
    assert!(
        !cwd_logs.exists(),
        "无根形态不得落盘：{:?} 出现了",
        cwd_logs
    );
}
