# 从 GitHub Actions 下载 "Build All (Windows + APK + IPA)" 的产物
#
# 产物固定落在仓库下的 dist-ci\（已在 .gitignore），每个 artifact 一个子目录：
#   dist-ci\windows-x64\     黄果短剧_x.y.z_x64-setup.exe (+ .sig) / -portable.zip
#   dist-ci\android-debug\   黄果短剧_x.y.z_arm64_debug.apk
#   dist-ci\ios-unsigned\    HGhub_x.y.z_ios.ipa
#
# 用法（PowerShell 5.1 即可）：
#   powershell -NoProfile -ExecutionPolicy Bypass -File scripts\fetch-artifacts.ps1
#   ... -RunId 47511982451      # 指定某次 run
#   ... -Wait                   # 还没跑完就在这等（默认最多 45 分钟）
#
# token 取自 Windows 凭据库里 git 存的那份（git credential fill），全程不打印明文。

param(
  [string]$RunId = '',
  [switch]$Wait,
  [int]$MaxWaitMinutes = 45
)

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$out = Join-Path $root 'dist-ci'
$tmp = Join-Path $env:TEMP 'gh-artifacts'

$repo = (git -C $root remote get-url origin) -replace '^https://github\.com/', '' -replace '\.git$', ''
if (-not $repo) { throw '读不到 origin' }

# ---- token ----
New-Item -ItemType Directory -Force -Path $tmp | Out-Null
[IO.File]::WriteAllText("$tmp\cred-in.txt", "protocol=https`nhost=github.com`n`n", [Text.Encoding]::ASCII)
$env:GCM_INTERACTIVE = 'false'
$env:GIT_TERMINAL_PROMPT = '0'
Start-Process -FilePath 'git' -ArgumentList 'credential', 'fill' `
  -RedirectStandardInput "$tmp\cred-in.txt" -RedirectStandardOutput "$tmp\cred-out.txt" `
  -RedirectStandardError "$tmp\cred-err.txt" -NoNewWindow -Wait
$cred = @{}
foreach ($l in (Get-Content "$tmp\cred-out.txt" -ErrorAction SilentlyContinue)) {
  $kv = $l -split '=', 2
  if ($kv.Count -eq 2) { $cred[$kv[0]] = $kv[1] }
}
$tok = $cred['password']
if (-not $tok) { throw '凭据库里没有 github token（先 git push 一次让 GCM 存下来）' }

function Get-Json([string]$url) {
  $f = Join-Path $tmp 'resp.json'
  & curl.exe -s -H "Authorization: Bearer $tok" -H 'Accept: application/vnd.github+json' $url -o $f
  return [IO.File]::ReadAllText($f)
}

# ---- 定位 run ----
if (-not $RunId) {
  $raw = Get-Json "https://api.github.com/repos/$repo/actions/workflows/mobile.yml/runs?branch=main&per_page=1"
  if ($raw -match '"workflow_runs":\s*\[\s*\{\s*"id":\s*(\d+)') { $RunId = $Matches[1] }
  if (-not $RunId) { throw '找不到 run' }
}
Write-Host "run $RunId"

# ---- 等它跑完 ----
$deadline = (Get-Date).AddMinutes($MaxWaitMinutes)
while ($Wait) {
  $raw = Get-Json "https://api.github.com/repos/$repo/actions/runs/$RunId"
  $status = if ($raw -match '"status":\s*"([^"]+)"') { $Matches[1] } else { '?' }
  $concl = if ($raw -match '"conclusion":\s*"([^"]+)"') { $Matches[1] } else { '' }
  Write-Host "  $status/$($concl)"
  if ($status -eq 'completed') {
    if ($concl -ne 'success') { throw "run 未成功：$concl" }
    break
  }
  if ((Get-Date) -gt $deadline) { throw "等待超时（$MaxWaitMinutes 分钟），run 仍在 $status" }
  Start-Sleep -Seconds 60
}

# ---- 下载 ----
$raw = Get-Json "https://api.github.com/repos/$repo/actions/runs/$RunId"
$concl = if ($raw -match '"conclusion":\s*"([^"]+)"') { $Matches[1] } else { '' }
if ($concl -ne 'success') { throw "run 未成功：$concl（加 -Wait 可以等它跑完）" }

$artRaw = Get-Json "https://api.github.com/repos/$repo/actions/runs/$RunId/artifacts"
$arts = [regex]::Matches($artRaw, '"id":\s*(\d+),\s*"node_id":\s*"[^"]*",\s*"name":\s*"([^"]+)",\s*"size_in_bytes":\s*(\d+)')
if ($arts.Count -eq 0) { throw '这次 run 没有产物' }

# 固定目录：每次只保留最新一套，避免新旧包混在一起
if (Test-Path $out) { Remove-Item "$out\*" -Recurse -Force }
New-Item -ItemType Directory -Force -Path $out | Out-Null

foreach ($m in $arts) {
  $aid, $name, $size = $m.Groups[1].Value, $m.Groups[2].Value, [int64]$m.Groups[3].Value
  Write-Host ("  {0} ({1:N1} MB)" -f $name, ($size / 1MB))
  $zip = Join-Path $tmp "$name.zip"
  & curl.exe -s -L -H "Authorization: Bearer $tok" `
    "https://api.github.com/repos/$repo/actions/artifacts/$aid/zip" -o $zip
  Expand-Archive -Path $zip -DestinationPath (Join-Path $out $name) -Force
  Remove-Item $zip -Force
}

Write-Host ''
Write-Host "产物目录：$out"
Get-ChildItem $out -Recurse -File | ForEach-Object {
  '{0,8:N1} MB  {1}' -f ($_.Length / 1MB), $_.FullName.Substring($out.Length + 1)
}
