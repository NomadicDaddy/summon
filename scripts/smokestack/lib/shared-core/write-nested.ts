/**
 * The writer's refusal of a destination that another repository holds.
 *
 * A target's own `git status` does not look inside a submodule, an untracked repository nested in
 * the target, or a gitlink with no `.gitmodules` entry: asked about a file inside one, it prints
 * nothing whether that file has edits or not, so the uncommitted-work guard would read it as clean
 * and the write would destroy the edits. Each such repository is found by its own `.git` entry, a
 * file or a directory, on the way from the target root to the destination, with `lstat` alone, so
 * an ordinary destination costs the writer no git call it did not already make.
 *
 * A destination a nested repository holds is never written. When that repository reports
 * uncommitted work there, the refusal says so, as for any target. Otherwise it is still refused,
 * naming the repository: the delivery is committed by staging its paths in the target, which
 * cannot stage a path another repository holds, and a file the holder ignores or does not track
 * has no committed copy there to recover it from.
 *
 * smokestack owns this file and delivers it with `bun run shared-core:write`. Change it in
 * smokestack; every repository that takes it holds a byte-identical copy.
 */
import { lstatSync } from 'node:fs';
import { join } from 'node:path';

import { onDiskSpelling } from './write-check.ts';

/** The innermost repository below the target root that holds a destination. */
export interface NestedHolder {
	/** The destination relative to the holder, POSIX. */
	inside: string;
	/** The holder relative to the target root, POSIX. */
	name: string;
	root: string;
}

/** Whether `path` has a `.git` entry. A segment that is not a directory has none. */
function hasGitEntry(path: string): boolean {
	try {
		return lstatSync(join(path, '.git'), { throwIfNoEntry: false }) !== undefined;
	} catch (err) {
		if ((err as NodeJS.ErrnoException).code === 'ENOTDIR') return false;
		throw err;
	}
}

/**
 * The innermost directory strictly between `targetRoot` and the destination that has a `.git`
 * entry, or null when the target's own repository holds the destination.
 */
export function nestedHolder(targetRoot: string, relativePath: string): NestedHolder | null {
	const segments = relativePath.split('/');
	let holder: NestedHolder | null = null;
	for (let depth = 1; depth < segments.length; depth++) {
		const name = segments.slice(0, depth).join('/');
		const root = join(targetRoot, name);
		if (hasGitEntry(root)) holder = { inside: segments.slice(depth).join('/'), name, root };
	}
	return holder;
}

/**
 * Why a destination a nested repository holds is not written, or null when none holds it. Throws
 * when that repository cannot be asked, which the writer treats as a refusal. `uncommitted` is the
 * writer's own question (`hasUncommittedChanges` in write.ts), asked of the holder.
 */
export function nestedRefusal(
	targetRoot: string,
	relativePath: string,
	uncommitted: (root: string, relativePath: string) => boolean,
): null | string {
	const holder = nestedHolder(targetRoot, relativePath);
	if (holder === null) return null;
	if (uncommitted(holder.root, onDiskSpelling(holder.root, holder.inside))) {
		return `${relativePath} has uncommitted changes this write would destroy`;
	}
	return (
		`${relativePath} sits inside the nested repository ${holder.name}, which this delivery ` +
		'cannot stage or commit; deliver to it from its own repository'
	);
}
