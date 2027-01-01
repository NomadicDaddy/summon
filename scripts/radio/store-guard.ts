// The write child's proof of where it is (live-steps plan r3, section 3b). store-write.ts runs
// this before it imports any Summon writer: a set SUMMON_HOME and an absent SUMMON_AGENT are not
// enough on their own. Every check reads; nothing here writes. A failure throws GuardError, and the
// child exits 2 with nothing written.
import { lstat, readdir, realpath } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';

import { sameStoragePath, storageRoot, teamsBaseRoot } from '../../src/storage-root.ts';

export const STORE_FOLDER = 'team-task-mackerel';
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

function isGone(error: unknown): boolean {
	return error instanceof Error && 'code' in error && error.code === 'ENOENT';
}

/** The read's result, or undefined when its path no longer exists; any other error is thrown. */
async function unlessGone<T>(read: Promise<T>): Promise<T | undefined> {
	return read.catch((error: unknown) => {
		if (isGone(error)) return undefined;
		throw error;
	});
}

/**
 * The folders that live processes write throughout a take: each roster seat's `runtime/<seat>`,
 * where its session host keeps heartbeat, activity, turn and lock files (stand-in plan r4, 3f), and
 * the Team Window's `runtime/team-window`, which is also Electron's userData (src/desktop/main.ts)
 * and holds its mention cursor (plan r5.4). src/copied-store-rehearsal.ts skips that same folder
 * for the same reason. No seat can take its name: store.ts reserves `team-window`. A roster given,
 * even an empty one, means a live store, so the window's folder is live; no roster given means a
 * strict walk with none (Roger #92608).
 */
function liveFolders(roster: readonly string[] | undefined): string[] {
	if (!roster) return [];
	return [...roster.map((slug) => join('runtime', slug)), join('runtime', 'team-window')];
}

/** True when `path` (store-relative, or a walk entry) is a live folder or inside one. */
function inLiveFolder(path: string, roster: readonly string[] | undefined): boolean {
	return liveFolders(roster).some((folder) => `${path}${sep}`.startsWith(`${folder}${sep}`));
}

/** How often a walk of a live store starts over (Phillip's Yes #130263). */
const WALK_RESTARTS = 5;

/**
 * Every entry under the store, relative and sorted: a folder ends in the separator, and a file
 * carries its size and modification time, so a changed file shows. Any link or junction at any
 * depth is refused. Given the roster as `seats`, and in its live folders only, an entry removed
 * between its folder's listing and its own read is left out, and a folder removed before its own
 * listing reads as empty: seats drop lock files and Chromium churns its profile throughout a take,
 * and changes there are already exempt. Anywhere else, and in the default walk with no roster,
 * nothing is left out, and every error ends that walk (Roger #92518, #92608).
 *
 * Any session of a live store also makes short-lived lock files beside the files it changes, the
 * store's own folder included, and one that was gone before its read ended a stand-in at its start
 * (take of 2027-01-01). So with a roster the whole walk starts over when an entry is gone, at most
 * `WALK_RESTARTS` times, and then throws. No entry is passed over: what it returns is always one
 * complete walk.
 */
export async function walkStore(store: string, seats?: readonly string[]): Promise<string[]> {
	for (let restarts = seats ? WALK_RESTARTS : 0; ; restarts--) {
		try {
			return await walkOnce(store, seats);
		} catch (error: unknown) {
			if (restarts === 0 || !isGone(error)) throw error;
		}
	}
}

async function walkOnce(store: string, seats?: readonly string[]): Promise<string[]> {
	const paths: string[] = [];
	async function walk(folder: string): Promise<void> {
		const names = inLiveFolder(relative(store, folder), seats)
			? ((await unlessGone(readdir(folder))) ?? [])
			: await readdir(folder);
		for (const name of names) {
			const path = join(folder, name);
			const rel = relative(store, path);
			const entry = inLiveFolder(rel, seats)
				? await unlessGone(lstat(path))
				: await lstat(path);
			if (!entry) continue;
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

/**
 * The walk entries that break "integrations/ absent or empty", the rule the move guard applies:
 * anything inside the folder, or a file or other entry named `integrations` that isn't a folder.
 * The empty folder's own entry, which each seat's mail watcher creates, is not content
 * (plan r5.6; Morticia #92741, Roger #92743). Folder and file forms are walkStore's own.
 */
export function integrationsEntries(entries: readonly string[]): string[] {
	const folder = `integrations${sep}`;
	return entries.filter((entry) => {
		const path = entryPath(entry);
		return (path.startsWith(folder) && path !== folder) || path === 'integrations';
	});
}

/**
 * The path a walk entry names. A folder's entry is its path with `sep` added; any other entry adds
 * its size and mtime after spaces, and the mtime can be negative or fractional, so the last two
 * fields are dropped whatever they hold (Roger #92767).
 */
function entryPath(entry: string): string {
	return entry.endsWith(sep) ? entry : entry.split(' ').slice(0, -2).join(' ');
}

/**
 * The walk entries that changed across a write and are not the write's own: anything outside the
 * action's folder (`allowed`, or nothing for a read), except in a live folder (`liveFolders`). A
 * new top-level runtime file, a folder for a name not in the roster, and the window's other writes
 * (logs/, runtime-faults, settings/) still count; a link anywhere is refused by the walk itself.
 */
export function unexpectedChanges(
	before: readonly string[],
	after: readonly string[],
	allowed: string | null,
	roster: readonly string[],
): string[] {
	return [
		...after.filter((path) => !before.includes(path)),
		...before.filter((path) => !after.includes(path)),
	]
		.filter((path) => !allowed || !path.startsWith(`${allowed}${sep}`))
		.filter((path) => !inLiveFolder(path, roster));
}

/** The real path of `path`, or of its nearest existing parent with the rest appended. */
export async function nearestReal(path: string): Promise<string> {
	const missing: string[] = [];
	let current = path;
	for (;;) {
		const real = await unlessGone(realpath(current));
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

/**
 * The SUMMON_* variables a stand-in may see: the three the session host sets for every provider
 * (session.ts), the teams base the window's launch may carry (storage-launch.ts), and the Claude
 * turn bridge's two (claude-turn-bridge.ts). Anything else is refused.
 */
const SEAT_REQUIRED = ['SUMMON_HOME', 'SUMMON_AGENT', 'SUMMON_NONCE'];
const SEAT_OPTIONAL = ['SUMMON_TEAMS_HOME', 'SUMMON_CLAUDE_TURN_URL', 'SUMMON_CLAUDE_TURN_KEY'];

/** The refusal for this process's SUMMON_* variables, or undefined when they are the allowed set. */
function keysProblem(keys: readonly string[], seat: boolean): string | undefined {
	const names = keys.map((key) => key.toUpperCase());
	const list = keys.join(', ') || 'none';
	if (!seat)
		return names.length === 1 && names[0] === 'SUMMON_HOME'
			? undefined
			: `the only SUMMON_* variable must be SUMMON_HOME, not: ${list}.`;
	const missing = SEAT_REQUIRED.filter((name) => !names.includes(name));
	const extra = names.filter(
		(name) => !SEAT_REQUIRED.includes(name) && !SEAT_OPTIONAL.includes(name),
	);
	if (new Set(names).size !== names.length) return `a SUMMON_* variable is set twice: ${list}.`;
	if (missing.length) return `the seat's ${missing.join(', ')} is not set.`;
	return extra.length ? `unexpected SUMMON_* variables: ${extra.join(', ')}.` : undefined;
}

interface GuardOptions {
	runRoot: string;
	store: string;
	/** A move passes the communication gate, which may reach the network if integrations exist. */
	move: boolean;
	/** The stand-in: a seat's session, so its own identity variables are expected (plan r4, 3a). */
	seat?: boolean;
	/**
	 * Seats are live in this store, so the link walk forgives an entry that vanishes under a roster
	 * seat's runtime folder (walkStore). The roster is read only once the store is proved to be
	 * storageRoot() (Roger #92524).
	 */
	liveSeats?: boolean;
	env?: Readonly<Record<string, string | undefined>>;
}

/** Throw GuardError unless this process is in the run's fixture store under its canary home. */
export async function guardStore(options: GuardOptions): Promise<string> {
	const { runRoot, store, move, seat = false, liveSeats = false, env = process.env } = options;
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
		refuse('the store does not resolve to <run-root>/team-task-mackerel.');
	const keys = summonKeys(env);
	const problem = keysProblem(keys, seat);
	if (problem) refuse(problem);
	const homeKey = keys.find((key) => key.toUpperCase() === 'SUMMON_HOME') ?? '';
	const home = env[homeKey] ?? '';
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
	// A seat may carry the window's teams base (startup-root.ts, session.ts), and Summon resolves
	// paths from it, so it gets SUMMON_HOME's rule: no link, and a real path in the run root
	// (Morticia's r5 condition, #92314).
	const teamsKey = keys.find((key) => key.toUpperCase() === 'SUMMON_TEAMS_HOME');
	const teams = teamsKey === undefined ? undefined : (env[teamsKey] ?? '');
	if (teams !== undefined) {
		if ((await info(teams))?.isSymbolicLink())
			refuse('SUMMON_TEAMS_HOME is a link or junction.');
		if (!inside(realRoot, await nearestReal(teams)))
			refuse('SUMMON_TEAMS_HOME is outside the run root.');
	}
	// The store is now proved to be storageRoot(), so its roster may be read. Without liveSeats no
	// roster is given at all, so the walk forgives nothing (Roger #92608).
	const seats = liveSeats
		? await (await import('../../src/store.ts')).listAgentSlugs()
		: undefined;
	// Links before the folder checks: a junction at room/ would otherwise show as a store with no
	// events.json.
	await walkStore(store, seats);
	for (const folder of WRITER_FOLDERS)
		if (!inside(realStore, await nearestReal(join(store, folder))))
			refuse(`${folder} resolves outside the store.`);
	for (const file of [join('room', 'events.json'), join('board', 'state.json')])
		if (!(await info(join(store, file)))?.isFile())
			refuse(`the store has no ${file}; it is not a store the player made.`);
	if (move) {
		const integrations = join(store, 'integrations');
		if ((await info(integrations)) && (await readdir(integrations)).length)
			refuse('a move needs integrations/ absent or empty: the gate could reach the network.');
	}
	return realStore;
}
