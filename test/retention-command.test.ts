import { afterEach, beforeEach, expect, test } from 'bun:test';
import { mkdirSync, writeFileSync } from 'node:fs';
import { mkdir, readFile, unlink } from 'node:fs/promises';

import { startRetention } from '../src/desktop/retention-loop.ts';
import { LockBusyError } from '../src/mail-files.ts';
import { plainProblem } from '../src/retention-files.ts';
import {
	retentionProgressPath,
	retentionResult,
	retentionResultPath,
} from '../src/retention-result.ts';
import { runRetention, type SeatReport } from '../src/retention-run.ts';
import { id, LATER, retentionStore } from './fixtures/retention-store.ts';

let store: Awaited<ReturnType<typeof retentionStore>>;
beforeEach(async () => {
	store = await retentionStore();
});
afterEach(() => store.dispose());

const log = () => store.at('logs', 'retention.json');
async function settled(path: string): Promise<string> {
	for (let tries = 0; tries < 200; tries += 1) {
		if (await Bun.file(path).exists()) return readFile(path, 'utf8');
		await Bun.sleep(25);
	}
	throw new Error(`Nothing was written to ${path}.`);
}

/** The first runtime fault that the clean-up records. */
async function faultText(): Promise<string> {
	for (let tries = 0; tries < 200; tries += 1) {
		for (const [path, value] of Object.entries(await store.snapshot())) {
			if (!path.startsWith('logs/runtime-faults/')) continue;
			const text = Buffer.from(value.split(' ')[1] ?? '', 'base64').toString();
			if (text.includes('Mail clean-up: ')) return text;
		}
		await Bun.sleep(25);
	}
	throw new Error('No fault was recorded.');
}

test('the operator counts, releases and stops; a named seat can do none of it', async () => {
	await store.handled(id(1));
	const before = await store.snapshot();
	const count = await store.run(['--retention', 'count']);
	expect(count.code).toBe(0);
	expect(count.out).toContain('Nothing was changed.');
	expect(count.out).toContain('mail: 0 would go, 1 stay (recent 1)');
	expect(count.out).toContain('Protected list: absent.');
	const lines = count.out.replaceAll('\r', '').trimEnd().split('\n');
	expect(lines[0]).toStartWith(`The result is saved to ${retentionResultPath()}. `);
	expect(lines.at(-1)).toBe(`Saved to ${retentionResultPath()}.`);
	const order = ['\nalpha\n', '\nbeta\n', '\nAll teammates: '].map((text) =>
		count.out.replaceAll('\r', '').indexOf(text),
	);
	expect(order[0]).toBeGreaterThan(0);
	expect(order).toEqual(order.toSorted((left, right) => left - right));
	for (const secret of [id(1), 'Fixture text', '.md']) expect(count.out).not.toContain(secret);
	const after = await store.snapshot();
	expect(Reflect.deleteProperty(after, 'logs/retention-count.txt')).toBe(true);
	expect(after).toEqual(before);

	for (const args of [['count'], ['release', '--protected-list', 'none'], ['stop']]) {
		const refused = await store.run(['--retention', ...args], 'alpha');
		expect(refused.code).not.toBe(0);
	}
	const settings = store.at('settings', 'retention.json');
	expect((await store.run(['--retention', 'release'])).code).not.toBe(0);
	const required = await store.run(['--retention', 'release', '--protected-list', 'required']);
	expect(required.code).not.toBe(0);
	expect(await Bun.file(settings).exists()).toBe(false);
	const released = await store.run(['--retention', 'release', '--protected-list', 'none']);
	expect(released.code).toBe(0);
	expect(released.out).toContain('Deleted mail cannot be brought back.');
	expect(JSON.parse(await readFile(settings, 'utf8'))).toMatchObject({ protectedList: 'none' });
	const stop = await store.run(['--retention', 'stop']);
	expect(stop.code).toBe(0);
	expect(stop.out).toContain('A clean-up that is running ends within a few seconds');
	expect(await Bun.file(settings).exists()).toBe(false);
});

test('a finished count leaves the text it showed, with its begin and its end', async () => {
	await store.handled(id(1));
	const list = JSON.stringify({ version: 1, ids: [id(1), id(2)] });
	await store.put(store.at('settings', 'retention-protected.json'), list);
	const shown = (await store.run(['--retention', 'count'])).out.replaceAll('\r', '').split('\n');
	const saved = (await readFile(retentionResultPath(), 'utf8')).split('\n');
	expect(saved[0]).toMatch(/^Count began 20\S+Z\.$/);
	expect(saved.at(-2)).toMatch(/^Count finished 20\S+Z\.$/);
	const [first, last] = [shown.indexOf('alpha'), shown.length - 2];
	expect(saved.slice(1, -2)).toEqual(shown.slice(first, last));
	expect(saved).toContain(
		'Of 2 listed messages, 0 stay because they are listed, 1 stay for an earlier reason, and 1 are in no archive that could be counted.',
	);
	for (const secret of [id(1), id(2), 'Fixture text', '.md'])
		expect(saved.join('\n')).not.toContain(secret);
	expect(await Bun.file(retentionProgressPath()).exists()).toBe(false);
});

test('a count that is interrupted leaves what it had, beside the earlier result', async () => {
	const earlier = await retentionResult(new Date());
	expect(await earlier.finish('earlier totals')).toBe(true);
	const before = await readFile(retentionResultPath(), 'utf8');
	const interrupted = await retentionResult(new Date('2026-12-28T06:00:00Z'));
	await interrupted.add('alpha\n  mail: 0 would go, 1 stay');
	expect(await readFile(retentionProgressPath(), 'utf8')).toBe(
		'Count began 2026-12-28T06:00:00.000Z.\nalpha\n  mail: 0 would go, 1 stay\nThis count is not finished.\n',
	);
	expect(await readFile(retentionResultPath(), 'utf8')).toBe(before);
	// The next count that finishes replaces both.
	expect((await store.run(['--retention', 'count'])).code).toBe(0);
	expect(await readFile(retentionResultPath(), 'utf8')).not.toContain('earlier totals');
	expect(await Bun.file(retentionProgressPath()).exists()).toBe(false);
});

test('a count whose file cannot be written goes on and says that it was not saved', async () => {
	await store.handled(id(1));
	await mkdir(retentionProgressPath(), { recursive: true });
	// Progress that can't be kept doesn't cost the result.
	const kept = await store.run(['--retention', 'count']);
	expect(kept.out.trimEnd()).toEndWith(`Saved to ${retentionResultPath()}.`);
	expect(await readFile(retentionResultPath(), 'utf8')).toContain('Count finished ');
	await unlink(retentionResultPath());
	await mkdir(retentionResultPath());
	const count = await store.run(['--retention', 'count']);
	expect(count.code).toBe(0);
	expect(count.out).toContain('mail: 0 would go, 1 stay (recent 1)');
	expect(count.out).toContain('All teammates: ');
	expect(count.out.trimEnd()).toEndWith(
		`Not saved: ${retentionResultPath()} could not be written.`,
	);
}, 30_000);

test('a count says for the whole protected list where its messages are', async () => {
	await store.handled(id(1));
	// This one has no read marker, which is checked before the list.
	await store.put(store.box('alpha', 'archive', `${id(2)}.md`), store.message(id(2)));
	const ids = [id(1), id(2), id(3), id(4)];
	const list = store.at('settings', 'retention-protected.json');
	await store.put(list, JSON.stringify({ version: 1, ids }));
	const pace = { stopped: () => false, pauseMs: 0 };
	const listed = { protected: 1, earlierReason: 1, notArchived: 2 };
	expect(await runRetention('count', pace, LATER)).toMatchObject({ listed });
	// A damaged list of deleted mail keeps that whole archive, listed messages included.
	await store.put(store.box('alpha', 'retired-mail.jsonl'), 'damaged\n');
	expect(await runRetention('count', pace, LATER)).toMatchObject({
		listed: { protected: 0, earlierReason: 2, notArchived: 2 },
	});
	await unlink(list);
	expect((await runRetention('count', pace, LATER))?.listed).toBeUndefined();
});

test('a count reports each teammate before it goes on to the next one', async () => {
	await store.handled(id(1));
	const seen: [string, number][] = [];
	const kept = ({ mail }: SeatReport): number =>
		Object.values(mail.keep).reduce((sum, files) => sum + files, 0);
	await runRetention('count', { stopped: () => false, pauseMs: 0 }, Date.now(), (name, seat) => {
		seen.push([name, kept(seat)]);
		// Beta's mailbox hasn't been read yet, so this message still counts.
		if (name !== 'alpha') return;
		mkdirSync(store.box('beta', 'archive'), { recursive: true });
		writeFileSync(store.box('beta', 'archive', `${id(2)}.md`), store.message(id(2)));
	});
	expect(seen).toEqual([
		['alpha', 1],
		['beta', 1],
	]);
});

test('the window runs one pass in a released store and records its counts', async () => {
	await store.handled(id(1));
	await store.release();
	startRetention(() => false, 0);
	expect(JSON.parse(await settled(log()))).toMatchObject({
		mode: 'delete',
		seats: { alpha: { mail: { remove: 0, keep: { recent: 1 } } } },
	});
});

test('the window does nothing without a release, while closing, or once ended', async () => {
	await store.handled(id(1));
	const before = await store.snapshot();
	startRetention(() => false, 0);
	await Bun.sleep(150);
	expect(await store.snapshot()).toEqual(before);
	await store.release();
	const released = await store.snapshot();
	startRetention(() => true, 0);
	startRetention(() => false, 20)();
	await Bun.sleep(150);
	expect(await store.snapshot()).toEqual(released);
});

test('a teammate with a problem is named in one runtime fault, without private paths', async () => {
	await store.handled(id(1));
	await store.release();
	await store.put(store.box('alpha', 'acks'), 'a file, not a folder');
	startRetention(() => false, 0);
	const fault = await faultText();
	expect(fault).toContain('Mail clean-up: alpha: A retention folder');
	expect(fault).not.toContain(store.records);
	expect(fault).not.toContain(id(1));
});

test('a pass stopped by a file error gives its code, never the file', async () => {
	await store.release();
	// A folder where alpha's hold belongs cannot be read as one.
	await mkdir(store.box('alpha', 'holds', `${id(1)}.json`), { recursive: true });
	startRetention(() => false, 0);
	const fault = await faultText();
	expect(fault).toContain('Mail clean-up: A file could not be read or changed (');
	for (const secret of [id(1), 'holds']) expect(fault).not.toContain(secret);
	const busy = new LockBusyError(store.box('alpha', 'acks', `${id(1)}.lock`));
	expect(plainProblem(busy)).toBe('A file could not be read or changed.');
});

test('a refused pass deletes nothing and says why in the runtime faults', async () => {
	await store.handled(id(1));
	await store.release('required');
	startRetention(() => false, 0);
	expect(await faultText()).toContain('protected mail list is missing');
	expect(await store.names('mailboxes', 'alpha', 'archive')).toEqual([`${id(1)}.md`]);
});
