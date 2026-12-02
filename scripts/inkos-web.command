#!/bin/zsh
# InkOS 网页版一键启动（双击运行；也可拖到程序坞 Dock 一键点开）。
#
# 行为：
# - 网页面已在跑（4567 起自动探测端口）→ 直接打开浏览器，窗口可关。
# - 未在跑 → 启动服务、等就绪、自动打开浏览器；**关闭本窗口（或 Ctrl-C）
#   即停止服务**——这是「用时一键开、用完随手关」的按需形态。
# - 服务端口与实际地址以服务横幅为准（4567 被占自动后移）。

set -u

REPO="$(cd "$(dirname "$0")/.." && pwd)"
cd "$REPO" || exit 1

# ── 已在跑 → 核验确为 InkOS 健康端点后直接开浏览器 ─────────────────────
if curl -fsS --noproxy '*' --max-time 2 "http://127.0.0.1:4567/api/v1/health" 2>/dev/null \
  | grep -q '"ok"[[:space:]]*:[[:space:]]*true'; then
  open "http://localhost:4567/"
  echo "✅ 网页版已在运行，浏览器已打开（http://localhost:4567/）。本窗口可以关闭。"
  exit 0
fi

# ── 未在跑 → 启动并等就绪 ──────────────────────────────────────────────
echo "正在启动 InkOS 网页版…"
LOG="$(mktemp -t inkos-web-face.XXXXXX.log)"
node "$REPO/scripts/web-server.mjs" > "$LOG" 2>&1 &
SERVER_PID=$!

# 退出兜底：窗口被关/中断时停止服务、等待优雅退出并清理临时日志（903 号惯例）
cleanup() {
  rm -f "$LOG"
  if kill -0 "$SERVER_PID" 2>/dev/null; then
    kill "$SERVER_PID" 2>/dev/null
    wait "$SERVER_PID" 2>/dev/null
  fi
  exit 0
}
trap cleanup INT TERM HUP

# 等横幅打出真实地址（端口可能自动后移），最多 30s
URL=""
for i in {1..60}; do
  URL="$(grep -oE 'http://localhost:[0-9]+/' "$LOG" 2>/dev/null | head -1)"
  [ -n "$URL" ] && break
  kill -0 "$SERVER_PID" 2>/dev/null || {
    echo "✗ 服务启动失败："
    cat "$LOG"
    rm -f "$LOG"
    exit 1
  }
  sleep 0.5
done

if [ -z "$URL" ]; then
  echo "✗ 服务 30s 未就绪："
  tail -20 "$LOG"
  rm -f "$LOG"
  kill "$SERVER_PID" 2>/dev/null
  wait "$SERVER_PID" 2>/dev/null
  exit 1
fi

open "$URL"
echo "✅ 浏览器已打开 $URL"
echo "   关闭本窗口（或按 Ctrl-C）即停止网页版服务。"
rm -f "$LOG"
wait "$SERVER_PID"
