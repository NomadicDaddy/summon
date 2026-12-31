/**
 * A step's log (gate-step-can-keep-its-output-in-a-log): a file in the repository that gets
 * everything the step prints, while the console gets it too, as without one.
 *
 * `log` in a step's config is a repository-relative path with forward slashes. One that is
 * absolute, has an empty, `.` or `..` part, holds a backslash, or takes the runner's own
 * `.smokestack-` names at the root (RUNNER_PREFIX) is refused with the rest of the config. Before
 * each run the step is refused, as one that could not start, when a folder on the way to the log is
 * a link or junction, when git does not ignore the log or cannot say (a tracked file would be
 * emptied, an untracked one would be a new cache input on every run), or when the log is a link,
 * not a file, or has another name (a hard link). Only then is its folder made, and each run
 * replaces the file. Outside a git work tree nothing can be committed, and the ignore check is not
 * made. The checks come before the open, so a link put in place between the two is not seen: this
 * is a local checkout's own file, not a guard against its owner (README "A step's log").
 *
 * With a log the step's output is piped rather than handed the console, so a tool that colors
 * only on a terminal prints plainly, and it is forwarded at the pace of the slower sink
 * (step-output.ts).
 * When the step exits, its output is drained for at most DRAIN_MS: a process the step left running
 * may hold the pipe open, and the gate must not wait on it. What that process prints later is lost
 * to the log and the console alike, and so is output still queued behind a slow console or log
 * when the time runs out: the limit is fixed, so a slow sink can never hold the gate.
 *
 * smokestack owns this file and delivers it with `bun run shared-core:write`. Change it in
 * smokestack; every repository that takes it holds a byte-identical copy.
 */
import type { ChildProcess } from 'node:child_process';

import {
	createWriteStream,
	lstatSync,
	mkdirSync,
	openSync,
	realpathSync,
	type WriteStream,
} from 'node:fs';
import { dirname, join, relative, sep } from 'node:path';
import { platform } from 'node:process';

import { asText, fail } from './config-read.ts';
import { forward } from './step-output.ts';

/**
 * The runner's own files sit at the repository root under this prefix: the result file, the cache,
 * and their locks and temporary copies. A log there would write over them, and git ignores them, so
 * nothing else would refuse it. Case is ignored, as Windows ignores it.
 */
const RUNNER_PREFIX = '.smokestack-';

/** How long a step's output is drained after it exits. */
const DRAIN_MS = 2000;

/** The step's `log`, checked as a path inside the repository. Undefined: none. */
export function parseStepLog(raw: unknown, where: string): null | string {
	if (raw === undefined) return null;
	const at = `${where}.log`;
	const path = asText(raw, at);
	const parts = path.split('/');
	const plain = parts.every((part) => part !== '' && part !== '.' && part !== '..');
	if (path.includes('\\') || /^[a-z]:/iu.test(path) || !plain) {
		fail(
			`${at} must be a path inside the repository with forward slashes and no '.', '..' ` +
				`or empty part, not '${path}'.`,
		);
	}
	if (parts.length === 1 && path.toLowerCase().startsWith(RUNNER_PREFIX)) {
		fail(
			`${at} must not start with '${RUNNER_PREFIX}' at the repository root, where the ` +
				`runner keeps its own files, not '${path}'.`,
		);
	}
	return path;
}

export interface StepLog {
	/** Sends the child's output to the console and the log. */
	attach: (child: ChildProcess) => void;
	/** Drains what the child printed, for at most DRAIN_MS, and closes the log. */
	finish: () => Promise<void>;
}

/** Whether `path` is `root` or inside it. */
function inside(root: string, path: string): boolean {
	const rel = relative(root, path);
	return rel === '' || (!rel.startsWith(`..${sep}`) && rel !== '..' && !/^[a-z]:/iu.test(rel));
}

/** Whether two relative paths name the same place, ignoring case where the file system does. */
function samePath(one: string, two: string): boolean {
	return platform === 'win32' ? one.toLowerCase() === two.toLowerCase() : one === two;
}

/** `dir`, or the nearest folder above it that is on disk. */
function nearestOnDisk(dir: string): string {
	let at = dir;
	while (lstatSync(at, { throwIfNoEntry: false }) === undefined && dirname(at) !== at) {
		at = dirname(at);
	}
	return at;
}

/**
 * Why git's answer refuses the log at `path`, or null when the log may be written. It may when
 * git ignores it (exit 0), or when `root` is not a git repository (exit 128 with git's "not a git
 * repository"), where there is nothing to commit. Not ignored (exit 1) is a tracked file, which a
 * run would empty, or an untracked one the git inventory would take as a new cache input on every
 * run. Any other answer refuses too: git also stops with exit 128 inside a work tree, as for a
 * path through a link to another of its folders, and a check that cannot be made never lets the
 * write through. As cacheIgnoreRefusal (cache-store.ts) does.
 */
function ignoreRefusal(root: string, path: string): null | string {
	let code: null | number;
	let reason: string;
	try {
		const run = Bun.spawnSync(['git', '-C', root, 'check-ignore', '-q', '--', path], {
			stderr: 'pipe',
			stdout: 'ignore',
			windowsHide: true,
		});
		code = run.exitCode;
		reason = run.stderr.toString().trim();
	} catch (err) {
		return `git could not be started to check that its log ${path} is ignored (${String(err)})`;
	}
	if (code === 0 || (code === 128 && reason.includes('not a git repository'))) return null;
	if (code === 1) return `its log ${path} is not ignored by git, so a run would change the tree`;
	return (
		`git could not say whether its log ${path} is ignored ` +
		`(exit ${code}: ${reason === '' ? 'no message' : reason})`
	);
}

/** Opens the log at `path` under `root`, replacing it, or says why it is refused. */
export function openStepLog(root: string, path: string): { refused: string } | StepLog {
	const file = join(root, ...path.split('/'));
	let stream: WriteStream;
	try {
		// Checked before any folder is made, so none is ever made through a junction on the way.
		const onDisk = nearestOnDisk(dirname(file));
		const realRoot = realpathSync(root);
		const real = realpathSync(onDisk);
		if (!inside(realRoot, real)) {
			return { refused: `its log ${path} is in a folder outside the repository` };
		}
		// A link or junction to another of the repository's folders passes the check above, and git
		// for Windows does not see a junction as a link, so a log through one could empty a tracked
		// file there. So no folder on the way may be one.
		if (!samePath(relative(realRoot, real), relative(root, onDisk))) {
			return { refused: `its log ${path} is reached through a link or junction` };
		}
		const ignored = ignoreRefusal(root, path);
		if (ignored !== null) return { refused: ignored };
		const existing = lstatSync(file, { throwIfNoEntry: false });
		if (existing?.isSymbolicLink() === true) return { refused: `its log ${path} is a link` };
		if (existing !== undefined && !existing.isFile()) {
			return { refused: `its log ${path} is not a file` };
		}
		// Roger (mail 58d9c54b): opening it would empty the file under every other name it has.
		if (existing !== undefined && existing.nlink > 1) {
			return {
				refused:
					`its log ${path} has another name (a hard link), ` +
					'so a run would empty that file too',
			};
		}
		mkdirSync(dirname(file), { recursive: true });
		// Opened here, before the step starts, so a file that cannot be opened (locked, read-only)
		// refuses the step rather than reaching the write's error handler once it is running.
		stream = createWriteStream(file, { fd: openSync(file, 'w') });
	} catch (err) {
		return { refused: `its log ${path} cannot be written: ${(err as Error).message}` };
	}
	// A write that fails after the open (a full disk) is reported once and stops the log, not the
	// gate.
	stream.on('error', (err) => {
		console.error(`    [WARN] the step's log ${path} stopped: ${err.message}`);
	});
	let attached: { child: ChildProcess; closed: Promise<unknown> } | null = null;
	return {
		attach: (child) => {
			attached = { child, closed: new Promise((resolve) => child.once('close', resolve)) };
			if (child.stdout !== null) forward(child.stdout, [process.stdout, stream]);
			if (child.stderr !== null) forward(child.stderr, [process.stderr, stream]);
		},
		finish: async () => {
			if (attached !== null) {
				let timer: ReturnType<typeof setTimeout> | undefined;
				const late = new Promise((resolve) => (timer = setTimeout(resolve, DRAIN_MS)));
				await Promise.race([attached.closed, late]);
				clearTimeout(timer);
				attached.child.stdout?.destroy();
				attached.child.stderr?.destroy();
			}
			if (stream.errored) return;
			// An error while ending settles it too, so the step's end is never held up.
			await new Promise((resolve) => {
				stream.once('error', resolve);
				stream.end(resolve);
			});
		},
	};
}
