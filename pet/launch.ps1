# ============================================================
#  pi-pet 启动器 v1.3.2
#  单窗口启动链: 桌宠 -> Ubuntu(WSL) -> pi 智能体
#
#  双击 D:\桌面图标\pi-pet桌宠.lnk 后, 在同一个可见 PowerShell 窗口里:
#    [1/3] 拉起桌宠客户端（同控制台静默子进程, 不额外弹窗）
#    [2/3] 启动 Ubuntu 虚拟机（wsl -d Ubuntu 冷启动预热）
#    [3/3] 前台启动 pi 智能体（直接在本窗口交互）
#  pi 退出 / 用户关窗 -> 桌宠同步退出, 不留孤儿进程
#
#  用法: powershell -NoProfile -ExecutionPolicy Bypass -File D:\pi-pet\launch.ps1
# ============================================================
param(
  [string]$Distro   = 'Ubuntu',
  [string]$PiCmd    = 'cd ~ && exec pi',
  [string]$StateDir = 'D:\pi-pet',
  [switch]$DryRun
)

$ErrorActionPreference = 'Continue'
try { [Console]::OutputEncoding = [System.Text.Encoding]::UTF8 } catch {}
try { $OutputEncoding = [System.Text.Encoding]::UTF8 } catch {}

$petFile   = Join-Path $StateDir 'pet.ps1'
$quitFile  = Join-Path $StateDir 'quit.flag'
$logFile   = Join-Path $StateDir 'launch.log'
$VERSION   = '1.3.2'
$script:petProc = $null

function Log([string]$m) {
  try { [System.IO.File]::AppendAllText($logFile, ("[{0}] {1}{2}" -f (Get-Date -Format 'HH:mm:ss'), $m, [Environment]::NewLine), [System.Text.Encoding]::UTF8) } catch {}
}
function Say([string]$t, [string]$c = 'Gray') { Write-Host $t -ForegroundColor $c }
function Step([string]$n, [string]$t, [string]$c = 'White') {
  Write-Host "   [$n] " -NoNewline -ForegroundColor DarkCyan
  Write-Host $t -ForegroundColor $c
}
function Ok([string]$t)   { Write-Host '   [ok] ' -NoNewline -ForegroundColor Green;    Write-Host $t -ForegroundColor Gray }
function Warn([string]$t) { Write-Host '   [!!] ' -NoNewline -ForegroundColor Yellow;   Write-Host $t -ForegroundColor Yellow }
function Fail([string]$t) { Write-Host '   [xx] ' -NoNewline -ForegroundColor Red;      Write-Host $t -ForegroundColor Red }

function Get-PetProcesses {
  # 只收自己这个（standalone / 该 StateDir）的桌宠，别误杀 pi-desktop 的正式/测试桌宠
  @(Get-CimInstance Win32_Process -Filter "Name='powershell.exe'" -ErrorAction SilentlyContinue |
    Where-Object {
      $cl = $_.CommandLine
      if (-not $cl -or $cl -notmatch 'pet\.ps1') { return $false }
      if ($cl -match '-InstanceId\s+["'']?standalone') { return $true }
      if ($cl -match '-StateDir\s+') { return $cl.Contains($StateDir) }
      return $false
    })
}

function Stop-OldPet {
  foreach ($p in Get-PetProcesses) {
    try { Stop-Process -Id $p.ProcessId -Force -ErrorAction SilentlyContinue; Log "关闭残留桌宠 PID=$($p.ProcessId)" } catch {}
  }
}

function Start-Pet {
  if (-not (Test-Path $petFile)) { Fail "找不到桌宠脚本: $petFile"; return $false }
  Remove-Item $quitFile -Force -ErrorAction SilentlyContinue
  # -NoNewWindow: 与启动器共用同一个控制台（不会再弹一个 PowerShell/终端窗口）
  $petArgs = @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', $petFile,
               '-StateDir', $StateDir, '-InstanceId', 'standalone',
               '-ParentPid', "$PID", '-QuitFile', $quitFile)
  $script:petProc = Start-Process -FilePath 'powershell.exe' -ArgumentList $petArgs -NoNewWindow -PassThru
  Start-Sleep -Milliseconds 800
  if ($script:petProc.HasExited) { Fail "桌宠启动失败（退出码 $($script:petProc.ExitCode)）"; return $false }
  return $true
}

function Stop-Pet {
  if ($script:petProc -and -not $script:petProc.HasExited) {
    try { [System.IO.File]::WriteAllText($quitFile, 'quit') } catch {}
    $waited = 0
    while (-not $script:petProc.HasExited -and $waited -lt 4000) { Start-Sleep -Milliseconds 100; $waited += 100 }
    if (-not $script:petProc.HasExited) {
      Stop-Process -Id $script:petProc.Id -Force -ErrorAction SilentlyContinue
      Log '桌宠未响应退出标记, 已强制结束'
    } else {
      Log "桌宠已退出 (等待 ${waited}ms)"
    }
  }
  # 兜底: 清理任何残留的 pet.ps1 进程
  foreach ($p in Get-PetProcesses) {
    try { Stop-Process -Id $p.ProcessId -Force -ErrorAction SilentlyContinue } catch {}
  }
  Remove-Item $quitFile -Force -ErrorAction SilentlyContinue
}

# ---- 单实例: 桌宠是单例, 重复双击直接提示退出 ----
$mutex = New-Object System.Threading.Mutex($false, 'Local\pi-pet-launcher')
if (-not $mutex.WaitOne(0)) {
  Write-Host ''
  Warn 'pi-pet 已经在运行中（桌宠为单例），本窗口将自动关闭'
  Start-Sleep -Seconds 2
  exit 0
}

try { $host.UI.RawUI.WindowTitle = "pi-pet v$VERSION  ·  桌宠 + Ubuntu + pi" } catch {}
Log "===== 启动 v$VERSION (PID=$PID) ====="

Write-Host ''
Write-Host "   pi-pet v$VERSION" -NoNewline -ForegroundColor Cyan
Write-Host '  ·  桌宠 + Ubuntu + pi 智能体' -ForegroundColor DarkGray
Write-Host '   ──────────────────────────────────────────' -ForegroundColor DarkCyan
Write-Host ''

# ---- [1/3] 桌宠 ----
Step '1/3' '启动桌宠客户端 …' 'Gray'
Stop-OldPet
if (Start-Pet) {
  Ok "桌宠已就绪（PID $($script:petProc.Id)，随本窗口关闭）"
  Log "桌宠已启动 PID=$($script:petProc.Id)"
} else {
  Warn '桌宠不可用，继续启动 Ubuntu / pi'
}

# ---- [2/3] Ubuntu 虚拟机 ----
Write-Host ''
Step '2/3' '启动 Ubuntu 虚拟机 …' 'Gray'
Write-Host '         PS> ' -NoNewline -ForegroundColor DarkGray
Write-Host 'ubuntu' -ForegroundColor Gray
Write-Host '             ' -NoNewline
Write-Host '(wsl -d ' -NoNewline -ForegroundColor DarkGray
Write-Host $Distro -NoNewline -ForegroundColor DarkGray
Write-Host '，首次冷启动可能稍慢…)' -ForegroundColor DarkGray

$sw = [System.Diagnostics.Stopwatch]::StartNew()
# 注意: 命令里不要嵌双引号（PowerShell 传给 wsl.exe 时会被 Windows 命令行解析吃掉）
$probe = 'if [ -r /etc/os-release ]; then . /etc/os-release; echo ${PRETTY_NAME:-Ubuntu}; else echo Ubuntu; fi'
$probeOut = & wsl.exe -d $Distro --exec /bin/bash -lc $probe
$wslCode = $LASTEXITCODE
$sw.Stop()
$distroName = ''
if ($probeOut) { $distroName = ([string]($probeOut | Select-Object -Last 1)).Trim() }
if ($wslCode -ne 0 -or -not $distroName) {
  Fail "Ubuntu 虚拟机启动失败（wsl 退出码 $wslCode）"
  if ($distroName) { Say "        $distroName" 'DarkGray' }
  Say '        提示: 在 PowerShell 里执行  wsl -l -v  查看可用发行版名' 'DarkGray'
  Stop-Pet
  Log "WSL 启动失败 code=$wslCode"
  Read-Host '   按 Enter 关闭窗口'
  exit 1
}
Ok ("{0} 已就绪（{1:N1}s）" -f $distroName, $sw.Elapsed.TotalSeconds)
Log "Ubuntu 就绪: $distroName ($([Math]::Round($sw.Elapsed.TotalSeconds,1))s)"

# ---- [3/3] pi 智能体（前台, 同一窗口）----
Write-Host ''
Step '3/3' '启动 pi 智能体 …' 'Gray'
Write-Host '         PS> ' -NoNewline -ForegroundColor DarkGray
Write-Host 'pi' -ForegroundColor Gray
Write-Host '             ' -NoNewline
Write-Host '(bash: ' -NoNewline -ForegroundColor DarkGray
Write-Host $PiCmd -NoNewline -ForegroundColor DarkGray
Write-Host ')' -ForegroundColor DarkGray
Write-Host ''

$piExit = 0
if ($DryRun) {
  Ok 'DryRun: 跳过 pi 启动'
} else {
  Log "启动 pi: $PiCmd"
  & wsl.exe -d $Distro --exec /bin/bash -lic $PiCmd
  $piExit = $LASTEXITCODE
}

# ---- 收尾: pi 退出 -> 关桌宠 -> 关窗口 ----
Write-Host ''
if (-not $DryRun) {
  if ($piExit -eq 0) { Say "   pi 已退出（退出码 0）" 'DarkGray' }
  else { Warn "pi 已退出（退出码 $piExit）" }
}
Step '---' '正在关闭桌宠 …' 'Gray'
Stop-Pet
Ok '桌宠已关闭，窗口即将关闭'
Log "===== 会话结束 exit=$piExit ====="
Start-Sleep -Milliseconds 900
exit 0
