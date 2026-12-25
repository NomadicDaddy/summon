/**
 * How a `--write` closes: the targets it left without a guard that runs, the failure lines for
 * what it could not settle, and its exit code.
 *
 * A target the write leaves unguarded (git dispatches no hook there), under a dispatcher it does
 * not manage, or unwired (a guard script with nothing calling it) took a delivery whose guard does
 * not run. Each LEFT ALONE line names one, but they scroll past among the files; the summary
 * counts and names them at the end, and the closing line says so in place of a bare [OK], so the
 * run that causes the gap shows it (delivered-guards-are-dispatched, criterion 3). It does not fail
 * the write: the targets' own leads fix them, and reconcile fails on a hook git does not run.
 *
 * smokestack owns this file and delivers it with `bun run shared-core:write`. Change it in
 * smokestack; every repository that takes it holds a byte-identical copy.
 */
import type { Finding } from './check.ts';
import type { HookReadError } from './dispatched.ts';
import type { WriteOutcome } from './write.ts';

import { LOCK_FILE } from './lock.ts';

/** What the write settled, as its closing lines need it. */
export interface WriteClose {
	dryRun: boolean;
	locksWithheld: number;
	locksWritten: number;
	outcomes: Map<string, WriteOutcome>;
	refusedBeforeFiles: boolean;
	unnamed: number;
}

function blockedFiles(outcomes: Map<string, WriteOutcome>): number {
	return [...outcomes.values()].reduce((sum, o) => sum + o.blocked.length, 0);
}

/**
 * Whether the write fails: a file refused, a lock withheld, a target left without its own name, or
 * a refusal before the first file. One rule for the exit code and for what a run may record, so a
 * failed write never records what git dispatches as if it had settled.
 */
export function writeFails(close: Omit<WriteClose, 'dryRun' | 'locksWritten'>): boolean {
	const { locksWithheld, outcomes, refusedBeforeFiles, unnamed } = close;
	return blockedFiles(outcomes) > 0 || locksWithheld > 0 || unnamed > 0 || refusedBeforeFiles;
}

/** The kinds a write leaves alone where a guard it delivered does not run, as the summary names them. */
const UNRUN: readonly (readonly [Finding['kind'], string])[] = [
	['unguarded', 'UNGUARDED'],
	['unmanaged-dispatch', 'UNMANAGED'],
	['unwired', 'UNWIRED'],
];

/** Each kind's targets, sorted and once each, with a line per kind that has any. */
function leftAlone(outcomes: Map<string, WriteOutcome>): { lines: string[]; targets: number } {
	const skipped = [...outcomes.values()].flatMap((outcome) => outcome.skipped);
	const lines: string[] = [];
	const all = new Set<string>();
	for (const [kind, label] of UNRUN) {
		const names = [
			...new Set(skipped.filter((f) => f.kind === kind).map((f) => f.target)),
		].sort();
		for (const name of names) all.add(name);
		if (names.length > 0) {
			lines.push(
				`  ${label.padEnd(10)} ${String(names.length)} target(s): ${names.join(', ')}`,
			);
		}
	}
	return { lines, targets: all.size };
}

/**
 * Prints the write's closing lines and returns its exit code. `dispatchFailed` names each target
 * whose installed hook copy could not be read once the write had settled: its recorded dispatch
 * stays as it was and the write fails, though every other change has landed
 * (dispatch-record-unreadable-is-not-absent, Roger #93720).
 */
export function closeWrite(close: WriteClose, dispatchFailed: HookReadError[] = []): number {
	const { dryRun, locksWithheld, locksWritten, outcomes, unnamed } = close;
	const wrote = [...outcomes.values()].reduce((sum, o) => sum + o.written.length, 0);
	const blocked = blockedFiles(outcomes);
	const unrun = leftAlone(outcomes);
	console.info('');
	if (unrun.lines.length > 0) {
		console.info('Left without a guard that runs:');
		for (const line of unrun.lines) console.info(line);
	}
	if (blocked > 0) {
		console.error(
			`[FAIL] Refused to write ${blocked} file(s) with uncommitted changes in the target ` +
				'repository. Commit or discard them there, then run this again.',
		);
	}
	if (locksWithheld > 0) {
		console.error(
			`[FAIL] ${locksWithheld} ${LOCK_FILE} file(s) were not rewritten, so each still ` +
				'describes the delivery before this one. Settle what is named above and run again.',
		);
	}
	if (unnamed > 0) console.error(`[FAIL] ${unnamed} target(s) got no own-name record (NO SELF).`);
	if (writeFails(close)) return 1;
	const counts = dryRun
		? `Dry run: ${wrote} file(s) and ${locksWritten} lock(s) would change`
		: `Wrote ${wrote} file(s) and ${locksWritten} lock(s)`;
	if (dispatchFailed.length > 0) {
		for (const error of dispatchFailed)
			console.error(`FAILED dispatch record ${error.message}`);
		console.error(
			`[FAIL] ${counts}: those changes have landed. But ${String(dispatchFailed.length)} ` +
				'installed hook copy(ies) could not be read, so their targets keep the dispatch ' +
				'recorded before. Fix the access and write again.',
		);
		return 1;
	}
	if (unrun.targets === 0) console.info(`[OK] ${counts}.`);
	else {
		console.warn(
			`[WARN] ${counts}, and ${String(unrun.targets)} target(s) are left without a guard ` +
				'that runs, named above.',
		);
	}
	return 0;
}
