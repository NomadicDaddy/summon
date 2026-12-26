import { expect, test } from 'bun:test';
import { readdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { mailHarness } from './fixtures/mail-harness.ts';

const pin = '14cc644c61196b6b60898850d4ae5ce461267c97';
const root = { pid: 1024, creationFileTime: '134119081000000000' };
const child = { pid: 2048, creationFileTime: '134119082000000000' };
const complete = { root, exited: [root, child], lifetimeCount: 2, activeCount: 0, rootExitCode: 0 };

// Each run takes a slot, records its root and members, then submits its proof as the supervisor does.
const script = `
const lease = await import(process.argv[1]);
const [pin, input] = [process.argv[2], process.argv[3]];
const runs = input.startsWith('[') ? JSON.parse(input) : await Bun.file(input).json();
const problems = [];
for (const { slot, name, observed, proof, cutOff } of runs) {
    const { id } = await lease.acquireSlotLease(slot, name, pin);
    const attempt = await lease.reserveSlotSupervisor(slot, id);
    if (!proof) continue;
    await lease.recordSlotSupervisorRoot(slot, id, attempt, { root: proof.root, supervisor: proof.root, runner: proof.root }, async () => {});
    await lease.recordSlotSupervisorMembers(slot, id, attempt, observed);
    if (cutOff) continue;
    try {
        problems.push((await lease.completeSlotSupervisor(slot, id, attempt, proof)).problem ?? null);
    } catch (error) {
        problems.push(error.name);
    }
}
console.log(JSON.stringify({ problems, status: await lease.slotLeaseStatus() }));
`;

interface Run {
	slot: 'A' | 'B' | 'C';
	name: string;
	observed?: (typeof root)[];
	proof?: Record<string, unknown>;
	cutOff?: boolean;
}

async function settle(fixture: Awaited<ReturnType<typeof mailHarness>>, runs: Run[] | string) {
	const result = Bun.spawn(
		[
			process.execPath,
			'-e',
			script,
			join(import.meta.dir, '../src/slot-lease.ts'),
			pin,
			typeof runs === 'string' ? runs : JSON.stringify(runs),
		],
		{
			cwd: fixture.root,
			env: {
				...process.env,
				SUMMON_HOME: fixture.records,
				SUMMON_AGENT: 'alpha',
				SUMMON_NONCE: 'test-launch',
			},
			stdout: 'pipe',
			stderr: 'pipe',
		},
	);
	const [code, out, error] = await Promise.all([
		result.exited,
		new Response(result.stdout).text(),
		new Response(result.stderr).text(),
	]);
	expect(code, error).toBe(0);
	return JSON.parse(out) as {
		problems: (string | null)[];
		status: { lease?: { id: string } }[];
	};
}

test('a finished run settles with every exit identified or with some programs too short to identify', async () => {
	const fixture = await mailHarness();
	try {
		const { problems, status } = await settle(fixture, [
			{ slot: 'A', name: 'too-short', observed: [], proof: { ...complete, exited: [root] } },
			{ slot: 'B', name: 'all-identified', observed: [child], proof: complete },
			{ slot: 'C', name: 'startup-unconfirmed' },
		]);
		expect(problems).toEqual([null, null]);
		const evidence = (counts: string): unknown =>
			expect.stringContaining(`reported zero active processes and identified ${counts}`);
		expect(status).toMatchObject([
			{ state: 'free', lastSettlement: { evidence: evidence('1 of 2 process exits') } },
			{ state: 'free', lastSettlement: { evidence: evidence('2 of 2 process exits') } },
			{ state: 'held', exit: 'unverified' },
		]);
		// A settled run keeps its counts and its root; the command prints the same.
		const kept = { observed: 1, root, proof: { ...complete, exited: 2 } };
		const printed = await fixture.run(['--slot', 'status']);
		for (const slot of [status[1], (JSON.parse(printed.out) as unknown[])[1]]) {
			expect(slot).toMatchObject({ lastSettlement: { lease: { supervision: kept } } });
			expect(slot).not.toHaveProperty('lastSettlement.lease.supervision.unverified');
		}
		const id = status[2]?.lease?.id ?? '';
		const release = await fixture.run(
			['--slot', 'release', 'C', id, 'Unconfirmed startup'],
			'alpha',
		);
		expect(release.code).toBe(1);
		expect(release.error).toContain('supervisor must verify exit');
	} finally {
		await fixture.dispose();
	}
});

test('a run’s programs go to a file of its own, and stay as the trace when the run is cut off', async () => {
	const fixture = await mailHarness();
	try {
		const { status } = await settle(fixture, [
			{ slot: 'A', name: 'cut', observed: [child], proof: complete, cutOff: true },
			{ slot: 'B', name: 'ended', observed: [child], proof: complete },
		]);
		const id = status[0]?.lease?.id ?? '';
		const folder = join(fixture.records, 'runtime', 'slot-runs');
		// The shared list names no program while the run goes on; an ended run leaves no file.
		expect(await readFile(leaseFile(fixture), 'utf8')).not.toContain(child.creationFileTime);
		expect(await readdir(folder)).toEqual([`${id}.jsonl`]);
		expect(await readFile(join(folder, `${id}.jsonl`), 'utf8')).toBe(
			`${JSON.stringify([child])}\n`,
		);
		const override = await fixture.run(['--slot', 'override', 'A', id, 'Checked by hand']);
		expect(override.code, override.error).toBe(0);
		const { slots } = JSON.parse(await readFile(leaseFile(fixture), 'utf8')) as {
			slots: Record<string, unknown>;
		};
		expect(slots.A).toMatchObject({
			settlements: [{ lease: { supervision: { observed: 1, unverified: [root, child] } } }],
		});
		expect(await readdir(folder)).toEqual([]);
	} finally {
		await fixture.dispose();
	}
});

test('an active program, an unreadable count or a recorded program without an exit keeps the slot held', async () => {
	const fixture = await mailHarness();
	try {
		const { problems, status } = await settle(fixture, [
			{
				slot: 'A',
				name: 'still-active',
				observed: [child],
				proof: { ...complete, activeCount: 1 },
			},
			{
				slot: 'B',
				name: 'unreadable-count',
				observed: [child],
				proof: { ...complete, activeCount: null },
			},
			{
				slot: 'C',
				name: 'exit-missing',
				observed: [child],
				proof: { ...complete, exited: [root] },
			},
		]);
		expect(problems).toEqual([
			'The job still has 1 active processes.',
			'ZodError',
			'1 recorded job processes have no verified exit.',
		]);
		expect(status).toMatchObject(
			['A', 'B', 'C'].map((slot) => ({ slot, state: 'held', exit: 'unverified' })),
		);
	} finally {
		await fixture.dispose();
	}
});

const leaseFile = (fixture: { records: string }): string =>
	join(fixture.records, 'runtime', 'slot-leases.json');

test('a run with 20,000 recorded programs leaves a small entry', async () => {
	const fixture = await mailHarness();
	try {
		const observed = Array.from({ length: 20_000 }, (_, index) => ({
			pid: 4096 + index,
			creationFileTime: String(134119083000000000n + BigInt(index)),
		}));
		const proof = { ...complete, exited: [root, ...observed], lifetimeCount: 20_001 };
		const members = join(fixture.root, 'members.json');
		await writeFile(members, JSON.stringify([{ slot: 'A', name: 'large', observed, proof }]));
		const { problems, status } = await settle(fixture, members);
		expect(problems).toEqual([null]);
		expect(status[0]).toMatchObject({
			lastSettlement: {
				lease: { supervision: { observed: 20_000, proof: { exited: 20_001 } } },
			},
		});
		expect((await readFile(leaseFile(fixture))).byteLength).toBeLessThan(2048);
	} finally {
		await fixture.dispose();
	}
});

test('entries written with full lists are reduced by the next change, and none is lost', async () => {
	const fixture = await mailHarness();
	try {
		await settle(fixture, [{ slot: 'A', name: 'first', observed: [child], proof: complete }]);
		interface Entry {
			lease: { id: string; run: string; supervision: Record<string, unknown> };
			evidence: string;
		}
		const read = async () =>
			JSON.parse(await readFile(leaseFile(fixture), 'utf8')) as {
				slots: { A: { settlements: Entry[] } };
			};
		const old = await read();
		const [entry] = old.slots.A.settlements;
		if (!entry) throw new Error('The first run did not settle.');
		const { supervision } = entry.lease;
		const withLists = (id: string, run: string, lists: object): Entry => ({
			...entry,
			lease: { ...entry.lease, id, run, supervision: { ...supervision, ...lists } },
		});
		const aborted = withLists(crypto.randomUUID(), 'aborted', {});
		aborted.lease.supervision = {
			attemptId: supervision.attemptId,
			reservedAt: supervision.reservedAt,
			startupAbort: { at: entry.lease.supervision.reservedAt, reason: 'Never started' },
		};
		const before = [
			withLists(entry.lease.id, 'first', { observed: [child], proof: complete }),
			withLists(crypto.randomUUID(), 'overridden', {
				observed: [child],
				proof: { ...complete, exited: [root] },
			}),
			aborted,
		];
		old.slots.A.settlements = before;
		await writeFile(leaseFile(fixture), JSON.stringify(old));
		const next = await fixture.run(['--slot', 'acquire', 'B', 'next', pin], 'alpha');
		expect(next.code, next.error).toBe(0);
		const after = (await read()).slots.A.settlements;
		const facts = (entries: Entry[]) =>
			entries.map((entry) => ({
				...entry,
				lease: { ...entry.lease, supervision: undefined },
			}));
		expect(facts(after)).toEqual(facts(before));
		expect(after.map(({ lease }) => lease.supervision)).toEqual([
			{ ...supervision, observed: 1, proof: { ...complete, exited: 2 } },
			{
				...supervision,
				observed: 1,
				proof: { ...complete, exited: 1 },
				unverified: [child],
			},
			aborted.lease.supervision,
		]);
		const again = await fixture.run(['--slot', 'acquire', 'A', 'overridden', pin], 'alpha');
		expect(again.error).toContain('already settled');
	} finally {
		await fixture.dispose();
	}
});

test('an override keeps the programs that have no verified exit', async () => {
	const fixture = await mailHarness();
	try {
		const { problems, status } = await settle(fixture, [
			{
				slot: 'A',
				name: 'exit-missing',
				observed: [child],
				proof: { ...complete, exited: [root] },
			},
		]);
		expect(problems).toEqual(['1 recorded job processes have no verified exit.']);
		const id = status[0]?.lease?.id ?? '';
		const override = await fixture.run(['--slot', 'override', 'A', id, 'Checked by hand']);
		expect(override.code, override.error).toBe(0);
		const { slots } = JSON.parse(await readFile(leaseFile(fixture), 'utf8')) as {
			slots: Record<string, unknown>;
		};
		expect(slots.A).toMatchObject({
			settlements: [
				{
					lease: {
						supervision: { observed: 1, proof: { exited: 1 }, unverified: [child] },
					},
				},
			],
		});
	} finally {
		await fixture.dispose();
	}
});
