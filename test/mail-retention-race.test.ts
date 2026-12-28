import { afterEach, beforeEach, expect, test } from 'bun:test';
import { mkdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs';

import { mailNeeds } from '../src/mail-needs.ts';
import { retainMail } from '../src/mail-retention.ts';
import { retentionTally } from '../src/retention-tally.ts';
import { id, LATER, retentionStore } from './fixtures/retention-store.ts';

let store: Awaited<ReturnType<typeof retentionStore>>;
beforeEach(async () => {
	store = await retentionStore();
	await store.handled(id(1));
});
afterEach(() => store.dispose());

/** Run a pass in which `change` happens after the message was chosen and before it is deleted. */
async function changedAfterChoice(change: () => void): Promise<Record<string, number>> {
	const tally = retentionTally({ stopped: () => false, pauseMs: 0 });
	let asked = 0;
	await retainMail('alpha', tally, {
		now: LATER,
		apply: true,
		protectedIds: new Set(),
		listed: new Map(),
		wakeMail: new Set(),
		needs: await mailNeeds(),
		references: {
			refresh: () => Promise.resolve(),
			names: () => {
				asked += 1;
				// The last question of the first look; the second look runs under the locks.
				if (asked === 1) change();
				return false;
			},
		},
	});
	expect(tally.count.remove).toBe(0);
	expect(await store.names('mailboxes', 'alpha', 'archive')).toEqual([`${id(1)}.md`]);
	expect(await store.names('mailboxes', 'beta', 'sent-status')).toEqual([`${id(1)}.json`]);
	expect(await Bun.file(store.box('alpha', 'retired-mail.jsonl')).exists()).toBe(false);
	return tally.count.keep;
}

test('a hold placed after the choice keeps the message', async () => {
	const keep = await changedAfterChoice(() => {
		mkdirSync(store.box('alpha', 'holds'), { recursive: true });
		writeFileSync(store.box('alpha', 'holds', `${id(90)}.json`), `{"messageId":"${id(1)}"}`);
	});
	expect(keep).toEqual({ hold: 1 });
});

test('a message reopened into the inbox after the choice stays', async () => {
	const keep = await changedAfterChoice(() => {
		mkdirSync(store.box('alpha', 'inbox'), { recursive: true });
		writeFileSync(store.box('alpha', 'inbox', `${id(1)}.md`), store.message(id(1)));
	});
	expect(keep).toEqual({ 'not handled': 1 });
});

test('a read marker lost, or a read status queued, after the choice keeps the message', async () => {
	expect(
		await changedAfterChoice(() => rmSync(store.box('alpha', 'delivery', `${id(1)}.read`))),
	).toEqual({ 'no read marker': 1 });
	await store.handled(id(1));
	const keep = await changedAfterChoice(() => {
		mkdirSync(store.box('alpha', 'delivery', 'pending-read'), { recursive: true });
		writeFileSync(store.box('alpha', 'delivery', 'pending-read', `${id(1)}.json`), '{}');
	});
	expect(keep).toEqual({ 'read status pending': 1 });
});

test('a message touched after the choice is recent again', async () => {
	const keep = await changedAfterChoice(() => {
		const now = new Date(LATER - 1000);
		utimesSync(store.box('alpha', 'archive', `${id(1)}.md`), now, now);
	});
	expect(keep).toEqual({ recent: 1 });
});
