import { afterEach, beforeEach, expect, test } from 'bun:test';
import { join } from 'node:path';

import type { TeamEvent } from '../src/desktop/types.ts';

import { initializeActivity } from '../src/agent-activity.ts';
import { createRoomWakeAlarm } from '../src/desktop/room-wake-alarm.ts';
import { atomicWrite } from '../src/mail-files.ts';
import { pendingMessages, sendMessage } from '../src/mailbox.ts';
import { readRuntimeFaults } from '../src/runtime-faults.ts';
import { newRecord } from '../src/store.ts';
import { operatorPost, readRoomThrough } from './fixtures/coalesce-receiver.ts';
import { mailHarness } from './fixtures/mail-harness.ts';
import { terminalHarness } from './fixtures/owned-terminal.ts';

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

	// The seat recovers while Jeb's mailbox is unavailable. Window restart still publishes the
	// same durable copy after the recipient becomes available.
	await readRoomThrough(target.id);
	await atomicWrite(
		join(fixture.records, 'jeb.json'),
		JSON.stringify(newRecord('jeb', fixture.root, 'codex')),
	);
	scan = createRoomWakeAlarm(team, show);
	await scan(load, overdue + 60_000);
	await scan(load, overdue + 90_000);
	const mail = await pendingMessages('jeb');
	expect(mail).toHaveLength(1);
	const [copy] = mail;
	if (!copy) throw new Error('Durable Jeb copy was not published.');
	const text = await fixture.read(`mailboxes/jeb/inbox/${copy}`);
	expect(text).toContain(`Runtime fault ${faults.entries[0]?.id}`);
	expect(text).not.toContain('PRIVATE');
	expect((await readRuntimeFaults({ member: 'alpha', limit: 10 })).entries).toHaveLength(1);
	expect(inputs).toHaveLength(0);
});
