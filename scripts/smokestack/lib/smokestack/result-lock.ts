/**
 * The exclusive lock every write of the result file takes (result-file.ts): a file beside it,
 * created only if absent and only whole (`create`), that records its holder's identity
 * (result-identity.ts) and a token of its own.
 *
 * A lock is reclaimed only when its holder is checked and gone. Its holder runs, or it cannot be
 * checked (another host, an unreadable start time), or the lock is unreadable (not one this code
 * wrote), and the writer waits, then gives up as a failure to write (the runner reports it and
 * keeps its exit code). It never reclaims a lock it cannot prove abandoned.
 *
 * Only a reclaimer removes a lock that is not its own, and a reclaimer must first create a second
 * file, the reclaim file, the same way; it then reads the lock again and removes it only if it still
 * holds the bytes that were judged abandoned. Two writers that both find the same dead holder cannot
 * both remove a lock, so neither can remove the fresh one the other took. A reclaim file left by a
 * process that died in that instant is never removed here: the writer gives up and names it.
 * A holder removes its own lock only after reading its own token in it.
 *
 * smokestack owns this file and delivers it with `bun run shared-core:write`. Change it in
 * smokestack; every repository that takes it holds a byte-identical copy.
 */
import { randomUUID } from 'node:crypto';
import {
	linkSync,
	lstatSync,
	mkdirSync,
	readFileSync,
	rmdirSync,
	rmSync,
	writeFileSync,
} from 'node:fs';
import { join } from 'node:path';

import { asIdentity, type Identity, liveness } from './result-identity.ts';

/** How long a writer waits between looks at a held lock, and before retrying a pending remove. */
const POLL_MS = 50;
/** How long a writer waits for a lock that is held, or whose holder cannot be checked. */
const LOCK_WAIT_MS = 10_000;

export interface Held {
	release: () => void;
}

function readBytes(path: string): null | string {
	try {
		return readFileSync(path, 'utf8');
	} catch {
		return null; // Removed since, or never there.
	}
}

function holderOf(bytes: string): Identity | null {
	try {
		return asIdentity((JSON.parse(bytes) as { holder?: unknown }).holder);
	} catch {
		return null; // Not a lock this code wrote: `create` never shows a half-written one.
	}
}

/**
 * The folder beside `lock` where whole bytes are written before they are put in place, by the lock
 * (`create`) and by the result file's publish (result-file.ts).
 */
export function stagingOf(lock: string): string {
	return `${lock}.staging`;
}

/** How many times a write starts again when the staging folder vanishes before it lands. */
const STAGE_ATTEMPTS = 5;

function codeOf(err: unknown): string | undefined {
	return (err as NodeJS.ErrnoException).code;
}

/**
 * Whether a failed mkdir of the staging folder met another writer's remove rather than a fault.
 * Windows says EPERM for a folder whose delete is still pending, so there it starts again; elsewhere
 * EPERM is a real permission fault and throws at once (remediation-20261211-staging-mkdir-eperm-on-windows).
 */
function mkdirRetries(code: string | undefined, platform: NodeJS.Platform): boolean {
	return code === 'EPERM' && platform === 'win32';
}

/** What a test may put in place of the real thing, to force a race `stageWhole` must survive. */
export interface StageHooks {
	/** Runs between the folder check and the write. */
	beforeWrite?: () => void;
	/** Makes the staging folder; `mkdirSync` unless given. */
	mkdir?: (path: string) => void;
	/** The platform whose rules apply; this process's unless given. */
	platform?: NodeJS.Platform;
}

/**
 * Writes all of `bytes` to a new file of this call's own in the staging folder beside `lock`, and
 * returns its path; the caller puts it in place and removes it. The folder must be a plain one, not
 * a link or junction, and the file is created only if absent, so neither a leftover nor a planted
 * link can carry the bytes anywhere else (Roger #85165). A partial file is removed before it throws.
 *
 * Another writer removes the folder once it is empty (`dropStagingIfEmpty`), which can land between
 * this call's mkdir and its write. An ENOENT from the check or the write starts again from mkdir, at
 * most STAGE_ATTEMPTS times; an ENOENT from mkdir means the folder's parent is missing, and throws.
 * A mkdir that meets that remove still pending (`mkdirRetries`: EPERM, on Windows only) waits
 * POLL_MS and starts again within the same attempts, and throws on the last one, so a lasting
 * fault is still reported. A vanished folder needs no wait, so the ENOENT retry stays immediate.
 * Every attempt repeats the link check, which is still check-then-write, as #85165 accepted: the
 * folder is now absent more often, so that window opens on every write, and this loop does not
 * close it. `hooks` lets tests force the race (`StageHooks`); the callers here pass none.
 */
export function stageWhole(lock: string, bytes: string, hooks: StageHooks = {}): string {
	const { beforeWrite, platform = process.platform } = hooks;
	const mkdir = hooks.mkdir ?? mkdirSync;
	const staging = stagingOf(lock);
	for (let attempt = 1; ; attempt += 1) {
		const last = attempt >= STAGE_ATTEMPTS;
		try {
			mkdir(staging);
		} catch (err) {
			const code = codeOf(err);
			if (code !== 'EEXIST') {
				if (!mkdirRetries(code, platform) || last) throw err;
				// The remove stays pending until its holder lets go, so give it time (Morticia #94356).
				Bun.sleepSync(POLL_MS);
				continue;
			}
		}
		let stat: ReturnType<typeof lstatSync>;
		try {
			stat = lstatSync(staging);
		} catch (err) {
			if (codeOf(err) === 'ENOENT' && !last) continue;
			throw err;
		}
		if (stat.isSymbolicLink() || !stat.isDirectory()) {
			throw new Error(`${staging} is not a plain folder; nothing is written through it`);
		}
		beforeWrite?.();
		const whole = join(staging, `${randomUUID()}.new`);
		try {
			writeFileSync(whole, bytes, { flag: 'wx' });
			return whole;
		} catch (err) {
			const code = codeOf(err);
			if (code !== 'EEXIST') rmSync(whole, { force: true });
			if (code === 'ENOENT' && !last) continue;
			throw err;
		}
	}
}

/**
 * What a remove of the staging folder may meet without anything being wrong. Windows also says
 * EPERM for a folder in use; elsewhere EPERM is a real permission fault, and is reported.
 */
const LEFT_ALONE = new Set(
	process.platform === 'win32'
		? ['EBUSY', 'EEXIST', 'ENOTEMPTY', 'EPERM']
		: ['EBUSY', 'EEXIST', 'ENOTEMPTY'],
);

/**
 * Removes the staging folder beside `lock` if it is empty: never recursively, so a file another
 * writer has staged there, or one a killed writer left, is never deleted. Gone already, holding a
 * file, or in use (EBUSY, or EPERM on Windows) is not a fault. Never throws: any other failure is
 * returned as a reason for the caller to report beside, never instead of, the write's own outcome.
 * Bun on Windows reports ENOENT for a file where the folder belongs, so ENOENT counts as gone only
 * when nothing is there.
 */
export function dropStagingIfEmpty(lock: string): null | string {
	const staging = stagingOf(lock);
	try {
		rmdirSync(staging);
		return null;
	} catch (err) {
		const code = codeOf(err);
		if (code === 'ENOENT' || code === 'ENOTDIR') return notAFolder(staging);
		if (code !== undefined && LEFT_ALONE.has(code)) return null;
		return err instanceof Error ? err.message : String(err);
	}
}

/** Null when nothing or a folder is at `staging`, else why it cannot be removed as one. */
function notAFolder(staging: string): null | string {
	let stat: ReturnType<typeof lstatSync>;
	try {
		stat = lstatSync(staging);
	} catch {
		return null;
	}
	return stat.isDirectory() ? null : `ENOTDIR: ${staging} is not a folder; it is left in place`;
}

/**
 * Creates `path` holding all of `bytes`, only if it is absent; false when it is there already. The
 * bytes are staged whole (`stageWhole`) and then hard-linked as `path`: the link fails if `path`
 * exists, and `path` never exists with less than all of them, so a writer killed at any instant
 * leaves either no file or a whole one (Morticia #84967). What a killed writer leaves in the staging
 * folder blocks nothing, and is never removed here.
 */
function create(path: string, bytes: string, lock: string): boolean {
	const whole = stageWhole(lock, bytes);
	try {
		linkSync(whole, path);
		return true;
	} catch (err) {
		if ((err as NodeJS.ErrnoException).code === 'EEXIST') return false;
		throw err;
	} finally {
		rmSync(whole, { force: true });
	}
}

/** Removes the lock at `lock` if it still holds `stale`, under the reclaim file; true if it did. */
function reclaim(lock: string, stale: string, me: string): boolean {
	const guard = `${lock}.reclaim`;
	if (!create(guard, me, lock)) return false;
	try {
		if (readBytes(lock) !== stale) return false;
		rmSync(lock);
		return true;
	} finally {
		rmSync(guard, { force: true });
	}
}

/**
 * Takes the lock at `lock` for `who`, waiting up to `waitMs`. Throws, naming the lock and what holds
 * it, when it cannot be taken in that time.
 */
export function takeLock(lock: string, who: Identity, waitMs: number = LOCK_WAIT_MS): Held {
	const token = randomUUID();
	const mine = JSON.stringify({ holder: who, token });
	const judged = new Map<string, boolean>();
	const until = Date.now() + waitMs;
	let last = 'nothing';
	for (;;) {
		if (create(lock, mine, lock)) {
			return {
				release: () => {
					if (readBytes(lock) === mine) rmSync(lock, { force: true });
				},
			};
		}
		const bytes = readBytes(lock);
		if (bytes !== null) {
			const holder = holderOf(bytes);
			// One identity check per lock seen: reading a start time starts a process.
			let gone = judged.get(bytes);
			if (gone === undefined) {
				gone = holder !== null && liveness(holder) === 'gone';
				judged.set(bytes, gone);
			}
			if (gone && reclaim(lock, bytes, mine)) continue;
			const reclaiming = gone
				? `, which is gone, and ${lock}.reclaim is in the way (left by a reclaim that ` +
					'did not finish; remove it if no gate runs here)'
				: '';
			last =
				holder === null
					? 'an unreadable lock'
					: `pid ${holder.pid} on ${holder.host}${reclaiming}`;
		}
		if (Date.now() >= until) {
			throw new Error(`could not take ${lock} in ${waitMs / 1000}s: it is held by ${last}`);
		}
		Bun.sleepSync(POLL_MS);
	}
}
