/**
 * How a step's gate tells the runner it skipped (gate-conventions.md, "Zero examined items").
 *
 * The child's output is inherited, not captured (spawn.ts), so the runner cannot read its `[SKIP]`
 * line, and an exit code would break every `a && b` chain and every direct run. Instead the runner
 * hands each step a fresh path in `SMOKESTACK_SKIP_REPORT`. Only the step's own top-level gate
 * writes it: it reads the variable once and deletes it before it runs or spawns anything, so
 * nothing under it can mark the step. A gate run by hand never sees the variable, as always.
 *
 * The runner never creates the file, so after an exit 0 a file that exists means the gate chose to
 * skip, whatever it holds: an empty or unreadable report is still a skip, never a pass. An error
 * finding out whether it exists is neither, and fails the step.
 *
 * smokestack owns this file and delivers it with `bun run shared-core:write`. Change it in
 * smokestack; every repository that takes it holds a byte-identical copy.
 */
import { closeSync, lstatSync, mkdtempSync, openSync, readSync, rmSync, type Stats } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export const SKIP_REPORT = 'SMOKESTACK_SKIP_REPORT';

/** The longest reason shown, in characters, and the most of a report read, in bytes. */
const REASON_LIMIT = 300;
const READ_LIMIT = 4096;

type SkipReport =
	{ kind: 'absent' } | { kind: 'error'; why: string } | { kind: 'present'; reason: string };

/** One run's private folder of report paths. `close` removes it and whatever is left in it. */
export interface SkipReports {
	close: () => void;
	pathFor: (index: number) => string;
}

export function openSkipReports(): SkipReports {
	const folder = mkdtempSync(join(tmpdir(), 'smokestack-skip-'));
	return {
		close: () => rmSync(folder, { force: true, recursive: true }),
		pathFor: (index) => join(folder, `${index}.skip`),
	};
}

function errorText(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

/** The first line, CRLF normalised, control characters shown as `?`, cut to the limit. */
function reasonFrom(bytes: Buffer): string {
	let text: string;
	try {
		// stream: a character the read limit cut in two is left out, not taken for invalid UTF-8.
		text = new TextDecoder('utf-8', { fatal: true }).decode(bytes, { stream: true });
	} catch {
		return '(skip report unreadable: not UTF-8)';
	}
	const first = (text.replaceAll('\r\n', '\n').split('\n')[0] ?? '').trim();
	// eslint-disable-next-line no-control-regex -- control characters are what this replaces
	const shown = first.replaceAll(/[\u0000-\u001f\u007f]/gu, '?');
	if (shown.length === 0) return '(no reason given)';
	return shown.length > REASON_LIMIT ? `${shown.slice(0, REASON_LIMIT)}…` : shown;
}

/** At most READ_LIMIT bytes from the start of the file at `path`. */
function readHead(path: string): Buffer {
	const fd = openSync(path, 'r');
	try {
		const buffer = Buffer.alloc(READ_LIMIT);
		return buffer.subarray(0, readSync(fd, buffer, 0, READ_LIMIT, 0));
	} finally {
		closeSync(fd);
	}
}

/**
 * What the gate reported at `path`, read once after it exited 0. Only a regular file is opened:
 * anything else there (a folder, a link, a pipe that would block the read) is a skip, unread.
 */
function readSkipReport(path: string): SkipReport {
	let stats: Stats;
	try {
		stats = lstatSync(path);
	} catch (err) {
		if ((err as NodeJS.ErrnoException).code === 'ENOENT') return { kind: 'absent' };
		return { kind: 'error', why: errorText(err) };
	}
	if (!stats.isFile()) return { kind: 'present', reason: '(skip report is not a file)' };
	try {
		return { kind: 'present', reason: reasonFrom(readHead(path)) };
	} catch (err) {
		return { kind: 'present', reason: `(skip report unreadable: ${errorText(err)})` };
	}
}

/** What a step that exited 0 comes to, given its report and its `onSkip`. */
export type Exit0 =
	| { detail: string; kind: 'fail'; why: string }
	| { kind: 'pass' }
	| { kind: 'skipped'; reason: string };

export function classifyExit0(path: string, onSkip: 'fail' | 'skip'): Exit0 {
	const reported = readSkipReport(path);
	if (reported.kind === 'absent') return { kind: 'pass' };
	if (reported.kind === 'error') {
		const why = `could not check its skip report: ${reported.why}`;
		return { detail: 'skip report unreadable', kind: 'fail', why };
	}
	if (onSkip === 'skip') return { kind: 'skipped', reason: reported.reason };
	const why = `skipped: ${reported.reason}`;
	return { detail: why, kind: 'fail', why };
}

/** Whether `path` is free before a step starts: a report already there would decide its result. */
export function isFree(path: string): boolean {
	return readSkipReport(path).kind === 'absent';
}

export function removeReport(path: string): void {
	rmSync(path, { force: true });
}
