import { expect, spyOn, test } from 'bun:test';
import { mkdir, utimes } from 'node:fs/promises';
import { join } from 'node:path';

import type { TeamAgent, TeamEvent } from '../src/desktop/types.ts';

import { initializeActivity } from '../src/agent-activity.ts';
import * as automaticNotice from '../src/automatic-notice.ts';
import { createRoomWakeAlarm } from '../src/desktop/room-wake-alarm.ts';
import { atomicWrite } from '../src/mail-files.ts';
import { readRuntimeFaults } from '../src/runtime-faults.ts';
import { newRecord } from '../src/store.ts';
import { operatorPost } from './fixtures/coalesce-receiver.ts';
import { turnLine } from './fixtures/codex-turn-lines.ts';
import { mailHarness } from './fixtures/mail-harness.ts';
import { terminalHarness } from './fixtures/owned-terminal.ts';

const minute = 60_000;

/** Scan once, 16 minutes after an unread post, for a seat whose turn state is unknown. */
async function alarm(options: {
	lines?: (at: string) => string[];
	pause?: 'head-down' | 'rest';
	provider?: 'claude' | 'codex';
	quietMinutes?: number;
	reports?: 'busy' | 'idle';
	turn?: 'none' | TeamAgent['providerTurn'];
}): Promise<{ faults: string[]; messages: string[] }> {
	const fixture = await mailHarness();
	const previous = { SUMMON_HOME: process.env.SUMMON_HOME, CODEX_HOME: process.env.CODEX_HOME };
	const pause = spyOn(automaticNotice, 'automaticNoticeSuppression');
	if (options.pause) pause.mockResolvedValue(options.pause);
	process.env.SUMMON_HOME = fixture.records;
	process.env.CODEX_HOME = join(fixture.root, 'codex');
	try {
		await atomicWrite(
			join(fixture.records, 'alpha.json'),
			JSON.stringify(newRecord('alpha', fixture.root, options.provider ?? 'codex')),
		);
		const { team, inputs } = terminalHarness();
		await team.start('alpha', false);
		const seat = team.sessions.get('alpha');
		if (!seat) throw new Error('Expected an owned launch.');
		const { nonce } = seat.launch;
		await initializeActivity('alpha', nonce);
		await atomicWrite(
			join(fixture.records, 'runtime/alpha/activity.json'),
			JSON.stringify({
				workingOn: 'Fixture work',
				state: options.reports ?? 'idle',
				nonce,
				updatedAt: new Date().toISOString(),
			}),
		);
		const target = await operatorPost('@alpha Work waiting.');
		const now = Date.parse(target.at) + 16 * minute;
		if (options.lines) {
			const sessions = join(fixture.root, 'codex/sessions');
			await mkdir(sessions, { recursive: true });
			await atomicWrite(
				join(fixture.records, `runtime/alpha/${nonce}.binding`),
				'own-thread',
			);
			const log = join(sessions, 'rollout-own-thread.jsonl');
			await atomicWrite(log, options.lines(target.at).join('\n'));
			const written = new Date(now - (options.quietMinutes ?? 0) * minute);
			await utimes(log, written, written);
		}
		const shown: TeamEvent[] = [];
		await createRoomWakeAlarm(team, (event) => shown.push(event))(
			() =>
				Promise.resolve([
					{
						...seat.agent,
						...(options.turn === 'none'
							? {}
							: { providerTurn: options.turn ?? 'unknown' }),
					},
				]),
			now,
		);
		expect(inputs).toEqual([]);
		const { entries } = await readRuntimeFaults({ member: 'alpha', limit: 10 });
		return {
			faults: entries.map(({ text }) => text),
			messages: shown.flatMap((event) => (event.type === 'error' ? [event.message] : [])),
		};
	} finally {
		pause.mockRestore();
		for (const [key, value] of Object.entries(previous))
			if (value === undefined) Reflect.deleteProperty(process.env, key);
			else process.env[key] = value;
		await fixture.dispose();
	}
}

test('an unread post alarms for a seat whose turn state is unknown, and says so', async () => {
	for (const options of [
		{},
		{ lines: (at: string) => [turnLine('task_started', at), turnLine('task_complete', at)] },
		{ lines: (at: string) => [turnLine('task_started', at)], quietMinutes: 15 },
		{ pause: 'rest' as const },
		{ pause: 'head-down' as const },
		{ provider: 'claude' as const },
	]) {
		const { faults, messages } = await alarm(options);
		expect(messages).toHaveLength(1);
		expect(messages[0]).toContain("Summon can't tell whether they're still working.");
		expect(faults).toHaveLength(1);
		expect(faults[0]).toContain('Turn state: unknown.');
	}
});

test('a long turn that is still writing, or a known busy turn, raises no alarm', async () => {
	const open = (at: string) => [turnLine('task_started', at)];
	expect(await alarm({ lines: open, quietMinutes: 14 })).toEqual({ faults: [], messages: [] });
	expect(await alarm({ lines: open, pause: 'rest', quietMinutes: 14 })).toEqual({
		faults: [],
		messages: [],
	});
	expect(await alarm({ turn: 'busy' })).toEqual({ faults: [], messages: [] });
	// A row from just before the turn began can still say idle.
	expect(await alarm({ lines: open, turn: 'none' })).toEqual({ faults: [], messages: [] });
	// The file's time lags behind on Windows; the entry itself says that Codex just wrote.
	const recent = (at: string) => [
		...open(at),
		JSON.stringify({
			timestamp: new Date(Date.parse(at) + 10 * minute).toISOString(),
			type: 'response_item',
		}),
	];
	expect(await alarm({ lines: recent, quietMinutes: 90 })).toEqual({ faults: [], messages: [] });
});

test('a seat that says it is busy raises no alarm while its turn state is unknown', async () => {
	const silent = (at: string) => [turnLine('task_started', at)];
	for (const pause of [undefined, 'rest', 'head-down'] as const)
		for (const options of [
			{},
			{ lines: silent, quietMinutes: 30 },
			{ provider: 'claude' as const },
		])
			expect(
				await alarm({ ...options, ...(pause ? { pause } : {}), reports: 'busy' }),
			).toEqual({ faults: [], messages: [] });
});

test('a seat stopped by its usage limit alarms even while its last status says busy', async () => {
	const { faults, messages } = await alarm({
		lines: (at) => [turnLine('task_complete', at, 'usage_limit_exceeded')],
		reports: 'busy',
	});
	expect(messages).toHaveLength(1);
	expect(messages[0]).toContain("They've reached their usage limit");
	expect(faults).toHaveLength(1);
	expect(faults[0]).toContain('Turn state: usage-limit.');
	expect(JSON.stringify({ faults, messages })).not.toContain('PRIVATE');
});
