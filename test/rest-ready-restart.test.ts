import { afterEach, beforeEach, expect, test } from 'bun:test';

import { initializeActivity } from '../src/agent-activity.ts';
import { tickRest } from '../src/desktop/rest.ts';
import { appendLocalEvent } from '../src/local-room.ts';
import { readRest, stopForRest } from '../src/rest.ts';
import { acquireSessionLock } from '../src/session-lock.ts';
import { mailHarness } from './fixtures/mail-harness.ts';
import { presenceTeam } from './fixtures/presence-groups.ts';

// A seat that confirmed rest keeps that mark when its window closes. The operator's next post
// must still start it, whichever of the Room scan and the rest scan reaches it first.

let fixture: Awaited<ReturnType<typeof mailHarness>>;
let h: ReturnType<typeof presenceTeam>;
const previous = process.env.SUMMON_HOME;
beforeEach(async () => {
	fixture = await mailHarness();
	process.env.SUMMON_HOME = fixture.records;
	await initializeActivity('alpha', 'test-launch');
	expect((await fixture.run(['--rest', 'ready'], 'alpha')).code).toBe(0);
	expect((await readRest('alpha'))?.mode).toBe('ready');
	h = presenceTeam();
});
afterEach(async () => {
	await h.close();
	if (previous === undefined) delete process.env.SUMMON_HOME;
	else process.env.SUMMON_HOME = previous;
	await fixture.dispose();
});

const post = (text = '@alpha the window is open again') =>
	appendLocalEvent({
		sender: { kind: 'user', id: 'operator' },
		text,
		replyTo: null,
		source: 'local',
	});

test('a post starts a seat that rested before the window closed, Room scan first', async () => {
	await h.team.wakeMentions(await post());
	expect(h.launched()).toBe(1);
	await tickRest(h.team);
	await h.team.flushPendingMentionWakes();
	expect(h.launched()).toBe(1);
});

test('the same post starts it once when the rest scan comes first', async () => {
	const event = await post('@all the window is open again');
	await tickRest(h.team);
	expect((await readRest('alpha'))?.mode).toBe('wake-requested');
	await h.team.wakeMentions(event);
	await tickRest(h.team);
	expect(h.team.sessions.get('alpha')?.agent.status).toBe('running');
	expect(h.launched()).toBe(2); // alpha and beta, once each
});

test('a resting seat that runs in this window is left to the rest scan', async () => {
	await h.team.start('alpha', false);
	await h.team.wakeMentions(await post());
	expect(h.launched()).toBe(1);
	expect((await readRest('alpha'))?.mode).toBe('ready');
});

test('a rest-stopped seat is still started by the rest scan alone', async () => {
	const ready = await readRest('alpha');
	if (!ready) throw new Error('Missing rest confirmation');
	await stopForRest('alpha', ready.id, () => Promise.resolve(), 'claude');
	await h.team.wakeMentions(await post());
	expect(h.launched()).toBe(0);
	await tickRest(h.team);
	expect(h.launched()).toBe(1);
});

test('a seat that runs outside this window is not started a second time', async () => {
	const lock = await acquireSessionLock('alpha');
	expect(lock).toBeDefined();
	try {
		await h.team.wakeMentions(await post());
		expect(h.launched()).toBe(0);
	} finally {
		await lock?.release();
	}
});
