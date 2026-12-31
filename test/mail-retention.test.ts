import { afterEach, beforeEach, expect, test } from 'bun:test';
import { link, mkdir, readFile, rename, rmdir, stat, symlink } from 'node:fs/promises';

import { mailNeeds } from '../src/mail-needs.ts';
import { retainMail } from '../src/mail-retention.ts';
import { RETENTION_AGE_MS } from '../src/retention-files.ts';
import { mailReferences } from '../src/retention-references.ts';
import { retentionTally } from '../src/retention-tally.ts';
import { DAY, id, LATER, retentionStore } from './fixtures/retention-store.ts';

let store: Awaited<ReturnType<typeof retentionStore>>;
beforeEach(async () => {
	store = await retentionStore();
});
afterEach(() => store.dispose());

const archived = () => store.names('mailboxes', 'alpha', 'archive');

test('handled mail older than 7 days goes with its records, and nothing else changes', async () => {
	await store.handled(id(1));
	const others = {
		'room/events.jsonl': '{}',
		'diary/entries.json': '[]',
		'alpha.md': 'notes',
		'board/state.json': '{}',
		'schedules/state.json': '{}',
		'compactions/alpha.json': '{}',
		'runtime/alpha/checkpoint-skips/a.json': '{}',
		'runtime/alpha/wake-errors/a.json': '{}',
	};
	for (const [path, text] of Object.entries(others)) await store.put(store.at(path), text);
	await store.put(store.box('alpha', 'inbox', `${id(2)}.md`), store.message(id(2)));
	await store.release();
	const before = await store.snapshot();
	const seat = await store.pass();
	expect(seat).toEqual({
		mail: { remove: 1, keep: { 'not handled': 1 } },
		wake: { remove: 0, keep: {} },
	});
	const after = await store.snapshot();
	expect(
		Object.keys(before)
			.filter((path) => !(path in after))
			.sort(),
	).toEqual([
		`mailboxes/alpha/archive/${id(1)}.md`,
		`mailboxes/alpha/delivery/${id(1)}.confirmed`,
		`mailboxes/alpha/delivery/${id(1)}.offset`,
		`mailboxes/alpha/delivery/${id(1)}.read`,
		`mailboxes/beta/sent-status/${id(1)}.json`,
	]);
	expect(Object.keys(after).filter((path) => !(path in before))).toEqual([
		'mailboxes/alpha/retired-mail.jsonl',
	]);
	for (const path of Object.keys(before))
		if (path in after) expect([path, after[path]]).toEqual([path, before[path]]);
});

test('the age counts from archiving, and only strictly older mail goes', async () => {
	await store.handled(id(1));
	const path = store.box('alpha', 'archive', `${id(1)}.md`);
	await store.age(path, Date.parse('2026-10-01T00:00:00Z'));
	const { ctimeMs } = await stat(path);
	await store.release();
	const keep = async (now: number) => (await store.pass('count', now)).mail;
	expect(await keep(ctimeMs + RETENTION_AGE_MS)).toEqual({ remove: 0, keep: { recent: 1 } });
	expect(await keep(ctimeMs + RETENTION_AGE_MS + 1)).toEqual({ remove: 1, keep: {} });
	expect(await keep(ctimeMs - DAY)).toEqual({ remove: 0, keep: { 'time unknown': 1 } });
});

test('mail that something still needs stays, each for its own reason', async () => {
	for (let number = 1; number <= 12; number += 1) await store.handled(id(number));
	// A hold on 1, which answers 2.
	await store.handled(id(1), `In-Reply-To: ${id(2)}\n`);
	await store.put(store.box('alpha', 'holds', `${id(90)}.json`), `{"messageId":"${id(1)}"}`);
	// Inbox mail that answers 3, which answers 4.
	await store.handled(id(3), `In-Reply-To: ${id(4)}\n`);
	const reply = store.message(id(91), `In-Reply-To: ${id(3)}\n`);
	await store.put(store.box('alpha', 'inbox', `${id(91)}.md`), reply);
	await store.put(store.at('attention', 'question.json'), `{"mail":"${id(5)}"}`);
	await store.put(store.box('alpha', 'delivery', 'pending-read', `${id(6)}.json`), '{}');
	await store.put(store.at('runtime', 'beta', 'response-watchdog-relay.json'), `["${id(7)}"]`);
	await store.put(store.at('runtime', 'alpha', 'checkpoint-package.json'), `["${id(8)}"]`);
	await store.wake(
		{ source: 'mail', key: 'inbox', through: 0, ids: [id(9)] },
		{ state: 'uncertain' },
	);
	await store.remove(store.box('alpha', 'delivery', `${id(10)}.read`));
	await link(
		store.box('alpha', 'archive', `${id(11)}.md`),
		store.box('alpha', 'archive', 'second-name'),
	);
	await store.put(store.box('alpha', 'archive', `${id(12)}.md`), 'not a message');
	await store.release();
	const seat = await store.pass();
	expect(seat.mail).toEqual({
		remove: 0,
		keep: {
			'not handled': 1,
			hold: 1,
			'reply chain': 3,
			'still referenced': 3,
			'read status pending': 1,
			'wake record': 1,
			'no read marker': 1,
			'unusual file': 1,
			unreadable: 1,
		},
	});
	expect(await archived()).toHaveLength(13);
});

test('a question stays while its answer is unhandled, though it lies in the other mailbox', async () => {
	// Alpha asks 1, beta answers with 2, alpha asks again with 3, and beta's answer 4 is waiting.
	await store.handledBy('beta', id(1));
	await store.handledBy('alpha', id(2), id(1));
	await store.handledBy('beta', id(3), id(2));
	await store.put(store.box('alpha', 'inbox', `${id(4)}.md`), store.sent('alpha', id(4), id(3)));
	// Alpha holds 6, which answers 5 in beta's mailbox. Nothing needs 7.
	await store.handledBy('beta', id(5));
	await store.put(store.box('alpha', 'inbox', `${id(6)}.md`), 'broken header, so only the hold');
	await store.put(
		store.box('alpha', 'archive', `${id(6)}.md`),
		store.sent('alpha', id(6), id(5)),
	);
	await store.put(store.box('alpha', 'holds', `${id(90)}.json`), `{"messageId":"${id(6)}"}`);
	await store.handledBy('beta', id(7));
	await store.release();
	const alpha = await store.pass();
	expect(alpha.mail).toEqual({ remove: 0, keep: { 'not handled': 3, 'reply chain': 1 } });
	expect(await store.names('mailboxes', 'beta', 'archive')).toEqual([
		`${id(1)}.md`,
		`${id(3)}.md`,
		`${id(5)}.md`,
	]);
	// Once the answers are handled, the whole exchange goes, whichever mailbox is first.
	await store.remove(store.box('alpha', 'inbox', `${id(4)}.md`));
	await store.remove(store.box('alpha', 'inbox', `${id(6)}.md`));
	await store.remove(store.box('alpha', 'holds', `${id(90)}.json`));
	await store.pass();
	expect(await store.names('mailboxes', 'beta', 'archive')).toEqual([]);
});

test('a chain whose read failed is followed from the start again', async () => {
	// 4 waits in alpha's inbox and answers 3, which answers 2, which answers 1.
	await store.handledBy('beta', id(1));
	await store.handledBy('alpha', id(2), id(1));
	await store.handledBy('beta', id(3), id(2));
	const needs = await mailNeeds();
	const parent = store.box('alpha', 'archive', `${id(2)}.md`);
	await store.remove(parent);
	await mkdir(parent);
	await store.put(store.box('alpha', 'inbox', `${id(4)}.md`), store.sent('alpha', id(4), id(3)));
	expect(await needs.refresh().then(String, () => 'failed')).toBe('failed');
	await rmdir(parent);
	await store.handledBy('alpha', id(2), id(1));
	await needs.refresh();
	expect([...needs.context].sort()).toEqual([id(1), id(2), id(3)]);
});

test('one message that cannot be deleted is reported and the rest still go', async () => {
	await store.handled(id(1));
	await store.handled(id(2));
	// A folder in the lock's place makes every attempt on this message fail.
	await mkdir(store.box('alpha', 'delivery', `${id(1)}.handling.lock`), { recursive: true });
	await store.release();
	const seat = await store.pass();
	expect(seat.mail).toEqual({ remove: 1, keep: { 'could not be deleted': 1 } });
	expect(seat.problem).toBe('1 files could not be checked or deleted.');
	expect(await archived()).toEqual([`${id(1)}.md`]);
});

test("a card written before a later seat is reached keeps that seat's mail", async () => {
	await store.handled(id(1));
	await store.release();
	const references = await mailReferences();
	await store.put(store.at('board', 'state.json'), `{"body":"${id(1)}"}`);
	const tally = retentionTally({ stopped: () => false, pauseMs: 0 });
	await retainMail('alpha', tally, {
		now: LATER,
		apply: true,
		references,
		needs: await mailNeeds(),
		protectedIds: new Set(),
		listed: new Map(),
		wakeMail: new Set(),
	});
	expect(tally.count).toEqual({ remove: 0, keep: { 'still referenced': 1 } });
});

test('a card keeps the mail it names, shortened or retired, and the list keeps the rest', async () => {
	const named = 'abcdef01-0000-4000-8000-000000000001';
	const retired = 'abcdef02-0000-4000-8000-000000000002';
	for (const key of [named, retired, id(3), id(4)]) await store.handled(key);
	await store.put(store.at('board', 'state.json'), '{"body":"see mailabcdef01."}');
	await store.put(store.at('board', 'history', 'old.json'), `{"body":"${retired}"}`);
	await store.put(
		store.at('settings', 'retention-protected.json'),
		JSON.stringify({ version: 1, ids: [id(3)] }),
	);
	await store.release('required');
	expect((await store.pass()).mail).toEqual({
		remove: 1,
		keep: { 'still referenced': 2, protected: 1 },
	});
});

test('nothing is deleted without a release, or without a required list', async () => {
	await store.handled(id(1));
	await expect(store.pass()).rejects.toThrow('Alpha was not visited.');
	await store.release('required');
	await expect(store.pass()).rejects.toThrow('protected mail list is missing');
	await store.put(store.at('settings', 'retention-protected.json'), '{"version":1,"ids":[]}');
	await expect(store.pass()).rejects.toThrow('protected mail list is unreadable');
	await store.put(store.at('settings', 'retention.json'), 'broken');
	await expect(store.pass()).rejects.toThrow('release is unreadable');
	expect(await archived()).toEqual([`${id(1)}.md`]);
});

test('counting chooses the same mail and writes nothing', async () => {
	await store.handled(id(1));
	await store.handled(id(2));
	await store.put(store.at('claims', 'alpha.md'), `About ${id(2)}`);
	const before = await store.snapshot();
	const counted = await store.pass('count');
	expect(await store.snapshot()).toEqual(before);
	await store.release();
	expect(await store.pass()).toEqual(counted);
	expect(counted.mail).toEqual({ remove: 1, keep: { 'still referenced': 1 } });
	process.env.SUMMON_AGENT = 'alpha';
	try {
		await expect(store.pass('count')).rejects.toThrow('human operator only');
	} finally {
		delete process.env.SUMMON_AGENT;
	}
});

test('a redirected folder or an unreadable reference file stops the pass', async () => {
	await store.handled(id(1));
	await store.release();
	const outside = store.at('..', 'outside');
	await rename(store.box('alpha', 'archive'), outside);
	const type = process.platform === 'win32' ? 'junction' : 'dir';
	await symlink(outside, store.box('alpha', 'archive'), type);
	// Its mail may answer anybody's, so no other mailbox is cleaned either.
	await expect(store.pass()).rejects.toThrow('redirected');
	expect(await readFile(`${outside}/${id(1)}.md`, 'utf8')).toContain('Fixture text');
	await mkdir(store.at('claims', 'alpha.md'), { recursive: true });
	await expect(store.pass()).rejects.toThrow('could not be checked');
});

test('a closing window stops before the next message', async () => {
	await store.handled(id(1));
	await store.handled(id(2));
	await store.release();
	let checks = 0;
	const seat = await store.pass('delete', LATER, () => (checks += 1) > 2);
	expect(seat.mail).toEqual({ remove: 1, keep: { stopped: 1 } });
	expect(await archived()).toEqual([`${id(2)}.md`]);
});
