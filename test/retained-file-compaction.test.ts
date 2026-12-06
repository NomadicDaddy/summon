import { expect, test } from 'bun:test';
import { rejects } from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
	compactRetainedFiles,
	observeRetainedFile,
	restoreRetainedFiles,
} from '../src/retained-file-compaction.ts';
import { packedFile, retainedFileNames, retainedText } from '../src/retained-files.ts';
import { mailHarness } from './fixtures/mail-harness.ts';

const names = [
	'3e080fa1-3b68-4ec8-a9bb-bdfe2fd60001.md',
	'3e080fa1-3b68-4ec8-a9bb-bdfe2fd60002.md',
];
const contents = ['first record 📮', ''];

test('copied records survive a conversion interruption and exact restore', async () => {
	const dir = await mkdtemp(join(await realpath(tmpdir()), 'summon-retained-'));
	try {
		for (const [index, name] of names.entries())
			await writeFile(join(dir, name), contents[index] ?? '');
		const candidates = await Promise.all(
			names.map(async (name) => {
				const proof = await observeRetainedFile(dir, name);
				if (!proof) throw new Error('Missing copied fixture.');
				return proof;
			}),
		);
		let checks = 0;
		const allow = (): Promise<void> => Promise.resolve();
		await rejects(
			compactRetainedFiles(dir, candidates, () => {
				checks++;
				return checks === 5 ? Promise.reject(new Error('Writer returned')) : allow();
			}),
			/Writer returned/,
		);
		await rejects(readFile(join(dir, names[0] ?? '')), { code: 'ENOENT' });
		expect(await readFile(join(dir, names[1] ?? ''), 'utf8')).toBe('');
		expect((await retainedFileNames(dir)).sort()).toEqual([...names].sort());
		expect(await retainedText(join(dir, names[0] ?? ''))).toBe(contents[0]);

		await compactRetainedFiles(dir, candidates, allow);
		for (const [index, name] of names.entries()) {
			await rejects(readFile(join(dir, name)), { code: 'ENOENT' });
			expect(await retainedText(join(dir, name))).toBe(contents[index]);
		}
		const slice = await packedFile(join(dir, names[0] ?? ''), 6, 6);
		expect(Buffer.from(slice?.bytes ?? []).toString()).toBe('record');

		await restoreRetainedFiles(dir, candidates, allow);
		await restoreRetainedFiles(dir, candidates, allow);
		for (const [index, name] of names.entries()) {
			const restored = await observeRetainedFile(dir, name);
			expect(restored?.sha256).toBe(candidates[index]?.sha256);
			expect(await readFile(join(dir, name), 'utf8')).toBe(contents[index] ?? '');
		}
		await writeFile(join(dir, names[0] ?? ''), 'new input');
		await rejects(
			restoreRetainedFiles(dir, candidates, allow),
			/would overwrite a different file/,
		);
		await rejects(compactRetainedFiles(dir, candidates, allow), /differs from the preview/);
		expect(await retainedText(join(dir, names[0] ?? ''))).toBe('new input');
	} finally {
		await rm(dir, { recursive: true });
	}
});

test('owned mail history, archival acknowledgement and sent status read packed records', async () => {
	const fixture = await mailHarness();
	try {
		const sent = await fixture.run(
			['--mail', 'send-self', 'beta', 'Copied proof 📮.'],
			'alpha',
		);
		expect(sent.code).toBe(0);
		const { id } = JSON.parse(sent.out) as { id: string };
		expect((await fixture.run(['--mail', 'receive'], 'beta')).code).toBe(0);
		expect((await fixture.run(['--mail', 'confirm', id, 'Confirmed.'], 'beta')).code).toBe(0);
		expect((await fixture.run(['--mail', 'ack-self', id], 'beta')).code).toBe(0);

		const mailboxes = join(await realpath(fixture.records), 'mailboxes');
		for (const entry of [
			{ owner: 'alpha', directory: 'sent-status', names: [`${id}.json`] },
			{ owner: 'beta', directory: 'delivery', names: [`${id}.read`, `${id}.confirmed`] },
			{ owner: 'beta', directory: 'archive', names: [`${id}.md`] },
		]) {
			const directory = join(mailboxes, entry.owner, entry.directory);
			const candidates = await Promise.all(
				entry.names.map(async (name) => {
					const candidate = await observeRetainedFile(directory, name);
					if (!candidate) throw new Error('Fixture record is missing.');
					return candidate;
				}),
			);
			await compactRetainedFiles(directory, candidates, () => Promise.resolve());
		}
		const history = await fixture.run(['--mail', 'history'], 'beta');
		expect(history.code).toBe(0);
		expect(history.out).toContain('Copied proof 📮.');
		const chunk = await fixture.run(
			['--mail', 'read-history', id, '--offset', '0', '--limit', '4096'],
			'beta',
		);
		expect(chunk.code).toBe(0);
		expect(chunk.out).toContain('Copied proof 📮.');
		expect((await fixture.run(['--mail', 'history'], 'alpha')).out).not.toContain(
			'Copied proof',
		);
		const status = await fixture.run(['--mail', 'sent-status', id], 'alpha');
		expect(status.code).toBe(0);
		expect(status.out).toContain('recorded-read');
		expect((await fixture.run(['--mail', 'sent-status', id], 'beta')).out).toContain('unknown');
		const confirm = await fixture.run(['--mail', 'confirm', id, 'Repeated.'], 'beta');
		expect(confirm.code).not.toBe(0);
		expect(confirm.error || confirm.out).toContain('already confirmed');
	} finally {
		await fixture.dispose();
	}
});

test('bulk archive preview keeps inbox receipts with packed conflicts or confirmations', async () => {
	const fixture = await mailHarness();
	try {
		const root = join(await realpath(fixture.records), 'mailboxes', 'beta');
		const inbox = join(root, 'inbox');
		const archive = join(root, 'archive');
		const delivery = join(root, 'delivery');
		await Promise.all(
			[inbox, archive, delivery].map((path) => mkdir(path, { recursive: true })),
		);
		const [conflict, confirmed] = names.map((name) => name.slice(0, -3));
		for (const id of [conflict, confirmed]) {
			await writeFile(
				join(inbox, `${id}.md`),
				`From: alpha\nTo: beta\nSent: 2026-12-06T18:00:00Z\nID: ${id}\nKind: receipt\n\nFixture.`,
			);
			await writeFile(join(delivery, `${id}.read`), '2026-12-06T18:00:00Z');
		}
		await writeFile(join(archive, `${conflict}.md`), 'Different retained content');
		await writeFile(join(delivery, `${confirmed}.confirmed`), 'confirmed');
		for (const [directory, fileNames] of [
			[archive, [`${conflict}.md`]],
			[delivery, [`${conflict}.read`, `${confirmed}.read`, `${confirmed}.confirmed`]],
		] as const) {
			const records = await Promise.all(
				fileNames.map(async (name) => {
					const proof = await observeRetainedFile(directory, name);
					if (!proof) throw new Error('Missing packed bulk archive fixture.');
					return proof;
				}),
			);
			await compactRetainedFiles(directory, records, () => Promise.resolve());
		}
		const result = await fixture.run(['--mail', 'bulk-archive', 'preview'], 'beta');
		expect(result.error).toBe('');
		expect(result.code).toBe(0);
		const { rows, candidateCount } = JSON.parse(result.out) as {
			rows: { id: string; disposition: string; reason: string }[];
			candidateCount: number;
		};
		expect(candidateCount).toBe(0);
		expect(rows.map(({ reason }) => reason)).toEqual([
			'archive-target-present',
			'receipt-confirmation-uncertain',
		]);
	} finally {
		await fixture.dispose();
	}
});
