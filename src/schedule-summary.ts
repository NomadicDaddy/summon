import type { listSchedules } from './schedules.ts';

import { pendingRunDeferral } from './schedule-store.ts';
import { workAdmissionMessage } from './work-admission.ts';

type State = Awaited<ReturnType<typeof listSchedules>>;
const LIMIT = 20;

const localTime = (time: number): string => {
	const date = new Date(time);
	if (!Number.isFinite(date.getTime())) return `Unrepresentable timestamp: ${time}`;
	return new Intl.DateTimeFormat('en-CA', {
		dateStyle: 'short',
		timeStyle: 'long',
		hourCycle: 'h23',
	}).format(date);
};

/** Shared diagnosis for the own-work view, schedule CLI and existing rest gate. */
export function summarizeSchedules(state: State, now = Date.now()) {
	const unfinished = state.runs.filter((run) => !['complete', 'failed'].includes(run.status));
	const scheduleIds = new Set(state.schedules.map(({ id }) => id));
	const retained = state.runs
		.filter((run) => !scheduleIds.has(run.scheduleId))
		.sort((a, b) => b.updatedAt - a.updatedAt);
	const due = state.schedules.filter((schedule) => schedule.enabled && schedule.nextDueAt <= now);
	const next = state.schedules
		.filter((item) => item.enabled && item.nextDueAt > now)
		.sort((a, b) => a.nextDueAt - b.nextDueAt);
	const paused = state.schedules.filter((item) => !item.enabled);
	return {
		timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
		counts: {
			unfinished: unfinished.length,
			due: due.length,
			next: next.length,
			paused: paused.length,
			retained: retained.length,
		},
		limitPerSection: LIMIT,
		inspectAll: 'summon --schedule list',
		unfinished: unfinished
			.slice(0, LIMIT)
			.map(({ id, scheduleId, owner, title, status, dueAt, updatedAt, deferral }) => ({
				id,
				scheduleId,
				owner,
				title,
				status,
				dueAt,
				updatedAt,
				dueLocal: localTime(dueAt),
				...(deferral
					? {
							deferral,
							deferralPending: deferral.until > now,
							deferredDueLocal: localTime(deferral.until),
						}
					: {}),
			})),
		due: due.slice(0, LIMIT).map(({ id, owner, title, nextDueAt, deferred }) => ({
			id,
			owner,
			title,
			nextDueAt,
			dueLocal: localTime(nextDueAt),
			deferred: deferred ?? null,
			unfinishedRunIds: unfinished
				.filter((run) => run.scheduleId === id)
				.slice(0, LIMIT)
				.map((run) => run.id),
		})),
		next: next.slice(0, LIMIT).map(({ id, owner, title, nextDueAt }) => ({
			id,
			owner,
			title,
			nextDueAt,
			dueLocal: localTime(nextDueAt),
		})),
		paused: paused.slice(0, LIMIT).map(({ id, owner, title }) => ({ id, owner, title })),
		retained: retained
			.slice(0, LIMIT)
			.map(({ id, scheduleId, owner, title, status, updatedAt }) => ({
				id,
				scheduleId,
				owner,
				title,
				status,
				updatedAt,
			})),
	};
}

export function scheduledRestReason(
	state: State,
	name: string,
	now = Date.now(),
	allowDue?: (schedule: State['schedules'][number]) => boolean,
): string {
	const run = state.runs.find(
		(item) =>
			item.owner === name &&
			!['complete', 'failed'].includes(item.status) &&
			!pendingRunDeferral(item, now),
	);
	if (run)
		return `Scheduled run ${run.id} (${run.status}) needs attention; inspect summon --schedule run ${run.id}`;
	const due = state.schedules.find(
		(item) =>
			item.owner === name &&
			item.enabled &&
			item.nextDueAt <= now &&
			!allowDue?.(item) &&
			!state.runs.some(
				(candidate) =>
					candidate.scheduleId === item.id && pendingRunDeferral(candidate, now),
			),
	);
	if (due?.deferred?.admission)
		return `Scheduled work ${due.id} is due. ${workAdmissionMessage(due.deferred.admission)}`;
	return due
		? `Scheduled work ${due.id} is due${due.deferred ? `; deferred: ${due.deferred.reason}` : ''}; inspect summon --schedule summary`
		: '';
}
