#!/usr/bin/env bash
# 起服务：./scripts/start.sh [工作目录] [端口]
set -e
cd "$(dirname "$0")/.."
CWD="${1:-$PWD}"
PORT="${2:-8900}"
echo "pi-desktop  ->  http://127.0.0.1:${PORT}   (cwd=${CWD})"
exec node server/index.js --port "$PORT" --cwd "$CWD"
