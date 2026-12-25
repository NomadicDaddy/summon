/**
 * The verified record of a repository's own name, which the leak guard's tier 2 clears its own
 * private pattern by (.githooks/leak-guard-private.sh, register row E25).
 *
 * No folder can prove a name: nothing git keeps tells <checkout>/.git from git data stored
 * separately as <name>/.git (Roger #81277, #81281), and a name the commit declares is only the
 * commit's own claim (Roger #81888). What a commit cannot change is the repository's own git data.
 * So the write, which knows each target's registered name and checkout, verifies the checkout and
 * records the name with the common directory it verified in that repository's local git config.
 * Every linked worktree shares that config, so a task-named worktree clears what its main checkout
 * clears (Carl #79009). The guard clears the name only when the record, the common directory git
 * resolves at that commit and the commit's tracked declaration all agree.
 *
 * smokestack owns this file and delivers it with `bun run shared-core:write`. Change it in
 * smokestack; every repository that takes it holds a byte-identical copy.
 */
import {
	existsSync,
	lstatSync,
	mkdirSync,
	readFileSync,
	realpathSync,
	writeFileSync,
} from 'node:fs';
import { dirname, isAbsolute, join, relative } from 'node:path';

import type { Finding } from './check.ts';

import { type Lock, readLock, SELF_NAME } from './lock.ts';
import { canonicalOf } from './pending.ts';

/** The tracked declaration, one plain name, read by the guard from the commit's index. */
export const SELF_DECLARATION = 'scripts/smokestack/leak-guard-self';
export const SELF_NAME_KEY = 'smokestack.leakGuardSelf';
export const SELF_COMMON_DIR_KEY = 'smokestack.leakGuardSelfCommonDir';
/** The group whose guard reads the record: only a target taking it is recorded. */
export const SELF_GROUP = 'leak-guard-hooks';

export type SelfVerdict = { commonDir: string; name: string } | { refusal: string };

/** git's exit code and its stdout as written, for a record whose form is checked before use. */
function gitRaw(root: string, args: string[]): { code: number; raw: string } {
	const result = Bun.spawnSync(['git', '-C', root, ...args], {
		stderr: 'pipe',
		stdout: 'pipe',
		windowsHide: true,
	});
	// Bun's type leaves out the null a git ended by a signal gives.
	const ended: { exitCode: null | number } = result;
	return { code: ended.exitCode ?? -1, raw: result.stdout.toString() };
}

/** git's exit code and its stdout trimmed, for paths git resolves itself. */
function git(root: string, args: string[]): { code: number; out: string } {
	const { code, raw } = gitRaw(root, args);
	return { code, out: raw.replaceAll('\r', '').trim() };
}

/**
 * The guard's form for a recorded common directory (leak-guard-private.sh own_name): absolute, as /
 * or a drive letter and /, on one line with no CR. Checked before the path is resolved, so a
 * relative one is never read against this process's directory (Roger #82249, Morticia #82251).
 */
export const RECORDED_DIRECTORY = /^(?:\/|[A-Za-z]:\/)[^\r\n]*$/u;

/** The canonical spelling of an existing path, forward slashes; null when it does not resolve. */
function canonical(path: string): null | string {
	try {
		return realpathSync.native(path).replaceAll('\\', '/');
	} catch {
		return null;
	}
}

/**
 * Whether `root` may be recorded as `name`: a plain name, the top level of its checkout, that
 * checkout its repository's main one (not a linked worktree), and its common directory inside it.
 * The verified common directory is returned in its canonical spelling.
 */
export function verifySelf(root: string, name: string): SelfVerdict {
	if (!SELF_NAME.test(name)) return { refusal: `${name} is not a plain repository name` };
	const here = canonical(root);
	if (here === null) return { refusal: `${root} does not exist` };
	const paths = git(root, [
		'rev-parse',
		'--path-format=absolute',
		'--show-toplevel',
		'--git-dir',
		'--git-common-dir',
	]);
	const [top, gitDir, commonDir] = paths.out.split('\n');
	if (paths.code !== 0 || top === undefined || gitDir === undefined || commonDir === undefined)
		return { refusal: 'git could not resolve its checkout' };
	if (canonical(top) !== here) return { refusal: 'it is not the top level of its checkout' };
	const gitData = canonical(gitDir);
	const common = canonical(commonDir);
	if (gitData === null || common === null)
		return { refusal: 'git could not resolve its git data' };
	if (gitData !== common) return { refusal: 'it is a linked worktree, not its main checkout' };
	const inside = relative(here, common);
	if (inside === '' || inside.startsWith('..') || isAbsolute(inside))
		return { refusal: 'its git data is stored outside the checkout' };
	return { commonDir: common, name };
}

/**
 * Writes the record (both local config keys) in the verified `checkout` and the declaration into
 * `target`, the tree the write delivers to: the checkout itself, or a linked worktree of it. The
 * config keys are replaced, never added to, so a record holds one value each.
 */
export function writeSelfRecord(
	checkout: string,
	target: string,
	verified: { commonDir: string; name: string },
): void {
	for (const [key, value] of [
		[SELF_NAME_KEY, verified.name],
		[SELF_COMMON_DIR_KEY, verified.commonDir],
	] as const) {
		const set = git(checkout, ['config', '--local', '--replace-all', key, value]);
		if (set.code !== 0) throw new Error(`git config --local ${key} failed in ${checkout}`);
	}
	const declaration = join(target, SELF_DECLARATION);
	mkdirSync(dirname(declaration), { recursive: true });
	writeFileSync(declaration, `${verified.name}\n`, 'utf8');
}

/**
 * Where one target's own name is verified and declared: `path` is the tree the write delivers to,
 * and `checkout` and `name` are its own, or for a linked worktree its canonical checkout's.
 */
export interface SelfIdentity {
	checkout: string;
	name: string;
	path: string;
}

/**
 * Each target's identity for a run against `fleetRoot`: its own directory, or for a linked worktree
 * (worktree-record.ts runRecord's `worktrees`) its canonical checkout under that checkout's name.
 */
export function identities(
	worktrees: Map<string, { directory: string; fleetRoot: string }>,
	fleetRoot: string,
): (directory: string) => SelfIdentity {
	return (directory) => {
		const canonical = worktrees.get(directory);
		const name = canonical?.directory ?? directory;
		const checkout = join(canonical?.fleetRoot ?? fleetRoot, name);
		return { checkout, name, path: join(fleetRoot, directory) };
	};
}

/**
 * Every value of a local config key exactly as git holds it, each ending in one newline, so an
 * empty second value counts and a CR stays; null when git fails for any reason but the key's
 * absence.
 */
export function localValues(root: string, key: string): null | string[] {
	const read = gitRaw(root, ['config', '--local', '--get-all', key]);
	if (read.code === 1) return [];
	if (read.code !== 0) return null;
	return read.raw.split('\n').slice(0, -1);
}

/** The recorded common directory's problem, if any: its form first, then what git resolves. */
function commonDirectoryProblem(root: string, dirs: string[]): null | string {
	const [recorded] = dirs;
	if (dirs.length !== 1 || recorded === undefined || !RECORDED_DIRECTORY.test(recorded))
		return 'its own-name record does not hold one absolute common directory';
	const live = git(root, ['rev-parse', '--path-format=absolute', '--git-common-dir']);
	const resolved = canonical(recorded);
	if (live.code !== 0 || resolved === null || resolved !== canonical(live.out))
		return 'its recorded common directory is not the one git resolves now';
	return null;
}

/**
 * What is wrong with `root`'s record of itself as `name`, one sentence each; empty when the
 * record, the live common directory and the declaration in the working tree all name it, each in
 * the guard's form: one value per key, and a declaration of the name and one LF or CRLF.
 */
export function selfRecordProblems(root: string, name: string): string[] {
	const names = localValues(root, SELF_NAME_KEY);
	const dirs = localValues(root, SELF_COMMON_DIR_KEY);
	if (names === null || dirs === null) return ['git could not read its own-name record'];
	const problems: string[] = [];
	// Quoted, so an empty value or a CR shows in the finding.
	const recorded = names.map((value) => JSON.stringify(value)).join(', ') || 'nothing';
	if (names.length === 0 && dirs.length === 0) problems.push('it has no own-name record');
	else if (names.length !== 1 || names[0] !== name)
		problems.push(`its own-name record names ${recorded}, not ${name}`);
	else {
		const problem = commonDirectoryProblem(root, dirs);
		if (problem !== null) problems.push(problem);
	}
	// As the guard reads it: one regular file (a directory or link of that name is refused, never
	// read through), holding the name and one LF or CRLF, so a NUL byte fails too.
	const path = join(root, SELF_DECLARATION);
	const entry = lstatSync(path, { throwIfNoEntry: false });
	if (entry === undefined) problems.push(`it has no ${SELF_DECLARATION}`);
	else if (!entry.isFile()) problems.push(`its ${SELF_DECLARATION} is not one regular file`);
	else {
		const declared = readFileSync(path, 'utf8');
		if (declared !== `${name}\n` && declared !== `${name}\r\n`)
			problems.push(`its ${SELF_DECLARATION} does not name ${name} alone on one line`);
	}
	return problems;
}

/**
 * check:shared-core's own-name problems for one target of the leak-guard hooks, one sentence each.
 * None while the guard it holds reads no record and its lock names no `self`: a delivery from
 * before the record existed, which is the behind finding's to report. Otherwise a lock that
 * delivers the group must name the target's registered name (a linked worktree's canonical
 * checkout's), and the record, live common directory and declaration must agree.
 */
export function selfProblems(
	target: { directory: string; path: string },
	lock: null | Pick<Lock, 'groups' | 'self'>,
	readsRecord: boolean,
	canonicalName: null | string,
): string[] {
	if (!readsRecord && lock?.self === undefined) return [];
	const name = canonicalName ?? target.directory;
	const problems: string[] = [];
	if (lock?.self !== undefined && lock.self !== name)
		problems.push(`its lock names ${lock.self} as itself, not ${name}`);
	else if (lock?.self === undefined && lock?.groups[SELF_GROUP])
		problems.push('its lock names no self, though the guard it holds reads one');
	return [...problems, ...selfRecordProblems(target.path, name)];
}

/**
 * selfProblems for `target` under `group`, the leak-guard hooks only, as UNNAMED findings. Whether
 * its guard reads a record is read from the copy installed there. A lock that cannot be read is
 * lock-check.ts's finding, and a canonical checkout git cannot place is pending.ts's, so neither is
 * reported twice.
 */
export function ownerSelfFindings(
	group: { name: string; targetRoot: string },
	target: { directory: string; path: string },
): Finding[] {
	if (group.name !== SELF_GROUP) return [];
	let problems: string[];
	try {
		const guard = join(target.path, group.targetRoot, 'leak-guard-private.sh');
		const reads = existsSync(guard) && readFileSync(guard, 'utf8').includes(SELF_NAME_KEY);
		const canonical = canonicalOf(target.path);
		problems = selfProblems(target, readLock(target.path), reads, canonical?.directory ?? null);
	} catch {
		return [];
	}
	return problems.map((detail) => ({
		detail,
		group: group.name,
		kind: 'unnamed',
		target: target.directory,
	}));
}
