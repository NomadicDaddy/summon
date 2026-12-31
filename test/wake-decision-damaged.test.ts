// A wake history that was read and is damaged is set aside once; one that can't be read stays.
import { afterEach, beforeEach, expect, mock, spyOn, test } from 'bun:test';
import * as fs from 'node:fs/promises';
import { join } from 'node:path';

import { latestWakeDecision, saveWakeDecision } from '../src/wake-decision.ts';
import { retainWakeError, wakeErrors } from '../src/wake-errors.ts';
import { mailHarness } from './fixtures/mail-harness.ts';

const NONCE = 'test-launch';
let fixture: Awaited<ReturnType<typeof mailHarness>>;
const previous = process.env.SUMMON_HOME;
beforeEach(async () => {
	fixture = await mailHarness();
	process.env.SUMMON_HOME = fixture.records;
	await fs.mkdir(folder(), { recursive: true });
});
afterEach(async () => {
	mock.restore();
	if (previous === undefined) delete process.env.SUMMON_HOME;
	else process.env.SUMMON_HOME = previous;
	await fixture.dispose();
});
const folder = (): string => join(fixture.records, 'runtime/alpha');
const path = (): string => join(folder(), 'wake-decisions.json');
const save = (now: number) =>
	saveWakeDecision('alpha', NONCE, { stage: 'delivery', result: 'submitted' }, now);
const aside = async (): Promise<string[]> =>
	(await fs.readdir(folder())).filter((name) => name.includes('.damaged-')).sort();

const damage: [string, Buffer][] = [
	['zeroed', Buffer.alloc(8000)],
	['empty', Buffer.alloc(0)],
	['cut off', Buffer.from('{"nonce":"test-launch","records":[{"at')],
	['of another shape', Buffer.from('{"nonce":4}')],
	['too large', Buffer.from(JSON.stringify('x'.repeat(64_001)))],
];
for (const [kind, bytes] of damage)
	test(`a history that is ${kind} is set aside unchanged, and a new one begins`, async () => {
		await fs.writeFile(path(), bytes);
		await save(1000);
		const kept = await aside();
		expect(kept).toHaveLength(1);
		expect(bytes.equals(await fs.readFile(join(folder(), kept[0] ?? 'missing')))).toBe(true);
		expect((await latestWakeDecision('alpha', NONCE))?.check.result).toBe('submitted');
		await save(200_000);
		expect(await aside()).toEqual(kept);
		const faults = await wakeErrors('alpha');
		expect(faults.map(({ stage }) => stage)).toEqual(['wake decision persistence']);
		expect(faults[0]?.recoveredAt).toBeString();
	});

test('only the newest three damaged histories are kept', async () => {
	for (const now of [9, 10, 100, 1000]) {
		await fs.writeFile(path(), `damaged ${now}`);
		await save(now);
	}
	const texts = await Promise.all(
		(await aside()).map((name) => fs.readFile(join(folder(), name), 'utf8')),
	);
	expect(texts.sort()).toEqual(['damaged 10', 'damaged 100', 'damaged 1000']);
	expect((await latestWakeDecision('alpha', NONCE))?.check.result).toBe('submitted');
});

test('a save ends the fault an earlier launch left open, and no other one', async () => {
	await retainWakeError('alpha', 'wake decision persistence', new Error('earlier'));
	await retainWakeError('alpha', 'wake outcome reconciliation', new Error('earlier'));
	await save(1000);
	const open = (await wakeErrors('alpha')).filter(({ recoveredAt }) => !recoveredAt);
	expect(open.map(({ stage }) => stage)).toEqual(['wake outcome reconciliation']);
});

const denied = () => Object.assign(new Error('denied'), { code: 'EACCES' });

test('a history that cannot be read stays as it is, and the next decision tries again', async () => {
	await save(1000);
	const before = await fs.readFile(path(), 'utf8');
	const { readFile } = fs;
	const spy = spyOn(fs, 'readFile').mockImplementation(((...args: Parameters<typeof readFile>) =>
		args[0] === path() ? Promise.reject(denied()) : readFile(...args)) as typeof readFile);
	await save(200_000);
	spy.mockRestore();
	expect(await fs.readFile(path(), 'utf8')).toBe(before);
	expect(await aside()).toEqual([]);
	expect((await wakeErrors('alpha'))[0]?.recoveredAt).toBeUndefined();
	await save(400_000);
	expect(await fs.readFile(path(), 'utf8')).not.toBe(before);
	expect((await wakeErrors('alpha'))[0]?.recoveredAt).toBeString();
});

test('a damaged history that cannot be set aside is not replaced', async () => {
	await fs.writeFile(path(), 'damaged');
	const { rename } = fs;
	const spy = spyOn(fs, 'rename').mockImplementation((from, to) =>
		from === path() ? Promise.reject(denied()) : rename(from, to),
	);
	await save(1000);
	spy.mockRestore();
	expect(await fs.readFile(path(), 'utf8')).toBe('damaged');
	await save(2000);
	expect(await aside()).toHaveLength(1);
	expect((await latestWakeDecision('alpha', NONCE))?.check.result).toBe('submitted');
});
