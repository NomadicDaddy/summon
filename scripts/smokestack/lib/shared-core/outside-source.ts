/**
 * The copy an opted-in fork should be running, read from its source branch, and whether the folder
 * git runs hooks from is that copy as git would run it (Roger #85323).
 *
 * The expected set comes from git objects at the source branch's one commit, as
 * hooks-outside-tree.ts reads it to publish: the lock there, each hook's mode and blob, each blob
 * checked against the lock's sha256 as publishing checks it, and the generation folder those name.
 * The working tree's own lock is not consulted, so a checkout of a branch with no in-tree lock is
 * judged by the source like any other, and the in-tree files keep their own lock checks.
 *
 * The selected folder is that set only when it is a real folder of regular files, never links,
 * each with the source blob's exact bytes (`git hash-object --no-filters`) and, on POSIX,
 * executable exactly when its mode is 100755. Windows has no executable bit to compare, and git
 * there runs any hook file.
 *
 * smokestack owns this file and delivers it with `bun run shared-core:write`. Change it in
 * smokestack; every repository that takes it holds a byte-identical copy.
 */
import { createHash } from 'node:crypto';
import { lstatSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

import type { Lock } from './lock.ts';

import { READ_ONLY_GIT_FLAGS, readOnlyGit, targetEnv } from './dispatched.ts';
import { hashText, isClaim, LOCK_FILE, parseLock } from './lock.ts';

const HOOKS_FOLDER = 'scripts/smokestack/hooks';

export interface SourceSet {
	files: Map<string, { mode: string; oid: string }>;
	folder: string;
}

/** A blob's text exactly as git stores it, or null when git cannot read it. Untrimmed, for hashing. */
function blobText(root: string, oid: string): null | string {
	const env = targetEnv();
	if (env === null) return null;
	const result = Bun.spawnSync(
		['git', '-C', root, ...READ_ONLY_GIT_FLAGS, 'cat-file', 'blob', oid],
		{
			env,
			stderr: 'pipe',
			stdout: 'pipe',
			windowsHide: true,
		},
	);
	return result.exitCode === 0 ? result.stdout.toString() : null;
}

function digest(lines: string[]): string {
	return createHash('sha256')
		.update([...lines].sort().join('\n'))
		.digest('hex')
		.slice(0, 12);
}

/**
 * The generation `source` names for the clone holding `root`, or why it names none: the reason
 * hooks-outside-tree.ts --refresh would refuse. Null when `source` is not a local branch.
 */
export function sourceSet(root: string, source: string, common: string): null | SourceSet | string {
	const at = readOnlyGit(root, [
		'rev-parse',
		'--verify',
		'--quiet',
		`refs/heads/${source}^{commit}`,
	]);
	if (at === null || at === '') return null;
	const text = readOnlyGit(root, ['show', `${at}:${LOCK_FILE}`]);
	if (text === null) return `${source} has no ${LOCK_FILE}`;
	let lock: Lock;
	try {
		lock = parseLock(text, `${source}:${LOCK_FILE}`);
	} catch (err) {
		return err instanceof Error ? err.message : String(err);
	}
	const hashes = new Map<string, string>();
	const files = new Map<string, { mode: string; oid: string }>();
	const lines: string[] = [];
	for (const entries of Object.values(lock.groups)) {
		for (const [installed, entry] of Object.entries(entries ?? {})) {
			if (!installed.startsWith(`${HOOKS_FOLDER}/`)) continue;
			const name = installed.slice(HOOKS_FOLDER.length + 1);
			if (isClaim(entry)) return `${installed} at ${source} is locked as a claim`;
			if (name.includes('/')) return `${installed} at ${source} is in a subfolder`;
			const listed = readOnlyGit(root, [
				'ls-tree',
				'--format=%(objectmode) %(objecttype) %(objectname)',
				at,
				'--',
				installed,
			]);
			const [mode, type, oid] = (listed ?? '').split(' ');
			const runnable = mode === '100644' || mode === '100755';
			if (type !== 'blob' || mode !== entry.mode || !runnable || oid === undefined)
				return `${installed} at ${source} is not the locked mode`;
			// As hooks-outside-tree.ts publishes: the blob must be the bytes the lock records.
			const body = blobText(root, oid);
			if (body === null || hashText(body) !== entry.sha256)
				return `${installed} at ${source} does not match the lock`;
			hashes.set(name, entry.sha256);
			files.set(name, { mode, oid });
			lines.push(`${name} ${mode} ${entry.sha256}`);
		}
	}
	const hook = hashes.get('pre-commit');
	if (hook === undefined || hook !== hashes.get('pre-commit-leak-guard-only'))
		return `the locked pre-commit at ${source} is not the delivered leak-guard-only variant`;
	return { files, folder: `${common}/smokestack/hooks-${digest(lines)}` };
}

/** Why `folder` is not `set` as git would run it, or null when it is. */
export function copyProblem(root: string, folder: string, set: SourceSet): null | string {
	if (lstatSync(folder, { throwIfNoEntry: false })?.isDirectory() !== true)
		return `${folder} is not a folder`;
	const held = readdirSync(folder).sort().join(', ');
	if (held !== [...set.files.keys()].sort().join(', '))
		return `${folder} holds ${held || 'nothing'}, not the set its source locks`;
	for (const [name, { mode, oid }] of set.files) {
		const path = join(folder, name);
		const stat = lstatSync(path, { throwIfNoEntry: false });
		if (stat?.isFile() !== true) return `${path} is not a regular file`;
		const executable = (stat.mode & 0o111) !== 0;
		if (process.platform !== 'win32' && executable !== (mode === '100755'))
			return `${path} is ${executable ? '' : 'not '}executable, but its source mode is ${mode}`;
		if (readOnlyGit(root, ['hash-object', '--no-filters', path]) !== oid)
			return `${path} is not the source's bytes`;
	}
	return null;
}
