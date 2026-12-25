/**
 * How a group's hook, and the guards that hook chains, stand in one target.
 *
 * Split out of check.ts because it answers a question that file only consumes. check.ts compares a
 * target's copy of a file against its owner; this decides, before and after that comparison, whether
 * the file is one the comparison may speak for at all: whether anything dispatches it here. Whose a
 * differing hook is lives in hook-claim.ts. Every answer that is not "compare it" comes back as a
 * finding with no destination, which is what keeps the writer from ever acting on it.
 *
 * smokestack owns this file and delivers it with `bun run shared-core:write`. Change it in
 * smokestack; every repository that takes it holds a byte-identical copy.
 */
import type { Finding } from './check.ts';
import type { SharedCoreGroup } from './manifest.ts';

import {
	chainedByHook,
	dispatcherBody,
	executableShell,
	hooksPath,
	invokes,
	namesTargetRoot,
} from './dispatch.ts';
import { selectsOutsideCopy } from './outside-hooks.ts';
import { carriedDependencies } from './owner.ts';

/**
 * What git dispatches in one target, read once per target.
 *
 * The dispatcher is conditional on the target's dispatcher, exactly as the full hook variant is
 * conditional on the script contract. One repository in this fleet reaches leak-guard.sh through
 * simple-git-hooks and never sets core.hooksPath; it IS covered, and writing a .githooks/pre-commit
 * there would install a file git never executes while reporting the repository as current.
 *
 * The guards are unconditional on the REPOSITORY — they need only bash and git, which is why they
 * already work under a foreign dispatcher — but not on the DISPATCHER, which has to actually call
 * them. Where dispatch is ours that is settled by construction. Where it is not, `foreign` holds
 * whatever git really runs, and the guard's applicability is read out of it instead of assumed in
 * either direction.
 */
export interface Dispatch {
	/** core.hooksPath as configured, or an empty string when it is unset. */
	configured: string;
	/** The group has no hook, or core.hooksPath resolves to the group's targetRoot. */
	dispatches: boolean;
	/** The hook git really runs when dispatch is not ours, or null when there is none. */
	foreign: null | string;
	/**
	 * No dispatcher at all is not a foreign one declining our guards: nothing runs, so no guard
	 * does. Reading it as unmanaged dispatch plus not-applicable guards called deeper.project and
	 * three redesign trees covered (card 001c42b9). Unwritable, since the sync never sets a hooks
	 * path, and no file of the group gets a finding of its own.
	 */
	unguarded: boolean;
}

export function readDispatch(group: SharedCoreGroup, targetPath: string): Dispatch {
	const configured = group.hook === undefined ? '' : hooksPath(targetPath);
	// An opted-in fork dispatches from a verified copy under its git common directory instead of the
	// in-tree folder, counted only while that copy is usable (outside-hooks.ts); the in-tree files
	// are still compared against the lock.
	const dispatches =
		group.hook === undefined ||
		namesTargetRoot(targetPath, configured, group.targetRoot) ||
		selectsOutsideCopy(targetPath, group.targetRoot);
	const foreign = dispatches
		? null
		: dispatcherBody(targetPath, configured, group.hook as string);
	return { configured, dispatches, foreign, unguarded: !dispatches && foreign === null };
}

export function unguardedFinding(
	group: SharedCoreGroup,
	dispatch: Dispatch,
	target: string,
): Finding {
	const where =
		dispatch.configured === ''
			? 'core.hooksPath is unset and .git/hooks has none'
			: `${dispatch.configured} has none`;
	return {
		detail: `no ${group.hook} runs here: ${where}`,
		group: group.name,
		kind: 'unguarded',
		target,
	};
}

/**
 * Whether one of the group's files is compared in this target, and why not when it is not.
 * `unguarded` is the one answer with no finding of its own: the target already carries the single
 * finding that says nothing runs.
 */
export type Standing = 'applies' | 'not-applicable' | 'unguarded' | 'unmanaged-dispatch';

/**
 * A guard is delivered where something runs it, and nowhere else. Under a foreign dispatcher only
 * that dispatcher can answer which of our guards it chains, and it answers differently per file: in
 * the repository named above, the pre-commit that dispatcher runs calls leak-guard.sh, so that
 * guard is covered and verified here, while its pre-push calls only aidd-history-guard.sh and never
 * screenshot-guard.sh.
 *
 * Both assumptions are wrong. Treating every guard as applicable classifies screenshot-guard.sh as
 * `uncovered` — which carries a source and a destination, so `--write` delivers a guard nothing
 * will ever invoke and the note goes green while the repository is no safer. Treating none as
 * applicable stops verifying the guards a foreign dispatcher genuinely does run, which is most of
 * the coverage such a repository has. So this reads the dispatcher rather than guessing, and a
 * guard it does not name gets a classification with no destination, which is what makes it
 * unwritable.
 *
 * The same holds for every other file of the group, not only the guards the hook chains: where the
 * write leaves a target's hooks alone it delivers none of the group's helpers either
 * (delivered-guards-are-dispatched, clause 4). aidd-run-watch and reddit-watch were given
 * leak-guard-setup.sh and the post-* hooks with no pre-commit, a partial delivery that read like a
 * guarded one. So where nothing dispatches, nothing of the group applies; under a foreign
 * dispatcher, exactly what it reaches does: the chained guards its body names, and what those run
 * in turn (`dependencies`, from owner.ts carriedDependencies). A guard it reaches only through
 * something this cannot read stays not-applicable: unverified, never assumed covered.
 */
export function standingOf(
	group: SharedCoreGroup,
	name: string,
	dispatch: Dispatch,
	chained: Set<string>,
	dependencies: ReadonlyMap<string, ReadonlySet<string>> = new Map(),
): Standing {
	if (dispatch.dispatches) return 'applies';
	if (dispatch.unguarded) return 'unguarded';
	if (name === group.hook) return 'unmanaged-dispatch';
	return reachedBy(dispatch, chained, dependencies).has(name) ? 'applies' : 'not-applicable';
}

/**
 * The group's files a foreign dispatcher reaches: each chained guard its executable lines name,
 * and every carried file those run in turn, transitively.
 */
export function reachedBy(
	dispatch: Dispatch,
	chained: Set<string>,
	dependencies: ReadonlyMap<string, ReadonlySet<string>>,
): Set<string> {
	const code = executableShell(dispatch.foreign ?? '');
	const pending = [...chained].filter((name) => invokes(code, name));
	const reached = new Set<string>();
	for (let name = pending.pop(); name !== undefined; name = pending.pop()) {
		if (reached.has(name)) continue;
		reached.add(name);
		pending.push(...(dependencies.get(name) ?? []));
	}
	return reached;
}

/** The finding for a file that is not compared here because of how this target dispatches. */
export function standingFinding(
	group: SharedCoreGroup,
	name: string,
	standing: 'not-applicable' | 'unmanaged-dispatch',
	target: string,
): Finding {
	const detail =
		standing === 'unmanaged-dispatch'
			? `${name}: core.hooksPath does not resolve to ${group.targetRoot}; dispatch is not managed here`
			: `${group.targetRoot}/${name} does not apply: ${group.hook} here is the target's own and does not run it`;
	return { detail, group: group.name, kind: standing, target };
}

/**
 * What a group's hook reaches, read once per check: the guards it chains, and what each carried file
 * runs in turn. standingOf takes both, so a foreign dispatcher is judged by its whole closure.
 */
export function hookReach(
	group: SharedCoreGroup,
	ownerRoot: string,
): { chained: Set<string>; dependencies: Map<string, Set<string>> } {
	return {
		chained: chainedByHook(group, ownerRoot),
		dependencies: carriedDependencies(group, ownerRoot),
	};
}
