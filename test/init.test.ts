import { afterEach, expect, test } from 'bun:test';
import { mkdir, mkdtemp, readFile, rm, rmdir, stat, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';

const roots: string[] = [];
const instructionFiles = ['AGENTS.md', 'JOIN TEAM.md'];

afterEach(async () => {
	for (const root of roots.splice(0)) {
		const target = resolve(root);
		if (dirname(target) !== resolve(tmpdir()) || !basename(target).startsWith('summon-init-'))
			throw new Error('Refusing to remove an unexpected test directory.');
		await rm(target, { recursive: true, force: true });
	}
});

async function fixture(): Promise<string> {
	const root = await mkdtemp(join(tmpdir(), 'summon-init-'));
	roots.push(root);
	return join(root, 'agent home');
}

async function initialize(root: string, args = ['--help']): Promise<number> {
	const child = Bun.spawn({
		cmd: [process.execPath, resolve(import.meta.dir, '../src/cli.ts'), ...args],
		env: { ...process.env, SUMMON_HOME: root },
		stdin: 'ignore',
		stdout: 'ignore',
		stderr: 'ignore',
		windowsHide: true,
	});
	return child.exited;
}

async function expectBundledInstructions(root: string): Promise<void> {
	for (const name of instructionFiles) {
		expect(await readFile(join(root, name))).toEqual(
			await readFile(resolve(import.meta.dir, '../templates', `${name}.template`)),
		);
	}
}

test('help installs both instructions, replaces drift, and leaves matching copies untouched', async () => {
	const root = await fixture();
	expect(await initialize(root)).toBe(0);
	await expectBundledInstructions(root);
	for (const name of instructionFiles) {
		await writeFile(join(root, name), 'My local teammate instructions.\n');
	}
	expect(await initialize(root)).toBe(0);
	await expectBundledInstructions(root);
	const oldTime = new Date('2000-01-01T00:00:00Z');
	const destinations = instructionFiles.map((name) => join(root, name));
	await Promise.all(destinations.map((path) => utimes(path, oldTime, oldTime)));
	const before = await Promise.all(destinations.map(async (path) => (await stat(path)).mtimeMs));
	expect(await initialize(root, ['--skills', 'status'])).toBe(0);
	expect(await Promise.all(destinations.map(async (path) => (await stat(path)).mtimeMs))).toEqual(
		before,
	);
});

test('a blocked join guide preserves the previous instructions and a retry repairs both copies', async () => {
	const root = await fixture();
	const guide = join(root, 'JOIN TEAM.md');
	const agents = join(root, 'AGENTS.md');
	const previous = '# Join the summon team\n\nPrevious instructions.\n';
	await mkdir(guide, { recursive: true });
	await writeFile(agents, previous);
	expect(await initialize(root)).toBe(1);
	expect(await readFile(agents, 'utf8')).toBe(previous);
	await rmdir(guide);
	expect(await initialize(root)).toBe(0);
	await expectBundledInstructions(root);
});

test('simultaneous initialization installs both complete instructions', async () => {
	const root = await fixture();
	expect(await Promise.all([initialize(root), initialize(root)])).toEqual([0, 0]);
	await expectBundledInstructions(root);
});

test('initialization preserves the notes for a teammate named join', async () => {
	const root = await fixture();
	await mkdir(root);
	const notesPath = join(root, 'join.md');
	const notes = 'Existing teammate notes.\n';
	await writeFile(notesPath, notes);
	expect(await initialize(root)).toBe(0);
	expect(await readFile(notesPath, 'utf8')).toBe(notes);
	await expectBundledInstructions(root);
});

test('even an invalid invocation installs instructions and storage errors are reported', async () => {
	const root = await fixture();
	expect(await initialize(root, ['--unknown'])).toBe(1);
	await expectBundledInstructions(root);
	const blocked = await fixture();
	await mkdir(dirname(blocked), { recursive: true });
	await writeFile(blocked, 'A file cannot be a storage directory.');
	expect(await initialize(blocked)).toBe(1);
});
