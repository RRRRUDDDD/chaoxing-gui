# 开发环境初始化（本机专用，不进 CI）
# 用法：在会话中先 `. .\desktop\scripts\dev-env.ps1`，再运行 cargo / tauri 命令。
# 动态解析 desktop/rust-toolchain.toml 中的渠道版本，并通过 vswhere.exe（及常见回退路径）定位 MSVC。

$ErrorActionPreference = 'Stop'

$repoRoot = Split-Path -Parent (Split-Path -Parent $PSScriptRoot)
$toolchainFile = Join-Path $repoRoot 'desktop\rust-toolchain.toml'
$toolchainChannel = 'stable'
if (Test-Path -LiteralPath $toolchainFile) {
  $toolchainContent = Get-Content -LiteralPath $toolchainFile -Raw -Encoding utf8
  if ($toolchainContent -match '(?m)^\s*channel\s*=\s*"([^"]+)"') {
    $toolchainChannel = $Matches[1].Trim()
  }
}

$toolchainsRoot = Join-Path $env:USERPROFILE '.rustup\toolchains'
$toolchainCandidates = @(
  (Join-Path $toolchainsRoot "$toolchainChannel-x86_64-pc-windows-msvc\bin"),
  (Join-Path $toolchainsRoot 'stable-x86_64-pc-windows-msvc\bin'),
  (Join-Path $env:USERPROFILE '.cargo\bin')
)
$toolchainBin = $toolchainCandidates | Where-Object { Test-Path -LiteralPath (Join-Path $_ 'cargo.exe') } | Select-Object -First 1
if (-not $toolchainBin) {
  throw "未找到 Rust 工具链（期望渠道: $toolchainChannel，已检查: $($toolchainCandidates -join ', ')）"
}
$env:PATH = "$toolchainBin;$env:PATH"
$env:CARGO_HOME = Join-Path $env:USERPROFILE '.cargo'

function Find-VcVars64 {
  $vswhereCandidates = @(
    (Join-Path ${env:ProgramFiles(x86)} 'Microsoft Visual Studio\Installer\vswhere.exe'),
    (Join-Path $env:ProgramFiles 'Microsoft Visual Studio\Installer\vswhere.exe')
  ) | Where-Object { $_ -and (Test-Path -LiteralPath $_) }

  foreach ($vswhere in $vswhereCandidates) {
    $installPath = (& $vswhere -latest -products * -requires Microsoft.VisualStudio.Component.VC.Tools.x86.x64 -property installationPath 2>$null | Select-Object -First 1)
    if ($installPath) {
      $candidate = Join-Path $installPath.Trim() 'VC\Auxiliary\Build\vcvars64.bat'
      if (Test-Path -LiteralPath $candidate) { return $candidate }
    }
  }

  foreach ($root in @(${env:ProgramFiles(x86)}, $env:ProgramFiles) | Where-Object { $_ }) {
    $vsRoot = Join-Path $root 'Microsoft Visual Studio'
    if (-not (Test-Path -LiteralPath $vsRoot)) { continue }
    $found = Get-ChildItem -LiteralPath $vsRoot -Directory -ErrorAction SilentlyContinue |
      Sort-Object Name -Descending |
      ForEach-Object {
        foreach ($edition in @('BuildTools', 'Community', 'Professional', 'Enterprise')) {
          $candidate = Join-Path $_.FullName "$edition\VC\Auxiliary\Build\vcvars64.bat"
          if (Test-Path -LiteralPath $candidate) { return $candidate }
        }
      } |
      Select-Object -First 1
    if ($found) { return $found }
  }
  return $null
}

$vcvars64 = Find-VcVars64
if (-not $vcvars64) {
  throw '未找到 MSVC vcvars64.bat（请安装 Visual Studio C++ Build Tools）'
}

# 通过 vcvars64 获取 MSVC 链接环境（子进程 cmd 输出解析，避免改变当前控制台代码页）
$bat = Join-Path $env:TEMP "chaoxing-vcenv-$(Get-Random).bat"
@(
  '@echo off'
  "call `"$vcvars64`" >nul 2>&1"
  'if errorlevel 1 exit /b %errorlevel%'
  'set'
) | Set-Content -LiteralPath $bat -Encoding ascii
try {
  $vcOutput = & cmd.exe /d /c "`"$bat`""
  if ($LASTEXITCODE -ne 0) { throw "vcvars64 failed with exit code $LASTEXITCODE" }
  $envLines = $vcOutput | Select-String -Pattern '^(LIB|INCLUDE|Path)=' -SimpleMatch:$false
} finally {
  Remove-Item -LiteralPath $bat -ErrorAction SilentlyContinue
}
foreach ($line in $envLines) {
  $name, $value = $line.Line -split '=', 2
  switch ($name) {
    'LIB' { $env:LIB = $value }
    'INCLUDE' { $env:INCLUDE = $value }
    'Path' { $env:VCVARS_PATH = $value }
  }
}
# 把 vcvars 的 PATH 中的 MSVC/SDK 目录并入当前 PATH（放在最前，保证 link.exe 可被 cargo 找到）
if ($env:VCVARS_PATH) {
  $vcDirs = ($env:VCVARS_PATH -split ';') | Where-Object { $_ -match 'MSVC|Windows Kits' }
  foreach ($dir in $vcDirs) { if (Test-Path -LiteralPath $dir) { $env:PATH = "$dir;$env:PATH" } }
  Remove-Item Env:VCVARS_PATH -ErrorAction SilentlyContinue
}
$cargoVersion = & cargo --version
if ($LASTEXITCODE -ne 0) { throw "cargo failed with exit code $LASTEXITCODE" }
Write-Host "Rust 工具链（$toolchainChannel）与 MSVC 链接环境已就绪: $cargoVersion"
