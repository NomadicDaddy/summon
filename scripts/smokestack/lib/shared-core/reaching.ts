// smokestack owns this file and delivers it with `bun run shared-core:write`. Change it in
// smokestack; every repository that takes it holds a byte-identical copy.

import type { GroupReport } from './check.ts';
import type { SharedCoreGroup } from './manifest.ts';
import type { Membership } from './membership.ts';

import { skipReason } from './eligibility.ts';
import { runCache } from './run-cache.ts';
import { readScripts, resolveTargets, type Target } from './targets.ts';

/** Each group outside the run, by name: its targets by directory, resolved once per run. */
const resolvedOutside = runCache<string, ReadonlyMap<string, Target>>();

/**
 * The name of every manifest group that reaches the repository at `directory`, in manifest order.
 *
 * The one answer to "which groups does this repository take", asked by the write's plan and by the
 * sweep's check of what a lock names (lock-scope.ts), so the two cannot disagree. `reports` are the
 * groups this run compared, and their answer is the comparison's own. A group outside the run was
 * not compared, so it is asked of its target model here, through the same eligibility rule.
 *
 * `read` is the run's own membership reader, the one its comparison used, so a group outside the
 * run reads each lock through the same answer as a group inside it: one read per repository for
 * the whole run, and a lock with uncommitted membership changes is unreadable for every group, as
 * an ungrouped run says. A group outside the run resolves once, not once per repository asked.
 */
export function reachingGroups(
	directory: string,
	reports: GroupReport[],
	all: SharedCoreGroup[],
	fleetRoot: string,
	read: (root: string) => Membership,
): string[] {
	const reportOf = new Map(reports.map((report) => [report.group, report]));
	return all
		.filter((group) => {
			const report = reportOf.get(group.name);
			if (report !== undefined) return report.reached.includes(directory);
			const target = outsideTargets(group, fleetRoot, read).get(directory);
			return (
				target !== undefined && skipReason(group, target, readScripts(target.path)) === null
			);
		})
		.map((group) => group.name);
}

/**
 * A group outside the run's targets, by directory. Eligibility is not asked here: only of the
 * directory a caller asks about, so a run narrowed with --only never reads a repository outside it.
 */
function outsideTargets(
	group: SharedCoreGroup,
	fleetRoot: string,
	read: (root: string) => Membership,
): ReadonlyMap<string, Target> {
	let targets = resolvedOutside.get(group.name);
	if (targets === undefined) {
		const resolved = resolveTargets(group, fleetRoot, undefined, read);
		targets = new Map(resolved.map((target) => [target.directory, target]));
		resolvedOutside.set(group.name, targets);
	}
	return targets;
}
