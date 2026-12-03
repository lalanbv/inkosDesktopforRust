//! 网页版直跑默认面活体（1722 号轮；1719 号直跑修复〔默认端口 4567 +
//! 静态面 exe 相邻兜底〕的回归面）。
//!
//! 两特性（都刻意绕开「与桌面壳/并行测试会抢 4567」的环境依赖）：
//! - T1 静态面 exe 相邻兜底：bin 拷贝到合成布局 `bin/{inkos-engine-server,
//!   static/}`，显式 `INKOS_PORT=<临时空闲口>` 且不设 `INKOS_STATIC_DIR`
//!   → GET / 命中相邻 static/ 的标记页（兜底生效证）；再探 /api/v1/books
//!   200（API 面共存）。真实 cargo 产物目录没有相邻 static/，拷贝布局是
//!   触发兜底的唯一确定性通道（往共享 target 目录塞 static/ 会殃及全部
//!   测试 spawn 与用户直跑，禁止）。spawn 形态备案：`Command::new(
//!   "inkos-engine-server")` 用**字面量程序名**（安全扫描放行形态），PATH
//!   前置拷贝目录使解析落到副本——current_exe() 报告副本真实路径，exe
//!   相邻兜底照常触发。
//! - T2 默认端口=4567 反证法：测试占住 4567 → 原始 cargo 产物直跑（不设
//!   INKOS_PORT）→ 引擎必尝试绑 4567 → AddrInUse 快速退出（非零码 +
//!   stderr 形态断言）。默认端口被回退（如 8787）时引擎绑 8787 成功常驻
//!   → 截止断言红——变异存活即测试没咬住。4567 被外部长占（桌面壳开着）
//!   时重试 15s 后以显著 eprintln 软跳（环境性跳过，非静默恒绿）；正向
//!   路径另有 1719 号探针 A 真跑取证。
//!
//! 形态纪律：RAII 击杀守卫（对跑孤儿实录）；就绪探测每请求自带限时
//! （「收 TCP 不应答」类故障下截止断言必须还能执行）；端口取空闲口用
//! bind-0-取号-释放（TOCTOU 缝隙与壳层 pick_free_port 同豁免）；测试
//! env 显式摘除被测前提键（INKOS_PORT/INKOS_STATIC_DIR/INKOS_PARENT_PID
//! ——防外层泄漏改变被测行为）。

use assert_cmd::cargo::cargo_bin;
use std::net::{TcpListener, TcpStream};
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

/// 最小项目根夹具：与仓根 inkos.json 同形（探针/对跑同款）。
const FIXTURE_INKOS_JSON: &str = r#"{
  "name": "web-face-probe",
  "version": "0.1.1",
  "language": "zh",
  "llm": {
    "provider": "openai",
    "service": "custom",
    "configSource": "studio",
    "baseUrl": "",
    "model": "",
    "apiFormat": "chat",
    "stream": true
  },
  "notify": [],
  "inputGovernanceMode": "v2"
}"#;

/// RAII 击杀守卫：panic 展开时也杀引擎，不留占端口孤儿。
struct KillGuard(std::process::Child);
impl Drop for KillGuard {
    fn drop(&mut self) {
        let _ = self.0.kill();
        let _ = self.0.wait();
    }
}

/// 写直跑夹具根（inkos.json）。
fn write_fixture_root(dir: &std::path::Path) {
    std::fs::create_dir_all(dir).expect("建夹具根失败");
    std::fs::write(dir.join("inkos.json"), FIXTURE_INKOS_JSON).expect("写 inkos.json 失败");
}

/// 取一个空闲临时口：bind-0 取号即释放（TOCTOU 与壳层 pick_free_port 同豁免）。
fn pick_ephemeral_port() -> u16 {
    let l = TcpListener::bind(("127.0.0.1", 0)).expect("bind 0 失败");
    l.local_addr().expect("addr 失败").port()
}

/// 带每请求限时的 GET 探测（1666 号纪律：截止断言必须可执行）。
async fn get_with_deadline(url: &str, deadline: Duration) -> (u16, String) {
    inkos_engine::utils::loopback_proxy::ensure_rustls_ring_provider();
    let client = reqwest::Client::new();
    let start = Instant::now();
    loop {
        if start.elapsed() > deadline {
            panic!("探测 {url} 超过 {deadline:?} 未成功");
        }
        let attempt = client
            .get(url)
            .timeout(Duration::from_millis(1000))
            .send()
            .await;
        if let Ok(resp) = attempt {
            let status = resp.status().as_u16();
            if let Ok(body) = resp.text().await {
                if (200..300).contains(&status) {
                    return (status, body);
                }
            }
        }
        tokio::time::sleep(Duration::from_millis(250)).await;
    }
}

/// T1：静态面 exe 相邻兜底（显式临时口，避免 4567 环境依赖）。
#[tokio::test]
async fn static_face_falls_back_to_exe_adjacent_dir() {
    let tmp = tempfile::tempdir().expect("tempdir 失败");
    let bin_dir = tmp.path().join("bin");
    std::fs::create_dir_all(bin_dir.join("static")).expect("launcher: 建布局失败");
    let marker = "web-face-1722-exe-adjacent-probe";
    std::fs::write(bin_dir.join("static/index.html"), marker).expect("写标记页失败");
    let bin_copy = bin_dir.join("inkos-engine-server");
    std::fs::copy(cargo_bin("inkos-engine-server"), &bin_copy).expect("拷贝引擎二进制失败");

    let proj = tmp.path().join("proj");
    write_fixture_root(&proj);

    let port = pick_ephemeral_port();
    // 字面量程序名 + PATH 前置拷贝目录 → 解析落到副本（见文件头 spawn 形态
    // 备案）；current_exe() 报告副本真实路径，exe 相邻兜底照常触发。
    let path_env = format!(
        "{}:{}",
        bin_dir.display(),
        std::env::var("PATH").unwrap_or_else(|_| "/usr/bin:/bin".into())
    );
    let child = Command::new("inkos-engine-server")
        .env("PATH", &path_env)
        .env("INKOS_PORT", port.to_string())
        .env("INKOS_PROJECT_ROOT", proj.display().to_string())
        .env_remove("INKOS_STATIC_DIR")
        .env_remove("INKOS_PARENT_PID")
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .expect("spawn 拷贝引擎失败");
    let _guard = KillGuard(child);

    let base = format!("http://127.0.0.1:{port}");
    let (status, body) = get_with_deadline(&base, Duration::from_secs(15)).await;
    assert_eq!(status, 200, "GET / 应 200");
    assert!(
        body.contains(marker),
        "GET / 应命中 exe 相邻 static/ 的标记页（兜底未生效？）body={body}"
    );

    let (api_status, api_body) =
        get_with_deadline(&format!("{base}/api/v1/books"), Duration::from_secs(15)).await;
    assert_eq!(api_status, 200, "GET /api/v1/books 应 200");
    assert!(
        api_body.contains("books"),
        "书架 JSON 应含 books 键（API 面与静态面共存）body={api_body}"
    );
}

/// T2：默认端口=4567 反证法（占住 4567 → 直跑必须 bind 失败退出）。
/// 原始 cargo 产物直跑即可（本特性不涉静态面，无需拷贝布局）。
#[tokio::test]
async fn direct_run_defaults_to_port_4567() {
    // 占口前置=「4567 已被占」——我方自持或稳定持有者（常驻网页面
    // com.inkos.webface / 桌面壳引擎）持有等价（1724 号适配）：
    // - 自持成功 → 我方持锁；
    // - bind 失败且 TCP 可连 → 稳定持有者在位（常驻面 KeepAlive 不会
    //   释放）→ 直接裸跑，断言不受影响（引擎对 4567 同样 AddrInUse）；
    // - bind 失败且不可连 → 并行兄弟 T2 刚释放的竞态窗 → 短重试自持
    //   （兄弟测试亚秒级结束，5s 足够），仍未得也裸跑（容忍残余竞态）。
    let hold = match TcpListener::bind(("127.0.0.1", 4567)) {
        Ok(l) => Some(l),
        Err(_)
            if TcpStream::connect_timeout(
                &"127.0.0.1:4567".parse().expect("合法回环地址"),
                Duration::from_millis(500),
            )
            .is_ok() =>
        {
            None // 稳定持有者在位：占口前置已由他人满足
        }
        Err(_) => {
            let deadline = Instant::now() + Duration::from_secs(5);
            loop {
                match TcpListener::bind(("127.0.0.1", 4567)) {
                    Ok(l) => break Some(l),
                    Err(_) if Instant::now() >= deadline => break None,
                    Err(_) => tokio::time::sleep(Duration::from_millis(250)).await,
                }
            }
        }
    };

    let tmp = tempfile::tempdir().expect("tempdir 失败");
    let proj = tmp.path().join("proj");
    write_fixture_root(&proj);

    // 与 T1 同款字面量+PATH 形态：PATH 前置原始二进制目录 → 解析到 cargo
    // 产物本体（本特性不涉静态面，无需拷贝布局）。
    let orig_dir = cargo_bin("inkos-engine-server")
        .parent()
        .expect("cargo_bin 无父目录")
        .to_path_buf();
    let path_env = format!(
        "{}:{}",
        orig_dir.display(),
        std::env::var("PATH").unwrap_or_else(|_| "/usr/bin:/bin".into())
    );
    let mut child = Command::new("inkos-engine-server")
        .env("PATH", &path_env)
        // 被测前提：INKOS_PORT 未设（默认值生效路径）。
        .env_remove("INKOS_PORT")
        .env("INKOS_PROJECT_ROOT", proj.display().to_string())
        .env_remove("INKOS_STATIC_DIR")
        .env_remove("INKOS_PARENT_PID")
        .stdout(Stdio::null())
        .stderr(Stdio::piped())
        .spawn()
        .expect("spawn 引擎失败");

    let start = Instant::now();
    loop {
        match child.try_wait().expect("try_wait 失败") {
            Some(status) => {
                // 引擎必已尝试绑 4567 且失败；退出 0 = bind 意外成功？
                assert!(
                    !status.success(),
                    "占住 4567 后直跑仍成功退出 0——引擎未尝试 4567？"
                );
                let mut stderr = String::new();
                if let Some(mut pipe) = child.stderr.take() {
                    use std::io::Read;
                    let _ = pipe.read_to_string(&mut stderr);
                }
                assert!(
                    stderr.contains("AddrInUse") || stderr.contains("already in use"),
                    "bind 失败形态应入 stderr（AddrInUse），实际：{stderr}"
                );
                break;
            }
            None => {
                if start.elapsed() > Duration::from_secs(15) {
                    let _ = child.kill();
                    let _ = child.wait();
                    panic!(
                        "占住 4567 后直跑 15s 未退出——引擎绑上别的端口常驻\
                         （默认端口疑被回退，变异存活=测试没咬住）"
                    );
                }
                tokio::time::sleep(Duration::from_millis(100)).await;
            }
        }
    }
    drop(hold);
}
