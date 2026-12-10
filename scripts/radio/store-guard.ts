// The write child's proof of where it is (live-steps plan r3, section 3b). store-write.ts runs
// this before it imports any Summon writer: a set SUMMON_HOME and an absent SUMMON_AGENT are not
// enough on their own. Every check reads; nothing here writes. A failure throws GuardError, and the
// child exits 2 with nothing written.
import { lstat, readdir, realpath } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';

import { sameStoragePath, storageRoot, teamsBaseRoot } from '../../src/storage-root.ts';

export const STORE_FOLDER = 'team-simulated';
const RUN_PREFIX = 'summon-radio-';
/** The folders Summon's Room and Board writers and the communication gate use under the store. */
const WRITER_FOLDERS = [
	'room',
	join('room', 'archive'),
	'board',
	join('board', 'history'),
	'integrations',
] as const;

export class GuardError extends Error {}

function refuse(reason: string): never {
	throw new GuardError(`store-write refused: ${reason}`);
}

/** True when `child` is `parent` or inside it, compared as the platform compares paths. */
export function inside(parent: string, child: string): boolean {
	const path = relative(resolve(parent), resolve(child));
	return path === '' || (!path.startsWith('..') && !isAbsolute(path));
}

async function info(path: string) {
	return lstat(path).catch(() => undefined);
}

/**
 * Every entry under the store, relative and sorted: a folder ends in the separator, and a file
 * carries its size and modification time, so a changed file shows. Any link or junction at any
 * depth is refused.
 */
export async function walkStore(store: string): Promise<string[]> {
	const paths: string[] = [];
	async function walk(folder: string): Promise<void> {
		for (const name of await readdir(folder)) {
			const path = join(folder, name);
			const entry = await lstat(path);
			const rel = relative(store, path);
			if (entry.isSymbolicLink()) refuse(`${rel} is a link or junction.`);
			if (entry.isDirectory()) {
				paths.push(rel + sep);
				await walk(path);
			} else paths.push(`${rel} ${String(entry.size)} ${String(entry.mtimeMs)}`);
		}
	}
	await walk(store);
	return paths.sort();
}

/** The real path of `path`, or of its nearest existing parent with the rest appended. */
async function nearestReal(path: string): Promise<string> {
	const missing: string[] = [];
	let current = path;
	for (;;) {
		const real = await realpath(current).catch(() => undefined);
		if (real) return join(real, ...missing.reverse());
		const parent = dirname(current);
		if (parent === current) return path;
		missing.push(basename(current));
		current = parent;
	}
}

function summonKeys(env: Readonly<Record<string, string | undefined>>): string[] {
	return Object.keys(env).filter((key) => key.toUpperCase().startsWith('SUMMON_'));
}

interface GuardOptions {
	runRoot: string;
	store: string;
	/** A move passes the communication gate, which may reach the network if integrations exist. */
	move: boolean;
	env?: Readonly<Record<string, string | undefined>>;
}

/** Throw GuardError unless this process is in the run's fixture store under its canary home. */
export async function guardStore(options: GuardOptions): Promise<string> {
	const { runRoot, store, move, env = process.env } = options;
	if (!sameStoragePath(store, join(runRoot, STORE_FOLDER)))
		refuse(`--store must be exactly <run-root>/${STORE_FOLDER}.`);
	const rootInfo = await info(runRoot);
	if (!rootInfo?.isDirectory() || rootInfo.isSymbolicLink())
		refuse('the run root is missing, or a link or junction.');
	const realRoot = await realpath(runRoot);
	if (!sameStoragePath(dirname(realRoot), await realpath(tmpdir())))
		refuse('the run root is not directly inside the OS temp folder.');
	if (!basename(realRoot).startsWith(RUN_PREFIX))
		refuse(`the run root's name does not start with ${RUN_PREFIX}.`);
	const storeInfo = await info(store);
	if (!storeInfo?.isDirectory() || storeInfo.isSymbolicLink())
		refuse('the store is missing, or a link or junction.');
	const realStore = await realpath(store);
	if (!sameStoragePath(realStore, join(realRoot, STORE_FOLDER)))
		refuse('the store does not resolve to <run-root>/team-simulated.');
	// Links first: a junction at room/ would otherwise show as a store with no events.json.
	await walkStore(store);
	for (const folder of WRITER_FOLDERS)
		if (!inside(realStore, await nearestReal(join(store, folder))))
			refuse(`${folder} resolves outside the store.`);
	for (const file of [join('room', 'events.json'), join('board', 'state.json')])
		if (!(await info(join(store, file)))?.isFile())
			refuse(`the store has no ${file}; it is not a store the player made.`);
	const keys = summonKeys(env);
	const [key] = keys;
	if (keys.length !== 1 || key?.toUpperCase() !== 'SUMMON_HOME')
		refuse(
			`the only SUMMON_* variable must be SUMMON_HOME, not: ${keys.join(', ') || 'none'}.`,
		);
	const home = env[key] ?? '';
	if (!sameStoragePath(home, store) || !sameStoragePath(await nearestReal(home), realStore))
		refuse('SUMMON_HOME does not name the store.');
	if (!sameStoragePath(storageRoot(), store)) refuse('storageRoot() is not the store.');
	const canary = join(runRoot, 'home');
	if (
		!sameStoragePath(homedir(), canary) ||
		!sameStoragePath(teamsBaseRoot(), join(canary, '.summon'))
	)
		refuse("the home is not the run's canary home.");
	if (inside(teamsBaseRoot(), store)) refuse('the store is under the teams base.');
	if (move) {
		const integrations = join(store, 'integrations');
		if ((await info(integrations)) && (await readdir(integrations)).length)
			refuse('a move needs integrations/ absent or empty: the gate could reach the network.');
	}
	return realStore;
}
