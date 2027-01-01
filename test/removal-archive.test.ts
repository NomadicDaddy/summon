import { afterEach, beforeEach, expect, test } from 'bun:test';
import { mkdir, open, readdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { sendMessage } from '../src/mailbox.ts';
import { archiveBeforeRemoval } from '../src/removal-archive.ts';
import { removeAgent } from '../src/remove.ts';
import { mailHarness } from './fixtures/mail-harness.ts';

let fixture: Awaited<ReturnType<typeof mailHarness>>;
const previous = process.env.SUMMON_HOME;
const at = (...parts: string[]): string => join(fixture.records, ...parts);
const exists = (...parts: string[]): Promise<boolean> => Bun.file(at(...parts)).exists();
const failure = (work: Promise<unknown>): Promise<string> =>
	work.then(
		() => 'none',
		(error: unknown) => String(error),
	);
const archive = (destination = at('archives', 'alpha-1')): Promise<void> =>
	archiveBeforeRemoval('alpha', destination, at('alpha.json'), [
		[at('alpha.md'), 'alpha.md'],
		[at('alpha.png'), 'alpha.png'],
		[at('mailboxes', 'alpha'), 'mailbox'],
	]);

beforeEach(async () => {
	fixture = await mailHarness();
	process.env.SUMMON_HOME = fixture.records;
	await writeFile(at('alpha.md'), 'Durable notes');
});
afterEach(async () => {
	if (previous === undefined) delete process.env.SUMMON_HOME;
	else process.env.SUMMON_HOME = previous;
	await fixture.dispose();
});

test('the registration is copied, the rest is moved, and an absent file is left out', async () => {
	const id = await sendMessage('beta', 'alpha', 'Keep me');
	const registration = await readFile(at('alpha.json'), 'utf8');
	await archive();
	expect((await readdir(at('archives', 'alpha-1'))).sort()).toEqual([
		'alpha.json',
		'alpha.md',
		'archive.json',
		'mailbox',
	]);
	expect(await readFile(at('archives', 'alpha-1', 'alpha.json'), 'utf8')).toBe(registration);
	expect(await exists('archives', 'alpha-1', 'mailbox', 'inbox', `${id}.md`)).toBe(true);
	expect(await exists('alpha.json')).toBe(true);
	expect(await exists('alpha.md')).toBe(false);
});

test('every message sent while a teammate is archived is kept or refused, never lost', async () => {
	const sent: string[] = [];
	let refused = 0;
	const archiving = new AbortController();
	const sender = (async () => {
		while (!archiving.signal.aborted)
			await sendMessage('beta', 'alpha', 'On its way').then(
				(id) => sent.push(id),
				() => refused++,
			);
	})();
	while (sent.length < 5) await Bun.sleep(5);
	await removeAgent('alpha', true);
	while (refused === 0) await Bun.sleep(5);
	archiving.abort();
	await sender;
	const [name = 'missing'] = await readdir(at('archives'));
	const kept = new Set([
		...(await readdir(at('archives', name, 'mailbox', 'inbox'))),
		...(await readdir(at('mailboxes', 'alpha', 'inbox')).catch(() => [])),
	]);
	expect(sent.filter((id) => !kept.has(`${id}.md`))).toEqual([]);
});

test('a mailbox that cannot be moved puts everything back and names it', async () => {
	const id = await sendMessage('beta', 'alpha', 'Keep me');
	await mkdir(at('archives', 'alpha-1', 'mailbox', 'in the way'), { recursive: true });
	const said = await failure(archive());
	expect(said).toContain('alpha was not archived. Nothing was removed.');
	expect(said).toContain(at('mailboxes', 'alpha'));
	expect(await readFile(at('alpha.md'), 'utf8')).toBe('Durable notes');
	expect(await exists('mailboxes', 'alpha', 'inbox', `${id}.md`)).toBe(true);
	expect(await readdir(at('archives'))).toEqual([]);
});

test('without its last file the archive is not complete, and everything goes back', async () => {
	await sendMessage('beta', 'alpha', 'Keep me');
	await mkdir(at('archives', 'alpha-1', 'archive.json'), { recursive: true });
	expect(await failure(archive())).toContain('Nothing was removed.');
	expect((await readdir(at('mailboxes', 'alpha', 'inbox'))).length).toBe(1);
	expect(await exists('alpha.md')).toBe(true);
});

test('an original that cannot go back stays in the archive, and the error says where', async () => {
	const archived = at('archives', 'alpha-1', 'alpha.md');
	await sendMessage('beta', 'alpha', 'Keep me');
	// The mailbox can't be moved, and the three seconds of trying leave time to take the old place.
	await mkdir(at('archives', 'alpha-1', 'mailbox', 'in the way'), { recursive: true });
	const work = failure(archive());
	while (!(await Bun.file(archived).exists())) await Bun.sleep(1);
	await mkdir(at('alpha.md', 'new'), { recursive: true });
	const said = await work;
	expect(said).toContain(`safe where they are now: ${archived}`);
	expect(await readFile(archived, 'utf8')).toBe('Durable notes');
});

test.if(process.platform === 'win32')('a file that is open for a moment only delays', async () => {
	const id = await sendMessage('beta', 'alpha', 'Keep me');
	const reader = await open(at('mailboxes', 'alpha', 'inbox', `${id}.md`), 'r');
	const work = archive();
	await Bun.sleep(300);
	await reader.close();
	await work;
	expect(await exists('archives', 'alpha-1', 'mailbox', 'inbox', `${id}.md`)).toBe(true);
});
