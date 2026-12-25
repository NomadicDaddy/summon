import { expect, test } from 'bun:test';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import type { ActivityLine } from '../src/activity-history.ts';

import { teamActivity } from '../src/desktop/team-activity-data.ts';
import { presenceStore } from './fixtures/presence-groups.ts';

const HOUR = 60 * 60 * 1000;
const now = Date.parse('2026-12-25T12:00:00.000Z');
const store = presenceStore();
const path = (name: string): string =>
	join(store.records(), 'runtime', name, 'activity-history.jsonl');
type Entry = [
	hoursAgo: number,
	state: ActivityLine['state'],
	text?: string | undefined,
	launch?: string,
];
const seed = (entries: Entry[], tail = ''): Promise<void> =>
	writeFile(
		path('alpha'),
		entries
			.map(([hours, state, text, launch = 'one']) =>
				JSON.stringify({ at: new Date(now - hours * HOUR), launch, state, text }),
			)
			.join('\n') + `\n${tail}`,
	);
const row = async (hours: number) =>
	(await teamActivity(hours * HOUR, now)).find(({ slug }) => slug === 'alpha');
/** Each span as "from to state text", in hours before now. */
const spans = async (hours: number): Promise<string[]> =>
	((await row(hours))?.spans ?? []).map(({ from, to, state, text, open }) =>
		[(now - from) / HOUR, (now - to) / HOUR, state, text, open ? 'open' : undefined]
			.filter((part) => part !== undefined)
			.join(' '),
	);

test('spans cover the range without gaps, across two launches in one day', async () => {
	await seed([
		[6, 'ready'],
		[5, 'busy', 'Reading'],
		[4, 'busy', 'Writing'],
		[3, 'offline'],
		[2, 'ready', undefined, 'two'],
		[1, 'needs-user', 'Your choice', 'two'],
	]);
	expect(await spans(8)).toEqual([
		'8 6 no-record',
		'6 5 ready',
		'5 4 busy Reading',
		'4 3 busy Writing',
		'3 2 offline',
		'2 1 ready',
		'1 0 needs-you Your choice open',
	]);
});

test('a state from before the range is cut to its left edge', async () => {
	await seed([
		[30, 'busy', 'Reading'],
		[20, 'resting'],
		[2, 'unknown'],
		[1, 'offline', 'Hibernated'],
	]);
	expect(await spans(8)).toEqual(['8 2 resting', '2 1 no-record', '1 0 offline Hibernated open']);
});

test('a teammate without a history has no record, and is not called offline', async () => {
	expect(await spans(8)).toEqual(['8 0 no-record open']);
	expect((await row(8))?.problem).toBeUndefined();
});

test('a last line cut off by a crash is ignored', async () => {
	await seed([[2, 'busy', 'Reading']], '{"at":"2026-');
	expect(await spans(8)).toEqual(['8 2 no-record', '2 0 busy Reading open']);
});

test('text that expired is not shown before anything was pruned', async () => {
	await seed([
		[169, 'busy', 'Expired'],
		[1, 'ready'],
	]);
	expect(await spans(1000)).toEqual(['168 1 busy', '1 0 ready open']);
});

test('a history that cannot be read says why and hides nobody else', async () => {
	await mkdir(path('alpha'));
	expect(await spans(8)).toEqual(['8 0 no-record open']);
	expect((await row(8))?.problem).toBeTruthy();
	const rows = await teamActivity(8 * HOUR, now);
	expect(rows.map(({ slug }) => slug)).toEqual(['alpha', 'beta']);
	expect(rows[1]?.problem).toBeUndefined();
});
