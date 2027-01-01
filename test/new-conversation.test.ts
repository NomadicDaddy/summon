import { afterEach, beforeEach, expect, test } from 'bun:test';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

import { newConversation } from '../src/new-conversation.ts';
import { acquireSessionLock } from '../src/session-lock.ts';
import { type AgentRecord, loadAgent, providers, updateAgentRecord } from '../src/store.ts';
import { cliHarness } from './fixtures/cli-harness.ts';

let fixture: Awaited<ReturnType<typeof cliHarness>>;
const previous = process.env.SUMMON_HOME;
beforeEach(async () => {
	fixture = await cliHarness();
	process.env.SUMMON_HOME = fixture.records;
});
afterEach(async () => {
	if (previous === undefined) delete process.env.SUMMON_HOME;
	else process.env.SUMMON_HOME = previous;
	await fixture.dispose();
});
const record = (): string => join(fixture.records, 'member.json');
const history = (): string => join(fixture.records, 'audit', 'cleared-sessions.jsonl');
const lockOwner = (): string =>
	join(fixture.records, 'runtime', 'member', 'session.lock', 'owner.json');
async function steps(): Promise<{ step: string; sessions?: { id: string }[] }[]> {
	return (await readFile(history(), 'utf8'))
		.trim()
		.split('\n')
		.map((line) => JSON.parse(line) as { step: string; sessions?: { id: string }[] });
}

test.each([...providers])('the next start of a %s teammate is a new conversation', async (name) => {
	const before = await fixture.seed(name);
	const result = await fixture.invoke(['--new-conversation', 'Member']);
	expect(result.stderr).toBe('');
	expect(result.code).toBe(0);
	expect(result.stdout).toContain('1 saved conversation(s) cleared');
	expect(result.launches).toHaveLength(0);
	const after = (await loadAgent('member')) as AgentRecord;
	expect(after).toEqual({ ...before, sessions: [], updatedAt: after.updatedAt });
	const [clearing, cleared] = await steps();
	expect(clearing).toMatchObject({ step: 'clearing', sessions: [{ id: 'existing-session' }] });
	expect(cleared?.step).toBe('cleared');

	const started = await fixture.invoke(['member', '--same-window']);
	expect(started.code).toBe(0);
	expect(started.launches).toHaveLength(1);
	expect(started.launches[0]?.cmd.join(' ')).not.toContain('existing-session');
});

test('a teammate without a saved conversation is left as it is', async () => {
	await fixture.seed('claude');
	await fixture.invoke(['--new-conversation', 'member']);
	const before = await readFile(record(), 'utf8');
	const result = await fixture.invoke(['--new-conversation', 'member']);
	expect(result.code).toBe(0);
	expect(result.stdout).toContain('no saved conversation');
	expect(await readFile(record(), 'utf8')).toBe(before);
	expect((await steps()).map(({ step }) => step)).toEqual([
		'clearing',
		'cleared',
		'nothing to clear',
	]);
});

test('a wrong name, a named session and the PM are refused', async () => {
	const seeded = await fixture.seed('claude');
	const before = await readFile(record(), 'utf8');
	for (const args of [[], ['../member'], ['nobody'], ['member', '--same-window']])
		expect((await fixture.invoke(['--new-conversation', ...args])).code).toBe(1);
	const agent = process.env.SUMMON_AGENT;
	process.env.SUMMON_AGENT = 'other';
	try {
		expect(await newConversation('member').catch(String)).toContain('human operator only');
	} finally {
		if (agent === undefined) delete process.env.SUMMON_AGENT;
		else process.env.SUMMON_AGENT = agent;
	}
	expect(await readFile(record(), 'utf8')).toBe(before);

	const pm = JSON.stringify({ ...seeded, memberType: 'pm', expertise: '' });
	await writeFile(record(), pm);
	const refused = await fixture.invoke(['--new-conversation', 'member']);
	expect(refused.stderr).toContain('The PM keeps its conversation');
	expect(await readFile(record(), 'utf8')).toBe(pm);
});

test('a running teammate is refused, and the lock is free again after a reset', async () => {
	await fixture.seed('claude');
	const before = await readFile(record(), 'utf8');
	const lock = await acquireSessionLock('member');
	try {
		const result = await fixture.invoke(['--new-conversation', 'member']);
		expect(result.code).toBe(1);
		expect(result.stderr).toContain('member is running');
		expect(await readFile(record(), 'utf8')).toBe(before);
	} finally {
		await lock?.release();
	}
	expect((await fixture.invoke(['--new-conversation', 'member'])).code).toBe(0);
	const again = await acquireSessionLock('member');
	expect(again).toBeDefined();
	await again?.release();
});

test('an edit that is being saved at the same moment is kept', async () => {
	await fixture.seed('claude');
	let reset: ReturnType<typeof fixture.invoke> | undefined;
	await updateAgentRecord('member', async (current) => {
		reset = fixture.invoke(['--new-conversation', 'member']);
		// The command holds the session lock while it waits for this save.
		while (!(await Bun.file(lockOwner()).exists())) await Bun.sleep(20);
		current.expertise = 'Edited meanwhile';
	});
	expect((await reset)?.code).toBe(0);
	expect(await loadAgent('member')).toMatchObject({
		expertise: 'Edited meanwhile',
		sessions: [],
	});
});
test('a history line that was cut off does not spoil the next one', async () => {
	await fixture.seed('claude');
	await mkdir(dirname(history()), { recursive: true });
	await writeFile(history(), '{"id":"cut o');
	expect((await fixture.invoke(['--new-conversation', 'member'])).code).toBe(0);
	const [, ...lines] = (await readFile(history(), 'utf8')).trim().split('\n');
	expect(lines.map((line) => (JSON.parse(line) as { step: string }).step)).toEqual([
		'clearing',
		'cleared',
	]);
});

test('a history that cannot be written stops the reset before the registration changes', async () => {
	await fixture.seed('claude');
	const before = await readFile(record(), 'utf8');
	await mkdir(history(), { recursive: true });
	expect((await fixture.invoke(['--new-conversation', 'member'])).code).toBe(1);
	expect(await readFile(record(), 'utf8')).toBe(before);
});
