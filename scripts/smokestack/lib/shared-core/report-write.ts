/**
 * The write half of the shared-core sync's reporting: what `--write` does and prints, target by
 * target, and the exit code that follows. Split out of report.ts at the 300-line cap.
 *
 * A REHEARSAL (delivery-dry-run-scope) is a `--write --dry-run` run that decides everything as a
 * write from the candidate's tag would: it delivers the candidate commit and version, plans every
 * lock against each group's state as the write would leave it, and hands what it decided to its
 * observer, while writing nothing. Only the caller's rehearsal mode in sync-shared-core.ts reaches
 * it, and that mode is never a real write. The ordinary dry run and write are unchanged.
 *
 * smokestack owns this file and delivers it with `bun run shared-core:write`. Change it in
 * smokestack; every repository that takes it holds a byte-identical copy.
 */
import { join } from 'node:path';

import type { Finding, GroupReport } from './check.ts';
import type { GroupState } from './expected.ts';
import type { SharedCoreGroup } from './manifest.ts';
import type { Membership } from './membership.ts';

import { type Deliveries, DELIVERIES_FILE, noRecord } from './deliveries.ts';
import { dispatchWrite } from './dispatch-record.ts';
import { hooksPath } from './dispatch.ts';
import { deferredTargets, withoutDeferred } from './hook-defer.ts';
import { type LockPlan, planLocks } from './lock-plan.ts';
import { type LockOutcome, writeLocks } from './lock-write.ts';
import { LOCK_FILE } from './lock.ts';
import { applyMoves, holdBack, type MovePlan, planMoves } from './move.ts';
import { untrackedSourcesRefusal } from './owner.ts';
import { releaseWrites } from './released-write.ts';
import { applyRetirements } from './retire.ts';
import { identities } from './self-record.ts';
import { recordSelves, renewals } from './self-renew.ts';
import { type Delivery, tagStanding } from './tag.ts';
import {
	type PendingChange,
	pendingChanges,
	type RunRecord,
	settleRun,
} from './worktree-record.ts';
import { closeWrite, writeFails } from './write-close.ts';
import { applyFindings, ownershipRefusal, type WriteOutcome } from './write.ts';

/** Everything a rehearsal decided, handed to its observer once, after the last decision. */
export interface Rehearsed {
	deferred: Map<string, string>;
	/** The delivery decided against: the tag's where HEAD carries it, else the candidate's. */
	delivery: Delivery;
	locks: LockOutcome;
	moves: MovePlan;
	/** What the file writer would do, by group. */
	outcomes: Map<string, WriteOutcome>;
	/** The pending entries the write would replace, as settleRun decides them. */
	pending: PendingChange[];
	plan: LockPlan;
	/** Every target a group this checkout owns reaches, deferred ones included. */
	reached: string[];
	run: RunRecord;
	/** Why the write would refuse each leak-guard target it cannot name (self-renew.ts), by directory. */
	selfRefusals: ReadonlyMap<string, string>;
	/** The own name the write would record for each leak-guard target, by directory. */
	selves: ReadonlyMap<string, string>;
	/** Why a write from here would be refused as it stands, such as an untagged HEAD; else null. */
	standing: null | string;
}

/** A read-only rehearsal of a write from the candidate commit (sync-shared-core.ts SyncPlace). */
export interface Rehearsal {
	/** The commit and version a write would deliver once that commit carries its tag. */
	candidate: Delivery;
	observe: (decided: Rehearsed) => void;
	/** A group's state in the target at `path` once the write has written `written` there. */
	project: (
		group: SharedCoreGroup,
		path: string,
		written: Finding[],
		from: Delivery,
	) => GroupState;
}

/**
 * Ownership is enforced per group rather than per run, so a `--write` from spernakit pushes the
 * license core and says plainly that it left the aidd-owned hook groups alone. Refusing the whole
 * command because the manifest also describes someone else's groups would make the common case an
 * error and teach people to reach for `--group` reflexively, which is the opposite of the habit
 * this wants.
 */
export function reportWrite(
	reports: GroupReport[],
	manifest: SharedCoreGroup[],
	fleetRoot: string,
	root: string,
	write: { dryRun: boolean; groups: string[]; only?: Set<string>; retire: Set<string> },
	run: RunRecord,
	read: (root: string) => Membership,
	rehearsal?: Rehearsal,
): number {
	const { dryRun, retire } = write;
	const { deliveries } = run;
	// A write updates the record and never creates it, so with none it stops before anything else.
	// A rehearsal says so and goes on against an empty record, to name every other blocker too.
	let refusedBeforeFiles = deliveries === null;
	if (deliveries === null) {
		console.error(`${noRecord(fleetRoot)} Nothing was written.`);
		if (!dryRun) return 1;
	}
	const record: Deliveries = deliveries ?? {};
	const byName = new Map(manifest.map((g) => [g.name, g]));
	const verb = dryRun ? 'would write' : 'wrote';
	const ours = reports.filter((report) => {
		const refusal = ownershipRefusal(byName.get(report.group) as SharedCoreGroup, root);
		if (refusal !== null) console.info(`\n${report.group} — not ours to write: ${refusal}.`);
		return refusal === null;
	});
	// A locked target whose hooks this write leaves alone, and to which it would deliver a hook file,
	// gets nothing at all this run (hook-defer.ts), so every step below works without it.
	const deferred = deferredTargets(ours, byName, fleetRoot, root);
	const owned = withoutDeferred(ours, deferred);
	const groups = owned.map((report) => byName.get(report.group) as SharedCoreGroup);

	// Both refusals below come before the first file, so a refused write has written nothing.
	let delivery: Delivery | null = null;
	let standing: null | string = null;
	if (owned.length > 0) {
		const tagged = tagStanding(root);
		const untracked = untrackedSourcesRefusal(groups, root);
		const state = 'delivery' in tagged && untracked !== null ? { refusal: untracked } : tagged;
		if ('delivery' in state) delivery = state.delivery;
		else if (dryRun) {
			standing = state.refusal;
			console.warn(`[WARN] A write from here would be refused: ${state.refusal}.`);
			// Off the tag a write names only the tag; a rehearsal names untracked sources as well.
			if (untracked !== null && state.refusal !== untracked)
				console.warn(`[WARN] A write from here would also be refused: ${untracked}.`);
			// A rehearsal decides against the candidate the tag will name, never against nothing.
			if (rehearsal !== undefined && untracked === null) delivery = rehearsal.candidate;
		} else {
			console.error(
				`[FAIL] A write is made only from a tagged version, and ${state.refusal}. ` +
					'Nothing was written.',
			);
			return 1;
		}
	}
	const plan = planLocks(
		owned,
		groups,
		manifest,
		fleetRoot,
		delivery,
		retire,
		record,
		read,
		dryRun,
	);
	// A delivered file whose installed path changed (move.ts): planned now, applied after the locks.
	// A rehearsal plans the targets refused above too, so their hooks path is reported as well.
	const directories = [...plan.targets.map((target) => target.directory), ...plan.rehearsed];
	const moves = planMoves(directories, groups, fleetRoot, root);
	plan.refusals.push(...moves.refusals);
	if (plan.refusals.length > 0) {
		for (const refusal of plan.refusals) console.error(`- ${refusal}`);
		console.error(
			`[FAIL] ${plan.refusals.length} target(s) would be left with a ${LOCK_FILE} that does ` +
				'not describe them. Nothing was written.',
		);
		if (!dryRun) return 1;
		refusedBeforeFiles = true;
	}
	if (dryRun) {
		for (const directory of [...directories].sort()) {
			const configured = hooksPath(join(fleetRoot, directory));
			console.info(`  HOOKS       ${directory}: core.hooksPath ${configured || 'unset'}`);
		}
	}

	const applied = owned.map((report) => ({
		outcome: applyFindings(report.findings, fleetRoot, dryRun, delivery, root),
		report,
	}));
	const outcomes = new Map<string, WriteOutcome>(
		applied.map(({ outcome, report }) => [report.group, outcome]),
	);
	// Each leak-guard target's own name, verified and recorded after its files and before its lock
	// names it, and before the files are reported, so a target it renews is not reported unnamed.
	// A record git cannot write throws from here, before any file of this run is listed: the
	// files are written by then, and `git status` in each target shows which.
	const selves = recordSelves(owned, outcomes, identities(run.worktrees, fleetRoot), dryRun);
	for (const { outcome, report } of applied) {
		// A stale lock is not the file writer's to settle and is not left alone either: the lock
		// is rewritten below, and reported there. Nor is a lost delivery: the same absent file is
		// also an `uncovered` finding, which is the one the writer acts on. Nor is an old layout: the
		// moves below clear it. Nor is an own name this write renews (self-renew.ts).
		const settledElsewhere = new Set(['lost-delivery', 'stale-layout', 'stale-lock']);
		const unsettled = outcome.skipped.filter((f) => !settledElsewhere.has(f.kind));
		const { left: skipped, renewed } = renewals(unsettled, selves.names);

		console.info(
			`\n${report.group} (owner: ${report.owner}) — ${verb} ${outcome.written.length} ` +
				`file(s), ${outcome.blocked.length} refused, ${skipped.length} not writable.`,
		);
		for (const f of outcome.written)
			console.info(`  ${verb.toUpperCase()} ${f.target}: ${f.detail}`);
		for (const f of outcome.blocked) console.info(`  REFUSED     ${f.target}: ${f.detail}`);
		for (const f of skipped) console.info(`  LEFT ALONE  ${f.target}: ${f.kind} — ${f.detail}`);
		const tense = dryRun ? 'will be' : 'is';
		for (const [target, name] of renewed)
			console.info(
				`  RENEW SELF  ${target}: its own-name record ${tense} renewed to ${name}`,
			);
	}
	const projected =
		rehearsal === undefined || delivery === null
			? undefined
			: (group: SharedCoreGroup, directory: string, path: string): GroupState => {
					const written = outcomes.get(group.name)?.written ?? [];
					const here = written.filter((f) => f.target === directory);
					return rehearsal.project(group, path, here, delivery);
				};
	const locks = writeLocks(
		plan,
		outcomes,
		groups,
		delivery,
		dryRun,
		record,
		selves.names,
		projected,
	);
	if (plan.targets.length > 0) console.info(`\n${LOCK_FILE}`);
	for (const directory of locks.written) console.info(`  ${verb.toUpperCase()} ${directory}`);
	for (const reason of locks.withheld) console.info(`  WITHHELD    ${reason}`);
	for (const reason of deferred.values()) console.info(`  DEFERRED    ${reason}`);
	// Old copies go only where the lock now names the new paths. A withheld lock still names the old
	// ones, so that target keeps both until a later write settles it. Every withheld reason starts
	// with its target's directory (lock-write.ts).
	const held = new Set(locks.withheld.map((reason) => reason.slice(0, reason.indexOf(': '))));
	holdBack(moves, held);
	for (const line of applyRetirements(plan.retired, held, fleetRoot, dryRun)) console.info(line);
	const moved = applyMoves(moves, fleetRoot, dryRun);
	if (moved.length > 0) console.info(`\nmoved\n${moved.map((line) => `  ${line}`).join('\n')}`);
	if (rehearsal !== undefined) {
		rehearsal.observe({
			deferred,
			delivery: delivery ?? rehearsal.candidate,
			locks,
			moves,
			outcomes,
			pending: pendingChanges(root, fleetRoot, run, locks.settled),
			plan,
			reached: [...new Set(ours.flatMap((report) => report.reached))].sort(),
			run,
			selfRefusals: selves.refusals,
			selves: selves.names,
			standing,
		});
	}
	const close = {
		dryRun,
		locksWithheld: locks.withheld.length,
		locksWritten: locks.written.length,
		outcomes,
		refusedBeforeFiles,
		unnamed: selves.refusals.size,
	};
	// What git runs in each target a hook group reached, recorded with the settled deliveries
	// (dispatch-record.ts), and only by a write that succeeds. A retired group delivers nothing,
	// and its hooks leave the record for the targets it was retired from.
	// The retirements as applied: never a held target, and only a group that left whole.
	const retired = plan.retired.filter((r) => !held.has(r.directory) && !r.dropped);
	const dispatch = writeFails(close) ? null : dispatchWrite(owned, byName, write, retired);
	// Which release each lockless group now holds whole, recorded with dispatch or not at all
	// (released-write.ts), so a write that fails records no release.
	const reached = owned.map((report) => ({
		group: byName.get(report.group) as SharedCoreGroup,
		targets: report.reached.filter((directory) => !report.deferred?.includes(directory)),
	}));
	const releases =
		dryRun || dispatch === null || delivery === null
			? []
			: releaseWrites(reached, fleetRoot, root, delivery, run.worktrees);
	const { failed, recorded } = dryRun
		? { failed: [], recorded: [] }
		: settleRun(root, fleetRoot, run, locks.settled, dispatch, releases);
	if (recorded.length > 0) console.info(`\n${DELIVERIES_FILE}: recorded ${recorded.join(', ')}`);
	return closeWrite(close, failed);
}
