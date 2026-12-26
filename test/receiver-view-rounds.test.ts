import type { BrowserWindow } from 'electron';

import { afterEach, beforeEach, expect, test } from 'bun:test';
import { stat } from 'node:fs/promises';
import { join } from 'node:path';

import { trackOperatorView } from '../src/desktop/operator-view.ts';
import { locked } from '../src/mail-files.ts';
import { runtimePath } from '../src/mail-session.ts';
import { startMailWatcher } from '../src/mail-watcher.ts';
import { operatorViewing, saveOperatorView } from '../src/operator-view.ts';
import { receiverWatchSources } from '../src/receiver-watch-sources.ts';
import { teamWindowRuntime } from '../src/team-startup.ts';
import { recoverWakeError, retainWakeError, wakeErrors } from '../src/wake-errors.ts';
import { mailHarness } from './fixtures/mail-harness.ts';

// What an idle team's receivers do while the window reports whom the operator is looking at.

let fixture: Awaited<ReturnType<typeof mailHarness>>;
const original = process.env.SUMMON_HOME;
beforeEach(async () => {
	fixture = await mailHarness();
	process.env.SUMMON_HOME = fixture.records;
});
afterEach(async () => {
	if (original === undefined) delete process.env.SUMMON_HOME;
	else process.env.SUMMON_HOME = original;
	await fixture.dispose();
});

test('renewing the view of another seat starts no round, and leaving its own starts one', async () => {
	// A round asks for a hold only while the seat isn't viewed, so rounds count only then.
	let rounds = 0;
	const stop = await startMailWatcher('alpha', 'fixture-rounds', () => Promise.resolve(), {
		noticeHold: () => {
			rounds++;
			return Promise.resolve(undefined);
		},
	});
	const during = async (names: string[]): Promise<number> => {
		const before = rounds;
		for (const name of names) {
			await saveOperatorView(name);
			await Bun.sleep(200);
		}
		return rounds - before;
	};
	try {
		await Bun.sleep(700);
		await during(['beta']);
		expect(await during(['beta', 'beta', 'beta', 'beta', 'beta', 'beta'])).toBe(0);
		await during(['alpha', 'alpha']);
		expect(await during(['beta'])).toBeGreaterThan(0);
		expect(await during(['beta', 'beta', 'beta'])).toBe(0);
	} finally {
		await stop();
	}
}, 15_000);

test('a change of the view concerns a seat only when its own answer changes', async () => {
	const concerns = (await receiverWatchSources('alpha')).find((source) => source.concerns);
	const after = async (name: string) => {
		await saveOperatorView(name);
		return concerns?.concerns?.();
	};
	expect(await after('beta')).toBe(true);
	expect(await after('beta')).toBe(false);
	expect(await after('')).toBe(false);
	expect(await after('alpha')).toBe(true);
	expect(await after('alpha')).toBe(false);
	expect(await after('beta')).toBe(true);
});

test('the window renews the view of a seat, and writes an empty view only once', async () => {
	const window = {
		isDestroyed: () => false,
		isFocused: () => true,
		isMinimized: () => false,
		on: (event: string, listener: () => void) => {
			if (event === 'closed') close = listener;
		},
	} as unknown as BrowserWindow;
	let close = (): void => undefined;
	const failures: unknown[] = [];
	const view = trackOperatorView(
		window,
		() => 'alpha',
		() => true,
		(error) => failures.push(error),
	);
	const written = async () => (await stat(teamWindowRuntime('operator-view.json'))).ino;
	try {
		await view.set(true);
		expect(await operatorViewing('alpha')).toBe(true);
		const held = await written();
		await view.set(true);
		expect(await written()).not.toBe(held);

		await view.set(false);
		expect(await operatorViewing('alpha')).toBe(false);
		const empty = await written();
		await view.set(false);
		await view.set(false);
		expect(await written()).toBe(empty);

		await view.set(true);
		expect(await operatorViewing('alpha')).toBe(true);
	} finally {
		close();
	}
	expect(failures).toEqual([]);
});

test('with nothing to recover the error index is read without its lock', async () => {
	const lock = join(runtimePath('alpha'), 'wake-errors.json.lock');
	await locked(lock, () => recoverWakeError('alpha', 'room inventory'));
	await retainWakeError('alpha', 'room inventory', new Error('unreadable'));

	let recovered = false;
	let waiting: Promise<void> | undefined;
	await locked(lock, async () => {
		waiting = recoverWakeError('alpha', 'room inventory').then(() => {
			recovered = true;
		});
		await Bun.sleep(150);
		expect(recovered).toBe(false);
	});
	await waiting;
	expect((await wakeErrors('alpha'))[0]?.recoveredAt).toBeDefined();
	await locked(lock, () => recoverWakeError('alpha', 'room inventory'));
}, 15_000);
