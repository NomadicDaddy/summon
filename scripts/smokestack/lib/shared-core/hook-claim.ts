/**
 * Whose a differing file at a delivered hook path is: the owner's stale copy (drift, written), a
 * chain kept by hand, ours matching nothing shipped, or the target's own hook (never written).
 *
 * Split out of hook.ts, which answers what dispatches a group's hook in a target; this answers whose
 * a hook file is once it differs. Nothing here opens the owner except to read the variants and
 * generations a differing file is compared with, and whether a delivered hook runs the repository's.
 *
 * smokestack owns this file and delivers it with `bun run shared-core:write`. Change it in
 * smokestack; every repository that takes it holds a byte-identical copy.
 */
import { join, posix } from 'node:path';

import type { Finding } from './check.ts';
import type { SharedCoreFile, SharedCoreGroup } from './manifest.ts';

import { readShared, sourcesOf } from './owner.ts';

/**
 * Whose a hook is, by its content alone.
 *
 * Two ways a differing hook is NOT drift, both of which the existing installers already honor and
 * neither of which the write path may ever overwrite. A hook missing the group's marker belongs to
 * another tool; core.hooksPath holds one hook of each name, so replacing it disables whatever was
 * there. A hook carrying the local-chain marker is a repository that deliberately maintains its own
 * chain around the guard, which is a correct configuration — calling it drift is how a check
 * pressures someone into reverting working code.
 */
export function hookClaim(
	group: SharedCoreGroup,
	actual: string,
): 'foreign-hook' | 'local-chain' | 'ours' {
	if (group.hookMarker !== undefined && !actual.includes(group.hookMarker)) return 'foreign-hook';
	if (group.localChainMarker !== undefined && actual.includes(group.localChainMarker)) {
		return 'local-chain';
	}
	return 'ours';
}

/**
 * True when a hook that is ours by marker matches no current variant and no generation the owner
 * once committed.
 *
 * Ours by marker, undeclared, and matching NO variant — which content cannot tell apart from a
 * hand-written chain whose author never added the marker. Both call the guard and both match
 * neither variant, so overwriting deletes real commit-time checks and leaving it lets a stale copy
 * read as covered.
 *
 * Fatal AND unwritable, which no other kind is. `install-leak-guard.ts` refuses this state
 * outright, and calling it plain `drift` would have the writer overwrite it; either reading picks a
 * loser: refuse and let a stale hook go unnoticed, or overwrite and delete someone's checks. This
 * picks neither. The gate stays red until a person decides, and the writer is given no destination
 * to decide it with.
 *
 * Matching ANOTHER variant is deliberately not this: that is a target whose package.json now
 * defines a different set of the scripts the variants require, and moving it to the matching
 * variant is exactly what `requiresScripts` is for. It is drift. Nor is matching a generation the
 * owner once committed: that is the stale copy drift was defined for, and the only way a fleet
 * ever takes a hook change (the first change to pre-push since aidd 3.0.0 read all sixty targets as
 * diverged).
 */
function divergedHook(
	group: SharedCoreGroup,
	file: SharedCoreFile,
	actual: string,
	ownerRoot: string,
	generationsOf: (source: string) => string[],
): boolean {
	const variants = sourcesOf(file).map((s) => readShared(join(ownerRoot, group.sourceRoot, s)));
	if (variants.includes(actual)) return false;
	return !sourcesOf(file).flatMap(generationsOf).includes(actual);
}

/** What a delivered hook carries when it runs the repository's own hook of its name. */
const RUNS_OWN_HOOK = '.githooks/$(basename "$0")';

/**
 * A file at a delivered hook path that is not ours: the target's own hook, which writing over would
 * silently stop. Fatal and unsettled at every hook path, the group's own included (#110722,
 * #110738), so the write never writes it and withholds the lock and the record rather than vouch for
 * its bytes. Moving it is the way out only where the copy this target takes, `expected`, runs the
 * repository's hook there: another variant that does is no help to this target (Roger #111126).
 */
function foreignFinding(
	group: SharedCoreGroup,
	file: SharedCoreFile,
	why: string,
	target: string,
	expected: string,
): Finding {
	const name = file.target ?? file.source;
	const way = expected.includes(RUNS_OWN_HOOK)
		? `move it to .githooks/${name}, which the delivered ${name} runs when git tracks it as ` +
			`executable (git update-index --chmod=+x .githooks/${name})`
		: `nothing delivered runs a ${name} of the repository's, so take it out of this folder`;
	return {
		detail: `${group.targetRoot}/${name} is not ${group.owner}'s (${why}); refusing to overwrite it: ${way}, commit, and write again`,
		group: group.name,
		kind: 'foreign-hook',
		path: posix.join(group.targetRoot, name),
		target,
	};
}

/**
 * The finding for a file git runs that is present and differs from the variant this target should
 * hold, or null when the difference is plain drift the writer replaces.
 *
 * The group's own hook is judged by its marker, below. Every other hook name the group delivers
 * (commit-msg, post-merge and the rest) carries no marker, so a differing copy there is ours when it
 * carries the owner's ownership line or is a generation the owner once committed, and drift; anything
 * else is foreign (delivery-refuses-a-foreign-file-at-any-delivered-hook-path). Whose it is reads
 * every variant and generation; the way out reads only `expected`, the variant this target takes.
 */
export function differingHookFinding(
	group: SharedCoreGroup,
	file: SharedCoreFile,
	text: { actual: string; expected: string },
	target: string,
	ownerRoot: string,
	generationsOf: (source: string) => string[],
): Finding | null {
	const { actual, expected } = text;
	const name = file.target ?? file.source;
	if (name !== group.hook) {
		if (actual.includes(`${group.owner} owns this file`)) return null;
		if (!divergedHook(group, file, actual, ownerRoot, generationsOf)) return null;
		const why = 'no ownership line, no version it shipped';
		return foreignFinding(group, file, why, target, expected);
	}
	const claim = hookClaim(group, actual);
	if (claim === 'foreign-hook') {
		return foreignFinding(group, file, `no '${group.hookMarker}'`, target, expected);
	}
	if (claim === 'local-chain') {
		return {
			detail: `${name} is a hand-maintained local chain; the guard it carries was verified, the hook body is the target's own`,
			group: group.name,
			kind: 'local-chain',
			target,
		};
	}
	if (!divergedHook(group, file, actual, ownerRoot, generationsOf)) return null;
	return {
		detail: `${name} calls the guard but matches no current variant and does not declare itself a local chain — either delete it and re-run to take the current variant, or add '${group.localChainMarker ?? 'the local-chain marker'}' to its header if its extra steps are deliberate`,
		group: group.name,
		kind: 'diverged-hook',
		target,
	};
}
