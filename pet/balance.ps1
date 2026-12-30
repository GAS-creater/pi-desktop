# balance.ps1 - 大模型 API 余额查询模块 v1.3.2
# 由 pet.ps1 点源加载; 左键单击桌宠 -> 查余额 -> 气泡显示
# v1.3.1: 气泡只显示「模型名 + 余额数值」一行, 不再展示充值/赠金构成
# 配置: <StateDir>\balance.json (含 API key, 不随仓库分发; 模板见 balance.example.json)
#   { "providers": [
#       { "name": "DeepSeek", "type": "deepseek", "apiKey": "sk-xxx" },
#       { "name": "某中转", "type": "json", "url": "https://.../api/user/self",
#         "apiKey": "xxx", "amountPath": "data.balance", "scale": 1, "unit": "元" }
#   ] }
# 实现: HttpClient.GetStringAsync 异步请求 + 定时器轮询, 完全不阻塞桌宠动画
# 多供应商: 每次单击依次查询下一个 (气泡右上角显示 1/2 之类的序号)

Add-Type -AssemblyName System.Net.Http -ErrorAction SilentlyContinue | Out-Null

# DeepSeek 等接口强制 TLS 1.2 (Windows PowerShell 5.1 默认可能只有 TLS 1.0)
try {
  [System.Net.ServicePointManager]::SecurityProtocol =
    [System.Net.ServicePointManager]::SecurityProtocol -bor [System.Net.SecurityProtocolType]::Tls12
} catch {}

$script:balProviders = @()      # 已配置的供应商 (含 HttpClient)
$script:balConfigPath = ""      # 实际读取的配置文件路径
$script:balStatus = "noconfig"  # ok | noconfig | badcfg | unsupported
$script:balUnsupportedMsg = ""  # 当前模型不支持/未同步时的提示（只含英文品牌名）
$script:balTask = $null         # 进行中的 Task<string>
$script:balCur = $null          # 进行中的供应商
$script:balCurIdx = 0           # 进行中的供应商下标 (气泡角标用)
$script:balRotate = 0           # 轮询下标
$script:balLast = $null         # 最近一次结果文本 (进程内缓存, 防连点)
$script:balLastAt = [DateTime]::MinValue
$script:balCacheSec = 8         # 距上次结果 < 该秒数时直接复用, 不再打接口

function Write-BalLog([string]$m) {
  if (Get-Command Log -ErrorAction SilentlyContinue) { Log "[bal] $m" }
}

# 点分路径取值, 支持 a.b[0].c
function Get-JsonPathValue($obj, [string]$path) {
  if ([string]::IsNullOrWhiteSpace($path)) { return $null }
  $cur = $obj
  foreach ($seg in $path.Split('.')) {
    if ($null -eq $cur) { return $null }
    $name = $seg; $idx = -1
    if ($seg -match '^([^\[]+)\[(\d+)\]$') { $name = $Matches[1]; $idx = [int]$Matches[2] }
    $prop = $cur.PSObject.Properties[$name]
    if (-not $prop) { return $null }
    $cur = $prop.Value
    if ($idx -ge 0) {
      if ($null -eq $cur) { return $null }
      $arr = @($cur)
      if ($arr.Count -le $idx) { return $null }
      $cur = $arr[$idx]
    }
  }
  return $cur
}

# 递归找第一个命中 常见余额字段名 的值(用于 type=json 且没写 amountPath 的情况)
$script:balGuessKeys = @("total_balance", "balance", "remaining", "remain", "quota",
                         "credits", "amount", "money", "available", "total_available")
function Find-BalanceValue($obj, [int]$depth = 0) {
  if ($null -eq $obj -or $depth -gt 4) { return $null }
  foreach ($k in $script:balGuessKeys) {
    $p = $obj.PSObject.Properties[$k]
    if ($p -and $p.Value -isnot [System.Management.Automation.PSCustomObject] -and $null -ne $p.Value) {
      $d = 0.0
      if ([double]::TryParse("$($p.Value)", [ref]$d)) { return @{ value = $d; key = $k } }
    }
  }
  foreach ($p in $obj.PSObject.Properties) {
    if ($p.Value -is [System.Management.Automation.PSCustomObject]) {
      $r = Find-BalanceValue $p.Value ($depth + 1)
      if ($r) { return $r }
    } elseif ($p.Value -is [System.Collections.IEnumerable] -and $p.Value -isnot [string]) {
      foreach ($item in $p.Value) {
        if ($item -is [System.Management.Automation.PSCustomObject]) {
          $r = Find-BalanceValue $item ($depth + 1)
          if ($r) { return $r }
        }
      }
    }
  }
  return $null
}

function ConvertTo-CurSymbol([string]$c) {
  if (-not $c) { return "" }
  $u = $c.ToUpper()
  if ($u -eq "CNY" -or $u -eq "RMB") { return "¥" }
  if ($u -eq "USD") { return "$" }
  if ($u -eq "EUR") { return "€" }
  return "$c "
}

function Format-BalNumber($v, [double]$scale = 1.0) {
  $d = 0.0
  if (-not [double]::TryParse("$v", [ref]$d)) { return "$v" }
  $d = $d * $scale
  # 统一两位小数：xx.xx元
  return $d.ToString("0.00", [System.Globalization.CultureInfo]::InvariantCulture)
}

# 单位后缀：CNY/RMB -> 元；其它按原样（不把单位放到数字前面）
function Format-BalUnitSuffix([string]$code, [string]$fallback = "元") {
  $c = "$code".Trim()
  if (-not $c) { return $fallback }
  $u = $c.ToUpper()
  if ($u -eq "CNY" -or $u -eq "RMB" -or $c -eq "元") { return "元" }
  if ($u -eq "USD" -or $c -eq "美元") { return "美元" }
  if ($u -eq "EUR" -or $c -eq "欧元") { return "欧元" }
  return $c
}

function Format-BalanceError($p, $err) {
  $e = if ($err -is [System.Management.Automation.ErrorRecord]) { $err.Exception } else { $err }
  while ($e -and $e.InnerException) { $e = $e.InnerException }
  $msg = if ($e) { "$($e.Message)" } else { "未知错误" }
  if ($msg -match '401|403|Unauthorized|Forbidden|Authorization Required') { $msg = "密钥无效或无权限 (401)" }
  elseif ($msg -match 'timed out|timeout|TaskCanceled|canceled|cancelled') { $msg = "查询超时" }
  elseif ($msg -match '404') { $msg = "接口不存在 (404)" }
  elseif ($msg -match 'Name or service not known|remote name could not be resolved|No such host|由于目标计算机积极拒绝') { $msg = "网络不可达" }
  Write-BalLog "查询失败 [$($p.name)] $msg"
  return "$($p.name) 查询失败`n$msg"
}

# 把接口原始响应格式化成两行气泡文本
function Format-BalanceResult($p, [string]$raw) {
  if ([string]::IsNullOrWhiteSpace($raw)) { return "$($p.name) 空响应" }
  $j = $raw | ConvertFrom-Json
  if ($p.type -eq "deepseek") {
    if ($null -ne $j.is_available -and -not $j.is_available) { return "$($p.name) 账户不可用" }
    $info = $null
    foreach ($bi in @($j.balance_infos)) { if ("$($bi.currency)".ToUpper() -eq "CNY") { $info = $bi; break } }
    if (-not $info) { $info = @($j.balance_infos)[0] }
    if (-not $info) { return "$($p.name) 响应里没有余额" }
    # 统一格式：模型名 + 两位小数 + 单位（如 DeepSeek 25.00元）
    $unit = Format-BalUnitSuffix "$($info.currency)" "元"
    return "$($p.name) $(Format-BalNumber $info.total_balance 1.0)$unit"
  }
  # type=json: 按配置路径取值, 没配就自动猜
  $val = $null
  if ($p.amountPath) {
    $val = Get-JsonPathValue $j $p.amountPath
    if ($null -eq $val) { Write-BalLog "路径 $($p.amountPath) 取不到值, 回退自动探测" }
  }
  if ($null -eq $val) {
    $guess = Find-BalanceValue $j
    if ($guess) { $val = $guess.value }
  }
  if ($null -eq $val) { return "$($p.name) 没找到余额字段" }
  # 统一格式：模型名 + 两位小数 + 单位（如 Kimi 25.00元）；不再夹带 label/单位前缀
  $unitCode = ""
  if ($p.currencyPath) { $unitCode = "$(Get-JsonPathValue $j $p.currencyPath)" }
  $unit = Format-BalUnitSuffix $unitCode $(if ($p.unit) { "$($p.unit)" } else { "元" })
  $line1 = "$($p.name) $(Format-BalNumber $val $p.scale)$unit"
  $line2 = ""
  if ($p.extraPath) { $line2 = "$(Get-JsonPathValue $j $p.extraPath)" }
  if ($line2) { return "$line1`n$line2" }
  return $line1
}

# 多供应商时给第一行加 (2/3) 角标
function Add-BalRotationTag([string]$text, [int]$i, [int]$n) {
  if ($n -le 1) { return $text }
  $parts = $text -split "`n", 2
  $parts[0] = "$($parts[0]) ($($i + 1)/$n)"
  if ($parts.Count -gt 1) { return "$($parts[0])`n$($parts[1])" }
  return $parts[0]
}

# 读取配置并建好各供应商的 HttpClient; 返回是否至少有一个可用供应商
function Initialize-Balance {
  param([string]$StateDir, [string]$ConfigPath = "", [int]$TimeoutSec = 8)
  if (-not $ConfigPath) { $ConfigPath = Join-Path $StateDir "balance.json" }
  $script:balConfigPath = $ConfigPath
  # 释放上一轮的 HttpClient (配置热重载时避免句柄泄漏)
  foreach ($old in $script:balProviders) { try { $old.client.Dispose() } catch {} }
  $script:balProviders = @()
  $script:balStatus = "noconfig"
  $script:balUnsupportedMsg = ""
  $script:balTask = $null; $script:balCur = $null; $script:balCurIdx = 0; $script:balRotate = 0
  $script:balLast = $null; $script:balLastAt = [DateTime]::MinValue
  if (-not (Test-Path $ConfigPath)) { Write-BalLog "未找到配置 $ConfigPath"; return $false }
  try { $cfg = [System.IO.File]::ReadAllText($ConfigPath, [System.Text.Encoding]::UTF8) | ConvertFrom-Json }
  catch { $script:balStatus = "badcfg"; Write-BalLog "配置解析失败: $($_.Exception.Message)"; return $false }

  $timeout = if ($TimeoutSec -gt 0) { $TimeoutSec } else { 30 }
  foreach ($raw in @($cfg.providers)) {
    if ($null -eq $raw) { continue }
    if ($raw.disabled -eq $true) { Write-BalLog "跳过 [$($raw.name)]: disabled"; continue }
    $name = if ($raw.name) { "$($raw.name)" } else { "API" }
    $type = if ($raw.type) { "$($raw.type)".ToLower() } else { "deepseek" }
    $apiKey = if ($raw.apiKey) { "$($raw.apiKey)" } else { "" }
    if (-not $apiKey) { Write-BalLog "跳过 [$name]: 没有 apiKey"; continue }
    $url = ""
    if ($type -eq "deepseek") {
      $base = if ($raw.baseUrl) { "$($raw.baseUrl)".TrimEnd('/') } else { "https://api.deepseek.com" }
      $url = "$base/user/balance"
    } elseif ($raw.url) { $url = "$($raw.url)" }
    if (-not $url) { Write-BalLog "跳过 [$name]: 没有 url"; continue }

    $client = New-Object System.Net.Http.HttpClient
    $client.Timeout = [TimeSpan]::FromSeconds($timeout)
    $hdrName = if ($raw.authHeader) { "$($raw.authHeader)" } else { "Authorization" }
    $hdrPfx = if ($null -ne $raw.authPrefix) { "$($raw.authPrefix)" } else { "Bearer " }
    try { [void]$client.DefaultRequestHeaders.TryAddWithoutValidation($hdrName, "$hdrPfx$apiKey") } catch {}
    try { [void]$client.DefaultRequestHeaders.TryAddWithoutValidation("Accept", "application/json") } catch {}
    try { [void]$client.DefaultRequestHeaders.TryAddWithoutValidation("User-Agent", "pi-pet/1.3.2") } catch {}

    $p = [pscustomobject]@{
      name         = $name
      type         = $type
      url          = $url
      client       = $client
      amountPath   = if ($raw.amountPath) { "$($raw.amountPath)" } else { "" }
      currencyPath = if ($raw.currencyPath) { "$($raw.currencyPath)" } else { "" }
      extraPath    = if ($raw.extraPath) { "$($raw.extraPath)" } else { "" }
      label        = if ($raw.label) { "$($raw.label)" } else { "余额" }
      unit         = if ($raw.unit) { "$($raw.unit)" } else { "" }
      scale        = if ($raw.scale) { [double]$raw.scale } else { 1.0 }
      isAuto       = ($raw._auto -eq "pi")
    }
    $script:balProviders += $p
    Write-BalLog "供应商就绪: $name ($type) -> $url"
  }
  # 跟随 pi 当前模型：只认后端同步的 _auto=pi 条目；不支持/未同步时不回退手动条目
  if ($cfg.followPi -eq $true) {
    $piAuto = $cfg.piAuto
    $autoProv = @($script:balProviders | Where-Object { $_.isAuto } | Select-Object -First 1)
    $supported = $true
    if ($null -ne $piAuto -and $null -ne $piAuto.PSObject.Properties['supported'] -and $piAuto.supported -eq $false) { $supported = $false }
    if ($supported -and $autoProv.Count -gt 0) {
      $keep = $autoProv[0]
      foreach ($drop in @($script:balProviders)) {
        if (-not [object]::ReferenceEquals($drop, $keep)) { try { $drop.client.Dispose() } catch {} }
      }
      $script:balProviders = @($keep)
      Write-BalLog "followPi=true -> 仅查询当前 pi 模型: $($keep.name)"
    } elseif ($null -ne $piAuto) {
      $uname = if ($piAuto.name) { "$($piAuto.name)" } else { "当前模型" }
      foreach ($drop in @($script:balProviders)) { try { $drop.client.Dispose() } catch {} }
      $script:balProviders = @()
      $script:balStatus = "unsupported"
      if ($supported) { $script:balUnsupportedMsg = "$uname 余额配置未同步" }
      else { $script:balUnsupportedMsg = "$uname 暂不支持余额查询" }
      Write-BalLog "followPi=true -> $($script:balUnsupportedMsg)"
      return $false
    } elseif ($script:balProviders.Count -gt 1) {
      # 兼容旧版 balance.json（还没有 piAuto 字段）：保持只查第一个，不轮询手动条目
      $keep = $script:balProviders[0]
      foreach ($drop in @($script:balProviders | Select-Object -Skip 1)) { try { $drop.client.Dispose() } catch {} }
      $script:balProviders = @($keep)
      Write-BalLog "followPi=true -> 仅查询当前 pi 模型: $($keep.name)"
    }
  }
  if ($script:balProviders.Count -gt 0) { $script:balStatus = "ok"; return $true }
  $script:balStatus = "noconfig"
  Write-BalLog "配置里没有可用供应商"
  return $false
}

# 发起一次查询; 返回应当立即显示的气泡文本
function Start-BalanceQuery {
  if ($script:balStatus -eq "unsupported") {
    return $script:balUnsupportedMsg
  }
  if ($script:balStatus -eq "noconfig") {
    return "余额查询未配置`n右键 → 余额配置"
  }
  if ($script:balStatus -eq "badcfg") { return "balance.json 格式有误`n看看 pet.log 里的提示" }
  if ($script:balTask) { return "上一条还在查，稍等…" }
  # 8 秒内连点 -> 直接复用上次结果
  $age = ((Get-Date) - $script:balLastAt).TotalSeconds
  if ($script:balLast -and $age -lt $script:balCacheSec) {
    Write-BalLog ("命中缓存 ({0:N1}s) -> {1}" -f $age, ($script:balLast -replace "`n", ' | '))
    return $script:balLast
  }
  $n = $script:balProviders.Count
  $i = $script:balRotate % $n
  $script:balRotate = ($script:balRotate + 1) % $n
  $p = $script:balProviders[$i]
  $script:balCur = $p
  $script:balCurIdx = $i
  try {
    $script:balTask = $p.client.GetStringAsync($p.url)
    Write-BalLog "查询 [$($p.name)] $($p.url)"
  } catch {
    $script:balTask = $null
    return (Format-BalanceError $p $_)
  }
  return "正在查余额…"
}

# 定时器轮询; 查询完成时返回结果气泡文本, 否则 $null
function Update-Balance {
  if (-not $script:balTask) { return $null }
  if (-not $script:balTask.IsCompleted) { return $null }
  $task = $script:balTask; $script:balTask = $null
  $p = $script:balCur
  $text = $null
  if ($task.IsFaulted -or $task.Exception) {
    $text = Format-BalanceError $p $task.Exception
  } elseif ($task.IsCanceled) {
    $text = "$($p.name) 查询超时`n超过设定时间没回应"
  } else {
    $raw = $task.Result
    try { $text = Format-BalanceResult $p $raw }
    catch { $text = "$($p.name) 解析失败`n$($_.Exception.Message)" }
  }
  $text = Add-BalRotationTag $text $script:balCurIdx $script:balProviders.Count
  $script:balLast = $text; $script:balLastAt = Get-Date
  Write-BalLog "结果 -> $($text -replace "`n", ' | ')"
  return $text
}
