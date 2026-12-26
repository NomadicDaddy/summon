import type { CommunicationSendTiming } from '../communication-gate.ts';
import type { RestRoomRead } from '../rest-evidence.ts';
import type { RestRefreshTiming } from '../rest.ts';
import type { Team } from './team.ts';

import { automaticInterruptionsPaused } from '../automatic-interruptions.ts';
import { communicationState } from '../communication-state.ts';
import { isHibernated } from '../hibernation.ts';
import { cachedLocalEvents } from '../local-room.ts';
import { LockBusyError } from '../mail-files.ts';
import { sendMessage } from '../mailbox.ts';
import { splitManagers } from '../managers-first.ts';
import { processAlive } from '../process-owner.ts';
import { processRestStops } from '../rest-stop.ts';
import {
	claimRestWake,
	finishRestWake,
	recoverRestHeadDownConflict,
	refreshRest,
	REST_WAKE_INTERRUPTED,
	stopForRest,
} from '../rest.ts';
import { listAgentSlugs } from '../store.ts';
import { nudgeRest } from './rest-nudge.ts';
import { stopRestSession } from './rest-stop.ts';
import { clearWakeError, reportWakeError } from './team-wake-errors.ts';

interface RestWakeTiming extends RestRefreshTiming {
	claimMs?: number;
	clearWakeErrorMs?: number;
	failureFinishMs?: number;
	finishMs?: number;
	interruptionsMs?: number;
	hibernationMs?: number;
	nudgeMs?: number;
	notice?: CommunicationSendTiming;
	noticeMs?: number;
	refreshMs?: number;
	resumeMs?: number;
}

type WakeStep =
	'claimMs' | 'clearWakeErrorMs' | 'failureFinishMs' | 'finishMs' | 'noticeMs' | 'resumeMs';

function timeWakeStep<T>(
	timing: RestWakeTiming | undefined,
	step: WakeStep,
	run: () => Promise<T>,
): Promise<T> {
	if (!timing) return run();
	const started = performance.now();
	return run().finally(() => {
		timing[step] = Math.round(performance.now() - started);
	});
}

const REST_OWNER_WORKERS = 4;
const restPolls = new WeakMap<Team, { owners: Set<string>; stopping: boolean }>();

export interface RestScanDiagnostic {
	sharedRoomReads: number;
	stopRequestsMs: number;
	listOwnersMs: number;
	ownerCount: number;
	ownersAlreadyChecking: number;
	otherOwnersMs: number;
	slowestOwners: {
		name: string;
		durationMs: number;
		wakeMs: number;
		wakeChecks?: RestWakeTiming;
		errorMs: number;
		outcome: 'woken' | 'unchanged' | 'lock-busy' | 'failed';
	}[];
}

/** Bounded, content-free timings for the existing mention-scan diagnostic. */
export async function tickRest(
	team: Team,
	onDiagnostic?: (diagnostic: RestScanDiagnostic) => void,
): Promise<void> {
	if (team.closing || (await communicationState()).paused) return;
	let active = restPolls.get(team);
	if (!active) {
		active = { owners: new Set<string>(), stopping: false };
		restPolls.set(team, active);
	}
	const polling = active;
	const diagnostic: RestScanDiagnostic = {
		sharedRoomReads: 0,
		stopRequestsMs: 0,
		listOwnersMs: 0,
		ownerCount: 0,
		ownersAlreadyChecking: 0,
		otherOwnersMs: 0,
		slowestOwners: [],
	};
	const owners: RestScanDiagnostic['slowestOwners'] = [];
	const failures: unknown[] = [];
	let room: ReturnType<RestRoomRead> | undefined;
	const readRoom: RestRoomRead = () => {
		if (!room) {
			diagnostic.sharedRoomReads++;
			room = cachedLocalEvents();
		}
		return room;
	};
	let stops: Promise<void> | undefined;
	if (!polling.stopping) {
		polling.stopping = true;
		const stopStarted = performance.now();
		stops = processRestStops(
			async (name, confirmation) => {
				const session = team.sessions.get(name);
				if (session?.agent.status !== 'running')
					throw new Error(
						`${name}: session is not running in this Team Window. External sessions are not stopped.`,
					);
				await stopForRest(
					name,
					confirmation,
					(nonce) => stopRestSession(team, name, nonce),
					session.agent.provider,
				);
			},
			(error, name) => team.error(error, name),
		)
			.catch((error: unknown) => {
				failures.push(error);
			})
			.finally(() => {
				diagnostic.stopRequestsMs = Math.round(performance.now() - stopStarted);
				polling.stopping = false;
			});
	}
	try {
		const listStarted = performance.now();
		// The PM's rest ends before anybody else's when one post addresses the whole team.
		const { managers, others } = await splitManagers(await listAgentSlugs());
		const names = [...managers, ...others];
		diagnostic.listOwnersMs = Math.round(performance.now() - listStarted);
		diagnostic.ownerCount = names.length;
		const checkOwner = async (name: string): Promise<void> => {
			const ownerStarted = performance.now();
			const wakeChecks: RestWakeTiming | undefined = onDiagnostic
				? { evidence: {} }
				: undefined;
			let wakeMs = 0;
			let errorMs = 0;
			let outcome: (typeof owners)[number]['outcome'] = 'unchanged';
			try {
				const wakeStarted = performance.now();
				try {
					if (await tickRestOwner(team, name, readRoom, wakeChecks)) {
						outcome = 'woken';
						await timeWakeStep(wakeChecks, 'clearWakeErrorMs', () =>
							clearWakeError(`${name} rest wake`, name),
						);
					}
				} finally {
					wakeMs = Math.round(performance.now() - wakeStarted);
				}
			} catch (error: unknown) {
				// A concurrent ready/stop transaction is not a failed wake. The next tick retries.
				if (error instanceof LockBusyError) outcome = 'lock-busy';
				else {
					outcome = 'failed';
					const errorStarted = performance.now();
					try {
						await reportWakeError(team, `${name} rest wake`, error, name);
					} catch (persistError: unknown) {
						failures.push(persistError);
					} finally {
						errorMs = Math.round(performance.now() - errorStarted);
					}
				}
			} finally {
				owners.push({
					name,
					durationMs: Math.round(performance.now() - ownerStarted),
					wakeMs,
					...(wakeChecks ? { wakeChecks } : {}),
					errorMs,
					outcome,
				});
			}
		};
		const queue = names.values();
		diagnostic.ownersAlreadyChecking = polling.owners.size;
		const workers = await Promise.allSettled(
			Array.from(
				{ length: Math.min(names.length, REST_OWNER_WORKERS - polling.owners.size) },
				async () => {
					for (const name of queue) {
						if (polling.owners.has(name)) continue;
						polling.owners.add(name);
						try {
							await checkOwner(name);
						} finally {
							polling.owners.delete(name);
						}
					}
				},
			),
		);
		for (const worker of workers)
			if (worker.status === 'rejected') failures.push(worker.reason);
	} finally {
		await stops;
		owners.sort(
			(left, right) =>
				right.durationMs - left.durationMs || left.name.localeCompare(right.name),
		);
		diagnostic.slowestOwners = owners.slice(0, 8);
		diagnostic.otherOwnersMs = owners
			.slice(8)
			.reduce((sum, owner) => sum + owner.durationMs, 0);
		try {
			onDiagnostic?.(diagnostic);
		} catch (error: unknown) {
			team.error(error);
		}
	}
	if (failures.length) throw new AggregateError(failures, 'Rest scans failed.');
}

async function tickRestOwner(
	team: Team,
	name: string,
	readRoom: RestRoomRead,
	timing?: RestWakeTiming,
): Promise<boolean> {
	if (team.closing || (await communicationState()).paused) return false;
	let started = timing ? performance.now() : 0;
	const mark = (stage: 'hibernationMs' | 'interruptionsMs' | 'nudgeMs' | 'refreshMs'): void => {
		if (!timing) return;
		const now = performance.now();
		timing[stage] = Math.round(now - started);
		started = now;
	};
	const paused = await automaticInterruptionsPaused(name);
	mark('interruptionsMs');
	if (paused) {
		await recoverRestHeadDownConflict(name);
		return false;
	}
	const hibernated = await isHibernated(name);
	mark('hibernationMs');
	if (hibernated) return false;
	const state = await refreshRest(name, timing, readRoom);
	mark('refreshMs');
	if (state?.mode === 'waking' && !processAlive(state.wakePid ?? 0)) {
		await timeWakeStep(timing, 'failureFinishMs', () =>
			finishRestWake(name, state.id, REST_WAKE_INTERRUPTED),
		);
		team.error(`${name}: interrupted rest wake requires inspection.`, name);
		return false;
	}
	if (state?.mode !== 'wake-requested') {
		if (!state || state.mode === 'awake') {
			await nudgeRest(team, name);
			mark('nudgeMs');
		}
		return false;
	}
	if (!state.resume && team.sessions.get(name)?.agent.status !== 'running') return false;
	const claimed = await timeWakeStep(timing, 'claimMs', () => claimRestWake(name, state.id));
	if (!claimed) return false;
	try {
		if (claimed.reason !== 'Activity is not idle' || claimed.resume) {
			if (claimed.resume)
				await timeWakeStep(timing, 'resumeMs', () => team.start(name, false, 'rest-work'));
			const session = team.sessions.get(name);
			if (session?.agent.status !== 'running')
				throw new Error(`${name}: session is not running in this Team Window.`);
			const message = `Rest ended: ${claimed.reason}. Run summon --checkpoint with your retained receipt and check your own cards and schedules. Work only within existing authority.`;
			const sendTiming = timing ? (timing.notice = {}) : undefined;
			await timeWakeStep(timing, 'noticeMs', () =>
				sendMessage(name, name, message, {
					id: claimed.id,
					...(sendTiming ? { sendTiming } : {}),
					system: {
						purpose: 'rest-ended',
						nonce: session.launch.nonce,
						confirmation: claimed.id,
						previousActivityNonce: session.previousActivityNonce ?? null,
					},
				}),
			);
		}
		await timeWakeStep(timing, 'finishMs', () => finishRestWake(name, claimed.id));
		return true;
	} catch (error: unknown) {
		await timeWakeStep(timing, 'failureFinishMs', () =>
			finishRestWake(
				name,
				claimed.id,
				'Wake failed; inspect the session and resume manually.',
			),
		);
		await reportWakeError(team, `${name} rest wake`, error, name);
		return false;
	}
}
