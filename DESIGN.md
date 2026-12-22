# pi-desktop DESIGN.md

> 视觉基准：从 [VoltAgent/awesome-design-md](https://github.com/VoltAgent/awesome-design-md)
> 的 `linear.app/DESIGN.md`、`notion/DESIGN.md`、`vercel/DESIGN.md`、`opencode.ai/DESIGN.md` 提炼，
> 适配 pi-desktop 的浅色 / 深色双模式与「个性化主题（色相 hue + 饱和度 sat）」体系。

## 设计北极星

**精密、克制的开发者工作台。** 界面是内容的容器，不是装饰：用表面阶梯和 1px hairline
建立层级，字号 / 字重 / 负字距建立阅读节奏，单一 accent 只留给主操作、焦点与激活态。

## 表面与层级

| Token | 作用 | 规则 |
|---|---|---|
| `--bg` | 页面 / 设置底 | 不使用纯黑 `#000` / 纯白 `#fff` |
| `--panel` | 侧栏、顶栏、卡片、输入区 | 比 `--bg` 抬升一级 |
| `--panel-2` | 次级控件、搜索框、分段底 | 再抬升一级 |
| `--panel-3` | hover / 激活 / 选中行 | 同上 |
| `--raised` | 浮层内按下 / 强调控件 | 少用 |
| `--border-soft` | 卡片内分隔、弱边界 | 1px |
| `--border` | 控件边框、卡片外框 | 1px |
| `--border-strong` | hover / 强边界 | 1px |

- 深度优先用 **surface 阶梯 + hairline 边框**，不用大投影。
- 仅弹层 / 菜单 / 弹窗使用 `--shadow-pop` / `--shadow-modal`。
- 浅色模式保持暖纸色（Notion 式中性暖白）；深色模式是带微弱蓝调的近黑（Linear 式）。

## 形状

| Token | 值 | 用途 |
|---|---|---|
| `--r-xs` | 6px | 小标签、分段按钮 |
| `--r-sm` | 8px | 按钮、输入框、下拉触发器 |
| `--r-md` | 10px | 菜单、浮层、提示条 |
| `--r-lg` | 12px | 卡片、输入区、面板 |
| `--r-xl` | 16px | 设置 / 弹窗大容器 |
| `999px` | 胶囊 | 仅状态徽章、开关、旗帜标签 |

## 字体

- UI（借鉴 OpenCode 整站等宽）：`JetBrains Mono, Cascadia Mono, IBM Plex Mono, SF Mono, Consolas, "Microsoft YaHei UI", "Microsoft YaHei", "PingFang SC", monospace`
- 代码 / 路径：同一套等宽栈；中文自动回退到系统黑体，拉丁字符 / 数字 / 路径保持等宽网格
- 等宽模式下不使用负字距（`letter-spacing: 0`）
- 正文 `400`，控件 / 标签 `500`，标题 `600`；标题使用负字距（`-.02em`），正文保持 `0`。
- 设置页分组标题：`19px / 600 / -.02em`，下方 1px hairline 分隔。
- 元信息使用 `font-variant-numeric: tabular-nums`。

## 色彩

- 强调色 `--accent` 跟随主题色相，只用于：焦点环、激活指示线、主按钮 / 主操作、
  分段选中指示；不铺大面积背景。
- 状态色 `--ok / --warn / --err` 低饱和，只表达成功 / 等待 / 失败。
- 用户气泡颜色仍由设置里的气泡色板控制；浅色模式使用浅色阶，深色模式使用深色阶。
- 自定义主题（`html[data-toned="1"]`）仍通过 hue/sat 计算整套表面与 accent。

## 组件规则

- **按钮**：默认 `btn` 为 surface-2 + hairline；`ghost` 无边框仅文字 + hover surface；
  `danger` 仅描边/文字变红；主按钮用反色（`--text` 底 / `--bg` 字）或 `warn` 语义色。
- **输入框 / 下拉**：8px 圆角、`--panel-2` 底、`--border-soft`；聚焦时 `--accent-line`
  边框 + 3px `--accent-soft` 外环，不再叠加模糊光晕。
- **分段控件**：外层 surface-2 圆角 8px，选中项 surface-3 + 1px 轻投影。
- **卡片**：12px 圆角、`--panel` 底、`--border-soft` 1px；卡片之间 12px 间距。
- **图片原图查看器**：遮罩 + `--panel` 卡片；宽高随图片尺寸适配视口（小图不拉伸、大图等比缩小，可切原尺寸滚动），头尾 hairline，底部操作按钮用图标化紧凑布局。
- **菜单 / 弹层**：10px 圆角、`--panel` 底、hairline、`--shadow-pop`；项 6px 圆角。
- **设置**：左导航 surface-2 侧栏 + 右侧 card 分组；选中项 inset 2px accent 指示条。
- **左边栏（v1.4 重新校准，参考 awesome-design-md 的 Linear / OpenCode / Notion）**：
  - 宽度不变；`--panel` 底 + 右侧 1px hairline，顶部 header 48px 带底部分隔线。
  - 搜索与过滤同行：搜索框占剩余宽度，`--panel-2` 底、32px、9px 圆角、嵌入 13px 搜索图标；聚焦时 `--accent-line` 描边 + 3px `--accent-soft` 外环。
  - 过滤 chips：与搜索同一行右侧，30px 高、10px 字号、8px 圆角、`--panel-2` 底 + hairline；选中用 `--accent-soft` / `--accent-line`；归档按钮无数据时隐藏。
  - 工作区组头：**12px / 600**（较 v1.3 上调 0.5px），粘性吸顶 + 半透明 `--panel` 底；折叠箭头 9px、数量胶囊 9.5px、`当前` 标签 9.5px；组间留白 6–8px，细 hairline 分隔。
  - 会话项：9px 圆角、8px/10px 内边距、2px 行间距；标题 12px/500 单行省略，元信息 10px `tabular-nums`；hover `--panel-2` + hairline，active `--panel-3` + 左侧 3px accent 指示条；归档项降到 62% 不透明度。
  - 状态徽章 / pin / 已归档标记统一高度，使用低饱和语义色；卡片之间不堆阴影。
  - 滚动条 5–6px、半透明 thumb；「显示更多」用虚线 hairline 按钮；侧栏底部用 hairline 分隔，设置/主题保持紧凑。
- **聊天**：消息列 max-width 800px；工具卡 / 代码块 / 表格均为 hairline 表面；
  输入框为 surface-1 12px 卡片，聚焦用 accent 外环。
- **桌宠气泡**（Windows pet.ps1）：严格单行，最多 15 个字符（含省略号）；待审批只显示
  `待审批 N 项`，不显示文件名 / 命令。

## 动效与可达性

- 交互过渡 120–180ms ease；尊重 `prefers-reduced-motion`。
- 所有交互元素保留 `:focus-visible` 2px 焦点环。
- 文本对比度：正文 / 次级 / 弱化三档在浅色与深色下均保持可读；不使用低于 `--text-faint` 的字色承载正文。

## 不要做

- 不要混入第二套高饱和强调色或大面积渐变 / 玻璃拟态。
- 不要用重投影堆叠卡片；不要把所有容器做成胶囊。
- 不要为单个页面另起一套颜色；新组件先从现有 token 组合。
