import { afterEach, beforeEach, expect, spyOn, test } from 'bun:test';
import { join } from 'node:path';

import type { RoomNoticeTiming } from '../src/wake-part.ts';

import { checkpointHash } from '../src/checkpoint-package-model.ts';
import { checkpoint } from '../src/checkpoint.ts';
import { prepareLocalRoomNotice } from '../src/local-room-live.ts';
import { appendLocalEvent } from '../src/local-room.ts';
import { atomicWrite } from '../src/mail-files.ts';
import { scopedMail } from '../src/mailbox-commands.ts';
import { NotificationNotSentError } from '../src/notification-delivery.ts';
import { unresolvedWakeIndex } from '../src/wake-delivery-index.ts';
import {
	loadWakeOutcome,
	nextWakeRetryAt,
	outcomePath,
	saveWakeOutcome,
	wakeDeliveryRetained,
	wakeDeliveryStatus,
} from '../src/wake-delivery-store.ts';
import { deliverWakeParts } from '../src/wake-delivery.ts';
import { wakeErrors } from '../src/wake-errors.ts';
import { mailHarness } from './fixtures/mail-harness.ts';

let fixture: Awaited<ReturnType<typeof mailHarness>>;
const previous = {
	home: process.env.SUMMON_HOME,
	agent: process.env.SUMMON_AGENT,
	nonce: process.env.SUMMON_NONCE,
	quiet: process.env.SUMMON_ROOM_WAKE_QUIET_MS,
};
beforeEach(async () => {
	fixture = await mailHarness();
	process.env.SUMMON_HOME = fixture.records;
	process.env.SUMMON_AGENT = 'alpha';
	process.env.SUMMON_NONCE = 'outcome-fixture';
	process.env.SUMMON_ROOM_WAKE_QUIET_MS = '0';
});
afterEach(async () => {
	if (previous.home === undefined) delete process.env.SUMMON_HOME;
	else process.env.SUMMON_HOME = previous.home;
	if (previous.agent === undefined) delete process.env.SUMMON_AGENT;
	else process.env.SUMMON_AGENT = previous.agent;
	if (previous.nonce === undefined) delete process.env.SUMMON_NONCE;
	else process.env.SUMMON_NONCE = previous.nonce;
	if (previous.quiet === undefined) delete process.env.SUMMON_ROOM_WAKE_QUIET_MS;
	else process.env.SUMMON_ROOM_WAKE_QUIET_MS = previous.quiet;
	await fixture.dispose();
});

async function send(
	nonce: string,
	input: (text: string) => Promise<void>,
	onSubmitted?: (timing: RoomNoticeTiming) => void,
	name = 'alpha',
) {
	const part = await prepareLocalRoomNotice(name, nonce);
	return part
		? deliverWakeParts(name, nonce, [part], input, () => Promise.resolve(true), onSubmitted)
		: 'none';
}

async function sendHuman(text: string) {
	return appendLocalEvent({
		sender: { kind: 'user', id: 'operator' },
		text,
		replyTo: null,
		source: 'local',
	});
}

test('new successful work preserves an older uncertain delivery and own status exposes both', async () => {
	await sendHuman('PRIVATE_OLD');
	let calls = 0;
	expect(
		await send('outcome-fixture', () => {
			calls++;
			throw new Error('PRIVATE_PROVIDER_ERROR');
		}),
	).toBe('uncertain');
	await send('outcome-fixture', () => {
		calls++;
		return Promise.resolve();
	});
	expect(calls).toBe(1);
	await sendHuman('PRIVATE_NEW');
	expect(
		await send('outcome-fixture', () => {
			calls++;
			return Promise.resolve();
		}),
	).toBe('submitted');
	const status = await wakeDeliveryStatus('alpha', 'outcome-fixture');
	expect(status.latest?.state).toBe('provider-submitted');
	expect(status.total).toBe(1);
	expect(status.unresolved[0]?.state).toBe('uncertain');
	expect(status.unresolved[0]?.sources[0]?.through).toBe(1);
	expect(await scopedMail(['status'])).toHaveProperty('wakeDelivery.total', 1);
	expect(JSON.stringify(status)).not.toContain('PRIVATE_');
	expect(await Bun.file(join(fixture.records, 'runtime/alpha/room.cursor')).exists()).toBe(false);
	const read = await fixture.run(['--room', 'ack', '1'], 'alpha');
	expect(read.code).toBe(0);
	expect((await wakeDeliveryStatus('alpha', 'outcome-fixture')).total).toBe(0);
	expect((await wakeDeliveryStatus('alpha', 'outcome-fixture')).latest?.sources[0]?.through).toBe(
		2,
	);
	const oldId = status.unresolved[0]?.id;
	if (!oldId) throw new Error('Missing retained uncertain outcome.');
	const retained: unknown = JSON.parse(await Bun.file(outcomePath('alpha', oldId)).text());
	expect(retained).toHaveProperty('state', 'acknowledged');
});

test('submission retains the oldest addressed causes, overflow and receiver', async () => {
	const causes = [];
	for (let index = 0; index < 7; index++) causes.push(await sendHuman('PRIVATE_CAUSE'));
	delete process.env.SUMMON_AGENT;
	const tail = await appendLocalEvent({
		sender: { kind: 'agent', id: 'beta' },
		text: 'PRIVATE_ROUTINE',
		replyTo: null,
		source: 'local',
	}).finally(() => {
		process.env.SUMMON_AGENT = 'alpha';
	});
	const observations: RoomNoticeTiming[] = [];
	const observe = (value: RoomNoticeTiming): void => {
		observations.push(value);
		throw new Error('An observer failure must be isolated');
	};

	expect(await send('outcome-fixture', () => Promise.resolve(), observe)).toBe('submitted');
	const latest = (await wakeDeliveryStatus('alpha', 'outcome-fixture')).latest;
	if (!latest) throw new Error('Missing submitted outcome');
	expect(latest.sources[0]?.through).toBe(tail.id);
	expect(observations).toEqual([
		{
			causes: causes.slice(0, 5).map((cause) => ({ eventId: cause.id, eventAt: cause.at })),
			omittedCauses: 2,
			receiver: 'alpha',
			submittedAt: latest.updatedAt,
		},
	]);
	expect(JSON.stringify(observations)).not.toContain('PRIVATE_');

	await sendHuman('uncertain successor');
	expect(
		await send(
			'outcome-fixture',
			() => {
				throw new Error('input uncertain');
			},
			observe,
		),
	).toBe('uncertain');
	expect(observations).toHaveLength(1);
});

test('one addressed event retains separate submissions to two receivers', async () => {
	const event = await sendHuman('One operator post for both seats');
	const observations: RoomNoticeTiming[] = [];
	const observe = (value: RoomNoticeTiming): void => {
		observations.push(value);
	};
	delete process.env.SUMMON_AGENT;
	expect(await send('alpha-fixture', () => Promise.resolve(), observe, 'alpha')).toBe(
		'submitted',
	);
	expect(await send('beta-fixture', () => Promise.resolve(), observe, 'beta')).toBe('submitted');
	expect(observations).toMatchObject(
		['alpha', 'beta'].map((receiver) => ({
			causes: [{ eventId: event.id, eventAt: event.at }],
			omittedCauses: 0,
			receiver,
		})),
	);
});

test('definitely unsent input retries with backoff and keeps source reading unconfirmed', async () => {
	await sendHuman('retry control');
	let now = Date.now();
	const clock = spyOn(Date, 'now').mockImplementation(() => now);
	let calls = 0;
	try {
		await expect(
			send('outcome-fixture', () => {
				calls++;
				throw new NotificationNotSentError('draft');
			}),
		).rejects.toBeInstanceOf(NotificationNotSentError);
		expect((await wakeDeliveryStatus('alpha', 'outcome-fixture')).unresolved[0]?.state).toBe(
			'not-sent',
		);
		await send('outcome-fixture', () => {
			calls++;
			return Promise.resolve();
		});
		expect(calls).toBe(1);
		now += 2001;
		expect(
			await send('outcome-fixture', () => {
				calls++;
				return Promise.resolve();
			}),
		).toBe('submitted');
		expect(calls).toBe(2);
		expect((await wakeDeliveryStatus('alpha', 'outcome-fixture')).total).toBe(0);
		expect(
			(await wakeDeliveryStatus('alpha', 'outcome-fixture')).latest?.failedAt,
		).toBeDefined();
		expect(
			(await wakeDeliveryStatus('alpha', 'outcome-fixture')).latest?.recoveredAt,
		).toBeDefined();
		expect(await Bun.file(join(fixture.records, 'runtime/alpha/room.cursor')).exists()).toBe(
			false,
		);
	} finally {
		clock.mockRestore();
	}
});

test('receiver retry timers follow 2, 5, 15, then 60 seconds without an early resubmit', async () => {
	await sendHuman('retry cadence');
	let now = Date.now();
	const clock = spyOn(Date, 'now').mockImplementation(() => now);
	let calls = 0;
	try {
		for (const [index, delay] of [2_000, 5_000, 15_000, 60_000, 60_000].entries()) {
			const result = await send('outcome-fixture', () => {
				calls++;
				throw new NotificationNotSentError('draft');
			}).catch((error: unknown) => error);
			expect(result).toBeInstanceOf(NotificationNotSentError);
			expect(await nextWakeRetryAt('alpha', 'outcome-fixture')).toBe(now + delay);
			now += delay - 1;
			expect(await send('outcome-fixture', () => Promise.resolve())).toBe('none');
			expect(calls).toBe(index + 1);
			now++;
		}
		expect(calls).toBe(5);
	} finally {
		clock.mockRestore();
	}
});

test('an interrupted wake never repeats in its launch and settles after a later checkpoint', async () => {
	await sendHuman('crash control');
	const part = await prepareLocalRoomNotice('alpha', 'outcome-fixture');
	if (!part) throw new Error('Missing positive control.');
	const targets = [part.target];
	const id = checkpointHash(['alpha', 'outcome-fixture', targets]);
	const now = new Date().toISOString();
	await saveWakeOutcome({
		version: 1,
		owner: 'alpha',
		nonce: 'outcome-fixture',
		id,
		targets,
		state: 'attempted',
		stage: 'notification delivery',
		attempts: 1,
		retryAt: 0,
		createdAt: now,
		updatedAt: now,
	});
	let calls = 0;
	await send('outcome-fixture', () => {
		calls++;
		return Promise.resolve();
	});
	expect(calls).toBe(0);
	expect((await wakeDeliveryStatus('alpha', 'outcome-fixture')).unresolved[0]?.state).toBe(
		'attempted',
	);
	await sendHuman('later positive control');
	await send('outcome-fixture', () => {
		calls++;
		return Promise.resolve();
	});
	expect(calls).toBe(1);
	expect((await wakeDeliveryStatus('alpha', 'outcome-fixture')).total).toBe(1);
	expect((await wakeDeliveryStatus('alpha', 'replacement-fixture')).total).toBe(0);
	expect(await unresolvedWakeIndex('alpha')).toContainEqual({ id, nonce: 'outcome-fixture' });
	process.env.SUMMON_NONCE = 'replacement-fixture';
	const page = await checkpoint();
	const final = await checkpoint(String(page.receipt));
	expect(final.package).toHaveProperty('phase', 'final');
	expect(await unresolvedWakeIndex('alpha')).toContainEqual({ id, nonce: 'outcome-fixture' });
	await checkpoint(String(final.receipt));
	expect(await unresolvedWakeIndex('alpha')).not.toContainEqual({ id, nonce: 'outcome-fixture' });
	expect(await loadWakeOutcome('alpha', 'outcome-fixture', id)).toHaveProperty(
		'state',
		'acknowledged',
	);
});

test('status can observe committed read proof without rewriting wake outcomes or their index', async () => {
	const post = await sendHuman('A Room request');
	const nonces = ['outcome-fixture', 'older-fixture'];
	for (const nonce of nonces) {
		await send(nonce, () => {
			throw new Error('Fixture delivery uncertain.');
		});
	}
	const entries = await unresolvedWakeIndex('alpha');
	expect(entries).toHaveLength(2);
	const paths = [
		join(fixture.records, 'runtime/alpha/wake-delivery-unresolved.json'),
		...entries.map(({ id }) => outcomePath('alpha', id)),
	];
	const bytes = () => Promise.all(paths.map((path) => Bun.file(path).text()));
	await atomicWrite(join(fixture.records, 'runtime/alpha/room.cursor'), String(post.id));
	const original = await bytes();

	expect(await wakeDeliveryRetained('alpha', 'outcome-fixture')).toEqual({
		failed: false,
		uncertain: false,
	});
	expect((await wakeDeliveryStatus('alpha', 'outcome-fixture')).total).toBe(0);
	expect(await bytes()).toEqual(original);

	const committed = await fixture.run(['--room', 'ack', String(post.id)], 'alpha');
	expect(committed.code).toBe(0);
	expect(await unresolvedWakeIndex('alpha')).toEqual([]);
	for (const { id, nonce } of entries)
		expect((await loadWakeOutcome('alpha', nonce, id))?.state).toBe('acknowledged');
});

test('unreadable earlier wake outcomes stay retained and are reported without failing checkpoint', async () => {
	await sendHuman('room post');
	const original = 'outcome-fixture';
	await send(original, () => {
		throw new Error('uncertain send');
	});
	const entry = (await unresolvedWakeIndex('alpha'))[0];
	if (!entry) throw new Error('Missing uncertain outcome.');
	await atomicWrite(outcomePath('alpha', entry.id), 'corrupt');
	process.env.SUMMON_NONCE = 'replacement-fixture';
	const page = await checkpoint();
	const final = await checkpoint(String(page.receipt));
	await checkpoint(String(final.receipt));
	expect(await Bun.file(join(fixture.records, 'runtime/alpha/room.cursor')).text()).toBe('1');
	expect(await unresolvedWakeIndex('alpha')).toEqual([entry]);
	const error = (await wakeErrors('alpha')).find(
		({ stage }) => stage === 'wake outcome reconciliation',
	);
	expect(error?.certainty).toBe('not-sent');
	expect(await wakeDeliveryStatus('alpha', 'replacement-fixture')).toMatchObject({
		total: 0,
		olderUnreconciled: 1,
	});
});

test('foreign or corrupt outcome storage prevents input and never leaks its contents', async () => {
	await sendHuman('valid positive control');
	const part = await prepareLocalRoomNotice('alpha', 'outcome-fixture');
	if (!part) throw new Error('Missing positive control.');
	const id = checkpointHash(['alpha', 'outcome-fixture', [part.target]]);
	await atomicWrite(outcomePath('alpha', id), '{"owner":"beta","private":"PRIVATE_CORRUPT"}');
	let calls = 0;
	const result: unknown = await send('outcome-fixture', () => {
		calls++;
		return Promise.resolve();
	}).catch((error: unknown) => error);
	expect(result).toBeInstanceOf(Error);
	expect(String(result)).not.toContain('PRIVATE_CORRUPT');
	expect(calls).toBe(0);
	process.env.SUMMON_AGENT = 'beta';
	await expect(wakeDeliveryStatus('alpha', 'outcome-fixture')).rejects.toThrow();
});
