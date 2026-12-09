//! 集成测试共用的回环 HTTP mock（协议同形）。
//!
//! 1826 号：此前两处活体用例各有一份手写 mock，形态是「accept 后立即写 200、
//! 随 socket drop 关连接」——服务端抢在请求之前应答。hyper 客户端把这份「请求
//! 还没发出就到的响应」判成 `received unexpected message from connection` 并
//! 取消请求；每次请求独立地撞上（实测 `health_probe` 一至三成），靠 200ms 重试
//! 才成功，3s 预算内连续撞满即假红。实测：`health_probe_loopback_no_proxy_live`
//! 的测试二进制直接循环 60 次失败 5 次，门禁里约每十轮红一次，隔离复跑却绿——
//! 不是产品缺陷（真实 sidecar 先读请求再应答），是夹具与协议不同形。
//!
//! 本模块的 mock 与真实服务同形：**读完请求头再写响应**，连接保持（HTTP/1.1
//! 默认 keep-alive），对端关闭才收尾。`health_probe_loopback_no_proxy_live` 里有
//! 一条确定性锁（连上不发请求 → 不得收到响应），mock 退回应答抢跑即红。

use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};

const OK_EMPTY: &[u8] = b"HTTP/1.1 200 OK\r\nContent-Length: 0\r\n\r\n";
const HEAD_END: &[u8] = b"\r\n\r\n";
/// 请求头上限（探活只有一行 Host；超限即断开，防失控连接占着任务）。
const REQUEST_HEAD_MAX: usize = 8 * 1024;

/// accept 循环：每连接一个任务；listener 关闭或出错即退出。
pub async fn serve_ok_empty(listener: TcpListener) {
    loop {
        let (socket, _) = match listener.accept().await {
            Ok(accepted) => accepted,
            Err(_) => return,
        };
        tokio::spawn(serve_connection(socket));
    }
}

/// 单连接服务循环：请求头读完才应答；同一连接上的后续请求照常服务
/// （只丢掉已服务的请求头，同一读块里尾随的下一请求或请求体留在缓冲）。
async fn serve_connection(mut socket: TcpStream) {
    let mut buffered: Vec<u8> = Vec::new();
    let mut chunk = [0u8; 1024];
    loop {
        let served_until = loop {
            if let Some(at) = buffered.windows(HEAD_END.len()).position(|w| w == HEAD_END) {
                break at + HEAD_END.len();
            }
            let read = match socket.read(&mut chunk).await {
                Ok(0) | Err(_) => return,
                Ok(read) => read,
            };
            buffered.extend_from_slice(&chunk[..read]);
            if buffered.len() > REQUEST_HEAD_MAX {
                return;
            }
        };
        if socket.write_all(OK_EMPTY).await.is_err() {
            return;
        }
        buffered.drain(..served_until);
    }
}
