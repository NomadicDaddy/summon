import { join } from 'node:path';

import { paneEnterAfter, paneEnterEnded } from './claude-pane-enter.ts';
import { observedRelease, releaseFor, withoutRelease } from './claude-release-token.ts';
import { claudeTurnEventSchema, claudeTurnRecordSchema } from './claude-turn-schema.ts';
import { traceEvent, traceSwap } from './claude-turn-trace.ts';
import { atomicWrite, locked, optionalText } from './mail-files.ts';
import { ownMailbox } from './mail-identity.ts';
import { runtimePath } from './mail-session.ts';
import { assertInputCurrent, NotificationNotSentError } from './notification-delivery.ts';

export { claudeTurnEventSchema };

export function pathFor(name: string, nonce: string): string {
	ownMailbox(name);
	if (!/^[a-z0-9-]+$/i.test(nonce)) throw new Error('Invalid launch nonce.');
	return join(runtimePath(name), `${nonce}.claude-turn`);
}

export async function claudeTurn(name: string, nonce: string) {
	const raw = await optionalText(pathFor(name, nonce));
	if (raw === undefined) return undefined;
	try {
		const state = claudeTurnRecordSchema.parse(JSON.parse(raw) as unknown);
		if (state.nonce === nonce) return state;
	} catch {
		/* Never echo provider payloads or metadata-file contents. */
	}
	throw new Error('Invalid Claude turn observation; notices remain queued.');
}

export async function initializeClaudeTurn(
	name: string,
	nonce: string,
	thread: string,
	observer?: string,
): Promise<void> {
	const path = pathFor(name, nonce);
	await locked(`${path}.lock`, async () => {
		const current = await claudeTurn(name, nonce);
		if (current && current.thread !== thread)
			throw new Error('Claude turn belongs to another thread.');
		if (current && observer === undefined) return;
		if (observer === undefined) return;
		const next = claudeTurnRecordSchema.parse({
			version: 2,
			nonce,
			thread,
			observer,
			epoch: (current?.epoch ?? 0) + 1,
			sequence: 0,
			generation: (current?.generation ?? 0) + 1,
			phase: 'unknown',
			turn: null,
			draft: true,
			attached: false,
			compactions: 0,
		});
		await atomicWrite(path, JSON.stringify(next));
		await traceSwap(
			path,
			'initialize',
			current,
			next,
			`observer issued at epoch ${next.epoch}`,
		);
	});
}

/** An authenticated module attachment withdraws prior idle before its core can start. */
export function attachClaudeObserver(
	name: string,
	nonce: string,
	observer: string,
	thread: string,
): Promise<number>;
export function attachClaudeObserver(
	name: string,
	nonce: string,
	observer: string,
	thread: string,
	recoverFrom: number | undefined,
): Promise<number | undefined>;
export async function attachClaudeObserver(
	name: string,
	nonce: string,
	observer: string,
	thread: string,
	recoverFrom?: number,
): Promise<number | undefined> {
	const path = pathFor(name, nonce);
	return locked(`${path}.lock`, async () => {
		const state = await claudeTurn(name, nonce);
		if (!state || state.observer !== observer || state.thread !== thread)
			throw new Error('Claude attachment belongs to another observer or session.');
		if (recoverFrom !== undefined) {
			// A lost response can repeat the same attachment before any observation uses it.
			if (state.recoveredFrom === recoverFrom && state.attached && state.sequence === 0)
				return state.epoch;
			if (state.epoch !== recoverFrom || state.attached || state.phase === 'busy') return;
		}
		const epoch = state.epoch + 1;
		const next = {
			...withoutRelease(state),
			emptyEnter: undefined,
			paneEnter: undefined,
			epoch,
			sequence: 0,
			generation: state.generation + 1,
			phase: 'unknown' as const,
			turn: null,
			attached: true,
			recoveredFrom: recoverFrom,
			draft: true,
			compactions: 0,
		};
		await atomicWrite(path, JSON.stringify(next));
		await traceSwap(path, 'attach-observer', state, next, `attached at epoch ${epoch}`);
		return epoch;
	});
}

export async function claudeNoticeAllowed(name: string, nonce: string): Promise<boolean> {
	const state = await claudeTurn(name, nonce);
	return (
		!!state &&
		state.attached &&
		state.phase === 'idle' &&
		!state.draft &&
		state.compactions === 0
	);
}

/** The rollback undoes an unsent notice; only the Window's terminal path mints a release token. */
export async function reserveClaudeNotice(
	name: string,
	nonce: string,
	releasable = false,
): Promise<
	(() => Promise<void>) & {
		token?: string | undefined;
		submit: (send: () => Promise<void>, revalidate?: () => Promise<boolean>) => Promise<void>;
	}
> {
	const path = pathFor(name, nonce);
	return locked(`${path}.lock`, async () => {
		const found = await claudeTurn(name, nonce);
		if (!found || !(await claudeNoticeAllowed(name, nonce)))
			throw new Error('Claude is awaiting verified turn completion or a clear draft.');
		const state = withoutRelease(found);
		const reserved = {
			...releaseFor(state, releasable),
			emptyEnter: undefined,
			phase: 'busy' as const,
			turn: null,
		};
		await atomicWrite(path, JSON.stringify({ ...reserved, generation: state.generation + 1 }));
		await traceSwap(path, 'notice-reserve', state, reserved, 'busy until native start');
		const rollback = async (): Promise<void> => {
			await locked(`${path}.lock`, async () => {
				const current = await claudeTurn(name, nonce);
				if (current?.generation !== state.generation + 1) return;
				await atomicWrite(path, JSON.stringify({ ...state, sequence: current.sequence }));
				await traceSwap(
					path,
					'notice-restore',
					current,
					state,
					'unsent notice rolled back',
				);
			});
		};
		const submit = (
			send: () => Promise<void>,
			revalidate?: () => Promise<boolean>,
		): Promise<void> =>
			locked(`${path}.lock`, async () => {
				const current = await claudeTurn(name, nonce).catch((error: unknown) => {
					throw new NotificationNotSentError(
						'Claude reservation could not be verified.',
						{
							cause: error,
						},
					);
				});
				if (current?.generation !== state.generation + 1 || current.draft)
					throw new NotificationNotSentError('Claude reservation changed before input.');
				if (revalidate) await assertInputCurrent(revalidate);
				await send();
			});
		return Object.assign(rollback, { token: reserved.release?.token, submit });
	});
}

/** The writer returns undefined if it skipped the write, or true if the tracked pane was empty. */
export async function claudeInputSubmitted(
	name: string,
	nonce: string,
	writeEnter?: () => boolean | undefined,
): Promise<void> {
	const path = pathFor(name, nonce);
	await locked(`${path}.lock`, async () => {
		const state = await claudeTurn(name, nonce);
		if (!state) {
			writeEnter?.();
			return;
		}
		const submitted = {
			...withoutRelease(state),
			emptyEnter: undefined,
			paneEnter: paneEnterAfter(state),
			phase: 'busy' as const,
			turn: null,
			generation: state.generation + 1,
		};
		await atomicWrite(path, JSON.stringify(submitted));
		await traceSwap(path, 'human-submit', state, submitted, 'busy until native start');
		// Keep observation locked across the write so a failed or skipped Enter cannot arm recovery.
		const input = writeEnter?.();
		if (
			input !== undefined &&
			state.attached &&
			state.phase === 'busy' &&
			state.turn &&
			!state.pendingPaneInput
		) {
			const since = new Date(Date.now()).toISOString();
			// The watchdog reads turn state too. Defer loading its store until an actual pane write.
			const watchdog = await import('./response-watchdog-store.ts')
				.then(({ responseStatus }) => responseStatus(name, nonce))
				.catch(() => undefined);
			// The input is already written. An unavailable diagnostic must not trigger a retry.
			if (watchdog !== undefined) {
				const pendingPaneInput = {
					since,
					predecessor: state.turn,
					episode: watchdog?.expectations.length
						? { when: 'current', id: watchdog.id }
						: { when: 'next', after: watchdog?.retiredEpisodeId ?? null },
				};
				await atomicWrite(path, JSON.stringify({ ...submitted, pendingPaneInput })).catch(
					() => {},
				);
			}
		}
		if (
			input &&
			state.attached &&
			state.phase === 'idle' &&
			state.turn === null &&
			!state.draft &&
			!state.release &&
			state.compactions === 0
		)
			await atomicWrite(path, JSON.stringify({ ...submitted, emptyEnter: true }));
		// An Enter on a pane tracked as empty begins nothing, so the ended turn stays ended.
		if (input && state.paneEnter?.ended)
			await atomicWrite(path, JSON.stringify({ ...submitted, paneEnter: state.paneEnter }));
	});
}

export async function invalidateClaudeTurn(
	name: string,
	nonce: string,
	observer: string,
): Promise<void> {
	const path = pathFor(name, nonce);
	await locked(`${path}.lock`, async () => {
		const state = await claudeTurn(name, nonce);
		if (state?.observer !== observer) return;
		const next = {
			...withoutRelease(state),
			emptyEnter: undefined,
			paneEnter: undefined,
			pendingPaneInput: undefined,
			phase: phaseAfterDetachment(state),
			turn: null,
			attached: false,
			draft: true,
		};
		await atomicWrite(path, JSON.stringify({ ...next, generation: state.generation + 1 }));
		await traceSwap(
			path,
			'invalidate',
			state,
			next,
			'observation lost; detached until reattached',
		);
	});
}

function phaseAfterDetachment(
	state: NonNullable<Awaited<ReturnType<typeof claudeTurn>>>,
): 'busy' | 'unknown' {
	// A gap cannot cancel a pane submission or a reservation waiting for its native start.
	return state.phase === 'busy' && state.turn === null && !state.emptyEnter ? 'busy' : 'unknown';
}

/** Only the owned authenticated bridge supplies this ordered metadata, never an agent status. */
export async function observeClaudeTurn(
	name: string,
	nonce: string,
	observer: string,
	input: unknown,
): Promise<boolean> {
	const event = claudeTurnEventSchema.parse(input);
	const path = pathFor(name, nonce);
	return locked(`${path}.lock`, async () => {
		const state = await claudeTurn(name, nonce);
		if (!state || state.observer !== observer) return false;
		if (event.session !== state.thread)
			throw new Error('Claude observation belongs to another session.');
		if (event.epoch < state.epoch) {
			await traceEvent(path, event, state, state, 'ignored: older attachment epoch');
			return false;
		}
		if (event.epoch > state.epoch)
			throw new Error('Claude observation has an unissued attachment generation.');
		if (event.sequence <= state.sequence) {
			await traceEvent(path, event, state, state, 'ignored: repeated sequence');
			return !state.attached;
		}
		const ordered = event.sequence === state.sequence + 1;
		if (
			ordered &&
			event.kind === 'complete' &&
			(event.superseded || state.turn !== event.turn)
		) {
			// An unclassified native completion still spends provisional Enter-release proof.
			const next = event.superseded
				? { ...state, sequence: event.sequence }
				: {
						...withoutRelease(state),
						emptyEnter: undefined,
						paneEnter: paneEnterEnded(state, event.turn),
						sequence: event.sequence,
						generation: state.generation + 1,
					};
			if (event.completed && event.turn && state.pendingPaneInput?.predecessor === event.turn)
				next.pendingPaneInput = { ...state.pendingPaneInput, predecessor: null };
			await atomicWrite(path, JSON.stringify(next));
			await traceEvent(
				path,
				event,
				state,
				next,
				event.superseded ? 'ignored: superseded completion' : 'ordered',
			);
			return !state.attached;
		}
		const next = {
			...observedRelease(state, event.kind, event.draft, ordered),
			emptyEnter:
				ordered && event.kind === 'draft' && !event.draft && event.turn === null
					? state.emptyEnter
					: undefined,
			paneEnter:
				ordered && ['draft', 'idle', 'compact-start', 'compact-end'].includes(event.kind)
					? state.paneEnter
					: undefined,
			sequence: event.sequence,
			draft: event.kind === 'idle' ? state.draft : event.draft,
			generation: state.generation + 1,
		};
		if (!ordered || event.kind === 'unknown' || event.kind === 'end') {
			// An ordered native end retires prior input. A gap alone cannot settle it.
			next.phase = ordered && event.kind === 'end' ? 'unknown' : phaseAfterDetachment(state);
			next.turn = null;
			next.attached = false;
			next.pendingPaneInput = undefined;
			if (event.kind === 'complete' && event.superseded && state.phase === 'busy') {
				// The gap withdraws eligibility. This completion says nothing about the newer turn.
				next.phase = 'busy';
				next.turn = state.turn;
			} else if (event.kind === 'start' && event.turn) {
				// Uncertain ordering can withhold delivery, but never turn an observed start idle.
				next.phase = 'busy';
				next.turn = event.turn;
			}
		} else if (event.kind === 'attach' && state.sequence === 0) {
			next.phase = 'unknown';
			next.turn = null;
			next.attached = true;
			next.pendingPaneInput = undefined;
		} else if (event.kind === 'start' && event.turn) {
			// Track native progress while detached without making a notice eligible.
			next.phase = 'busy';
			next.turn = event.turn;
			next.pendingPaneInput = undefined;
		} else if (
			state.attached &&
			event.kind === 'idle' &&
			(state.phase === 'unknown' ||
				(state.phase === 'busy' &&
					!state.release &&
					((state.emptyEnter && !state.draft) || state.paneEnter?.ended))) &&
			state.turn === null &&
			event.turn === null &&
			state.compactions === 0 &&
			!event.draft
		) {
			next.phase = 'idle';
			next.draft = false;
			next.paneEnter = undefined;
			next.pendingPaneInput = undefined;
		} else if (event.kind === 'submit') {
			next.phase = 'busy';
			next.pendingPaneInput = undefined;
			// Only native submission can restore a turn invalidated before physical Enter.
			next.turn = state.attached ? event.turn : null;
		} else if (state.attached && event.kind === 'compact-start') {
			next.compactions++;
		} else if (state.attached && event.kind === 'compact-end') {
			if (state.compactions === 0) {
				next.phase = 'unknown';
				next.attached = false;
			} else next.compactions--;
		} else if (event.kind === 'complete' && state.turn === event.turn && event.turn) {
			next.phase = event.completed ? 'idle' : 'unknown';
			next.turn = null;
		}
		await atomicWrite(path, JSON.stringify(next));
		await traceEvent(path, event, state, next, ordered ? 'ordered' : 'gap');
		return !next.attached;
	});
}
