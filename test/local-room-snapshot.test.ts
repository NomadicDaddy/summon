import { afterEach, beforeEach, expect, spyOn, test } from 'bun:test';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs/promises';
import { mkdir, rename, rm, symlink, utimes, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import {
	cachedLocalEvents,
	localEvents,
	localHead,
	localPage,
	localRoomPath,
} from '../src/local-room.ts';
import { atomicWrite } from '../src/mail-files.ts';
import { fileSymlinkTest } from './fixtures/file-symlink.ts';
import { mailHarness } from './fixtures/mail-harness.ts';

// The receiver snapshot (Summon v1.2 read load): extended on appends and rotations, rebuilt on
// anything else, and always equal to a fresh full read (Morticia #43365, Roger #43367).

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

const event = (id: number, text = `Message ${id}`) => ({
	id,
	at: '2026-10-10T00:00:00.000Z',
	sender: { kind: 'user' as const, id: 'operator' },
	text,
	replyTo: null,
	source: 'local',
});
const range = (first: number, last: number, text?: string) =>
	Array.from({ length: last - first + 1 }, (_, index) => event(first + index, text));
/** Replaces the live file as a post does, so a read still running never meets half of it. */
async function live(first: number, last: number, text?: string): Promise<void> {
	await atomicWrite(localRoomPath(), JSON.stringify(range(first, last, text)));
}
const archiveRoot = () => join(fixture.records, 'room', 'archive');

async function archive(first: number, last: number, text?: string): Promise<string> {
	const body = JSON.stringify(range(first, last, text));
	const digest = createHash('sha256').update(body).digest('hex');
	await mkdir(archiveRoot(), { recursive: true });
	const path = join(archiveRoot(), `events-${first}-${last}-${digest}.json`);
	await writeFile(path, body);
	return path;
}

/** Lists the archive files that `run` reads, or with 'lstat' looks at. */
async function archiveReads(
	run: () => Promise<void>,
	method: 'lstat' | 'readFile' = 'readFile',
): Promise<string[]> {
	const seen: string[] = [];
	const originalRead = fs[method] as typeof fs.readFile;
	const spy = spyOn(fs, method as 'readFile').mockImplementation(
		new Proxy(originalRead, {
			apply(target, receiver: unknown, args: unknown[]) {
				if (String(args[0]).includes('events-')) seen.push(String(args[0]));
				const result: unknown = Reflect.apply(target, receiver, args);
				return result;
			},
		}),
	);
	try {
		await run();
	} finally {
		spy.mockRestore();
	}
	return seen;
}

/** Moves the clock that decides when every archive is looked at again. */
async function later(milliseconds: number, run: () => Promise<void>): Promise<void> {
	const now = performance.now.bind(performance);
	const spy = spyOn(performance, 'now').mockImplementation(() => now() + milliseconds);
	try {
		await run();
	} finally {
		spy.mockRestore();
	}
}

async function matchesFreshRead(): Promise<void> {
	expect([...(await cachedLocalEvents())]).toEqual(await localEvents());
	expect(await localHead()).toBe((await localEvents()).at(-1)?.id ?? 0);
}

test('a rotation reads only the new archive and its overlap must match what is held', async () => {
	await archive(1, 100);
	await live(101, 150);
	await matchesFreshRead();
	// Rotation: 101-130 move into a new archive; the live file keeps 131-160.
	const rotated = await archive(101, 130);
	await live(131, 160);
	// Only the snapshot's own queries are counted: a fresh full read would reopen every archive.
	const reads = await archiveReads(async () => {
		expect(await localHead()).toBe(160);
		await cachedLocalEvents();
	});
	expect(reads.length).toBeGreaterThan(0);
	expect(reads.every((path) => path === rotated)).toBe(true);
	await matchesFreshRead();
	expect((await localPage(150)).events.map((item) => item.id)).toEqual(
		range(151, 160).map((item) => item.id),
	);
});

test('a changed live prefix, an archive removed or replaced, and a truncated live file all rebuild', async () => {
	await archive(1, 50);
	await live(51, 60);
	await matchesFreshRead();
	await live(51, 61, 'edited in place');
	expect((await cachedLocalEvents()).at(-1)?.text).toBe('edited in place');
	await matchesFreshRead();
	await live(51, 55, 'edited in place');
	expect(await localHead()).toBe(55);
	await matchesFreshRead();
	const first = await archive(1, 50);
	await writeFile(first, JSON.stringify(range(1, 50, 'rewritten')));
	await later(31_000, async () => {
		expect(await cachedLocalEvents().catch(String)).toContain('archive digest');
	});
	await rm(first);
	await mkdir(archiveRoot(), { recursive: true });
	await live(1, 5);
	await matchesFreshRead();
});

test('unchanged reads and new posts look at no archive for 30 seconds, then at every one', async () => {
	await archive(1, 50);
	await archive(51, 100);
	await live(101, 110);
	await matchesFreshRead();
	const looks = (run: () => Promise<void>) => archiveReads(run, 'lstat');
	const head = async (): Promise<void> => {
		expect(await localHead()).toBe(115);
	};
	const quiet = await looks(async () => {
		for (let last = 111; last < 116; last += 1) {
			await live(101, last);
			expect(await localHead()).toBe(last);
			expect((await cachedLocalEvents()).length).toBe(last);
		}
	});
	expect(quiet).toEqual([]);
	await later(31_000, async () => {
		expect(await looks(head)).toHaveLength(2);
		expect(await looks(head)).toEqual([]);
	});
});

test('the first read after a rebuild looks at every archive again', async () => {
	await archive(1, 50);
	await live(51, 60);
	await matchesFreshRead();
	const looks = () =>
		archiveReads(async () => {
			await cachedLocalEvents();
		}, 'lstat');
	expect(await looks()).toEqual([]);
	// Shorter than what is held, so it is no append.
	await live(51, 55);
	expect((await looks()).length).toBeGreaterThan(0);
	expect(await looks()).toHaveLength(1);
	expect(await looks()).toEqual([]);
});

test('an archive overwritten in place is refused after 30 seconds, and never shown', async () => {
	const path = await archive(1, 50);
	await live(51, 60);
	await matchesFreshRead();
	await writeFile(path, JSON.stringify(range(1, 50, 'rewritten')));
	expect((await cachedLocalEvents())[0]?.text).toBe('Message 1');
	await later(29_000, async () => {
		expect((await cachedLocalEvents())[0]?.text).toBe('Message 1');
	});
	await later(31_000, async () => {
		expect(await cachedLocalEvents().catch(String)).toContain('archive digest');
	});
	// After the error nothing is remembered, whatever the clock says.
	expect(await cachedLocalEvents().catch(String)).toContain('archive digest');
});

test('an archive replaced by a rename under the same name is refused at once', async () => {
	const path = await archive(1, 50);
	// An older folder: changes within one tick of Windows' clock would carry the same time.
	const hourAgo = new Date(Date.now() - 3_600_000);
	await utimes(archiveRoot(), hourAgo, hourAgo);
	await live(51, 60);
	await matchesFreshRead();
	const other = join(fixture.records, 'other.json');
	await writeFile(other, JSON.stringify(range(1, 50, 'rewritten')));
	await rename(other, path);
	expect(await cachedLocalEvents().catch(String)).toContain('archive digest');
});

fileSymlinkTest('with a snapshot held, a linked archive file is refused', async () => {
	await archive(1, 50);
	await live(51, 60);
	await matchesFreshRead();
	// A new archive that is a symbolic link to a file whose content matches its own digest.
	const body = JSON.stringify(range(51, 55));
	const digest = createHash('sha256').update(body).digest('hex');
	const outside = join(fixture.records, 'outside.json');
	await writeFile(outside, body);
	const linked = join(archiveRoot(), `events-51-55-${digest}.json`);
	await symlink(outside, linked);
	await live(56, 60);
	expect(await cachedLocalEvents().catch(String)).toContain('Invalid room archive file');
	expect(await localEvents().catch(String)).toContain('Invalid room archive file');
});

test('with a snapshot held, a linked archive folder is refused', async () => {
	await archive(1, 50);
	await live(51, 60);
	await matchesFreshRead();
	// The archive folder swapped for a link to an identical copy.
	const copy = join(fixture.records, 'archive-copy');
	await rename(archiveRoot(), copy);
	await symlink(copy, archiveRoot(), process.platform === 'win32' ? 'junction' : 'dir');
	expect(await cachedLocalEvents().catch(String)).toContain('archive directory');
	expect(await localEvents().catch(String)).toContain('archive directory');
});

test('the shared history is frozen, so a consumer cannot change the next answer', async () => {
	await live(1, 3);
	const history = await cachedLocalEvents();
	expect(() => (history as unknown as unknown[]).push(event(99))).toThrow();
	expect(() => {
		(history[0] as { text: string }).text = 'changed';
	}).toThrow();
	expect((await cachedLocalEvents()).map((item) => item.text)).toEqual([
		'Message 1',
		'Message 2',
		'Message 3',
	]);
});

test('concurrent queries across an append agree with a fresh read', async () => {
	await live(1, 10);
	const before = cachedLocalEvents();
	await live(1, 11);
	const results = await Promise.all([before, cachedLocalEvents(), localHead(), localPage(10)]);
	expect(results[1].at(-1)?.id).toBe(11);
	expect(results[2]).toBe(11);
	expect(results[3].events.map((item) => item.id)).toEqual([11]);
	await matchesFreshRead();
});

test('an unreadable live file throws as before, and the next good write recovers', async () => {
	await live(1, 3);
	await matchesFreshRead();
	await writeFile(localRoomPath(), '[{"id":1,');
	expect(await cachedLocalEvents().catch((error: unknown) => error)).toBeInstanceOf(Error);
	await live(1, 4);
	await matchesFreshRead();
});

test('a full look at the archives waits for all of them together, not for one after another', async () => {
	for (const first of [1, 3, 5, 7]) await archive(first, first + 1);
	await live(9, 10);
	let waiting = 0;
	let most = 0;
	const lstat = fs.lstat as (...args: unknown[]) => Promise<unknown>;
	const spy = spyOn(fs, 'lstat').mockImplementation((async (...args: unknown[]) => {
		const ofArchive = String(args[0]).includes('events-');
		if (ofArchive) most = Math.max(most, ++waiting);
		try {
			return await lstat(...args);
		} finally {
			if (ofArchive) waiting--;
		}
	}) as typeof fs.lstat);
	try {
		await cachedLocalEvents();
	} finally {
		spy.mockRestore();
	}
	expect(most).toBe(4);
	await matchesFreshRead();
});
