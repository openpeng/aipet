<#
.SYNOPSIS
一键同启 aibotnote（本地助理后台）与小金桌宠（pet-desktop）。
.EXAMPLE
powershell -ExecutionPolicy Bypass -File scripts/start-pet-with-aibotnote.ps1
#>
param(
  [string]$NoteDir = "F:\mycode\aibotnote",
  [switch]$Dev
)

$ErrorActionPreference = "Stop"
$RepoRoot = Resolve-Path (Join-Path $PSScriptRoot "..")
$PetDir = Join-Path $RepoRoot "apps\pet-desktop"

function Test-UrlOk([string]$Url) {
  try {
    $res = Invoke-WebRequest -Uri $Url -UseBasicParsing -TimeoutSec 2
    return $res.StatusCode -ge 200 -and $res.StatusCode -lt 300
  } catch {
    return $false
  }
}

# 1. 启动 aibotnote（如尚未运行）
if (Test-UrlOk "http://127.0.0.1:3456/api/health") {
  Write-Host "[aibotnote] 已在运行 (http://127.0.0.1:3456)" -ForegroundColor Green
} elseif (Test-Path $NoteDir) {
  Write-Host "[aibotnote] 正在新窗口启动 pnpm dev ($NoteDir)..." -ForegroundColor Cyan
  Start-Process powershell -WorkingDirectory $NoteDir -ArgumentList @(
    "-NoExit",
    "-Command",
    "pnpm dev"
  ) | Out-Null

  $ready = $false
  for ($i = 0; $i -lt 15; $i++) {
    Start-Sleep -Seconds 1
    if (Test-UrlOk "http://127.0.0.1:3456/api/health") {
      $ready = $true
      break
    }
  }
  if ($ready) {
    Write-Host "[aibotnote] 服务就绪" -ForegroundColor Green
  } else {
    Write-Host "[aibotnote] 仍在启动中，稍后桌宠可随时连接" -ForegroundColor Yellow
  }
} else {
  Write-Host "[aibotnote] 未找到目录 $NoteDir，仅启动小金桌宠" -ForegroundColor Yellow
}

# 2. 启动小金桌宠（支持单实例：若已运行会自动唤醒窗口）
$ReleaseExe = Join-Path $PetDir "src-tauri\target\release\pet-desktop.exe"
$DebugExe = Join-Path $PetDir "src-tauri\target\debug\pet-desktop.exe"

if (-not $Dev -and (Test-Path $ReleaseExe)) {
  Write-Host "[pet-desktop] 启动 release 版本..." -ForegroundColor Cyan
  Start-Process $ReleaseExe -WorkingDirectory $PetDir | Out-Null
} elseif (-not $Dev -and (Test-Path $DebugExe)) {
  Write-Host "[pet-desktop] 启动 debug 版本..." -ForegroundColor Cyan
  Start-Process $DebugExe -WorkingDirectory $PetDir | Out-Null
} else {
  Write-Host "[pet-desktop] 启动开发模式 (npm run tauri dev)..." -ForegroundColor Cyan
  Start-Process powershell -WorkingDirectory $PetDir -ArgumentList @(
    "-NoExit",
    "-Command",
    "npm run tauri dev"
  ) | Out-Null
}
