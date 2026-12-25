/**
 * One gate run's entry in the result file (result-file.ts): written when the run starts, with every
 * selected step not yet run and no outcome, and again when it ends.
 *
 * Writing it never changes the gate's result. A failure to read the tree, take the lock or publish
 * is printed on stderr and the run goes on, with the exit code its steps decide. Outside a git work
 * tree there is no commit to record a result against, and nothing is written. After each write the
 * staging folder is removed if no writer is using it, so a run leaves none behind.
 *
 * Each step keeps its last passing time (`lastPassMs`). The started entry takes it, under the lock,
 * from the mode's entry it replaces, and the end writes the step's own time where it passed and
 * keeps the started one where it did not: a replay, a skip, a failure or an interruption loses no
 * time.
 *
 * smokestack owns this file and delivers it with `bun run shared-core:write`. Change it in
 * smokestack; every repository that takes it holds a byte-identical copy.
 */
import { randomUUID } from 'node:crypto';

import type { GateResult, Mode } from './gate.ts';

import {
	type Entry,
	nextSequence,
	type Outcome,
	passTimes,
	RESULT_FILE,
	type RunPoint,
	type StepRecord,
	tidyStaging,
	writeEntry,
} from './result-file.ts';
import { type Identity, ownIdentity } from './result-identity.ts';
import { readTree } from './result-tree.ts';

export interface ResultRun {
	/** Writes the run's end: its steps, its outcome and its exit code. */
	finish: (result: GateResult, exitCode: number) => void;
}

/** A run that keeps no result: outside a work tree, or where the config turns the file off. */
export const NO_RESULT: ResultRun = { finish: () => undefined };

function warn(err: unknown): void {
	const reason = err instanceof Error ? err.message : String(err);
	console.error(
		`[WARN] smokestack could not write ${RESULT_FILE}: ${reason}. The run's result stands.`,
	);
}

/** Removes the staging folder if no writer is using it, and reports why when it cannot. */
function tidy(root: string): void {
	const left = tidyStaging(root);
	if (left !== null) {
		console.error(
			`[WARN] smokestack could not remove ${RESULT_FILE}'s staging folder: ${left}. ` +
				"The run's result stands.",
		);
	}
}

/**
 * Runs one write of the file, then removes the staging folder if no writer is using it, whether
 * the write returned or threw. A failed write is reported first and returns null; removing the
 * folder never throws, so it cannot hide the write's own error or turn a published entry into a
 * failure, and why it could not be removed is reported on its own line after it.
 */
function writeThenTidy<T>(root: string, write: () => T): null | T {
	let written: T;
	try {
		written = write();
	} catch (err) {
		warn(err);
		tidy(root);
		return null;
	}
	tidy(root);
	return written;
}

/** HEAD and the tree now, or null outside a work tree. */
function pointNow(root: string): null | RunPoint {
	const read = readTree(root);
	return read === null ? null : { at: new Date().toISOString(), ...read };
}

function outcomeOf(result: GateResult): Outcome {
	if (result.interrupted) return 'interrupted';
	return result.failures.length > 0 ? 'fail' : 'pass';
}

/**
 * The gate's steps with their last passing times: their own where they passed, else the started
 * one. Only a pass did the whole work: a skip its gate reported, a fail and an early failure all
 * take less, and would hide the time the next full run needs (Roger #105019).
 */
function withTimes(result: GateResult, started: Entry): StepRecord[] {
	// A result built without steps reports none: each keeps its started not-run.
	if (result.steps === undefined) return started.steps;
	const carried = new Map(started.steps.map((step) => [step.name, step.lastPassMs]));
	return result.steps.map((step) => ({
		...step,
		lastPassMs:
			step.status === 'pass' && step.durationMs !== null
				? step.durationMs
				: (carried.get(step.name) ?? null),
	}));
}

function finisher(root: string, who: Identity, started: Entry): ResultRun {
	return {
		finish: (result, exitCode) => {
			try {
				const end = pointNow(root);
				if (end === null) throw new Error('the repository is no longer a git work tree');
				const entry: Entry = {
					...started,
					end,
					exitCode,
					outcome: outcomeOf(result),
					steps: withTimes(result, started),
				};
				const written = writeThenTidy(root, () => writeEntry(root, who, () => entry));
				if (written !== null && !written.published) {
					console.info(
						`${RESULT_FILE}: a later ${started.mode} run's entry stands; this one is not written`,
					);
				}
			} catch (err) {
				warn(err);
			}
		},
	};
}

/**
 * Writes this run's started entry. `names` are the selected steps in order, the preflight first.
 * Returns what writes its end; after a failure here, or outside a work tree, that does nothing.
 */
export function startResult(root: string, mode: Mode, version: string, names: string[]): ResultRun {
	try {
		const start = pointNow(root);
		if (start === null) return NO_RESULT;
		const who = ownIdentity();
		const runId = randomUUID();
		const resultMode = mode === 'fast' ? 'fast' : 'full';
		const written = writeThenTidy(root, () =>
			writeEntry(root, who, (highest, file) => {
				const passed = passTimes(file, resultMode);
				return {
					end: null,
					exitCode: null,
					mode: resultMode,
					outcome: null,
					runId,
					runner: who,
					sequence: nextSequence(highest),
					start,
					steps: names.map((name) => ({
						durationMs: null,
						lastPassMs: passed?.get(name) ?? null,
						name,
						reason: null,
						status: 'not-run',
					})),
					version,
				};
			}),
		);
		// A start that failed to publish writes no end.
		if (written === null) return NO_RESULT;
		return finisher(root, who, written.entry);
	} catch (err) {
		warn(err);
		return NO_RESULT;
	}
}
