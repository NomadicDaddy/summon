import { afterEach, beforeEach, expect, test } from 'bun:test';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { firstAnswerReader } from '../src/first-answer.ts';
import { matchesChoice } from '../src/launch-choice.ts';
import { newRecord, rememberSession } from '../src/store.ts';

const id = '00000000-0000-4000-8000-000000000001';
const restart = Date.parse('2026-12-26T10:00:00.000Z');
const previous = process.env.CODEX_HOME;
let home: string;
beforeEach(async () => {
	home = await mkdtemp(join(tmpdir(), 'summon-first-answer-'));
	delete process.env.CODEX_HOME;
});
afterEach(async () => {
	if (previous !== undefined) process.env.CODEX_HOME = previous;
	await rm(home, { recursive: true, force: true });
});

const claudeAnswer = (time: string, model: string, effort: string, extra = {}) => ({
	type: 'assistant',
	sessionId: id,
	timestamp: `2026-12-26T${time}.000Z`,
	effort,
	message: { model },
	...extra,
});
const codexTurn = (time: string, model: string, effort: string) => ({
	type: 'turn_context',
	timestamp: `2026-12-26T${time}.000Z`,
	payload: { model, effort },
});

const codexItem = (time: string, payload: object, type = 'response_item') => ({
	type,
	timestamp: `2026-12-26T${time}.000Z`,
	payload,
});

async function session(provider: 'claude' | 'codex', ...lines: object[]) {
	const record = newRecord('Ember', join(home, 'work'), provider);
	if (provider === 'claude') record.claudeConfigDir = join(home, 'account');
	rememberSession(record, id);
	const folder =
		provider === 'claude'
			? join(home, 'account', 'projects', record.cwd.replace(/[^a-zA-Z0-9]/g, '-'))
			: join(home, '.codex', 'sessions', '2026', '12', '26');
	await mkdir(folder, { recursive: true });
	await writeFile(
		join(folder, provider === 'claude' ? `${id}.jsonl` : `rollout-${id}.jsonl`),
		[...lines.map((line) => JSON.stringify(line)), '{"type":"assis'].join('\n'),
	);
	return record;
}

test('answers from before the restart count for nothing, however new the file is', async () => {
	const before = await session('claude', claudeAnswer('09:59:59', 'claude-opus-5-6', 'high'));
	expect(await firstAnswerReader(restart, home)(before)).toBeUndefined();
	const codex = await session('codex', codexTurn('09:59:59', 'gpt-a', 'low'));
	expect(await firstAnswerReader(restart, home)(codex)).toBeUndefined();
});

test('the first answer after the restart is read, not a helper’s and not a later one', async () => {
	const claude = await session(
		'claude',
		claudeAnswer('09:00:00', 'claude-sonnet-5-6', 'medium'),
		claudeAnswer('10:00:05', 'claude-haiku-5-5', 'low', { isSidechain: true }),
		claudeAnswer('10:00:06', '<synthetic>', 'low'),
		claudeAnswer('10:00:09', 'claude-opus-5-6', 'high'),
		claudeAnswer('10:05:00', 'claude-fable-5-2', 'max'),
	);
	expect(await firstAnswerReader(restart, home)(claude)).toEqual({
		model: 'claude-opus-5-6',
		effort: 'high',
		at: restart + 9000,
	});
	const codex = await session(
		'codex',
		codexTurn('10:00:01', 'gpt-a', 'low'),
		codexItem('10:00:04', { type: 'reasoning' }),
	);
	expect(await firstAnswerReader(restart, home)(codex)).toEqual({
		model: 'gpt-a',
		effort: 'low',
		at: restart + 4000,
	});
});

test('a Codex turn without an answer confirms nothing; the next one with an answer does', async () => {
	const failed = [
		codexItem('10:00:00', { type: 'task_started' }, 'event_msg'),
		codexItem('10:00:00', { type: 'message', role: 'developer' }),
		codexTurn('10:00:01', 'gpt-refused', 'high'),
		codexItem('10:00:01', { type: 'message', role: 'user' }),
		codexItem('10:00:02', { type: 'error' }, 'event_msg'),
		codexItem('10:00:03', { type: 'task_started' }, 'event_msg'),
		// A late line of the failed turn must not borrow its settings.
		codexItem('10:00:03', { type: 'reasoning' }),
	];
	const read = firstAnswerReader(restart, home);
	expect(await read(await session('codex', ...failed))).toBeUndefined();
	const answered = [
		codexTurn('10:01:01', 'gpt-a', 'low'),
		codexItem('10:01:05', { type: 'custom_tool_call' }),
	];
	expect(await read(await session('codex', ...failed, ...answered))).toEqual({
		model: 'gpt-a',
		effort: 'low',
		at: restart + 65_000,
	});
});

test('an unchanged file is not read a second time', async () => {
	const record = await session('claude', claudeAnswer('10:00:09', 'claude-opus-5-6', 'high'));
	const read = firstAnswerReader(restart, home);
	expect(await read(record)).toBeDefined();
	expect(await read(record)).toBeUndefined();
});

test('a Claude short name covers its versions; Codex and the effort must match exactly', () => {
	const opus = { model: 'claude-opus-5-6', effort: 'high' };
	expect(matchesChoice('claude', { model: 'opus', effort: 'high' }, opus)).toBe(true);
	expect(matchesChoice('claude', { model: 'opus' }, opus)).toBe(true);
	expect(matchesChoice('claude', {}, opus)).toBe(true);
	expect(matchesChoice('claude', { model: 'sonnet' }, opus)).toBe(false);
	expect(matchesChoice('claude', { model: 'opus', effort: 'low' }, opus)).toBe(false);
	expect(matchesChoice('claude', { effort: 'high' }, { model: 'claude-opus-5-6' })).toBe(false);
	expect(matchesChoice('codex', { model: 'gpt-a' }, { model: 'gpt-a-mini' })).toBe(false);
});
