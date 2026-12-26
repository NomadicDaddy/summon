import { afterEach, beforeEach, expect, test } from 'bun:test';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { tidyActivityHistory } from '../src/activity-history.ts';
import { addActivityNote, readActivityNotes } from '../src/activity-notes.ts';
import { ACTIVITY_RETENTION_MS } from '../src/activity-retention.ts';
import { teamActivity } from '../src/desktop/team-activity-data.ts';
import { runtimePath } from '../src/mail-session.ts';
import { mailHarness } from './fixtures/mail-harness.ts';

const HOUR = 3_600_000;
let fixture: Awaited<ReturnType<typeof mailHarness>>;
const previous = process.env.SUMMON_HOME;
beforeEach(async () => {
	fixture = await mailHarness();
	process.env.SUMMON_HOME = fixture.records;
	await mkdir(runtimePath('alpha'), { recursive: true });
});
afterEach(async () => {
	if (previous === undefined) delete process.env.SUMMON_HOME;
	else process.env.SUMMON_HOME = previous;
	await fixture.dispose();
});

test('a teammate’s row carries the notes of its range, oldest first, and no other state', async () => {
	const now = Date.now();
	await addActivityNote('alpha', 'You set model to opus', now - 3 * HOUR);
	await addActivityNote('alpha', 'You set effort to low', now - HOUR);
	const row = async (hours: number) =>
		(await teamActivity(hours * HOUR, now)).find(({ slug }) => slug === 'alpha');
	expect((await row(8))?.notes).toEqual([
		{ at: now - 3 * HOUR, text: 'You set model to opus' },
		{ at: now - HOUR, text: 'You set effort to low' },
	]);
	expect((await row(2))?.notes).toEqual([{ at: now - HOUR, text: 'You set effort to low' }]);
	expect((await row(8))?.spans.map(({ state }) => state)).toEqual(['no-record']);
});

test('notes that cannot be read leave the history as it is', async () => {
	await writeFile(join(runtimePath('alpha'), 'activity-notes.json'), 'broken');
	const row = (await teamActivity(HOUR)).find(({ slug }) => slug === 'alpha');
	expect(row?.problem).toBeUndefined();
	expect(row?.notes).toEqual([]);
	// The sweep still tidies the history itself.
	const history = join(runtimePath('alpha'), 'activity-history.jsonl');
	const old = new Date(Date.now() - 2 * ACTIVITY_RETENTION_MS).toISOString();
	const line = (text: string) => JSON.stringify({ at: old, launch: null, state: 'busy', text });
	await writeFile(history, `${line('First')}\n${line('Second')}\n`);
	await tidyActivityHistory();
	expect(await readFile(history, 'utf8')).not.toContain('First');
});

test('expired notes are not shown, and the sweep deletes them from the file', async () => {
	const now = Date.now();
	await addActivityNote('alpha', 'Old words', now - ACTIVITY_RETENTION_MS - 1);
	await addActivityNote('alpha', 'New words', now - ACTIVITY_RETENTION_MS + HOUR);
	expect((await readActivityNotes('alpha', now)).map(({ text }) => text)).toEqual(['New words']);
	const file = join(runtimePath('alpha'), 'activity-notes.json');
	expect(await readFile(file, 'utf8')).toContain('Old words');
	await tidyActivityHistory();
	expect(await readFile(file, 'utf8')).not.toContain('Old words');
	expect(await readFile(file, 'utf8')).toContain('New words');
});
