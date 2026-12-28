import { afterEach, beforeEach, expect, test } from 'bun:test';
import { mkdir, readdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { initializeActivity } from '../src/agent-activity.ts';
import { prepareCatchUp } from '../src/checkpoint-skip-capture.ts';
import { communicationSend } from '../src/communication-gate.ts';
import { communicationState } from '../src/communication-state.ts';
import { appendLocalEvent } from '../src/local-room.ts';
import { locked } from '../src/mail-files.ts';
import { markReady, saveDelivery } from '../src/mail-session.ts';
import { lockTelegramConfiguration, telegramConfig } from '../src/telegram-api.ts';
import { pollWakeTelegram, type TelegramPollState } from '../src/telegram-live.ts';
import { telegramPollStatus } from '../src/telegram-poll-status.ts';
import { roomEvents } from '../src/telegram-room.ts';
import { createWakeCoordinator } from '../src/wake-coordinator.ts';
import { wakeErrors } from '../src/wake-errors.ts';
import { mailHarness } from './fixtures/mail-harness.ts';
import { update } from './fixtures/telegram-harness.ts';

/*
 * A made-up Telegram on this computer, asked over a real connection. What it does with a request is
 * set by each test: never answer, answer late, refuse, or answer at once.
 */
type Answer = () => Promise<Response> | Response;
const NONCE = 'telegram-wait-fixture';
const config = { botToken: '123:fixture', chatId: '456', allowedUserIds: ['456'] };
const answered = (...result: unknown[]): Response => Response.json({ ok: true, result });
const never: Answer = () => new Promise<Response>(() => undefined);
const refuse: Answer = () => Response.json({ ok: false }, { status: 502 });

const originalFetch = globalThis.fetch;
const previous = {
	SUMMON_AGENT: process.env.SUMMON_AGENT,
	SUMMON_HOME: process.env.SUMMON_HOME,
	SUMMON_NONCE: process.env.SUMMON_NONCE,
	SUMMON_ROOM_WAKE_QUIET_MS: process.env.SUMMON_ROOM_WAKE_QUIET_MS,
};
let fixture: Awaited<ReturnType<typeof mailHarness>>;
let server: Bun.Server<undefined>;
let answer: Answer;
let requests: number;

beforeEach(async () => {
	fixture = await mailHarness();
	Object.assign(process.env, {
		// Empty as in the Team Window, which looks after every teammate.
		SUMMON_AGENT: '',
		SUMMON_HOME: fixture.records,
		SUMMON_NONCE: NONCE,
		SUMMON_ROOM_WAKE_QUIET_MS: '0',
	});
	await mkdir(join(fixture.records, 'integrations'));
	await writeFile(join(fixture.records, 'integrations/telegram.json'), JSON.stringify(config));
	answer = never;
	requests = 0;
	server = Bun.serve({
		port: 0,
		hostname: '127.0.0.1',
		fetch: () => {
			requests++;
			return answer();
		},
	});
	globalThis.fetch = Object.assign(
		(_url: string | URL | Request, init?: RequestInit) => originalFetch(server.url, init),
		{ preconnect: originalFetch.preconnect },
	);
	for (const name of ['alpha', 'beta']) {
		await initializeActivity(name, NONCE);
		await saveDelivery(name, {
			nonce: NONCE,
			pid: process.pid,
			state: 'unconfirmed',
			reason: '',
			thread: 'fixture-thread',
		});
		await markReady(name, NONCE);
	}
});

afterEach(async () => {
	globalThis.fetch = originalFetch;
	await server.stop(true);
	for (const [key, value] of Object.entries(previous)) {
		if (value === undefined) Reflect.deleteProperty(process.env, key);
		else process.env[key] = value;
	}
	await fixture.dispose();
});

/** One wake check of a teammate for whom a post has just arrived, and how long it took. */
async function wake(
	name: string,
	state?: TelegramPollState,
): Promise<{ ms: number; notices: number }> {
	await appendLocalEvent({
		replyTo: null,
		sender: { kind: 'user', id: 'operator' },
		source: 'local',
		text: `@${name} please look`,
	});
	let notices = 0;
	const cycle = createWakeCoordinator(
		name,
		NONCE,
		() => {
			notices++;
			return Promise.resolve();
		},
		() => true,
		() => Promise.resolve(true),
		{},
		state,
	);
	const started = performance.now();
	await cycle();
	return { ms: performance.now() - started, notices };
}
/** Receivers share one rhythm of two seconds; this lets the next check ask right away. */
const nextPoll = () =>
	writeFile(join(fixture.records, 'integrations/telegram-state/123/polled-at'), '0');
const telegramErrors = async (name: string) =>
	(await wakeErrors(name)).filter(({ stage }) => stage === 'telegram inventory');

test('a Telegram that never answers delays one wake by two seconds, and the next ones not at all', async () => {
	const first = await wake('alpha');
	expect(first.notices).toBe(1);
	expect(first.ms).toBeGreaterThan(1900);
	expect(first.ms).toBeLessThan(4000);
	for (const name of ['beta', 'alpha']) {
		await nextPoll();
		const later = await wake(name);
		expect(later.notices).toBe(1);
		expect(later.ms).toBeLessThan(1500);
	}
	expect(requests).toBe(1);
	// Nothing is known to have failed: no status, no message, and a local send still asks itself.
	expect(await telegramPollStatus(await telegramConfig())).toBeUndefined();
	expect(await telegramErrors('alpha')).toEqual([]);
	answer = () => answered();
	await communicationSend('send the Room post', () => Promise.resolve());
	expect(requests).toBe(2);
}, 20_000);

test('a refused request is reported once and starts the same pause; a success ends it', async () => {
	answer = refuse;
	expect((await wake('alpha')).notices).toBe(1);
	expect((await telegramPollStatus(await telegramConfig()))?.failure).toContain('HTTP 502');
	expect(await telegramErrors('alpha')).toHaveLength(1);
	await nextPoll();
	expect((await wake('beta')).notices).toBe(1);
	expect(await telegramErrors('beta')).toEqual([]);
	expect(requests).toBe(1);

	// A check that was left out is no success: the failure stays until Telegram has answered.
	await wake('alpha');
	expect((await telegramErrors('alpha'))[0]?.recoveredAt).toBeUndefined();
	answer = () => answered();
	await nextPoll();
	await pollWakeTelegram('alpha');
	expect(requests).toBe(2);
	await nextPoll();
	await wake('alpha');
	expect(requests).toBe(3);
	expect((await telegramErrors('alpha'))[0]?.recoveredAt).toBeDefined();
}, 20_000);

test('a check that asked nothing clears no earlier failure', async () => {
	answer = refuse;
	await wake('alpha');
	const integrations = join(fixture.records, 'integrations');
	const status = JSON.parse(
		await fixture.read('integrations/telegram-poll-status.json'),
	) as object;
	// The pause is over; now the shared rhythm, then a poll under way, leave the request out.
	await writeFile(
		join(integrations, 'telegram-poll-status.json'),
		JSON.stringify({ ...status, at: Date.now() - 61_000 }),
	);
	answer = () => answered();
	const polled = join(integrations, 'telegram-state/123/polled-at');
	await writeFile(polled, String(Date.now()));
	await wake('alpha');
	await nextPoll();
	await locked(join(integrations, 'telegram-state/123/poll.lock'), () => wake('alpha'));
	expect(requests).toBe(1);
	expect((await telegramErrors('alpha'))[0]?.recoveredAt).toBeUndefined();
	await wake('alpha');
	expect(requests).toBe(2);
	expect((await telegramErrors('alpha'))[0]?.recoveredAt).toBeDefined();
}, 20_000);

test('the background poll goes on during the pause, brings a halt, and ends the pause', async () => {
	await wake('alpha');
	answer = () => answered(update(1, 'halt'));
	await nextPoll();
	expect(await pollWakeTelegram('beta')).toBe(1);
	expect((await communicationState()).paused).toBe(true);
	answer = () => answered();
	await nextPoll();
	expect((await wake('alpha')).notices).toBe(0);
	expect(requests).toBe(3);
}, 20_000);

test('an answer after the limit is fetched again later and stored once', async () => {
	answer = async () => {
		await Bun.sleep(2600);
		return answered(update(1, 'Late'));
	};
	expect((await wake('alpha')).ms).toBeLessThan(2600 + 1400);
	const current = await telegramConfig();
	expect(await roomEvents(current)).toHaveLength(0);
	answer = () => answered(update(1, 'Late'));
	await nextPoll();
	await pollWakeTelegram('alpha');
	expect((await roomEvents(current)).map(({ text }) => text)).toEqual(['Late']);
}, 20_000);

test('an answer that arrives before the limit is stored whole, even when storing takes longer', async () => {
	let holding: Promise<void> | undefined;
	answer = async () => {
		await Bun.sleep(1500);
		const held = Promise.withResolvers<undefined>();
		holding = lockTelegramConfiguration(fixture.records, async () => {
			held.resolve(undefined);
			await Bun.sleep(1200);
		});
		await held.promise;
		return answered(update(1, 'One'), update(2, 'Two'));
	};
	const { ms } = await wake('alpha');
	await holding;
	expect(ms).toBeGreaterThan(2600);
	expect((await roomEvents(await telegramConfig())).map(({ text }) => text)).toEqual([
		'One',
		'Two',
	]);
	const state = 'integrations/telegram-state/123';
	expect(await fixture.read(`${state}/offset`)).toBe('3');
	expect(await fixture.read(`${state}/backlog`)).toBe('clear');
	expect(await telegramErrors('alpha')).toEqual([]);
	// No backlog is left behind that would make a local send refuse.
	answer = () => answered();
	await communicationSend('send the Room post', () => Promise.resolve());
}, 20_000);

test('a catch-up waits as briefly, holds the Telegram position and shares the pause', async () => {
	const started = performance.now();
	const first = await prepareCatchUp('beta', 1);
	expect(performance.now() - started).toBeLessThan(4000);
	expect(first.catchUp.telegramCoverage).toEqual({ held: true, reason: 'refresh-busy' });
	await nextPoll();
	expect((await wake('alpha')).ms).toBeLessThan(1500);
	expect(requests).toBe(1);

	answer = refuse;
	await nextPoll();
	await pollWakeTelegram('alpha').catch(() => undefined);
	expect(requests).toBe(2);
	const { catchUp } = await prepareCatchUp('beta', 1);
	expect(catchUp.telegramCoverage).toEqual({ held: true, reason: 'request-failed' });
	expect(requests).toBe(2);
}, 20_000);

test('a catch-up leaves a late answer for later, and one that succeeds ends the pause', async () => {
	answer = async () => {
		await Bun.sleep(2600);
		return answered(update(1, 'Late'));
	};
	const late = await prepareCatchUp('beta', 1);
	expect(late.catchUp.telegramCoverage).toEqual({ held: true, reason: 'refresh-busy' });
	const current = await telegramConfig();
	expect(await roomEvents(current)).toHaveLength(0);

	answer = () => answered(update(1, 'Late'));
	await nextPoll();
	await pollWakeTelegram('alpha');
	expect((await roomEvents(current)).map(({ text }) => text)).toEqual(['Late']);
	answer = () => answered();
	await nextPoll();
	const { catchUp } = await prepareCatchUp('beta', 1);
	expect(catchUp.telegramCoverage?.held).not.toBe(true);
	expect(requests).toBe(3);
}, 20_000);

test('switching Telegram off ends an earlier failure in the same launch', async () => {
	const state: TelegramPollState = { answered: false, failed: false };
	answer = refuse;
	await wake('alpha', state);
	expect(state.failed).toBe(true);
	await writeFile(
		join(fixture.records, 'integrations/telegram.json'),
		JSON.stringify({ ...config, enabled: false }),
	);
	await wake('alpha', state);
	expect(state.failed).toBe(false);
	expect((await telegramErrors('alpha'))[0]?.recoveredAt).toBeDefined();
}, 20_000);

test('with Telegram off there is no request, no wait and no new file', async () => {
	const integrations = join(fixture.records, 'integrations');
	await writeFile(
		join(integrations, 'telegram.json'),
		JSON.stringify({ ...config, enabled: false }),
	);
	const before = await readdir(integrations);
	const { ms, notices } = await wake('alpha');
	expect(notices).toBe(1);
	expect(ms).toBeLessThan(1500);
	expect(requests).toBe(0);
	expect(await readdir(integrations)).toEqual(before);
}, 20_000);
