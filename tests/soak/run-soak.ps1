<#
.SYNOPSIS
  Run the local control-service reliability soak on an isolated loopback port.

.DESCRIPTION
  Wraps tests/soak/soak.js. Docker is required; Go and a local Go toolchain are
  not. The harness always uses CONTROL_PROVIDER=mock, AUDIO_SOURCE=synthetic and
  its own container/port. It never touches the live 8090/6080 stack.

.EXAMPLES
  # 3-minute verification (default)
  powershell -ExecutionPolicy Bypass -File tests/soak/run-soak.ps1

  # 24-hour, four-listener run
  powershell -ExecutionPolicy Bypass -File tests/soak/run-soak.ps1 -Mode soak

  # 5-minute custom run
  powershell -ExecutionPolicy Bypass -File tests/soak/run-soak.ps1 -Mode smoke -Duration 5m -Listeners 4
#>
param(
  [ValidateSet('smoke', 'soak')]
  [string]$Mode = 'smoke',
  [string]$Duration = '',
  [string]$Interval = '',
  [int]$Listeners = 0,
  [string]$Image = '',
  [switch]$Rebuild,
  [switch]$SkipBuild,
  [switch]$Keep,
  [int]$Port = 0,
  [string]$ResultsDir = ''
)

$ErrorActionPreference = 'Stop'
$repoRoot = (Resolve-Path (Join-Path $PSScriptRoot '..\..')).Path
$soakScript = Join-Path $PSScriptRoot 'soak.js'

if (-not (Get-Command node -ErrorAction SilentlyContinue)) {
  Write-Error 'Node.js 18+ is required on the host (Docker alone is not enough for the driver).'
  exit 3
}
if (-not (Get-Command docker -ErrorAction SilentlyContinue)) {
  Write-Error 'Docker is not on PATH. Start Docker Desktop and retry.'
  exit 3
}

$env:SOAK_MODE = $Mode
if ($Duration) { $env:SOAK_DURATION = $Duration }
if ($Interval) { $env:SOAK_INTERVAL = $Interval }
if ($Listeners -gt 0) { $env:SOAK_LISTENERS = "$Listeners" }
if ($Image) { $env:SOAK_IMAGE = $Image }
if ($ResultsDir) { $env:SOAK_RESULTS_DIR = $ResultsDir }
if ($Port -gt 0) { $env:SOAK_PORT = "$Port" }
if ($Rebuild) { $env:SOAK_REBUILD = 'true' }
if ($SkipBuild) { $env:SOAK_SKIP_BUILD = 'true' }
if ($Keep) { $env:SOAK_KEEP = 'true' }

Push-Location $repoRoot
try {
  & node $soakScript
  exit $LASTEXITCODE
}
finally {
  Pop-Location
}
