import { afterEach, beforeEach, expect, mock, test } from 'bun:test';
import { mkdir, utimes, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import type { CodexTurnPhase } from '../src/codex-turn-rpc.ts';

import { initializeActivity } from '../src/agent-activity.ts';
import { LONG_TURN_LIMIT, TURN_QUIET_MS } from '../src/codex-turn-log.ts';
import { header, recordRead } from '../src/mail-read.ts';
import { deliveryStatus, markReady, runtimePath, saveDelivery } from '../src/mail-session.ts';
import { sendMessage } from '../src/mailbox.ts';
import { MODEL_READ_LIMIT } from '../src/provider-model-snapshots.ts';
import { turnLine } from './fixtures/codex-turn-lines.ts';
import { mailHarness } from './fixtures/mail-harness.ts';

/** 'unknown' is a computer where no Codex daemon runs. */
let daemon: CodexTurnPhase = 'unknown';
await mock.module('../src/codex-turn-rpc.ts', () => ({
	readCodexThreadStatuses: (threads: readonly string[]) =>
		Promise.resolve(new Map(threads.map((thread) => [thread, daemon]))),
}));
await mock.module('../src/codex-compaction-history.ts', () => ({
	codexCompactionReader: () => () => Promise.resolve(true),
}));
const { waitForCodexBinding } = await import('../src/codex-mail-delivery.ts');
const { codexNoticeGate } = await import('../src/codex-notice-gate.ts');
const { codexTurn } = await import('../src/codex-turn.ts');

const NONCE = 'test-launch';
const realSpawn = Bun.spawn;
const saved = Object.fromEntries(
	['SUMMON_HOME', 'SUMMON_AGENT', 'SUMMON_NONCE', 'CODEX_HOME', 'PATH'].map((key) => [
		key,
		process.env[key],
	]),
);
let fixture: Awaited<ReturnType<typeof mailHarness>>;
let now = 0;
let launchedAt = 0;
let stop: (() => Promise<void>) | undefined;
let queued: string[] = [];

const ago = (seconds: number): string => new Date(now - seconds * 1000).toISOString();
const started = (seconds: number): string => turnLine('task_started', ago(seconds));
const finished = (seconds: number): string => turnLine('task_complete', ago(seconds));
const aborted = (seconds: number): string => turnLine('turn_aborted', ago(seconds));
const work = (seconds: number, text = ''): string =>
	JSON.stringify({ timestamp: ago(seconds), type: 'response_item', payload: { text } });

beforeEach(async () => {
	fixture = await mailHarness();
	now = Date.now();
	launchedAt = now - 3600 * 1000;
	daemon = 'unknown';
	queued = [];
	const bin = join(fixture.root, 'bin');
	await mkdir(bin);
	await writeFile(join(bin, process.platform === 'win32' ? 'codex.exe' : 'codex'), '', {
		mode: 0o700,
	});
	Object.assign(process.env, {
		SUMMON_HOME: fixture.records,
		SUMMON_AGENT: 'alpha',
		SUMMON_NONCE: NONCE,
		CODEX_HOME: join(fixture.root, 'codex'),
		PATH: bin,
	});
	await mkdir(join(fixture.root, 'codex/sessions/2026'), { recursive: true });
	await initializeActivity('alpha', NONCE, 'codex');
	const binding = join(runtimePath('alpha'), `${NONCE}.binding`);
	await writeFile(binding, 'own-thread');
	// Launched an hour ago and bound five seconds later, when the first turn was already running.
	await utimes(binding, now / 1000 - 3595, now / 1000 - 3595);
	Bun.spawn = ((options: { cmd: string[] }) => {
		queued.push(options.cmd.at(-1) ?? '');
		return { exited: Promise.resolve(0), stderr: new Response('').body };
	}) as unknown as typeof Bun.spawn;
});
afterEach(async () => {
	await stop?.();
	stop = undefined;
	Bun.spawn = realSpawn;
	for (const [key, value] of Object.entries(saved))
		if (value === undefined) Reflect.deleteProperty(process.env, key);
		else process.env[key] = value;
	await fixture.dispose();
});
const log = (lines: string[], thread = 'own-thread'): Promise<void> =>
	writeFile(
		join(fixture.root, `codex/sessions/2026/rollout-${thread}.jsonl`),
		lines.map((line) => `${line}\n`).join(''),
	);
const allowed = (): Promise<boolean> => codexNoticeGate('alpha', NONCE, launchedAt).noticeAllowed();

const long = 'x'.repeat(300 * 1024);
const huge = 'x'.repeat(MODEL_READ_LIMIT);
const endless = 'x'.repeat(LONG_TURN_LIMIT);
const quiet = TURN_QUIET_MS / 1000;
const logs: [string, () => string[], boolean][] = [
	['a running turn', () => [started(90), finished(60), started(30), work(5)], false],
	['a turn whose newest entry is long', () => [started(60), work(5, long)], false],
	['a turn that has written a lot', () => [started(60), work(20, huge), work(5)], false],
	['a turn whose newest entry is huge', () => [started(60), work(5, huge)], false],
	['a huge entry after a finished turn', () => [started(60), finished(30), work(5, huge)], true],
	['a turn whose start is out of reach', () => [started(60), work(20, endless), work(5)], true],
	['a turn whose newest entry is out of reach', () => [started(60), work(5, endless)], true],
	['long entries after a finished turn', () => [started(60), finished(30), work(5, long)], true],
	['endless ones after it', () => [started(60), finished(30), work(20, endless), work(5)], true],
	['a turn almost quiet for too long', () => [started(900), work(quiet - 30)], false],
	['a turn that has been quiet for too long', () => [started(900), work(quiet + 1)], true],
	['an interrupted turn', () => [started(30), work(6), aborted(5)], true],
	['a turn after an interrupted one', () => [started(60), aborted(30), started(5)], false],
	['a finished turn', () => [started(30), finished(5)], true],
	['a finished turn with settings after it', () => [started(30), finished(5), work(4)], true],
	['the first turn, begun before the binding', () => [started(3598), work(5)], false],
	['a turn from before this launch', () => [started(3700), work(5)], true],
	['a session without a turn', () => [work(5)], true],
	['an empty log', () => [], true],
];
test.each(logs)('without a daemon, %s: notices go out or wait', async (_, lines, expected) => {
	await log(lines());
	expect(await allowed()).toBe(expected);
});

test('a missing log and the log of another thread hold nothing', async () => {
	expect(await allowed()).toBe(true);
	await log([started(30)], 'other-thread');
	expect(await allowed()).toBe(true);
});

test('the daemon comes first, and for everything but notices a running log stays unknown', async () => {
	await log([started(30)]);
	expect(await codexTurn('alpha', NONCE)).toBe('unknown');
	daemon = 'idle';
	expect(await allowed()).toBe(true);
	await log([started(30), finished(5)]);
	daemon = 'busy';
	expect(await allowed()).toBe(false);
});

test('the end of a held turn is reported once, and again only after another held turn', async () => {
	const gate = codexNoticeGate('alpha', NONCE, launchedAt);
	for (const end of [finished, aborted]) {
		await log([started(30)]);
		expect(await gate.noticeAllowed()).toBe(false);
		expect(await gate.holdEnded()).toBe(false);
		await log([started(30), end(5)]);
		expect(await gate.holdEnded()).toBe(true);
		expect(await gate.holdEnded()).toBe(false);
	}
});

async function until(check: () => boolean | Promise<boolean>): Promise<void> {
	// Well below the ten seconds after which the receiver would look again by itself.
	for (const end = Date.now() + 6000; Date.now() < end; await Bun.sleep(25))
		if (await check()) return;
	throw new Error('It never happened.');
}

test('mail read during a turn is never announced, and other mail comes right after the turn', async () => {
	await saveDelivery('alpha', {
		nonce: NONCE,
		pid: process.pid,
		state: 'unconfirmed',
		reason: '',
		thread: 'own-thread',
	});
	await markReady('alpha', NONCE);
	await log([started(30), work(1)]);
	const read = await sendMessage('alpha', 'alpha', 'Read during the turn.');
	stop = waitForCodexBinding('alpha', NONCE, launchedAt);
	const held = async () => (await deliveryStatus('alpha', NONCE)).reason.includes('Codex');
	await until(held);
	await recordRead('alpha', await header('alpha', read));
	await sendMessage('alpha', 'alpha', 'Not read during the turn.');
	await Bun.sleep(500);
	expect(queued).toEqual([]);
	await log([started(30), work(1), finished(0)]);
	await until(() => queued.length > 0);
	expect(queued).toHaveLength(1);
	expect(queued[0]).toContain('1 new mailbox event');
});
