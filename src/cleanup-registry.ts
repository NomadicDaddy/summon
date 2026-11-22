import { lstat, readdir } from 'node:fs/promises';
import { win32 } from 'node:path';

import type { cleanupLocation } from './cleanup-path.ts';

import { literalWindowsPath } from './cleanup-path.ts';
import { missing } from './mail-files.ts';
import { redirectedComponent } from './path-identity.ts';
import { repositoryGit } from './repository-git.ts';

const registryError = 'Cleanup refused because the Git worktree registry could not be verified.';
const pathField = 'worktree ';

function registryPath(path: string): string {
	try {
		if (path.includes('\uFFFD')) throw new Error(registryError);
		return literalWindowsPath(path).toLowerCase();
	} catch {
		throw new Error(registryError);
	}
}

/** Parse Git's NUL-delimited worktree list, retaining locked and prunable entries. */
export function registeredWorktreePaths(output: string): string[] {
	if (!output.endsWith('\0\0')) throw new Error(registryError);
	return output
		.slice(0, -2)
		.split('\0\0')
		.map((record) => {
			const [first, ...fields] = record.split('\0');
			if (
				!first?.startsWith(pathField) ||
				!fields[0]?.match(/^HEAD (?:[a-f0-9]{40}|[a-f0-9]{64})$/) ||
				fields.some((field) => field.startsWith(pathField))
			) {
				throw new Error(registryError);
			}
			return registryPath(first.slice(pathField.length));
		});
}

function containsPath(parent: string, path: string): boolean {
	return path === parent || path.startsWith(parent + '\\');
}

export function assertNoRegisteredIntersection(target: string, worktrees: string[]): void {
	const selected = registryPath(target);
	for (const root of worktrees) {
		if (containsPath(root, selected) || containsPath(selected, root)) {
			throw new Error(
				'Cleanup refused because the target intersects a registered Git worktree at ' +
					root +
					'. Use git worktree remove, or git worktree prune for a stale registration.',
			);
		}
	}
}

async function registryEntries(path: string): Promise<string[]> {
	try {
		const directory = await lstat(path);
		if (!directory.isDirectory() || directory.isSymbolicLink()) throw new Error(registryError);
		const entries = await readdir(path, { withFileTypes: true });
		if (entries.some((entry) => !entry.isDirectory() || entry.isSymbolicLink()))
			throw new Error(registryError);
		return entries.map((entry) => entry.name).sort();
	} catch (error: unknown) {
		if (missing(error)) return [];
		throw error;
	}
}

/** Establish a read-only registry snapshot. The caller must still validate native identities and inventory. */
export async function inspectCleanupRegistry(location: ReturnType<typeof cleanupLocation>) {
	if (location.kind === 'scratch') {
		throw new Error('Cleanup refused because Git registry coverage for scratch is unknown.');
	}

	const repository = location.canonicalRepository;
	const gitDirectory = win32.join(repository, '.git');
	let worktrees: string[];
	try {
		if ((await redirectedComponent(gitDirectory)) || !(await lstat(gitDirectory)).isDirectory())
			throw new Error(registryError);
		const registry = win32.join(gitDirectory, 'worktrees');
		const before = await registryEntries(registry);
		worktrees = registeredWorktreePaths(
			await repositoryGit(repository, ['worktree', 'list', '--porcelain', '-z']),
		);
		const after = await registryEntries(registry);
		if (
			JSON.stringify(after) !== JSON.stringify(before) ||
			worktrees[0] !== registryPath(repository) ||
			worktrees.length !== after.length + 1 ||
			new Set(worktrees).size !== worktrees.length
		) {
			throw new Error(registryError);
		}
	} catch {
		throw new Error(registryError);
	}
	assertNoRegisteredIntersection(location.target, worktrees);
	return worktrees;
}
