// Launches the built Team Window through the fixed launcher against a fabricated store and
// connects to its page (plan r9 section 4, r4 constraint 6). The window's environment carries no
// SUMMON_* variable, exactly as in the spike, and its home is the run's canary (plan r10); the
// store is named by main.mjs's own arguments.
import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { assertContained, canaryChildEnv, type ResolvedPaths } from './canary.ts';
import { Cdp, type Frame } from './cdp.ts';

export const root = join(import.meta.dir, '..', '..');
const STOP_WAIT_MS = 10_000;

export interface Launched {
	child: Bun.Subprocess;
	cdp: Cdp;
	/** The window's exact environment, which each seat start's launch check reuses. */
	env: Record<string, string>;
	launcherSha256: string;
	resolved: ResolvedPaths;
}

export async function waitFor<T>(
	label: string,
	ms: number,
	probe: () => Promise<T | null>,
): Promise<T> {
	const deadline = Date.now() + ms;
	for (;;) {
		const value = await probe();
		if (value !== null) return value;
		if (Date.now() > deadline) throw new Error(`Timed out waiting for ${label}.`);
		await Bun.sleep(100);
	}
}

export async function electronPath(): Promise<string> {
	const folder = join(root, 'node_modules', 'electron');
	const relativePath = (await readFile(join(folder, 'path.txt'), 'utf8')).trim();
	return join(folder, 'dist', relativePath);
}

export function mainPath(): string {
	return join(root, 'dist', 'team', 'main.mjs');
}

/** Bundle the TypeScript launcher to JavaScript in the run's temp folder; return its path and hash. */
async function bundleLauncher(temp: string): Promise<{ path: string; sha256: string }> {
	const built = await Bun.build({
		entrypoints: [join(import.meta.dir, 'launch-team.ts')],
		target: 'node',
		format: 'esm',
		external: ['electron'],
	});
	const output = built.outputs[0];
	if (!built.success || !output) throw new Error('The launcher did not bundle.');
	const text = await output.text();
	const path = join(temp, 'launch-team.mjs');
	await writeFile(path, text, { flag: 'wx' });
	return { path, sha256: createHash('sha256').update(text).digest('hex') };
}

// Run by the same Electron binary in Node mode, with the window's exact environment. It repeats
// teamsBaseRoot() (src/storage-root.ts:9), which the window falls back to in standalone mode.
const PROBE = [
	"const os = require('node:os'); const path = require('node:path');",
	'const home = os.homedir();',
	"const teamsBase = path.resolve(process.env.SUMMON_TEAMS_HOME || path.join(home, '.summon'));",
	'console.log(JSON.stringify({ home, teamsBase }));',
].join(' ');

/** Where the window's Electron, under `env`, resolves its home and teams base. */
async function probeWindowPaths(env: Record<string, string>): Promise<ResolvedPaths> {
	const child = Bun.spawn([await electronPath(), '-e', PROBE], {
		env: { ...env, ELECTRON_RUN_AS_NODE: '1' },
		stdout: 'pipe',
		stderr: 'pipe',
	});
	const [code, stdout] = await Promise.all([child.exited, new Response(child.stdout).text()]);
	if (code !== 0) throw new Error(`The window path probe failed (exit ${String(code)}).`);
	return JSON.parse(stdout) as ResolvedPaths;
}

/**
 * The text a failure is reported by. An AggregateError (a failed launch whose stop also failed)
 * gives its own message, then each inner error's, so the launch's real cause is never dropped.
 */
export function failureMessage(error: unknown): string | null {
	if (error === undefined) return null;
	if (error instanceof AggregateError)
		return [error.message, ...error.errors.map((inner: unknown) => failureMessage(inner))].join(
			'; ',
		);
	if (error instanceof Error) return error.message;
	return typeof error === 'string' ? error : 'A non-Error failure was thrown.';
}

/**
 * End the window and everything it started. On Windows, killing Electron's main process leaves its
 * children running: a provider `--version` check the window starts outlived it and wrote into the
 * canary after the temp folder was removed. So the whole tree goes, while its parent still links it.
 * The wait is bounded, and a tree whose end cannot be confirmed is an error, so the run fails rather
 * than hanging or passing with a process still loose.
 */
export async function stopTree(child: Bun.Subprocess): Promise<void> {
	let unconfirmed: string | null = null;
	if (process.platform !== 'win32') child.kill();
	else if (child.exitCode !== null)
		unconfirmed = 'the window had already exited, so its child processes could not be found';
	else {
		// taskkill is bounded too, so the whole stop takes at most twice STOP_WAIT_MS.
		const taskkill = Bun.spawnSync(['taskkill', '/pid', String(child.pid), '/T', '/F'], {
			stdout: 'ignore',
			stderr: 'ignore',
			timeout: STOP_WAIT_MS,
		});
		if (taskkill.exitedDueToTimeout === true || taskkill.exitCode !== 0) {
			// The main process at least must go, or the wait below always times out.
			child.kill();
			const outcome =
				taskkill.exitedDueToTimeout === true
					? `did not finish within ${String(STOP_WAIT_MS / 1000)} s`
					: `exited ${String(taskkill.exitCode)}`;
			unconfirmed = `taskkill ${outcome}, so the window's child processes may still be running`;
		}
	}
	const exited = await Promise.race([
		child.exited.then(() => true),
		Bun.sleep(STOP_WAIT_MS).then(() => false),
	]);
	if (!exited)
		throw new Error(
			`The window (pid ${String(child.pid)}) did not exit within ${String(STOP_WAIT_MS / 1000)} s of being stopped.`,
		);
	if (unconfirmed) throw new Error(`The window was stopped, but ${unconfirmed}.`);
}

/**
 * Launch the window. `prepare`, for a stand-in script, turns the canary environment into the
 * stand-in one and runs the launch check on it before anything starts (stand-in plan r4, 3c).
 */
export async function launchWindow(
	temp: string,
	store: string,
	home: string,
	logs: string,
	onFrame: (frame: Frame) => void,
	prepare?: (env: Record<string, string>) => Promise<Record<string, string>>,
): Promise<Launched> {
	const env = prepare ? await prepare(canaryChildEnv(home)) : canaryChildEnv(home);
	const resolved = await probeWindowPaths(env);
	assertContained('The window', resolved, home);
	const launcher = await bundleLauncher(temp);
	const receipt = join(temp, 'receipt.json');
	const child = Bun.spawn({
		cmd: [
			await electronPath(),
			launcher.path,
			mainPath(),
			store,
			process.execPath,
			join(root, 'src', 'cli.ts'),
			'--standalone-store',
			receipt,
		],
		env,
		stdout: Bun.file(join(logs, 'electron.log')),
		stderr: Bun.file(join(logs, 'electron-stderr.log')),
	});
	try {
		await waitFor('the window ready receipt', 30_000, async () =>
			(await Bun.file(receipt).exists()) ? true : null,
		);
		const portFile = join(store, 'runtime', 'team-window', 'DevToolsActivePort');
		const port = await waitFor('DevToolsActivePort', 15_000, async () =>
			(await Bun.file(portFile).exists())
				? ((await Bun.file(portFile).text()).split('\n')[0] ?? null)
				: null,
		);
		const list = (await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()) as {
			type: string;
			webSocketDebuggerUrl: string;
		}[];
		const page = list.find((target) => target.type === 'page');
		if (!page) throw new Error('The Team Window has no page target.');
		const cdp = await Cdp.connect(page.webSocketDebuggerUrl, onFrame);
		return { child, cdp, env, launcherSha256: launcher.sha256, resolved };
	} catch (error: unknown) {
		// The launch failure is the cause to report; a failed stop is added to it, not put in its place.
		await stopTree(child).catch((stopError: unknown) => {
			throw new AggregateError(
				[error, stopError],
				'The launch failed and the window did not stop cleanly.',
			);
		});
		throw error;
	}
}
