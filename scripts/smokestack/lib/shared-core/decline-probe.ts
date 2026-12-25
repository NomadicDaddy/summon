/**
 * Whether a repository declines this fleet's shared tooling, and how sure that answer is.
 *
 * The inverse of the `.screenshot-capture` declaration (punchlist C7) and here for the same reason.
 * `common` was taken off the leak-guard rollout by an owner decision recorded only in prose, so every
 * discovered group went on classifying it `uncovered` — one of the two writable kinds — and a write
 * from a clean fleet kept offering to install three files into a repository that had been excluded on
 * purpose (punchlist S14). A decision no predicate can read is not an exclusion, it is a note.
 *
 * THE DECLARATION IS HONORED ONLY WHILE THE REPOSITORY HAS NO PUSH REMOTE, and that condition is what
 * makes the file safe to introduce at all. This subsystem exists because a token reached disk when
 * the leak guard was installed selectively; an unconditional opt-out would rebuild that hazard with
 * better ergonomics, one file per repository. Conditioned this way it can only ever exempt a
 * repository that cannot publish, and `git remote add` re-arms every group without anyone
 * remembering to come back here — the reasoning install-history-guard.ts already gives for installing
 * into repositories that have no remote today.
 *
 * A REMOTE LIST THAT CANNOT BE READ IS `unknown`, NOT AN EMPTY ONE, AND SO IS A DECLINE FILE THAT
 * CANNOT BE READ, NOT A MISSING ONE. The decline is still honoured, so an unreadable list never
 * re-arms a declined repository, an unreadable file never drops its decline, and nothing is written
 * there. But the repository is not reported as a verified decline either: check.ts, self-check.ts
 * and unreached.ts each raise a failing `unreadable-remote` or `unreadable-decline` finding from
 * this same probe, so the skip and the finding cannot disagree
 * (remediation-20261215-decline-with-an-unreadable-remote-list-is-reported, Morticia #103133).
 *
 * A declining repository is SKIPPED WITH ITS REASON rather than dropped from discovery, because an
 * exclusion nobody sees is how this one lasted two days. Untracked is not rejected: it fails safe,
 * since a clone without the file is a clone that gets the guard.
 *
 * smokestack owns this file and delivers it with `bun run shared-core:write`. Change it in
 * smokestack; every repository that takes it holds a byte-identical copy.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { READ_ONLY_GIT_FLAGS, readUnlessMissing, targetEnv } from './dispatched.ts';

/** The file a repository writes to decline this fleet's shared tooling. */
export const DECLINE_FILE = '.no-fleet-sync';

/**
 * The longest probe line a finding repeats, counted after redaction. A failed read names its path
 * first and the reason last, and Node's own message names the path again, so this holds two of
 * Windows' longest ordinary paths (260) and the words around them: a deep folder must not cut off
 * the reason.
 */
const PROBE_LINE_LIMIT = 640;

/**
 * `none`: no decline, or one a push remote overrides. `declined`: the remote list was read and has
 * no push remote. `unknown`: the decline file or the remote list could not be read, so the decline is
 * honoured without proof; `probe` says how the read failed and `finding` which one it was.
 */
export type DeclineState = { kind: 'declined'; reason: string } | { kind: 'none' } | UnknownDecline;

interface UnknownDecline {
	finding: 'unreadable-decline' | 'unreadable-remote';
	kind: 'unknown';
	probe: string;
	reason: string;
}

/** The repository's decline, probing its remote list at most once. */
export function declineState(repoPath: string): DeclineState {
	const file = readDecline(join(repoPath, DECLINE_FILE));
	if (file.kind === 'missing') return { kind: 'none' };

	const remotes = probeRemotes(repoPath);
	if (remotes.pushable) return { kind: 'none' };

	if (file.kind === 'unreadable') {
		const reason = `${DECLINE_FILE} cannot be read`;
		return { finding: 'unreadable-decline', kind: 'unknown', probe: file.failure, reason };
	}
	const reason =
		file.text
			.split('\n')
			.map((line) => line.trim())
			.find((line) => line.length > 0 && !line.startsWith('#')) ??
		`${DECLINE_FILE} is present but states no reason`;
	return remotes.failure === null
		? { kind: 'declined', reason }
		: { finding: 'unreadable-remote', kind: 'unknown', probe: remotes.failure, reason };
}

type DeclineFile =
	{ failure: string; kind: 'unreadable' } | { kind: 'missing' } | { kind: 'read'; text: string };

/** The decline file's text. Missing is only a definite answer that nothing is there. */
function readDecline(path: string): DeclineFile {
	try {
		const text = readUnlessMissing(path, (file) => readFileSync(file, 'utf8'));
		return text === null ? { kind: 'missing' } : { kind: 'read', text };
	} catch (err) {
		const failure = cleanProbeLine(err instanceof Error ? err.message : String(err));
		return { failure, kind: 'unreadable' };
	}
}

/** The sentence a finding gives for an `unknown` decline: what is honoured and what is not known. */
export function unknownDeclineDetail(state: UnknownDecline): string {
	if (state.finding === 'unreadable-decline') {
		return (
			`${DECLINE_FILE} may decline, but its reason is unknown: ${state.probe}. It is honoured as ` +
			'a decline and nothing is written here; make the file readable, or remove it.'
		);
	}
	return (
		`${DECLINE_FILE} declines (${state.reason}), but ${state.probe}, so whether this ` +
		'repository can publish is unknown. The decline is honoured and nothing is written here; ' +
		'make git remote -v readable so the check can see whether it has a push remote.'
	);
}

/**
 * The first line of git's stderr, safe to repeat in a report: credential-shaped values redacted
 * first, then C0 and C1 controls and Unicode line separators shown as `?`, then cut to the limit.
 * The line can carry repository-controlled text (a remote URL, a config path), so it is treated as
 * untrusted. Redaction runs before the cut so a token straddling the limit is never half shown.
 */
export function cleanProbeLine(text: string): string {
	const first = text.replaceAll('\r\n', '\n').split('\n')[0] ?? '';
	const redacted = CREDENTIAL_SHAPES.reduce(
		(line, [shape, replacement]) => line.replaceAll(shape, replacement),
		first,
	);
	// eslint-disable-next-line no-control-regex -- control characters are what this replaces
	const shown = redacted.replaceAll(/[\u0000-\u001f\u007f-\u009f\p{Zl}\p{Zp}]/gu, '?').trim();
	return shown.length > PROBE_LINE_LIMIT ? `${shown.slice(0, PROBE_LINE_LIMIT)}…` : shown;
}

/** Each credential shape a git error line might echo, with what replaces it. */
const CREDENTIAL_SHAPES: readonly (readonly [RegExp, string])[] = [
	[/([a-z][a-z0-9+.-]*:\/\/)[^\s/@]+@/giu, '$1<redacted>@'],
	[/\bBearer\s+\S+/giu, 'Bearer <redacted>'],
	[/\b(?:gh[opusr]_|github_pat_|glpat-|sk-|xox[abposr]-)[\w-]{8,}/gu, '<redacted>'],
	[/\bAKIA[0-9A-Z]{16}\b/gu, '<redacted>'],
];

/**
 * Whether `git remote -v` names a push URL, or how the probe failed when it could not say. It reads
 * as every other read of a target does (dispatched.ts): without a hook's git variables, optional
 * locks or fsmonitor.
 */
function probeRemotes(repoPath: string): { failure: null | string; pushable: boolean } {
	const env = targetEnv();
	if (env === null) {
		const failure = 'git could not name the variables that tie it to one repository';
		return { failure, pushable: false };
	}
	const command = ['git', '-C', repoPath, ...READ_ONLY_GIT_FLAGS, 'remote', '-v'];
	try {
		const result = Bun.spawnSync(command, {
			env,
			stderr: 'pipe',
			stdout: 'pipe',
			windowsHide: true,
		});
		if (result.success) {
			return { failure: null, pushable: result.stdout.toString().includes('(push)') };
		}
		const line = cleanProbeLine(result.stderr.toString());
		const said = line.length > 0 ? `: ${line}` : ' with nothing on stderr';
		return { failure: `git remote -v exited ${result.exitCode}${said}`, pushable: false };
	} catch (err) {
		// Bun throws when git cannot be spawned at all; that is a failed probe, not an empty list.
		const why = cleanProbeLine(err instanceof Error ? err.message : String(err));
		return { failure: `git remote -v could not start (${why})`, pushable: false };
	}
}
