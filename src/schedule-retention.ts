import type { RetentionTally } from './retention-tally.ts';
import type { PublicScheduleState, ScheduledRun } from './schedule-store.ts';

import { ageOf } from './retention-files.ts';
import { deleteScheduledRuns, finishedRun, listSchedules } from './schedules.ts';

/** Finished runs older than this go (Phillip #124883). */
export const RUN_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;

/** The newest run of each schedule that still exists: the list says when it last ran. */
function newestRuns({ schedules, runs }: PublicScheduleState): Set<string> {
	const newest = new Map<string, ScheduledRun>();
	for (const run of runs) {
		const known = newest.get(run.scheduleId);
		if (!known || run.updatedAt >= known.updatedAt) newest.set(run.scheduleId, run);
	}
	return new Set(schedules.flatMap(({ id }) => newest.get(id)?.id ?? []));
}

function keepReason(run: ScheduledRun, newest: Set<string>, now: number): string | undefined {
	if (!finishedRun(run)) return 'not finished';
	const age = ageOf([run.updatedAt], now, RUN_MAX_AGE_MS);
	if (age !== 'old') return age === 'recent' ? 'recent' : 'time unknown';
	return newest.has(run.id) ? 'newest of its schedule' : undefined;
}

interface Choice {
	/** Why the runs that stay do. */
	kept: string[];
	gone: Set<string>;
}

function choose(state: PublicScheduleState, now: number): Choice {
	const newest = newestRuns(state);
	const choice: Choice = { kept: [], gone: new Set() };
	for (const run of state.runs) {
		const reason = keepReason(run, newest, now);
		if (reason) choice.kept.push(reason);
		else choice.gone.add(run.id);
	}
	return choice;
}

/**
 * Delete the finished runs older than the limit, or only count them.
 * @returns The IDs of the runs that went, or would.
 */
export async function retainScheduledRuns(
	tally: RetentionTally,
	{ now, apply }: { now: number; apply: boolean },
): Promise<ReadonlySet<string>> {
	let choice = choose(await listSchedules(), now);
	if (apply && choice.gone.size) {
		const applied = await deleteScheduledRuns(
			() => tally.allowed(true),
			(state) => {
				choice = choose(state, now);
				return choice.gone;
			},
		);
		if (!applied) {
			tally.keep('stopped', choice.gone.size);
			choice.gone.clear();
		}
	}
	for (const reason of choice.kept) tally.keep(reason);
	choice.gone.forEach(() => {
		tally.remove();
	});
	return choice.gone;
}
