import { afterEach, beforeEach, expect, spyOn, test } from 'bun:test';
import * as fs from 'node:fs/promises';
import { join } from 'node:path';

import { initializeActivity } from '../src/agent-activity.ts';
import { boardPath } from '../src/board-document.ts';
import { appendLocalEvent } from '../src/local-room.ts';
import { locked } from '../src/mail-files.ts';
import { readRest, restSuppressed } from '../src/rest.ts';
import { mailHarness } from './fixtures/mail-harness.ts';

let fixture: Awaited<ReturnType<typeof mailHarness>>;
const previous = process.env.SUMMON_HOME;
beforeEach(async () => {
	fixture = await mailHarness();
	process.env.SUMMON_HOME = fixture.records;
	await initializeActivity('alpha', 'test-launch');
	expect((await fixture.run(['--rest', 'ready'], 'alpha')).code).toBe(0);
});
afterEach(async () => {
	if (previous === undefined) delete process.env.SUMMON_HOME;
	else process.env.SUMMON_HOME = previous;
	await fixture.dispose();
});

const restPath = () => join(fixture.records, 'runtime/alpha/rest.json');

/** Runs `during` once, while the check before an automatic notice reads the teammate's cards. */
async function suppressedWhile(during: () => Promise<void>): Promise<boolean> {
	const originalRead = fs.readFile;
	let reached = false;
	const reads = spyOn(fs, 'readFile').mockImplementation(
		new Proxy(originalRead, {
			async apply(target, receiver: unknown, args: unknown[]) {
				if (!reached && String(args[0]) === boardPath()) {
					reached = true;
					await during();
				}
				const result: unknown = Reflect.apply(target, receiver, args);
				return await result;
			},
		}),
	);
	try {
		const suppressed = await restSuppressed('alpha');
		expect(reached).toBe(true);
		return suppressed;
	} finally {
		reads.mockRestore();
	}
}

test('the check before a notice leaves the rest lock free while it looks for work', async () => {
	let entered = false;
	const suppressed = await suppressedWhile(() =>
		// One attempt: a held lock fails here at once instead of being waited for.
		locked(
			`${restPath()}.lock`,
			() => {
				entered = true;
				return Promise.resolve();
			},
			1,
		),
	);
	expect(entered).toBe(true);
	expect(suppressed).toBe(true);
	expect((await readRest('alpha'))?.mode).toBe('ready');
});

test('a rest confirmed while the check finds work keeps the notice back', async () => {
	await appendLocalEvent({
		sender: { kind: 'user', id: 'operator' },
		text: '@alpha Fixture addressed work',
		replyTo: null,
		source: 'local',
	});
	const confirmed = { ...(await readRest('alpha')), id: crypto.randomUUID(), through: 1 };
	expect(
		await suppressedWhile(() =>
			locked(`${restPath()}.lock`, () => fs.writeFile(restPath(), JSON.stringify(confirmed))),
		),
	).toBe(true);
	expect((await readRest('alpha'))?.id).toBe(confirmed.id);
	// Without a new confirmation the same work ends the rest.
	await fs.writeFile(restPath(), JSON.stringify({ ...confirmed, through: 0 }));
	expect(await restSuppressed('alpha')).toBe(false);
	expect((await readRest('alpha'))?.mode).toBe('wake-requested');
});

test('a rest cancelled during the check lets the notice through', async () => {
	const awake = { ...(await readRest('alpha')), mode: 'awake' };
	expect(
		await suppressedWhile(() =>
			locked(`${restPath()}.lock`, () => fs.writeFile(restPath(), JSON.stringify(awake))),
		),
	).toBe(false);
	expect((await readRest('alpha'))?.mode).toBe('awake');
});
