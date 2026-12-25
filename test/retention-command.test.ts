import { afterEach, beforeEach, expect, test } from 'bun:test';
import { readFile } from 'node:fs/promises';

import { startRetention } from '../src/desktop/retention-loop.ts';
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
	expect(JSON.parse(await readFile(settings, 'utf8'))).toMatchObject({ protectedList: 'none' });
	expect((await store.run(['--retention', 'stop'])).code).toBe(0);
	expect(await Bun.file(settings).exists()).toBe(false);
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

test('a refused pass deletes nothing and says why in the runtime faults', async () => {
	await store.handled(id(1));
	await store.release('required');
	startRetention(() => false, 0);
	expect(await faultText()).toContain('protected mail list is missing');
	expect(await store.names('mailboxes', 'alpha', 'archive')).toEqual([`${id(1)}.md`]);
});
