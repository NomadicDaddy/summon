/**
 * What check:shared-core says about a clone's hooks when its branches can lack the in-tree folder.
 *
 * Two cases (leak-guard-runs-on-fork-pr-branches, clauses 2 and 3; Roger #85126, #85323; Morticia
 * #85128):
 *
 * - A clone opted in with hooks-outside-tree.ts --fork runs a copy under its git common directory.
 *   It is current only when git dispatches from the generation its source branch names and that
 *   folder is the source's set as git would run it (outside-source.ts). The in-tree lock plays no
 *   part: it stays tied to the in-tree files, which the existing checks verify, and a checkout of
 *   a branch without one is judged by the source like any other. A recorded source branch that no
 *   longer exists is reported too, because every later refresh would fail.
 *   Every other checkout must run that copy too, and one that does not is reported.
 * - A clone not opted in whose hooks run from the in-tree folder runs nothing on a checkout whose
 *   HEAD lacks scripts/smokestack/hooks. Each such checkout is reported by name. Only checked-out
 *   branches count, so an old branch that predates the folder and sits unused is not a finding.
 *
 * Where hooks run is git's own answer, read without the caller's repository variables
 * (dispatched.ts). The delivered hook file cannot be imported from here: its path relative to this
 * folder differs between the owner (.githooks) and a target (scripts/smokestack/hooks).
 *
 * smokestack owns this file and delivers it with `bun run shared-core:write`. Change it in
 * smokestack; every repository that takes it holds a byte-identical copy.
 */
import { existsSync } from 'node:fs';

import type { Finding } from './check.ts';

import { namesTargetRoot } from './dispatch.ts';
import { hooksFolder, readOnlyGit } from './dispatched.ts';
import { copyProblem, sourceSet } from './outside-source.ts';
import { SELF_GROUP } from './self-record.ts';

export const SOURCE_REF_KEY = 'smokestack.hooksSourceRef';
const HOOKS_FOLDER = 'scripts/smokestack/hooks';

export type OutsideKind =
	| 'hooks-not-run-on-branch'
	| 'hooks-outside-not-selected'
	| 'hooks-outside-source-missing'
	| 'hooks-outside-stale';

export interface OutsideFinding {
	detail: string;
	kind: OutsideKind;
}

/** Forward slashes, no trailing one, and one case on Windows, so two spellings compare equal. */
function comparable(path: string): string {
	const plain = path.replaceAll('\\', '/').replace(/\/+$/u, '');
	return process.platform === 'win32' ? plain.toLowerCase() : plain;
}

function sourceOf(root: string): string {
	return readOnlyGit(root, ['config', '--local', '--get', SOURCE_REF_KEY]) ?? '';
}

/** Each checkout of the clone: its path and the branch it has checked out, or a detached HEAD. */
function checkouts(root: string): { branch: string; path: string }[] {
	const found: { branch: string; path: string }[] = [];
	const listed = readOnlyGit(root, ['worktree', 'list', '--porcelain']) ?? '';
	for (const block of listed.split(/\r?\n\r?\n/u)) {
		const lines = block.split(/\r?\n/u);
		const path = lines.find((line) => line.startsWith('worktree '))?.slice('worktree '.length);
		if (path === undefined || !existsSync(path)) continue;
		const ref = lines.find((line) => line.startsWith('branch '))?.slice('branch '.length);
		found.push({ branch: ref?.replace(/^refs\/heads\//u, '') ?? 'detached HEAD', path });
	}
	return found;
}

/** The findings for a clone opted in with `source` as its source branch. */
function opted(root: string, source: string): OutsideFinding[] {
	const findings: OutsideFinding[] = [];
	const common = readOnlyGit(root, ['rev-parse', '--path-format=absolute', '--git-common-dir']);
	const selected = hooksFolder(root) ?? '';
	const set = common === null ? null : sourceSet(root, source, common.replaceAll('\\', '/'));
	if (set === null) {
		findings.push({
			detail: `${SOURCE_REF_KEY} names ${source}, which is not a local branch; every refresh will fail`,
			kind: 'hooks-outside-source-missing',
		});
	}
	const ours =
		common !== null &&
		comparable(selected).startsWith(`${comparable(common)}/smokestack/hooks-`) &&
		existsSync(selected);
	if (!ours) {
		findings.push({
			detail: `git runs hooks from '${selected}', not a copy under ${String(common)}/smokestack; run hooks-outside-tree.ts --refresh`,
			kind: 'hooks-outside-not-selected',
		});
		return findings;
	}
	if (set === null) return findings;
	let problem: null | string;
	if (typeof set === 'string') problem = `${source} no longer verifies: ${set}`;
	else if (comparable(selected) !== comparable(set.folder))
		problem = `git runs ${selected}, but ${source} names ${set.folder}`;
	else problem = copyProblem(root, selected, set);
	if (problem !== null) {
		findings.push({
			detail: `${problem}; run hooks-outside-tree.ts --refresh on ${source}`,
			kind: 'hooks-outside-stale',
		});
	}
	return findings;
}

/**
 * True when the clone holding `root` is opted in and git runs its hooks from the copy its source
 * branch names, usable as git would run it, so readDispatch (hook.ts) counts that copy as our
 * dispatch for a group whose folder is the in-tree hooks folder. Any outside finding means no.
 */
export function selectsOutsideCopy(root: string, targetRoot: string): boolean {
	if (targetRoot !== HOOKS_FOLDER) return false;
	const source = sourceOf(root);
	return source !== '' && opted(root, source).length === 0;
}

/**
 * The outside-hooks findings for one target, as check:shared-core reports them. Read once per
 * target, under the leak-guard hooks group that delivers hooks-outside-tree.ts, as self-record.ts
 * reads the verified name.
 */
export function outsideFindings(
	group: { name: string },
	target: { directory: string; path: string },
): Finding[] {
	if (group.name !== SELF_GROUP) return [];
	return outsideHooksFindings(target.path).map(({ detail, kind }) => ({
		detail,
		group: group.name,
		kind,
		target: target.directory,
	}));
}

/**
 * Each checkout of an opted-in clone that does not run the current copy, which `root` runs. Under
 * extensions.worktreeConfig a checkout can name its own hooks path, so the opt-in, which is per
 * clone, does not select the copy there until --refresh runs in it (Roger #103999).
 */
function uncovered(root: string): OutsideFinding[] {
	const selected = comparable(hooksFolder(root) ?? '');
	const findings: OutsideFinding[] = [];
	for (const { branch, path } of checkouts(root)) {
		const runs = hooksFolder(path) ?? '';
		if (comparable(runs) === selected) continue;
		findings.push({
			detail: `${branch} at ${path} does not run the current copy: git runs hooks from '${runs}' there; run hooks-outside-tree.ts --refresh in it`,
			kind: 'hooks-outside-not-selected',
		});
	}
	return findings;
}

/** Every finding for the clone holding `root`. */
export function outsideHooksFindings(root: string): OutsideFinding[] {
	const source = sourceOf(root);
	if (source !== '') {
		const own = opted(root, source);
		return own.length === 0 ? uncovered(root) : own;
	}
	const findings: OutsideFinding[] = [];
	for (const { branch, path } of checkouts(root)) {
		if (!namesTargetRoot(path, hooksFolder(path) ?? '', HOOKS_FOLDER)) continue;
		if ((readOnlyGit(path, ['ls-tree', '-d', 'HEAD', '--', HOOKS_FOLDER]) ?? '') !== '')
			continue;
		findings.push({
			detail: `no hook runs on ${branch} at ${path}: its HEAD has no ${HOOKS_FOLDER}; opt the clone in with hooks-outside-tree.ts --fork --source <branch>`,
			kind: 'hooks-not-run-on-branch',
		});
	}
	return findings;
}
