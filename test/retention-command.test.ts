import { afterEach, beforeEach, expect, test } from 'bun:test';
import { mkdirSync, writeFileSync } from 'node:fs';
import { mkdir, readFile } from 'node:fs/promises';

import { startRetention } from '../src/desktop/retention-loop.ts';
import { LockBusyError } from '../src/mail-files.ts';
import { plainProblem } from '../src/retention-files.ts';
import { runRetention, type SeatReport } from '../src/retention-run.ts';
import { id, retentionStore } from './fixtures/retention-store.ts';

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
	expect(count.out).toStartWith('Counting ');
	const order = ['\nalpha\n', '\nbeta\n', '\nAll teammates: '].map((text) =>
		count.out.replaceAll('\r', '').indexOf(text),
	);
	expect(order[0]).toBeGreaterThan(0);
	expect(order).toEqual(order.toSorted((left, right) => left - right));
	for (const secret of [id(1), 'Fixture text', '.md']) expect(count.out).not.toContain(secret);
	expect(await store.snapshot()).toEqual(before);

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
