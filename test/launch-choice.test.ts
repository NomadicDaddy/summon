import { afterEach, beforeEach, expect, test } from 'bun:test';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
	checkedLaunchChoice,
	type LaunchChoice,
	launchOptions,
	validLaunchChoice,
} from '../src/launch-choice.ts';
import { providerCommand } from '../src/providers.ts';
import {
	loadAgent,
	newRecord,
	type Provider,
	rememberSession,
	saveAgent,
	updateAgentRecord,
} from '../src/store.ts';

const saved = { ...process.env };
let home: string;
beforeEach(async () => {
	home = await mkdtemp(join(tmpdir(), 'summon-launch-choice-'));
	process.env.SUMMON_HOME = home;
	delete process.env.CODEX_HOME;
	delete process.env.SUMMON_AGENT;
});
afterEach(async () => {
	for (const name of ['SUMMON_HOME', 'CODEX_HOME', 'SUMMON_AGENT']) {
		if (saved[name] === undefined) Reflect.deleteProperty(process.env, name);
		else process.env[name] = saved[name];
	}
	await rm(home, { recursive: true, force: true });
});

function command(provider: Provider, choice: LaunchChoice | undefined, resume: boolean): string[] {
	const record = newRecord('Ember', '/work', provider);
	if (choice) record.launchChoice = choice;
	if (resume) rememberSession(record, 'session-1');
	return providerCommand(
		record,
		'ember',
		resume || provider === 'claude' ? 'session-1' : undefined,
	);
}

async function codexList(models: unknown): Promise<void> {
	await mkdir(join(home, '.codex'), { recursive: true });
	await writeFile(join(home, '.codex', 'models_cache.json'), JSON.stringify({ models }));
}
const codexModel = (slug: string, visibility: string, ...efforts: string[]) => ({
	slug,
	display_name: slug.toUpperCase(),
	visibility,
	supported_reasoning_levels: efforts.map((effort) => ({ effort })),
});

test.each([false, true])('Claude gets the choice at every start (resume=%s)', (resume) => {
	expect(command('claude', { model: 'opus', effort: 'high' }, resume).slice(0, 9)).toEqual([
		'claude',
		resume ? '--resume' : '--session-id',
		'session-1',
		'--name',
		'Ember',
		'--model',
		'opus',
		'--effort',
		'high',
	]);
});

test('Codex gets the choice before its session ID and prompt, new and resumed', () => {
	const choice = ['--model', 'gpt-x', '-c', 'model_reasoning_effort=low'];
	const chosen = { model: 'gpt-x', effort: 'low' };
	expect(command('codex', chosen, false).slice(0, -1)).toEqual([
		'codex',
		'-C',
		'/work',
		...choice,
	]);
	expect(command('codex', chosen, true).slice(0, -1)).toEqual([
		'codex',
		'resume',
		'-C',
		'/work',
		...choice,
		'session-1',
	]);
});

test('what is not set is not passed', () => {
	for (const provider of ['claude', 'codex'] as const) {
		const plain = command(provider, undefined, true).join(' ');
		expect(plain).not.toContain('--model');
		expect(plain).not.toContain('effort');
		expect(command(provider, { effort: 'low' }, true)).not.toContain('--model');
		expect(command(provider, { model: 'x' }, true).join(' ')).not.toContain('effort');
	}
});

test('a stored value can never read as another option, and other providers have none', () => {
	expect(validLaunchChoice('claude', { model: 'opus' })).toBe(true);
	expect(validLaunchChoice('codex', { model: 'gpt-6.2-sol', effort: 'low' })).toBe(true);
	for (const value of [
		{ model: '--dangerously-skip-permissions' },
		{ effort: 'low --model x' },
		{ model: '' },
		{ model: 'opus', extra: true },
		[],
		'opus',
		null,
	])
		expect(validLaunchChoice('claude', value)).toBe(false);
	expect(validLaunchChoice('kilo', { model: 'opus' })).toBe(false);
	expect(validLaunchChoice('grok', undefined)).toBe(true);
});

test('a teammate can neither set, change nor remove the choice, and a profile save keeps it', async () => {
	const record = newRecord('Ember', home, 'claude');
	await saveAgent('ember', record, true);
	process.env.SUMMON_AGENT = 'ember';
	await updateAgentRecord('ember', (current) => {
		current.launchChoice = { model: 'fable' };
	});
	expect((await loadAgent('ember'))?.launchChoice).toBeUndefined();
	delete process.env.SUMMON_AGENT;
	await updateAgentRecord('ember', (current) => {
		current.launchChoice = { model: 'opus', effort: 'high' };
	});
	process.env.SUMMON_AGENT = 'ember';
	await updateAgentRecord('ember', (current) => {
		delete current.launchChoice;
		current.expertise = 'New words';
	});
	delete process.env.SUMMON_AGENT;
	await saveAgent('ember', { ...newRecord('Ember', home, 'claude'), expertise: 'Newer words' });
	const stored = await loadAgent('ember');
	expect(stored?.expertise).toBe('Newer words');
	expect(stored?.launchChoice).toEqual({ model: 'opus', effort: 'high' });
});

test('Claude offers its short names; Kilo and Grok have no list', async () => {
	const options = await launchOptions('claude', home);
	expect(options?.models.map(({ label }) => label)).toEqual(['Opus', 'Sonnet', 'Haiku', 'Fable']);
	expect(options?.efforts).toEqual(['low', 'medium', 'high', 'xhigh', 'max']);
	expect(await launchOptions('kilo', home)).toBeUndefined();
	expect(await launchOptions('grok', home)).toBeUndefined();
});

test('Codex offers its own visible models, and without a model only the levels all of them have', async () => {
	await codexList([
		codexModel('gpt-a', 'list', 'low', 'high', 'ultra'),
		codexModel('gpt-hidden', 'hide', 'low'),
		codexModel('gpt-b', 'list', 'low', 'high'),
	]);
	const options = await launchOptions('codex', home);
	if (!options) throw new Error('Codex has options.');
	expect(options.models).toEqual([
		{ id: 'gpt-a', label: 'GPT-A', efforts: ['low', 'high', 'ultra'] },
		{ id: 'gpt-b', label: 'GPT-B', efforts: ['low', 'high'] },
	]);
	expect(options.efforts).toEqual(['low', 'high']);
	expect(checkedLaunchChoice({ model: 'gpt-a', effort: 'ultra' }, options)).toEqual({
		model: 'gpt-a',
		effort: 'ultra',
	});
	expect(checkedLaunchChoice({}, options)).toBeUndefined();
	expect(() => checkedLaunchChoice({ model: 'gpt-b', effort: 'ultra' }, options)).toThrow(
		'The effort ultra is not offered for this model.',
	);
	expect(() => checkedLaunchChoice({ effort: 'ultra' }, options)).toThrow('not offered');
	expect(() => checkedLaunchChoice({ model: 'gpt-hidden' }, options)).toThrow('not offered');
	expect(() => checkedLaunchChoice({ model: 'gpt-a', command: '/clear' }, options)).toThrow();
});

test('a missing or damaged Codex list says so and offers nothing', async () => {
	expect(await launchOptions('codex', home)).toEqual({
		models: [],
		efforts: [],
		problem: 'Codex has not saved its list of models on this PC yet.',
	});
	await codexList('nonsense');
	expect((await launchOptions('codex', home))?.problem).toBe(
		'Codex’s list of models could not be read.',
	);
});
