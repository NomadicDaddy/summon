import { afterEach, beforeEach, expect, spyOn, test } from 'bun:test';
import { utimes, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import type { TeamEvent } from '../src/desktop/types.ts';
import type { WakeOutcome } from '../src/wake-delivery-store.ts';

import { initializeActivity } from '../src/agent-activity.ts';
import { checkpointHash } from '../src/checkpoint-package-model.ts';
import * as codexMail from '../src/codex-mail-delivery.ts';
import { codexNoticeGate } from '../src/codex-notice-gate.ts';
import { parseCodexRecoveryBinding } from '../src/codex-recovery-binding.ts';
import { codexPredecessorInput, retainCodexPredecessor } from '../src/codex-recovery-input.ts';
import { watchCodexRecoveryHold } from '../src/desktop/codex-exit-recovery.ts';
import { Team, type TerminalProcess } from '../src/desktop/team.ts';
import { setHibernation } from '../src/hibernation.ts';
import * as launchPhase from '../src/launch-phase.ts';
import { runtimePath } from '../src/mail-session.ts';
import { pendingMessages } from '../src/mailbox.ts';
import * as providers from '../src/providers.ts';
import * as rest from '../src/rest.ts';
import { localCursorPath } from '../src/room-cursor.ts';
import { runSession } from '../src/session.ts';
import { newRecord, rememberSession, saveAgent } from '../src/store.ts';
import { saveWakeOutcome } from '../src/wake-delivery-store.ts';
import * as windowsIntegrity from '../src/windows-integrity.ts';
import { mailHarness } from './fixtures/mail-harness.ts';

const thread = 'codex-thread-under-test';
const previousRoot = process.env.SUMMON_HOME;
let fixture: Awaited<ReturnType<typeof mailHarness>>;
beforeEach(async () => {
	fixture = await mailHarness();
	process.env.SUMMON_HOME = fixture.records;
	for (const slug of ['alpha', 'beta', 'jeb']) {
		const record = newRecord(slug, fixture.root, 'codex');
		rememberSession(record, thread);
		await saveAgent(slug, record);
	}
});
afterEach(async () => {
	if (previousRoot === undefined) delete process.env.SUMMON_HOME;
	else process.env.SUMMON_HOME = previousRoot;
	await fixture.dispose();
});

function harness(stopCode = 0) {
	const events: TeamEvent[] = [];
	const launches: { args: string[]; pid: number; exit: (code: number) => void }[] = [];
	const team = new Team(
		'bun',
		'cli.ts',
		(event) => events.push(event),
		(_file, args): TerminalProcess => {
			const pid = 10000 + launches.length;
			let end: (event: { exitCode: number }) => void = () => {};
			const exit = (code: number) => end({ exitCode: code });
			launches.push({ args, pid, exit });
			return {
				pid,
				onData: () => ({ dispose: () => {} }),
				onExit: (listener) => {
					end = listener;
					return { dispose: () => {} };
				},
				write: () => {},
				resize: () => {},
				kill: () => exit(stopCode),
			};
		},
		(pid) => {
			launches.find((launch) => launch.pid === pid)?.exit(stopCode);
			return Promise.resolve();
		},
	);
	return { team, launches, events };
}

test('clustered ambiguous console exits alert once and keep manual restart required', async () => {
	for (const manager of ['coordinator', 'lead']) {
		await saveAgent(manager, {
			...newRecord(manager, fixture.root, 'claude'),
			memberType: 'pm',
		});
	}
	const { team, launches, events } = harness();
	try {
		await team.start('alpha', false);
		await team.start('beta', false);
		await team.start('jeb', false);
		launches[0]?.exit(-1073741510);
		launches[0]?.exit(-1073741510);
		launches[1]?.exit(0xc000013a);
		launches[2]?.exit(-1073741510);
		await waitFor(async () => (await pendingMessages('coordinator')).length === 1);
		await waitFor(async () => (await pendingMessages('lead')).length === 1);
		const alerts = events.filter(
			(event) => event.type === 'error' && event.source === 'codex.exit.cluster',
		);
		expect(alerts).toHaveLength(1);
		const alert = alerts[0];
		expect(alert?.type === 'error' && alert.message).toContain('alpha, beta, jeb');
		expect(await pendingMessages('jeb')).toHaveLength(3);
		await team.start('alpha', false, 'mention');
		expect(launches).toHaveLength(3);
	} finally {
		await team.shutdown();
	}
});

test('a requested stop and a different exit code do not join the cluster', async () => {
	const { team, launches, events } = harness(-1073741510);
	try {
		await team.start('alpha', false);
		await team.start('beta', false);
		await team.start('jeb', false);
		await team.stop('alpha');
		launches[1]?.exit(-1073741510);
		launches[2]?.exit(1);
		await waitFor(async () => (await pendingMessages('jeb')).length === 2);
	} finally {
		await team.shutdown();
	}
	expect(
		events.filter((event) => event.type === 'error' && event.source === 'codex.exit.cluster'),
	).toHaveLength(0);
});

async function waitFor(check: () => boolean | Promise<boolean>): Promise<void> {
	const deadline = performance.now() + 3500;
	while (!(await check())) {
		if (performance.now() >= deadline)
			throw new Error('Timed out waiting for fixture evidence.');
		await Bun.sleep(20);
	}
}

async function observeExit(
	team: Team,
	slug: string,
	options: { code?: number; bind?: boolean; stale?: boolean; pid?: number } = {},
) {
	const session = team.sessions.get(slug);
	if (!session) throw new Error('No owned fixture.');
	const { nonce } = session.launch;
	if (options.stale) session.launch.since = new Date(Date.now() - 120000).toISOString();
	const { since } = session.launch;
	await initializeActivity(slug, nonce, 'codex');
	if (options.bind !== false)
		await writeFile(join(runtimePath(slug), `${nonce}.binding`), thread);
	const observedAt = options.stale ? Date.now() - 60_001 : Date.now();
	await writeFile(
		join(runtimePath(slug), `${nonce}.codex-child.json`),
		JSON.stringify({
			version: 1,
			nonce,
			runnerPid: options.pid ?? session.pty.pid,
			childPid: session.pty.pid + 100,
			startedAt: since,
			samples: [{ at: since, metadata: { state: 'missing' } }],
			omitted: 0,
			exit: {
				at: new Date(observedAt).toISOString(),
				code: options.code ?? 17,
				signal: null,
			},
		}),
	);
	return nonce;
}

test('recovers exactly once before readiness ages, then a manual launch starts a fresh episode', async () => {
	const { team, launches, events } = harness();
	try {
		await team.start('alpha', false);
		const firstNonce = await observeExit(team, 'alpha');
		launches[0]?.exit(17);
		launches[0]?.exit(17);
		await waitFor(() => launches.length === 2);
		const args = launches[1]?.args ?? [];
		const binding = parseCodexRecoveryBinding(args[args.indexOf('--codex-recovery') + 1] ?? '');
		expect(binding).toMatchObject({ fromNonce: firstNonce, thread });
		expect(args[args.indexOf('--launch-nonce') + 1]).not.toBe(firstNonce);
		await observeExit(team, 'alpha');
		launches[1]?.exit(17);
		await waitFor(async () => (await pendingMessages('jeb')).length === 2);
		expect(launches).toHaveLength(2);
		expect(
			events.some((event) => event.type === 'error' && event.message.includes('repeat exit')),
		).toBe(true);
		await team.start('alpha', false, 'mention');
		expect(launches).toHaveLength(2);
		await team.start('alpha', false);
		await observeExit(team, 'alpha');
		launches[2]?.exit(17);
		await waitFor(() => launches.length === 4);
		await waitFor(async () => (await pendingMessages('jeb')).length === 3);
	} finally {
		await team.shutdown();
	}
});

test('recovered launch can start a new episode after 15 minutes from exact readiness', async () => {
	const { team, launches } = harness();
	try {
		await team.start('alpha', false);
		await observeExit(team, 'alpha');
		launches[0]?.exit(17);
		await waitFor(() => launches.length === 2);
		const nonce = await observeExit(team, 'alpha');
		const ready = join(runtimePath('alpha'), `${nonce}.ready`);
		await writeFile(ready, nonce);
		const healthy = new Date(Date.now() - 901000);
		await utimes(ready, healthy, healthy);
		launches[1]?.exit(17);
		await waitFor(() => launches.length === 3);
		await waitFor(async () => (await pendingMessages('jeb')).length === 2);
	} finally {
		await team.shutdown();
	}
});

for (const outcome of [
	'no binding',
	'no child',
	'clean code',
	'foreign child',
	'ownership changed',
	'late',
	'dormant',
	'resting',
	'interrupted',
] as const) {
	test(`${outcome} reports the exit without spawning a replacement`, async () => {
		const { team, launches } = harness();
		try {
			await team.start('alpha', false);
			const nonce =
				outcome === 'no child'
					? undefined
					: await observeExit(team, 'alpha', {
							bind: outcome !== 'no binding',
							code: outcome === 'clean code' ? 0 : 17,
							stale: outcome === 'late',
							...(outcome === 'foreign child' ? { pid: 424242 } : {}),
						});
			if (outcome === 'dormant') await setHibernation('alpha', true);
			if (outcome === 'ownership changed')
				await initializeActivity('alpha', crypto.randomUUID(), 'codex');
			if (outcome === 'resting')
				await writeFile(
					join(runtimePath('alpha'), 'rest.json'),
					JSON.stringify({
						id: crypto.randomUUID(),
						mode: 'ready',
						board: '',
						through: 0,
						nonce,
						resume: true,
						reason: '',
					}),
				);
			if (outcome === 'interrupted') {
				await team.input('alpha', '\x03\x03');
				await observeExit(team, 'alpha');
			}
			launches[0]?.exit(outcome === 'clean code' ? 0 : 17);
			await waitFor(async () => (await pendingMessages('jeb')).length === 1);
			expect(launches).toHaveLength(1);
		} finally {
			await team.shutdown();
		}
	});
}

test('requested stop does not recover and concurrent unexpected exits retain separate evidence', async () => {
	const { team, launches } = harness();
	try {
		await team.start('alpha', false);
		await observeExit(team, 'alpha');
		await team.stop('alpha');
		expect(await pendingMessages('jeb')).toEqual([]);
		await team.start('alpha', false);
		await team.start('beta', false);
		await observeExit(team, 'alpha');
		await observeExit(team, 'beta');
		launches[1]?.exit(17);
		launches[2]?.exit(17);
		await waitFor(() => launches.length === 5);
		await waitFor(async () => (await pendingMessages('jeb')).length === 2);
		expect(
			new Set(launches.slice(3).map(({ args }) => args[args.indexOf('__session') + 1])),
		).toEqual(new Set(['alpha', 'beta']));
	} finally {
		await team.shutdown();
	}
});

test('recovered input waits for real coverage of earlier submitted and uncertain bounds', async () => {
	const owner = 'alpha';
	const ancestor = crypto.randomUUID();
	const predecessor = crypto.randomUUID();
	const unrelated = crypto.randomUUID();
	await retainCodexPredecessor(owner, predecessor, ancestor);
	const record = async (nonce: string, through: number, state: WakeOutcome['state']) => {
		const targets = [{ source: 'room' as const, key: 'local', through, ids: [] }];
		const at = new Date().toISOString();
		await saveWakeOutcome({
			version: 1,
			id: checkpointHash([owner, nonce, targets]),
			owner,
			nonce,
			stage: 'notification delivery',
			targets,
			state,
			attempts: 1,
			retryAt: 0,
			createdAt: at,
			updatedAt: at,
		});
	};
	await record(predecessor, 5, 'provider-submitted');
	await record(ancestor, 7, 'uncertain');
	await record(predecessor, 9, 'not-sent');
	await record(unrelated, 12, 'attempted');
	const covered = await codexPredecessorInput(owner, predecessor, Date.now() + 5000);
	const gate = codexNoticeGate(owner, crypto.randomUUID(), Date.now(), covered);
	expect(await gate.noticeAllowed()).toBe(false);
	expect(await gate.noticeHold(true)).toContain('previous launch read coverage');
	expect(await Bun.file(localCursorPath(owner)).exists()).toBe(false);
	const { team, events } = harness();
	await team.start(owner, false);
	const session = team.sessions.get(owner);
	if (!session) throw new Error('Missing owned launch.');
	const stopAlarm = watchCodexRecoveryHold(team, owner, session, predecessor, 0);
	try {
		await waitFor(() =>
			events.some(
				(event) =>
					event.type === 'error' &&
					event.source === 'codex.exit.input-hold' &&
					event.message.includes('room through 7'),
			),
		);
		expect(await covered()).toBe(false);
	} finally {
		stopAlarm();
		await team.shutdown();
	}
	await writeFile(localCursorPath(owner), '5');
	expect(await covered()).toBe(false);
	await writeFile(localCursorPath(owner), '7');
	expect(await covered()).toBe(true);
});

test('the reserved wrapper resumes the exact native binding and refuses a replaced binding', async () => {
	const { team } = harness();
	try {
		await team.start('alpha', false);
		const fromNonce = await observeExit(team, 'alpha');
		const raw = await fixture.read(`runtime/alpha/${fromNonce}.codex-child.json`);
		const prior = JSON.parse(raw) as { exit: { at: string } };
		const recovery = JSON.stringify({
			fromNonce,
			thread,
			expiresAt: Date.parse(prior.exit.at) + 60000,
		});
		const args = (nonce: string) => [
			'__session',
			'alpha',
			'--launch-nonce',
			nonce,
			'--codex-recovery',
			recovery,
		];
		const bindingFile = join(runtimePath('alpha'), `${fromNonce}.binding`);
		await writeFile(bindingFile, 'other-codex-thread');
		expect((await fixture.run(args(crypto.randomUUID()))).error).toContain(
			'previous launch binding changed',
		);
		expect(await Bun.file(fixture.capture).text()).toBe('');
		await writeFile(bindingFile, thread);
		const nextNonce = crypto.randomUUID();
		const recovered = await fixture.run(args(nextNonce));
		expect(recovered.code).toBe(0);
		expect(await fixture.read(`runtime/alpha/${nextNonce}.binding`)).toBe(thread);
		expect(await fixture.read(`runtime/alpha/${nextNonce}.codex-recovery-from`)).toBe(
			fromNonce,
		);
		const command = (await Bun.file(fixture.capture).text()).split('\n').filter(Boolean);
		expect(command).toHaveLength(1);
		expect(command[0]).toContain(thread);
		expect(command[0]).toContain('"resume"');
	} finally {
		await team.shutdown();
	}
}, 12000);

test('an operator Start waits for the automatic reservation it cancels', async () => {
	const { team, launches } = harness();
	await team.start('alpha', false);
	const fromNonce = await observeExit(team, 'alpha');
	const previous = team.sessions.get('alpha');
	if (!previous) throw new Error('Missing starting session.');
	previous.agent.status = 'exited';
	const reserved = Promise.withResolvers<undefined>();
	const release = Promise.withResolvers<undefined>();
	const held = spyOn(rest, 'readRest').mockImplementation(async () => {
		reserved.resolve(undefined);
		await release.promise;
		return undefined;
	});
	try {
		const recovery = team.start('alpha', false, 'codex-exit-recovery', {
			previous,
			binding: { fromNonce, thread, expiresAt: Date.now() + 60000 },
		});
		await reserved.promise;
		const manual = team.start('alpha', false);
		release.resolve(undefined);
		await Promise.all([recovery, manual]);
		expect(launches).toHaveLength(2);
		expect(launches[1]?.args).not.toContain('--codex-recovery');
	} finally {
		release.resolve(undefined);
		held.mockRestore();
		await team.shutdown();
	}
}, 10000);

test('refusing the final recovery binding check does not arm notices to the old thread', async () => {
	const { team } = harness();
	await team.start('alpha', false);
	const fromNonce = await observeExit(team, 'alpha');
	const prior = JSON.parse(await fixture.read(`runtime/alpha/${fromNonce}.codex-child.json`)) as {
		exit: { at: string };
	};
	const integrity = spyOn(windowsIntegrity, 'assertNonElevated').mockResolvedValue(undefined);
	const provider = spyOn(providers, 'providerCommand').mockReturnValue(['unused-codex-fixture']);
	const watcher = spyOn(codexMail, 'waitForCodexBinding').mockReturnValue(() =>
		Promise.resolve(),
	);
	const phase = spyOn(launchPhase, 'observeLaunch').mockImplementation(async () => {
		await writeFile(join(runtimePath('alpha'), `${fromNonce}.binding`), 'other-codex-thread');
		await Bun.sleep(550);
	});
	try {
		const result: unknown = await runSession('alpha', undefined, crypto.randomUUID(), {
			fromNonce,
			thread,
			expiresAt: Date.parse(prior.exit.at) + 60000,
		}).catch((error: unknown) => error);
		expect(result).toBeInstanceOf(Error);
		expect(String(result)).toContain('previous launch binding changed');
		expect(watcher).not.toHaveBeenCalled();
	} finally {
		integrity.mockRestore();
		provider.mockRestore();
		watcher.mockRestore();
		phase.mockRestore();
		await team.shutdown();
	}
}, 10000);
