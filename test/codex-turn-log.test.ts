import { expect, spyOn, test } from 'bun:test';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';

import type { TeamAgent } from '../src/desktop/types.ts';

import { initializeActivity } from '../src/agent-activity.ts';
import { codexTurnLog, currentCodexTurnLog } from '../src/codex-turn-log.ts';
import * as rpc from '../src/codex-turn-rpc.ts';
import { teamSnapshot } from '../src/desktop/team-snapshot.ts';
import { atomicWrite } from '../src/mail-files.ts';
import { newRecord } from '../src/store.ts';
import { turnLine } from './fixtures/codex-turn-lines.ts';
import { mailHarness } from './fixtures/mail-harness.ts';

const since = Date.parse('2026-12-25T01:00:00.000Z');
const at = (minute: number) => `2026-12-25T01:${String(minute).padStart(2, '0')}:00.000Z`;
const read = (...lines: string[]) => codexTurnLog(lines.join('\n'), since, since);
const limited = turnLine('task_complete', at(2), 'usage_limit_exceeded');

test('a turn that ended on the usage limit is observed without its message', () => {
	const log = read(turnLine('task_started', at(1)), limited);
	expect(log).toEqual({
		ended: true,
		lastWriteAt: since,
		limit: { provider: 'codex', code: 'usage_limit_exceeded', observedAt: at(2) },
	});
	expect(JSON.stringify(log)).not.toContain('PRIVATE');
});

test('only a later turn that completes without an error clears the limit', () => {
	expect(read(limited, turnLine('task_started', at(3)))).toMatchObject({
		ended: false,
		limit: { observedAt: at(2) },
	});
	expect(
		read(limited, turnLine('task_complete', at(3), 'server_overloaded')).limit,
	).toBeDefined();
	expect(read(limited, turnLine('task_complete', at(3))).limit).toBeUndefined();
	// An interrupted turn has ended, but it doesn't show that the limit is over.
	expect(read(limited, turnLine('turn_aborted', at(3)))).toMatchObject({
		ended: true,
		limit: { code: 'usage_limit_exceeded' },
	});
});

test('other errors, broken lines, child turns and an earlier launch are not a limit', () => {
	const child = turnLine('task_complete', at(3), 'usage_limit_exceeded', 'parent-turn');
	const earlier = turnLine('task_complete', '2026-12-25T00:59:00.000Z', 'usage_limit_exceeded');
	for (const line of [
		turnLine('task_complete', at(2), 'server_overloaded'),
		limited.slice(0, -20),
		child,
		earlier,
		JSON.stringify({ type: 'response_item', payload: { type: 'task_complete' } }),
	])
		expect(read(line).limit).toBeUndefined();
	expect(read(earlier).ended).toBe(false);
});

test('only the session bound to the exact launch is read', async () => {
	const fixture = await mailHarness();
	const previous = { home: process.env.SUMMON_HOME, codex: process.env.CODEX_HOME };
	process.env.SUMMON_HOME = fixture.records;
	process.env.CODEX_HOME = join(fixture.root, 'codex');
	const clock = spyOn(Date, 'now');
	const daemon = spyOn(rpc, 'readCodexThreadStatuses').mockResolvedValue(new Map());
	try {
		await mkdir(join(fixture.root, 'codex/sessions/2026'), { recursive: true });
		const log = (thread: string) =>
			join(fixture.root, `codex/sessions/2026/rollout-${thread}.jsonl`);
		await atomicWrite(log('other-thread'), limited);
		await initializeActivity('alpha', 'launch-one');
		const current = (nonce: string) => currentCodexTurnLog('alpha', nonce, at(0));
		expect(await current('launch-one')).toBeUndefined();
		await atomicWrite(join(fixture.records, 'runtime/alpha/launch-one.binding'), 'own-thread');
		expect(await current('launch-one')).toBeUndefined();
		await atomicWrite(log('own-thread'), limited);
		// A missing log is remembered as briefly as one that was read.
		expect(await current('launch-one')).toBeUndefined();
		clock.mockReturnValue(Date.now() + 15_000);
		expect((await current('launch-one'))?.limit?.observedAt).toBe(at(2));
		expect(await current('launch-two')).toBeUndefined();

		// The roster row carries the same observation while the seat still reports busy.
		await atomicWrite(
			join(fixture.records, 'alpha.json'),
			JSON.stringify(newRecord('alpha', fixture.root, 'codex')),
		);
		const agent: TeamAgent = {
			slug: 'alpha',
			name: 'Alpha',
			provider: 'codex',
			cwd: fixture.root,
			status: 'running',
		};
		const { agents } = await teamSnapshot({
			sessions: new Map([
				['alpha', { agent, launch: { nonce: 'launch-one', since: at(0) } }],
			]),
			reported: new Set<string>(),
			emit: () => {},
			startedAt: at(0),
			selected: 'alpha',
		});
		const row = agents.find(({ slug }) => slug === 'alpha');
		expect(row?.providerLimit).toEqual({
			provider: 'codex',
			code: 'usage_limit_exceeded',
			observedAt: at(2),
		});
		expect(row?.providerTurn).toBe('unknown');
	} finally {
		clock.mockRestore();
		daemon.mockRestore();
		for (const [key, value] of [
			['SUMMON_HOME', previous.home],
			['CODEX_HOME', previous.codex],
		] as const)
			if (value === undefined) Reflect.deleteProperty(process.env, key);
			else process.env[key] = value;
		await fixture.dispose();
	}
});
