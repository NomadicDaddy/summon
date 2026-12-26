import { expect, test } from 'bun:test';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { requireExecutable } from '../src/executable.ts';
import { mailHarness } from './fixtures/mail-harness.ts';

const pin = '14cc644c61196b6b60898850d4ae5ce461267c97';
type Harness = Awaited<ReturnType<typeof mailHarness>>;

function runNative(
	fixture: Harness,
	id: string,
	workload: string,
	marker: string,
	executable = requireExecutable('pwsh'),
) {
	return Bun.spawn(
		[
			process.execPath,
			join(import.meta.dir, '../src/cli.ts'),
			'--slot',
			'run',
			'A',
			id,
			'--local-process-tree',
			'--',
			executable,
			'-NoLogo',
			'-NoProfile',
			'-File',
			workload,
			marker,
		],
		{
			cwd: fixture.root,
			env: {
				...process.env,
				SUMMON_HOME: fixture.records,
				SUMMON_AGENT: 'alpha',
				SUMMON_NONCE: 'test-launch',
			},
			stdin: 'ignore',
			stdout: 'pipe',
			stderr: 'pipe',
		},
	);
}

test.skipIf(process.platform !== 'win32')(
	'a verified startup abort lets the owning launch release the lease',
	async () => {
		const fixture = await mailHarness();
		try {
			const launch = await fixture.run(
				['--slot', 'acquire', 'A', 'invalid-image', pin],
				'alpha',
			);
			expect(launch.code).toBe(0);
			const { id } = JSON.parse(launch.out) as { id: string };
			const executable = join(fixture.root, 'invalid.exe');
			await writeFile(executable, 'Invalid executable fixture');
			const runner = runNative(fixture, id, executable, executable, executable);
			const [code, error] = await Promise.all([
				runner.exited,
				new Response(runner.stderr).text(),
			]);
			expect(code, error).toBe(1);
			expect(error).toContain('aborted before resume');
			const release = await fixture.run(
				['--slot', 'release', 'A', id, 'Verified startup abort'],
				'alpha',
			);
			expect(release.code, release.error).toBe(0);
			const settlement = JSON.parse(release.out) as unknown;
			expect(settlement).toMatchObject({
				lease: {
					id,
					supervision: {
						startupAbort: {
							reason: 'The supervisor verified cleanup before resuming a workload.',
						},
					},
				},
			});
		} finally {
			await fixture.dispose();
		}
	},
	15_000,
);

test.skipIf(process.platform !== 'win32')(
	'CLI supervises a local burst and retains the exit of a descendant',
	async () => {
		const fixture = await mailHarness();
		try {
			const launch = await fixture.run(['--slot', 'acquire', 'A', 'burst', pin], 'alpha');
			expect(launch.code).toBe(0);
			const { id } = JSON.parse(launch.out) as { id: string };
			const workload = join(fixture.root, 'root with spaces.ps1');
			const marker = join(fixture.root, 'child marker.txt');
			await writeFile(
				join(fixture.root, 'child.ps1'),
				`
param([string] $Marker)
Start-Sleep -Milliseconds 1800
Set-Content -LiteralPath $Marker -Value 'child completed'
`,
			);
			await writeFile(
				workload,
				`
param([string] $Marker)
if ($env:SUMMON_AGENT -or $env:SUMMON_HOME -or $env:SUMMON_SLOT_PIPE_KEY) { exit 11 }
$exe = Join-Path ([Environment]::SystemDirectory) 'cmd.exe'
foreach ($index in 1..24) {
    $process = [Diagnostics.Process]::Start($exe, '/d /c exit 0')
    $process.WaitForExit()
    if ($process.ExitCode -ne 0) { exit 12 }
    $process.Dispose()
}
$arguments = '-NoLogo -NoProfile -File "' + (Join-Path $PSScriptRoot 'child.ps1') + '" "' + $Marker + '"'
Start-Process -FilePath ([Environment]::ProcessPath) -ArgumentList $arguments -WindowStyle Hidden
exit 7
`,
			);
			const supervisor = runNative(fixture, id, workload, marker);
			const [code, error] = await Promise.all([
				supervisor.exited,
				new Response(supervisor.stderr).text(),
			]);
			expect(code, error).toBe(7);
			expect(await Bun.file(marker).text()).toContain('child completed');
			const snapshot = await fixture.run(['--slot', 'status']);
			const [slot] = JSON.parse(snapshot.out) as {
				lastSettlement?: { lease?: { supervision?: { observed?: number } } };
			}[];
			expect(slot).toMatchObject({
				state: 'free',
				lastSettlement: { lease: { id, run: 'burst', source: pin } },
			});
			expect(slot?.lastSettlement?.lease?.supervision?.observed).toBeGreaterThan(0);
		} finally {
			await fixture.dispose();
		}
	},
	30_000,
);

test.skipIf(process.platform !== 'win32')(
	'a supervisor that is stopped takes its run along, and the slot frees itself',
	async () => {
		const fixture = await mailHarness();
		try {
			const launch = await fixture.run(['--slot', 'acquire', 'A', 'crash', pin], 'alpha');
			expect(launch.code).toBe(0);
			const { id } = JSON.parse(launch.out) as { id: string };
			const workload = join(fixture.root, 'crash.ps1');
			const marker = join(fixture.root, 'survived.txt');
			await writeFile(
				workload,
				`
param([string] $Marker)
$ErrorActionPreference = 'Stop'
Set-Content -LiteralPath "$Marker.ready" -Value 'Workload is running.'
$clock = [Diagnostics.Stopwatch]::StartNew()
while (-not (Test-Path -LiteralPath "$Marker.release")) {
    if ($clock.Elapsed.TotalSeconds -gt 15) { throw 'Fixture release marker did not arrive.' }
    Start-Sleep -Milliseconds 50
}
Set-Content -LiteralPath $Marker -Value 'The run outlived its supervisor.'
`,
			);
			const runner = runNative(fixture, id, workload, marker);
			const result = Promise.all([runner.exited, new Response(runner.stderr).text()]);
			try {
				const ready = Bun.file(`${marker}.ready`);
				const limit = Date.now() + 8000;
				while (!(await ready.exists()) && runner.exitCode === null && Date.now() < limit)
					await Bun.sleep(50);
				expect(await ready.exists()).toBe(true);
				const status = await fixture.run(['--slot', 'status']);
				const [slot] = JSON.parse(status.out) as {
					lease?: {
						id?: string;
						supervision?: { root?: unknown; supervisor?: { pid: number } };
					};
				}[];
				const nativePid = slot?.lease?.supervision?.supervisor?.pid;
				if (slot?.lease?.id !== id || !nativePid || runner.exitCode !== null)
					throw new Error('Fixture supervisor identity is unavailable.');
				process.kill(nativePid, 'SIGKILL');
				await runner.exited;
				await writeFile(`${marker}.release`, '');
				const [code, error] = await result;
				expect(code, error).toBe(1);
				expect(error).toContain('control channel early');
				const after = await fixture.run(['--slot', 'status']);
				const [freed] = JSON.parse(after.out) as {
					lastSettlement?: { evidence?: string };
				}[];
				expect(freed, after.error).toMatchObject({
					state: 'free',
					lastSettlement: { actor: { kind: 'summon' }, lease: { id } },
				});
				expect(freed).not.toHaveProperty('lease');
				expect(freed?.lastSettlement?.evidence).toContain('recorded processes is left');
				// The program had its release for this long and didn't finish: it's gone.
				await Bun.sleep(500);
				expect(await Bun.file(marker).exists()).toBe(false);
				const again = await fixture.run(
					['--slot', 'release', 'A', id, 'Stopped by hand'],
					'alpha',
				);
				expect(again.code, again.error).toBe(0);
			} finally {
				await writeFile(`${marker}.release`, '');
				await result;
			}
		} finally {
			await fixture.dispose();
		}
	},
	30_000,
);

test.skipIf(process.platform !== 'win32')(
	'a verified exit from a superseded attempt cannot settle its replacement lease',
	async () => {
		const fixture = await mailHarness();
		try {
			const launch = await fixture.run(['--slot', 'acquire', 'A', 'old', pin], 'alpha');
			expect(launch.code).toBe(0);
			const { id } = JSON.parse(launch.out) as { id: string };
			const workload = join(fixture.root, 'superseded.ps1');
			const marker = join(fixture.root, 'started.txt');
			await writeFile(
				workload,
				`
param([string] $Marker)
$ErrorActionPreference = 'Stop'
Set-Content -LiteralPath $Marker -Value 'Root started'
$clock = [Diagnostics.Stopwatch]::StartNew()
while (-not (Test-Path -LiteralPath "$Marker.release")) {
    if ($clock.Elapsed.TotalSeconds -gt 15) { throw 'Fixture release marker did not arrive.' }
    Start-Sleep -Milliseconds 50
}
`,
			);
			const runner = runNative(fixture, id, workload, marker);
			const result = Promise.all([runner.exited, new Response(runner.stderr).text()]);
			try {
				const limit = Date.now() + 7000;
				while (
					!(await Bun.file(marker).exists()) &&
					runner.exitCode === null &&
					Date.now() < limit
				) {
					await Bun.sleep(50);
				}
				expect(await Bun.file(marker).exists()).toBe(true);
				const before = await fixture.run(['--slot', 'status']);
				const [active] = JSON.parse(before.out) as unknown[];
				expect(active).toMatchObject({ state: 'held', exit: 'unverified', lease: { id } });
				const override = await fixture.run([
					'--slot',
					'override',
					'A',
					id,
					'Disposable supersession fixture',
				]);
				expect(override.code).toBe(0);
				const replacement = await fixture.run(
					['--slot', 'acquire', 'A', 'replacement', pin],
					'alpha',
				);
				expect(replacement.code).toBe(0);
				const next = JSON.parse(replacement.out) as { id: string };
				await writeFile(`${marker}.release`, '');
				const [code, error] = await result;
				expect(code).toBe(1);
				expect(error).toContain('no matching lease');
				const after = await fixture.run(['--slot', 'status']);
				const [held] = JSON.parse(after.out) as unknown[];
				expect(held).toMatchObject({ state: 'held', lease: { id: next.id } });
			} finally {
				await writeFile(`${marker}.release`, '');
				await result;
			}
		} finally {
			await fixture.dispose();
		}
	},
	30_000,
);
