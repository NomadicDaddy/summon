import { operatorOnly } from './mail-identity.ts';
import { mailNeeds } from './mail-needs.ts';
import { retainMail } from './mail-retention.ts';
import { plainProblem } from './retention-files.ts';
import { retentionPermission } from './retention-permission.ts';
import { mailReferences } from './retention-references.ts';
import {
	failures,
	type RetentionCount,
	type RetentionPace,
	retentionTally,
} from './retention-tally.ts';
import { retainScheduledRuns } from './schedule-retention.ts';
import { dropUnusedDeferrals, scheduleFilesWithout } from './schedules.ts';
import { listAgentSlugs } from './store.ts';
import { retainWakeRecords } from './wake-retention.ts';

export interface SeatReport {
	mail: RetentionCount;
	wake: RetentionCount;
	problem?: string;
	/** The pass ended before this seat's turn. */
	unreached?: true;
}

export interface RetentionReport {
	mode: 'count' | 'delete';
	protectedList: 'present' | 'absent';
	/** Where the messages on the protected list are. The three add up to the list. */
	listed?: { protected: number; earlierReason: number; notArchived: number };
	/** Finished scheduled runs of the whole team, which lie in one file. */
	schedules: { runs: RetentionCount; problem?: string };
	/** Why the whole pass ended early, unless the window closed or the operator stopped it. */
	problem?: string;
	seats: Record<string, SeatReport>;
}

/**
 * One pass over every registered seat. Counting and deleting choose the same way; only `delete`
 * changes anything, and only in a store its operator has released. Returns nothing without one.
 */
export async function runRetention(
	mode: RetentionReport['mode'],
	pace: RetentionPace,
	now = Date.now(),
	/** Called as each seat ends, because a pass over a large store takes many minutes. */
	seatDone?: (owner: string, seat: SeatReport) => Promise<void> | void,
): Promise<RetentionReport | undefined> {
	operatorOnly();
	const apply = mode === 'delete';
	const permission = await retentionPermission(apply, pace.stopped, pace.recheckMs);
	if (!permission) return undefined;
	const { allowed, protectedIds, protectedList } = permission;
	const runs = retentionTally(pace, allowed);
	const schedules: RetentionReport['schedules'] = { runs: runs.count };
	/** For a count: the schedule files as the deletion would leave them. */
	let projected: ReadonlyMap<string, string> | undefined;
	try {
		const gone = await retainScheduledRuns(runs, { now, apply });
		// Runs before mail: a run's notice stays as long as anything names the run.
		if (apply) await dropUnusedDeferrals(allowed);
		else projected = await scheduleFilesWithout(gone);
	} catch (error: unknown) {
		schedules.problem = plainProblem(error);
	}
	const references = await mailReferences(projected);
	const needs = await mailNeeds();
	const report: RetentionReport = { mode, protectedList, schedules, seats: {} };
	const listed = new Map<string, boolean>();
	for (const owner of await listAgentSlugs()) {
		const mail = retentionTally(pace, allowed);
		const wake = retentionTally(pace, allowed);
		const seat: SeatReport = { mail: mail.count, wake: wake.count };
		report.seats[owner] = seat;
		if (apply && !(await allowed())) {
			seat.unreached = true;
			continue;
		}
		try {
			// Wake records first: a message stays while any record that stays names it.
			const wakeMail = await retainWakeRecords(owner, wake, { now, apply });
			await retainMail(owner, mail, {
				now,
				apply,
				references,
				needs,
				protectedIds,
				listed,
				wakeMail,
			});
		} catch (error: unknown) {
			seat.problem = plainProblem(error);
			await seatDone?.(owner, seat);
			continue;
		}
		const failed = failures(mail.count) + failures(wake.count);
		if (failed) seat.problem = `${failed} files could not be checked or deleted.`;
		await seatDone?.(owner, seat);
	}
	if (!apply && protectedList === 'present') {
		const byList = [...listed.values()].filter(Boolean).length;
		report.listed = {
			protected: byList,
			earlierReason: listed.size - byList,
			notArchived: protectedIds.size - listed.size,
		};
	}
	const ended = permission.problem();
	return ended ? { ...report, problem: ended } : report;
}
