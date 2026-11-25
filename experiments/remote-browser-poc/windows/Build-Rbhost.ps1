[CmdletBinding()]
param(
    [Parameter(Mandatory)][string]$OutputPath,
    [string]$GoCommand = 'go',
    [string]$SourceArchive
)

$ErrorActionPreference = 'Stop'
if ($env:OS -ne 'Windows_NT') { throw 'Run this build on Windows.' }
$pin = Get-Content -LiteralPath (Join-Path $PSScriptRoot '..\rbhost-source.json') -Raw | ConvertFrom-Json
if ($pin.commit -notmatch '^[0-9a-f]{40}$' -or $pin.sha256 -notmatch '^[0-9a-f]{64}$') {
    throw 'Invalid rbhost source pin.'
}
$output = $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($OutputPath)
if ($SourceArchive) { $SourceArchive = (Resolve-Path -LiteralPath $SourceArchive).Path }
$go = (Get-Command $GoCommand -CommandType Application).Source
$tempRoot = [IO.Path]::GetFullPath([IO.Path]::GetTempPath())
$name = 'ao-rbhost-' + [guid]::NewGuid().ToString('N')
$work = Join-Path $tempRoot $name
$previousWorkspace = $env:GOWORK
$previousCgo = $env:CGO_ENABLED
New-Item -ItemType Directory -Path $work | Out-Null

try {
    if (!$SourceArchive) {
        $SourceArchive = Join-Path $work 'source.tar.gz'
        $uri = "https://codeload.github.com/OrchestratorInc/agent-orchestrator/tar.gz/$($pin.commit)"
        Invoke-WebRequest -UseBasicParsing -Uri $uri -OutFile $SourceArchive
    }
    if ((Get-FileHash -LiteralPath $SourceArchive -Algorithm SHA256).Hash -ne $pin.sha256) {
        throw 'rbhost source archive does not match the pinned SHA-256.'
    }
    $prefix = "agent-orchestrator-$($pin.commit)/cloud"
    & tar.exe -xf $SourceArchive -C $work --strip-components 2 "$prefix/cmd/rbhost" "$prefix/internal/agentbrowser/host" "$prefix/go.sum"
    if ($LASTEXITCODE -ne 0) { throw 'Could not unpack the rbhost sources.' }

    Push-Location -LiteralPath $work
    try {
        & git apply --no-index --whitespace=error (Join-Path $PSScriptRoot 'rbhost-windows.patch')
        if ($LASTEXITCODE -ne 0) { throw 'Could not apply the Windows port to the pinned sources.' }
        # The standalone binary needs two modules from the historical go.sum.
        @'
module github.com/aoagents/agent-orchestrator/cloud

go 1.27.1

require (
    github.com/coder/websocket v1.8.15
    golang.org/x/sys v0.48.0
)
'@ | Set-Content -LiteralPath 'go.mod' -Encoding ascii
        $env:GOWORK = 'off'
        $env:CGO_ENABLED = '0'
        & $go test -mod=readonly ./...
        if ($LASTEXITCODE -ne 0) { throw 'rbhost tests failed.' }
        $null = [IO.Directory]::CreateDirectory([IO.Path]::GetDirectoryName($output))
        & $go build -mod=readonly -trimpath -o $output ./cmd/rbhost
        if ($LASTEXITCODE -ne 0) { throw 'rbhost build failed.' }
    } finally {
        Pop-Location
    }
} finally {
    $env:GOWORK = $previousWorkspace
    $env:CGO_ENABLED = $previousCgo
    $resolved = (Resolve-Path -LiteralPath $work).Path
    if ($resolved -eq [IO.Path]::Combine($tempRoot, $name)) {
        Remove-Item -LiteralPath $resolved -Recurse -Force
    }
}
