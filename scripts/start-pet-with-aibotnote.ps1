<#
.SYNOPSIS
启动小金桌宠开发模式（内置助理 sidecar 由应用自动拉起）。

.NOTES
- 首次使用：在 apps\assistant 执行 pnpm install（Node >= 24），在 apps\pet-desktop 执行 npm install；
- 助理 sidecar 由 Rust 宿主启动（127.0.0.1:19821，数据目录 %LOCALAPPDATA%\com.liudeng.xiaojinpet\assistant）；
- 构建安装包：powershell -ExecutionPolicy Bypass -File scripts/start-pet-with-aibotnote.ps1 -Release。
#>
param([switch]$Release)

$ErrorActionPreference = "Stop"
$RepoRoot = Resolve-Path (Join-Path $PSScriptRoot "..")
$PetDir = Join-Path $RepoRoot "apps\pet-desktop"
$AssistantDir = Join-Path $RepoRoot "apps\assistant"

if (-not (Test-Path (Join-Path $AssistantDir "node_modules"))) {
  Write-Host "[assistant] 尚未安装依赖：请先 cd apps\assistant 并执行 pnpm install" -ForegroundColor Yellow
}
if (-not (Test-Path (Join-Path $PetDir "node_modules"))) {
  Write-Host "[pet-desktop] 尚未安装依赖：请先 cd apps\pet-desktop 并执行 npm install" -ForegroundColor Yellow
}

Push-Location $PetDir
try {
  if ($Release) {
    npm run tauri build -- --bundles nsis
  } else {
    npm run tauri dev
  }
} finally {
  Pop-Location
}
