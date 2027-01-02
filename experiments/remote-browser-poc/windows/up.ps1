#requires -Version 7.4
# Ctrl+C stops the container. Starting the same instance again preserves its browser sign-in.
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

# The browser and its profile use the local Windows Docker engine.
$endpoint = if ($env:DOCKER_HOST -and -not $env:DOCKER_CONTEXT) {
    $env:DOCKER_HOST
} else {
    docker context inspect --format '{{(index .Endpoints "docker").Host}}'
}
if ($endpoint -notmatch '^npipe:/+\./pipe/([^/\\]+)$') { throw 'Select a local Windows Docker named-pipe endpoint.' }
$pipeName = $Matches[1]
if ((docker version --format '{{.Server.Os}}/{{.Server.Arch}}') -ne 'windows/amd64') {
    throw 'Select a Windows/amd64 Docker engine. This image uses Windows Server 2022.'
}

# Serialize launches for this engine and instance, including launches from other desktop sessions.
$instance = ($pipeName + '/' + $Name).ToLowerInvariant()
$mutexKey = [Convert]::ToHexString([Security.Cryptography.SHA256]::HashData([Text.Encoding]::UTF8.GetBytes($instance)))
$mutex = [Threading.Mutex]::new($false, "Global\ao-rbpoc-$mutexKey")
$locked = $false
try {
    try { $locked = $mutex.WaitOne(0) } catch [Threading.AbandonedMutexException] { $locked = $true }
    if (-not $locked) { throw "A launcher for '$Name' is already active." }

    $nameFilter = 'name=^/' + [regex]::Escape($Name) + '$'
    $containerId = docker container ls --all --quiet --no-trunc --filter $nameFilter
    if (-not $containerId) {
        $containerId = & (Join-Path $PSScriptRoot 'New-BrowserContainer.ps1') -Name $Name -GoCommand $GoCommand `
            -SourceArchive $SourceArchive -ChromeArchive $ChromeArchive
    } else {
        if ($containerId -isnot [string] -or $containerId -cnotmatch '^[0-9a-f]{64}$') {
            throw "Docker returned an unexpected result for '$Name'."
        }
        $ownership = '{{index .Config.Labels "ao.experiment"}}|{{index .Config.Labels "ao.browser.instance"}}'
        if ((docker container inspect --format $ownership $containerId) -cne "remote-browser-poc|$Name") {
            throw "Container '$Name' belongs to another instance. Choose a different -Name."
        }
        $state = docker container inspect --format '{{.State.Status}}' $containerId
        if ($state -cnotin @('exited', 'created')) {
            throw "Container '$Name' is $state. Stop it before relaunching."
        }

        # Keep the token in memory. Never pass its value as a Docker argument or include it in errors.
        $settings = @{}
        foreach ($entry in (docker container inspect --format '{{json .Config.Env}}' $containerId | ConvertFrom-Json)) {
            $key, $value = $entry -split '=', 2
            $settings[$key] = $value
        }
        foreach ($key in @('RB_TOKEN', 'RB_LANG', 'RB_TZ', 'RB_SCHEME', 'RB_CHROME_LOG')) {
            if ([string]$settings[$key] -cne [string][Environment]::GetEnvironmentVariable($key)) {
                throw "$key has changed. Restore its original value or remove the stopped container to apply new settings."
            }
        }
    }

    docker start $containerId | Out-Null
    try {
        node (Join-Path $PSScriptRoot 'relay.cjs') $containerId $Port
    } finally {
        docker stop --time 15 $containerId | Out-Null
    }
} finally {
    if ($locked) { $mutex.ReleaseMutex() }
    $mutex.Dispose()
}
