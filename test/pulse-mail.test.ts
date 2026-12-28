import { afterEach, beforeEach, expect, test } from 'bun:test';
import { mkdir, readFile, rmdir, stat, utimes, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { rosterInboxes, unreadMailCount } from '../src/desktop/mail-count.ts';
import { mailReader } from '../src/desktop/pulse-mail.ts';
import { PULSE_LINK_MS } from '../src/desktop/pulse-times.ts';
import { acknowledgeMessage, mailboxPath, sendMessage, WATCHDOG_MAIL } from '../src/mailbox.ts';
import { mailHarness } from './fixtures/mail-harness.ts';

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

const inboxes = () => rosterInboxes().filter(({ mailbox }) => mailbox.startsWith(fixture.records));
/** The roster lists every inbox before each reading, as it does in the window. */
async function roster(): Promise<void> {
	await unreadMailCount('alpha');
	await unreadMailCount('beta');
}
const ids = (mails: { id: string }[]): string[] => mails.map(({ id }) => id).sort();

/** The first reading looks through old mail beside the picture; this waits for what it finds. */
async function readUntil(
	read: ReturnType<typeof mailReader>,
	now: number,
	count: number,
): Promise<Awaited<ReturnType<typeof read>>> {
	for (let look = 0; look < 200; look++) {
		const mails = await read(now + look);
		if (mails.length >= count) return mails;
		await Bun.sleep(10);
	}
	throw new Error(`Pulse never found ${count} mails.`);
}

test('a mail is listed once with its ends and time, in the inbox or handled, and nothing else', async () => {
	const waiting = await sendMessage('alpha', 'beta', 'Subject: private words');
	const handled = await sendMessage('beta', 'alpha', 'More private words');
	await acknowledgeMessage('alpha', handled);
	await roster();
	const read = mailReader(inboxes);
	const mails = await readUntil(read, Date.now(), 2);
	expect(ids(mails)).toEqual([waiting, handled].sort());
	expect(mails.find(({ id }) => id === waiting)).toEqual({
		id: waiting,
		at: expect.any(Number) as number,
		from: 'alpha',
		to: 'beta',
	});
	expect(JSON.stringify(mails)).not.toContain('private');

	const next = await sendMessage('beta', 'alpha', 'A third');
	await roster();
	// Handled between the listing and the reading.
	await acknowledgeMessage('alpha', next);
	expect(ids(await read(Date.now() + 1000))).toEqual([waiting, handled, next].sort());
	expect(await read(Date.now() + 2000)).toHaveLength(3);
});

test('a notice to oneself, mail sent from outside a seat and mail older than an hour are left out', async () => {
	await sendMessage('alpha', 'alpha', 'A note to myself');
	const sent = await fixture.run(['--mail', 'send', 'alpha', 'beta', 'Written by a program']);
	expect(sent.code).toBe(0);
	const old = await sendMessage('alpha', 'beta', 'Yesterday');
	const path = join(mailboxPath('beta'), 'inbox', `${old}.md`);
	const before = new Date(Date.now() - PULSE_LINK_MS - 60_000);
	await utimes(path, before, before);
	const own = await sendMessage('beta', 'alpha', 'My own words');
	await roster();
	const read = mailReader(inboxes);
	expect(ids(await readUntil(read, Date.now(), 1))).toEqual([own]);
	expect(ids(await read(Date.now() + 1000))).toEqual([own]);
	expect(await read(Date.now() + PULSE_LINK_MS + 1000)).toEqual([]);
});

test('what Summon sends in a teammate’s name is left out, and a reply is shown', async () => {
	const request = await sendMessage('alpha', 'beta', 'Please look');
	await sendMessage('beta', 'alpha', 'Read it', { kind: 'confirmation', replyTo: request });
	await sendMessage('beta', 'alpha', 'Read', { kind: 'receipt', replyTo: request });
	await sendMessage('beta', 'alpha', `${WATCHDOG_MAIL} alert for beta`);
	const reply = await sendMessage('beta', 'alpha', 'Done', { kind: 'reply', replyTo: request });
	await roster();
	const read = mailReader(inboxes);
	expect(ids(await readUntil(read, Date.now(), 2))).toEqual([request, reply].sort());
	expect(await read(Date.now() + 1000)).toHaveLength(2);
});

test('a mail that can’t be read is reported, loses no other one and is tried again', async () => {
	const before = await sendMessage('alpha', 'beta', 'Before');
	await roster();
	const read = mailReader(inboxes);
	await readUntil(read, Date.now(), 1);
	const inbox = join(mailboxPath('beta'), 'inbox');
	const broken = join(inbox, 'aaa.md');
	await mkdir(broken);
	const first = await sendMessage('alpha', 'beta', 'One');
	const second = await sendMessage('alpha', 'beta', 'Two');
	await roster();
	// The first reading may still look through the archives, and reads no inbox until it's done.
	await Bun.sleep(100);
	expect(await read(Date.now() + 1000).catch(() => 'reported')).toBe('reported');
	expect(ids(await read(Date.now() + 2000))).toEqual([before, first, second].sort());

	await rmdir(broken);
	const third = await sendMessage('alpha', 'beta', 'Three');
	await writeFile(broken, await readFile(join(inbox, `${third}.md`)));
	await roster();
	expect(await read(Date.now() + 3000)).toHaveLength(5);
});

test('the mail command marks what comes from outside a seat, and a teammate’s own mail is not marked', async () => {
	const texts = async (agent?: string): Promise<string> => {
		const sent = await fixture.run(['--mail', 'send', 'alpha', 'beta', 'Hello'], agent);
		const id = /Queued message (\S+) /.exec(sent.out)?.[1] ?? '';
		return readFile(join(mailboxPath('beta'), 'inbox', `${id}.md`), 'utf8');
	};
	expect(await texts()).toContain('\nSent-From-Outside: yes\n\nHello\n');
	expect(await texts('alpha')).not.toContain('Sent-From-Outside');
});

test('showing a mail neither marks it as read nor moves it', async () => {
	const id = await sendMessage('alpha', 'beta', 'Still unread');
	const path = join(mailboxPath('beta'), 'inbox', `${id}.md`);
	const { mtimeMs } = await stat(path);
	await roster();
	await readUntil(mailReader(inboxes), Date.now(), 1);
	expect((await stat(path)).mtimeMs).toBe(mtimeMs);
	expect(await unreadMailCount('beta')).toBe(1);
});
