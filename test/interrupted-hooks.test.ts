import { expect, test } from 'bun:test';

import { interruptedHooks, type ProcessRow } from '../src/interrupted-hooks.ts';

const hook = { id: 'first', pid: 100, beganAt: 10_000 };
const other = { id: 'second', pid: 200, beganAt: 20_000 };
const self: ProcessRow = { pid: process.pid, ppid: 1, started: 1 };
const row = (pid: number, ppid: number, started: null | number): ProcessRow => ({
	pid,
	ppid,
	started,
});
const read = (...rows: ProcessRow[]) => ({
	platform: 'win32' as const,
	snapshot: () => Promise.resolve({ count: rows.length + 1, rows: [self, ...rows] }),
});

test('one process list answers for every interrupted hook', async () => {
	let reads = 0;
	const rows = [self, row(101, 100, 10_050), row(102, 101, 10_060)];
	const found = await interruptedHooks([hook, other], {
		platform: 'win32',
		snapshot: () => {
			reads += 1;
			return Promise.resolve({ count: rows.length, rows });
		},
	});
	expect([...found]).toEqual([['first', 'running']]);
	expect(reads).toBe(1);
	expect([
		...(await interruptedHooks(
			[hook, other],
			read(row(101, 100, 10_050), row(201, 200, 20_050)),
		)),
	]).toEqual([
		['first', 'running'],
		['second', 'running'],
	]);
});

test('no interrupted hook reads no process list', async () => {
	const found = await interruptedHooks([], {
		platform: 'win32',
		snapshot: () => Promise.reject(new Error('must not be read')),
	});
	expect(found.size).toBe(0);
});

test('a process from before the admission does not hold the hook', async () => {
	// Its parent had the same number earlier: the shell admitted later never started it.
	expect((await interruptedHooks([hook], read(row(101, 100, 5_000)))).size).toBe(0);
});

test('an uncertain start time keeps the hook as unverified', async () => {
	for (const started of [null, hook.beganAt - 500]) {
		const found = await interruptedHooks([hook], read(row(101, 100, started)));
		expect([...found]).toEqual([['first', 'unverified']]);
	}
	// A certain match anywhere outranks an uncertain one.
	const both = read(row(101, 100, null), row(102, 100, 10_050));
	expect([...(await interruptedHooks([hook], both))]).toEqual([['first', 'running']]);
});

test('a list that is refused, malformed or incomplete keeps every hook as unverified', async () => {
	const lists: (() => Promise<unknown>)[] = [
		() => Promise.reject(new Error('timed out')),
		() => Promise.resolve('not a list'),
		() => Promise.resolve({ count: 0, rows: [] }),
		() => Promise.resolve({ count: 3, rows: [self] }),
		() => Promise.resolve({ count: 1, rows: [row(101, 1, 10_050)] }),
		() => Promise.resolve({ count: 2, rows: [self, { pid: 'x', ppid: 1, started: 1 }] }),
	];
	for (const snapshot of lists)
		expect([
			...(await interruptedHooks([hook, other], { platform: 'win32', snapshot })),
		]).toEqual([
			['first', 'unverified'],
			['second', 'unverified'],
		]);
});

test('known limit: a check whose own parent has also exited cannot be traced', async () => {
	// 101 ran under the hook and started 102, then exited. Nothing links 102 to the hook any more.
	expect((await interruptedHooks([hook], read(row(102, 101, 10_060)))).size).toBe(0);
});

test('elsewhere than Windows a dead shell still ends its hook', async () => {
	const found = await interruptedHooks([hook], {
		platform: 'linux',
		snapshot: () => Promise.reject(new Error('must not be read')),
	});
	expect(found.size).toBe(0);
});
