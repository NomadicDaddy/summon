/**
 * `smokestack.lock`: what a repository takes from the owner, and what it last received.
 *
 * The file is tracked at scripts/smokestack/smokestack.lock in each repository that carries shared
 * files, beside everything else smokestack keeps there; smokestack itself has none. Its `groups` keys
 * are the groups that repository takes. A group whose value is `{}` is declared and not yet
 * delivered; a delivered group holds `files`, keyed by INSTALLED path, each with the sha256 of the
 * file and the mode git records for it (or, for a hook that is not the owner's, what it claims
 * to be: see ClaimedHook). One `version` and one `commit` at the top name the owner's
 * tag the whole lock was written from: a lock is delivered at one version or it is not delivered.
 *
 * Only the owner's write path writes it, and only where it already exists. A repository creates its
 * own lock, which is how it says what it takes; the owner never creates one.
 *
 * The hash is taken over the text `readShared` returns, so a checkout that differs only in line
 * endings hashes the same as the owner's copy. Every comparison in this subsystem reads through
 * that one function, and the lock has to agree with them.
 *
 * This file reads, validates and serializes. It decides nothing about which paths belong in a
 * lock: that is expected.ts.
 *
 * smokestack owns this file and delivers it with `bun run shared-core:write`. Change it in
 * smokestack; every repository that takes it holds a byte-identical copy.
 */
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join, posix } from 'node:path';

import type { SharedCoreFile, SharedCoreGroup } from './manifest.ts';

import { ReadError, readUnlessMissing } from './dispatched.ts';
import { readShared } from './owner.ts';
import { ownValue, setOwn, sortedKeys } from './released-record.ts';

export const LOCK_FILE = 'scripts/smokestack/smokestack.lock';
export const LOCK_OWNER = 'smokestack';

/**
 * Where a repository kept its lock before v0.6.0, at its root. Read only so that the owner's write
 * can find a lock it has not moved yet and move it (lock-write.ts writes the new one, move-home.ts
 * removes this), and so that a lock left here is reported rather than taken for no lock at all.
 */
export const PREVIOUS_LOCK_FILE = 'smokestack.lock';

/**
 * The lock in `root` and its text: LOCK_FILE, else PREVIOUS_LOCK_FILE, else null. A path is passed
 * over only when nothing is there; a lock that is there but will not read throws a ReadError, so a
 * denied lock is never taken for none or swapped for the previous-name one.
 */
export function lockTextIn(root: string): { file: string; text: string } | null {
	for (const file of [LOCK_FILE, PREVIOUS_LOCK_FILE]) {
		const text = readUnlessMissing(join(root, file), (path) => readFileSync(path, 'utf8'));
		if (text !== null) return { file, text };
	}
	return null;
}

/** The lock's path in `root`, relative to it: LOCK_FILE, else PREVIOUS_LOCK_FILE, else null. */
export function lockFileIn(root: string): null | string {
	return lockTextIn(root)?.file ?? null;
}

/**
 * Whether `root` keeps a lock: one that reads, or one that is there but cannot be read. A sweep
 * asks this to decide a target's shape; the unreadable lock is then reported against that target
 * by the reader that needs its contents, rather than stopping the whole sweep here.
 */
export function keepsLock(root: string): boolean {
	try {
		return lockTextIn(root) !== null;
	} catch (err) {
		if (err instanceof ReadError) return true;
		throw err;
	}
}

export interface HashedFile {
	/** The mode git records for the path in the repository that holds it: 100644 or 100755. */
	mode: string;
	sha256: string;
}

/** What a hook kept by hand says it is (hook-claim.ts). A foreign hook withholds the lock. */
export type HookClaim = 'local-chain';
const CLAIMS: readonly string[] = ['local-chain'];

/**
 * The entry for a group's hook where the file there is a chain kept by hand.
 *
 * Such a hook is the repository's own and changes legitimately, so there is no hash and no mode to
 * hold it to. But recording NOTHING for it was a door: add the local-chain marker to a hook, gut
 * its body, delete its entry, and every check passed. So the hook's path always has an entry, and
 * when the hook is a local chain the entry says so as of the last write. Only the owner's write
 * records one, from the file's content; both checks reclassify the file and fail when the answer is
 * no longer what is recorded.
 */
export interface ClaimedHook {
	claim: HookClaim;
}

export type LockedFile = ClaimedHook | HashedFile;

export type LockedFiles = Record<string, LockedFile>;

export function isClaim(entry: LockedFile): entry is ClaimedHook {
	return 'claim' in entry;
}

export interface Lock {
	/** The owner's commit the tag names. Present exactly when `version` is. */
	commit?: string;
	/** Group name to its recorded files, or null for a group declared and not yet delivered. */
	groups: Record<string, LockedFiles | null>;
	/**
	 * The registered name the write verified this repository as, and recorded in its local git
	 * config and its scripts/smokestack/leak-guard-self (self-record.ts). Written only with the
	 * leak-guard hooks; absent in a lock delivered before the record existed, or to a target that
	 * did not verify.
	 */
	self?: string;
	/** The owner's version this lock was written from. Absent until the first delivery. */
	version?: string;
}

/** The one shape of repository name a lock's `self` holds, as the guard's plain_name accepts. */
export const SELF_NAME = /^[a-z0-9][a-z0-9._-]*$/u;

function fail(path: string, message: string): never {
	throw new Error(`${path}: ${message}`);
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** Refuses a key nothing reads, so a misspelled `file` cannot pass for a group with nothing in it. */
function onlyKeys(
	value: Record<string, unknown>,
	allowed: string[],
	path: string,
	where: string,
): void {
	const unknown = Object.keys(value).filter((key) => !allowed.includes(key));
	if (unknown.length > 0) fail(path, `${where} has unsupported key(s): ${unknown.join(', ')}.`);
}

function asFiles(raw: unknown, path: string, group: string): LockedFiles {
	if (!isRecord(raw)) fail(path, `group '${group}' files must be an object.`);
	const files: LockedFiles = {};
	for (const [installed, entry] of Object.entries(raw)) {
		const where = `group '${group}' file '${installed}'`;
		// The key is compared against paths this tool computes, so it has to be in the one spelling
		// the tool produces: relative, forward slashes, nothing to resolve.
		if (
			installed === '' ||
			installed !== posix.normalize(installed) ||
			installed.startsWith('/') ||
			installed.includes('\\') ||
			installed.split('/').includes('..')
		) {
			fail(path, `${where} is not a normalized relative path.`);
		}
		if (!isRecord(entry)) fail(path, `${where} must be an object.`);
		// Two shapes and no mixture: a claim beside a hash would say the file is and is not ours.
		if ('claim' in entry) {
			onlyKeys(entry, ['claim'], path, where);
			const { claim } = entry;
			if (typeof claim !== 'string' || !CLAIMS.includes(claim)) {
				fail(path, `${where} claim must be one of: ${CLAIMS.join(', ')}.`);
			}
			setOwn(files, installed, { claim: claim as HookClaim });
			continue;
		}
		onlyKeys(entry, ['mode', 'sha256'], path, where);
		const { mode, sha256 } = entry;
		if (mode !== '100644' && mode !== '100755')
			fail(path, `${where} mode must be a file mode.`);
		if (typeof sha256 !== 'string' || !/^[0-9a-f]{64}$/u.test(sha256)) {
			fail(path, `${where} sha256 must be 64 hex characters.`);
		}
		setOwn(files, installed, { mode, sha256 });
	}
	return files;
}

function asLock(parsed: unknown, path: string): Lock {
	if (!isRecord(parsed)) fail(path, 'expected an object.');
	onlyKeys(parsed, ['commit', 'groups', 'owner', 'self', 'version'], path, 'the lock');
	if (parsed['owner'] !== LOCK_OWNER) fail(path, `owner must be '${LOCK_OWNER}'.`);

	const { commit, self, version } = parsed;
	if (self !== undefined && (typeof self !== 'string' || !SELF_NAME.test(self))) {
		fail(path, 'self must be one plain repository name.');
	}
	// A name is recorded by a delivery, so a lock that names one names the delivery too.
	if (self !== undefined && version === undefined) fail(path, 'self is stated with no version.');
	if ((commit === undefined) !== (version === undefined)) {
		fail(path, 'version and commit are stated together, or neither is.');
	}
	if (
		version !== undefined &&
		(typeof version !== 'string' || !/^\d+\.\d+\.\d+$/u.test(version))
	) {
		fail(path, 'version must be three numbers, as in 1.2.3.');
	}
	if (commit !== undefined && (typeof commit !== 'string' || !/^[0-9a-f]{40}$/u.test(commit))) {
		fail(path, 'commit must be 40 hex characters.');
	}

	if (!isRecord(parsed['groups'])) fail(path, 'groups must be an object.');
	const groups: Lock['groups'] = {};
	for (const [name, raw] of Object.entries(parsed['groups'])) {
		if (!isRecord(raw)) fail(path, `group '${name}' must be an object.`);
		onlyKeys(raw, ['files'], path, `group '${name}'`);
		if (raw['files'] === undefined) {
			setOwn(groups, name, null);
			continue;
		}
		// Files with no version would be a delivery nobody can trace to a tag.
		if (version === undefined)
			fail(path, `group '${name}' records files but the lock no version.`);
		setOwn(groups, name, asFiles(raw['files'], path, name));
	}
	return {
		groups,
		...(typeof commit === 'string' && typeof version === 'string' ? { commit, version } : {}),
		...(typeof self === 'string' ? { self } : {}),
	};
}

/** The repository's lock, or null when it has none. Throws on a file it cannot vouch for. */
export function readLock(root: string): Lock | null {
	const lock = lockTextIn(root);
	return lock === null ? null : parseLock(lock.text, join(root, lock.file));
}

/** A lock's text read as readLock reads the file; `path` names it in a refusal. */
export function parseLock(text: string, path: string): Lock {
	let parsed: unknown;
	try {
		parsed = JSON.parse(text);
	} catch (err) {
		return fail(path, `is not JSON (${err instanceof Error ? err.message : String(err)}).`);
	}
	return asLock(parsed, path);
}

/**
 * The lock as it is written: objects only, keys sorted at every level, tabs, one trailing newline.
 * Sorted so that two writes of the same state produce the same bytes and a diff shows only what
 * changed.
 */
export function serializeLock(lock: Lock): string {
	const groups: Record<string, { files?: LockedFiles }> = {};
	for (const name of Object.keys(lock.groups).sort()) {
		const files = ownValue(lock.groups, name);
		if (files === null || files === undefined) {
			setOwn(groups, name, {});
			continue;
		}
		const sorted = sortedKeys(files, (entry): LockedFile =>
			isClaim(entry) ? { claim: entry.claim } : { mode: entry.mode, sha256: entry.sha256 },
		);
		setOwn(groups, name, { files: sorted });
	}
	const body = {
		...(lock.commit === undefined ? {} : { commit: lock.commit }),
		groups,
		owner: LOCK_OWNER,
		...(lock.self === undefined ? {} : { self: lock.self }),
		...(lock.version === undefined ? {} : { version: lock.version }),
	};
	return `${JSON.stringify(body, null, '\t')}\n`;
}

/** sha256 of a shared file's text, after the normalization every comparison here applies. */
export function hashText(text: string): string {
	return createHash('sha256').update(text.replaceAll('\r\n', '\n')).digest('hex');
}

export function hashShared(path: string): string {
	return hashText(readShared(path));
}

/**
 * Where a group's file is installed, relative to the repository that holds it. This is the lock's
 * key. The source it came from is not recorded: it is found again through the manifest, from the
 * file's `target` and its variants.
 */
export function installedPath(
	group: Pick<SharedCoreGroup, 'targetRoot'>,
	file: SharedCoreFile,
): string {
	return posix.normalize(`${group.targetRoot}/${file.target ?? file.source}`);
}
