import { expect, spyOn, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';

import type { TeamEvent } from '../src/desktop/types.ts';
import type { SlotRequest } from '../src/slot-grant.ts';

import { initializeActivity } from '../src/agent-activity.ts';
import * as automaticNotice from '../src/automatic-notice.ts';
import { createRoomWakeAlarm } from '../src/desktop/room-wake-alarm.ts';
import { readHeadDown, saveHeadDown, sessionHeartbeat } from '../src/head-down-model.ts';
import { appendLocalEvent } from '../src/local-room.ts';
import { atomicWrite } from '../src/mail-files.ts';
import { readRest } from '../src/rest.ts';
import { currentSlotRequest, slotGrantFile } from '../src/slot-grant.ts';
import { newRecord } from '../src/store.ts';
import { operatorPost } from './fixtures/coalesce-receiver.ts';
import { mailHarness } from './fixtures/mail-harness.ts';
import { terminalHarness } from './fixtures/owned-terminal.ts';
import { writeRestTurn } from './fixtures/rest-turn.ts';

async function withTeam(
	run: (
		fixture: Awaited<ReturnType<typeof mailHarness>>,
		harness: ReturnType<typeof terminalHarness>,
	) => Promise<void>,
) {
	const fixture = await mailHarness();
	const previousHome = process.env.SUMMON_HOME;
	process.env.SUMMON_HOME = fixture.records;
	try {
		await run(fixture, terminalHarness());
	} finally {
		if (previousHome === undefined) delete process.env.SUMMON_HOME;
		else process.env.SUMMON_HOME = previousHome;
		await fixture.dispose();
	}
}

test.each(['rest', 'head-down'] as const)(
	'an operator question for Steward does not alarm other seats in %s',
	async (mode) =>
		withTeam(async (fixture, { team, inputs }) => {
			const names = ['pepper', 'jimmy', 'hugo', 'edgar', 'carl'];
			for (const name of names) {
				await atomicWrite(
					join(fixture.records, `${name}.json`),
					JSON.stringify(newRecord(name, fixture.root, 'claude')),
				);
				await team.start(name, false);
				const seat = team.sessions.get(name);
				if (!seat) throw new Error(`Expected a fixture seat for ${name}.`);
				const { nonce } = seat.launch;
				await initializeActivity(name, nonce);
				await writeRestTurn(fixture.records, 'claude', name, nonce, 'idle');
				if (mode === 'rest') {
					expect(
						(await fixture.run(['--rest', 'ready'], name, { SUMMON_NONCE: nonce }))
							.code,
					).toBe(0);
				} else {
					await sessionHeartbeat(name, nonce);
					await saveHeadDown(name, {
						id: randomUUID(),
						phase: 'active',
						goal: 'Fixture goal',
						completion: 'Fixture completion',
						nonce,
						questionId: 1,
					});
				}
			}
			const pause = (name: string) => (mode === 'rest' ? readRest(name) : readHeadDown(name));
			const before = await Promise.all(names.map(pause));
			let slot: SlotRequest | undefined;
			if (mode === 'head-down') {
				const seat = team.sessions.get('pepper');
				if (!seat) throw new Error('Expected a fixture seat for Pepper.');
				slot = {
					id: randomUUID(),
					requester: 'pepper',
					nonce: seat.launch.nonce,
					work: 'A running fixture job',
					grant: { slot: 'A', state: 'submitted' },
				};
				await atomicWrite(
					join(fixture.records, 'runtime/pepper', slotGrantFile),
					JSON.stringify(slot),
				);
			}
			const own = await appendLocalEvent({
				sender: { kind: 'agent', id: 'hugo' },
				text: 'Fixture question',
				replyTo: null,
				source: 'local',
			});
			const unrelated = await operatorPost(
				'@steward everything on track and free of blockers?',
			);
			const shown: TeamEvent[] = [];
			const scan = createRoomWakeAlarm(team, (event) => shown.push(event));
			const agents = () =>
				Promise.resolve([...team.sessions.values()].map(({ agent }) => agent));
			await scan(agents, Date.parse(unrelated.at) + 16 * 60_000);
			expect(shown).toEqual([]);
			if (mode === 'head-down') {
				const group = await appendLocalEvent({
					sender: { kind: 'user', id: 'operator' },
					text: '@online Fixture group work',
					groups: { online: ['pepper'] },
					replyTo: null,
					source: 'local',
				});
				const reply = await appendLocalEvent({
					sender: { kind: 'user', id: 'operator' },
					text: 'Fixture reply',
					replyTo: own.id,
					source: 'local',
				});
				await scan(agents, Date.parse(reply.at) + 17 * 60_000);
				expect(shown).toHaveLength(2);
				const alarms = shown.filter((event) => event.type === 'error');
				expect(alarms.find(({ slug }) => slug === 'pepper')?.message).toContain(
					`#${group.id}`,
				);
				expect(alarms.find(({ slug }) => slug === 'hugo')?.message).toContain(
					`#${reply.id}`,
				);
			}
			expect(await Promise.all(names.map(pause))).toEqual(before);
			if (slot) expect(await currentSlotRequest('pepper', slot.nonce)).toEqual(slot);
			expect(inputs).toEqual([]);
		}),
	20_000,
);

test('a seat that enters rest during inspection does not get the awake alarm', () =>
	withTeam(async (_fixture, { team, inputs }) => {
		await team.start('alpha', false);
		const seat = team.sessions.get('alpha');
		if (!seat) throw new Error('Expected a fixture seat.');
		await initializeActivity('alpha', seat.launch.nonce);
		const target = await operatorPost('@steward everything on track and free of blockers?');
		const suppression = spyOn(automaticNotice, 'automaticNoticeSuppression')
			.mockResolvedValueOnce(undefined)
			.mockResolvedValue('rest');
		try {
			const shown: TeamEvent[] = [];
			await createRoomWakeAlarm(team, (event) => shown.push(event))(
				() => Promise.resolve([seat.agent]),
				Date.parse(target.at) + 16 * 60_000,
			);
			expect(shown).toEqual([]);
			expect(inputs).toEqual([]);
		} finally {
			suppression.mockRestore();
		}
	}));
