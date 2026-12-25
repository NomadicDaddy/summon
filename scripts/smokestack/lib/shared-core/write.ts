/**
 * The write half of the shared-core sync.
 *
 * It has no rules of its own. Its worklist is the `uncovered`, `behind` and `drift` findings that
 * check.ts already produced, with the `unignored` ones that ignores.ts settles first, and it
 * reaches them only through the `source`/`destination` fields
 * that classifier sets — so a foreign hook, a hand-maintained local chain, a repository whose
 * dispatcher is not ours, and a `seeded` file that has since diverged are all unwritable here
 * because they never arrive carrying a destination. That is deliberate. The failure this design
 * rules out is a second copy of the classification rules drifting out of step with the first, which
 * is the same defect at one level up that the whole subsystem exists to catch one level down.
 *
 * Two guards are the writer's own, because neither is a question `--check` asks:
 *
 *   1. OWNERSHIP. A group is pushed only from the repository that owns it. This generalizes
 *      `isSpernakitItself`, which existed because the old license sync script shipped to derived
 *      apps and a run from one of them would have made a copy the source and overwritten every
 *      adopter from it. The manifest names an owner per group, so the check is per group rather
 *      than per script.
 *   2. UNCOMMITTED WORK. Overwriting a target's committed divergence is this script's job and git
 *      can recover it. Uncommitted work is different: the write destroys it with no undo and the
 *      only trace is a cheerful "wrote" line. A git inspection that fails is treated as a refusal,
 *      not as a pass, because the script cannot then prove the overwrite is recoverable. git is
 *      asked once per target, and its answer for a file is used only while that file, the index
 *      and HEAD are as they were when it answered; otherwise git is asked about that file again
 *      just before it is written (write-check.ts). A destination inside a submodule or another
 *      nested repository, which the target's git does not look into, is never written
 *      (write-nested.ts).
 *
 * smokestack owns this file and delivers it with `bun run shared-core:write`. Change it in
 * smokestack; every repository that takes it holds a byte-identical copy.
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';

import type { Finding } from './check.ts';
import type { SharedCoreGroup } from './manifest.ts';

import { applyIgnores } from './ignores.ts';
import { type Delivery, taggedBatches } from './tag.ts';
import { batchAnswer, type Checked, checkTargets, onDiskSpelling } from './write-check.ts';
import { pendingMode, type PendingMode, recordModes } from './write-modes.ts';
import { nestedRefusal } from './write-nested.ts';

export interface WriteOutcome {
	blocked: Finding[];
	skipped: Finding[];
	written: Finding[];
}

/** The repository the process is standing in, by package name rather than by directory. */
export function repoIdentity(root: string): null | string {
	try {
		const parsed = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as {
			name?: string;
		};
		return parsed.name ?? null;
	} catch {
		return null;
	}
}

/**
 * A group may be written only from its owner. Returns the reason it may not, or null when it may.
 *
 * Reported rather than thrown: running `--write` from spernakit against a manifest that also holds
 * aidd-owned groups is the normal case, not a mistake, and it should push the license core and say
 * plainly that it left the three hook groups to aidd.
 */
export function ownershipRefusal(group: SharedCoreGroup, root: string): null | string {
	const identity = repoIdentity(root);
	if (identity === null) {
		return `cannot identify this repository (no readable package.json at ${root})`;
	}
	if (identity !== group.owner) {
		return `owned by ${group.owner}, and this is ${identity}`;
	}
	return null;
}

function inspectFailure(relativePath: string, targetRoot: string, detail: string): Error {
	return new Error(
		`git could not inspect ${relativePath} in ${targetRoot}.${detail ? ` ${detail}` : ''}`,
	);
}

/**
 * True when a target file has uncommitted changes in its own repository. Throws when git cannot
 * answer, which the caller treats as a refusal to write that file. Without optional locks, status
 * leaves the index as it found it, so asking about one file never stales the batch's answers for
 * the rest (write-check.ts).
 */
export function hasUncommittedChanges(targetRoot: string, relativePath: string): boolean {
	const result = Bun.spawnSync(
		[
			'git',
			'-C',
			targetRoot,
			'--no-optional-locks',
			'status',
			'--porcelain',
			'--',
			relativePath,
		],
		{ stderr: 'pipe', stdout: 'pipe', windowsHide: true },
	);
	if (result.exitCode !== 0) {
		throw inspectFailure(relativePath, targetRoot, result.stderr.toString().trim());
	}
	return result.stdout.toString().trim().length > 0;
}

/**
 * The repository root a destination sits inside, recovered from the finding rather than passed
 * alongside it. `destination` is `<fleetRoot>/<directory>/<targetRoot>/<name>`, and the writer needs
 * the first two segments to ask git about the third.
 */
function targetRootOf(finding: Finding, fleetRoot: string): string {
	return join(fleetRoot, finding.target);
}

/**
 * Why a destination may not be written, or null when it may. A destination another repository holds
 * is refused (write-nested.ts). Otherwise uncommitted work is: the batch's answer while it still
 * holds, and git's own answer for this file when it may not. Throws when git cannot answer.
 */
function writeRefusal(checked: Checked, root: string, relativePath: string): null | string {
	const check = checked.get(root);
	if (check !== undefined && 'failed' in check) {
		throw inspectFailure(relativePath, root, check.failed);
	}
	const nested = nestedRefusal(root, relativePath, hasUncommittedChanges);
	if (nested !== null) return nested;
	const answer = check === undefined ? null : batchAnswer(check, root, relativePath);
	// Asked under the name the file has on disk: a case alias names the same file there.
	const dirty = answer ?? hasUncommittedChanges(root, onDiskSpelling(root, relativePath));
	return dirty ? `${relativePath} has uncommitted changes this write would destroy` : null;
}

/**
 * Applies every writable finding in a report. `dryRun` runs all the same refusals and reports what
 * it would have done, so the rehearsal exercises the guards rather than skipping past them.
 */
export function applyFindings(
	findings: Finding[],
	fleetRoot: string,
	dryRun: boolean,
	delivery: Delivery | null = null,
	ownerRoot: null | string = null,
): WriteOutcome {
	// A target's .gitignore first: one that cannot be made to ignore what the group's files write
	// there gets none of them on this run (ignores.ts).
	const ignores = applyIgnores(findings, fleetRoot, dryRun, hasUncommittedChanges);
	const checked = checkTargets(findings, fleetRoot, ignores.held);
	const rest = writeChecked(findings, fleetRoot, dryRun, checked, {
		delivery,
		held: ignores.held,
		ownerRoot,
	});
	return {
		blocked: [...ignores.blocked, ...rest.blocked],
		skipped: rest.skipped,
		written: [...ignores.written, ...rest.written],
	};
}

/** Writes each writable finding that `checked` and the guards allow (applyFindings). */
export function writeChecked(
	findings: Finding[],
	fleetRoot: string,
	dryRun: boolean,
	checked: Checked,
	options: {
		delivery?: Delivery | null;
		held?: ReadonlyMap<string, string>;
		ownerRoot?: null | string;
	} = {},
): WriteOutcome {
	const delivery = options.delivery ?? null;
	const ownerRoot = options.ownerRoot ?? null;
	const held = options.held ?? new Map<string, string>();
	const outcome: WriteOutcome = { blocked: [], skipped: [], written: [] };
	const executables: { at: number; finding: Finding; mode: PendingMode }[] = [];

	// The bytes come from the tag commit itself, not the working tree: a source that differs
	// from its blob without git reporting it modified would otherwise ship disk bytes under a
	// lock naming the tag. `source` is an absolute path on disk; the tag commit addresses it
	// owner-relative and POSIX, so convert before asking git for the blob. Every writable
	// finding of this report is answered by ONE cat-file --batch spawn, not one git per file.
	let tagged: Map<string, null | string> | null = null;
	if (delivery !== null && ownerRoot !== null) {
		const wanted = new Map<string, string>();
		for (const finding of findings) {
			if (finding.destination === undefined || finding.source === undefined) continue;
			wanted.set(finding.source, relative(ownerRoot, finding.source).replaceAll('\\', '/'));
		}
		if (wanted.size > 0) {
			tagged = taggedBatches(ownerRoot, delivery.commit, [...wanted.values()]);
		}
	}

	try {
		for (const finding of findings) {
			if (finding.kind === 'unignored') continue; // Settled above.
			// Not a mistake and not filtered upstream: this is where every non-writable kind
			// lands, and it lands here by having no destination rather than by being in a list.
			if (finding.destination === undefined || finding.source === undefined) {
				outcome.skipped.push(finding);
				continue;
			}
			const why = held.get(finding.target);
			if (why !== undefined) {
				outcome.blocked.push({
					...finding,
					detail: `not written, as its .gitignore: ${why}`,
				});
				continue;
			}

			const targetRoot = targetRootOf(finding, fleetRoot);
			const relativePath = relative(targetRoot, finding.destination).replaceAll('\\', '/');

			let refusal: null | string;
			try {
				refusal = writeRefusal(checked, targetRoot, relativePath);
			} catch (err) {
				const why = err instanceof Error ? err.message : String(err);
				outcome.blocked.push({ ...finding, detail: `${finding.detail} — ${why}` });
				continue;
			}
			if (refusal !== null) {
				outcome.blocked.push({ ...finding, detail: refusal });
				continue;
			}

			let body: string;
			if (tagged !== null) {
				const taggedPath = relative(ownerRoot ?? '.', finding.source).replaceAll('\\', '/');
				const bytes = tagged.get(taggedPath) ?? null;
				if (bytes === null) {
					const commit = delivery?.commit ?? '?';
					const detail = `git could not read ${taggedPath} at the tag commit ${commit}`;
					outcome.blocked.push({ ...finding, detail });
					continue;
				}
				body = bytes;
			} else {
				body = readFileSync(finding.source, 'utf8');
			}

			if (!dryRun) {
				mkdirSync(dirname(finding.destination), { recursive: true });
				writeFileSync(finding.destination, body);
				if (finding.executable === true) {
					const mode = pendingMode(targetRoot, relativePath, finding.destination, body);
					executables.push({ at: outcome.written.length, finding, mode });
				}
			}
			outcome.written.push(finding);
		}
	} finally {
		// The bits go into the index only after the writes, and after them even when one throws: an
		// index update moves the index the batch's answers depend on (write-modes.ts).
		const notes = recordModes(executables.map(({ mode }) => mode));
		executables.forEach(({ at, finding }, i) => {
			const note = notes.get(i);
			if (note !== undefined) outcome.written[at] = { ...finding, detail: note };
		});
	}
	return outcome;
}
