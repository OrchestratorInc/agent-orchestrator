#requires -Version 7.4
[CmdletBinding()]
param(
    [string] $DataDir = (Join-Path $env:LOCALAPPDATA 'AO\remote-browser-poc'),
    [ValidateRange(1, 65535)][int] $Port = 8080,
    [ValidateRange(1, 65535)][int] $CdpPort = 9222,
    [string] $TokenFile
)

$ErrorActionPreference = 'Stop'
$PSNativeCommandUseErrorActionPreference = $true
if (-not $IsWindows) { throw 'The browser host launcher requires Windows.' }
if ($Port -eq $CdpPort) { throw 'Choose different ports for AO and Chromium.' }

$token = if ($TokenFile) { ([string](Get-Content -LiteralPath $TokenFile -Raw)).Trim() } else { $env:RB_TOKEN }
if ($token -cnotmatch '\A\S{16,}\z') {
    throw 'Set RB_TOKEN or supply a token file with at least 16 non-whitespace characters.'
}

$dist = Join-Path $PSScriptRoot 'dist'
$rbhost = Join-Path $dist 'rbhost.exe'
$chrome = Join-Path $dist 'chrome-win64\chrome.exe'
$agentBrowser = Join-Path $dist 'agent-browser\agent-browser.exe'
foreach ($binary in $rbhost, $chrome, $agentBrowser) {
    if (-not [IO.File]::Exists($binary)) { throw 'Run Prepare-Host.ps1 to prepare the Windows browser binaries.' }
}

$profile = [IO.Directory]::CreateDirectory(
    $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($DataDir)).FullName
# Keep two invocations from removing Chrome's stale locks in the same profile.
try {
    $lock = [IO.File]::Open((Join-Path $profile 'launcher.lock'), 'OpenOrCreate', 'ReadWrite', 'None')
} catch [IO.IOException] {
    throw 'Could not lock the browser data directory. Check for another launcher using this profile.'
}

$previousToken = $env:RB_TOKEN
try {
    foreach ($listenPort in $Port, $CdpPort) {
        $listener = [Net.Sockets.TcpListener]::new([Net.IPAddress]::Loopback, $listenPort)
        try {
            $listener.ExclusiveAddressUse = $true
            $listener.Start()
        } catch [Net.Sockets.SocketException] {
            throw "Browser loopback port $listenPort is unavailable."
        } finally {
            $listener.Stop()
        }
    }
    $env:RB_TOKEN = $token
    # The Windows rbhost owns its Chrome and agent-browser child processes.
    & $rbhost -addr "127.0.0.1:$Port" -cdp-port $CdpPort -data $profile -chrome $chrome -ab $agentBrowser
} finally {
    $env:RB_TOKEN = $previousToken
    $lock.Dispose()
}
