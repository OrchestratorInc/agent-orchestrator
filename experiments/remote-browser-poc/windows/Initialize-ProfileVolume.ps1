#requires -Version 7.4
[CmdletBinding()]
param(
    [Parameter(Mandatory)][ValidatePattern('^[a-zA-Z0-9][a-zA-Z0-9_.-]*$')][string] $Name,
    [Parameter(Mandatory)][ValidatePattern('^sha256:[0-9a-f]{64}$')][string] $Image
)
$ErrorActionPreference = 'Stop'
$PSNativeCommandUseErrorActionPreference = $true
$volume = "$Name-profile"
$labels = @{
    'ao.experiment' = 'remote-browser-poc'
    'ao.profile.instance' = $Name
    'ao.profile.schema' = '1'
}
$createArgs = @('volume', 'create', '--driver', 'local')
foreach ($label in $labels.GetEnumerator()) {
    $createArgs += @('--label', "$($label.Key)=$($label.Value)")
}
# Docker returns an existing volume with its original configuration and labels.
docker @createArgs $volume | Out-Null
$info = docker volume inspect --format '{{json .}}' $volume | ConvertFrom-Json -AsHashtable
if ($info.Name -cne $volume -or $info.Driver -cne 'local' -or $info.Scope -cne 'local' -or $info.Options.psbase.Count) {
    throw "Volume '$volume' is not a plain local Docker volume. Choose another -Name."
}
foreach ($label in $labels.GetEnumerator()) {
    if ($null -eq $info.Labels -or $info.Labels[$label.Key] -cne $label.Value) {
        throw "Volume '$volume' is not owned by this launcher instance. Choose another -Name to preserve the existing profile."
    }
}

$helperArgs = @('run', '--rm', '--network', 'none', '--mount', "type=volume,src=$volume,dst=C:\profile-volume",
    '--entrypoint', 'powershell.exe')
$scriptArgs = @('-NoLogo', '-NoProfile', '-NonInteractive', '-File', 'C:\rbpoc\Prepare-Profile.ps1')
$status = docker @helperArgs --user ContainerUser $Image @scriptArgs
if ($status -ceq 'initialize') {
    docker @helperArgs --user ContainerAdministrator $Image @scriptArgs -Initialize | Out-Null
    $status = docker @helperArgs --user ContainerUser $Image @scriptArgs
}
if ($status -cne 'ready') { throw "ContainerUser could not write to the profile in '$volume'." }
$volume
