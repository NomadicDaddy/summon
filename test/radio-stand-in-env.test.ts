// The stand-in launch boundary (stand-in plan r4 3c): the window's PATH built from scratch, the
// provider folders under the run root, and the launch check with its shadow pass, proved against
// a compiled decoy that leaves a marker if it ever runs.
import { afterAll, beforeAll, expect, test } from 'bun:test';
import { copyFile, mkdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { canaryChildEnv } from '../scripts/radio/canary.ts';
import { standInSeatFolder } from '../scripts/radio/engine-setup.ts';
import {
	launchCheck,
	standInEnv,
	type StandIns,
	windowPath,
} from '../scripts/radio/stand-in-env.ts';
import { executableCommand } from '../src/executable.ts';
import { cleanUp, firstRun, makeRun, type Run, SLOW, temp } from './radio-stand-in-fixture.ts';

/** The message the launch check refused with, or '' when it passed. */
async function refusal(env: Record<string, string>, standIns: StandIns): Promise<string> {
	return launchCheck(env, standIns).then(
		() => '',
		(error: unknown) => (error instanceof Error ? error.message : String(error)),
	);
}

let first: { run: Run; standIns: StandIns };
let decoy: string;
const markers: string[] = [];

beforeAll(async () => {
	first = await firstRun();
	const folder = await temp('summon-radio-decoy-');
	decoy = join(folder, 'decoy.exe');
	const built = Bun.spawnSync([
		process.execPath,
		'build',
		'--compile',
		join(import.meta.dir, 'fixtures', 'radio-decoy.ts'),
		'--outfile',
		decoy,
	]);
	if (built.exitCode !== 0) throw new Error(built.stderr.toString());
}, SLOW);
afterAll(async () => {
	for (const marker of markers) expect(await Bun.file(marker).exists()).toBe(false);
	await cleanUp();
});

/** A folder holding the decoy as each of `names`, whose marker must never appear. */
async function decoys(...names: string[]): Promise<string> {
	const folder = await temp('summon-radio-decoys-');
	for (const name of names) await copyFile(decoy, join(folder, `${name}.exe`));
	markers.push(join(folder, 'ran.txt'));
	return folder;
}

async function windowEnv(run: Run): Promise<Record<string, string>> {
	return standInEnv(canaryChildEnv(run.home), run.root, windowPath(run.bin));
}

test(
	'the control: the built PATH passes the launch check, with nothing behind the stand-ins',
	async () => {
		const run = await makeRun(first.standIns);
		const env = await windowEnv(run);
		const path = (env.PATH ?? '').split(';');
		expect(path[0]).toBe(run.bin);
		expect(path).toHaveLength(6);
		expect(path.slice(-3).map((folder) => folder.toLowerCase())).toEqual(
			['System32', '', join('System32', 'Wbem')].map((tail) =>
				join(process.env.SystemRoot ?? '', tail).toLowerCase(),
			),
		);
		expect(await refusal(env, { ...first.standIns, bin: run.bin })).toBe('');
	},
	SLOW,
);

test('the builder refuses a tool that resolves under WindowsApps', async () => {
	const apps = join(await temp('summon-radio-apps-'), 'WindowsApps');
	await mkdir(apps);
	await writeFile(join(apps, 'pwsh.exe'), '');
	const source = { PATH: apps, PATHEXT: '.EXE', SystemRoot: process.env.SystemRoot };
	expect(() => windowPath('C:\\bin', source)).toThrow('resolves under WindowsApps');
});

test(
	'a real claude or codex behind a valid stand-in fails the shadow check',
	async () => {
		const run = await makeRun(first.standIns);
		const env = await windowEnv(run);
		const standIns = { ...first.standIns, bin: run.bin };
		for (const name of ['claude', 'codex', 'grok', 'kilo']) {
			const behind = await decoys(name);
			const shadowed = { ...env, PATH: `${env.PATH ?? ''};${behind}` };
			expect(await refusal(shadowed, standIns)).toContain(
				name === 'claude' || name === 'codex'
					? `${name} also resolves to ${join(behind, `${name}.EXE`)} behind the stand-in`
					: `${name} resolves to ${join(behind, `${name}.EXE`)}; it must not resolve`,
			);
		}
	},
	SLOW,
);

test(
	'with a stand-in deleted, nothing on the built PATH can stand in for it',
	async () => {
		const run = await makeRun(first.standIns);
		const env = await windowEnv(run);
		const standIns = { ...first.standIns, bin: run.bin };
		await rm(join(run.bin, 'claude.exe'));
		expect(await refusal(env, standIns)).toContain(
			"claude resolves to nothing, not this run's stand-in",
		);
		expect(() => executableCommand(['claude'], env)).toThrow('was not found');
		const reached = { ...env, PATH: `${env.PATH ?? ''};${await decoys('claude')}` };
		expect(await refusal(reached, standIns)).toContain("not this run's stand-in");
	},
	SLOW,
);

test(
	'a changed stand-in or config fails the check',
	async () => {
		const run = await makeRun(first.standIns);
		const env = await windowEnv(run);
		const standIns = { ...first.standIns, bin: run.bin };
		await copyFile(decoy, join(run.bin, 'codex.exe'));
		markers.push(join(run.bin, 'ran.txt'));
		expect(await refusal(env, standIns)).toContain('is not the stand-in this run built');
		const fresh = await makeRun(first.standIns);
		await writeFile(join(fresh.bin, 'stand-in.json'), '{}');
		const freshEnv = await windowEnv(fresh);
		expect(await refusal(freshEnv, { ...first.standIns, bin: fresh.bin })).toContain(
			'stand-in.json changed',
		);
	},
	SLOW,
);

test(
	'the window env names empty provider folders in the run root, and drops real ones',
	async () => {
		const run = await makeRun(first.standIns);
		const base = {
			...canaryChildEnv(run.home),
			Path: 'C:\\real',
			CLAUDE_CONFIG_DIR: 'C:\\real\\claude',
			codex_home: 'C:\\real\\codex',
			GROK_HOME: 'C:\\real\\grok',
			KILO_CONFIG_CONTENT: '{}',
		};
		const env = await standInEnv(base, run.root, windowPath(run.bin));
		const keys = Object.keys(env).map((key) => key.toUpperCase());
		expect(keys.filter((key) => key === 'PATH')).toHaveLength(1);
		expect(keys.filter((key) => key === 'CODEX_HOME')).toHaveLength(1);
		expect(keys.some((key) => key === 'GROK_HOME' || key.startsWith('KILO_'))).toBe(false);
		const child = Bun.spawn(
			[
				process.execPath,
				join(import.meta.dir, 'fixtures', 'radio-provider-folders.ts'),
				standInSeatFolder(run.store),
			],
			{ env, stdout: 'pipe', stderr: 'pipe' },
		);
		const [code, stdout, stderr] = await Promise.all([
			child.exited,
			new Response(child.stdout).text(),
			new Response(child.stderr).text(),
		]);
		expect({ code, stderr }).toEqual({ code: 0, stderr: '' });
		// Each lookup either finds nothing or fails on a folder inside the run root: it never reads
		// a real profile's provider folders.
		const read = JSON.parse(stdout) as Record<string, unknown>;
		expect(read).toMatchObject({
			home: run.home,
			claudeConfig: join(run.home, '.claude'),
			codexRoot: join(run.home, '.codex'),
		});
		for (const found of [read.claudeModel, read.codexModel]) {
			if (found === null) continue;
			const { code: failed, path } = found as { code?: unknown; path?: unknown };
			expect(failed).toBe('ENOENT');
			expect(String(path).startsWith(run.home)).toBe(true);
		}
		expect(read.claudeModel).toEqual({
			code: 'ENOENT',
			path: join(run.home, '.claude', 'projects'),
		});
	},
	SLOW,
);
