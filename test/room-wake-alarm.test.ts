import { afterEach, beforeEach, expect, test } from 'bun:test';
import { unlink } from 'node:fs/promises';
import { join } from 'node:path';

import type { TeamEvent } from '../src/desktop/types.ts';
import type { WakeTarget } from '../src/wake-part.ts';

import { initializeActivity } from '../src/agent-activity.ts';
import { checkpointHash } from '../src/checkpoint-package-model.ts';
import { createRoomWakeAlarm } from '../src/desktop/room-wake-alarm.ts';
import { atomicWrite } from '../src/mail-files.ts';
import { pendingMessages, sendMessage } from '../src/mailbox.ts';
import { readRuntimeFaults } from '../src/runtime-faults.ts';
import { newRecord } from '../src/store.ts';
import { saveTeamSettings } from '../src/team-settings.ts';
import { saveWakeOutcome } from '../src/wake-delivery-store.ts';
import { operatorPost, readRoomThrough } from './fixtures/coalesce-receiver.ts';
import { mailHarness } from './fixtures/mail-harness.ts';
import { terminalHarness } from './fixtures/owned-terminal.ts';

let fixture: Awaited<ReturnType<typeof mailHarness>>;
const previousHome = process.env.SUMMON_HOME;
beforeEach(async () => {
	fixture = await mailHarness();
	process.env.SUMMON_HOME = fixture.records;
});

test('the same Window episode updates as covering delivery and checkpoint evidence arrive', async () => {
	const { team } = terminalHarness();
	await team.start('alpha', false);
	const seat = team.sessions.get('alpha');
	if (!seat) throw new Error('Expected an owned launch.');
	const { nonce } = seat.launch;
	await initializeActivity('alpha', nonce);
	const previous = await operatorPost('Earlier completed work.');
	await readRoomThrough(previous.id);
	const target = await operatorPost('Oldest unread work.');
	const overdue = Date.parse(target.at) + 16 * 60_000;
	const shown: string[] = [];
	const scan = createRoomWakeAlarm(team, (event) => {
		if (event.type === 'error') shown.push(event.message);
	});
	const load = () => Promise.resolve([seat.agent]);
	const submit = async (target: WakeTarget) => {
		const at = new Date().toISOString();
		await saveWakeOutcome({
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
		});
	};
	const room = (through: number): WakeTarget => ({
		source: 'room',
		key: 'local',
		through,
		ids: [],
	});
	await scan(load, overdue);
	expect(shown.at(-1)).toContain('Their notices may not be arriving.');
	const mail = await sendMessage('beta', 'alpha', 'Unrelated mail.');
	await submit(room(previous.id));
	await scan(load, overdue + 30_000);
	expect(shown).toHaveLength(1);
	await submit(room(target.id));
	await atomicWrite(
		join(fixture.records, 'runtime/alpha', `${nonce}-room.notice`),
		JSON.stringify({ state: 'attempted', through: target.id }),
	);
	await submit({ source: 'mail', key: 'inbox', through: 0, ids: [mail] });
	await submit(room(previous.id));
	await scan(load, overdue + 60_000);
	expect(shown.at(-1)).toContain('A notice was sent.');
	const options = { SUMMON_NONCE: nonce };
	const first = await fixture.run(['--checkpoint'], 'alpha', options);
	expect(first.code).toBe(0);
	await scan(load, overdue + 90_000);
	expect(shown.at(-1)).toContain('Their checkpoint is still open.');
	const page = JSON.parse(first.out) as { receipt: string };
	const last = await fixture.run(['--checkpoint', page.receipt], 'alpha', options);
	expect(last.code).toBe(0);
	const final = JSON.parse(last.out) as { receipt: string };
	expect((await fixture.run(['--checkpoint', final.receipt], 'alpha', options)).code).toBe(0);
	await scan(load, overdue + 120_000);
	expect(shown).toHaveLength(3);
	expect((await readRuntimeFaults({ member: 'alpha', limit: 10 })).entries).toHaveLength(1);
});
afterEach(async () => {
	if (previousHome === undefined) delete process.env.SUMMON_HOME;
	else process.env.SUMMON_HOME = previousHome;
	await fixture.dispose();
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
	const target = await operatorPost('PRIVATE_OLDEST_WAITING_BODY');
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
	expect(text).toContain(`Runtime fault ${faults.entries[0]?.id}`);
	expect(text).not.toContain('PRIVATE');
	expect((await readRuntimeFaults({ member: 'alpha', limit: 10 })).entries).toHaveLength(1);
	expect(inputs).toHaveLength(0);
});
