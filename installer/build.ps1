# ============================================================
# Face's World 桌面端 —— 历代安装程序构建脚本
# ============================================================
#
# 作用：按里程碑提交逐个构建 C# 版安装程序（1.0.0 ~ 1.0.8），再为 Rust 重写版
# 构建一个预览安装程序（1.0.8-alpha）。全部使用 Inno Setup 打包为单个 .exe，
# 输出到 <仓库根>\dist\ 下。
#
# 用法（PowerShell 5.1+，在仓库根或任意目录执行）：
#   powershell -ExecutionPolicy Bypass -File installer\build.ps1
#   powershell -ExecutionPolicy Bypass -File installer\build.ps1 -Only 1.0.0,1.0.8
#   powershell -ExecutionPolicy Bypass -File installer\build.ps1 -Only rust
#
# 前置：
#   - dotnet SDK 8（框架依赖发布，需要联网/缓存里有 Microsoft.Web.WebView2 包）
#   - Node.js + 仓库里现成的 editor\node_modules（里程碑代码的编辑器依赖版本相同）
#   - Inno Setup 6（默认在 %LOCALAPPDATA%\Programs\Inno Setup 6\ISCC.exe，
#     或通过环境变量 ISCC 指定）
#   - Rust 工具链（仅 Rust 预览版需要；本机用 stable-x86_64-pc-windows-gnu，
#     可用环境变量 FACESWORLD_RUST_TOOLCHAIN 覆盖）
#
# 流程（每个 C# 里程碑）：
#   1. git archive <commit> 解出干净的工作树到临时目录
#   2. 在解出的树里跑 editor\build.mjs（生产构建，不带调试钩子）
#   3. dotnet publish 到临时目录（Release, win-x64, --self-contained false）
#   4. 只把发布文件复制进 stage（不带用户 resourcepacks 内容）
#   5. ISCC 编译 installer\FacesWorld.iss，版本号通过 /DAppVersion 传入
#   6. 复制输出为 dist\<产物名>.exe
#
# 注意：历史里程碑源码里的版本号仍是 1.0.0；发布程序的文件版本由
#       dotnet publish /p:Version=... 注入，不修改历史提交。
# ============================================================

[CmdletBinding()]
param(
  # 只构建指定的版本（如 1.0.0,1.0.8,rust）；不传则构建全部
  [string[]]$Only = @(),
  # 输出目录；默认 <仓库根>\dist
  [string]$OutputDir = '',
  # 是否保留临时构建目录（排错用）
  [switch]$KeepWork
)

$ErrorActionPreference = 'Stop'
$RepoRoot = Split-Path -Parent $PSScriptRoot
if (-not $OutputDir) { $OutputDir = Join-Path $RepoRoot 'dist' }
New-Item -ItemType Directory -Force -Path $OutputDir | Out-Null

$ISCC = $env:ISCC
if (-not $ISCC) { $ISCC = Join-Path $env:LOCALAPPDATA 'Programs\Inno Setup 6\ISCC.exe' }
if (-not (Test-Path $ISCC)) { throw "找不到 ISCC.exe（Inno Setup 6）。可用环境变量 ISCC 指定路径。" }

$IssFile = Join-Path $PSScriptRoot 'FacesWorld.iss'
$SetupIcon = Join-Path $RepoRoot 'src\app.ico'

# ---- 里程碑表：版本 -> 提交（与 README / 发行说明一致）----
$Milestones = @(
  @{ Version = '1.0.0'; Commit = 'f31d1b4' },
  @{ Version = '1.0.1'; Commit = 'c982cbc' },
  @{ Version = '1.0.2'; Commit = '8db1063' },
  @{ Version = '1.0.3'; Commit = '54b47bb' },
  @{ Version = '1.0.4'; Commit = 'b849faf' },
  @{ Version = '1.0.5'; Commit = '441f587' },
  @{ Version = '1.0.6'; Commit = '89af297' },
  @{ Version = '1.0.7'; Commit = 'd4e8538' },
  @{ Version = '1.0.8'; Commit = '0484d34' }
)
$RustVersion = '1.0.8-alpha'
$RustCommit = 'db67028'

# -File 方式调用时 "1.0.0,1.0.8" 会作为一个字符串传入，这里统一拆开
$OnlyKeys = @()
foreach ($item in $Only) {
  if ($null -eq $item) { continue }
  foreach ($part in ([string]$item -split ',')) {
    $p2 = $part.Trim()
    if ($p2) { $OnlyKeys += $p2 }
  }
}

function Want([string]$key) {
  if ($OnlyKeys.Count -eq 0) { return $true }
  return ($OnlyKeys -contains $key)
}

function Invoke-Native([string]$exe, [string[]]$argv, [string]$workdir) {
  Push-Location $workdir
  try {
    & $exe @argv 2>&1 | ForEach-Object { Write-Host ('    ' + $_) }
    return $LASTEXITCODE
  } finally { Pop-Location }
}

function Build-CSharp([hashtable]$m) {
  $ver = $m.Version
  $commit = $m.Commit
  Write-Host "==> C# $ver ($commit)" -ForegroundColor Cyan
  $work = Join-Path $env:TEMP "fw-inst-build\$ver"
  if (Test-Path $work) { Remove-Item $work -Recurse -Force }
  New-Item -ItemType Directory -Force -Path $work, "$work\out" | Out-Null

  # 1) 解出提交
  $zip = "$work\src.zip"
  & git -C $RepoRoot archive --format=zip -o $zip $commit
  if ($LASTEXITCODE -ne 0) { throw "git archive $commit 失败" }
  Expand-Archive -Path $zip -DestinationPath "$work\tree" -Force
  Remove-Item $zip -Force

  # 2) 编辑器生产构建（复用仓库现有 node_modules，避免每个里程碑重新安装）
  $nm = "$work\tree\editor\node_modules"
  if (-not (Test-Path $nm)) {
    & cmd /c mklink /J "`"$nm`"" "`"$RepoRoot\editor\node_modules`"" | Out-Null
  }
  Push-Location "$work\tree\editor"
  try {
    & node build.mjs 2>&1 | Select-Object -Last 6 | ForEach-Object { Write-Host ('    ' + $_) }
    if ($LASTEXITCODE -ne 0) { throw "编辑器构建失败（$ver）" }
  } finally { Pop-Location }
  $distApp = "$work\tree\editor\src\dist\app.js"
  if (-not (Test-Path $distApp)) { throw "编辑器产物缺失（$ver）" }
  if ([IO.File]::ReadAllText($distApp).Contains('__fwWorkbench')) { throw "编辑器产物含调试钩子（$ver）" }

  # 3) 发布 C#（框架依赖）
  $pub = "$work\publish"
  $log = "$work\publish.log"
  $err = "$work\publish.err"
  $dotnetArgs = @('publish', "$work\tree\src\FacesWorld.csproj", '-c', 'Release', '-r', 'win-x64',
    '--self-contained', 'false', '--disable-build-servers', '-o', $pub,
    "/p:Version=$ver", "/p:FileVersion=$ver.0", "/p:ProductVersion=$ver", '/p:IncludeSourceRevisionInInformationalVersion=false', '-v:minimal')
  $p = Start-Process -FilePath 'dotnet' -ArgumentList $dotnetArgs -PassThru -Wait -NoNewWindow -RedirectStandardOutput $log -RedirectStandardError $err
  if ($p.ExitCode -ne 0) {
    Get-Content $log -Tail 20 | ForEach-Object { Write-Host ('    ' + $_) }
    Get-Content $err -Tail 20 | ForEach-Object { Write-Host ('    ' + $_) }
    throw "dotnet publish 失败（$ver）"
  }
  if (-not (Test-Path "$pub\FacesWorld.exe")) { throw "发布目录里没有 FacesWorld.exe（$ver）" }

  # 4) 准备安装文件（不带 resourcepacks 内容）
  # 4) 准备安装文件（不带 resourcepacks 内容）
  $stage = "$work\stage"
  New-Item -ItemType Directory -Force -Path $stage | Out-Null
  Copy-Item -Path (Join-Path $pub '*') -Destination $stage -Recurse -Force
  Remove-Item "$stage\resourcepacks" -Recurse -Force -ErrorAction SilentlyContinue
  $vi = (Get-Item "$stage\FacesWorld.exe").VersionInfo
  Write-Host ("    发布产物版本: FileVersion={0} ProductVersion={1}" -f $vi.FileVersion, $vi.ProductVersion)

  # 5) Inno Setup
  & $ISCC /Qp "/DAppVersion=$ver" "/DStageDir=$stage" "/DOutputDir=$work\out" "/DOutputBaseFilename=$ver" "/DSetupIcon=$SetupIcon" $IssFile 2>&1 | Select-Object -Last 12 | ForEach-Object { Write-Host ('    ' + $_) }
  if ($LASTEXITCODE -ne 0) { throw "ISCC 失败（$ver）" }

  # 6) 输出到 dist
  $final = Join-Path $OutputDir "$ver.exe"
  Copy-Item "$work\out\$ver.exe" $final -Force
  $len = (Get-Item $final).Length
  Write-Host ("    -> {0} ({1:N1} MB)" -f $final, ($len / 1MB)) -ForegroundColor Green

  if (-not $KeepWork) { Remove-Item $work -Recurse -Force -ErrorAction SilentlyContinue }
}

function Build-Rust() {
  Write-Host "==> Rust $RustVersion ($RustCommit)" -ForegroundColor Cyan
  $work = Join-Path $env:TEMP "fw-inst-build\rust-$RustVersion"
  if (Test-Path $work) { Remove-Item $work -Recurse -Force }
  New-Item -ItemType Directory -Force -Path $work, "$work\out" | Out-Null

  # 当前工作树即包含 Rust 源码（HEAD 含 db67028，Windows + macOS 版）；不在解出的树里重新编译，
  # 而是用仓库自带的 Rust 工程做 release 构建（复用已有依赖缓存）。
  $rustDir = Join-Path $RepoRoot 'rust'
  $env:PATH = "$env:USERPROFILE\.cargo\bin;D:\msys64\mingw64\bin;$env:PATH"
  if (-not $env:RUSTUP_TOOLCHAIN) { $env:RUSTUP_TOOLCHAIN = 'stable-x86_64-pc-windows-gnu' }
  # cargo 会把编译警告写到 stderr；直接 2>&1 在 $ErrorActionPreference=Stop 下会被
  # PowerShell 当成终止错误，所以用 Start-Process 重定向到文件后按退出码判断。
  $cargoLog = "$work\cargo.log"
  $cargoErr = "$work\cargo.err"
  $cargoArgs = @('build', '--release', '--offline')
  $cp = Start-Process -FilePath 'cargo' -ArgumentList $cargoArgs -WorkingDirectory $rustDir -PassThru -Wait -NoNewWindow -RedirectStandardOutput $cargoLog -RedirectStandardError $cargoErr
  Get-Content $cargoLog -Tail 6 -ErrorAction SilentlyContinue | ForEach-Object { Write-Host ('    ' + $_) }
  if ($cp.ExitCode -ne 0) {
    Get-Content $cargoErr -Tail 20 -ErrorAction SilentlyContinue | ForEach-Object { Write-Host ('    ' + $_) }
    throw 'cargo build --release 失败'
  }

  $rel = Join-Path $rustDir 'target\release'
  $stage = "$work\stage"
  New-Item -ItemType Directory -Force -Path $stage | Out-Null
  Copy-Item "$rel\FacesWorld.exe" $stage -Force
  if (Test-Path "$rel\WebView2Loader.dll") { Copy-Item "$rel\WebView2Loader.dll" $stage -Force }
  $exeText = [Text.Encoding]::ASCII.GetString([IO.File]::ReadAllBytes("$stage\FacesWorld.exe"))
  # Rust 外壳源码本身含 __fwWorkbench 字符串（用于读取脏计数），不能据此判断调试钩子；
  # 只检查内嵌编辑器是否为生产构建：dist 是刚跑过 npm run build 的生产产物。
  $distApp = Join-Path $RepoRoot 'editor\src\dist\app.js'
  if (-not (Test-Path $distApp)) { throw 'editor\src\dist 缺失：先运行 editor 下的 npm run build' }
  if ([IO.File]::ReadAllText($distApp).Contains('__fwWorkbench')) { throw '编辑器产物是自测构建（含调试钩子），请先运行 npm run build' }

  & $ISCC /Qp /DRustVariant=1 "/DAppVersion=$RustVersion" "/DStageDir=$stage" "/DOutputDir=$work\out" "/DOutputBaseFilename=FacesWorld-$RustVersion-rust" "/DSetupIcon=$SetupIcon" $IssFile 2>&1 | Select-Object -Last 12 | ForEach-Object { Write-Host ('    ' + $_) }
  if ($LASTEXITCODE -ne 0) { throw "ISCC 失败（Rust $RustVersion）" }

  $final = Join-Path $OutputDir "FacesWorld-$RustVersion-rust.exe"
  Copy-Item "$work\out\FacesWorld-$RustVersion-rust.exe" $final -Force
  $len = (Get-Item $final).Length
  Write-Host ("    -> {0} ({1:N1} MB)" -f $final, ($len / 1MB)) -ForegroundColor Green

  if (-not $KeepWork) { Remove-Item $work -Recurse -Force -ErrorAction SilentlyContinue }
}

# ---- 主流程 ----
$built = @()
foreach ($m in $Milestones) {
  if (Want $m.Version) { Build-CSharp $m; $built += $m.Version }
}
if (Want 'rust') { Build-Rust; $built += "rust-$RustVersion" }

Write-Host ''
Write-Host "完成：$($built -join ', ')" -ForegroundColor Green
Get-ChildItem $OutputDir -Filter '*.exe' | Sort-Object Name | Select-Object Name, @{n = 'SizeMB'; e = { [math]::Round($_.Length / 1MB, 2) } } | Format-Table -AutoSize | Out-String | Write-Host
