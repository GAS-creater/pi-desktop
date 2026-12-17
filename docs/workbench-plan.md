# pi-desktop 工作台改动方案

> 目标：把 pi-desktop 从“聊天窗口 + 桌宠”升级为 **pi 的本地桌面工作台**。
> 原则：**不重造 agent 循环、不新增模型调用、所有新功能优先本地数据驱动**。
> 本文档为后续分阶段开发的依据，当前阶段只做方案，不随每次小改动跳版本号。
>
> **进度更新（2026-12-17）：Phase 1（含主界面「本轮改动」）、Phase 2（审批中心 / 通知 / 托盘 / 桌宠联动）、Phase 3（主界面整合 / 会话管理 / 工作区 / 上下文压缩）均已在 WSL 完成并通过隔离环境集成测试；尚未打包或同步到 Windows。**

> **端口备注（2026-12-17）**：日常实例默认端口已从 8899 迁到 8900（避免与小米电脑管家 `MiPCAudio.exe` 冲突）；下文端口已同步更新，调试实例仍为 8898。

---

## 0. 现状（已完成基础）

### 已存在
- `server/workbench.js`：基础状态机 + 本地事件总线
  - 状态：`process` / `session` / `queue` / `runs` / `approvals` / `context` / `ui` / `control` / `lastError`
  - `runs[]` 包含 `steps[]`、`changes[]`、`usage`、`status`、`error`
  - 事件日志：`events.jsonl` 可回放；快照：`state.json`
  - 流式增量（`message_update` / `tool_execution_update`）只更新内存，不写日志
  - 相同 `stats` 去重
- `server/index.js`：pi RPC 事件 / UI 请求 / 控制命令接入状态机；提供 HTTP + WS 接口
- `web/workbench.html`：可视化调试页
  - Run 列表、步骤时间线、文件改动路径、审批状态、上下文、事件流
  - WS 心跳 + 自动重连 + 轮询兜底 + 展开状态保留
- 调试入口：
  - 日常实例（8900）：`http://127.0.0.1:8900/workbench.html` 或主界面顶栏「状态」
  - 调试实例（8898）：`http://127.0.0.1:8898/workbench.html`（需先重启调试实例加载新后端）
  - 数据目录按端口隔离：8900 → `~/.config/pi-desktop/workbench/`；8898 → `~/.config/pi-desktop/workbench-8898/`

### 当前明显缺口（2026-12-15 更新）
1. ~~`changes` 只有文件路径 + 工具类型，没有真实 diff、不能接受/回滚~~ → **已在 `/workbench.html` 完成**（`server/git.js`、`server/changes.js`、`server/workbench.js`、`server/index.js`、`web/workbench.html`）。
2. `approvals` 只在调试页和聊天框里显示，**还没有桌面通知/托盘/桌宠联动**（Phase 2）。
3. Run 时间线和状态主要在调试页，主界面未整合（Phase 3）。
4. 上下文占用/消息统计/workflow 仍未整理成用户日常可操作的信息。
5. 文件改动审查目前只在调试页验证，主界面右侧「本轮改动」面板还没接（Phase 1 任务 6）。

---

## 总体路线

| 阶段 | 内容 | 价值 | 是否新增模型调用 |
|---|---|---|---|
| **Phase 1（优先）** | 文件改动审查：Git diff + 逐文件查看 + 接受/回滚（调试页已完成，主界面面板待接） | 让 agent 改代码可控、可审查 | 否 |
| Phase 2 | 审批中心 + 系统通知/托盘/桌宠联动 | 不用盯着窗口，等待确认/失败/完成能主动提醒 | 否 |
| Phase 3 | 主界面整合 Run 时间线、后台任务状态、会话/工作区能力 | 从单会话聊天变成多任务工作台 | 否 |
| 后续 | 上下文压缩入口、事件回放评测、策略记忆等 | 长期可观测性与效率 | 压缩/摘要类需用户显式触发 |

**当前进度：Phase 1 / 2 / 3 全部完成（2026-12-17，WSL 隔离环境测试通过）；待用户验收后再打包同步 Windows。**

---

## Phase 1：文件改动审查与回滚

> **状态（2026-12-17）：任务 1–6 全部完成；主界面右侧「文件 / 本轮改动」双 Tab + 聊天工具卡「改动」跳转已接入。**

### 1.1 用户最终体验

- 一次 Run 完成后，`文件改动`不再是路径列表，而是：
  - 文件列表：新增/修改/删除、+增删行数、是否二进制/过大
  - 点文件看真实 unified diff（左右/行内高亮均可，先做统一 diff 视图）
  - 单文件操作：`接受`（确认保留）/`回滚`（恢复本次 Run 前状态）
  - 整次 Run 操作：`全部接受` / `全部回滚`
- 未运行的旧改动不混入本次 Run；工作区原有未提交改动不能被误回滚。
- 先做在 `/workbench.html` 调试页验证流程，稳定后再搬进主界面右侧「改动」面板。

### 1.2 数据模型扩展（`server/workbench.js`）

Run 内新增/增强：

```js
run.changes = [
  {
    id: "chg-...",
    path: "/abs/path",
    relPath: "server/index.js",
    kind: "edit",              // edit | write | create | delete
    toolName: "edit",
    toolCallId: "call_...",
    stepId: "step-...",
    at: 1797340000000,
    status: "pending",         // pending | accepted | rolled-back | stale
    diff: {
      additions: 12,
      deletions: 3,
      unified: "diff --git ...",
      truncated: false,
      binary: false,
      tooLarge: false,
      error: null,
      source: "git",           // git | checkpoint | metadata | error
      baselineFiltered: false, // 该路径在 Run 开始时已经有未提交改动，按检查点只算本次增量
    },
    checkpoint: "cp-a8bfacd8ad",
    reviewedAt: null,
    afterHash: "sha256...",   // Run 结束采集时文件指纹，用于 stale 校验
    afterExists: true,
    afterSize: 1234,
    diffAt: 1797340000000,
    error: null,
  }
]
```

Run 增加：

```js
run.cwd = "/abs/project";
run.baseline = {
  isRepo: true, root: "/abs/project", head: "commit...",
  dirty: ["已有改动路径"], dirtyTruncated: false, at: 1797340000000,
};
run.checkpoints = [
  {
    id: "cp-a8bfacd8ad",
    path, relPath, existed, backupFile, size, hash,
    binary: false, tooLarge: false, createdAt, error: null,
  }
]
```

保存策略：
- 备份目录默认 `~/.config/pi-desktop/workbench/backups/<runId>/`
- 备份放在状态机目录，不进用户项目目录
- 备份文件：`cp-<hash>.bak`（原始内容）和 `rollback-<ts>-<hash>.bak`（回滚前二次备份）
- 二进制/超大文件（例如 > 1MB）只记录元信息，不做完整备份和 diff，UI 标注「二进制/过大，需手动处理」

### 1.3 检查点采集策略（关键，分两档）

**档 A：git 仓库（推荐主路径）**
- 新增 `server/git.js`：
  - 检测 `CWD` 是否在 git 仓库内：`git rev-parse --show-toplevel`
  - 获取仓库状态：`git status --porcelain=v1 -z`
  - 获取 diff：`git diff --no-ext-diff --unified=3 -- <path>`；对新文件用 `git diff --no-index` 或临时索引/文件对比
  - 获取增删行数：`git diff --numstat` 或解析 unified diff
- Run 开始时记录基线：
  - 当前 `HEAD` commit
  - `git status --porcelain=v1 -z` 快照
  - 对工作区已有未提交改动也记录（用于防止把用户原有改动当成本次 Run 改动）
- Run 过程中/结束时按 `changes` 路径计算 diff，并过滤掉基线里已经存在的改动。

**档 B：非 git / 改动在仓库外**
- 在 `tool_execution_start` 阶段对 `edit/write/delete` 的 `targetPath` 做一次备份读取（存在则复制到 backups，不存在记 `existed:false`）
- 局限：`bash` 命令直接改文件的状态机目前只能看到命令，无法知道改了哪些文件
  - 第一阶段先记录 bash step，标注「命令可能改动文件」
  - 后续可选项：在 Run 开始/结束对整个 cwd 做轻量文件哈希清单（排除 `node_modules/.git`）用于发现 bash 改动
- **回滚安全规则**：
  - 回滚前重新检查文件当前 hash 是否等于 Run 后 hash；不一致则标记 `stale`，提示用户确认覆盖/跳过
  - 回滚前再备份当前文件到 `rollback-<ts>`，防止二次误操作
  - 回滚只允许针对记录的 `path`，并做 `resolve` 路径边界检查
- **实际实现（`server/changes.js`）**：
  - Run 基线由 `captureBaselineSnapshot` 采集（HEAD + 已有未提交路径清单）
  - git 仓库且该路径在基线里是干净的 → 优先 `git diff`（`server/git.js`）
  - 路径在基线里已有未提交改动 / 非 git 目录 / 仓库外 → 用检查点备份与当前文件对比（`git diff --no-index` 或手工 new/deleted diff），只展示本次 Run 的增量
  - 二进制 / >1MB 不备份、不生成 diff；回滚时跳过并提示原因

### 1.4 状态机/事件接入

- 在 `server/workbench.js`：
  - `tool_execution_start`：对 `edit/write/delete` 记录 `targetPath` 前先尝试读取备份（若尚不存在）
  - `tool_execution_end` / `agent_settled`：触发 diff 采集（异步，不阻塞 pi 事件消费）
  - 每次 diff 采集结果作为归一化事件写 `events.jsonl` 或更新 run（避免把大段 diff 写每次流式事件）
  - 增加 `acceptChanges(runId, path)` / `rollbackChanges(runId, path, { force })` / `runChanges` / `runDiff` / `runDiffPatch`
  - 归一化事件新增 `baseline` / `change` 两类，写入 `events.jsonl`；重启回放可恢复 changes / checkpoints / 状态 / diff
- 注意：diff 采集属于本地文件/git IO，不调用模型；采集失败要降级为「仅有路径」，不能影响状态机其他状态。

### 1.5 HTTP API

> **状态：已实现（2026-12-15）。**

新增（全部仅本机 127.0.0.1）：

```http
GET  /api/workbench/run/:id/changes
     → { runId, changes: [...], checkpoints: [...] }

GET  /api/workbench/run/:id/diff?path=<urlencoded>
     → { path, diff, additions, deletions, binary, truncated }

POST /api/workbench/run/:id/changes/accept
     body { path?: string }          # path 省略 = 全部接受
     → { ok, run }

POST /api/workbench/run/:id/changes/rollback
     body { path?: string, force?: boolean }
     → { ok, run, rolledBack: [...], skipped: [...] }

GET  /api/workbench/run/:id/diff.patch
     → 纯文本 unified diff 下载（给排查/外部工具用）
```

约束：
- `:id` 必须存在于 `state.runs`
- `path` 必须属于该 run 的 `changes` 列表
- 所有操作记录一条 `control` 归一化事件（便于审计）
- 实际返回中 rollback 为 `{ ok, run, rolledBack, skipped, stale }`；命中 stale 且没带 `force` 时 `ok=false`、`stale=true`，由前端二次确认后带 `force:true` 重发

### 1.6 前端改动

**第一阶段先改 `web/workbench.html`**（**已完成，2026-12-15**）
- 运行详情里的「文件改动」升级为：
  - 文件行：状态徽章（M/A/D）、路径、`+N -M`、操作按钮
  - 点击展开 diff 查看器（unified diff 行着色：`+` 绿、`-` 红、`@@` 蓝）
  - 单文件「接受」「回滚」；顶部「全部接受」「全部回滚」
  - 二进制/过大/无 diff 状态明确提示
  - `stale` 提示：文件在运行后又被改过，需要 force 确认
  - 操作后立即刷新 Run 状态与文件变更
- 不动主界面布局，验证通过后再考虑迁移

**第二阶段（Phase 1 收尾后）主界面**（**已完成，2026-12-17**）
- 右侧文件面板增加一个「本轮改动」Tab 或独立折叠面板，复用相同 API 与渲染组件
- 聊天气泡工具卡可跳转到对应 diff 文件

**今日同步完成的主界面小调整（2026-12-15，不属于任务 6）**
- 输入框「导入文件」的附件卡片支持点击，在右侧文件面板预览文本/图片（纯前端，无需重启后端）
- 聊天工具卡的文件名点击可用范围放宽：`/mnt/d` 等挂载盘、用户目录、`/tmp`；支持 `D:\...`、`\\wsl.localhost\...` 等 Windows 路径写法；失败时在文件面板内显示错误
- 模型 / 思考强度下拉菜单从顶栏移到输入框内部右上角，给右侧面板腾出顶栏空间

### 1.7 验收标准

> 2026-12-15 已按下列项目逐条自测通过（临时集成测试 8 组 + HTTP API 实测 + 无头 Edge/CDP 页面实测）。

- [x] 在 git 仓库中：edit/write/delete 后能看到真实 unified diff 与 +/- 行数
- [x] 新建文件、删除文件都能正确展示与回滚
- [x] 回滚单文件后内容恢复；回滚后再次运行相同 Run 不会误伤其他文件
- [x] 用户工作区原本就有的未提交改动不会被计入/误删
- [x] 非 git 目录：edit/write/delete 仍可通过备份回滚；bash 限制有明确提示
- [x] 二进制/超大文件不卡死页面，显示明确状态
- [x] 操作记录进 `events.jsonl`；服务重启后状态可回放
- [x] 不新增任何 LLM 调用、不增加 token 消耗
- [x] `/workbench.html` 无明显卡顿，WS 刷新期间展开的 diff 不折叠

### 1.8 建议拆分任务（小步提交）

1. ✅ `server/git.js`：仓库检测、status、diff、numstat、非 git 检测（纯函数可测）
2. ✅ `workbench.js`：change 结构扩展 + 检查点备份读写 + 事件接入（检查点/回滚逻辑在 `server/changes.js`）
3. ✅ `index.js`：changes/diff/accept/rollback API + control 记录
4. ✅ `workbench.html`：文件列表 + diff 查看器 + 单文件/全部操作
5. ✅ 回滚安全校验（hash/stale/二次备份）与边界测试
6. ✅ 主界面右侧面板（文件 / 本轮改动 Tab、工具卡跳转 diff）

---

## Phase 2：审批中心 + 通知/托盘/桌宠联动

> **状态（2026-12-17）：已完成。**
> - 后端：审批项含 `approvalKey / cwd / project / expiresAt / policy`，支持超时自动 `expired`；`server/approvals.js` 维护 `~/.config/pi-desktop/permissions.json`（只记录提示，不自动回包）；接口 `GET /api/workbench/approvals`、`GET/POST /api/workbench/permissions`、`GET /api/workbench/brief`；待审批经 `pet.events.jsonl` 联动桌宠 `waiting` 状态并在结束后恢复。
> - 前端：顶栏待审批计数徽章；审批中心弹窗（待处理 / 历史 / 策略记录）；聊天内联审批卡与审批中心共用回包逻辑、防重复；系统通知（任务完成 / 失败 / 等待确认），点击通知切回对应会话或审批中心。
> - 桌面壳：`desktop/app.py` 用 ctypes 直接调用 `Shell_NotifyIconW` 实现 Windows 托盘（图标常驻、双击回主窗口、右键菜单「显示主窗口 / 退出」）与气泡通知；轮询 `/api/workbench/brief` 在待审批 / 任务结束时提示，点击气泡回到窗口并打开审批中心 / 对齐会话。
> - 2026-12-17 补充修复正式版壳：`/api/health` 增加 `app:"pi-desktop"` 标记；`healthy()` 校验标记避免端口被其他服务占用时误判；启动失败自动重试；加载后 watchdog 检测断线 → 页内提示条 + 自动重新拉起 WSL 后端并恢复（不再卡在「连接失败」）。

目标：`waiting` 状态不再要求人盯着窗口。

- **后端**
  - 审批事件已有；补充明确 `approvalKey` / 项目 cwd / 过期时间
  - 可选策略文件 `~/.config/pi-desktop/permissions.json`：按项目 + 审批类型记录「始终允许/拒绝」
  - 策略命中时前端仍可见记录，但可自动回包（先做只读记录 + 手动确认，自动回包需谨慎）
- **前端/桌面**
  - 主界面顶栏显示待审批计数徽章
  - 系统通知：任务完成 / 失败 / 等待确认；点击通知切回对应会话/审批
  - Windows 托盘：待审批时托盘图标提示（需要改 `desktop/app.py`，确认 pywebview/WinForms 可用方案）
  - 桌宠联动：`waiting_approval` → 桌宠切 `waiting` 状态 + 气泡「等你确认」；审批结束恢复
    - 通过现有 `pet.events.jsonl` / `/api/pet/event` 发送，避免与 pi-pet 扩展写 state 冲突
- **验收**
  - 长任务跑着去干别的，等待确认/完成/失败有系统通知
  - 桌宠在等待审批时能明确提示
  - 通知点击能回到对应会话
  - 不新增模型调用

---

## Phase 3：主界面整合与工作区/会话

> **状态（2026-12-17）：已完成（WSL 源码 + 隔离环境集成测试通过，未同步 Windows）。**

- ✅ **Run 时间线接入主聊天界面**：输入框上方显示折叠式「本次执行」摘要条（状态 / 步数 / 工具数 / 改动数 / token），点击展开时间线（步骤状态、耗时、参数/结果摘要、查看改动跳右侧面板），新 Run 自动更新。
- ✅ **侧栏会话状态 / 后台任务提示**：`workbench.sessionStates()` 按会话汇总最近 Run 状态；侧栏显示「运行中 / 等待审批 / 出错 / 后台运行中 / 后台待审批」徽章；非当前会话的后台任务完成/失败/中止发系统通知（点击跳转对应会话）。
- ✅ **会话重命名 / 置顶 / 归档 / 导出**：`server/sessionmeta.js` 持久化 `sessionmeta.json`（置顶/归档），标题沿用 `titles.json`；接口 `POST /api/sessions/meta`；右键菜单 + 管理模式按钮；归档默认隐藏（搜索栏「归档 N」开关）；`POST /api/sessions/export` 导出 Markdown（含工具调用/结果折叠）或原始 jsonl 到 `~/.config/pi-desktop/exports/`；删除会话同步清标题/元信息。
- ✅ **工作区**：`server/workspace.js`；顶栏工作区下拉（项目列表来自会话 cwd + 最近项目 + 当前 cwd，可输入任意允许目录）；切换工作区会重启 pi 子进程到新 cwd（有任务运行中时拒绝）；右侧「项目」Tab 提供懒加载文件树（隐藏 `.git/node_modules` 等）、`@` 文件补全（输入框 `@` 模糊匹配）、本地 ripgrep 全文搜索（正则 / 大小写开关，点击结果打开文件并高亮行）。
- ✅ **上下文预算 + 手动压缩**：点输入框上下文圆环打开预算弹层（已用/上限/占比/消息数）；手动压缩按钮二次确认（显式点击才调用 `POST /api/compact` → pi `compact`），支持可选保留重点；显示压缩前后 token，完成后刷新统计与历史。除用户显式触发压缩外不新增模型调用。
- 验收自测：后端隔离集成测试 52 项、前端 JSDOM 交互测试 43 项、桌面壳 Python 逻辑测试 14 项全部通过（测试目录在 /tmp，已清理）。

---

## 明确不做（避免 token 膨胀和范围失控）

- 不做多 agent 编排、自动 plan/review/reflection 循环
- 不做自动上下文摘要/自动记忆
- 不做每次改动自动 LLM 审查
- 不做主题市场/云同步/移动端
- 不重造编辑器、索引器、模型供应商
- 不为了 UI 好看新增模型调用

---

## 风险与待确认问题

1. **bash 改文件**：状态机只能从工具事件看到 `bash`，无法枚举其改动的文件；Phase 1 先限制在 edit/write/delete 路径，bash 改动明确提示为不可追踪/需手动查看（后续可做工作区哈希快照）。
2. **非 git 目录回滚**：依赖 tool 执行前读取备份，存在极小概率竞态（tool 已开始写才收到事件）；如果实际测试发现竞态，需要在 pi 侧增加 tool pre-hook 或在 Run 开始做 cwd 文件快照。
3. **大文件/二进制**：不生成完整 diff，只记元信息；避免内存暴涨。
4. **回滚覆盖风险**：必须做 hash 校验 + force 确认 + 回滚前二次备份。
5. **审批策略自动回包**：不同扩展没有统一权限 key，先记录不自动执行；等有稳定标识后再做。
6. **Windows 托盘实现**：已完成（`desktop/app.py` ctypes `Shell_NotifyIconW`，无需 pystray；轮询 brief 发气泡）。
7. **多实例隔离**：8900 / 8898 已通过端口隔离数据目录；页面顶栏显示端口，旧后端会显示红色错误横幅。修改后端后需重启对应端口实例加载新代码。
8. **Phase 3 代码尚未同步/打包到 Windows**（2026-12-17）：当前改动只在 WSL 源目录 `/home/gas/pi-project/pi-desktop`；Windows 部署目录与 `release/` 未动。下次打包时再同步 `desktop/app.py` 并构建。后端改动需重启对应端口实例加载（8900 重启会中断当前会话）。

---

## 当前调试方式备忘

```bash
# 日常实例
open http://127.0.0.1:8900/workbench.html

# 调试实例（需通过 调试启动.cmd 重启旧 8898 后端）
open http://127.0.0.1:8898/workbench.html

# 看状态
curl -s http://127.0.0.1:8900/api/workbench/state | python3 -m json.tool | less
curl -s "http://127.0.0.1:8900/api/workbench/runs?full=1" | python3 -m json.tool | less
```

注意：`8900` 后端同时持有当前对话的 `pi --mode rpc` 进程，**不要直接 kill 8900 服务**（会中断当前会话）；开发/调试用 8898，或另起隔离端口（如 8896 + 独立 `PI_WORKBENCH_DIR` / `PI_PET_DIR`）。

> 2026-12-17 收尾状态：P1 任务 6 / P2 / P3 已完成并在 WSL 隔离环境（假 pi RPC + 独立端口/临时目录）完成集成测试；Windows 侧未同步（按用户要求「先不要上传到 Windows」）。旧版桌面壳的断线恢复修复在 `desktop/app.py` 源码里，需下次同步/打包后生效。
