import { afterEach, beforeEach, expect, mock, test } from 'bun:test';
import { mkdir, utimes, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import type { CodexTurnPhase } from '../src/codex-turn-rpc.ts';
import type { TeamAgent } from '../src/desktop/types.ts';

import { initializeActivity } from '../src/agent-activity.ts';
import { memberStateLabel } from '../src/desktop/member-identity.ts';
import { offersRestStop } from '../src/desktop/rest-roster.ts';
import { RestStopRefusedError } from '../src/rest-turn.ts';
import { readRest, stopForRest } from '../src/rest.ts';
import { updateAgentRecord } from '../src/store.ts';
import { turnLine } from './fixtures/codex-turn-lines.ts';
import { mailHarness } from './fixtures/mail-harness.ts';

/** What a daemon would say; 'unknown' is this computer, where none runs. */
let daemon: CodexTurnPhase = 'unknown';
await mock.module('../src/codex-turn-rpc.ts', () => ({
	readCodexThreadStatuses: (threads: readonly string[]) =>
		Promise.resolve(new Map(threads.map((thread) => [thread, daemon]))),
}));
const { codexTurn } = await import('../src/codex-turn.ts');
const { codexNoticeGate } = await import('../src/codex-notice-gate.ts');
const { idleTurnEvidence } = await import('../src/provider-turn.ts');
const { teamSnapshot } = await import('../src/desktop/team-snapshot.ts');

const NONCE = 'test-launch';
const at = (second: number): string => new Date(BOUND + second * 1000).toISOString();
const BOUND = Date.parse('2026-12-27T20:00:00.000Z');
const started = (second: number): string => turnLine('task_started', at(second));
const finished = (second: number): string => turnLine('task_complete', at(second));
const other = (type: string): string =>
	JSON.stringify({ timestamp: at(9), type, payload: { type: 'message' } });

let fixture: Awaited<ReturnType<typeof mailHarness>>;
const previous = { SUMMON_HOME: process.env.SUMMON_HOME, CODEX_HOME: process.env.CODEX_HOME };
beforeEach(async () => {
	fixture = await mailHarness();
	process.env.SUMMON_HOME = fixture.records;
	process.env.CODEX_HOME = join(fixture.root, 'codex');
	daemon = 'unknown';
	await mkdir(join(fixture.root, 'codex/sessions/2026'), { recursive: true });
	await bind('alpha', 'own-thread');
});
async function bind(name: string, thread: string): Promise<void> {
	await updateAgentRecord(name, (record) => {
		record.provider = 'codex';
	});
	await initializeActivity(name, NONCE, 'codex');
	const binding = join(fixture.records, `runtime/${name}/${NONCE}.binding`);
	await writeFile(binding, thread);
	await utimes(binding, BOUND / 1000, BOUND / 1000);
}
afterEach(async () => {
	for (const [key, value] of Object.entries(previous))
		if (value === undefined) Reflect.deleteProperty(process.env, key);
		else process.env[key] = value;
	await fixture.dispose();
});
async function log(lines: string[], end = '\n', thread = 'own-thread'): Promise<void> {
	await writeFile(
		join(fixture.root, `codex/sessions/2026/rollout-${thread}.jsonl`),
		lines.join('\n') + end,
	);
}

test('without a daemon, a log that ends with a finished turn of this launch means idle', async () => {
	await log([started(1), other('response_item'), finished(2)]);
	expect(await codexTurn('alpha', NONCE)).toBe('idle');
	// A turn that ended with an error has ended all the same.
	await log([started(1), turnLine('task_complete', at(2), 'usage_limit_exceeded')]);
	expect(await codexTurn('alpha', NONCE)).toBe('idle');
	// So has one that was interrupted.
	await log([started(1), turnLine('turn_aborted', at(2))]);
	expect(await codexTurn('alpha', NONCE)).toBe('idle');
	// The end is found behind more than one read of the log.
	await log([started(1), other('x'.repeat(600 * 1024)), finished(2)]);
	expect(await codexTurn('alpha', NONCE)).toBe('idle');
});

const unfinished: [string, string[], string][] = [
	['a running turn', [started(1), finished(2), started(3)], '\n'],
	['a turn that broke off', [started(1), other('response_item')], '\n'],
	['work after a finished turn', [started(1), finished(2), other('response_item')], '\n'],
	['settings for the next turn', [started(1), finished(2), other('event_msg')], '\n'],
	['a half-written next line', [started(1), finished(2), started(3).slice(0, 40)], ''],
	['a finished line that is still being written', [started(1), finished(2)], ''],
	['a finished turn from before this launch', [started(-9), finished(-8)], '\n'],
	[
		'a finished turn of a helper',
		[started(1), turnLine('task_complete', at(2), undefined, 'parent')],
		'\n',
	],
	['an empty log', [], ''],
];
test.each(unfinished)('%s is unknown, never idle and never busy', async (_name, lines, end) => {
	await log(lines, end);
	expect(await codexTurn('alpha', NONCE)).toBe('unknown');
	// Unknown holds no notice back, so a turn that broke off can't cut a teammate off from mail.
	expect(await codexNoticeGate('alpha', NONCE, 0).noticeAllowed()).toBe(true);
});

test('a missing log, another thread and another launch prove nothing', async () => {
	expect(await codexTurn('alpha', NONCE)).toBe('unknown');
	await log([started(1), finished(2)], '\n', 'other-thread');
	expect(await codexTurn('alpha', NONCE)).toBe('unknown');
	await log([started(1), finished(2)]);
	expect(await codexTurn('alpha', 'earlier-launch')).toBe('unknown');
});

test('an answer from the daemon comes before the log', async () => {
	await log([started(1), finished(2)]);
	daemon = 'busy';
	expect(await codexTurn('alpha', NONCE)).toBe('busy');
	await log([started(1)]);
	daemon = 'idle';
	expect(await codexTurn('alpha', NONCE)).toBe('idle');
});

test('idle evidence changes with every finished turn, so a short one restarts an idle clock', async () => {
	await log([started(1), finished(2)]);
	const first = await idleTurnEvidence('codex', 'alpha', NONCE);
	expect(first).toBeDefined();
	expect(await idleTurnEvidence('codex', 'alpha', NONCE)).toBe(first);
	await log([started(1), finished(2), started(3)]);
	expect(await idleTurnEvidence('codex', 'alpha', NONCE)).toBeUndefined();
	await log([started(1), finished(2), started(3), finished(4)]);
	const second = await idleTurnEvidence('codex', 'alpha', NONCE);
	expect(second).toBeDefined();
	expect(second).not.toBe(first);
});

/**
 * Alpha's row, once the background reading is in. An unread row looks like an unknown turn, so beta,
 * who comes after alpha in the same reading and has finished, shows when that is.
 */
async function row(): Promise<TeamAgent> {
	await bind('beta', 'beta-thread');
	await log([started(1), finished(2)], '\n', 'beta-thread');
	const session = (slug: string) => {
		const agent: TeamAgent = {
			slug,
			name: slug,
			provider: 'codex',
			cwd: fixture.root,
			status: 'running',
		};
		return [slug, { agent, launch: { nonce: NONCE, since: at(0) } }] as const;
	};
	const context = {
		sessions: new Map([session('alpha'), session('beta')]),
		reported: new Set<string>(),
		emit: () => undefined,
		startedAt: at(0),
		selected: 'alpha',
	};
	// The first look starts the reading, which the roster never waits for.
	for (let look = 0; look < 200; look++) {
		const { agents } = await teamSnapshot(context);
		const [alpha, beta] = ['alpha', 'beta'].map((name) => agents.find((a) => a.slug === name));
		if (alpha && beta && beta.providerTurn === undefined) return alpha;
		await Bun.sleep(25);
	}
	throw new Error('The rows were never read.');
}
async function ready(): Promise<string> {
	expect((await fixture.run(['--rest', 'ready'], 'alpha')).code).toBe(0);
	const rest = await readRest('alpha');
	if (!rest) throw new Error('Missing rest confirmation.');
	return rest.id;
}

test('a Codex teammate at rest reads Resting, offers Zzz, and can be stopped', async () => {
	const id = await ready();
	await log([started(1), finished(2)]);
	const agent = await row();
	expect(memberStateLabel(agent)).toBe('Resting');
	expect(offersRestStop(agent)).toBe(true);
	let stops = 0;
	const stop = () => {
		stops++;
		return Promise.resolve();
	};
	// The row may be some seconds old. The stop looks again and finds the turn that began since.
	await log([started(1), finished(2), started(3)]);
	const refused: unknown = await stopForRest('alpha', id, stop, 'codex').catch(
		(error: unknown) => error,
	);
	expect(refused).toBeInstanceOf(RestStopRefusedError);
	expect(stops).toBe(0);
	await log([started(1), finished(2), started(3), finished(4)]);
	await stopForRest('alpha', id, stop, 'codex');
	expect(stops).toBe(1);
});

test('a confirmed rest whose turn still runs does not read Resting', async () => {
	await ready();
	await log([started(1)]);
	const agent = await row();
	expect(agent.providerTurn).toBe('unknown');
	expect(memberStateLabel(agent)).not.toBe('Resting');
	expect(offersRestStop(agent)).toBe(false);
});
