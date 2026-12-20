import { expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { mkdir, readdir, readFile, rmdir, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import type { BoardItem } from '../src/board-model.ts';

import { boardDocumentSchema } from '../src/board-model.ts';
import { card, historyFor, preview, retirementFixture } from './fixtures/board-retirement.ts';

test('normal Board commands recover capacity and preserve retired history with an isolated publication', async () => {
	const h = await retirementFixture();
	try {
		const abandoned = card(0);
		const retired = { ...card(1), revision: 2 };
		const items = Array.from({ length: 1000 }, (_, index) => card(index));
		items[1] = retired;
		const raw = await h.seed(items, [historyFor(abandoned), historyFor(retired)]);
		const legacy = historyFor(card(1));
		for (const directory of [h.board, h.backup]) {
			const history = join(directory, 'history');
			await mkdir(history);
			await writeFile(
				join(history, `${'0'.repeat(64)}.json`),
				JSON.stringify({
					version: 1,
					changes: [legacy],
				}),
			);
		}
		const refused = await h.command(['--board', 'create', '{"title":"No room"}']);
		expect(refused.error).toContain('summon --board retire preview');
		const automatic = await h.command(['--board', 'retire', 'preview']);
		const all = JSON.parse(automatic.out) as { cards: unknown[]; plan: string };
		expect(all.cards).toHaveLength(1000);
		expect(all.plan.length).toBeLessThan(500);
		const plan = await preview(h, retired.id);
		expect(await h.read('board/state.json')).toBe(raw);
		expect(
			(await h.command(['--board', 'retire', 'apply', plan, h.backup], 'alpha')).error,
		).toContain('human operator only');
		expect((await h.command(['--board', 'retire', 'apply', plan, h.backup])).error).toContain(
			'current v2 Team Window capability',
		);
		await h.report(4141);
		expect((await h.command(['--board', 'retire', 'apply', plan, h.backup])).error).toContain(
			'cannot verify the current Team Window',
		);
		await h.report();
		const lock = join(h.records, 'runtime', 'alpha', 'session.lock');
		await mkdir(lock);
		const lockNonce = randomUUID();
		await writeFile(
			join(lock, 'owner.json'),
			JSON.stringify({ pid: process.pid, nonce: lockNonce }),
		);
		expect((await h.command(['--board', 'retire', 'apply', plan, h.backup])).error).toContain(
			'current v2 capability for alpha',
		);
		const launchNonce = randomUUID();
		const capability = join(h.board, 'capability', 'seat');
		await mkdir(capability);
		await writeFile(
			join(capability, 'alpha.json'),
			JSON.stringify({
				pid: process.pid,
				lockNonce,
				launchNonce,
				version: 2,
			}),
		);
		await writeFile(
			join(h.records, 'runtime', 'alpha', 'activity.json'),
			JSON.stringify({
				workingOn: '',
				state: 'idle',
				updatedAt: retired.updatedAt,
				nonce: launchNonce,
			}),
		);
		const ready = await h.command(['--board', 'retire', 'preview', retired.id]);
		expect(JSON.parse(ready.out) as unknown).toMatchObject({ readers: { ready: true } });
		expect((await h.command(['stage-only', abandoned.id])).code).toBe(86);
		expect(await h.read('board/state.json')).toBe(raw);

		const apply = await h.command(['--board', 'retire', 'apply', plan, h.backup]);
		expect({ error: apply.error, code: apply.code }).toEqual({ error: '', code: 0 });
		const current = await h.read('board/state.json');
		const document = boardDocumentSchema.parse(JSON.parse(current) as unknown);
		expect(document.version).toBe(2);
		expect(boardDocumentSchema.options[0].safeParse(document).success).toBe(false);
		expect(document.items.length).toBe(999);
		expect(document.items.some(({ id }) => id === abandoned.id)).toBe(true);
		expect(document.history).toEqual([historyFor(abandoned)]);
		expect((await h.command(['--board', 'retire', 'apply', plan])).error).toContain('stale');
		expect(await h.read('board/state.json')).toBe(current);
		expect(
			JSON.parse((await h.command(['--board', 'show', retired.id])).out) as unknown,
		).toEqual(retired);
		expect(
			JSON.parse((await h.command(['--board', 'history', retired.id])).out) as unknown,
		).toEqual([legacy, historyFor(retired)]);
		expect(
			JSON.parse((await h.command(['--board', 'history', abandoned.id])).out) as unknown,
		).toEqual([historyFor(abandoned)]);
		const search = await h.command(['--board', 'search-retired', 'Preserve this comment']);
		expect(JSON.parse(search.out) as unknown).toEqual({ items: [retired], next: null });
		expect((await h.command(['--board', 'comment', retired.id, 'No edit'])).error).toContain(
			'read-only',
		);
		expect(
			(await h.command(['--board', 'update', retired.id, '2', '{"archived":false}'])).error,
		).toContain('read-only');
		expect((await h.command(['collision', retired.id])).out).toContain('already in use');

		const exportPath = join(h.root, 'export.json');
		expect(
			(await h.command(['--board', 'comment', abandoned.id, 'After retirement'])).code,
		).toBe(0);
		expect((await h.command(['--board', 'export-v1', exportPath])).code).toBe(0);
		const restored = boardDocumentSchema.parse(
			JSON.parse(await readFile(exportPath, 'utf8')) as unknown,
		);
		expect(restored.version).toBe(1);
		expect(restored.items.find(({ id }) => id === retired.id)).toEqual(retired);
		expect(restored.items.find(({ id }) => id === abandoned.id)?.comments.at(-1)?.body).toBe(
			'After retirement',
		);
		expect((await h.command(['--board', 'create', '{"title":"Recovered"}'])).code).toBe(0);
		expect(
			(await h.command(['--board', 'export-v1', join(h.root, 'too-large.json')])).error,
		).toContain('exceeds the v1 card limit');
		await unlink(join(lock, 'owner.json'));
		await rmdir(lock);
	} finally {
		await h.dispose();
	}
}, 60000);

test('Board warning boundary and blocked retirement are visible through CLI reads', async () => {
	const h = await retirementFixture();
	try {
		const items = Array.from({ length: 900 }, (_, index) => card(index));
		await h.seed(items.slice(1), []);
		expect((await h.command(['--board', 'list'])).out).not.toContain('capacityWarning');
		await h.seed(items, []);
		expect((await h.command(['--board', 'list'])).out).toContain('100 Board slots remaining');
		const target = card(0);
		const waiter: BoardItem = {
			...card(1),
			state: 'blocked',
			archived: false,
			blockedOn: { kind: 'task', target: target.id, reason: 'Still waiting' },
		};
		await h.seed([target, waiter], []);
		const result = await h.command(['--board', 'retire', 'preview', target.id]);
		expect(JSON.parse(result.out) as unknown).toMatchObject({
			plan: null,
			refused: [target.id],
		});
	} finally {
		await h.dispose();
	}
}, 15000);

test('retired search advances after an empty page and detects a changed archive root', async () => {
	const h = await retirementFixture();
	try {
		const items = Array.from({ length: 67 }, (_, index) => card(index));
		const last = items[65];
		const next = items[66];
		if (!last || !next) throw new Error('Missing fixture cards.');
		last.title = 'The unique needle';
		next.archived = false;
		await h.seed(items, []);
		await h.report();
		const plan = await preview(h);
		expect((await h.command(['--board', 'retire', 'apply', plan, h.backup])).code).toBe(0);
		const results = await h.command(['--board', 'search-retired', 'unique needle']);
		expect(results.code).toBe(0);
		const first = JSON.parse(results.out) as { items: unknown[]; next: string };
		expect(first.items).toEqual([]);
		expect(typeof first.next).toBe('string');
		const page = await h.command(['--board', 'search-retired', 'unique needle', first.next]);
		expect(JSON.parse(page.out) as unknown).toEqual({ items: [last], next: null });
		const another = await preview(h, next.id);
		expect((await h.command(['--board', 'retire', 'apply', another])).code).toBe(0);
		expect(
			(await h.command(['--board', 'search-retired', 'unique needle', first.next])).error,
		).toContain('search changed');
	} finally {
		await h.dispose();
	}
}, 30000);

test('a failed archive read-back leaves the original Board byte-for-byte intact', async () => {
	const h = await retirementFixture();
	try {
		const item = card(0);
		const raw = await h.seed([item], [historyFor(item)]);
		await h.report();
		const plan = await preview(h, item.id);
		expect((await h.command(['stage-only', item.id])).code).toBe(86);
		for (const file of await readdir(h.board)) {
			if (!file.startsWith('retirement-')) continue;
			const path = join(h.board, file);
			const value = JSON.parse(await readFile(path, 'utf8')) as { item?: unknown };
			if (value.item) await writeFile(path, '{}');
		}
		expect((await h.command(['--board', 'retire', 'apply', plan, h.backup])).error).toContain(
			'failed its digest check',
		);
		expect(await h.read('board/state.json')).toBe(raw);
	} finally {
		await h.dispose();
	}
}, 15000);

test('Board state remains unpublished when the durable archive barrier fails partway through', async () => {
	const h = await retirementFixture();
	try {
		const [first, second] = [card(0), card(1)];
		const original = await h.seed([first, second], [historyFor(first), historyFor(second)]);
		await h.report();
		const plan = await preview(h);
		const failure = await h.command([
			'fail-archive-barrier',
			'--board',
			'retire',
			'apply',
			plan,
			h.backup,
		]);
		expect(failure.error).toContain(
			'Interrupted archive publication after one durable rename.',
		);
		expect(await h.read('board/state.json')).toBe(original);
		const files = await readdir(h.board);
		expect(files.filter((file) => file.startsWith('retirement-'))).toHaveLength(1);
		expect(files.some((file) => file.endsWith('.tmp'))).toBe(false);
		expect((await h.command(['--board', 'retire', 'apply', plan, h.backup])).code).toBe(0);
		expect(
			JSON.parse((await h.command(['--board', 'history', first.id])).out) as unknown,
		).toEqual([historyFor(first)]);
	} finally {
		await h.dispose();
	}
}, 20000);

test('an interrupted final rename leaves the next Board writer in control', async () => {
	const h = await retirementFixture();
	try {
		const first = card(0);
		const second = card(1);
		const original = await h.seed([first, second], [historyFor(first)]);
		await h.report();
		const firstPlan = await preview(h, first.id);
		expect(
			(
				await h.command([
					'exit-before-final-rename',
					'--board',
					'retire',
					'apply',
					firstPlan,
					h.backup,
				])
			).code,
		).toBe(85);
		expect(await h.read('board/state.json')).toBe(original);
		expect((await h.command(['--board', 'comment', second.id, 'Later writer'])).code).toBe(0);
		const later = await h.read('board/state.json');
		expect(
			(await h.command(['--board', 'retire', 'apply', firstPlan, h.backup])).error,
		).toContain('stale');
		expect(await h.read('board/state.json')).toBe(later);

		await writeFile(join(h.backup, 'state.json'), later);
		const retry = await preview(h, first.id);
		const lostAck = await h.command([
			'exit-after-final-rename',
			'--board',
			'retire',
			'apply',
			retry,
			h.backup,
		]);
		expect({ code: lostAck.code, out: lostAck.out, error: lostAck.error }).toEqual({
			code: 84,
			out: '',
			error: '',
		});
		const published = await h.read('board/state.json');
		expect((await h.command(['--board', 'retire', 'apply', retry, h.backup])).error).toContain(
			'stale',
		);
		expect(await h.read('board/state.json')).toBe(published);
		const active = boardDocumentSchema.parse(JSON.parse(published) as unknown);
		expect(active.items.find(({ id }) => id === second.id)?.comments.at(-1)?.body).toBe(
			'Later writer',
		);
		expect(
			JSON.parse((await h.command(['--board', 'history', first.id])).out) as unknown,
		).toEqual([historyFor(first)]);
	} finally {
		await h.dispose();
	}
}, 30000);
