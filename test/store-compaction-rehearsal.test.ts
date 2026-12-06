import { expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { link, mkdir, readdir, readFile, symlink, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { checkpointHash } from '../src/checkpoint-package-model.ts';
import { compactRetainedFiles, observeRetainedFile } from '../src/retained-file-compaction.ts';
import { saveWakeOutcome } from '../src/wake-delivery-store.ts';
import { deliverWakeParts } from '../src/wake-delivery.ts';
import { mailHarness } from './fixtures/mail-harness.ts';

test('operator rehearsal compacts three families on a second copy and preserves its source', async () => {
	const fixture = await mailHarness();
	try {
		const root = fixture.records;
		const runtime = join(root, 'runtime', 'alpha');
		const wakes = join(runtime, 'wake-deliveries');
		const archive = join(root, 'mailboxes', 'alpha', 'archive');
		const delivery = join(root, 'mailboxes', 'alpha', 'delivery');
		const statuses = join(root, 'mailboxes', 'alpha', 'sent-status');
		const operator = { SUMMON_HOME: join(fixture.root, 'selected-elsewhere') };
		const command = ['--store-retention', 'rehearse', '--copy', root, '--owner', 'alpha'];
		const nonexistent = await fixture.run([...command.slice(0, -1), 'unknown'], '', operator);
		expect(nonexistent.code).not.toBe(0);
		expect(nonexistent.error).toContain('selected owner');
		const unrelatedFolder = join(fixture.root, 'empty detached folder');
		await mkdir(unrelatedFolder);
		const emptyFolder = await fixture.run(
			['--store-retention', 'rehearse', '--copy', unrelatedFolder, '--owner', 'alpha'],
			'',
			operator,
		);
		expect(emptyFolder.code).not.toBe(0);
		expect(emptyFolder.error).toContain('selected owner');
		const verifiedZero = await fixture.run(command, '', operator);
		expect(verifiedZero.code).toBe(0);
		expect(JSON.parse(verifiedZero.out) as unknown).toMatchObject({
			coverage: { mail: { complete: true, keptByReason: {} } },
			report: [
				{ family: 'mail', compacted: 0, kept: 0 },
				{ family: 'wake', compacted: 0, kept: 0 },
			],
		});
		await Promise.all(
			[wakes, archive, delivery, statuses].map((path) => mkdir(path, { recursive: true })),
		);
		const timestamp = '2026-11-29T02:00:00.000Z';
		const copiedSources = new Map<string, string>();
		async function seed(path: string, value: string) {
			copiedSources.set(path, value);
			await writeFile(path, value);
		}
		for (let index = 0; index < 4; index++) {
			const id = randomUUID();
			await seed(
				join(archive, `${id}.md`),
				`From: beta\nTo: alpha\nSent: ${timestamp}\nID: ${id}\nKind: receipt\n\nFixture.`,
			);
			await seed(join(delivery, `${id}.read`), timestamp);
			await seed(join(statuses, `${randomUUID()}.json`), 'unrecognized fixture record');
			const sent = randomUUID();
			await seed(
				join(statuses, `${sent}.json`),
				JSON.stringify({ id: sent, to: 'beta', published: true, readAt: timestamp }),
			);
			const nonce = `historical-${index}`;
			const targets = [{ source: 'readiness', key: nonce, through: 0, ids: [] }];
			const wakeId = checkpointHash(['alpha', nonce, targets]);
			await seed(join(runtime, `${nonce}.ready`), nonce);
			await seed(
				join(wakes, `${wakeId}.json`),
				JSON.stringify({
					version: 1,
					id: wakeId,
					owner: 'alpha',
					nonce,
					stage: 'notification delivery',
					targets,
					state: 'provider-submitted',
					attempts: 1,
					retryAt: 0,
					createdAt: timestamp,
					updatedAt: timestamp,
				}),
			);
			if (index === 0) await seed(join(runtime, `${nonce}.wake-delivery`), wakeId);
		}
		const contradictory = randomUUID();
		await seed(
			join(statuses, `${contradictory}.json`),
			JSON.stringify({
				id: contradictory,
				to: 'beta',
				published: false,
				readAt: timestamp,
			}),
		);
		const held = randomUUID();
		const unknown = randomUUID();
		for (const id of [held, unknown]) {
			await seed(
				join(archive, `${id}.md`),
				`From: beta\nTo: alpha\nSent: ${timestamp}\nID: ${id}\nKind: receipt\n\nKeep.`,
			);
			await seed(join(delivery, `${id}.read`), timestamp);
		}
		const unprojected = randomUUID();
		await seed(
			join(archive, `${unprojected}.md`),
			`From: beta\nTo: alpha\nSent: ${timestamp}\nID: ${unprojected}\nKind: request\n\nSender projection is missing.`,
		);
		await seed(join(delivery, `${unprojected}.read`), timestamp);
		const electron = join(root, 'runtime', 'team-window');
		const images = join(root, 'room', 'images');
		await Promise.all([electron, images].map((path) => mkdir(path, { recursive: true })));
		await writeFile(join(electron, 'Cookies'), Uint8Array.of(0xff, 0xfe));
		await writeFile(join(images, 'fixture.png'), Uint8Array.of(0xff, 0xfe));
		const holds = join(root, 'mailboxes', 'alpha', 'holds');
		await mkdir(holds);
		const holdId = randomUUID();
		await seed(
			join(holds, `${holdId}.json`),
			JSON.stringify({
				id: holdId,
				agent: 'alpha',
				messageId: held,
				sender: 'beta',
				reason: 'fixture',
				proposal: 'fixture',
				digest: 'fixture',
				createdAt: timestamp,
				decision: 'pending',
				userReference: '',
			}),
		);
		await seed(
			join(runtime, 'retained-references.json'),
			JSON.stringify({ olderReceipt: unknown }),
		);
		const previous = Bun.spawn([process.execPath, '-e', ''], {
			stdout: 'ignore',
			stderr: 'ignore',
		});
		expect(await previous.exited).toBe(0);
		const nonce = randomUUID();
		const pending = join(runtime, `rest.json.lock.${randomUUID()}.pending`);
		const reaped = join(runtime, `rest.json.lock.${nonce}.reaped`);
		await seed(pending, JSON.stringify({ pid: previous.pid, nonce }));
		await link(pending, reaped);

		const refused = await fixture.run(command, 'alpha');
		expect(refused.code).not.toBe(0);
		expect(refused.error).toContain('human operator only');
		const selected = await fixture.run(command);
		expect(selected.code).not.toBe(0);
		expect(selected.error).toContain('Supply a detached store copy');
		const result = await fixture.run(command, '', operator);
		expect(result.error).toBe('');
		expect(result.code).toBe(0);
		const { report, completeLinks } = JSON.parse(result.out) as {
			completeLinks: boolean;
			report: {
				family: string;
				area: string;
				before: { files: number };
				after: { files: number };
				restored: number;
				kept?: number;
			}[];
		};
		expect(completeLinks).toBe(true);
		const counts = report.map(({ family, before, after, restored }) => [
			family,
			before.files,
			after.files,
			restored,
		]);
		expect(counts).toEqual([
			['mail', 4, 1, 4],
			['mail', 4, 1, 4],
			['mail', 4, 1, 4],
			['wake', 3, 1, 3],
			['lock', 2, 0, 2],
		]);
		expect(report.find(({ area }) => area.endsWith('archive'))?.kept).toBe(3);
		expect(report.find(({ area }) => area.endsWith('sent-status'))?.kept).toBe(5);
		for (const [path, value] of copiedSources) expect(await readFile(path, 'utf8')).toBe(value);
		expect(await readFile(reaped, 'utf8')).toBe(copiedSources.get(pending) ?? '');
		expect(await readdir(wakes)).toHaveLength(4);
		const unreadableReference = join(runtime, 'opaque-reference.bin');
		await writeFile(unreadableReference, Uint8Array.of(0xff, 0xfe));
		const incomplete = await fixture.run(command, '', operator);
		expect(incomplete.code).toBe(0);
		const withheld = JSON.parse(incomplete.out) as {
			coverage: { mail: { complete: boolean; keptByReason: Record<string, number> } };
			report: { family: string; compacted?: number }[];
		};
		expect(withheld.coverage.mail.complete).toBe(false);
		expect(withheld.coverage.mail.keptByReason['reference-graph-incomplete']).toBeGreaterThan(
			0,
		);
		expect(withheld.report.find(({ family }) => family === 'mail')?.compacted).toBe(0);
		await unlink(unreadableReference);
		const unrelated = join(fixture.root, 'other integrations');
		await mkdir(join(unrelated, 'telegram-state'), { recursive: true });
		const linked = join(root, 'integrations');
		await symlink(unrelated, linked, process.platform === 'win32' ? 'junction' : 'dir');
		try {
			const alias = await fixture.run(command, '', operator);
			expect(alias.code).not.toBe(0);
			expect(alias.error).toContain('linked or unrecognized path');
		} finally {
			await unlink(linked);
		}
	} finally {
		await fixture.dispose();
	}
});

test('an exact wake replay reads the compacted terminal outcome before provider input', async () => {
	const fixture = await mailHarness();
	const original = process.env.SUMMON_HOME;
	const originalAgent = process.env.SUMMON_AGENT;
	try {
		delete process.env.SUMMON_AGENT;
		process.env.SUMMON_HOME = fixture.records;
		const nonce = 'test-launch';
		const target = { source: 'readiness' as const, key: nonce, through: 0, ids: [] };
		const id = checkpointHash(['alpha', nonce, [target]]);
		const directory = join(fixture.records, 'runtime', 'alpha', 'wake-deliveries');
		await saveWakeOutcome(
			{
				version: 1,
				id,
				owner: 'alpha',
				nonce,
				stage: 'notification delivery',
				targets: [target],
				state: 'acknowledged',
				attempts: 1,
				retryAt: 0,
				createdAt: '2026-11-29T02:00:00.000Z',
				updatedAt: '2026-11-29T02:00:00.000Z',
			},
			false,
		);
		const candidate = await observeRetainedFile(directory, `${id}.json`);
		if (!candidate) throw new Error('Missing wake fixture.');
		await compactRetainedFiles(directory, [candidate], () => Promise.resolve());
		let sent = 0;
		expect(
			await deliverWakeParts(
				'alpha',
				nonce,
				[
					{
						target,
						text: '',
						needed: () => Promise.resolve(true),
						acknowledged: () => Promise.resolve(false),
						mark: () => Promise.resolve(),
					},
				],
				() => {
					sent++;
					return Promise.resolve();
				},
				() => Promise.resolve(true),
			),
		).toBe('none');
		expect(sent).toBe(0);
		expect(await readdir(directory)).toEqual(['.retained-v1.sqlite']);
	} finally {
		if (original === undefined) delete process.env.SUMMON_HOME;
		else process.env.SUMMON_HOME = original;
		if (originalAgent === undefined) delete process.env.SUMMON_AGENT;
		else process.env.SUMMON_AGENT = originalAgent;
		await fixture.dispose();
	}
});
