/**
 * The checking half of the shared-core sync's reporting — how a run of `--check` reads.
 *
 * Split out of sync-shared-core.ts at the 300-line cap. `reportCheck` consumes the findings
 * check.ts already classified, and its only contribution beyond printing is the exit code the
 * shape of those findings implies. The write half is report-write.ts.
 *
 * Every finding is rendered here, in one severity order: a second copy of that ordering is the
 * drift this subsystem exists to catch.
 *
 * smokestack owns this file and delivers it with `bun run shared-core:write`. Change it in
 * smokestack; every repository that takes it holds a byte-identical copy.
 */
import type { Finding, GroupReport } from './check.ts';

import { cleanProbeLine } from './decline-probe.ts';
import { noRecord } from './deliveries.ts';
import { isFatal } from './fatal.ts';
import { LOCK_FILE } from './lock.ts';
import { reportClean } from './vacuity.ts';

function order(findings: Finding[]): Finding[] {
	// Keys are alphabetical to satisfy the sort rule; the VALUES carry the reporting order, which is
	// severity: what fails the gate, then what needs a decision, then what the write path will fix.
	const rank: Record<Finding['kind'], number> = {
		behind: 5,
		'diverged-hook': 1,
		drift: 0,
		'foreign-hook': 1,
		'hooks-not-run-on-branch': 3,
		'hooks-outside-not-selected': 3,
		'hooks-outside-source-missing': 4,
		'hooks-outside-stale': 1,
		'known-drift': 4,
		'local-chain': 6,
		'lost-delivery': 1,
		'not-applicable': 8,
		'not-run': 2,
		'old-path': 1,
		'own-gate': 4,
		'stale-hooks-path': 1,
		'stale-layout': 5,
		'stale-lock': 2,
		uncovered: 5,
		'undeclared-carrier': 2,
		unguarded: 3,
		unignored: 5,
		'unmanaged-dispatch': 7,
		unnamed: 2,
		unreached: 1,
		'unreadable-decline': 2,
		'unreadable-folder': 2,
		'unreadable-hooks': 2,
		'unreadable-membership': 2,
		'unreadable-remote': 2,
		unwired: 4,
	};
	return [...findings].sort((a, b) => rank[a.kind] - rank[b.kind]);
}

/**
 * A finding's target as printed. The target stays raw for matching (the hold lists, the writer);
 * a nested folder's name is repository-controlled (unreached.ts), so the shown form is cleaned.
 */
function shownTarget(finding: Finding): string {
	return cleanProbeLine(finding.target);
}

export function printReport(report: GroupReport): void {
	const findings = order(report.findings);
	const drift = findings.filter(isFatal).length;
	console.info(
		`\n${report.group} (owner: ${report.owner}) — ${report.targets} target(s), ` +
			`${report.matched} file(s) current, ${drift} drifted.`,
	);
	for (const finding of findings) {
		const label = finding.kind === 'drift' ? 'DRIFT' : finding.kind.toUpperCase();
		console.info(`  ${label.padEnd(19)} ${shownTarget(finding)}: ${finding.detail}`);
	}
	for (const skip of report.skipped) console.info(`  ${'SKIPPED'.padEnd(19)} ${skip}`);
}

export function reportCheck(
	reports: GroupReport[],
	only: Set<string> | undefined,
	recordMissing: boolean,
	fleetRoot: string,
	scope: Finding[],
	onSkip?: (reason: string) => void,
): number {
	for (const report of reports) printReport(report);
	// What belongs to no group's comparison (lock-scope.ts), in a section of its own: a finding
	// about a group that does not exist has no group report to sit under.
	if (scope.length > 0) {
		console.info(`\n${LOCK_FILE}, by repository — ${scope.length} finding(s) no group covers.`);
		for (const finding of order(scope)) {
			const label = finding.kind.toUpperCase().padEnd(19);
			console.info(`  ${label} ${shownTarget(finding)}: ${finding.detail}`);
		}
	}

	const findings = [...reports.flatMap((r) => r.findings), ...scope];
	const fatal = findings.filter(isFatal);
	const uncovered = findings.filter((f) => f.kind === 'uncovered');

	console.info('');
	if (uncovered.length > 0) {
		console.info(
			`${uncovered.length} file(s) absent. Where the write path has not reached a target yet ` +
				'that is a rollout gap, not drift, and does not fail this check. An absent file ' +
				"that a target's lock records as delivered is listed as LOST-DELIVERY, and does.",
		);
	}
	if (fatal.length > 0) {
		const diverged = fatal.filter((f) => f.kind === 'diverged-hook').length;
		console.error(
			`\n[FAIL] Shared core has drifted: ${fatal.length} file(s) differ from their owner.\n` +
				'These repositories carry a stale copy while reporting as covered, which is the ' +
				'failure this gate exists to catch. Resync them from the owning repository.',
		);
		// Named separately because `--write` will not clear these and saying "resync" alone would
		// send someone to a command that reports them as not writable and leaves the gate red.
		if (diverged > 0) {
			console.error(
				`\n${diverged} of them are DIVERGED-HOOK, which --write deliberately will not touch: ` +
					'each one is either a stale copy of ours or a hand-written local chain, and only a ' +
					'person can tell which. Each finding names both ways out.',
			);
		}
		const foreign = fatal.filter((f) => f.kind === 'foreign-hook').length;
		if (foreign > 0) {
			console.error(
				`\n${foreign} of them are FOREIGN-HOOK, which --write will not overwrite: ` +
					"the repository's own hook sits where a delivered one goes. " +
					'Each finding names the way out.',
			);
		}
		const lost = fatal.filter((f) => f.kind === 'lost-delivery').length;
		if (lost > 0) {
			console.error(
				`\n${lost} of them are LOST-DELIVERY: a file that target was delivered and no ` +
					'longer holds. The next write from a tagged version delivers it again, once its ' +
					'removal is committed or undone there. The same kind names a group, a lock or a ' +
					'whole repository the record of deliveries holds and the fleet no longer does; ' +
					'where that is meant, the finding names the command that says so.',
			);
		}
		// Named separately for the opposite reason: nothing in that target needs resyncing.
		const stale = fatal.filter((f) => f.kind === 'stale-lock').length;
		if (stale > 0) {
			console.error(
				`\n${stale} of them are STALE-LOCK: the files in that target are current and its ` +
					`${LOCK_FILE} does not record them, or the lock and the record of deliveries ` +
					'disagree about what was last delivered there. The next write from a tagged ' +
					'version rewrites the lock, and its reconcile the record. Where the finding is a ' +
					'group the lock names that does not reach that repository, or a file of such a ' +
					'group held there, it is corrected in that repository, or, where the group is ' +
					'leaving on purpose, forgotten there and retired by a write with --only ' +
					'<directory> --retire <group>.',
			);
		}
		if (fatal.some((f) => f.kind === 'old-path')) {
			const why = 'a script, a hook or a leftover copy still holds where a moved file was';
			console.error(`\nOLD-PATH: ${why}. No write corrects it; that repository does.`);
		}
		if (recordMissing) console.error(`\n${noRecord(fleetRoot)}`);
		return 1;
	}
	if (recordMissing) {
		console.error(noRecord(fleetRoot));
		return 1;
	}
	const known = findings.filter((f) => f.kind === 'known-drift').length;
	return reportClean(reports, only, known, onSkip);
}
