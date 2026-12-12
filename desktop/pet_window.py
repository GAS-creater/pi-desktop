"""
桌宠窗口 —— Win32 分层窗口 + UpdateLayeredWindow，逐像素透明。

为什么不用 WebView2：WebView2 不支持桌面级 per-pixel alpha，
`transparent=True` 只能让页面背景透明，窗体本身仍是实心方块。
分层窗口是唯一能做到「宠物趴在桌面上、背景透出壁纸」的方式。

这个窗口跑在独立线程里，有自己的消息循环，和 pywebview 主窗口互不干扰。
"""
from __future__ import annotations

import ctypes
import json
import os
import threading
import time
import urllib.request
from ctypes import wintypes
from typing import Optional

from PIL import Image

user32 = ctypes.windll.user32
gdi32 = ctypes.windll.gdi32
kernel32 = ctypes.windll.kernel32

# ---- 常量 ----
WS_POPUP = 0x80000000
WS_VISIBLE = 0x10000000
WS_EX_LAYERED = 0x00080000
WS_EX_TOPMOST = 0x00000008
WS_EX_TOOLWINDOW = 0x00000080
CS_DBLCLKS = 0x0008
ULW_ALPHA = 0x00000002
AC_SRC_OVER = 0x00
AC_SRC_ALPHA = 0x01
SW_SHOW = 5
SW_SHOWNOACTIVATE = 4
HWND_TOPMOST = -1
SWP_NOSIZE = 0x0001
SWP_NOACTIVATE = 0x0010
SWP_SHOWWINDOW = 0x0040

WM_DESTROY = 0x0002
WM_CLOSE = 0x0010
WM_MOUSEMOVE = 0x0200
WM_LBUTTONDOWN = 0x0201
WM_LBUTTONUP = 0x0202
WM_LBUTTONDBLCLK = 0x0203
WM_RBUTTONUP = 0x0205
WM_NCHITTEST = 0x0084
HTCAPTION = 2
HTTRANSPARENT = -1

FPS = {  # 每种状态的播放帧率
    "idle": 4, "running": 12, "running-right": 12, "running-left": 12,
    "review": 6, "waiting": 3, "failed": 4, "waving": 8, "jumping": 12,
}
STATES = list(FPS.keys())


class POINT(ctypes.Structure):
    _fields_ = [("x", ctypes.c_long), ("y", ctypes.c_long)]


class SIZE(ctypes.Structure):
    _fields_ = [("cx", ctypes.c_long), ("cy", ctypes.c_long)]


class BLENDFUNCTION(ctypes.Structure):
    _fields_ = [("BlendOp", ctypes.c_byte), ("BlendFlags", ctypes.c_byte),
                ("SourceConstantAlpha", ctypes.c_byte), ("AlphaFormat", ctypes.c_byte)]


class RECT(ctypes.Structure):
    _fields_ = [("left", ctypes.c_long), ("top", ctypes.c_long),
                ("right", ctypes.c_long), ("bottom", ctypes.c_long)]


class WNDCLASSW(ctypes.Structure):
    _fields_ = [("style", wintypes.UINT), ("lpfnWndProc", ctypes.c_void_p),
                ("cbClsExtra", ctypes.c_int), ("cbWndExtra", ctypes.c_int),
                ("hInstance", wintypes.HINSTANCE), ("hIcon", wintypes.HICON),
                ("hCursor", wintypes.HANDLE), ("hbrBackground", wintypes.HBRUSH),
                ("lpszMenuName", wintypes.LPCWSTR), ("lpszClassName", wintypes.LPCWSTR)]


# 显式 argtypes，否则 64 位下句柄会被截断成 int
gdi32.CreateCompatibleDC.restype = wintypes.HDC
gdi32.CreateCompatibleDC.argtypes = [wintypes.HDC]
gdi32.CreateDIBSection.restype = wintypes.HBITMAP
gdi32.CreateDIBSection.argtypes = [wintypes.HDC, ctypes.c_void_p, wintypes.UINT,
                                   ctypes.POINTER(ctypes.c_void_p), wintypes.HANDLE, wintypes.DWORD]
gdi32.SelectObject.restype = wintypes.HGDIOBJ
gdi32.SelectObject.argtypes = [wintypes.HDC, wintypes.HGDIOBJ]
gdi32.DeleteObject.argtypes = [wintypes.HGDIOBJ]
gdi32.DeleteDC.argtypes = [wintypes.HDC]
user32.GetDC.restype = wintypes.HDC
user32.GetDC.argtypes = [wintypes.HWND]
user32.ReleaseDC.argtypes = [wintypes.HWND, wintypes.HDC]
user32.UpdateLayeredWindow.restype = wintypes.BOOL
user32.UpdateLayeredWindow.argtypes = [wintypes.HWND, wintypes.HDC, ctypes.POINTER(POINT),
                                       ctypes.POINTER(SIZE), wintypes.HDC, ctypes.POINTER(POINT),
                                       wintypes.DWORD, ctypes.POINTER(BLENDFUNCTION), wintypes.DWORD]
user32.CreateWindowExW.restype = wintypes.HWND
user32.CreateWindowExW.argtypes = [wintypes.DWORD, wintypes.LPCWSTR, wintypes.LPCWSTR, wintypes.DWORD,
                                   ctypes.c_int, ctypes.c_int, ctypes.c_int, ctypes.c_int,
                                   wintypes.HWND, wintypes.HMENU, wintypes.HINSTANCE, wintypes.LPVOID]
user32.DefWindowProcW.restype = ctypes.c_ssize_t
user32.DefWindowProcW.argtypes = [wintypes.HWND, wintypes.UINT, wintypes.WPARAM, wintypes.LPARAM]
user32.SetWindowPos.argtypes = [wintypes.HWND, wintypes.HWND, ctypes.c_int, ctypes.c_int,
                                ctypes.c_int, ctypes.c_int, wintypes.UINT]
user32.GetCursorPos.argtypes = [ctypes.POINTER(POINT)]

WNDPROC = ctypes.WINFUNCTYPE(ctypes.c_ssize_t, wintypes.HWND, wintypes.UINT, wintypes.WPARAM, wintypes.LPARAM)


class PetWindow:
    """透明置顶的桌宠窗口。start() 会阻塞，请放在独立线程里跑。"""

    def __init__(self, state_dir: str, api_base: str = "http://127.0.0.1:8899",
                 skin: str = "", scale: float = 0.72):
        self.state_dir = state_dir
        self.skins_dir = os.path.join(state_dir, "skins")
        self.api = api_base
        self.skin = skin
        self.scale = scale

        self.frames: dict[str, list[Image.Image]] = {}
        self.state = "idle"
        self.frame_idx = 0
        self.hwnd = None
        self.width = 192
        self.height = 208
        self.x, self.y = 1400, 700
        self._drag = None
        self._drag_moved = False
        self._click_at = 0.0
        self._wndproc_cb = WNDPROC(self._wndproc)
        self._running = True
        self._geom_file = os.path.join(os.environ.get("APPDATA", "."), "pi-desktop", "pet-pos.json")
        self.skins: list[dict] = []

    # ---------- 对外 ----------
    def set_state(self, state: str):
        if state in self.frames and state != self.state:
            self.state = state
            self.frame_idx = 0

    def move_to(self, x: int, y: int):
        self.x, self.y = x, y
        if self.hwnd:
            user32.SetWindowPos(self.hwnd, HWND_TOPMOST, x, y, 0, 0,
                                SWP_NOSIZE | SWP_NOACTIVATE | SWP_SHOWWINDOW)

    def start(self):
        self._load_geom()
        self._register()
        self._create()
        self._load_skin(self.skin)
        self._show()
        self._loop()

    # ---------- 内部 ----------
    def _log(self, *a):
        try:
            d = os.path.join(os.environ.get("APPDATA", "."), "pi-desktop")
            os.makedirs(d, exist_ok=True)
            with open(os.path.join(d, "pet-window.log"), "a", encoding="utf-8") as f:
                f.write(time.strftime("%m-%d %H:%M:%S ") + " ".join(str(x) for x in a) + "\n")
        except Exception:
            pass

    def _load_geom(self):
        try:
            with open(self._geom_file, "r", encoding="utf-8") as f:
                g = json.load(f)
            self.x, self.y = int(g["x"]), int(g["y"])
        except Exception:
            # 默认右下角
            try:
                sw = user32.GetSystemMetrics(0)
                sh = user32.GetSystemMetrics(1)
                self.x, self.y = sw - self.width - 80, sh - self.height - 120
            except Exception:
                pass

    def _save_geom(self):
        try:
            os.makedirs(os.path.dirname(self._geom_file), exist_ok=True)
            with open(self._geom_file, "w", encoding="utf-8") as f:
                json.dump({"x": self.x, "y": self.y, "skin": self.skin}, f)
        except Exception:
            pass

    def _register(self):
        hinst = kernel32.GetModuleHandleW(None)
        wc = WNDCLASSW()
        wc.style = CS_DBLCLKS
        wc.lpfnWndProc = ctypes.cast(self._wndproc_cb, ctypes.c_void_p)
        wc.hInstance = hinst
        wc.lpszClassName = "PiPetLayerWindow"
        user32.RegisterClassW(ctypes.byref(wc))
        self._hinst = hinst

    def _create(self):
        self.hwnd = user32.CreateWindowExW(
            WS_EX_LAYERED | WS_EX_TOPMOST | WS_EX_TOOLWINDOW,
            "PiPetLayerWindow", "pi pet", WS_POPUP | WS_VISIBLE,
            self.x, self.y, self.width, self.height,
            None, None, self._hinst, None,
        )
        if not self.hwnd:
            raise RuntimeError("CreateWindowExW 失败")
        self._log("窗口创建 hwnd=", self.hwnd)

    def _load_skin(self, skin: str):
        if not skin:
            skin = self._read_current_skin()
        if not skin:
            return
        base = os.path.join(self.skins_dir, skin, "frames")
        if not os.path.isdir(base):
            self._log("皮肤目录不存在:", base)
            return

        frames = {}
        for st in STATES:
            d = os.path.join(base, st)
            if not os.path.isdir(d):
                continue
            files = sorted(f for f in os.listdir(d) if f.lower().startswith("frame_") and f.lower().endswith(".png"))
            if not files:
                continue
            imgs = []
            for fn in files:
                try:
                    im = Image.open(os.path.join(d, fn)).convert("RGBA")
                    if self.scale != 1.0:
                        im = im.resize((int(im.width * self.scale), int(im.height * self.scale)), Image.LANCZOS)
                    imgs.append(im)
                except Exception:
                    pass
            if imgs:
                frames[st] = imgs

        if not frames:
            self._log("没加载到帧:", skin)
            return

        self.frames = frames
        self.skin = skin
        first = frames.get("idle") or next(iter(frames.values()))
        self.width, self.height = first[0].size
        if self.hwnd:
            user32.SetWindowPos(self.hwnd, HWND_TOPMOST, self.x, self.y, self.width, self.height,
                                SWP_NOACTIVATE | SWP_SHOWWINDOW)
        self._log("皮肤加载:", skin, "状态:", list(frames), "尺寸:", self.width, self.height)

    def _read_current_skin(self) -> str:
        try:
            with open(os.path.join(self.state_dir, "skins.json"), "r", encoding="utf-8-sig") as f:
                return json.load(f).get("skin") or ""
        except Exception:
            return ""

    def _show(self):
        user32.ShowWindow(self.hwnd, SW_SHOWNOACTIVATE)
        user32.SetWindowPos(self.hwnd, HWND_TOPMOST, self.x, self.y, self.width, self.height,
                            SWP_NOACTIVATE | SWP_SHOWWINDOW)
        self._blit()

    def _blit(self):
        frames = self.frames.get(self.state) or self.frames.get("idle")
        if not frames or not self.hwnd:
            return
        img = frames[self.frame_idx % len(frames)]
        data = img.tobytes("raw", "BGRA")

        hdc_screen = user32.GetDC(None)
        hdc_mem = gdi32.CreateCompatibleDC(hdc_screen)
        bmi = ctypes.create_string_buffer(40)
        ctypes.memset(bmi, 0, 40)
        p = ctypes.cast(bmi, ctypes.POINTER(ctypes.c_uint32))
        p[0] = 40
        ctypes.cast(bmi, ctypes.POINTER(ctypes.c_int32))[1] = img.width
        ctypes.cast(bmi, ctypes.POINTER(ctypes.c_int32))[2] = -img.height
        ctypes.cast(bmi, ctypes.POINTER(ctypes.c_uint16))[6] = 1
        ctypes.cast(bmi, ctypes.POINTER(ctypes.c_uint16))[7] = 32
        ppv = ctypes.c_void_p()
        hbmp = gdi32.CreateDIBSection(hdc_screen, bmi, 0, ctypes.byref(ppv), None, 0)
        ctypes.memmove(ppv, data, len(data))
        old = gdi32.SelectObject(hdc_mem, hbmp)

        pt_dst = POINT(self.x, self.y)
        pt_src = POINT(0, 0)
        size = SIZE(img.width, img.height)
        blend = BLENDFUNCTION(AC_SRC_OVER, 0, 255, AC_SRC_ALPHA)
        user32.UpdateLayeredWindow(self.hwnd, hdc_screen, ctypes.byref(pt_dst), ctypes.byref(size),
                                   hdc_mem, ctypes.byref(pt_src), 0, ctypes.byref(blend), ULW_ALPHA)
        gdi32.SelectObject(hdc_mem, old)
        gdi32.DeleteObject(hbmp)
        gdi32.DeleteDC(hdc_mem)
        user32.ReleaseDC(None, hdc_screen)

    def _poll_state(self):
        try:
            with urllib.request.urlopen(f"{self.api}/api/pet/state", timeout=1.5) as r:
                d = json.load(r)
            st = (d.get("state") or {}).get("state")
            if st:
                self.set_state(st)
        except Exception:
            pass

    def _next_skin(self):
        try:
            with urllib.request.urlopen(f"{self.api}/api/pet", timeout=2.5) as r:
                d = json.load(r)
            self.skins = d.get("list") or []
            if len(self.skins) < 2:
                return
            ids = [s["id"] for s in self.skins]
            i = ids.index(self.skin) if self.skin in ids else -1
            nxt = self.skins[(i + 1) % len(self.skins)]
            self._load_skin(nxt["id"])
            self._save_geom()
            self._log("换肤:", nxt["id"])
        except Exception as e:
            self._log("换肤失败:", e)

    def _wndproc(self, hwnd, msg, wparam, lparam):
        try:
            if msg == WM_LBUTTONDOWN:
                pt = POINT()
                user32.GetCursorPos(ctypes.byref(pt))
                self._drag = (pt.x - self.x, pt.y - self.y)
                self._drag_moved = False
                user32.SetCapture(hwnd)
                return 0

            if msg == WM_MOUSEMOVE and self._drag:
                pt = POINT()
                user32.GetCursorPos(ctypes.byref(pt))
                nx, ny = pt.x - self._drag[0], pt.y - self._drag[1]
                if abs(nx - self.x) > 1 or abs(ny - self.y) > 1:
                    self._drag_moved = True
                self.x, self.y = nx, ny
                user32.SetWindowPos(hwnd, HWND_TOPMOST, nx, ny, 0, 0,
                                    SWP_NOSIZE | SWP_NOACTIVATE | SWP_SHOWWINDOW)
                return 0

            if msg == WM_LBUTTONUP:
                if self._drag:
                    user32.ReleaseCapture()
                    if self._drag_moved:
                        self._save_geom()
                    else:
                        now = time.time()
                        if now - self._click_at < 0.35:
                            self._click_at = 0
                            self._next_skin()
                        else:
                            self._click_at = now
                self._drag = None
                return 0

            if msg == WM_LBUTTONDBLCLK:
                self._next_skin()
                return 0

            if msg == WM_RBUTTONUP:
                self._next_skin()
                return 0

            if msg == WM_CLOSE or msg == WM_DESTROY:
                self._running = False
                self._save_geom()
                try:
                    user32.PostQuitMessage(0)
                except Exception:
                    pass
                return 0
        except Exception as e:
            self._log("wndproc 异常:", e)
        return user32.DefWindowProcW(hwnd, msg, wparam, lparam)

    def _loop(self):
        msg = wintypes.MSG()
        last_tick = 0.0
        last_poll = 0.0
        last_state = self.state
        while self._running:
            while user32.PeekMessageW(ctypes.byref(msg), None, 0, 0, 1):
                if msg.message == 0x0012:  # WM_QUIT
                    self._running = False
                    break
                user32.TranslateMessage(ctypes.byref(msg))
                user32.DispatchMessageW(ctypes.byref(msg))

            now = time.time()
            if now - last_poll > 1.2:
                last_poll = now
                self._poll_state()

            fps = FPS.get(self.state, 8)
            if now - last_tick >= 1.0 / fps:
                last_tick = now
                frames = self.frames.get(self.state) or self.frames.get("idle") or []
                if frames:
                    if self.state != last_state:
                        self.frame_idx = 0
                        last_state = self.state
                    else:
                        self.frame_idx = (self.frame_idx + 1) % len(frames)
                    self._blit()

            time.sleep(0.01)


if __name__ == "__main__":
    w = PetWindow(r"D:\pi-pet", "http://127.0.0.1:8899", skin="xiaomi")
    w.start()
