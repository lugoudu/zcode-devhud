#!/usr/bin/env python3
"""向 ZCode 的 app.asar 注入或还原 zcode-devhud。

做法：修改 out/renderer/index.html 后追加到 app.asar 尾部，原位更新头部该条目的
size / offset / hash（需保持字节长度不变），卸载时改回头部并截断尾部。

用法：
  asar-inject.py status               查看当前状态
  asar-inject.py install              注入到 ZCode 的 app.asar
  asar-inject.py uninstall            还原
  asar-inject.py selftest             在临时副本上演练安装与卸载流程

参数：
  --asar PATH   指定目标 app.asar（使用独立记录文件，适合副本演练）
  --hud PATH    指定 hud.js 的绝对路径（默认 $ZCODE_DEVHUD_HOME/hud.js）
"""
import argparse
import copy
import hashlib
import json
import os
import plistlib
import re
import shutil
import struct
import sys
import tempfile
import time
import urllib.parse

INNER = ("out", "renderer", "index.html")
DEST = os.path.expanduser(os.environ.get("ZCODE_DEVHUD_HOME") or "~/.zcode/devhud")
SIDE = os.path.join(DEST, "asar-patch.json")
SIDE_DRYRUN = SIDE + ".dryrun"

MARKER = b"data-zcode-devhud"
LEGACY = b"devhud/hud.js"  # 兼容未带 data 属性的旧版注入，避免重复注入并允许卸载


# ---------------------------------------------------------------- 路径探测

def asar_candidates():
    home = os.path.expanduser("~")
    if sys.platform == "darwin":
        return ["/Applications/ZCode.app/Contents/Resources/app.asar",
                os.path.join(home, "Applications/ZCode.app/Contents/Resources/app.asar")]
    if sys.platform == "win32":
        return [os.path.join(os.environ.get("LOCALAPPDATA", ""), "Programs", "ZCode", "resources", "app.asar"),
                os.path.join(os.environ.get("PROGRAMFILES", ""), "ZCode", "resources", "app.asar")]
    return ["/opt/ZCode/resources/app.asar",
            "/opt/zcode/resources/app.asar",
            "/usr/lib/zcode/resources/app.asar",
            "/usr/share/zcode/resources/app.asar"]


def find_asar(explicit):
    if explicit:
        if not os.path.exists(explicit):
            raise SystemExit("ABORT: 指定的 app.asar 不存在：%s" % explicit)
        return explicit
    env = os.environ.get("ZCODE_ASAR")
    if env:
        if not os.path.exists(env):
            raise SystemExit("ABORT: 环境变量 ZCODE_ASAR 指向的文件不存在：%s" % env)
        return env
    for p in asar_candidates():
        if os.path.exists(p):
            return p
    raise SystemExit("ABORT: 找不到 ZCode 的 app.asar。请用 --asar 指定，或设环境变量 ZCODE_ASAR。\n"
                     "候选路径：\n  " + "\n  ".join(p for p in asar_candidates() if p))


def seal_path(asar):
    """macOS 的签名封印文件；其他平台没有，返回 None。"""
    if sys.platform != "darwin":
        return None
    app = os.path.dirname(os.path.dirname(os.path.dirname(asar)))   # …/ZCode.app
    p = os.path.join(app, "Contents", "_CodeSignature", "CodeResources")
    return p if os.path.exists(p) else None


def seal_sha1(asar):
    p = seal_path(asar)
    if not p:
        return None
    with open(p, "rb") as f:
        cr = plistlib.load(f)["files"]
    rec = cr.get("Resources/app.asar")
    if isinstance(rec, dict):
        rec = rec.get("hash")
    return rec.hex() if isinstance(rec, (bytes, bytearray)) else None


def file_url(path):
    p = os.path.abspath(path).replace("\\", "/")
    if not p.startswith("/"):
        p = "/" + p                       # Windows 盘符：C:/… → /C:/…
    return "file://" + urllib.parse.quote(p, safe="/:")


def make_tag(hud_path):
    return '    <script defer src="%s" data-zcode-devhud="1"></script>\n' % file_url(hud_path)


# ---------------------------------------------------------------- 基础读写

def read_header(path):
    with open(path, "rb") as f:
        _, b, _, d = struct.unpack("<IIII", f.read(16))
        raw = f.read(d)
    return raw, 8 + b


def entry(header):
    node = header
    for k in INNER:
        node = node["files"][k]
    return node


def read_inner(path, ent, base):
    with open(path, "rb") as f:
        f.seek(base + int(ent["offset"]))
        return f.read(int(ent["size"]))


def file_sha1(path):
    h = hashlib.sha1()
    with open(path, "rb") as f:
        for b in iter(lambda: f.read(1 << 22), b""):
            h.update(b)
    return h.hexdigest()


def seg(size, offset, hsh, block_size):
    return ('"index.html":{"size":%d,"offset":"%d","integrity":{"algorithm":"SHA256",'
            '"hash":"%s","blockSize":%d,"blocks":["%s"]}}' % (size, offset, hsh, block_size, hsh))


def patched_header(raw, old_seg, new_seg):
    text = raw.decode("utf-8")
    n = text.count(old_seg)
    if n != 1:
        raise SystemExit("ABORT: 头部里目标条目不是恰好一处（%d）" % n)
    if len(old_seg.encode()) != len(new_seg.encode()):
        raise SystemExit("ABORT: 头部替换会改变字节长度（新尺寸或偏移的位数变了）。"
                         "本工具靠“同位数字符”改写头部，遇到这种情况请反馈，原文件未动。")
    return text.replace(old_seg, new_seg).encode("utf-8")


def rewrite(asar, new_raw, tail_bytes, final_size):
    """在同级临时文件上完成改写并落盘，调用方校验通过后再原子替换。"""
    tmp = asar + ".devhud-tmp"
    shutil.copyfile(asar, tmp)
    with open(tmp, "r+b") as f:
        f.seek(16)
        f.write(new_raw)
        if tail_bytes:
            f.seek(0, os.SEEK_END)
            f.write(tail_bytes)
        f.truncate(final_size)
        f.flush()
        os.fsync(f.fileno())
    return tmp


def others_unchanged(orig_header, new_header, orig_ent):
    h = copy.deepcopy(new_header)
    node = h
    for k in INNER[:-1]:
        node = node["files"][k]
    node["files"]["index.html"] = orig_ent
    return json.dumps(h, sort_keys=True) == json.dumps(orig_header, sort_keys=True)


def check(path, exp_size, exp_offset):
    """读回校验：条目数值、内容哈希、文件总长。返回 (是否通过, 条目, index.html 字节)。"""
    raw, base = read_header(path)
    ent = entry(json.loads(raw))
    html = read_inner(path, ent, base)
    ok = (int(ent["size"]) == exp_size and int(ent["offset"]) == exp_offset
          and hashlib.sha256(html).hexdigest() == ent["integrity"]["hash"]
          and ent["integrity"]["blocks"] == [ent["integrity"]["hash"]]
          and os.path.getsize(path) >= base + exp_offset + exp_size)
    return ok, ent, html


# ---------------------------------------------------------------- 子命令

def cmd_status(asar, _side, hud):
    raw, base = read_header(asar)
    ent = entry(json.loads(raw))
    html = read_inner(asar, ent, base)
    sha1 = file_sha1(asar)
    seal = seal_sha1(asar)
    print("asar        :", asar)
    print("hud.js      :", hud, "（存在）" if os.path.exists(hud) else "（不存在！）")
    print("size        :", os.path.getsize(asar))
    print("index.html  : size=%s offset=%s" % (ent["size"], ent["offset"]))
    if MARKER in html:
        state = "已注入（本工具）"
    elif LEGACY in html:
        state = "已注入（旧版标记，建议 uninstall 后重装）"
    else:
        state = "未注入"
    print("注入状态    :", state)
    print("SHA-1       :", sha1)
    if seal:
        print("签名封印    :", seal)
        print("封印比对    :", "一致（厂商原包）" if seal == sha1 else "不一致（已被修改，属预期）")
    else:
        print("签名封印    : 本平台无 CodeResources，跳过")
    return 0


def cmd_install(asar, side_path, hud):
    if not os.path.exists(hud):
        raise SystemExit("ABORT: 找不到 hud.js：%s\n请先运行 install.sh（会把它复制到 %s）" % (hud, DEST))
    raw, base = read_header(asar)
    header = json.loads(raw)
    ent = entry(header)
    if ent.get("unpacked"):
        raise SystemExit("ABORT: index.html 不在 asar 内，结构不符")
    html = read_inner(asar, ent, base)
    if MARKER in html:
        print("已经是注入状态，无需重复操作")
        return 0
    if LEGACY in html:
        raise SystemExit("ABORT: 检测到旧版注入（没有 data 标记）。\n"
                         "请先执行 uninstall 还原，再执行 install。")
    tag = make_tag(hud).encode()
    m = re.search(rb"<head>\r?\n", html)
    if not m or html.count(b"<head>") != 1:
        raise SystemExit("ABORT: index.html 结构与预期不符（也许 ZCode 版本变了），未做任何修改")
    new_html = html[:m.end()] + tag + html[m.end():]

    integ = ent["integrity"]
    if len(integ["blocks"]) != 1 or integ["blocks"][0] != integ["hash"] or len(new_html) > integ["blockSize"]:
        raise SystemExit("ABORT: integrity 块结构不是单块，或新内容超出单块上限")
    fsize = os.path.getsize(asar)
    orig = {"size": int(ent["size"]), "offset": int(ent["offset"]), "hash": integ["hash"]}
    new = {"size": len(new_html), "offset": fsize - base, "hash": hashlib.sha256(new_html).hexdigest()}
    new_raw = patched_header(raw, seg(orig["size"], orig["offset"], orig["hash"], integ["blockSize"]),
                             seg(new["size"], new["offset"], new["hash"], integ["blockSize"]))

    new_fsize = fsize + len(new_html)
    tmp = rewrite(asar, new_raw, new_html, new_fsize)
    ok, vent, vhtml = check(tmp, new["size"], new["offset"])
    if not ok or vhtml != new_html or os.path.getsize(tmp) != new_fsize \
            or not others_unchanged(header, json.loads(read_header(tmp)[0]), ent):
        os.remove(tmp)
        raise SystemExit("ABORT: 新包校验未通过，原文件未动")
    os.replace(tmp, asar)
    os.makedirs(os.path.dirname(side_path), exist_ok=True)
    with open(side_path, "w") as f:
        json.dump({"asar": os.path.realpath(asar), "orig": orig, "patched": new,
                   "orig_file_size": fsize, "patched_file_size": new_fsize,
                   "blockSize": integ["blockSize"], "tag": tag.decode(),
                   "hud": os.path.abspath(hud),
                   "installed_at": time.strftime("%Y-%m-%d %H:%M:%S")}, f, ensure_ascii=False, indent=1)
    print("已注入：index.html %d → %d 字节，新内容追加在尾部；其余条目未动" % (orig["size"], new["size"]))
    print("加载路径：%s" % file_url(hud))
    print("下一步：完全退出 ZCode 再打开（macOS 可运行 python3 tools/restart-zcode.py 20）")
    return 0


def cmd_uninstall(asar, side_path, _hud):
    raw, base = read_header(asar)
    ent = entry(json.loads(raw))
    if not os.path.exists(side_path):
        raise SystemExit("ABORT: 找不到安装记录 %s" % side_path)
    with open(side_path) as f:
        side = json.load(f)
    orig, new = side["orig"], side["patched"]
    if int(ent["offset"]) == orig["offset"] and int(ent["size"]) == orig["size"]:
        print("当前不是注入状态，无需卸载")
        return 0
    if int(ent["offset"]) != new["offset"] or int(ent["size"]) != new["size"] or ent["integrity"]["hash"] != new["hash"]:
        raise SystemExit("ABORT: 当前 index.html 条目与安装记录不符（ZCode 可能已升级），请人工核对")
    if MARKER not in read_inner(asar, ent, base) and LEGACY not in read_inner(asar, ent, base):
        raise SystemExit("ABORT: 当前条目里找不到注入标记")
    bs = side["blockSize"]
    new_raw = patched_header(raw, seg(new["size"], new["offset"], new["hash"], bs),
                             seg(orig["size"], orig["offset"], orig["hash"], bs))
    tmp = rewrite(asar, new_raw, b"", side["orig_file_size"])
    ok, _vent, vhtml = check(tmp, orig["size"], orig["offset"])
    sha1 = file_sha1(tmp)
    seal = seal_sha1(asar)
    if not ok or MARKER in vhtml or LEGACY in vhtml or os.path.getsize(tmp) != side["orig_file_size"]:
        os.remove(tmp)
        raise SystemExit("ABORT: 还原结果校验未通过，原文件未动")
    os.replace(tmp, asar)
    print("已卸载：index.html 条目复原，文件截回 %d 字节" % side["orig_file_size"])
    print("SHA-1       :", sha1)
    if seal:
        print("签名封印    :", seal)
        print("封印比对    :", "一致（逐字节回到厂商原包）" if seal == sha1 else "不一致，请人工核对")
    if side_path == SIDE and os.path.exists(SIDE):
        os.remove(SIDE)
    print("下一步：重启 ZCode，数据条即消失")
    return 0


def cmd_selftest(asar_arg, _side, hud):
    asar = find_asar(asar_arg)
    raw, base = read_header(asar)
    html = read_inner(asar, entry(json.loads(raw)), base)
    if MARKER in html or LEGACY in html:
        raise SystemExit("ABORT: 当前 app.asar 已处于注入状态，请先卸载或用 --asar 指定未注入副本再执行 selftest")
    d = tempfile.mkdtemp(prefix="devhud-selftest-")
    try:
        work = os.path.join(d, "app.asar")
        side = os.path.join(d, "side.json")
        shutil.copyfile(asar, work)
        seal = seal_sha1(asar)
        print("① 复制当前 app.asar 到临时目录…")
        if seal:
            print("   初始 SHA-1 与封印比对：", "一致" if file_sha1(work) == seal else "不一致")
        print("② 在副本上注入…")
        cmd_install(work, side, hud)
        raw, base = read_header(work)
        ent = entry(json.loads(raw))
        print("   注入后标记存在：", MARKER in read_inner(work, ent, base))
        print("③ 重复注入应被识别为已注入…")
        cmd_install(work, side, hud)
        print("④ 在副本上卸载…")
        cmd_uninstall(work, side, hud)
        ok = (file_sha1(work) == seal) if seal else True
        if seal:
            print("⑤ 卸载后 SHA-1 与封印比对：", "一致（逐字节回到厂商原包）" if ok else "不一致")
        print("⑥ 未注入状态下再卸载…")
        cmd_uninstall(work, side, hud)
        print("演练结论：", "通过" if ok else "失败")
        return 0 if ok else 1
    finally:
        shutil.rmtree(d, ignore_errors=True)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("cmd", choices=["status", "install", "uninstall", "selftest"])
    ap.add_argument("--asar", default=None, help="演练用：对指定副本操作")
    ap.add_argument("--hud", default=os.path.join(DEST, "hud.js"), help="hud.js 的绝对路径")
    a = ap.parse_args()
    hud = os.path.abspath(os.path.expanduser(a.hud))
    if a.cmd == "selftest":
        return cmd_selftest(a.asar, None, hud)
    if a.asar:
        target, side = a.asar, SIDE_DRYRUN
    else:
        target, side = find_asar(None), SIDE
    return {"status": cmd_status, "install": cmd_install, "uninstall": cmd_uninstall}[a.cmd](target, side, hud)


if __name__ == "__main__":
    sys.exit(main())
