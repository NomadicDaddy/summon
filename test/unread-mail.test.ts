import { afterEach, beforeEach, expect, test } from 'bun:test';
import { existsSync, renameSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';

import { readMailIndex, statePath } from '../src/mail-read.ts';
import { retainedText } from '../src/retained-files.ts';
import { readUnreadMail } from '../src/unread-mail.ts';
import { id, retentionStore } from './fixtures/retention-store.ts';

let store: Awaited<ReturnType<typeof retentionStore>>;
beforeEach(async () => {
	store = await retentionStore();
});
afterEach(() => store.dispose());

const inbox = (key: string): string => store.box('alpha', 'inbox', `${key}.md`);
async function message(key: string, read?: string, extra = ''): Promise<string> {
	await store.put(inbox(key), store.message(key, extra));
	if (read !== undefined) await store.put(store.box('alpha', 'delivery', `${key}.read`), read);
	return key;
}
const READ = '2026-10-02T00:00:00.000Z';

/** What the commands did before: open every message, then ask for its marker. */
async function throughEveryMessage() {
	const { mails } = await readMailIndex('alpha');
	const read = await Promise.all(
		mails.map(({ id: key }) => retainedText(statePath('alpha', key, 'read'))),
	);
	return mails.filter((_mail, index) => !read[index]);
}

test('finds the same unread messages as opening every one, and opens only those', async () => {
	await message(id(1), READ);
	await message(id(2));
	await message(id(3), '');
	await message(id(4), READ, 'In-Reply-To: 00000000-0000-4000-8000-000000000002\n');
	await message(id(5), undefined, 'Summon-Notice: from-a-newer-version\n');
	await store.handled(id(6));
	const before = await throughEveryMessage();
	let opened = 0;
	const found = await readUnreadMail('alpha', () => {
		opened++;
	});
	expect(found.mails).toEqual(before);
	expect(found.mails.map(({ id: key }) => key)).toEqual([id(2), id(3)]);
	// A notice that isn't sent to oneself is malformed. Unread, it is named.
	expect(found.errors.map(({ id: key }) => key)).toEqual([id(5)]);
	expect({ opened, read: found.read }).toEqual({ opened: 3, read: 2 });
});

test('a damaged message is reported while unread, and afterwards only by the full look', async () => {
	await message(id(1));
	await writeFile(inbox(id(1)), 'no header');
	expect((await readUnreadMail('alpha')).errors).toHaveLength(1);
	await store.put(store.box('alpha', 'delivery', `${id(1)}.read`), READ);
	expect(await readUnreadMail('alpha')).toEqual({ mails: [], errors: [], read: 1 });
	expect((await readMailIndex('alpha')).errors).toHaveLength(1);
	const pending = await store.run(['--mail', 'receive', '--pending'], 'alpha');
	expect(pending.out).toContain('Malformed message');
});

test('the three commands count and deliver only what is unread, without touching read mail', async () => {
	for (let key = 1; key <= 40; key++) await message(id(key), READ);
	await message(id(50));
	const work = JSON.parse((await store.run(['--work'], 'alpha')).out) as { mail: unknown };
	expect(work.mail).toMatchObject({ pending: 41, validPending: 41, unread: 1, invalid: [] });
	const requests = (await store.run(['--current-requests', '--format', 'text'], 'alpha')).out;
	const batch = (await store.run(['--checkpoint'], 'alpha')).out;
	for (const text of [requests, batch]) {
		expect(text).toContain(id(50));
		expect(text).not.toContain(id(40));
	}
});

test('a message that moves to the archive during the look is left out without an error', async () => {
	await message(id(1));
	await message(id(2));
	await store.handled(id(3));
	const found = await readUnreadMail('alpha', () => {
		// Between the listing and the opening, as another command of the same teammate would do.
		if (existsSync(inbox(id(2))))
			renameSync(inbox(id(2)), store.box('alpha', 'archive', `${id(2)}.md`));
	});
	expect(found.mails.map(({ id: key }) => key)).toEqual([id(1)]);
	expect(found.errors).toEqual([]);
});
