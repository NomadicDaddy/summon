import { afterEach, beforeEach, expect, setSystemTime, test } from 'bun:test';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import type { ActivityLine } from '../src/activity-history.ts';

import {
	recordEnded,
	recordHibernation,
	recordRestEnded,
	recordResting,
	recordSilence,
	tidyActivityHistory,
} from '../src/activity-history.ts';
import { initializeActivity, readActivity, setOwnActivity } from '../src/agent-activity.ts';
import { startActivityTidy } from '../src/desktop/activity-loop.ts';
import { sessionTransitions } from '../src/desktop/session-transitions.ts';
import { sessionHeartbeat } from '../src/head-down-model.ts';
import { setHibernation } from '../src/hibernation.ts';
import { locked } from '../src/mail-files.ts';
import { readRuntimeFaults } from '../src/runtime-faults.ts';
import { acquireSessionLock } from '../src/session-lock.ts';
import { mailHarness } from './fixtures/mail-harness.ts';

const DAY = 24 * 60 * 60 * 1000;
const start = Date.parse('2026-12-25T12:00:00.000Z');
const FIRST = 'launch-1';
const NEXT = 'launch-2';

let fixture: Awaited<ReturnType<typeof mailHarness>>;
const previous = { home: process.env.SUMMON_HOME, nonce: process.env.SUMMON_NONCE };
beforeEach(async () => {
	fixture = await mailHarness();
	process.env.SUMMON_HOME = fixture.records;
	process.env.SUMMON_NONCE = FIRST;
	setSystemTime(start);
});
afterEach(async () => {
	setSystemTime();
	if (previous.home === undefined) delete process.env.SUMMON_HOME;
	else process.env.SUMMON_HOME = previous.home;
	if (previous.nonce === undefined) delete process.env.SUMMON_NONCE;
	else process.env.SUMMON_NONCE = previous.nonce;
	await fixture.dispose();
});

const after = (seconds: number): void => void setSystemTime(start + seconds * 1000);
const file = (name = 'alpha'): string =>
	join(fixture.records, 'runtime', name, 'activity-history.jsonl');
const lines = async (name = 'alpha'): Promise<ActivityLine[]> =>
	(await readFile(file(name), 'utf8'))
		.trimEnd()
		.split('\n')
		.map((line) => JSON.parse(line) as ActivityLine);
/** Each line as "seconds since the start, state, text". */
const story = async (name = 'alpha'): Promise<string[]> =>
	(await lines(name)).map(({ at, state, text }) =>
		[(Date.parse(at) - start) / 1000, state, ...(text === undefined ? [] : [text])].join(' '),
	);
const current = () => readActivity('alpha');
const seed = (entries: ActivityLine[], name = 'alpha', tail = ''): Promise<void> =>
	writeFile(file(name), entries.map((line) => `${JSON.stringify(line)}\n`).join('') + tail);
const line = (ms: number, state: ActivityLine['state'], text?: string): ActivityLine => ({
	at: new Date(ms).toISOString(),
	launch: FIRST,
	state,
	...(text === undefined ? {} : { text }),
});

test('a launch and each new status or text write one line, and a repeat writes none', async () => {
	await initializeActivity('alpha', FIRST);
	after(1);
	await setOwnActivity('alpha', 'busy', 'Reading');
	after(2);
	await setOwnActivity('alpha', 'busy', 'Reading');
	after(3);
	await setOwnActivity('alpha', 'busy', 'Writing');
	after(4);
	await setOwnActivity('alpha', 'needs-user', 'Your choice');
	after(5);
	await setOwnActivity('alpha', 'idle', 'Available');
	expect(await story()).toEqual([
		'0 ready',
		'1 busy Reading',
		'3 busy Writing',
		'4 needs-user Your choice',
		'5 ready',
	]);
	expect((await lines()).every((entry) => entry.launch === FIRST)).toBe(true);
});

test('a confirmed rest shows as resting without a ready line, also when confirmed twice', async () => {
	await initializeActivity('alpha', 'test-launch');
	setSystemTime();
	expect((await fixture.run(['--status', 'busy', 'Reading'], 'alpha')).code).toBe(0);
	expect((await fixture.run(['--rest', 'ready'], 'alpha')).code).toBe(0);
	expect((await fixture.run(['--rest', 'ready'], 'alpha')).code).toBe(0);
	expect((await lines()).map(({ state }) => state)).toEqual(['ready', 'busy', 'resting']);
	expect((await fixture.run(['--rest', 'cancel'], 'alpha')).code).toBe(0);
	expect((await lines()).at(-1)?.state).toBe('ready');
});

test('resting behind a raised hand stays needs-user', async () => {
	await initializeActivity('alpha', FIRST);
	await setOwnActivity('alpha', 'needs-user', 'Your choice');
	await recordResting('alpha', FIRST, true);
	await recordRestEnded('alpha', current);
	expect(await story()).toEqual(['0 ready', '0 needs-user Your choice']);
});

test('a rest that outlived its session cannot make a stopped seat look ready', async () => {
	await initializeActivity('alpha', FIRST);
	await recordResting('alpha', FIRST, false);
	after(5);
	await recordEnded('alpha', FIRST);
	after(9);
	await recordRestEnded('alpha', current);
	await recordResting('alpha', FIRST, false);
	expect(await story()).toEqual(['0 ready', '0 resting', '5 offline']);
});

test('the end of an old rest never writes the next launch’s status', async () => {
	await initializeActivity('alpha', FIRST);
	await recordResting('alpha', FIRST, false);
	after(5);
	await recordRestEnded('alpha', async () => {
		const activity = await current();
		return activity && { ...activity, nonce: NEXT };
	});
	expect(await story()).toEqual(['0 ready', '0 resting']);
});

test('an exit reported after the next launch does not end that launch', async () => {
	await initializeActivity('alpha', FIRST);
	after(5);
	await recordEnded('alpha', FIRST);
	after(6);
	await initializeActivity('alpha', NEXT);
	after(60);
	await recordEnded('alpha', FIRST);
	expect(await story()).toEqual(['0 ready', '5 offline', '6 ready']);
});

test('a stop from the window is written, and closing the window waits for it', async () => {
	await initializeActivity('alpha', FIRST);
	after(5);
	const history = sessionTransitions(new Date(start).toISOString(), () => undefined);
	void history.ended({
		agent: { slug: 'alpha', provider: 'claude' } as never,
		launch: { nonce: FIRST } as never,
		pty: { pid: 1 },
		stopRequested: true,
	});
	await history.flush();
	expect(await story()).toEqual(['0 ready', '5 offline']);
});

test('a hibernated seat is offline until the release, whatever else is written', async () => {
	const lock = await acquireSessionLock('alpha');
	await initializeActivity('alpha', FIRST);
	after(5);
	await setHibernation('alpha', true);
	after(6);
	await setOwnActivity('alpha', 'busy', 'Wrapping up');
	expect(await story()).toEqual(['0 ready', '5 offline Hibernated']);
	after(9);
	await setHibernation('alpha', false);
	expect((await story()).at(-1)).toBe('9 busy Wrapping up');
	after(10);
	await recordHibernation('alpha', current);
	expect(await story()).toHaveLength(3);
	await lock?.release();
});

test('a hibernated session that ends stays Hibernated, and is offline after the release', async () => {
	await initializeActivity('alpha', FIRST);
	after(5);
	await setHibernation('alpha', true);
	after(6);
	await recordEnded('alpha', FIRST);
	expect(await story()).toEqual(['0 ready', '5 offline Hibernated']);
	after(9);
	await setHibernation('alpha', false);
	expect((await story()).at(-1)).toBe('9 offline');
});

test('the next launch closes a crashed one at its last heartbeat', async () => {
	await initializeActivity('alpha', FIRST);
	after(20);
	await sessionHeartbeat('alpha', FIRST);
	after(30);
	await initializeActivity('alpha', NEXT);
	expect(await story()).toEqual(['0 ready', '20 unknown', '30 ready']);
});

test('a crash is never closed before its own line, nor by another launch’s heartbeat', async () => {
	await initializeActivity('alpha', FIRST);
	await sessionHeartbeat('alpha', FIRST);
	after(4);
	await setOwnActivity('alpha', 'busy', 'Reading');
	after(30);
	await initializeActivity('alpha', NEXT);
	expect(await story()).toEqual(['0 ready', '4 busy Reading', '4 unknown', '30 ready']);
	after(40);
	await initializeActivity('alpha', 'launch-3');
	expect((await story()).slice(-2)).toEqual(['30 unknown', '40 ready']);
});

test('the sweep closes a dead session and leaves a live one, however late its heartbeat', async () => {
	const lock = await acquireSessionLock('alpha');
	await initializeActivity('alpha', FIRST);
	await sessionHeartbeat('alpha', FIRST);
	after(3600);
	await tidyActivityHistory();
	expect(await story()).toEqual(['0 ready']);
	await writeFile(join(fixture.records, 'runtime/alpha/session.lock/owner.json'), 'no owner');
	await tidyActivityHistory();
	expect(await story()).toEqual(['0 ready']);
	await rm(join(fixture.records, 'runtime/alpha/session.lock'), { recursive: true });
	await lock?.release();
	await tidyActivityHistory();
	expect(await story()).toEqual(['0 ready', '0 unknown']);
});

test('a seat heard from just now is left for the next sweep, without a process check', async () => {
	await initializeActivity('alpha', FIRST);
	after(10);
	await sessionHeartbeat('alpha', FIRST);
	// No session lock is held, so a check would close the line at once.
	after(69);
	await tidyActivityHistory();
	expect(await story()).toEqual(['0 ready']);
	after(310);
	await tidyActivityHistory();
	expect(await story()).toEqual(['0 ready', '10 unknown']);
});

test('a launch between the check and the lock is not closed', async () => {
	await initializeActivity('alpha', FIRST);
	after(3600);
	let sweep: Promise<void> | undefined;
	const next = [line(start, 'ready'), { ...line(start + 3600_000, 'ready'), launch: NEXT }];
	await locked(`${file()}.lock`, async () => {
		sweep = tidyActivityHistory();
		await Bun.sleep(300);
		await seed(next);
	});
	await sweep;
	expect(await lines()).toEqual(next);
});

test('after a sleep the first heartbeat records the gap and restores a resting seat', async () => {
	await initializeActivity('alpha', FIRST);
	await recordResting('alpha', FIRST, false);
	after(10);
	await sessionHeartbeat('alpha', FIRST);
	after(70);
	await recordSilence('alpha', FIRST);
	expect(await story()).toEqual(['0 ready', '0 resting']);
	after(30_000);
	await recordSilence('alpha', FIRST);
	expect((await story()).slice(-2)).toEqual(['10 unknown', '30000 resting']);
});

test('a status set after a sleep records the gap, and the heartbeat after it adds nothing', async () => {
	await initializeActivity('alpha', FIRST);
	await setOwnActivity('alpha', 'busy', 'Reading');
	after(10);
	await sessionHeartbeat('alpha', FIRST);
	after(30_000);
	await setOwnActivity('alpha', 'busy', 'Reading');
	after(30_002);
	await recordSilence('alpha', FIRST);
	expect((await story()).slice(1)).toEqual([
		'0 busy Reading',
		'10 unknown',
		'30000 busy Reading',
	]);
});

test('lines leave after exactly 7 days, except the last one before them, without its text', async () => {
	const old = [
		line(start - 9 * DAY, 'busy', 'Older'),
		line(start - 8 * DAY, 'busy', 'Old'),
		line(start - 7 * DAY, 'needs-user', 'Just inside'),
		line(start - DAY, 'offline'),
	];
	await seed(old);
	await tidyActivityHistory();
	expect(await lines()).toEqual([
		line(start - 8 * DAY, 'busy'),
		line(start - 7 * DAY, 'needs-user', 'Just inside'),
		line(start - DAY, 'offline'),
	]);
	setSystemTime(start + 1);
	await tidyActivityHistory();
	expect(await readFile(file(), 'utf8')).not.toContain('Just inside');
});

test('another seat’s sweep prunes a seat that never writes again', async () => {
	await seed([line(start - 20 * DAY, 'busy', 'Secret'), line(start - 19 * DAY, 'offline')]);
	await tidyActivityHistory();
	expect(await lines()).toEqual([line(start - 19 * DAY, 'offline')]);
});

test('an open window deletes on time without a launch, a write or a restart', async () => {
	await seed([line(start - 7 * DAY + 1000, 'busy', 'Secret'), line(start - DAY, 'offline')]);
	const stop = startActivityTidy(() => false, 20);
	await Bun.sleep(100);
	expect(await readFile(file(), 'utf8')).toContain('Secret');
	after(3600);
	const deadline = performance.now() + 5000;
	while ((await readFile(file(), 'utf8')).includes('Secret') && performance.now() < deadline)
		await Bun.sleep(20);
	stop();
	expect(await readFile(file(), 'utf8')).not.toContain('Secret');
	expect(await lines()).toHaveLength(2);
	await Bun.sleep(100);
});

test('a line cut off by a crash is dropped by the next write', async () => {
	await seed([line(start - 1000, 'ready')], 'alpha', '{"at":"2026-12-25T1');
	await setOwnActivityAs(FIRST, 'busy', 'Reading');
	expect(await story()).toEqual(['-1 ready', '0 busy Reading']);
});

test('a history that cannot be written stops no status, launch, rest or stop', async () => {
	await mkdir(file());
	await initializeActivity('alpha', FIRST);
	await setOwnActivity('alpha', 'busy', 'Reading');
	expect((await readActivity('alpha'))?.workingOn).toBe('Reading');
	await recordResting('alpha', FIRST, false);
	await recordEnded('alpha', FIRST);
	await setHibernation('alpha', true);
	await tidyActivityHistory();
	const faults = await readRuntimeFaults({ limit: 20 });
	expect(JSON.stringify(faults)).toContain('Activity history of alpha');
});

/** A status in a launch whose activity file this test did not write through a launch. */
async function setOwnActivityAs(nonce: string, state: 'busy', text: string): Promise<void> {
	const path = join(fixture.records, 'runtime', 'alpha', 'activity.json');
	const activity = JSON.parse(await readFile(path, 'utf8')) as Record<string, unknown>;
	await writeFile(path, JSON.stringify({ ...activity, nonce }));
	await setOwnActivity('alpha', state, text);
}
