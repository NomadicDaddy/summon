import { afterEach, beforeEach, expect, test } from 'bun:test';
import { join } from 'node:path';

import { initializeActivity } from '../src/agent-activity.ts';
import { sessionHeartbeat } from '../src/head-down-model.ts';
import { sendHuman } from '../src/local-room-access.ts';
import { atomicWrite } from '../src/mail-files.ts';
import { pendingMessages } from '../src/mailbox.ts';
import { processAlive } from '../src/process-owner.ts';
import { claimRestWake, finishRestWake, readRest, refreshRest, stopForRest } from '../src/rest.ts';
import { mailHarness } from './fixtures/mail-harness.ts';

let fixture: Awaited<ReturnType<typeof mailHarness>>;
const priorHome = process.env.SUMMON_HOME;

beforeEach(async () => {
	fixture = await mailHarness();
	process.env.SUMMON_HOME = fixture.records;
});

afterEach(async () => {
	if (priorHome === undefined) delete process.env.SUMMON_HOME;
	else process.env.SUMMON_HOME = priorHome;
	await fixture.dispose();
});

const requestHeadDown = (nonce = 'test-launch') =>
	fixture.run(
		['--head-down', 'request', 'Fixture goal', 'Fixture done', '--return-to-normal'],
		'alpha',
		{
			SUMMON_NONCE: nonce,
		},
	);

async function claimWake(resume = false) {
	expect((await fixture.run(['--rest', 'ready'], 'alpha')).code).toBe(0);
	const ready = await readRest('alpha');
	if (!ready) throw new Error('Fixture rest was not confirmed');
	if (resume) await stopForRest('alpha', ready.id, () => Promise.resolve(), 'claude');
	const event = await sendHuman('@alpha addressed work');
	expect((await refreshRest('alpha'))?.mode).toBe('wake-requested');
	expect((await fixture.run(['--room', 'ack', String(event.id)], 'alpha')).code).toBe(0);
	expect(await claimRestWake('alpha', ready.id)).toMatchObject({ id: ready.id, resume });
	return ready.id;
}

test.each(['cancel', 'ready'] as const)(
	'owner rest %s cannot discard a claimed wake before finish',
	async (command) => {
		const id = await claimWake();
		const refused = await fixture.run(['--rest', command], 'alpha');
		expect(refused.code).toBe(1);
		expect(refused.error).toContain('wake is in progress');
		expect(await readRest('alpha')).toMatchObject({ id, mode: 'waking' });
		expect((await requestHeadDown()).code).toBe(1);
		await finishRestWake('alpha', id);
		expect((await requestHeadDown()).code).toBe(0);
	},
);

test('a resumed launch cannot enter head-down until the preceding launch finishes waking', async () => {
	const id = await claimWake(true);
	const nonce = 'resumed-launch';
	await initializeActivity('alpha', nonce, 'claude');
	await sessionHeartbeat('alpha', nonce);
	const refused = await requestHeadDown(nonce);
	expect(refused.code).toBe(1);
	expect(refused.error).toContain('wake is in progress');
	expect(await readRest('alpha')).toMatchObject({ id, mode: 'waking', nonce: 'test-launch' });
	await finishRestWake('alpha', id);
	expect((await requestHeadDown(nonce)).code).toBe(0);
});

test('the owner can record a dead wake claimant as interrupted without a desktop receiver', async () => {
	const id = await claimWake();
	const claimed = await readRest('alpha');
	if (!claimed) throw new Error('Missing claimed wake');
	const child = Bun.spawn([process.execPath, '--version'], { stdout: 'ignore' });
	expect(await child.exited).toBe(0);
	expect(processAlive(child.pid)).toBe(false);
	const path = join(fixture.records, 'runtime/alpha/rest.json');
	await atomicWrite(path, JSON.stringify({ ...claimed, wakePid: child.pid }));
	const cursor = await fixture.read('runtime/alpha/room.cursor');
	const refused = await requestHeadDown();
	expect(refused.code).toBe(1);
	expect(refused.error).toContain('summon --rest cancel');
	const recovered = await fixture.run(['--rest', 'cancel'], 'alpha');
	expect(recovered.code).toBe(0);
	expect(recovered.out).toContain('Wake interrupted');
	expect(await readRest('alpha')).toMatchObject({ id, mode: 'uncertain', resume: false });
	expect(await pendingMessages('alpha')).toHaveLength(0);
	expect(await fixture.read('runtime/alpha/room.cursor')).toBe(cursor);
	expect((await requestHeadDown()).code).toBe(0);
});
