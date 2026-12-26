import { afterEach, beforeEach, expect, spyOn, test } from 'bun:test';
import * as fs from 'node:fs/promises';
import { lstat, mkdir, rename, rm, unlink, utimes, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { folderNames } from '../src/folder-names.ts';
import { responseMailInventory } from '../src/response-watchdog-mail.ts';
import { id, retentionStore } from './fixtures/retention-store.ts';

let store: Awaited<ReturnType<typeof retentionStore>>;
beforeEach(async () => {
	store = await retentionStore();
	await mkdir(folder(), { recursive: true });
});
afterEach(() => store.dispose());

const folder = () => store.box('alpha', 'delivery');
const file = (key: string) => join(folder(), `${key}.read`);
const longAgo = new Date('2026-10-02T00:00:00.000Z');
/** Gives a folder an old date, as if its last change were long past. */
const settle = (path = folder()) => utimes(path, longAgo, longAgo);

/** Puts `answer` in front of one file function; `real` makes the ordinary call. */
function intercept(
	method: 'lstat' | 'readdir',
	answer: (real: () => unknown, path: unknown) => unknown,
): () => void {
	const original = fs[method] as typeof fs.readdir;
	const spy = spyOn(fs, method as 'readdir').mockImplementation(
		new Proxy(original, {
			apply(target, receiver: unknown, args: unknown[]) {
				const result: unknown = answer(
					() => Reflect.apply(target, receiver, args) as unknown,
					args[0],
				);
				return result;
			},
		}),
	);
	return () => {
		spy.mockRestore();
	};
}

/** How many folders `run` lists. */
async function listings(run: () => Promise<unknown>): Promise<number> {
	let count = 0;
	const restore = intercept('readdir', (real) => {
		count++;
		return real();
	});
	try {
		await run();
	} finally {
		restore();
	}
	return count;
}

/** Moves the clock that decides when a folder is listed in any case. */
async function later(milliseconds: number, run: () => Promise<void>): Promise<void> {
	const now = performance.now.bind(performance);
	const spy = spyOn(performance, 'now').mockImplementation(() => now() + milliseconds);
	try {
		await run();
	} finally {
		spy.mockRestore();
	}
}

test('an unchanged folder is listed once, and a file that comes or goes is seen at once', async () => {
	await writeFile(file(id(1)), 'read');
	await settle();
	const first = await folderNames(folder());
	expect(first).toEqual([`${id(1)}.read`]);
	expect(await listings(async () => folderNames(folder()))).toBe(0);
	expect(await folderNames(folder())).toBe(first);
	expect(() => (first as string[]).push('more')).toThrow();
	await writeFile(file(id(2)), 'read');
	expect(await folderNames(folder())).toHaveLength(2);
	await settle();
	expect(await folderNames(folder())).toHaveLength(2);
	await unlink(file(id(1)));
	expect(await folderNames(folder())).toEqual([`${id(2)}.read`]);
});

test('a folder that changed a moment ago is listed every time', async () => {
	await writeFile(file(id(1)), 'read');
	await folderNames(folder());
	expect(await listings(async () => folderNames(folder()))).toBe(1);
});

test('a change that left the date alone is noticed after 30 seconds, and looks do not put that off', async () => {
	await settle();
	expect(await folderNames(folder())).toEqual([]);
	const before = await lstat(folder(), { bigint: true });
	await writeFile(file(id(1)), 'read');
	const restore = intercept('lstat', (real, path) =>
		path === folder() ? Promise.resolve(before) : real(),
	);
	try {
		for (const passed of [10_000, 20_000, 29_000])
			await later(passed, async () => {
				expect(await folderNames(folder())).toEqual([]);
			});
		await later(31_000, async () => {
			expect(await folderNames(folder())).toHaveLength(1);
		});
	} finally {
		restore();
	}
});

test('a folder that was missing or was replaced is listed anew', async () => {
	await rm(folder(), { recursive: true });
	expect(await folderNames(folder())).toEqual([]);
	await mkdir(folder());
	await writeFile(file(id(1)), 'read');
	await settle();
	expect(await folderNames(folder())).toHaveLength(1);
	// Another folder with the same date takes its place.
	const other = `${folder()}-other`;
	await mkdir(other);
	await settle(other);
	await rename(folder(), `${folder()}-old`);
	await rename(other, folder());
	expect(await folderNames(folder())).toEqual([]);
});

test('after a listing that failed nothing is remembered', async () => {
	await settle();
	await folderNames(folder());
	await later(31_000, async () => {
		const restore = intercept('readdir', () => Promise.reject(new Error('Unreadable folder')));
		try {
			expect(await folderNames(folder()).catch(String)).toContain('Unreadable folder');
		} finally {
			restore();
		}
	});
	expect(await listings(async () => folderNames(folder()))).toBe(1);
});

test('a receiver pass over unchanged mail lists no folder, and new mail is found at once', async () => {
	await store.put(store.box('alpha', 'inbox', `${id(1)}.md`), store.message(id(1)));
	await writeFile(file(id(1)), 'read');
	await settle();
	await settle(store.box('alpha', 'inbox'));
	await store.as('alpha', async () => {
		expect((await responseMailInventory('alpha')).targets).toEqual([]);
		expect(await listings(async () => responseMailInventory('alpha'))).toBe(0);
		await store.put(store.box('alpha', 'inbox', `${id(2)}.md`), store.message(id(2)));
		expect((await responseMailInventory('alpha')).targets.map(({ ids }) => ids)).toEqual([
			[id(2)],
		]);
	});
});
