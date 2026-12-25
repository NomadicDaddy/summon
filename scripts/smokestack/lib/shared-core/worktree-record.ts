/**
 * The record a run reads and writes, with what its write settled held as pending until the target
 * has kept it (worktree-delivery-records-against-its-canonical-checkout and shared-core-record-
 * follows-a-restored-delivery; pending.ts holds the pending record itself).
 *
 * A worktree target is read against its canonical checkout's record: its own pending delivery if
 * one is recorded, else what the canonical checkout is confirmed to hold, which is what the
 * worktree branched from. A fleet root holding only worktrees needs no section of its own, so no
 * temporary root is adopted.
 *
 * A write into a canonical checkout is made before that checkout's own gate decides it: the target
 * commits it on green and restores it from HEAD on red. So what a write settles anywhere goes to
 * `pending`, never into the confirmed record, and the reconcile confirms it once the target has
 * committed it, or cancels it once the target is back on what is confirmed. Meanwhile a canonical
 * checkout whose lock names its pending delivery is read against that delivery, so the sweep holds
 * the written files to what was written; one whose lock does not is read against the confirmed
 * record, as a restored one is.
 *
 * smokestack owns this file and delivers it with `bun run shared-core:write`. Change it in
 * smokestack; every repository that takes it holds a byte-identical copy.
 */
import { existsSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';

import type { PendingDelivery } from './delivery-shape.ts';
import type { HookReadError } from './dispatched.ts';

import {
	deliveredBy,
	type Deliveries,
	readDeliveries,
	readRecordParts,
	rootKey,
	sameDelivery,
	settledEntries,
	writeRecordParts,
} from './deliveries.ts';
import { dispatchOf, type DispatchWrite, mergedSection, retiredHooks } from './dispatch-record.ts';
import { type Lock, readLock } from './lock.ts';
import {
	branchOf,
	type Canonical,
	canonicalOf,
	clearPending,
	readPending,
	recordPending,
} from './pending.ts';
import { withRecordLock } from './record-lock.ts';
import {
	ownValue,
	type Releases,
	type ReleaseWrite,
	type ReleasingSection,
	setOwn,
	withReleases,
} from './released-record.ts';

export interface RunRecord {
	/** What the run reads, by directory under its fleet root; null when no record applies. */
	deliveries: Deliveries | null;
	/** Canonical checkouts read against their own pending delivery, with its version. */
	pendingHeld: Map<string, string>;
	/** This fleet root's recorded and held lockless releases (released-record.ts). */
	releases: { released: Releases; releasing: ReleasingSection };
	/** The fleet root's own section as recorded. */
	section: Deliveries | null;
	/** Canonical fleet roots of worktree targets that have no record there, to refuse on. */
	unrecorded: string[];
	/** Worktree targets by directory under the fleet root. */
	worktrees: Map<string, Canonical>;
	/**
	 * Canonical checkouts under the fleet root with a pending delivery of their own, whatever their
	 * lock now says. A write was made there, so none of them is an installer's copy (behind.ts).
	 */
	written: Set<string>;
}

/** Whether `path` is a checkout whose `.git` is a file: a linked worktree, or a submodule. */
function gitFile(path: string): boolean {
	const dotGit = join(path, '.git');
	return existsSync(dotGit) && statSync(dotGit).isFile();
}

/** The pending delivery recorded for `checkout` itself among `list`, if any. */
function ownPending(
	list: PendingDelivery[] | undefined,
	checkout: string,
): PendingDelivery | undefined {
	const key = rootKey(checkout);
	return list?.find((delivery) => rootKey(delivery.checkout) === key);
}

/** Whether the lock in `checkout` names `delivery`'s version and commit. Unreadable is no. */
function lockNames(checkout: string, delivery: PendingDelivery): boolean {
	try {
		const lock = readLock(checkout);
		return lock?.version === delivery.version && lock.commit === delivery.commit;
	} catch {
		return false;
	}
}

/** The record a run against `fleetRoot` reads, with its worktree targets resolved through git. */
export function runRecord(ownerRoot: string, fleetRoot: string): RunRecord {
	const section = readDeliveries(ownerRoot, fleetRoot);
	const parts = readRecordParts(ownerRoot);
	const key = rootKey(fleetRoot);
	const releases = {
		released: ownValue(parts.released, key) ?? {},
		releasing: ownValue(parts.releasing, key) ?? {},
	};
	const worktrees = new Map<string, Canonical>();
	const directories = existsSync(fleetRoot)
		? readdirSync(fleetRoot, { withFileTypes: true }).filter((entry) => entry.isDirectory())
		: [];
	let plainRepositories = 0;
	for (const entry of directories) {
		const path = join(fleetRoot, entry.name);
		if (!gitFile(path)) {
			if (existsSync(join(path, '.git'))) plainRepositories += 1;
			continue;
		}
		const canonical = canonicalOf(path);
		if (canonical !== null) worktrees.set(entry.name, canonical);
	}

	const pending = readPending(ownerRoot);
	const read: Deliveries = { ...(section ?? {}) };
	const pendingHeld = new Map<string, string>();
	const written = new Set<string>();
	if (section !== null) {
		for (const [directory, list] of Object.entries(ownValue(pending, key) ?? {})) {
			const checkout = join(fleetRoot, directory);
			const own = ownPending(list, checkout);
			if (own === undefined) continue;
			written.add(directory);
			if (!lockNames(checkout, own)) continue;
			const { commit, groups, version } = own;
			setOwn(read, directory, { commit, groups, version });
			pendingHeld.set(directory, own.version);
		}
	}
	if (worktrees.size === 0) {
		const deliveries = section === null ? null : read;
		return { deliveries, pendingHeld, releases, section, unrecorded: [], worktrees, written };
	}

	const unrecorded = new Set<string>();
	for (const [directory, canonical] of worktrees) {
		const confirmed = readDeliveries(ownerRoot, canonical.fleetRoot);
		if (confirmed === null) {
			unrecorded.add(canonical.fleetRoot);
			continue;
		}
		const own = ownPending(
			ownValue(ownValue(pending, rootKey(canonical.fleetRoot)) ?? {}, canonical.directory),
			join(fleetRoot, directory),
		);
		const entry =
			own === undefined
				? ownValue(confirmed, canonical.directory)
				: { commit: own.commit, groups: own.groups, version: own.version };
		if (entry === undefined) Reflect.deleteProperty(read, directory);
		else setOwn(read, directory, entry);
	}
	// A root that also holds an ordinary repository still needs its own section for it.
	const deliveries = section === null && plainRepositories > 0 ? null : read;
	const sorted = [...unrecorded].sort();
	return { deliveries, pendingHeld, releases, section, unrecorded: sorted, worktrees, written };
}

/**
 * Records what a write settled, all of it as pending: worktree targets under their canonical
 * checkout, the rest under their own directory in the fleet root's section, each with the entry
 * the confirmed record would take from it (settledEntries). A target left holding exactly what is
 * already confirmed there has nothing pending. Never creates a section for the fleet root. Returns
 * the directories recorded.
 *
 * In the same lock it records what git runs in every target a hook group reached, a lockless one
 * included (dispatch-record.ts): those targets are replaced, and a run narrowed by neither --only
 * nor --group drops any target no hook group reaches now, so the recorded set is the delivered
 * set. A narrowed run keeps every target it did not look at. A write that fails passes null and
 * records none of it. `releases`, the release each lockless group now holds whole
 * (released-write.ts), go into that same write or nowhere. A linked worktree is never recorded
 * here, and what an older write recorded for one is dropped: the reconcile records its hooks as
 * git runs them in the canonical checkout once its delivery settles (confirmed-dispatch.ts).
 *
 * A target whose installed hook copy cannot be read keeps its recorded dispatch and is returned in
 * `failed`, so the write fails after every other target is recorded; a linked worktree keeps
 * nothing, and still fails it.
 */
export function settleRun(
	ownerRoot: string,
	fleetRoot: string,
	record: RunRecord,
	settled: Map<string, Lock>,
	dispatch: DispatchWrite | null,
	releases: ReleaseWrite[],
): { failed: HookReadError[]; recorded: string[] } {
	const recorded: string[] = [];
	const failed: HookReadError[] = [];
	withRecordLock(ownerRoot, () => {
		for (const change of pendingChanges(ownerRoot, fleetRoot, record, settled)) {
			const { canonicalFleetRoot, checkout, delivery, directory } = change;
			if (delivery === null) {
				clearPending(ownerRoot, canonicalFleetRoot, directory, checkout);
			} else if (recordPending(ownerRoot, canonicalFleetRoot, directory, delivery)) {
				recorded.push(change.label);
			}
		}
		if (dispatch === null) return;
		const parts = readRecordParts(ownerRoot);
		const key = rootKey(fleetRoot);
		const reached = dispatchOf(dispatch.reached, fleetRoot, ownerRoot);
		failed.push(...reached.failed);
		// A target that could not be read keeps its whole entry: no retirement prunes it either, so
		// what closeWrite reports as kept is kept (Roger #93858).
		const unread = new Set(reached.failed.map((error) => error.target));
		const dropped = new Map(
			[...retiredHooks(dispatch.retired)].filter(([directory]) => !unread.has(directory)),
		);
		const before = ownValue(parts.dispatch, key);
		const kept = [...dispatch.kept, ...unread];
		const all = mergedSection(before, reached.section, dispatch.narrowed, dropped, kept);
		const merged = Object.fromEntries(
			Object.entries(all).filter(([directory]) => !record.worktrees.has(directory)),
		);
		writeRecordParts(ownerRoot, {
			...parts,
			...withReleases(parts, releases, rootKey),
			dispatch: { ...parts.dispatch, [key]: merged },
		});
	});
	return { failed, recorded };
}

/** One pending entry a settled write replaces: the checkout's entry under its canonical record. */
export interface PendingChange {
	canonicalFleetRoot: string;
	checkout: string;
	/** What replaces the checkout's pending entry; null drops it (the target holds the confirmed). */
	delivery: null | PendingDelivery;
	directory: string;
	label: string;
}

/**
 * The pending entries settleRun replaces for `settled`, decided once, here, for the write and for
 * a rehearsal alike (report-write.ts). Worktree targets go under their canonical checkout, the
 * rest under their own directory in the fleet root's section; none without that section.
 */
export function pendingChanges(
	ownerRoot: string,
	fleetRoot: string,
	record: RunRecord,
	settled: Map<string, Lock>,
): PendingChange[] {
	const changes: PendingChange[] = [];
	if (record.section !== null) {
		const ordinary = new Map(
			[...settled].filter(([directory]) => !record.worktrees.has(directory)),
		);
		const confirmed = readDeliveries(ownerRoot, fleetRoot) ?? {};
		const entries = settledEntries(ownerRoot, fleetRoot, record.section, ordinary);
		for (const [directory, entry] of entries) {
			const checkout = join(fleetRoot, directory);
			const delivery = sameDelivery(ownValue(confirmed, directory), entry)
				? null
				: { ...entry, branch: branchOf(checkout), checkout };
			const label = `${directory} (pending until its commit is reconciled)`;
			changes.push({ canonicalFleetRoot: fleetRoot, checkout, delivery, directory, label });
		}
	}
	for (const [directory, lock] of settled) {
		const canonical = record.worktrees.get(directory);
		const delivered = canonical === undefined ? null : deliveredBy(lock);
		if (canonical === undefined || delivered === null) continue;
		const checkout = join(fleetRoot, directory);
		changes.push({
			canonicalFleetRoot: canonical.fleetRoot,
			checkout,
			delivery: { ...delivered, branch: canonical.branch, checkout },
			directory: canonical.directory,
			label: `${directory} (pending in ${canonical.directory})`,
		});
	}
	return changes;
}
