#Requires -Version 5.1
<#
.SYNOPSIS
  Tests scripts/install.ps1 against a real host package, in a throwaway profile:
  install.test.ps1 frontend\dist-host\ao-host-windows-x64.zip
  Fresh install, ao.cmd launcher, re-run as an upgrade, and refusal of a wrong
  checksum. Never touches the real %USERPROFILE%\.ao.
#>
[CmdletBinding()]
param(
	[Parameter(Mandatory = $true, Position = 0)]
	[string]$Bundle
)

$ErrorActionPreference = "Stop"
$installer = Join-Path $PSScriptRoot "install.ps1"
$bundlePath = (Resolve-Path $Bundle).Path
$root = Join-Path ([System.IO.Path]::GetTempPath()) ("ao-install-test-" + [Guid]::NewGuid().ToString("N"))
$homeDir = Join-Path $root "home"
New-Item -ItemType Directory -Force -Path $homeDir | Out-Null

function Fail([string]$Message) { Write-Host "FAIL: $Message" -ForegroundColor Red; exit 1 }
# PowerShell 7 renamed the link target property; read whichever this host has.
function LinkTargetOf([string]$Path) {
	$item = Get-Item -LiteralPath $Path -Force
	if ($item.PSObject.Properties["LinkTarget"] -and $item.LinkTarget) { return [string]$item.LinkTarget }
	return [string]$item.Target
}
# install.ps1 calls exit on failure, so it runs in a child process like install.sh does in install.test.sh.
function Invoke-Installer([string[]]$InstallerArgs) {
	# Out-Host keeps the installer's output out of this function's return value.
	& pwsh -NoProfile -File $installer @InstallerArgs | Out-Host
	$exit = $LASTEXITCODE
	return $exit
}
function Pass([string]$Message) { Write-Host "ok: $Message" }

try {
	$saved = @{
		USERPROFILE = $env:USERPROFILE
		HOME = $env:HOME
		AO_INSTALL_BIN_DIR = $env:AO_INSTALL_BIN_DIR
		AoPort = $env:AO_PORT
	}
	$env:USERPROFILE = $homeDir
	$env:HOME = $homeDir
	$env:AO_INSTALL_BIN_DIR = Join-Path $homeDir "bin"
	$env:AO_PORT = [string](20000 + (Get-Random -Maximum 20000))

	$digest = (Get-FileHash -Path $bundlePath -Algorithm SHA256).Hash.ToLowerInvariant()

	$code = Invoke-Installer @("-Bundle", $bundlePath, "-Sha256", $digest, "-NoPath")
	if ($code -ne 0) { Fail "fresh install exited $code" }

	$launcher = Join-Path $env:AO_INSTALL_BIN_DIR "ao.cmd"
	if (-not (Test-Path $launcher)) { Fail "$launcher was not written" }
	$content = Get-Content $launcher -Raw
	if ($content -notmatch "current\\resources\\daemon\\ao\.exe") { Fail "ao.cmd does not run the installed daemon: $content" }

	$current = Join-Path $homeDir ".ao\host\current"
	if (-not (Test-Path $current)) { Fail "$current was not created" }
	$first = LinkTargetOf $current
	if (-not $first) { Fail "$current is not a link" }

	$version = (& (Join-Path $current "resources\daemon\ao.exe") version) -split "\s+"
	if (-not $version[0]) { Fail "ao version printed nothing" }
	Pass "fresh install ($($version[0]))"

	# AppData is the profile's own folder: Windows processes create it on their own.
	$elsewhere = Get-ChildItem -Path $homeDir -Force | Where-Object { $_.Name -notin @(".ao", "bin", "AppData") }
	if ($elsewhere) { Fail "installer wrote outside ~\.ao and the bin folder: $($elsewhere.Name -join ', ')" }
	Pass "state only under ~\.ao (+ ao.cmd)"

	$code = Invoke-Installer @("-Bundle", $bundlePath, "-Sha256", $digest, "-NoPath")
	if ($code -ne 0) { Fail "re-run exited $code" }
	$second = LinkTargetOf $current
	if (-not $second) { Fail "re-run left current without a target" }
	if (-not (Test-Path (Join-Path $current "resources\daemon\ao.exe"))) { Fail "re-run left current pointing at $second, which has no daemon" }
	$again = (& (Join-Path $current "resources\daemon\ao.exe") version) -split "\s+"
	if ($again[0] -ne $version[0]) { Fail "re-run reports $($again[0]), want $($version[0])" }
	Pass "re-run installs a fresh release ($second)"

	$bad = "0" * 64
	$code = Invoke-Installer @("-Bundle", $bundlePath, "-Sha256", $bad, "-NoPath")
	if ($code -eq 0) { Fail "installer accepted a wrong checksum" }
	if ((LinkTargetOf $current) -ne $second) { Fail "a refused install changed current from $second" }
	Pass "a wrong checksum is refused and changes nothing"

	# A failed junction swap must leave the working installation in place.
	$env:AO_INSTALL_TEST_FAIL_ACTIVATION = "1"
	try { $code = Invoke-Installer @("-Bundle", $bundlePath, "-Sha256", $digest, "-NoPath") }
	finally { Remove-Item Env:AO_INSTALL_TEST_FAIL_ACTIVATION -ErrorAction SilentlyContinue }
	if ($code -eq 0) { Fail "installer reported success after a forced activation failure" }
	if (-not (Test-Path $current)) { Fail "a failed activation left $current missing" }
	$restored = LinkTargetOf $current
	if (-not $restored) { Fail "a failed activation left current without a target" }
	if ($restored -ne $second) { Fail "a failed activation left current at $restored, want $second" }
	if (-not (Test-Path (Join-Path $current "resources\daemon\ao.exe"))) { Fail "a failed activation left current without a daemon" }
	Pass "a failed activation restores the previous current ($second)"
}
finally {
	foreach ($key in $saved.Keys) {
		if ($null -eq $saved[$key]) { Remove-Item -Path "env:$key" -ErrorAction SilentlyContinue }
		else { Set-Item -Path "env:$key" -Value $saved[$key] }
	}
	Remove-Item -Recurse -Force $root -ErrorAction SilentlyContinue
}
