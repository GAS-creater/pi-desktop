# pet.ps1 - pi-pet 桌宠客户端 v1.3.2
# 逐像素 Alpha 分层窗口 + 换肤系统 + 拖拽方向识别 + 毛玻璃气泡 UI
# v1.2.0: 16向注视(跟随鼠标) + 报错摇头抖动/红色警示条 + 空闲休眠(半透明)
# v1.2.1: 新增皮肤 茜特茹莉 (citlali--zaytsevzy, v2 图集带 16 向注视帧)
# v1.2.2: 按用户要求移除空闲休眠(待机虚化) —— 桌宠始终保持 100% 不透明度
# v1.3.0: 左键单击 -> 查大模型 API 充值余额并气泡显示 (balance.ps1 模块, 支持多供应商轮询)
# v1.3.1: 余额气泡只显示「模型名 + 余额数值」一行, 不再展示充值/赠金构成
# v1.3.2: 新增皮肤 小米 (xiaomi, 用户自有 Codex Pet v2 包, 自带 16 向注视帧)
# 视口 192x192（气泡带 50px + 桌宠 142px）；素材仅等比缩放；pi 状态识别 + 拖拽状态
# 生命周期: 由 launch.ps1 以 -ParentPid 拉起; 父进程退出 / quit.flag 出现 -> 自动关闭
# v1.3.3: 退出时删掉 quit.flag —— pi-desktop 壳关窗会写这个标记来一起收掉桌宠,
#         标记留在盘上会让下一次启动的桌宠秒退
# v1.3.4: 状态文件兼容双路径 + pet.config.json 热重载 + 活动状态 TTL 兜底
# 用法: powershell -NoProfile -ExecutionPolicy Bypass -File D:\pi-pet\pet.ps1 [-Skin <皮肤名>] [-GazeRadius 520]

param(
  [string]$StateDir = "D:\pi-pet",
  [string]$Skin = "",
  [int]$ParentPid = 0,
  [string]$QuitFile = "",
  [int]$GazeRadius = 520,          # 鼠标进入该半径内才开始注视, 0 = 关闭注视
  [string]$GazePoint = "",          # 调试用: 固定注视点 "x,y"(屏幕物理坐标), 忽略真实鼠标
  [string]$BalanceConfig = "",      # 余额配置 (默认 <StateDir>\balance.json)
  [int]$BalanceTimeout = 8           # 余额接口超时(秒)
)

# DPI 感知：让坐标使用物理像素
Add-Type -TypeDefinition @"
using System.Runtime.InteropServices;
public static class DpiAware {
  [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
}
"@
[DpiAware]::SetProcessDPIAware() | Out-Null

$ErrorActionPreference = "Stop"
Add-Type -AssemblyName System.Windows.Forms | Out-Null
Add-Type -AssemblyName System.Drawing | Out-Null

# ---- Win32 分层窗口互操作 ----
Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
public struct PT { public int X, Y; public PT(int x, int y){ X=x; Y=y; } }
public struct SZ { public int W, H; public SZ(int w, int h){ W=w; H=h; } }
public struct BLEND { public byte BlendOp, BlendFlags, SourceConstantAlpha, AlphaFormat; }
public class LayeredWin {
  [DllImport("user32.dll")] public static extern IntPtr GetDC(IntPtr h);
  [DllImport("user32.dll")] public static extern int ReleaseDC(IntPtr h, IntPtr dc);
  [DllImport("user32.dll")] public static extern bool UpdateLayeredWindow(IntPtr hwnd, IntPtr dcDst, ref PT pptDst, ref SZ psize, IntPtr dcSrc, ref PT pptSrc, int crKey, ref BLEND pblend, int dwFlags);
  [DllImport("user32.dll")] public static extern int GetWindowLong(IntPtr h, int n);
  [DllImport("user32.dll")] public static extern int SetWindowLong(IntPtr h, int n, int v);
  [DllImport("gdi32.dll")] public static extern IntPtr CreateCompatibleDC(IntPtr dc);
  [DllImport("gdi32.dll")] public static extern bool DeleteDC(IntPtr dc);
  [DllImport("gdi32.dll")] public static extern IntPtr SelectObject(IntPtr dc, IntPtr obj);
  [DllImport("gdi32.dll")] public static extern bool DeleteObject(IntPtr obj);
}
"@

$framesRoot = Join-Path $StateDir "frames"          # 兼容旧布局（无 skins 目录时）
$skinsRoot  = Join-Path $StateDir "skins"           # v0.3.0: 皮肤目录
$stateFile  = Join-Path $StateDir "state.json"
$cfgFile    = Join-Path $StateDir "pet.config.json" # 动画/气泡/保持时长热更新
$eventsFile = Join-Path $StateDir "pet.events.jsonl" # 热更新指令队列（逐行 JSON，追加写入）
$legacyState = "D:\pi-pet\state.json"               # 旧扩展路径兼容（读取时取 ts 较新者）
$skinCfg    = Join-Path $StateDir "skins.json"      # 记忆当前皮肤
$logFile    = Join-Path $StateDir "pet.log"
if (-not $QuitFile) { $QuitFile = Join-Path $StateDir "quit.flag" }
function Log([string]$m) {
  try { [System.IO.File]::AppendAllText($logFile, ("[{0}] {1}{2}" -f (Get-Date -Format "HH:mm:ss"), $m, [Environment]::NewLine), [System.Text.Encoding]::UTF8) } catch {}
}

# ---- v1.3.0 余额查询模块 (balance.ps1: 左键单击 -> 查 API 余额 -> 气泡) ----
$balScript = Join-Path $PSScriptRoot "balance.ps1"
if (-not (Test-Path $balScript)) { $balScript = Join-Path $StateDir "balance.ps1" }
$script:balReady = $false
$script:balStamp = $null
if (Test-Path $balScript) {
  . $balScript
  try {
    $script:balReady = Initialize-Balance -StateDir $StateDir -ConfigPath $BalanceConfig -TimeoutSec $BalanceTimeout
    if (Test-Path $script:balConfigPath) { $script:balStamp = (Get-Item $script:balConfigPath).LastWriteTime }
  } catch { Log "余额模块初始化异常: $_" }
} else { Log "未找到 balance.ps1, 余额查询不可用" }

# 配置热重载: 每次点查询前比对 balance.json 修改时间, 改完即生效(不必重启桌宠)
function Sync-BalanceConfig {
  if (-not (Get-Command Initialize-Balance -ErrorAction SilentlyContinue)) { return }
  try {
    $path = if ($BalanceConfig) { $BalanceConfig } else { Join-Path $StateDir "balance.json" }
    if (-not (Test-Path $path)) { return }
    $stamp = (Get-Item $path).LastWriteTime
    if ($stamp -ne $script:balStamp) {
      $rot = $script:balRotate
      $script:balReady = Initialize-Balance -StateDir $StateDir -ConfigPath $BalanceConfig -TimeoutSec $BalanceTimeout
      $script:balRotate = $rot
      $script:balStamp = $stamp
      Log "余额配置已重载 ($($script:balProviders.Count) 个供应商)"
    }
  } catch { Log "余额配置重载失败: $_" }
}

# ---- 视口布局 (192x192, 素材仅等比缩放) ----
# 气泡带在上方 50px, 桌宠区仍是 142px -> 桌宠屏幕位置/大小与 v1.0.0 完全一致
$VIEW_W = 192
$BUBBLE_H = 50
$PET_H = 142
$VIEW_H = $BUBBLE_H + $PET_H
$CELL_W = 192; $CELL_H = 208
$fitScale = [Math]::Min([double]$VIEW_W / $CELL_W, [double]$PET_H / $CELL_H)
$DRAW_W = [Math]::Floor($CELL_W * $fitScale)
$DRAW_H = [Math]::Floor($CELL_H * $fitScale)
$DRAW_X = [Math]::Floor(($VIEW_W - $DRAW_W) / 2)
$DRAW_Y = $VIEW_H - $DRAW_H

# ---- 状态配置 ----
$cfg = [ordered]@{
  idle            = @{ dir="idle";            fps=4;  hold=0.0; pingpong=$true;  bubble="我在待机哦～" }
  running         = @{ dir="running";         fps=12; hold=0.0; pingpong=$false; bubble="正在努力干活…" }
  "running-right" = @{ dir="running-right";   fps=12; hold=0.0; pingpong=$false; bubble="冲刺中…" }
  "running-left"  = @{ dir="running-left";    fps=12; hold=0.0; pingpong=$false; bubble="冲刺中…" }
  review          = @{ dir="review";          fps=6;  hold=0.0; pingpong=$true;  bubble="嗯…让我想想" }
  waiting         = @{ dir="waiting";         fps=3;  hold=0.0; pingpong=$true;  bubble="需要你确认哦～" }
  failed          = @{ dir="failed";          fps=4;  hold=6.0; pingpong=$true;  bubble="哎哟，出错了…" }
  waving          = @{ dir="waving";          fps=8;  hold=3.0; pingpong=$false; bubble="嗨～" }
  jumping         = @{ dir="jumping";         fps=12; hold=1.8; pingpong=$false; bubble="耶！" }
}
# 拖拽方向 -> 动画 (左/右拖拽播放对应方向跑动, 上下/静止为"被拎起")
$dragCfg = @{
  left  = @{ dir="running-left";  fps=10; bubble="啊！放我下来～" }
  right = @{ dir="running-right"; fps=10; bubble="啊！放我下来～" }
  lift  = @{ dir="jumping";       fps=10; bubble="啊！放我下来～" }
}

# ---- 热更新: pet.config.json (states 下覆盖 fps/hold/pingpong/bubble/dir, 顶层 ttl 秒) ----
$script:cfgStamp = $null
$script:stateTtl = 20.0
function Sync-PetConfig {
  try {
    if (-not (Test-Path $cfgFile)) { return }
    $stamp = (Get-Item $cfgFile).LastWriteTimeUtc.Ticks
    if ($stamp -eq $script:cfgStamp) { return }
    $script:cfgStamp = $stamp
    $raw = [System.IO.File]::ReadAllText($cfgFile, [System.Text.Encoding]::UTF8) -replace "^\uFEFF", ""
    $j = $raw | ConvertFrom-Json
    if ($null -ne $j.ttl) { $script:stateTtl = [double]$j.ttl }
    if ($j.states) {
      foreach ($p in $j.states.PSObject.Properties) {
        $name = [string]$p.Name
        if (-not $cfg.Contains($name)) { continue }
        $o = $p.Value
        if ($null -ne $o.dir) { $cfg[$name].dir = [string]$o.dir }
        if ($null -ne $o.fps) { $cfg[$name].fps = [double]$o.fps }
        if ($null -ne $o.hold) { $cfg[$name].hold = [double]$o.hold }
        if ($null -ne $o.pingpong) { $cfg[$name].pingpong = [bool]$o.pingpong }
        if ($null -ne $o.bubble) { $cfg[$name].bubble = [string]$o.bubble }
      }
    }
    Log "动画配置已重载 ttl=$($script:stateTtl)s"
  } catch { Log "动画配置重载失败: $_" }
}
Sync-PetConfig

# ---- 气泡主题色（按状态）----
$script:accentMap = @{
  idle            = [System.Drawing.Color]::FromArgb(255,  91, 124, 250)
  running         = [System.Drawing.Color]::FromArgb(255,  20, 184, 166)
  "running-right" = [System.Drawing.Color]::FromArgb(255,  56, 189, 248)
  "running-left"  = [System.Drawing.Color]::FromArgb(255,  56, 189, 248)
  review          = [System.Drawing.Color]::FromArgb(255, 167, 139, 250)
  waiting         = [System.Drawing.Color]::FromArgb(255, 245, 158,  11)
  failed          = [System.Drawing.Color]::FromArgb(255, 239,  68,  68)
  waving          = [System.Drawing.Color]::FromArgb(255,  34, 197,  94)
  jumping         = [System.Drawing.Color]::FromArgb(255, 244, 114, 182)
}
$script:accent = $script:accentMap["idle"]

# ---- 皮肤管理 ----
$script:skins = @()       # 可用皮肤名（显示名有序列表）
$script:skinMeta = @{}    # 皮肤名 -> 显示名
$script:curSkin = ""
$script:lookFrames = $null   # 16向注视帧（Codex Pet v2 皮肤才有, 其他皮肤为 $null）

function Get-SkinList {
  $list = @()
  if (Test-Path $skinsRoot) {
    Get-ChildItem $skinsRoot -Directory | Sort-Object Name | ForEach-Object {
      if (Test-Path (Join-Path $_.FullName "frames")) { $list += $_.Name }
    }
  }
  if ($list.Count -eq 0) { $list += "default" }   # 兼容旧布局
  return $list
}

function Load-Skin([string]$name) {
  if (-not (Test-Path (Join-Path $skinsRoot $name))) { $name = "default" }
  # 释放旧帧
  foreach ($k in $script:frames.Keys) { foreach ($img in $script:frames[$k]) { try { $img.Dispose() } catch {} } }
  $script:frames = @{}
  if ($name -eq "default") { $fs = $framesRoot }
  else { $fs = Join-Path (Join-Path $skinsRoot $name) "frames" }
  foreach ($k in $cfg.Keys) {
    $d = Join-Path $fs $cfg[$k].dir
    $list = New-Object System.Collections.ArrayList
    for ($i = 0; $i -lt 8; $i++) {
      $p = Join-Path $d ("frame_{0:d2}.png" -f $i)
      if (Test-Path $p) {
        try { [void]$list.Add([System.Drawing.Image]::FromFile($p)) }
        catch { Log "加载失败 $p : $_" }
      }
    }
    if ($list.Count -gt 0) { $script:frames[$k] = $list }
    else { Log "警告: 皮肤 $name 没有找到 $($cfg[$k].dir) 的帧" }
  }
  # 16向注视帧（v2 atlas 第9-10行: 000=上, 090=右, 180=下, 270=左, 顺时针 22.5° 一档）
  if ($script:lookFrames) { foreach ($img in $script:lookFrames) { try { $img.Dispose() } catch {} } }
  $script:lookFrames = $null
  $lookDir = Join-Path $fs "look"
  if (Test-Path $lookDir) {
    $lookFiles = @(Get-ChildItem $lookDir -Filter "look_*.png" | Sort-Object Name)
    if ($lookFiles.Count -ge 8) {
      $lookList = New-Object System.Collections.ArrayList
      foreach ($lf in $lookFiles) {
        try { [void]$lookList.Add([System.Drawing.Image]::FromFile($lf.FullName)) } catch { Log "注视帧加载失败 $($lf.Name): $_" }
      }
      if ($lookList.Count -ge 8) { $script:lookFrames = $lookList; Log "注视帧: $($lookList.Count) 向" }
    }
  }
  $script:curSkin = $name
  $meta = $script:skinMeta[$name]
  if (-not $meta) { $meta = $name }
  Log "皮肤 -> $name ($meta)"
  return $script:frames
}

function Sync-SkinMeta {
  $script:skinMeta = @{}
  foreach ($n in $script:skins) {
    $info = Join-Path (Join-Path $skinsRoot $n) "info.json"
    $disp = $n
    if (Test-Path $info) {
      try { $disp = (Get-Content $info -Raw -Encoding UTF8 | ConvertFrom-Json).name } catch {}
    }
    $script:skinMeta[$n] = $disp
  }
}

# 读取记忆的皮肤 / 命令行指定 / 默认第一个
$script:skins = Get-SkinList
Sync-SkinMeta
$wantSkin = $Skin
if (-not $wantSkin -and (Test-Path $skinCfg)) {
  try { $wantSkin = (Get-Content $skinCfg -Raw -Encoding UTF8 | ConvertFrom-Json).skin } catch {}
}
if (-not $script:skins.Contains($wantSkin)) {
  if ($script:skins.Count -gt 0) { $wantSkin = $script:skins[0] } else { $wantSkin = "default" }
}

# ---- 窗口 ----
$form = New-Object System.Windows.Forms.Form
$form.FormBorderStyle = [System.Windows.Forms.FormBorderStyle]::None
$form.TopMost = $true
$form.ShowInTaskbar = $false
$form.BackColor = [System.Drawing.Color]::Black
$form.StartPosition = "Manual"
$form.ClientSize = New-Object System.Drawing.Size($VIEW_W, $VIEW_H)
$wa = [System.Windows.Forms.Screen]::PrimaryScreen.WorkingArea
$form.Location = New-Object System.Drawing.Point([Math]::Max(0, ($wa.Right - $VIEW_W - 24)), [Math]::Max(0, ($wa.Bottom - $VIEW_H - 12)))

$bmp = New-Object System.Drawing.Bitmap($VIEW_W, $VIEW_H, [System.Drawing.Imaging.PixelFormat]::Format32bppArgb)
$gfx = [System.Drawing.Graphics]::FromImage($bmp)
$gfx.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::HighQuality
$gfx.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
$gfx.TextRenderingHint = [System.Drawing.Text.TextRenderingHint]::AntiAliasGridFit
$gfx.PixelOffsetMode = [System.Drawing.Drawing2D.PixelOffsetMode]::HighQuality

# 磨砂噪点贴图（一次性生成, 叠在玻璃层上提供颗粒质感）
function New-NoiseTile([int]$size = 56) {
  $t = New-Object System.Drawing.Bitmap($size, $size, [System.Drawing.Imaging.PixelFormat]::Format32bppArgb)
  $rnd = New-Object System.Random(20260910)
  for ($y = 0; $y -lt $size; $y++) {
    for ($x = 0; $x -lt $size; $x++) {
      $v = $rnd.Next(0, 100)
      if ($v -lt 55) { $c = [System.Drawing.Color]::FromArgb($rnd.Next(3, 11), 255, 255, 255) }
      elseif ($v -lt 88) { $c = [System.Drawing.Color]::FromArgb($rnd.Next(3, 10), 12, 18, 32) }
      else { $c = [System.Drawing.Color]::FromArgb($rnd.Next(1, 5), 255, 255, 255) }
      $t.SetPixel($x, $y, $c)
    }
  }
  return $t
}
$script:noiseTile = New-NoiseTile 56
$script:snapshot = $null          # 气泡区域的屏幕底图(已模糊) -> 毛玻璃
$script:snapshotAt = [DateTime]::MinValue
$script:snapshotPos = @(0, 0)

# 气泡字体：全局统一字号/字重（所有气泡文字格式完全一致, 不再随消息长度缩放）
$script:bubbleFont = New-Object System.Drawing.Font("Microsoft YaHei UI", 8.0, [System.Drawing.FontStyle]::Bold, [System.Drawing.GraphicsUnit]::Point)
$script:bubbleLineH = 0.0
$script:fmt = New-Object System.Drawing.StringFormat
$script:fmt.Alignment = [System.Drawing.StringAlignment]::Center
$script:fmt.LineAlignment = [System.Drawing.StringAlignment]::Center
$script:fmt.FormatFlags = [System.Drawing.StringFormatFlags]::NoWrap
$script:fmt.Trimming = [System.Drawing.StringTrimming]::None

# ---- 气泡绘制辅助 ----
function New-RoundPath([int]$x, [int]$y, [int]$w, [int]$h, [int]$r) {
  $p = New-Object System.Drawing.Drawing2D.GraphicsPath
  $d = 2 * $r
  if ($d -gt $w) { $d = $w }
  if ($d -gt $h) { $d = $h }
  $p.AddArc($x, $y, $d, $d, 180, 90)
  $p.AddArc(($x + $w - $d), $y, $d, $d, 270, 90)
  $p.AddArc(($x + $w - $d), ($y + $h - $d), $d, $d, 0, 90)
  $p.AddArc($x, ($y + $h - $d), $d, $d, 90, 90)
  $p.CloseFigure()
  return $p
}

# emoji 在 GDI+ 里会变豆腐块, 统一剔除（保留中英日文/标点）
function Convert-ToDisplayText([string]$t) {
  if ([string]::IsNullOrEmpty($t)) { return "" }
  $sb = New-Object System.Text.StringBuilder
  for ($i = 0; $i -lt $t.Length; $i++) {
    $c = $t[$i]
    if ([char]::IsHighSurrogate($c)) { $i++; continue }
    if ([char]::IsLowSurrogate($c)) { continue }
    $code = [int]$c
    if ($code -ge 0x2600 -and $code -le 0x27BF) { continue }   # ☀★♡ 等杂项符号
    if ($code -eq 0xFE0F -or $code -eq 0x200D -or $code -eq 0x20E3) { continue }
    [void]$sb.Append($c)
  }
  $out = $sb.ToString().Trim()
  if ($out.Length -gt 60) { $out = $out.Substring(0, 59) + "…" }
  return $out
}

# 按字符贪心断行（中英混排足够用）, 最多返回 $maxLines 行
function Split-BubbleLines([string]$text, $font, [double]$maxW, [int]$maxLines = 2) {
  $lines = New-Object System.Collections.ArrayList
  # 显式换行优先(余额等多行文本): 每段内部再按宽度贪婪断行
  foreach ($para in ($text -split "`n")) {
    if ($lines.Count -ge $maxLines) { break }
    $cur = ""
    foreach ($ch in $para.ToCharArray()) {
      $try = $cur + $ch
      $w = $gfx.MeasureString($try, $font, (New-Object System.Drawing.PointF([single]0, [single]0)), $script:fmt).Width
      if ($w -gt $maxW -and $cur.Length -gt 0) {
        [void]$lines.Add($cur)
        $cur = [string]$ch
        if ($lines.Count -ge $maxLines) { break }
      } else { $cur = $try }
    }
    if ($lines.Count -lt $maxLines -and $cur.Length -gt 0) { [void]$lines.Add($cur) }
  }
  # 因行数上限被截断时补省略号
  $plain = $text -replace "`n", ""
  $consumed = (($lines -join "") -replace "`n", "").Length
  if ($consumed -lt $plain.Length -and $lines.Count -gt 0) {
    $lines[$lines.Count - 1] = $lines[$lines.Count - 1].TrimEnd() + "…"
  }
  return ,$lines
}

# 预计算气泡版式（只在气泡出现时算一次）
function New-BubbleLayout([string]$text) {
  $font = $script:bubbleFont
  $maxTextW = $VIEW_W - 30
  $lines = Split-BubbleLines $text $font $maxTextW 2
  if ($script:bubbleLineH -le 0) { $script:bubbleLineH = [double]$font.GetHeight($gfx) }
  $lineH = $script:bubbleLineH
  $textW = 0.0
  foreach ($ln in $lines) {
    $w = [double]$gfx.MeasureString($ln, $font, (New-Object System.Drawing.PointF([single]0, [single]0)), $script:fmt).Width
    if ($w -gt $textW) { $textW = $w }
  }
  $bh = [int][Math]::Ceiling($lineH * $lines.Count) + 10
  $bw = [int][Math]::Ceiling($textW) + 22
  if ($bw -lt 54) { $bw = 54 }
  if ($bw -gt ($VIEW_W - 8)) { $bw = $VIEW_W - 8 }
  if ($bh -gt ($BUBBLE_H - 10)) { $bh = $BUBBLE_H - 10 }
  return @{
    lines = $lines; font = $font; lineH = $lineH
    bw = $bw; bh = $bh
    bx = [int](($VIEW_W - $bw) / 2)
    by = $BUBBLE_H - 8 - $bh
  }
}

# 抓取气泡带区域屏幕像素并降采样模糊（每次 ~3s, 仅在无气泡/非拖动时刷新）
function Update-Backdrop {
  $script:snapshotAt = Get-Date
  try {
    $w = $VIEW_W; $h = $BUBBLE_H + 6
    $src = New-Object System.Drawing.Bitmap($w, $h, [System.Drawing.Imaging.PixelFormat]::Format32bppArgb)
    $g1 = [System.Drawing.Graphics]::FromImage($src)
    $g1.CopyFromScreen($form.Left, $form.Top, 0, 0, (New-Object System.Drawing.Size($w, $h)))
    $g1.Dispose()
    $sw = [Math]::Max(6, [int]($w / 7)); $sh = [Math]::Max(3, [int]($h / 7))
    $small = New-Object System.Drawing.Bitmap($sw, $sh, [System.Drawing.Imaging.PixelFormat]::Format32bppArgb)
    $g2 = [System.Drawing.Graphics]::FromImage($small)
    $g2.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
    $g2.DrawImage($src, 0, 0, $sw, $sh)
    $g2.Dispose()
    $out = New-Object System.Drawing.Bitmap($w, $h, [System.Drawing.Imaging.PixelFormat]::Format32bppArgb)
    $g3 = [System.Drawing.Graphics]::FromImage($out)
    $g3.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
    $g3.DrawImage($small, (New-Object System.Drawing.Rectangle(0, 0, $w, $h)))
    $g3.Dispose(); $small.Dispose(); $src.Dispose()
    if ($script:snapshot) { $script:snapshot.Dispose() }
    $script:snapshot = $out
    $script:snapshotPos = @($form.Left, $form.Top)
  } catch {
    if ($script:snapshot) { try { $script:snapshot.Dispose() } catch {} }
    $script:snapshot = $null
  }
}

function Draw-Bubble {
  if (-not $script:bubbleLayout) { return }
  $now = Get-Date
  $age = ($now - $script:bubbleShowAt).TotalSeconds
  $alpha = 1.0
  if ($age -lt 0.18) { $alpha = [Math]::Max(0.0, $age / 0.18) }
  if ($script:bubbleHideAt) {
    $remain = ($script:bubbleHideAt - $now).TotalSeconds
    if ($remain -le -0.12) { return }
    if ($remain -lt 0.28) { $alpha = [Math]::Min($alpha, [Math]::Max(0.0, $remain / 0.28)) }
  } elseif (-not $script:bubblePersist) { return }
  if ($alpha -le 0.02) { return }
  $slide = [int][Math]::Round((1.0 - [Math]::Min(1.0, [Math]::Max(0.0, $age / 0.18))) * -6.0)

  $L = $script:bubbleLayout
  $bx = $L.bx; $bw = $L.bw; $bh = $L.bh
  $by = $L.by + $slide
  if ($by -lt 3) { $by = 3 }
  $r = 10
  if ($r -gt [int]($bh / 2)) { $r = [int]($bh / 2) }
  $tailX = [int]($VIEW_W / 2)
  $tailTop = $by + $bh - 2
  $tailTip = [Math]::Min($BUBBLE_H - 2, $tailTop + 7)

  # 毛玻璃底: 仅当底图有效且窗口未移动时使用, 否则退化为高不透明度白底
  $useSnap = ($script:snapshot -ne $null) -and (-not $script:dragging) -and
             $script:snapshotPos[0] -eq $form.Left -and $script:snapshotPos[1] -eq $form.Top
  if ($useSnap) { $whiteA = [int](148 * $alpha) } else { $whiteA = [int](226 * $alpha) }

  $path  = New-RoundPath $bx $by $bw $bh $r
  $inset = New-RoundPath ($bx + 1) ($by + 1) ($bw - 2) ($bh - 2) ([Math]::Max(2, $r - 1))
  $tail = @(
    (New-Object System.Drawing.Point(($tailX - 7), $tailTop)),
    (New-Object System.Drawing.Point(($tailX + 7), $tailTop)),
    (New-Object System.Drawing.Point($tailX, $tailTip))
  )
  $tailPath = New-Object System.Drawing.Drawing2D.GraphicsPath
  $tailPath.AddPolygon($tail)
  $glass = $path.Clone()
  $glass.AddPath($tailPath, $false)

  # 柔和投影（多层冷灰, 不用纯黑）
  for ($i = 4; $i -ge 0; $i--) {
    $shPath = New-RoundPath ($bx - $i) ($by - $i + 2) ($bw + 2 * $i) ($bh + 2 * $i) ($r + $i)
    $shBrush = New-Object System.Drawing.SolidBrush([System.Drawing.Color]::FromArgb([int]((6 + $i * 2) * $alpha), 15, 23, 42))
    $gfx.FillPath($shBrush, $shPath)
    $shBrush.Dispose(); $shPath.Dispose()
  }

  # 1) 模糊底图 2) 半透明白 3) 斜向玻璃高光 4) 细噪点
  $gfx.SetClip($glass, [System.Drawing.Drawing2D.CombineMode]::Replace)
  if ($useSnap) { $gfx.DrawImage($script:snapshot, 0, 0, $VIEW_W, $script:snapshot.Height) }
  $gfx.ResetClip()

  $whiteBrush = New-Object System.Drawing.SolidBrush([System.Drawing.Color]::FromArgb($whiteA, 255, 255, 255))
  $gfx.FillPath($whiteBrush, $glass)

  $sheenRect = New-Object System.Drawing.Rectangle($bx, $by, $bw, $bh)
  $sheen = New-Object System.Drawing.Drawing2D.LinearGradientBrush($sheenRect,
    [System.Drawing.Color]::FromArgb([int](92 * $alpha), 255, 255, 255),
    [System.Drawing.Color]::FromArgb([int](12 * $alpha), 255, 255, 255),
    [System.Drawing.Drawing2D.LinearGradientMode]::ForwardDiagonal)
  $gfx.FillPath($sheen, $path)

  if ($script:noiseTile) {
    $tex = New-Object System.Drawing.TextureBrush($script:noiseTile, [System.Drawing.Drawing2D.WrapMode]::Tile)
    $gfx.FillPath($tex, $glass)
    $tex.Dispose()
  }

  # 边框: 外侧极淡冷灰描边 + 内侧 1px 白色高光
  $edgePen = New-Object System.Drawing.Pen([System.Drawing.Color]::FromArgb([int](46 * $alpha), 15, 23, 42), 1)
  $gfx.DrawPath($edgePen, $glass)
  $hiPen = New-Object System.Drawing.Pen([System.Drawing.Color]::FromArgb([int](175 * $alpha), 255, 255, 255), 1)
  $gfx.DrawPath($hiPen, $inset)

  # 尾巴（重绘玻璃面 + 两条斜边）
  $tailBrush = New-Object System.Drawing.SolidBrush([System.Drawing.Color]::FromArgb($whiteA, 255, 255, 255))
  $gfx.FillPolygon($tailBrush, $tail)
  $tailPen = New-Object System.Drawing.Pen([System.Drawing.Color]::FromArgb([int](46 * $alpha), 15, 23, 42), 1)
  $gfx.DrawLine($tailPen, $tail[0], $tail[2])
  $gfx.DrawLine($tailPen, $tail[1], $tail[2])

  # 状态色小竖条（保留状态辨识, 不抢白色主调; 报错时加粗提亮 -> 红色警示）
  $isFailed = ($script:cur -eq "failed")
  $barW = if ($isFailed) { 5 } else { 3 }
  $barAlpha = if ($isFailed) { 255 } else { 200 }
  $barH = [Math]::Max(6, $bh - 18)
  $barPath = New-RoundPath ($bx + 6) ([int]($by + ($bh - $barH) / 2)) $barW $barH 2
  $barBrush = New-Object System.Drawing.SolidBrush([System.Drawing.Color]::FromArgb([int]($barAlpha * $alpha), $script:accent.R, $script:accent.G, $script:accent.B))
  $gfx.FillPath($barBrush, $barPath)

  # 文本: 近黑 + 1px 白色描影（浅色玻璃上的清晰度）
  $textBrush = New-Object System.Drawing.SolidBrush([System.Drawing.Color]::FromArgb([int](246 * $alpha), 28, 30, 36))
  $shBrush = New-Object System.Drawing.SolidBrush([System.Drawing.Color]::FromArgb([int](150 * $alpha), 255, 255, 255))
  $ty = [double]($by + 5)
  foreach ($ln in $L.lines) {
    $r1 = New-Object System.Drawing.RectangleF([single]0, [single]($ty + 1), [single]$VIEW_W, [single]$L.lineH)
    $gfx.DrawString($ln, $L.font, $shBrush, $r1, $script:fmt)
    $r2 = New-Object System.Drawing.RectangleF([single]0, [single]$ty, [single]$VIEW_W, [single]$L.lineH)
    $gfx.DrawString($ln, $L.font, $textBrush, $r2, $script:fmt)
    $ty += $L.lineH
  }

  foreach ($o in @($path, $inset, $tailPath, $glass, $whiteBrush, $sheen, $edgePen, $hiPen, $tailBrush, $tailPen, $barPath, $barBrush, $textBrush, $shBrush)) {
    try { $o.Dispose() } catch {}
  }
}

$form.add_Shown({
  $hwnd = $form.Handle
  $ex = [LayeredWin]::GetWindowLong($hwnd, -20) -bor 0x80000
  [LayeredWin]::SetWindowLong($hwnd, -20, $ex) | Out-Null
  $script:hwnd = $hwnd
  Log "分层窗口就绪 hwnd=$hwnd 视口=${VIEW_W}x${VIEW_H} 等比缩放=$fitScale"
  Log "窗口位置: L=$($form.Left) T=$($form.Top) 中心=($($form.Left + [int]($VIEW_W / 2)),$($form.Top + $BUBBLE_H + [int]($PET_H / 2)))"
})

$frames = @{}
Load-Skin $wantSkin | Out-Null

function Render-Frame {
  param($frame)
  if ($script:closing) { return }
  $gfx.Clear([System.Drawing.Color]::Transparent)
  if ($frame) {
    $now = Get-Date
    $xoff = 0.0
    if ($script:dragging -and $script:dragDir -eq "lift") { $xoff = [Math]::Floor([Math]::Sin($script:idx * 0.9) * 6) }
    elseif ($now -lt $script:shakeUntil) {
      # failed: 摇头/抖动, 0.9s 内衰减
      $remain = ($script:shakeUntil - $now).TotalSeconds
      $amp = [Math]::Min(1.0, $remain / 0.9) * 7.0
      $xoff += [Math]::Round([Math]::Sin($remain * 42.0) * $amp)
    }
    $gfx.DrawImage($frame, ($DRAW_X + [int]$xoff), $DRAW_Y, $DRAW_W, $DRAW_H)
  }
  if ($script:bubbleText -and $script:bubbleLayout) {
    if (-not $script:bubbleHideAt -or (Get-Date) -lt $script:bubbleHideAt.AddMilliseconds(150)) {
      try { Draw-Bubble } catch { Log "气泡绘制异常: $_" }
    }
  }
  $screenDc = [LayeredWin]::GetDC([IntPtr]::Zero)
  $memDc = [LayeredWin]::CreateCompatibleDC($screenDc)
  try {
    $hbmp = $bmp.GetHbitmap([System.Drawing.Color]::FromArgb(0))
    $old = [LayeredWin]::SelectObject($memDc, $hbmp)
    $dst = New-Object PT ($form.Left), ($form.Top)
    $src = New-Object PT 0, 0
    $szw = New-Object SZ $VIEW_W, $VIEW_H
    $blend = New-Object BLEND
    $blend.BlendOp = 0; $blend.BlendFlags = 0; $blend.SourceConstantAlpha = 255; $blend.AlphaFormat = 1
    [LayeredWin]::UpdateLayeredWindow($form.Handle, $screenDc, [ref]$dst, [ref]$szw, $memDc, [ref]$src, 0, [ref]$blend, 2) | Out-Null
    [LayeredWin]::SelectObject($memDc, $old) | Out-Null
    [LayeredWin]::DeleteObject($hbmp) | Out-Null
  } finally {
    [LayeredWin]::DeleteDC($memDc) | Out-Null
    [LayeredWin]::ReleaseDC([IntPtr]::Zero, $screenDc) | Out-Null
  }
}

$form.add_Move({ if ($script:hwnd) { Render-Frame $script:curFrame } })

# ---- 状态机 ----
$script:cur = "idle"; $script:idx = 0; $script:frameAcc = 0.0
$script:stateStart = Get-Date; $script:lastPoll = @{}
$script:lastMsg = ""; $script:stateTs = $null
$script:evOwnerUntil = [DateTime]::MinValue
$script:lastEvSeq = [long]-1
$script:bubbleText = ""; $script:bubbleLayout = $null
$script:bubblePersist = $false
$script:bubbleShowAt = Get-Date; $script:bubbleHideAt = $null
$script:curFrame = $null
$script:dragging = $false
$script:dragDir = "lift"
$script:closing = $false
# v1.2.0 新增状态: 注视 / 抖动（v1.2.2 已移除休眠）
$script:gazing = $false; $script:gazeIdx = -1; $script:lastGazeLog = [DateTime]::MinValue
$script:shakeUntil = [DateTime]::MinValue

function Show-Bubble([string]$text, [double]$seconds = 3.0) {
  $t = Convert-ToDisplayText $text
  if ([string]::IsNullOrEmpty($t)) {
    $script:bubbleText = ""; $script:bubbleLayout = $null; $script:bubbleHideAt = $null; $script:bubblePersist = $false
    return
  }
  $script:bubbleText = $t
  try { $script:bubbleLayout = New-BubbleLayout $t }
  catch { Log "气泡版式异常: $_"; $script:bubbleLayout = $null; $script:bubbleText = "" }
  $script:bubbleShowAt = Get-Date
  if ($seconds -le 0) {
    # 持久气泡（等待确认 / 失败）：保持到状态改变或用户处理
    $script:bubbleHideAt = $null; $script:bubblePersist = $true
  } else {
    $script:bubbleHideAt = (Get-Date).AddSeconds($seconds); $script:bubblePersist = $false
  }
}

# ---- v1.3.0 左键单击: 查余额 ----
function Invoke-BalanceClick {
  if (-not (Get-Command Start-BalanceQuery -ErrorAction SilentlyContinue)) {
    Set-PetState "waving" "余额模块缺失，重新安装一次吧"
    return
  }
  Sync-BalanceConfig
  $msg = "查询出错，看 pet.log"
  try { $msg = Start-BalanceQuery }
  catch { Log "余额查询异常: $_" }
  Set-PetState "waving" $msg
  Log "点击查余额 -> $($msg -replace "`n", ' | ')"
}

# 右键菜单: 打开余额配置(缺文件时从模板生成)
function Open-BalanceConfig {
  $path = if ($BalanceConfig) { $BalanceConfig } else { Join-Path $StateDir "balance.json" }
  try {
    if (-not (Test-Path $path)) {
      $tpl = Join-Path $PSScriptRoot "balance.example.json"
      if (Test-Path $tpl) { Copy-Item $tpl $path -Force }
      else {
        $dir = Split-Path $path -Parent
        if ($dir -and -not (Test-Path $dir)) { New-Item -ItemType Directory -Path $dir -Force | Out-Null }
        [System.IO.File]::WriteAllText($path, '{' + [Environment]::NewLine + '  "providers": []' + [Environment]::NewLine + '}', [System.Text.Encoding]::UTF8)
      }
      Log "已生成余额配置模板: $path"
    }
    Start-Process notepad.exe $path
  } catch { Log "打开余额配置失败: $_" }
}

function Set-PetState([string]$name, [string]$msg) {
  if (-not $frames.ContainsKey($name) -or $frames[$name].Count -eq 0) {
    if ($frames.ContainsKey("idle")) { $name = "idle" } else { return }
  }
  $script:cur = $name; $script:idx = 0; $script:frameAcc = 0.0; $script:stateStart = Get-Date
  $script:stateTs = $null
  $script:curFrame = $frames[$name][0]
  $script:gazing = $false; $script:gazeIdx = -1
  if ($name -eq "failed") { $script:shakeUntil = (Get-Date).AddMilliseconds(900); Log "报错 -> 摇头抖动 0.9s" }   # 报错: 摇头抖动
  if ($script:accentMap.ContainsKey($name)) { $script:accent = $script:accentMap[$name] }
  $bubbleTxt = if (-not [string]::IsNullOrEmpty($msg)) { $msg } elseif ($cfg.Contains($name)) { $cfg[$name].bubble } else { "" }
  if ($bubbleTxt) {
    if ($name -eq "waiting" -or $name -eq "failed") { Show-Bubble $bubbleTxt 0 }
    else { Show-Bubble $bubbleTxt }
  }
  Render-Frame $script:curFrame
  Log "state -> $name"
}

function Switch-Skin([string]$name) {
  if (-not $script:skins.Contains($name)) { Log "未知皮肤: $name"; return }
  Load-Skin $name | Out-Null
  try { @{ skin = $name } | ConvertTo-Json | Set-Content -Path $skinCfg -Encoding UTF8 } catch {}
  if ($script:frames.ContainsKey($script:cur)) {
    $script:curFrame = $script:frames[$script:cur][0]
    $script:idx = 0; $script:frameAcc = 0.0; $script:stateStart = Get-Date
  }
  if ($script:accentMap.ContainsKey($script:cur)) { $script:accent = $script:accentMap[$script:cur] }
  Render-Frame $script:curFrame
  Show-Bubble "换装完成，我是$(if ($script:skinMeta[$name]) { $script:skinMeta[$name] } else { $name })"
}

# 资源热重载: 重新读 pet.config.json + 当前皮肤帧（换帧/改配置不用重启桌宠）
function Invoke-PetReload {
  $script:cfgStamp = $null
  Sync-PetConfig
  try {
    Load-Skin $script:curSkin | Out-Null
    if (-not $frames.ContainsKey($script:cur) -or $frames[$script:cur].Count -eq 0) { $script:cur = "idle" }
    if ($frames.ContainsKey($script:cur) -and $frames[$script:cur].Count -gt 0) {
      $script:idx = 0; $script:frameAcc = 0.0; $script:stateStart = Get-Date
      $script:curFrame = $frames[$script:cur][0]
      Render-Frame $script:curFrame
    }
    Log "资源热重载完成 (配置 + 皮肤 $($script:curSkin))"
  } catch { Log "资源热重载失败: $_" }
}

# ---- 命令文件 pet.events.jsonl: 追加 JSON 行，逐条处理 ----
# 启动时从当前文件末尾开始，避免重启后重放历史指令
$script:evOffset = 0
if (Test-Path $eventsFile) { try { $script:evOffset = [long](Get-Item $eventsFile).Length } catch {} }
function Read-PetEvents {
  $out = @()
  try {
    if (-not (Test-Path $eventsFile)) { return $out }
    $fi = Get-Item $eventsFile
    if ($fi.Length -lt $script:evOffset) { $script:evOffset = 0 }
    if ($fi.Length -eq $script:evOffset) { return $out }
    $fs = [System.IO.File]::Open($eventsFile, "Open", "Read", "ReadWrite")
    try {
      [void]$fs.Seek($script:evOffset, "Begin")
      $len = [int]($fs.Length - $script:evOffset)
      $buf = New-Object byte[] $len
      [void]$fs.Read($buf, 0, $len)
    } finally { $fs.Dispose() }
    $text = [System.Text.Encoding]::UTF8.GetString($buf)
    $lastNl = $text.LastIndexOf("`n")
    if ($lastNl -lt 0) { return $out }
    $consumed = $text.Substring(0, $lastNl + 1)
    $script:evOffset += [System.Text.Encoding]::UTF8.GetByteCount($consumed)
    foreach ($line in ($consumed -split "`r?`n")) {
      if ($line.Trim() -eq "") { continue }
      try { $out += ($line | ConvertFrom-Json) } catch { Log "事件解析失败: $line" }
    }
  } catch { Log "事件读取失败: $_" }
  return $out
}

function Invoke-PetEvent($ev) {
  $cmd = [string]$ev.cmd
  if ($null -ne $ev.seq) {
    $seqVal = [long]-1
    if ([long]::TryParse([string]$ev.seq, [ref]$seqVal)) {
      if ($seqVal -lt $script:lastEvSeq) { return }
      $script:lastEvSeq = $seqVal
    }
  }
  switch ($cmd) {
    "state" {
      $st = [string]$ev.state
      $msg = if ($null -ne $ev.msg) { [string]$ev.msg } else { "" }
      $persist = ($st -eq "waiting" -or $st -eq "failed" -or $ev.persistent -eq $true)
      if ($frames.ContainsKey($st) -and $frames[$st].Count -gt 0) {
        if ($st -ne $script:cur) { Set-PetState $st $msg }
        elseif ($msg -and $msg -ne $script:lastMsg) {
          if ($persist) { Show-Bubble $msg 0 } else { Show-Bubble $msg }
        }
        if ($ev.authoritative -eq $true) { $script:evOwnerUntil = (Get-Date).AddSeconds(6) }
      } else { Log "事件状态未知: $st" }
      if ($null -ne $ev.ts) {
        $tsMs = 0; [void][long]::TryParse([string]$ev.ts, [ref]$tsMs)
        if ($tsMs -gt 0) { $script:stateTs = [DateTimeOffset]::FromUnixTimeMilliseconds($tsMs).LocalDateTime }
      }
    }
    "bubble" {
      $secs = if ($null -ne $ev.secs) { [double]$ev.secs } else { 4.0 }
      Show-Bubble ([string]$ev.msg) $secs
    }
    "skin" { Switch-Skin ([string]$ev.skin) }
    "reload" { Invoke-PetReload }
    "config" { $script:cfgStamp = $null; Sync-PetConfig }
    default { Log "未知事件 cmd=$cmd" }
  }
}

function Close-Pet([string]$reason) {
  if ($script:closing) { return }
  $script:closing = $true
  Log "退出信号: $reason"
  try { $form.Close() } catch {}
}

# ---- 动画主循环（拖拽状态优先）----
$animTimer = New-Object System.Windows.Forms.Timer
$animTimer.Interval = 100
$animTimer.add_Tick({
  if ($script:closing) { return }
  $srcCfg = if ($script:dragging) { $dragCfg[$script:dragDir] } else { $cfg[$script:cur] }
  if (-not $script:dragging -and $srcCfg -and $srcCfg.hold -gt 0) {
    $elapsed = ((Get-Date) - $script:stateStart).TotalSeconds
    if ($elapsed -ge $srcCfg.hold) { Set-PetState "idle" ""; return }
  }
  # 注视中: 画面交给 gazeTimer, 保持注视帧不被动画覆盖
  if ($script:gazing -and -not $script:dragging) { return }
  if ($srcCfg) {
    $interval = 1000.0 / [double]$srcCfg.fps
    $script:frameAcc += 100.0
    $list = if ($script:dragging) { $frames[$srcCfg.dir] } else { $frames[$script:cur] }
    if ($list -and $list.Count -gt 1) {
      while ($script:frameAcc -ge $interval) {
        $script:frameAcc -= $interval
        $n = $list.Count
        if (-not $script:dragging -and $srcCfg.pingpong) {
          $cycle = 2 * ($n - 1)
          $script:idx = ($script:idx + 1) % $cycle
          $frame = if ($script:idx -lt $n) { $script:idx } else { $cycle - $script:idx }
        } else {
          $script:idx = ($script:idx + 1) % $n
          $frame = $script:idx
        }
        $script:curFrame = $list[$frame]
        Render-Frame $script:curFrame
      }
    }
  }
})
$animTimer.Start()

# ---- 16向注视: 鼠标在半径内时, 按屏幕方向选帧 (000=上/090=右/180=下/270=左) ----
$gazeTimer = New-Object System.Windows.Forms.Timer
$gazeTimer.Interval = 120
$gazeTimer.add_Tick({
  if ($script:closing -or $script:dragging) { return }
  if ($GazeRadius -le 0 -or -not $script:lookFrames) { return }
  # 只在休息类状态跟随鼠标（干活/报错时保持状态动画）
  $resting = ($script:cur -eq "idle") -or ($script:cur -eq "waiting")
  if (-not $resting) {
    if ($script:gazing) { $script:gazing = $false; $script:gazeIdx = -1; if ($script:curFrame) { Render-Frame $script:curFrame } }
    return
  }
  $mp = $null
  if ($GazePoint) {
    $parts = $GazePoint -split ','
    if ($parts.Count -ne 2) { return }
    $mx = 0; $my = 0
    if (-not [int]::TryParse($parts[0].Trim(), [ref]$mx)) { return }
    if (-not [int]::TryParse($parts[1].Trim(), [ref]$my)) { return }
  } else {
    $mp = [System.Windows.Forms.Cursor]::Position
    $mx = $mp.X; $my = $mp.Y
  }
  $cx = $form.Left + [int]($VIEW_W / 2)
  $cy = $form.Top + $BUBBLE_H + [int]($PET_H / 2)
  $dx = [double]($mx - $cx); $dy = [double]($my - $cy)
  if (($dx * $dx + $dy * $dy) -gt ([double]$GazeRadius * $GazeRadius)) {
    if ($script:gazing) { $script:gazing = $false; $script:gazeIdx = -1; if ($script:curFrame) { Render-Frame $script:curFrame } }
    return
  }
  $ang = [Math]::Atan2($dx, -$dy) * 180.0 / [Math]::PI      # 0° = 屏幕正上方, 顺时针增大
  if ($ang -lt 0) { $ang += 360.0 }
  $n = $script:lookFrames.Count
  $idx = [int][Math]::Round($ang / (360.0 / $n)) % $n
  if ($idx -ne $script:gazeIdx -or -not $script:gazing) {
    $script:gazeIdx = $idx; $script:gazing = $true
    Render-Frame $script:lookFrames[$idx]
    if (((Get-Date) - $script:lastGazeLog).TotalSeconds -gt 1.0) {
      $script:lastGazeLog = Get-Date
      Log ("注视 -> {0:N0}° (帧 {1})" -f ($idx * (360.0 / $n)), $idx)
    }
  }
})
$gazeTimer.Start()

# ---- 气泡补帧/淡出（30fps, 仅气泡存活时工作）----
$bubbleTimer = New-Object System.Windows.Forms.Timer
$bubbleTimer.Interval = 33
$bubbleTimer.add_Tick({
  if ($script:closing) { return }
  if ($script:bubbleText) {
    if ($script:bubbleHideAt -and (Get-Date) -gt $script:bubbleHideAt.AddMilliseconds(160)) {
      $script:bubbleText = ""; $script:bubbleLayout = $null; $script:bubbleHideAt = $null; $script:bubblePersist = $false
      Render-Frame $script:curFrame
    } elseif ($script:bubblePersist) {
      # 持久气泡：淡入完成后交给动画定时器按状态帧率重绘，避免 30fps 空转
      if (((Get-Date) - $script:bubbleShowAt).TotalSeconds -le 0.35) { Render-Frame $script:curFrame }
    } else {
      Render-Frame $script:curFrame
    }
    return
  }
  # 空闲无气泡: 刷新毛玻璃底图（窗口移动过 或 超过 3s 过期; 拖动中跳过）
  if ($script:dragging) { return }
  $moved = ($script:snapshot -ne $null) -and ($script:snapshotPos[0] -ne $form.Left -or $script:snapshotPos[1] -ne $form.Top)
  $stale = ((Get-Date) - $script:snapshotAt).TotalSeconds -gt 3.0
  if ($moved -or $stale) { Update-Backdrop }
})
$bubbleTimer.Start()

# ---- v1.3.0 余额查询轮询 (200ms, 只在有查询在飞时干活) ----
$balTimer = New-Object System.Windows.Forms.Timer
$balTimer.Interval = 200
$balTimer.add_Tick({
  if ($script:closing) { return }
  try {
    $text = Update-Balance
    if ($text) { Show-Bubble $text 4.5 }
  } catch { Log "余额轮询异常: $_" }
})
$balTimer.Start()

# ---- 轮询 state.json (pi 扩展写入; 新路径 + 旧 D:\pi-pet 兼容, 取 ts 较新者) ----
$pollTimer = New-Object System.Windows.Forms.Timer
$pollTimer.Interval = 400
$pollTimer.add_Tick({
  if ($script:closing) { return }
  try {
    $changed = @()
    foreach ($f in @($stateFile, $legacyState)) {
      if (-not $f -or -not (Test-Path $f)) { continue }
      try {
        $raw = [System.IO.File]::ReadAllText($f, [System.Text.Encoding]::UTF8)
        if ($script:lastPoll[$f] -eq $raw) { continue }
        $j = $raw | ConvertFrom-Json
        if (-not $j.state) { continue }
        $script:lastPoll[$f] = $raw
        $changed += @{ j = $j; f = $f }
      } catch {}
    }
    if ($changed.Count -gt 0 -and (Get-Date) -ge $script:evOwnerUntil) {
      $best = $changed | Sort-Object { [long]$_.j.ts } -Descending | Select-Object -First 1
      $j = $best.j
      $st = [string]$j.state
      $msg = if ($null -ne $j.msg) { [string]$j.msg } else { "" }
      $tsMs = 0; [void][long]::TryParse([string]$j.ts, [ref]$tsMs)
      if ($st -ne $script:cur) {
        Set-PetState $st $msg
      } elseif ($msg -and $msg -ne $script:lastMsg) {
        Show-Bubble $msg
      }
      $script:lastMsg = $msg
      if ($tsMs -gt 0) { $script:stateTs = [DateTimeOffset]::FromUnixTimeMilliseconds($tsMs).LocalDateTime }
    }
    foreach ($ev in @(Read-PetEvents)) { try { Invoke-PetEvent $ev } catch { Log "事件执行失败: $_" } }
    # 兜底: 活动状态超过 ttl 没有新状态/心跳就回待机
    if ($script:stateTs -and $script:stateTtl -gt 0 -and $script:cur -notin @("idle","waiting","failed","waving","jumping")) {
      $age = ((Get-Date) - $script:stateTs).TotalSeconds
      if ($age -gt $script:stateTtl) {
        Log ("state TTL 过期 ({0:N1}s) -> idle" -f $age)
        Set-PetState "idle" ""
      }
    }
  } catch { Log "轮询错误: $_" }
})
$pollTimer.Start()

# ---- 动画配置热重载 (每秒比对 pet.config.json mtime) ----
$cfgTimer = New-Object System.Windows.Forms.Timer
$cfgTimer.Interval = 1000
$cfgTimer.add_Tick({ if (-not $script:closing) { Sync-PetConfig } })
$cfgTimer.Start()

# ---- 生命周期看门狗: 父进程(launch.ps1)退出 或 quit.flag 出现 -> 关闭 ----
$script:parentProc = $null
$script:parentGone = $false
if ($ParentPid -gt 0) {
  try { $script:parentProc = [System.Diagnostics.Process]::GetProcessById($ParentPid) }
  catch { $script:parentGone = $true }
  Log "父进程监控: PID=$ParentPid"
}
$watchTimer = New-Object System.Windows.Forms.Timer
$watchTimer.Interval = 1000
$watchTimer.add_Tick({
  if ($script:closing) { return }
  if ($script:parentGone) { Close-Pet "启动器已不存在"; return }
  if ($script:parentProc) {
    try { if ($script:parentProc.HasExited) { Close-Pet "启动器已退出"; return } }
    catch { Close-Pet "启动器已退出"; return }
  }
  if (Test-Path $QuitFile) { Close-Pet "收到退出标记"; return }
})
$watchTimer.Start()

# ---- 交互: 左键拖拽=拎起动画, 单击=查大模型余额, 双击=随机换肤, 右键=菜单 ----
$script:dragOn = $false; $script:dragOff = @(0,0)
$script:clickPending = $false; $script:lastClickAt = $null; $script:clickTimer = $null
$form.add_MouseDown({
  param($s, $e)
  if ($e.Button -eq [System.Windows.Forms.MouseButtons]::Left) {
    # 新按下 → 取消待发的单击打招呼（可能正在双击）
    $script:clickPending = $false
    if ($script:clickTimer) { $script:clickTimer.Stop() }
    $script:dragOn = $true; $script:dragOff = @($e.X, $e.Y)
    $script:dragging = $true
    $script:dragDir = "lift"; $script:lastFormLeft = $form.Left
    $script:accent = [System.Drawing.Color]::FromArgb(255, 244, 114, 182)
    Show-Bubble $dragCfg.lift.bubble
  }
})
$form.add_MouseMove({
  param($s, $e)
  if ($script:dragOn) {
    $form.Location = New-Object System.Drawing.Point(
      ($form.Left + $e.X - $script:dragOff[0]),
      ($form.Top + $e.Y - $script:dragOff[1]))
    # 拖拽方向识别: 用窗体移动方向(鼠标相对窗口坐标在拖动中不稳定)
    $dx = $form.Left - $script:lastFormLeft
    if ($dx -le -2) { $script:dragDir = "left" }
    elseif ($dx -ge 2) { $script:dragDir = "right" }
    $script:lastFormLeft = $form.Left
  }
})
$form.add_MouseUp({
  param($s, $e)
  if ($e.Button -eq [System.Windows.Forms.MouseButtons]::Left) {
    $moved = 0
    if ($script:dragOn) {
      $moved = [Math]::Abs($e.X - $script:dragOff[0]) + [Math]::Abs($e.Y - $script:dragOff[1])
    }
    $script:dragOn = $false; $script:dragging = $false; $script:dragDir = "lift"
    $script:idx = 0; $script:stateStart = Get-Date
    if ($script:frames[$script:cur]) { $script:curFrame = $frames[$script:cur][0] }
    if ($script:accentMap.ContainsKey($script:cur)) { $script:accent = $script:accentMap[$script:cur] }
    if ($moved -lt 5) {
      # 单击 vs 双击：单击延迟 400ms 确认；双击直接随机换肤
      $now = Get-Date
      $gap = 10000.0
      if ($script:lastClickAt) { $gap = ($now - $script:lastClickAt).TotalMilliseconds }
      $script:lastClickAt = $now
      if ($gap -lt 400) {
        $script:clickPending = $false
        if ($script:clickTimer) { $script:clickTimer.Stop() }
        $others = @($script:skins | Where-Object { $_ -ne $script:curSkin })
        if ($others.Count -gt 0) {
          Switch-Skin ($others | Get-Random)
          Log "双击随机换肤 -> $script:curSkin"
        }
      } else {
        $script:clickPending = $true
        if (-not $script:clickTimer) {
          $script:clickTimer = New-Object System.Windows.Forms.Timer
          $script:clickTimer.Interval = 400
          $script:clickTimer.add_Tick({
            $script:clickTimer.Stop()
            if ($script:clickPending) {
              $script:clickPending = $false
              Invoke-BalanceClick          # v1.3.0: 单击 -> 查大模型余额
            }
          })
        }
        $script:clickTimer.Start()
      }
    } else { Render-Frame $script:curFrame }
  } elseif ($e.Button -eq [System.Windows.Forms.MouseButtons]::Right) {
    $menu = New-Object System.Windows.Forms.ContextMenuStrip
    foreach ($k in $cfg.Keys) {
      $mi = $menu.Items.Add($k)
      $mi.add_Click({ param($s2,$e2) Set-PetState ($s2.Text -replace '^&','') "" })
    }
    $menu.Items.Add("-") | Out-Null
    # v1.3.0: 余额菜单
    $miBal = $menu.Items.Add("查询余额")
    $miBal.add_Click({ param($s2,$e2) Invoke-BalanceClick })
    $miCfg = $menu.Items.Add("余额配置…")
    $miCfg.add_Click({ param($s2,$e2) Open-BalanceConfig })
    $menu.Items.Add("-") | Out-Null
    # 换皮肤子菜单
    $skinMenu = $menu.Items.Add("换皮肤 ✦")
    foreach ($n in $script:skins) {
      $disp = $script:skinMeta[$n]
      if (-not $disp) { $disp = $n }
      $label = if ($n -eq $script:curSkin) { "✓ $disp" } else { $disp }
      $mi = $skinMenu.DropDownItems.Add($label)
      $mi.Tag = $n                    # 目录名（真实皮肤 id），点击时经 Tag 传给 Switch-Skin
      $mi.add_Click({ param($s2,$e2) Switch-Skin ([string]$s2.Tag) })
    }
    $menu.Items.Add("-") | Out-Null
    $quit = $menu.Items.Add("退出")
    $quit.add_Click({ Close-Pet "菜单退出" })
    $menu.Show($form, $e.Location)
  }
})

$form.add_KeyDown({ param($s,$e) if ($e.KeyCode -eq "Escape") { Close-Pet "Esc" } })
$form.KeyPreview = $true
$form.add_FormClosed({
  $script:closing = $true
  Log "客户端退出"
  # 收掉退出标记: 标记是壳/启动器写的, 但清理得由自己负责,
  # 否则残留的标记会让下一次启动的桌宠开屏就退
  if ($QuitFile) { try { Remove-Item $QuitFile -Force -ErrorAction SilentlyContinue } catch {} }
  try { $gfx.Dispose(); $bmp.Dispose() } catch {}
  try { $script:bubbleFont.Dispose() } catch {}
})

# ---- 启动 ----
Log "启动 pet 客户端 v1.3.4 (ParentPid=$ParentPid, 注视半径=${GazeRadius}px)"
if ($script:balReady) { Log "余额查询: 就绪 ($($script:balProviders.Count) 个供应商) 配置=$script:balConfigPath" }
else { Log "余额查询: 未配置 -> 期望 $((Join-Path $StateDir 'balance.json')) (点宠物会提示)" }
# 先抓一张窗口下方底图（此刻桌宠尚未显示, 抓到的就是纯桌面）,
# 否则 pi 干活期间气泡几乎不断, 等不到空闲刷新窗口
Update-Backdrop
Set-PetState "idle" ""
[System.Windows.Forms.Application]::Run($form)
