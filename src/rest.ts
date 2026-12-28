import { randomUUID } from 'node:crypto';
import { stat } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod';

import type { RestEvidenceTiming, RestRoomRead } from './rest-evidence.ts';
import type { Provider } from './store.ts';

import { recordRestEnded, recordResting } from './activity-history.ts';
import { readActivity, setOwnActivity } from './agent-activity.ts';
import { communicationState } from './communication-state.ts';
import { headDownView } from './head-down-model.ts';
import { isHibernated } from './hibernation.ts';
import {
	atomicWrite,
	errorCode,
	LockBusyError,
	locked,
	missing,
	optionalText,
} from './mail-files.ts';
import { currentAgent, operatorOnly, ownMailbox } from './mail-identity.ts';
import { runtimePath } from './mail-session.ts';
import { processAlive } from './process-owner.ts';
import { restEvidence } from './rest-evidence.ts';
import { requestRestStop, requireRestStopper, restStopStatus } from './rest-stop.ts';
import { assertRestStopTurn, RestStopRefusedError } from './rest-turn.ts';
import { listAgentSlugs } from './store.ts';

const schema = z.object({
	id: z.uuid(),
	mode: z.enum(['ready', 'stopped', 'wake-requested', 'waking', 'uncertain', 'awake']),
	board: z.string(),
	through: z.number().int().nonnegative(),
	nonce: z.string(),
	resume: z.boolean(),
	wakePid: z.number().int().positive().optional(),
	headDownConflict: z.uuid().optional(),
	reason: z.string(),
	waitingActivity: z.string().optional(),
	waitingScheduleIds: z.array(z.uuid()).optional(),
});
export type RestState = z.infer<typeof schema>;
const path = (name: string) => join(runtimePath(name), 'rest.json');
export async function readRest(name: string): Promise<RestState | undefined> {
	ownMailbox(name);
	return readRestState(name);
}

async function readRestState(name: string): Promise<RestState | undefined> {
	const raw = await optionalText(path(name));
	return raw === undefined ? undefined : schema.parse(JSON.parse(raw) as unknown);
}
async function save(name: string, state: RestState): Promise<void> {
	await atomicWrite(path(name), JSON.stringify(state));
	if (state.mode === 'ready')
		await recordResting(name, state.nonce, state.waitingActivity !== undefined);
	// The session's own end writes the line for a rest stop.
	else if (state.mode !== 'stopped') await recordRestEnded(name, () => readActivity(name));
}
export const REST_WAKE_INTERRUPTED = 'Wake interrupted; inspect the session and resume manually.';

/** Head-down entry takes this lock before its own record lock. */
export function withRestLock<T>(name: string, action: () => Promise<T>): Promise<T> {
	return locked(`${path(name)}.lock`, action);
}

/** Call from the authorized head-down transition while holding the rest lock. */
export async function assertRestAllowsHeadDown(name: string, nonce: string): Promise<void> {
	const state = await readRestState(name);
	assertRestWakeFinished(state);
	if (state?.nonce === nonce && ['ready', 'stopped', 'wake-requested'].includes(state.mode))
		throw new Error(
			'Cancel rest or wait for the rest wake to finish before entering head-down.',
		);
}

function assertRestWakeFinished(state: RestState | undefined): void {
	// A claimed wake can resume the seat under a new nonce before it finishes sending the notice.
	if (state?.mode !== 'waking') return;
	if (restWakeOwnerExited(state))
		throw new Error(
			'The rest wake owner exited. Run summon --rest cancel to record the interrupted wake.',
		);
	throw new Error('A rest wake is in progress. Wait for the wake to finish.');
}

function restWakeOwnerExited(
	state: RestState | undefined,
): state is RestState & { mode: 'waking'; wakePid: number } {
	return state?.mode === 'waking' && state.wakePid !== undefined && !processAlive(state.wakePid);
}

export interface RestRefreshTiming {
	evidence: RestEvidenceTiming;
	snapshotMs?: number;
	evidenceMs?: number;
	recheckMs?: number;
	lockWaitMs?: number;
}

async function lockRestRefresh<T>(
	name: string,
	timing: RestRefreshTiming | undefined,
	action: () => Promise<T>,
): Promise<T> {
	if (!timing) return locked(`${path(name)}.lock`, action);
	const started = performance.now();
	const lock = { entered: false };
	const recordWait = (): void => {
		timing.lockWaitMs = (timing.lockWaitMs ?? 0) + Math.round(performance.now() - started);
	};
	try {
		return await locked(`${path(name)}.lock`, () => {
			lock.entered = true;
			recordWait();
			return action();
		});
	} finally {
		if (!lock.entered) recordWait();
	}
}

function refreshableRest(state: RestState | undefined): state is RestState {
	return (
		state !== undefined &&
		(state.mode === 'ready' ||
			state.mode === 'stopped' ||
			(state.mode === 'wake-requested' && !state.resume))
	);
}

/**
 * The rest state read without a lock, or undefined when the lock is held or Windows denies a read.
 * The lock is looked at before and after the state, so a confirmation that starts in between and
 * hasn't saved yet is seen too.
 */
async function unlockedRest(name: string): Promise<{ state: RestState | undefined } | undefined> {
	const lock = `${path(name)}.lock`;
	try {
		if ((await optionalText(lock)) !== undefined) return undefined;
		const state = await readRest(name);
		return (await optionalText(lock)) === undefined ? { state } : undefined;
	} catch (error: unknown) {
		if (['EPERM', 'EBUSY', 'EACCES'].includes(errorCode(error) ?? '')) return undefined;
		throw error;
	}
}

export async function refreshRest(
	name: string,
	timing?: RestRefreshTiming,
	readRoom?: RestRoomRead,
): Promise<RestState | undefined> {
	ownMailbox(name);
	const started = timing ? performance.now() : 0;
	const current = await unlockedRest(name);
	if (current && !refreshableRest(current.state)) {
		if (timing) timing.snapshotMs = Math.round(performance.now() - started);
		return current.state;
	}
	return checkRest(name, timing, readRoom);
}

/**
 * A short locked snapshot protects against an in-flight confirmation. The expensive evidence scan
 * then runs outside the lock, so no check can starve an explicit command, and a state written
 * meanwhile wins over what the scan found.
 */
async function checkRest(
	name: string,
	timing?: RestRefreshTiming,
	readRoom?: RestRoomRead,
): Promise<RestState | undefined> {
	let started = timing ? performance.now() : 0;
	const mark = (stage: 'snapshotMs' | 'evidenceMs' | 'recheckMs'): void => {
		if (!timing) return;
		const now = performance.now();
		timing[stage] = Math.round(now - started);
		started = now;
	};
	const observed = await lockRestRefresh(name, timing, async () => ({
		state: await readRest(name),
		version: await restVersion(name),
	}));
	mark('snapshotMs');
	const state = observed.state;
	if (!refreshableRest(state)) return state;
	let next = await refreshedState(name, state, timing?.evidence, readRoom);
	// Shared evidence can avoid redundant observations, but cannot authorize a wake.
	if (readRoom && next !== state && next.mode === 'wake-requested')
		next = await refreshedState(name, state, timing?.evidence);
	mark('evidenceMs');
	const result = await lockRestRefresh(name, timing, async () => {
		const current = await readRest(name);
		if (
			(await restVersion(name)) !== observed.version ||
			JSON.stringify(current) !== JSON.stringify(state)
		)
			return current;
		if (next !== state) await save(name, next);
		return next;
	});
	mark('recheckMs');
	return result;
}

async function restVersion(name: string): Promise<string> {
	try {
		const info = await stat(path(name), { bigint: true });
		return `${info.dev}:${info.ino}:${info.size}:${info.birthtimeNs}:${info.mtimeNs}`;
	} catch (error: unknown) {
		if (missing(error)) return '';
		throw error;
	}
}

async function refreshedState(
	name: string,
	state: RestState,
	timing?: RestEvidenceTiming,
	readRoom?: RestRoomRead,
): Promise<RestState> {
	const endedRest = await restEndedByHeadDown(name, state);
	if (endedRest) return endedRest;
	if (state.mode === 'wake-requested') return state;
	if (await isHibernated(name))
		return { ...state, mode: 'awake', resume: false, reason: 'Hibernated by operator' };
	const evidence = await restEvidence(
		name,
		state.through,
		false,
		state.waitingActivity,
		state.mode === 'stopped',
		state.waitingScheduleIds,
		timing,
		readRoom,
	);
	if (evidence.nonce !== state.nonce)
		return {
			...state,
			mode: 'awake',
			resume: false,
			reason: 'A new launch needs its own rest confirmation',
		};
	const reason =
		evidence.reason ||
		(evidence.board !== state.board ? 'Your cards or approval decisions changed' : '');
	return reason
		? { ...state, mode: 'wake-requested', resume: state.mode === 'stopped', reason }
		: state;
}

async function restEndedByHeadDown(name: string, state: RestState): Promise<RestState | undefined> {
	if (state.mode !== 'ready' && (state.mode !== 'wake-requested' || state.resume)) return;
	const headDown = await headDownView(name);
	if (headDown?.phase === 'active' && (await readActivity(name))?.nonce === state.nonce)
		return {
			...state,
			mode: 'awake',
			resume: false,
			headDownConflict: headDown.id,
			reason: 'Rest ended because head-down is active; queued notices remain held.',
		};
	return undefined;
}

/** A paused receiver can repair a legacy conflict without evaluating or delivering other work. */
export async function recoverRestHeadDownConflict(name: string): Promise<void> {
	const observed = await readRest(name);
	if (!observed || !(await restEndedByHeadDown(name, observed))) return;
	await withRestLock(name, async () => {
		const state = await readRest(name);
		if (state?.id !== observed.id) return;
		const ended = await restEndedByHeadDown(name, state);
		if (ended) await save(name, ended);
	});
}

export async function restSuppressed(name: string): Promise<boolean> {
	ownMailbox(name);
	try {
		// Asked for every teammate about once a second, so an awake one costs no lock.
		const state = await refreshRest(name);
		return state?.mode === 'ready' || state?.mode === 'stopped';
	} catch (error: unknown) {
		// A concurrent confirmation/stop must settle before an automatic notice can proceed.
		if (error instanceof LockBusyError) return true;
		throw error;
	}
}

/**
 * A rest stop or resume owns this seat's wake, and so does a confirmed rest while the seat runs.
 * `ready` can outlive its window, so the caller checks that. The Room scan must never wait here.
 */
export async function restMentionStartGate(
	name: string,
): Promise<'clear' | 'ready' | 'rest' | 'uncertain' | 'busy'> {
	ownMailbox(name);
	try {
		const state = await locked(`${path(name)}.lock`, () => readRest(name), 1);
		if (state?.mode === 'uncertain' && state.resume) return 'uncertain';
		if (state?.mode === 'ready') return 'ready';
		if (
			state?.mode === 'stopped' ||
			(state?.resume === true && (state.mode === 'wake-requested' || state.mode === 'waking'))
		)
			return 'rest';
		return 'clear';
	} catch (error: unknown) {
		if (error instanceof LockBusyError) return 'busy';
		throw error;
	}
}

/** Only a new operator-started session resolves a failed automatic resume. */
export async function resolveRestAfterManualStart(name: string, nonce: string): Promise<void> {
	operatorOnly();
	const observed = await readRest(name);
	if (observed?.mode !== 'uncertain' || !observed.resume) return;
	await withRestLock(name, async () => {
		const current = await readRest(name);
		if (current?.mode !== 'uncertain' || !current.resume || current.id !== observed.id) return;
		await save(name, {
			...current,
			mode: 'awake',
			nonce,
			resume: false,
			reason: 'Operator started a new session',
		});
	});
}

export async function restCommand(args: string[]): Promise<void> {
	if (args[0] === 'stop' && args.length === 3 && args[1] && args[2]) {
		console.log(JSON.stringify(await requestRestStop(args[1], args[2])));
		return;
	}
	if (args[0] === 'stop-status' && args.length === 2 && args[1]) {
		console.log(JSON.stringify((await restStopStatus(args[1])) ?? null));
		return;
	}
	if (args[0] === 'candidates' && args.length === 1) {
		const actor = await requireRestStopper();
		const candidates: { name: string; confirmation: string }[] = [];
		for (const name of await listAgentSlugs()) {
			if (name === actor) continue;
			const raw = await optionalText(path(name));
			if (!raw) continue;
			const result = schema.safeParse(JSON.parse(raw) as unknown);
			if (result.success && result.data.mode === 'ready')
				candidates.push({ name, confirmation: result.data.id });
		}
		console.log(JSON.stringify(candidates));
		return;
	}
	const name = currentAgent();
	if (args.length !== 1 || !['ready', 'cancel', 'status'].includes(args[0] ?? ''))
		throw new Error('Usage: summon --rest ready|cancel|status');
	if (args[0] === 'status') {
		const state = await refreshRest(name);
		const currentLaunchNonce = (await readActivity(name))?.nonce || null;
		console.log(
			JSON.stringify(
				state
					? {
							...state,
							currentLaunchNonce,
							confirmationIsCurrentLaunch:
								currentLaunchNonce === null
									? null
									: state.nonce === currentLaunchNonce,
						}
					: null,
			),
		);
		return;
	}
	const result = await locked(`${path(name)}.lock`, async () => {
		const previous = await readRest(name);
		if (args[0] === 'cancel' && restWakeOwnerExited(previous)) {
			await save(name, finishedRestWake(previous, REST_WAKE_INTERRUPTED));
			return REST_WAKE_INTERRUPTED;
		}
		assertRestWakeFinished(previous);
		if (args[0] === 'cancel') {
			if (previous) await save(name, { ...previous, mode: 'awake', resume: false });
			return 'Rest confirmation canceled.';
		}
		if (await isHibernated(name)) throw new Error('Hibernation takes precedence over rest.');
		// Resting is one command: every other reason is checked first, and only then is the
		// caller's own status set to idle "Ready", so a refusal leaves the status as it was. A
		// raised hand is preserved byte-for-byte and bound to this explicit confirmation instead.
		const evidence = await restEvidence(name, undefined, true);
		if (!evidence.nonce || evidence.nonce !== process.env.SUMMON_NONCE)
			throw new Error('Activity belongs to another launch.');
		if (evidence.reason) throw new Error(`Cannot confirm rest: ${evidence.reason}.`);
		if (await headDownView(name))
			throw new Error('Head-down is pending or active. End it before confirming rest.');
		// The idle write is conditional on the activity the evidence was based on: a status written
		// in between (new work, a raised hand) must survive, and rest must not rest on stale evidence.
		const priorActivity = await setOwnActivity(
			name,
			'idle',
			'Ready',
			(previous) =>
				JSON.stringify(previous) !== evidence.activitySnapshot
					? 'Cannot confirm rest: your status changed while rest was being checked. Run summon --rest ready again if you are still ready.'
					: previous.state === 'needs-user'
						? { preserve: true }
						: undefined,
			false,
		);
		const waitingActivity =
			priorActivity === 'needs-user' ? evidence.activitySnapshot : undefined;
		const waitingScheduleIds =
			priorActivity === 'needs-user' ? evidence.dueScheduleIds : undefined;
		const id =
			previous?.mode === 'ready' &&
			previous.nonce === evidence.nonce &&
			previous.board === evidence.board &&
			previous.waitingActivity === waitingActivity &&
			JSON.stringify(previous.waitingScheduleIds) === JSON.stringify(waitingScheduleIds) &&
			previous.through === evidence.through
				? previous.id
				: randomUUID();
		await save(name, {
			id,
			mode: 'ready',
			board: evidence.board,
			through: evidence.through,
			nonce: evidence.nonce,
			resume: false,
			reason: '',
			...(waitingActivity === undefined ? {} : { waitingActivity }),
			...(waitingScheduleIds === undefined ? {} : { waitingScheduleIds }),
		});
		return 'Ready to rest confirmed. The operator or a delegated teammate can stop this session.';
	});
	console.log(result);
}

/** Revalidate the exact confirmation shown in the UI before invoking the ordinary stop action. */
export async function stopForRest(
	name: string,
	id: string,
	stop: (nonce: string) => Promise<void>,
	provider: Provider,
): Promise<void> {
	operatorOnly();
	await refreshRest(name);
	await locked(`${path(name)}.lock`, async () => {
		const state = await readRest(name);
		if (state?.mode !== 'ready' || state.id !== id)
			throw new Error('Rest confirmation changed; refresh the roster.');
		const evidence = await restEvidence(
			name,
			state.through,
			false,
			state.waitingActivity,
			false,
			state.waitingScheduleIds,
		);
		if (
			(await isHibernated(name)) ||
			evidence.reason ||
			evidence.board !== state.board ||
			evidence.nonce !== state.nonce
		)
			throw new Error('New work or hibernation invalidated rest confirmation.');
		await assertRestStopTurn(provider, name, state.nonce);
		try {
			await stop(state.nonce);
		} catch (error: unknown) {
			if (error instanceof RestStopRefusedError) throw error;
			await save(name, {
				...state,
				mode: 'uncertain',
				resume: false,
				reason: 'Stop failed; inspect the session before confirming rest again.',
			});
			throw error;
		}
		await save(name, { ...state, mode: 'stopped', resume: true });
	});
}

export async function claimRestWake(name: string, id: string): Promise<RestState | undefined> {
	operatorOnly();
	return locked(`${path(name)}.lock`, async () => {
		const state = await readRest(name);
		if (
			state?.mode !== 'wake-requested' ||
			state.id !== id ||
			(await communicationState()).paused ||
			(await isHibernated(name))
		)
			return;
		const endedRest = await restEndedByHeadDown(name, state);
		if (endedRest) {
			await save(name, endedRest);
			return;
		}
		await save(name, { ...state, mode: 'waking', wakePid: process.pid });
		return state;
	});
}

export async function finishRestWake(name: string, id: string, failure?: string): Promise<void> {
	operatorOnly();
	await locked(`${path(name)}.lock`, async () => {
		const state = await readRest(name);
		if (state?.id !== id || state.mode !== 'waking') return;
		await save(name, finishedRestWake(state, failure));
	});
}

function finishedRestWake(state: RestState, failure?: string): RestState {
	return {
		...state,
		mode: failure ? 'uncertain' : 'awake',
		resume: Boolean(failure) && state.resume,
		reason: failure ?? state.reason,
	};
}
