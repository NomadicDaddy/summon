import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { z } from 'zod';

import type { ScheduleAvailability } from './schedule-deferral.ts';
import type { PublicScheduleState, Schedule, ScheduledRun, State } from './schedule-store.ts';

import { withActiveSeatWrite } from './agent-activity.ts';
import { communicationState } from './communication-state.ts';
import { isHibernated } from './hibernation.ts';
import { cachedLocalEvents } from './local-room.ts';
import { atomicWrite, locked, optionalText } from './mail-files.ts';
import { currentAgent, operatorOnly } from './mail-identity.ts';
import { sendMessage } from './mailbox.ts';
import { addressableText } from './room-address.ts';
import { roomCache } from './room-cache.ts';
import { explicitNames } from './room-wake.ts';
import { deferSchedule } from './schedule-deferral.ts';
import { warnScheduleSize } from './schedule-size-warning.ts';
import {
	decodeScheduleState,
	emptyState,
	encodeScheduleState,
	scheduleInput,
	scheduleText,
	storeScheduleState,
} from './schedule-store.ts';
import { loadAgent, slugFor, storageRoot } from './store.ts';

const path = (): string => join(storageRoot(), 'schedules', 'state.json');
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
		if (item.deferred) Object.freeze(item.deferred);
		Object.freeze(item);
	}
	for (const item of state.runs) {
		if (item.deferral) Object.freeze(item.deferral);
		Object.freeze(item);
	}
	Object.freeze(state.schedules);
	Object.freeze(state.runs);
	return Object.freeze(state);
};
// Rest checks run once per member on each Window scan. Revalidate the file identity on every
// read, but parse its retained run history only when the durable state has changed.
const cachedRestRead = roomCache<PublicScheduleState>();
const restRead = (): Promise<PublicScheduleState> => cachedRestRead(path(), frozenRestRead);
/** Saves through the one encoder, which refuses a run carrying its prompt; returns the bytes. */
const save = async (state: State): Promise<number> => {
	const encoded = encodeScheduleState(storeScheduleState(state));
	await atomicWrite(path(), encoded);
	return Buffer.byteLength(encoded);
};
const finished = (item: ScheduledRun): boolean => ['complete', 'failed'].includes(item.status);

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
	return visibleSchedules(publicState(await read()));
}

/** Read-only rest evidence; writers and public list callers keep their fresh mutable state. */
export async function restSchedules(): Promise<PublicScheduleState> {
	return visibleSchedules(await restRead());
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
		const unfinished = state.runs.find((run) => run.scheduleId === id && !finished(run));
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
		if (finished(item)) {
			if (item.status === status && item.result === evidence) return;
			throw new Error('Run already resolved; its evidence is immutable.');
		}
		item.status = status;
		item.result = evidence;
		item.updatedAt = Date.now();
		await save(state);
	});
}

async function verifyRunRoomDecision(
	item: ScheduledRun,
	roomDecision: number,
	runs: ScheduledRun[],
): Promise<void> {
	const history = await cachedLocalEvents();
	const decision = history.find((event) => event.id === roomDecision);
	const request = decision?.replyTo
		? history.find((event) => event.id === decision.replyTo)
		: undefined;
	const directReply = request?.sender.kind === 'agent' && request.sender.id === item.owner;
	const shortId = item.id.slice(0, 8);
	const ambiguous = runs.some((run) => run.id !== item.id && run.id.startsWith(shortId));
	const reference = new RegExp(
		ambiguous ? `\\b${item.id}\\b` : `\\b(?:${item.id}|${shortId}(?!-))\\b`,
		'i',
	);
	if (
		!decision ||
		(decision.sender.kind !== 'user' &&
			!(decision.sender.kind === 'agent' && decision.sender.id === 'steward')) ||
		(request?.question?.kind === 'approval' && decision.answer?.choice !== 0) ||
		(!directReply &&
			explicitNames(
				{ ...decision, text: addressableText(decision.text) },
				[item.owner],
				false,
			).length === 0) ||
		!(reference.test(decision.text) || (directReply && reference.test(request.text)))
	)
		throw new Error(
			'Cite an operator or Steward Room decision addressed to this owner for this run.',
		);
}

export async function deferScheduledRun(
	id: string,
	date: string,
	roomDecision?: number,
): Promise<ScheduledRun> {
	z.uuid().parse(id);
	const until = Date.parse(z.iso.datetime({ offset: true }).parse(date));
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
			if (roomDecision !== undefined)
				await verifyRunRoomDecision(item, roomDecision, state.runs);
			const at = Date.now();
			if (!Number.isFinite(until) || until <= at)
				throw new Error('The deferred date must be in the future.');
			if (
				item.deferral?.by === by &&
				item.deferral.until === until &&
				item.deferral.roomDecision === roomDecision
			)
				return item;
			item.deferral = {
				by,
				at,
				until,
				...(roomDecision === undefined ? {} : { roomDecision }),
			};
			item.updatedAt = at;
			await save(state);
			return item;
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
			if (state.runs.some((run) => run.scheduleId === item.id && !finished(run)))
				eligibility = 'unfinished-run';
			else if ((await communicationState()).paused) eligibility = 'communications-paused';
			else if (await isHibernated(item.owner)) eligibility = 'hibernated';
			else if (!(await loadAgent(item.owner))) eligibility = 'owner-missing';
			else eligibility = await available(item.owner);
			if (eligibility !== true) {
				changed = deferSchedule(item, eligibility || 'owner-unavailable', now) || changed;
				continue;
			}
			delete item.deferred;
			const pending: ScheduledRun = {
				id: randomUUID(),
				scheduleId: item.id,
				owner: item.owner,
				title: item.title,
				prompt: item.prompt,
				dueAt: item.nextDueAt,
				updatedAt: now,
				status: 'dispatching',
			};
			state.runs.push(pending);
			// Coalesce missed intervals without shifting the schedule's original phase.
			const interval = item.everyMinutes * 60000;
			item.nextDueAt += (Math.floor((now - item.nextDueAt) / interval) + 1) * interval;
			await save(state);
			try {
				await sendMessage(
					item.owner,
					item.owner,
					[
						`Named-owner schedule: ${item.title}`,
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
				pending.result =
					'Delivery failed or was interrupted. Resolve explicitly after inspection.';
				await save(state);
				problems.push(`Scheduled run ${pending.id}: uncertain delivery needs inspection.`);
				continue;
			}
			// Durable mail already exists. Notification failure must not trigger a second delivery.
			try {
				await notify(item.owner, pending.id);
			} catch {
				problems.push(
					`Scheduled run ${pending.id}: mail delivered, terminal notification failed.`,
				);
			}
		}
		if (changed) await save(state);
		if (warn) await warnScheduleSize(state, path(), warn, save);
		if (problems.length) throw new Error(problems.join('\n'));
	});
}
