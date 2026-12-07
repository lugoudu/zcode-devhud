#!/usr/bin/env bash
# zcode-devhud 安装脚本：把 hud.js 复制到固定位置，并注入 ZCode 的 app.asar。
# 用法：./install.sh [--restart]
#   --restart   注入成功后延时 20 秒自动重启 ZCode（仅 macOS）
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
DEST="${ZCODE_DEVHUD_HOME:-$HOME/.zcode/devhud}"
RESTART=0
[ "${1:-}" = "--restart" ] && RESTART=1

command -v python3 >/dev/null 2>&1 || { echo "需要 python3（macOS 自带；Linux 请安装 python3）"; exit 1; }

echo "== 1/2 复制 hud.js → $DEST/hud.js"
mkdir -p "$DEST"
cp "$HERE/hud.js" "$DEST/hud.js"

echo "== 2/2 注入 ZCode"
python3 "$HERE/tools/asar-inject.py" install

if [ "$RESTART" = "1" ]; then
  if [ "$(uname -s)" = "Darwin" ]; then
    echo "== 20 秒后自动重启 ZCode（期间你可以保存手头的工作）"
    nohup python3 "$HERE/tools/restart-zcode.py" 20 >/dev/null 2>&1 &
  else
    echo "== --restart 仅支持 macOS，请手动完全退出 ZCode 再打开。"
  fi
else
  echo "== 完成。请完全退出 ZCode 再打开，数据条才会出现。"
  echo "   （macOS 也可以运行：python3 \"$HERE/tools/restart-zcode.py\" 20）"
fi
