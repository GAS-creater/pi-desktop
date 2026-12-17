#!/usr/bin/env bash
# 把仓库里的 pi 扩展安装到 pi 的自动发现目录
# 用法：scripts/install-extension.sh [扩展名...]
set -euo pipefail

ROOT="$(cd "$(dirname "$(readlink -f "$0")")/.." && pwd)"
DEST="${PI_AGENT_DIR:-$HOME/.pi/agent}/extensions"
NAMES=("$@")
if [ ${#NAMES[@]} -eq 0 ]; then NAMES=("pi-desktop" "pi-pet"); fi

for name in "${NAMES[@]}"; do
  src="$ROOT/extensions/$name/index.ts"
  [ -f "$src" ] || { echo "找不到 $src" >&2; exit 1; }
  mkdir -p "$DEST/$name"
  cp -f "$src" "$DEST/$name/index.ts"
  echo "[install] $name -> $DEST/$name/index.ts"
done

echo "在 pi 里执行 /reload 或重启 pi 后生效"
