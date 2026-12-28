import { afterAll, beforeAll, expect, test } from 'bun:test';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { noEnvFile } from '../src/bun-launch.ts';
import { codexHookOverride } from '../src/mail-session-hook.ts';
import { terminalCommand } from '../src/terminal.ts';
import { mailHarness } from './fixtures/mail-harness.ts';

const cli = join(import.meta.dir, '../src/cli.ts');
const pin = '14cc644c61196b6b60898850d4ae5ce461267c97';
// An installed link made before the switch starts Bun without it. Only Windows can still tell then.
const starts: [string, string[]][] = [
	['with the switch', [noEnvFile]],
	...(process.platform === 'win32' ? ([['by an older link', []]] as [string, string[]][]) : []),
];
const print =
	"console.log(JSON.stringify(['PROBE_ENV','PROBE_LOCAL','PROBE_PRODUCTION','PROBE_SHELL','PROBE_EMPTY','SUMMON_HOME'].map(name => process.env[name] ?? null)))";
let fixture: Awaited<ReturnType<typeof mailHarness>>;
let home: string;

async function start(bunArguments: string[], args: string[], env: Record<string, string> = {}) {
	const inherited = Object.fromEntries(
		Object.entries(process.env).filter(([name]) => !name.toUpperCase().startsWith('SUMMON_')),
	);
	const child = Bun.spawn([process.execPath, ...bunArguments, cli, ...args], {
		cwd: fixture.root,
		// A Summon that finds no store setting uses the home folder: never the real one here.
		env: {
			...inherited,
			HOME: home,
			USERPROFILE: home,
			NODE_ENV: 'production',
			PROBE_SHELL: 'from the shell',
			PROBE_EMPTY: '',
			...env,
		},
		stdin: 'ignore',
		stdout: 'pipe',
		stderr: 'pipe',
		windowsHide: true,
	});
	const [out, error, code] = await Promise.all([
		new Response(child.stdout).text(),
		new Response(child.stderr).text(),
		child.exited,
	]);
	expect(code, error).toBe(0);
	return out;
}

beforeAll(async () => {
	fixture = await mailHarness();
	home = join(fixture.root, 'home');
	const store = join(fixture.root, 'store-from-a-file');
	await Promise.all([mkdir(home), mkdir(store)]);
	const ghost = await Bun.file(join(fixture.records, 'alpha.json')).text();
	await writeFile(join(store, 'ghost.json'), ghost.replaceAll('alpha', 'ghost'));
	await writeFile(
		join(fixture.root, '.env'),
		`PROBE_ENV=file\nPROBE_SHELL=file\nPROBE_EMPTY=file\nSUMMON_HOME=${store.replaceAll('\\', '/')}\n`,
	);
	await writeFile(join(fixture.root, '.env.local'), 'PROBE_LOCAL=file\n');
	await writeFile(join(fixture.root, '.env.production'), 'PROBE_PRODUCTION=file\n');
});
afterAll(() => fixture.dispose());

test.each(starts)('unowned starts a program without .env values, %s', async (_, bunArguments) => {
	const run = (...program: string[]) =>
		start(bunArguments, ['--unowned', '--', process.execPath, ...program, '-e', print]);
	const clean = [null, null, null, 'from the shell', '', null];
	expect(JSON.parse(await run(noEnvFile))).toEqual(clean);
	// A program that reads .env files itself still finds them.
	expect(JSON.parse(await run())).toEqual(expect.arrayContaining(['file', 'from the shell']));
});

test.skipIf(process.platform !== 'win32').each(starts)(
	'a slot run starts a program without .env values, %s',
	async (name, bunArguments) => {
		const seat = {
			SUMMON_HOME: fixture.records,
			SUMMON_AGENT: 'alpha',
			SUMMON_NONCE: 'test-launch',
		};
		const acquire = ['--slot', 'acquire', 'A', name.replaceAll(' ', '-'), pin];
		const { id } = JSON.parse(await start(bunArguments, acquire, seat)) as { id: string };
		const program = join(fixture.root, 'print.ts');
		await writeFile(program, print);
		const out = await start(
			bunArguments,
			[
				...['--slot', 'run', 'A', id, '--local-process-tree', '--'],
				...[process.execPath, noEnvFile, program],
			],
			seat,
		);
		const line = out.split(/\r?\n/).find((text) => text.startsWith('[null')) ?? out;
		expect(JSON.parse(line)).toEqual([null, null, null, 'from the shell', '', null]);
	},
);

test.each(starts)('a .env file chooses no store, a shell variable does, %s', async (_, args) => {
	expect(await start(args, ['list'])).not.toContain('ghost');
	expect(await start(args, ['list'], { SUMMON_HOME: fixture.records })).toContain('alpha');
});

test('every start line of Summon carries the switch', async () => {
	const session = terminalCommand(cli, 'alpha', 'claude', fixture.root);
	if (session) expect(session.join(' ')).toContain(`${noEnvFile} `);
	expect(codexHookOverride()).toContain(noEnvFile);
	for (const script of ['src/cli.ts', 'scripts/installed-launch.ts']) {
		const [first] = (await Bun.file(join(import.meta.dir, '..', script)).text()).split('\n');
		expect(first).toBe(`#!/usr/bin/env -S bun ${noEnvFile}`);
	}
});
