import type { RetentionTally } from './retention-tally.ts';
import type { PublicScheduleState, ScheduledRun } from './schedule-store.ts';

import { ageOf } from './retention-files.ts';
import { dropUnusedDeferrals, finishedRun, keepScheduledRuns, listSchedules } from './schedules.ts';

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

/** Why each run that stays does, by its ID. */
function runsToKeep(state: PublicScheduleState, now: number): Map<string, string> {
	const newest = newestRuns(state);
	return new Map(
		state.runs.flatMap((run) => {
			const reason = keepReason(run, newest, now);
			return reason ? [[run.id, reason] as const] : [];
		}),
	);
}

/**
 * Delete the finished runs older than the limit, or only count them. The runs are counted before
 * their deferrals go, so a deferral that can't be deleted doesn't hide what was.
 */
export async function retainScheduledRuns(
	tally: RetentionTally,
	{ now, apply }: { now: number; apply: boolean },
): Promise<void> {
	const seen = await listSchedules();
	let kept = runsToKeep(seen, now);
	let gone = seen.runs.length - kept.size;
	if (apply && gone) {
		const applied = await keepScheduledRuns(tally.allowed, (state) => {
			kept = runsToKeep(state, now);
			gone = state.runs.length - kept.size;
			return kept;
		});
		if (!applied) {
			tally.keep('stopped', gone);
			gone = 0;
		}
	}
	for (const reason of kept.values()) tally.keep(reason);
	for (let run = 0; run < gone; run += 1) tally.remove();
	if (apply) await dropUnusedDeferrals(tally.allowed);
}
