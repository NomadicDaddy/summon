import { afterEach, beforeEach, expect, test } from 'bun:test';
import { join } from 'node:path';

import { prepareLocalRoomNotice } from '../src/local-room-live.ts';
import { appendLocalEvent } from '../src/local-room.ts';
import { atomicWrite } from '../src/mail-files.ts';
import { responseInventory } from '../src/response-watchdog-inventory.ts';
import { localCursorPath } from '../src/room-cursor.ts';
import { roomWakesFor } from '../src/room-wake-answers.ts';
import { saveRoomWakePolicy } from '../src/room-wake-policy.ts';
import { newRecord, recordPath } from '../src/store.ts';
import { prepareTelegramNotice, roomCursorPath } from '../src/telegram-live.ts';
import { recordRoomEvent } from '../src/telegram-room.ts';
import { mailHarness } from './fixtures/mail-harness.ts';

const config = { botToken: '123:fixture', chatId: '456', allowedUserIds: ['456'] };
const KEYS = ['SUMMON_HOME', 'SUMMON_AGENT', 'SUMMON_NONCE', 'SUMMON_ROOM_WAKE_QUIET_MS'] as const;
const saved = KEYS.map((key) => [key, process.env[key]] as const);
let fixture: Awaited<ReturnType<typeof mailHarness>>;

beforeEach(async () => {
	fixture = await mailHarness();
	Reflect.deleteProperty(process.env, 'SUMMON_AGENT');
	process.env.SUMMON_HOME = fixture.records;
	process.env.SUMMON_NONCE = 'answers-fixture';
	process.env.SUMMON_ROOM_WAKE_QUIET_MS = '0';
});
afterEach(async () => {
	for (const [key, value] of saved) {
		if (value === undefined) Reflect.deleteProperty(process.env, key);
		else process.env[key] = value;
	}
	await fixture.dispose();
});

async function register(name: string, memberType: 'pm' | 'teammate'): Promise<void> {
	await atomicWrite(
		recordPath(name),
		JSON.stringify({ ...newRecord(name, fixture.root, 'claude'), memberType }),
	);
}

const post = (kind: 'agent' | 'cli' | 'user', id: string, text: string, replyTo: number | null) =>
	appendLocalEvent({ sender: { kind, id }, text, replyTo, source: 'local' });

/** What the response watchdog waits for, as room or Telegram bounds. */
async function awaited(member: string, source: 'room' | 'telegram'): Promise<number[]> {
	process.env.SUMMON_AGENT = member;
	const { targets, failures } = await responseInventory(member, 'answers-fixture');
	Reflect.deleteProperty(process.env, 'SUMMON_AGENT');
	expect(failures).toEqual([]);
	return targets.filter((target) => target.source === source).map(({ through }) => through);
}

/** The posts a member's notice names as theirs, or none when there is no notice. */
async function named(member: string): Promise<number[]> {
	const part = await prepareLocalRoomNotice(member, 'answers-fixture');
	return part?.roomCauses?.causes.map(({ eventId }) => eventId) ?? [];
}

test("the operator's reply wakes the one it answers and the PM, a new post everybody", async () => {
	await register('beta', 'teammate');
	await register('gamma', 'teammate');
	await register('lead', 'pm');
	const question = await post('agent', 'beta', 'May I?', null);
	const answer = await post('user', 'operator', 'Yes', question.id);
	expect(await named('beta')).toEqual([answer.id]);
	expect(await named('gamma')).toEqual([]);
	expect(await named('lead')).toContain(answer.id);

	const news = await post('user', 'operator', 'A new post', null);
	const afterthought = await post('user', 'operator', 'And one more thing', news.id);
	// The reply for somebody else is no cause even when gamma is woken anyway.
	expect(await named('gamma')).toEqual([news.id, afterthought.id]);
});

test('someone who gets every post is not woken by a reply for another alone', async () => {
	await register('beta', 'teammate');
	await register('gamma', 'teammate');
	await saveRoomWakePolicy(['gamma']);
	const question = await post('agent', 'beta', 'May I?', null);
	await atomicWrite(localCursorPath('gamma'), String(question.id));
	await post('user', 'operator', 'Yes', question.id);
	expect(await prepareLocalRoomNotice('gamma', 'answers-fixture')).toBeUndefined();
	expect(await awaited('gamma', 'room')).toEqual([]);
	expect(await awaited('beta', 'room')).toHaveLength(1);
	const routine = await post('agent', 'beta', 'Done.', null);
	const part = await prepareLocalRoomNotice('gamma', 'answers-fixture');
	expect(part?.target.through).toBe(routine.id);
	expect(await awaited('gamma', 'room')).toEqual([routine.id]);
	expect(part?.roomCauses).toBeUndefined();
});

const reply = (text: string, replyTo: number | null = 5, groups?: Record<string, string[]>) => ({
	sender: { kind: 'user', id: 'operator' },
	text,
	replyTo,
	...(groups ? { groups } : {}),
});
const wakes = async (event: Parameters<typeof roomWakesFor>[1][number]) =>
	(await roomWakesFor('gamma', [event], new Set([7]), new Set([5, 7]))).causes.length > 0;

test('a name in the reply counts with or without @, but only as a word of its own', async () => {
	await register('gamma', 'teammate');
	for (const text of ['@gamma too', 'Yes, and Gamma too', '@all please', 'ask gamma.'])
		expect(await wakes(reply(text)), text).toBe(true);
	for (const text of ['Yes', 'gammas', 'pre-gamma', '`gamma` in code', '@beta please'])
		expect(await wakes(reply(text)), text).toBe(false);
	expect(await wakes(reply('those here', 5, { online: ['gamma'] }))).toBe(true);
	expect(await wakes(reply('those here', 5, { online: ['beta'] }))).toBe(false);
});

test('a reply to no known teammate post, and a script, still reach everybody', async () => {
	await register('gamma', 'teammate');
	expect(await wakes(reply('Yes', 7))).toBe(true);
	expect(await wakes(reply('to my own post', 6))).toBe(true);
	expect(await wakes({ ...reply('ended'), sender: { kind: 'cli', id: 'cli' } })).toBe(true);
	expect(await wakes({ ...reply('a peer'), sender: { kind: 'agent', id: 'beta' } })).toBe(false);
});

test('with a damaged or missing registration the reply is delivered rather than left out', async () => {
	expect(await wakes(reply('Yes'))).toBe(true);
	await atomicWrite(recordPath('gamma'), '{');
	expect(await wakes(reply('Yes'))).toBe(true);
});

test('on Telegram the same people are woken', async () => {
	await register('beta', 'teammate');
	await register('gamma', 'teammate');
	await atomicWrite(join(fixture.records, 'integrations/telegram.json'), JSON.stringify(config));
	await recordRoomEvent(config, {
		messageId: 1,
		text: 'May I?',
		sender: { kind: 'agent', id: 'beta' },
		replyTo: null,
	});
	await recordRoomEvent(config, {
		messageId: 2,
		text: 'Yes',
		sender: { kind: 'user', id: '456' },
		replyTo: 1,
	});
	const woken = async (member: string): Promise<boolean> => {
		process.env.SUMMON_AGENT = member;
		const part = await prepareTelegramNotice(member, 'answers-fixture');
		Reflect.deleteProperty(process.env, 'SUMMON_AGENT');
		return part !== undefined;
	};
	expect(await woken('gamma')).toBe(false);
	expect(await woken('beta')).toBe(true);

	// Someone who gets every post, and has read the question.
	await saveRoomWakePolicy(['gamma']);
	await atomicWrite(roomCursorPath(config, 'gamma'), '1');
	expect(await woken('gamma')).toBe(false);
	expect(await awaited('gamma', 'telegram')).toEqual([]);
	await recordRoomEvent(config, {
		messageId: 3,
		text: 'An ordinary post',
		sender: { kind: 'agent', id: 'beta' },
		replyTo: null,
	});
	expect(await woken('gamma')).toBe(true);
});
