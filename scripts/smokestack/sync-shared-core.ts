#!/usr/bin/env bun
/**
 * sync-shared-core.ts — one mechanism for every file this fleet shares between peer repositories.
 *
 * Enforces: every file a manifest group declares is present and byte-identical in each target that
 * the group applies to. No assertion ID: the groups span repositories whose assertion catalogs
 * differ, and an ID from one of them would not resolve in the others.
 *
 * `--check` compares each manifest group's targets against its owner and reports; `--write` delivers
 * what `--check` found absent or drifted. Neither is the default: running with no arguments does
 * nothing except say so. The ownership and safety contract is documented by the types and
 * assertions in `scripts/lib/shared-core/`.
 *
 * OWNER VERSUS RUNNER. This script is itself a shared file present in more than one repository, so
 * it cannot infer ownership from where it is running — that would make whichever repository you
 * happened to be standing in the source of truth. Every group names its owner, and the repository
 * is identified by its package name. In the owner, `--check` sweeps the fleet and `--write`
 * delivers. Anywhere else `--check` reads this repository and its own smokestack.lock and nothing
 * beside it (see lib/shared-core/self-check.ts), and there is no write.
 *
 *   bun scripts/sync-shared-core.ts --check [--group <name>] [--fleet-root <dir>]
 *
 * smokestack owns this file and delivers it with `bun run shared-core:write`. Change it in
 * smokestack; every repository that takes it holds a byte-identical copy.
 */
import { writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { argv, cwd, env, exit } from 'node:process';

import { baselinesOrNone } from './lib/shared-core/behind-lockless.ts';
import { checkGroup } from './lib/shared-core/check.ts';
import { noRecord } from './lib/shared-core/deliveries.ts';
import { departedOrNone } from './lib/shared-core/departed.ts';
import { dispatchPartsLines } from './lib/shared-core/dispatch-parts.ts';
import { gitVariablesRefusal } from './lib/shared-core/dispatched.ts';
import { frozenRefusal, loadOwnerFrozen } from './lib/shared-core/frozen.ts';
import { holdListedRows, localToday } from './lib/shared-core/known-drift.ts';
import { scopeFindings } from './lib/shared-core/lock-scope.ts';
import { loadManifest, type SharedCoreGroup } from './lib/shared-core/manifest.ts';
import { membershipFindings } from './lib/shared-core/membership-check.ts';
import { membershipReader } from './lib/shared-core/membership.ts';
import { holdRecordLock, holdRecordLockUntilExit } from './lib/shared-core/record-lock.ts';
import { type Rehearsal, reportWrite } from './lib/shared-core/report-write.ts';
import { reportCheck } from './lib/shared-core/report.ts';
import {
	configRoot,
	defaultFleetRoot,
	describeRoots,
	loadFleetRoots,
} from './lib/shared-core/roots.ts';
import { forgetRunAnswers } from './lib/shared-core/run-cache.ts';
import { runSelfCheck } from './lib/shared-core/self-check.ts';
import {
	parseSharedCoreArgs,
	selectGroups,
	type SharedCoreOptions,
	USAGE,
} from './lib/shared-core/sync-args.ts';
import { resolveTargets } from './lib/shared-core/targets.ts';
import { sweepUnreached } from './lib/shared-core/unreached.ts';
import { unmatchedOnly } from './lib/shared-core/vacuity.ts';
import { runRecord, type RunRecord } from './lib/shared-core/worktree-record.ts';
import { repoIdentity } from './lib/shared-core/write.ts';

/**
 * Where a run happens. The command line runs here, from `cwd()` with the manifest beside this
 * file, and a write holds the record lock until the process exits. An in-process caller names a
 * repository and its manifest folder instead, and its write's lock goes in `releases`, which
 * `runSharedCoreCli` empties in a `finally` (test-suite-lanes-stage-two; Morticia #55075).
 */
export interface SyncPlace {
	manifestDir: string;
	/** Told why a check compared nothing; only this file's entry passes it (gate-conventions.md). */
	onSkip?: (reason: string) => void;
	/** A read-only rehearsal (report-write.ts): a --write --dry-run, unlocked, frozen planned. */
	rehearsal?: Rehearsal;
	releases?: (() => void)[];
	root: string;
}

const HERE: SyncPlace = { manifestDir: dirname(import.meta.path), root: resolve(cwd()) };

export function runSharedCoreSync(options: SharedCoreOptions, place: SyncPlace = HERE): number {
	if (options.help) {
		console.info(USAGE);
		return 0;
	}
	if (!options.check && !options.write) {
		console.info('Nothing to do: pass --check or --write.');
		console.info(USAGE);
		return 0;
	}

	// No earlier run's answers carry into this one (lib/shared-core/run-cache.ts).
	forgetRunAnswers();
	const root = resolve(place.root);
	// The manifest is delivered beside this file, so it is read from there, at whatever depth.
	const manifest = loadManifest(place.manifestDir);
	const identity = repoIdentity(root);
	if (!manifest.some((group) => group.owner === identity)) {
		return runAsConsumer(options, root, manifest);
	}

	// From here this checkout owns every group (the loader admits one owner) and is what a write
	// delivers from. The record and the frozen and known-drift lists are gitignored, so a worktree
	// reads them from the main checkout, whose parent is the default fleet root (roots.ts); saying
	// which were used keeps a worktree run from passing on an empty record unseen.
	const fleetRoot =
		options.fleetRoot === undefined ? defaultFleetRoot(root) : resolve(options.fleetRoot);
	const groups = selectGroups(manifest, options.groups);
	const { rehearsal } = place;
	if (rehearsal !== undefined && !(options.write && options.dryRun)) {
		throw new Error('A rehearsal is a --write --dry-run, and this run is not one.');
	}
	// Inherited git variables and the frozen list before any target is read, dry run included
	// (frozen.ts), through the installers' loader. A rehearsal plans frozen targets too.
	if (options.write) {
		const frozen = (): null | string => frozenRefusal(loadOwnerFrozen(root), options.only);
		const refusal = gitVariablesRefusal('shared-core:write') ?? (rehearsal ? null : frozen());
		if (refusal !== null) {
			console.error(`[FAIL] ${refusal} Nothing was written.`);
			return 1;
		}
	}
	console.info(`Configuration: deliveries and owner lists from ${configRoot(root)}.`);
	console.info(describeRoots(fleetRoot, loadFleetRoots(fleetRoot)));

	// The owner's record of deliveries (lib/shared-core/deliveries.ts), read under the record lock by a
	// write; a rehearsal takes no lock, as its caller checks its inputs held still. Unreadable is exit
	// 2; missing fails on its own account, after the comparison. A linked worktree target is read
	// against its canonical checkout (worktree-record.ts), refused where that has no record.
	let run: RunRecord;
	try {
		if (rehearsal === undefined && options.write) {
			if (place.releases) place.releases.push(holdRecordLock(root));
			else holdRecordLockUntilExit(root);
		}
		run = runRecord(root, fleetRoot);
	} catch (err) {
		const reason = err instanceof Error ? err.message : String(err);
		console.error(`[FAIL] The record of deliveries could not be read: ${reason}`);
		return 2;
	}
	for (const canonical of run.unrecorded)
		console.error(`${noRecord(canonical)} Nothing was written.`);
	if (run.unrecorded.length > 0 && !(options.write && options.dryRun)) return 1;
	const { deliveries } = run;
	// Forgotten repositories, and those a write was made in that no reconcile has settled, are
	// never an installer's copy: both withhold the lockless allowance (lib/shared-core/behind.ts),
	// which a group takes only against its recorded release or baseline (behind-lockless.ts).
	const forgotten = departedOrNone(root, fleetRoot);
	const lockless =
		forgotten === null
			? null
			: {
					baselines: baselinesOrNone(root, fleetRoot),
					departed: new Set([...forgotten, ...run.written]),
					releases: run.releases,
				};
	// One committed-lock read per repository for the whole run, shared by every declared group.
	const read = membershipReader(
		manifest.filter((group) => group.targets.model === 'declared').map((group) => group.name),
	);
	// Every --only name has to reach a target of the selected groups before anything is compared or
	// written, dry run included (vacuity.ts). Under a write's record lock, with the same reader the
	// comparison uses, so a membership that changes while a write waits is seen by both (Roger
	// #83389). The groups resolve unnarrowed, so this only reports: each group's model decides reach.
	if (options.only !== undefined) {
		const reachable = groups.flatMap((group) =>
			resolveTargets(group, fleetRoot, undefined, read).map((target) => target.directory),
		);
		const names = groups.map((group) => group.name);
		const unmatched = unmatchedOnly(options.only, reachable, deliveries, names);
		for (const line of unmatched) console.error(line);
		if (unmatched.length > 0) return 1;
	}
	const membership = membershipFindings(manifest, fleetRoot, read, options.only);
	const unreadable = membership.filter((finding) => finding.kind === 'unreadable-membership');
	const unknown = new Set(unreadable.map((finding) => finding.target));
	const reports = groups.map((group) =>
		checkGroup(group, fleetRoot, root, options.only, deliveries, lockless, read, unknown),
	);

	if (options.check) {
		sweepUnreached(reports, groups, fleetRoot, options.only); // The check's alone: unreached.ts.
		const scope = [
			...scopeFindings(reports, manifest, deliveries ?? {}, fleetRoot, read, options.only),
			...membership,
		];
		// Rows already known (an end date) and repositories keeping their own gate (a decision),
		// from lib/shared-core/known-drift.ts; untracked, so a worktree reads the main checkout's.
		const held = holdListedRows(configRoot(root), reports, scope, localToday());
		if (typeof held === 'string') {
			console.error(`[FAIL] ${held}`);
			return 2;
		}
		const code = reportCheck(
			held.reports,
			options.only,
			deliveries === null,
			fleetRoot,
			held.scope,
			place.onSkip,
		);
		for (const line of held.lines) console.info(line);
		for (const line of dispatchPartsLines(reports, groups, root, fleetRoot)) console.info(line);
		// Held above to a write's delivery not yet shown kept (worktree-record.ts); not a failure.
		for (const [directory, version] of run.pendingHeld) {
			if (options.only !== undefined && !options.only.has(directory)) continue;
			console.info(
				`PENDING ${directory}: its lock names the v${version} delivery the record holds ` +
					'as pending. Once that is committed there, bun run deliveries:reconcile ' +
					`${directory} confirms it.`,
			);
		}
		return code;
	}
	// A repository whose membership cannot be read may take a declared group the write cannot see,
	// so nothing is written while one is in scope (membership-check.ts); a dry run names the rest.
	const meanwhile =
		'To write the other targets meanwhile, narrow with --only to leave this one out.';
	for (const f of unreadable)
		console.error(`REFUSED ${f.target}: ${f.detail} ${meanwhile} Nothing was written.`);
	if (unreadable.length > 0 && !options.dryRun) return 1;
	// A group on --retire leaves the named targets while their committed lock still declares it, its
	// hashes proving each file untouched (Roger 5Q-1). This run delivers none of it and the lock plan
	// stops counting it there (lock-plan.ts), so retire.ts guards it. --retire needs --only.
	const writing = reports.map((report) =>
		options.retire.has(report.group) ? { ...report, findings: [] } : report,
	);
	// The whole manifest, not the selection: a narrowed write has to know what else a target takes.
	const code = reportWrite(writing, manifest, fleetRoot, root, options, run, read, rehearsal);
	return run.unrecorded.length > 0 || unreadable.length > 0 ? Math.max(code, 1) : code;
}

/**
 * A repository that owns no group checks itself against its own lock and looks at nothing else.
 * Every flag that narrows or moves the owner's sweep is refused here rather than ignored: a flag
 * that silently does nothing reads as a check that was narrowed and passed.
 */
function runAsConsumer(
	options: SharedCoreOptions,
	root: string,
	manifest: SharedCoreGroup[],
): number {
	const refused = [
		...(options.write ? ['--write'] : []),
		...(options.groups.length > 0 ? ['--group'] : []),
		...(options.only === undefined ? [] : ['--only']),
		...(options.fleetRoot === undefined ? [] : ['--fleet-root']),
	];
	if (refused.length > 0) {
		console.error(
			`[FAIL] ${refused.join(', ')} cannot be used here: this repository owns no group, so ` +
				'it has no fleet to sweep and nothing to write. It checks itself against its own ' +
				'smokestack.lock with --check alone.',
		);
		return 2;
	}
	return runSelfCheck(root, manifest);
}

/**
 * The command line as a function: parse, run, and turn a throw into `[FAIL]` and exit 1, as the
 * script does. A mistyped flag must not fall through to a real fleet-wide write, which is the trap
 * the old license sync script laid, so bad arguments exit 2, distinct from drift's exit 1. Given a
 * place with a `releases` list, every record lock its run took is released before this returns,
 * on a throw too.
 */
export function runSharedCoreCli(args: string[], place: SyncPlace = HERE): number {
	const fail = (err: unknown): void => {
		console.error(`[FAIL] ${err instanceof Error ? err.message : String(err)}`);
	};
	let options: SharedCoreOptions;
	try {
		options = parseSharedCoreArgs(args);
	} catch (err) {
		fail(err);
		console.error(USAGE);
		return 2;
	}
	try {
		return runSharedCoreSync(options, place);
	} catch (err) {
		fail(err);
		return 1;
	} finally {
		for (const release of place.releases?.splice(0) ?? []) release();
	}
}

if (import.meta.main) {
	// The runner's skip report (gate-conventions.md): taken here, and kept from anything this starts.
	const skipReport = env['SMOKESTACK_SKIP_REPORT'];
	delete env['SMOKESTACK_SKIP_REPORT'];
	const onSkip = (reason: string): void => {
		if (skipReport !== undefined) writeFileSync(skipReport, `${reason}\n`);
	};
	exit(runSharedCoreCli(argv.slice(2), { ...HERE, onSkip }));
}
