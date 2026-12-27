param(
	[string]$StartMenuLink,
	[string]$DesktopLink,
	[Parameter(Mandatory = $true)][string]$ExpectedTarget
)

$ErrorActionPreference = 'Stop'
$shell = New-Object -ComObject WScript.Shell
$expectedName = [IO.Path]::GetFileName($ExpectedTarget)

function Repair-ShortcutTarget([string]$ShortcutPath) {
	if ([string]::IsNullOrWhiteSpace($ShortcutPath) -or -not (Test-Path -LiteralPath $ShortcutPath -PathType Leaf)) {
		return $true
	}

	$shortcut = $shell.CreateShortcut($ShortcutPath)
	$currentTarget = $shortcut.TargetPath
	if ([string]::IsNullOrWhiteSpace($currentTarget)) {
		return $false
	}
	if (Test-Path -LiteralPath $currentTarget) {
		return [string]::Equals($currentTarget, $ExpectedTarget, [StringComparison]::OrdinalIgnoreCase)
	}
	if (-not [string]::Equals([IO.Path]::GetFileName($currentTarget), $expectedName, [StringComparison]::OrdinalIgnoreCase)) {
		return $false
	}

	$shortcut.TargetPath = $ExpectedTarget
	$shortcut.Save()
	return $true
}

$startMenuLaunchesApp = Repair-ShortcutTarget $StartMenuLink
[void](Repair-ShortcutTarget $DesktopLink)
if (-not $startMenuLaunchesApp) {
	exit 1
}
