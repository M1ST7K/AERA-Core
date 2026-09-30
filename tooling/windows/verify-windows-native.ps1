param(
  [switch]$Release
)

$ErrorActionPreference = 'Stop'
$root = Resolve-Path (Join-Path $PSScriptRoot '..\..')
Set-Location $root

if ([Environment]::OSVersion.Platform -ne [PlatformID]::Win32NT) {
  throw 'verify:windows-native must run on Windows.'
}

function Invoke-Checked {
  param(
    [Parameter(Mandatory = $true)][string]$File,
    [Parameter(Mandatory = $true)][string[]]$Arguments
  )
  & $File @Arguments
  if ($LASTEXITCODE -ne 0) {
    throw "$File $($Arguments -join ' ') failed with exit code $LASTEXITCODE"
  }
}

$cargoCommand = Get-Command cargo.exe -ErrorAction SilentlyContinue
if (-not $cargoCommand) {
  $bootstrapCandidates = @(
    $env:AERA_BUILD_ENV_CMD,
    (Join-Path $root.Path 'tooling\windows\aera-build-env.cmd')
  ) | Where-Object { $_ -and (Test-Path $_) }

  $bootstrap = $bootstrapCandidates | Select-Object -First 1
  if ($bootstrap) {
    & cmd.exe /d /s /c "call `"$bootstrap`" >nul && set" | ForEach-Object {
      if ($_ -match '^([^=]+)=(.*)$') {
        [Environment]::SetEnvironmentVariable($matches[1], $matches[2], 'Process')
      }
    }
    $cargoCommand = Get-Command cargo.exe -ErrorAction SilentlyContinue
  }
}

if (-not $cargoCommand) {
  throw 'cargo.exe was not found. Install Rust or set AERA_BUILD_ENV_CMD to a toolchain bootstrap .cmd.'
}
$cargo = $cargoCommand.Source

$gitCommand = Get-Command git.exe -ErrorAction SilentlyContinue
$gitCandidates = @(
  $(if ($gitCommand) { $gitCommand.Source }),
  (Join-Path $env:ProgramFiles 'Git\cmd\git.exe'),
  (Join-Path ([Environment]::GetFolderPath('UserProfile')) 'Tools\PortableGit\cmd\git.exe')
) | Where-Object { $_ -and (Test-Path $_) }
$git = $gitCandidates | Select-Object -First 1
if (-not $git) { throw 'git.exe was not found.' }

$sha = (& $git rev-parse HEAD).Trim()
if ($LASTEXITCODE -ne 0) { throw 'git rev-parse HEAD failed.' }
Write-Host "verify:windows-native start $sha"

if ($Release) {
  $dirty = & $git status --porcelain
  if ($LASTEXITCODE -ne 0) { throw 'git status failed.' }
  if ($dirty) {
    Write-Error 'verify:windows-native: dirty worktree (release mode)'
    $dirty | ForEach-Object { Write-Error $_ }
    exit 1
  }
}

$realTarget = 'app.aera.desktop/refresh-token'
$testTarget = 'app.aera.desktop/test-refresh-token-'
$beforeReal = @(& cmdkey /list | Select-String -SimpleMatch $realTarget).Count

Invoke-Checked 'pnpm' @('--filter', '@aera/desktop', 'build')

Push-Location 'apps/desktop/src-tauri'
try {
  Invoke-Checked $cargo @('fmt', '--check')
  Invoke-Checked $cargo @('clippy', '--locked', '--all-targets', '--', '-D', 'warnings')
  Invoke-Checked $cargo @('test', '--locked')
} finally {
  Pop-Location
}

$leftovers = @(& cmdkey /list | Select-String -SimpleMatch $testTarget)
if ($leftovers.Count -ne 0) {
  throw "Credential Manager test targets were not cleaned up: $($leftovers.Count)"
}

$afterReal = @(& cmdkey /list | Select-String -SimpleMatch $realTarget).Count
if ($beforeReal -ne $afterReal) {
  throw 'The real AERA refresh-token credential target changed during the native gate.'
}

if ($Release) {
  Write-Host 'verify:windows-native building release NSIS bundle'
  Push-Location 'apps/desktop'
  try {
    Invoke-Checked 'pnpm' @('tauri', 'build', '--bundles', 'nsis')
  } finally {
    Pop-Location
  }

  $bundles = @(Get-ChildItem 'apps/desktop/src-tauri/target/release/bundle/nsis/*.exe' -ErrorAction SilentlyContinue)
  if ($bundles.Count -lt 1) {
    throw 'Release NSIS build completed without producing an installer.'
  }
  Write-Host "verify:windows-native NSIS bundle ok ($($bundles.Count) installer(s))"
}

Write-Host 'verify:windows-native credential-store cleanup ok'
Write-Host "verify:windows-native end $sha"
