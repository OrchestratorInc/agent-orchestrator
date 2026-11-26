#requires -Version 7.4
# Run the browser until Ctrl+C. The named volume keeps its tabs and profile across runs.
[CmdletBinding()]
param(
    [ValidatePattern('^[a-zA-Z0-9][a-zA-Z0-9_.-]*$')]
    [string] $Name = 'rbpoc',
    [ValidateRange(1, 65535)]
    [int] $Port = 8080,
    [string] $GoCommand = 'go',
    [string] $SourceArchive,
    [string] $ChromeArchive
)
$ErrorActionPreference = 'Stop'
$PSNativeCommandUseErrorActionPreference = $true
if (-not $IsWindows) { throw 'The Windows launcher requires a Windows host.' }
if ($env:RB_TOKEN -notmatch '^\S{16,}$') { throw 'Set RB_TOKEN to a secret with at least 16 non-whitespace characters.' }

# Only accept an engine on this machine: the relay connects to its private NAT address.
$endpoint = if ($env:DOCKER_HOST -and -not $env:DOCKER_CONTEXT) {
    $env:DOCKER_HOST
} else {
    docker context inspect --format '{{(index .Endpoints "docker").Host}}'
}
if ($endpoint -notmatch '^npipe:/+\./pipe/[^/]+$') { throw 'Select a local Windows Docker named-pipe endpoint.' }
if ((docker version --format '{{.Server.Os}}/{{.Server.Arch}}') -ne 'windows/amd64') {
    throw 'Select a Windows/amd64 Docker engine. This image uses Windows Server 2022.'
}

$dist = Join-Path $PSScriptRoot 'dist'
New-Item -ItemType Directory -Force -Path $dist | Out-Null
$build = @{ OutputPath = (Join-Path $dist 'rbhost.exe'); GoCommand = $GoCommand }
if ($SourceArchive) { $build.SourceArchive = $SourceArchive }
& (Join-Path $PSScriptRoot 'Build-Rbhost.ps1') @build
& (Join-Path $PSScriptRoot 'Prepare-Chrome.ps1') -ChromeArchive $ChromeArchive
Push-Location -LiteralPath $dist
try {
    # Reuse AO's verified binaries and third-party notices.
    node (Join-Path $PSScriptRoot '../../../frontend/scripts/prepare-agent-browser.mjs')
} finally {
    Pop-Location
}
$image = docker build --quiet --tag rbpoc:windows $PSScriptRoot
if ($image -isnot [string] -or $image -cnotmatch '^sha256:[0-9a-f]{64}$') {
    throw 'Docker did not return the built image ID.'
}

# Windows NAT cannot bind a published port to one host IP. Leave the container
# unpublished and relay only Windows loopback. The token is inherited by name.
$volume = & (Join-Path $PSScriptRoot 'Initialize-ProfileVolume.ps1') -Name $Name -Image $image
$runArgs = @('create', '--name', $Name, '--user', 'ContainerUser', '--network', 'nat', '--restart', 'on-failure:3',
    '--label', 'ao.experiment=remote-browser-poc', '--env', 'RB_TOKEN',
    '--mount', "type=volume,src=$volume,dst=C:\Users\ContainerUser\AppData\Local\rbpoc")
foreach ($key in @('RB_LANG', 'RB_TZ', 'RB_SCHEME', 'RB_CHROME_LOG')) {
    if ([Environment]::GetEnvironmentVariable($key)) { $runArgs += @('--env', $key) }
}
$containerId = docker @runArgs $image
if ($containerId -notmatch '^[0-9a-f]{64}$') { throw 'Docker did not return a container ID.' }
try {
    docker start $containerId | Out-Null
    node (Join-Path $PSScriptRoot 'relay.cjs') $containerId $Port
} finally {
    # Address the container this invocation created, even if its name has changed.
    docker stop --time 15 $containerId | Out-Null
    docker rm $containerId | Out-Null
}
