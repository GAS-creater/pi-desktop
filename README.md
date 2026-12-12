# pi-desktop

给 [pi](https://github.com/earendil-works/pi-coding-agent) 做的本地桌面工作台：**会话列表 + 聊天为主**，桌宠独立运行但由它开关和设置。

> 仓库：<https://github.com/GAS-creater/pi-desktop>
> 状态：v0.5 —— 两个项目合并到一个目录；桌宠回归原版 pet.ps1（完整动画）
> 预览图：`D:\pi-desktop\预览\`

---

## 两种入口

| 入口 | 说明 |
|---|---|
| **原生窗口**（主力） | 双击 `D:\pi-desktop\启动 pi-desktop.vbs`。pywebview + WebView2 开真窗口，**同时自动拉起桌宠**，全程无控制台窗口 |
| 浏览器 | `http://127.0.0.1:8899`，调试用（看 WebSocket 事件方便） |

两者共用同一个 WSL 后端。壳不重复造后端，只负责开个窗口。

---

## 为什么是这套架构

pi 官方提供三种集成方式，其中 **RPC 模式** 明确写着适合 "IDEs, and custom user interfaces"：

```
pi --mode rpc        # stdin/stdout 走 JSONL，40+ 命令 + 事件流
```

所以不需要魔改 pi，也不需要它的 SDK —— 一个 Node 进程把 pi 当子进程驱动就够了。

同时 `pi --mode rpc` 会加载 `~/.pi/agent/extensions/` 下的扩展，**现有的 pi-pet 扩展会自动生效**：GUI 里跑的 pi 一样会写 `state.json`，桌宠照常跟着动。

```
┌─────────────── WSL ───────────────┐        ┌──────────── Windows ────────────┐
│  pi-desktop / server              │        │  pi-desktop 壳（pywebview）      │
│   ├─ express + ws   :8899         │◀───────┼─ WebView2 窗口（不是浏览器）     │
│   ├─ pi --mode rpc（子进程）       │  HTTP  │   深色标题栏 / 任务栏图标         │
│   │    └─ pi-pet 扩展 ──写 state.json──┐   │   位置记忆 / 单实例 / 拉起后端    │
│   └─ pet.js ──起停/换肤────────────────┼───┼──▶ pi-pet（PowerShell 桌宠）      │
└────────────────────────────────────────┘   └──────────────────────────────────┘
```

**两个关键分离：**

1. **后端在 WSL、窗口在 Windows**。pi 的登录态、模型配置、项目文件全在 WSL；在 Windows 再装一份 pi 是重复且慢（`\\wsl$` 路径）。WSL2 的 localhost 转发让 Windows 直接访问 `127.0.0.1:8899`，已实测。
2. **窗口壳不跑后端**。壳是纯 UI 宿主，后端可以独立存活（关窗口 ≠ 停服务）。好处是壳极轻，不用为个窗口装 150MB 的 Electron。

---

## 已实现（v0.2）

**窗口壳**
- pywebview + WebView2 原生窗口（无地址栏、有任务栏图标）
- 深色标题栏（DWM `DWMWA_USE_IMMERSIVE_DARK_MODE` + Win11 标题栏配色）
- 桌宠的 `pet.ico` 当窗口/任务栏图标
- 单实例互斥（双击多次只开一个）
- 窗口几何记忆（`%APPDATA%\pi-desktop\window.json`）
- DPI 感知 + 按逻辑工作区居中
- 启动时探 `/api/health`，没起来就通过 `wsl.exe` 拉起后端

**聊天界面**
- 会话列表：扫 `~/.pi/agent/sessions`，按项目分组，首条用户消息当标题，可搜索
- 头像可换、用户气泡 6 套低饱和配色、`Ctrl +/-/0` 调字号
- 两个主题：深色（深灰 `#1a1a1c`）/ 浅色（浅咖 `#f3eee4`）
- 侧栏管理：`⋯` 进入管理模式，`✕` 删除对话（连同 `~/.pi/agent/sessions` 里的 jsonl）
- 新对话自动生成标题（一条 DeepSeek 调用，存 `~/.config/pi-desktop/titles.json`，只生成一次，不覆盖历史）
- 输入框左侧上下文圆环：`/api/session/stats` 的 `contextUsage`，3 秒轮询 + 流式 1.5 秒节流 + 结束强制刷新
- 附件：📎 或拖拽，图片缩略图，超长文件名截断
- 右侧文件面板：点工具卡上的文件名打开，支持文本/图片/目录
- 切换 / 新建会话（`switch_session` / `new_session`，不重启进程）
- 流式输出、Markdown、思考过程折叠、工具调用卡片（参数 + 输出，可展开）
- 插话（`steer`）与中止（`abort`）
- 模型 / 思考等级切换
- 审批框：pi 的 `extension_ui_request`（confirm/select/input）渲染成卡片并回包
- 桌宠控制：状态灯、开关、皮肤切换
- 深浅色主题

## 未实现（下一步）

- [ ] 系统托盘（最小化到托盘、托盘菜单）
- [ ] 桌宠位置/缩放记忆
- [ ] 关闭窗口 = 退出还是收起（现在是退出壳、后端保留）
- [ ] 会话删除 / 重命名 / 导出
- [ ] `@` 文件引用、图片附件
- [ ] Git diff 视图
- [ ] 桌宠反向联动（点桌宠打开工作台）
- [ ] 打包成单文件 exe（现在依赖 `D:\python`）

---

## 下载

Windows 免安装版（12MB，解压后双击 `pi-desktop.exe`，不需要 Python）：

**<https://github.com/GAS-creater/pi-desktop/raw/main/release/pi-desktop-v0.5-win64.zip>**

> 需要 WSL2 + Ubuntu 里装好 pi，以及 WebView2 Runtime（Win11 自带）。
> 桌宠素材已随包提供；想用自己的皮肤放进 `D:\pi-desktop\pet\skins\`。

## 跑起来

### Windows 原生窗口（主力）

```
双击 D:\桌面图标\pi-desktop.lnk
（或直接运行 D:\pi-desktop\release\pi-desktop.exe）
```

一次双击的完整链路：

```
wscript → pythonw（无控制台）
  → 探 /api/health
  → 没起来就 wsl.exe 拉起 node server
  → 开 WebView2 窗口
  → 前端 boot 时发现桌宠没跑 → POST /api/pet/start
  → Start-Process -WindowStyle Hidden 拉起 pet.ps1（桌宠，无控制台）
```

日志：`%APPDATA%\pi-desktop\app.log`；调试用 `调试启动.cmd`（带控制台）。

### 手动 / 调试

```bash
cd /home/gas/pi-project/pi-desktop
npm start                                   # 只起后端
/mnt/d/python/python.exe 'D:\pi-desktop\desktop\app.py'   # 单独起壳
```

环境变量：`PI_DESK_PORT`、`PI_DESK_DISTRO`、`PI_DESK_WSL_DIR`、`PI_DESK_ICON`、`PI_DESK_DEBUG`（开 WebView2 DevTools）。

> 后端在 WSL 里常驻；关窗口不会停它。WSL 重启后壳会重新拉起。

---

## 打包

```bash
# 在 Windows 上（PyInstaller 已装）
cd D:\pi-desktop
D:\python\python.exe -m PyInstaller --noconfirm --onefile --windowed \
  --icon="D:\pi-pet\pet.ico" \
  --add-data "D:\python\Lib\site-packages\webview\lib;webview\lib" \
  --name pi-desktop --distpath "D:\pi-desktop\dist" --workpath "D:\pi-desktop\build" \
  desktop\app.py
```

产物：`dist\pi-desktop.exe`（约 12MB，自带 Python 运行时，不需要 `D:\python`）。
发布包：`release\pi-desktop.exe` + `启动说明.txt`，压缩为 `pi-desktop-v0.3-win64.zip`。

## 目录

```
pi-desktop/                 # WSL 源码
├─ server/
│  ├─ index.js      # HTTP API + WebSocket + 静态托管
│  ├─ pi.js         # RPC 客户端（JSONL、命令关联、事件、扩展 UI 回包）
│  ├─ sessions.js   # 会话索引（扫 jsonl 取标题/项目/时间）
│  └─ pet.js        # 桌宠桥（状态/起停/皮肤，跨 WSL→Windows）
├─ web/
│  ├─ index.html
│  ├─ style.css     # 深/浅两套变量，无框架
│  └─ app.js        # 流式渲染、Markdown、工具卡、审批卡
├─ desktop/
│  └─ app.py        # Windows 原生壳（pywebview + WebView2）
└─ scripts/
   ├─ start.sh      # 启后端
   └─ shot.sh       # 无头 Edge 截图（调 UI 用）

D:\pi-desktop\              # Windows 侧部署
├─ 启动 pi-desktop.cmd
├─ desktop\app.py
└─ 预览\*.png
```

---

## 踩过的坑（都已在代码里规避）

1. **不能用 `readline` 读 pi 的 stdout**：它还会按 `U+2028/U+2029` 切分，而这两个字符在 JSON 字符串里合法。必须按 `\n` 切 + `StringDecoder` 处理多字节。
2. **WSL→Windows 传参时引号会被吃掉**：`cmd /c start "" powershell.exe ...` 的空标题参数会丢失，导致什么也不执行。改用 `powershell -Command "Start-Process ..."`。
3. **`spawn` 的 `cwd` 不能给 Windows 路径**：Node 在 Linux 命名空间里，`cwd: "C:\\"` 直接 ENOENT。给 `/mnt/c`。
4. **PowerShell + WinForms 冷启动 2–5 秒**：拉起桌宠后要轮询检测进程，不能硬等 1 秒。
5. **`get_models` / `get_messages` 返回的是包了一层的对象**（`{models:[...]}`、`{messages:[...]}`），前端要兼容。
6. **浅色主题必须设 `color-scheme`**：否则原生 `select`/`button` 还是深色控件。
7. **pywebview 的 width/height/x/y 是逻辑像素**：内部会再乘 DPI scale（125% → ×1.25）。居中必须按逻辑工作区算，否则窗口会跑出屏幕（实测 1400 逻辑 → 1750 物理，右边切掉 155px）。
8. **DPI 感知要在 `import webview` 之前声明**（`SetProcessDpiAwareness(2)`），否则 Windows 虚拟化坐标，`Screen.WorkingArea` 报的是缩放后的假尺寸。
9. **`.cmd` 里用 `pythonw.exe` 时没有 stdout**：`print` 会静默失败，日志必须自己写文件。
10. **`.vbs` 里不能写中文注释**：VBScript 按 ANSI 解析 UTF-8 文件，中文注释会让 `CreateObject` 那行报「缺少对象: 'sh'」。启动器保持纯 ASCII。
11. **VBS 的 `Run(..., 0, ...)` 会把 WebView2 窗口也隐藏**：windowStyle 必须给 1。`pythonw` 本身没有控制台，不会闪黑框。
12. **任务栏图标要设 AppUserModelID**：只设 `Form.Icon` 不够，任务栏仍显示 `pythonw.exe` 的 Python 图标。需要 `SetCurrentProcessExplicitAppUserModelID` + `WM_SETICON`（ICON_BIG/ICON_SMALL）。
13. **`CopyFromScreen` 截不到 WebView2**：硬件合成层用 GDI 截屏是全黑。自测要截真实窗口时用 `PrintWindow(hwnd, hdc, 2)`（PW_RENDERFULLCONTENT）。
14. **`WM_SETICON` 不能在 `shown` 回调里同步调用**：`SendMessage` 会阻塞 WebView2 初始化，表现为窗口白屏、前端一个请求都不发。改成延迟 1.5 秒在线程里设置。
15. **流式渲染不能每个 delta 都重建 DOM**：改为 rAF 合并 + 工具卡只插入不重建 + 历史消息用 DocumentFragment 批量插入。

---

## 和桌宠项目的关系

桌宠已并入本项目的 `pet/` 目录（原 `D:\pi-pet`），仍然是独立的 PowerShell 进程：

- 脚本：`D:\pi-desktop\pet\pet.ps1`（PowerShell + WinForms，未改动）
- 素材：`D:\pi-desktop\pet\skins\`（8 套）
- 扩展：`~/.pi/agent/extensions/pi-pet`（写 `state.json`）
- 状态：`D:\pi-desktop\pet\state.json` / `skins.json` / `quit.flag`

**为什么不用 WebView 渲染桌宠**：试过 Win32 分层窗口方案，能透明，但会丢掉注视/拖拽挣扎/气泡抖动，缩放后边缘还会发虚。原版 pet.ps1 的透明窗口 + 逐像素 alpha 已经是最优解，所以保留。

本项目的定位是**第二客户端**：终端 TUI 仍然可用，GUI 是并行的另一种入口，两者共用同一份 pi 配置和同一个桌宠。
