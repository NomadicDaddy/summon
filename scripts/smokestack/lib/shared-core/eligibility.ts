/**
 * Whether a resolved target is one this run may compare at all, and why not when it is not.
 *
 * Separate from check.ts because it answers a different question in a different vocabulary. That
 * file classifies FILES against their owner; this one admits or excludes a REPOSITORY before any
 * file is read, and every exclusion here has to come back with a sentence a person can act on.
 *
 * An excluded repository is skipped WITH ITS REASON rather than dropped, and that is the whole point
 * of the split. A target that quietly disappears from a run reads exactly like a target that passed:
 * `common` sat excluded-in-prose and reported `uncovered` for two days (punchlist S14), and eleven
 * repositories once read as current because a narrower predicate returned a complete-looking number
 * rather than a smaller one (punchlist C5).
 *
 * smokestack owns this file and delivers it with `bun run shared-core:write`. Change it in
 * smokestack; every repository that takes it holds a byte-identical copy.
 */
import { existsSync } from 'node:fs';
import { join } from 'node:path';

import type { SharedCoreGroup } from './manifest.ts';
import type { Target } from './targets.ts';

import { declineState, type DeclineState } from './decline-probe.ts';

/**
 * Whether this target is compared: `reason` is null when it is. `decline` is the one remote probe
 * the decision used, so a caller that reports an `unknown` decline reports the same probe that
 * excluded the repository, never a second one that might answer differently.
 */
export interface SkipDecision {
	decline: DeclineState;
	reason: null | string;
}

/**
 * Decides whether a target is compared, and why not when it is not.
 *
 * Order is deliberate. A repository states its own position before anything else is read about it,
 * so a decline is reported as a decline rather than as whichever incidental property — an absent
 * package.json, an unset hooks path — happens to be noticed first. An `unknown` decline is still a
 * decline here: the repository is skipped and nothing is written (decline-probe.ts). A caller that
 * has already probed this repository passes `decline` so it is not probed again.
 */
export function skipDecision(
	group: SharedCoreGroup,
	target: Target,
	scripts: null | Record<string, string>,
	decline?: DeclineState,
): SkipDecision {
	if (!existsSync(target.path)) return { decline: { kind: 'none' }, reason: 'not checked out' };

	const state = decline ?? declineState(target.path);
	if (state.kind !== 'none') return { decline: state, reason: `declines: ${state.reason}` };
	return { decline: state, reason: unreadableWiring(group, target, scripts) };
}

/** The reason a target is not compared, or null when it is: `skipDecision` without the probe. */
export function skipReason(
	group: SharedCoreGroup,
	target: Target,
	scripts: null | Record<string, string>,
): null | string {
	return skipDecision(group, target, scripts).reason;
}

/** Why a target's package.json keeps it out of this group, or null when it does not. */
function unreadableWiring(
	group: SharedCoreGroup,
	target: Target,
	scripts: null | Record<string, string>,
): null | string {
	if (scripts === null) {
		// readScripts gives null for both, and they want different fixes.
		const present = existsSync(join(target.path, 'package.json'));
		if (group.requiresPackageJson === true) {
			return present ? 'package.json is not valid JSON' : 'no package.json';
		}
		// A group whose package.json needs are per file still takes its other files where there is
		// no package.json at all (check.ts leaves the flagged ones out). A broken one is not "none":
		// the wiring could not be read, so the repository is told to fix it, as before.
		if (present && group.files.some((file) => file.requiresPackageJson)) {
			return 'package.json is not valid JSON';
		}
	}
	return null;
}
