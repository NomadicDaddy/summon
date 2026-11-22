#Requires -Version 7.6
# Private, read-only worker for the guarded cleanup command.
[CmdletBinding()]
param()

Set-StrictMode -Version 3.0
$ErrorActionPreference = 'Stop'
$worker = $null
try {
    if (-not $IsWindows) { throw 'Windows is required.' }
    $line = [Console]::ReadLine()
    if ($null -eq $line -or $line.Length -gt 65536) { throw 'Invalid cleanup input.' }
    $request = $line | ConvertFrom-Json -AsHashtable
    if ($request -isnot [System.Collections.IDictionary] -or $request.Count -ne 1 -or
        $request['target'] -isnot [string]) { throw 'Invalid cleanup target.' }
    Add-Type -Path @(
        (Join-Path $PSScriptRoot 'scratch-expiry.cs')
        (Join-Path $PSScriptRoot 'scratch-cleanup-identity.cs')
    )
    $worker = [ScratchExpiry]::new(0)
    $count = $worker.HoldCleanupInventory($request['target'])
    $digest = $worker.CleanupInventoryDigest()
    [Console]::WriteLine((@{ state = 'held'; entries = $count; digest = $digest } | ConvertTo-Json -Compress))

    # Accept exactly the inventory the parent saw. EOF and mismatches release the handles.
    if ([Console]::ReadLine() -cne "validate $digest") { throw 'Cleanup inventory was not acknowledged.' }
    $worker.ValidateCleanupInventory()
    [Console]::WriteLine((@{ state = 'validated'; digest = $digest } | ConvertTo-Json -Compress))
}
catch {
    $type = $_.Exception.GetBaseException().GetType().Name
    [Console]::Error.WriteLine("Scratch cleanup preflight stopped ($type).")
    exit 1
}
finally {
    if ($null -ne $worker) { $worker.Dispose() }
}
