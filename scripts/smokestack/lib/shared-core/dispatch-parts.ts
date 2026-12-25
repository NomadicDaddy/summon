/**
 * What each target's dispatched pre-commit runs, by name and hash, so how deep its commit-time
 * checks go is visible without opening the hook (delivered-guards-are-dispatched clause 5, Morticia
 * #83386, Roger #85244). The sweep prints a DISPATCH line per target; reconcile adds the same parts
 * and hash to its dispatch line.
 *
 * The parts are read from the file git really runs, and only from its bytes: a body that is one of
 * the owner's variants runs the leak guard plus the gates that variant requires
 * (`leak-guard+fast+licenses` for the full hook). Any other body, another tool's or ours from an
 * older release, is `unknown` rather than guessed from what it seems to call; where git runs
 * nothing it is `none`.
 *
 * smokestack owns this file and delivers it with `bun run shared-core:write`. Change it in
 * smokestack; every repository that takes it holds a byte-identical copy.
 */
import { join } from 'node:path';

import type { GroupReport } from './check.ts';
import type { SharedCoreGroup } from './manifest.ts';

import { dispatchedHash, HookReadError, hooksFolder } from './dispatched.ts';
import { readShared } from './owner.ts';

/** The short name each gate script goes by in a parts label. */
const GATE_NAMES: Readonly<Record<string, string>> = {
	'check:licenses': 'licenses',
	'smoke:qc:fast': 'fast',
};

/** For a group whose hook has variants: each variant's body, as read from the owner, to its parts. */
export function variantParts(
	group: SharedCoreGroup,
	ownerRoot: string,
): Map<string, string> | null {
	const entry = group.files.find((file) => (file.target ?? file.source) === group.hook);
	if (entry?.variants === undefined) return null;
	const parts = new Map<string, string>();
	for (const variant of entry.variants) {
		const gates = variant.requiresScripts.map((name) => GATE_NAMES[name] ?? name);
		const body = readShared(join(ownerRoot, group.sourceRoot, variant.source));
		parts.set(body, ['leak-guard', ...gates].join('+'));
	}
	return parts;
}

/**
 * What `hook` in the hooks `folder` of `target` runs, and its raw sha256 shortened to 12, from
 * `variantParts`. Its hash and its body are separate reads, and either can fail after the other
 * worked: both throw a HookReadError naming the target and hook, never a `none` or an `unknown` it
 * could not know (reconcile-readers-throw-instead-of-unreadable).
 */
export function hookParts(
	target: string,
	hooks: { folder: string; hook: string },
	parts: Map<string, string>,
): string {
	const path = join(hooks.folder, hooks.hook);
	try {
		const hash = dispatchedHash(path);
		if (hash === null) return 'none (no file there, or not executable)';
		return `${parts.get(readShared(path)) ?? 'unknown'} (sha256 ${hash.slice(0, 12)})`;
	} catch (err) {
		throw new HookReadError(target, hooks.hook, err);
	}
}

/** The DISPATCH line's account of `hook` in `directory`: what it runs, or why it cannot say. */
function dispatchRuns(
	fleetRoot: string,
	directory: string,
	hook: string,
	parts: Map<string, string>,
): string {
	const folder = hooksFolder(join(fleetRoot, directory));
	if (folder === null) return 'runs unknown (git could not name its hooks folder)';
	try {
		return `runs ${hookParts(directory, { folder, hook }, parts)}`;
	} catch (err) {
		if (!(err instanceof HookReadError)) throw err;
		return `is UNREADABLE: ${err.reason}`;
	}
}

/** The sweep's DISPATCH lines: each reached target's dispatched hook, for groups with variants. */
export function dispatchPartsLines(
	reports: GroupReport[],
	groups: SharedCoreGroup[],
	ownerRoot: string,
	fleetRoot: string,
): string[] {
	const lines: string[] = [];
	for (const report of reports) {
		const group = groups.find((g) => g.name === report.group);
		const parts = group === undefined ? null : variantParts(group, ownerRoot);
		if (group?.hook === undefined || parts === null || report.reached.length === 0) continue;
		lines.push(`\n${group.name} — what git runs as ${group.hook} in each target:`);
		for (const directory of [...report.reached].sort()) {
			const runs = dispatchRuns(fleetRoot, directory, group.hook, parts);
			lines.push(`  ${'DISPATCH'.padEnd(19)} ${directory}: ${group.hook} ${runs}`);
		}
	}
	return lines;
}
