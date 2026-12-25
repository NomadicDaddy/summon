/**
 * The dispatch half of the deliveries record: for each target a hook group reached, the hooks
 * folder git resolves there and, for each hook the group delivers, the hash of the file git would
 * run and whether it is byte-identical to the delivered copy (delivered-guards-are-dispatched,
 * criteria 1 and 10). A guard can be committed and never run; this is what lets the record say so.
 *
 * It is kept apart from the lock-backed `roots` entries on purpose. Those are made from a target's
 * lock and drive the lockless allowance, lost-delivery and departed findings; a target with no
 * lock is still recorded here, so recording one never changes those verdicts.
 *
 * smokestack owns this file and delivers it with `bun run shared-core:write`. Change it in
 * smokestack; every repository that takes it holds a byte-identical copy.
 */
import { join, posix } from 'node:path';

import type { SharedCoreGroup } from './manifest.ts';

import { chainedByHook } from './dispatch.ts';
import { dispatchedHash, HookReadError, hooksFolder, installedHash } from './dispatched.ts';
import { GIT_HOOKS } from './git-hooks.ts';
import { type Dispatch, reachedBy, readDispatch } from './hook.ts';
import { installedPath, lockFileIn } from './lock.ts';
import { carriedDependencies } from './owner.ts';
import { ownValue, setOwn } from './released-record.ts';

/** One delivered hook as git would dispatch it. */
export interface HookDispatch {
	/**
	 * sha256 of the raw bytes git would run, or null when it would run none: no file there, or one
	 * git may not execute.
	 */
	hash: null | string;
	/**
	 * Whether git runs exactly the bytes of the delivered copy in that target: the file at the
	 * group's installed path. Whether that copy still matches the owner is the sweep's question
	 * (DRIFT or BEHIND), not this one.
	 */
	identical: boolean;
	/**
	 * For a target with no lock whose hook another tool dispatches: the group's files that
	 * dispatcher reaches, which are all the write delivered there (hook.ts reachedBy). Reconcile
	 * holds the dispatcher to `hash`, so a later change to it is named rather than trusted.
	 */
	reaches?: string[];
}

/** One target: the folder git dispatches from (null where git could not say) and its hooks. */
export interface TargetDispatch {
	folder: null | string;
	hooks: Record<string, HookDispatch>;
}

/** Targets by directory, under one fleet root's key. */
export type DispatchSection = Record<string, TargetDispatch>;

/** Each git hook `group` delivers, by hook name, with its installed path in a target. */
export function deliveredHooks(group: SharedCoreGroup): Map<string, string> {
	const hooks = new Map<string, string>();
	for (const file of group.files) {
		const installed = installedPath(group, file);
		const name = posix.basename(installed);
		if ((GIT_HOOKS as readonly string[]).includes(name)) hooks.set(name, installed);
	}
	return hooks;
}

/**
 * What git would run in `targetPath` for each hook in `hooks` (name to installed path). A
 * dispatched hook or an installed copy that cannot be read throws a HookReadError naming the target
 * and hook, never a `hash` or an `identical` it could not know.
 */
export function targetDispatch(targetPath: string, hooks: Map<string, string>): TargetDispatch {
	const folder = hooksFolder(targetPath);
	const read: Record<string, HookDispatch> = {};
	for (const [name, installed] of hooks) {
		let hash: null | string;
		let delivered: null | string;
		try {
			hash = folder === null ? null : dispatchedHash(join(folder, name));
			delivered = installedHash(join(targetPath, installed));
		} catch (err) {
			throw new HookReadError(targetPath, name, err);
		}
		setOwn(read, name, { hash, identical: hash !== null && hash === delivered });
	}
	return { folder, hooks: read };
}

/** Groups and the targets each one reached, or was retired from. */
type Reach = { directories: string[]; group: SharedCoreGroup }[];

/** What a successful write hands the record of dispatch. */
export interface DispatchWrite {
	/** Targets the write deferred (hook-defer.ts): their recorded dispatch stays as it was. */
	kept: string[];
	/** Narrowed with `--only` or `--group`: merge hook by hook, and drop no target. */
	narrowed: boolean;
	/** The hook groups the write delivered, and where. */
	reached: Reach;
	/** Each group the write retired, with the one target it retired it from. */
	retired: Reach;
}

/**
 * The dispatch a write records: every group it delivered with the targets it reached, and each
 * group it actually retired with the target it retired it from. `retired` is the lock plan's own
 * pairs, as the write applied them (retire.ts), never every `--only` name crossed with every
 * `--retire` group: a target where the retirement was refused, or that does not declare the group,
 * keeps its hooks recorded (Roger #84886).
 */
export function dispatchWrite(
	owned: { deferred?: string[]; group: string; reached: string[] }[],
	byName: Map<string, SharedCoreGroup>,
	write: { groups: string[]; only?: Set<string>; retire: Set<string> },
	retired: { directory: string; group: string }[],
): DispatchWrite {
	const reach = (name: string, directories: string[]): Reach => {
		const group = byName.get(name);
		return group === undefined ? [] : [{ directories, group }];
	};
	return {
		kept: [...new Set(owned.flatMap((report) => report.deferred ?? []))],
		narrowed: write.only !== undefined || write.groups.length > 0,
		reached: owned
			.filter((report) => !write.retire.has(report.group))
			.flatMap((report) => reach(report.group, report.reached)),
		retired: retired.flatMap(({ directory, group }) => reach(group, [directory])),
	};
}

/** The hooks each target loses to a retirement, by directory. */
export function retiredHooks(retired: Reach): Map<string, string[]> {
	const dropped = new Map<string, string[]>();
	for (const { directories, group } of retired) {
		const hooks = [...deliveredHooks(group).keys()];
		if (hooks.length === 0) continue;
		for (const directory of directories) {
			dropped.set(directory, [...(dropped.get(directory) ?? []), ...hooks]);
		}
	}
	return dropped;
}

/**
 * The hooks a write records for `group` in the target at `path`, by name to installed path, with
 * the dispatch they were judged by where another tool runs them. A locked target takes every hook
 * the group delivers. A target with no lock takes none where nothing dispatches the group, and
 * only the group's own hook where another tool does. Reconcile's confirm and its coverage check
 * ask this too, so the write and both hold one rule.
 */
export function takenHooks(
	group: SharedCoreGroup,
	path: string,
): { foreign: Dispatch | null; hooks: Map<string, string> } {
	const hooks = deliveredHooks(group);
	if (hooks.size === 0 || group.hook === undefined || lockFileIn(path) !== null) {
		return { foreign: null, hooks };
	}
	const dispatch = readDispatch(group, path);
	if (dispatch.unguarded) return { foreign: null, hooks: new Map() };
	if (dispatch.dispatches) return { foreign: null, hooks };
	const installed = hooks.get(group.hook);
	const own =
		installed === undefined ? new Map<string, string>() : new Map([[group.hook, installed]]);
	return { foreign: dispatch, hooks: own };
}

/**
 * The dispatch of every target the given hook groups reached, each target's hooks from every
 * group that reached it. A group that delivers no hook adds nothing. Nor does a group the write
 * stood down in a target with no lock (check.ts, clause 4): where nothing dispatches it, it
 * delivered nothing and records nothing; where another tool does, it records only the group's own
 * hook, with what that dispatcher reaches. A locked target is held to its whole group.
 *
 * A target whose installed copy cannot be read is left out of `section` and named in `failed`, so
 * the write keeps its recorded entry and fails, and every other target is still read.
 */
export function dispatchOf(
	reached: Reach,
	fleetRoot: string,
	ownerRoot: string,
): { failed: HookReadError[]; section: DispatchSection } {
	const hooksByTarget = new Map<string, Map<string, string>>();
	const reachesByTarget = new Map<string, Map<string, string[]>>();
	for (const { directories, group } of reached) {
		// What the owner's hook chains, read once per group and only where a foreign dispatcher needs it.
		let chain: { chained: Set<string>; dependencies: Map<string, Set<string>> } | undefined;
		for (const directory of directories) {
			const taken = takenHooks(group, join(fleetRoot, directory));
			if (taken.hooks.size === 0) continue;
			if (taken.foreign !== null && group.hook !== undefined) {
				chain ??= {
					chained: chainedByHook(group, ownerRoot),
					dependencies: carriedDependencies(group, ownerRoot),
				};
				const reaches = reachedBy(taken.foreign, chain.chained, chain.dependencies);
				const byHook = reachesByTarget.get(directory) ?? new Map<string, string[]>();
				reachesByTarget.set(directory, byHook.set(group.hook, [...reaches].sort()));
			}
			const known = hooksByTarget.get(directory) ?? new Map<string, string>();
			for (const [name, installed] of taken.hooks) known.set(name, installed);
			hooksByTarget.set(directory, known);
		}
	}
	const section: DispatchSection = {};
	const failed: HookReadError[] = [];
	for (const [directory, hooks] of hooksByTarget) {
		let target: TargetDispatch;
		try {
			target = targetDispatch(join(fleetRoot, directory), hooks);
		} catch (err) {
			if (!(err instanceof HookReadError)) throw err;
			failed.push(new HookReadError(directory, err.hook, err.cause));
			continue;
		}
		for (const [hook, reaches] of reachesByTarget.get(directory) ?? []) {
			const read = ownValue(target.hooks, hook);
			if (read !== undefined) setOwn(target.hooks, hook, { ...read, reaches });
		}
		setOwn(section, directory, target);
	}
	return { failed, section };
}

/**
 * The section after a write. A write that was not narrowed replaces it, so the recorded set is the
 * delivered set and a target it no longer reaches is dropped. A narrowed write (`--only` or
 * `--group`) merges hook by hook: each hook it read replaces that hook, and every hook it did not
 * look at is kept, so a push-guards write leaves the same target's pre-commit recorded (Roger
 * #84767). A kept hook stays as it was last read; reconcile reads every hook live.
 *
 * Either way, a hook `dropped` names for a target is removed from it, and a target left with no
 * hook is removed: a group retired from a target stops being checked there, and the target's other
 * groups stay (Roger #84857). A hook this write read at that target, for a group it still
 * delivers there, is never dropped, so retiring one group cannot erase another's hook of the same
 * name (Morticia #84887).
 *
 * A target in `kept` was deferred (hook-defer.ts): the write changed nothing there, so even a write
 * that was not narrowed keeps its recorded entry whole, matching its confirmed groups and lock.
 */
export function mergedSection(
	before: DispatchSection | undefined,
	reached: DispatchSection,
	narrowed: boolean,
	dropped: Map<string, string[]> = new Map(),
	kept: string[] = [],
): DispatchSection {
	const merged: DispatchSection = narrowed ? { ...before } : { ...reached };
	for (const directory of kept) {
		if (
			before !== undefined &&
			Object.hasOwn(before, directory) &&
			!Object.hasOwn(reached, directory)
		) {
			setOwn(merged, directory, before[directory] as DispatchSection[string]);
		}
	}
	if (narrowed) {
		for (const [directory, target] of Object.entries(reached)) {
			const kept =
				before !== undefined && Object.hasOwn(before, directory)
					? before[directory]
					: undefined;
			setOwn(merged, directory, {
				folder: target.folder,
				hooks: { ...kept?.hooks, ...target.hooks },
			});
		}
	}
	for (const [directory, hooks] of dropped) {
		const target = Object.hasOwn(merged, directory) ? merged[directory] : undefined;
		if (target === undefined) continue;
		const read = Object.hasOwn(reached, directory) ? reached[directory]?.hooks : undefined;
		const left = Object.fromEntries(
			Object.entries(target.hooks).filter(
				([name]) =>
					!hooks.includes(name) || (read !== undefined && Object.hasOwn(read, name)),
			),
		);
		if (Object.keys(left).length === 0) Reflect.deleteProperty(merged, directory);
		else setOwn(merged, directory, { folder: target.folder, hooks: left });
	}
	return merged;
}
