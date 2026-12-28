import { afterEach, beforeEach, expect, mock, spyOn, test } from 'bun:test';
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';

import type { TeamEvent } from '../src/desktop/types.ts';

import { Team, type TerminalProcess } from '../src/desktop/team.ts';
import { appendLocalEvent } from '../src/local-room.ts';
import {
	acquireSessionLock,
	alreadyRunning,
	isAgentRunning,
	sessionEnded,
	sessionHold,
} from '../src/session-lock.ts';
import { mailHarness } from './fixtures/mail-harness.ts';

// The locks are real files. Only the start time of the process they name is set per test, because
// no process on the test machine refuses to tell it.
let start: 'before' | 'after' | 'unknown' = 'unknown';
await mock.module('../src/process-start.ts', () => ({
	startAgainstLock: () => Promise.resolve(start),
	startedAfterLock: () => Promise.resolve(start === 'after'),
}));

let fixture: Awaited<ReturnType<typeof mailHarness>>;
const previous = process.env.SUMMON_HOME;
beforeEach(async () => {
	start = 'unknown';
	fixture = await mailHarness();
	process.env.SUMMON_HOME = fixture.records;
});
afterEach(async () => {
	if (previous === undefined) delete process.env.SUMMON_HOME;
	else process.env.SUMMON_HOME = previous;
	await fixture.dispose();
});

async function holdLock(pid: number): Promise<void> {
	const lock = join(fixture.records, 'runtime/alpha/session.lock');
	await mkdir(lock, { recursive: true });
	await writeFile(
		join(lock, 'owner.json'),
		JSON.stringify({ pid, nonce: '6d0c6f3e-7c0c-4c8e-9b0e-2f5a51f0c001' }),
	);
}

function harness() {
	const errors: { message: string; slug: string | undefined }[] = [];
	const launches: string[] = [];
	let exit: (event: { exitCode: number }) => void = () => {};
	const pty: TerminalProcess = {
		pid: 1,
		onData: () => ({ dispose: () => {} }),
		onExit: (listener) => {
			exit = listener;
			return { dispose: () => {} };
		},
		write: () => {},
		resize: () => {},
		kill: () => {},
	};
	const team = new Team(
		'bun',
		'cli.ts',
		(event: TeamEvent) => {
			if (event.type === 'error') errors.push({ message: event.message, slug: event.slug });
		},
		(_file, args) => {
			launches.push(args[args.indexOf('__session') + 1] ?? '');
			return pty;
		},
	);
	return { team, errors, launches, exit: () => exit({ exitCode: 0 }) };
}

const post = () =>
	appendLocalEvent({
		sender: { kind: 'user', id: 'operator' },
		text: '@alpha please start',
		replyTo: null,
		source: 'local',
	});

test('the lock check tells running, ended and unchecked apart', async () => {
	expect(await sessionHold('alpha')).toEqual({ state: 'ended' });
	await holdLock(process.pid);
	expect(await sessionHold('alpha')).toEqual({ state: 'unchecked', pid: process.pid });
	// It still counts as running wherever a second start or a closed record is decided.
	expect(await isAgentRunning('alpha')).toBe(true);
	expect(await sessionEnded('alpha')).toBe(false);
	expect(await acquireSessionLock('alpha')).toBeUndefined();
	start = 'before';
	expect(await sessionHold('alpha')).toEqual({ state: 'running' });
	start = 'after';
	expect(await sessionHold('alpha')).toEqual({ state: 'ended' });
	expect(await sessionEnded('alpha')).toBe(true);
});

test('a start skipped over an unchecked lock says so once, not at every post', async () => {
	await holdLock(process.pid);
	const h = harness();
	await h.team.wakeMentions(await post());
	expect(h.launches).toEqual([]);
	expect(h.errors).toHaveLength(1);
	expect(h.errors[0]?.slug).toBe('alpha');
	expect(h.errors[0]?.message).toContain(
		`alpha was not started: its session lock names process ${process.pid}`,
	);
	await h.team.wakeMentions(await post());
	expect(h.errors).toHaveLength(1);
	// Another process in the lock is news, and so is the operator's own Start.
	await holdLock(process.ppid);
	await h.team.wakeMentions(await post());
	expect(h.errors[1]?.message).toContain(`names process ${process.ppid}`);
	await h.team.start('alpha', false);
	await h.team.start('alpha', false, 'unhibernate');
	expect(h.errors).toHaveLength(4);
	expect(h.errors[3]?.message).toContain('If it is another program, close that program');
	expect(h.launches).toEqual([]);
	// Once the lock can be checked and its session is over, the next post starts the teammate.
	start = 'after';
	await h.team.wakeMentions(await post());
	expect(h.launches).toEqual(['alpha']);
	expect(h.errors).toHaveLength(4);
	h.exit();
	await h.team.shutdown();
});

test('a teammate that really runs elsewhere is skipped without an error', async () => {
	start = 'before';
	await holdLock(process.pid);
	const h = harness();
	await h.team.wakeMentions(await post());
	expect(h.launches).toEqual([]);
	expect(h.errors).toEqual([]);
	const log = spyOn(console, 'log').mockImplementation(() => {});
	try {
		await alreadyRunning('Alpha', 'alpha');
		expect(log.mock.calls).toEqual([
			['Alpha is already running. Select the existing terminal tab or window.'],
		]);
	} finally {
		log.mockRestore();
	}
});

test.skipIf(process.platform !== 'win32')(
	'summon <name> and summon all say when the lock could not be checked',
	async () => {
		await holdLock(process.pid);
		await Bun.file(join(fixture.records, 'beta.json')).delete();
		// Without PowerShell on the path the start time can't be read, as on a machine that refuses it.
		const env = Object.fromEntries(
			Object.entries({ ...process.env, SUMMON_HOME: fixture.records }).filter(
				([key]) => key.toUpperCase() !== 'PATH',
			),
		);
		for (const args of [['alpha'], ['all']]) {
			const child = Bun.spawn({
				cmd: [process.execPath, resolve(import.meta.dir, '../src/cli.ts'), ...args],
				env: { ...env, PATH: dirname(process.execPath) },
				stdin: 'ignore',
				stdout: 'pipe',
				stderr: 'pipe',
				windowsHide: true,
			});
			const out = await new Response(child.stdout).text();
			expect([args, await child.exited, await new Response(child.stderr).text()]).toEqual([
				args,
				0,
				'',
			]);
			expect(out).toContain(`its session lock names process ${process.pid}`);
			expect(out).not.toContain('already running');
		}
	},
	30_000,
);
