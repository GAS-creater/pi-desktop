# 前端 UI 优化实施记录（2026-12-17）

依据 `docs/ui-frontend-ux-review.md` 的建议，在 WSL 源目录完成一轮 UI/前端优化（未同步 Windows，未改版本号）。

## 已落地

- **状态语义（P0）**
  - `server/workbench.js`：工具失败只标记步骤，不再升级整轮失败；自动重试期间清空上一次 `run.error`，成功重试不会被误判 failed；用户中止为中性 `aborted` 且不保留 error；`runSummary` 增加 `lastStep` 供运行条展示当前动作。
  - `server/index.js`：桌宠改为后端唯一权威出口（`PET_DRIVE` 只在默认端口 8900 或显式 `PI_DESK_PET_DRIVE=1` 时生效，调试实例不驱动正式桌宠）；按 `waiting_approval > failed/interrupted > working > done(短暂) > idle` 输出带 `seq` + `authoritative` 的状态事件；`waiting`/`failed` 每 2.4s 续期心跳；`waving`/中止短暂反馈后自动回 idle。
  - `extensions/pi-pet/index.ts`：GUI 驱动时由 `PI_PET_DISABLE=1` 跳过多写；工具级报错不再累计成整轮失败。
  - `pet/pet.ps1`：支持持久气泡（waiting/failed 不自动消失）；等待/失败状态不被 TTL 吹回 idle；事件按 `seq` 递增过滤并优先于 state.json；持久气泡不再 30fps 空转重绘。
  - `web/pet.js` / `web/pet.css`：缺帧降级链、气泡换行/限宽、持久气泡、减少动态效果偏好适配。
- **主界面层级（P1/P3）**
  - 顶栏瘦身：保留 工作区下拉 / 待确认（有待审批才出现）/ 连接小圆点 / 「更多」菜单；本轮改动、工作区面板、切换深浅色、状态调试页收进更多菜单；tokenHint 不再常驻顶栏。
  - 审批固定提示条：输入框上方固定显示待审批数量与来源，点「去处理」直接滚到聊天内联审批卡并聚焦安全操作按钮。
  - 运行条：一行摘要显示当前动作（如「修改文件 index.html」）、耗时、改动数/步数/错误摘要；展开才看详细时间线，即使运行中也不暴露 runId 等调试字段。
  - 侧栏徽章收敛：待审批（琥珀）、运行中/后台运行（低饱和蓝灰）、失败（砖红）、已中断、已停止（中性）；活动会话以当前 sessionId 兜底高亮。
  - 会话操作改用统一线性 SVG 图标（重命名/置顶/导出/归档/删除）；标题/字号层级上调，重要信息不小于 11.5–12px。
  - 弹窗焦点管理：审批中心/设置/自定义主题打开时记录触发元素并聚焦内部，关闭后焦点返回；补充 dialog/aria 语义。
  - 输入框实底抬升 + 聚焦描边、发送按钮唯一主按钮样式；上下文圆环支持键盘 Enter/Space 打开预算弹层。
  - 体验小修：会话草稿按会话记忆恢复；右侧文件面板三 Tab 记住各自滚动位置；搜索/文件预览行高亮保持；窄窗 960px 顶栏无横向溢出。
  - 统一状态色 token（--state-working/waiting/error/done）与 `prefers-reduced-motion` 支持。

## 图标来源说明

已把 `C:\Users\DELL\Pictures\PPT素材\图标素材`（WSL：`/mnt/c/Users/DELL/Pictures/PPT素材/图标素材/`）设为 pi-desktop 前端统一风格图标的素材库，并完成主界面整组切换：
- 从库的 `svg/padding/` 按需拷贝 16 个图标到 `web/icons/`：`menu`(8-ui/menu)、`plus`(11-symbols/plus)、`settings`(8-ui/settings-02)、`sun`(8-ui/light-mode-02)、`x`(8-ui/cross)、`edit`(10-editing/pencil)、`pin`(2-items/pushpin)、`export`(9-media/export)、`trash`(9-media/trash)、`alert`(8-ui/exclamation-02)、`check`(8-ui/tick)、`files`(9-media/document)、`panel`(9-media/folder)、`activity`→`info.svg`(8-ui/info-02)、`search`、`refresh`。
- 库里没有「更多（三点横排）」和「归档盒」，按同一套 `viewBox 0 0 10 10` 圆角实心风格在 `web/icons/` 补齐 `more.svg`、`archive.svg`。
- 渲染方式：`web/style.css` 用 `mask-image` + 背景 `currentColor` 上色，`web/index.html` 与 `web/app.js` 的 `ico()` 统一输出 `<span class="ico ico-xxx">`；移除原手写 stroke SVG sprite。`web/icons/` 之外不再依赖 C 盘路径。
- 图标框尺寸：常规 17px、`sm` 16px（库图标带内边距，放大后视觉尺寸与原线性图标接近）。

## 验证

- 真实浏览器（Playwright + Chromium，WSL 内运行）端到端 32 项通过：审批固定条/内联卡/回包清理、运行时间线、改动 Tab、工作区树/搜索/行高亮、@ 引用、上下文二次确认压缩、会话置顶、主题切换、弹窗焦点与返回、960px 窄窗、无页面报错。
- 状态语义 + 桌宠事件队列单元测试 15 项通过（工具失败/重试成功/最终失败/中止、lastStep、调试实例不写桌宠、waiting 心跳、done→waving→idle、seq 递增）。
- 截图检查：1280×800 深/浅色、960×620 窄窗、更多菜单、上下文弹层、审批中心、工作区面板。

## 未做 / 后续

- 桌宠点击行为重构（单击/双击手势重新定义、点击等待/失败打开对应上下文）与气泡边缘自动换向（需 Windows 侧 pet.ps1 运行验证）。
- 会话切换后的滚动位置记忆、设置页完整键盘 Tab 走查、读屏播报完整回归。

## 输入区布局整合（2026-12 追加）

- 原输入框右上角两个悬浮 `<select>`（模型 / 思考强度）移除，合并为底部工具栏的单个 `.model-picker` 选择器：按钮显示「模型名 · 思考 level」，点开上浮面板，上半区切换模型、下半区切换思考强度；设置页里的两个 `select`（`modelSelect2` / `thinkingSelect2`）仍保留并与选择器双向同步。
- 文本截断根因：`.composer-box textarea` 原 `padding-right: 252px` 给右上角两个下拉让位，长文段会在中途提前折行。现改为整行占满（`padding: 2px 3px 2px 0`），附件区也去掉 252px 右内边距；所有控件下移到底部工具栏，窄窗允许换行。
- 输入框复制粘贴：不在工具栏加按钮（保持清爽），改为输入框右键菜单 `#inputMenu`（剪切 / 复制或复制全部 / 粘贴 / 全选），支持 `navigator.clipboard` 与 `execCommand("copy")` 回退；Ctrl+C/V/X/A 原生快捷键保留。
- 思考强度：面板里的 5 个按钮改为 5 档滑动变阻器风格滑块（off / low / medium / high / max，`#mpThinkRange`），白色圆钮 + 彩色圆点，左侧填充轨道同色；档位越高（off → max）摇杆与填充色越深（`--accent` 逐级 mix 黑/白），跟随主题强调色；拖动即预览，松手提交 `/api/thinking`，键盘方向键也可调档。
- 思考强度滑块重做（参照 `Bai-2008/dsh-better-panel` 的 Codex 风格，配色与尺寸按本项目适配）：
  - 设置页字号滑条独占 `#fontSize` 样式，修掉全局 `input[type=range]` 规则串改滑块导致的双线/错位。
  - 面板内思考强度区改为独立小卡片：标题左侧「思考强度」+ 右侧当前档位彩色文字（颜色随档位加深）。
  - 16px 厚胶囊轨道 + 5 个刻度圆点 + 左侧渐变填充（主题 accent 派生：低档浅、高档深，off 档隐藏填充）+ 24px 白色球形旋钮（参考项目同款）；轨道/刻度/旋钮中心由同一组 `calc(12px + pct*(100% - 24px))` 定位，严格同轴。
- 聊天内容区回退（追加）：去掉 UI 优化追加的 `--bubble-max: 760px` 与 `.messages` 88% 背景覆盖，恢复原 `--bubble-max: 620px` / 84% 背景，使左右头像列与双方气泡互不越界；其余界面改动保留。
