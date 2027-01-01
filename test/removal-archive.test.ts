import type { Dirent } from 'node:fs';

import { afterEach, beforeEach, expect, test } from 'bun:test';
import {
	chmod,
	copyFile,
	mkdir,
	mkdtemp,
	open,
	readdir,
	readFile,
	rm,
	symlink,
	writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { missing } from '../src/mail-files.ts';
import { sendMessage, withDeliveryLock } from '../src/mailbox.ts';
import { archiveBeforeRemoval, moveOntoArchive } from '../src/removal-archive.ts';
import { removeAgent } from '../src/remove.ts';
import { mailHarness } from './fixtures/mail-harness.ts';

let root: string;
let archive: string;
const sources = (): [string, string][] => [
	[join(root, 'ada.json'), 'ada.json'],
	[join(root, 'ada.png'), 'ada.png'],
	[join(root, 'mail'), 'mailbox'],
];
const copy = (from: string, to: string): Promise<void> => copyFile(from, to);
const flush = (): Promise<void> => Promise.resolve();
const failure = (work: Promise<void>): Promise<string> =>
	work.then(
		() => 'none',
		(error: unknown) => String(error),
	);

beforeEach(async () => {
	root = await mkdtemp(join(tmpdir(), 'summon-removal-archive-'));
	archive = join(root, 'archives', 'ada-1');
	await mkdir(join(root, 'mail', 'inbox'), { recursive: true });
	await mkdir(join(root, 'mail', 'empty'));
	await writeFile(join(root, 'ada.json'), '{"name":"ada"}');
	for (let number = 0; number < 40; number++)
		await writeFile(join(root, 'mail', 'inbox', `${number}.md`), `Message ${number}`);
});
afterEach(async () => {
	await rm(root, { recursive: true, force: true, maxRetries: 3 });
});

test('every copy is on the disk before archive.json says that the archive is complete', async () => {
	const flushed: string[] = [];
	await archiveBeforeRemoval('ada', archive, sources(), {
		copy,
		flush: async (path) => {
			expect(await Bun.file(join(archive, 'archive.json')).exists()).toBe(false);
			flushed.push(path);
		},
	});
	expect(flushed).toHaveLength(41);
	expect(new Set(flushed).size).toBe(41);
	expect(JSON.parse(await readFile(join(archive, 'archive.json'), 'utf8'))).toMatchObject({
		name: 'ada',
		status: 'saved',
	});
	// The icon that never existed is left out, and an empty folder is no failure.
	expect((await readdir(archive)).sort()).toEqual(['ada.json', 'archive.json', 'mailbox']);
});

test('a write-protected original is archived like any other', async () => {
	await chmod(join(root, 'ada.json'), 0o400);
	await archiveBeforeRemoval('ada', archive, sources());
	expect(await readFile(join(archive, 'ada.json'), 'utf8')).toBe('{"name":"ada"}');
	await chmod(join(root, 'ada.json'), 0o600);
});

test.each([
	['a failed flush', { copy, flush: () => Promise.reject(new Error('the disk said no')) }, 'no'],
	[
		'a differing copy',
		{
			copy: async (from: string, to: string) => {
				await copy(from, to);
				if (to.endsWith('7.md')) await writeFile(to, 'Massage 7');
			},
			flush,
		},
		'7.md',
	],
	[
		'an absent copy',
		{
			copy: async (from: string, to: string) => {
				if (!to.endsWith('9.md')) await copy(from, to);
			},
			flush,
		},
		'9.md',
	],
])('%s says so, names the file and leaves no half archive', async (_name, disk, named) => {
	const said = await failure(archiveBeforeRemoval('ada', archive, sources(), disk));
	expect(said).toContain('Nothing was removed');
	expect(said).toContain(named);
	expect(await readdir(join(root, 'mail', 'inbox'))).toHaveLength(40);
	expect(await readdir(archive).catch((error: unknown) => missing(error))).toBe(true);
});

test('a teammate whose mail cannot be archived keeps everything', async () => {
	const fixture = await mailHarness();
	const previous = process.env.SUMMON_HOME;
	process.env.SUMMON_HOME = fixture.records;
	try {
		const id = await sendMessage('beta', 'alpha', 'Keep me');
		await writeFile(join(fixture.records, 'alpha.md'), 'Durable notes');
		await symlink(root, join(fixture.records, 'mailboxes', 'alpha', 'elsewhere'), 'junction');
		expect(await failure(removeAgent('alpha', true))).toContain('elsewhere');
		for (const path of ['alpha.json', 'alpha.md', `mailboxes/alpha/inbox/${id}.md`])
			expect(await Bun.file(join(fixture.records, path)).exists()).toBe(true);
		expect(await readdir(join(fixture.records, 'archives'))).toEqual([]);
	} finally {
		if (previous === undefined) delete process.env.SUMMON_HOME;
		else process.env.SUMMON_HOME = previous;
		await fixture.dispose();
	}
});

/** A team with alpha and beta, and every file, finished or not, in alpha's two mailboxes. */
async function withTeam(
	work: (team: {
		records: string;
		inbox: string;
		live: () => Promise<string[]>;
		archived: () => Promise<string[]>;
	}) => Promise<void>,
): Promise<void> {
	const fixture = await mailHarness();
	const previous = process.env.SUMMON_HOME;
	process.env.SUMMON_HOME = fixture.records;
	const mail = async (folder: string): Promise<string[]> =>
		(await readdir(folder, { recursive: true, withFileTypes: true }).catch((): Dirent[] => []))
			.filter((entry) => entry.isFile())
			.map((entry) => entry.name);
	const inbox = join(fixture.records, 'mailboxes', 'alpha', 'inbox');
	try {
		await work({
			records: fixture.records,
			inbox,
			live: () => mail(dirname(inbox)),
			archived: async () => {
				const [name = 'missing'] = await readdir(join(fixture.records, 'archives'));
				return mail(join(fixture.records, 'archives', name, 'mailbox'));
			},
		});
	} finally {
		if (previous === undefined) delete process.env.SUMMON_HOME;
		else process.env.SUMMON_HOME = previous;
		await fixture.dispose();
	}
}

/** How many are at alpha's delivery lock: the test, which holds it, and everyone after. */
async function waiting(records: string): Promise<number> {
	return (await readdir(records)).filter((file) => /delivery-lock\..*pending$/.test(file)).length;
}

async function until(reached: () => Promise<boolean>): Promise<void> {
	while (!(await reached())) await Bun.sleep(5);
}

test('every message sent while a teammate is archived is in the archive or refused', () =>
	withTeam(async ({ archived, live }) => {
		const sent: string[] = [];
		const refused: string[] = [];
		const archiving = new AbortController();
		const senders = Array.from({ length: 4 }, async () => {
			while (!archiving.signal.aborted)
				await sendMessage('beta', 'alpha', 'On its way').then(
					(id) => sent.push(id),
					(error: unknown) => refused.push(String(error)),
				);
		});
		while (sent.length < 20) await Bun.sleep(5);
		await removeAgent('alpha', true);
		// Not only once every sender is done: from this moment on nothing may appear.
		expect(await live()).toEqual([]);
		while (refused.length < 20) await Bun.sleep(5);
		archiving.abort();
		await Promise.all(senders);
		const kept = new Set(await archived());
		expect(sent.filter((id) => !kept.has(`${id}.md`))).toEqual([]);
		expect(await live()).toEqual([]);
	}));

test.each([
	['gone', {}],
	['somebody else', {}],
	['gone', { id: '00000000-0000-4000-8000-000000000001' }],
] as const)(
	'a message under way leaves nothing once its recipient is %s, sent with %o',
	(recipient, options) =>
		withTeam(async ({ records, live }) => {
			const record = join(records, 'alpha.json');
			let sending = Promise.resolve('not started');
			await withDeliveryLock('alpha', async () => {
				sending = sendMessage('beta', 'alpha', 'Too late', options).catch(String);
				await until(async () => (await waiting(records)) === 2);
				const text = await readFile(record, 'utf8');
				await rm(record);
				if (recipient === 'somebody else')
					await writeFile(
						record,
						JSON.stringify({
							...(JSON.parse(text) as object),
							createdAt: '2027-01-01T00:00:00.000Z',
						}),
					);
			});
			expect(await sending).toContain('alpha was removed meanwhile');
			expect(await live()).toEqual([]);
			expect(await readdir(join(records, 'mailboxes')).catch(() => [])).not.toContain(
				'alpha',
			);
		}),
);

test('a failed copy waits for the others before the unfinished archive goes', async () => {
	const report = await failure(
		archiveBeforeRemoval('ada', archive, sources(), {
			copy: async (from, to) => {
				if (from.endsWith('9.md')) throw new Error('disk full');
				if (from.endsWith('.md')) await Bun.sleep(50);
				await mkdir(dirname(to), { recursive: true });
				await copy(from, to);
			},
			flush,
		}),
	);
	expect(report).toContain('disk full');
	await Bun.sleep(100);
	expect(await readdir(archive).catch((error: unknown) => missing(error))).toBe(true);
});

test.each(['left-behind.md', 'left-behind.tmp'])(
	'a file whose sender stopped right after writing it goes into the archive: %s',
	(left) =>
		withTeam(async ({ records, inbox, live, archived }) => {
			await sendMessage('beta', 'alpha', 'Before');
			let removing = Promise.resolve();
			await withDeliveryLock('alpha', async () => {
				removing = removeAgent('alpha', true);
				// The copy is made, and the removal waits for this delivery before it takes the mailbox.
				await until(async () => (await waiting(records)) === 2);
				expect(await live()).toHaveLength(1);
				expect(await archived()).toHaveLength(1);
				await mkdir(inbox, { recursive: true });
				await writeFile(join(inbox, left), 'Written, and then the sender stopped');
			});
			await removing;
			expect(await live()).toEqual([]);
			expect(await archived()).toContain(left);
		}),
);

test('a late change and a late message go along when the originals are moved', async () => {
	await archiveBeforeRemoval('ada', archive, sources());
	await writeFile(join(root, 'mail', 'inbox', '7.md'), 'Message 7, changed');
	await writeFile(join(root, 'mail', 'inbox', 'late.md'), 'Late');
	await moveOntoArchive(join(root, 'mail'), join(archive, 'mailbox'));
	const inbox = join(archive, 'mailbox', 'inbox');
	expect(await readdir(inbox)).toHaveLength(41);
	expect(await readFile(join(inbox, '7.md'), 'utf8')).toBe('Message 7, changed');
	expect(await readdir(root)).not.toContain('mail');
	// Nothing there is no failure.
	await moveOntoArchive(join(root, 'mail'), join(archive, 'mailbox'));
});

test('a file that is open for a moment only delays the move', async () => {
	await archiveBeforeRemoval('ada', archive, sources());
	const reader = await open(join(root, 'mail', 'inbox', '3.md'), 'r');
	const work = moveOntoArchive(join(root, 'mail'), join(archive, 'mailbox'));
	await Bun.sleep(300);
	await reader.close();
	await work;
	expect(await readdir(root)).not.toContain('mail');
});
