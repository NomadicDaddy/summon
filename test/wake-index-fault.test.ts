// A Room submission that could not be indexed is a fault until the reconciliation has indexed it.
import { afterEach, beforeEach, expect, test } from 'bun:test';
import { mkdir, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';

import { checkpoint } from '../src/checkpoint.ts';
import { prepareLocalRoomNotice } from '../src/local-room-live.ts';
import { appendLocalEvent } from '../src/local-room.ts';
import { unresolvedWakeIndex } from '../src/wake-delivery-index.ts';
import { deliverWakeParts } from '../src/wake-delivery.ts';
import { wakeErrors } from '../src/wake-errors.ts';
import { mailHarness } from './fixtures/mail-harness.ts';

const NONCE = 'index-fixture';
const VARIABLES = ['SUMMON_HOME', 'SUMMON_AGENT', 'SUMMON_NONCE', 'SUMMON_ROOM_WAKE_QUIET_MS'];
const previous = VARIABLES.map((name) => [name, process.env[name]] as const);
let fixture: Awaited<ReturnType<typeof mailHarness>>;
beforeEach(async () => {
	fixture = await mailHarness();
	process.env.SUMMON_HOME = fixture.records;
	process.env.SUMMON_AGENT = 'alpha';
	process.env.SUMMON_NONCE = NONCE;
	process.env.SUMMON_ROOM_WAKE_QUIET_MS = '0';
});
afterEach(async () => {
	for (const [name, value] of previous)
		if (value === undefined) Reflect.deleteProperty(process.env, name);
		else process.env[name] = value;
	await fixture.dispose();
});

async function readEverything(): Promise<void> {
	const page = await checkpoint();
	const final = await checkpoint(String(page.receipt));
	await checkpoint(String(final.receipt));
}
const post = (text: string) =>
	appendLocalEvent({
		sender: { kind: 'user', id: 'operator' },
		text,
		replyTo: null,
		source: 'local',
	});
const faults = async () =>
	(await wakeErrors('alpha')).map(({ stage, recoveredAt }) => ({
		stage,
		open: recoveredAt === undefined,
	}));

for (const reader of [NONCE, 'replacement-fixture'])
	test(`a missed index entry stays a fault until launch ${reader} has indexed it`, async () => {
		const index = join(fixture.records, 'runtime/alpha', `${NONCE}.room-wake-delivery`);
		await mkdir(index, { recursive: true });
		await post('First');
		const part = await prepareLocalRoomNotice('alpha', NONCE);
		if (!part) throw new Error('Missing Room notice.');
		await deliverWakeParts(
			'alpha',
			NONCE,
			[part],
			() => Promise.resolve(),
			() => Promise.resolve(true),
		);
		const stage = 'wake outcome reconciliation';
		expect(await faults()).toEqual([{ stage, open: true }]);

		process.env.SUMMON_NONCE = reader;
		await readEverything();
		expect(await faults()).toEqual([{ stage, open: true }]);
		expect(await unresolvedWakeIndex('alpha')).toHaveLength(1);

		await rm(index, { recursive: true });
		await post('Second');
		await readEverything();
		expect(await faults()).toEqual([{ stage, open: false }]);
		expect(await unresolvedWakeIndex('alpha')).toEqual([]);
		expect(await readFile(index, 'utf8')).toHaveLength(64);
	});
