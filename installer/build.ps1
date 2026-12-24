# ============================================================
# Face's World 桌面端 —— Windows 安装程序构建脚本（Rust 外壳）
# ============================================================
#
# 作用：用仓库根目录的 Rust crate 做 release 构建，再用 Inno Setup 打成单个安装包，
# 输出到 <仓库根>\dist\ 下。
#
# 用法（PowerShell 5.1+，在仓库根或任意目录执行）：
#   powershell -ExecutionPolicy Bypass -File installer\build.ps1
#   powershell -ExecutionPolicy Bypass -File installer\build.ps1 -Version 1.1.0
#
# 前置：
#   - Rust 工具链（本机用 stable-x86_64-pc-windows-gnu；可用环境变量
#     FACESWORLD_RUST_TOOLCHAIN 覆盖）
#   - Node.js + 仓库里现成的 editor\node_modules（脚本会先做一次编辑器生产构建）
#   - Inno Setup 6（默认在 %LOCALAPPDATA%\Programs\Inno Setup 6\ISCC.exe，
#     或通过环境变量 ISCC 指定）
#
# 流程：
#   1. 在 editor\ 下跑 npm run build（生产构建，不带调试钩子）——除非传 -SkipEditorBuild
#   2. cargo build --release（在仓库根；build.rs 把 editor\src\dist 内嵌进可执行文件）
#   3. 只把 FacesWorld.exe 与 WebView2Loader.dll 复制进 stage（不带用户 resourcepacks 内容）
#   4. ISCC 编译 installer\FacesWorld.iss，版本号通过 /DAppVersion 传入
#   5. 复制输出为 dist\FacesWorld-<版本>-windows-x64-rust.exe
#
# 注意：版本号默认取仓库根 Cargo.toml 的 package.version；-Version 只覆盖安装包
# 显示用的版本号（发布时先改 Cargo.toml 再构建）。
# ============================================================

[CmdletBinding()]
param(
  # 安装包显示用的版本号；默认取 Cargo.toml 的 package.version
  [string]$Version = '',
  # 输出目录；默认 <仓库根>\dist
  [string]$OutputDir = '',
  # 是否保留临时构建目录（排错用）
  [switch]$KeepWork,
  # 跳过编辑器生产构建（已确认 dist 是刚构建的生产产物时用）
  [switch]$SkipEditorBuild
)

$ErrorActionPreference = 'Stop'
$RepoRoot = Split-Path -Parent $PSScriptRoot
if (-not $OutputDir) { $OutputDir = Join-Path $RepoRoot 'dist' }
New-Item -ItemType Directory -Force -Path $OutputDir | Out-Null

$ISCC = $env:ISCC
if (-not $ISCC) { $ISCC = Join-Path $env:LOCALAPPDATA 'Programs\Inno Setup 6\ISCC.exe' }
if (-not (Test-Path $ISCC)) { throw "找不到 ISCC.exe（Inno Setup 6）。可用环境变量 ISCC 指定路径。" }

$IssFile = Join-Path $PSScriptRoot 'FacesWorld.iss'
$SetupIcon = Join-Path $RepoRoot 'src\appicon.ico'
if (-not (Test-Path $SetupIcon)) { throw "找不到安装包图标：$SetupIcon" }

if (-not $Version) {
  $cargoToml = Get-Content (Join-Path $RepoRoot 'Cargo.toml') -Encoding UTF8 -Raw
  $m = [regex]::Match($cargoToml, '(?m)^version\s*=\s*"([^"]+)"')
  if (-not $m.Success) { throw '无法从 Cargo.toml 读取 version' }
  $Version = $m.Groups[1].Value
}

# 1) 编辑器生产构建
if (-not $SkipEditorBuild) {
  Write-Host "==> 构建编辑器（生产产物）" -ForegroundColor Cyan
  Push-Location (Join-Path $RepoRoot 'editor')
  try {
    & node build.mjs 2>&1 | Select-Object -Last 6 | ForEach-Object { Write-Host ('    ' + $_) }
    if ($LASTEXITCODE -ne 0) { throw '编辑器构建失败' }
  } finally { Pop-Location }
}
$distApp = Join-Path $RepoRoot 'editor\src\dist\app.js'
if (-not (Test-Path $distApp)) { throw 'editor\src\dist 缺失：先运行 editor 下的 npm run build' }
if ([IO.File]::ReadAllText($distApp).Contains('__fwWorkbench')) { throw '编辑器产物是自测构建（含调试钩子），请先运行 npm run build' }

# 2) Rust release 构建
Write-Host "==> Rust $Version（仓库根 crate）" -ForegroundColor Cyan
$work = Join-Path $env:TEMP "fw-inst-build\rust-$Version"
if (Test-Path $work) { Remove-Item $work -Recurse -Force }
New-Item -ItemType Directory -Force -Path $work, "$work\out" | Out-Null

$toolchain = $env:FACESWORLD_RUST_TOOLCHAIN
if (-not $toolchain) { $toolchain = 'stable-x86_64-pc-windows-gnu' }
$cargoArgs = @("+$toolchain", 'build', '--release', '--offline')
$cargoLog = "$work\cargo.log"
$cargoErr = "$work\cargo.err"
$cp = Start-Process -FilePath 'cargo' -ArgumentList $cargoArgs -WorkingDirectory $RepoRoot -PassThru -Wait -NoNewWindow -RedirectStandardOutput $cargoLog -RedirectStandardError $cargoErr
Get-Content $cargoLog -Tail 6 -ErrorAction SilentlyContinue | ForEach-Object { Write-Host ('    ' + $_) }
if ($cp.ExitCode -ne 0) {
  Get-Content $cargoErr -Tail 20 -ErrorAction SilentlyContinue | ForEach-Object { Write-Host ('    ' + $_) }
  throw 'cargo build --release 失败'
}

$rel = Join-Path $RepoRoot 'target\release'
$stage = "$work\stage"
New-Item -ItemType Directory -Force -Path $stage | Out-Null
Copy-Item "$rel\FacesWorld.exe" $stage -Force
if (Test-Path "$rel\WebView2Loader.dll") { Copy-Item "$rel\WebView2Loader.dll" $stage -Force }
else { throw 'target\release\WebView2Loader.dll 缺失：GNU 工具链下 build.rs 应自动复制它' }

# 3) Inno Setup
$outBase = "FacesWorld-$Version-windows-x64-rust"
& $ISCC /Qp "/DAppVersion=$Version" "/DStageDir=$stage" "/DOutputDir=$work\out" "/DOutputBaseFilename=$outBase" "/DSetupIcon=$SetupIcon" $IssFile 2>&1 | Select-Object -Last 12 | ForEach-Object { Write-Host ('    ' + $_) }
if ($LASTEXITCODE -ne 0) { throw "ISCC 失败（Rust $Version）" }

$final = Join-Path $OutputDir "$outBase.exe"
Copy-Item "$work\out\$outBase.exe" $final -Force
$len = (Get-Item $final).Length
Write-Host ("    -> {0} ({1:N1} MB)" -f $final, ($len / 1MB)) -ForegroundColor Green

if (-not $KeepWork) { Remove-Item $work -Recurse -Force -ErrorAction SilentlyContinue }

Write-Host ''
Write-Host "完成：$outBase" -ForegroundColor Green