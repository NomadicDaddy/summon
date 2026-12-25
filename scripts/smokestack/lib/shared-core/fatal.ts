/**
 * Which findings fail the gate. Kept apart from check.ts, which classifies, so the rule that decides
 * the exit code reads as one list in one place.
 *
 * smokestack owns this file and delivers it with `bun run shared-core:write`. Change it in
 * smokestack; every repository that takes it holds a byte-identical copy.
 */
import type { Finding } from './check.ts';

/**
 * The kinds that fail the gate. Two are a target running a stale copy of a guard while reporting as
 * covered: see check.ts's header for why absence is not one of them, and `divergedHook` in
 * hook-claim.ts for why that fatal kind is deliberately unwritable. The other two come from a
 * target's lock: files that are current under a lock that does not say so, and a file the lock's
 * delivery included that is gone, which is the one absence that is not a rollout gap. See
 * lock-check.ts. The last is a group
 * whose wiring is its point, held by a repository that does not run it: see wiring.ts. And a script
 * or hook still naming where a moved group used to be: see old-path.ts. And a repository whose
 * membership cannot be read or no longer covers what it carries: see membership-check.ts. And a
 * declined repository whose decline file or remote list could not be read, so its decline is honoured
 * unproven: see decline-probe.ts. And a repository running the push guards from a copy no delivery
 * keeps current, one whose hooks could not be read, or a folder the sweep could not list: see
 * unreached.ts. And a fork running a stale copy of its hooks from outside the tree: see
 * outside-hooks.ts. And a repository's own hook at any delivered hook path, which the write will
 * not overwrite: see `differingHookFinding` in hook-claim.ts.
 */
export function isFatal(finding: Finding): boolean {
	return (
		finding.kind === 'diverged-hook' ||
		finding.kind === 'drift' ||
		finding.kind === 'foreign-hook' ||
		finding.kind === 'hooks-outside-stale' ||
		finding.kind === 'lost-delivery' ||
		finding.kind === 'not-run' ||
		finding.kind === 'old-path' ||
		finding.kind === 'stale-hooks-path' ||
		finding.kind === 'stale-lock' ||
		finding.kind === 'undeclared-carrier' ||
		finding.kind === 'unnamed' ||
		finding.kind === 'unreached' ||
		finding.kind === 'unreadable-decline' ||
		finding.kind === 'unreadable-folder' ||
		finding.kind === 'unreadable-hooks' ||
		finding.kind === 'unreadable-membership' ||
		finding.kind === 'unreadable-remote'
	);
}
