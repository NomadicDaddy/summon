import { expect, test } from 'bun:test';

import {
	assertNoRegisteredIntersection,
	inspectCleanupRegistry,
	registeredWorktreePaths,
} from '../src/cleanup-registry.ts';

const head = 'HEAD ' + 'a'.repeat(40);
const canonical = 'worktree D:/applications/app\0' + head + '\0branch refs/heads/main\0\0';

test('retains prunable registry entries even when the registered directory is gone', () => {
	const raw =
		canonical +
		'worktree D:/applications.worktrees/app/morgan/Old Feature\0' +
		head +
		'\0detached\0prunable gitdir file points to non-existent location\0\0';
	const registrations = registeredWorktreePaths(raw);

	for (const target of [
		'D:/applications.worktrees/app/morgan/old feature',
		'D:/applications.worktrees/app/morgan/old feature/build',
		'D:/applications.worktrees/app/morgan',
	]) {
		expect(() => assertNoRegisteredIntersection(target, registrations)).toThrow(
			'git worktree prune',
		);
	}
	expect(() =>
		assertNoRegisteredIntersection(
			'D:/applications.worktrees/app/morgan/old features',
			registrations,
		),
	).not.toThrow();
});

test('refuses incomplete listings, non-literal paths, and records without a HEAD', () => {
	for (const raw of [
		'',
		canonical.slice(0, -1),
		'worktree D:/bad/../path\0' + head + '\0\0',
		'worktree D:/bad/path\0branch refs/heads/main\0\0',
		'worktree D:/bad/path\0' + head + '\0worktree D:/ignored\0\0',
	]) {
		expect(() => registeredWorktreePaths(raw)).toThrow('registry could not be verified');
	}
});

test('refuses scratch when the relevant registries are unknown', async () => {
	const result = await inspectCleanupRegistry({
		kind: 'scratch',
		target: 'C:\\fixtures\\scratch\\morgan\\leftover',
		ownedRoot: 'C:\\fixtures\\scratch\\morgan',
	}).catch((error: unknown) => error);
	expect(result).toBeInstanceOf(Error);
	expect(String(result)).toContain('coverage for scratch is unknown');
});
