/**
 * The result file: `.smokestack-result.json` at the repository root, what the last gate run of each
 * mode did, for readers such as aidd's dashboard. The step cache (cache-store.ts) is a cache, not a
 * result: it has no failures, no exit and no sign of a run that was killed.
 *
 * It holds a format version and one entry per mode, `fast` and `full`. A run writes its entry when
 * it starts, with no outcome, and again when it ends. Every write takes the lock beside the file
 * (result-lock.ts), reads the file, replaces only its own mode's entry, and renames a whole
 * temporary file over it, so a reader never sees half of one. At start, under the lock, a run takes
 * the next start sequence number, one more than the highest in the file. A run replaces its mode's
 * entry only when that entry has its own run id or a lower sequence number: a fast and a full run
 * that overlap each keep their entry, and an older run that ends after a newer one of its mode
 * started leaves the newer entry in place. A stored entry that is not an object, or whose sequence
 * is not a non-negative whole number, counts for nothing: it is left out of the highest, and its
 * mode's next run replaces it with a [WARN] that says why, never what it holds. A run cannot start
 * once the highest is the largest safe integer (`nextSequence`). How to read an entry is
 * result-reader/result-status.ts.
 *
 * Like the cache it is one checkout's memory and is never tracked: the runner refuses to start in a
 * work tree that does not ignore it, its lock and its temporary files (`resultIgnoreRefusal`).
 *
 * smokestack owns this file and delivers it with `bun run shared-core:write`. Change it in
 * smokestack; every repository that takes it holds a byte-identical copy.
 */
import { readFileSync, renameSync, rmSync } from 'node:fs';
import { join } from 'node:path';

import type { Identity } from './result-identity.ts';
import type { TreeState } from './result-tree.ts';

import { dropStagingIfEmpty, stageWhole, stagingOf, takeLock } from './result-lock.ts';

export const RESULT_FILE = '.smokestack-result.json';
const RESULT_LOCK = `${RESULT_FILE}.lock`;
const FORMAT_VERSION = 2;

/**
 * Every path the runner writes at the root, each of which git must ignore: the file, its lock, the
 * lock's reclaim file, and the folder every whole file is staged in first. That one is asked about
 * as a folder (the trailing /): git never re-includes a file under an ignored folder, so the files
 * staged there under names of their own are ignored with it. The runner group's manifest
 * `gitignore.paths` is this list, which `shared-core:write` checks before it delivers the runner
 * (shared-core/ignores.ts); runner-result.test.ts holds the two to each other. These constants are
 * not exported: no other delivered file needs them, and a consumer's dead-code gate would report an
 * export only this repository's tests read (runner-exports.test.ts).
 */
const RESULT_PATHS = [
	RESULT_FILE,
	RESULT_LOCK,
	`${RESULT_LOCK}.reclaim`,
	`${stagingOf(RESULT_LOCK)}/`,
];

export type ResultMode = 'fast' | 'full';
export type StepStatus = 'cached' | 'fail' | 'not-run' | 'pass' | 'skip';
export type Outcome = 'fail' | 'interrupted' | 'pass';

/** What the gate says happened to one step (gate.ts). */
export interface StepOutcome {
	/** How long the step ran; null for a step that did not run (cached, not run, an onlyIn skip). */
	durationMs: null | number;
	name: string;
	/** Why it was skipped, or why a step that exited 0 failed (gate-settle.ts); otherwise null. */
	reason: null | string;
	status: StepStatus;
}

export interface StepRecord extends StepOutcome {
	/**
	 * The step's time when it last passed in this mode: `durationMs` when it passed now, otherwise
	 * what the mode's previous entry carried, so a replay, a skip or a failure does not lose it;
	 * null when it has never passed (projection.ts).
	 */
	lastPassMs: null | number;
}

export interface RunPoint {
	/** UTC, ISO. */
	at: string;
	/** HEAD's full object name; null in a repository with no commit yet. */
	head: null | string;
	tree: TreeState;
}

export interface Entry {
	end: null | RunPoint;
	/** The runner's exit code; null until the run ends. */
	exitCode: null | number;
	mode: ResultMode;
	outcome: null | Outcome;
	runId: string;
	runner: Identity;
	sequence: number;
	start: RunPoint;
	steps: StepRecord[];
	/** The runner's smokestack version. */
	version: string;
}

export interface ResultFile {
	entries: Partial<Record<ResultMode, Entry>>;
	version: typeof FORMAT_VERSION;
}

/** The file's parsed content, or null when it is absent, unreadable, or of another format version. */
function readResult(root: string): null | ResultFile {
	let parsed: unknown;
	try {
		parsed = JSON.parse(readFileSync(join(root, RESULT_FILE), 'utf8'));
	} catch {
		return null;
	}
	if (typeof parsed !== 'object' || parsed === null) return null;
	const file = parsed as { entries?: unknown; version?: unknown };
	if (file.version !== FORMAT_VERSION) return null;
	// An array would take an entry as a property JSON.stringify drops, losing every write.
	if (typeof file.entries !== 'object' || file.entries === null || Array.isArray(file.entries)) {
		return null;
	}
	return parsed as ResultFile;
}

/** Whether `value` is a sequence as a run writes one: a non-negative safe integer. */
function isSequence(value: unknown): value is number {
	return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

/**
 * Why a stored entry does not count, or null when it does: an object with a sequence as a run
 * writes one. The file is read from disk, where anything could have written it, and one bad stored
 * value must never stop its mode, or both, from being written again (Morticia #85915, #92484). The
 * reason names what is wrong and never the value, which could be anything (Roger #92483).
 */
function notCounting(held: unknown): null | string {
	if (typeof held !== 'object' || held === null || Array.isArray(held)) return 'is not an object';
	if (!('sequence' in held)) return 'has no sequence';
	const { sequence } = held;
	if (typeof sequence !== 'number') {
		const kind = sequence === null ? 'null' : typeof sequence;
		return `has a sequence of type ${kind}, not a number`;
	}
	return isSequence(sequence) ? null : 'has a sequence that is not a non-negative whole number';
}

/** A time as a run writes one: null, or a finite, non-negative number of milliseconds. */
function isTime(value: unknown): value is null | number {
	return value === null || (typeof value === 'number' && Number.isFinite(value) && value >= 0);
}

/**
 * Each step's last passing time (`lastPassMs`) in `mode`'s stored entry, by name, leaving out one
 * with none. Null when there is no entry, or it does not count, or any step is not as a run writes
 * it: a time that cannot be trusted projects nothing (Roger #104978).
 */
export function passTimes(file: null | ResultFile, mode: ResultMode): Map<string, number> | null {
	const held: unknown = file?.entries[mode];
	if (held === undefined || notCounting(held) !== null) return null;
	const { steps } = held as { steps?: unknown };
	if (!Array.isArray(steps)) return null;
	const times = new Map<string, number>();
	for (const step of steps as unknown[]) {
		if (typeof step !== 'object' || step === null) return null;
		const { durationMs, lastPassMs, name } = step as Record<string, unknown>;
		if (typeof name !== 'string' || !isTime(durationMs) || !isTime(lastPassMs)) return null;
		if (lastPassMs !== null) times.set(name, lastPassMs);
	}
	return times;
}

/** `passTimes` for the file at `root` as it is now, read without the lock: a write is a rename. */
export function readPassTimes(root: string, mode: ResultMode): Map<string, number> | null {
	return passTimes(readResult(root), mode);
}

/** The highest sequence among the stored entries that count, or -1 when none does. */
function highestSequence(file: ResultFile): number {
	let highest = -1;
	for (const held of Object.values(file.entries) as unknown[]) {
		if (notCounting(held) === null) highest = Math.max(highest, (held as Entry).sequence);
	}
	return highest;
}

/**
 * The sequence a run starting now takes: one more than `highest`. At the largest safe integer
 * there is no next one, and the start is refused: the run's write fails with a [WARN], its exit
 * code stands, and the file stays as it is for a person to remove (Roger #92483, Morticia #92496).
 * Only a damaged file gets there; 2^53 runs never will.
 */
export function nextSequence(highest: number): number {
	if (highest >= Number.MAX_SAFE_INTEGER) {
		throw new Error(
			'its sequence has reached the largest safe integer; remove the file when no gate runs here',
		);
	}
	return highest + 1;
}

/** Whether `entry` may replace what `file` holds for its mode (see the header). */
function mayReplace(file: ResultFile, entry: Entry): boolean {
	const held: unknown = file.entries[entry.mode];
	if (held === undefined) return true;
	const reason = notCounting(held);
	if (reason !== null) {
		console.error(
			`[WARN] ${RESULT_FILE}: the stored ${entry.mode} entry ${reason}; this run replaces it.`,
		);
		return true;
	}
	const counted = held as Entry;
	return counted.runId === entry.runId || counted.sequence < entry.sequence;
}

/**
 * Puts `file` in place whole: staged under a name of its own in the checked staging folder
 * (result-lock.ts), then renamed over the file, which replaces whatever stands there, a link
 * included, and never writes through it (Roger #85165).
 */
function publish(root: string, file: ResultFile): void {
	const staged = stageWhole(join(root, RESULT_LOCK), `${JSON.stringify(file, null, '\t')}\n`);
	try {
		renameSync(staged, join(root, RESULT_FILE));
	} finally {
		rmSync(staged, { force: true });
	}
}

/**
 * Under the lock: reads the file (an unreadable one or another version starts afresh), lets `make`
 * build this run's entry from the highest sequence number in it and the file as read, and
 * publishes the entry if it may replace its mode's. A stored entry that does not count
 * (`notCounting`) is left out of the highest. Returns the entry, and whether it was published.
 */
export function writeEntry(
	root: string,
	who: Identity,
	make: (highest: number, file: ResultFile) => Entry,
): { entry: Entry; published: boolean } {
	const held = takeLock(join(root, RESULT_LOCK), who);
	try {
		const file = readResult(root) ?? { entries: {}, version: FORMAT_VERSION };
		const entry = make(highestSequence(file), file);
		if (!mayReplace(file, entry)) return { entry, published: false };
		file.entries[entry.mode] = entry;
		publish(root, file);
		return { entry, published: true };
	} finally {
		held.release();
	}
}

/**
 * Removes the staging folder at `root` once no writer is using it, after a write has finished,
 * whatever its outcome (result-run.ts). Returns null, or why the folder could not be removed, which
 * the caller reports beside the write's own outcome; it never throws (`dropStagingIfEmpty`).
 */
export function tidyStaging(root: string): null | string {
	return dropStagingIfEmpty(join(root, RESULT_LOCK));
}

/**
 * The .gitignore lines that ignore the file and everything written beside it: its lock, the lock's
 * reclaim file and its temporary files. The runner group's manifest entry carries the same lines,
 * and `shared-core:write` adds them to a target that lacks them (shared-core/ignores.ts).
 */
const RESULT_IGNORE_LINES = [`/${RESULT_FILE}`, `/${RESULT_FILE}.*`];

/** Why the runner will not start here, or null: the file, its lock or its temp files are not ignored. */
export function resultIgnoreRefusal(root: string): null | string {
	for (const name of RESULT_PATHS) {
		let run: { exitCode: null | number; stderr: Buffer };
		try {
			run = Bun.spawnSync(['git', '-C', root, 'check-ignore', '-q', name], {
				stderr: 'pipe',
				stdout: 'ignore',
				windowsHide: true,
			});
		} catch (err) {
			return `git could not be started to check that ${name} is ignored (${String(err)}).`;
		}
		const reason = run.stderr.toString().trim();
		if (run.exitCode === 0) continue;
		if (run.exitCode === 128 && reason.includes('not a git repository')) return null;
		if (run.exitCode === 1) {
			const lines = RESULT_IGNORE_LINES.map((line) => `  ${line}`).join('\n');
			return (
				`${name} is not ignored by git here, and the gate's result is this checkout's own, ` +
				`never to be committed. Add these lines to .gitignore at the repository root:\n${lines}`
			);
		}
		return `git could not say whether ${name} is ignored here (exit ${run.exitCode}: ${reason === '' ? 'no message' : reason}).`;
	}
	return null;
}
