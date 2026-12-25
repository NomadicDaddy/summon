/**
 * Which leak-guard targets a write renews the own-name record of, and what keeps a renewal from
 * taking over a record that is not the target's to take (self-record.ts holds the record itself).
 *
 * A write records every target the leak-guard hooks reach, so a record still naming a folder's old
 * name, a missing or stale declaration, or a lock naming another self is put right by the write that
 * reports it. The write and the scope report take that answer from one place, renewals() below:
 * a target this write records is renewed, never printed as LEFT ALONE or listed as withheld for
 * being unnamed (remediation-20261219-a-renamed-repository-reads-as-withheld).
 *
 * A record is renewed only where nothing it holds belongs to anything else. Its recorded common
 * directory must be absent, gone, or this checkout's own once resolved. Any other directory that
 * exists is refused, git data or not, and a record not in the guard's form is refused without
 * being resolved. A directory counts as gone only when it, or a folder above it, is not there: one
 * that cannot be resolved for any other reason is refused. The declaration must be one regular file
 * with no other hard link, or absent, in a folder of the tree's own reached through no link or
 * junction, so writing it changes nothing else. A refusal is a NO SELF line, and fails the write.
 *
 * smokestack owns this file and delivers it with `bun run shared-core:write`. Change it in
 * smokestack; every repository that takes it holds a byte-identical copy.
 */
import { lstatSync, realpathSync, type Stats } from 'node:fs';
import { dirname, join } from 'node:path';

import type { Finding } from './check.ts';

import {
	localValues,
	RECORDED_DIRECTORY,
	SELF_COMMON_DIR_KEY,
	SELF_DECLARATION,
	SELF_GROUP,
	type SelfIdentity,
	verifySelf,
	writeSelfRecord,
} from './self-record.ts';

/** The file-system reads a renewal decides by, replaceable so a test can make one fail. */
export interface RenewalReads {
	/** The entry at `path` itself, never followed; undefined only where nothing is there. */
	lstat: (path: string) => Stats | undefined;
	/** `path` with every link and junction resolved, as `realpathSync.native` returns it. */
	realpath: (path: string) => string;
}

const LIVE: RenewalReads = {
	lstat: (path) => lstatSync(path, { throwIfNoEntry: false }),
	realpath: (path) => realpathSync.native(path),
};

/** Where `path` resolves, forward slashes; gone only when it or a folder above it is not there. */
type Resolved =
	{ error: string; kind: 'error' } | { kind: 'gone' } | { kind: 'path'; path: string };

function resolve(reads: RenewalReads, path: string): Resolved {
	try {
		return { kind: 'path', path: reads.realpath(path).replaceAll('\\', '/') };
	} catch (err) {
		const code = (err as NodeJS.ErrnoException).code;
		if (code === 'ENOENT' || code === 'ENOTDIR') return { kind: 'gone' };
		return { error: code ?? String(err), kind: 'error' };
	}
}

/**
 * Why the record in `checkout` may not be renewed with the verified common directory `commonDir`,
 * nor the declaration in `path` rewritten; null when both may be. The record is read where the
 * write writes it, the canonical checkout, whose config every linked worktree of it shares.
 * Anything that cannot be looked at is refused, never read as absent.
 */
export function renewalRefusal(
	checkout: string,
	path: string,
	commonDir: string,
	reads: RenewalReads = LIVE,
): null | string {
	const dirs = localValues(checkout, SELF_COMMON_DIR_KEY);
	if (dirs === null) return 'git could not read its own-name record';
	const [recorded] = dirs;
	// The form first, so a relative or second value is never resolved against anything.
	if (dirs.length > 1 || (recorded !== undefined && !RECORDED_DIRECTORY.test(recorded)))
		return 'its own-name record does not hold one absolute common directory';
	if (recorded !== undefined) {
		const resolved = resolve(reads, recorded);
		if (resolved.kind === 'error')
			return `its recorded common directory ${recorded} could not be resolved (${resolved.error})`;
		if (resolved.kind === 'path' && resolved.path !== commonDir)
			return `its own-name record points at ${recorded}, which is not this checkout's git data`;
	}
	return declarationRefusal(reads, path);
}

/**
 * Why the declaration in `path` cannot be written by itself: its folder must be the tree's own,
 * reached through no link or junction, and the declaration absent or one regular file with no
 * other hard link, so writing it changes nothing else. Each folder from the tree down is looked at
 * without following it, a dangling link included, and the write may create only below the last
 * one that is a plain folder.
 */
function declarationRefusal(reads: RenewalReads, path: string): null | string {
	let folder = '';
	for (const part of dirname(SELF_DECLARATION).split('/')) {
		folder = folder === '' ? part : `${folder}/${part}`;
		const found = lookAt(reads, join(path, folder));
		if (typeof found === 'string') return found;
		if (found === undefined) break;
		if (found.isSymbolicLink()) return `its ${folder} is a link, not a folder of its own`;
		if (!found.isDirectory()) return `its ${folder} is not a folder`;
	}
	const entry = lookAt(reads, join(path, SELF_DECLARATION));
	if (typeof entry === 'string') return entry;
	if (entry === undefined) return null;
	if (!entry.isFile()) return `its ${SELF_DECLARATION} is not one regular file`;
	if (entry.nlink > 1)
		return `its ${SELF_DECLARATION} has another hard link, so writing it would change that too`;
	return null;
}

/** The entry at `path`, never followed; undefined where nothing is there; a refusal if unreadable. */
function lookAt(reads: RenewalReads, path: string): Stats | string | undefined {
	try {
		return reads.lstat(path);
	} catch (err) {
		const code = (err as NodeJS.ErrnoException).code ?? String(err);
		return `its ${SELF_DECLARATION} could not be looked at (${code})`;
	}
}

/**
 * The own names a write verified, by target directory, and why it refused each target it could
 * not: the scope report lists a refusal as withheld even where no UNNAMED finding names the target.
 */
export interface Selves {
	names: Map<string, string>;
	refusals: Map<string, string>;
}

/**
 * Verifies, records and declares the own name of every target the leak-guard hooks' report reached,
 * with a lock or without one, except where a file of that group was refused: that tree is the
 * target's to settle first. A rehearsal verifies and writes nothing. Each refusal is printed as
 * NO SELF and counted; a lock this run writes takes its `self` from `names` (lock-write.ts).
 */
export function recordSelves(
	reports: { group: string; reached: string[] }[],
	outcomes: Map<string, { blocked: { target: string }[] }>,
	identify: (directory: string) => SelfIdentity,
	dryRun: boolean,
): Selves {
	const selves: Selves = { names: new Map(), refusals: new Map() };
	const report = reports.find((candidate) => candidate.group === SELF_GROUP);
	if (report === undefined) return selves;
	const blocked = new Set(outcomes.get(SELF_GROUP)?.blocked.map((finding) => finding.target));
	for (const directory of report.reached) {
		if (blocked.has(directory)) continue;
		const identity = identify(directory);
		const verdict = verifySelf(identity.checkout, identity.name);
		if ('refusal' in verdict) {
			console.error(`  NO SELF     ${directory}: ${verdict.refusal}; no own-name record`);
			selves.refusals.set(directory, `${verdict.refusal}; no own-name record`);
			continue;
		}
		const refusal = renewalRefusal(identity.checkout, identity.path, verdict.commonDir);
		if (refusal !== null) {
			console.error(`  NO SELF     ${directory}: ${refusal}; it is not renewed`);
			selves.refusals.set(directory, `${refusal}; it is not renewed`);
			continue;
		}
		if (!dryRun) writeSelfRecord(identity.checkout, identity.path, verdict);
		selves.names.set(directory, verdict.name);
	}
	return selves;
}

/**
 * `skipped` without the UNNAMED findings of the targets in `names`, which this write records and so
 * renews rather than leaves alone, and those targets with the name each is renewed to. Every
 * UNNAMED sentence of a recorded target is one the write puts right: the record and declaration
 * here, a lock's `self` where its lock is written (lock-write.ts). A lock withheld for any other
 * reason is listed as withheld for that reason.
 */
export function renewals(
	skipped: Finding[],
	names: ReadonlyMap<string, string>,
): { left: Finding[]; renewed: Map<string, string> } {
	const renewed = new Map<string, string>();
	const left = skipped.filter((finding) => {
		const name = finding.kind === 'unnamed' ? names.get(finding.target) : undefined;
		if (name === undefined) return true;
		renewed.set(finding.target, name);
		return false;
	});
	return { left, renewed };
}
