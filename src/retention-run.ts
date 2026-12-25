import { errorCode } from './mail-files.ts';
import { operatorOnly } from './mail-identity.ts';
import { mailNeeds } from './mail-needs.ts';
import { retainMail } from './mail-retention.ts';
import { mailReferences } from './retention-references.ts';
import { protectedMail, retentionRelease } from './retention-release.ts';
import {
	failures,
	type RetentionCount,
	type RetentionPace,
	retentionTally,
} from './retention-tally.ts';
import { listAgentSlugs } from './store.ts';
import { retainWakeRecords } from './wake-retention.ts';

export interface RetentionReport {
	mode: 'count' | 'delete';
	protectedList: 'present' | 'absent';
	seats: Record<string, { mail: RetentionCount; wake: RetentionCount; problem?: string }>;
}

/** A system error's text names a private path, so only its code is kept. */
function plainProblem(error: unknown): string {
	const code = errorCode(error);
	if (code) return `A file could not be read or changed (${code}).`;
	return error instanceof Error ? error.message.slice(0, 200) : 'Unknown failure.';
}

/**
 * One pass over every registered seat. Counting and deleting choose the same way; only `delete`
 * changes anything, and only in a store its operator has released. Returns nothing without one.
 */
export async function runRetention(
	mode: RetentionReport['mode'],
	pace: RetentionPace,
	now = Date.now(),
): Promise<RetentionReport | undefined> {
	operatorOnly();
	const apply = mode === 'delete';
	const release = await retentionRelease();
	if (apply && !release) return undefined;
	const list = await protectedMail();
	if (apply && release?.protectedList === 'required' && !list)
		throw new Error('The protected mail list is missing, so nothing is deleted.');
	const references = await mailReferences();
	const needs = await mailNeeds();
	const report: RetentionReport = {
		mode,
		protectedList: list ? 'present' : 'absent',
		seats: {},
	};
	for (const owner of await listAgentSlugs()) {
		const mail = retentionTally(pace);
		const wake = retentionTally(pace);
		const seat: RetentionReport['seats'][string] = { mail: mail.count, wake: wake.count };
		report.seats[owner] = seat;
		if (pace.stopped()) {
			seat.problem = 'The window closed before this seat was reached.';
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
				protectedIds: list ?? new Set(),
				wakeMail,
			});
		} catch (error: unknown) {
			seat.problem = plainProblem(error);
			continue;
		}
		const failed = failures(mail.count) + failures(wake.count);
		if (failed) seat.problem = `${failed} files could not be checked or deleted.`;
	}
	return report;
}
