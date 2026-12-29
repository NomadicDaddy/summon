import { afterAll, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { copyFile, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';

import { installerLauncher } from '../scripts/installer-launcher.ts';
import { cliBuildStamp, cliSourceDigest } from '../src/cli-bundle.ts';
import { newRecord } from '../src/store.ts';
import { cliBuildEntry, teamBuildOptions } from '../src/team-build-options.ts';

const root = await mkdtemp(join(tmpdir(), 'summon launcher fixture ! '));
afterAll(async () => {
	await rm(root, { recursive: true, force: true });
});
const windows = process.platform === 'win32' ? test : test.skip;
const realExe = async (path: string) => (await realpath(path)).toLowerCase();
// The launcher's fallback folders must come from the fixture, never this host's real profile.
const emptyProfile = join(root, 'empty profile');
const emptyLocalAppData = join(root, 'empty local app data');

async function installEntry(app: string): Promise<void> {
	for (const directory of ['scripts', 'src', 'dist/team'])
		await mkdir(join(app, directory), { recursive: true });
	for (const file of [
		'scripts/installed-launch.ts',
		'src/runtime-prerequisites.ts',
		'src/cli-bundle.ts',
	])
		await copyFile(resolve(import.meta.dir, '..', file), join(app, file));
}

async function writeBundle(app: string, code: string): Promise<void> {
	const buildId = '1234567890';
	const version = '1.0.0';
	const contents = code + cliBuildStamp(buildId);
	await writeFile(join(app, 'package.json'), JSON.stringify({ version, summonStorageLayout: 1 }));
	await writeFile(join(app, 'bun.lock'), '{}');
	await writeFile(join(app, 'dist/team/cli.mjs'), contents);
	await writeFile(
		join(app, 'dist/team/cli-build.json'),
		JSON.stringify({
			buildId,
			version,
			storageLayout: 1,
			cliSha256: createHash('sha256').update(contents).digest('hex'),
			cliSourceSha256: cliSourceDigest(app),
		}),
	);
}

async function invokeInstalledEntry(app: string) {
	const child = Bun.spawn([process.execPath, join(app, 'scripts/installed-launch.ts')], {
		stdin: 'ignore',
		stdout: 'pipe',
		stderr: 'pipe',
		windowsHide: true,
	});
	const [exit, stdout, stderr] = await Promise.all([
		child.exited,
		new Response(child.stdout).text(),
		new Response(child.stderr).text(),
	]);
	return { exit, stdout, stderr };
}

async function launch(
	path: string,
	args = '',
	profile = { USERPROFILE: emptyProfile, LOCALAPPDATA: emptyLocalAppData },
	cwd = root,
	extra: Record<string, string> = {},
	entry = join(root, 'summon.cmd'),
) {
	// A Windows environment has one case-insensitive key per name; do not synthesize duplicates.
	const replaced = new Set(['path', 'userprofile', 'localappdata', 'summon_path']);
	const environment: Record<string, string | undefined> = Object.fromEntries(
		Object.entries(process.env).filter(([name]) => !replaced.has(name.toLowerCase())),
	);
	environment.PATH = path;
	environment.USERPROFILE = profile.USERPROFILE;
	environment.LOCALAPPDATA = profile.LOCALAPPDATA;
	Object.assign(environment, extra);
	const child = Bun.spawn(
		[
			join(process.env.SystemRoot ?? 'C:\\Windows', 'System32/cmd.exe'),
			'/d',
			'/s',
			'/c',
			`""${entry}" ${args}"`,
		],
		{
			cwd,
			env: environment,
			windowsVerbatimArguments: true,
			windowsHide: true,
			stdin: 'ignore',
			stdout: 'pipe',
			stderr: 'pipe',
		},
	);
	const [stdout, stderr, code] = await Promise.all([
		new Response(child.stdout).text(),
		new Response(child.stderr).text(),
		child.exited,
	]);
	return { stdout, stderr, code };
}

windows(
	'actual generated CMD refuses missing Bun, ignores working-folder executable and gives official guidance',
	async () => {
		await writeFile(join(root, 'summon.cmd'), installerLauncher('fixture'));
		// This local fixture copy is never packaged or distributed.
		await copyFile(process.execPath, join(root, 'bun.exe'));
		const result = await launch(join(root, 'empty PATH directory'));
		expect(result.code).toBe(1);
		expect(result.stderr).toContain('Bun 1.4.5');
		expect(result.stderr).toContain('https://bun.com/docs/installation');
		expect(result.stdout).toBe('');
	},
);

windows(
	'actual generated CMD uses PATH Bun, preserves spaced paths/arguments and propagates CLI failure',
	async () => {
		const app = join(root, 'versions/fixture/app');
		await installEntry(app);
		await writeBundle(
			app,
			`console.log(JSON.stringify({ args: process.argv.slice(2), path: process.env.PATH })); process.exit(37);`,
		);
		await writeFile(join(root, 'summon.cmd'), installerLauncher('fixture'));
		const result = await launch(dirname(process.execPath), '--fixture "two words"');
		expect(result.code).toBe(37);
		const observed = JSON.parse(result.stdout.trim()) as { args: string[]; path: string };
		expect(observed.args).toEqual(['--fixture', 'two words']);
		expect(observed.path.split(';')[0]?.replace(/[\\/]$/, '')).toBe(root);
		expect(result.stderr).toBe('');
	},
);

async function fallbackApp(): Promise<void> {
	const app = join(root, 'versions/fixture/app');
	await installEntry(app);
	await writeBundle(app, `console.log('fallback-bun-ran'); process.exit(0);`);
	await writeFile(join(root, 'summon.cmd'), installerLauncher('fixture'));
}

for (const [label, folder] of [
	['Bun per-user folder', (base: string) => join(base, 'profile', '.bun', 'bin')],
	['winget Links folder', (base: string) => join(base, 'local', 'Microsoft', 'WinGet', 'Links')],
] as const)
	windows(`actual generated CMD finds Bun in the ${label} when PATH is stale`, async () => {
		await fallbackApp();
		const base = await mkdtemp(join(root, 'fallback '));
		await mkdir(folder(base), { recursive: true });
		// This local fixture copy is never packaged or distributed.
		await copyFile(process.execPath, join(folder(base), 'bun.exe'));
		const result = await launch(join(root, 'empty PATH directory'), '', {
			USERPROFILE: join(base, 'profile'),
			LOCALAPPDATA: join(base, 'local'),
		});
		expect(result.stdout.trim()).toBe('fallback-bun-ran');
		expect(result.code).toBe(0);
	});

// The pair below is the launch half of one rule; installer-prerequisites-detect.test.ts holds the
// setup half, where the same arrangement reports this Bun as unreadable, never found.
windows(
	'actual generated CMD uses the first Bun that exists, never a later current one',
	async () => {
		await fallbackApp();
		const base = await mkdtemp(join(root, 'first copy '));
		// First on PATH and not a runnable Bun: the launcher must not skip past it.
		await mkdir(join(base, 'path'), { recursive: true });
		await writeFile(join(base, 'path', 'bun.exe'), 'not an executable');
		const current = join(base, 'profile', '.bun', 'bin');
		await mkdir(current, { recursive: true });
		// This local fixture copy is never packaged or distributed.
		await copyFile(process.execPath, join(current, 'bun.exe'));
		const result = await launch(join(base, 'path'), '', {
			USERPROFILE: join(base, 'profile'),
			LOCALAPPDATA: join(base, 'local'),
		});
		expect(result.code).not.toBe(0);
		expect(result.stdout).not.toContain('fallback-bun-ran');
	},
);

windows('actual generated CMD never searches a relative PATH entry', async () => {
	await fallbackApp();
	const started = await mkdtemp(join(root, 'started from '));
	await mkdir(join(started, 'relative'), { recursive: true });
	// A runnable Bun under the working folder, reachable only through the relative entry.
	// This local fixture copy is never packaged or distributed.
	await copyFile(process.execPath, join(started, 'relative', 'bun.exe'));
	const result = await launch('relative', '', undefined, started);
	expect(result.stdout).not.toContain('fallback-bun-ran');
	expect(result.code).toBe(1);
	expect(result.stderr).toContain('Bun 1.4.5');
});

// The launch half of setup's absolute-only PATH policy (Roger r4): relative entries, wherever they
// would resolve, and a folder named bun.exe are passed over; the first qualified copy is the one run.
windows(
	'actual generated CMD runs the first fully qualified PATH Bun, skipping relative entries',
	async () => {
		await fallbackApp();
		const app = join(root, 'versions/fixture/app');
		await writeBundle(app, `console.log(process.execPath); process.exit(0);`);
		const started = await mkdtemp(join(root, 'winning copy '));
		const wins = join(started, 'qualified copy');
		// Runnable Bun copies the relative entries would reach, from the working folder or its parent.
		// These local fixture copies are never packaged or distributed.
		for (const folder of [join(started, 'relative'), join(started, '..', 'up'), wins]) {
			await mkdir(folder, { recursive: true });
			await copyFile(process.execPath, join(folder, 'bun.exe'));
		}
		await mkdir(join(started, 'folder named bun', 'bun.exe'), { recursive: true });
		const path = `relative;..\\up;${join(started, 'folder named bun')};"${wins}"`;
		const result = await launch(path, '', undefined, started);
		expect(await realExe(result.stdout.trim())).toBe(await realExe(join(wins, 'bun.exe')));
		expect(result.code).toBe(0);
	},
);

// setlocal keeps inherited variables, so a stray SUMMON_PATH must never become the search list.
windows(
	'actual generated CMD never searches an inherited SUMMON_PATH when PATH is absent',
	async () => {
		await fallbackApp();
		const stray = await mkdtemp(join(root, 'stray summon path '));
		// This local fixture copy is never packaged or distributed.
		await copyFile(process.execPath, join(stray, 'bun.exe'));
		// Bun.spawn cannot be relied on to leave PATH out, so a wrapper clears it in CMD itself and
		// proves the premise before the launcher runs (r9 s4: PATH was evidently still defined).
		const wrapper = join(stray, 'no path.cmd');
		await writeFile(
			wrapper,
			[
				'@echo off',
				'set "PATH="',
				'if not defined PATH echo PATH-ABSENT',
				`call "${join(root, 'summon.cmd')}" %*`,
				'',
			].join('\r\n'),
		);
		const result = await launch('', '', undefined, root, { SUMMON_PATH: stray }, wrapper);
		expect(result.stdout).toContain('PATH-ABSENT');
		expect(result.stdout).not.toContain('fallback-bun-ran');
		// Code, guidance and stderr together: a failure shows what CMD printed (r10c measured 255).
		const { code, stderr } = result;
		expect({ code, guidance: stderr.includes('Bun 1.4.5'), stderr }).toMatchObject({
			code: 1,
			guidance: true,
		});
	},
);

// Setup judges the saved PATH that new programs receive; a terminal opened before setup keeps its
// inherited PATH. That terminal's Bun is the one run, which is why setup, the docs and the refusal
// text all say to open a new terminal (Morgan r4 High). This pins the behaviour they describe.
windows(
	'actual generated CMD uses the inherited PATH, not a Bun setup placed after it started',
	async () => {
		await fallbackApp();
		const app = join(root, 'versions/fixture/app');
		await writeBundle(app, `console.log(process.execPath); process.exit(0);`);
		const base = await mkdtemp(join(root, 'inherited '));
		const inherited = join(base, 'older copy');
		const installed = join(base, 'profile', '.bun', 'bin');
		// These local fixture copies are never packaged or distributed.
		for (const folder of [inherited, installed]) {
			await mkdir(folder, { recursive: true });
			await copyFile(process.execPath, join(folder, 'bun.exe'));
		}
		const result = await launch(inherited, '', {
			USERPROFILE: join(base, 'profile'),
			LOCALAPPDATA: join(base, 'local'),
		});
		expect(await realExe(result.stdout.trim())).toBe(await realExe(join(inherited, 'bun.exe')));
	},
);

windows(
	'actual generated CMD still reports missing Bun when no fallback folder has it',
	async () => {
		await fallbackApp();
		const base = await mkdtemp(join(root, 'no fallback '));
		// Folders exist but hold no bun.exe: existence of the folder alone must not count.
		await mkdir(join(base, 'profile', '.bun', 'bin'), { recursive: true });
		await mkdir(join(base, 'local', 'Microsoft', 'WinGet', 'Links'), { recursive: true });
		const result = await launch(join(root, 'empty PATH directory'), '', {
			USERPROFILE: join(base, 'profile'),
			LOCALAPPDATA: join(base, 'local'),
		});
		expect(result.code).toBe(1);
		expect(result.stderr).toContain('Bun 1.4.5');
		expect(result.stdout).not.toContain('fallback-bun-ran');
	},
);

test('launcher cannot insert runtime directories or executable build text', () => {
	expect(installerLauncher('0.32.17-abcd')).not.toMatch(/runtime\\(?:bun|pwsh)|powershell\.exe/i);
	expect(() => installerLauncher('bad&echo injected')).toThrow('Invalid installer build ID');
});

test('installed entry refuses old and unverifiable Bun before importing its CLI consumer', async () => {
	const app = join(root, 'old-version/app');
	await installEntry(app);
	await writeFile(join(app, 'src/cli.ts'), `throw new Error('CLI must not be imported');`);
	await copyFile(
		resolve(import.meta.dir, '../src/runtime-prerequisites.ts'),
		join(app, 'src/runtime-prerequisites.ts'),
	);
	const entry = await readFile(
		resolve(import.meta.dir, '../scripts/installed-launch.ts'),
		'utf8',
	);
	expect(entry.match(/Bun\.version/g)?.length).toBe(1);
	// Control only the version read in an ephemeral entry copy; Bun.version itself is immutable.
	// This exercises the entry's failure/import boundary, not an acquired old runtime binary.
	for (const version of ['1.4.4', '1.4.5-canary']) {
		await writeFile(
			join(app, 'scripts/installed-launch.ts'),
			entry.replace('Bun.version', JSON.stringify(version)),
		);
		const child = Bun.spawn([process.execPath, join(app, 'scripts/installed-launch.ts')], {
			stdout: 'pipe',
			stderr: 'pipe',
			stdin: 'ignore',
			windowsHide: true,
		});
		const [code, stderr] = await Promise.all([child.exited, new Response(child.stderr).text()]);
		expect(code).toBe(1);
		expect(stderr).toContain('Summon cannot start:');
		expect(stderr).toContain('https://bun.com/docs/installation');
		expect(stderr).toContain('open a new terminal or start Summon from Start');
		expect(stderr).not.toContain('CLI must not be imported');
	}
});

test('installed entry refuses missing, mismatched and stale CLI bundles before importing code', async () => {
	const app = join(root, 'bundle-refusals/app');
	await installEntry(app);
	const manifest = join(app, 'dist/team/cli-build.json');
	const bundle = join(app, 'dist/team/cli.mjs');
	const code = "console.log('bundle ran');";
	await writeBundle(app, code);
	const goodManifest = await readFile(manifest, 'utf8');
	const accepted = await invokeInstalledEntry(app);
	expect(accepted.stdout.trim()).toBe('bundle ran');
	expect({ exit: accepted.exit, stderr: accepted.stderr }).toEqual({ exit: 0, stderr: '' });
	await rm(bundle);
	const missing = await invokeInstalledEntry(app);
	expect({ exit: missing.exit, stdout: missing.stdout }).toEqual({ exit: 1, stdout: '' });
	expect(missing.stderr).toContain('Reinstall Summon');
	await writeFile(bundle, code + cliBuildStamp('abcdefghij'));
	const mismatched = await invokeInstalledEntry(app);
	expect({ exit: mismatched.exit, stdout: mismatched.stdout }).toEqual({ exit: 1, stdout: '' });
	expect(mismatched.stderr).toContain('CLI bundle does not match');
	await writeBundle(app, code);
	await writeFile(manifest, goodManifest.replace('1234567890', '0234567890'));
	const stale = await invokeInstalledEntry(app);
	expect({ exit: stale.exit, stdout: stale.stdout }).toEqual({ exit: 1, stdout: '' });
	expect(stale.stderr).toContain('CLI bundle does not match');
});

test('linked checkouts use only a bundle built from their current source', async () => {
	const checkout = join(root, 'linked checkout/app');
	await installEntry(checkout);
	await mkdir(join(checkout, '.git'));
	await writeFile(join(checkout, 'src/cli.ts'), "console.log('checkout source');");
	const first = await invokeInstalledEntry(checkout);
	expect({ exit: first.exit, stdout: first.stdout.trim(), stderr: first.stderr }).toEqual({
		exit: 0,
		stdout: 'checkout source',
		stderr: '',
	});

	const worktree = join(root, 'linked worktree/app');
	await installEntry(worktree);
	await writeFile(join(worktree, '.git'), 'gitdir: synthetic-worktree\n');
	await writeFile(join(worktree, 'src/cli.ts'), "console.log('original worktree source');");
	await writeBundle(worktree, "console.log('matching bundle');");
	const built = await invokeInstalledEntry(worktree);
	expect({ exit: built.exit, stdout: built.stdout.trim(), stderr: built.stderr }).toEqual({
		exit: 0,
		stdout: 'matching bundle',
		stderr: '',
	});
	await writeFile(join(worktree, 'src/cli.ts'), "console.log('current worktree source');");
	const changed = await invokeInstalledEntry(worktree);
	expect({ exit: changed.exit, stdout: changed.stdout.trim(), stderr: changed.stderr }).toEqual({
		exit: 0,
		stdout: 'current worktree source',
		stderr: '',
	});
});

test('a real installed CLI bundle resolves templates and accepts Codex child reentry', async () => {
	const app = join(root, 'bundle-templates/app');
	await installEntry(app);
	await mkdir(join(app, 'templates'));
	for (const name of ['AGENTS.md.template', 'JOIN TEAM.md.template'])
		await copyFile(
			resolve(import.meta.dir, '../templates', name),
			join(app, 'templates', name),
		);
	const options = teamBuildOptions(cliBuildEntry);
	delete options.outdir;
	const result = await Bun.build(options);
	expect(result.success).toBe(true);
	const output = result.outputs[0];
	if (!output) throw new Error('Missing CLI build output.');
	await writeBundle(app, await output.text());
	const store = join(app, 'disposable store');
	const child = Bun.spawn(
		[process.execPath, join(app, 'scripts/installed-launch.ts'), '--help'],
		{
			cwd: app,
			env: {
				...process.env,
				SUMMON_HOME: store,
				SUMMON_TEAMS_HOME: '',
				SUMMON_AGENT: '',
				SUMMON_NONCE: '',
			},
			stdin: 'ignore',
			stdout: 'pipe',
			stderr: 'pipe',
			windowsHide: true,
		},
	);
	const [exit, stdout, stderr] = await Promise.all([
		child.exited,
		new Response(child.stdout).text(),
		new Response(child.stderr).text(),
	]);
	expect({ exit, stderr }).toEqual({ exit: 0, stderr: '' });
	expect(stdout).toContain('summon');
	expect(await readFile(join(store, 'AGENTS.md'), 'utf8')).toEqual(
		await readFile(join(app, 'templates/AGENTS.md.template'), 'utf8'),
	);
	const runtime = join(store, 'runtime/fixture');
	await mkdir(runtime, { recursive: true });
	await writeFile(
		join(store, 'fixture.json'),
		JSON.stringify(newRecord('fixture', app, 'codex')),
	);
	await writeFile(
		join(runtime, 'activity.json'),
		JSON.stringify({
			nonce: 'fixture-launch',
			state: 'idle',
			workingOn: '',
			updatedAt: new Date().toISOString(),
		}),
	);
	const binding = Bun.spawn(
		[process.execPath, join(app, 'scripts/installed-launch.ts'), '__mail-bind'],
		{
			cwd: app,
			env: {
				...process.env,
				SUMMON_HOME: store,
				SUMMON_TEAMS_HOME: '',
				SUMMON_AGENT: 'fixture',
				SUMMON_NONCE: 'fixture-launch',
				CODEX_HOME: join(app, 'disposable codex profile'),
			},
			stdin: new Blob([
				JSON.stringify({
					hook_event_name: 'SessionStart',
					source: 'startup',
					session_id: 'thread-packaged-test',
				}),
			]),
			stdout: 'pipe',
			stderr: 'pipe',
			windowsHide: true,
		},
	);
	const [bindingExit, bindingError] = await Promise.all([
		binding.exited,
		new Response(binding.stderr).text(),
	]);
	expect({ exit: bindingExit, stderr: bindingError }).toEqual({ exit: 0, stderr: '' });
	expect(await readFile(join(runtime, 'fixture-launch.binding'), 'utf8')).toBe(
		'thread-packaged-test',
	);
});
