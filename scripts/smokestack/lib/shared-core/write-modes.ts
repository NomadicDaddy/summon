/**
 * The executable bits of the hooks the writer delivered, recorded after every write (write.ts).
 *
 * The filesystem bit alone is not enough and the reason is not portability pedantry: these
 * repositories run with `core.fileMode=false` on Windows, so git ignores the on-disk mode and
 * records the hook as 100644 — and git will not run a non-executable hook on Linux or macOS.
 * Anyone cloning there would get a guard that is silently disabled, which is worse than an absent
 * one because the repository reads as protected. The index mode is the only part that survives a
 * clone. `install-leak-guard.ts` and `install-history-guard.ts` have both done this since they were
 * written; the shared-core writer shipped on 2026-08-07 without it and would have delivered exactly
 * that dead hook the first time it covered a new repository.
 *
 * `--add` is what makes `--chmod` reach a file git does not track yet, and it stages the hook as a
 * side effect. That is a real cost and it is the smaller one: the alternative is a writer that
 * cannot correctly deliver a hook at all. It stages whatever the file holds, so a file that no
 * longer holds exactly the bytes the writer put there is left alone: staging it would stage
 * someone else's edit. The same goes for the path's index entry, recorded just after the write:
 * `--add` would replace a version someone staged since. These checks see a change made before
 * them, not one made in the moment between them and `update-index`; that moment is as short as
 * the one between a write and an immediate `update-index`, which is all the delay before was.
 * Failures are reported rather than thrown — the content is already written, and a mode git
 * refused to record is a partial result the caller has to see.
 *
 * The bits wait until every file is written because `update-index` moves the index, which the
 * writer's batched uncommitted-work answers depend on (write-check.ts). The caller records them
 * even when a later write throws, so no hook it wrote is left at 100644.
 *
 * smokestack owns this file and delivers it with `bun run shared-core:write`. Change it in
 * smokestack; every repository that takes it holds a byte-identical copy.
 */
import { chmodSync, readFileSync } from 'node:fs';

import { onDiskSpelling } from './write-check.ts';

/** A hook written on this run whose executable bit is still to be recorded. */
export interface PendingMode {
	body: string;
	destination: string;
	/** The path's index entry just after the write, or null when git could not list it. */
	entry: null | string;
	/** The path as spelled on disk, so the index entry updated is the tracked one. */
	relativePath: string;
	targetRoot: string;
}

/** The index entry `git ls-files -s` gives the path ('' when untracked), or null on failure. */
function indexEntry(targetRoot: string, relativePath: string): null | string {
	const result = Bun.spawnSync(
		['git', '-C', targetRoot, '--literal-pathspecs', 'ls-files', '-s', '--', relativePath],
		{ stderr: 'pipe', stdout: 'pipe', windowsHide: true },
	);
	return result.exitCode === 0 ? result.stdout.toString() : null;
}

/**
 * A hook just written, with what its bit may be recorded over: the bytes written and the index
 * entry as it stands now. Listing the index does not write it, so the batch stays valid.
 */
export function pendingMode(
	targetRoot: string,
	asked: string,
	destination: string,
	body: string,
): PendingMode {
	const relativePath = onDiskSpelling(targetRoot, asked);
	return {
		body,
		destination,
		entry: indexEntry(targetRoot, relativePath),
		relativePath,
		targetRoot,
	};
}

/** Why the bit cannot be recorded over what the path holds now, or null when it can. */
function moved({ body, destination, entry, relativePath, targetRoot }: PendingMode): null | string {
	let held: null | string;
	try {
		held = readFileSync(destination, 'utf8');
	} catch {
		held = null;
	}
	if (held !== body) {
		return 'the file changed after the write, and recording the bit would stage that change';
	}
	if (entry === null || indexEntry(targetRoot, relativePath) !== entry) {
		return (
			'its index entry changed after the write, and recording the bit would replace that ' +
			'staged change'
		);
	}
	return null;
}

/** Makes one delivered hook executable, on disk and in the index; why it could not, or null. */
function makeExecutable(mode: PendingMode): null | string {
	const { destination, relativePath, targetRoot } = mode;
	const why = moved(mode);
	if (why !== null) return `wrote ${relativePath} but left its executable bit unrecorded: ${why}`;
	try {
		chmodSync(destination, 0o755);
	} catch {
		/* Filesystems without POSIX modes; the index mode below is the one that matters. */
	}
	const result = Bun.spawnSync(
		['git', '-C', targetRoot, 'update-index', '--add', '--chmod=+x', relativePath],
		{ stderr: 'pipe', stdout: 'pipe', windowsHide: true },
	);
	if (result.exitCode === 0) return null;
	const detail = result.stderr.toString().trim();
	return `wrote ${relativePath} but could not record its executable bit${detail ? `: ${detail}` : ''}`;
}

/** Records each pending bit, in order; the reason for each one that could not be, by position. */
export function recordModes(pending: readonly PendingMode[]): Map<number, string> {
	const notes = new Map<number, string>();
	pending.forEach((mode, at) => {
		const note = makeExecutable(mode);
		if (note !== null) notes.set(at, note);
	});
	return notes;
}
