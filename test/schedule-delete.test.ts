import { afterEach, beforeEach, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import type { Schedule, ScheduledRun } from '../src/schedule-store.ts';

import { encodeScheduleState, storeScheduleState } from '../src/schedule-store.ts';
import { scheduleView } from '../src/schedule-view.ts';
import { dispatchSchedules, listSchedules } from '../src/schedules.ts';
import { mailHarness } from './fixtures/mail-harness.ts';

let fixture: Awaited<ReturnType<typeof mailHarness>>;
const previousHome = process.env.SUMMON_HOME;
const path = 'schedules/state.json';
const schedule = (owner: string, title: string): Schedule => ({
	id: randomUUID(),
	owner,
	title,
	prompt: 'The future scope.',
	everyMinutes: 10,
	enabled: true,
	nextDueAt: 10_000,
});
const runFor = (item: Schedule, status: ScheduledRun['status']): ScheduledRun => ({
	id: randomUUID(),
	scheduleId: item.id,
	owner: item.owner,
	title: `${item.title} at dispatch`,
	prompt: 'The retained scope.',
	dueAt: 1_000,
	updatedAt: 2_000,
	status,
	...(['complete', 'failed'].includes(status) ? { result: 'Retained evidence.' } : {}),
});

beforeEach(async () => {
	fixture = await mailHarness();
	process.env.SUMMON_HOME = fixture.records;
	await mkdir(join(fixture.records, 'schedules'));
});

afterEach(async () => {
	if (previousHome === undefined) delete process.env.SUMMON_HOME;
	else process.env.SUMMON_HOME = previousHome;
	await fixture.dispose();
});

async function seed(schedules: Schedule[], runs: ScheduledRun[]) {
	await writeFile(
		join(fixture.records, path),
		encodeScheduleState(storeScheduleState({ version: 2, schedules, runs })),
	);
}

test('delete refuses cross-owner, missing identity, unknown IDs and extra arguments without writes', async () => {
	const item = schedule('alpha', 'Finished task');
	await seed([item], []);
	const before = await fixture.read(path);
	for (const [args, agent, overrides, message] of [
		[[item.id], 'beta', {}, 'Only the owner or operator'],
		[[item.id], 'alpha', { SUMMON_NONCE: '' }, 'requires a named summon session'],
		[[randomUUID()], '', {}, 'Unknown schedule'],
		[[item.id, 'extra'], 'alpha', {}, 'Usage: summon --schedule'],
	] satisfies [string[], string, Record<string, string>, string][]) {
		const result = await fixture.run(['--schedule', 'delete', ...args], agent, overrides);
		expect(result.code).toBe(1);
		expect(result.error).toContain(message);
		expect(await fixture.read(path)).toBe(before);
	}
});

test('every unfinished status refuses deletion for the owner and operator', async () => {
	const item = schedule('alpha', 'Open task');
	for (const status of ['dispatching', 'delivered', 'uncertain'] as const) {
		const run = runFor(item, status);
		await seed([item], [run]);
		const before = await fixture.read(path);
		for (const caller of ['alpha', '']) {
			const result = await fixture.run(['--schedule', 'delete', item.id], caller);
			expect(result.code).toBe(1);
			expect(result.error).toContain(`${run.id} must be completed or failed first`);
			expect(await fixture.read(path)).toBe(before);
		}
	}
});

test('owner and operator delete just the schedule while run snapshots retain their visibility', async () => {
	const item = schedule('alpha', 'Retired task');
	const neighbour = schedule('beta', 'Other task');
	const run = runFor(item, 'complete');
	const failed = runFor(item, 'failed');
	const otherRun = runFor(neighbour, 'complete');
	const roster = [
		{ slug: 'alpha', name: 'Alpha' },
		{ slug: 'beta', name: 'Beta' },
	];
	for (const caller of ['alpha', '']) {
		const before = storeScheduleState({
			version: 2,
			schedules: [item, neighbour],
			runs: [run, failed, otherRun],
		});
		await writeFile(join(fixture.records, path), encodeScheduleState(before));
		const result = await fixture.run(['--schedule', 'delete', item.id], caller);
		expect(result.code).toBe(0);
		expect(result.out).toContain('Schedule deleted. Its runs were kept.');
		expect(await fixture.read(path)).toBe(
			encodeScheduleState({ ...before, schedules: [neighbour] }),
		);

		const list = await fixture.run(['--schedule', 'list'], 'alpha');
		expect(JSON.parse(list.out) as unknown).toEqual({
			version: 2,
			schedules: [],
			runs: [run, failed],
		});
		const kept = await fixture.run(['--schedule', 'run', run.id], 'alpha');
		expect(JSON.parse(kept.out) as unknown).toEqual(run);
		const denied = await fixture.run(['--schedule', 'run', run.id], 'beta');
		expect(denied.code).toBe(1);
		const summary = await fixture.run(['--schedule', 'summary'], 'alpha');
		expect(JSON.parse(summary.out) as unknown).toMatchObject({
			counts: { unfinished: 0, retained: 2 },
			unfinished: [],
			retained: [
				{ id: run.id, title: run.title, status: 'complete' },
				{ id: failed.id, title: failed.title, status: 'failed' },
			],
		});
		const view = scheduleView(await listSchedules(), roster);
		expect(view.owners.map((owner) => owner.schedules.map(({ id }) => id))).toEqual([
			[neighbour.id],
		]);
		const notifications: string[] = [];
		await dispatchSchedules(
			() => Promise.resolve(true),
			(owner) => {
				notifications.push(owner);
				return Promise.resolve();
			},
			item.nextDueAt,
		);
		expect(notifications).toEqual(['beta']);
		const after = await listSchedules();
		expect(after.schedules.map(({ id }) => id)).toEqual([neighbour.id]);
		expect(after.runs.filter(({ scheduleId }) => scheduleId === item.id)).toEqual([
			run,
			failed,
		]);
	}
});
