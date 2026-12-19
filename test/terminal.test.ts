import { afterEach, expect, test } from 'bun:test';
import { mkdtemp, rmdir, unlink, writeFile } from 'node:fs/promises';
import { platform, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import { selectedTeamsBase, standaloneBaseArgument } from '../src/storage-root.ts';
import { terminalCommand } from '../src/terminal.ts';

const previous = process.env.SUMMON_HOME;
test('missing launchers return the same-window fallback signal', () => {
	const path = process.env.PATH;
	process.env.PATH = '';
	try {
		expect(terminalCommand('cli.ts', 'test-agent', 'claude', process.cwd())).toBeUndefined();
	} finally {
		if (path === undefined) delete process.env.PATH;
		else process.env.PATH = path;
	}
});
afterEach(() => {
	if (previous === undefined) delete process.env.SUMMON_HOME;
	else process.env.SUMMON_HOME = previous;
});

test.skipIf(platform() !== 'win32')(
	'different registries get distinct team windows and carry their root',
	async () => {
		const path = process.env.PATH;
		const root = await mkdtemp(join(tmpdir(), 'summon-terminal-'));
		const terminal = join(root, 'wt.exe');
		try {
			await writeFile(terminal, '');
			process.env.PATH = root;
			process.env.SUMMON_HOME = resolve('test registry one');
			const first = terminalCommand('cli.ts', 'test-agent', 'claude', process.cwd(), true);
			expect(first?.[0]).toBe(terminal);
			expect(first?.slice(-7)).toEqual([
				'__session',
				'test-agent',
				'--storage-root',
				process.env.SUMMON_HOME,
				'--teams-base',
				selectedTeamsBase() ?? standaloneBaseArgument,
				'--claude-mail-channel',
			]);
			process.env.SUMMON_HOME = resolve('test registry two');
			const second = terminalCommand('cli.ts', 'test-agent', 'claude', process.cwd());
			expect(second?.[0]).toBe(terminal);
			expect(first?.[2]).not.toBe(second?.[2]);
		} finally {
			if (path === undefined) delete process.env.PATH;
			else process.env.PATH = path;
			await unlink(terminal);
			await rmdir(root);
		}
	},
);
