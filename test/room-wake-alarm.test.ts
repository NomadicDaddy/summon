import { afterEach, beforeEach, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { unlink } from 'node:fs/promises';
import { join } from 'node:path';

import type { TeamEvent } from '../src/desktop/types.ts';
import type { SlotRequest } from '../src/slot-grant.ts';
import type { WakeOutcome } from '../src/wake-delivery-store.ts';
import type { WakeTarget } from '../src/wake-part.ts';

import { initializeActivity } from '../src/agent-activity.ts';
import { checkpointHash } from '../src/checkpoint-package-model.ts';
import { createRoomWakeAlarm } from '../src/desktop/room-wake-alarm.ts';
import { readHeadDown, saveHeadDown, sessionHeartbeat } from '../src/head-down-model.ts';
import { appendLocalEvent, localEvents, localRoomPath } from '../src/local-room.ts';
import { atomicWrite, locked } from '../src/mail-files.ts';
import { pendingMessages, sendMessage } from '../src/mailbox.ts';
import { readRest } from '../src/rest.ts';
import { readRuntimeFaults } from '../src/runtime-faults.ts';
import { currentSlotRequest, slotGrantFile } from '../src/slot-grant.ts';
import { newRecord } from '../src/store.ts';
import { saveTeamSettings } from '../src/team-settings.ts';
import { wakeCompactionInputs } from '../src/wake-compaction-inputs.ts';
import { latestWakeDecision, saveWakeDecision } from '../src/wake-decision.ts';
import { unresolvedWakeIndex } from '../src/wake-delivery-index.ts';
import { outcomePath, reconcileWakeDelivery, saveWakeOutcome } from '../src/wake-delivery-store.ts';
import { wakeRoomReadThrough } from '../src/wake-read-boundary.ts';
import { operatorPost, readRoomThrough } from './fixtures/coalesce-receiver.ts';
import { mailHarness } from './fixtures/mail-harness.ts';
import { terminalHarness } from './fixtures/owned-terminal.ts';
import { writeRestTurn } from './fixtures/rest-turn.ts';

let fixture: Awaited<ReturnType<typeof mailHarness>>;
const previousHome = process.env.SUMMON_HOME;
beforeEach(async () => {
	fixture = await mailHarness();
	process.env.SUMMON_HOME = fixture.records;
});
afterEach(async () => {
	if (previousHome === undefined) delete process.env.SUMMON_HOME;
	else process.env.SUMMON_HOME = previousHome;
	await fixture.dispose();
});

test('the Window alarms under head-down and releases delivery after three observed idle minutes', async () => {
	const { team, inputs } = terminalHarness();
	await team.start('alpha', false);
	const seat = team.sessions.get('alpha');
	if (!seat) throw new Error('Expected an owned launch.');
	const { nonce } = seat.launch;
	await initializeActivity('alpha', nonce);
	await sessionHeartbeat('alpha', nonce);
	const target = await operatorPost('@alpha Work waiting during head-down.');
	const request = {
		questionId: target.id,
		id: randomUUID(),
		phase: 'active' as const,
		goal: 'Fixture goal',
		completion: 'Fixture completion',
		overdue: false,
	};
	await saveHeadDown('alpha', { ...request, nonce });
	const slot: SlotRequest = {
		id: randomUUID(),
		requester: 'alpha',
		nonce,
		work: 'A running fixture job',
		grant: { slot: 'B', state: 'submitted' },
	};
	await atomicWrite(join(fixture.records, 'runtime/alpha', slotGrantFile), JSON.stringify(slot));
	const shown: TeamEvent[] = [];
	const scan = createRoomWakeAlarm(team, (event) => shown.push(event));
	const agent = () => Promise.resolve([{ ...seat.agent, headDown: request }]);
	const start = Date.parse(target.at) + 16 * 60_000;
	const scanAt = (seconds: number) => scan(agent, start + seconds * 1000);
	await writeRestTurn(fixture.records, 'claude', 'alpha', nonce, 'idle');
	await scanAt(0);
	expect(shown).toHaveLength(1);
	const alarm = shown[0];
	if (alarm?.type !== 'error') throw new Error('Expected a Window alarm.');
	expect(alarm.message).toContain(
		`Room post #${target.id} has been waiting for ${seat.agent.name} for at least 15 minutes.`,
	);
	expect(alarm.message).toContain('held while');
	await scanAt(30);
	await writeRestTurn(fixture.records, 'claude', 'alpha', nonce, 'busy');
	await scanAt(60);
	await writeRestTurn(fixture.records, 'claude', 'alpha', nonce, 'idle');
	for (const second of [90, 120, 150, 180, 210, 240]) await scanAt(second);
	expect((await readHeadDown('alpha'))?.phase).toBe('active');
	let releasing: Promise<void> | undefined;
	await locked(`${localRoomPath()}.lock`, async () => {
		releasing = scanAt(270);
		// Hold Room publication and observe the phase while the native turn changes.
		for (let attempt = 0; attempt < 100; attempt++) {
			if ((await readHeadDown('alpha'))?.phase === 'ended') break;
			await Bun.sleep(5);
		}
		expect(await readHeadDown('alpha')).toMatchObject({
			phase: 'ended',
			idleReleasePending: true,
		});
		expect((await localEvents()).some(({ text }) => text.includes(request.id))).toBe(false);
		await writeRestTurn(fixture.records, 'claude', 'alpha', nonce, 'busy');
	});
	await releasing;
	expect((await readHeadDown('alpha'))?.phase).toBe('ended');
	expect(await currentSlotRequest('alpha', nonce)).toEqual(slot);
	expect(team.sessions.get('alpha')).toBe(seat);
	expect(inputs).toEqual([]);
	expect(
		(await localEvents()).some(
			({ text }) => text.includes(request.id) && text.includes('3 minutes'),
		),
	).toBe(true);
});

test('the Window alarms for an idle resting seat without sending input', async () => {
	const { team, inputs } = terminalHarness();
	await team.start('alpha', false);
	const seat = team.sessions.get('alpha');
	if (!seat) throw new Error('Expected an owned launch.');
	const { nonce } = seat.launch;
	await initializeActivity('alpha', nonce);
	await writeRestTurn(fixture.records, 'claude', 'alpha', nonce, 'idle');
	const rest = await fixture.run(['--rest', 'ready'], 'alpha', { SUMMON_NONCE: nonce });
	expect(rest.code).toBe(0);
	const confirmation = await readRest('alpha');
	const unrelated = await operatorPost('@steward everything on track and free of blockers?');
	const shown: TeamEvent[] = [];
	const scan = createRoomWakeAlarm(team, (event) => shown.push(event));
	const agents = () => Promise.resolve([seat.agent]);
	await scan(agents, Date.parse(unrelated.at) + 16 * 60_000);
	expect(shown).toEqual([]);
	const target = await operatorPost('@alpha Work waiting during rest.');
	// A busy rest lock keeps delivery suppressed until the confirmation can be rechecked.
	await locked(join(fixture.records, 'runtime/alpha/rest.json.lock'), () =>
		scan(agents, Date.parse(target.at) + 17 * 60_000),
	);
	expect(shown).toHaveLength(1);
	const alarm = shown[0];
	if (alarm?.type !== 'error') throw new Error('Expected a Window alarm.');
	expect(alarm.message).toContain('held while they rest');
	expect(alarm.message).toContain(`#${target.id}`);
	expect(inputs).toEqual([]);
	expect(await readRest('alpha')).toEqual(confirmation);
}, 20_000);

test('the same Window episode updates as covering delivery and checkpoint evidence arrive', async () => {
	const { team } = terminalHarness();
	await team.start('alpha', false);
	const seat = team.sessions.get('alpha');
	if (!seat) throw new Error('Expected an owned launch.');
	const { nonce } = seat.launch;
	await initializeActivity('alpha', nonce);
	const previous = await operatorPost('Earlier completed work.');
	await readRoomThrough(previous.id);
	const target = await operatorPost('@alpha Oldest unread work.');
	const overdue = Date.parse(target.at) + 16 * 60_000;
	const shown: string[] = [];
	const scan = createRoomWakeAlarm(team, (event) => {
		if (event.type === 'error') shown.push(event.message);
	});
	const load = () => Promise.resolve([seat.agent]);
	const submit = async (target: WakeTarget, interruptBeforePointer = false) => {
		const at = new Date().toISOString();
		const value: WakeOutcome = {
			version: 1,
			id: checkpointHash(['alpha', nonce, [target]]),
			owner: 'alpha',
			nonce,
			targets: [target],
			state: 'provider-submitted',
			stage: 'notification delivery',
			attempts: 1,
			retryAt: 0,
			createdAt: at,
			updatedAt: at,
		};
		if (interruptBeforePointer) {
			await saveWakeOutcome({ ...value, state: 'attempted' }, false);
			await atomicWrite(outcomePath('alpha', value.id), JSON.stringify(value));
		} else await saveWakeOutcome(value);
		return value.id;
	};
	const room = (through: number): WakeTarget => ({
		source: 'room',
		key: 'local',
		through,
		ids: [],
	});
	const decision = { stage: 'delivery', result: 'no eligible input' };
	await saveWakeDecision('alpha', nonce, decision);
	await scan(load, overdue);
	// The same decision renews its time once a minute, and its count holds every check.
	const saved = await latestWakeDecision('alpha', nonce);
	const at = (seconds: number) => (saved?.lastAt ?? 0) + seconds * 1000;
	for (const seconds of [1, 59]) await saveWakeDecision('alpha', nonce, decision, at(seconds));
	expect(await latestWakeDecision('alpha', nonce)).toEqual(saved);
	await saveWakeDecision('alpha', nonce, decision, at(60));
	expect(await latestWakeDecision('alpha', nonce)).toMatchObject({ lastAt: at(60), count: 4 });
	expect(shown.at(-1)).toContain('Check whether their window is responding.');
	const mail = await sendMessage('beta', 'alpha', 'Unrelated mail.');
	await submit(room(previous.id));
	await scan(load, overdue + 30_000);
	expect(shown).toHaveLength(1);
	const covered = await submit(room(target.id), true);
	await atomicWrite(
		join(fixture.records, 'runtime/alpha', `${nonce}-room.notice`),
		JSON.stringify({ state: 'attempted', through: target.id }),
	);
	await submit({ source: 'mail', key: 'inbox', through: 0, ids: [mail] });
	await submit(room(previous.id));
	await scan(load, overdue + 60_000);
	expect(shown.at(-1)).toContain('A notice was sent.');
	expect((await unresolvedWakeIndex('alpha')).map(({ id }) => id)).toEqual([covered]);
	await reconcileWakeDelivery('alpha', nonce);
	expect(await unresolvedWakeIndex('alpha')).toEqual([]);
	expect(await fixture.read(`runtime/alpha/${nonce}.room-wake-delivery`)).toBe(covered);
	const options = { SUMMON_NONCE: nonce };
	const first = await fixture.run(['--checkpoint'], 'alpha', options);
	expect(first.code).toBe(0);
	await scan(load, overdue + 90_000);
	expect(shown.at(-1)).toContain('started reading the Room');
	const page = JSON.parse(first.out) as { receipt: string };
	const last = await fixture.run(['--checkpoint', page.receipt], 'alpha', options);
	expect(last.code).toBe(0);
	expect(await wakeRoomReadThrough('alpha')).toBe(previous.id);
	const final = JSON.parse(last.out) as { receipt: string };
	expect((await fixture.run(['--checkpoint', final.receipt], 'alpha', options)).code).toBe(0);
	expect(await wakeRoomReadThrough('alpha')).toBe(target.id);
	await scan(load, overdue + 120_000);
	expect(shown).toHaveLength(3);
	expect((await readRuntimeFaults({ member: 'alpha', limit: 10 })).entries).toHaveLength(1);
	const retention = await wakeCompactionInputs('alpha', true);
	expect(
		retention.entries.find(({ name }) => name === `${covered}.json`)?.retention,
	).toMatchObject({ resolved: true, references: ['room-submission-pointer'] });
});

test('the Window observes an exact reply and still alarms for later addressed work', async () => {
	const { team, inputs } = terminalHarness();
	await team.start('alpha', false);
	const seat = team.sessions.get('alpha');
	if (!seat) throw new Error('Expected an owned launch.');
	await initializeActivity('alpha', seat.launch.nonce);
	await saveTeamSettings({ roomWakeFaultRecipient: 'beta' });
	const ordinary = await operatorPost('A routine operator update.');
	const target = await operatorPost('@alpha First assigned post.');
	const reply = (id: string, replyTo: number) =>
		appendLocalEvent({
			sender: { kind: 'agent', id },
			text: 'Fixture reply.',
			replyTo,
			source: 'local',
		});
	const elsewhere = await appendLocalEvent({
		sender: { kind: 'agent', id: 'beta' },
		text: 'A different thread.',
		replyTo: null,
		source: 'local',
	});
	await appendLocalEvent({
		sender: { kind: 'user', id: 'operator' },
		text: 'A reply in the other thread.',
		replyTo: elsewhere.id,
		source: 'local',
	});
	await reply('alpha', target.id);
	const shown: TeamEvent[] = [];
	const scan = createRoomWakeAlarm(team, (event) => shown.push(event));
	const load = () => Promise.resolve([seat.agent]);
	const overdue = Date.parse(ordinary.at) + 16 * 60_000;
	const cursor = await wakeRoomReadThrough('alpha');

	await scan(load, overdue);
	await scan(load, overdue + 30_000);
	expect(shown).toEqual([]);
	const replyFaults = () => readRuntimeFaults({ member: 'alpha', limit: 10 });
	const beforeRestart = await replyFaults();
	expect(beforeRestart.entries).toHaveLength(1);
	expect(beforeRestart.entries[0]?.source).toBe('room-wake-reply');
	expect(beforeRestart.entries[0]?.text).toContain(
		`replied to Room #${target.id}. Checkpoint coverage is still uncommitted.`,
	);
	await createRoomWakeAlarm(team, (event) => shown.push(event))(load, overdue + 60_000);
	expect(shown).toEqual([]);
	expect((await replyFaults()).retainedOccurrences).toBe(1);
	expect(await pendingMessages('beta')).toEqual([]);

	const later = await operatorPost('@alpha Later assigned post.');
	await reply('beta', later.id);
	await reply('alpha', elsewhere.id);
	await scan(load, overdue + 90_000);
	expect(shown).toHaveLength(1);
	const alarm = shown[0];
	if (alarm?.type !== 'error') throw new Error('Expected an alarm for later addressed work.');
	expect(alarm.message).toContain(`#${later.id}`);
	const faults = (await replyFaults()).entries.filter(
		({ source }) => source === 'room-wake-alarm',
	);
	expect(faults).toHaveLength(1);
	expect(faults[0]?.text).toContain(
		'Sampled alarm pause: none. Latest receiver decision: absent.',
	);
	expect(await pendingMessages('beta')).toHaveLength(1);
	expect(await wakeRoomReadThrough('alpha')).toBe(cursor);
	expect(inputs).toEqual([]);
});

test.each([
	['alpha', 'beta'],
	['beta', 'alpha'],
] as const)(
	'initial scan emits replies and outstanding alarms in seat order %p %p',
	async (first, second) => {
		const { team } = terminalHarness();
		await team.start('alpha', false);
		await team.start('beta', false);
		const seats = [first, second].map((name) => {
			const seat = team.sessions.get(name);
			if (!seat) throw new Error('Expected both owned launches.');
			return seat;
		});
		for (const seat of seats) await initializeActivity(seat.agent.slug, seat.launch.nonce);
		const replied = await operatorPost('@alpha Earlier request.');
		await appendLocalEvent({
			sender: { kind: 'agent', id: 'alpha' },
			text: 'Responded here.',
			replyTo: replied.id,
			source: 'local',
		});
		const unanswered = await operatorPost('@alpha @beta Other request.');
		const shown: TeamEvent[] = [];
		const scan = createRoomWakeAlarm(team, (event) => shown.push(event));
		await scan(
			() => Promise.resolve(seats.map(({ agent }) => agent)),
			Date.parse(unanswered.at) + 16 * 60_000,
		);
		const faults = (await readRuntimeFaults({ member: 'alpha', limit: 10 })).entries;
		const reply = faults.find(({ source }) => source === 'room-wake-reply');
		expect(reply?.text).toContain(
			`replied to Room #${replied.id}. Checkpoint coverage is still uncommitted.`,
		);
		const alarms = shown.filter((event) => event.type === 'error');
		expect(alarms.map(({ slug }) => slug)).toEqual([first, second]);
		for (const alarm of alarms) expect(alarm.message).toContain(`#${unanswered.id}`);
	},
);

test.each([
	{ second: undefined, recipient: 'coordinator' },
	{ second: 'planner', recipient: undefined },
	{ second: 'steward', recipient: 'steward' },
])('an unaddressed operator post uses the selected PM %p', async ({ second, recipient }) => {
	await atomicWrite(
		join(fixture.records, 'coordinator.json'),
		JSON.stringify({
			...newRecord('coordinator', fixture.root, 'claude'),
			memberType: 'pm',
		}),
	);
	if (second) {
		await atomicWrite(
			join(fixture.records, second + '.json'),
			JSON.stringify({
				...newRecord(second, fixture.root, 'claude'),
				memberType: 'pm',
			}),
		);
	}
	const { team, inputs } = terminalHarness();
	await team.start('alpha', false);
	await team.start('coordinator', false);
	if (second) await team.start(second, false);
	const alpha = team.sessions.get('alpha');
	const coordinator = team.sessions.get('coordinator');
	if (!alpha || !coordinator) throw new Error('Expected both owned launches.');
	await initializeActivity('alpha', alpha.launch.nonce);
	await initializeActivity('coordinator', coordinator.launch.nonce);
	const other = second ? team.sessions.get(second) : undefined;
	if (other) await initializeActivity(other.agent.slug, other.launch.nonce);
	const named = await operatorPost('@alpha A named request.');
	await appendLocalEvent({
		sender: { kind: 'user', id: 'operator' },
		text: 'A reply to the named request.',
		replyTo: named.id,
		source: 'local',
	});
	const shown: TeamEvent[] = [];
	const scan = createRoomWakeAlarm(team, (event) => shown.push(event));
	const load = () => Promise.resolve([...team.sessions.values()].map(({ agent }) => agent));
	const overdue = Date.parse(named.at) + 16 * 60_000;

	await scan(load, overdue);
	expect(shown).toHaveLength(1);
	const namedAlarm = shown[0];
	if (namedAlarm?.type !== 'error') throw new Error('Expected the alarm for Alpha.');
	expect(namedAlarm.slug).toBe('alpha');
	expect(namedAlarm.message).toContain(`#${named.id}`);

	const topLevel = await operatorPost('An unaddressed top-level operator check-in.');
	await scan(load, overdue + 30_000);
	expect(shown).toHaveLength(recipient ? 2 : 1);
	if (!recipient) return;
	const coordinatorAlarm = shown[1];
	if (coordinatorAlarm?.type !== 'error')
		throw new Error('Expected the alarm for the selected PM.');
	expect(coordinatorAlarm.slug).toBe(recipient);
	expect(coordinatorAlarm.message).toContain(`#${topLevel.id}`);
	expect(inputs).toEqual([]);
});

test('the Window alerts for the oldest unread Room target and replays a pending fault copy once', async () => {
	const { team, inputs } = terminalHarness();
	await team.start('alpha', false);
	const seat = team.sessions.get('alpha');
	if (!seat) throw new Error('Expected an owned launch.');
	const nonce = seat.launch.nonce;
	await initializeActivity('alpha', nonce);
	const first = await operatorPost('PRIVATE_ROOM_BODY');
	await readRoomThrough(first.id);
	const target = await appendLocalEvent({
		sender: { kind: 'cli', id: 'Summon' },
		text: '@alpha PRIVATE_OLDEST_WAITING_BODY',
		replyTo: null,
		source: 'local',
	});
	await atomicWrite(
		join(fixture.records, 'runtime/alpha', `${nonce}-room.notice`),
		JSON.stringify({
			state: 'queued',
			through: first.id,
		}),
	);
	await sendMessage('beta', 'alpha', 'PRIVATE_UNRELATED_MAIL');
	await saveTeamSettings({ roomWakeFaultRecipient: ' Beta ' });
	await unlink(join(fixture.records, 'beta.json'));

	const shown: TeamEvent[] = [];
	const show = (event: TeamEvent) => shown.push(event);
	let scan = createRoomWakeAlarm(team, show);
	const overdue = Date.parse(target.at) + 15 * 60_000;
	await scan(() => Promise.resolve([{ ...seat.agent, providerTurn: 'busy' }]), overdue);
	expect(shown).toHaveLength(0);
	const load = () => Promise.resolve([seat.agent]);
	await scan(load, overdue + 30_000);
	expect(shown).toHaveLength(1);
	const alert = shown[0];
	if (alert?.type !== 'error') throw new Error('Expected a Window alarm.');
	expect(alert.source).toBe('room-wake-alarm');
	expect(alert.message).toContain(`#${target.id}`);
	expect(JSON.stringify(shown)).not.toContain('PRIVATE');
	const faults = await readRuntimeFaults({ member: 'alpha', limit: 10 });
	expect(faults.entries).toHaveLength(1);
	expect(faults.entries[0]?.text).toContain('no covering Room notice submitted');

	// The seat recovers while the fault recipient is unavailable. Window restart publishes the
	// same durable copy after the recipient becomes available.
	await readRoomThrough(target.id);
	await atomicWrite(
		join(fixture.records, 'beta.json'),
		JSON.stringify(newRecord('beta', fixture.root, 'codex')),
	);
	scan = createRoomWakeAlarm(team, show);
	await scan(load, overdue + 60_000);
	await scan(load, overdue + 90_000);
	const mail = await pendingMessages('beta');
	expect(mail).toHaveLength(1);
	const [copy] = mail;
	if (!copy) throw new Error('Durable fault copy was not published.');
	const text = await fixture.read(`mailboxes/beta/inbox/${copy}`);
	expect(text).toStartWith('From: beta\nTo: beta\n');
	expect(text).toContain('Kind: notice\nSummon-Notice: {"purpose":"room-wake-fault"');
	expect(text).toContain(`Runtime fault ${faults.entries[0]?.id}`);
	expect(text).not.toContain('PRIVATE');
	expect((await readRuntimeFaults({ member: 'alpha', limit: 10 })).entries).toHaveLength(1);
	expect(inputs).toHaveLength(0);
});
