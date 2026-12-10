// The stand-in sessions' launch boundary (stand-in plan r4, 3c). The player builds the stand-ins
// into <run root>/bin, gives the window a PATH built from scratch, points the provider folders at
// empty folders under the canary home, and checks with Summon's own resolveExecutable, before the
// window opens and before each seat starts, that every provider name resolves to a stand-in or to
// nothing. Nothing here changes this process's environment.
import { createHash } from 'node:crypto';
import { copyFile, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

import { resolveExecutable } from '../../src/executable.ts';
import { sameStoragePath } from '../../src/storage-root.ts';
import { STAND_IN_PROVIDERS } from './script.ts';
import { CONFIG_FILE, type StandInConfig } from './stand-in-config.ts';
import { root } from './window.ts';

const PROVIDER_NAMES = ['claude', 'codex', 'grok', 'kilo'] as const;
type Env = Record<string, string>;

export interface StandIns {
	bin: string;
	/** The sha256 of each stand-in exe (all copies of one build) and of its config. */
	sha256: string;
	configSha256: string;
}

async function sha256(path: string): Promise<string> {
	return createHash('sha256')
		.update(await readFile(path))
		.digest('hex');
}

/** Compile the stand-in once into <run root>/bin and copy it as each stand-in provider's exe. */
export async function buildStandIns(
	runRoot: string,
	statuses: Record<string, string>,
): Promise<StandIns> {
	const bin = join(runRoot, 'bin');
	await mkdir(bin);
	const built = join(bin, 'stand-in.exe');
	const compile = Bun.spawn(
		[process.execPath, 'build', '--compile', join(import.meta.dir, 'stand-in.ts')].concat([
			'--outfile',
			built,
		]),
		{ cwd: root, stdout: 'pipe', stderr: 'pipe' },
	);
	const [code, stderr] = await Promise.all([compile.exited, new Response(compile.stderr).text()]);
	if (code !== 0)
		throw new Error(`The stand-in did not compile (exit ${String(code)}): ${stderr}`);
	const sum = await sha256(built);
	for (const name of STAND_IN_PROVIDERS) await copyFile(built, join(bin, `${name}.exe`));
	await rm(built);
	const config: StandInConfig = {
		bun: process.execPath,
		cli: join(root, 'src', 'cli.ts'),
		statuses,
	};
	await writeFile(join(bin, CONFIG_FILE), JSON.stringify(config), { flag: 'wx' });
	return { bin, sha256: sum, configSha256: await sha256(join(bin, CONFIG_FILE)) };
}

/** True when a folder is, or is inside, a WindowsApps folder (Store aliases for other tools). */
function windowsApps(folder: string): boolean {
	return folder.split(/[\\/]/).some((part) => part.toLowerCase() === 'windowsapps');
}

/**
 * The window's PATH: the stand-ins, the folders of the two tools Summon resolves by name (pwsh and
 * git, from this process's environment), then Windows' own folders. Nothing else is on it, so no
 * real provider can be a fallback; the launch check's shadow pass proves it.
 */
export function windowPath(bin: string, source: NodeJS.ProcessEnv = process.env): string[] {
	const folders = [bin];
	for (const tool of ['pwsh', 'git']) {
		const found = resolveExecutable(tool, source);
		if (!found) throw new Error(`${tool} was not found; the window needs it.`);
		if (windowsApps(found))
			throw new Error(`${tool} resolves under WindowsApps (${found}); refusing that folder.`);
		folders.push(dirname(found));
	}
	const system = Object.entries(source).find(([key]) => key.toUpperCase() === 'SYSTEMROOT')?.[1];
	if (!system) throw new Error('SystemRoot is not set.');
	folders.push(join(system, 'System32'), system, join(system, 'System32', 'Wbem'));
	return folders.filter(
		(folder, index) => folders.findIndex((other) => sameStoragePath(other, folder)) === index,
	);
}

/** Variables that name a provider's real configuration, dropped whatever their spelling. */
function providerVariable(name: string): boolean {
	const upper = name.toUpperCase();
	return (
		['PATH', 'CLAUDE_CONFIG_DIR', 'CODEX_HOME', 'GROK_HOME'].includes(upper) ||
		upper.startsWith('KILO_')
	);
}

/** The window's environment for a stand-in run, from its canary environment. */
export async function standInEnv(
	base: Readonly<Env>,
	runRoot: string,
	path: string[],
): Promise<Env> {
	const home = join(runRoot, 'home');
	const claude = join(home, '.claude');
	const codex = join(home, '.codex');
	await mkdir(claude);
	await mkdir(codex);
	const env: Env = {};
	for (const [key, value] of Object.entries(base)) if (!providerVariable(key)) env[key] = value;
	return { ...env, PATH: path.join(';'), CLAUDE_CONFIG_DIR: claude, CODEX_HOME: codex };
}

/**
 * Stop unless, under `env`, claude and codex resolve to exactly this run's stand-ins with the built
 * hash, grok and kilo resolve to nothing, the config is unchanged, and with the stand-ins' folder
 * taken off the PATH no provider name resolves at all (the shadow check, Roger #92257).
 */
export async function launchCheck(env: Readonly<Env>, standIns: StandIns): Promise<void> {
	for (const name of PROVIDER_NAMES) {
		const found = resolveExecutable(name, env);
		const stand = (STAND_IN_PROVIDERS as readonly string[]).includes(name);
		if (!stand && found) throw new Error(`${name} resolves to ${found}; it must not resolve.`);
		if (!stand) continue;
		if (!found || !sameStoragePath(found, join(standIns.bin, `${name}.exe`)))
			throw new Error(`${name} resolves to ${found ?? 'nothing'}, not this run's stand-in.`);
		if ((await sha256(found)) !== standIns.sha256)
			throw new Error(`${found} is not the stand-in this run built.`);
	}
	if ((await sha256(join(standIns.bin, CONFIG_FILE))) !== standIns.configSha256)
		throw new Error(`The stand-ins' ${CONFIG_FILE} changed.`);
	const rest = (env.PATH ?? '')
		.split(';')
		.filter((folder) => !sameStoragePath(folder, standIns.bin));
	const shadowEnv = { ...env, PATH: rest.join(';') };
	for (const name of PROVIDER_NAMES) {
		const behind = resolveExecutable(name, shadowEnv);
		if (behind) throw new Error(`${name} also resolves to ${behind} behind the stand-in.`);
	}
}
