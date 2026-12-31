import { afterEach, beforeEach, expect, spyOn, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import * as fs from 'node:fs/promises';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { appendLocalEvent, localEvents, localRoomPath } from '../src/local-room.ts';
import { locked } from '../src/mail-files.ts';
import { mailHarness } from './fixtures/mail-harness.ts';

// A post checks the archives before it takes the Room lock, which everybody else waits for.

let fixture: Awaited<ReturnType<typeof mailHarness>>;
const original = process.env.SUMMON_HOME;
const lock = () => `${localRoomPath()}.lock`;
beforeEach(async () => {
	fixture = await mailHarness();
	process.env.SUMMON_HOME = fixture.records;
});
afterEach(async () => {
	if (original === undefined) delete process.env.SUMMON_HOME;
	else process.env.SUMMON_HOME = original;
	await fixture.dispose();
});

const event = (id: number) => ({
	id,
	at: '2026-12-26T00:00:00.000Z',
	sender: { kind: 'user' as const, id: 'operator' },
	text: `Message ${id}`,
	replyTo: null,
	source: 'local',
});
const live = (id: number) => writeFile(localRoomPath(), JSON.stringify([event(id)]));

/** One archive holding the single event `id`. */
async function archive(id: number): Promise<string> {
	const body = JSON.stringify([event(id)]);
	const digest = createHash('sha256').update(body).digest('hex');
	const path = join(fixture.records, 'room', 'archive', `events-${id}-${id}-${digest}.json`);
	await writeFile(path, body);
	return path;
}
async function room(archives: number): Promise<string[]> {
	await mkdir(join(fixture.records, 'room', 'archive'), { recursive: true });
	const paths = await Promise.all(Array.from({ length: archives }, (_, i) => archive(i + 1)));
	await live(archives + 1);
	return paths;
}
const post = (text = 'New post') =>
	appendLocalEvent({
		sender: { kind: 'user', id: 'operator' },
		text,
		replyTo: null,
		source: 'local',
	});

/** Counts the archives a call reads or looks at, before the Room lock and under it. */
async function counted(method: 'lstat' | 'readFile', run: () => Promise<unknown>) {
	const count = { before: 0, underLock: 0 };
	const real = fs[method] as typeof fs.readFile;
	const spy = spyOn(fs, method as 'readFile').mockImplementation(
		new Proxy(real, {
			apply(target, receiver: unknown, args: unknown[]) {
				if (String(args[0]).includes('events-'))
					count[existsSync(lock()) ? 'underLock' : 'before']++;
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
	return count;
}

/** Starts a post while the lock is taken, changes the files once it waits, and lets it go on. */
async function changedWhileWaiting(change: () => Promise<unknown>) {
	let waiting: ReturnType<typeof post> | undefined;
	await locked(lock(), async () => {
		waiting = post();
		waiting.catch(() => undefined);
		await Bun.sleep(400);
		await change();
	});
	if (!waiting) throw new Error('The post did not start.');
	return waiting;
}

test('with 600 archives a post reads none of them under the lock, and looks at each one there', async () => {
	await room(600);
	expect(await counted('readFile', () => post())).toEqual({ before: 600, underLock: 0 });
	expect(await counted('readFile', () => post())).toEqual({ before: 0, underLock: 0 });
	expect((await counted('lstat', () => post())).underLock).toBeGreaterThanOrEqual(600);
	expect((await localEvents()).map((item) => item.id)).toEqual(
		Array.from({ length: 604 }, (_, i) => i + 1),
	);
}, 30_000);

test('an archive that is damaged while a post waits for the lock refuses that post', async () => {
	const [first = ''] = await room(3);
	const waiting = changedWhileWaiting(() => writeFile(first, JSON.stringify([event(2)])));
	await expect(waiting).rejects.toThrow('digest');
	await waiting.catch(() => undefined);
	expect(JSON.parse(await fs.readFile(localRoomPath(), 'utf8'))).toHaveLength(1);
});

test('history that cannot be read before the lock, but can be under it, does not stop a post', async () => {
	await room(3);
	await writeFile(localRoomPath(), '[{');
	expect((await changedWhileWaiting(() => live(4))).id).toBe(5);
});

test('a post that waited continues behind what was archived and posted meanwhile', async () => {
	await room(3);
	const posted = await changedWhileWaiting(async () => {
		await archive(4);
		await live(5);
	});
	expect(posted.id).toBe(6);
	expect((await localEvents()).map((item) => item.id)).toEqual([1, 2, 3, 4, 5, 6]);
});

test('posts from several processes at once keep every id, each once and without a gap', async () => {
	await room(50);
	const env = Object.fromEntries(
		Object.entries(process.env).filter(([key]) => !key.startsWith('SUMMON_')),
	);
	const posters = ['a', 'b', 'c', 'd'].map((name) =>
		Bun.spawn([process.execPath, join(import.meta.dir, 'fixtures/room-poster.ts'), name, '5'], {
			env: { ...env, SUMMON_HOME: fixture.records },
			windowsHide: true,
		}),
	);
	expect(await Promise.all(posters.map((child) => child.exited))).toEqual([0, 0, 0, 0]);
	const events = await localEvents();
	expect(events.map((item) => item.id)).toEqual(Array.from({ length: 71 }, (_, i) => i + 1));
	expect(new Set(events.slice(51).map((item) => item.source)).size).toBe(20);
}, 30_000);
