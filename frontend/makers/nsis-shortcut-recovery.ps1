param(
	[string]$StartMenuLink,
	[string]$DesktopLink,
	[Parameter(Mandatory = $true)][string]$ExpectedTarget,
	[Parameter(Mandatory = $true)][string]$TempRoot
)

$ErrorActionPreference = 'Stop'
$shell = New-Object -ComObject WScript.Shell
$expectedName = [IO.Path]::GetFileName($ExpectedTarget)
$tempRoot = [IO.Path]::GetFullPath($TempRoot).TrimEnd([char[]]@([IO.Path]::DirectorySeparatorChar, [IO.Path]::AltDirectorySeparatorChar)) + [IO.Path]::DirectorySeparatorChar
$oldInstallTargetPattern = '^{0}ns[^\\]+\.tmp\\old-install\\{1}$' -f [regex]::Escape($tempRoot), [regex]::Escape($expectedName)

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
	$normalizedCurrentTarget = [IO.Path]::GetFullPath($currentTarget)
	if (-not [regex]::IsMatch($normalizedCurrentTarget, $oldInstallTargetPattern, [Text.RegularExpressions.RegexOptions]::IgnoreCase)) {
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
