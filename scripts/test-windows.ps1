# Runs the Go tests or the frontend tests on a Windows PC with a clean test environment.
#
#   scripts\test-windows.ps1 go [go test arguments]    default: -count=1 -p 2 ./...
#   scripts\test-windows.ps1 frontend [vitest arguments]
#
# Two things on a developer PC make tests fail that do not fail in CI:
#  1. The user temp folder. Windows sandbox tools add write rights for other
#     accounts to %TEMP%. The Codex folder check refuses a path below such a folder.
#     This script uses a clean folder below the user profile for TEMP and TMP.
#     The folder must not be below .ao. AO treats that folder as program state.
#  2. AO_* variables. An AO session exports them into its shell. Tests must not
#     read them. This script removes them before the run.
param(
	[Parameter(Mandatory = $true, Position = 0)][ValidateSet("go", "frontend")][string]$Suite,
	[Parameter(ValueFromRemainingArguments = $true)][string[]]$Arguments
)

$ErrorActionPreference = "Stop"
$repo = Split-Path -Parent $PSScriptRoot

# A fresh folder for every run, so that nothing stays from an earlier run.
$clean = Join-Path (Join-Path $env:USERPROFILE "ao-test-tmp") ([guid]::NewGuid().ToString("N"))
New-Item -ItemType Directory -Force $clean | Out-Null
$env:TEMP = $clean
$env:TMP = $clean

$sessionVariables = @(Get-ChildItem Env: | Where-Object { $_.Name -like "AO_*" } | ForEach-Object { $_.Name })
foreach ($name in $sessionVariables) { [Environment]::SetEnvironmentVariable($name, $null, "Process") }

if ($Suite -eq "go") {
	if (-not $Arguments) { $Arguments = @("-count=1", "-p", "2", "./...") }
	Push-Location (Join-Path $repo "backend")
	try { go test @Arguments } finally { Pop-Location }
} else {
	Push-Location (Join-Path $repo "frontend")
	try { npx vitest run @Arguments } finally { Pop-Location }
}
$exitCode = $LASTEXITCODE
Remove-Item -Recurse -Force $clean -ErrorAction SilentlyContinue
exit $exitCode
