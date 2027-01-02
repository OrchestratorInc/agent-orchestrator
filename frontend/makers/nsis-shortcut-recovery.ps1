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
	if ([string]::IsNullOrWhiteSpace($ShortcutPath)) {
		return 'absent'
	}

	try {
		if (-not (Test-Path -LiteralPath $ShortcutPath -PathType Leaf)) {
			return 'absent'
		}
		$shortcut = $shell.CreateShortcut($ShortcutPath)
		$currentTarget = $shortcut.TargetPath
		if ([string]::IsNullOrWhiteSpace($currentTarget)) {
			return 'other'
		}
		$normalizedCurrentTarget = [IO.Path]::GetFullPath($currentTarget)
		if ([string]::Equals($normalizedCurrentTarget, $ExpectedTarget, [StringComparison]::OrdinalIgnoreCase)) {
			return 'app'
		}
		if (-not [regex]::IsMatch($normalizedCurrentTarget, $oldInstallTargetPattern, [Text.RegularExpressions.RegexOptions]::IgnoreCase)) {
			return 'other'
		}

		$shortcut.TargetPath = $ExpectedTarget
		$shortcut.Save()
		return 'app'
	} catch {
		return 'error'
	}
}

$startMenuLaunchesApp = Repair-ShortcutTarget $StartMenuLink

# The Start Menu result alone controls the launch fallback.
# Desktop repair is best-effort and does not determine the installer's relaunch.
[void](Repair-ShortcutTarget $DesktopLink)
if ($startMenuLaunchesApp -ne 'app') {
	exit 1
}
