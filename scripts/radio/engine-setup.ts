// Seeds the fabricated team for one Summon Radio run (plan r9 section 2). It never changes this
// process's environment and never calls an identity-checked writer: the store is written as
// fixture files, only under a new folder in the OS temp folder, and every name is checked against
// the registered teams first. Real team folders are only listed, never opened.
import { lstat, mkdir, mkdtemp, readdir, realpath, stat, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';

import type { Sessions, StoreSpec } from './script.ts';

import { sameStoragePath, teamsBaseRoot } from '../../src/storage-root.ts';
import { slugFor } from '../../src/store.ts';
import { buildStoreFiles, type StoreFiles } from './fixtures.ts';
import { inside, nearestReal, STORE_FOLDER } from './store-guard.ts';

export { STORE_FOLDER };

export async function makeRadioTempFolder(prefix: string): Promise<string> {
	const temp = resolve(tmpdir());
	if (process.platform === 'win32') {
		for (let path = temp; dirname(path) !== path; path = dirname(path))
			if ((await lstat(path)).isSymbolicLink())
				throw new Error(
					'The Windows temporary directory may not use a junction or symbolic link.',
				);
	}
	return mkdtemp(join(await realpath(temp), prefix));
}
// Shown in the seat header and Maintenance, so it is fictional: the real temp path carries the
// local user name. A hibernated seat never starts, so the folder is never used.
const SEAT_FOLDER = '/projects/task-app';
/**
 * A stand-in seat really starts, and its PTY, its session host and the provider's -C all use the
 * seat folder, so it must exist: a new folder inside the run root (stand-in plan r4, 3d). Its path
 * carries the local user name, so the player fails a run whose window text shows the run root.
 */
export function standInSeatFolder(store: string): string {
	return join(dirname(resolve(store)), 'projects', 'task-app');
}

/** The configured teams base (SUMMON_TEAMS_HOME or ~/.summon) and the default, once each. */
export function captureBases(): string[] {
	const bases = [teamsBaseRoot(), resolve(join(homedir(), '.summon'))];
	return bases.filter(
		(base, index) => bases.findIndex((other) => sameStoragePath(other, base)) === index,
	);
}

/**
 * List a folder, failing closed (plan r10 section 1): only an absent base reads as empty. Any
 * other error, and any error on a team folder, stops the run with the path and its code.
 */
async function entries(
	path: string,
	kind: 'base' | 'team',
): Promise<{ name: string; directory: boolean }[]> {
	try {
		return (await readdir(path, { withFileTypes: true })).map((entry) => ({
			name: entry.name,
			directory: entry.isDirectory(),
		}));
	} catch (error: unknown) {
		const code = error instanceof Error && 'code' in error ? String(error.code) : 'unknown';
		if (kind === 'base' && code === 'ENOENT') return [];
		throw new Error(
			`Cannot list the ${kind} folder ${path} (${code}); stopping before any write.`,
			{ cause: error },
		);
	}
}

function recordSlug(file: string): string | undefined {
	if (!file.endsWith('.json')) return undefined;
	const stem = file.slice(0, -5);
	try {
		return slugFor(stem) === stem ? stem : undefined;
	} catch {
		return undefined;
	}
}

/** Names registered in any team under the bases. Only directory listings are read. */
export async function registeredNames(bases: readonly string[]): Promise<Set<string>> {
	const names = new Set<string>();
	for (const base of bases)
		for (const team of await entries(base, 'base')) {
			if (!team.directory) continue;
			for (const file of await entries(join(base, team.name), 'team')) {
				const slug = file.directory ? undefined : recordSlug(file.name);
				if (slug) names.add(slug);
			}
		}
	return names;
}

/**
 * A names-only picture of the bases: each team folder and the record files in it. A run that
 * wrote a record into a real team would change it. Live teams change their file contents all the
 * time, so contents and times are deliberately not compared.
 */
export async function baseNames(bases: readonly string[]): Promise<string> {
	const lines: string[] = [];
	for (const base of bases)
		for (const team of await entries(base, 'base')) {
			lines.push(join(base, team.name));
			if (!team.directory) continue;
			for (const file of await entries(join(base, team.name), 'team'))
				if (recordSlug(file.name)) lines.push(join(base, team.name, file.name));
		}
	return lines.sort().join('\n');
}

/** Refuse anything but a new folder named team-task-mackerel in the OS temp folder, outside every base. */
export async function assertFabricatedStore(
	store: string,
	bases: readonly string[],
): Promise<void> {
	const path = resolve(store);
	if (basename(path) !== STORE_FOLDER)
		throw new Error(`The fabricated store must be a folder named ${STORE_FOLDER}.`);
	const tempRoot = await realpath(tmpdir());
	const realStore = await nearestReal(path);
	if (!inside(tempRoot, dirname(realStore)) || sameStoragePath(tempRoot, realStore))
		throw new Error('The fabricated store must be inside the OS temp folder.');
	for (const base of bases) {
		const realBase = await nearestReal(base);
		if (inside(realBase, realStore) || inside(realStore, realBase))
			throw new Error(`The fabricated store may not be inside or contain ${base}.`);
		for (const team of await entries(base, 'base'))
			if (team.directory && sameStoragePath(join(base, team.name), path))
				throw new Error('The fabricated store resolves to a registered team folder.');
	}
	const existing = await stat(path).catch(() => undefined);
	if (existing) throw new Error('The fabricated store folder must not exist yet.');
}

/** Write each file under the store, checking every target resolves inside it first. */
async function writeStore(store: string, files: StoreFiles['files']): Promise<void> {
	for (const file of files) {
		const target = resolve(store, file.path);
		if (!inside(store, target) || sameStoragePath(store, target))
			throw new Error(`Refusing to write outside the fabricated store: ${file.path}`);
	}
	await mkdir(store);
	for (const file of files) {
		const target = resolve(store, file.path);
		await mkdir(dirname(target), { recursive: true });
		await writeFile(target, file.text, { flag: 'wx' });
	}
}

/** Check, build and write the fabricated store. The caller removes it after the run. */
export async function setupStore(
	spec: StoreSpec,
	store: string,
	bases: readonly string[] = captureBases(),
	sessions: Sessions = 'hibernated',
): Promise<StoreFiles> {
	await assertFabricatedStore(store, bases);
	const folder = sessions === 'stand-in' ? standInSeatFolder(store) : SEAT_FOLDER;
	const names = await registeredNames(bases);
	const built = buildStoreFiles(spec, folder, names, Date.now(), sessions);
	await writeStore(resolve(store), built.files);
	if (sessions === 'stand-in') await mkdir(folder, { recursive: true });
	return built;
}
