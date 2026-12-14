import { afterEach, beforeEach, expect, test } from 'bun:test';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { exitProofProblem } from '../src/slot-exit-proof.ts';
import { mailHarness } from './fixtures/mail-harness.ts';

const pin = '14cc644c61196b6b60898850d4ae5ce461267c97';
const root = { pid: 1024, creationFileTime: '134119081000000000' };
const child = { pid: 2048, creationFileTime: '134119082000000000' };
const complete = { root, exited: [root, child], lifetimeCount: 2, activeCount: 0, rootExitCode: 0 };
const command = ['--slot'];
let fixture: Awaited<ReturnType<typeof mailHarness>>;

beforeEach(async () => {
	fixture = await mailHarness();
});

afterEach(async () => {
	await fixture.dispose();
});

test('reconciliation requires the exact creation identity, distinct exits and zero active members', () => {
	expect(exitProofProblem(root, complete)).toBeUndefined();
	expect(exitProofProblem(root, { ...complete, exited: [root] })).toContain('Verified 1 of 2');
	expect(exitProofProblem(root, { ...complete, exited: [root, root] })).toContain('repeats');
	expect(exitProofProblem(root, { ...complete, activeCount: 1 })).toContain('1 active');
	const reused = { ...root, creationFileTime: '134119083000000000' };
	expect(exitProofProblem(root, { ...complete, root: reused })).toContain('different root');
	expect(exitProofProblem(root, { ...complete, exited: [reused, child] })).toContain(
		'no verified exit',
	);
});

test('a missing observation keeps the lease held and a member recovered by polling counts', async () => {
	const fixture = await mailHarness();
	try {
		const script = `
const lease = await import(process.argv[1]);
const pin = process.argv[2];
const proof = JSON.parse(process.argv[3]);
for (const [slot, name, exited] of [
    ['A', 'identity-missed', [proof.root]],
    ['B', 'identity-recovered', proof.exited],
]) {
    const { id } = await lease.acquireSlotLease(slot, name, pin);
    const attempt = await lease.reserveSlotSupervisor(slot, id);
    await lease.recordSlotSupervisorRoot(slot, id, attempt, process.pid, proof.root, async () => {});
    await lease.completeSlotSupervisor(slot, id, attempt, { ...proof, exited });
}
const uncertain = await lease.acquireSlotLease('C', 'startup-unconfirmed', pin);
await lease.reserveSlotSupervisor('C', uncertain.id);
console.log(JSON.stringify(await lease.slotLeaseStatus()));
`;
		const result = Bun.spawn(
			[
				process.execPath,
				'-e',
				script,
				join(import.meta.dir, '../src/slot-lease.ts'),
				pin,
				JSON.stringify(complete),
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
		const [missing, recovered, uncertain] = JSON.parse(out) as [
			unknown,
			unknown,
			{ lease: { id: string } },
		];
		expect(missing).toMatchObject({
			slot: 'A',
			state: 'held',
			exit: 'unverified',
			lease: { supervision: { proof: { exited: [root] } } },
		});
		expect(recovered).toMatchObject({
			slot: 'B',
			state: 'free',
			lastSettlement: { lease: { supervision: { proof: complete } } },
		});
		expect(uncertain).toMatchObject({ slot: 'C', state: 'held', exit: 'unverified' });
		const release = await fixture.run(
			['--slot', 'release', 'C', uncertain.lease.id, 'Unconfirmed startup'],
			'alpha',
		);
		expect(release.code).toBe(1);
		expect(release.error).toContain('supervisor must verify exit');
	} finally {
		await fixture.dispose();
	}
});

test('competing launches share one three-slot inventory and acquire retries keep their ID', async () => {
	const acquireA = ['--slot', 'acquire', 'A', 'first-run', pin];
	const attempts = await Promise.all([
		fixture.run(acquireA, 'alpha'),
		fixture.run(acquireA, 'beta'),
	]);
	const winner = attempts[0].code === 0 ? 'alpha' : 'beta';
	const acquired = attempts[winner === 'alpha' ? 0 : 1];
	expect(attempts.map(({ code }) => code).sort()).toEqual([0, 1]);
	expect((await fixture.run(acquireA, winner)).out).toBe(acquired.out);
	expect((await fixture.run(['--slot', 'acquire', 'B', 'second-run', pin], 'alpha')).code).toBe(
		0,
	);
	expect((await fixture.run(['--slot', 'acquire', 'C', 'third-run', pin], 'beta')).code).toBe(0);
	expect((await fixture.run(['--slot', 'acquire', 'D', 'fourth-run', pin], 'alpha')).code).toBe(
		1,
	);
	const status = await fixture.run([...command, 'status']);
	expect(status.code).toBe(0);
	expect(JSON.parse(status.out)).toEqual([
		expect.objectContaining({ slot: 'A', state: 'held', exit: 'unverified' }),
		expect.objectContaining({ slot: 'B', state: 'held', exit: 'unverified' }),
		expect.objectContaining({ slot: 'C', state: 'held', exit: 'unverified' }),
	]);
});

test('a replaced launch retains its unverified lease until an operator settles the exact ID', async () => {
	const first = await fixture.run(['--slot', 'acquire', 'A', 'old-run', pin], 'alpha');
	expect(first.code).toBe(0);
	const { id } = JSON.parse(first.out) as { id: string };
	const activityPath = join(fixture.records, 'runtime/alpha/activity.json');
	await writeFile(
		activityPath,
		JSON.stringify({
			workingOn: '',
			state: 'idle',
			updatedAt: new Date().toISOString(),
			nonce: 'replacement',
		}),
	);
	const replacement = { SUMMON_NONCE: 'replacement' };
	const override = ['--slot', 'override', 'A', id, 'Operator verified all run processes settled'];
	expect(
		(await fixture.run(['--slot', 'release', 'A', id, 'Exited'], 'alpha', replacement)).code,
	).toBe(1);
	expect((await fixture.run(override, 'alpha', replacement)).code).toBe(1);
	expect((await fixture.run(['--slot', 'acquire', 'A', 'new-run', pin], 'beta')).code).toBe(1);
	expect(
		(JSON.parse((await fixture.run([...command, 'status'])).out) as unknown[])[0],
	).toMatchObject({
		state: 'held',
		exit: 'unverified',
		lease: { id, owner: { seat: 'alpha', nonce: 'test-launch' } },
	});
	const cleared = await fixture.run(override);
	expect(cleared.code).toBe(0);
	expect(JSON.parse(cleared.out)).toMatchObject({
		actor: { kind: 'operator' },
		evidence: override[4],
		lease: { id },
	});
	const second = await fixture.run(['--slot', 'acquire', 'A', 'new-run', pin], 'beta');
	expect(second.code).toBe(0);
	const next = JSON.parse(second.out) as { id: string };
	expect((await fixture.run(override)).out).toBe(cleared.out);
	expect(
		(JSON.parse((await fixture.run([...command, 'status'])).out) as unknown[])[0],
	).toMatchObject({
		state: 'held',
		lease: { owner: { seat: 'beta' } },
		lastSettlement: { lease: { id } },
	});
	expect(
		(await fixture.run(['--slot', 'release', 'A', next.id, 'Later run settled'], 'beta')).code,
	).toBe(0);
	expect((await fixture.run(override)).out).toBe(cleared.out);
});

test('explicit release is exact, idempotent, and ignores an interrupted replacement file', async () => {
	const path = join(fixture.records, 'runtime', 'slot-leases.json');
	const acquire = ['--slot', 'acquire', 'C', 'required-run', pin];
	const first = await fixture.run(acquire, 'alpha');
	expect(first.code).toBe(0);
	const { id } = JSON.parse(first.out) as { id: string };
	await writeFile(`${path}.interrupted.tmp`, '{"version":1,"slots":');
	const release = ['--slot', 'release', 'C', id, 'Runner and owned children exited'];
	expect((await fixture.run(release, 'beta')).code).toBe(1);
	const settled = await fixture.run(release, 'alpha');
	expect(settled.code).toBe(0);
	expect((await fixture.run(release, 'alpha')).out).toBe(settled.out);
	expect((await fixture.run(acquire, 'alpha')).code).toBe(1);
	expect(
		(JSON.parse((await fixture.run([...command, 'status'])).out) as unknown[])[2],
	).toMatchObject({
		state: 'free',
	});
});
