#!/usr/bin/env bash
# 调试启动的前置准备（WSL 侧）：
#   1. 把壳 desktop/app.py 从 WSL 源码同步到 Windows 部署目录
#   2. 清掉调试端口上的旧后端（旧代码 / 旧 cwd 会让人以为改动没生效）
#
# 用法：scripts/debug-win.sh [端口] [Windows 部署目录]
#   scripts/debug-win.sh 8898 /mnt/d/pi-project/pi-desktop
set -uo pipefail

PORT="${1:-8898}"
WIN_DIR="${2:-/mnt/d/pi-project/pi-desktop}"
SRC="$(cd "$(dirname "$(readlink -f "$0")")/.." && pwd)"

if [ ! -f "$WIN_DIR/desktop/app.py" ]; then
  echo "[debug-win] 找不到 $WIN_DIR/desktop/app.py，部署目录不对？" >&2
  exit 1
fi

cp -f "$SRC/desktop/app.py" "$WIN_DIR/desktop/app.py" || exit 1
echo "[debug-win] 已同步 desktop/app.py -> $WIN_DIR/desktop/app.py"

pid=""
if command -v ss >/dev/null 2>&1; then
  pid="$(ss -ltnpH "sport = :$PORT" 2>/dev/null | sed -n 's/.*pid=\([0-9]*\).*/\1/p' | head -1)"
fi

if [ -n "$pid" ]; then
  # node 收到 SIGTERM 会 await pi.stop()，把 pi 子进程一起收掉
  kill "$pid" 2>/dev/null && echo "[debug-win] 已停掉旧后端 pid=$pid (:${PORT})"
  for _ in $(seq 1 30); do
    ss -ltnH "sport = :$PORT" 2>/dev/null | grep -q . || break
    sleep 0.1
  done
  if ss -ltnH "sport = :$PORT" 2>/dev/null | grep -q .; then
    kill -9 "$pid" 2>/dev/null && echo "[debug-win] 端口 ${PORT} 仍被占用，已强杀 pid=$pid"
  fi
else
  echo "[debug-win] 端口 ${PORT} 空闲"
fi
