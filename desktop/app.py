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
import math
import os
import secrets
import shlex
import socket
import re
import subprocess
import sys
import threading
import time
import urllib.error
import urllib.request

def _read_app_version():
    """版本号单一来源：仓库根 VERSION（打包时随资源注入），环境变量可覆盖；不在代码里硬编码版本号。"""
    bases = [
        os.environ.get("PI_DESK_VERSION_FILE", ""),
        os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "VERSION"),
        os.path.join(getattr(sys, "_MEIPASS", ""), "VERSION"),
    ]
    for c in bases:
        try:
            if c and os.path.exists(c):
                v = open(c, "r", encoding="utf-8").read().strip()
                if v:
                    return v
        except Exception:
            continue
    # 兼容旧包/开发环境：退回 package.json 的 version
    for p in (os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "package.json"),
              os.path.join(getattr(sys, "_MEIPASS", ""), "package.json")):
        try:
            if os.path.exists(p):
                v = json.load(open(p, "r", encoding="utf-8")).get("version")
                if v:
                    return str(v)
        except Exception:
            continue
    return os.environ.get("PI_DESK_VERSION") or "0.0.0"


APP_VERSION = _read_app_version()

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


def _configure_webview2_args() -> str:
    """禁用 WebView2 原生遮挡检测：窗口隐藏到托盘/被遮挡时渲染进程会被挂起，
    恢复后偶发黑屏（只有手动缩放一下才重绘）。这里把相关开关合并进
    WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS（该环境变量优先于 pywebview 自己写的
    AdditionalBrowserArguments），从根源避免渲染被暂停。"""
    want_features = ["CalculateNativeWinOcclusion", "ElasticOverscroll"]
    want_switches = ["--disable-backgrounding-occluded-windows", "--disable-renderer-backgrounding"]
    cur = os.environ.get("WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS", "").strip()
    tokens = cur.split() if cur else []
    features = []
    kept = []
    for tok in tokens:
        if tok.startswith("--disable-features="):
            for f in tok.split("=", 1)[1].split(","):
                f = f.strip()
                if f and f not in features:
                    features.append(f)
        else:
            kept.append(tok)
    for f in want_features:
        if f not in features:
            features.append(f)
    for s in want_switches:
        if s not in kept:
            kept.append(s)
    if features:
        kept.append("--disable-features=" + ",".join(features))
    val = " ".join(kept).strip()
    os.environ["WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS"] = val
    return val


WEBVIEW2_ARGS = _configure_webview2_args()
DISTRO = os.environ.get("PI_DESK_DISTRO", "Ubuntu")
WSL_DIR = os.environ.get("PI_DESK_WSL_DIR", "/home/gas/pi-project/pi-desktop")
WSL_USER = os.environ.get("PI_DESK_WSL_USER", "gas")

APP_DIR = os.environ.get("PI_DESK_APPDIR") or os.path.join(
    os.environ.get("APPDATA", os.path.expanduser("~")), "pi-desktop"
)
GEOM_FILE = os.path.join(APP_DIR, "window.json")
LOG_FILE = os.path.join(APP_DIR, "app.log")
TOKEN_FILE = os.path.join(APP_DIR, "auth.token" if PORT == 8900 else f"auth-{PORT}.token")
SHELL_SETTINGS_FILE = os.path.join(APP_DIR, "shell-settings.json")
DEFAULT_W, DEFAULT_H = 1280, 800
MIN_W, MIN_H = 960, 620   # 和 create_window 的 min_size 一致

BOOT_AT = time.time()
BACKEND_READY = threading.Event()
BACKEND_ERROR = None

PROBE_LOCK = threading.Lock()
PROBES = []          # 最近 20 条探测记录 {at, ok, latencyMs, reason, detail}
PROBES_MAX = 20

SHELL_SETTINGS = {"closeBehavior": "exit", "autostart": False, "hotkey": False, "lastPickDir": ""}
_SETTINGS_LOCK = threading.Lock()
_SHELL_API = None

# 壳侧已知的最新后端状态（供诊断面板展示）
BACKEND_DIAG = {"state": "starting", "reason": None, "lastProbeAt": 0, "oldBackend": False}


def load_or_create_token() -> str:
    """首次运行生成 32 字节随机 token 并持久化；重启复用，保证复用常驻后端时 token 一致。"""
    try:
        if os.path.exists(TOKEN_FILE):
            raw = open(TOKEN_FILE, "r", encoding="utf-8").read().strip()
            if len(raw) >= 32:
                return raw
    except Exception:
        pass
    token = secrets.token_hex(32)
    try:
        os.makedirs(APP_DIR, exist_ok=True)
        with open(TOKEN_FILE, "w", encoding="utf-8") as f:
            f.write(token)
        try:
            os.chmod(TOKEN_FILE, 0o600)
        except Exception:
            pass
    except Exception as e:
        try:
            print("[pi-desktop] 写入 auth.token 失败（本次进程仍使用内存 token）:", e, flush=True)
        except Exception:
            pass
    return token


TOKEN = load_or_create_token()


def auth_headers(extra=None):
    h = {"X-Pi-Desk-Token": TOKEN}
    if extra:
        h.update(extra)
    return h


def load_shell_settings():
    try:
        if os.path.exists(SHELL_SETTINGS_FILE):
            raw = json.load(open(SHELL_SETTINGS_FILE, "r", encoding="utf-8"))
            if isinstance(raw, dict):
                for k in ("closeBehavior", "autostart", "hotkey", "lastPickDir"):
                    if k in raw:
                        SHELL_SETTINGS[k] = raw[k]
    except Exception:
        pass
    if SHELL_SETTINGS.get("closeBehavior") not in ("exit", "tray"):
        SHELL_SETTINGS["closeBehavior"] = "exit"


def save_shell_settings():
    try:
        os.makedirs(APP_DIR, exist_ok=True)
        tmp = SHELL_SETTINGS_FILE + ".tmp"
        with open(tmp, "w", encoding="utf-8") as f:
            json.dump(SHELL_SETTINGS, f, ensure_ascii=False, indent=2)
        os.replace(tmp, SHELL_SETTINGS_FILE)
    except Exception as e:
        log("保存壳设置失败:", e)


load_shell_settings()


def urlopen_json(path_or_url, timeout=1.5, headers=None):
    url = path_or_url if str(path_or_url).startswith("http") else f"{URL}{path_or_url}"
    req = urllib.request.Request(url, headers=headers if headers is not None else auth_headers())
    with urllib.request.urlopen(req, timeout=timeout) as r:
        return r.status, json.loads(r.read().decode("utf-8"))


def post_api(path_or_url, payload=None, timeout=8.0):
    url = path_or_url if str(path_or_url).startswith("http") else f"{URL}{path_or_url}"
    body = json.dumps(payload if payload is not None else {}).encode("utf-8")
    headers = auth_headers({"Content-Type": "application/json"})
    req = urllib.request.Request(url, data=body, headers=headers, method="POST")
    with urllib.request.urlopen(req, timeout=timeout) as r:
        raw = r.read().decode("utf-8")
        try:
            return r.status, json.loads(raw)
        except Exception:
            return r.status, {}


def record_probe(ok, latency_ms, reason="ok", detail=""):
    rec = {
        "at": int(time.time() * 1000),
        "ok": bool(ok),
        "latencyMs": int(latency_ms),
        "reason": reason,
        "detail": (detail or "")[:200],
    }
    with PROBE_LOCK:
        PROBES.append(rec)
        if len(PROBES) > PROBES_MAX:
            del PROBES[:-PROBES_MAX]
    BACKEND_DIAG["lastProbeAt"] = rec["at"]
    return rec


def recent_probes():
    with PROBE_LOCK:
        return list(PROBES)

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


_LOG_ROTATE_CHECKED = [0.0]


def _rotate_log_if_needed(force=False):
    """F-14: app.log 按 2MB×2 轮转。"""
    try:
        if not os.path.exists(LOG_FILE):
            return
        now = time.time()
        if not force and now - _LOG_ROTATE_CHECKED[0] < 5.0:
            return
        _LOG_ROTATE_CHECKED[0] = now
        if os.path.getsize(LOG_FILE) < 2 * 1024 * 1024:
            return
        old = LOG_FILE + ".1"
        try:
            if os.path.exists(old):
                os.remove(old)
        except Exception:
            pass
        os.replace(LOG_FILE, old)
    except Exception:
        pass


def log(*args):
    """pythonw 下没有 stdout，所以同时写文件。"""
    line = "[pi-desktop] " + " ".join(str(a) for a in args)
    try:
        os.makedirs(APP_DIR, exist_ok=True)
        _rotate_log_if_needed()
        with open(LOG_FILE, "a", encoding="utf-8") as f:
            f.write(time.strftime("%m-%d %H:%M:%S ") + line + "\n")
    except Exception:
        pass
    try:
        print(line, flush=True)
    except Exception:
        pass


CREATE_NO_WINDOW = 0x08000000
CREATE_BREAKAWAY_FROM_JOB = 0x01000000
BACKEND_STAGE = "检查本地服务"


def port_open(timeout=0.35) -> bool:
    """快速探端口：后端没起来时 urllib 在 Windows 上要等 1-2 秒，直接连 TCP 更快。"""
    try:
        with socket.create_connection((HOST, PORT), timeout=timeout):
            return True
    except OSError:
        return False


def probe_health_once(timeout=1.5):
    """返回 (ok, reason, detail, latency_ms)。"""
    t0 = time.time()
    try:
        status, data = urlopen_json("/api/health", timeout=timeout, headers={})
        lat = int((time.time() - t0) * 1000)
        if status == 200 and isinstance(data, dict) and data.get("ok") and data.get("app") in (None, "", "pi-desktop"):
            return True, "online", str(data.get("version") or ""), lat
        return False, "foreign_response", f"HTTP {status} " + json.dumps(data, ensure_ascii=False)[:120], lat
    except urllib.error.HTTPError as e:
        lat = int((time.time() - t0) * 1000)
        body = ""
        try:
            body = e.read(160).decode("utf-8", "replace")
        except Exception:
            pass
        return False, "foreign_response", f"HTTP {e.code} {body[:120]}", lat
    except Exception as e:
        lat = int((time.time() - t0) * 1000)
        msg = str(e)
        is_timeout = isinstance(getattr(e, "reason", None), (TimeoutError, socket.timeout)) \
            or "timed out" in msg.lower() or "timeout" in msg.lower()
        if is_timeout:
            return False, "http_timeout", msg[:160], lat
        if port_open(0.25):
            return False, "foreign_response", msg[:160], lat
        return False, "tcp_refused", msg[:160], lat


def healthy(timeout=1.5) -> bool:
    """探本地服务：必须返回 pi-desktop 自己的健康标记才算健康。"""
    ok, _reason, _detail, _lat = probe_health_once(timeout=timeout)
    return ok


def probe_foreign(timeout=1.2) -> str:
    """端口有响应但不是 pi-desktop：抓一小段响应，写进日志/启动页方便排查。"""
    try:
        with urllib.request.urlopen(f"{URL}/api/health", timeout=timeout) as r:
            body = r.read(200).decode("utf-8", "replace").strip().replace("\n", " ")
            return f"HTTP {r.status} {body[:120]}"
    except Exception as e:
        return str(e)


def probe_and_record(timeout=1.2):
    ok, reason, detail, lat = probe_health_once(timeout=timeout)
    rec = record_probe(ok, lat, reason, detail)
    if ok:
        BACKEND_DIAG.update({"state": "online", "reason": None})
    elif reason == "foreign_response":
        BACKEND_DIAG.update({"state": "foreign", "reason": "foreign_response"})
    elif reason == "http_timeout":
        BACKEND_DIAG.update({"state": "degraded", "reason": "http_timeout"})
    else:
        BACKEND_DIAG.update({"state": "offline", "reason": reason})
    return ok, rec


def _decode_wsl(raw: bytes) -> str:
    if not raw:
        return ""
    if b"\x00" in raw:
        try:
            return raw.decode("utf-16-le", "ignore")
        except Exception:
            pass
    try:
        return raw.decode("utf-8", "ignore")
    except Exception:
        return raw.decode("gbk", "ignore")


def _run_wsl_bash(inner: str, timeout=3.0):
    try:
        p = subprocess.run(
            ["wsl.exe", "-d", DISTRO, "-u", WSL_USER, "--", "bash", "-lc", inner],
            capture_output=True, timeout=timeout, creationflags=CREATE_NO_WINDOW,
        )
        return p.returncode, _decode_wsl(p.stdout or b""), _decode_wsl(p.stderr or b"")
    except Exception as e:
        return -1, "", str(e)


def classify_wsl():
    """诊断 WSL 发行版状态：running / starting / stopped / unavailable。"""
    try:
        p = subprocess.run(
            ["wsl.exe", "-l", "-v"],
            capture_output=True, timeout=3.0, creationflags=CREATE_NO_WINDOW,
        )
        out = _decode_wsl(p.stdout or b"") + "\n" + _decode_wsl(p.stderr or b"")
        if p.returncode != 0 or "no installed distributions" in out.lower() or "未安装" in out:
            return {"state": "unavailable", "detail": (out.strip() or f"wsl.exe exit {p.returncode}")[:160]}
        target_state = None
        for line in out.splitlines():
            line = line.strip().lstrip("*").strip()
            if not line:
                continue
            parts = line.split()
            if not parts:
                continue
            name = parts[0]
            state = parts[1] if len(parts) > 1 else ""
            if name.lower() == DISTRO.lower() or name.lower().startswith(DISTRO.lower()):
                target_state = state
                break
        if target_state is None:
            return {"state": "unavailable", "detail": f"未找到发行版 {DISTRO}"}
        st = target_state.lower()
        if st == "running":
            return {"state": "running", "detail": target_state}
        if st in ("starting", "installing", "converting", "uninstalling", "updating"):
            return {"state": "starting", "detail": target_state}
        return {"state": "stopped", "detail": target_state}
    except Exception as e:
        return {"state": "unavailable", "detail": str(e)[:160]}


def _read_backend_pid():
    rc, out, _err = _run_wsl_bash(f"cat ~/.config/pi-desktop/server-{PORT}.pid 2>/dev/null", timeout=2.5)
    if rc != 0:
        return None
    for line in out.strip().splitlines():
        try:
            return int(line.strip())
        except Exception:
            continue
    return None


def _backend_cmdline(pid: int) -> str:
    rc, out, _err = _run_wsl_bash(f"tr '\\0' ' ' < /proc/{int(pid)}/cmdline 2>/dev/null", timeout=2.5)
    return out.strip() if rc == 0 else ""


def _is_backend_cmd(pid: int) -> bool:
    cmd = _backend_cmdline(pid)
    return "server/index.js" in cmd and f"--port {PORT}" in cmd


def _find_backend_pid():
    """优先读 pid 文件；文件过期时按监听端口找真正的后端进程（仍须校验 cmdline）。"""
    pid = _read_backend_pid()
    if pid and _is_backend_cmd(pid):
        return pid
    rc, out, _err = _run_wsl_bash(f"ss -ltnpH 'sport = :{PORT}' 2>/dev/null", timeout=2.5)
    if rc != 0:
        return None
    for chunk in out.split("pid=")[1:]:
        digits = ""
        for ch in chunk:
            if ch.isdigit():
                digits += ch
            else:
                break
        if not digits:
            continue
        cand = int(digits)
        if _is_backend_cmd(cand):
            return cand
    return None


def _health_detail_version(timeout=1.5) -> str:
    """读 /api/health/detail 的版本；旧后端没有该路由（404）时返回空串。"""
    try:
        req = urllib.request.Request(URL + "/api/health/detail", headers={"X-Pi-Desk-Token": TOKEN})
        with urllib.request.urlopen(req, timeout=timeout) as r:
            data = json.loads(r.read().decode("utf-8"))
        return str(data.get("version") or "") if isinstance(data, dict) else ""
    except Exception:
        return ""


def stop_stale_backend():
    """校验 cmdline 后清理旧后端；必须确认端口释放才返回成功（F-06）。"""
    pid = _find_backend_pid()
    if not pid:
        return False, "no_pid"
    cmd = _backend_cmdline(pid)
    log(f"清理旧/僵死后端 pid={pid}（cmd={cmd[:80]}）")
    _run_wsl_bash(f"kill -TERM {pid} 2>/dev/null", timeout=2.0)
    time.sleep(1.5)
    _run_wsl_bash(f"kill -KILL {pid} 2>/dev/null", timeout=2.0)
    global _server_proc
    try:
        if _server_proc is not None and _server_proc.poll() is None:
            _server_proc.terminate()
    except Exception:
        pass
    released = False
    for _ in range(16):
        if not port_open(0.25):
            released = True
            break
        time.sleep(0.35)
    if not released:
        return False, f"killed {pid} but port {PORT} still open"
    return True, f"killed {pid}"


_server_proc = None


def server_proc_alive() -> bool:
    return _server_proc is not None and _server_proc.poll() is None


def classify_backend_health(timeout=1.4):
    """F-06 探测分类：online_same_version / online_old_version / auth_mismatch / foreign / offline / timeout。"""
    t0 = time.time()
    try:
        status, data = urlopen_json("/api/health", timeout=timeout, headers={})
        lat = int((time.time() - t0) * 1000)
        if not (status == 200 and isinstance(data, dict) and data.get("ok") and data.get("app") in (None, "", "pi-desktop")):
            return "foreign", f"HTTP {status} " + json.dumps(data, ensure_ascii=False)[:120], lat
        ver = str(data.get("version") or "")
        is_old = bool(ver and ver != APP_VERSION)
        # 校验 token：/api/health/detail 需 token；401 说明是别的实例/不同 token（即使版本旧也先报认证，不杀）
        try:
            req = urllib.request.Request(URL + "/api/health/detail", headers={"X-Pi-Desk-Token": TOKEN})
            with urllib.request.urlopen(req, timeout=timeout) as r:
                r.read(64)
        except urllib.error.HTTPError as e:
            if e.code == 401:
                return "auth_mismatch", "健康接口要求不同 token", lat
            if e.code == 404:
                return "online_old_version", f"v{ver or '?'} 缺少 /api/health/detail", lat
        except Exception:
            pass
        if is_old:
            return "online_old_version", f"v{ver}", lat
        return "online_same_version", ver, lat
    except urllib.error.HTTPError as e:
        lat = int((time.time() - t0) * 1000)
        body = ""
        try:
            body = e.read(160).decode("utf-8", "replace")
        except Exception:
            pass
        if e.code in (401, 403):
            # 端口上是 pi-desktop 但 token 不匹配（/api/health 本应公开；旧版可能强制鉴权）
            return "auth_mismatch", f"HTTP {e.code} {body[:120]}", lat
        return "foreign", f"HTTP {e.code} {body[:120]}", lat
    except Exception as e:
        lat = int((time.time() - t0) * 1000)
        msg = str(e)
        is_timeout = isinstance(getattr(e, "reason", None), (TimeoutError, socket.timeout)) \
            or "timed out" in msg.lower() or "timeout" in msg.lower()
        if is_timeout:
            return "timeout", msg[:160], lat
        if port_open(0.25):
            return "foreign", msg[:160], lat
        return "offline", msg[:160], lat


def backend_busy() -> bool:
    """旧后端里是否正有任务在跑（有的话不静默杀掉）。"""
    try:
        status, data = urlopen_json("/api/workbench/brief", timeout=1.2, headers=auth_headers())
        if status != 200 or not isinstance(data, dict):
            return False
        run = data.get("run") or {}
        return str(run.get("status") or "") in ("running", "waiting", "retrying") or int(data.get("pendingApprovals") or 0) > 0
    except Exception:
        return False


def start_server() -> bool:
    """在 Ubuntu 里跑 node server（带 PI_DESK_TOKEN；stdout/stderr 落日志，F-06）。"""
    global _server_proc, BACKEND_STAGE, _BACKEND_LOGFILE
    if server_proc_alive():
        log("已有拉起中的服务进程，不重复 spawn")
        return True
    BACKEND_STAGE = "正在启动 WSL 后端"
    inner = f"cd {shlex.quote(WSL_DIR)} && PI_DESK_TOKEN={shlex.quote(TOKEN)} exec node server/index.js --port {PORT}"
    cmd = ["wsl.exe", "-d", DISTRO, "-u", WSL_USER, "--", "bash", "-lc", inner]

    startupinfo = subprocess.STARTUPINFO()
    startupinfo.dwFlags |= subprocess.STARTF_USESHOWWINDOW
    startupinfo.wShowWindow = 0  # SW_HIDE

    try:
        os.makedirs(APP_DIR, exist_ok=True)
        backend_log = os.path.join(APP_DIR, "backend.log")
        try:
            if os.path.exists(backend_log) and os.path.getsize(backend_log) > 2 * 1024 * 1024:
                os.replace(backend_log, backend_log + ".1")
        except Exception:
            pass
        _BACKEND_LOGFILE = open(backend_log, "ab")
    except Exception:
        _BACKEND_LOGFILE = None

    last_err = None
    for flags in (CREATE_NO_WINDOW | CREATE_BREAKAWAY_FROM_JOB, CREATE_NO_WINDOW):
        try:
            _server_proc = subprocess.Popen(
                cmd,
                creationflags=flags,
                startupinfo=startupinfo,
                stdin=subprocess.DEVNULL,
                stdout=_BACKEND_LOGFILE or subprocess.DEVNULL,
                stderr=subprocess.STDOUT if _BACKEND_LOGFILE else subprocess.DEVNULL,
                close_fds=True,
            )
            log(f"已拉起 WSL 服务（pid={_server_proc.pid}，flags=0x{flags:x}）")

            def _watch_proc(p):
                try:
                    rc = p.wait()
                    log(f"后端进程退出 code={rc}")
                except Exception:
                    pass
                finally:
                    try:
                        if _BACKEND_LOGFILE:
                            _BACKEND_LOGFILE.close()
                    except Exception:
                        pass
            threading.Thread(target=_watch_proc, args=(_server_proc,), name="backend-proc-watch", daemon=True).start()
            return True
        except OSError as e:
            last_err = e
    log("拉起服务失败:", last_err)
    return False


def _wait_backend_ready(deadline_s=60.0, want_version=True):
    deadline = time.time() + deadline_s
    while time.time() < deadline:
        cls, detail, lat = classify_backend_health(timeout=1.0)
        if cls == "online_same_version" or (not want_version and cls == "online_same_version"):
            record_probe(True, lat, "online", str(detail))
            BACKEND_DIAG.update({"state": "online", "reason": None})
            return True, lat, detail
        time.sleep(0.4)
    return False, 0, ""


def _restart_backend_locked(deadline_s=60.0, reason=""):
    """在持有 _BACKEND_LOCK 前提下：停旧后端 → 启动 → 健康校验。"""
    global BACKEND_ERROR, BACKEND_STAGE
    stopped, detail = stop_stale_backend()
    if not stopped and port_open(0.25):
        BACKEND_ERROR = f"端口 {PORT} 上的旧后端无法清理（{detail}）"
        log(BACKEND_ERROR)
        return False
    if not start_server():
        BACKEND_ERROR = "拉起 WSL 后端失败（检查 WSL / wsl.exe 是否可用）"
        log(BACKEND_ERROR)
        return False
    ok, lat, _det = _wait_backend_ready(deadline_s)
    if ok:
        log(f"后端已就绪（{time.time() - BOOT_AT:.1f}s）{('：' + reason) if reason else ''}")
        BACKEND_ERROR = None
        BACKEND_STAGE = "载入界面"
        BACKEND_READY.set()
        return True
    BACKEND_ERROR = f"本地服务 {int(deadline_s)} 秒内没响应（{URL}）"
    log(BACKEND_ERROR)
    return False


def ensure_backend(deadline_s: float = 60.0) -> bool:
    """确保 WSL 里的 node 服务可用（保守自愈，F-06）。"""
    global BACKEND_ERROR, BACKEND_STAGE
    with _BACKEND_LOCK:
        try:
            cls, detail, lat = classify_backend_health(timeout=1.5)
            if cls == "online_same_version":
                record_probe(True, lat, "online", str(detail))
                BACKEND_DIAG.update({"state": "online", "reason": None})
                log("后端已在运行，直接复用")
                BACKEND_ERROR = None
                BACKEND_READY.set()
                return True
            if cls == "foreign":
                BACKEND_ERROR = f"端口 {PORT} 被其他程序占用（{detail}）"
                BACKEND_DIAG.update({"state": "foreign", "reason": "foreign_response"})
                log(BACKEND_ERROR)
                return False
            if cls == "auth_mismatch":
                BACKEND_ERROR = f"端口 {PORT} 上的后端 token 不一致（{detail}），不自动杀健康后端；请清理旧进程或重启后端"
                BACKEND_DIAG.update({"state": "auth_mismatch", "reason": "auth_mismatch"})
                log(BACKEND_ERROR)
                return False
            if cls == "online_old_version":
                if backend_busy():
                    BACKEND_ERROR = f"检测到旧后端 {detail} 正在执行任务，不自动重启（任务结束后再重试）"
                    log(BACKEND_ERROR)
                    return False
                log(f"检测到旧后端（{detail}），空闲：重启后端")
                BACKEND_STAGE = "重启旧版后端"
                return _restart_backend_locked(deadline_s, "old_version")
            if cls == "timeout":
                BACKEND_STAGE = "清理僵死后端"
                log("端口通但健康检查超时，按 pid 文件校验后清理僵死后端")
                return _restart_backend_locked(deadline_s, "timeout")
            # offline
            BACKEND_STAGE = "检查 WSL 状态"
            wsl = classify_wsl()
            if wsl["state"] == "unavailable":
                BACKEND_ERROR = f"WSL 不可用（{wsl['detail']}）"
                log(BACKEND_ERROR)
                return False
            if wsl["state"] == "starting":
                BACKEND_ERROR = f"WSL 发行版启动中（{wsl.get('detail')}）"
                log(BACKEND_ERROR)
                return False
            log(f"端口 {PORT} 未监听（WSL={wsl['state']}），尝试拉起")
            if not start_server():
                BACKEND_ERROR = "拉起 WSL 后端失败（检查 WSL / wsl.exe 是否可用）"
                log(BACKEND_ERROR)
                return False
            deadline = time.time() + deadline_s
            while time.time() < deadline:
                cls2, det2, lat2 = classify_backend_health(timeout=1.0)
                if cls2 == "online_same_version":
                    record_probe(True, lat2, "online", str(det2))
                    BACKEND_DIAG.update({"state": "online", "reason": None})
                    log(f"后端已就绪（{time.time() - BOOT_AT:.1f}s）")
                    BACKEND_ERROR = None
                    BACKEND_STAGE = "载入界面"
                    BACKEND_READY.set()
                    return True
                time.sleep(0.4)
            BACKEND_ERROR = f"本地服务 {int(deadline_s)} 秒内没响应（{URL}）"
            log(BACKEND_ERROR)
            return False
        except Exception as e:
            BACKEND_ERROR = f"启动检查异常: {e}"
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
    """splash 显示期间的后台任务：等后端（失败按 3/5/10/20s 退避重试）-> 切到正式页面。"""
    last = None
    round_no = 1
    backoff = [3.0, 5.0, 10.0, 20.0]
    while not BACKEND_READY.is_set():
        if BACKEND_ERROR:
            wait_s = backoff[min(round_no - 1, len(backoff) - 1)]
            stage = BACKEND_STAGE or "连接失败"
            set_splash(win, f"{stage}，正在自动重试…", f"{BACKEND_ERROR}（第 {round_no} 次重试，{int(wait_s)}s 后）")
            log(f"后端未就绪，{wait_s:.0f} 秒后重试:", BACKEND_ERROR)
            round_no += 1
            t_end = time.time() + wait_s
            while time.time() < t_end and not BACKEND_READY.is_set():
                time.sleep(0.35)
            if not BACKEND_READY.is_set():
                ensure_backend()
            continue
        elapsed = time.time() - BOOT_AT
        if elapsed < 1.0:
            msg, hint = "检查本地服务…", f"127.0.0.1:{PORT}"
        elif BACKEND_STAGE and BACKEND_STAGE != "检查本地服务":
            msg, hint = BACKEND_STAGE + "…", f"127.0.0.1:{PORT}"
        elif elapsed < 8:
            msg, hint = "正在启动 WSL 后端…", "冷启动时 WSL / node 需要几秒"
        else:
            msg, hint = "等待本地服务响应…", f"已等待 {int(elapsed)} 秒"
        wsl_state = (BACKEND_DIAG.get("reason") or "")
        if wsl_state == "wsl_starting":
            msg, hint = "WSL 启动中，请稍候…", "发行版正在启动，稍后会自动连接"
        elif wsl_state == "foreign_response":
            msg, hint = "端口被占用", f"127.0.0.1:{PORT} 被其他程序占用，等待处理"
        if (msg, hint) != last:
            set_splash(win, msg, hint)
            last = (msg, hint)
        time.sleep(0.35)

    log(f"载入前端（{time.time() - BOOT_AT:.1f}s）")
    try:
        win.load_url(URL + "/#t=" + TOKEN)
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
    """F-06 保守自愈 watchdog：只自动处理离线 / 同版本异常，认证/旧版忙/占用只报告不杀。"""
    def loop():
        fails = 0
        warned = False
        backoff_idx = 0
        backoff = [3.0, 5.0, 10.0, 20.0]
        notified_down = False
        probe_interval = 4.0
        global BACKEND_ERROR, BACKEND_STAGE
        while True:
            time.sleep(probe_interval)
            probe_interval = 4.0
            cls, detail, lat = classify_backend_health(timeout=1.2)
            if cls == "online_same_version":
                record_probe(True, lat, "online", str(detail))
                BACKEND_DIAG.update({"state": "online", "reason": None})
                fails = 0
                backoff_idx = 0
                notified_down = False
                if warned:
                    warned = False
                    log("本地服务已恢复")
                    try: win.evaluate_js(RECOVERED_JS)
                    except Exception: pass
                    try: _tray_balloon("pi desktop", "本地服务已恢复", "info", ("workbench", None))
                    except Exception: pass
                continue
            reason_map = {
                "foreign": "foreign_response", "auth_mismatch": "auth_mismatch",
                "online_old_version": "old_version", "timeout": "http_timeout", "offline": "tcp_refused",
            }
            reason = reason_map.get(cls, cls)
            record_probe(False, lat, reason, str(detail))
            BACKEND_DIAG.update({"state": cls, "reason": reason})
            fails += 1
            if fails < 2:
                continue
            if not warned:
                warned = True
                log(f"检测到本地服务异常（{cls}:{detail}），进入自愈检查")
                try: win.evaluate_js(RECONNECT_JS)
                except Exception: pass
            if not notified_down:
                notified_down = True
                try:
                    _tray_balloon("pi desktop", "与本地服务断开，正在自动重试…", "warning", ("workbench", None))
                except Exception: pass
            try:
                if cls == "foreign":
                    BACKEND_ERROR = f"端口 {PORT} 被其他程序占用（{detail}）"
                    BACKEND_STAGE = "端口被占用"
                    log(BACKEND_ERROR)
                elif cls == "auth_mismatch":
                    BACKEND_ERROR = f"后端 token 不一致（{detail}），不自动杀健康后端"
                    BACKEND_STAGE = "认证不一致"
                    log(BACKEND_ERROR)
                elif cls == "online_old_version":
                    if backend_busy():
                        BACKEND_ERROR = f"旧后端 {detail} 正在执行任务，不自动重启"
                        log(BACKEND_ERROR)
                    else:
                        if _BACKEND_LOCK.acquire(timeout=20.0):
                            try:
                                cls2, det2, _l2 = classify_backend_health(timeout=1.2)
                                if cls2 == "online_old_version" and not backend_busy():
                                    BACKEND_STAGE = "重启旧版后端"
                                    _restart_backend_locked(20.0, "old_version_watchdog")
                            finally:
                                _BACKEND_LOCK.release()
                elif cls == "offline":
                    BACKEND_STAGE = "检查 WSL 状态"
                    wsl = classify_wsl()
                    if wsl["state"] == "unavailable":
                        BACKEND_ERROR = f"WSL 不可用（{wsl['detail']}）"
                        log(BACKEND_ERROR)
                    elif wsl["state"] == "starting":
                        BACKEND_ERROR = f"WSL 发行版启动中（{wsl.get('detail')}）"
                        log(BACKEND_ERROR)
                    else:
                        if _BACKEND_LOCK.acquire(timeout=20.0):
                            try:
                                cls2, det2, _l2 = classify_backend_health(timeout=1.2)
                                if cls2 == "offline":
                                    log(f"端口 {PORT} 未监听，重新拉起（WSL={wsl['state']}）")
                                    if start_server():
                                        _wait_backend_ready(20.0)
                            finally:
                                _BACKEND_LOCK.release()
                elif cls == "timeout":
                    if _BACKEND_LOCK.acquire(timeout=20.0):
                        try:
                            cls2, det2, _l2 = classify_backend_health(timeout=1.2)
                            if cls2 == "timeout":
                                BACKEND_STAGE = "清理僵死后端"
                                _restart_backend_locked(20.0, "timeout_watchdog")
                            elif cls2 == "online_old_version" and not backend_busy():
                                _restart_backend_locked(20.0, "old_version_watchdog")
                        finally:
                            _BACKEND_LOCK.release()
                cls3, det3, lat3 = classify_backend_health(timeout=1.0)
                if cls3 == "online_same_version":
                    record_probe(True, lat3, "online", str(det3))
                    BACKEND_DIAG.update({"state": "online", "reason": None})
                    log("本地服务重连成功")
                    warned = False
                    fails = 0
                    backoff_idx = 0
                    notified_down = False
                    BACKEND_ERROR = None
                    try: win.evaluate_js(RECOVERED_JS)
                    except Exception: pass
                    continue
            except Exception as e:
                log("自动重连异常:", e)
            wait_s = backoff[min(backoff_idx, len(backoff) - 1)]
            backoff_idx += 1
            probe_interval = wait_s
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


class MONITORINFO(ctypes.Structure):
    _fields_ = [
        ("cbSize", ctypes.c_uint32),
        ("rcMonitor", RECT),
        ("rcWork", RECT),
        ("dwFlags", ctypes.c_uint32),
    ]


def _monitor_list():
    """F-09: EnumDisplayMonitors + 每显示器 DPI（GetDpiForMonitor），返回物理工作区 + scale。"""
    out = []
    try:
        user32 = ctypes.windll.user32
        try:
            shcore = ctypes.windll.shcore
            shcore.GetDpiForMonitor.restype = ctypes.c_long
            shcore.GetDpiForMonitor.argtypes = [ctypes.c_void_p, ctypes.c_int, ctypes.POINTER(ctypes.c_uint), ctypes.POINTER(ctypes.c_uint)]
        except Exception:
            shcore = None
        MONITORENUMPROC = ctypes.WINFUNCTYPE(ctypes.c_int, ctypes.c_void_p, ctypes.c_void_p, ctypes.POINTER(RECT), ctypes.c_void_p)

        def _cb(hmon, hdc, lprect, lparam):
            try:
                mi = MONITORINFO()
                mi.cbSize = ctypes.sizeof(MONITORINFO)
                if user32.GetMonitorInfoW(hmon, ctypes.byref(mi)):
                    scale = 1.0
                    if shcore is not None:
                        dx = ctypes.c_uint()
                        dy = ctypes.c_uint()
                        try:
                            if shcore.GetDpiForMonitor(hmon, 0, ctypes.byref(dx), ctypes.byref(dy)) == 0 and dx.value > 0:
                                scale = max(1.0, dx.value / 96.0)
                        except Exception:
                            pass
                    out.append({
                        "left": int(mi.rcMonitor.left), "top": int(mi.rcMonitor.top),
                        "right": int(mi.rcMonitor.right), "bottom": int(mi.rcMonitor.bottom),
                        "work": (int(mi.rcWork.left), int(mi.rcWork.top), int(mi.rcWork.right), int(mi.rcWork.bottom)),
                        "scale": scale,
                        "primary": bool(int(mi.dwFlags) & 1),
                    })
            except Exception:
                pass
            return 1

        user32.EnumDisplayMonitors(None, None, MONITORENUMPROC(_cb), 0)
    except Exception as e:
        log("枚举显示器失败:", e)
    return out


def _num(v):
    return isinstance(v, (int, float)) and not isinstance(v, bool) and math.isfinite(float(v))


def work_area():
    """主屏工作区（逻辑像素）+ DPI 缩放（兼容旧接口）。"""
    mons = _monitor_list()
    if mons:
        m = next((x for x in mons if x.get("primary")), mons[0])
        w = m["work"][2] - m["work"][0]
        h = m["work"][3] - m["work"][1]
        sc = m.get("scale") or screen_scale()
        return max(200, int(w / sc)), max(200, int(h / sc)), sc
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
    """读取窗口几何；坏 JSON / 非法数值一律回退默认（F-09）。"""
    try:
        if not os.path.exists(GEOM_FILE):
            return DEFAULT_W, DEFAULT_H, None, None
        with open(GEOM_FILE, "r", encoding="utf-8") as f:
            g = json.load(f)
        if not isinstance(g, dict):
            return DEFAULT_W, DEFAULT_H, None, None
        wv, hv = g.get("width"), g.get("height")
        if not _num(wv) or not _num(hv):
            log(f"window.json 尺寸非法 {wv!r}x{hv!r}，回退默认尺寸")
            return DEFAULT_W, DEFAULT_H, None, None
        w, h = int(wv), int(hv)
        if w < MIN_W or h < MIN_H:
            log(f"窗口记录异常 {w}x{h}，回退默认尺寸")
            return DEFAULT_W, DEFAULT_H, None, None
        xv, yv = g.get("x"), g.get("y")
        x = int(xv) if _num(xv) else None
        y = int(yv) if _num(yv) else None
        return w, h, x, y
    except Exception as e:
        log("window.json 读取失败，使用默认窗口:", e)
        return DEFAULT_W, DEFAULT_H, None, None


def resolve_window_geom(w, h, x, y):
    """多显示器 / 混合 DPI 下校验并夹取窗口位置（完全不可见则移到最近显示器居中）。"""
    mons = _monitor_list()
    if not mons:
        aw, ah, sc = work_area()
        if x is None or y is None or x < -40 or y < -20 or x + w > aw + 20 or y + h > ah + 20:
            w = min(w, aw - 40)
            h = min(h, ah - 40)
            x = max(0, (aw - w) // 2)
            y = max(0, (ah - h) // 2 - 8)
        return w, h, max(-2000, x), max(-2000, y), sc

    # 每个显示器换算成逻辑坐标（按其自身 DPI）
    logical = []
    for m in mons:
        sc = m.get("scale") or 1.0
        l, t, r, b = m["work"]
        logical.append({
            "l": int(l / sc), "t": int(t / sc), "r": int(r / sc), "b": int(b / sc),
            "scale": sc, "primary": m.get("primary"),
        })

    def center_in(m):
        ww = min(w, max(MIN_W, m["r"] - m["l"] - 40))
        hh = min(h, max(MIN_H, m["b"] - m["t"] - 40))
        cx = m["l"] + (m["r"] - m["l"] - ww) // 2
        cy = m["t"] + (m["b"] - m["t"] - hh) // 2 - 8
        return ww, hh, cx, cy

    if x is None or y is None:
        target = next((m for m in logical if m.get("primary")), logical[0])
        ww, hh, cx, cy = center_in(target)
        return ww, hh, max(0, cx), max(0, cy), target["scale"]

    rx, ry = x, y
    # 与各显示器工作区求交：选交集最大的
    best = None
    best_area = 0
    for m in logical:
        ix1, iy1 = max(rx, m["l"]), max(ry, m["t"])
        ix2, iy2 = min(rx + w, m["r"]), min(ry + h, m["b"])
        area = max(0, ix2 - ix1) * max(0, iy2 - iy1)
        if area > best_area:
            best_area = area
            best = m
    if best and best_area > 0:
        # 部分可见：夹取到该显示器工作区内
        sc = best["scale"]
        mw, mh = best["r"] - best["l"], best["b"] - best["t"]
        w = min(w, max(MIN_W, mw))
        h = min(h, max(MIN_H, mh))
        x = min(max(rx, best["l"]), max(best["l"], best["r"] - w))
        y = min(max(ry, best["t"]), max(best["t"], best["b"] - h))
        return w, h, x, y, sc
    # 完全不可见：移到最近显示器居中
    cx0, cy0 = rx + w // 2, ry + h // 2
    def dist(m):
        mx, my = (m["l"] + m["r"]) // 2, (m["t"] + m["b"]) // 2
        return (mx - cx0) ** 2 + (my - cy0) ** 2
    target = min(logical, key=dist)
    ww, hh, cx, cy = center_in(target)
    return ww, hh, cx, cy, target["scale"]


def save_geom(win):
    try:
        w, h = int(win.width), int(win.height)
        if w < MIN_W or h < MIN_H:
            log(f"跳过保存异常窗口尺寸 {w}x{h}")
            return
        xv, yv = win.x, win.y
        if not (_num(xv) and _num(yv)):
            log(f"跳过保存异常窗口位置 {xv!r},{yv!r}")
            return
        os.makedirs(APP_DIR, exist_ok=True)
        tmp = GEOM_FILE + ".tmp"
        with open(tmp, "w", encoding="utf-8") as f:
            json.dump({"width": w, "height": h, "x": int(xv), "y": int(yv)}, f)
        os.replace(tmp, GEOM_FILE)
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
        _status, data = urlopen_json("/api/settings", timeout=1.0)
        st = (data or {}).get("settings") or {}
        mode = str(st.get("theme") or "").lower()
        dark = _system_theme_dark() if mode == "system" or not mode else (mode == "dark")
        active_id = (st.get("themes") or {}).get("active") or ""
        if active_id:
            try:
                _status, data = urlopen_json("/api/themes", timeout=1.0)
                data = data or {}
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
    """命名互斥量：双击多次只开一个窗口（F-03：第二实例发唤回信号后退出）。"""
    try:
        name = os.environ.get("PI_DESK_MUTEX", "Local\\pi-desktop-single")
        ctypes.windll.kernel32.CreateMutexW(None, False, name)
        return ctypes.windll.kernel32.GetLastError() != 183  # ERROR_ALREADY_EXISTS
    except Exception:
        return True


def create_wake_event():
    """创建命名事件（用于第二实例唤回已有窗口，不用隐藏消息窗口）。"""
    try:
        k = ctypes.windll.kernel32
        k.CreateEventW.restype = ctypes.c_void_p
        k.CreateEventW.argtypes = [ctypes.c_void_p, ctypes.c_int, ctypes.c_int, ctypes.c_wchar_p]
        h = k.CreateEventW(None, False, False, _WAKE_EVENT_NAME)
        return h if h else None
    except Exception as e:
        log("创建唤回事件失败:", e)
        return None


def start_wake_waiter(handle):
    if not handle:
        return
    def _wait():
        try:
            k = ctypes.windll.kernel32
            k.WaitForSingleObject.argtypes = [ctypes.c_void_p, ctypes.c_uint32]
            k.WaitForSingleObject.restype = ctypes.c_uint32
            while True:
                rc = k.WaitForSingleObject(handle, 0xFFFFFFFF)
                if rc not in (0,):
                    break
                log("收到第二实例唤回信号")
                _focus_main(None)
        except Exception as e:
            log("唤回监听异常:", e)
    threading.Thread(target=_wait, name="wake-waiter", daemon=True).start()


def signal_existing_instance():
    try:
        k = ctypes.windll.kernel32
        k.OpenEventW.restype = ctypes.c_void_p
        k.OpenEventW.argtypes = [ctypes.c_uint32, ctypes.c_int, ctypes.c_wchar_p]
        k.SetEvent.argtypes = [ctypes.c_void_p]
        k.CloseHandle.argtypes = [ctypes.c_void_p]
        h = k.OpenEventW(0x0002, False, _WAKE_EVENT_NAME)
        if h:
            k.SetEvent(h)
            k.CloseHandle(h)
            return True
    except Exception as e:
        log("发送唤回信号失败:", e)
    return False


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
MENU_NEW = 1003
MENU_APPROVAL = 1004
MENU_RELOAD = 1005
MENU_RESTART_PI = 1006
MENU_RESTART_BACKEND = 1007
WM_HOTKEY = 0x0312
HOTKEY_ID = 1
WM_TRAY_REAPPLY_HOTKEY = WM_APP + 21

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
    "pending": 0,
    "hotkey_registered": False,
    "hotkey_error": None,
    "hidden_to_tray": False,
    "taskbar_created": None,
}
_QUITTING = False
_TRAY_STOP = threading.Event()
_TRAY_STARTED = False
_WAKE_EVENT_NAME = f"Local\\pi-desktop-wake-{int(os.environ.get('PI_DESK_PORT', '8900'))}"
_BACKEND_LOCK = threading.Lock()
_BACKEND_LOGFILE = None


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
    user32.IsWindowVisible.restype = ctypes.c_int
    user32.IsWindowVisible.argtypes = [ctypes.c_void_p]
    user32.RegisterHotKey.restype = ctypes.c_int
    user32.RegisterHotKey.argtypes = [ctypes.c_void_p, ctypes.c_int, ctypes.c_uint, ctypes.c_uint]
    user32.RegisterWindowMessageW.restype = ctypes.c_uint
    user32.RegisterWindowMessageW.argtypes = [ctypes.c_wchar_p]
    user32.UnregisterHotKey.restype = ctypes.c_int
    user32.UnregisterHotKey.argtypes = [ctypes.c_void_p, ctypes.c_int]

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
    if kind == "newchat":
        return "window.__newChat && window.__newChat()"
    if kind == "reload":
        return "window.__refreshWindow && window.__refreshWindow()"
    return ""


def _redraw_main_window(win, delay: float = 0.0) -> None:
    """恢复/显示后主动触发一次 WebView2 重新布局与重绘，兜底偶发黑屏。"""
    def _kick():
        if delay > 0:
            time.sleep(delay)
        try:
            form = getattr(win, "native", None)
        except Exception:
            form = None
        if form is None:
            return
        try:
            import clr  # noqa: F401  pywebview 已加载 .NET 运行时
            from System import Action

            def _do():
                try:
                    form.PerformLayout()
                    wv = getattr(form, "webview", None)
                    if wv is not None:
                        try:
                            from System.Drawing import Rectangle
                            r = form.ClientRectangle
                            if r.Width > 1 and r.Height > 1:
                                # 轻微改一次 Bounds 再还原，强制 WebView2 重算 RenderedWebViewBounds
                                wv.Bounds = Rectangle(0, 0, r.Width, r.Height - 1)
                                wv.Bounds = Rectangle(0, 0, r.Width, r.Height)
                        except Exception:
                            pass
                        try:
                            wv.Visible = True
                            wv.Invalidate()
                        except Exception:
                            pass
                    form.Invalidate()
                except Exception:
                    pass

            if form.InvokeRequired:
                form.BeginInvoke(Action(_do))
            else:
                _do()
        except Exception as e:
            log("窗口重绘唤醒失败（忽略）:", e)

    threading.Thread(target=_kick, name="webview-redraw", daemon=True).start()


def _focus_main(action=None, run_js: bool = True) -> None:
    """把主窗口拉到前台（最小化托盘/隐藏时一并唤回）；需要时异步回调前端 JS。"""
    win = _TRAY.get("win")
    hwnd = _TRAY.get("main_hwnd")
    was_hidden = bool(_TRAY.get("hidden_to_tray"))
    if hwnd:
        try:
            user32, _s, _k = _win32_api()
            was_hidden = was_hidden or not user32.IsWindowVisible(hwnd)
        except Exception:
            pass
    if win is not None and hasattr(win, "show") and was_hidden:
        try:
            win.show()
        except Exception as e:
            log("显示主窗口失败，改用原生 ShowWindow:", e)
    if hwnd:
        try:
            user32, _s, _k = _win32_api()
            user32.ShowWindow(hwnd, 9 if user32.IsIconic(hwnd) else 5)  # SW_RESTORE / SW_SHOW
            user32.SetForegroundWindow(hwnd)
        except Exception as e:
            log("托盘唤醒窗口失败:", e)
    _TRAY["hidden_to_tray"] = False
    if win is not None:
        # 恢复后连续两次轻量重绘（覆盖显示瞬间 + WebView2 初始化/恢复时序）
        _redraw_main_window(win, 0.08)
        _redraw_main_window(win, 0.45)
    if win and action and run_js:
        try:
            js = _action_to_js(action)
            if js:
                _run_js_async(win, js)
        except Exception as e:
            log("托盘点击回调前端失败:", e)


def _hide_main_window() -> None:
    win = _TRAY.get("win")
    hwnd = _TRAY.get("main_hwnd")
    try:
        if win is not None and hasattr(win, "hide"):
            win.hide()
    except Exception:
        pass
    if hwnd:
        try:
            user32, _s, _k = _win32_api()
            user32.ShowWindow(hwnd, 0)  # SW_HIDE
        except Exception as e:
            log("隐藏主窗口失败:", e)
    _TRAY["hidden_to_tray"] = True
    log("窗口已最小化到托盘（后端与桌宠保持运行）")


def _toggle_main_window() -> None:
    hwnd = _TRAY.get("main_hwnd")
    if not hwnd:
        return
    try:
        user32, _s, _k = _win32_api()
        if _TRAY.get("hidden_to_tray") or not user32.IsWindowVisible(hwnd):
            _focus_main(None)
        else:
            _hide_main_window()
    except Exception as e:
        log("全局快捷键切换窗口失败:", e)


def _apply_hotkey(hwnd) -> bool:
    """按设置注册/注销全局快捷键 Ctrl+Alt+P；冲突时降级并记录。"""
    try:
        user32, _s, _k = _win32_api()
        if _TRAY.get("hotkey_registered"):
            try: user32.UnregisterHotKey(hwnd, HOTKEY_ID)
            except Exception: pass
            _TRAY["hotkey_registered"] = False
        if SHELL_SETTINGS.get("hotkey"):
            MOD_ALT, MOD_CONTROL = 0x0001, 0x0002
            if user32.RegisterHotKey(hwnd, HOTKEY_ID, MOD_CONTROL | MOD_ALT, 0x50):
                _TRAY["hotkey_registered"] = True
                _TRAY["hotkey_error"] = None
                log("全局快捷键 Ctrl+Alt+P 已注册")
            else:
                _TRAY["hotkey_registered"] = False
                _TRAY["hotkey_error"] = "conflict"
                log("全局快捷键 Ctrl+Alt+P 注册失败（可能被其他程序占用），已降级")
        else:
            _TRAY["hotkey_error"] = None
        return bool(_TRAY.get("hotkey_registered"))
    except Exception as e:
        _TRAY["hotkey_error"] = str(e)
        log("全局快捷键处理失败:", e)
        return False


def _show_tray_menu(hwnd) -> None:
    try:
        user32, _s, _k = _win32_api()
        menu = user32.CreatePopupMenu()
        if not menu:
            return
        user32.AppendMenuW(menu, 0, MENU_SHOW, "显示主窗口")
        user32.AppendMenuW(menu, 0, MENU_NEW, "新对话")
        user32.AppendMenuW(menu, 0, MENU_RELOAD, "刷新窗口")
        user32.AppendMenuW(menu, 0, MENU_RESTART_PI, "重启 pi")
        user32.AppendMenuW(menu, 0, MENU_RESTART_BACKEND, "重启后端")
        pending = int(_TRAY.get("pending") or 0)
        user32.AppendMenuW(menu, 0 if pending > 0 else 0x0001, MENU_APPROVAL, f"待确认 ({pending})")
        user32.AppendMenuW(menu, 0x00000800, 0, None)  # MF_SEPARATOR
        user32.AppendMenuW(menu, 0, MENU_EXIT, "退出")
        pt = POINT()
        user32.GetCursorPos(ctypes.byref(pt))
        # TPM_RETURNCMD | TPM_NONOTIFY；先 SetForegroundWindow 再弹菜单，否则点别处菜单不消失
        user32.SetForegroundWindow(hwnd)
        cmd = user32.TrackPopupMenu(menu, 0x0100 | 0x0000, pt.x, pt.y, 0, hwnd, None)
        user32.DestroyMenu(menu)
        if cmd == MENU_SHOW:
            _focus_main(None)
        elif cmd == MENU_NEW:
            _focus_main(("newchat", None))
        elif cmd == MENU_RELOAD:
            _focus_main(("reload", None))
        elif cmd == MENU_RESTART_PI:
            _restart_pi_from_tray()
        elif cmd == MENU_RESTART_BACKEND:
            _restart_backend_from_tray()
        elif cmd == MENU_APPROVAL:
            _focus_main(("approval", None))
        elif cmd == MENU_EXIT:
            _request_quit(user32)
    except Exception as e:
        log("托盘菜单失败:", e)


def _restart_pi_from_tray() -> None:
    def worker():
        try:
            status, _data = post_api("/api/pi/restart", {}, timeout=10.0)
            log(f"托盘重启 pi 返回 {status}")
            _tray_balloon("pi desktop", "已请求重启 pi", "info")
        except Exception as e:
            log("托盘重启 pi 失败:", e)
            _tray_balloon("pi desktop", "重启 pi 失败：" + str(e)[:80], "warning")
    threading.Thread(target=worker, name="tray-restart-pi", daemon=True).start()


def _restart_backend_from_tray() -> None:
    win = _TRAY.get("win")

    def worker():
        try:
            api = _SHELL_API
            if api is not None and hasattr(api, "restart_backend"):
                res = api.restart_backend()
                log(f"托盘重启后端结果: {res}")
            _tray_balloon("pi desktop", "后端已重启，正在刷新窗口", "info")
            if win is not None:
                time.sleep(0.6)
                try:
                    _run_js_async(win, "window.__refreshWindow && window.__refreshWindow()")
                except Exception as e:
                    log("重启后端后刷新窗口失败:", e)
        except Exception as e:
            log("托盘重启后端失败:", e)
            _tray_balloon("pi desktop", "重启后端失败：" + str(e)[:80], "warning")
    threading.Thread(target=worker, name="tray-restart-backend", daemon=True).start()


def _request_quit(user32=None) -> None:
    """托盘/快捷方式退出：绕过「最小化到托盘」，真正关闭窗口。"""
    global _QUITTING
    _QUITTING = True
    main_hwnd = _TRAY.get("main_hwnd")
    if main_hwnd:
        try:
            if user32 is None:
                user32, _s, _k = _win32_api()
            user32.PostMessageW(main_hwnd, WM_CLOSE, 0, 0)
        except Exception as e:
            log("请求退出失败:", e)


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
        if _TRAY.get("taskbar_created") and msg == _TRAY["taskbar_created"]:
            # 资源管理器 / 第三方任务栏（如 Smooth）重新创建任务栏时，把托盘图标重新登记一次
            try:
                nid = _tray_nid(NIF_MESSAGE | NIF_ICON | NIF_TIP)
                shell32.Shell_NotifyIconW(NIM_ADD, ctypes.byref(nid))
            except Exception as e:
                log("托盘图标重建失败:", e)
            return 0
        if msg == WM_COMMAND:
            cmd = int(wparam) & 0xFFFF
            if cmd == MENU_SHOW:
                _focus_main(None)
            elif cmd == MENU_NEW:
                _focus_main(("newchat", None))
            elif cmd == MENU_RELOAD:
                _focus_main(("reload", None))
            elif cmd == MENU_RESTART_PI:
                _restart_pi_from_tray()
            elif cmd == MENU_RESTART_BACKEND:
                _restart_backend_from_tray()
            elif cmd == MENU_APPROVAL:
                _focus_main(("approval", None))
            elif cmd == MENU_EXIT:
                _request_quit(user32)
            return 0
        if msg == WM_HOTKEY:
            if int(wparam) == HOTKEY_ID:
                _toggle_main_window()
            return 0
        if msg == WM_TRAY_REAPPLY_HOTKEY:
            _apply_hotkey(hwnd)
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
        status, data = urlopen_json("/api/workbench/brief", timeout=timeout)
        if status != 200:
            return None
        return data
    except Exception:
        return None


def _fetch_health_detail(timeout=1.4):
    try:
        status, data = urlopen_json("/api/health/detail", timeout=timeout)
        if status == 200 and isinstance(data, dict):
            BACKEND_DIAG["oldBackend"] = False
            return data
        return None
    except urllib.error.HTTPError as e:
        if e.code in (401, 404):
            BACKEND_DIAG["oldBackend"] = True
        return None
    except Exception:
        return None


def _tray_poll_loop() -> None:
    """轮询工作台摘要：更新托盘图标/提示，待审批与任务结束弹系统气泡。"""
    last_approval_sig = ""
    last_run = None
    last_ui_action = 0
    last_boot_id = None
    while not _TRAY_STOP.wait(3.0 if _TRAY.get("hidden_to_tray") else 0.4):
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
            _TRAY["pending"] = pending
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
        try:
            _TRAY["taskbar_created"] = user32.RegisterWindowMessageW("TaskbarCreated")
        except Exception:
            _TRAY["taskbar_created"] = None
        nid = _tray_nid(NIF_MESSAGE | NIF_ICON | NIF_TIP)
        if not shell32.Shell_NotifyIconW(NIM_ADD, ctypes.byref(nid)):
            log("托盘图标添加失败")
        _apply_hotkey(hwnd)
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


# ================= 桌面独占能力：原生对话框 / 开机自启 / 壳桥接 =================

RUN_KEY = r"Software\Microsoft\Windows\CurrentVersion\Run"
RUN_NAME = "PiDesktop"


def _autostart_command() -> str:
    if getattr(sys, "frozen", False):
        return f'"{sys.executable}"'
    exe = sys.executable
    try:
        cand = os.path.join(os.path.dirname(exe), "pythonw.exe")
        if os.path.exists(cand):
            exe = cand
    except Exception:
        pass
    return f'"{exe}" "{os.path.abspath(__file__)}"'


def get_autostart() -> bool:
    try:
        import winreg
        with winreg.OpenKey(winreg.HKEY_CURRENT_USER, RUN_KEY, 0, winreg.KEY_READ) as k:
            val, _t = winreg.QueryValueEx(k, RUN_NAME)
            return bool(val)
    except FileNotFoundError:
        return False
    except Exception:
        return bool(SHELL_SETTINGS.get("autostart"))


def set_autostart(enabled: bool) -> bool:
    try:
        import winreg
        with winreg.CreateKeyEx(winreg.HKEY_CURRENT_USER, RUN_KEY, 0, winreg.KEY_SET_VALUE) as k:
            if enabled:
                winreg.SetValueEx(k, RUN_NAME, 0, winreg.REG_SZ, _autostart_command())
            else:
                try:
                    winreg.DeleteValue(k, RUN_NAME)
                except FileNotFoundError:
                    pass
    except Exception as e:
        log("写入开机自启注册表失败:", e)
    SHELL_SETTINGS["autostart"] = bool(enabled)
    save_shell_settings()
    return get_autostart()


def _pick_files_dialog(multiple=False, title="选择文件", start_dir=None):
    if sys.platform != "win32":
        return []
    try:
        class OPENFILENAMEW(ctypes.Structure):
            _fields_ = [
                ("lStructSize", ctypes.c_uint32),
                ("hwndOwner", ctypes.c_void_p),
                ("hInstance", ctypes.c_void_p),
                ("lpstrFilter", ctypes.c_void_p),
                ("lpstrCustomFilter", ctypes.c_void_p),
                ("nMaxCustFilter", ctypes.c_uint32),
                ("nFilterIndex", ctypes.c_uint32),
                ("lpstrFile", ctypes.c_void_p),
                ("nMaxFile", ctypes.c_uint32),
                ("lpstrFileTitle", ctypes.c_void_p),
                ("nMaxFileTitle", ctypes.c_uint32),
                ("lpstrInitialDir", ctypes.c_wchar_p),
                ("lpstrTitle", ctypes.c_wchar_p),
                ("Flags", ctypes.c_uint32),
                ("nFileOffset", ctypes.c_uint16),
                ("nFileExtension", ctypes.c_uint16),
                ("lpstrDefExt", ctypes.c_wchar_p),
                ("lCustData", ctypes.c_ssize_t),
                ("lpfnHook", ctypes.c_void_p),
                ("lpTemplateName", ctypes.c_wchar_p),
                ("pvReserved", ctypes.c_void_p),
                ("dwReserved", ctypes.c_uint32),
                ("FlagsEx", ctypes.c_uint32),
            ]
        size = 65536 if multiple else 4096
        buf = ctypes.create_unicode_buffer(size)
        filt = ctypes.create_unicode_buffer("所有文件\0*.*\0\0")
        ofn = OPENFILENAMEW()
        ofn.lStructSize = ctypes.sizeof(OPENFILENAMEW)
        ofn.hwndOwner = int(_TRAY.get("main_hwnd") or 0)
        ofn.lpstrFilter = ctypes.cast(filt, ctypes.c_void_p)
        ofn.lpstrFile = ctypes.cast(buf, ctypes.c_void_p)
        ofn.nMaxFile = size
        ofn.lpstrTitle = title
        if start_dir:
            ofn.lpstrInitialDir = start_dir
        OFN_EXPLORER = 0x00080000
        OFN_FILEMUSTEXIST = 0x00001000
        OFN_PATHMUSTEXIST = 0x00000800
        OFN_NOCHANGEDIR = 0x00000008
        OFN_ALLOWMULTISELECT = 0x00000200
        ofn.Flags = OFN_EXPLORER | OFN_FILEMUSTEXIST | OFN_PATHMUSTEXIST | OFN_NOCHANGEDIR
        if multiple:
            ofn.Flags |= OFN_ALLOWMULTISELECT
        comdlg = ctypes.windll.comdlg32
        comdlg.GetOpenFileNameW.argtypes = [ctypes.POINTER(OPENFILENAMEW)]
        comdlg.GetOpenFileNameW.restype = ctypes.c_int
        if not comdlg.GetOpenFileNameW(ctypes.byref(ofn)):
            return []
        parts = []
        i = 0
        n = len(buf)
        while i < n:
            j = i
            while j < n and buf[j] != "\x00":
                j += 1
            seg = "".join(buf[i:j])
            if not seg:
                break
            parts.append(seg)
            i = j + 1
        if not parts:
            return []
        if len(parts) == 1:
            return [parts[0]]
        base = parts[0]
        if multiple:
            return [os.path.join(base, p) if not os.path.isabs(p) else p for p in parts[1:]]
        return [parts[0]]
    except Exception as e:
        log("pick_files 失败:", e)
        return []


class _GUID(ctypes.Structure):
    _fields_ = [
        ("Data1", ctypes.c_uint32),
        ("Data2", ctypes.c_uint16),
        ("Data3", ctypes.c_uint16),
        ("Data4", ctypes.c_ubyte * 8),
    ]


def _make_guid(text: str):
    import uuid
    return _GUID.from_buffer_copy(uuid.UUID(text).bytes_le)


def _pick_folder_dialog(start_dir=None):
    """Win32 原生文件夹选择器（IFileOpenDialog + FOS_PICKFOLDERS），不依赖 tkinter。"""
    if sys.platform != "win32":
        return None
    ole32 = ctypes.windll.ole32
    ole32.CoInitializeEx.argtypes = [ctypes.c_void_p, ctypes.c_uint32]
    ole32.CoInitializeEx.restype = ctypes.c_long
    inited = False
    try:
        hr_init = ole32.CoInitializeEx(None, 0x2)  # COINIT_APARTMENTTHREADED
        inited = hr_init in (0, 1)
        clsid = _make_guid("DC1C5A9C-E88A-4DDE-A5A1-60F82A20AEF7")
        iid = _make_guid("D57C7288-D4AD-4768-BE02-9D969532D960")
        ole32.CoCreateInstance.argtypes = [
            ctypes.POINTER(_GUID), ctypes.c_void_p, ctypes.c_uint32,
            ctypes.POINTER(_GUID), ctypes.POINTER(ctypes.c_void_p),
        ]
        ole32.CoCreateInstance.restype = ctypes.c_long
        dlg = ctypes.c_void_p()
        hr = ole32.CoCreateInstance(ctypes.byref(clsid), None, 1, ctypes.byref(iid), ctypes.byref(dlg))
        if hr != 0 or not dlg.value:
            log(f"IFileOpenDialog 创建失败 hr=0x{hr & 0xffffffff:08x}")
            return None

        def vtable_call(ptr, index, restype, argtypes, *args):
            vt = ctypes.cast(ptr, ctypes.POINTER(ctypes.POINTER(ctypes.c_void_p))).contents
            fn = ctypes.WINFUNCTYPE(restype, ctypes.c_void_p, *argtypes)(vt[index])
            return fn(ptr, *args)

        def release(ptr):
            try:
                vtable_call(ptr, 2, ctypes.c_ulong, [])
            except Exception:
                pass

        try:
            opts = ctypes.c_uint32(0)
            vtable_call(dlg, 10, ctypes.c_long, [ctypes.POINTER(ctypes.c_uint32)], ctypes.byref(opts))
            FOS_PICKFOLDERS = 0x20
            FOS_FORCEFILESYSTEM = 0x40
            FOS_PATHMUSTEXIST = 0x800
            FOS_NOCHANGEDIR = 0x8
            vtable_call(dlg, 9, ctypes.c_long, [ctypes.c_uint32], opts.value | FOS_PICKFOLDERS | FOS_FORCEFILESYSTEM | FOS_PATHMUSTEXIST | FOS_NOCHANGEDIR)
            try:
                vtable_call(dlg, 17, ctypes.c_long, [ctypes.c_wchar_p], "选择文件夹")
            except Exception:
                pass
            if start_dir:
                try:
                    shell32 = ctypes.windll.shell32
                    shell32.SHCreateItemFromParsingName.argtypes = [ctypes.c_wchar_p, ctypes.c_void_p, ctypes.POINTER(_GUID), ctypes.POINTER(ctypes.c_void_p)]
                    shell32.SHCreateItemFromParsingName.restype = ctypes.c_long
                    iid_item = _make_guid("43826D1E-E718-42EE-BC55-A1E261C37BFE")
                    item0 = ctypes.c_void_p()
                    if shell32.SHCreateItemFromParsingName(str(start_dir), None, ctypes.byref(iid_item), ctypes.byref(item0)) == 0 and item0.value:
                        vtable_call(dlg, 12, ctypes.c_long, [ctypes.c_void_p], item0)
                        release(item0)
                except Exception:
                    pass
            owner = int(_TRAY.get("main_hwnd") or 0)
            hr_show = vtable_call(dlg, 3, ctypes.c_long, [ctypes.c_void_p], owner or None)
            if hr_show != 0:
                return None
            item = ctypes.c_void_p()
            if vtable_call(dlg, 20, ctypes.c_long, [ctypes.POINTER(ctypes.c_void_p)], ctypes.byref(item)) != 0 or not item.value:
                return None
            try:
                pw = ctypes.c_wchar_p()
                hr_name = vtable_call(item, 5, ctypes.c_long, [ctypes.c_uint32, ctypes.POINTER(ctypes.c_wchar_p)], 0x80058000, ctypes.byref(pw))
                if hr_name != 0 or not pw.value:
                    return None
                result = pw.value
                try:
                    ole32.CoTaskMemFree(pw)
                except Exception:
                    pass
                return result
            finally:
                release(item)
        finally:
            release(dlg)
    except Exception as e:
        log("pick_folder 失败:", e)
        return None
    finally:
        if inited:
            try:
                ole32.CoUninitialize()
            except Exception:
                pass


def _open_logs_dir():
    try:
        distro = os.environ.get("WSL_DISTRO_NAME") or DISTRO
        wsl_user = WSL_USER
        inner = f"mkdir -p ~/.config/pi-desktop/logs && wslpath -w ~/.config/pi-desktop/logs"
        rc, out, _err = _run_wsl_bash(inner, timeout=3.0)
        target = out.strip().splitlines()[-1] if rc == 0 and out.strip() else "~/.config/pi-desktop/logs"
        subprocess.Popen(["explorer.exe", target], creationflags=CREATE_NO_WINDOW)
        return target
    except Exception as e:
        log("打开日志目录失败:", e)
        return ""


def _wsl_to_win_path(p):
    """WSL/Windows 路径 → Windows 可用的对话框/资源管理器路径。"""
    s = str(p or "").strip()
    if not s:
        return ""
    if re.match(r"^[A-Za-z]:[\\/]", s) or s.startswith("\\\\"):
        return s
    m = re.match(r"^/mnt/([A-Za-z])(?:/(.*))?$", s)
    if m:
        rest = (m.group(2) or "").replace("/", "\\")
        return f"{m.group(1).upper()}:\\{rest}"
    if s.startswith("/"):
        return f"\\\\wsl.localhost\\{DISTRO}" + s.replace("/", "\\")
    return s


def _remember_pick_dir(path):
    """记住上次在原生选择器里停留的目录（Windows 路径），下次打开直接定位。"""
    try:
        s = str(path or "").strip()
        if not s:
            return
        if sys.platform == "win32":
            base = s if os.path.isdir(s) else os.path.dirname(s)
        else:
            base = s if s.endswith("/") else s.rsplit("/", 1)[0]
        if base:
            SHELL_SETTINGS["lastPickDir"] = base
            save_shell_settings()
    except Exception:
        pass


def _flash_main_window():
    hwnd = _TRAY.get("main_hwnd")
    if not hwnd or sys.platform != "win32":
        return False
    try:
        class FLASHWINFO(ctypes.Structure):
            _fields_ = [
                ("cbSize", ctypes.c_uint),
                ("hwnd", ctypes.c_void_p),
                ("dwFlags", ctypes.c_uint),
                ("uCount", ctypes.c_uint),
                ("dwTimeout", ctypes.c_uint),
            ]
        user32 = ctypes.windll.user32
        user32.FlashWindowEx.argtypes = [ctypes.c_void_p]
        user32.FlashWindowEx.restype = ctypes.c_int
        info = FLASHWINFO()
        info.cbSize = ctypes.sizeof(FLASHWINFO)
        info.hwnd = hwnd
        info.dwFlags = 0x00000003 | 0x0000000C  # FLASHW_ALL | FLASHW_TIMERNOFG
        info.uCount = 3
        info.dwTimeout = 0
        user32.FlashWindowEx(ctypes.byref(info))
        return True
    except Exception as e:
        log("任务栏闪烁失败:", e)
        return False


_DROP_HANDLER = None


def _register_drop(win):
    """pywebview DOM drop 事件能拿到真实路径，转给前端决定切换工作区或加附件。"""
    global _DROP_HANDLER
    try:
        if win is None or not hasattr(win, "dom"):
            return
        def on_drop(e):
            try:
                d = e if isinstance(e, dict) else {}
                transfer = d.get("domTransfer") or d.get("dataTransfer") or {}
                files = transfer.get("files") or d.get("files") or []
                paths = []
                for f in files:
                    if isinstance(f, str):
                        paths.append(f)
                    elif isinstance(f, dict):
                        pth = f.get("pywebviewFullPath") or f.get("path") or f.get("name") or ""
                        if pth:
                            paths.append(pth)
                if paths:
                    _run_js_async(win, "window.__handleShellDrop && window.__handleShellDrop(%s)" % json.dumps(paths))
            except Exception as ex:
                log("drop 回调处理失败:", ex)
        try:
            from webview.dom import DOMEventHandler
            handler = DOMEventHandler(on_drop, prevent_default=True, stop_propagation=False)
        except Exception:
            handler = on_drop
        ev = win.dom.document.events.drop
        if _DROP_HANDLER is not None:
            try:
                ev -= _DROP_HANDLER
            except Exception:
                pass
        ev += handler
        _DROP_HANDLER = handler
        log("已注册真实路径拖放回调")
        _run_js_async(win, "window.__shellDropReady && window.__shellDropReady()")
    except Exception as e:
        log("注册拖放回调失败:", e)


class ShellApi:
    """pywebview js_api：前端通过 window.pywebview.api 调用的薄封装。"""

    def shell_info(self):
        return {
            "desktop": True,
            "version": APP_VERSION,
            "port": PORT,
            "origin": URL,
            "capabilities": ["pick_folder", "pick_files", "notify", "close_to_tray", "autostart", "hotkey", "drop_paths", "flash_window"],
            "settings": self.get_shell_settings(),
            "probes": recent_probes(),
            "authRequired": PORT == 8900,
        }

    def shell_diagnostics(self):
        detail = _fetch_health_detail()
        return {
            "desktop": True,
            "version": APP_VERSION,
            "port": PORT,
            "origin": URL,
            "settings": self.get_shell_settings(),
            "probes": recent_probes(),
            "backendDiag": dict(BACKEND_DIAG),
            "wsl": classify_wsl(),
            "oldBackend": bool(BACKEND_DIAG.get("oldBackend")),
            "healthDetail": detail,
            "hotkeyRegistered": bool(_TRAY.get("hotkey_registered")),
            "hotkeyError": _TRAY.get("hotkey_error"),
            "pendingApprovals": int(_TRAY.get("pending") or 0),
            "autostartCommand": _autostart_command() if sys.platform == "win32" else "",
        }

    def pick_folder(self, startPath=None):
        raw = startPath or SHELL_SETTINGS.get("lastPickDir") or ""
        start = _wsl_to_win_path(str(raw)) if raw else None
        res = _pick_folder_dialog(start)
        if res:
            _remember_pick_dir(res)
        return res

    def pick_files(self, multiple=False):
        raw = SHELL_SETTINGS.get("lastPickDir") or ""
        start = _wsl_to_win_path(str(raw)) if raw else None
        res = _pick_files_dialog(bool(multiple), start_dir=start)
        if res:
            _remember_pick_dir(res[0])
        return res

    def flash_window(self):
        return {"ok": _flash_main_window()}

    def notify(self, title="pi desktop", body="", action=None):
        act = None
        if action == "newchat":
            act = ("newchat", None)
        elif action == "approval":
            act = ("approval", None)
        elif action == "settings":
            act = ("settings", None)
        elif action == "workbench":
            act = ("workbench", None)
        _tray_balloon(str(title or "pi desktop"), str(body or ""), "info", act)
        return {"ok": True}

    def open_logs(self):
        target = _open_logs_dir()
        return {"ok": bool(target), "path": target}

    def restart_backend(self):
        """重启壳拉起的后端：优先 pid 文件，过期时按监听端口找回真后端并校验 cmdline。"""
        global BACKEND_ERROR, BACKEND_STAGE
        with _BACKEND_LOCK:
            return self._restart_backend_locked_api()

    def _restart_backend_locked_api(self):
        stopped, detail = stop_stale_backend()
        if detail != "no_pid" and not stopped and port_open(0.25):
            return {"ok": False, "stopped": False, "started": False, "error": f"端口 {PORT} 未释放（{detail}）"}
        time.sleep(0.3)
        BACKEND_ERROR = None
        BACKEND_STAGE = "正在重启后端"
        started = start_server()
        ok = False
        deadline = time.time() + 15
        while started and time.time() < deadline:
            cls, _det, lat = classify_backend_health(timeout=1.0)
            if cls == "online_same_version":
                record_probe(True, lat, "online", "")
                BACKEND_DIAG.update({"state": "online", "reason": None})
                ok = True
                break
            time.sleep(0.5)
        return {"ok": ok, "stopped": stopped, "started": started}

    def get_shell_settings(self):
        return {
            "closeBehavior": SHELL_SETTINGS.get("closeBehavior") or "exit",
            "autostart": get_autostart() if sys.platform == "win32" else bool(SHELL_SETTINGS.get("autostart")),
            "hotkey": bool(SHELL_SETTINGS.get("hotkey")),
            "hotkeyRegistered": bool(_TRAY.get("hotkey_registered")),
            "hotkeyError": _TRAY.get("hotkey_error"),
        }

    def set_shell_settings(self, patch=None, **kwargs):
        data = {}
        if isinstance(patch, dict):
            data.update(patch)
        data.update(kwargs)
        if "closeBehavior" in data:
            v = str(data.get("closeBehavior") or "exit")
            SHELL_SETTINGS["closeBehavior"] = v if v in ("exit", "tray") else "exit"
        if "autostart" in data:
            set_autostart(bool(data.get("autostart")))
        if "hotkey" in data:
            SHELL_SETTINGS["hotkey"] = bool(data.get("hotkey"))
            hwnd = _TRAY.get("hwnd")
            if hwnd:
                try:
                    user32, _s, _k = _win32_api()
                    user32.PostMessageW(hwnd, WM_TRAY_REAPPLY_HOTKEY, 0, 0)
                except Exception:
                    pass
        save_shell_settings()
        return self.get_shell_settings()


_SHELL_API = None


def main():
    global _SHELL_API
    if not single_instance():
        log("已经有一个实例在跑，发送唤回信号后退出")
        signal_existing_instance()
        return
    wake_handle = create_wake_event()
    start_wake_waiter(wake_handle)

    log(f"启动（pid={os.getpid()}，version={APP_VERSION}）")
    write_shell_pid()

    # 先拉后端，和 webview/WebView2 初始化并行；窗口不再等它
    threading.Thread(target=ensure_backend, name="backend-boot", daemon=True).start()

    w, h, x, y = load_geom()
    w, h, x, y, scale = resolve_window_geom(w, h, x, y)
    log(f"窗口 {w}x{h} @ ({x},{y})，显示器={len(_monitor_list())}，DPI 缩放 {scale}")
    log("WebView2 浏览器参数:", WEBVIEW2_ARGS)

    try:
        import webview  # 延迟 import：让上面的 wsl.exe 先跑起来
    except Exception as e:
        log("加载 webview 模块失败:", e)
        try:
            ctypes.windll.user32.MessageBoxW(None, f"缺少 WebView 运行环境，无法启动 pi desktop。\n{os.path.join(APP_DIR, 'app.log')}", "pi desktop 启动失败", 0x10)
        except Exception:
            pass
        return

    _SHELL_API = ShellApi()
    win = webview.create_window(
        os.environ.get("PI_DESK_TITLE", "pi desktop"),
        html=SPLASH_HTML,
        width=w,
        height=h,
        x=x,
        y=y,
        min_size=(960, 620),
        background_color="#0E0E10",
        js_api=_SHELL_API,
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

    def on_loaded():
        _register_drop(win)

    try:
        win.events.loaded += on_loaded
    except Exception as e:
        log("绑定 loaded 事件失败（拖放真实路径可能不可用）:", e)

    def on_restored():
        # 从最小化/最大化恢复时也兜底重绘，避免偶发黑屏
        _redraw_main_window(win, 0.05)

    try:
        win.events.restored += on_restored
    except Exception as e:
        log("绑定 restored 事件失败:", e)

    def on_closing():
        # 关闭到托盘：隐藏窗口，后端与桌宠保持运行；托盘「退出」或设置=exit 时真正退出
        global _QUITTING
        if SHELL_SETTINGS.get("closeBehavior") == "tray" and not _QUITTING:
            save_geom(win)
            _hide_main_window()
            return False
        _QUITTING = True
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
    except Exception as e:
        log("启动 WebView 失败（可能缺少 WebView2 运行时）:", e)
        try:
            ctypes.windll.user32.MessageBoxW(None, f"WebView2 运行时缺失或启动失败。\n{os.path.join(APP_DIR, 'app.log')}", "pi desktop 启动失败", 0x10)
        except Exception:
            pass
    finally:
        # 兜底：closing 没走到（比如窗口被直接销毁）也照样收桌宠
        stop_tray()
        stop_pet("壳退出")
        clear_shell_pid()


if __name__ == "__main__":
    main()
