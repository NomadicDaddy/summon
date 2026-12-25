/**
 * What git would dispatch for a hook in one checkout, read the way git itself reads it.
 *
 * `git rev-parse --git-path hooks` is git's own answer to where hooks run from. It applies
 * core.hooksPath at every level git reads, a worktree-scoped value in config.worktree included,
 * and with none set it names the common git directory's hooks folder, which is where a linked
 * worktree's hooks really run. Asking git, rather than re-deriving the folder from config, is
 * what lets the deliveries record say what runs and not what ought to (delivered-guards-are-
 * dispatched, criterion 1).
 *
 * READ-ONLY IN THE TARGET. Every git call here passes --no-optional-locks and
 * core.fsmonitor=false, so reading a target neither refreshes its index nor runs an fsmonitor
 * command it configured; nothing here executes a target's hook, gate or script, or stages
 * anything (criterion 7). Hashes are of the raw bytes, line endings included: a hook git runs is
 * the file on disk, so a copy that differs only in line endings is reported as different.
 *
 * smokestack owns this file and delivers it with `bun run shared-core:write`. Change it in
 * smokestack; every repository that takes it holds a byte-identical copy.
 */
import { createHash } from 'node:crypto';
import { accessSync, constants, lstatSync, readFileSync, type Stats, statSync } from 'node:fs';
import { dirname } from 'node:path';

/** sha256 of a file's raw bytes. */
export function rawHash(path: string): string {
	return createHash('sha256').update(readFileSync(path)).digest('hex');
}

/** A file that is there, or may be, but could not be read: never taken for one that is missing. */
export class ReadError extends Error {
	constructor(message: string, cause: unknown) {
		super(message, { cause });
		this.name = 'ReadError';
	}
}

/** A delivered hook's installed copy that could not be read in one target. */
export class HookReadError extends ReadError {
	readonly hook: string;
	/** Why it could not be read, with the error code. */
	readonly reason: string;
	readonly target: string;

	constructor(target: string, hook: string, cause: unknown) {
		const reason = cause instanceof Error ? cause.message : String(cause);
		super(`${target}: ${hook}: ${reason}`, cause);
		this.name = 'HookReadError';
		this.hook = hook;
		this.reason = reason;
		this.target = target;
	}
}

function failedRead(path: string, cause: unknown): ReadError {
	const reason = cause instanceof Error ? cause.message : String(cause);
	return new ReadError(`cannot read ${path}: ${reason}`, cause);
}

/**
 * The nearest existing parent of `path` when it is a file, not a folder. POSIX reports a file standing
 * where a folder should be as ENOTDIR; Windows reports ENOENT, so this tells the two apart there. A
 * parent that cannot be stat'ed is a failed read of `path`, never a reason to keep walking.
 */
function fileAbove(path: string): null | string {
	try {
		for (let parent = dirname(path); parent !== dirname(parent); parent = dirname(parent)) {
			const stat = statSync(parent, { throwIfNoEntry: false });
			if (stat !== undefined) return stat.isDirectory() ? null : parent;
		}
		return null;
	} catch (err) {
		throw failedRead(path, err);
	}
}

/**
 * Why a path whose stat said ENOENT still has an entry, or null when it has none. A link whose
 * target is gone is an entry, not a missing copy (Roger #93862); any other entry appeared between
 * the two reads. The probe's own failure is a failed read of `path` (Roger #93873).
 */
function entryAt(path: string): null | string {
	let entry;
	try {
		entry = lstatSync(path, { throwIfNoEntry: false });
	} catch (err) {
		throw failedRead(path, err);
	}
	if (entry === undefined) return null;
	return entry.isSymbolicLink()
		? 'ENOENT: a symbolic link whose target is missing'
		: 'the entry changed while it was being read';
}

/**
 * What is at `path`, of any kind, or null only when nothing is there (ENOENT). A stat error other
 * than ENOENT, a symbolic link whose target is missing, or a file where one of its folders should
 * be throws a ReadError naming the path and its code, so an entry that cannot be read is never
 * taken for a missing one. A caller that needs a regular file uses readUnlessMissing; one that
 * needs only presence checks this for null (scope-snapshot-unreadable-is-not-absent).
 */
export function entryUnlessMissing(path: string): null | Stats {
	try {
		return statSync(path);
	} catch (err) {
		if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw failedRead(path, err);
		const entry = entryAt(path);
		if (entry !== null) throw failedRead(path, entry);
		const file = fileAbove(path);
		if (file === null) return null;
		throw failedRead(path, `ENOTDIR: ${file} is a file, not a folder`);
	}
}

/**
 * `read(path)`, or null only when nothing is there (entryUnlessMissing). Anything else that is not
 * a readable regular file throws a ReadError naming the path and its code: a stat or read error, a
 * folder or other non-regular file at the path, a symbolic link whose target is missing, or a file
 * where one of its folders should be. An unreadable file is never taken for a missing one
 * (dispatch-record-unreadable-is-not-absent, Roger #93727).
 */
export function readUnlessMissing<T>(path: string, read: (path: string) => T): null | T {
	const stat = entryUnlessMissing(path);
	if (stat === null) return null;
	if (!stat.isFile()) {
		const kind = stat.isDirectory() ? 'a folder' : 'another kind of entry';
		throw failedRead(path, `not a regular file (${kind})`);
	}
	try {
		return read(path);
	} catch (err) {
		throw failedRead(path, err);
	}
}

/** sha256 of the installed copy at `path`, or null only when nothing is there (readUnlessMissing). */
export function installedHash(path: string): null | string {
	return readUnlessMissing(path, rawHash);
}

/**
 * sha256 of the hook at `path` when git would run it, or null when it would not: no regular file
 * there, or one this user may not execute. git looks a hook up with access(X_OK), so a
 * byte-identical copy without its executable bit is ignored on POSIX (Roger #84767). On Windows
 * X_OK reads as existence, as it does for git there. A folder or other non-file there is not a
 * hook git runs, so it is null too.
 *
 * Only those answers are null. A stat, access or read refused for any other reason (EPERM, EACCES
 * on the stat, ELOOP, EIO) throws a ReadError naming the path and its code, so a hook that cannot
 * be read is never taken for no hook (reconcile-readers-throw-instead-of-unreadable). EACCES from
 * access is the designed answer, not a failure, and ENOENT there means the file went between the
 * two calls.
 */
export function dispatchedHash(path: string): null | string {
	let stat;
	try {
		stat = statSync(path, { throwIfNoEntry: false });
	} catch (err) {
		throw failedRead(path, err);
	}
	if (stat?.isFile() !== true) return null;
	try {
		accessSync(path, constants.X_OK);
	} catch (err) {
		const code = (err as NodeJS.ErrnoException).code;
		if (code === 'EACCES' || code === 'ENOENT') return null;
		throw failedRead(path, err);
	}
	try {
		return rawHash(path);
	} catch (err) {
		throw failedRead(path, err);
	}
}

/** A variable's name as the platform matches it: without regard to case on Windows. */
function fold(name: string): string {
	return process.platform === 'win32' ? name.toUpperCase() : name;
}

/**
 * The variables git sets for the repository a hook runs in (GIT_DIR, GIT_WORK_TREE,
 * GIT_INDEX_FILE and the rest `git rev-parse --local-env-vars` names), folded, or null when git
 * cannot name them. The list is git's own and does not change while a process runs, so git is
 * asked once: every read through `targetEnv` asking again doubled the spawns of a sweep. A failure
 * is not kept, so the next call asks again. A git that cannot start is a failure too, never a
 * throw: callers turn null into their own finding (Roger #102404).
 */
let knownVariables: null | Set<string> = null;
function hookRepoVariables(): null | Set<string> {
	if (knownVariables !== null) return knownVariables;
	try {
		const asked = Bun.spawnSync(['git', 'rev-parse', '--local-env-vars'], {
			stderr: 'pipe',
			stdout: 'pipe',
			windowsHide: true,
		});
		if (asked.exitCode !== 0) return null;
		knownVariables = new Set(asked.stdout.toString().split(/\s+/u).filter(Boolean).map(fold));
		return knownVariables;
	} catch {
		return null;
	}
}

/**
 * Why `command` must not run in this environment, or null when it may: it was started with one of
 * those variables, or git cannot name them. The commands that record deliveries read targets
 * through many git calls besides this file's, and each would answer for the repository whose hook
 * set the variable rather than for the target, so they refuse before reading anything (Roger
 * #84857). The gate's runner restarts itself without them, so a gate never meets this.
 */
export function gitVariablesRefusal(command: string): null | string {
	const names = hookRepoVariables();
	if (names === null) {
		return `${command} cannot tell which git variables it inherited: git rev-parse --local-env-vars failed.`;
	}
	const set = Object.keys(process.env)
		.filter((name) => process.env[name] !== undefined && names.has(fold(name)))
		.sort();
	if (set.length === 0) return null;
	return (
		`${command} refuses to run with ${set.join(', ')} set: every git read would answer for the ` +
		'repository whose hook set them, not the target. Run it outside a git hook.'
	);
}

/**
 * This process's environment without those variables. Run from inside a hook, they would make
 * `git -C <target>` answer for that repository and not the target (Morticia #84806). Null when git
 * cannot name them, so no read is made blind. The ignore checks and the owner's tag check use it
 * too (ignores-git.ts, origin.ts; Roger #85175, #85190).
 */
export function targetEnv(): null | Record<string, string> {
	const drop = hookRepoVariables();
	if (drop === null) return null;
	const env: Record<string, string> = {};
	for (const [name, value] of Object.entries(process.env)) {
		if (value !== undefined && !drop.has(fold(name))) env[name] = value;
	}
	return env;
}

/** What a read of another repository passes git first: no optional locks, no fsmonitor. */
export const READ_ONLY_GIT_FLAGS: readonly string[] = [
	'--no-optional-locks',
	'-c',
	'core.fsmonitor=false',
];

/**
 * Run git in `root` without taking optional locks, running a configured fsmonitor, or inheriting
 * another repository's git variables.
 */
export function readOnlyGit(root: string, args: string[]): null | string {
	const env = targetEnv();
	if (env === null) return null;
	const result = Bun.spawnSync(['git', '-C', root, ...READ_ONLY_GIT_FLAGS, ...args], {
		env,
		stderr: 'pipe',
		stdout: 'pipe',
		windowsHide: true,
	});
	return result.exitCode === 0 ? result.stdout.toString().trim() : null;
}

/**
 * The folder git dispatches hooks from in `root`, absolute with forward slashes, or null when
 * git cannot say (not a repository, or git failing). git resolves a relative core.hooksPath
 * against the checkout's top itself, as it does for a hook run from that checkout.
 */
export function hooksFolder(root: string): null | string {
	const folder = readOnlyGit(root, [
		'rev-parse',
		'--path-format=absolute',
		'--git-path',
		'hooks',
	]);
	if (folder === null || folder === '') return null;
	return folder.replaceAll('\\', '/');
}
