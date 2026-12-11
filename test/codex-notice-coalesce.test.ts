import { afterEach, beforeEach, expect, spyOn, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { readdir, utimes } from 'node:fs/promises';
import { join } from 'node:path';

import type { Hold } from '../src/mail-attention.ts';

import { checkpoint } from '../src/checkpoint.ts';
import { codexRoomCoalescing, codexRoomRecovery } from '../src/local-room-live.ts';
import { appendLocalEvent } from '../src/local-room.ts';
import { atomicWrite, optionalText } from '../src/mail-files.ts';
import { scopedMail } from '../src/mailbox-commands.ts';
import { NotificationNotSentError } from '../src/notification-delivery.ts';
import { relayResponseWatchdog } from '../src/response-watchdog-relay.ts';
import { localCursorPath } from '../src/room-cursor.ts';
import { reconcileSkippedRoomNotice } from '../src/room-notice-state.ts';
import { newRecord } from '../src/store.ts';
import { latestWakeDecision } from '../src/wake-decision.ts';
import { activeWakeReadBoundary } from '../src/wake-read-boundary.ts';
import {
	coalesceReceiver,
	operatorPost,
	readRoomThrough,
	releaseFixtureReceiver,
} from './fixtures/coalesce-receiver.ts';
import { mailHarness } from './fixtures/mail-harness.ts';

// #24276, Room source. Auden's export measured five Room notices submitted 22:15-22:29Z whose
// matching input records appear 22:36-22:40Z; turn boundaries and mail pairing were not measured.

let fixture: Awaited<ReturnType<typeof mailHarness>>;
const saved = {
	home: process.env.SUMMON_HOME,
	agent: process.env.SUMMON_AGENT,
	nonce: process.env.SUMMON_NONCE,
	quiet: process.env.SUMMON_ROOM_WAKE_QUIET_MS,
};
beforeEach(async () => {
	fixture = await mailHarness();
	process.env.SUMMON_HOME = fixture.records;
	process.env.SUMMON_AGENT = 'alpha';
	process.env.SUMMON_NONCE = 'room-launch';
	process.env.SUMMON_ROOM_WAKE_QUIET_MS = '0';
});
afterEach(async () => {
	await releaseFixtureReceiver();
	if (saved.home === undefined) delete process.env.SUMMON_HOME;
	else process.env.SUMMON_HOME = saved.home;
	if (saved.agent === undefined) delete process.env.SUMMON_AGENT;
	else process.env.SUMMON_AGENT = saved.agent;
	if (saved.nonce === undefined) delete process.env.SUMMON_NONCE;
	else process.env.SUMMON_NONCE = saved.nonce;
	if (saved.quiet === undefined) delete process.env.SUMMON_ROOM_WAKE_QUIET_MS;
	else process.env.SUMMON_ROOM_WAKE_QUIET_MS = saved.quiet;
	await fixture.dispose();
});
const on = { coalesceQueuedNotices: true };
const cursor = () => optionalText(localCursorPath('alpha'));

test('a frozen Room package holds later work until its reachable cursor commits', async () => {
	await atomicWrite(
		join(fixture.records, 'alpha.json'),
		JSON.stringify(newRecord('alpha', fixture.root, 'codex')),
	);
	await atomicWrite(
		join(fixture.records, 'steward.json'),
		JSON.stringify({ ...newRecord('steward', fixture.root, 'codex'), memberType: 'pm' }),
	);
	const alerts = async () =>
		Promise.all(
			(await readdir(join(fixture.records, 'mailboxes/steward/inbox')).catch(() => []))
				.filter((file) => file.endsWith('.md'))
				.map((file) => fixture.read(`mailboxes/steward/inbox/${file}`)),
		);
	let now = Date.now();
	const clock = spyOn(Date, 'now').mockImplementation(() => now);
	const monotonic = spyOn(performance, 'now').mockImplementation(() => now);
	try {
		const startedAt = now;
		const { cycle, sent } = await coalesceReceiver('room-launch', on);
		const alreadyRead = await operatorPost('Already read.');
		const readPage = await checkpoint();
		const readFinal = await checkpoint(String(readPage.receipt));
		await checkpoint(String(readFinal.receipt), true);
		expect(await cursor()).toBe(String(alreadyRead.id));
		const older = await operatorPost('Older post in the frozen package.');
		const olderPage = await checkpoint();
		expect(olderPage.room).toMatchObject({ nextCursor: older.id, events: [older] });
		const first = await operatorPost('Accepted by the fixture sender and still unread.');
		await cycle();
		const status = () => scopedMail(['status']);
		const marker = () => fixture.read('runtime/alpha/room-launch-room.notice');
		const queued = await marker();
		const routine = await appendLocalEvent({
			sender: { kind: 'agent', id: 'beta' },
			text: 'Routine traffic has no addressed reader.',
			replyTo: null,
			source: 'local',
		});
		now += 10 * 60_000 - 1;
		await cycle();
		const later = await operatorPost('Later work waiting on the same launch.');
		await cycle();
		expect(await marker()).toBe(queued);
		expect(await status()).toHaveProperty('codexRoomCoalescing', null);
		expect(await alerts()).toHaveLength(0);
		now++;
		await cycle();
		const stall = await marker();
		expect(await status()).toHaveProperty('codexRoomCoalescing', {
			queuedThrough: first.id,
			waitingFrom: later.id,
			recovery: 'summon --checkpoint [receipt]',
		});
		const [alert] = await alerts();
		if (!alert) throw new Error('Missing PM recovery alert.');
		expect(alert).toContain(`queued watermark #${first.id}`);
		expect(alert).toContain(`Addressed work from #${older.id} is waiting.`);
		expect(alert).toContain('Contact the seat by mail');
		expect(alert).not.toContain(later.text);
		expect(later.id).toBeGreaterThan(routine.id);
		const more = await operatorPost('Still later work.');
		await cycle();
		await Promise.all([
			relayResponseWatchdog('alpha', 'room-launch', startedAt),
			relayResponseWatchdog('alpha', 'room-launch', startedAt),
		]);
		expect(await marker()).toBe(stall);
		expect(sent).toHaveLength(1);
		expect(await alerts()).toEqual([alert]);
		const delivery = await status();
		expect(delivery).toHaveProperty('wakeDelivery.total', 0);
		expect(delivery).toHaveProperty('wakeDelivery.latest.state', 'provider-submitted');
		expect(delivery).toHaveProperty('wakeDelivery.latest.sources', [
			{ source: 'room', through: first.id, items: 0 },
		]);
		expect(await cursor()).toBe(String(alreadyRead.id));
		const olderFinal = await checkpoint(String(olderPage.receipt));
		await checkpoint(String(olderFinal.receipt), true);
		expect(await cursor()).toBe(String(older.id));
		await cycle();
		expect(await marker()).not.toBe(stall);
		expect(sent).toHaveLength(2);
		expect(sent[1]).toContain(`summon room through ${more.id}`);

		const page = await checkpoint();
		const room = page.room as { events: unknown[] };
		expect(room.events).toContainEqual(later);
		expect(room.events).toContainEqual(more);
		// The replacement uses a newer fence than the frozen packet's creation time.
		const replacement = await coalesceReceiver('room-launch', on);
		const next = await operatorPost('New work outside the frozen checkpoint.');
		await replacement.cycle();
		expect(replacement.sent).toHaveLength(0);
		expect(await status()).toMatchObject({ codexRoomCoalescing: null });
		expect(await cursor()).toBe(String(older.id));
		const final = await checkpoint(String(page.receipt));
		expect(final.package).toMatchObject({ phase: 'final' });
		await checkpoint(String(final.receipt));
		expect(await cursor()).toBe(String(more.id));
		expect(await status()).toHaveProperty('codexRoomCoalescing', null);
		await replacement.cycle();
		expect(replacement.sent).toHaveLength(1);
		expect(replacement.sent[0]).toStartWith(
			`summon room through ${next.id} (read cursor); for you: #${next.id}`,
		);
	} finally {
		clock.mockRestore();
		monotonic.mockRestore();
	}
});

test('an older queued marker reports addressed work only for its own launch', async () => {
	const { cycle, sent } = await coalesceReceiver('room-launch', on);
	const first = await operatorPost('First.');
	await cycle();
	const path = join(fixture.records, 'runtime/alpha/room-launch-room.notice');
	const legacy = JSON.stringify({ through: first.id, state: 'queued' });
	await atomicWrite(path, legacy);
	const past = new Date(Date.now() - 11 * 60_000);
	await utimes(path, past, past);
	await appendLocalEvent({
		sender: { kind: 'agent', id: 'beta' },
		text: 'Older routine traffic does not start a coalescing warning.',
		replyTo: null,
		source: 'local',
	});
	await cycle();
	expect(await optionalText(path)).toBe(legacy);
	const later = await operatorPost('Later.');
	await cycle();
	expect(await codexRoomCoalescing('alpha', 'room-launch')).toMatchObject({
		queuedThrough: first.id,
		waitingFrom: later.id,
	});
	expect(await codexRoomCoalescing('alpha', 'room-launch-two')).toBeNull();
	expect(sent).toHaveLength(1);
});

test('a queued Room notice holds the next until the cursor reaches it; later posts then follow', async () => {
	const { cycle, sent } = await coalesceReceiver('room-launch', on);
	const first = await operatorPost('First.');
	await cycle();
	expect(sent).toHaveLength(1);
	expect(sent[0]).toStartWith(`summon room through ${first.id} (read cursor)`);
	const later = await operatorPost('Later, while the first is still queued.');
	await cycle();
	expect(sent).toHaveLength(1);
	await readRoomThrough(first.id);
	await cycle();
	expect(sent).toHaveLength(2);
	expect(sent[1]).toStartWith(
		`summon room through ${later.id} (read cursor); for you: #${later.id}`,
	);
});

test('the active checkpoint package releases the hold without writing a read cursor', async () => {
	const startedAt = Date.now();
	const { cycle, sent } = await coalesceReceiver('room-launch', on);
	const first = await operatorPost('First.');
	await cycle();
	await operatorPost('Inside the package.');
	// Held first, so the release below is the package's doing, not the absence of a hold.
	await cycle();
	expect(sent).toHaveLength(1);
	expect(await codexRoomRecovery('alpha', 'room-launch', startedAt)).toEqual({
		queuedThrough: first.id,
		waitingFrom: first.id,
	});
	await checkpoint();
	expect(await codexRoomRecovery('alpha', 'room-launch', startedAt)).toBeUndefined();
	await cycle();
	// Covered by the package: released, and nothing new outside it to announce.
	expect(sent).toHaveLength(1);
	expect(await cursor()).toBeUndefined();
	const outside = await operatorPost('After the package was frozen.');
	await cycle();
	expect(sent).toHaveLength(2);
	expect(sent[1]).toStartWith(`summon room through ${outside.id} (read cursor)`);
});

test('a gap-only post stays unread after hold release and is never automatically replayed', async () => {
	const { cycle, sent } = await coalesceReceiver('room-launch', on);
	const reachable = await operatorPost('Within the frozen package.');
	const frozen = await checkpoint();
	const gap = await operatorPost('Addressed after the package froze.');
	await cycle();
	expect(sent).toHaveLength(1);
	const firstDecision = await latestWakeDecision('alpha', 'room-launch');
	expect(firstDecision?.check).toMatchObject({
		checkpoint: { roomThrough: reachable.id },
		result: 'submitted',
	});
	expect(firstDecision?.check.submission).toMatch(/^[a-f0-9]{64}$/);
	const final = await checkpoint(String(frozen.receipt));
	await checkpoint(String(final.receipt), true);
	await cycle();
	expect(await cursor()).toBe(String(reachable.id));
	expect(sent).toHaveLength(1);
	await atomicWrite(
		join(fixture.records, 'settings/room-wake.json'),
		JSON.stringify({
			version: 1,
			routineRecipients: ['alpha'],
		}),
	);
	const routine = await appendLocalEvent({
		sender: { kind: 'agent', id: 'beta' },
		text: 'Routine Room chatter.',
		replyTo: null,
		source: 'local',
	});
	await cycle();
	expect(sent).toHaveLength(1);
	const later = await operatorPost('Fresh addressed work.');
	await cycle();
	expect(sent).toHaveLength(2);
	expect(sent[1]).toContain(`#${later.id}`);
	const page = await checkpoint();
	expect(page.room).toMatchObject({ events: [gap, routine, later] });
	const pageFinal = await checkpoint(String(page.receipt));
	await checkpoint(String(pageFinal.receipt), true);
	const stalePrompt = await checkpoint();
	expect(stalePrompt.room).toBeUndefined();
});

test('skip reconciliation lowers only the current notice admitted for the superseded package', async () => {
	await coalesceReceiver('room-launch', on);
	const path = join(fixture.records, 'runtime/alpha/room-launch-room.notice');
	const queued = {
		state: 'queued',
		through: 77,
		holdThrough: 66,
		packageId: 'frozen',
		submission: 'admitted',
		waitingFrom: 81,
	};
	await atomicWrite(path, JSON.stringify(queued));
	await reconcileSkippedRoomNotice('alpha', 'room-launch', 'wrong-package', 47);
	expect(JSON.parse(await fixture.read('runtime/alpha/room-launch-room.notice'))).toEqual(queued);
	await reconcileSkippedRoomNotice('alpha', 'room-launch', 'frozen', 47);
	await reconcileSkippedRoomNotice('alpha', 'room-launch', 'frozen', 47);
	const result = JSON.parse(
		await fixture.read('runtime/alpha/room-launch-room.notice'),
	) as object;
	expect(result).toMatchObject({
		state: 'queued',
		through: 77,
		holdThrough: 47,
		submission: 'admitted',
	});
	expect(result).not.toHaveProperty('waitingFrom');
	process.env.SUMMON_NONCE = 'replacement';
	await coalesceReceiver('replacement', on);
	await reconcileSkippedRoomNotice('alpha', 'room-launch', 'frozen', 36);
	expect(JSON.parse(await fixture.read('runtime/alpha/room-launch-room.notice'))).toEqual(result);
});

test('a catch-up adjustment at admission survives the later queued mark', async () => {
	const admitted = { packageId: '', committed: 0 };
	const { cycle, sent } = await coalesceReceiver('room-launch', on, {
		afterAdmission: async () => {
			if (!admitted.packageId) throw new Error('Fixture checkpoint did not freeze.');
			await readRoomThrough(admitted.committed);
			await reconcileSkippedRoomNotice(
				'alpha',
				'room-launch',
				admitted.packageId,
				admitted.committed,
			);
		},
	});
	admitted.committed = (await operatorPost('First event, retained by catch-up.')).id;
	await operatorPost('Second event, inside the frozen package.');
	await checkpoint();
	admitted.packageId = (await activeWakeReadBoundary('alpha', 0))?.id ?? '';
	const addressed = await operatorPost('Admitted beyond the frozen package.');
	await cycle();
	expect(sent).toHaveLength(1);
	expect(JSON.parse(await fixture.read('runtime/alpha/room-launch-room.notice'))).toMatchObject({
		state: 'queued',
		holdThrough: admitted.committed,
		through: addressed.id,
	});
});

test('without the option every new Room batch is submitted, as today', async () => {
	const { cycle, sent } = await coalesceReceiver('room-launch', {});
	await operatorPost('First.');
	await cycle();
	const later = await operatorPost('Later.');
	await cycle();
	expect(sent).toHaveLength(2);
	expect(sent[1]).toStartWith(`summon room through ${later.id} (read cursor)`);
});

test('an uncertain Room submission does not hold, and is not replayed', async () => {
	const startedAt = Date.now();
	let failOnce = true;
	const { cycle, sent } = await coalesceReceiver('room-launch', on, {
		fail: () => {
			if (!failOnce) return undefined;
			failOnce = false;
			return new Error('provider closed mid-write');
		},
	});
	const first = await operatorPost('First.');
	await cycle();
	expect(sent).toHaveLength(0);
	const later = await operatorPost('Later.');
	expect(await codexRoomRecovery('alpha', 'room-launch', startedAt)).toBeUndefined();
	await cycle();
	expect(sent).toHaveLength(1);
	expect(sent[0]).toStartWith(
		`summon room through ${later.id} (read cursor); for you: #${later.id}`,
	);
	expect(sent[0]).not.toContain(`#${first.id}`);
});

test('a definitely unsent Room notice does not hold; its posts ride the next attempt', async () => {
	let failOnce = true;
	const { cycle, sent } = await coalesceReceiver('room-launch', on, {
		fail: () => {
			if (!failOnce) return undefined;
			failOnce = false;
			return new NotificationNotSentError('terminal unavailable');
		},
	});
	const first = await operatorPost('First.');
	await cycle();
	expect(sent).toHaveLength(0);
	const later = await operatorPost('Later.');
	await cycle();
	expect(sent).toHaveLength(1);
	expect(sent[0]).toContain(`#${first.id} #${later.id}`);
});

test('a queued notice of one launch does not hold another launch', async () => {
	const startedAt = Date.now();
	const first = await coalesceReceiver('room-launch', on);
	await operatorPost('First.');
	await first.cycle();
	expect(first.sent).toHaveLength(1);
	process.env.SUMMON_NONCE = 'room-launch-two';
	const second = await coalesceReceiver('room-launch-two', on);
	const later = await operatorPost('Later.');
	expect(await codexRoomRecovery('alpha', 'room-launch', startedAt)).toBeUndefined();
	await second.cycle();
	expect(second.sent).toHaveLength(1);
	expect(second.sent[0]).toContain(`summon room through ${later.id}`);
});

test('approval decisions are still announced while the Room source is held', async () => {
	const { cycle, sent } = await coalesceReceiver('room-launch', on);
	await operatorPost('First.');
	await cycle();
	await operatorPost('Held.');
	const hold: Hold = {
		id: randomUUID(),
		agent: 'alpha',
		messageId: randomUUID(),
		sender: 'beta',
		reason: 'Fixture reason',
		proposal: 'Fixture proposal',
		digest: 'fixture',
		createdAt: new Date().toISOString(),
		decision: 'approve',
		userReference: 'Disposable control only',
	};
	await atomicWrite(
		join(fixture.records, 'mailboxes/alpha/holds', `${hold.id}.json`),
		JSON.stringify(hold),
	);
	await cycle();
	expect(sent).toHaveLength(2);
	expect(sent[1]).toContain('approval decision');
	expect(sent[1]).not.toContain('summon room through');
});

test('readiness: the first notice is unchanged; its reminder waits when held Room is the only source', async () => {
	const { cycle, sent } = await coalesceReceiver('room-launch', on, { ready: false });
	const first = await operatorPost('First.');
	await cycle();
	expect(sent).toHaveLength(1);
	expect(sent[0]).toContain('summon mailbox readiness');
	expect(sent[0]).toContain(`summon room through ${first.id}`);
	// The reminder rides only on a natural notice, and the held Room batch is not one (disclosed).
	// Any other source's part in the cycle, such as mail or an approval decision, would carry it.
	await operatorPost('Held.');
	await cycle();
	expect(sent).toHaveLength(1);
});
