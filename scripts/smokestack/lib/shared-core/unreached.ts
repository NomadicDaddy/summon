/**
 * Which repositories run the push guards from a copy no delivery keeps current
 * (push-guards-reach-every-guarded-repo, clause 3).
 *
 * A guard fix reaches a repository only through the group that delivers force-push-guard.sh, and
 * only when git runs the copy that delivery writes. So the sweep does not ask the group's own rule
 * which repositories it reaches: it lists every git repository under the fleet root, one level down
 * as well, asks git which hooks folder each one runs, and holds every guarded one against the
 * group's report. Each finding fails the gate:
 *
 * - `unreached`: git runs the guard there, the group does not reach it, and it does not decline.
 * - `stale-hooks-path`: the group reaches it, but git runs the guard from another folder, so every
 *   delivery updates a copy that never runs. A fork running the verified copy under its git common
 *   directory is not one (outside-hooks.ts, which reports that copy's own staleness).
 * - `unreadable-hooks`: a folder with a `.git` entry where git could not say which hooks it runs,
 *   whose `.git` could not be looked up, or whose guard is there but cannot be read, such as a link
 *   with no target. An unreadable repository is never read as an unguarded one, nor as no repository,
 *   and git is never said to run a guard that was not read.
 * - `unreadable-folder`: a folder that could not be listed, so whatever it holds was not checked.
 *   The sweep goes on to the rest; a fleet root that cannot be listed ends the check.
 *
 * A nested repository declines as a sibling does, through `.no-fleet-sync` and the same three-state
 * probe: declined is listed as skipped, and a remote list that cannot be read fails as
 * `unreadable-remote`, or a decline file that cannot be read as `unreadable-decline`, and neither is
 * listed as a decline. The owner is left out: its hooks are the source. Nothing here carries a
 * write destination, and the sweep runs on the check path alone (sync-shared-core.ts), so a write
 * never scans the fleet for it. A folder reached only through a link or junction is not swept.
 *
 * A nested folder's name and the paths git reports are repository-controlled. Findings keep the raw
 * directory as their target, for matching, and report.ts cleans it where it prints; every path a
 * detail or a skipped line shows passes through cleanProbeLine here.
 *
 * smokestack owns this file and delivers it with `bun run shared-core:write`. Change it in
 * smokestack; every repository that takes it holds a byte-identical copy.
 */
import { lstatSync, readdirSync, readFileSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';

import type { Finding, GroupReport } from './check.ts';
import type { SharedCoreGroup } from './manifest.ts';

import { cleanProbeLine, declineState, unknownDeclineDetail } from './decline-probe.ts';
import { READ_ONLY_GIT_FLAGS, readUnlessMissing, targetEnv } from './dispatched.ts';
import { selectsOutsideCopy } from './outside-hooks.ts';

const GUARD = 'force-push-guard.sh';

/** Whether this group keeps force-push-guard.sh current, which makes it the guards' only path. */
function deliversPushGuard(group: SharedCoreGroup): boolean {
	return group.files.some(
		(file) => file.disposition === 'synced' && basename(file.target ?? file.source) === GUARD,
	);
}

interface Candidate {
	/** Relative to the fleet root with a forward slash: `name`, or `parent/name` one level down. */
	directory: string;
	path: string;
}

interface Unreadable {
	detail: string;
	directory: string;
	kind: 'unreadable-folder' | 'unreadable-hooks';
}

/**
 * Whether an entry is at `path`. Only a definite answer is false: nothing there, or a file where one
 * of its folders should be (a hooks path of /dev/null). Any other failure throws, so an entry that
 * cannot be looked up is never taken for a missing one.
 */
function present(path: string): boolean {
	try {
		return lstatSync(path, { throwIfNoEntry: false }) !== undefined;
	} catch (err) {
		if ((err as NodeJS.ErrnoException).code === 'ENOTDIR') return false;
		throw err;
	}
}

/**
 * Whether git has a guard to run at `path`. False is as definite as `present`'s. An entry that does
 * not resolve to a regular file that reads, a link with no target included, throws (Roger #103223).
 */
function runsGuard(path: string): boolean {
	return present(path) && readUnlessMissing(path, (file) => readFileSync(file)) !== null;
}

function folders(path: string): string[] {
	return readdirSync(path, { withFileTypes: true })
		.filter(
			(entry) =>
				entry.isDirectory() && entry.name !== 'node_modules' && entry.name !== '.git',
		)
		.map((entry) => entry.name)
		.sort();
}

/**
 * Every folder with a `.git` entry, a folder or a gitfile, one or two levels below the fleet root.
 * The entry decides, not a Git probe: a folder whose gitfile git cannot follow is still a
 * candidate, and its failed probe is a finding (Roger #102337), while a folder with no `.git` is
 * not a repository and is never asked. What could not be read comes back beside them, and a folder
 * removed since its parent was listed holds nothing to check.
 */
export function candidateRepositories(fleetRoot: string): {
	found: Candidate[];
	unreadable: Unreadable[];
} {
	const found: Candidate[] = [];
	const unreadable: Unreadable[] = [];
	const visit = (directory: string, path: string): void => {
		try {
			if (present(join(path, '.git'))) found.push({ directory, path });
		} catch (err) {
			const detail = `whether this is a repository is unknown: ${thrown(err)}`;
			unreadable.push({ detail, directory, kind: 'unreadable-hooks' });
		}
	};
	const childrenOf = (directory: string, path: string): string[] => {
		try {
			return folders(path);
		} catch (err) {
			if ((err as NodeJS.ErrnoException).code === 'ENOENT') return [];
			const detail = `no repository inside this folder was checked: ${thrown(err)}`;
			unreadable.push({ detail, directory, kind: 'unreadable-folder' });
			return [];
		}
	};
	for (const name of folders(fleetRoot)) {
		const path = join(fleetRoot, name);
		visit(name, path);
		for (const child of childrenOf(name, path)) visit(`${name}/${child}`, join(path, child));
	}
	return { found, unreadable };
}

/** One path as the sweep compares it: absolute, and case-folded where the filesystem folds case. */
function same(a: string, b: string): boolean {
	const fold = (path: string): string => {
		const absolute = resolve(path);
		return process.platform === 'win32' ? absolute.toLowerCase() : absolute;
	};
	return fold(a) === fold(b);
}

/** A caught error as one line fit to print. */
function thrown(err: unknown): string {
	return cleanProbeLine(err instanceof Error ? err.message : String(err));
}

type HooksFolder = { error: string; ok: false } | { hooks: string; ok: true };

/**
 * The hooks folder git runs for `path`, as git resolves it: config, gitfile and default alike.
 * Git's words can carry repository-controlled text (a gitfile's path), so every one shown passes
 * through cleanProbeLine. It reads as every other read of a target does (dispatched.ts): without
 * the hook's git variables, which would make it answer for the hook's repository (Morticia
 * #102397), and without optional locks or fsmonitor.
 */
function hooksFolder(path: string): HooksFolder {
	const env = targetEnv();
	if (env === null) {
		return {
			error: 'git could not name the variables that tie it to one repository',
			ok: false,
		};
	}
	const args = ['rev-parse', '--path-format=absolute', '--show-toplevel', '--git-path', 'hooks'];
	try {
		const result = Bun.spawnSync(['git', '-C', path, ...READ_ONLY_GIT_FLAGS, ...args], {
			env,
			stderr: 'pipe',
			stdout: 'pipe',
			windowsHide: true,
		});
		if (!result.success) {
			const said = cleanProbeLine(result.stderr.toString());
			return { error: `git rev-parse exited ${String(result.exitCode)}: ${said}`, ok: false };
		}
		const [top, hooks] = result.stdout.toString().trim().split('\n');
		if (top === undefined || hooks === undefined || !same(top, path)) {
			const named = top === undefined ? 'nothing' : cleanProbeLine(top);
			return { error: `git names ${named} as this repository's top level`, ok: false };
		}
		return { hooks, ok: true };
	} catch (err) {
		const why = thrown(err);
		return { error: `git rev-parse could not start (${why})`, ok: false };
	}
}

/** The findings for one push-guards group, adding each nested decline to `report.skipped`. */
function reachFindings(group: SharedCoreGroup, report: GroupReport, fleetRoot: string): Finding[] {
	const findings: Finding[] = [];
	const add = (kind: Finding['kind'], target: string, detail: string): void => {
		findings.push({ detail, group: group.name, kind, target });
	};
	const { found, unreadable } = candidateRepositories(fleetRoot);
	for (const { detail, directory, kind } of unreadable) add(kind, directory, detail);

	for (const { directory, path } of found) {
		// The group already settled the repositories it skipped.
		if (directory === group.owner || report.skippedDirectories.includes(directory)) continue;
		const folder = hooksFolder(path);
		if (!folder.ok) {
			add(
				'unreadable-hooks',
				directory,
				`which hooks git runs here is unknown: ${folder.error}`,
			);
			continue;
		}
		try {
			if (!runsGuard(join(folder.hooks, GUARD))) continue;
		} catch (err) {
			const why = thrown(err);
			add('unreadable-hooks', directory, `whether git runs ${GUARD} here is unknown: ${why}`);
			continue;
		}
		// The raw path is for lookup and matching; the one a finding shows is cleaned.
		const runs = cleanProbeLine(folder.hooks);
		if (report.reached.includes(directory)) {
			// A fork's verified copy outside the tree is the delivery's own, as readDispatch reads it.
			const delivered =
				same(folder.hooks, join(path, group.targetRoot)) ||
				selectsOutsideCopy(path, group.targetRoot);
			if (!delivered) {
				add(
					'stale-hooks-path',
					directory,
					`git runs ${GUARD} from ${runs}, but ${group.name} keeps its ` +
						`${group.targetRoot} current, so no delivery reaches the copy that runs`,
				);
			}
			continue;
		}
		const decline = declineState(path);
		if (decline.kind === 'declined') {
			report.skipped.push(cleanProbeLine(`${directory} (declines: ${decline.reason})`));
			continue;
		}
		if (decline.kind === 'unknown') {
			add(decline.finding, directory, unknownDeclineDetail(decline));
			continue;
		}
		add(
			'unreached',
			directory,
			`git runs ${GUARD} from ${runs}, and no ${group.name} delivery reaches it: ` +
				'add it as a target, or decline with .no-fleet-sync and a reason',
		);
	}
	return findings;
}

/**
 * Adds the sweep's findings to the report of each group that delivers force-push-guard.sh. Called
 * by the check alone. A run narrowed with --only compares part of the fleet, so it does not sweep.
 */
export function sweepUnreached(
	reports: GroupReport[],
	groups: SharedCoreGroup[],
	fleetRoot: string,
	only?: Set<string>,
): void {
	if (only !== undefined) return;
	for (const group of groups.filter(deliversPushGuard)) {
		const report = reports.find((candidate) => candidate.group === group.name);
		if (report !== undefined) report.findings.push(...reachFindings(group, report, fleetRoot));
	}
}
