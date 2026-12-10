// Summon Radio's stand-in provider (stand-in plan r4, 3a). The player compiles this once per run
// into <run root>/bin and copies it as claude.exe and codex.exe; the window's PATH holds nothing
// else a provider name could resolve to. It is never distributed and goes with the run root.
//
// It proves where it is before anything else, answers --version, and for a session launch checks
// the store, the seat and the launch nonce, then reports the seat's status once through Summon's
// own `--status` and idles. It writes nothing itself and never starts a provider. Exit 2: refused.
import { readFile, realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join } from 'node:path';

import { sameStoragePath } from '../../src/storage-root.ts';
import { CONFIG_FILE, type StandInConfig } from './stand-in-config.ts';
import { GuardError, guardStore, STORE_FOLDER } from './store-guard.ts';

class Refusal extends Error {}

function refuse(reason: string): never {
	throw new Refusal(`Summon Radio stand-in refused: ${reason}`);
}

/** The run root this exe sits in, after the placement checks: <run root>/bin/<name>.exe. */
async function placement(exe: string): Promise<{ name: string; runRoot: string }> {
	const name = basename(exe)
		.replace(/\.exe$/i, '')
		.toLowerCase();
	if (name !== 'claude' && name !== 'codex') refuse(`it runs as "${name}".`);
	const bin = dirname(exe);
	if (basename(bin) !== 'bin') refuse("its exe is not in the run root's bin folder.");
	const runRoot = dirname(bin);
	const real = await realpath(runRoot);
	if (!sameStoragePath(dirname(real), await realpath(tmpdir())))
		refuse('its run root is not directly inside the OS temp folder.');
	if (!basename(real).startsWith('summon-radio-')) refuse('its run root is not a Radio run.');
	return { name, runRoot };
}

/** True when the arguments are the launch shape session.ts builds for this provider. */
function isSessionLaunch(name: string, args: readonly string[]): boolean {
	if (name === 'claude') return args[0] === '--session-id' || args[0] === '--resume';
	return args[0] === '-C' || (args[0] === 'resume' && args[1] === '-C');
}

async function config(runRoot: string): Promise<StandInConfig> {
	const value = JSON.parse(await readFile(join(runRoot, 'bin', CONFIG_FILE), 'utf8')) as unknown;
	const { bun, cli, statuses } = (value ?? {}) as Partial<StandInConfig>;
	if (typeof bun !== 'string' || !isAbsolute(bun) || typeof cli !== 'string' || !isAbsolute(cli))
		refuse(`${CONFIG_FILE} does not name bun and Summon's cli by absolute path.`);
	if (basename(cli) !== 'cli.ts') refuse(`${CONFIG_FILE} names ${cli}, not Summon's cli.ts.`);
	if (!statuses || typeof statuses !== 'object') refuse(`${CONFIG_FILE} has no statuses.`);
	return { bun, cli, statuses };
}

/** The seat this launch is for, after the store, roster, provider and nonce checks. */
async function seatOf(name: string, runRoot: string): Promise<string> {
	const store = join(runRoot, STORE_FOLDER);
	// Other seats are live while this one launches, so the walk takes the roster (Roger #92524).
	await guardStore({ runRoot, store, move: false, seat: true, liveSeats: true });
	const slug = process.env.SUMMON_AGENT ?? '';
	if (!/^[a-z][a-z0-9_-]{0,31}$/.test(slug)) refuse(`SUMMON_AGENT "${slug}" is not a seat.`);
	const record = JSON.parse(
		await readFile(join(store, `${slug}.json`), 'utf8').catch(() =>
			refuse(`"${slug}" is not in the store's roster.`),
		),
	) as { provider?: unknown };
	if (record.provider !== name) refuse(`"${slug}" is not a ${name} seat.`);
	const activity = JSON.parse(
		await readFile(join(store, 'runtime', slug, 'activity.json'), 'utf8').catch(() =>
			refuse(`"${slug}" has no activity record for this launch.`),
		),
	) as { nonce?: unknown };
	if (!process.env.SUMMON_NONCE || activity.nonce !== process.env.SUMMON_NONCE)
		refuse("SUMMON_NONCE is not this seat's launch.");
	return slug;
}

async function report(settings: StandInConfig, slug: string): Promise<void> {
	const status = settings.statuses[slug] ?? 'Ready';
	const child = Bun.spawn([settings.bun, settings.cli, '--status', 'idle', status], {
		env: process.env,
		stdout: 'pipe',
		stderr: 'pipe',
	});
	const [code, stderr] = await Promise.all([child.exited, new Response(child.stderr).text()]);
	if (code !== 0) throw new Error(`summon --status failed (exit ${String(code)}): ${stderr}`);
}

/** Hold the session open: raw stdin, so a typed Room notice is neither echoed nor kept. */
function idle(): void {
	if (process.stdin.isTTY) process.stdin.setRawMode(true);
	process.stdin.on('data', () => undefined);
	process.stdin.resume();
}

async function main(): Promise<void> {
	const args = process.argv.slice(2);
	const { name, runRoot } = await placement(process.execPath);
	if (args.length === 1 && args[0] === '--version') {
		console.log(`${name} stand-in (Summon Radio)`);
		return;
	}
	if (!isSessionLaunch(name, args)) refuse(`it does not run "${args.join(' ')}".`);
	const settings = await config(runRoot);
	const slug = await seatOf(name, runRoot);
	await report(settings, slug);
	idle();
}

try {
	await main();
} catch (error: unknown) {
	console.error(error instanceof Error ? error.message : String(error));
	process.exit(error instanceof Refusal || error instanceof GuardError ? 2 : 1);
}
