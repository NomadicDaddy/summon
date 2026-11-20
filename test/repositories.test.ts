import { expect, test } from 'bun:test';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';

import {
	parseRepositoryFiles,
	parseRepositoryNumstat,
	repositoryCommits,
	repositoryFileDetails,
	repositoryGit,
	untrackedPreview,
} from '../src/repository-git.ts';
import { RepositoryService } from '../src/repository-service.ts';

const exec = promisify(execFile);
async function git(root: string, args: string[]): Promise<void> {
	await exec('git', ['-C', root, ...args], { windowsHide: true });
}
async function rejected(work: Promise<unknown>, text: string): Promise<void> {
	let error: string | undefined;
	await work.catch((value: unknown) => {
		error = String(value);
	});
	expect(error).toContain(text);
}

// This integration fixture launches Git repeatedly; the operator QC reached 5045 ms on Windows.
test('repository discovery includes root and children; read-only staged/worktree/history views preserve the index', async () => {
	const root = await mkdtemp(join(tmpdir(), 'summon-repos-'));
	try {
		await git(root, ['init', '-b', 'main']);
		await git(root, ['config', 'user.name', 'Fixture']);
		await git(root, ['config', 'user.email', 'fixture@example.invalid']);
		await writeFile(join(root, 'tracked name.txt'), 'original\n');
		await git(root, ['add', '.']);
		await git(root, ['commit', '-m', 'Fixture baseline']);
		await git(root, ['branch', 'upstream']);
		await git(root, ['config', 'branch.main.remote', '.']);
		await git(root, ['config', 'branch.main.merge', 'refs/heads/upstream']);
		const child = join(root, 'child');
		await mkdir(child);
		await git(child, ['init', '-b', 'empty']);
		await writeFile(join(root, 'tracked name.txt'), 'staged\n');
		await git(root, ['add', '--', 'tracked name.txt']);
		await writeFile(join(root, 'tracked name.txt'), 'unstaged\n');
		await writeFile(join(root, 'new.txt'), '<img onerror=alert(1)> literal\n');
		const indexBefore = await readFile(join(root, '.git', 'index'));
		const service = new RepositoryService();
		const list = await service.list([{ slug: 'lead', name: 'Lead', cwd: root }]);
		expect(list.warnings).toHaveLength(0);
		expect(list.repositories).toHaveLength(2);
		const repo = list.repositories.find((item) => item.branch === 'main');
		if (!repo) throw new Error('Missing root repository.');
		expect(repo.members).toEqual([{ slug: 'lead', name: 'Lead' }]);
		expect(repo.changed).toBeGreaterThan(0);
		expect(repo.ahead).toBe(0);
		expect(repo.behind).toBe(0);
		expect(repo.fetchRecordedAt).toBeNull();
		const detail = await service.detail(repo.id);
		expect(
			detail.files.some(
				(file) =>
					file.path === 'tracked name.txt' &&
					file.staged === 'M' &&
					file.unstaged === 'M',
			),
		).toBe(true);
		expect(detail.commits[0]?.subject).toBe('Fixture baseline');
		expect(detail.commits[0]?.author).toBe('Fixture');
		expect(detail.files.find((file) => file.path === 'tracked name.txt')).toMatchObject({
			stagedStats: { added: 1, deleted: 1 },
			unstagedStats: { added: 1, deleted: 1 },
		});
		expect(detail.files.find((file) => file.path === 'new.txt')?.unstagedStats).toBeUndefined();
		expect(await service.diff(repo.id, { kind: 'staged', path: 'tracked name.txt' })).toContain(
			'+staged',
		);
		expect(
			await service.diff(repo.id, { kind: 'unstaged', path: 'tracked name.txt' }),
		).toContain('+unstaged');
		expect(await service.diff(repo.id, { kind: 'untracked', path: 'new.txt' })).toContain(
			'<img onerror',
		);
		const commit = detail.commits[0];
		if (!commit) throw new Error('No fixture commit.');
		expect(repo.head).toBe(commit.id);
		expect(await service.diff(repo.id, { kind: 'commit', id: commit.id })).toContain(
			'+original',
		);
		await rejected(
			service.diff(repo.id, { kind: 'untracked', path: '../outside.txt' }),
			'no longer',
		);
		await rejected(service.detail('forged'), 'configured');
		await rejected(
			service.diff(repo.id, { kind: 'commit', id: 'a'.repeat(40) }),
			'displayed history',
		);
		expect(await readFile(join(root, '.git', 'index'))).toEqual(indexBefore);
		expect(await repositoryCommits(child)).toEqual([]);
		await git(root, ['branch', '-D', 'upstream']);
		const gone = (
			await service.list([{ slug: 'lead', name: 'Lead', cwd: root }])
		).repositories.find((item) => item.id === repo.id);
		expect(gone?.error).toBeUndefined();
		expect(gone?.ahead).toBeNull();
		expect(gone?.behind).toBeNull();
		expect(gone?.branch).toBe('main');
		expect(gone?.changed).toBeGreaterThan(0);
		await git(root, ['checkout', '--detach']);
		expect((await repositoryCommits(root))[0]?.id).toBe(commit.id);
	} finally {
		await rm(root, { recursive: true, force: true });
	}
}, 15_000);

test('status preserves rename/newline filenames and untracked previews reject traversal, links and oversized content', async () => {
	expect(parseRepositoryFiles('R  renamed file\0old file\0?? line\nname\0')).toEqual([
		{ path: 'renamed file', staged: 'R', unstaged: ' ' },
		{ path: 'line\nname', staged: '?', unstaged: '?' },
	]);
	const root = await mkdtemp(join(tmpdir(), 'summon-repo-preview-'));
	const outside = await mkdtemp(join(tmpdir(), 'summon-outside-'));
	try {
		await writeFile(join(root, '..note'), 'valid dot filename');
		expect(await untrackedPreview(root, '..note')).toBe('valid dot filename');
		await rejected(untrackedPreview(root, '../outside'), 'outside');
		await writeFile(join(root, 'binary'), Buffer.from([0, 1, 2]));
		expect(await untrackedPreview(root, 'binary')).toBe('Binary untracked file.');
		await writeFile(join(root, 'large'), Buffer.alloc(512 * 1024 + 1, 'x'));
		expect(await untrackedPreview(root, 'large')).toContain('preview limit');
		await writeFile(join(outside, 'private'), 'outside fixture');
		await symlink(
			outside,
			join(root, 'linked'),
			process.platform === 'win32' ? 'junction' : 'dir',
		);
		await rejected(untrackedPreview(root, 'linked/private'), 'outside');
	} finally {
		await rm(root, { recursive: true, force: true });
		await rm(outside, { recursive: true, force: true });
	}
});

test('numstat keeps literal whitespace, matches the new rename path, and marks binary counts', () => {
	expect(
		parseRepositoryNumstat(
			'1\t2\ttext\twith\nwhitespace\0' + '0\t0\t\0old path\0new path\0' + '-\t-\tbinary\0',
		),
	).toEqual(
		new Map([
			['text\twith\nwhitespace', { added: 1, deleted: 2 }],
			['new path', { added: 0, deleted: 0 }],
			['binary', null],
		]),
	);
	expect(() => parseRepositoryNumstat('0\t0\t\0old path\0')).toThrow('path');
});

test('missing promisor blobs stay missing when reading optional line counts', async () => {
	const root = await mkdtemp(join(tmpdir(), 'summon-repos-partial-'));
	const origin = join(root, 'origin');
	const partial = join(root, 'partial');
	try {
		await mkdir(origin);
		await git(origin, ['init', '-b', 'main']);
		await git(origin, ['config', 'user.name', 'Fixture']);
		await git(origin, ['config', 'user.email', 'fixture@example.invalid']);
		await git(origin, ['config', 'uploadpack.allowFilter', 'true']);
		await git(origin, ['config', 'uploadpack.allowAnySHA1InWant', 'true']);
		await writeFile(join(origin, 'missing.txt'), 'Fixture blob\n');
		await git(origin, ['add', '.']);
		await git(origin, ['commit', '-m', 'Fixture baseline']);
		const blob = (
			await exec('git', ['-C', origin, 'rev-parse', 'HEAD:missing.txt'], {
				windowsHide: true,
			})
		).stdout.trim();
		await git(root, [
			'clone',
			'--filter=blob:none',
			'--no-checkout',
			pathToFileURL(origin).href,
			partial,
		]);
		const missing = async () =>
			(await repositoryGit(partial, ['rev-list', '--objects', '--all', '--missing=print']))
				.split('\n')
				.includes(`?${blob}`);
		expect(await missing()).toBe(true);
		const files = await repositoryFileDetails(partial);
		expect(files.find((file) => file.path === 'missing.txt')?.staged).toBe('D');
		expect(files.find((file) => file.path === 'missing.txt')?.stagedStats).toBeUndefined();
		expect(await missing()).toBe(true);
		// The local promisor is functional: a direct Git object read can hydrate this same blob.
		await git(partial, ['cat-file', '-p', blob]);
		expect(await missing()).toBe(false);
	} finally {
		await rm(root, { recursive: true, force: true });
	}
}, 15_000);

/*
 * A second working tree must not make a repository unreadable (#4504).
 *
 * The filter scan ahead of every status, diff, show and log reads git config at two scopes, and
 * `--worktree` is fatal wherever a repository has more than one working tree without
 * extensions.worktreeConfig. Agent worktrees make that ordinary, and the repos panel showed git's
 * advice about the config extension as the row's own error.
 */
test('a repository with a second working tree still reports status', async () => {
	const root = await mkdtemp(join(tmpdir(), 'summon-repo-worktree-'));
	const extra = await mkdtemp(join(tmpdir(), 'summon-repo-linked-'));
	const linked = join(extra, 'tree');
	try {
		await git(root, ['init', '-b', 'main']);
		await git(root, ['config', 'user.name', 'Fixture']);
		await git(root, ['config', 'user.email', 'fixture@example.invalid']);
		await writeFile(join(root, 'tracked.txt'), 'original\n');
		await git(root, ['add', '.']);
		await git(root, ['commit', '-m', 'Fixture baseline']);
		await git(root, ['worktree', 'add', '-b', 'second', linked]);

		// The control: git itself must still refuse the scope, or this test proves nothing.
		await rejected(
			exec('git', ['-C', root, 'config', '--worktree', '--list'], { windowsHide: true }),
			'worktreeConfig',
		);

		await writeFile(join(root, 'tracked.txt'), 'changed\n');
		const files = parseRepositoryFiles(
			await repositoryGit(root, ['status', '--porcelain=v1', '-z']),
		);
		expect(files.map((file) => file.path)).toEqual(['tracked.txt']);
		expect((await repositoryGit(root, ['branch', '--show-current'])).trim()).toBe('main');
	} finally {
		await rm(root, { force: true, recursive: true });
		await rm(extra, { force: true, recursive: true });
	}
});
