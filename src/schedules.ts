import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { z } from 'zod';

import type { ScheduleAvailability } from './schedule-deferral.ts';
import type {
	PublicScheduleState,
	RunDeferral,
	Schedule,
	ScheduledRun,
	State,
} from './schedule-store.ts';

import { readActivity, withActiveSeatWrite } from './agent-activity.ts';
import { communicationState } from './communication-state.ts';
import { isHibernated } from './hibernation.ts';
import { cachedLocalEvents } from './local-room.ts';
import { atomicWrite, locked, optionalText } from './mail-files.ts';
import { currentAgent, operatorOnly } from './mail-identity.ts';
import { sendMessage } from './mailbox.ts';
import { roomCache } from './room-cache.ts';
import { askRoom } from './room-question-access.ts';
import { deferSchedule } from './schedule-deferral.ts';
import { warnScheduleSize } from './schedule-size-warning.ts';
import {
	decodeScheduleState,
	emptyState,
	encodeScheduleState,
	promptHash,
	runDeferral,
	scheduleInput,
	scheduleText,
	storeScheduleState,
} from './schedule-store.ts';
import { loadAgent, slugFor, storageRoot } from './store.ts';
import { admitWork, finishAdmittedWork } from './work-admission.ts';

const path = (): string => join(storageRoot(), 'schedules', 'state.json');
const deferredRunsPath = (): string => join(storageRoot(), 'schedules', 'run-deferrals.json');
const deferralHistory = z.record(z.uuid(), z.array(runDeferral).min(1));
type DeferralHistory = z.infer<typeof deferralHistory>;

async function readRunDeferrals(): Promise<DeferralHistory | undefined> {
	const raw = await optionalText(deferredRunsPath());
	return raw === undefined ? undefined : deferralHistory.parse(JSON.parse(raw) as unknown);
}

let warnedDeferralPath: string | undefined;
let previouslyReadDeferralPath: string | undefined;
function ignoreUnreadableDeferrals(): DeferralHistory {
	const file = deferredRunsPath();
	if (warnedDeferralPath !== file)
		console.warn(
			'Scheduled run deferrals could not be read. The outstanding runs need attention.',
		);
	warnedDeferralPath = file;
	return {};
}

async function visibleRunDeferrals(): Promise<DeferralHistory> {
	const history = await readRunDeferrals();
	const file = deferredRunsPath();
	if (history === undefined) {
		if (previouslyReadDeferralPath === file) throw new Error('Deferral history is missing.');
		return {};
	}
	previouslyReadDeferralPath = file;
	warnedDeferralPath = undefined;
	return history;
}
const read = async (): Promise<State> => {
	const raw = await optionalText(path());
	return raw !== undefined ? decodeScheduleState(raw) : emptyState();
};
/** The caller-facing shape: the prompt store and warning step never leave this module. */
const publicState = (state: State): PublicScheduleState => ({
	version: state.version,
	schedules: state.schedules,
	runs: state.runs,
});
const frozenRestRead = async (): Promise<PublicScheduleState> => {
	const state = publicState(await read());
	for (const item of state.schedules) {
		if (item.deferred) {
			if (item.deferred.admission) Object.freeze(item.deferred.admission);
			Object.freeze(item.deferred);
		}
		Object.freeze(item);
	}
	for (const item of state.runs) Object.freeze(item);
	Object.freeze(state.schedules);
	Object.freeze(state.runs);
	return Object.freeze(state);
};
// Rest checks run once per member on each Window scan. Revalidate the file identity on every
// read, but parse its retained run history only when the durable state has changed.
const cachedRestRead = roomCache<PublicScheduleState>();
const restRead = (): Promise<PublicScheduleState> => cachedRestRead(path(), frozenRestRead);
const cachedRunDeferrals = roomCache<DeferralHistory>();

/** Keep the v2 schedule file readable by a Window that is still running earlier code. */
function withRunDeferrals(
	state: PublicScheduleState,
	history: DeferralHistory,
	immutable = false,
): PublicScheduleState {
	if (!Object.keys(history).length) return state;
	const runs = state.runs.map((run) => {
		const deferral = history[run.id]?.at(-1);
		if (!deferral) return run;
		const projected = { ...run, deferral: { ...deferral } };
		if (immutable) {
			Object.freeze(projected.deferral);
			Object.freeze(projected);
		}
		return projected;
	});
	const result = { ...state, runs };
	if (immutable) {
		Object.freeze(runs);
		Object.freeze(result);
	}
	return result;
}
/** Saves through the one encoder, which refuses a run carrying its prompt; returns the bytes. */
const save = async (state: State): Promise<number> => {
	const encoded = encodeScheduleState(storeScheduleState(state));
	await atomicWrite(path(), encoded);
	return Buffer.byteLength(encoded);
};
export const finishedRun = (item: ScheduledRun): boolean =>
	['complete', 'failed'].includes(item.status);

function visibleSchedules(state: PublicScheduleState): PublicScheduleState {
	if (!process.env.SUMMON_AGENT) return state;
	const owner = currentAgent();
	return {
		version: state.version,
		schedules: state.schedules.filter((item) => item.owner === owner),
		runs: state.runs.filter((item) => item.owner === owner),
	};
}

export async function listSchedules(): Promise<PublicScheduleState> {
	const [state, history] = await Promise.all([
		read(),
		visibleRunDeferrals().catch(ignoreUnreadableDeferrals),
	]);
	return visibleSchedules(withRunDeferrals(publicState(state), history));
}

/** Read-only rest evidence; writers and public list callers keep their fresh mutable state. */
export async function restSchedules(): Promise<PublicScheduleState> {
	const [state, history] = await Promise.all([
		restRead(),
		cachedRunDeferrals(deferredRunsPath(), visibleRunDeferrals).catch(
			ignoreUnreadableDeferrals,
		),
	]);
	return visibleSchedules(withRunDeferrals(state, history, true));
}

export async function createSchedule(input: unknown): Promise<Schedule> {
	const value = scheduleInput.parse(input);
	value.owner = slugFor(value.owner);
	if (process.env.SUMMON_AGENT && currentAgent() !== value.owner)
		throw new Error('Agents may create schedules only for themselves.');
	return locked(`${path()}.lock`, async () => {
		if (!(await loadAgent(value.owner))) throw new Error('Unknown schedule owner.');
		const state = await read();
		const item = {
			...value,
			id: randomUUID(),
			enabled: true,
			nextDueAt: Date.now() + value.everyMinutes * 60000,
		};
		state.schedules.push(item);
		await save(state);
		return item;
	});
}

export async function enableSchedule(id: string, enabled: boolean): Promise<void> {
	await locked(`${path()}.lock`, async () => {
		const state = await read();
		const item = state.schedules.find((item) => item.id === id);
		if (!item) throw new Error('Unknown schedule.');
		if (process.env.SUMMON_AGENT && currentAgent() !== item.owner)
			throw new Error('Only the owner or operator may manage this schedule.');
		if (enabled && !(await loadAgent(item.owner))) throw new Error('Unknown schedule owner.');
		item.enabled = enabled;
		delete item.deferred;
		await save(state);
	});
}

export async function deleteSchedule(id: string): Promise<void> {
	z.uuid().parse(id);
	await locked(`${path()}.lock`, async () => {
		const state = await read();
		const index = state.schedules.findIndex((item) => item.id === id);
		const item = state.schedules[index];
		if (!item) throw new Error('Unknown schedule.');
		if (process.env.SUMMON_AGENT && currentAgent() !== item.owner)
			throw new Error('Only the owner or operator may manage this schedule.');
		const unfinished = state.runs.find((run) => run.scheduleId === id && !finishedRun(run));
		if (unfinished)
			throw new Error(`Scheduled run ${unfinished.id} must be completed or failed first.`);
		state.schedules.splice(index, 1);
		await save(state);
	});
}

/** Change future instructions only; compare and write under the dispatch/state lock. */
export async function updateSchedulePrompt(id: string, input: unknown): Promise<void> {
	const value = z
		.object({ expectedPrompt: z.string().min(1).max(8000), prompt: scheduleText })
		.strict()
		.parse(input);
	if (value.prompt.includes('\0')) throw new Error('Schedule prompt must not contain NUL.');
	z.uuid().parse(id);
	await locked(`${path()}.lock`, async () => {
		const state = await read();
		const item = state.schedules.find((item) => item.id === id);
		if (!item) throw new Error('Unknown schedule.');
		if (process.env.SUMMON_AGENT && currentAgent() !== item.owner)
			throw new Error('Only the owner or operator may manage this schedule.');
		if (item.prompt !== value.expectedPrompt)
			throw new Error('Schedule prompt changed; read it again before updating.');
		if (item.prompt === value.prompt) return;
		item.prompt = value.prompt;
		await save(state);
	});
}

/** Keep owner deletion serialized with creation, enabling, and dispatch. History remains intact. */
export async function removeScheduleOwner(
	owner: string,
	remove: () => Promise<void>,
): Promise<number> {
	operatorOnly();
	owner = slugFor(owner);
	return locked(`${path()}.lock`, async () => {
		const state = await read();
		let count = 0;
		for (const item of state.schedules) {
			if (item.owner !== owner || !item.enabled) continue;
			item.enabled = false;
			delete item.deferred;
			count++;
		}
		if (count) await save(state);
		await remove();
		return count;
	});
}

export async function finishScheduledRun(
	id: string,
	status: 'complete' | 'failed',
	result: string,
): Promise<void> {
	const evidence = scheduleText.parse(result);
	await locked(`${path()}.lock`, async () => {
		const state = await read();
		const item = state.runs.find((item) => item.id === id);
		if (!item) throw new Error('Unknown scheduled run.');
		if (process.env.SUMMON_AGENT && currentAgent() !== item.owner)
			throw new Error('Only the owner or operator may resolve this run.');
		if (finishedRun(item)) {
			if (item.status === status && item.result === evidence) return;
			throw new Error('Run already resolved; its evidence is immutable.');
		}
		item.status = status;
		item.result = evidence;
		item.updatedAt = Date.now();
		await save(state);
	});
}

/** The state without these runs and without the prompts that only they used. */
function withoutRuns(state: State, gone: ReadonlySet<string>): State {
	const runs = state.runs.filter(({ id }) => !gone.has(id));
	const used = new Set(runs.map(({ prompt }) => promptHash(prompt)));
	const prompts = Object.entries(state.prompts).filter(([key]) => used.has(key));
	const smaller = { ...state, runs, prompts: Object.fromEntries(prompts) };
	// The size warnings start again.
	delete smaller.warnedStep;
	return smaller;
}

/**
 * Delete the chosen runs under the writers' lock. It asks for permission last, because the wait for
 * the lock may have been long.
 * @returns False when the operator or the closing window ended it before anything was deleted.
 */
export async function deleteScheduledRuns(
	allowed: () => Promise<boolean>,
	choose: (state: PublicScheduleState) => ReadonlySet<string>,
): Promise<boolean> {
	operatorOnly();
	return locked(`${path()}.lock`, async () => {
		const state = await read();
		const gone = choose(publicState(state));
		if (!gone.size) return true;
		if (!(await allowed())) return false;
		await save(withoutRuns(state, gone));
		return true;
	});
}

/** The deferrals of runs that still exist, or nothing when there are no others to delete. */
async function deferralsInUse(runs: readonly ScheduledRun[]): Promise<string | undefined> {
	const history = Object.entries((await readRunDeferrals()) ?? {});
	const ids = new Set(runs.map(({ id }) => id));
	const used = history.filter(([id]) => ids.has(id));
	return used.length < history.length ? JSON.stringify(Object.fromEntries(used)) : undefined;
}

/** Delete the deferrals of runs that are gone, also those an earlier clean-up had to leave. */
export async function dropUnusedDeferrals(allowed: () => Promise<boolean>): Promise<void> {
	operatorOnly();
	if (!(await deferralsInUse((await read()).runs))) return;
	await locked(`${path()}.lock`, async () => {
		const used = await deferralsInUse((await read()).runs);
		if (used && (await allowed())) await atomicWrite(deferredRunsPath(), used);
	});
}

/** Both files as they would read without these runs, by path. A damaged file would stay as it is. */
export async function scheduleFilesWithout(
	gone: ReadonlySet<string>,
): Promise<ReadonlyMap<string, string>> {
	const files = new Map<string, string>();
	const state = withoutRuns(await read(), gone);
	if (gone.size) files.set(path(), encodeScheduleState(storeScheduleState(state)));
	const deferrals = await deferralsInUse(state.runs).catch(() => undefined);
	if (deferrals) files.set(deferredRunsPath(), deferrals);
	return files;
}

function futureRunDeferral(date: string, now: number): number {
	const until = Date.parse(z.iso.datetime({ offset: true }).parse(date));
	if (!Number.isFinite(until) || until <= now)
		throw new Error('The deferred date must be in the future.');
	return until;
}

function runDeferralQuestion(run: ScheduledRun, until: number, timeZone: string): string {
	const clock = new Intl.DateTimeFormat('en-US', {
		timeZone,
		weekday: 'short',
		month: 'short',
		day: 'numeric',
		year: 'numeric',
		hour: 'numeric',
		minute: '2-digit',
		timeZoneName: 'short',
	});
	const title = run.title.replace(/\s+/g, ' ').replace(/[\\*_()[\]{}<>~#!+.|&\u0060-]/g, '\\$&');
	return [
		`May I move this scheduled task to ${clock.format(until)}?`,
		`**${title}**, due since ${clock.format(run.dueAt)}.`,
		'**Yes** lets me rest until then if my other work allows. The task needs attention again at that time. The next run waits until this one is finished.',
		'**No** keeps the task due at its current time.',
		`Run ${run.id} until ${new Date(until).toISOString()}`,
		`Time zone: ${timeZone}`,
	].join('\n\n');
}

function matchesRunDeferralQuestion(text: string, run: ScheduledRun, until: number): boolean {
	const timeZone = /^Time zone: ([A-Za-z0-9_+/-]+)$/m.exec(text)?.[1];
	if (!timeZone) return false;
	try {
		return text === runDeferralQuestion(run, until, timeZone);
	} catch {
		return false;
	}
}

export async function requestScheduledRunDeferral(id: string, date: string) {
	z.uuid().parse(id);
	const by = currentAgent();
	const until = futureRunDeferral(date, Date.now());
	const item = (await read()).runs.find((run) => run.id === id && run.owner === by);
	if (!item || item.status !== 'delivered')
		throw new Error('Only your own delivered runs can be deferred.');
	const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
	return askRoom(['--approval', runDeferralQuestion(item, until, timeZone)]);
}

async function verifyRunRoomDecision(
	run: ScheduledRun,
	until: number,
	decisionId: number,
	previous?: RunDeferral,
): Promise<void> {
	const history = await cachedLocalEvents();
	const decision = history.find((event) => event.id === decisionId);
	const request = decision?.answer
		? history.find((event) => event.id === decision.answer?.questionId)
		: undefined;
	if (
		decision?.sender.kind !== 'user' ||
		decision.answer?.choice !== 0 ||
		request?.question?.kind !== 'approval' ||
		request.sender.kind !== 'agent' ||
		request.sender.id !== run.owner ||
		!matchesRunDeferralQuestion(request.text, run, until) ||
		(previous !== undefined && !(Date.parse(decision.at) > previous.at))
	)
		throw new Error('Cite the current operator Yes for this run and exact deferred time.');
}

export async function deferScheduledRun(
	id: string,
	date: string,
	roomDecision?: number,
): Promise<ScheduledRun> {
	z.uuid().parse(id);
	const by = process.env.SUMMON_AGENT ? currentAgent() : 'operator';
	if (roomDecision !== undefined) z.number().int().positive().parse(roomDecision);
	if (process.env.SUMMON_AGENT && roomDecision === undefined)
		throw new Error('The run owner must cite a Room decision.');
	return locked(`${path()}.lock`, () =>
		withActiveSeatWrite(async () => {
			const state = await read();
			const item = state.runs.find((run) => run.id === id);
			if (!item || (process.env.SUMMON_AGENT && item.owner !== by))
				throw new Error('Unknown scheduled run or not its owner.');
			if (item.status !== 'delivered')
				throw new Error('Only delivered runs can be deferred.');
			const at = Date.now();
			const until = futureRunDeferral(date, at);
			const history = (await readRunDeferrals()) ?? {};
			const entries = history[id] ?? [];
			const previous = entries.at(-1);
			if (
				previous?.by === by &&
				previous.until === until &&
				previous.roomDecision === roomDecision
			)
				return { ...item, deferral: previous };
			if (roomDecision !== undefined)
				await verifyRunRoomDecision(item, until, roomDecision, previous);
			const deferral = {
				by,
				at,
				until,
				...(roomDecision === undefined ? {} : { roomDecision }),
			};
			history[id] = [...entries, deferral];
			await atomicWrite(deferredRunsPath(), JSON.stringify(history));
			return { ...item, deferral };
		}),
	);
}

/** The window supplies its owned, running terminals. This never launches an agent. */
export async function dispatchSchedules(
	available: (owner: string) => Promise<ScheduleAvailability>,
	notify: (owner: string, runId: string) => Promise<void>,
	now = Date.now(),
	warn?: (text: string) => Promise<void>,
): Promise<void> {
	operatorOnly();
	await locked(`${path()}.lock`, async () => {
		const state = await read();
		if ((await communicationState()).paused) {
			let changed = false;
			for (const item of state.schedules)
				if (item.enabled && item.nextDueAt <= now)
					changed = deferSchedule(item, 'communications-paused', now) || changed;
			if (changed) await save(state);
			if (warn) await warnScheduleSize(state, path(), warn, save);
			return;
		}
		// The claim is persisted BEFORE delivery. A crash at that boundary is ambiguous, not a
		// reason to send again or mark work complete. It blocks subsequent runs until resolved.
		let changed = false;
		const problems: string[] = [];
		for (const item of state.runs)
			if (item.status === 'dispatching') {
				item.status = 'uncertain';
				item.result =
					'Delivery interrupted. Inspect the owner inbox and resolve explicitly; do not blindly repeat the work.';
				changed = true;
				problems.push(`Scheduled run ${item.id}: interrupted delivery needs inspection.`);
			}
		if (changed) await save(state);
		for (const item of state.schedules) {
			if (!item.enabled || item.nextDueAt > now) continue;
			let eligibility: ScheduleAvailability;
			if (state.runs.some((run) => run.scheduleId === item.id && !finishedRun(run)))
				eligibility = 'unfinished-run';
			else if ((await communicationState()).paused) eligibility = 'communications-paused';
			else if (await isHibernated(item.owner)) eligibility = 'hibernated';
			else if (!(await loadAgent(item.owner))) eligibility = 'owner-missing';
			else eligibility = await available(item.owner);
			if (eligibility !== true) {
				changed = deferSchedule(item, eligibility || 'owner-unavailable', now) || changed;
				continue;
			}
			const boundary = {
				kind: 'schedule' as const,
				seat: item.owner,
				nonce: (await readActivity(item.owner).catch(() => undefined))?.nonce,
				workId: item.id,
			};
			const admitted = await admitWork(boundary, async (block, running) => {
				if (block) {
					changed = deferSchedule(item, 'owner-unavailable', now, block) || changed;
					return undefined;
				}
				delete item.deferred;
				const claim: ScheduledRun = {
					id: randomUUID(),
					scheduleId: item.id,
					owner: item.owner,
					title: item.title,
					prompt: item.prompt,
					dueAt: item.nextDueAt,
					updatedAt: now,
					status: 'dispatching',
				};
				state.runs.push(claim);
				// Coalesce missed intervals without shifting the schedule's original phase.
				const interval = item.everyMinutes * 60000;
				item.nextDueAt += (Math.floor((now - item.nextDueAt) / interval) + 1) * interval;
				await save(state);
				return { pending: claim, running };
			});
			if (!admitted) continue;
			try {
				const problem = await deliverScheduledRun(state, admitted.pending, notify);
				if (problem) problems.push(problem);
			} finally {
				if (admitted.running) await finishAdmittedWork(admitted.running);
			}
		}
		if (changed) await save(state);
		if (warn) await warnScheduleSize(state, path(), warn, save);
		if (problems.length) throw new Error(problems.join('\n'));
	});
}

async function deliverScheduledRun(
	state: State,
	pending: ScheduledRun,
	notify: (owner: string, runId: string) => Promise<void>,
): Promise<string | undefined> {
	try {
		await sendMessage(
			pending.owner,
			pending.owner,
			[
				`Named-owner schedule: ${pending.title}`,
				`Run ${pending.id}. Verify its owner, prompt and status with summon --schedule run ${pending.id}.`,
				'Execute only that recorded scope. If the run is already complete or failed, do not repeat it.',
				`When finished: summon --schedule complete ${pending.id} "evidence" (or fail with the reason).`,
				'An inbox read, checkpoint receipt, or notification does not complete this run.',
			].join('\n'),
			{ id: pending.id },
		);
		pending.status = 'delivered';
		await save(state);
	} catch {
		pending.status = 'uncertain';
		pending.result = 'Delivery failed or was interrupted. Resolve explicitly after inspection.';
		await save(state);
		return `Scheduled run ${pending.id}: uncertain delivery needs inspection.`;
	}
	// Durable mail already exists. Notification failure must not trigger a second delivery.
	try {
		await notify(pending.owner, pending.id);
	} catch {
		return `Scheduled run ${pending.id}: mail delivered, terminal notification failed.`;
	}
	return undefined;
}
