"""
pi-desktop 原生壳（Windows）

不是浏览器：用 pywebview 的 WebView2 后端开一个真正的原生窗口，
前端仍是 WSL 里那个 pi-desktop 服务（默认 127.0.0.1:8900，可用 PI_DESK_PORT 覆盖）。

启动逻辑：
  1. 先开窗口显示内置 splash，不再空等后端
  2. 后台线程探 /api/health，没起来就通过 wsl.exe 在 Ubuntu 里拉起 node server
  3. 端口一通就把窗口切到前端（pi 本体可以继续在后台启动）
  4. 几何位置记到 %APPDATA%\\pi-desktop\\window.json
"""
from __future__ import annotations

import colorsys
import ctypes
import json
import os
import socket
import subprocess
import sys
import threading
import time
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

PORT = int(os.environ.get("PI_DESK_PORT", "8900"))
HOST = "127.0.0.1"
URL = f"http://{HOST}:{PORT}"
DISTRO = os.environ.get("PI_DESK_DISTRO", "Ubuntu")
WSL_DIR = os.environ.get("PI_DESK_WSL_DIR", "/home/gas/pi-project/pi-desktop")
WSL_USER = os.environ.get("PI_DESK_WSL_USER", "gas")

APP_DIR = os.environ.get("PI_DESK_APPDIR") or os.path.join(
    os.environ.get("APPDATA", os.path.expanduser("~")), "pi-desktop"
)
GEOM_FILE = os.path.join(APP_DIR, "window.json")
LOG_FILE = os.path.join(APP_DIR, "app.log")
DEFAULT_W, DEFAULT_H = 1280, 800
MIN_W, MIN_H = 960, 620   # 和 create_window 的 min_size 一致

BOOT_AT = time.time()
BACKEND_READY = threading.Event()
BACKEND_ERROR = None

SPLASH_HTML = r"""<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<style>
  :root { color-scheme: dark; }
  html, body { height: 100%; margin: 0; }
  body {
    background: #0e0e10;
    color: #e6e6e8;
    font: 13px/1.6 "Segoe UI Variable Text", "Segoe UI", "Microsoft YaHei UI", system-ui, sans-serif;
    display: flex; align-items: center; justify-content: center;
    -webkit-user-select: none; user-select: none;
  }
  .wrap { width: min(360px, 76vw); text-align: center; }
  .mark {
    width: 54px; height: 54px; margin: 0 auto 20px;
    border-radius: 15px;
    background: linear-gradient(145deg, #232326, #151517 72%);
    border: 1px solid #303035;
    box-shadow: 0 12px 36px rgba(0, 0, 0, .35);
    position: relative;
  }
  .mark::before {
    content: ""; position: absolute; inset: 17px;
    border-radius: 5px;
    background: linear-gradient(145deg, #9aa0a8, #4b5058);
    opacity: .9;
  }
  h1 { margin: 0 0 5px; font-size: 15px; font-weight: 600; letter-spacing: .2px; color: #ddd; }
  .sub { margin: 0; color: #77757a; font-size: 12px; }
  .bar {
    width: 168px; height: 2px; margin: 24px auto 12px;
    background: #212124; border-radius: 2px; overflow: hidden;
  }
  .bar i {
    display: block; width: 38%; height: 100%; border-radius: 2px;
    background: #7d838b;
    animation: slide 1.25s cubic-bezier(.45, .05, .55, .95) infinite;
  }
  @keyframes slide {
    0% { transform: translateX(-110%); }
    100% { transform: translateX(370%); }
  }
  .status { min-height: 19px; color: #aaa7a2; font-size: 12px; }
  .hint { min-height: 17px; margin-top: 6px; color: #615f63; font-size: 11px; }
</style>
</head>
<body>
  <div class="wrap">
    <div class="mark"></div>
    <h1>pi desktop</h1>
    <p class="sub">正在准备工作区</p>
    <div class="bar"><i></i></div>
    <div class="status" id="status">检查本地服务…</div>
    <div class="hint" id="hint"></div>
  </div>
  <script>
    window.setStatus = function (text, hint) {
      var s = document.getElementById('status');
      var h = document.getElementById('hint');
      if (s) s.textContent = text || '';
      if (h) h.textContent = hint || '';
    };
  </script>
</body>
</html>"""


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


def healthy(timeout=1.5) -> bool:
    """探本地服务：必须返回 pi-desktop 自己的健康标记才算健康（防止端口被别的程序占了误判）。"""
    try:
        with urllib.request.urlopen(f"{URL}/api/health", timeout=timeout) as r:
            if r.status != 200:
                return False
            try:
                data = json.loads(r.read().decode("utf-8"))
            except Exception:
                return False
            if not data.get("ok"):
                return False
            # 兼容旧后端（没有 app 字段）和新后端
            app_mark = data.get("app")
            return app_mark in (None, "", "pi-desktop")
    except Exception:
        return False


def probe_foreign(timeout=1.2) -> str:
    """端口有响应但不是 pi-desktop：抓一小段响应，写进日志/启动页方便排查。"""
    try:
        with urllib.request.urlopen(f"{URL}/api/health", timeout=timeout) as r:
            body = r.read(200).decode("utf-8", "replace").strip().replace("\n", " ")
            return f"HTTP {r.status} {body[:120]}"
    except Exception as e:
        return str(e)


def port_open(timeout=0.35) -> bool:
    """快速探端口：后端没起来时 urllib 在 Windows 上要等 1-2 秒，直接连 TCP 更快。"""
    try:
        with socket.create_connection((HOST, PORT), timeout=timeout):
            return True
    except OSError:
        return False


_server_proc = None

CREATE_NO_WINDOW = 0x08000000
CREATE_BREAKAWAY_FROM_JOB = 0x01000000


def start_server() -> bool:
    """在 Ubuntu 里跑 node server。

    坑 1：不能 `setsid nohup node ... &` 后让 wsl.exe 立刻退出 —— WSL2 在这种
    无人持有的会话结束后会回收整个发行版（vmIdleTimeout），node 跟着被杀。
    这里改成让 wsl.exe 前台跑 node，由它一直持有会话；壳退出后 wsl.exe
    依然存活，所以后端也一直在（下次打开直接复用）。

    坑 2：Win11 默认终端是 Windows Terminal，wsl.exe 默认会在任务栏开一个
    PseudoConsoleWindow。STARTF_USESHOWWINDOW + SW_HIDE 可以让它不显示。

    坑 3：PyInstaller 若把子进程放进 job 对象，壳退出时可能把 wsl.exe 一起
    带走，所以优先 CREATE_BREAKAWAY_FROM_JOB；不允许 breakaway 时再退回。
    """
    global _server_proc
    inner = f"cd {WSL_DIR} && exec node server/index.js --port {PORT}"
    cmd = ["wsl.exe", "-d", DISTRO, "-u", WSL_USER, "--", "bash", "-lc", inner]

    startupinfo = subprocess.STARTUPINFO()
    startupinfo.dwFlags |= subprocess.STARTF_USESHOWWINDOW
    startupinfo.wShowWindow = 0  # SW_HIDE

    last_err = None
    for flags in (CREATE_NO_WINDOW | CREATE_BREAKAWAY_FROM_JOB, CREATE_NO_WINDOW):
        try:
            _server_proc = subprocess.Popen(
                cmd,
                creationflags=flags,
                startupinfo=startupinfo,
                stdin=subprocess.DEVNULL,
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
                close_fds=True,
            )
            log(f"已拉起 WSL 服务（pid={_server_proc.pid}，flags=0x{flags:x}）")
            return True
        except OSError as e:
            last_err = e
    log("拉起服务失败:", last_err)
    return False


def ensure_backend(deadline_s: float = 60.0) -> bool:
    """确保 WSL 里的 node 服务可用；成功置 BACKEND_READY 并返回 True。"""
    global BACKEND_ERROR
    try:
        if port_open():
            if healthy():
                log("后端已在运行，直接复用")
                BACKEND_ERROR = None
                BACKEND_READY.set()
                return True
            info = probe_foreign()
            log(f"端口 {PORT} 有响应但不是 pi-desktop 健康服务（{info}），尝试重新拉起")
        else:
            log(f"端口 {PORT} 未监听，尝试拉起")
        if not start_server():
            BACKEND_ERROR = "拉起 WSL 后端失败（检查 WSL / wsl.exe 是否可用）"
            log(BACKEND_ERROR)
            return False
        deadline = time.time() + deadline_s
        while time.time() < deadline:
            if healthy():
                log(f"后端已就绪（{time.time() - BOOT_AT:.1f}s）")
                BACKEND_ERROR = None
                BACKEND_READY.set()
                return True
            time.sleep(0.4)
        BACKEND_ERROR = f"本地服务 {int(deadline_s)} 秒内没响应（{URL}）"
        log(BACKEND_ERROR)
        return False
    except Exception as e:
        BACKEND_ERROR = f"后端启动异常：{e}"
        log(BACKEND_ERROR)
        return False


def set_splash(win, text, hint=""):
    try:
        win.evaluate_js(
            "window.setStatus && window.setStatus(%s, %s)"
            % (json.dumps(text, ensure_ascii=False), json.dumps(hint, ensure_ascii=False))
        )
    except Exception:
        pass


def boot_worker(win):
    """splash 显示期间的后台任务：等后端（失败自动重试）-> 切到正式页面。"""
    last = None
    round_no = 1
    while not BACKEND_READY.is_set():
        if BACKEND_ERROR:
            # 不放弃：WSL 刚重启/端口被占时自动重试，用户不用关窗口
            set_splash(win, "连接失败，正在自动重试…", f"{BACKEND_ERROR}（第 {round_no} 次重试）")
            log("后端未就绪，3 秒后重试:", BACKEND_ERROR)
            round_no += 1
            time.sleep(3.0)
            ensure_backend()
            continue
        elapsed = time.time() - BOOT_AT
        if elapsed < 1.0:
            msg, hint = "检查本地服务…", f"127.0.0.1:{PORT}"
        elif elapsed < 8:
            msg, hint = "正在启动 WSL 后端…", "冷启动时 WSL / node 需要几秒"
        else:
            msg, hint = "等待本地服务响应…", f"已等待 {int(elapsed)} 秒"
        if (msg, hint) != last:
            set_splash(win, msg, hint)
            last = (msg, hint)
        time.sleep(0.35)

    log(f"载入前端（{time.time() - BOOT_AT:.1f}s）")
    try:
        win.load_url(URL)
        start_watchdog(win)
    except Exception as e:
        log("载入前端失败:", e)


# 页内断线提示条（后端中途挂掉/WSL 重启时盖在页面上，恢复后自动消失）
RECONNECT_JS = r"""
(function () {
  var id = '__piReconnectBar';
  var el = document.getElementById(id);
  if (!el) {
    el = document.createElement('div');
    el.id = id;
    el.textContent = '与本地服务断开，正在自动重连…';
    el.style.cssText = 'position:fixed;left:50%;top:0;transform:translateX(-50%);z-index:99999;' +
      'background:#3a3226;color:#e6e6e8;border:1px solid #6b5a3a;border-top:0;' +
      'padding:5px 16px;border-radius:0 0 8px 8px;font:12px/1.6 "Segoe UI",system-ui,sans-serif;' +
      'box-shadow:0 4px 16px rgba(0,0,0,.35)';
    document.body && document.body.appendChild(el);
  }
})();
"""
RECOVERED_JS = r"""
(function () {
  var el = document.getElementById('__piReconnectBar');
  if (el) el.remove();
  try { window.__refreshWorkbench && window.__refreshWorkbench(); } catch (e) {}
  try { window.dispatchEvent(new Event('focus')); } catch (e) {}
})();
"""


def start_watchdog(win):
    """窗口加载后持续探活：服务挂了给出页内提示并自动拉回后端。"""
    def loop():
        fails = 0
        warned = False
        while True:
            time.sleep(4.0)
            if healthy(timeout=1.2):
                fails = 0
                if warned:
                    warned = False
                    log("本地服务已恢复")
                    try: win.evaluate_js(RECOVERED_JS)
                    except Exception: pass
                continue
            fails += 1
            if fails < 2:
                continue
            if not warned:
                warned = True
                log("检测到本地服务断开，开始自动重连")
                try: win.evaluate_js(RECONNECT_JS)
                except Exception: pass
            # 后端可能进程没了（WSL 重启等）：重新拉起；已有进程在跑时 ensure_backend 会直接复用
            try:
                if port_open() and healthy(timeout=1.0):
                    continue
                if BACKEND_ERROR is None or not port_open():
                    start_server()
                deadline = time.time() + 20
                ok = False
                while time.time() < deadline:
                    if healthy(timeout=1.0):
                        ok = True
                        break
                    time.sleep(0.5)
                if ok:
                    log("本地服务重连成功")
                    warned = False
                    fails = 0
                    try: win.evaluate_js(RECOVERED_JS)
                    except Exception: pass
            except Exception as e:
                log("自动重连异常:", e)
    threading.Thread(target=loop, name="backend-watchdog", daemon=True).start()


def screen_scale() -> float:
    try:
        return max(1.0, ctypes.windll.user32.GetDpiForSystem() / 96.0)
    except Exception:
        return 1.0


class RECT(ctypes.Structure):
    _fields_ = [
        ("left", ctypes.c_long),
        ("top", ctypes.c_long),
        ("right", ctypes.c_long),
        ("bottom", ctypes.c_long),
    ]


def work_area():
    """主屏工作区（扣掉任务栏）**逻辑像素** + DPI 缩放。

    pywebview 把 create_window 的 width/height/x/y 当逻辑像素，内部再乘 scale
    转物理像素（winforms.py: self.Size = initial_width * scale）。所以居中必须
    按逻辑工作区算，否则 125% 缩放下窗口会跑出屏幕。

    原来走 pythonnet/System.Windows.Forms，光 clr.AddReference 就要几百毫秒；
    这里直接用 ctypes 的 SPI_GETWORKAREA。
    """
    scale = screen_scale()
    try:
        r = RECT()
        SPI_GETWORKAREA = 0x0030
        if not ctypes.windll.user32.SystemParametersInfoW(SPI_GETWORKAREA, 0, ctypes.byref(r), 0):
            raise ctypes.WinError()
        return int((r.right - r.left) / scale), int((r.bottom - r.top) / scale), scale
    except Exception:
        return 1536, 816, scale


def load_geom():
    try:
        with open(GEOM_FILE, "r", encoding="utf-8") as f:
            g = json.load(f)
        w = int(g.get("width", DEFAULT_W))
        h = int(g.get("height", DEFAULT_H))
        x, y = g.get("x"), g.get("y")
        # 窗口最小化时记下来的是畸形尺寸（比如 159x27 @ -25600），别拿它当初始窗口
        if w < MIN_W or h < MIN_H:
            log(f"窗口记录异常 {w}x{h}，回退默认尺寸")
            return DEFAULT_W, DEFAULT_H, None, None
        return w, h, x, y
    except Exception:
        return DEFAULT_W, DEFAULT_H, None, None


def save_geom(win):
    try:
        w, h = int(win.width), int(win.height)
        # 最小化 / 隐藏状态下的尺寸不可用，别覆盖掉上一次的好记录
        if w < MIN_W or h < MIN_H:
            log(f"跳过保存异常窗口尺寸 {w}x{h}")
            return
        os.makedirs(APP_DIR, exist_ok=True)
        with open(GEOM_FILE, "w", encoding="utf-8") as f:
            json.dump({"width": w, "height": h, "x": win.x, "y": win.y}, f)
    except Exception as e:
        log("保存窗口位置失败:", e)


def _system_theme_dark() -> bool:
    """读 Windows 个性化里的应用深浅色；读不到按浅色处理。"""
    try:
        import winreg
        with winreg.OpenKey(
            winreg.HKEY_CURRENT_USER,
            r"Software\Microsoft\Windows\CurrentVersion\Themes\Personalize",
        ) as k:
            val, _ = winreg.QueryValueEx(k, "AppsUseLightTheme")
            return int(val) == 0
    except Exception:
        return False


def _resolve_titlebar_dark(theme) -> bool:
    t = str(theme or "").strip().lower()
    if t == "dark":
        return True
    if t == "light":
        return False
    return _system_theme_dark()


def _css_color_to_colorref(value):
    """把 CSS rgb()/hex 颜色转成 Win32 COLORREF (0x00BBGGRR)；解析失败返回 None。"""
    try:
        raw = str(value or "").strip()
        if raw.startswith("rgb"):
            nums = raw[raw.find("(") + 1: raw.find(")")].split(",")
            r, g, b = (int(float(nums[i].strip())) for i in range(3))
        else:
            h = raw.lstrip("#")
            if len(h) == 3:
                h = "".join(c * 2 for c in h)
            if len(h) != 6:
                return None
            r, g, b = int(h[0:2], 16), int(h[2:4], 16), int(h[4:6], 16)
        return (max(0, min(255, r))) | ((max(0, min(255, g))) << 8) | ((max(0, min(255, b))) << 16)
    except Exception:
        return None


def _hsl_to_rgb(h, s, l):
    r, g, b = colorsys.hls_to_rgb((float(h) % 360) / 360.0, max(0.0, min(100.0, l)) / 100.0, max(0.0, min(100.0, s)) / 100.0)
    return tuple(int(round(x * 255)) for x in (r, g, b))


def _rgb_css(rgb):
    return "rgb(%d, %d, %d)" % rgb


def _resolve_titlebar_from_api():
    """旧后端（brief 里没有 theme/uiTheme）兜底：读设置与当前主题，按前端同一套 hsl 规则算标题栏颜色。"""
    try:
        with urllib.request.urlopen(f"{URL}/api/settings", timeout=1.0) as r:
            st = (json.loads(r.read().decode("utf-8")) or {}).get("settings") or {}
        mode = str(st.get("theme") or "").lower()
        dark = _system_theme_dark() if mode == "system" or not mode else (mode == "dark")
        active_id = (st.get("themes") or {}).get("active") or ""
        if active_id:
            try:
                with urllib.request.urlopen(f"{URL}/api/themes", timeout=1.0) as r:
                    data = json.loads(r.read().decode("utf-8")) or {}
                t = next((x for x in (data.get("list") or []) if x.get("id") == active_id), None)
                if t:
                    h = float(t.get("hue") or 220)
                    sat = float(t.get("sat") or 32)
                    if dark:
                        bg = _hsl_to_rgb(h, sat * 0.22, 7.5)
                        fg = _hsl_to_rgb(h, 14, 94)
                        border = _hsl_to_rgb(h, sat * 0.26, 22)
                    else:
                        bg = _hsl_to_rgb(h, sat * 0.36, 95)
                        fg = _hsl_to_rgb(h, 22, 13.5)
                        border = _hsl_to_rgb(h, sat * 0.44, 85.5)
                    return dark, {"bg": _rgb_css(bg), "fg": _rgb_css(fg), "border": _rgb_css(border)}
            except Exception:
                pass
        return dark, None
    except Exception:
        return _system_theme_dark(), None


def set_titlebar_theme(win, dark: bool, colors=None):
    """Windows 标题栏跟随应用主题与当前背景色。

    DWMWA_USE_IMMERSIVE_DARK_MODE(20/19) 控制系统按钮与旧系统深浅；
    Win11 用 DWMWA_CAPTION_COLOR(35) / TEXT_COLOR(36) / BORDER_COLOR(34)
    直接套用与页面一致的配色；Win10 不支持时自动退回系统浅/深标题栏。
    colors 可传 {"bg": "rgb(...)", "fg": "...", "border": "..."}（来自前端实时计算值）。
    """
    try:
        hwnd = int(win.native.Handle.ToInt64())
        dwm = ctypes.windll.dwmapi
        try:
            dwm.DwmSetWindowAttribute.argtypes = [ctypes.c_void_p, ctypes.c_uint, ctypes.c_void_p, ctypes.c_uint]
            dwm.DwmSetWindowAttribute.restype = ctypes.c_long
        except Exception:
            pass
        flag = ctypes.c_int(1 if dark else 0)
        hr = dwm.DwmSetWindowAttribute(hwnd, 20, ctypes.byref(flag), ctypes.sizeof(flag))
        if hr != 0:
            dwm.DwmSetWindowAttribute(hwnd, 19, ctypes.byref(flag), ctypes.sizeof(flag))  # 旧版 Win10
        if dark:
            caption, text_col, border = 0x0015110F, 0x00F6F2F0, 0x003C312B  # #0F1115 / #F0F2F6 / #2B313C
        else:
            caption, text_col, border = 0x00ECF2F5, 0x001D2327, 0x00CCD9E0  # #F5F2EC / #27231D / #E0D9CC
        if isinstance(colors, dict):
            caption = _css_color_to_colorref(colors.get("bg")) or caption
            text_col = _css_color_to_colorref(colors.get("fg")) or text_col
            border = _css_color_to_colorref(colors.get("border")) or border
        for attr, val in ((35, caption), (36, text_col), (34, border)):
            color = ctypes.c_uint(val)
            dwm.DwmSetWindowAttribute(hwnd, attr, ctypes.byref(color), ctypes.sizeof(color))
        try:
            # 让非客户区立即重绘
            user32 = ctypes.windll.user32
            SWP_FLAGS = 0x0001 | 0x0002 | 0x0004 | 0x0010 | 0x0020  # NOSIZE|NOMOVE|NOZORDER|NOACTIVATE|FRAMECHANGED
            user32.SetWindowPos(hwnd, 0, 0, 0, 0, 0, SWP_FLAGS)
        except Exception:
            pass
        if _TRAY.get("titlebar_dark") != dark:
            _TRAY["titlebar_dark"] = dark
            log("标题栏已切" + ("深色" if dark else "浅色"))
    except Exception as e:
        log("标题栏主题设置失败（不影响使用）:", e)


def icon_path() -> str:
    """窗口 / 任务栏图标，按部署位置找，找不到再退回约定路径。"""
    env = os.environ.get("PI_DESK_ICON")
    if env:
        return env
    here = os.path.dirname(
        os.path.abspath(sys.executable if getattr(sys, "frozen", False) else __file__)
    )
    for p in (
        os.path.join(here, "pet", "pet.ico"),
        os.path.join(here, "..", "pet", "pet.ico"),
        os.path.join(here, "..", "..", "pet", "pet.ico"),
        r"D:\pi-project\pi-desktop\pet\pet.ico",
    ):
        if os.path.exists(p):
            return os.path.abspath(p)
    return r"D:\pi-project\pi-desktop\pet\pet.ico"


def set_icon(win):
    """用桌宠的 ico 当窗口 + 任务栏图标。

    Form.Icon 只改窗口图标，任务栏按钮还可能显示 pythonw.exe 的图标；
    这里直接 WM_SETICON 设 ICON_BIG / ICON_SMALL，配合 AppUserModelID 才彻底。
    """
    ico = icon_path()
    if not os.path.exists(ico):
        log("图标不存在（跳过）:", ico)
        return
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
            log("任务栏图标已设置:", ico)
    except Exception as e:
        log("WM_SETICON 失败（不影响使用）:", e)


# ---- 桌宠联动：壳退场，桌宠一起退场 ----
#
# 桌宠（pet.ps1）不是壳的子进程，是后端（WSL 里的 node）用 Start-Process
# detached 拉起来的，所以关窗口它不会跟着没，会变成孤儿趴在桌面上。
# 这里两个兜底都上：
#   1. 正常关窗 -> 写 quit.flag，桌宠看门狗 1 秒内轮询到就自己关
#   2. 壳被强杀 / 崩了（closing 不触发）-> 桌宠靠 -ParentPid 看门狗自己关
# 第 2 条需要壳把 pid 交给桌宠侧，即下面的 shell.pid（server/pet.js 会读）。
PET_WIN_DIR = os.environ.get("PI_PET_WIN_DIR", r"D:\pi-project\pi-desktop\pet")
PET_PID_FILE = "shell.pid"


def pet_dir() -> str:
    """本实例的桌宠运行目录：quit.flag / shell.pid 放这（和 server/pet.js 同一套端口隔离规则）。

    8900 正式实例 -> pet；其它端口（如 8898 调试实例）-> pet-<port>，避免两个壳互相写退出标记。
    共享的皮肤/余额/脚本仍在 pet 目录，仅运行态文件隔离。
    """
    if os.environ.get("PI_PET_WIN_DIR"):
        return PET_WIN_DIR
    base = PET_WIN_DIR
    if PORT != 8900:
        d = f"{base}-{PORT}"
        try:
            os.makedirs(d, exist_ok=True)
        except Exception:
            pass
        return d
    if os.path.isdir(base):
        return base
    here = os.path.dirname(
        os.path.abspath(sys.executable if getattr(sys, "frozen", False) else __file__)
    )
    for p in (os.path.join(here, "pet"), os.path.join(here, "..", "pet")):
        if os.path.isdir(p):
            return os.path.abspath(p)
    return base


def write_shell_pid():
    """把自己的 pid 登记给桌宠侧。

    server/pet.js 拉起 pet.ps1 时读这个文件，作为 -ParentPid 传进去；
    壳被任务管理器杀掉 / 崩溃时（closing 事件不会触发），桌宠靠父进程看门狗
    1 秒内自己退场，不留孤儿。
    """
    try:
        d = pet_dir()
        if not os.path.isdir(d):
            return
        with open(os.path.join(d, PET_PID_FILE), "w", encoding="utf-8") as f:
            f.write(str(os.getpid()))
        log(f"壳 pid 已登记（{d}）")
    except Exception as e:
        log("写 shell.pid 失败（不影响使用）:", e)


def clear_shell_pid():
    """只删自己写的那份，别踩到另一个实例（调试实例）的记录。"""
    p = os.path.join(pet_dir(), PET_PID_FILE)
    try:
        with open(p, "r", encoding="utf-8") as f:
            if f.read().strip() != str(os.getpid()):
                return
        os.remove(p)
    except Exception:
        pass


def stop_pet(reason: str) -> bool:
    """收掉桌宠：写 quit.flag，pet.ps1 的看门狗 1 秒内轮询到就自己关。

    故意不走 HTTP /api/pet/stop：后端可能已经死了，而且那边要等最长 6 秒才
    返回，会把窗口卡在退出上。标记文件由桌宠退出时自己删掉（pet.ps1
    Close-Pet），所以不会残留、误伤下一次启动。
    """
    flag = os.path.join(pet_dir(), "quit.flag")
    try:
        os.makedirs(os.path.dirname(flag), exist_ok=True)
        with open(flag, "w", encoding="utf-8") as f:
            f.write(str(int(time.time())))
        log(f"桌宠退出标记已写入（{reason}）: {flag}")
        return True
    except Exception as e:
        log("写桌宠退出标记失败:", e)
        return False


def single_instance() -> bool:
    """命名互斥量：双击多次只开一个窗口。"""
    try:
        name = os.environ.get("PI_DESK_MUTEX", "Local\\pi-desktop-single")
        ctypes.windll.kernel32.CreateMutexW(None, False, name)
        return ctypes.windll.kernel32.GetLastError() != 183  # ERROR_ALREADY_EXISTS
    except Exception:
        return True


# ================= Windows 托盘 + 原生通知 =================
#
# 用 ctypes 直接调 Shell_NotifyIconW（不引入 pystray 等新依赖）：
#   - 托盘图标常驻，双击/左键回到主窗口，右键菜单（显示主窗口 / 退出）
#   - 定时轮询 /api/workbench/brief：待审批时换警示图标 + 气泡“等你确认”
#   - 任务完成 / 失败也发气泡；点击气泡回到窗口并让前端打开审批中心 / 对齐会话
# pywebview 没有内置托盘 API，这里起一个独立的 Win32 消息循环线程。

_WINFUNCTYPE = getattr(ctypes, "WINFUNCTYPE", None) or ctypes.CFUNCTYPE
_LRESULT = ctypes.c_ssize_t
WNDPROC = _WINFUNCTYPE(_LRESULT, ctypes.c_void_p, ctypes.c_uint, ctypes.c_size_t, ctypes.c_ssize_t)


class POINT(ctypes.Structure):
    _fields_ = [("x", ctypes.c_long), ("y", ctypes.c_long)]


class MSG(ctypes.Structure):
    _fields_ = [
        ("hwnd", ctypes.c_void_p),
        ("message", ctypes.c_uint),
        ("wParam", ctypes.c_size_t),
        ("lParam", ctypes.c_ssize_t),
        ("time", ctypes.c_uint32),
        ("pt", POINT),
        ("lPrivate", ctypes.c_uint32),
    ]


class WNDCLASSW(ctypes.Structure):
    _fields_ = [
        ("style", ctypes.c_uint),
        ("lpfnWndProc", WNDPROC),
        ("cbClsExtra", ctypes.c_int),
        ("cbWndExtra", ctypes.c_int),
        ("hInstance", ctypes.c_void_p),
        ("hIcon", ctypes.c_void_p),
        ("hCursor", ctypes.c_void_p),
        ("hbrBackground", ctypes.c_void_p),
        ("lpszMenuName", ctypes.c_wchar_p),
        ("lpszClassName", ctypes.c_wchar_p),
    ]


class NOTIFYICONDATAW(ctypes.Structure):
    _fields_ = [
        ("cbSize", ctypes.c_uint32),
        ("hWnd", ctypes.c_void_p),
        ("uID", ctypes.c_uint32),
        ("uFlags", ctypes.c_uint32),
        ("uCallbackMessage", ctypes.c_uint32),
        ("hIcon", ctypes.c_void_p),
        ("szTip", ctypes.c_wchar * 128),
        ("dwState", ctypes.c_uint32),
        ("dwStateMask", ctypes.c_uint32),
        ("szInfo", ctypes.c_wchar * 256),
        ("uVersion", ctypes.c_uint32),
        ("szInfoTitle", ctypes.c_wchar * 64),
        ("dwInfoFlags", ctypes.c_uint32),
        ("guidItem", ctypes.c_byte * 16),
        ("hBalloonIcon", ctypes.c_void_p),
    ]


WM_CLOSE = 0x0010
WM_DESTROY = 0x0002
WM_COMMAND = 0x0111
WM_APP = 0x8000
WM_LBUTTONUP = 0x0202
WM_LBUTTONDBLCLK = 0x0203
WM_RBUTTONUP = 0x0205
TRAY_CALLBACK = WM_APP + 20
NIN_BALLOONUSERCLICK = 0x0405
NIM_ADD, NIM_MODIFY, NIM_DELETE = 0, 1, 2
NIF_MESSAGE, NIF_ICON, NIF_TIP, NIF_INFO = 0x1, 0x2, 0x4, 0x10
NIIF_INFO, NIIF_WARNING = 0x1, 0x2
NIF_STATE = 0x8

MENU_SHOW = 1001
MENU_EXIT = 1002

_TRAY = {
    "hwnd": None,
    "main_hwnd": None,
    "win": None,
    "wndproc": None,
    "tip": "pi desktop",
    "icon": None,
    "alert_icon": None,
    "normal_icon": None,
    "click_action": None,
    "titlebar_dark": None,
    "titlebar_sig": None,
}
_TRAY_STOP = threading.Event()
_TRAY_STARTED = False


def _win32_api():
    """设置好 restype/argtypes，避免 64 位下句柄被默认 c_int 截断。"""
    user32 = ctypes.windll.user32
    shell32 = ctypes.windll.shell32
    kernel32 = ctypes.windll.kernel32

    user32.DefWindowProcW.restype = ctypes.c_ssize_t
    user32.DefWindowProcW.argtypes = [ctypes.c_void_p, ctypes.c_uint, ctypes.c_size_t, ctypes.c_ssize_t]
    user32.RegisterClassW.restype = ctypes.c_uint16
    user32.RegisterClassW.argtypes = [ctypes.POINTER(WNDCLASSW)]
    user32.CreateWindowExW.restype = ctypes.c_void_p
    user32.CreateWindowExW.argtypes = [
        ctypes.c_uint32, ctypes.c_wchar_p, ctypes.c_wchar_p, ctypes.c_uint32,
        ctypes.c_int, ctypes.c_int, ctypes.c_int, ctypes.c_int,
        ctypes.c_void_p, ctypes.c_void_p, ctypes.c_void_p, ctypes.c_void_p,
    ]
    user32.LoadImageW.restype = ctypes.c_void_p
    user32.LoadImageW.argtypes = [ctypes.c_void_p, ctypes.c_wchar_p, ctypes.c_uint, ctypes.c_int, ctypes.c_int, ctypes.c_uint]
    user32.LoadIconW.restype = ctypes.c_void_p
    user32.LoadIconW.argtypes = [ctypes.c_void_p, ctypes.c_void_p]
    user32.DestroyWindow.argtypes = [ctypes.c_void_p]
    user32.PostMessageW.restype = ctypes.c_int
    user32.PostMessageW.argtypes = [ctypes.c_void_p, ctypes.c_uint, ctypes.c_size_t, ctypes.c_ssize_t]
    user32.PostQuitMessage.argtypes = [ctypes.c_int]
    user32.GetMessageW.restype = ctypes.c_int
    user32.GetMessageW.argtypes = [ctypes.POINTER(MSG), ctypes.c_void_p, ctypes.c_uint, ctypes.c_uint]
    user32.TranslateMessage.argtypes = [ctypes.POINTER(MSG)]
    user32.DispatchMessageW.restype = ctypes.c_ssize_t
    user32.DispatchMessageW.argtypes = [ctypes.POINTER(MSG)]
    user32.CreatePopupMenu.restype = ctypes.c_void_p
    user32.AppendMenuW.argtypes = [ctypes.c_void_p, ctypes.c_uint, ctypes.c_size_t, ctypes.c_wchar_p]
    user32.TrackPopupMenu.argtypes = [ctypes.c_void_p, ctypes.c_uint, ctypes.c_int, ctypes.c_int, ctypes.c_int, ctypes.c_void_p, ctypes.c_void_p]
    user32.DestroyMenu.argtypes = [ctypes.c_void_p]
    user32.GetCursorPos.argtypes = [ctypes.POINTER(POINT)]
    user32.IsIconic.restype = ctypes.c_int
    user32.IsIconic.argtypes = [ctypes.c_void_p]
    user32.ShowWindow.argtypes = [ctypes.c_void_p, ctypes.c_int]
    user32.SetForegroundWindow.argtypes = [ctypes.c_void_p]
    user32.GetForegroundWindow.restype = ctypes.c_void_p

    kernel32.GetModuleHandleW.restype = ctypes.c_void_p
    kernel32.GetModuleHandleW.argtypes = [ctypes.c_wchar_p]

    shell32.Shell_NotifyIconW.restype = ctypes.c_int
    shell32.Shell_NotifyIconW.argtypes = [ctypes.c_uint32, ctypes.POINTER(NOTIFYICONDATAW)]
    return user32, shell32, kernel32


def _tray_nid(flags: int) -> NOTIFYICONDATAW:
    nid = NOTIFYICONDATAW()
    nid.cbSize = ctypes.sizeof(NOTIFYICONDATAW)
    nid.hWnd = _TRAY.get("hwnd")
    nid.uID = 1
    nid.uFlags = flags
    nid.uCallbackMessage = TRAY_CALLBACK
    if flags & NIF_ICON:
        nid.hIcon = _TRAY.get("icon") or _TRAY.get("normal_icon")
    if flags & NIF_TIP:
        nid.szTip = (_TRAY.get("tip") or "pi desktop")[:127]
    return nid


def _tray_modify(flags: int) -> None:
    try:
        _user32, shell32, _k = _win32_api()
        nid = _tray_nid(flags)
        shell32.Shell_NotifyIconW(NIM_MODIFY, ctypes.byref(nid))
    except Exception as e:
        log("托盘更新失败:", e)


def _tray_balloon(title: str, body: str, kind: str = "info", action=None) -> None:
    """用托盘图标的 NIF_INFO 气泡弹系统通知（无额外依赖）。"""
    try:
        _user32, shell32, _k = _win32_api()
        nid = _tray_nid(NIF_ICON | NIF_TIP | NIF_INFO)
        nid.szInfoTitle = (title or "pi desktop")[:63]
        nid.szInfo = (body or "")[:255]
        nid.dwInfoFlags = NIIF_WARNING if kind in ("warning", "approval") else NIIF_INFO
        _TRAY["click_action"] = action
        shell32.Shell_NotifyIconW(NIM_MODIFY, ctypes.byref(nid))
    except Exception as e:
        log("托盘通知失败:", e)


def _run_js_async(win, js: str) -> None:
    """在独立线程里执行前端 JS，避免 WebView2 阻塞托盘/轮询线程导致界面卡死。"""
    def _worker():
        try:
            time.sleep(0.12)  # 先让窗口恢复绘制
            win.evaluate_js(js)
        except Exception as e:
            log("前端回调失败（不影响使用）:", e)
    threading.Thread(target=_worker, name="focus-js", daemon=True).start()


def _action_to_js(action):
    kind, payload = action if isinstance(action, (tuple, list)) else (action, None)
    if kind == "approval":
        if payload:
            return "window.__openApprovalCenter && window.__openApprovalCenter(%s)" % json.dumps(str(payload))
        return "window.__openApprovalCenter && window.__openApprovalCenter()"
    if kind == "run":
        return "window.__focusFromNotification && window.__focusFromNotification(%s)" % json.dumps(payload or "")
    if kind == "settings":
        return "window.__openPetSettings && window.__openPetSettings()"
    if kind == "error":
        return "window.__focusError && window.__focusError(%s)" % json.dumps(payload or "")
    if kind == "workbench":
        return "window.__focusWorkbench && window.__focusWorkbench()"
    return ""


def _focus_main(action=None, run_js: bool = True) -> None:
    """把主窗口拉到前台；需要时异步回调前端 JS。"""
    hwnd = _TRAY.get("main_hwnd")
    if hwnd:
        try:
            user32, _s, _k = _win32_api()
            user32.ShowWindow(hwnd, 9 if user32.IsIconic(hwnd) else 5)  # SW_RESTORE / SW_SHOW
            user32.SetForegroundWindow(hwnd)
        except Exception as e:
            log("托盘唤醒窗口失败:", e)
    win = _TRAY.get("win")
    if win and action and run_js:
        try:
            js = _action_to_js(action)
            if js:
                _run_js_async(win, js)
        except Exception as e:
            log("托盘点击回调前端失败:", e)


def _show_tray_menu(hwnd) -> None:
    try:
        user32, _s, _k = _win32_api()
        menu = user32.CreatePopupMenu()
        if not menu:
            return
        user32.AppendMenuW(menu, 0, MENU_SHOW, "显示主窗口")
        user32.AppendMenuW(menu, 0, MENU_EXIT, "退出")
        pt = POINT()
        user32.GetCursorPos(ctypes.byref(pt))
        # TPM_RETURNCMD | TPM_NONOTIFY；先 SetForegroundWindow 再弹菜单，否则点别处菜单不消失
        user32.SetForegroundWindow(hwnd)
        cmd = user32.TrackPopupMenu(menu, 0x0100 | 0x0000, pt.x, pt.y, 0, hwnd, None)
        user32.DestroyMenu(menu)
        if cmd == MENU_SHOW:
            _focus_main(None)
        elif cmd == MENU_EXIT:
            main_hwnd = _TRAY.get("main_hwnd")
            if main_hwnd:
                user32.PostMessageW(main_hwnd, WM_CLOSE, 0, 0)
    except Exception as e:
        log("托盘菜单失败:", e)


def _tray_wndproc(hwnd, msg, wparam, lparam):
    try:
        user32, shell32, _k = _win32_api()
        if msg == TRAY_CALLBACK:
            code = int(lparam) & 0xFFFF
            if code in (WM_LBUTTONUP, WM_LBUTTONDBLCLK):
                _focus_main(None)
            elif code == WM_RBUTTONUP:
                _show_tray_menu(hwnd)
            elif code == NIN_BALLOONUSERCLICK:
                act = _TRAY.get("click_action")
                _TRAY["click_action"] = None
                _focus_main(act)
            return 0
        if msg == WM_COMMAND:
            cmd = int(wparam) & 0xFFFF
            if cmd == MENU_SHOW:
                _focus_main(None)
            elif cmd == MENU_EXIT:
                main_hwnd = _TRAY.get("main_hwnd")
                if main_hwnd:
                    user32.PostMessageW(main_hwnd, WM_CLOSE, 0, 0)
            return 0
        if msg == WM_CLOSE:
            user32.DestroyWindow(hwnd)
            return 0
        if msg == WM_DESTROY:
            try:
                nid = _tray_nid(0)
                shell32.Shell_NotifyIconW(NIM_DELETE, ctypes.byref(nid))
            except Exception:
                pass
            _TRAY["hwnd"] = None
            user32.PostQuitMessage(0)
            return 0
    except Exception as e:
        log("托盘消息处理失败:", e)
    try:
        return ctypes.windll.user32.DefWindowProcW(hwnd, msg, wparam, lparam)
    except Exception:
        return 0


def _fetch_brief(timeout=1.2):
    try:
        with urllib.request.urlopen(f"{URL}/api/workbench/brief", timeout=timeout) as r:
            if r.status != 200:
                return None
            return json.loads(r.read().decode("utf-8"))
    except Exception:
        return None


def _tray_poll_loop() -> None:
    """轮询工作台摘要：更新托盘图标/提示，待审批与任务结束弹系统气泡。"""
    last_approval_sig = ""
    last_run = None
    last_ui_action = 0
    last_boot_id = None
    while not _TRAY_STOP.wait(0.4):
        brief = _fetch_brief()
        if not brief:
            continue
        try:
            # 标题栏跟随应用主题：优先使用前端上报的实时计算色（含自定义主题色相）
            win_obj = _TRAY.get("win")
            if win_obj is not None:
                ui_theme = brief.get("uiTheme") or None
                if isinstance(ui_theme, dict) and (ui_theme.get("bg") or ui_theme.get("dark") is not None):
                    want_dark = bool(ui_theme.get("dark")) if ui_theme.get("dark") is not None else _resolve_titlebar_dark(brief.get("theme"))
                    colors = {"bg": ui_theme.get("bg"), "fg": ui_theme.get("fg"), "border": ui_theme.get("border")}
                    sig = (want_dark, colors["bg"], colors["fg"], colors["border"])
                    if _TRAY.get("titlebar_sig") != sig:
                        _TRAY["titlebar_sig"] = sig
                        set_titlebar_theme(win_obj, want_dark, colors)
                elif brief.get("theme"):
                    want_dark = _resolve_titlebar_dark(brief.get("theme"))
                    sig = (want_dark, None, None, None)
                    if _TRAY.get("titlebar_sig") != sig:
                        _TRAY["titlebar_sig"] = sig
                        set_titlebar_theme(win_obj, want_dark)
                else:
                    # 兼容旧后端：brief 无主题字段时自行读取 /api/settings + /api/themes（缓存 1s）
                    now = time.time()
                    if not _TRAY.get("theme_fallback_at") or now - _TRAY["theme_fallback_at"] > 1.0:
                        _TRAY["theme_fallback"] = _resolve_titlebar_from_api()
                        _TRAY["theme_fallback_at"] = now
                    want_dark, colors = _TRAY.get("theme_fallback") or (_system_theme_dark(), None)
                    sig = (want_dark, (colors or {}).get("bg"), (colors or {}).get("fg"), (colors or {}).get("border"))
                    if _TRAY.get("titlebar_sig") != sig:
                        _TRAY["titlebar_sig"] = sig
                        set_titlebar_theme(win_obj, want_dark, colors)

            boot_id = brief.get("bootId")
            if boot_id != last_boot_id:
                last_boot_id = boot_id
                last_ui_action = 0
            # 桌宠菜单/单击触发的窗口动作（打开工作台 / 设置 / 审批详情 / 错误定位）
            for act in (brief.get("uiActions") or []):
                try:
                    aid = int(act.get("id") or 0)
                except Exception:
                    continue
                if aid <= last_ui_action:
                    continue
                last_ui_action = max(last_ui_action, aid)
                kind = act.get("kind") or "workbench"
                payload = act.get("targetId")
                # 页面动作已由后端 WebSocket 下发给前端；这里只负责还原/激活原生窗口
                _focus_main((kind, payload), run_js=False)

            dnd = bool(brief.get("dnd"))
            pending = int(brief.get("pendingApprovals") or 0)
            titles = brief.get("approvalTitles") or []
            run = brief.get("run") or None
            session = (brief.get("session") or {}).get("file") or None
            run_status = (run or {}).get("status") if run else None
            run_id = (run or {}).get("id") if run else None

            if pending > 0:
                tip = f"pi desktop · 待审批 {pending}"
                icon = _TRAY.get("alert_icon") or _TRAY.get("normal_icon")
            elif run_status in ("running", "retrying"):
                tip = "pi desktop · 运行中"
                icon = _TRAY.get("normal_icon")
            elif run_status == "waiting":
                tip = "pi desktop · 等待确认"
                icon = _TRAY.get("alert_icon") or _TRAY.get("normal_icon")
            elif run_status == "done":
                tip = "pi desktop · 就绪（上次完成）"
                icon = _TRAY.get("normal_icon")
            elif run_status in ("failed", "interrupted", "aborted"):
                tip = "pi desktop · 上次任务未成功"
                icon = _TRAY.get("normal_icon")
            else:
                tip = "pi desktop · 就绪"
                icon = _TRAY.get("normal_icon")
            changed = tip != _TRAY.get("tip") or icon != _TRAY.get("icon")
            _TRAY["tip"] = tip
            _TRAY["icon"] = icon
            if changed:
                _tray_modify(NIF_ICON | NIF_TIP)

            # 待审批气泡：新出现/内容变化时才弹，避免刷屏
            sig = f"{pending}|" + ";".join(str(t or "") for t in titles)
            if pending > 0 and sig != last_approval_sig:
                last_approval_sig = sig
                if not dnd:
                    body = (titles[0] if titles else "pi 需要你的确认")
                    if pending > 1:
                        body = f"{body}（另有 {pending - 1} 项）"
                    _tray_balloon("等待确认", body, "approval", ("approval", None))
            elif pending == 0:
                last_approval_sig = ""

            # 任务完成/失败气泡
            if run_id and run_status:
                cur = (run_id, run_status)
                if last_run and last_run[0] == run_id and last_run[1] in ("running", "waiting", "retrying") \
                        and run_status in ("done", "failed", "aborted", "interrupted"):
                    prompt = str((run or {}).get("promptPreview") or "").replace("\n", " ")[:120]
                    if dnd:
                        pass
                    elif run_status == "done":
                        _tray_balloon("任务完成", prompt or "pi 已完成本轮任务", "info", ("run", session))
                    elif run_status == "aborted":
                        _tray_balloon("任务已中止", prompt, "info", ("run", session))
                    elif run_status == "interrupted":
                        _tray_balloon("任务被中断", (run or {}).get("error") or prompt, "warning", ("run", session))
                    else:
                        _tray_balloon("任务失败", (run or {}).get("error") or prompt, "warning", ("run", session))
                last_run = cur
            else:
                last_run = None
        except Exception as e:
            log("托盘轮询异常:", e)


def _tray_thread_main() -> None:
    try:
        user32, shell32, kernel32 = _win32_api()
        hinst = kernel32.GetModuleHandleW(None)
        ico = icon_path()
        normal = None
        if os.path.exists(ico):
            normal = user32.LoadImageW(None, ico, 1, 0, 0, 0x10 | 0x40)  # IMAGE_ICON, LR_LOADFROMFILE|LR_DEFAULTSIZE
        if not normal:
            normal = user32.LoadIconW(None, ctypes.c_void_p(32512))  # IDI_APPLICATION
        alert = user32.LoadIconW(None, ctypes.c_void_p(32515)) or normal  # IDI_EXCLAMATION
        _TRAY["normal_icon"] = normal
        _TRAY["alert_icon"] = alert
        _TRAY["icon"] = normal

        class_name = "PiDesktopTrayHiddenWnd"
        proc = WNDPROC(_tray_wndproc)
        _TRAY["wndproc"] = proc
        wc = WNDCLASSW()
        wc.lpfnWndProc = proc
        wc.hInstance = hinst
        wc.lpszClassName = class_name
        try:
            user32.RegisterClassW(ctypes.byref(wc))
        except Exception:
            pass
        hwnd = user32.CreateWindowExW(0, class_name, "pi-desktop tray", 0, 0, 0, 0, 0, None, None, hinst, None)
        if not hwnd:
            log("托盘窗口创建失败，跳过托盘")
            return
        _TRAY["hwnd"] = hwnd
        nid = _tray_nid(NIF_MESSAGE | NIF_ICON | NIF_TIP)
        if not shell32.Shell_NotifyIconW(NIM_ADD, ctypes.byref(nid)):
            log("托盘图标添加失败")
        threading.Thread(target=_tray_poll_loop, name="tray-poll", daemon=True).start()

        msg = MSG()
        while user32.GetMessageW(ctypes.byref(msg), None, 0, 0) > 0:
            user32.TranslateMessage(ctypes.byref(msg))
            user32.DispatchMessageW(ctypes.byref(msg))
    except Exception as e:
        log("托盘线程异常:", e)


def start_tray(win) -> None:
    global _TRAY_STARTED
    if sys.platform != "win32" or _TRAY_STARTED:
        return
    _TRAY_STARTED = True
    _TRAY["win"] = win
    try:
        _TRAY["main_hwnd"] = int(win.native.Handle.ToInt64())
    except Exception as e:
        log("获取主窗口句柄失败:", e)
    _TRAY_STOP.clear()
    threading.Thread(target=_tray_thread_main, name="tray", daemon=True).start()
    log("托盘线程已启动")


def stop_tray() -> None:
    _TRAY_STOP.set()
    hwnd = _TRAY.get("hwnd")
    if hwnd:
        try:
            _user32, _s, _k = _win32_api()
            _user32.PostMessageW(hwnd, WM_CLOSE, 0, 0)
        except Exception:
            pass


def main():
    if not single_instance():
        log("已经有一个实例在跑，退出")
        return

    log(f"启动（pid={os.getpid()}）")
    write_shell_pid()

    # 先拉后端，和 webview/WebView2 初始化并行；窗口不再等它
    threading.Thread(target=ensure_backend, name="backend-boot", daemon=True).start()

    w, h, x, y = load_geom()
    aw, ah, scale = work_area()
    # 记下的几何可能来自换分辨率之前，越界就重新居中（全按逻辑像素）
    if x is None or y is None or x < -40 or y < -20 or x + w > aw + 20 or y + h > ah + 20:
        w = min(w, aw - 40)
        h = min(h, ah - 40)
        x = max(0, (aw - w) // 2)
        y = max(0, (ah - h) // 2 - 8)
    log(f"窗口 {w}x{h} @ ({x},{y})，逻辑工作区 {aw}x{ah}，DPI 缩放 {scale}")

    import webview  # 延迟 import：让上面的 wsl.exe 先跑起来

    win = webview.create_window(
        os.environ.get("PI_DESK_TITLE", "pi desktop"),
        html=SPLASH_HTML,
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
        log(f"窗口已显示（{time.time() - BOOT_AT:.1f}s）")
        set_titlebar_theme(win, True)
        threading.Thread(target=late_icon, daemon=True).start()
        start_tray(win)

    win.events.shown += on_shown

    def on_closing():
        # 桌宠是后端 detached 拉起的，不会随窗口消失 —— 这里一起收掉。
        # 只写标记文件（毫秒级），不在这里等它真正退出，窗口该关就关。
        stop_tray()
        stop_pet("窗口关闭")
        save_geom(win)

    win.events.closing += on_closing

    try:
        webview.start(
            boot_worker,
            (win,),
            debug=bool(os.environ.get("PI_DESK_DEBUG")),
            private_mode=False,
            storage_path=os.path.join(APP_DIR, "webview"),
        )
    finally:
        # 兜底：closing 没走到（比如窗口被直接销毁）也照样收桌宠
        stop_tray()
        stop_pet("壳退出")
        clear_shell_pid()


if __name__ == "__main__":
    main()
