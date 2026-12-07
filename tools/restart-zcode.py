#!/usr/bin/env python3
"""延时退出并重开 ZCode（让 asar 注入生效）。

完全脱离当前进程树（双 fork + setsid），ZCode 退出不影响它继续执行。
仅支持 macOS（用 osascript 退出、open 打开）；其他平台会打印手动步骤。

用法：python3 restart-zcode.py [延时秒数，默认 20]
"""
import os
import subprocess
import sys
import time

DELAY = int(sys.argv[1]) if len(sys.argv) > 1 else 20


def zcode_running():
    r = subprocess.run(["ps", "-axo", "comm"], capture_output=True, text=True)
    return any(line.strip().endswith("/ZCode") for line in r.stdout.splitlines())


if sys.platform != "darwin":
    print("本脚本只支持 macOS。请手动完全退出 ZCode 再打开。")
    sys.exit(0)

# 双 fork + setsid：脱离父进程与会话，之后无论谁退出都拦不住它
if os.fork() > 0:
    sys.exit(0)
os.setsid()
if os.fork() > 0:
    sys.exit(0)

time.sleep(DELAY)
subprocess.run(["osascript", "-e", 'tell application "ZCode" to quit'], capture_output=True)

deadline = time.time() + 30          # 最多等 30 秒退出
while time.time() < deadline and zcode_running():
    time.sleep(1)
time.sleep(3)                        # 再留 3 秒收尾

app = next((p for p in ("/Applications/ZCode.app", os.path.expanduser("~/Applications/ZCode.app")) if os.path.exists(p)), "ZCode")
subprocess.run(["open", "-a", app], capture_output=True)
