import { afterEach, beforeEach, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';

import type { Schedule, ScheduledRun } from '../src/schedule-store.ts';

import { locked } from '../src/mail-files.ts';
import { stopRetention } from '../src/retention-release.ts';
import { runRetention } from '../src/retention-run.ts';
import { RUN_MAX_AGE_MS } from '../src/schedule-retention.ts';
import {
	decodeScheduleState,
	encodeScheduleState,
	promptHash,
	storeScheduleState,
} from '../src/schedule-store.ts';
import { finishScheduledRun, listSchedules } from '../src/schedules.ts';
import { DAY, LATER, retentionStore } from './fixtures/retention-store.ts';

const NOW = Date.now();
const OLD = NOW - RUN_MAX_AGE_MS - 1;
const pace = { stopped: () => false, pauseMs: 0, recheckMs: 0 };
let store: Awaited<ReturnType<typeof retentionStore>>;
beforeEach(async () => {
	store = await retentionStore();
});
afterEach(() => store.dispose());

const statePath = () => store.at('schedules', 'state.json');
const deferralPath = () => store.at('schedules', 'run-deferrals.json');
const schedule: Schedule = {
	id: randomUUID(),
	owner: 'alpha',
	title: 'Daily look',
	prompt: 'The present scope.',
	everyMinutes: 1440,
	enabled: true,
	nextDueAt: NOW + DAY,
};
const run = (updatedAt: number, changes: Partial<ScheduledRun> = {}): ScheduledRun => ({
	id: randomUUID(),
	scheduleId: randomUUID(),
	owner: 'alpha',
	title: 'A run',
	prompt: 'Shared scope.',
	dueAt: 1,
	updatedAt,
	status: 'complete',
	result: 'Evidence.',
	...changes,
});
const seed = (runs: ScheduledRun[], schedules = [schedule], warnedStep?: number) =>
	store.put(
		statePath(),
		encodeScheduleState(
			storeScheduleState({
				version: 2,
				schedules,
				runs,
				...(warnedStep ? { warnedStep } : {}),
			}),
		),
	);
const release = async () => {
	const released = await store.run(['--retention', 'release', '--protected-list', 'none']);
	expect(released.code).toBe(0);
};
const state = async () => decodeScheduleState(await readFile(statePath(), 'utf8'));
const ids = async () => (await state()).runs.map(({ id }) => id);

test('finished runs older than 30 days go, and everything else stays as it was', async () => {
	const kept = [
		run(NOW - RUN_MAX_AGE_MS, { prompt: 'Exactly \ud800 thirty days. ' }),
		run(NOW, { status: 'failed' }),
		run(NOW + DAY),
		run(OLD, { status: 'dispatching' }),
		run(OLD, { status: 'delivered' }),
		run(OLD, { status: 'uncertain' }),
		run(OLD, { scheduleId: schedule.id }),
	];
	const gone = [
		run(OLD),
		run(OLD, { status: 'failed', prompt: 'Used by nobody else.' }),
		run(OLD - 1, { scheduleId: schedule.id }),
	];
	await seed([...gone, ...kept], [schedule], 3);
	const deferral = [{ by: 'operator', at: 1, until: 2 }];
	const [first, , , , delivered] = kept;
	await store.put(
		deferralPath(),
		JSON.stringify({ [gone[0]?.id ?? '']: deferral, [delivered?.id ?? '']: deferral }),
	);
	const before = await readFile(statePath(), 'utf8');

	const expected = {
		schedules: {
			runs: {
				remove: 3,
				keep: {
					recent: 2,
					'time unknown': 1,
					'not finished': 3,
					'newest of its schedule': 1,
				},
			},
		},
	};
	// Counting and a store without a release change nothing.
	expect(await runRetention('count', pace, NOW)).toMatchObject(expected);
	expect(await runRetention('delete', pace, NOW)).toBeUndefined();
	expect(await readFile(statePath(), 'utf8')).toBe(before);

	await release();
	expect(await runRetention('delete', pace, NOW)).toMatchObject(expected);
	const after = await state();
	expect(after.runs).toEqual(kept);
	expect(after.schedules).toEqual([schedule]);
	expect(Object.keys(after.prompts).sort()).toEqual(
		[promptHash(first?.prompt ?? ''), promptHash('Shared scope.')].sort(),
	);
	expect(after.warnedStep).toBeUndefined();
	expect(JSON.parse(await readFile(deferralPath(), 'utf8'))).toEqual({
		[delivered?.id ?? '']: deferral,
	});

	const second = await readFile(statePath(), 'utf8');
	expect(await runRetention('delete', pace, NOW)).toMatchObject({
		schedules: { runs: { remove: 0 } },
	});
	expect(await readFile(statePath(), 'utf8')).toBe(second);
});

test('a closing window deletes no run', async () => {
	await seed([run(OLD)]);
	await release();
	const report = await runRetention('delete', { ...pace, stopped: () => true }, NOW);
	expect(report?.schedules.runs).toEqual({ remove: 0, keep: { stopped: 1 } });
	expect(await ids()).toHaveLength(1);
});

for (const [how, recheckMs] of [
	['the window closes', 0],
	['the operator stops it', 60_000],
] as const)
	test(`nothing goes when ${how} while the clean-up waits for the lock`, async () => {
		await seed([run(OLD)]);
		await release();
		const before = await readFile(statePath(), 'utf8');
		let closing = false;
		const free = Promise.withResolvers<undefined>();
		const held = Promise.withResolvers<undefined>();
		const holder = locked(`${statePath()}.lock`, async () => {
			held.resolve(undefined);
			await free.promise;
		});
		await held.promise;
		const pass = runRetention('delete', { pauseMs: 0, recheckMs, stopped: () => closing }, NOW);
		await Bun.sleep(100);
		if (recheckMs) await stopRetention();
		else closing = true;
		free.resolve(undefined);
		await holder;
		expect((await pass)?.schedules.runs).toEqual({ remove: 0, keep: { stopped: 1 } });
		expect(await readFile(statePath(), 'utf8')).toBe(before);
	});

test('the notice of a run stays with it and goes with it, and the count says so', async () => {
	const [gone, recent] = [run(LATER - RUN_MAX_AGE_MS - 1), run(NOW)];
	for (const { id } of [gone, recent]) await store.handled(id);
	await seed([gone, recent]);
	await release();
	const expected = {
		schedules: { runs: { remove: 1, keep: { recent: 1 } } },
		seats: { alpha: { mail: { remove: 1, keep: { 'still referenced': 1 } } } },
	};
	expect(await runRetention('count', pace, LATER)).toMatchObject(expected);
	expect(await runRetention('delete', pace, LATER)).toMatchObject(expected);
	const notice = (key: string) => Bun.file(store.box('alpha', 'archive', `${key}.md`)).exists();
	expect(await notice(gone.id)).toBe(false);
	expect(await notice(recent.id)).toBe(true);
});

const old = () => run(LATER - RUN_MAX_AGE_MS - 1);
const mentions: [string, (gone: ScheduledRun) => Promise<void>][] = [
	[
		'a card',
		async (gone) => {
			await seed([gone]);
			await store.put(store.at('board', 'one.json'), JSON.stringify({ text: gone.id }));
		},
	],
	['a schedule', (gone) => seed([gone], [{ ...schedule, prompt: `Go on from ${gone.id}.` }])],
	['a run that stays', (gone) => seed([gone, run(NOW, { prompt: `After ${gone.id}.` })])],
	[
		"a deferral file that can't be read",
		async (gone) => {
			await seed([gone]);
			await store.put(deferralPath(), `{"${gone.id}"`);
		},
	],
];
test.each(mentions)('the notice of a deleted run stays while %s names it', async (_, mention) => {
	const gone = old();
	await store.handled(gone.id);
	await mention(gone);
	await release();
	for (const mode of ['count', 'delete'] as const)
		expect(await runRetention(mode, pace, LATER)).toMatchObject({
			schedules: { runs: { remove: 1 } },
			seats: { alpha: { mail: { remove: 0, keep: { 'still referenced': 1 } } } },
		});
	expect(await ids()).not.toContain(gone.id);
});

test('a prompt or deferral that goes with the run does not keep its notice', async () => {
	const [gone, other] = [old(), old()];
	other.prompt = `After ${gone.id}.`;
	await store.handled(gone.id);
	await seed([gone, other]);
	await store.put(
		deferralPath(),
		JSON.stringify({ [gone.id]: [{ by: 'operator', at: 1, until: 2 }] }),
	);
	await release();
	for (const mode of ['count', 'delete'] as const)
		expect(await runRetention(mode, pace, LATER)).toMatchObject({
			schedules: { runs: { remove: 2 } },
			seats: { alpha: { mail: { remove: 1 } } },
		});
});

test('a damaged run file stays as it is, is reported, and does not stop the mail', async () => {
	await seed([run(OLD)]);
	await release();
	const damaged = (await readFile(statePath(), 'utf8')).replace('"runs":', '"ruins":');
	await store.put(statePath(), damaged);
	const report = await runRetention('delete', pace, NOW);
	expect(report?.schedules).toEqual({
		runs: { remove: 0, keep: {} },
		problem: 'A file could not be read or changed.',
	});
	expect(Object.keys(report?.seats ?? {})).toEqual(['alpha', 'beta']);
	expect(await readFile(statePath(), 'utf8')).toBe(damaged);
});

test('deferrals that could not go are reported beside the deleted runs, and go later', async () => {
	const [old, open] = [run(OLD), run(NOW, { status: 'delivered' })];
	await seed([old, open]);
	await release();
	await store.put(deferralPath(), '{"damaged');
	expect((await runRetention('delete', pace, NOW))?.schedules).toEqual({
		runs: { remove: 1, keep: { 'not finished': 1 } },
		problem: 'A file could not be read or changed.',
	});
	expect(await ids()).toEqual([open.id]);

	const deferral = [{ by: 'operator', at: 1, until: 2 }];
	await store.put(deferralPath(), JSON.stringify({ [old.id]: deferral, [open.id]: deferral }));
	// No run is left to delete; what was left behind goes all the same.
	expect((await runRetention('delete', pace, NOW))?.schedules).toEqual({
		runs: { remove: 0, keep: { 'not finished': 1 } },
	});
	expect(JSON.parse(await readFile(deferralPath(), 'utf8'))).toEqual({ [open.id]: deferral });
});

test('a run that finishes meanwhile keeps its result', async () => {
	const open = run(OLD, { status: 'delivered' });
	delete open.result;
	const old = Array.from({ length: 300 }, () => run(OLD));
	await seed([...old, open]);
	await release();
	await Promise.all([
		runRetention('delete', pace, NOW),
		finishScheduledRun(open.id, 'complete', 'Done meanwhile.'),
	]);
	const left = (await listSchedules()).runs;
	expect(left).toMatchObject([{ id: open.id, status: 'complete', result: 'Done meanwhile.' }]);
});

test('the count names the runs, and says when they could not be counted', async () => {
	await seed([run(OLD), run(NOW)]);
	const count = await store.run(['--retention', 'count']);
	expect(count.out).toContain('Scheduled runs: 1 would go, 1 stay (recent 1).');
	await store.put(statePath(), 'damaged');
	const damaged = await store.run(['--retention', 'count']);
	expect(damaged.code).toBe(0);
	expect(damaged.out).toContain('Scheduled runs could not be counted: ');
});
