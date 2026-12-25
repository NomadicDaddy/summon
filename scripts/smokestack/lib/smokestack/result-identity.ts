/**
 * Who wrote an entry or holds a lock of the result file (result-file.ts): the host name, the process
 * id and the start time the operating system reports for that process. A process id alone is not
 * enough, since Windows hands a finished process's id to a new one soon after.
 *
 * Whether that process still runs has three answers. It runs when this host has a process with that
 * id and that start time. It is gone when this host has no process with that id, or has one whose
 * start time differs (the id was reused). Anything else cannot be checked: another host's process,
 * a start time that could not be read when it was recorded or now, another account's process whose
 * start time this account cannot read. Readers and the lock treat "cannot be checked" as neither
 * running nor gone (result-reader/result-status.ts, result-lock.ts).
 *
 * smokestack owns this file and delivers it with `bun run shared-core:write`. Change it in
 * smokestack; every repository that takes it holds a byte-identical copy.
 */
import { hostname } from 'node:os';
import { pid as ownPid } from 'node:process';

import { processStartMs } from './process-start.ts';

export interface Identity {
	host: string;
	pid: number;
	/** ISO time, in UTC, at which the process started; null when it could not be read. */
	startedAt: null | string;
}

export type Liveness = 'gone' | 'runs' | 'unchecked';

/** This process. Its start time is read once, from the system, as everyone else will read it. */
export function ownIdentity(): Identity {
	const started = processStartMs(ownPid);
	return {
		host: hostname(),
		pid: ownPid,
		startedAt: started === null ? null : new Date(started).toISOString(),
	};
}

/**
 * Whether a process with id `processId` exists here. Only ESRCH proves there is none; EPERM is
 * another account's process, and any other error proves nothing either way.
 */
function probe(processId: number): 'absent' | 'present' | 'unknown' {
	try {
		process.kill(processId, 0);
		return 'present';
	} catch (err) {
		const code = (err as NodeJS.ErrnoException).code;
		if (code === 'ESRCH') return 'absent';
		return code === 'EPERM' ? 'present' : 'unknown';
	}
}

/** A start time as `ownIdentity` writes it: an ISO time in UTC, exactly as Date prints it. */
function isStartTime(value: string): boolean {
	const ms = Date.parse(value);
	return Number.isFinite(ms) && new Date(ms).toISOString() === value;
}

/**
 * Whether `value` is an identity as `ownIdentity` writes it: a non-empty host, a positive process id
 * and a start time that is null or exact. A recorded identity is read from a file anything could
 * have written, and a process id of 0 or below names a process group, not a process.
 */
function isIdentity(value: unknown): value is Identity {
	if (typeof value !== 'object' || value === null) return false;
	const { host, pid, startedAt } = value as Record<string, unknown>;
	if (typeof host !== 'string' || host === '') return false;
	if (typeof pid !== 'number' || !Number.isSafeInteger(pid) || pid <= 0) return false;
	return startedAt === null || (typeof startedAt === 'string' && isStartTime(startedAt));
}

/**
 * Whether the process `who` names still runs, is gone, or cannot be checked from here. It is gone
 * only on proof: no process has its id, or the one that does started at another time. An identity
 * that is not one as `ownIdentity` writes it cannot be checked (Roger #84966).
 */
export function liveness(who: unknown): Liveness {
	if (!isIdentity(who) || who.host !== hostname()) return 'unchecked';
	const found = probe(who.pid);
	if (found !== 'present') return found === 'absent' ? 'gone' : 'unchecked';
	const now = processStartMs(who.pid);
	// The process may have ended between the probe and the read of its start time.
	if (now === null) return probe(who.pid) === 'absent' ? 'gone' : 'unchecked';
	if (who.startedAt === null) return 'unchecked';
	return Date.parse(who.startedAt) === now ? 'runs' : 'gone';
}

/** An identity read from JSON, or null when the value is not one (`isIdentity`). */
export function asIdentity(value: unknown): Identity | null {
	return isIdentity(value) ? value : null;
}
