import { expect, test } from 'bun:test';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import type { ProcessIdentity } from '../src/slot-exit-proof.ts';

import { requireExecutable } from '../src/executable.ts';
import { exitProofProblem } from '../src/slot-exit-proof.ts';
import { mailHarness } from './fixtures/mail-harness.ts';

const fixtureScript = `
param([string] $Source, [string] $Mode, [string] $Folder)
$ErrorActionPreference = 'Stop'
$identity = Join-Path $Folder 'suspended.json'
$marker = Join-Path $Folder 'started.txt'
if ($Mode -eq 'verify') {
    $root = Get-Content -Raw -LiteralPath $identity | ConvertFrom-Json
    $clock = [Diagnostics.Stopwatch]::StartNew()
    do {
        $process = Get-Process -Id $root.pid -ErrorAction SilentlyContinue
        if (-not $process -or $process.StartTime.ToFileTimeUtc() -ne [long]$root.creationFileTime) { break }
        if ($clock.Elapsed.TotalSeconds -ge 5) { throw 'The exact suspended process survived the supervisor.' }
        Start-Sleep -Milliseconds 50
    } while ($true)
    if (Test-Path -LiteralPath $marker) { throw 'The child was resumed.' }
    return
}
Add-Type -LiteralPath @((Join-Path $Source 'slot-exit-supervisor.cs'), (Join-Path $Source 'slot-exit-startup.cs'))
$shell = [Environment]::ProcessPath
$rootScript = Join-Path $Folder 'work.ps1'
$args = @('-NoProfile', '-File', $rootScript, $marker)
if ($Mode -eq 'crash') {
    $authorize = [Action[SlotExitSupervisor+Identity]] {
        param($root)
        Set-Content -LiteralPath $identity -Value ($root | ConvertTo-Json -Compress)
        [Diagnostics.Process]::GetCurrentProcess().Kill()
    }
    [SlotExitSupervisor]::Run($shell, $args, $Folder, $authorize, [Action[SlotExitSupervisor+Identity[]]] {}, $true)
    throw 'The pre-resume supervisor crash did not take effect.'
}
$members = [Collections.Generic.List[object]]::new()
$observe = [Action[SlotExitSupervisor+Identity[]]] {
    param($batch)
    foreach ($member in $batch) { $members.Add($member) }
}
$result = [SlotExitSupervisor]::Run($shell, $args, $Folder, [Action[SlotExitSupervisor+Identity]] {}, $observe, $false)
@{ proof = $result; observed = @($members) } | ConvertTo-Json -Compress -Depth 4
`;

const shortPrograms = `
$exe = Join-Path ([Environment]::SystemDirectory) 'cmd.exe'
foreach ($index in 1..40) {
    $process = [Diagnostics.Process]::Start($exe, '/d /c exit 0')
    $process.WaitForExit()
    $process.Dispose()
}
`;

async function nativeFixture(mode: 'crash' | 'poll' | 'short') {
	const fixture = await mailHarness();
	try {
		const harness = join(fixture.root, 'fixture.ps1');
		await writeFile(harness, fixtureScript);
		await writeFile(join(fixture.root, 'hold.ps1'), 'Start-Sleep -Milliseconds 1800');
		await writeFile(
			join(fixture.root, 'work.ps1'),
			`
param([string] $Marker)
Set-Content -LiteralPath $Marker -Value 'Resumed'
${mode === 'short' ? shortPrograms : ''}
$script = Join-Path $PSScriptRoot 'hold.ps1'
$arguments = '-NoProfile -File "' + $script + '"'
Start-Process -FilePath ([Environment]::ProcessPath) -WindowStyle Hidden -ArgumentList $arguments
`,
		);
		const run = async (action: string) => {
			const child = Bun.spawn(
				[
					requireExecutable('pwsh'),
					'-NoProfile',
					'-File',
					harness,
					join(import.meta.dir, '../scripts'),
					action,
					fixture.root,
				],
				{ stdin: 'ignore', stdout: 'pipe', stderr: 'pipe', windowsHide: true },
			);
			return Promise.all([
				child.exited,
				new Response(child.stdout).text(),
				new Response(child.stderr).text(),
			]);
		};
		const [code, out, error] = await run(mode);
		if (mode === 'crash') {
			expect(code).not.toBe(0);
			expect(await Bun.file(join(fixture.root, 'suspended.json')).exists(), error).toBe(true);
			const [verified, , problem] = await run('verify');
			expect(verified, problem).toBe(0);
			return;
		}
		expect(code, error).toBe(0);
		const { observed, proof } = JSON.parse(out) as {
			observed: ProcessIdentity[];
			proof: Parameters<typeof exitProofProblem>[2];
		};
		const pids = (identities: ProcessIdentity[]) => identities.map(({ pid }) => pid).toSorted();
		expect(proof.activeCount).toBe(0);
		expect(pids([proof.root, ...observed])).toEqual(pids(proof.exited));
		expect(exitProofProblem(proof.root, observed, proof)).toBeUndefined();
		if (mode === 'short') {
			// Polling alone misses these programs, which is what a busy run does to notifications.
			// The rule that needed every identity would have kept this finished run's slot held.
			expect(proof.lifetimeCount).toBeGreaterThan(40);
			expect(proof.exited.length).toBeLessThan(proof.lifetimeCount);
		} else {
			expect(proof.lifetimeCount).toBeGreaterThan(1);
			expect(proof.exited).toHaveLength(proof.lifetimeCount);
		}
	} finally {
		await fixture.dispose();
	}
}

test.skipIf(process.platform !== 'win32')(
	'supervisor death before resume cleans up the suspended root',
	() => nativeFixture('crash'),
	15_000,
);
test.skipIf(process.platform !== 'win32')(
	'native membership polling recovers exits without consuming notifications',
	() => nativeFixture('poll'),
	15_000,
);
test.skipIf(process.platform !== 'win32')(
	'a finished run settles when some programs ended before they could be identified',
	() => nativeFixture('short'),
	15_000,
);
