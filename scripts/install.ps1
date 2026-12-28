#Requires -Version 5.1
<#
.SYNOPSIS
  Orchestrator CLI installer for Windows: the `ao` command and its daemon, no
  desktop app.

.DESCRIPTION
  Downloads the headless host package for this machine (Windows x64 or arm64)
  from the latest GitHub release, checks its SHA-256, installs it under
  %USERPROFILE%\.ao\host and writes ao.cmd into %USERPROFILE%\.local\bin. No
  administrator rights, nothing outside those two folders.

  Safe to re-run: each run installs the newest release next to the old one and
  points ~\.ao\host\current at it.

  Then run `ao setup` in your repository.

.EXAMPLE
  irm https://raw.githubusercontent.com/OrchestratorInc/agent-orchestrator/main/scripts/install.ps1 | iex

.EXAMPLE
  .\install.ps1 -Bundle .\ao-host-windows-x64.zip -Sha256 <hex>
#>
[CmdletBinding()]
param(
	[switch]$Nightly,
	[string]$Version,
	[string]$Bundle,
	[string]$Sha256,
	[switch]$NoPath,
	[switch]$Help
)

$ErrorActionPreference = "Stop"

if ($Help) {
	@"
Usage: install.ps1 [-Nightly | -Version X.Y.Z | -Bundle FILE [-Sha256 HEX]] [-NoPath]
Installs the Orchestrator CLI (ao) under %USERPROFILE%\.ao\host and writes ao.cmd to %USERPROFILE%\.local\bin.
Then run: ao setup

  -Nightly         install the newest nightly instead of the latest stable
  -Version X.Y.Z   install that release (e.g. 0.15.9 or v0.15.9)
  -Bundle FILE     install a local ao-host-windows-<arch>.zip (no download)
  -Sha256 HEX      with -Bundle: refuse it unless its SHA-256 matches
  -NoPath          leave the user PATH alone

Environment (all optional):
  AO_INSTALL_BIN_DIR   where ao.cmd goes (default: %USERPROFILE%\.local\bin)
  AO_INSTALL_BASE_URL  release download base, for mirrors
                       (default: https://github.com/OrchestratorInc/agent-orchestrator/releases)
  AO_INSTALL_API_URL   release API base (default: https://api.github.com/repos/OrchestratorInc/agent-orchestrator)
"@ | Write-Host
	exit 0
}

$RepoUrl = if ($env:AO_INSTALL_BASE_URL) { $env:AO_INSTALL_BASE_URL } else { "https://github.com/OrchestratorInc/agent-orchestrator/releases" }
$ApiUrl = if ($env:AO_INSTALL_API_URL) { $env:AO_INSTALL_API_URL } else { "https://api.github.com/repos/OrchestratorInc/agent-orchestrator" }
$HomeDir = if ($env:USERPROFILE) { $env:USERPROFILE } else { $HOME }
if (-not $HomeDir) { throw "USERPROFILE is not set, so there is nowhere to install ao." }
$HostRoot = Join-Path $HomeDir ".ao\host"
$BinDir = if ($env:AO_INSTALL_BIN_DIR) { $env:AO_INSTALL_BIN_DIR } else { Join-Path $HomeDir ".local\bin" }
$Current = Join-Path $HostRoot "current"
$Marker = "rem Orchestrator CLI (written by install.ps1; safe to delete)"

function Say([string]$Message) { Write-Host "==> $Message" }
function Die([string]$Message) { Write-Host "error: $Message" -ForegroundColor Red; exit 1 }

if ($Bundle -and ($Nightly -or $Version)) { Die "-Bundle cannot be combined with -Nightly or -Version" }
if ($Sha256 -and -not $Bundle) { Die "-Sha256 only applies to -Bundle" }

$arch = switch ($env:PROCESSOR_ARCHITECTURE) {
	"AMD64" { "x64" }
	"ARM64" { "arm64" }
	default {
		if ($env:PROCESSOR_ARCHITEW6432 -eq "AMD64") { "x64" }
		elseif ($env:PROCESSOR_ARCHITEW6432 -eq "ARM64") { "arm64" }
		else { Die "unsupported CPU: $($env:PROCESSOR_ARCHITECTURE) (supported: x64 and arm64)" }
	}
}
$target = "windows-$arch"
$asset = "ao-host-$target.zip"

[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12

function Get-RemoteFile([string]$Uri, [string]$OutFile) {
	Invoke-WebRequest -Uri $Uri -OutFile $OutFile -UseBasicParsing -MaximumRedirection 5
}

function Get-RemoteText([string]$Uri) {
	(Invoke-WebRequest -Uri $Uri -UseBasicParsing -MaximumRedirection 5).Content
}

function Get-Sha256([string]$Path) {
	(Get-FileHash -Path $Path -Algorithm SHA256).Hash.ToLowerInvariant()
}

New-Item -ItemType Directory -Force -Path $HostRoot | Out-Null
$stage = Join-Path $HostRoot (".install." + [Guid]::NewGuid().ToString("N"))
New-Item -ItemType Directory -Force -Path $stage | Out-Null

try {
	$archive = Join-Path $stage $asset
	$expected = ""

	if ($Bundle) {
		if (-not (Test-Path $Bundle)) { Die "bundle not found: $Bundle" }
		Copy-Item $Bundle $archive
		$label = "local bundle $Bundle"
		$expected = $Sha256
	}
	else {
		if ($Nightly) {
			Say "Looking up the newest nightly"
			$releases = Get-RemoteText "$ApiUrl/releases?per_page=30" | ConvertFrom-Json
			$tag = $null
			foreach ($release in $releases) {
				if ($release.tag_name -notmatch "-nightly\.") { continue }
				$probe = "$RepoUrl/download/$($release.tag_name)/$asset"
				try {
					$head = Invoke-WebRequest -Uri $probe -Method Head -UseBasicParsing -MaximumRedirection 5
					if ($head.StatusCode -ge 200 -and $head.StatusCode -lt 300) { $tag = $release.tag_name; break }
				}
				catch { continue }
			}
			if (-not $tag) { Die "no nightly release has $asset yet" }
			$base = "$RepoUrl/download/$tag"
			$label = "nightly $tag"
		}
		elseif ($Version) {
			$tag = "v" + $Version.TrimStart("v")
			$base = "$RepoUrl/download/$tag"
			$label = "release $tag"
		}
		else {
			$base = "$RepoUrl/latest/download"
			$label = "latest release"
		}
		Say "Downloading Orchestrator for $target ($label)"
		try {
			Get-RemoteFile "$base/$asset" $archive
		}
		catch {
			Die "could not download $asset from $base. If this release predates the Windows CLI install, use the desktop app (https://orchestrator.inc/download) or try -Nightly."
		}
		try {
			$expected = (Get-RemoteText "$base/$asset.sha256").Split("`n")[0].Split(" ")[0]
		}
		catch {
			$releaseJson = if ($tag) { "$ApiUrl/releases/tags/$tag" } else { "$ApiUrl/releases/latest" }
			try {
				$release = Get-RemoteText $releaseJson | ConvertFrom-Json
				$entry = $release.assets | Where-Object { $_.name -eq $asset } | Select-Object -First 1
				if ($entry -and $entry.digest -match "^sha256:([0-9a-f]{64})$") { $expected = $Matches[1] }
			}
			catch {
				Die "$asset has no .sha256 file, and the GitHub API at $ApiUrl did not answer with its checksum. Nothing was installed."
			}
		}
	}

	if (-not $expected) {
		if ($Bundle) { Say "No checksum given for the bundle; skipping verification" }
		else { Die "no SHA-256 published for $asset; refusing to install an unverified download" }
	}
	else {
		$actual = Get-Sha256 $archive
		if ($actual -ne $expected.ToLowerInvariant()) {
			Die "SHA-256 mismatch for $asset (expected $($expected.ToLowerInvariant()), got $actual)"
		}
		Say "Checksum OK ($actual)"
	}

	$unpacked = Join-Path $stage "unpacked"
	Expand-Archive -Path $archive -DestinationPath $unpacked -Force
	$resources = Join-Path $unpacked "resources"
	foreach ($required in @("daemon\ao.exe", "daemon\ao-chat-host.exe", "daemon\ao-mcp.exe", "acp-runtime\node\node.exe")) {
		if (-not (Test-Path (Join-Path $resources $required))) { Die "the package is incomplete: resources\$required is missing" }
	}
	$daemon = Join-Path $resources "daemon\ao.exe"
	$reported = (& $daemon version) -split "\s+"
	if (-not $reported -or -not $reported[0]) { Die "the downloaded ao.exe did not report a version" }
	$newVersion = $reported[0]
	& (Join-Path $resources "acp-runtime\node\node.exe") --version | Out-Null
	if ($LASTEXITCODE -ne 0) { Die "the packaged Node runtime did not start (exit $LASTEXITCODE)" }

	# A foreign launcher is refused before anything active changes.
	$launcher = Join-Path $BinDir "ao.cmd"
	if ((Test-Path $launcher) -and -not (Select-String -Path $launcher -SimpleMatch $Marker -Quiet)) {
		Die "$launcher exists and was not written by install.ps1; move it away first"
	}

	# Every install gets its own release folder, so a same-version reinstall keeps
	# the running installation until its replacement is complete.
	$release = Join-Path $HostRoot "releases\$newVersion"
	$copy = 1
	while (Test-Path $release) {
		$copy++
		$release = Join-Path $HostRoot "releases\$newVersion-$copy"
	}
	New-Item -ItemType Directory -Force -Path $release | Out-Null
	Move-Item $resources (Join-Path $release "resources")

	# Build the new junction first, then swap it in: a failure leaves current working.
	$next = Join-Path $HostRoot ".current.new"
	if (Get-Item -LiteralPath $next -Force -ErrorAction SilentlyContinue) { [System.IO.Directory]::Delete($next) }
	New-Item -ItemType Junction -Path $next -Target $release | Out-Null
	$previous = Get-Item -LiteralPath $Current -Force -ErrorAction SilentlyContinue
	$previousTarget = if ($previous) { if ($previous.PSObject.Properties["LinkTarget"]) { $previous.LinkTarget } else { $previous.Target } } else { $null }
	if ($previous) { [System.IO.Directory]::Delete($Current) }
	try {
		# Test seam: install.test.ps1 sets this to prove a failed swap puts the
		# previous junction back instead of leaving current missing.
		if ($env:AO_INSTALL_TEST_FAIL_ACTIVATION) { throw "forced activation failure (AO_INSTALL_TEST_FAIL_ACTIVATION)" }
		Move-Item -LiteralPath $next -Destination $Current
	}
	catch {
		if ($previousTarget -and -not (Get-Item -LiteralPath $Current -Force -ErrorAction SilentlyContinue)) {
			New-Item -ItemType Junction -Path $Current -Target $previousTarget | Out-Null
		}
		throw
	}

	New-Item -ItemType Directory -Force -Path $BinDir | Out-Null
	# cmd expands %NAME% inside the launcher, and the OEM code page is what it reads.
	$exe = (Join-Path $Current "resources\daemon\ao.exe").Replace("%", "%%")
	$encoding = [System.Text.Encoding]::GetEncoding([System.Globalization.CultureInfo]::CurrentCulture.TextInfo.OEMCodePage)
	[System.IO.File]::WriteAllLines($launcher, @("@echo off", $Marker, "`"$exe`" %*"), $encoding)

	# Read the raw user PATH: GetEnvironmentVariable expands %VAR% entries, and
	# writing them back would freeze them.
	$userPath = ""
	$key = [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey("Environment", $false)
	if ($key) {
		$userPath = [string]$key.GetValue("Path", "", [Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames)
		$key.Close()
	}
	$onPath = $false
	if ($userPath) { $onPath = ($userPath.Split(";") | Where-Object { $_.TrimEnd("\") -ieq $BinDir.TrimEnd("\") }).Count -gt 0 }
	if (-not $onPath -and -not $NoPath) {
		$joined = if ($userPath) { $userPath.TrimEnd(";") + ";" + $BinDir } else { $BinDir }
		$write = [Microsoft.Win32.Registry]::CurrentUser.CreateSubKey("Environment", $true)
		# ExpandString keeps entries such as %JAVA_HOME%\bin expandable.
		$write.SetValue("Path", $joined, [Microsoft.Win32.RegistryValueKind]::ExpandString)
		$write.Close()
		$env:Path = $env:Path + ";" + $BinDir
		Say "Added $BinDir to your user PATH (open a new terminal to use it)"
	}
	elseif (-not $onPath) {
		Say "$BinDir is not on your PATH; add it to run ao from anywhere"
	}

	Say "Installed Orchestrator $newVersion in $release"
	if ($onPath) { Say "Next: ao setup" } else { Say "Next: `"$launcher`" setup" }
}
finally {
	if (Test-Path $stage) { Remove-Item -Recurse -Force $stage -ErrorAction SilentlyContinue }
}
