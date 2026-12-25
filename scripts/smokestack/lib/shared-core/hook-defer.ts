/**
 * Which locked targets a write defers whole, because delivering to them would deliver hook files
 * to hooks it leaves alone (delivered-guards-are-dispatched, clause 4; Roger #85244).
 *
 * Where nothing dispatches a hook group in a target, or another tool does, the write leaves that
 * target's hooks alone, and clause 4 says it then delivers none of the group's files either. A
 * target with no lock is settled in check.ts: nothing of the group applies there, or only what the
 * foreign dispatcher reaches. A target WITH a lock cannot be settled that way. Its lock records
 * every synced file of the group whatever the clone dispatches (expected.ts), so delivering part of
 * the group would leave the lock untrue, and delivering all of it would be the partial delivery the
 * clause forbids. And a lock carries one version for every group, so leaving the hook group at its
 * old version while the others advance would make the lock claim one version for files from two.
 * So the whole target is deferred: nothing is written there and its lock is not rewritten. It
 * stays at the version it has until git runs its hooks from the group's folder, and reconcile keeps
 * reporting what git dispatches for its earlier deliveries.
 *
 * Only a target the write would change is deferred. One whose hook group is already current gets
 * no file from it, so the other groups may advance, and its lock stays true at the new version.
 * Nor is one where a hook group this write delivers moves out of the folder git dispatches from,
 * to the folder the deferring group installs to: the write then points core.hooksPath there, or
 * refuses the target and says why (move.ts hooksHomeOf, move-home.ts planHome), so that group's
 * hooks are not left alone at all. The groups asked are the write's own, so a write narrowed to one
 * group still defers a target whose move belongs to a group it did not select (Roger #86065).
 *
 * smokestack owns this file and delivers it with `bun run shared-core:write`. Change it in
 * smokestack; every repository that takes it holds a byte-identical copy.
 */
import { join } from 'node:path';

import type { Finding, GroupReport } from './check.ts';
import type { SharedCoreGroup } from './manifest.ts';

import { lockFileIn } from './lock.ts';
import { hooksHomeOf } from './move.ts';

/** The findings that say the write leaves a target's hooks for a group alone. */
const LEFT_ALONE = new Set<Finding['kind']>(['unguarded', 'unmanaged-dispatch']);

/** Deferred target directory to the reason, which starts with the directory. */
export function deferredTargets(
	reports: GroupReport[],
	byName: ReadonlyMap<string, SharedCoreGroup>,
	fleetRoot: string,
	ownerRoot: string,
): Map<string, string> {
	const deferred = new Map<string, string>();
	const groups = reports.flatMap((report) => byName.get(report.group) ?? []);
	const homes = new Map<string, null | string>();
	const homeOf = (target: string, path: string): null | string => {
		if (!homes.has(target)) homes.set(target, hooksHomeOf(path, target, groups, ownerRoot));
		return homes.get(target) ?? null;
	};
	for (const report of reports) {
		const leftAlone = new Map<string, Finding>();
		for (const finding of report.findings) {
			if (LEFT_ALONE.has(finding.kind)) leftAlone.set(finding.target, finding);
		}
		for (const [target, why] of leftAlone) {
			const path = join(fleetRoot, target);
			if (deferred.has(target) || lockFileIn(path) === null) continue;
			const home = homeOf(target, path);
			if (home !== null && home === byName.get(report.group)?.targetRoot) continue;
			const writes = report.findings.filter(
				(f) => f.target === target && f.destination !== undefined,
			);
			if (writes.length === 0) continue;
			deferred.set(
				target,
				`${target}: ${report.group} would write ${String(writes.length)} file(s) to hooks ` +
					`this write leaves alone (${why.detail}), so nothing is written there and its ` +
					'lock stays at its version until git runs its hooks from the delivered folder',
			);
		}
	}
	return deferred;
}

/**
 * The reports without the deferred targets' writes: each keeps its findings that carry no
 * destination, so the summary still names what runs there, and none reaches the target, so no lock
 * or dispatch is recorded for it. Each also names the deferred targets, so the dispatch record keeps
 * what it already held for them rather than dropping it with the reach (Roger #85956).
 */
export function withoutDeferred(
	reports: GroupReport[],
	deferred: ReadonlyMap<string, string>,
): ({ deferred?: string[] } & GroupReport)[] {
	if (deferred.size === 0) return reports;
	return reports.map((report) => ({
		...report,
		deferred: [...deferred.keys()],
		findings: report.findings.filter(
			(f) => !deferred.has(f.target) || f.destination === undefined,
		),
		reached: report.reached.filter((directory) => !deferred.has(directory)),
	}));
}
