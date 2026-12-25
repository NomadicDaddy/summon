import { expect, test } from 'bun:test';
import { join } from 'node:path';

import { mailHarness } from './fixtures/mail-harness.ts';

const pin = '14cc644c61196b6b60898850d4ae5ce461267c97';
const root = { pid: 1024, creationFileTime: '134119081000000000' };
const child = { pid: 2048, creationFileTime: '134119082000000000' };
const complete = { root, exited: [root, child], lifetimeCount: 2, activeCount: 0, rootExitCode: 0 };

// Each run takes a slot, records its root and members, then submits its proof as the supervisor does.
const script = `
const lease = await import(process.argv[1]);
const [pin, runs] = [process.argv[2], JSON.parse(process.argv[3])];
const problems = [];
for (const { slot, name, observed, proof } of runs) {
    const { id } = await lease.acquireSlotLease(slot, name, pin);
    const attempt = await lease.reserveSlotSupervisor(slot, id);
    if (!proof) continue;
    await lease.recordSlotSupervisorRoot(slot, id, attempt, process.pid, proof.root, async () => {});
    await lease.recordSlotSupervisorMembers(slot, id, attempt, observed);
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
}

async function settle(fixture: Awaited<ReturnType<typeof mailHarness>>, runs: Run[]) {
	const result = Bun.spawn(
		[
			process.execPath,
			'-e',
			script,
			join(import.meta.dir, '../src/slot-lease.ts'),
			pin,
			JSON.stringify(runs),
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
		// The command prints counts, while the store keeps every identity as evidence.
		const printed = await fixture.run(['--slot', 'status']);
		expect((JSON.parse(printed.out) as unknown[])[1]).toMatchObject({
			lastSettlement: { lease: { supervision: { observed: 1, proof: { exited: 2 } } } },
		});
		expect(status[1]).toMatchObject({
			lastSettlement: { lease: { supervision: { observed: [child], proof: complete } } },
		});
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
