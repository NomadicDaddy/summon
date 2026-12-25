import { afterEach, beforeEach, expect, test } from 'bun:test';
import { appendFile, readFile, unlink, writeFile } from 'node:fs/promises';

import type { MessageOptions } from '../src/mailbox.ts';

import { unreadMailCount } from '../src/desktop/mail-count.ts';
import { archiveMessage } from '../src/mail-archive.ts';
import { readListedMail } from '../src/mail-read-index.ts';
import { mailFingerprints, publishedMailMatches } from '../src/mail-replay.ts';
import { sentStatus } from '../src/mail-sent-status.ts';
import { sendMessage } from '../src/mailbox.ts';
import {
	appendRetiredMail,
	findRetiredMail,
	pruneRetiredMail,
	retiredMail,
} from '../src/retired-mail.ts';
import { DAY, id, LATER, retentionStore } from './fixtures/retention-store.ts';

let store: Awaited<ReturnType<typeof retentionStore>>;
beforeEach(async () => {
	store = await retentionStore();
	await store.release();
});
afterEach(() => store.dispose());

const list = () => store.box('alpha', 'retired-mail.jsonl');
const entry = (key: string, at = LATER) => ({
	id: key,
	at: new Date(at).toISOString(),
	from: 'beta',
	...mailFingerprints(store.message(key)),
});
const remains = async () => [
	...(await store.names('mailboxes', 'alpha', 'archive')),
	...(await store.names('mailboxes', 'alpha', 'delivery')).filter((name) =>
		/\.(?:read|confirmed|offset)$/.test(name),
	),
	...(await store.names('mailboxes', 'beta', 'sent-status')),
];

test('a pass stopped after any step is finished by the next one', async () => {
	const order = [
		store.box('alpha', 'archive', `${id(1)}.md`),
		...['read', 'confirmed', 'offset'].map((state) =>
			store.box('alpha', 'delivery', `${id(1)}.${state}`),
		),
		store.box('beta', 'sent-status', `${id(1)}.json`),
	];
	for (let steps = 0; steps <= order.length; steps += 1) {
		await store.handled(id(1));
		await writeFile(list(), '');
		await appendRetiredMail(store.box('alpha'), entry(id(1)));
		for (const path of order.slice(0, steps)) await unlink(path);
		expect(await unreadMailCount('alpha')).toBe(0);
		const seat = await store.pass();
		expect([steps, seat.problem, await remains()]).toEqual([steps, undefined, []]);
		expect((await retiredMail(store.box('alpha')))?.size).toBe(1);
		expect(await store.names('mailboxes', 'beta', 'inbox')).toEqual([]);
	}
});

test('a listed message that is still there is judged again before it goes', async () => {
	await store.handled(id(1));
	await appendRetiredMail(store.box('alpha'), entry(id(1)));
	await store.put(store.at('claims', 'alpha.md'), id(1));
	expect((await store.pass()).mail).toEqual({ remove: 0, keep: { 'still referenced': 1 } });
	expect(await remains()).toHaveLength(5);
});

test('leftovers wait while a read status is still pending', async () => {
	await store.handled(id(1));
	await appendRetiredMail(store.box('alpha'), entry(id(1)));
	await unlink(store.box('alpha', 'archive', `${id(1)}.md`));
	const pending = store.box('alpha', 'delivery', 'pending-read', `${id(1)}.json`);
	await store.put(pending, '{}');
	await store.pass();
	expect(await remains()).toHaveLength(4);
	await unlink(pending);
	await store.pass();
	expect(await remains()).toEqual([]);
});

test('a fixed ID gets the same three answers after its message is deleted', async () => {
	await store.handled(id(1));
	const body = store.message(id(1)).replace('2026-10-01', '2026-12-01');
	const answers = async () => {
		const found: string[] = [];
		for (const text of [
			body,
			body.replace('Fixture text', 'Other words'),
			body.replace('Kind: request', 'Kind: reply'),
		])
			found.push(
				await publishedMailMatches(store.box('alpha'), id(1), text).then(
					String,
					(error: unknown) => (error as Error).name,
				),
			);
		return found;
	};
	const before = await answers();
	expect(before).toEqual(['true', 'MailTextConflictError', 'MailIdentityConflictError']);
	expect((await store.pass()).mail.remove).toBe(1);
	expect(await answers()).toEqual(before);
	expect(await publishedMailMatches(store.box('alpha'), id(2), body)).toBe(false);
	// Handling it twice is still harmless.
	await archiveMessage(store.box('alpha'), id(1));
});

test('every kind of fixed-ID send stays delivered once and starts no new status', async () => {
	const kinds = {
		request: { from: 'beta', options: { kind: 'request' } },
		reply: { from: 'beta', options: { kind: 'reply', replyTo: id(80) } },
		confirmation: { from: 'beta', options: { kind: 'confirmation', replyTo: id(80) } },
		receipt: { from: 'beta', options: { kind: 'receipt', replyTo: id(80) } },
		plain: { from: 'beta', options: {} },
		notice: {
			from: 'alpha',
			options: { system: { purpose: 'room-wake-fault', episode: id(81) } },
		},
	} as const;
	const sent = Object.entries(kinds).map(([name, { from, options }], index) => ({
		from,
		text: `Fixture ${name}`,
		options: { ...options, id: id(20 + index), replaySafe: true },
	}));
	const send = (from: string, text: string, options: MessageOptions) =>
		store.as(from, () => sendMessage(from, 'alpha', text, options));
	for (const { from, text, options } of sent) {
		await send(from, text, options);
		await store.put(
			store.box('alpha', 'delivery', `${options.id}.read`),
			'2026-10-02T00:00:00.000Z',
		);
		await archiveMessage(store.box('alpha'), options.id);
		if (await Bun.file(store.box('beta', 'sent-status', `${options.id}.json`)).exists())
			await writeFile(
				store.box('beta', 'sent-status', `${options.id}.json`),
				JSON.stringify({
					id: options.id,
					to: 'alpha',
					published: true,
					readAt: '2026-10-02T00:00:00.000Z',
				}),
			);
	}
	expect((await store.pass()).mail).toEqual({ remove: sent.length, keep: {} });
	expect(await remains()).toEqual([]);
	for (const { from, text, options } of sent) {
		expect(await send(from, text, options)).toBe(options.id);
		const changed = await send(from, `${text} changed`, options).catch(
			(error: unknown) => (error as Error).name,
		);
		expect(changed).toBe('MailTextConflictError');
	}
	expect(await store.names('mailboxes', 'alpha', 'inbox')).toEqual([]);
	expect(await remains()).toEqual([]);
});

test('history skips a message deleted after it was listed', async () => {
	await store.handled(id(1));
	await store.handled(id(2));
	await store.pass();
	const files = [1, 2, 3].map((number) => `${id(number)}.md`);
	const { errors, mails } = await store.as('alpha', () => readListedMail('alpha', files, true));
	expect(mails).toEqual([]);
	expect(errors.map((error) => error.id)).toEqual([id(3)]);
});

test('asking about a cleaned-up message says so', async () => {
	await store.handled(id(1));
	expect((await sentStatus('beta', id(1))).status).toBe('recorded-read');
	await store.pass();
	expect(await sentStatus('beta', id(1))).toEqual({
		id: id(1),
		status: 'unknown',
		readAt: null,
		detail: 'It was never sent, or it was handled more than 7 days ago and has been cleaned up.',
	});
});

test("a sender's unfinished status record stays", async () => {
	await store.handled(id(1));
	const status = store.box('beta', 'sent-status', `${id(1)}.json`);
	await writeFile(
		status,
		JSON.stringify({ id: id(1), to: 'alpha', published: true, readAt: null }),
	);
	expect((await store.pass()).mail.remove).toBe(1);
	expect(await remains()).toEqual([`${id(1)}.json`]);
});

test('an unfinished last line is ignored and replaced; any other damage stops the mailbox', async () => {
	const root = store.box('alpha');
	await store.handled(id(1));
	await store.handled(id(2));
	await writeFile(list(), '');
	await appendRetiredMail(root, entry(id(1)));
	await appendFile(list(), JSON.stringify(entry(id(2))).slice(0, 90));
	expect([...((await retiredMail(root))?.keys() ?? [])]).toEqual([id(1)]);
	expect(await findRetiredMail(root, id(2))).toBeUndefined();
	await appendRetiredMail(root, entry(id(3)));
	expect([...((await retiredMail(root))?.keys() ?? [])]).toEqual([id(1), id(3)]);

	await writeFile(list(), `broken\n${await readFile(list(), 'utf8')}`);
	expect((await store.pass()).mail).toEqual({ remove: 0, keep: { 'damaged list': 2 } });
	expect((await findRetiredMail(root, id(3)))?.id).toBe(id(3));
});

test('a line goes only after 90 days, and only when nothing names its ID', async () => {
	const root = store.box('alpha');
	await writeFile(list(), '').catch(() => store.put(list(), ''));
	const ages = { [id(1)]: 91, [id(2)]: 91, [id(3)]: 89 };
	for (const [key, days] of Object.entries(ages))
		await appendRetiredMail(root, entry(key, LATER - days * DAY));
	await store.put(store.at('runtime', 'beta', 'response-watchdog-relay.json'), `["${id(2)}"]`);
	await store.pass();
	expect([...((await retiredMail(root))?.keys() ?? [])]).toEqual([id(2), id(3)]);
	await pruneRetiredMail(root, () => false);
	expect(await readFile(list(), 'utf8')).toBe('');
});
