#requires -Version 7.4
[CmdletBinding()]
param(
    [Parameter(Mandatory)][string] $Name,
    [Parameter(Mandatory)][string] $GoCommand,
    [string] $SourceArchive,
    [string] $ChromeArchive
)
$ErrorActionPreference = 'Stop'
$PSNativeCommandUseErrorActionPreference = $true

$dist = Join-Path $PSScriptRoot 'dist'
New-Item -ItemType Directory -Force -Path $dist | Out-Null
$build = @{ OutputPath = (Join-Path $dist 'rbhost.exe'); GoCommand = $GoCommand }
if ($SourceArchive) { $build.SourceArchive = $SourceArchive }
& (Join-Path $PSScriptRoot 'Build-Rbhost.ps1') @build | Out-Host
# The stdlib-only bridge is independent of the caller's Go module and workspace.
$previousModuleMode = $env:GO111MODULE
try {
    $env:GO111MODULE = 'off'
    & $GoCommand build -trimpath -o (Join-Path $dist 'rbbridge.exe') (Join-Path $PSScriptRoot 'bridge/main.go') | Out-Host
} finally {
    $env:GO111MODULE = $previousModuleMode
}
& (Join-Path $PSScriptRoot 'Prepare-Chrome.ps1') -ChromeArchive $ChromeArchive | Out-Host
Push-Location -LiteralPath $dist
try {
    # Reuse AO's verified binaries and third-party notices.
    node (Join-Path $PSScriptRoot '../../../frontend/scripts/prepare-agent-browser.mjs') | Out-Host
} finally {
    Pop-Location
}
$image = docker build --quiet --tag rbpoc:windows $PSScriptRoot
if ($image -isnot [string] -or $image -cnotmatch '^sha256:[0-9a-f]{64}$') {
    throw 'Docker did not return the built image ID.'
}

# Use NAT for browser egress. The host relay reaches rbhost through docker exec.
$volume = & (Join-Path $PSScriptRoot 'Initialize-ProfileVolume.ps1') -Name $Name -Image $image
$runArgs = @('create', '--name', $Name, '--user', 'ContainerUser', '--network', 'nat', '--restart', 'on-failure:3',
    '--label', 'ao.experiment=remote-browser-poc', '--label', "ao.browser.instance=$Name", '--env', 'RB_TOKEN',
    '--mount', "type=volume,src=$volume,dst=C:\Users\ContainerUser\AppData\Local\rbpoc")
foreach ($key in @('RB_LANG', 'RB_TZ', 'RB_SCHEME', 'RB_CHROME_LOG')) {
    if ([Environment]::GetEnvironmentVariable($key)) { $runArgs += @('--env', $key) }
}
$containerId = docker @runArgs $image
if ($containerId -isnot [string] -or $containerId -cnotmatch '^[0-9a-f]{64}$') { throw 'Docker did not return a container ID.' }
$containerId
