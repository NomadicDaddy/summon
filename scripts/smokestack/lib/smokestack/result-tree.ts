/**
 * The commit and the state of the working tree that a gate run checked, read at its start and again
 * at its end (result-file.ts), so a reader can tell a pass of one commit's clean tree from a pass of
 * uncommitted changes or of a tree whose HEAD moved while it ran (result-reader/result-status.ts).
 *
 * The tree is clean when git lists no change: nothing staged, modified, deleted or untracked and not
 * ignored. Otherwise it is dirty, with a fingerprint of the change itself: a SHA-256 over git's
 * status listing, then the staged change as git's raw diff against HEAD (each changed path's modes
 * and object names, which name the staged bytes without carrying them), then, for every path the
 * listing names, the path and what the working tree holds there now: a file's bytes, a link's own
 * target (never what it points at), or a mark that it holds nothing (deleted) or a directory (a
 * submodule). So two runs over different edits of the same files, in the index or the working
 * tree, read as different. File bytes go into the hash in chunks, so a large file never sits in
 * memory whole, and the staged change is a line per path, not its content (Roger #84868, #85165,
 * Morticia #84870). A listed path that cannot be read, or that is none of those kinds, fails the
 * write rather than passing for a deleted one (Roger #84966, #85165).
 *
 * Outside a git work tree there is no commit to record: `readTree` returns null, and the runner
 * writes no result file there (result-run.ts).
 *
 * smokestack owns this file and delivers it with `bun run shared-core:write`. Change it in
 * smokestack; every repository that takes it holds a byte-identical copy.
 */
import {
	closeSync,
	fstatSync,
	lstatSync,
	openSync,
	readlinkSync,
	readSync,
	type Stats,
} from 'node:fs';
import { join } from 'node:path';

const CHUNK = 1 << 20;

export type TreeState = { fingerprint: string; state: 'dirty' } | { state: 'clean' };

export interface TreeRead {
	/** The full object name of HEAD; null in a repository with no commit yet. */
	head: null | string;
	tree: TreeState;
}

function git(root: string, args: string[]): { code: null | number; out: Buffer } {
	const run = Bun.spawnSync(['git', '-C', root, ...args], {
		stderr: 'ignore',
		stdout: 'pipe',
		windowsHide: true,
	});
	return { code: run.exitCode, out: run.stdout };
}

/**
 * The top of the work tree `root` is in, as git itself says, or null outside one. Status paths are
 * relative to it, wherever in the tree the runner is installed.
 */
function topLevel(root: string): null | string {
	const run = git(root, ['rev-parse', '--show-toplevel']);
	const top = run.out.toString().trim();
	return run.code === 0 && top !== '' ? top : null;
}

/**
 * Every path a `git status --porcelain=v1 -z` listing names, sorted. An entry is `XY path`; a rename
 * or copy is followed by the path it came from, which is named too.
 */
function listedPaths(listing: string): string[] {
	const fields = listing.split('\0');
	const paths = new Set<string>();
	for (let index = 0; index < fields.length; index += 1) {
		const entry = fields[index] ?? '';
		if (entry === '') continue;
		paths.add(entry.slice(3));
		if (entry.startsWith('R') || entry.startsWith('C')) {
			index += 1;
			const from = fields[index];
			if (from !== undefined && from !== '') paths.add(from);
		}
	}
	return [...paths].sort();
}

/**
 * Feeds what the working tree holds at `path` to `hash`: a mark for nothing (deleted) or for a
 * directory (a submodule), a link's own target, else the file's bytes a chunk at a time. Throws on
 * a path it cannot read or of any other kind, which the runner reports as a failure to write, never
 * as a deleted file (Roger #84966, #85165).
 */
function hashPath(hash: Bun.CryptoHasher, path: string): void {
	let stat: Stats;
	try {
		stat = lstatSync(path);
	} catch (err) {
		// ENOTDIR too: a deleted `a/b` where a file `a` now stands is no less deleted.
		const code = (err as NodeJS.ErrnoException).code;
		if (code !== 'ENOENT' && code !== 'ENOTDIR') throw err;
		hash.update('\0no file\0');
		return;
	}
	if (stat.isDirectory()) {
		hash.update('\0directory\0');
		return;
	}
	if (stat.isSymbolicLink()) {
		hash.update(`\0link\0${readlinkSync(path)}\0`);
		return;
	}
	if (!stat.isFile()) throw new Error(`${path} is not a file, a link or a directory`);
	hashFile(hash, path, stat);
}

/** Feeds the bytes of the file `path`, the one `stat` described, to `hash` a chunk at a time. */
function hashFile(hash: Bun.CryptoHasher, path: string, stat: Stats): void {
	const buffer = Buffer.allocUnsafe(CHUNK);
	const fd = openSync(path, 'r');
	try {
		// Replaced since it was looked at (by a link, say): the bytes read would be another file's.
		const opened = fstatSync(fd);
		if (opened.ino !== stat.ino || opened.dev !== stat.dev) {
			throw new Error(`${path} changed while the tree was read`);
		}
		for (let read = readSync(fd, buffer); read > 0; read = readSync(fd, buffer)) {
			hash.update(buffer.subarray(0, read));
		}
	} finally {
		closeSync(fd);
	}
}

/**
 * HEAD and the tree's state, or null outside a work tree. Throws when git answers but cannot list
 * the tree, or a listed file cannot be read, which the runner reports as a failure to write the
 * result (result-run.ts).
 */
export function readTree(root: string): null | TreeRead {
	const top = topLevel(root);
	if (top === null) return null;
	const head = git(root, ['rev-parse', '--verify', '--quiet', 'HEAD']);
	const status = git(root, ['status', '--porcelain=v1', '-z', '--untracked-files=all']);
	if (status.code !== 0) throw new Error(`git status exited ${status.code}`);
	const commit = head.code === 0 ? head.out.toString().trim() : null;
	const listing = status.out.toString();
	if (listing === '') return { head: commit, tree: { state: 'clean' } };
	// What is staged, by object name: two indexes that differ under the same status letters and the
	// same working bytes still differ here, and a large staged file costs one line. It reads the
	// index and writes no object.
	const staged = git(root, ['diff', '--cached', '--raw', '-z', '--no-abbrev', '--no-renames']);
	if (staged.code !== 0) throw new Error(`git diff --cached exited ${staged.code}`);
	const hash = new Bun.CryptoHasher('sha256').update(status.out).update('\0staged\0');
	hash.update(staged.out);
	for (const path of listedPaths(listing)) {
		hash.update(`\0${path}\0`);
		hashPath(hash, join(top, path));
	}
	return { head: commit, tree: { fingerprint: hash.digest('hex'), state: 'dirty' } };
}
