import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { atomicWrite, errorCode, missing } from './mail-files.ts';
import { runtimePath } from './mail-session.ts';
import { parseOwner, processAlive, type ProcessOwner } from './process-owner.ts';
import { startAgainstLock } from './process-start.ts';

/**
 * What a session lock says. `unchecked` names a live process whose start time, or the lock's own
 * time, can't be read: it may be the session or a stranger with a reused ID.
 */
export type SessionHold =
	{ state: 'ended' } | { state: 'running' } | { state: 'unchecked'; pid: number };

export interface SessionLock {
	nonce: string;
	setChild: (pid: number) => Promise<void>;
	release: () => Promise<void>;
}

async function readOwner(path: string, strict = false): Promise<ProcessOwner | undefined> {
	try {
		const owner = parseOwner(await readFile(join(path, 'owner.json'), 'utf8'));
		if (!owner && strict)
			throw new Error('Invalid session lock; refusing a potentially duplicate launch.');
		return owner;
	} catch (error: unknown) {
		if (missing(error)) return undefined;
		throw error;
	}
}

export async function sessionHold(slug: string): Promise<SessionHold> {
	const target = join(runtimePath(slug), 'session.lock');
	const owner = await readOwner(target);
	return owner ? ownerHold(target, owner) : { state: 'ended' };
}

/** A session that can't be checked counts as running, so that nobody is started twice. */
export async function isAgentRunning(slug: string): Promise<boolean> {
	return (await sessionHold(slug)).state !== 'ended';
}

/** Proof that no session holds this seat. Anything that cannot be read is no proof. */
export async function sessionEnded(slug: string): Promise<boolean> {
	const target = join(runtimePath(slug), 'session.lock');
	try {
		const owner = await readOwner(target, true);
		return !owner || (await ownerHold(target, owner)).state === 'ended';
	} catch {
		return false;
	}
}

async function ownerHold(target: string, owner: ProcessOwner): Promise<SessionHold> {
	const pids = [owner.pid, ...(owner.childPid === undefined ? [] : [owner.childPid])];
	const alive = pids.filter(processAlive);
	const [first] = alive;
	if (first === undefined) return { state: 'ended' };
	let unchecked: number | undefined;
	try {
		const writtenAt = (await stat(join(target, 'owner.json'))).mtimeMs;
		for (const pid of alive) {
			const start = await startAgainstLock(pid, writtenAt);
			if (start === 'before') return { state: 'running' };
			if (start === 'unknown') unchecked ??= pid;
		}
	} catch {
		// A concurrent writer or inaccessible metadata cannot justify a duplicate launch.
		unchecked = first;
	}
	return unchecked === undefined ? { state: 'ended' } : { state: 'unchecked', pid: unchecked };
}

/** Publish a complete owner atomically; only one competing session can acquire the directory. */
export async function acquireSessionLock(slug: string): Promise<SessionLock | undefined> {
	const root = runtimePath(slug);
	const target = join(root, 'session.lock');
	const owner: ProcessOwner = { pid: process.pid, nonce: randomUUID() };
	const candidate = join(root, `session-pending-${owner.nonce}`);
	await mkdir(candidate, { recursive: true, mode: 0o700 });
	try {
		await writeFile(join(candidate, 'owner.json'), JSON.stringify(owner), { mode: 0o600 });
		const previous = await readOwner(target, true);
		if (previous) {
			if ((await ownerHold(target, previous)).state !== 'ended') return undefined;
			// A retained nonempty tombstone makes competing stale-owner reapers safe:
			// a second reaper cannot move a new owner's lock over the old owner's tombstone.
			try {
				await rename(target, join(root, `session-stale-${previous.nonce}`));
			} catch (error: unknown) {
				if (contended(error)) return undefined;
				throw error;
			}
		}
		try {
			await rename(candidate, target);
		} catch (error: unknown) {
			if (contended(error)) return undefined;
			throw error;
		}
	} finally {
		await rm(candidate, { recursive: true, force: true });
	}
	return {
		nonce: owner.nonce,
		setChild: async (pid) => {
			owner.childPid = pid;
			await atomicWrite(join(target, 'owner.json'), JSON.stringify(owner));
		},
		release: async () => {
			if ((await readOwner(target))?.nonce === owner.nonce)
				await rm(target, { recursive: true, force: true });
		},
	};
}

function contended(error: unknown): boolean {
	return ['EEXIST', 'ENOTEMPTY', 'ENOENT', 'EPERM'].includes(errorCode(error) ?? '');
}

export function uncheckedSession(name: string, pid: number): string {
	return `${name} was not started: its session lock names process ${pid}, which is running, but Summon could not check whether that is still ${name}'s session. See what process ${pid} is. If it is ${name}'s session, use the window it runs in. If it is another program, close that program, then start ${name} again. If the PC was busy, just try again.`;
}

export async function alreadyRunning(name: string, slug: string): Promise<void> {
	const hold = await sessionHold(slug);
	console.log(
		hold.state === 'unchecked'
			? uncheckedSession(name, hold.pid)
			: `${name} is already running. Select the existing terminal tab or window.`,
	);
}
