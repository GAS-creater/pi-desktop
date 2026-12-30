# pi-desktop

给 [pi](https://github.com/earendil-works/pi-coding-agent) 做的本地桌面工作台：**会话列表 + 聊天为主**，桌宠独立运行但由它开关和设置。

> 仓库：<https://github.com/GAS-creater/pi-desktop>
> 状态：v1.4.6 —— 模型配置通用化 / 统一模型目录与刷新 / 桌宠余额同步修复 / 侧栏细节
> 版本号规则：**按打包发布到 Windows 的次数递增，每次 +0.1**（v0.5 → v0.6 → v0.7…），不跟内部开发节奏跳号；
> 用户说「热更新」时版本号仅象征性 +0.0.1（如 v0.6.1 → v0.6.2），其余打包仍按每次 +0.1；
> 只在你明确强调“这次是重要更新”时才跳大版本
> 预览图：`D:\pi-project\pi-desktop\预览\`

> **端口变更（2026-12-17）**：日常实例默认端口由 `8899` 改为 `8900`（避免与小米电脑管家的 `MiPCAudio.exe` 冲突）；调试实例仍为 `8898`。可用 `PI_DESK_PORT` 环境变量或 `--port` 参数临时覆盖。

---

## 两种入口

| 入口 | 说明 |
|---|---|
| **原生窗口**（主力） | 双击 `D:\桌面图标\pi-desktop.lnk` → `D:\pi-project\pi-desktop\app\pi-desktop.exe`（onedir）。pywebview + WebView2 开真窗口，**同时自动拉起桌宠**，全程无控制台窗口 |
| 浏览器（仅开发调试） | `http://127.0.0.1:8898`（调试实例，默认放行）；8900 正式实例强制 token，直接打开只显示「仅供桌面客户端使用」提示；调试也可用 `PI_DESK_OPEN=1` |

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
│   ├─ express + ws   :8900         │◀───────┼─ WebView2 窗口（不是浏览器）     │
│   ├─ pi --mode rpc（子进程）       │  HTTP  │   深色标题栏 / 任务栏图标         │
│   │    └─ pi-pet 扩展 ──写 state.json──┐   │   位置记忆 / 单实例 / 拉起后端    │
│   └─ pet.js ──起停/换肤────────────────┼───┼──▶ pi-pet（PowerShell 桌宠）      │
└────────────────────────────────────────┘   └──────────────────────────────────┘
```

**两个关键分离：**

1. **后端在 WSL、窗口在 Windows**。pi 的登录态、模型配置、项目文件全在 WSL；在 Windows 再装一份 pi 是重复且慢（`\\wsl$` 路径）。WSL2 的 localhost 转发让 Windows 直接访问 `127.0.0.1:8900`，已实测。
2. **窗口壳不跑后端**。壳是纯 UI 宿主，后端可以独立存活（关窗口 ≠ 停服务）。好处是壳极轻，不用为个窗口装 150MB 的 Electron。

---

## 已实现（v1.4.6）

**v1.4.6 模型配置通用化 + 侧栏细节 + 桌宠余额同步**
- 模型配置通用化：统一为「品牌 → 多凭据槽 → 模型」，预设覆盖 Qwen（阿里云百炼 + Token Plan 四变体）、Kimi 三槽、MiniMax / 智谱 ZAI / 小米 MiMo 多槽；同品牌多套 Key 可并存，支持按槽位替换/删除，保留未知字段且备份只留最近 3 份
- 模型目录与刷新：新增后端统一接口 `GET /api/models/catalog`；设置页品牌与凭据槽两级下拉、已配置凭据列表；聊天模型选择器带来源标签；支持手动刷新模型，发现的新模型以分页表格展示（每页最多 10 个未添加模型、过滤 6 个月前上线的旧模型），远端已下线的模型直接下架
- 忙碌保护与失效提示：活跃任务期间保存配置但不自动重启 pi，任务结束后自动重载或由用户确认立即重启；当前模型不可用时明确提示，不静默切换，保留会话与历史
- 侧栏细节：折叠态图标栏调整为主题在上、设置在下并保持居中；展开态桌宠开关与主题开关右边缘对齐
- 桌宠余额：修正切换模型后的同步策略（校验 `balance.json` 实际状态、手动条目与自动条目分离、`followPi` 不再回退手动条目）；品牌名只显示英文（如 `Qwen`、`Kimi`、`DeepSeek`）
- 思考档位跟随模型：设置下拉与弹层滑杆不再写死五档，按当前模型实际支持的档位动态生成（DeepSeek 为 off/low/high/max，medium 实为 high 已隐藏；无思考模型显示「不支持」空态）；刻度点与旋钮行程对齐，档位名可直接点击切档，含义悬停提示；切模型后会话档位自动收敛到支持范围，不覆写用户保存意图
- 自动化测试：`node:test` 17 项全部通过
- （Windows 安装包已同步：`release/pi-desktop-v1.4.6-win64.zip`；测试版包体仅保留 1 套主题 `theme1` 与 1 套桌宠皮肤 `xiaomi`，完整皮肤库可按需导入）

## 已实现（v1.4.5）

**v1.4.5 安全加固 / 稳定性修复 / 模型配置补完**
- 安全：Markdown 链接与图片协议白名单 + URL 单次转义 + 点击兜底；文件读取 realpath 边界校验，symlink 越界/断链返回 400；生产环境调试接口关闭；依赖审计 0 漏洞
- 输入与数据可靠：发送/插话失败回滚输入、附件与草稿；附件预算前后端统一并返回可读 413；流式输出不再反复落盘 state.json；编辑器行号栏仅在行数变化时重建
- 桌面壳与后端自愈：单实例唤回托盘窗口；健康分类（同版本/旧版本/认证不一致/端口占用/离线）保守自愈 + 串行重启 + 端口释放校验 + 后端 stderr 落日志；多显示器与混合 DPI、坏 window.json 容错；pi spawn 快速失败与 60 秒崩溃预算
- 跨进程与生命周期：桌宠事件 epoch 与 512KB 轮转；瞬时状态定时器取消与 runId 校验；通知单通道与轮询降频；日志轮转；版本号单一来源
- 模型配置：设置 → 模型添加供应商（预设或自定义 OpenAI 兼容，只填 API Key，自动备份 + 权限 0600，保存前校验错误 Key）；品牌分层选择（设置选品牌，聊天选版本 + 思考强度，记忆每 provider 上次模型）；刷新/重启后恢复上次模型与思考等级
- 桌宠余额：余额查询跟随 pi 当前模型自动同步 Key（DeepSeek / Kimi），单击桌宠显示 `模型名 xx.xx元`，气泡内容完整显示（最多两行）；设置页余额配置仅保留跟随开关
- 聊天设置新增「折叠思考过程」开关
- 自动化测试：`node:test` 9 项（Markdown 安全、realpath、transient 落盘、epoch/轮转、余额跟随、品牌映射、auth/models 合并、pi 快速失败）
- （Windows 安装包已同步：`release/pi-desktop-v1.4.5-win64.zip`；测试版包体仅保留 1 套主题 `theme1` 与 1 套桌宠皮肤 `xiaomi`，完整皮肤库可按需导入）

## 已实现（v1.4.0）

**v1.4.0 刷新通道 / 左边栏设计 / 拖拽与原生路径 / 原图查看器 / 会话小优化**
- 刷新窗口通道：`F5` / `Ctrl+R` 刷新原生窗口，托盘菜单补「刷新窗口 / 重启 pi / 重启后端」，诊断面板加「刷新窗口」；刷新前保存当前会话、消息滚动位置和输入框草稿，重载后恢复
- 左边栏 UI 重新校准（参考 awesome-design-md 的 Linear / OpenCode / Notion，不改侧栏宽度）：搜索与过滤同行，工作区组头吸顶并带 hairline 分隔，工作区名字号 11.5px → 12px，会话项激活指示条/状态徽章/滚动条/底部控制区统一；桌宠与主题开关保持同尺寸 34×19px
- 归档按钮方向 A：改为归档图标 + 数量，数量为 0 时隐藏；开启后显示「正在查看已归档会话」提示条与「返回」按钮
- 拖拽与原生路径体验：壳层通过 pywebview DOM drop 获取真实路径，文件拖入输入框转路径附件（图片缩略图/文本读内容/大文件路径引用）、文件夹拖入切换工作区、右侧工作区面板拖入支持打开或确认复制到工作区；支持 `Ctrl+V` 粘贴截图、原生选择器多选与记住上次目录、右键/工具栏「资源管理器 / 默认程序打开 / Windows Terminal 打开 / 复制 Windows 或 WSL 路径」
- 原图查看器：点击右侧图片缩略图、图片附件或聊天内图片弹出原图，大小随图片适配视口、可切原尺寸滚动，样式跟随主题；支持资源管理器 / 默认程序打开
- 会话小优化：会话内 `Ctrl+F` 查找与高亮跳转、切换会话/刷新记住消息滚动位置、会话导出增加单文件 HTML、复制会话 Markdown、assistant 消息一键复制
- 应用内确认/提示弹窗：替代浏览器原生 `confirm/alert`，支持标题/正文/补充说明/等宽路径块，危险操作低饱和红色，`Esc` / 点遮罩取消
- 窗口不在前台时，审批/任务完成通过标题前缀与任务栏闪烁提醒
- 桌宠拖拽修复：改用屏幕光标坐标并在移动前一次性夹取，消除贴边拖拽时的双重重绘与闪烁
- （Windows 安装包已同步：`release/pi-desktop-v1.4.0-win64.zip`；测试版包体仅保留 1 套主题 `theme1` 与 1 套桌宠皮肤 `xiaomi`，完整皮肤库可按需导入）

**v1.3.0 双端安全检查与自愈 / 侧栏组织 / 桌面底座**
- 分层健康模型：`GET /api/health`（公开精简）与 `GET /api/health/detail`（需 token，含 pi / WS / 卡死检测 / 事件循环延迟 / 日志路径）；壳端 watchdog 每 4 秒探活，保存最近 20 条探测记录（原因分类 `tcp_refused / http_timeout / foreign_response / wsl_unavailable / wsl_starting`），按 3→5→10→20s 退避分级自愈；端口被占识别 `foreign` 不误杀，后端僵死仅按 `server.pid` 校验 cmdline 后清理重拉；启动页显示当前阶段与重试次数
- 后端自愈：`pi` 崩溃/启动失败退避 1s→2s→4s（30s 内最多 3 次）并带 `--session` 恢复原会话；统一 `recoverPi()` 互斥入口；`get_state` 15s 启动超时；stdin `error` 监听与可写检查；`POST /api/pi/restart`
- 任务卡死自动重载（StallGuard）：默认每 15 秒检测（`PI_DESK_STALL_MS` 可调 / 设置 → 连接与诊断可开关与调周期），静默 ≥ 周期判定卡死；新 prompt/切会话/刚恢复 30s 豁免、待审批豁免、compact/bash 等长命令豁免、工具 60s 无输出先 abort 再 10s 无输出重载；10 分钟内最多自动重载 3 次，达到上限停止并提示；重载把进行中 run 标记 `interrupted`、待审批过期、恢复原会话、最后一条用户消息回填输入框（不自动重发）；`control: stall_reload` 记录进工作台事件与诊断历史
- 前端 WS：应用层心跳（25s ping / 45s 无消息主动断开重连），指数退避 1→2→4→8s + 抖动，`visibilitychange / online / focus` 立即探测重连；重连后补全量快照、会话历史与工作台摘要并对齐流式占位；顶栏连接点拆分为「服务连接」+「pi 状态」两维，可点击展开连接详情面板（立即重连 / 重新检测 / 重启 pi / 进入诊断面板）；断线/恢复顶部细条 + 托盘气泡提示
- 客户端 token 边界：壳首次生成 32 字节随机 token 存 `%APPDATA%\pi-desktop\auth[<port>].token` 并复用；通过 `PI_DESK_TOKEN` 传给后端、`load_url(...#t=token)` 注入前端（hash 读取后写 sessionStorage 并清掉）；`/api/*` 校验 `X-Pi-Desk-Token`，WS 失败 `close(4401)`；8900 强制校验，8898 与 `PI_DESK_OPEN=1` 放行；无 token 页面显示「仅供桌面客户端使用」兜底页；壳识别旧后端（health/detail 401/404）并在诊断面板提示重启后端
- 可观测与诊断：后端日志落盘 `~/.config/pi-desktop/logs/server-<port>.log`（2MB × 3 滚动），`server-<port>.pid` 启动写入/退出清理，`server.listen` error 处理；设置 → 连接与诊断展示壳/后端/pi/WS/桌宠链路、版本、WSL 状态、探测历史、卡死开关与周期、最近卡死/重载记录，提供重新检查 / 立即重连 / 重启 pi / 重启后端 / 打开日志目录 / 复制诊断信息
- 左侧对话栏组织：工作区优先置顶并标「当前」，会话按配置工作区子目录 > git 根 > 原 cwd 归并，组头显示项目名 / 会话数 / 聚合状态点 / 命中数，hover 显示路径与归并子目录；组可折叠并持久化（当前会话组自动展开、搜索自动展开命中组）；每组默认 8 条分页，显示更多每次 +30，活动会话始终可见；「只看当前工作区」开关记忆；归档 / 置顶 / 管理模式 / 右键菜单行为不变
- 桌面独占底座：`window.pywebview.api` 薄桥接（`shell_info / shell_diagnostics / pick_folder / pick_files / notify / open_logs / set_shell_settings / restart_backend`）；Win32 原生文件夹/文件选择器（IFileOpenDialog / GetOpenFileNameW，不依赖 tkinter）接入工作区「浏览目录…」与输入框附件按钮；关闭窗口可选「退出应用 / 最小化到托盘」；托盘菜单补齐显示主窗口 / 新对话 / 待确认(N) / 退出；开机自启注册表 `HKCU\...\Run`；全局快捷键 `Ctrl+Alt+P` 唤起/隐藏窗口（冲突降级）；浏览器调试模式自动隐藏桌面独占项并回退现有 Web 流程
- pi 更新提示：启动后静默检查 `pi --version` 与 npm registry，发现新版本时弹窗显示当前/最新版本，用户确认后执行 `pi update pi`（`POST /api/pi/update`）并自动重启 pi；更新中显示日志，失败可重试
- 输入框小尺寸自适应：窄输入框自动隐藏「· 思考 high」段（保留模型名，悬停仍看完整）、缩短 placeholder、收起快捷键文案，避免底部工具栏文字重叠
- 主界面三栏严格比例约束：**对话区始终至少占应用宽度 60%，左边栏最大 17%，右边栏最大 23%**（两侧同时展开时按 17:23 分配剩余 40% 预算）；≤959px 媒体查询转浮层；拖拽 / 窗口缩放 / 设置保存均动态夹取，后端 settings 保存时同样夹取范围
- 侧栏收起改为 56px 图标导航栏（不再直接消失）：保留展开侧栏 / 新对话 / 搜索会话 / 工作区面板 / 审批中心 / 桌宠设置 / 设置 / 深浅色切换入口；收起时隐藏侧栏拖拽条，布局按 56px 参与三栏宽度计算
- 对话管理模式瘦身：原来的重命名 / 置顶 / 导出 / 归档 / 删除 5 个内联按钮合并成单个 ⋯ 菜单按钮（约占原宽度的 1/5），会话标题不再被挤成省略号
- 管理模式新增工作区管理：工作区标题右侧 ⋯ 可切换/打开工作区、复制路径、移除工作区并清理对话；移除仅从左侧栏/近期记录隐藏并删除该工作区（含子目录）内的全部会话（jsonl + 标题 + 置顶/归档元数据），**不会删除或移动工作区文件夹与任何项目文件**；当前工作区/含嵌套工作区/任务运行中会拒绝操作
- 被中断任务支持「继续任务」：按钮直接叠加在输入框「发送」按键上（中断且空闲时覆盖显示，运行中/pi 未就绪时禁用），点击后发送延续指令（携带原任务摘要），从上次中断处继续且不重复已完成步骤；输入框原有草稿会保留
- 上下文压缩默认保留重点：留空时自动附带默认指令（保留目标/决策、文件路径与改动、未完成事项、关键报错与用户偏好）
- 桌宠状态误报修复：pi-pet 扩展的失败状态改为短暂提示后自动回 idle，陈旧 failed 状态不再回放/常驻；余额配置「停用 / 删除」按钮单行显示
- （Windows 安装包已同步：`release/pi-desktop-v1.3.0-win64.zip`；测试版包体仅保留 1 套主题 `theme1` 与 1 套桌宠皮肤 `xiaomi`，完整皮肤库可按需导入）

**v1.3.1 热更新**
- 设置页统一字号（所有 Tab 同步放大标签/数值/区块标题）；连接与诊断去掉壳端探测历史卡片，沿用与其他设置页一致的行与卡片样式
- 壳端后端管理修复：pid 文件过期时按监听端口找回真正的后端进程并校验 cmdline 后再重启；启动发现端口上是旧版本后端时自动清理并拉起当前版本，不再复用旧进程导致新接口 404

**v1.2.0 桌宠联动与体验优化**
- 右键菜单精简：固定「打开工作台 / 换皮肤 ▸ / 设置… / 退出」，有待审批时顶部动态插入允许 / 拒绝 / 查看详情（多个审批折叠进「待审批 (N) ▸」子菜单）；删掉平铺的 9 个状态项和余额配置入口（迁到设置页）
- 手势分流：单击按状态处理（待审批 → 审批中心并定位、failed → 会话错误、其它 → 查余额）；双击打开/激活工作台；随机换肤移到换皮肤子菜单第一项；拖拽后记忆位置
- 常驻入口：菜单/手势使用当前实例 `origin`（不再写死端口）；后端不可达时气泡提示；审批允许/拒绝通过 `pet.actions.jsonl` 回传，复用审批回包 + 审计记录，过期/未知/重复动作自动忽略
- 气泡防裁切：靠近屏幕顶部自动翻转到下方展开；**严格单行短文案**（最多 15 个字即截断加省略号）；待审批时气泡只提示数量（如「待审批 2 项」），具体条目留在右键菜单与审批中心；持久气泡保持
- 位置记忆：启动恢复 `pet-pos.json`（显示器 / 坐标），显示器拔插或分辨率变化自动拉回可视区，设置页提供「重置位置」
- 设置 → 桌宠补全：9 个动作逐项预览（含缺帧降级提示）、余额配置可视化编辑（掩码显示密钥 / 保存校验 / 打开配置文件兜底）、注视开关与半径、动画速度（0.5×/1×/1.5×）、勿扰模式（关闭/30 分钟/1 小时，静音桌宠气泡与系统通知）
- 桌宠通道按实例隔离：正式 8900 使用 `pet/`，调试 8898 等实例使用 `pet-<port>/`（如 `pet-8898/`）；皮肤库、`balance.json`、`pet.ps1`/`balance.ps1` 共享，运行态（`pet.events.jsonl` / `pet.actions.jsonl` / `state.json` / `pet.config.json` / `pet-pos.json` / `skins.json` / `quit.flag` / `shell.pid` / `pet.log`）完全独立；启动参数带 `-InstanceId`（prod / port-8898），起停与审批联动互不抢占；调试实例首次启动继承正式配置/当前皮肤但位置错开 220px
- 接口：`GET/POST /api/pet/config`、`POST /api/pet/reset-pos`、`POST /api/pet/preview`、`GET/POST /api/pet/balance`、`POST /api/pet/balance/open`；`/api/workbench/brief` 增加 `dnd` / `origin` / `uiActions` / `petChannel`；`/api/health` 增加 `petChannel`
- 个性化主题增强：设置 → 外观新增「编辑」，可直接替换已有主题的 pi 头像 / 我的头像 / 背景图（可只换一张），自动重新取色并更新当前主题的界面与头像；素材 URL 带版本参数避免缓存旧图；新建主题默认名改为基于现有主题数 +1（`自定义主题N`）
- 前端设计系统统一（参考 `VoltAgent/awesome-design-md` 的 Linear / Notion / Vercel / OpenCode DESIGN.md，见根目录 `DESIGN.md`）：表面阶梯 + 1px hairline 取代重投影、8px 控件 / 12px 卡片、标题负字距与三级字色、单一 accent 只给主操作与焦点、设置页卡片分组与导航指示条、统一菜单/弹层/输入框/按钮体系；界面字体切到 OpenCode 式整站等宽栈（JetBrains Mono / Cascadia Mono / Consolas，中文回退系统黑体）；保留浅色 / 深色与个性化主题
- 关于页与 README 版本号统一为 v1.2.0

**v1.1.1 热更新**
- Markdown 预览补齐：LaTeX 公式（`$...$` / `$$...$$`，上下标 / 分式 / 根号 / 常用符号与希腊字母）、HTML 实体（`&sup2;`、`&alpha;` 等）与安全行内 HTML（`<sup>` / `<sub>` / `<kbd>` / `<mark>` 等）、脚注 `[^1]` 渲染成数字角标、`^上标^` / `~下标~`、`<https://...>` 自动链接；修复 `\~` / `\*` 等反斜杠转义被误当成格式的问题

**v1.1.0 新增**
- 顶栏工作区菜单重做：当前工作区卡片（路径点击复制、git 分支）、项目分组与过滤、目录选择器、「浏览目录…」、运行中禁用切换
- 「项目」Tab 文件管理：新建文件 / 文件夹、内联重命名、删除进回收站并可撤销、显示隐藏文件开关、右键菜单、文件夹「作为工作区打开并跳转」（跳转后自动打开最近会话，无则新对话）
- 文件简单编辑：只读默认 → 编辑态（textarea + 行号），Ctrl+S 保存、放弃 / 重载、冲突检测（重新加载 / 覆盖保存）、未保存保护、保存撤销；保留原行尾与 BOM、原子写；写操作仅限当前工作区
- 文件显示优化：Markdown 渲染预览（任务列表 / 引用 / 图片 / 链接 / 代码块复制 / 表格横滚 / 相对图片解析）、按扩展名默认换行并可切换、行号与高亮行对齐、JSON 校验与美化预览、CSV/TSV 表格、图片缩放与尺寸、窄面板保护
- Ctrl+P 快速打开文件；设置界面重做为卡片分组并去除冗余注释文案
- （Windows 安装包已同步：`release/pi-desktop-v1.2.0-win64.zip`）

**v1.0.0 能力**

**窗口壳**
- pywebview + WebView2 原生窗口（无地址栏、有任务栏图标）
- 深色标题栏（DWM `DWMWA_USE_IMMERSIVE_DARK_MODE` + Win11 标题栏配色）
- 桌宠的 `pet.ico` 当窗口/任务栏图标（按部署位置自动找）
- 单实例互斥（双击多次只开一个）
- 窗口几何记忆（`%APPDATA%\pi-desktop\window.json`）
- DPI 感知 + 按逻辑工作区居中（ctypes，不再依赖 pythonnet）
- **先开 splash、后台拉后端**：WSL 冷启动不再白等，端口一通就切前端
- **SW_HIDE 拉起 WSL**：不再在任务栏留一个 Windows Terminal 窗口
- **onedir 打包**：省掉 onefile 每次启动的 1–3 秒解压
- **后端常驻**：`CREATE_BREAKAWAY_FROM_JOB`，关窗口不带走 wsl.exe

**聊天界面**
- 会话列表：扫 `~/.pi/agent/sessions`，按项目分组，首条用户消息当标题，可搜索
- 头像跟随主题（39px，26 × 150%）、用户气泡 6 套低饱和配色、`Ctrl +/-/0` 调字号
- 两个主题：深色（深灰 `#1a1a1c`）/ 浅色（浅咖 `#f3eee4`）
- 侧栏管理：`⋯` 进入管理模式，`✕` 删除对话（连同 `~/.pi/agent/sessions` 里的 jsonl）
- 新对话自动生成标题（一条 DeepSeek 调用，存 `~/.config/pi-desktop/titles.json`，只生成一次，不覆盖历史）
- 输入框左侧上下文圆环：`/api/session/stats` 的 `contextUsage`，3 秒轮询 + 流式 1.5 秒节流 + 结束强制刷新
- 附件：📎 或拖拽，图片缩略图，超长文件名截断
- 右侧文件面板：点工具卡上的文件名打开，支持文本/图片/目录
- 切换 / 新建会话（`switch_session` / `new_session`，不重启进程）
- 流式输出、Markdown、思考过程折叠、工具调用卡片（参数 + 输出，可展开）
- **插话（`steer`）**：排队时先在当前 pi 回合里插一个虚线占位气泡（带「排队中」标签），后面跟一个 pi 头像的「正在处理插话…」加载气泡；pi 接手时占位气泡原地转正，新回合从它下面接着写（不会再出现「用户消息落到底部、pi 继续写到上一回合气泡里」的错序）
- 输入框左下角**「导入文件」图标换成 game-pack 的上箭头**（CC0）
- **「回到最新消息」按钮**：聊天区右下角 32px 圆形按钮（与消息列右缘对齐），滚离底部超过 240px 才出现，点一下平滑回到底部，到底后自动隐藏
- 中止（`abort`）
- 模型 / 思考等级切换；**设置-模型里可导入 models.json**（自动合并 + 备份，重启 pi 生效）
- 审批框：pi 的 `extension_ui_request`（confirm/select/input）渲染成卡片并回包
- 桌宠控制：状态灯、开关、皮肤切换；**设置-桌宠里可打开皮肤目录 / 导入 zip / 删除 / 刷新**
- **皮肤导入增强 + 改名**：设置-桌宠的皮肤选择照搬个性化主题下拉 UI，左侧皮肤名、右侧待机第一帧头部截图，菜单里**双击皮肤名就地重命名**（改 `info.json` 显示名，不挪目录）；导入 zip 同时支持旧 `frames/` 目录结构和 **Codex Pet 图集包**（`pet.json` + `spritesheet.webp/png`，8×11 网格自动切成状态帧 + 16 向注视帧，webp 由 sharp 解码）
- **桌宠联动修复 + 热更新（v0.6.2）**：pi-pet 扩展默认写入 `D:\pi-project\pi-desktop\pet\state.json`（兼容旧 `D:\pi-pet\state.json`，取 ts 较新者）；活动状态每 2.5s 心跳，桌宠端 20s TTL 兜底，长思考不再 2.5s 掉回待机；工具气泡带工具名；`pet.config.json` 改完 1s 内热重载（fps/hold/pingpong/bubble/ttl）；`pet.events.jsonl` / `POST /api/pet/event` 追加 JSON 行热发 `state / bubble / skin / reload / config` 指令，桌宠按顺序消费，无需重启
- 深浅色主题；字号默认 16px（12–22），**可选 Consolas 等宽字体**（`--font-chat`）
- 聊天里的 http(s) 链接交给系统默认浏览器打开（`/api/open-url`），不在 WebView 里跳走
- **会话切换优化**：客户端 + 服务端双层历史缓存（按 `路径 + mtime + size`），大会话二次切换 0.2s 内；首次加载有占位提示，连点会排队
- 设置面板统一的「关闭」按钮固定在右下角

**个性化主题**（设置-外观）
- 一套主题 = **pi 头像 + 我的头像 + 背景图 + 配色**；配色不写死色值，只存背景主色的 `hue/sat`，由 CSS `hsl()` 现算整套色板（深色/浅色各一套），换背景图即换主题
- 内置两套：**幽紫**（theme1，277°）/ **霜蓝**（theme2，223°），素材在 `assets/themes/themeN/`，首次启动复制到配置目录
- **下拉选择器**：左名字，右「pi 头像 + 我的头像 + 主题色」三个圆形；点行即套用，右侧配 重命名 / 删除（二次确认）
- **＋ 自定义主题**（在「主题」选项卡右边，随宽度自适应换行）→ 选三张图 + 起名（默认「自定义主题x」），背景主色自动提取，保存即套用
- 聊天背景不透明度 25%（原 18%，太淡），主题 meta 里的旧值 0.18 会自动升级
- **素材副本**：按 `pi-avatar-xx / me-avatar-xx / bg-xx` 存到 `~/.config/pi-desktop/themes/<id>/`，序号只增不减；「打开素材文件夹」直接看
- 单独设头像 / 背景图 / 透明度的老入口已下线（都在「外观 - 个性化主题」里整套定义，风格才统一）；旧配置字段仍保留在磁盘上但不读取
- 图标：`assets/icon.png` → favicon / 侧栏 / 空态用 `web/icon.png`、`web/icon-64.png`；任务栏 & 窗口用 `pet/pet.ico`，打包 exe 用 `assets/icon.ico`（多尺寸 ico，spec 已指向）

**pi 扩展**
- `extensions/pi-desktop/index.ts`：在 pi 里输入 `/desktop` 打开桌面工作台
- `extensions/pi-pet/index.ts`：把 pi 生命周期事件写进桌宠 `state.json`（含心跳与工具名气泡）
- 安装：`./scripts/install-extension.sh`（默认复制 pi-desktop + pi-pet 到 `~/.pi/agent/extensions/`，`/reload` 生效）

## 工作台状态机（基础版）

`server/workbench.js` 把 pi RPC 事件收敛成一份本地状态（Run 状态机 + 事件日志），不额外调用模型。

- **数据目录**：`~/.config/pi-desktop/workbench/`（可用 `PI_WORKBENCH_DIR` 覆盖）
  - `events.jsonl`：归一化事件追加日志（`process/session/model/stats/control/ui_request/ui_response/pi`），启动时回放重建状态
  - `state.json`：最新状态快照（防抖落盘）
  - 不同端口自动隔离：8900 用 `workbench/`，调试实例 8898 用 `workbench-8898/`（也可用 `PI_WORKBENCH_DIR` 手动指定）
  - 流式增量 `message_update` / `tool_execution_update` 只更新内存，不写事件日志
- **状态内容**：`process`、`session`、`queue`、`runs`（含 `steps` / `changes` / `usage`）、`approvals.pending/history`、`context`、`ui`、`control`、`lastError`
- **HTTP 接口**：
  - `GET /api/workbench/state` 全量状态
  - `GET /api/workbench/runs?limit=10&full=1` Run 列表（默认摘要）
  - `GET /api/workbench/run/:id` 单个 Run 详情
  - `GET /api/workbench/events?limit=100` 最近归一化事件（含 transient）
  - `GET /api/workbench/dir` 数据目录
  - `POST /api/workbench/debug/event` 注入一条 pi 事件（或 `{kind:"ui_request",data:{...}}`）调试
  - `POST /api/workbench/debug/reset` 清空状态与事件日志
- **WebSocket**：新增 `workbench`（摘要）、`workbench-event`（事件元信息），发送 `{"type":"workbench-state"}` 可拿全量状态；`/api/snapshot` 里也带 `workbench` 摘要
- 服务重启时会把上次未结束的 Run 标成 `interrupted`，旧弹窗审批标成 `expired`
- **可视化调试页**：打开 <http://127.0.0.1:8900/workbench.html>（日常实例）或 <http://127.0.0.1:8898/workbench.html>（调试实例），或直接点该实例主界面顶栏「状态」，可实时看到 Run 列表 / 步骤时间线 / 文件改动 / 审批 / 上下文占用 / 事件流，WebSocket 自动刷新 + 断线轮询兜底

## 工作台 Phase 2 / Phase 3（2026-12-17，已同步 Windows 壳与桌宠脚本）

- **审批中心**：顶栏待审批徽章 + 弹窗（待处理/历史/策略记录）；`permissions.json` 只记录不自动回包；审批超时标记 `expired`；审批中心与聊天内联卡共用回包逻辑
- **系统通知 + 托盘 + 桌宠联动**：任务完成/失败/等待确认发通知（点击回对应会话/审批）；`desktop/app.py` Shell_NotifyIconW 托盘图标/菜单/气泡；待审批时桌宠切 `waiting` 并气泡提示
- **本次执行时间线**：输入框上方折叠摘要条（状态/步数/工具/改动/token），展开看步骤时间线，可直接跳「本轮改动」
- **侧栏会话状态**：运行中 / 等待审批 / 出错 / 后台任务徽章，后台任务结束发通知
- **会话管理**：右键菜单与管理模式支持重命名 / 置顶 / 归档（搜索栏「归档 N」开关）/ 导出 Markdown 或原始 jsonl（写到 `~/.config/pi-desktop/exports/`）
- **工作区**：顶栏工作区下拉切换项目（重启 pi 到新 cwd，运行中拒绝切换）；右侧「项目」Tab 懒加载文件树、`@` 文件模糊补全、ripgrep 全文搜索（正则/大小写，点击结果定位并高亮行）
- **上下文预算**：点输入框上下文圆环看预算；手动压缩需二次确认并可选保留重点（除用户显式触发外不新增模型调用）
- **桌面壳断线自动恢复**：`/api/health` 带 `app:"pi-desktop"` 标记；启动失败自动重试；加载后 watchdog 检测断线 → 页内提示并自动重新拉起 WSL 后端
- 接口：`GET/POST /api/workbench/permissions`、`GET /api/workbench/brief`、`POST /api/sessions/meta`、`POST /api/sessions/export`、`GET/POST /api/workspace`、`GET /api/workspace/tree|files|search`、`POST /api/compact`

## 未实现（下一步）

- [x] 桌宠位置记忆与多显示器边界保护（pet-pos.json，支持重置位置）
- [x] 桌宠反向联动（点击/菜单打开工作台、定位审批与错误）
- [ ] 桌宠缩放档位（pet-pos.json 已预留 scale 字段）
- [x] 关闭窗口 = 退出还是收起（设置 → 连接与诊断 → 桌面端；默认仍为退出壳、后端保留）
- [ ] 打包成单文件 exe（现在依赖 `D:\python`）

---

## 下载

Windows 免安装版（约 20MB，解压后双击 `app\pi-desktop.exe`，不需要 Python）：

**<https://github.com/GAS-creater/pi-desktop/raw/main/release/pi-desktop-v1.4.6-win64.zip>**

> 需要 WSL2 + Ubuntu 里装好 pi，以及 WebView2 Runtime（Win11 自带）。
> 桌宠素材已随包提供；想用自己的皮肤放进 `D:\pi-project\pi-desktop\pet\skins\`。

## 跑起来

### Windows 原生窗口（主力）

```
双击 D:\桌面图标\pi-desktop.lnk
（或直接运行 D:\pi-project\pi-desktop\app\pi-desktop.exe）
```

一次双击的完整链路：

```
pi-desktop.exe（onedir，无控制台）
  → 立刻开窗口显示内置 splash（不等后端）
  → 后台线程：探 8900 → 没起来就 wsl.exe 拉起 node server
       （STARTF_USESHOWWINDOW + SW_HIDE，任务栏不留终端窗口）
  → node 先 listen（/api/health 立即可用），pi 在后台继续启动
  → splash 切到前端；前端先显示「pi 启动中」，就绪后自动补快照
  → 前端 boot 时发现桌宠没跑 → POST /api/pet/start
  → Start-Process -WindowStyle Hidden 拉起 pet.ps1（桌宠，无控制台）
```

日志：`%APPDATA%\pi-desktop\app.log`；调试用 `调试启动.cmd`（带控制台）。

### 手动 / 调试

```bash
cd /home/gas/pi-project/pi-desktop
npm start                                   # 只起后端
/mnt/d/python/python.exe 'D:\pi-project\pi-desktop\desktop\app.py'   # 单独起壳
```

**日常调试直接双击 `D:\pi-project\pi-desktop\调试启动.cmd`**，它每次都会：

1. 调 `scripts/debug-win.sh` 把 WSL 的 `desktop/app.py` 同步到 `D:\pi-project\pi-desktop`（WSL 是源码，Windows 只跑壳）
2. 杀掉 8898 上的旧后端（旧代码/旧 cwd 会让人误判「改了没生效」）
3. 用独立配置起壳：端口 `8898`、互斥量 `Local\pi-desktop-debug`、日志 `%APPDATA%\pi-desktop-debug\app.log`，**不影响 8900 上日常用的那份**
4. `PI_DESK_DEBUG=1` 打开 DevTools（窗口里右键 → 检查）

> 前端/后端代码都在 WSL 的同一份目录里，壳只是跳板：改 `web/` 刷新窗口即可（服务端已加 `Cache-Control: no-store`），改 `server/` 重跑一次调试脚本就会重启后端。

环境变量：`PI_DESK_PORT`、`PI_DESK_DISTRO`、`PI_DESK_WSL_DIR`、`PI_DESK_ICON`、`PI_DESK_APPDIR`、`PI_DESK_MUTEX`（测试多实例用）、`PI_DESK_DEBUG`（开 WebView2 DevTools）。

> 后端在 WSL 里常驻；关窗口不会停它。WSL 重启后壳会重新拉起。

---

## 打包

**版本号统一管理**：唯一手改入口是仓库根 `VERSION`（如 `1.4.5`）。改完执行：

```bash
npm run version:sync    # 同步 package.json / package-lock.json / README.md / release/启动说明.txt
npm run version:check   # 发布前校验各处版本与 zip 名一致
```

后端 `server/version.js`、Windows 壳 `desktop/app.py` 都直接读取 `VERSION`（打包时随 `pyinstaller.spec` 注入）；前端不硬编码版本号，由 `/api/health` 与快照在运行时注入；安装包文件名按 `release/pi-desktop-v<VERSION>-win64.zip` 生成。

```bash
# 在 Windows 上（PyInstaller 已装）
cd D:\pi-project\pi-desktop
D:\python\python.exe -m PyInstaller --noconfirm --distpath "D:\pi-project\pi-desktop\dist-app" --workpath "D:\pi-project\pi-desktop\build-app" pi-desktop.spec

# 部署到本地运行目录（桌面快捷方式指向这里）
robocopy D:\pi-project\pi-desktop\dist-app\pi-desktop D:\pi-project\pi-desktop\app /MIR
```

产物：`dist-app\pi-desktop\pi-desktop.exe` + `_internal\`（约 23MB）。
`pi-desktop.spec` 里的图标按 `SPECPATH\pet\pet.ico` 找，webview 的 lib 按当前 Python 的 `sys.prefix` 找，换机器也能构建。

单文件发布版（需要发给别人时）仍可用 onefile：

```bash
d:\python\python.exe -m PyInstaller --noconfirm --onefile --windowed ^
  --icon="D:\pi-project\pi-desktop\pet\pet.ico" ^
  --add-data "D:\python\Lib\site-packages\webview\lib;webview\lib" ^
  --name pi-desktop --distpath "D:\pi-project\pi-desktop\dist" --workpath "D:\pi-project\pi-desktop\build" ^
  desktop\app.py
```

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
├─ extensions/
│  ├─ pi-desktop/  # pi 扩展（/desktop 打开桌面工作台）
│  └─ pi-pet/      # pi 扩展（写桌宠状态 state.json）
└─ scripts/
   ├─ start.sh          # 启后端
   ├─ debug-win.sh      # 调试前置：同步壳 + 清 8898 旧后端
   ├─ install-extension.sh  # 安装 pi-desktop + pi-pet 扩展
   └─ shot.sh           # 无头 Edge 截图（调 UI 用）

D:\pi-project\pi-desktop\              # Windows 侧部署
├─ app\pi-desktop.exe     # onedir 本地运行版（桌面快捷方式指向这里）
├─ app\_internal\         # onedir 运行时（不要删）
├─ release\pi-desktop.exe # v0.5 单文件发布版（留作回退）
├─ desktop\app.py
├─ pet\                   # 桌宠脚本 + 皮肤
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
16. **Win11 的 `DETACHED_PROCESS | CREATE_NO_WINDOW` 挡不住 WSL 终端窗口**：`wsl.exe` 会再起一个子进程 + conhost，默认终端是 Windows Terminal 时任务栏就多一个窗口。要给 `Popen` 加 `STARTUPINFO`（`STARTF_USESHOWWINDOW` + `SW_HIDE`），实测不再出现。
17. **不能等 `/api/health` 才开窗口**：WSL 冷启动 5–8 秒，用户看到的是长时间无响应。改成先开 splash，后端在后台线程里拉。
18. **`server.listen()` 不能写在 `await pi.start()` 后面**：pi 加载扩展/模型要 1–3 秒，会把 health 一起拖慢。先 listen，pi 在后台启动；快照在 `pi.alive` 之前不碰 RPC 命令（否则会等 30 秒超时）。
19. **onefile 每次启动都要解压**：12MB 的 exe 解到 temp 要 1–3 秒，换成 onedir。
20. **`snapshot()` 里同步查桌宠进程会拖慢首屏**：`isPetRunning` 走 PowerShell CIM 冷启动 2–5 秒，改为返回缓存（`null` 表示还没查），前端 `/api/pet/state` 再补。
21. **PyInstaller 的 job 对象可能连带杀掉 wsl.exe**：加 `CREATE_BREAKAWAY_FROM_JOB`，失败再退回。这样关窗口后后端仍常驻，下次启动直接复用。

---

## 和桌宠项目的关系

桌宠已并入本项目的 `pet/` 目录（原 `D:\pi-pet`），仍然是独立的 PowerShell 进程：

- 脚本：`D:\pi-project\pi-desktop\pet\pet.ps1`（PowerShell + WinForms，未改动）
- 素材：`D:\pi-project\pi-desktop\pet\skins\`（8 套）
- 扩展：`~/.pi/agent/extensions/pi-pet`（写 `state.json`）
- 状态：`D:\pi-project\pi-desktop\pet\state.json` / `skins.json` / `quit.flag`

**为什么不用 WebView 渲染桌宠**：试过 Win32 分层窗口方案，能透明，但会丢掉注视/拖拽挣扎/气泡抖动，缩放后边缘还会发虚。原版 pet.ps1 的透明窗口 + 逐像素 alpha 已经是最优解，所以保留。

本项目的定位是**第二客户端**：终端 TUI 仍然可用，GUI 是并行的另一种入口，两者共用同一份 pi 配置和同一个桌宠。
