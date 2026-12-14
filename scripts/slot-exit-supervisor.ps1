#Requires -Version 7.6
param([Parameter(Mandatory)][guid] $Attempt)

Set-StrictMode -Version 3.0
$ErrorActionPreference = 'Stop'

Add-Type -LiteralPath (Join-Path $PSScriptRoot 'slot-exit-supervisor.cs')
$key = [Environment]::GetEnvironmentVariable('SUMMON_SLOT_PIPE_KEY')
[Environment]::SetEnvironmentVariable('SUMMON_SLOT_PIPE_KEY', $null)
if ($key -cnotmatch '^[0-9a-f]{64}$') { throw 'No slot supervisor control key.' }
$pipeName = "summon-slot-$($Attempt.ToString('D'))"
$pipe = [IO.Pipes.NamedPipeClientStream]::new('.', $pipeName, [IO.Pipes.PipeDirection]::InOut)
try {
    $pipe.Connect(10000)
    $utf8 = [Text.UTF8Encoding]::new($false)
    $reader = [IO.StreamReader]::new($pipe, $utf8, $false, 1024, $true)
    $writer = [IO.StreamWriter]::new($pipe, $utf8, 1024, $true)
    $writer.AutoFlush = $true
    try {
        $writer.WriteLine(($key | ConvertTo-Json -Compress))
        $request = $reader.ReadLine() | ConvertFrom-Json
        $authorize = [Action[SlotExitSupervisor+Identity]] {
            param($root)
            $writer.WriteLine(($root | ConvertTo-Json -Compress -Depth 4))
            if ($reader.ReadLine() -cne 'resume') { throw 'Summon did not authorize workload resume.' }
        }
        $proof = [SlotExitSupervisor]::Run($request.executable, [string[]] $request.arguments, $request.cwd, $authorize)
        $writer.WriteLine(($proof | ConvertTo-Json -Compress -Depth 5))
    } finally {
        $writer.Dispose()
        $reader.Dispose()
    }
} finally {
    $pipe.Dispose()
}
