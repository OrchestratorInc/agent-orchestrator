#requires -Version 7.4
[CmdletBinding()]
param([string] $ChromeArchive)

$ErrorActionPreference = 'Stop'
$version = '158.0.8127.88'
$expected = 'FDA73CA9FFC7F02C5C85165CB472152540A76A7CECD8EC11314EA781E4454109'
$dist = [IO.Directory]::CreateDirectory((Join-Path $PSScriptRoot 'dist')).FullName
$cache = Join-Path $dist "chrome-$version-win64.zip"
$stage = Join-Path $dist ('chrome-stage-' + [guid]::NewGuid().ToString('N'))
$null = [IO.Directory]::CreateDirectory($stage)

try {
    if (!$ChromeArchive) {
        $ChromeArchive = $cache
        if (!(Test-Path -LiteralPath $cache -PathType Leaf) -or (Get-FileHash -LiteralPath $cache -Algorithm SHA256).Hash -ne $expected) {
            $download = Join-Path $stage 'download.zip'
            $uri = "https://storage.googleapis.com/chrome-for-testing-public/$version/win64/chrome-win64.zip"
            Invoke-WebRequest -Uri $uri -OutFile $download
            if ((Get-FileHash -LiteralPath $download -Algorithm SHA256).Hash -ne $expected) { throw 'Chrome for Testing checksum mismatch.' }
            [IO.File]::Move($download, $cache, $true)
        }
    } elseif ((Get-FileHash -LiteralPath $ChromeArchive -Algorithm SHA256).Hash -ne $expected) {
        throw 'Chrome for Testing checksum mismatch.'
    }

    # Extract a fresh tree so Docker only receives files from the verified archive.
    [IO.Compression.ZipFile]::ExtractToDirectory((Resolve-Path -LiteralPath $ChromeArchive).Path, $stage)
    $browser = Join-Path $dist 'chrome-win64'
    $previous = Join-Path $stage 'previous'
    if ([IO.Directory]::Exists($browser)) { [IO.Directory]::Move($browser, $previous) }
    try {
        [IO.Directory]::Move((Join-Path $stage 'chrome-win64'), $browser)
    } catch {
        if ([IO.Directory]::Exists($previous) -and ![IO.Directory]::Exists($browser)) { [IO.Directory]::Move($previous, $browser) }
        throw
    }
} finally {
    $stagedPath = (Resolve-Path -LiteralPath $stage).Path
    if ([IO.Path]::GetDirectoryName($stagedPath) -eq $dist) { Remove-Item -LiteralPath $stagedPath -Recurse -Force }
}
