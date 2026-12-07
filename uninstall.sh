#!/usr/bin/env bash
# zcode-devhud 卸载脚本：把 app.asar 逐字节还原成厂商原包。
# 用法：./uninstall.sh [--purge]
#   --purge   同时删除 ~/.zcode/devhud 下复制的 hud.js 与安装记录
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
DEST="${ZCODE_DEVHUD_HOME:-$HOME/.zcode/devhud}"
PURGE=0
[ "${1:-}" = "--purge" ] && PURGE=1

python3 "$HERE/tools/asar-inject.py" uninstall

if [ "$PURGE" = "1" ]; then
  echo "== 清理 $DEST"
  rm -f "$DEST/hud.js" "$DEST/asar-patch.json"
  rmdir "$DEST" 2>/dev/null || true
fi

echo "== 完成。重启 ZCode 后数据条消失。"
