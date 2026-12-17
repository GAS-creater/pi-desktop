#!/usr/bin/env bash
# 用无头 Edge 截 UI 预览图到 D:\pi-desk-预览
# 用法: ./scripts/shot.sh [端口]
set -e
PORT="${1:-8900}"
EDGE="/mnt/c/Program Files (x86)/Microsoft/Edge/Application/msedge.exe"
OUT_WIN='D:\pi-desk-预览'
OUT_WSL='/mnt/d/pi-desk-预览'
PROFILE_WIN='D:\tmp\pi-desk-profile'

mkdir -p "$OUT_WSL"
shot() {
  local file="$1" query="$2"
  "$EDGE" --headless=new --disable-gpu --no-sandbox --hide-scrollbars \
    --user-data-dir="$PROFILE_WIN" --window-size=1440,900 --virtual-time-budget=8000 \
    --screenshot="${OUT_WIN}\\${file}" "http://127.0.0.1:${PORT}/?${query}" 2>&1 | grep -i written || true
}

shot "01-深色-会话列表.png" "theme=dark"
shot "02-工具卡展开.png" "theme=dark&open=1"
shot "03-浅色主题.png" "theme=light&open=1"
echo "已写入 $OUT_WIN"
