import { expect, test } from 'bun:test';
import { appendFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { startSlotCheck } from '../src/desktop/slot-check.ts';
import { requireExecutable } from '../src/executable.ts';
import { endedRunEvidence, runningProcesses } from '../src/slot-ended-run.ts';
import { mailHarness } from './fixtures/mail-harness.ts';

const at = '2026-12-26T12:00:00.000Z';
const now = Date.parse(at) + 60_000;
const identity = (pid: number, creationFileTime = `1344274538721672${pid}`) => ({
	pid,
	creationFileTime,
});
const [root, supervisor, runner, child] = [11, 12, 13, 14].map((pid) => identity(pid)) as [
	ReturnType<typeof identity>,
	ReturnType<typeof identity>,
	ReturnType<typeof identity>,
	ReturnType<typeof identity>,
];
const run = { attemptId: crypto.randomUUID(), reservedAt: at, root, supervisor, runner };
const running = (...all: [number, bigint | undefined][]) =>
	new Map<number, bigint | undefined>([[4, 1n], ...all]);
const created = (identity: { creationFileTime: string }): bigint =>
	BigInt(identity.creationFileTime);

test('a run has ended only when its supervisor, its caller and every recorded program are gone', () => {
	expect(endedRunEvidence(run, [child], running(), now)).toContain('None of the 4 recorded');
	for (const one of [root, supervisor, runner, child])
		expect(
			endedRunEvidence(run, [child], running([one.pid, created(one)]), now),
		).toBeUndefined();
	// The number belongs to another program now.
	expect(
		endedRunEvidence(run, [child], running([child.pid, created(child) + 50_000n]), now),
	).toBeString();
	// Windows rounds to a microsecond, and a doubled hour shifts the time; an unknown time may be it.
	for (const time of [created(child) - 4n, created(child) + 36_000_000_000n, undefined])
		expect(endedRunEvidence(run, [child], running([child.pid, time]), now)).toBeUndefined();
});

test('a run without its reporters on record stays held; one that never started is freed late', () => {
	const old = { attemptId: run.attemptId, reservedAt: at, root };
	expect(endedRunEvidence(old, [], running(), now)).toBeUndefined();
	const reserved = { attemptId: run.attemptId, reservedAt: at };
	expect(endedRunEvidence(reserved, [], running(), now)).toBeUndefined();
	expect(endedRunEvidence(reserved, [], running(), now + 300_000)).toContain('never started');
});

test.skipIf(process.platform !== 'win32')(
	'the list of running processes names this one with its creation time',
	async () => {
		expect((await runningProcesses()).get(process.pid)).toBeGreaterThan(0n);
	},
);

test.skipIf(process.platform !== 'win32')(
	'the list also works in the window, which runs on Node and has no Bun',
	async () => {
		const folder = await mkdtemp(join(tmpdir(), 'summon-node-'));
		try {
			const entry = join(folder, 'entry.ts');
			const source = join(import.meta.dir, '../src/slot-ended-run.ts');
			await writeFile(
				entry,
				`import { runningProcesses } from ${JSON.stringify(source)};
console.log(typeof Bun, (await runningProcesses()).has(process.pid));`,
			);
			const built = await Bun.build({
				entrypoints: [entry],
				outdir: folder,
				target: 'node',
				naming: 'entry.mjs',
			});
			expect(built.success).toBe(true);
			const node = Bun.spawn([requireExecutable('node'), join(folder, 'entry.mjs')], {
				stdout: 'pipe',
				stderr: 'pipe',
				windowsHide: true,
			});
			const [out, error] = await Promise.all([
				new Response(node.stdout).text(),
				new Response(node.stderr).text(),
			]);
			expect(out.trim(), error).toBe('undefined true');
		} finally {
			await rm(folder, { recursive: true, force: true });
		}
	},
	20_000,
);

test.skipIf(process.platform !== 'win32')(
	'after a restart of the computer the next run gets the slot, also with a record cut off',
	async () => {
		const fixture = await mailHarness();
		try {
			const pin = '14cc644c61196b6b60898850d4ae5ce461267c97';
			const taken = await fixture.run(['--slot', 'acquire', 'A', 'before', pin], 'alpha');
			const { id } = JSON.parse(taken.out) as { id: string };
			const path = join(fixture.records, 'runtime', 'slot-leases.json');
			const state = JSON.parse(await readFile(path, 'utf8')) as {
				slots: { A: { active: Record<string, unknown> } };
			};
			// The supervisor's number is in use again, by this test; its creation time is another.
			state.slots.A.active.supervision = {
				...run,
				supervisor: { pid: process.pid, creationFileTime: supervisor.creationFileTime },
			};
			await writeFile(path, JSON.stringify(state));
			const members = join(fixture.records, 'runtime', 'slot-runs', `${id}.jsonl`);
			await mkdir(join(members, '..'), { recursive: true });
			await writeFile(members, `${JSON.stringify([child])}\n`);
			await appendFile(members, '[{"pid":99,"crea');

			const next = await fixture.run(['--slot', 'acquire', 'A', 'after', pin], 'beta');
			expect(next.code, next.error).toBe(0);
			expect(JSON.parse(next.out)).toMatchObject({ run: 'after' });
			const saved: unknown = JSON.parse(await readFile(path, 'utf8'));
			expect(saved).toMatchObject({
				slots: {
					A: {
						settlements: [
							{
								actor: { kind: 'summon' },
								lease: { id, supervision: { observed: 1 } },
							},
						],
					},
				},
			});
			expect(saved).not.toHaveProperty('slots.A.settlements.0.lease.supervision.unverified');
			expect(await Bun.file(members).exists()).toBe(false);
		} finally {
			await fixture.dispose();
		}
	},
	20_000,
);

test('the window looks for used numbers until one look succeeds, and reports a problem once', async () => {
	const asked: (boolean | undefined)[] = [];
	const reported: unknown[] = [];
	const stop = startSlotCheck(
		() => false,
		(error) => reported.push(error),
		({ reused } = {}) => {
			asked.push(reused);
			return asked.length < 3 ? Promise.reject(new Error('busy')) : Promise.resolve([]);
		},
		10,
	);
	const end = Date.now() + 3000;
	while (asked.length < 23 && Date.now() < end) await Bun.sleep(5);
	stop();
	expect(asked.slice(0, 4)).toEqual([true, true, true, false]);
	expect(asked.slice(3, 23).indexOf(true)).toBe(19);
	expect(reported).toHaveLength(1);
});
