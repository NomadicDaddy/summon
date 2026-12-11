import { afterEach, beforeEach, expect, test } from 'bun:test';
import { mkdtemp, readFile, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';

import { acquireSessionLock, isAgentRunning } from '../src/session-lock.ts';
import { newRecord, saveAgent } from '../src/store.ts';
import { lastOutput, recordChildStartup, waitForReadyChild } from './fixtures/child-readiness.ts';

let root: string;
const previous = process.env.SUMMON_HOME;
const children: ReturnType<typeof Bun.spawn>[] = [];

test.skipIf(process.platform !== 'win32')(
	'a reused live PID does not own an older session lock',
	async () => {
		const lock = await acquireSessionLock('test-agent');
		expect(lock).toBeDefined();
		const path = join(root, 'runtime/test-agent/session.lock/owner.json');
		await lock?.setChild(process.pid);
		const old = new Date('2000-01-01T00:00:00Z');
		await utimes(path, old, old);
		expect(await isAgentRunning('test-agent')).toBe(false);
		const replacement = await acquireSessionLock('test-agent');
		expect(replacement).toBeDefined();
		await lock?.release();
		expect(await isAgentRunning('test-agent')).toBe(true);
		await replacement?.release();
	},
	15000,
);

beforeEach(async () => {
	root = await mkdtemp(join(tmpdir(), 'summon-session-lock-'));
	process.env.SUMMON_HOME = root;
	await saveAgent('test-agent', newRecord('Test-agent', root, 'claude'));
	await writeFile(join(root, 'launches'), '');
});

afterEach(async () => {
	await writeFile(join(root, 'release-provider'), 'release');
	for (const child of children.splice(0)) {
		if (child.exitCode === null) child.kill();
		await child.exited;
	}
	if (previous === undefined) delete process.env.SUMMON_HOME;
	else process.env.SUMMON_HOME = previous;
	if (
		dirname(resolve(root)) !== resolve(tmpdir()) ||
		!basename(root).startsWith('summon-session-lock-')
	)
		throw new Error('Unsafe test cleanup');
	await rm(root, { recursive: true, force: true });
});

async function launch(args: string[], delay = '0', release?: string) {
	const diagnostics = await mkdtemp(join(root, 'child-'));
	const spawnedAt = performance.now();
	const child = Bun.spawn({
		cmd: [
			process.execPath,
			'--preload',
			resolve(import.meta.dir, 'fixtures/capture-launch.ts'),
			resolve(import.meta.dir, '../src/cli.ts'),
			...args,
		],
		cwd: root,
		env: {
			...process.env,
			SUMMON_HOME: root,
			CODEX_HOME: join(root, 'codex'),
			SUMMON_TEST_CAPTURE: join(root, 'launches'),
			SUMMON_TEST_CLI_READY_FILE: join(diagnostics, 'ready'),
			SUMMON_TEST_DELAY: delay,
			...(release
				? { SUMMON_TEST_RELEASE: release, SUMMON_TEST_RELEASE_TIMEOUT_MS: '240000' }
				: {}),
		},
		stdin: 'ignore',
		stdout: Bun.file(join(diagnostics, 'stdout.txt')),
		stderr: Bun.file(join(diagnostics, 'stderr.txt')),
		windowsHide: true,
	});
	children.push(child);
	return { child, diagnostics, label: args.join(' '), spawnedAt };
}

async function finish(
	running: ReturnType<typeof launch> | Awaited<ReturnType<typeof launch>>,
	ownerAlreadyReady = false,
) {
	const { child, diagnostics, label, spawnedAt } = await running;
	const code = await waitForReadyChild(
		child,
		diagnostics,
		`Summon ${label}`,
		15000,
		10000,
		ownerAlreadyReady ? undefined : spawnedAt,
	);
	const [stdout, stderr] = await Promise.all([
		Bun.file(join(diagnostics, 'stdout.txt')).text(),
		Bun.file(join(diagnostics, 'stderr.txt')).text(),
	]);
	return { code, stdout, stderr };
}

/** An owner is deliberately held open until the test verifies the lock. */
async function waitForOwner(
	child: ReturnType<typeof Bun.spawn>,
	diagnostics: string,
	marker: string,
	label: string,
	spawnedAt: number,
) {
	const startupMs = 25000;
	const deadline = spawnedAt + startupMs;
	while (!(await readFile(marker, 'utf8')).trim()) {
		if (child.exitCode !== null || child.signalCode !== null || performance.now() >= deadline) {
			if (child.exitCode === null && child.signalCode === null) child.kill();
			const code = await child.exited;
			const [stdout, stderr] = await Promise.all(
				['stdout.txt', 'stderr.txt'].map((name) => lastOutput(join(diagnostics, name))),
			);
			throw new Error(
				`${label} did not become ready within ${startupMs} ms (exit ${code}). Last stdout: ${stdout}; stderr: ${stderr}.`,
			);
		}
		await Bun.sleep(50);
	}
	recordChildStartup(label, spawnedAt, performance.now(), startupMs);
}

test('a live session prevents every launch mode and leaves its record and notes untouched', async () => {
	const release = join(root, 'release-provider');
	const first = await launch(['test-agent', '--same-window'], '0', release);
	const launches = join(root, 'launches');
	await waitForOwner(
		first.child,
		first.diagnostics,
		launches,
		'First provider launch',
		first.spawnedAt,
	);
	expect(await isAgentRunning('test-agent')).toBe(true);
	const record = await readFile(join(root, 'test-agent.json'), 'utf8');
	for (const args of [
		['test-agent'],
		['test-agent', '--new-window'],
		['test-agent', '--same-window'],
		['test-agent', '--note', 'Must not append'],
		['all'],
		['all', '--new-window'],
		['__session', 'test-agent'],
	]) {
		const result = await finish(launch(args));
		expect(result.code).toBe(0);
		expect(result.stdout).toContain('already running');
	}
	expect(await readFile(join(root, 'test-agent.json'), 'utf8')).toBe(record);
	expect(await Bun.file(join(root, 'test-agent.md')).exists()).toBe(false);
	expect((await readFile(join(root, 'launches'), 'utf8')).trim().split('\n')).toHaveLength(1);
	await writeFile(release, 'release');
	expect((await finish(first, true)).code).toBe(0);
	expect(await isAgentRunning('test-agent')).toBe(false);
	expect((await finish(launch(['test-agent', '--same-window']))).code).toBe(0);
	expect((await readFile(join(root, 'launches'), 'utf8')).trim().split('\n')).toHaveLength(2);
}, 240000);

test('simultaneous session processes launch only one provider', async () => {
	const results = await Promise.all([
		finish(launch(['__session', 'test-agent'], '800')),
		finish(launch(['__session', 'test-agent'], '800')),
	]);
	expect(results.every((result) => result.code === 0)).toBe(true);
	expect(results.filter((result) => result.stdout.includes('already running'))).toHaveLength(1);
	expect((await readFile(join(root, 'launches'), 'utf8')).trim().split('\n')).toHaveLength(1);
}, 45000);

test('a crashed owner is recovered, including competing recovery attempts', async () => {
	const module = resolve(import.meta.dir, '../src/session-lock.ts');
	const diagnostics = await mkdtemp(join(root, 'crash-owner-'));
	const marker = join(diagnostics, 'ready');
	await writeFile(marker, '');
	const spawnedAt = performance.now();
	const child = Bun.spawn({
		cmd: [
			process.execPath,
			'-e',
			`const { acquireSessionLock } = await import(${JSON.stringify(module)}); await acquireSessionLock('test-agent'); await Bun.write(${JSON.stringify(marker)}, 'ready'); setInterval(() => {}, 1000);`,
		],
		env: { ...process.env, SUMMON_HOME: root },
		stdin: 'ignore',
		stdout: Bun.file(join(diagnostics, 'stdout.txt')),
		stderr: Bun.file(join(diagnostics, 'stderr.txt')),
		windowsHide: true,
	});
	children.push(child);
	await waitForOwner(child, diagnostics, marker, 'Crash owner', spawnedAt);
	expect(await isAgentRunning('test-agent')).toBe(true);
	child.kill();
	await child.exited;
	expect(await isAgentRunning('test-agent')).toBe(false);
	const results = await Promise.all([
		finish(launch(['__session', 'test-agent'], '800')),
		finish(launch(['__session', 'test-agent'], '800')),
	]);
	expect(results.every((result) => result.code === 0)).toBe(true);
	expect((await readFile(join(root, 'launches'), 'utf8')).trim().split('\n')).toHaveLength(1);
}, 75000);

test('spawn failure releases the session lock', async () => {
	const original = process.env.SUMMON_TEST_SPAWN_ERROR;
	process.env.SUMMON_TEST_SPAWN_ERROR = '1';
	try {
		expect((await finish(launch(['test-agent', '--same-window']))).code).toBe(1);
		expect(await isAgentRunning('test-agent')).toBe(false);
		const lock = await acquireSessionLock('test-agent');
		expect(lock).toBeDefined();
		await lock?.release();
	} finally {
		if (original === undefined) delete process.env.SUMMON_TEST_SPAWN_ERROR;
		else process.env.SUMMON_TEST_SPAWN_ERROR = original;
	}
}, 45000);

test('a surviving provider keeps the lock after its runner exits', async () => {
	const module = resolve(import.meta.dir, '../src/session-lock.ts');
	const child = Bun.spawn({
		cmd: [
			process.execPath,
			'-e',
			`const { acquireSessionLock } = await import(${JSON.stringify(module)}); const lock = await acquireSessionLock('test-agent'); await lock.setChild(${process.pid});`,
		],
		env: { ...process.env, SUMMON_HOME: root },
		stdin: 'ignore',
		stdout: 'pipe',
		stderr: 'pipe',
		windowsHide: true,
	});
	children.push(child);
	expect(await child.exited).toBe(0);
	expect(await isAgentRunning('test-agent')).toBe(true);
	expect(await acquireSessionLock('test-agent')).toBeUndefined();
	const other = await acquireSessionLock('other-test-agent');
	expect(other).toBeDefined();
	await other?.release();
});
