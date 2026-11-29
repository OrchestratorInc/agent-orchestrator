#requires -Version 7.4
[CmdletBinding()]
param([string] $ChromeArchive)

$ErrorActionPreference = 'Stop'
$version = '158.0.8127.88'
$expected = 'FDA73CA9FFC7F02C5C85165CB472152540A76A7CECD8EC11314EA781E4454109'
$dist = [IO.Directory]::CreateDirectory((Join-Path $PSScriptRoot 'dist')).FullName
$cache = Join-Path $dist "chrome-$version-win64.zip"
$stage = Join-Path $dist ('chrome-stage-' + [guid]::NewGuid().ToString('N'))
$previous = "$stage-previous"
$cleanup = @($stage)
$null = [IO.Directory]::CreateDirectory($stage)

function Move-ChromeDirectory([string] $Source, [string] $Destination) {
    $elapsed = [Diagnostics.Stopwatch]::StartNew()
    $delay = 100
    while ($true) {
        try {
            [IO.Directory]::Move($Source, $Destination)
            return
        } catch {
            # Windows scanners can temporarily deny renames or hold a file without delete sharing.
            $hr = $_.Exception.GetBaseException().HResult
            $remaining = 20000 - $elapsed.ElapsedMilliseconds
            if ($hr -notin 0x80070005, 0x80070020, 0x80070021 -or $remaining -le 0 -or
                ![IO.Directory]::Exists($Source) -or [IO.Path]::Exists($Destination)) { throw }
            Start-Sleep -Milliseconds ([Math]::Min($delay, $remaining))
            $delay = [Math]::Min(1000, $delay * 2)
        }
    }
}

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
    $hadPrevious = [IO.Directory]::Exists($browser)
    if ($hadPrevious) { Move-ChromeDirectory $browser $previous }
    try {
        Move-ChromeDirectory (Join-Path $stage 'chrome-win64') $browser
    } catch {
        if ($hadPrevious) {
            try { Move-ChromeDirectory $previous $browser } catch {
                Write-Warning "Previous Chrome tree retained at $previous after rollback failed: $($_.Exception.GetBaseException().Message)"
            }
        }
        throw
    }
    if ($hadPrevious) { $cleanup += $previous }
} finally {
    foreach ($path in $cleanup) {
        try {
            $resolved = (Resolve-Path -LiteralPath $path).Path
            if ([IO.Path]::GetDirectoryName($resolved) -eq $dist) { Remove-Item -LiteralPath $resolved -Recurse -Force }
        } catch {
            Write-Warning "Could not clean up $path. $($_.Exception.GetBaseException().Message)"
        }
    }
}
