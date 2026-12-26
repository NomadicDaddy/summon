import { expect, spyOn, test } from 'bun:test';
import * as fs from 'node:fs/promises';
import { join } from 'node:path';

import { CHECKPOINT_STARTUP_INSTRUCTION } from '../src/checkpoint-work.ts';
import { prepareSessionContext } from '../src/session-context.ts';
import { skillContext } from '../src/skills.ts';
import { newRecord } from '../src/store.ts';
import { mailHarness } from './fixtures/mail-harness.ts';

test('startup locates product communication skills without imposing a fleet workflow', async () => {
	const context = await skillContext();
	for (const name of ['summon-send', 'summon-receive', 'summon-telegram', 'summon-who'])
		expect(context).toContain(join(name, 'SKILL.md'));
	expect(context).not.toContain('Missing bundled skill');
	expect(context).not.toContain('summon-next');
	expect(context).toContain('summon --status needs-user');
});

const versions = (context: string) =>
	[...context.matchAll(/([a-z-]+)[\\/]SKILL\.md \(version ([0-9a-f]{12})\)/g)].map(
		([, name, version]) => [name, version] as const,
	);

test('only a resumed conversation may skip a skill, and only one it still holds in the same version', async () => {
	const fresh = await skillContext('fresh');
	const resumed = await skillContext('resume');
	expect(fresh).not.toContain('Skip a skill');
	expect(await skillContext()).toBe(fresh);
	expect(resumed).toContain('only if you read its complete text in this conversation after');
	expect(resumed).toContain('shortened or summarized since, or you are unsure, read it again');
	expect(versions(resumed)).toHaveLength(4);
	expect(versions(resumed)).toEqual(versions(fresh));
});

test('a changed skill gets another version and the others keep theirs', async () => {
	const before = new Map(versions(await skillContext('resume')));
	const originalRead = fs.readFile;
	const reads = spyOn(fs, 'readFile').mockImplementation(
		new Proxy(originalRead, {
			async apply(target, receiver: unknown, args: unknown[]) {
				const result: unknown = await Reflect.apply(target, receiver, args);
				return String(args[0]).endsWith(join('summon-send', 'SKILL.md'))
					? `${String(result)}\nOne more line.`
					: result;
			},
		}),
	);
	try {
		const after = new Map(versions(await skillContext('resume')));
		const changed = [...after].filter(([name, version]) => before.get(name) !== version);
		expect(changed.map(([name]) => name)).toEqual(['summon-send']);
	} finally {
		reads.mockRestore();
	}
});

test('the startup file follows the launch: only a resumed one offers to skip a skill', async () => {
	const fixture = await mailHarness();
	const previous = process.env.SUMMON_HOME;
	process.env.SUMMON_HOME = fixture.records;
	try {
		const record = newRecord('alpha', fixture.root, 'claude');
		for (const mode of ['fresh', 'resume'] as const) {
			const { promptFile } = await prepareSessionContext(record, 'alpha', 'nonce', mode, {});
			const text = await fs.readFile(promptFile, 'utf8');
			expect(versions(text)).toHaveLength(4);
			expect([mode, text.includes('Skip a skill below')]).toEqual([mode, mode === 'resume']);
		}
	} finally {
		if (previous === undefined) delete process.env.SUMMON_HOME;
		else process.env.SUMMON_HOME = previous;
		await fixture.dispose();
	}
});

test('startup rest guidance preserves the operator decision and child-process boundaries', () => {
	expect(CHECKPOINT_STARTUP_INSTRUCTION).toContain('Room line for the operator');
	expect(CHECKPOINT_STARTUP_INSTRUCTION).toContain(
		'Readiness and status grant no work authority',
	);
	expect(CHECKPOINT_STARTUP_INSTRUCTION).toContain(
		'Never rest while your own child process is running',
	);
	expect(CHECKPOINT_STARTUP_INSTRUCTION).not.toContain('Phillip');
});
