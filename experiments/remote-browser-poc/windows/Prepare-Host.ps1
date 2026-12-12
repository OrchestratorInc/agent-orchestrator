#requires -Version 7.4
[CmdletBinding()]
param(
    [string] $GoCommand = 'go',
    [string] $SourceArchive,
    [string] $ChromeArchive
)

$ErrorActionPreference = 'Stop'
$PSNativeCommandUseErrorActionPreference = $true
if (-not $IsWindows) { throw 'The browser host preparation requires Windows.' }

$dist = Join-Path $PSScriptRoot 'dist'
& (Join-Path $PSScriptRoot 'Build-Rbhost.ps1') -OutputPath (Join-Path $dist 'rbhost.exe') -GoCommand $GoCommand -SourceArchive $SourceArchive
& (Join-Path $PSScriptRoot 'Prepare-Chrome.ps1') -ChromeArchive $ChromeArchive -GrantSandboxAccess
Push-Location -LiteralPath $dist
try {
    node (Join-Path $PSScriptRoot '../../../frontend/scripts/prepare-agent-browser.mjs')
} finally {
    Pop-Location
}
