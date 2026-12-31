import { afterEach, beforeEach, expect, test } from 'bun:test';
import { readdir, readFile, unlink } from 'node:fs/promises';
import { DatabaseSync } from 'node:sqlite';

import type { WakeTarget } from '../src/wake-part.ts';

import { codexPredecessorInput } from '../src/codex-recovery-input.ts';
import { retainedFileDatabaseName } from '../src/retained-files.ts';
import { DAY, id, LATER, retentionStore } from './fixtures/retention-store.ts';

let store: Awaited<ReturnType<typeof retentionStore>>;
beforeEach(async () => {
	store = await retentionStore();
	await store.release();
	await store.put(store.at('runtime', 'alpha', 'room.cursor'), '100');
	await store.put(store.at('room', 'cursors', 'alpha.cursor'), '100');
});
afterEach(() => store.dispose());

const room = (through: number): WakeTarget => ({ source: 'room', key: 'local', through, ids: [] });
const records = async () =>
	(await store.names('runtime', 'alpha', 'wake-deliveries')).map((name) => name.slice(0, 64));

test('finished, read and unnamed wake records go; every other one stays with its reason', async () => {
	const gone = await store.wake(room(1));
	const kept: Record<string, string> = {
		recent: await store.wake(room(2), { updatedAt: new Date(LATER - DAY).toISOString() }),
		uncertain: await store.wake(room(3), { state: 'uncertain' }),
		suppressed: await store.wake(room(4), { state: 'suppressed' }),
		unread: await store.wake(room(500)),
		pointer: await store.wake(room(6)),
		unresolved: await store.wake(room(7)),
		failure: await store.wake(room(8)),
	};
	const named = await store.wake(room(9));
	kept.namer = await store.wake(room(10), { state: 'not-sent', submittedBy: named });
	const runtime = (...parts: string[]) => store.at('runtime', 'alpha', ...parts);
	await store.put(runtime('old-launch.wake-delivery'), kept.pointer ?? '');
	await store.put(
		runtime('wake-delivery-unresolved.json'),
		JSON.stringify({
			version: 1,
			owner: 'alpha',
			entries: [{ id: kept.unresolved, nonce: 'old-launch' }],
		}),
	);
	await store.put(runtime('wake-deliveries', `${kept.failure}.failure.json`), '{}');
	const seat = await store.pass();
	expect(seat.problem).toBeUndefined();
	expect(seat.wake).toEqual({
		remove: 1,
		keep: {
			recent: 1,
			'not finished': 3,
			'not fully read': 1,
			'still referenced': 3,
			'failure record': 1,
		},
	});
	const left = await records();
	expect(left).not.toContain(gone);
	expect(new Set(left)).toEqual(new Set([...Object.values(kept), named]));
});

test('a record kept by its pointer keeps the one it names, and so on down the line', async () => {
	const first = await store.wake(room(1));
	const second = await store.wake(room(2), { submittedBy: first });
	const third = await store.wake(room(3), { submittedBy: second });
	const pointer = store.at('runtime', 'alpha', 'old-launch.wake-delivery');
	await store.put(pointer, third);
	expect((await store.pass()).wake).toEqual({ remove: 0, keep: { 'still referenced': 3 } });
	expect(new Set(await records())).toEqual(new Set([first, second, third]));
	await unlink(pointer);
	expect((await store.pass()).wake).toEqual({ remove: 3, keep: {} });
});

test('an unreadable record stays, and so does everything it names', async () => {
	const named = await store.wake(room(1));
	const broken = 'b'.repeat(64);
	await store.handled(id(1));
	await store.put(
		store.at('runtime', 'alpha', 'wake-deliveries', `${broken}.json`),
		`broken ${named} ${id(1)}`,
	);
	const seat = await store.pass();
	expect(seat.wake).toEqual({ remove: 0, keep: { unreadable: 1, 'still referenced': 1 } });
	expect(seat.mail).toEqual({ remove: 0, keep: { 'wake record': 1 } });
});

test('packed records stay and keep the mail they name, through a packed reply too', async () => {
	const pack = (folder: string, files: Record<string, string>): void => {
		const database = new DatabaseSync(`${folder}/${retainedFileDatabaseName}`);
		database.exec('CREATE TABLE files (name TEXT PRIMARY KEY, content BLOB)');
		for (const [name, text] of Object.entries(files))
			database.prepare('INSERT INTO files VALUES (?, ?)').run(name, Buffer.from(text));
		database.close();
	};
	for (const number of [1, 2, 3]) await store.handled(id(number));
	const wakes = store.at('runtime', 'alpha', 'wake-deliveries');
	const key = await store.wake({ source: 'mail', key: 'inbox', through: 0, ids: [id(1)] });
	const record = await readFile(`${wakes}/${key}.json`, 'utf8');
	await unlink(`${wakes}/${key}.json`);
	const broken = 'c'.repeat(64);
	pack(wakes, { [`${key}.json`]: record, [`${broken}.json`]: `broken ${id(6)}` });
	await store.handled(id(6));
	// Inbox mail answers 4, which is packed and answers 2.
	const reply = store.message(id(5), `In-Reply-To: ${id(4)}\n`);
	await store.put(store.box('alpha', 'inbox', `${id(5)}.md`), reply);
	pack(store.box('alpha', 'archive'), {
		[`${id(4)}.md`]: store.message(id(4), `In-Reply-To: ${id(2)}\n`),
	});
	const seat = await store.pass();
	expect(seat.wake).toEqual({ remove: 0, keep: { packed: 1, unreadable: 1 } });
	expect(seat.mail).toEqual({
		remove: 1,
		keep: { 'not handled': 1, 'wake record': 2, 'reply chain': 1 },
	});
});

test('a finished mail notice goes first, then its message in the same pass', async () => {
	await store.handled(id(1));
	await store.wake({ source: 'mail', key: 'inbox', through: 0, ids: [id(1)] });
	const seat = await store.pass();
	expect([seat.wake.remove, seat.mail.remove]).toEqual([1, 1]);
	expect(await records()).toEqual([]);
});

test('Codex recovery skips a record that is gone and still fails on one it cannot read', async () => {
	const nonce = id(70);
	await store.wake(room(1), {}, nonce);
	const vanishing = await store.wake(room(2), {}, nonce);
	const folder = store.at('runtime', 'alpha', 'wake-deliveries');
	const path = `${folder}/${vanishing}.json`;
	const input = codexPredecessorInput('alpha', nonce, Date.now() + 10_000);
	await unlink(path);
	const covered = await input;
	expect(await covered()).toBe(true);
	expect(await readdir(folder)).toHaveLength(1);
	await store.put(path, 'broken');
	await expect(codexPredecessorInput('alpha', nonce, Date.now() + 10_000)).rejects.toThrow(
		'Invalid',
	);
});
