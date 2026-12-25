/**
 * The writer's uncommitted-work check, made once per target instead of once per file.
 *
 * Asking git about each delivered file just before writing it cost one `git status` per file per
 * target, which was most of a delivery's time. Here each target is checked in one batched
 * `git status`, and a file's answer from that batch is used only while nothing it depends on has
 * moved: the file's own bytes, type and mode, the target's index file, and its HEAD. Those are
 * recorded before the batch is read and read again just before each write. When any of them
 * differs, or cannot be read with certainty, the batch's answer may be stale, and the writer asks
 * git about that one file as before (`hasUncommittedChanges`).
 *
 * The batch is never less cautious than that lone question. A destination is asked about under
 * the name it has on disk, since on a case-insensitive target a case alias replaces that file.
 * A batch that names any path it was not asked is not used at all. A file git calls ignored is
 * always asked about again, because a rule can be removed without touching anything watched here.
 *
 * The working tree is compared with itself, never with the index blob, so a file git converts
 * (`autocrlf`) is not mistaken for a changed one. Only a regular file is opened.
 *
 * smokestack owns this file and delivers it with `bun run shared-core:write`. Change it in
 * smokestack; every repository that takes it holds a byte-identical copy.
 */
import { existsSync, lstatSync, readdirSync, readFileSync, readlinkSync } from 'node:fs';
import { join, relative } from 'node:path';

import type { Finding } from './check.ts';

/** What a path held when it was recorded: enough to tell any later change to it. */
type PathState = string;

/** One target's batch answer, with the state its answer depends on. */
export interface TargetCheck {
	/** On-disk spellings, relative and POSIX, that the batch found uncommitted. */
	dirty: ReadonlySet<string>;
	files: ReadonlyMap<string, PathState>;
	/** null when HEAD cannot be read with certainty, which sends every file to git. */
	head: null | string;
	/** On-disk spellings git reported as ignored: always asked about again before a write. */
	ignored: ReadonlySet<string>;
	index: PathState;
	paths: GitPaths;
	/** Each destination as asked, to the spelling it has on disk (`onDiskSpelling`). */
	spellings: ReadonlyMap<string, string>;
	/** false when git named a path that was not asked, which sends every file to git. */
	trusted: boolean;
}

/** A target git could not answer for, with git's own words. */
export interface TargetFailure {
	failed: string;
}

export type Checked = ReadonlyMap<string, TargetCheck | TargetFailure>;

interface GitPaths {
	common: string;
	gitDir: string;
	index: string;
}

/** Paths per `git status`, which keeps each command line well under Windows' limit. */
const STATUS_CHUNK = 200;

function git(root: string, args: string[]): { err: string; ok: boolean; out: string } {
	const result = Bun.spawnSync(['git', '-C', root, ...args], {
		stderr: 'pipe',
		stdout: 'pipe',
		windowsHide: true,
	});
	return {
		err: result.stderr.toString().trim(),
		ok: result.exitCode === 0,
		out: result.stdout.toString(),
	};
}

/** Existence, type and mode from `lstat`, and for a regular file its whole bytes. */
function pathState(path: string): PathState {
	const stat = lstatSync(path, { throwIfNoEntry: false });
	if (stat === undefined) return 'absent';
	if (stat.isSymbolicLink()) return `link ${stat.mode} ${readlinkSync(path)}`;
	if (!stat.isFile()) return `other ${stat.mode}`;
	return `file ${stat.mode} ${readFileSync(path).toString('base64')}`;
}

/** The index file's identity: git writes a new index and renames it into place. */
function indexState(path: string): PathState {
	const stat = lstatSync(path, { bigint: true, throwIfNoEntry: false });
	if (stat === undefined) return 'absent';
	return `${stat.ino} ${stat.size} ${stat.mtimeNs} ${stat.mode}`;
}

/**
 * HEAD and the ref it names, read from disk. null when the layout is not the loose-and-packed one
 * read here (a reftable repository), or anything cannot be read: the caller then asks git.
 */
function headState(paths: GitPaths): null | string {
	try {
		if (existsSync(join(paths.common, 'reftable'))) return null;
		const head = readFileSync(join(paths.gitDir, 'HEAD'), 'utf8');
		const named = /^ref: (refs\/\S+)\s*$/u.exec(head)?.[1];
		const packed = indexState(join(paths.common, 'packed-refs'));
		if (named === undefined) return `${head}|${packed}`;
		const loose = join(paths.common, ...named.split('/'));
		const ref = existsSync(loose) ? readFileSync(loose, 'utf8') : 'absent';
		// A ref that names another ref: the chain's end is not read here, so ask git instead.
		if (ref.startsWith('ref:')) return null;
		return `${head}|${ref}|${packed}`;
	} catch {
		return null;
	}
}

function gitPaths(root: string): GitPaths {
	const flags = [
		'--path-format=absolute',
		'--git-dir',
		'--git-common-dir',
		'--git-path',
		'index',
	];
	const asked = git(root, ['rev-parse', ...flags]);
	const [gitDir, common, index] = asked.out.split(/\r?\n/u);
	if (!asked.ok || gitDir === undefined || common === undefined || index === undefined) {
		throw new Error(asked.err || 'git could not name its directories');
	}
	return { common, gitDir, index };
}

/** What one batched status said about the paths it was asked. */
interface StatusAnswer {
	dirty: Set<string>;
	/** git named a path not asked: a submodule, a nested repository, a root-relative path. */
	foreign: boolean;
	ignored: Set<string>;
}

/**
 * What `git status` says about `asked`: the uncommitted paths, with both ends of a rename, and the
 * ignored ones. Untracked files are listed one by one, so a file inside an untracked directory is
 * named itself; an ignored directory is named once, and stands for each asked path inside it. Any
 * other name that is not one asked (a submodule or nested repository holding the destination, or
 * a path from the repository's top when the target root is below it) marks the answer foreign,
 * because asking git about the file alone would have refused it. Without optional locks, status
 * does not write its refreshed index back, which would move the index the guard compares against
 * and send every file to git again.
 */
function statusOf(root: string, asked: string[]): StatusAnswer {
	const answer: StatusAnswer = { dirty: new Set(), foreign: false, ignored: new Set() };
	const wanted = new Set(asked);
	const note = (path: string, into: Set<string>): void => {
		if (wanted.has(path)) {
			into.add(path);
			return;
		}
		const directory = into === answer.ignored && path.endsWith('/');
		const inside = directory ? asked.filter((rel) => rel.startsWith(path)) : [];
		if (inside.length === 0) answer.foreign = true;
		for (const rel of inside) into.add(rel);
	};
	for (let start = 0; start < asked.length; start += STATUS_CHUNK) {
		const chunk = asked.slice(start, start + STATUS_CHUNK);
		const args = [
			'--no-optional-locks',
			'--literal-pathspecs',
			'status',
			'--porcelain=v1',
			'-z',
		];
		const flags = ['--untracked-files=all', '--ignored=matching'];
		const reply = git(root, [...args, ...flags, '--', ...chunk]);
		if (!reply.ok) throw new Error(reply.err);
		const entries = reply.out.split('\0');
		for (let i = 0; i < entries.length; i++) {
			const entry = entries[i] ?? '';
			if (entry.length < 4) continue;
			const code = entry.slice(0, 2);
			note(entry.slice(3), code === '!!' ? answer.ignored : answer.dirty);
			// A rename or copy is followed by the path it came from, as an entry of its own. That
			// path is often not one asked, which distrusts the whole batch: deliberate, and safe.
			if (/[RC]/u.test(code)) note(entries[++i] ?? '', answer.dirty);
		}
	}
	return answer;
}

/**
 * `path` as it is spelled on disk, segment by segment from `root`. On a case-insensitive target a
 * destination that differs only in case names an existing file, and the write replaces that file,
 * so git has to be asked about the name that file has. A path that does not exist, or a segment
 * found exactly, is kept as given; on a case-sensitive target that is every path.
 */
export function onDiskSpelling(root: string, path: string): string {
	if (lstatSync(join(root, path), { throwIfNoEntry: false }) === undefined) return path;
	let dir = root;
	const spelled: string[] = [];
	for (const segment of path.split('/')) {
		let names: string[];
		try {
			names = readdirSync(dir);
		} catch {
			return path;
		}
		// Folded a character at a time, as the filesystem folds, so no name changes length.
		const folded = segment.toLowerCase();
		const same = (name: string): boolean => name.toLowerCase() === folded;
		const name = names.includes(segment) ? segment : (names.find(same) ?? segment);
		spelled.push(name);
		dir = join(dir, name);
	}
	return spelled.join('/');
}

/**
 * Checks one target: records what each destination, the index and HEAD hold, then reads the batch.
 * Recording first means an edit made at any moment after it is seen, by the batch or by the
 * comparison just before the write.
 */
function checkTarget(root: string, relatives: string[]): TargetCheck | TargetFailure {
	try {
		const paths = gitPaths(root);
		const files = new Map(relatives.map((rel) => [rel, pathState(join(root, rel))]));
		const spellings = new Map(relatives.map((rel) => [rel, onDiskSpelling(root, rel)]));
		const index = indexState(paths.index);
		const head = headState(paths);
		const { dirty, foreign, ignored } = statusOf(root, [...new Set(spellings.values())]);
		return { dirty, files, head, ignored, index, paths, spellings, trusted: !foreign };
	} catch (err) {
		return { failed: err instanceof Error ? err.message : String(err) };
	}
}

/** A finding the writer would write, unless a guard refuses it (write.ts). */
function writable(finding: Finding, held: ReadonlyMap<string, string>): boolean {
	return (
		finding.kind !== 'unignored' &&
		finding.destination !== undefined &&
		finding.source !== undefined &&
		!held.has(finding.target)
	);
}

/**
 * Asks git once per target which of its writable destinations hold uncommitted work. The writer
 * runs it after the targets' .gitignore edits, which change what git reports as untracked.
 */
export function checkTargets(
	findings: Finding[],
	fleetRoot: string,
	held: ReadonlyMap<string, string> = new Map(),
): Checked {
	const destinations = new Map<string, string[]>();
	for (const finding of findings) {
		if (!writable(finding, held) || finding.destination === undefined) continue;
		const root = join(fleetRoot, finding.target);
		const rel = relative(root, finding.destination).replaceAll('\\', '/');
		destinations.set(root, [...(destinations.get(root) ?? []), rel]);
	}
	const checked = new Map<string, TargetCheck | TargetFailure>();
	for (const [root, relatives] of destinations) checked.set(root, checkTarget(root, relatives));
	return checked;
}

/**
 * The batch's answer for one destination, or null when the writer must ask git about it alone: the
 * batch named a path it was not asked, git called the file ignored (whether it still is can change
 * without any file the guard watches), HEAD could not be read with certainty, or the file, its
 * spelling on disk, the index or HEAD has changed since the batch.
 */
export function batchAnswer(check: TargetCheck, root: string, path: string): boolean | null {
	const recorded = check.files.get(path);
	const spelled = check.spellings.get(path);
	if (recorded === undefined || spelled === undefined) return null;
	if (!check.trusted || check.head === null || check.ignored.has(spelled)) return null;
	if (pathState(join(root, path)) !== recorded) return null;
	if (onDiskSpelling(root, path) !== spelled) return null;
	if (indexState(check.paths.index) !== check.index) return null;
	if (headState(check.paths) !== check.head) return null;
	return check.dirty.has(spelled);
}
