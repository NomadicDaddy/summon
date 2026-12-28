// The stand-in as a real compiled exe against real temp run roots (stand-in plan r4 3a, r5). The
// control reports the seat's status through Summon's own --status and clears the launch phase;
// every refusal exits 2 and leaves the store exactly as it was.
import { afterAll, beforeAll, expect, test } from 'bun:test';
import { cp, readdir, readFile, realpath, rm, symlink } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';

import type { StandIns } from '../scripts/radio/stand-in-env.ts';

import { makeRadioTempFolder } from '../scripts/radio/engine-setup.ts';
import { STAND_IN_FOLDER } from '../scripts/radio/seat-evidence.ts';
import { pathForms } from '../scripts/radio/sessions.ts';
import { walkStore } from '../scripts/radio/store-guard.ts';
import {
	cleanUp,
	firstRun,
	launchActivity,
	makeRun,
	type Run,
	runExe,
	seatEnv,
	SLOW,
	STATUSES,
	temp,
} from './radio-stand-in-fixture.ts';

const CLAUDE_LAUNCH = ['--session-id', crypto.randomUUID(), '--name', 'Mara', '--', 'Start.'];
let first: { run: Run; standIns: StandIns };

beforeAll(async () => {
	first = await firstRun();
}, SLOW);
afterAll(cleanUp);

/** Expect exit 2 with the reason, and no change anywhere in the store. */
async function refused(
	run: Run,
	exe: string,
	args: string[],
	env: Record<string, string>,
	reason: string,
): Promise<void> {
	const before = await walkStore(run.store);
	const result = await runExe(exe, args, env);
	expect(result.stderr).toContain(reason);
	expect(result.code).toBe(2);
	expect(await walkStore(run.store)).toEqual(before);
}

async function expectMaraRunning(run: Run): Promise<void> {
	const nonce = crypto.randomUUID();
	const activity = await launchActivity(run, 'mara', nonce);
	const child = Bun.spawn([join(run.bin, 'claude.exe'), ...CLAUDE_LAUNCH], {
		env: seatEnv(run, 'mara', nonce),
		stdin: 'pipe',
		stdout: 'pipe',
		stderr: 'pipe',
	});
	try {
		let read: { launch?: unknown; workingOn?: string; state?: string } = {};
		for (let tries = 0; tries < 200; tries++) {
			if (child.exitCode !== null)
				throw new Error(
					`Mara's stand-in exited: ${await new Response(child.stderr).text()}`,
				);
			read = JSON.parse(await readFile(activity, 'utf8')) as typeof read;
			if (read.launch === undefined) break;
			await Bun.sleep(100);
		}
		expect(read).toMatchObject({ state: 'idle', workingOn: STATUSES.mara });
		expect(read.launch).toBeUndefined();
		expect(child.exitCode).toBeNull();
	} finally {
		child.kill();
		await child.exited;
	}
}

test(
	"the control: a claude launch reports Mara's status, clears Connecting and stays running",
	async () => expectMaraRunning(await makeRun(first.standIns)),
	SLOW,
);

const realTempParent = process.platform === 'win32' ? await temp('summon-radio-alias-') : '';
const shortTempParent = realTempParent
	? pathForms([realTempParent]).find(
			(path) => resolve(path).toLowerCase() !== realTempParent.toLowerCase(),
		)
	: undefined;

async function withWindowsTemp<T>(path: string, run: () => Promise<T>): Promise<T> {
	const { TEMP, TMP } = process.env;
	process.env.TEMP = path;
	process.env.TMP = path;
	try {
		return await run();
	} finally {
		if (TEMP === undefined) delete process.env.TEMP;
		else process.env.TEMP = TEMP;
		if (TMP === undefined) delete process.env.TMP;
		else process.env.TMP = TMP;
	}
}

test.skipIf(!shortTempParent)(
	'Radio allocates a canonical run under an 8.3 TEMP and starts its fabricated stand-in',
	async () => {
		if (!shortTempParent) throw new Error('The Windows short-name fixture is missing.');
		expect(await realpath(shortTempParent)).toBe(realTempParent);
		await withWindowsTemp(shortTempParent, async () => {
			const run = await makeRun(first.standIns);
			expect(dirname(run.root)).toBe(realTempParent);
			await expectMaraRunning(run);
		});
	},
	SLOW,
);

test.skipIf(process.platform !== 'win32')('Radio refuses a junctioned TEMP ancestor', async () => {
	const link = join(realTempParent, 'temp-link');
	const target = await temp('summon-radio-junction-target-');
	await symlink(dirname(target), link, 'junction');
	try {
		const result: unknown = await withWindowsTemp(join(link, basename(target)), () =>
			makeRadioTempFolder('summon-radio-'),
		).catch((error: unknown) => error);
		expect(result).toMatchObject({
			message: 'The Windows temporary directory may not use a junction or symbolic link.',
		});
	} finally {
		await rm(link);
	}
});

test('--version answers as the stand-in, with no SUMMON_* variable set', async () => {
	const run = await makeRun(first.standIns);
	const result = await runExe(join(run.bin, 'codex.exe'), ['--version'], {});
	expect(result).toMatchObject({ code: 0, stdout: 'codex stand-in (Summon Radio)\n' });
});

test(
	'refuses outside a summon-radio-* run root, writing nothing',
	async () => {
		const run = await makeRun(first.standIns, 'not-radio-');
		const nonce = crypto.randomUUID();
		await launchActivity(run, 'mara', nonce);
		const exe = join(run.bin, 'claude.exe');
		await refused(run, exe, ['--version'], {}, 'its run root is not a Radio run');
		await refused(run, exe, CLAUDE_LAUNCH, seatEnv(run, 'mara', nonce), 'not a Radio run');
	},
	SLOW,
);

test(
	'refuses each store, roster, provider, nonce and variable problem, leaving the store alone',
	async () => {
		const run = await makeRun(first.standIns);
		const other = await makeRun();
		const nonce = crypto.randomUUID();
		await launchActivity(run, 'mara', nonce);
		await launchActivity(run, 'dex', nonce);
		const claude = join(run.bin, 'claude.exe');
		const env = seatEnv(run, 'mara', nonce);
		const notStore = 'SUMMON_HOME does not name the store.';
		await refused(run, claude, CLAUDE_LAUNCH, { ...env, SUMMON_HOME: other.store }, notStore);
		const link = join(await temp('summon-radio-link-'), 'team-task-mackerel');
		await symlink(run.store, link, 'junction');
		await refused(run, claude, CLAUDE_LAUNCH, { ...env, SUMMON_HOME: link }, notStore);
		await refused(run, claude, CLAUDE_LAUNCH, { ...env, SUMMON_AGENT: 'zed' }, 'roster');
		await refused(
			run,
			claude,
			CLAUDE_LAUNCH,
			{ ...env, SUMMON_AGENT: 'dex' },
			'not a claude seat',
		);
		const wrong = { ...env, SUMMON_NONCE: crypto.randomUUID() };
		await refused(run, claude, CLAUDE_LAUNCH, wrong, "not this seat's launch");
		// Its terminal goes with the seat, so the reason also stays in the seat's own folder.
		const left = join(run.root, STAND_IN_FOLDER, 'mara');
		const words = await Promise.all(
			(await readdir(left)).map((name) => readFile(join(left, name), 'utf8')),
		);
		const reasons = words.filter((text) => text.includes("not this seat's launch"));
		expect(reasons).toHaveLength(1);
		expect(reasons[0]).toMatch(/^20\S+Z exit 2\n/);
		const missing = Object.fromEntries(
			Object.entries(env).filter(([key]) => key !== 'SUMMON_NONCE'),
		);
		await refused(run, claude, CLAUDE_LAUNCH, missing, 'SUMMON_NONCE is not set');
		await refused(run, claude, CLAUDE_LAUNCH, { ...env, SUMMON_EXTRA: '1' }, 'SUMMON_EXTRA');
		const codex = join(run.bin, 'codex.exe');
		await refused(run, codex, ['app-server', 'proxy'], env, 'does not run "app-server proxy"');
	},
	SLOW,
);

/** Launch dex's codex stand-in and wait for its status, or for its exit. */
async function launchDex(run: Run, env: Record<string, string>): Promise<string> {
	const nonce = env.SUMMON_NONCE ?? '';
	const activity = await launchActivity(run, 'dex', nonce);
	const child = Bun.spawn([join(run.bin, 'codex.exe'), '-C', run.root, 'Start.'], {
		env,
		stdin: 'pipe',
		stdout: 'pipe',
		stderr: 'pipe',
	});
	try {
		for (let tries = 0; tries < 200 && child.exitCode === null; tries++) {
			const read = JSON.parse(await readFile(activity, 'utf8')) as { workingOn?: string };
			if (read.workingOn) return read.workingOn;
			await Bun.sleep(100);
		}
		return `exited ${String(child.exitCode)}: ${await new Response(child.stderr).text()}`;
	} finally {
		child.kill();
		await child.exited;
	}
}

test(
	"SUMMON_TEAMS_HOME passes only as a real path in the run root (Morticia's r5 condition)",
	async () => {
		const run = await makeRun(first.standIns);
		const nonce = crypto.randomUUID();
		const env = seatEnv(run, 'dex', nonce);
		const teams = join(run.home, '.summon');
		const reported = await launchDex(run, { ...env, SUMMON_TEAMS_HOME: teams });
		expect(reported).toBe(STATUSES.dex ?? 'Dex has no status in the script');

		const outside = await temp('summon-radio-outside-');
		await symlink(outside, teams, 'junction');
		const linked = { ...env, SUMMON_TEAMS_HOME: teams };
		await refused(run, join(run.bin, 'codex.exe'), ['-C', run.root], linked, 'is a link');

		const moved = await makeRun(first.standIns);
		const away = await temp('summon-radio-away-');
		await cp(moved.home, away, { recursive: true });
		await rm(moved.home, { recursive: true });
		await symlink(away, moved.home, 'junction');
		const movedEnv = {
			...seatEnv(moved, 'dex', nonce),
			SUMMON_TEAMS_HOME: join(moved.home, '.summon'),
		};
		await launchActivity(moved, 'dex', nonce);
		await refused(
			moved,
			join(moved.bin, 'codex.exe'),
			['-C', moved.root],
			movedEnv,
			'SUMMON_TEAMS_HOME is outside the run root.',
		);
	},
	SLOW,
);

test(
	"refuses when its exe is not in the run root's bin folder",
	async () => {
		const run = await makeRun(first.standIns);
		const nonce = crypto.randomUUID();
		await launchActivity(run, 'mara', nonce);
		const elsewhere = join(run.root, 'tools', 'claude.exe');
		await cp(join(run.bin, 'claude.exe'), elsewhere);
		await refused(
			run,
			elsewhere,
			CLAUDE_LAUNCH,
			seatEnv(run, 'mara', nonce),
			"not in the run root's bin folder",
		);
	},
	SLOW,
);
