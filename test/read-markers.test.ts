import { afterEach, beforeEach, expect, test } from 'bun:test';
import { mkdir, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { prepareMailNotice } from '../src/mail-notice.ts';
import { readMarkers } from '../src/read-markers.ts';
import { responseMailInventory } from '../src/response-watchdog-mail.ts';
import { id, retentionStore } from './fixtures/retention-store.ts';

let store: Awaited<ReturnType<typeof retentionStore>>;
beforeEach(async () => {
	store = await retentionStore();
});
afterEach(() => store.dispose());

const marker = (key: string) => store.box('alpha', 'delivery', `${key}.read`);
async function mail(key: string, read?: string): Promise<void> {
	await store.put(store.box('alpha', 'inbox', `${key}.md`), store.message(key));
	if (read !== undefined) await store.put(marker(key), read);
}

test('a marker counts once its content was seen, and is not opened again', async () => {
	await mail(id(1), '2026-10-02T00:00:00.000Z');
	expect(await (await readMarkers('alpha'))(id(1))).toBe(true);
	// Emptied afterwards: only opening it again could notice.
	await writeFile(marker(id(1)), '');
	expect(await (await readMarkers('alpha'))(id(1))).toBe(true);
	await unlink(marker(id(1)));
	expect(await (await readMarkers('alpha'))(id(1))).toBe(false);
	// Back again, it is a new marker and its content is checked anew.
	await writeFile(marker(id(1)), '');
	expect(await (await readMarkers('alpha'))(id(1))).toBe(false);
});

test('a message without a marker or with an empty one stays unread until it is read', async () => {
	await mail(id(1));
	await mail(id(2), '');
	const isRead = await readMarkers('alpha');
	expect(await isRead(id(1))).toBe(false);
	expect(await isRead(id(2))).toBe(false);
	await store.put(marker(id(2)), '2026-10-02T00:00:00.000Z');
	expect(await (await readMarkers('alpha'))(id(2))).toBe(true);
});

test('the receivers open neither the marker nor the message of mail that was read before', async () => {
	await mkdir(join(store.at('runtime'), 'alpha'), { recursive: true });
	await mail(id(1), '2026-10-02T00:00:00.000Z');
	await mail(id(2));
	await store.as('alpha', async () => {
		const ids = async () =>
			(await responseMailInventory('alpha')).targets.map((item) => item.ids);
		const noticed = async () => (await prepareMailNotice('alpha', 'test-launch'))?.target.ids;
		expect(await ids()).toEqual([[id(2)]]);
		expect(await noticed()).toEqual([id(2)]);
		// Broken after the first look: opening either one would fail or call it unread.
		await writeFile(marker(id(1)), '');
		await writeFile(store.box('alpha', 'inbox', `${id(1)}.md`), 'broken');
		expect(await responseMailInventory('alpha')).toMatchObject({ failed: false });
		expect(await ids()).toEqual([[id(2)]]);
		expect(await noticed()).toEqual([id(2)]);
	});
});
