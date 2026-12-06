# Runs inside the Windows container. Only the named profile volume is mounted.
[CmdletBinding()]
param([switch] $Initialize)
$ErrorActionPreference = 'Stop'
$root = 'C:\profile-volume'
$state = [IO.Path]::Combine($root, 'state')

if ($Initialize) {
    # Never change an existing ACL or descend into the mounted volume's contents.
    if ([IO.Directory]::GetFileSystemEntries($root).Length -ne 0) {
        throw 'Profile volume already contains data. Use a new launcher name to initialize a fresh profile.'
    }
    $acl = [Security.AccessControl.DirectorySecurity]::new()
    $acl.SetAccessRuleProtection($true, $false)
    $inherit = [Security.AccessControl.InheritanceFlags]'ContainerInherit, ObjectInherit'
    foreach ($sid in 'S-1-5-18', 'S-1-5-32-544') {
        $principal = [Security.Principal.SecurityIdentifier]::new($sid)
        $acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new($principal, 'FullControl', $inherit, 'None', 'Allow'))
    }
    # Windows uses the same ContainerUser SID across container instances.
    $user = [Security.Principal.SecurityIdentifier]::new('S-1-5-93-2-2')
    $acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new($user, 'Modify', $inherit, 'None', 'Allow'))
    # Supply the DACL at creation. This overload leaves an existing directory's ACL alone.
    [void][IO.Directory]::CreateDirectory($state, $acl)
    return
}

if (-not [IO.Directory]::Exists($state)) {
    'initialize'
    return
}
if ([IO.File]::GetAttributes($state) -band [IO.FileAttributes]::ReparsePoint) {
    throw 'The profile directory must not be a reparse point.'
}
$probe = [IO.Path]::Combine($state, [guid]::NewGuid().ToString('N'))
$stream = [IO.FileStream]::new($probe, [IO.FileMode]::CreateNew, [IO.FileAccess]::Write,
    [IO.FileShare]::None, 1, [IO.FileOptions]::DeleteOnClose)
try { $stream.WriteByte(1) } finally { $stream.Dispose() }
'ready'
