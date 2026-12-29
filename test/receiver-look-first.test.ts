// A receiver pass looks before it locks: nothing to do takes no lock, something to do goes on under
// it, and a change between the look and the lock is found there.
import { afterEach, beforeEach, expect, mock, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { readFile, unlink, writeFile } from 'node:fs/promises';
import { basename, join } from 'node:path';

import { NotificationNotSentError } from '../src/notification-delivery.ts';
import { mailHarness } from './fixtures/mail-harness.ts';

const real = { ...(await import('../src/mail-files.ts')) };
let locks: string[] = [];
let writes: string[] = [];
/** Runs once, just before the next lock is taken: after the look, and before what the lock guards. */
let beforeLock: (() => Promise<void>) | undefined;
await mock.module('../src/mail-files.ts', () => ({
	...real,
	locked: async <T>(path: string, operation: () => Promise<T>, attempts?: number): Promise<T> => {
		locks.push(basename(path));
		const change = beforeLock;
		beforeLock = undefined;
		await change?.();
		return real.locked(path, operation, attempts);
	},
	atomicWrite: (path: string, text: string) => {
		writes.push(basename(path));
		return real.atomicWrite(path, text);
	},
}));
const { initializeActivity } = await import('../src/agent-activity.ts');
const { saveHeadDown, sessionHeartbeat } = await import('../src/head-down-model.ts');
const { deliverHeadDownResponse } = await import('../src/head-down-response.ts');
const { deliverHibernationControl, setHibernation } = await import('../src/hibernation.ts');
const { recoverResponseFailure, responseFailure, retainResponseFailure } =
	await import('../src/response-watchdog-errors.ts');
const { responsePackageProgress } = await import('../src/response-watchdog-progress.ts');
const { dismissResponseEpisode, responseStatus } =
	await import('../src/response-watchdog-store.ts');
const { evaluateResponseWatchdog } = await import('../src/response-watchdog.ts');
const { sendMessage } = await import('../src/mailbox.ts');
const { createWakeCoordinator } = await import('../src/wake-coordinator.ts');
const { saveWakeDecision } = await import('../src/wake-decision.ts');

const NONCE = 'test-launch';
const yes = (): Promise<boolean> => Promise.resolve(true);
let fixture: Awaited<ReturnType<typeof mailHarness>>;
let sent: string[];
const send = (text: string): Promise<void> => {
	sent.push(text);
	return Promise.resolve();
};
const runtime = (file: string): string => join(fixture.records, 'runtime/alpha', file);
const previous = process.env.SUMMON_HOME;
beforeEach(async () => {
	fixture = await mailHarness();
	process.env.SUMMON_HOME = fixture.records;
	await initializeActivity('alpha', NONCE);
	await sessionHeartbeat('alpha', NONCE);
	sent = [];
	beforeLock = undefined;
	fresh();
});
afterEach(async () => {
	if (previous === undefined) Reflect.deleteProperty(process.env, 'SUMMON_HOME');
	else process.env.SUMMON_HOME = previous;
	await fixture.dispose();
});
function fresh(): void {
	locks = [];
	writes = [];
}
async function approved(): Promise<string> {
	const id = randomUUID();
	await saveHeadDown('alpha', {
		id,
		nonce: NONCE,
		phase: 'active',
		goal: 'Fixture goal',
		completion: 'Fixture done',
		questionId: 1,
		approvedBy: 'operator',
		decision: 'approved',
	});
	return id;
}

test('a whole pass with nothing to do takes no lock and writes nothing', async () => {
	const tick = createWakeCoordinator('alpha', NONCE, send, () => true, yes, {
		noticeAllowed: yes,
	});
	for (let pass = 0; pass < 3; pass++) await tick();
	sent = [];
	fresh();
	for (let pass = 0; pass < 3; pass++) await tick();
	expect({ locks, writes, sent }).toEqual({ locks: [], writes: [], sent: [] });
	// New work after quiet passes is delivered by the very next one, and only once.
	await sendMessage('beta', 'alpha', 'New work');
	await tick();
	await tick();
	expect(sent).toHaveLength(1);
	expect(sent[0]).toContain('new mailbox event');
});

test('a hibernation set after the look is delivered under the lock, once', async () => {
	await setHibernation('alpha', true);
	fresh();
	expect(await deliverHibernationControl('alpha', NONCE, send)).toBe(true);
	expect(sent).toHaveLength(1);
	fresh();
	// Settled: still held back, without a lock and without a second message.
	expect(await deliverHibernationControl('alpha', NONCE, send)).toBe(true);
	expect({ locks, count: sent.length }).toEqual({ locks: [], count: 1 });
	await setHibernation('alpha', false);
	// Hibernated again between the look and the lock: the release that was owed is not sent.
	beforeLock = () => setHibernation('alpha', true);
	expect(await deliverHibernationControl('alpha', NONCE, send)).toBe(true);
	expect(sent.filter((text) => text.includes('has unhibernated'))).toEqual([]);
});

test('while a control is being sent, or its lock is held, nobody goes by the look', async () => {
	await setHibernation('alpha', true);
	await deliverHibernationControl('alpha', NONCE, send);
	await setHibernation('alpha', false);
	let second: Promise<boolean> | undefined;
	let settled = false;
	const first = deliverHibernationControl('alpha', NONCE, async () => {
		// Both markers already name the release, but it isn't out, and in fact it fails.
		second = deliverHibernationControl('alpha', NONCE, send).finally(() => {
			settled = true;
		});
		await Bun.sleep(60);
		expect(settled).toBe(false);
		throw new NotificationNotSentError('not submitted');
	}).catch((error: unknown) => error);
	expect(await first).toBeInstanceOf(NotificationNotSentError);
	expect(await second).toBe(false);
	expect(sent.at(-1)).toContain('has unhibernated');
});

test('a head-down answer is looked for without a lock and sent once under it', async () => {
	const deliver = () => deliverHeadDownResponse('alpha', NONCE, send, yes);
	expect(await deliver()).toBe(false);
	expect(locks).toEqual([]);
	const id = await approved();
	expect(await deliver()).toBe(true);
	expect(sent).toHaveLength(1);
	expect(sent[0]).toContain(id);
	fresh();
	expect(await deliver()).toBe(false);
	expect({ locks, count: sent.length }).toEqual({ locks: [], count: 1 });
	// Another receiver answered between the look and the lock.
	const next = await approved();
	beforeLock = () => writeFile(runtime(`${NONCE}.head-down-response`), `${next}:active`);
	expect(await deliver()).toBe(false);
	expect(sent).toHaveLength(1);
});

test('the watchdog writes only what changed, and a dismissal in between is kept', async () => {
	const evaluate = () => evaluateResponseWatchdog('alpha', NONCE);
	await evaluate();
	fresh();
	await evaluate();
	expect({ locks, writes }).toEqual({ locks: [], writes: [] });
	await sendMessage('beta', 'alpha', 'Waiting work');
	const id = (await responseStatus('alpha', NONCE))?.id ?? '';
	fresh();
	beforeLock = () => dismissResponseEpisode('alpha', NONCE, id);
	await evaluate();
	expect(locks).toContain('response-watchdog.json.lock');
	const status = await responseStatus('alpha', NONCE);
	expect(status?.expectations.length).toBeGreaterThan(0);
	expect(status?.dismissed).toBe(status?.id === id);
});

test('a retained failure is recovered under the lock, a damaged one is not passed over', async () => {
	await recoverResponseFailure('alpha');
	expect(locks).toEqual([]);
	await retainResponseFailure('alpha');
	fresh();
	await recoverResponseFailure('alpha');
	expect(locks).toEqual(['response-watchdog-errors.json.lock']);
	expect((await responseFailure('alpha'))?.recoveredAt).toBeDefined();
	fresh();
	await recoverResponseFailure('alpha');
	expect(locks).toEqual([]);
	await writeFile(runtime('response-watchdog-errors.json'), 'damaged');
	const refused: unknown = await recoverResponseFailure('alpha').catch((error: unknown) => error);
	expect(String(refused)).toContain('diagnostic unavailable');
	expect(locks).toEqual(['response-watchdog-errors.json.lock']);
});

test('a checkpoint in progress is waited for before its package is judged', async () => {
	await responsePackageProgress('alpha');
	expect(locks).toEqual([]);
	const lock = runtime('checkpoint.json.lock');
	await writeFile(lock, JSON.stringify({ pid: process.pid, nonce: randomUUID() }));
	let done = false;
	const waiting = responsePackageProgress('alpha').then(() => {
		done = true;
	});
	await Bun.sleep(80);
	expect(done).toBe(false);
	await unlink(lock);
	await waiting;
	expect(locks).toEqual(['checkpoint.json.lock']);
});

test('the count of an unchanged decision holds every check when another one follows', async () => {
	const save = (result: string, at: number) =>
		saveWakeDecision('alpha', NONCE, { stage: 'delivery', result }, at);
	for (const at of [1000, 2000, 3000]) await save('no eligible input', at);
	await save('submitted', 4000);
	const saved = JSON.parse(await readFile(runtime('wake-decisions.json'), 'utf8')) as {
		records: { count: number }[];
	};
	expect(saved.records.map(({ count }) => count)).toEqual([3, 1]);
	expect(writes).toEqual(['wake-decisions.json', 'wake-decisions.json']);
});

test('a look counts only when nobody held the lock before or after it, and it did not fail', async () => {
	const lock = runtime('look.lock');
	const hold = () => writeFile(lock, 'held');
	const look = real.lookUnlocked;
	expect(await look(lock, () => Promise.resolve(undefined))).toEqual({ value: undefined });
	expect(await look(lock, () => Promise.reject(new Error('damaged')))).toBeUndefined();
	const during = await look(lock, async () => {
		await hold();
		return 'half written';
	});
	expect(during).toBeUndefined();
	let read = false;
	const before = await look(lock, () => {
		read = true;
		return Promise.resolve('unused');
	});
	expect({ before, read }).toEqual({ before: undefined, read: false });
	expect(await readFile(lock, 'utf8')).toBe('held');
});
