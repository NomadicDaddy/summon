#Requires -Version 7.6
# Private worker for the guarded cleanup command.
[CmdletBinding()]
param()

Set-StrictMode -Version 3.0
$ErrorActionPreference = 'Stop'
$worker = $null
try {
    if (-not $IsWindows) { throw 'Windows is required.' }
    $line = [Console]::ReadLine()
    if ($null -eq $line -or $line.Length -gt 400000) { throw 'Invalid cleanup input.' }
    $request = $line | ConvertFrom-Json -AsHashtable
    if ($request -isnot [System.Collections.IDictionary] -or $request['target'] -isnot [string]) {
        throw 'Invalid cleanup target.'
    }
    $removal = $request.Count -ne 1
    $id = [Guid]::Empty
    if ($removal -and ($request.Count -ne 5 -or $request['ownedRoot'] -isnot [string] -or $request['manifestDirectory'] -isnot [string] -or
        $request['seat'] -isnot [string] -or $request['runId'] -isnot [string] -or
        -not [Guid]::TryParseExact($request['runId'], 'D', [ref]$id) -or $id -eq [Guid]::Empty)) {
        throw 'Invalid cleanup manifest request.'
    }
    Add-Type -Path @(
        (Join-Path $PSScriptRoot 'scratch-expiry.cs')
        (Join-Path $PSScriptRoot 'scratch-cleanup-identity.cs')
        (Join-Path $PSScriptRoot 'scratch-cleanup-dispose.cs')
    )
    $worker = [ScratchExpiry]::new(0)
    $count = if ($removal) { $worker.HoldCleanupInventoryForRemoval($request['target'], $request['ownedRoot']) }
    else { $worker.HoldCleanupInventory($request['target']) }
    if ($removal -and $count -ne 0) {
        throw 'Cleanup requires positive disposable provenance for a populated directory.'
    }
    $digest = $worker.CleanupInventoryDigest()
    [Console]::WriteLine((@{ state = 'held'; entries = $count; digest = $digest } | ConvertTo-Json -Compress))

    # Accept exactly the inventory the parent saw. EOF and mismatches release the handles.
    if ([Console]::ReadLine() -cne "validate $digest") { throw 'Cleanup inventory was not acknowledged.' }
    if ($removal) {
        $success = $worker.RemoveEmptyCleanupDirectory($request['manifestDirectory'], $id, $request['seat'])
        [Console]::WriteLine((@{ state = 'finished'; digest = $digest; success = $success } | ConvertTo-Json -Compress))
        if (-not $success) { exit 2 }
        return
    }
    $worker.ValidateCleanupInventory()
    [Console]::WriteLine((@{ state = 'validated'; digest = $digest } | ConvertTo-Json -Compress))
}
catch {
    $failure = $_.Exception.GetBaseException()
    [Console]::Error.WriteLine("Scratch cleanup stopped ($($failure.GetType().Name)): $($failure.Message)")
    exit 1
}
finally {
    if ($null -ne $worker) { $worker.Dispose() }
}
