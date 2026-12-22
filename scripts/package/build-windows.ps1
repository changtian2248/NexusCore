#requires -Version 5.1
<#
.SYNOPSIS
  NexusCore Windows packaging script: NSIS installer, portable zip and build-info.txt.

.DESCRIPTION
  Builds @nexuscore/contracts, @nexuscore/server, @nexuscore/renderer and the Tauri shell
  (apps\desktop\src-tauri, offline cargo), assembles <OutputDir>\staging and produces:
    - <OutputDir>\NexusCore-Setup-0.1.0-win-x64.exe          (NSIS, unsigned)
    - <OutputDir>\NexusCore-0.1.0-win-x64-portable.zip
    - <OutputDir>\build-info.txt                             (UTC time, version, unsigned notice, SHA256)
  Installer/zip are optional through -SkipInstaller / -SkipPortable.
  The Tauri shell binary is read from .dispatch\cargo-target\release\nexuscore-desktop.exe
  (stamped after every real build; see -SkipBuild).

  NOTE: this file is intentionally ASCII-only. Windows PowerShell 5.1 reads BOM-less scripts
  as ANSI, so the non-ASCII manual file name is assembled from Unicode code points below.

.PARAMETER Configuration
  Fixed to Release.

.PARAMETER SkipBuild
  Skip the pnpm and cargo build phases; reuse existing build outputs and the existing
  .dispatch\cargo-target\release\nexuscore-desktop.exe. The outputs must carry a build
  stamp matching the current workspace (scripts/package/build-info.mjs); a stale exe
  paired with newer sources is refused, not packaged.

.PARAMETER Offline
  Force cargo --offline (a developer machine with a pre-warmed crate cache). The default
  allows cargo to fetch crates, because a clean CI runner has no such cache and the old
  offline default meant only one machine on earth could build this.

.PARAMETER SkipInstaller
  Do not build the NSIS installer (portable staging + zip only).

.PARAMETER SkipPortable
  Do not create the portable zip.

.PARAMETER NodeExe
  node.exe bundled into resources\node\node.exe (default: node on PATH, Node 24+).

.PARAMETER Makensis
  makensis.exe path (default C:\Program Files (x86)\NSIS\makensis.exe).

.PARAMETER Arch
  Target Windows architecture: x64 (default) or arm64.

.PARAMETER CargoTarget
  Optional Rust target triple (e.g. aarch64-pc-windows-msvc). When set, cargo builds
  with --target and the Tauri binary is read from .dispatch\cargo-target\<CargoTarget>\release.

.PARAMETER OutputDir
  Output directory; relative paths are resolved against the repo root (default dist-package).

.EXAMPLE
  powershell -NoProfile -ExecutionPolicy Bypass -File scripts\package\build-windows.ps1
  powershell -NoProfile -ExecutionPolicy Bypass -File scripts\package\build-windows.ps1 -SkipBuild
  powershell -NoProfile -ExecutionPolicy Bypass -File scripts\package\build-windows.ps1 -SkipInstaller -SkipPortable
#>
[CmdletBinding()]
param(
  [ValidateSet('Release')]
  [string]$Configuration = 'Release',
  [switch]$SkipBuild,
  [switch]$Offline,
  [switch]$SkipInstaller,
  [switch]$SkipPortable,
  [string]$NodeExe = '',
  [string]$Makensis = 'C:\Program Files (x86)\NSIS\makensis.exe',
  [ValidateSet('x64', 'arm64')]
  [string]$Arch = 'x64',
  [string]$CargoTarget = '',
  [string]$OutputDir = 'dist-package'
)

Set-StrictMode -Version 2.0
$ErrorActionPreference = 'Stop'

# One source for the version: the root package.json. Hardcoding it here (and in
# the Linux script, and in the NSIS default) is how artifacts drift apart.
$script:Version = $null
$script:Prefix = '[build-windows]'

function Write-Step {
  param([string]$Message)
  Write-Host ("{0} {1}" -f $script:Prefix, $Message)
}

function Stop-Build {
  param([string]$Message)
  [Console]::Error.WriteLine(("{0} ERROR: {1}" -f $script:Prefix, $Message))
  exit 1
}

function Invoke-Pnpm {
  param(
    [string]$Label,
    [string[]]$Arguments
  )
  # On Windows `pnpm` resolves to pnpm.ps1, which may be blocked by ExecutionPolicy.
  # Prefer pnpm.cmd (real shim); fall back to `cmd.exe /d /s /c pnpm ...` and check $LASTEXITCODE.
  $pnpmCmd = Get-Command -Name 'pnpm.cmd' -ErrorAction SilentlyContinue
  Write-Step ("running pnpm: {0}" -f $Label)
  if ($null -ne $pnpmCmd) {
    & $pnpmCmd.Source @Arguments
  } else {
    $quoted = $Arguments | ForEach-Object {
      if ($_ -match '\s') { '"' + $_ + '"' } else { $_ }
    }
    & cmd.exe /d /s /c ('pnpm ' + ($quoted -join ' '))
  }
  if ($LASTEXITCODE -ne 0) {
    Stop-Build ("pnpm {0} failed with exit code {1}" -f $Label, $LASTEXITCODE)
  }
}

function Copy-FileStrict {
  param(
    [string]$Source,
    [string]$Destination,
    [string]$Label
  )
  if (-not (Test-Path -LiteralPath $Source -PathType Leaf)) {
    Stop-Build ("missing {0}: {1}" -f $Label, $Source)
  }
  $parent = Split-Path -Parent $Destination
  if ($parent -and -not [System.IO.Directory]::Exists($parent)) {
    [void][System.IO.Directory]::CreateDirectory($parent)
  }
  [System.IO.File]::Copy($Source, $Destination, $true)
}

function Get-Sha256 {
  param([string]$Path)
  return (Get-FileHash -LiteralPath $Path -Algorithm SHA256).Hash.ToLowerInvariant()
}

function Assert-PeArch {
  param(
    [string]$Path,
    [string]$ExpectedArch,
    [string]$Label
  )
  $expectedMachine = if ($ExpectedArch -eq 'arm64') { 0xAA64 } else { 0x8664 }
  $stream = [System.IO.File]::OpenRead($Path)
  try {
    $reader = New-Object System.IO.BinaryReader($stream)
    if ($stream.Length -lt 0x40) { Stop-Build ("PE file too small for {0}: {1}" -f $Label, $Path) }
    $mz = $reader.ReadUInt16()
    if ($mz -ne 0x5A4D) { Stop-Build ("invalid PE MZ header for {0}: {1}" -f $Label, $Path) }
    $stream.Position = 0x3C
    $peOffset = $reader.ReadInt32()
    if ($peOffset -lt 0 -or ($peOffset + 6) -gt $stream.Length) { Stop-Build ("invalid PE offset for {0}: {1}" -f $Label, $Path) }
    $stream.Position = $peOffset
    $sig = $reader.ReadUInt32()
    if ($sig -ne 0x00004550) { Stop-Build ("invalid PE signature for {0}: {1}" -f $Label, $Path) }
    $machine = $reader.ReadUInt16()
    if ($machine -ne $expectedMachine) {
      Stop-Build ("PE architecture mismatch for {0} ({1}): expected {2} (0x{3:X4}), got 0x{4:X4}" -f $Label, $Path, $ExpectedArch, $expectedMachine, $machine)
    }
    Write-Step ("PE arch verified for {0}: {1} (0x{2:X4})" -f $Label, $ExpectedArch, $machine)
  } finally {
    $stream.Dispose()
  }
}

try {
  # ---------------------------------------------------------------------------
  # 1. Locate repo root and resolve paths
  # ---------------------------------------------------------------------------
  $repoRoot = [System.IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..\..'))
  if (-not (Test-Path -LiteralPath (Join-Path $repoRoot 'package.json') -PathType Leaf)) {
    Stop-Build ("repo root not found from script location: {0}" -f $PSScriptRoot)
  }
  Set-Location -LiteralPath $repoRoot
  $script:Version = (& node (Join-Path $repoRoot 'scripts\package\build-info.mjs') version | Select-Object -First 1).Trim()
  if ([string]::IsNullOrWhiteSpace($script:Version)) { Stop-Build 'could not read the product version from package.json' }
  $platform = "win-{0}" -f $Arch
  Write-Step ("repo root: {0}" -f $repoRoot)
  Write-Step ("packaging NexusCore {0} ({1}, configuration {2}; unsigned build)" -f $script:Version, $platform, $Configuration)

  if ([System.IO.Path]::IsPathRooted($OutputDir)) {
    $outputDirAbs = [System.IO.Path]::GetFullPath($OutputDir)
  } else {
    $outputDirAbs = [System.IO.Path]::GetFullPath((Join-Path $repoRoot $OutputDir))
  }
  $outputLeaf = Split-Path -Leaf $outputDirAbs
  if ([string]::IsNullOrWhiteSpace($outputLeaf)) {
    Stop-Build ("invalid -OutputDir: {0}" -f $OutputDir)
  }
  $stagingDir = Join-Path $outputDirAbs 'staging'
  $logsDir = Join-Path $outputDirAbs 'logs'
  if (-not [System.IO.Directory]::Exists($outputDirAbs)) {
    [void][System.IO.Directory]::CreateDirectory($outputDirAbs)
  }
  if (-not [System.IO.Directory]::Exists($logsDir)) {
    [void][System.IO.Directory]::CreateDirectory($logsDir)
  }
  Write-Step ("output dir: {0}" -f $outputDirAbs)

  $tauriManifest = Join-Path $repoRoot 'apps\desktop\src-tauri\Cargo.toml'
  if ([string]::IsNullOrWhiteSpace($CargoTarget)) {
    $cargoReleaseDir = Join-Path $repoRoot '.dispatch\cargo-target\release'
  } else {
    $cargoReleaseDir = Join-Path $repoRoot ('.dispatch\cargo-target\' + $CargoTarget + '\release')
  }
  $tauriExeSource = Join-Path $cargoReleaseDir 'nexuscore-desktop.exe'
  $gatewaySource = Join-Path $repoRoot 'apps\desktop\gateway\server.mjs'
  $rendererDist = Join-Path $repoRoot 'apps\desktop\renderer\dist'
  $serverDistMain = Join-Path $repoRoot 'apps\server\dist\main.js'
  $nsiPath = Join-Path $repoRoot 'packaging\windows\nexuscore.nsi'

  # Manual base name = 4 CJK code points U+4F7F U+7528 U+624B U+518C followed by "_zh-CN.md"
  # (kept as code points because this script is ASCII-only for Windows PowerShell 5.1).
  $manualBase = ([char]0x4F7F).ToString() + [char]0x7528 + [char]0x624B + [char]0x518C
  $manualSource = Join-Path $repoRoot ('docs\' + $manualBase + '_zh-CN.md')
  $manualDest = Join-Path $stagingDir ('resources\docs\' + $manualBase + '.md')

  $installerPath = Join-Path $outputDirAbs ("NexusCore-Setup-{0}-{1}.exe" -f $script:Version, $platform)
  $portablePath = Join-Path $outputDirAbs ("NexusCore-{0}-{1}-portable.zip" -f $script:Version, $platform)

  # ---------------------------------------------------------------------------
  # 2. Build phases (skipped with -SkipBuild)
  # ---------------------------------------------------------------------------
  if (-not $SkipBuild) {
    if (-not (Test-Path -LiteralPath $tauriManifest -PathType Leaf)) {
      Stop-Build ("missing Tauri shell manifest: {0}. apps\desktop\src-tauri should be in the repo; check the checkout." -f $tauriManifest)
    }

    Invoke-Pnpm -Label '@nexuscore/contracts build' -Arguments @('--filter', '@nexuscore/contracts', 'build')
    Invoke-Pnpm -Label '@nexuscore/server build' -Arguments @('--filter', '@nexuscore/server', 'build')
    Invoke-Pnpm -Label '@nexuscore/renderer build' -Arguments @('--filter', '@nexuscore/renderer', 'build')

    foreach ($artifact in @($serverDistMain, (Join-Path $rendererDist 'host.html'), (Join-Path $rendererDist 'index.html'))) {
      if (-not (Test-Path -LiteralPath $artifact -PathType Leaf)) {
        Stop-Build ("expected build artifact missing after pnpm builds: {0}" -f $artifact)
      }
    }

    $cargoLog = Join-Path $logsDir 'cargo-build.log'
    $targetFlag = if ([string]::IsNullOrWhiteSpace($CargoTarget)) { '' } else { ' --target "' + $CargoTarget + '"' }
    if ($Offline) {
      Write-Step 'running cargo build --release --offline (Tauri shell; log: <OutputDir>\logs\cargo-build.log)'
      $cargoCommand = 'set CARGO_NET_OFFLINE=true&& cargo build --release --offline --locked' + $targetFlag + ' --manifest-path "apps\desktop\src-tauri\Cargo.toml" --target-dir ".dispatch\cargo-target" > "' + $cargoLog + '" 2>&1'
    } else {
      Write-Step 'running cargo build --release --locked (Tauri shell, online fetch allowed; log: <OutputDir>\logs\cargo-build.log)'
      $cargoCommand = 'cargo build --release --locked' + $targetFlag + ' --manifest-path "apps\desktop\src-tauri\Cargo.toml" --target-dir ".dispatch\cargo-target" > "' + $cargoLog + '" 2>&1'
    }
    & cmd.exe /d /s /c $cargoCommand
    $cargoExit = $LASTEXITCODE
    if ($cargoExit -ne 0) {
      if (Test-Path -LiteralPath $cargoLog -PathType Leaf) {
        Write-Host ("{0} ---- last 30 lines of {1} ----" -f $script:Prefix, $cargoLog)
        Get-Content -LiteralPath $cargoLog -Tail 30 | ForEach-Object { Write-Host ("  {0}" -f $_) }
      }
      Stop-Build ("cargo build failed with exit code {0}. With -Offline the local crate cache must be complete; without it cargo needs network access to crates.io. Full log: {1}" -f $cargoExit, $cargoLog)
    }
    & node (Join-Path $repoRoot 'scripts\package\build-info.mjs') stamp $cargoReleaseDir
    if ($LASTEXITCODE -ne 0) { Stop-Build 'could not stamp the build outputs' }
  } else {
    Write-Step 'skipping build phases (-SkipBuild); verifying the outputs match this workspace'
    & node (Join-Path $repoRoot 'scripts\package\build-info.mjs') 'verify-stamp' $cargoReleaseDir
    if ($LASTEXITCODE -ne 0) { Stop-Build 'refusing to package stale build outputs (see above)' }
  }

  if (-not (Test-Path -LiteralPath $tauriExeSource -PathType Leaf)) {
    Stop-Build ("Tauri shell binary not found: {0}. Run without -SkipBuild, or check that the cargo build actually succeeded." -f $tauriExeSource)
  }

  # ---------------------------------------------------------------------------
  # 3. Assemble staging directory (<OutputDir>\staging)
  # ---------------------------------------------------------------------------
  # Only <OutputDir>\staging (owned by this script) is ever deleted; guard against path escapes.
  if (-not $stagingDir.StartsWith($outputDirAbs + [System.IO.Path]::DirectorySeparatorChar, [System.StringComparison]::OrdinalIgnoreCase)) {
    Stop-Build ("refusing to clean staging directory outside output dir: {0}" -f $stagingDir)
  }
  if ([System.IO.Directory]::Exists($stagingDir)) {
    Write-Step ("cleaning staging dir: {0}" -f $stagingDir)
    [System.IO.Directory]::Delete($stagingDir, $true)
  }
  [void][System.IO.Directory]::CreateDirectory($stagingDir)

  $resourcesDir = Join-Path $stagingDir 'resources'
  $appDir = Join-Path $resourcesDir 'app'
  $runtimeDir = Join-Path $appDir 'runtime'
  [void][System.IO.Directory]::CreateDirectory($appDir)

  # 3.1 Runtime: server dist + hoisted production node_modules + package.json
  Invoke-Pnpm -Label 'deploy @nexuscore/server -> resources\app\runtime' -Arguments @('--filter', '@nexuscore/server', 'deploy', '--prod', '--config.node-linker=hoisted', $runtimeDir)
  foreach ($required in @((Join-Path $runtimeDir 'dist\main.js'), (Join-Path $runtimeDir 'dist\cli\main.js'), (Join-Path $runtimeDir 'node_modules\fastify\fastify.js'), (Join-Path $runtimeDir 'package.json'))) {
    if (-not (Test-Path -LiteralPath $required -PathType Leaf)) {
      Stop-Build ("runtime deploy incomplete, missing: {0}" -f $required)
    }
  }

  # D19: sources and tests stay out of the installer. The files whitelist in
  # package.json governs the deploy; this asserts it, so a broken whitelist
  # turns packaging red instead of shipping test/ to users.
  foreach ($leaked in @('src', 'test', 'dist-test', 'node_modules\@nexuscore\contracts\src', 'node_modules\@nexuscore\contracts\test')) {
    if (Test-Path -LiteralPath (Join-Path $runtimeDir $leaked)) {
      Stop-Build ("runtime deploy leaked sources/tests into the package: {0}" -f (Join-Path $runtimeDir $leaked))
    }
  }
  # Strip source maps and TypeScript declaration files from packaged runtime (dev dist keeps them).
  foreach ($stripDir in @((Join-Path $runtimeDir 'dist'), (Join-Path $runtimeDir 'node_modules\@nexuscore\contracts\dist'))) {
    if (Test-Path -LiteralPath $stripDir) {
      Get-ChildItem -LiteralPath $stripDir -Recurse -File |
        Where-Object { $_.Name -like '*.js.map' -or $_.Name -like '*.d.ts' } |
        Remove-Item -Force
    }
  }

  # Build info inside the package: server / CLI / About page all read it, so
  # "which code is this user running" has one answer, the commit.
  & node (Join-Path $repoRoot 'scripts\package\build-info.mjs') write (Join-Path $resourcesDir 'build-info.json') $platform
  if ($LASTEXITCODE -ne 0) { Stop-Build 'could not write resources\build-info.json' }

  # 3.2 Gateway (single zero-dependency ESM file; gateway tests are not shipped)
  Copy-FileStrict -Source $gatewaySource -Destination (Join-Path $appDir 'gateway\server.mjs') -Label 'gateway (apps\desktop\gateway\server.mjs; produced by M6-BE-01)'

  # 3.3 Renderer dist -> resources\app\renderer (host.html, index.html, assets\*)
  foreach ($required in @((Join-Path $rendererDist 'host.html'), (Join-Path $rendererDist 'index.html'))) {
    if (-not (Test-Path -LiteralPath $required -PathType Leaf)) {
      Stop-Build ("renderer build output missing: {0}. Run without -SkipBuild or build @nexuscore/renderer first." -f $required)
    }
  }
  $rendererOut = Join-Path $appDir 'renderer'
  [void][System.IO.Directory]::CreateDirectory($rendererOut)
  Copy-Item -Path (Join-Path $rendererDist '*') -Destination $rendererOut -Recurse -Force
  foreach ($required in @((Join-Path $rendererOut 'host.html'), (Join-Path $rendererOut 'index.html'), (Join-Path $rendererOut 'assets'))) {
    if (-not (Test-Path -LiteralPath $required)) {
      Stop-Build ("renderer copy incomplete, missing: {0}" -f $required)
    }
  }

  # 3.4 Bundled node.exe (Node.js 24+). Default: the node on PATH, then the
  # standard install location. The old default was one machine's absolute
  # path, which a clean CI runner does not have.
  if ([string]::IsNullOrWhiteSpace($NodeExe)) {
    $nodeCommand = Get-Command node -ErrorAction SilentlyContinue
    if ($null -ne $nodeCommand) { $NodeExe = $nodeCommand.Source }
    else { $NodeExe = 'C:\Program Files\nodejs\node.exe' }
  }
  if (-not (Test-Path -LiteralPath $NodeExe -PathType Leaf)) {
    Stop-Build ("node.exe not found: {0}. Install Node.js 24+ (https://nodejs.org) or pass -NodeExe <path to node.exe>." -f $NodeExe)
  }
  $nodeVersion = & $NodeExe -v 2>$null | Select-Object -First 1
  if ($LASTEXITCODE -ne 0 -or $null -eq $nodeVersion -or ([string]$nodeVersion) -notmatch '^v(\d+)\.') {
    Stop-Build ("could not read a valid Node.js version from {0}. Pass a Node 24+ binary via -NodeExe." -f $NodeExe)
  }
  $nodeMajor = [int]$Matches[1]
  if ($nodeMajor -lt 24) {
    Stop-Build ("Node.js 24+ is required for the bundled runtime (found {0} at {1}). Install Node 24+ or pass -NodeExe <path>." -f $nodeVersion, $NodeExe)
  }
  Write-Step ("bundling node {0} from {1}" -f $nodeVersion, $NodeExe)
  Copy-FileStrict -Source $NodeExe -Destination (Join-Path $resourcesDir 'node\node.exe') -Label 'node.exe'
  Assert-PeArch -Path (Join-Path $resourcesDir 'node\node.exe') -ExpectedArch $Arch -Label 'node.exe'

  # A11: npm must ship with the bundle. The install engine runs npm and the
  # target machine has no Node of its own, so a node-only bundle makes
  # one-click install fail on every clean machine. Official Windows layout
  # puts npm in node_modules\npm next to node.exe; the server looks there.
  $nodeDir = Split-Path -Parent $NodeExe
  $npmSource = $null
  foreach ($candidate in @((Join-Path $nodeDir 'node_modules\npm'), (Join-Path $nodeDir '..\lib\node_modules\npm'))) {
    if (Test-Path -LiteralPath (Join-Path $candidate 'bin\npm-cli.js') -PathType Leaf) { $npmSource = $candidate; break }
  }
  if ($null -eq $npmSource) {
    Stop-Build ("npm not found next to node.exe ({0}). Install official Node.js (it bundles npm); a node-only runtime cannot ship." -f $NodeExe)
  }
  $npmDest = Join-Path $resourcesDir 'node\node_modules\npm'
  New-Item -ItemType Directory -Force -Path (Split-Path -Parent $npmDest) | Out-Null
  Copy-Item -LiteralPath $npmSource -Destination $npmDest -Recurse -Force
  Write-Step ("bundling npm from {0}" -f $npmSource)
  # Build assertion: node + npm present, and the bundled Node satisfies the
  # engines intersection of the known harnesses (major >= 24 is not enough).
  & $NodeExe (Join-Path $repoRoot 'scripts\package\check-bundled-runtime.mjs') (Join-Path $resourcesDir 'node') 'node.exe'
  if ($LASTEXITCODE -ne 0) { Stop-Build "bundled runtime check failed (see above)" }

  # 3.5 Tauri shell -> NexusCore.exe
  Copy-FileStrict -Source $tauriExeSource -Destination (Join-Path $stagingDir 'NexusCore.exe') -Label ('Tauri shell (' + $tauriExeSource + ')')
  Assert-PeArch -Path (Join-Path $stagingDir 'NexusCore.exe') -ExpectedArch $Arch -Label 'NexusCore.exe'

  # 3.5b CLI shim -> bin\nexuscore.cmd
  # The installer puts <install>\bin on the user PATH, not the install root:
  # NexusCore.exe lives in the root, and PATHEXT would pick the .exe over a
  # .cmd of the same name every time. In bin\ there is nothing to shadow it.
  Copy-FileStrict -Source (Join-Path $repoRoot 'packaging\windows\nexuscore.cmd') -Destination (Join-Path $stagingDir 'bin\nexuscore.cmd') -Label 'CLI shim (packaging\windows\nexuscore.cmd)'

  # 3.6 Documents
  Copy-FileStrict -Source $manualSource -Destination $manualDest -Label ('Chinese user manual (docs\' + $manualBase + '_zh-CN.md)')
  Copy-FileStrict -Source (Join-Path $repoRoot 'docs\CLI_MANUAL_en.md') -Destination (Join-Path $resourcesDir 'docs\CLI_MANUAL_en.md') -Label 'docs\CLI_MANUAL_en.md'
  $cliManualZh = Get-ChildItem -LiteralPath (Join-Path $repoRoot 'docs') -Filter 'CLI_*_zh-CN.md' | Select-Object -First 1
  if ($null -eq $cliManualZh) { Stop-Build 'Chinese CLI manual not found under docs (CLI_*_zh-CN.md)' }
  Copy-FileStrict -Source $cliManualZh.FullName -Destination (Join-Path $resourcesDir ('docs\' + $cliManualZh.Name)) -Label 'Chinese CLI manual'
  Copy-FileStrict -Source (Join-Path $repoRoot 'docs\LICENSES.md') -Destination (Join-Path $resourcesDir 'docs\LICENSES.md') -Label 'docs\LICENSES.md'
  $readmeSource = Join-Path $repoRoot 'README.md'
  if (Test-Path -LiteralPath $readmeSource -PathType Leaf) {
    Copy-FileStrict -Source $readmeSource -Destination (Join-Path $resourcesDir 'README.md') -Label 'README.md'
  } else {
    Write-Step 'WARNING: README.md not found at repo root; skipping resources\README.md'
  }

  Write-Step ("staging ready: {0}" -f $stagingDir)

  # ---------------------------------------------------------------------------
  # 4. NSIS installer (skipped with -SkipInstaller)
  # ---------------------------------------------------------------------------
  if (-not $SkipInstaller) {
    if (-not (Test-Path -LiteralPath $Makensis -PathType Leaf)) {
      Stop-Build ("makensis.exe not found: {0}. Install NSIS 3.x, pass -Makensis <path>, or add -SkipInstaller to build only the portable package." -f $Makensis)
    }
    if (-not (Test-Path -LiteralPath $nsiPath -PathType Leaf)) {
      Stop-Build ("NSIS script not found: {0}" -f $nsiPath)
    }
    if ([System.IO.File]::Exists($installerPath)) {
      [System.IO.File]::Delete($installerPath)
    }
    Write-Step ("building NSIS installer: {0}" -f $installerPath)
    # Explicitly quote /D values so paths containing spaces survive the NSIS command-line parser.
    $nsiArgs = '/INPUTCHARSET UTF8 /DPRODUCT_VERSION={0} /DPRODUCT_ARCH={1} /DSTAGE_DIR="{2}" /DOUTPUT_FILE="{3}" "{4}"' -f $script:Version, $Arch, $stagingDir, $installerPath, $nsiPath
    $proc = Start-Process -FilePath $Makensis -ArgumentList $nsiArgs -NoNewWindow -Wait -PassThru
    if ($proc.ExitCode -ne 0) {
      Stop-Build ("makensis failed with exit code {0}" -f $proc.ExitCode)
    }
    if (-not (Test-Path -LiteralPath $installerPath -PathType Leaf)) {
      Stop-Build ("NSIS reported success but the installer was not produced: {0}" -f $installerPath)
    }
    $installerMb = [math]::Round(((Get-Item -LiteralPath $installerPath).Length / 1MB), 2)
    Write-Step ("installer built: {0} ({1} MB)" -f $installerPath, $installerMb)
  } else {
    Write-Step 'skipping NSIS installer (-SkipInstaller)'
  }

  # ---------------------------------------------------------------------------
  # 5. Portable zip (skipped with -SkipPortable)
  # ---------------------------------------------------------------------------
  if (-not $SkipPortable) {
    if ([System.IO.File]::Exists($portablePath)) {
      [System.IO.File]::Delete($portablePath)
    }
    Write-Step ("building portable zip: {0}" -f $portablePath)
    Compress-Archive -Path (Join-Path $stagingDir '*') -DestinationPath $portablePath -CompressionLevel Optimal -Force
    if (-not (Test-Path -LiteralPath $portablePath -PathType Leaf)) {
      Stop-Build ("portable zip was not produced: {0}" -f $portablePath)
    }
    $portableMb = [math]::Round(((Get-Item -LiteralPath $portablePath).Length / 1MB), 2)
    Write-Step ("portable zip built: {0} ({1} MB)" -f $portablePath, $portableMb)
  } else {
    Write-Step 'skipping portable zip (-SkipPortable)'
  }

  # ---------------------------------------------------------------------------
  # 6. build-info.txt (UTC time, version, unsigned notice, artifact SHA256)
  # ---------------------------------------------------------------------------
  $lines = New-Object System.Collections.Generic.List[string]
  $lines.Add('NexusCore Windows build info')
  $lines.Add('=============================')
  $lines.Add(('built_at_utc: {0}' -f [DateTime]::UtcNow.ToString('yyyy-MM-ddTHH:mm:ssZ')))
  $lines.Add(('version: {0}' -f $script:Version))
  $buildInfoJson = Get-Content -LiteralPath (Join-Path $resourcesDir 'build-info.json') -Raw | ConvertFrom-Json
  $lines.Add(('commit: {0}' -f $buildInfoJson.commit))
  $lines.Add(('dirty: {0}' -f $buildInfoJson.dirty))
  $lines.Add(('toolchain: {0}' -f ($buildInfoJson.toolchain | ConvertTo-Json -Compress)))
  $lines.Add(('configuration: {0}' -f $Configuration))
  $lines.Add(('platform: {0}' -f $platform))
  $lines.Add('signed: false (installer and binaries are NOT code-signed; Windows SmartScreen may warn on first run)')
  $lines.Add(('stage_dir: {0}' -f $stagingDir))
  $lines.Add(('skip_build: {0}' -f [bool]$SkipBuild))
  $lines.Add(('skip_installer: {0}' -f [bool]$SkipInstaller))
  $lines.Add(('skip_portable: {0}' -f [bool]$SkipPortable))
  $lines.Add(('node_exe: {0} ({1})' -f $NodeExe, $nodeVersion))
  $lines.Add('')
  $lines.Add('artifacts:')
  foreach ($artifact in @($installerPath, $portablePath)) {
    $leaf = Split-Path -Leaf $artifact
    if (Test-Path -LiteralPath $artifact -PathType Leaf) {
      $lines.Add(('  {0}' -f $leaf))
      $lines.Add(('    sha256: {0}' -f (Get-Sha256 -Path $artifact)))
      $lines.Add(('    bytes: {0}' -f (Get-Item -LiteralPath $artifact).Length))
    } else {
      $lines.Add(('  {0}: (not built)' -f $leaf))
    }
  }
  $lines.Add('')
  $lines.Add('staged_core:')
  $coreFiles = @(
    @{ Label = 'NexusCore.exe'; Path = (Join-Path $stagingDir 'NexusCore.exe') },
    @{ Label = 'resources/node/node.exe'; Path = (Join-Path $resourcesDir 'node\node.exe') },
    @{ Label = 'resources/app/gateway/server.mjs'; Path = (Join-Path $appDir 'gateway\server.mjs') }
  )
  foreach ($core in $coreFiles) {
    if (Test-Path -LiteralPath $core.Path -PathType Leaf) {
      $lines.Add(('  {0}' -f $core.Label))
      $lines.Add(('    sha256: {0}' -f (Get-Sha256 -Path $core.Path)))
      $lines.Add(('    bytes: {0}' -f (Get-Item -LiteralPath $core.Path).Length))
    }
  }
  $buildInfoPath = Join-Path $outputDirAbs 'build-info.txt'
  $utf8NoBom = New-Object System.Text.UTF8Encoding($false)
  [System.IO.File]::WriteAllText($buildInfoPath, (($lines -join "`n") + "`n"), $utf8NoBom)
  Write-Step ("build info written: {0}" -f $buildInfoPath)

  # ---------------------------------------------------------------------------
  # 7. Summary
  # ---------------------------------------------------------------------------
  $installerSummary = '(not built)'
  if (Test-Path -LiteralPath $installerPath -PathType Leaf) { $installerSummary = $installerPath }
  $portableSummary = '(not built)'
  if (Test-Path -LiteralPath $portablePath -PathType Leaf) { $portableSummary = $portablePath }
  Write-Step 'summary:'
  Write-Host ("  staging      : {0}" -f $stagingDir)
  Write-Host ("  installer    : {0}" -f $installerSummary)
  Write-Host ("  portable zip : {0}" -f $portableSummary)
  Write-Host ("  build info   : {0}" -f $buildInfoPath)
  Write-Host ("{0} done (UNSIGNED build)." -f $script:Prefix)
  exit 0
} catch {
  Stop-Build ("unexpected failure: {0}" -f $_.Exception.Message)
}
