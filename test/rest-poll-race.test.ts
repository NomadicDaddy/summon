import { afterEach, beforeEach, expect, spyOn, test } from 'bun:test';
import * as fs from 'node:fs/promises';
import { join } from 'node:path';

import { initializeActivity } from '../src/agent-activity.ts';
import { locked } from '../src/mail-files.ts';
import { readRest, refreshRest, restSuppressed } from '../src/rest.ts';
import { mailHarness } from './fixtures/mail-harness.ts';

let fixture: Awaited<ReturnType<typeof mailHarness>>;
const previous = process.env.SUMMON_HOME;
beforeEach(async () => {
	fixture = await mailHarness();
	process.env.SUMMON_HOME = fixture.records;
	await initializeActivity('alpha', 'test-launch');
});
afterEach(async () => {
	if (previous === undefined) delete process.env.SUMMON_HOME;
	else process.env.SUMMON_HOME = previous;
	await fixture.dispose();
});

test('a confirmation completed during the lock probe is read before taking the inactive shortcut', async () => {
	expect((await fixture.run(['--rest', 'ready'], 'alpha')).code).toBe(0);
	const ready = await readRest('alpha');
	expect(ready?.mode).toBe('ready');
	expect((await fixture.run(['--rest', 'cancel'], 'alpha')).code).toBe(0);
	const path = join(fixture.records, 'runtime/alpha/rest.json');
	const originalRead = fs.readFile;
	let advanced = false;
	const reads = spyOn(fs, 'readFile').mockImplementation(
		new Proxy(originalRead, {
			async apply(target, receiver: unknown, args: unknown[]) {
				try {
					const result: unknown = Reflect.apply(target, receiver, args);
					return await result;
				} finally {
					if (!advanced && String(args[0]) === `${path}.lock`) {
						advanced = true;
						await locked(`${path}.lock`, () =>
							fs.writeFile(path, JSON.stringify(ready)),
						);
					}
				}
			},
		}),
	);
	try {
		expect((await refreshRest('alpha'))?.mode).toBe('ready');
		expect(advanced).toBe(true);
		expect(await restSuppressed('alpha')).toBe(true);
	} finally {
		reads.mockRestore();
	}
});

test('a confirmation that starts after the look at the lock holds the notice back', async () => {
	expect((await fixture.run(['--rest', 'ready'], 'alpha')).code).toBe(0);
	const ready = JSON.stringify(await readRest('alpha'));
	const path = join(fixture.records, 'runtime/alpha/rest.json');
	await fs.unlink(path);
	const originalRead = fs.readFile;
	let confirmed = false;
	const reads = spyOn(fs, 'readFile').mockImplementation(
		new Proxy(originalRead, {
			async apply(target, receiver: unknown, args: unknown[]) {
				if (!confirmed && String(args[0]) === path) {
					confirmed = true;
					await locked(`${path}.lock`, () => fs.writeFile(path, ready));
				}
				const result: unknown = Reflect.apply(target, receiver, args);
				return await result;
			},
		}),
	);
	try {
		expect(await restSuppressed('alpha')).toBe(true);
		expect(confirmed).toBe(true);
	} finally {
		reads.mockRestore();
	}
});

test('a confirmation that starts between the two looks and is still under way holds the notice back', async () => {
	expect((await fixture.run(['--rest', 'ready'], 'alpha')).code).toBe(0);
	const path = join(fixture.records, 'runtime/alpha/rest.json');
	const ready = JSON.stringify(await readRest('alpha'));
	await fs.unlink(path);
	const originalRead = fs.readFile;
	const holding = Promise.withResolvers<undefined>();
	let confirmation: Promise<void> | undefined;
	const reads = spyOn(fs, 'readFile').mockImplementation(
		new Proxy(originalRead, {
			async apply(target, receiver: unknown, args: unknown[]) {
				// The reader gets the old state while the confirmation holds the lock and hasn't saved.
				if (!confirmation && String(args[0]) === path) {
					confirmation = locked(`${path}.lock`, async () => {
						holding.resolve(undefined);
						await Bun.sleep(100);
						await fs.writeFile(path, ready);
					});
					await holding.promise;
				}
				const result: unknown = Reflect.apply(target, receiver, args);
				return await result;
			},
		}),
	);
	try {
		expect(await restSuppressed('alpha')).toBe(true);
	} finally {
		reads.mockRestore();
		await confirmation;
	}
});

test.each(['rest.json.lock', 'rest.json'])(
	'a read of %s that Windows denies for a moment takes the locked path',
	async (file) => {
		const path = join(fixture.records, 'runtime/alpha', file);
		const originalRead = fs.readFile;
		let denied = false;
		const reads = spyOn(fs, 'readFile').mockImplementation(
			new Proxy(originalRead, {
				async apply(target, receiver: unknown, args: unknown[]) {
					if (!denied && String(args[0]) === path) {
						denied = true;
						throw Object.assign(new Error('Fixture handle closing'), { code: 'EPERM' });
					}
					const result: unknown = Reflect.apply(target, receiver, args);
					return await result;
				},
			}),
		);
		const links = spyOn(fs, 'link');
		try {
			expect(await restSuppressed('alpha')).toBe(false);
			expect(denied).toBe(true);
			expect(links).toHaveBeenCalled();
		} finally {
			reads.mockRestore();
			links.mockRestore();
		}
	},
);

test('a teammate who is not resting is asked without a lock', async () => {
	const links = spyOn(fs, 'link');
	try {
		expect(await restSuppressed('alpha')).toBe(false);
		expect((await fixture.run(['--rest', 'ready'], 'alpha')).code).toBe(0);
		expect((await fixture.run(['--rest', 'cancel'], 'alpha')).code).toBe(0);
		expect(await restSuppressed('alpha')).toBe(false);
		expect(links).not.toHaveBeenCalled();
	} finally {
		links.mockRestore();
	}
});

test('a first confirmation under way holds the notice back until it is done', async () => {
	const path = join(fixture.records, 'runtime/alpha/rest.json');
	expect((await fixture.run(['--rest', 'ready'], 'alpha')).code).toBe(0);
	const ready = JSON.stringify(await readRest('alpha'));
	await fs.unlink(path);
	let asked: Promise<boolean> | undefined;
	await locked(`${path}.lock`, async () => {
		asked = restSuppressed('alpha');
		await Bun.sleep(100);
		await fs.writeFile(path, ready);
	});
	expect(await asked).toBe(true);
});

test('a lock left by a program that ended does not hold the notice back', async () => {
	const lock = join(fixture.records, 'runtime/alpha/rest.json.lock');
	const ended = Bun.spawn([process.execPath, '--version'], {
		stdout: 'ignore',
		windowsHide: true,
	});
	await ended.exited;
	await fs.writeFile(lock, JSON.stringify({ pid: ended.pid, nonce: crypto.randomUUID() }));
	expect(await restSuppressed('alpha')).toBe(false);
	expect(await Bun.file(lock).exists()).toBe(false);
});
