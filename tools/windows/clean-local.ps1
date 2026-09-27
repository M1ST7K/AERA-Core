param(
  [switch]$DryRun
)

$ErrorActionPreference = 'Stop'
$root = (Resolve-Path (Join-Path $PSScriptRoot '..\..')).Path

function Get-PathBytes([string]$Path) {
  if (-not (Test-Path -LiteralPath $Path)) { return [int64]0 }
  $item = Get-Item -LiteralPath $Path -Force
  if (-not $item.PSIsContainer) { return [int64]$item.Length }
  $sum = (Get-ChildItem -LiteralPath $Path -Recurse -File -Force -ErrorAction SilentlyContinue |
    Measure-Object -Property Length -Sum).Sum
  if ($null -eq $sum) { return [int64]0 }
  return [int64]$sum
}

$targets = [System.Collections.Generic.List[string]]::new()
foreach ($relative in @(
  '.local\aera-target',
  'coverage',
  '.turbo'
)) {
  $targets.Add((Join-Path $root $relative))
}

foreach ($scope in @('apps', 'packages')) {
  $scopePath = Join-Path $root $scope
  if (Test-Path -LiteralPath $scopePath) {
    Get-ChildItem -LiteralPath $scopePath -Recurse -Directory -Force -ErrorAction SilentlyContinue |
      Where-Object { $_.Name -in @('dist', 'build', 'coverage') } |
      ForEach-Object { $targets.Add($_.FullName) }
  }
}

Get-ChildItem -LiteralPath $root -Directory -Force -ErrorAction SilentlyContinue |
  Where-Object { $_.Name -like '.tmp-chrome*' } |
  ForEach-Object { $targets.Add($_.FullName) }

$uniqueTargets = $targets | Sort-Object -Unique
$reclaimed = [int64]0

foreach ($target in $uniqueTargets) {
  if (-not (Test-Path -LiteralPath $target)) { continue }
  $bytes = Get-PathBytes $target
  $reclaimed += $bytes
  $relative = if ($target.StartsWith($root, [StringComparison]::OrdinalIgnoreCase)) {
    $target.Substring($root.Length).TrimStart('\')
  } else {
    $target
  }
  if ($DryRun) {
    Write-Output ("would-remove {0} ({1:N1} MiB)" -f $relative, ($bytes / 1MB))
  } else {
    Remove-Item -LiteralPath $target -Recurse -Force
    Write-Output ("removed {0} ({1:N1} MiB)" -f $relative, ($bytes / 1MB))
  }
}

$repoBytes = Get-PathBytes $root
Write-Output ("reclaimed={0:N1} MiB" -f ($reclaimed / 1MB))
Write-Output ("repo-size={0:N2} GiB" -f ($repoBytes / 1GB))
