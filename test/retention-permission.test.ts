import { afterEach, beforeEach, expect, test } from 'bun:test';
import { rmSync, writeFileSync } from 'node:fs';

import { runRetention } from '../src/retention-run.ts';
import { id, LATER, retentionStore } from './fixtures/retention-store.ts';

let store: Awaited<ReturnType<typeof retentionStore>>;
beforeEach(async () => {
	store = await retentionStore();
	await store.release();
});
afterEach(() => store.dispose());

const release = () => store.at('settings', 'retention.json');
const protectedList = () => store.at('settings', 'retention-protected.json');

/** One pass in which `change` happens when the pass asks for the given time whether to go on. */
async function passWith(change: () => void, question = 3) {
	let asked = 0;
	const stopped = (): boolean => {
		asked += 1;
		if (asked === question) change();
		return false;
	};
	const report = await runRetention('delete', { stopped, pauseMs: 0, recheckMs: 0 }, LATER);
	if (!report) throw new Error('The pass never started.');
	return report;
}
const archived = () => store.names('mailboxes', 'alpha', 'archive');

test('stopping during a pass keeps every message that has not gone yet', async () => {
	for (const number of [1, 2, 3]) await store.handled(id(number));
	// The first question is alpha's turn, then one for each message.
	const report = await passWith(() => {
		rmSync(release());
	});
	expect(report.seats.alpha?.mail).toEqual({ remove: 1, keep: { stopped: 2 } });
	expect(report.seats.beta?.unreached).toBe(true);
	expect(report.problem).toBeUndefined();
	expect(await archived()).toEqual([`${id(2)}.md`, `${id(3)}.md`]);
});

test('stopping during a pass keeps the wake records that are left too', async () => {
	await store.put(store.at('runtime', 'alpha', 'room.cursor'), '100');
	for (const through of [1, 2, 3])
		await store.wake({ source: 'room', key: 'local', through, ids: [] });
	const report = await passWith(() => {
		rmSync(release());
	});
	expect(report.seats.alpha?.wake).toEqual({ remove: 1, keep: { stopped: 2 } });
	expect(await store.names('runtime', 'alpha', 'wake-deliveries')).toHaveLength(2);
});

test('stopping before leftovers are cleared leaves them for a later pass', async () => {
	await store.handled(id(1));
	await store.pass();
	await store.put(store.box('alpha', 'delivery', `${id(1)}.read`), '2026-10-02T00:00:00.000Z');
	await passWith(() => {
		rmSync(release());
	}, 2);
	expect(await store.names('mailboxes', 'alpha', 'delivery')).toContain(`${id(1)}.read`);
});

test('a list changed during a pass protects the very next message', async () => {
	for (const number of [1, 2, 3]) await store.handled(id(number));
	const report = await passWith(() => {
		writeFileSync(protectedList(), JSON.stringify({ version: 1, ids: [id(2)] }));
	});
	expect(report.seats.alpha?.mail).toEqual({ remove: 2, keep: { protected: 1 } });
	expect(await archived()).toEqual([`${id(2)}.md`]);
});

test('a release or list that breaks during a pass ends it and says why', async () => {
	for (const number of [1, 2]) await store.handled(id(number));
	const report = await passWith(() => {
		writeFileSync(protectedList(), 'broken');
	});
	expect(report.seats.alpha?.mail).toEqual({ remove: 1, keep: { stopped: 1 } });
	expect(report.problem).toBe(
		'The protected mail list is unreadable, so the clean-up has stopped.',
	);
	expect(await archived()).toEqual([`${id(2)}.md`]);
});
