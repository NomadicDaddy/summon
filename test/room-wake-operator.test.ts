import { afterEach, beforeEach, expect, test } from 'bun:test';
import { join } from 'node:path';

import { prepareLocalRoomNotice } from '../src/local-room-live.ts';
import { appendLocalEvent } from '../src/local-room.ts';
import { atomicWrite } from '../src/mail-files.ts';
import { ROOM_WAKE_OPERATOR_QUIET_MS, ROOM_WAKE_QUIET_MS } from '../src/room-wake.ts';
import { nextTelegramRoomWakeAt, prepareTelegramNotice } from '../src/telegram-live.ts';
import { recordRoomEvent } from '../src/telegram-room.ts';
import { mailHarness } from './fixtures/mail-harness.ts';

// The real waiting times on both paths: the deadline is read, never waited for.
const config = { botToken: '123:fixture', chatId: '456', allowedUserIds: ['456'] };
const nonce = 'operator-post-fixture';
const KEYS = [
	'SUMMON_HOME',
	'SUMMON_AGENT',
	'SUMMON_NONCE',
	'SUMMON_ROOM_WAKE_QUIET_MS',
	'SUMMON_ROOM_WAKE_MAX_HOLD_MS',
] as const;
const saved = KEYS.map((key) => [key, process.env[key]] as const);
let fixture: Awaited<ReturnType<typeof mailHarness>>;

beforeEach(async () => {
	fixture = await mailHarness();
	for (const key of KEYS) Reflect.deleteProperty(process.env, key);
	process.env.SUMMON_HOME = fixture.records;
	process.env.SUMMON_NONCE = nonce;
});
afterEach(async () => {
	for (const [key, value] of saved) {
		if (value === undefined) Reflect.deleteProperty(process.env, key);
		else process.env[key] = value;
	}
	await fixture.dispose();
});

const post = (kind: 'agent' | 'cli' | 'user', text: string) =>
	appendLocalEvent({
		sender: { kind, id: kind === 'user' ? 'operator' : 'alpha' },
		text,
		replyTo: null,
		source: 'local',
	});

async function localWait(): Promise<number> {
	let deadline: number | undefined;
	const now = Date.now();
	await prepareLocalRoomNotice('beta', nonce, undefined, false, undefined, (decision) => {
		expect(decision.result).toBe('batching');
		deadline = decision.deadline;
	});
	return (deadline ?? NaN) - now;
}

test("in the Room a teammate's post waits for quiet and the operator's for 5 seconds", async () => {
	await post('agent', '@beta from a teammate');
	expect(await localWait()).toBeGreaterThanOrEqual(ROOM_WAKE_QUIET_MS);
	// Scripts post as `cli`: everybody hears of it, after the ordinary wait.
	await post('cli', 'an aidd run ended');
	expect(await localWait()).toBeGreaterThanOrEqual(ROOM_WAKE_QUIET_MS);

	await post('user', 'from the operator');
	await post('agent', '@beta right behind it');
	const wait = await localWait();
	expect(wait).toBeGreaterThanOrEqual(ROOM_WAKE_OPERATOR_QUIET_MS);
	expect(wait).toBeLessThan(ROOM_WAKE_QUIET_MS / 2);
});

test('on Telegram the same two waits apply', async () => {
	await atomicWrite(join(fixture.records, 'integrations/telegram.json'), JSON.stringify(config));
	const wait = async () => {
		const now = Date.now();
		process.env.SUMMON_AGENT = 'beta';
		expect(await prepareTelegramNotice('beta', nonce)).toBeUndefined();
		Reflect.deleteProperty(process.env, 'SUMMON_AGENT');
		return (nextTelegramRoomWakeAt(now) ?? NaN) - now;
	};
	const record = (messageId: number, kind: 'agent' | 'user', text: string) =>
		recordRoomEvent(config, {
			messageId,
			text,
			sender: { kind, id: kind === 'user' ? '456' : 'alpha' },
			replyTo: null,
		});
	await record(1, 'agent', '@beta from a teammate');
	expect(await wait()).toBeGreaterThanOrEqual(ROOM_WAKE_QUIET_MS);

	await record(2, 'user', 'from the operator');
	await record(3, 'agent', '@beta right behind it');
	const second = await wait();
	expect(second).toBeGreaterThanOrEqual(ROOM_WAKE_OPERATOR_QUIET_MS);
	expect(second).toBeLessThan(ROOM_WAKE_QUIET_MS / 2);
});
