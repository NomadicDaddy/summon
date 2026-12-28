import { afterEach, beforeEach, expect, spyOn, test } from 'bun:test';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { type Hold, ownHolds, recordDecision } from '../src/mail-attention.ts';
import * as files from '../src/mail-files.ts';
import { mailboxPath } from '../src/mailbox.ts';

const id = '11111111-1111-4111-8111-111111111111';
let root: string;
let saved: string | undefined;

beforeEach(async () => {
	saved = process.env.SUMMON_HOME;
	root = await mkdtemp(join(tmpdir(), 'summon-holds-'));
	process.env.SUMMON_HOME = root;
	await mkdir(join(mailboxPath('alpha'), 'holds'), { recursive: true });
});
afterEach(async () => {
	if (saved === undefined) delete process.env.SUMMON_HOME;
	else process.env.SUMMON_HOME = saved;
	await rm(root, { recursive: true, force: true });
});

const file = (): string => join(mailboxPath('alpha'), 'holds', `${id}.json`);
const write = (hold: Partial<Hold>): Promise<void> =>
	writeFile(
		file(),
		JSON.stringify({
			id,
			agent: 'alpha',
			messageId: id,
			sender: 'beta',
			reason: 'why',
			proposal: 'what',
			digest: 'd',
			createdAt: '2026-01-01T00:00:00.000Z',
			decision: 'pending',
			userReference: '',
			...hold,
		}),
	);

test('a pending hold is read every time, so its decision shows at once', async () => {
	await write({});
	expect((await ownHolds('alpha'))[0]?.decision).toBe('pending');
	await write({ reason: 'changed' });
	expect((await ownHolds('alpha'))[0]?.reason).toBe('changed');
	await recordDecision('alpha', id, 'approve', 'Room #1');
	expect((await ownHolds('alpha'))[0]?.decision).toBe('approve');
});

test('a decided hold is read again only when the folder has changed', async () => {
	await write({ decision: 'approve', userReference: 'Room #1' });
	// A folder that changed within the last two seconds is not trusted yet.
	await Bun.sleep(2100);
	const reads = spyOn(files, 'optionalText');
	try {
		expect((await ownHolds('alpha'))[0]?.decision).toBe('approve');
		expect(reads).toHaveBeenCalledTimes(1);
		await ownHolds('alpha');
		await ownHolds('alpha');
		expect(reads).toHaveBeenCalledTimes(1);
	} finally {
		reads.mockRestore();
	}
	const [hold] = await ownHolds('alpha');
	await files.atomicWrite(file(), JSON.stringify({ ...hold, decision: 'decline' }));
	expect((await ownHolds('alpha'))[0]?.decision).toBe('decline');
	await rm(file());
	expect(await ownHolds('alpha')).toEqual([]);
});
