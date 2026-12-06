# Pass script arguments through to the PoC's cross-platform Node client.
#requires -Version 7.4
& node (Join-Path $PSScriptRoot '../linux/browser') @args
exit $LASTEXITCODE
