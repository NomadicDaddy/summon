import { afterEach, beforeEach, expect, spyOn, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs/promises';
import { join } from 'node:path';

import { initializeActivity } from '../src/agent-activity.ts';
import { createBoardItem } from '../src/board.ts';
import { nudgeRest } from '../src/desktop/rest-nudge.ts';
import { tickRest } from '../src/desktop/rest.ts';
import { Team } from '../src/desktop/team.ts';
import { setHibernation } from '../src/hibernation.ts';
import { sendHuman } from '../src/local-room-access.ts';
import { pendingMessages, sendMessage } from '../src/mailbox.ts';
import { readRest, refreshRest, restSuppressed, stopForRest } from '../src/rest.ts';
import { answerRoom } from '../src/room-question-access.ts';
import { directlyAddressed } from '../src/room-wake.ts';
import { encodeScheduleState, storeScheduleState } from '../src/schedule-store.ts';
import {
	createSchedule,
	dispatchSchedules,
	listSchedules,
	restSchedules,
} from '../src/schedules.ts';
import { mailHarness } from './fixtures/mail-harness.ts';
import { bindIdleTurn } from './fixtures/provider-idle.ts';
import { notifyLocalRoom } from './fixtures/wake-notice.ts';

let fixture: Awaited<ReturnType<typeof mailHarness>>;
const previous = process.env.SUMMON_HOME;
beforeEach(async () => {
	fixture = await mailHarness();
	process.env.SUMMON_HOME = fixture.records;
	await initializeActivity('alpha', 'test-launch');
});
afterEach(async () => {
	if (previous === undefined) delete process.env.SUMMON_HOME;
	else process.env.SUMMON_HOME = previous;
	await fixture.dispose();
});
async function ready(): Promise<string> {
	const result = await fixture.run(['--rest', 'ready'], 'alpha');
	expect(result.code).toBe(0);
	const state = await readRest('alpha');
	if (!state) throw Error(result.error);
	return state.id;
}

test('a failed stop invalidates consent without claiming success or automatically resuming', async () => {
	const id = await ready();
	const failure = new Error('Fixture process-tree stop failed');
	const result: unknown = await stopForRest(
		'alpha',
		id,
		() => Promise.reject(failure),
		'claude',
	).catch((error: unknown) => error);
	expect(result).toBe(failure);
	const state = await readRest('alpha');
	expect(state?.mode).toBe('uncertain');
	expect(state?.resume).toBe(false);
	expect(state?.reason).toContain('Stop failed');
	expect(await restSuppressed('alpha')).toBe(false);
	let retried = false;
	const retry: unknown = await stopForRest(
		'alpha',
		id,
		() => {
			retried = true;
			return Promise.resolve();
		},
		'claude',
	).catch((error: unknown) => error);
	expect(retry).toBeInstanceOf(Error);
	if (!(retry instanceof Error)) throw new Error('Expected stale confirmation failure');
	expect(retry.message).toContain('Rest confirmation changed');
	expect(retried).toBe(false);
	const h = fakeTeam();
	await tickRest(h.team);
	expect(h.launches()).toBe(0);
	expect((await readRest('alpha'))?.mode).toBe('uncertain');
});
function fakeTeam() {
	let launches = 0;
	const team = new Team(
		'bun',
		'cli.ts',
		() => {},
		() => {
			launches++;
			return {
				pid: 1,
				onData: () => ({ dispose() {} }),
				onExit: () => ({ dispose() {} }),
				write() {},
				resize() {},
				kill() {},
			};
		},
	);
	return { team, launches: () => launches };
}
test('only explicit agent readiness enables stopping; new work invalidates the displayed confirmation', async () => {
	expect((await fixture.run(['--rest', 'ready'])).code).toBe(1);
	expect(await readRest('alpha')).toBeUndefined();
	const id = await ready();
	let stopped = 0;
	await sendMessage('beta', 'alpha', 'New assignment');
	const error: unknown = await stopForRest(
		'alpha',
		id,
		() => {
			stopped++;
			return Promise.resolve();
		},
		'claude',
	).catch((e: unknown) => e);
	expect(error).toBeInstanceOf(Error);
	expect(stopped).toBe(0);
	expect((await readRest('alpha'))?.mode).toBe('wake-requested');
});
test('routine and quoted room traffic stays unread without waking; direct addressing clears readiness', async () => {
	await ready();
	await sendHuman('Routine discussion');
	await sendHuman('> @alpha quoted timeline');
	const notices: string[] = [];
	await notifyLocalRoom('alpha', 'fixture', (text) => {
		notices.push(text);
		return Promise.resolve();
	});
	expect(notices).toHaveLength(0);
	expect(await restSuppressed('alpha')).toBe(true);
	expect(directlyAddressed('```\n@all\n```', 'alpha')).toBe(false);
	await sendHuman('@alpha please check this');
	expect(await restSuppressed('alpha')).toBe(false);
	await notifyLocalRoom('alpha', 'fixture', (text) => {
		notices.push(text);
		return Promise.resolve();
	});
	expect(notices).toHaveLength(1);
});
test('receipt-only mail permits rest; Doing cards block confirmation and refresh', async () => {
	await sendMessage('beta', 'alpha', 'Read receipt', { kind: 'receipt' });
	await ready();
	await createBoardItem({ title: 'Work', owner: 'alpha', state: 'doing' });
	expect((await fixture.run(['--rest', 'ready'], 'alpha')).code).toBe(1);
	expect((await refreshRest('alpha'))?.reason).toContain('Doing');
});

test('rest names the blocking room event and requires acknowledgement of the delivered batch', async () => {
	await sendHuman('@all restarted the Team Window');
	const blocked = await fixture.run(['--rest', 'ready'], 'alpha');
	expect(blocked.code).toBe(1);
	expect(blocked.error).toContain('Room message #1 after acknowledged cursor #0');
	expect(blocked.error).toContain('Read summon --checkpoint');
	const delivered = await fixture.run(['--checkpoint'], 'alpha');
	expect(delivered.code).toBe(0);
	const batch = JSON.parse(delivered.out) as { receipt: string };
	// Delivery alone must not authorize skipping the unread-message gate.
	expect((await fixture.run(['--rest', 'ready'], 'alpha')).code).toBe(1);
	const final = await fixture.run(['--checkpoint', batch.receipt], 'alpha');
	expect(final.code).toBe(0);
	expect((await fixture.run(['--rest', 'ready'], 'alpha')).code).toBe(1);
	expect(
		(
			await fixture.run(
				['--checkpoint', (JSON.parse(final.out) as { receipt: string }).receipt],
				'alpha',
			)
		).code,
	).toBe(0);
	await ready();
});
test('a due schedule wakes a Zzz-stopped owner once; hibernation forbids wake', async () => {
	await createSchedule({ owner: 'alpha', title: 'Fixture', prompt: 'No-op', everyMinutes: 1 });
	const id = await ready();
	await stopForRest('alpha', id, () => Promise.resolve(), 'claude');
	expect((await readRest('alpha'))?.mode).toBe('stopped');
	const state = await listSchedules();
	const schedule = state.schedules[0];
	if (!schedule) throw Error('Missing schedule');
	schedule.nextDueAt = 0;
	await fs.writeFile(
		join(fixture.records, 'schedules/state.json'),
		encodeScheduleState(storeScheduleState(state)),
	);
	const h = fakeTeam();
	await tickRest(h.team);
	await tickRest(h.team);
	expect(h.launches()).toBe(1);
	expect((await readRest('alpha'))?.mode).toBe('awake');
	await setHibernation('alpha', true);
	const saved = await readRest('alpha');
	await fs.writeFile(
		join(fixture.records, 'runtime/alpha/rest.json'),
		JSON.stringify({ ...saved, mode: 'stopped', resume: true }),
	);
	const other = fakeTeam();
	await tickRest(other.team);
	expect(other.launches()).toBe(0);
});

test('a deferred delivered run permits rest until due, then wakes the owner once with the same run', async () => {
	const schedule = await createSchedule({
		owner: 'alpha',
		title: 'Fixture [draft] *review*',
		prompt: 'Keep the original obligation',
		everyMinutes: 1,
	});
	const state = await listSchedules();
	const item = state.schedules[0];
	if (!item) throw new Error('Missing fixture schedule');
	const now = Date.now();
	item.nextDueAt = now - 1;
	const run = {
		id: randomUUID(),
		scheduleId: schedule.id,
		owner: schedule.owner,
		title: schedule.title,
		prompt: schedule.prompt,
		dueAt: now - 60_001,
		updatedAt: now - 60_000,
		status: 'delivered' as const,
	};
	state.runs.push(run);
	await fs.writeFile(
		join(fixture.records, 'schedules/state.json'),
		encodeScheduleState(storeScheduleState(state)),
	);
	expect((await fixture.run(['--rest', 'ready'], 'alpha')).error).toContain(run.id);
	const until = now + 600_000;
	const originalStorage = await fixture.read('schedules/state.json');
	expect((await restSchedules()).runs[0]?.deferral).toBeUndefined();
	const args = ['--schedule', 'defer', run.id, new Date(until).toISOString()];
	expect((await fixture.run(args, 'alpha')).error).toContain('cite a Room decision');
	const unrelated = await sendHuman(`@alpha Check run ${run.id} at ${args[3]}.`);
	expect((await fixture.run([...args, String(unrelated.id)], 'alpha')).code).toBe(1);
	const ask = async () => {
		const result = await fixture.run(
			['--schedule', 'request-deferral', run.id, new Date(until).toISOString()],
			'alpha',
		);
		expect(result.code).toBe(0);
		return JSON.parse(result.out) as { id: number; text: string };
	};
	const question = await ask();
	expect(question.text).toContain('**Fixture \\[draft\\] \\*review\\***');
	expect(question.text).toContain(new Date(until).toISOString());
	const refusal = await answerRoom(question.id, 1);
	expect((await fixture.run([...args, String(refusal.id)], 'alpha')).code).toBe(1);
	const decision = await answerRoom((await ask()).id, 0);
	const reference = String(decision.id);
	expect(
		(
			await fixture.run(
				['--schedule', 'defer', run.id, new Date(until + 1).toISOString(), reference],
				'alpha',
			)
		).error,
	).toContain('exact deferred time');
	expect((await fixture.run([...args, reference], 'beta')).code).toBe(1);
	expect((await fixture.run([...args, reference], 'alpha', { SUMMON_NONCE: 'stale' })).code).toBe(
		1,
	);
	expect((await fixture.run([...args, reference], 'alpha')).code).toBe(0);
	expect((await fixture.run([...args, reference], 'alpha')).code).toBe(0);
	expect((await listSchedules()).runs[0]?.deferral).toMatchObject({
		by: 'alpha',
		roomDecision: decision.id,
		until,
	});
	expect((await fixture.run(args)).code).toBe(0);
	expect((await fixture.run([...args, reference], 'alpha')).code).toBe(1);
	expect(await fixture.read('schedules/state.json')).toBe(originalStorage);
	const history = JSON.parse(await fixture.read('schedules/run-deferrals.json')) as Record<
		string,
		{ by: string; roomDecision?: number }[]
	>;
	expect(history[run.id]?.map(({ by, roomDecision }) => [by, roomDecision])).toEqual([
		['alpha', decision.id],
		['operator', undefined],
	]);
	expect((await restSchedules()).runs[0]?.deferral?.until).toBe(until);
	const sidecar = join(fixture.records, 'schedules/run-deferrals.json');
	const retainedDeferrals = await fixture.read('schedules/run-deferrals.json');
	await fs.writeFile(sidecar, '{bad deferral');
	expect((await restSchedules()).runs[0]?.deferral).toBeUndefined();
	expect((await fixture.run(['--rest', 'ready'], 'alpha')).error).toContain(run.id);
	await fs.unlink(sidecar);
	expect((await restSchedules()).runs[0]?.deferral).toBeUndefined();
	await fs.writeFile(sidecar, retainedDeferrals);
	let busy = true;
	const originalRead = fs.readFile;
	const reads = spyOn(fs, 'readFile').mockImplementation(
		new Proxy(originalRead, {
			apply(target, receiver: unknown, args: unknown[]) {
				if (busy && String(args[0]) === sidecar) {
					busy = false;
					return Promise.reject(
						Object.assign(new Error('Fixture read busy'), { code: 'EBUSY' }),
					);
				}
				return Reflect.apply(target, receiver, args) as unknown;
			},
		}),
	);
	try {
		expect((await restSchedules()).runs[0]?.deferral).toBeUndefined();
		expect((await restSchedules()).runs[0]?.deferral?.until).toBe(until);
	} finally {
		reads.mockRestore();
	}
	const first = await listSchedules();
	const deferred = first.runs[0];
	expect(deferred).toMatchObject({
		...run,
		deferral: { by: 'operator', until },
	});
	expect(deferred?.deferral?.at).toBeGreaterThanOrEqual(now);
	expect(first.schedules[0]?.nextDueAt).toBe(item.nextDueAt);
	const page = await fixture.run(['--checkpoint'], 'alpha');
	const final = await fixture.run(
		['--checkpoint', (JSON.parse(page.out) as { receipt: string }).receipt],
		'alpha',
	);
	expect(
		(
			await fixture.run(
				['--checkpoint', (JSON.parse(final.out) as { receipt: string }).receipt],
				'alpha',
			)
		).code,
	).toBe(0);
	const id = await ready();
	await stopForRest('alpha', id, () => Promise.resolve(), 'claude');

	const time = spyOn(Date, 'now').mockReturnValue(until - 1);
	try {
		const restarted = fakeTeam();
		await tickRest(restarted.team);
		expect(restarted.launches()).toBe(0);
		time.mockReturnValue(until);
		await tickRest(restarted.team);
		await tickRest(restarted.team);
		expect(restarted.launches()).toBe(1);
		expect((await readRest('alpha'))?.reason).toContain(run.id);
		await dispatchSchedules(
			() => Promise.resolve(true),
			async () => {},
			until,
		);
		const after = await listSchedules();
		expect(after.runs).toEqual(first.runs);
		expect(after.schedules[0]?.nextDueAt).toBe(item.nextDueAt);
	} finally {
		time.mockRestore();
	}
}, 25_000);
test('new owner card wakes a resting session; unrelated card does not', async () => {
	await ready();
	await createBoardItem({ title: 'Other work', owner: 'beta', state: 'backlog' });
	expect(await restSuppressed('alpha')).toBe(true);
	await createBoardItem({ title: 'Future work', owner: 'alpha', state: 'backlog' });
	expect(await restSuppressed('alpha')).toBe(false);
});

test('quoted mentions cannot revive a Zzz-stopped session and relaunch invalidates old consent', async () => {
	const id = await ready();
	await stopForRest('alpha', id, () => Promise.resolve(), 'claude');
	const h = fakeTeam();
	await h.team.wakeMentions(await sendHuman('> @alpha is quoted here'));
	expect(h.launches()).toBe(0);
	await initializeActivity('alpha', 'new-launch');
	expect((await refreshRest('alpha'))?.mode).toBe('awake');
	let stopped = false;
	const result: unknown = await stopForRest(
		'alpha',
		id,
		() => {
			stopped = true;
			return Promise.resolve();
		},
		'claude',
	).catch((error: unknown) => error);
	expect(result).toBeInstanceOf(Error);
	expect(stopped).toBe(false);
});

test('idle nudge asks once per episode and never confirms readiness or stops the terminal', async () => {
	const h = fakeTeam();
	await h.team.start('alpha');
	// The nudge needs idle activity from the session's own launch (tool-aware-idle-nudge).
	const launch = h.team.sessions.get('alpha')?.launch.nonce ?? 'no-session';
	await initializeActivity('alpha', launch);
	await bindIdleTurn(fixture.records, 'claude', 'alpha', launch);
	await nudgeRest(h.team, 'alpha', Date.now() + 11 * 60000);
	await nudgeRest(h.team, 'alpha', Date.now() + 12 * 60000);
	expect(await pendingMessages('alpha')).toHaveLength(1);
	expect(await readRest('alpha')).toBeUndefined();
	expect(h.team.sessions.get('alpha')?.agent.status).toBe('running');
});

test('interrupted wake is exposed as uncertain without another launch; live claim is preserved', async () => {
	await ready();
	const saved = await readRest('alpha');
	const path = join(fixture.records, 'runtime/alpha/rest.json');
	await fs.writeFile(path, JSON.stringify({ ...saved, mode: 'waking', wakePid: process.pid }));
	const h = fakeTeam();
	await tickRest(h.team);
	expect((await readRest('alpha'))?.mode).toBe('waking');
	// Omitted PID models a persisted claim whose owner is no longer identifiable.
	await fs.writeFile(path, JSON.stringify({ ...saved, mode: 'waking' }));
	await tickRest(h.team);
	await tickRest(h.team);
	expect((await readRest('alpha'))?.mode).toBe('uncertain');
	expect(h.launches()).toBe(0);
});
