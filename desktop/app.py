"""
pi-desktop 原生壳（Windows）

不是浏览器：用 pywebview 的 WebView2 后端开一个真正的原生窗口，
前端仍是 WSL 里那个 pi-desktop 服务（127.0.0.1:8899）。

启动逻辑：
  1. 探 /api/health
  2. 没起来就通过 wsl.exe 在 Ubuntu 里拉起 node server
  3. 起窗口，几何位置记到 %APPDATA%\\pi-desktop\\window.json
"""
from __future__ import annotations

import ctypes
import json
import os
import threading
import subprocess
import sys
import time
import urllib.error
import urllib.request

# 必须在任何窗口创建前声明 DPI 感知，否则 Windows 会按 125% 缩放虚拟化坐标，
# 导致 pywebview 按 1920x1080 算居中、实际窗口跑出 1536x864 的屏幕外。
try:
    ctypes.windll.shcore.SetProcessDpiAwareness(2)  # PER_MONITOR_AWARE
except Exception:
    try:
        ctypes.windll.user32.SetProcessDPIAware()
    except Exception:
        pass

# 关键：不设 AppUserModelID 的话，任务栏会一直用 pythonw.exe 的 Python 图标
try:
    ctypes.windll.shell32.SetCurrentProcessExplicitAppUserModelID("pi.desktop.client")
except Exception:
    pass

import webview
from pet_window import PetWindow

PORT = int(os.environ.get("PI_DESK_PORT", "8899"))
HOST = "127.0.0.1"
URL = f"http://{HOST}:{PORT}"
DISTRO = os.environ.get("PI_DESK_DISTRO", "Ubuntu")
WSL_DIR = os.environ.get("PI_DESK_WSL_DIR", "/home/gas/pi-project/pi-desktop")
WSL_USER = os.environ.get("PI_DESK_WSL_USER", "gas")

APP_DIR = os.path.join(os.environ.get("APPDATA", os.path.expanduser("~")), "pi-desktop")
GEOM_FILE = os.path.join(APP_DIR, "window.json")
LOG_FILE = os.path.join(APP_DIR, "app.log")
DEFAULT_W, DEFAULT_H = 1280, 800


def log(*args):
    """pythonw 下没有 stdout，所以同时写文件。"""
    line = "[pi-desktop] " + " ".join(str(a) for a in args)
    try:
        os.makedirs(APP_DIR, exist_ok=True)
        with open(LOG_FILE, "a", encoding="utf-8") as f:
            f.write(time.strftime("%m-%d %H:%M:%S ") + line + "\n")
    except Exception:
        pass
    try:
        print(line, flush=True)
    except Exception:
        pass


def healthy(timeout=2.0) -> bool:
    try:
        with urllib.request.urlopen(f"{URL}/api/health", timeout=timeout) as r:
            return r.status == 200
    except Exception:
        return False


_server_proc = None


def start_server() -> bool:
    """在 Ubuntu 里跑 node server。

    坑：不能 `setsid nohup node ... &` 后让 wsl.exe 立刻退出 —— WSL2 在这种
    无人持有的会话结束后会回收整个发行版（vmIdleTimeout），node 跟着被杀。
    这里改成让 wsl.exe 前台跑 node，由它一直持有会话；壳退出后 wsl.exe
    依然存活，所以后端也一直在（下次打开直接复用）。
    """
    global _server_proc
    inner = f"cd {WSL_DIR} && exec node server/index.js --port {PORT}"
    cmd = ["wsl.exe", "-d", DISTRO, "-u", WSL_USER, "--", "bash", "-lc", inner]
    DETACHED_PROCESS = 0x00000008
    CREATE_NO_WINDOW = 0x08000000
    try:
        _server_proc = subprocess.Popen(
            cmd,
            creationflags=DETACHED_PROCESS | CREATE_NO_WINDOW,
            stdin=subprocess.DEVNULL,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            close_fds=True,
        )
        log("已拉起 WSL 服务（wsl.exe 持有会话）")
        return True
    except Exception as e:
        log("拉起服务失败:", e)
        return False


def wait_healthy(seconds=40.0) -> bool:
    deadline = time.time() + seconds
    while time.time() < deadline:
        if healthy():
            return True
        time.sleep(0.6)
    return False


def screen_scale() -> float:
    try:
        return max(1.0, ctypes.windll.user32.GetDpiForSystem() / 96.0)
    except Exception:
        return 1.0


def config_pet_skin() -> str:
    try:
        with open(os.path.join(os.environ.get("PI_PET_DIR", r"D:\pi-pet"), "skins.json"), "r", encoding="utf-8-sig") as f:
            return json.load(f).get("skin") or ""
    except Exception:
        return ""


def work_area():
    """主屏工作区（扣掉任务栏）**逻辑像素** + DPI 缩放。

    pywebview 把 create_window 的 width/height/x/y 当逻辑像素，内部再乘 scale
    转物理像素（winforms.py: self.Size = initial_width * scale）。所以居中必须
    按逻辑工作区算，否则 125% 缩放下窗口会跑出屏幕。
    """
    scale = screen_scale()
    try:
        import clr  # pythonnet
        clr.AddReference("System.Windows.Forms")
        from System.Windows.Forms import Screen
        r = Screen.PrimaryScreen.WorkingArea
        return int(r.Width / scale), int(r.Height / scale), scale
    except Exception:
        return 1536, 816, scale


def load_geom():
    try:
        with open(GEOM_FILE, "r", encoding="utf-8") as f:
            g = json.load(f)
        w = int(g.get("width", DEFAULT_W))
        h = int(g.get("height", DEFAULT_H))
        x, y = g.get("x"), g.get("y")
        return w, h, x, y
    except Exception:
        return DEFAULT_W, DEFAULT_H, None, None


def save_geom(win):
    try:
        os.makedirs(APP_DIR, exist_ok=True)
        with open(GEOM_FILE, "w", encoding="utf-8") as f:
            json.dump({"width": win.width, "height": win.height, "x": win.x, "y": win.y}, f)
    except Exception as e:
        log("保存窗口位置失败:", e)


def dark_titlebar(win):
    """Windows 10/11 深色标题栏 + Win11 标题栏配色。"""
    try:
        hwnd = int(win.native.Handle.ToInt64())
        dwm = ctypes.windll.dwmapi
        one = ctypes.c_int(1)
        dwm.DwmSetWindowAttribute(hwnd, 20, ctypes.byref(one), ctypes.sizeof(one))  # DARK_MODE
        # Win11: DWMWA_CAPTION_COLOR = 35, COLORREF = 0x00BBGGRR
        color = ctypes.c_uint(0x0010100E)  # 深色 #0E1010 -> BGR
        dwm.DwmSetWindowAttribute(hwnd, 35, ctypes.byref(color), ctypes.sizeof(color))
        text = ctypes.c_uint(0x00ECE9E9)
        dwm.DwmSetWindowAttribute(hwnd, 36, ctypes.byref(text), ctypes.sizeof(text))
        log("标题栏已切深色")
    except Exception as e:
        log("深色标题栏失败（不影响使用）:", e)


def set_icon(win):
    """用桌宠的 ico 当窗口 + 任务栏图标。

    Form.Icon 只改窗口图标，任务栏按钮还可能显示 pythonw.exe 的图标；
    这里直接 WM_SETICON 设 ICON_BIG / ICON_SMALL，配合 AppUserModelID 才彻底。
    """
    ico = os.environ.get("PI_DESK_ICON", r"D:\pi-pet\pet.ico")
    if not os.path.exists(ico):
        return
    try:
        import clr
        clr.AddReference("System.Drawing")
        from System.Drawing import Icon
        win.native.Icon = Icon(ico)
    except Exception:
        pass

    try:
        user32 = ctypes.windll.user32
        IMAGE_ICON = 1
        LR_LOADFROMFILE = 0x10
        LR_DEFAULTSIZE = 0x40
        WM_SETICON = 0x0080
        hwnd = int(win.native.Handle.ToInt64())
        hicon = user32.LoadImageW(None, ico, IMAGE_ICON, 0, 0, LR_LOADFROMFILE | LR_DEFAULTSIZE)
        if hicon:
            user32.SendMessageW(hwnd, WM_SETICON, 1, hicon)  # ICON_BIG
            user32.SendMessageW(hwnd, WM_SETICON, 0, hicon)  # ICON_SMALL
            log("任务栏图标已设置")
    except Exception as e:
        log("WM_SETICON 失败（不影响使用）:", e)


def single_instance() -> bool:
    """命名互斥量：双击多次只开一个窗口。"""
    try:
        ctypes.windll.kernel32.CreateMutexW(None, False, "Local\\pi-desktop-single")
        return ctypes.windll.kernel32.GetLastError() != 183  # ERROR_ALREADY_EXISTS
    except Exception:
        return True


def main():
    if not single_instance():
        log("已经有一个实例在跑，退出")
        return

    if not healthy():
        log(f"{URL} 没响应，尝试拉起")
        start_server()
        if not wait_healthy():
            log("服务 40 秒内没起来，仍然打开窗口（会显示连接失败）")

    # 桌宠窗口：独立线程 + 分层窗口（真正透明，可全屏拖动）
    if os.environ.get("PI_DESK_NO_PET") != "1":
        try:
            pet_dir = os.environ.get("PI_PET_DIR", r"D:\pi-pet")
            pw = PetWindow(pet_dir, f"http://127.0.0.1:{PORT}",
                           skin=(config_pet_skin() or ""),
                           scale=float(os.environ.get("PI_PET_SCALE", "0.72")))
            threading.Thread(target=pw.start, daemon=True).start()
            log("桌宠窗口已启动")
            time.sleep(0.6)
        except Exception as e:
            log("桌宠窗口启动失败:", e)

    w, h, x, y = load_geom()
    aw, ah, scale = work_area()
    # 记下的几何可能来自换分辨率之前，越界就重新居中（全按逻辑像素）
    if x is None or y is None or x < -40 or y < -20 or x + w > aw + 20 or y + h > ah + 20:
        w = min(w, aw - 40)
        h = min(h, ah - 40)
        x = max(0, (aw - w) // 2)
        y = max(0, (ah - h) // 2 - 8)
    log(f"窗口 {w}x{h} @ ({x},{y})，逻辑工作区 {aw}x{ah}，DPI 缩放 {scale}")
    win = webview.create_window(
        "pi desktop",
        URL,
        width=w,
        height=h,
        x=x,
        y=y,
        min_size=(960, 620),
        background_color="#0E0E10",
    )

    def late_icon():
        # 坑：WM_SETICON 是同步 SendMessage，在 shown 里直接调会阻塞 WebView2 初始化，
        # 表现为窗口白屏、前端一个请求都不发。延后到页面开始加载之后再设。
        time.sleep(1.5)
        set_icon(win)

    def on_shown():
        dark_titlebar(win)
        threading.Thread(target=late_icon, daemon=True).start()

    win.events.shown += on_shown

    win.events.closing += lambda: save_geom(win)

    webview.start(
        debug=bool(os.environ.get("PI_DESK_DEBUG")),
        private_mode=False,
        storage_path=os.path.join(APP_DIR, "webview"),
    )


if __name__ == "__main__":
    main()
