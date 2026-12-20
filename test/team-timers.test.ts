import { afterEach, beforeEach, expect, spyOn, test } from 'bun:test';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import type { MentionScanDiagnostic } from '../src/desktop/mention-scan-metrics.ts';
import type { TeamEvent } from '../src/desktop/types.ts';

import { createBoardItem } from '../src/board.ts';
import { setCommunicationPause } from '../src/communication-state.ts';
import * as mentionWakes from '../src/desktop/mention-wakes.ts';
import { createTeamTimers } from '../src/desktop/team-timers.ts';
import { Team } from '../src/desktop/team.ts';
import { setHibernation } from '../src/hibernation.ts';
import { appendLocalEvent } from '../src/local-room.ts';
import { locked } from '../src/mail-files.ts';
import { finishRestWake, readRest } from '../src/rest.ts';
import { loadAgent, saveAgent } from '../src/store.ts';
import { initialMentionCursor, saveMentionCursor } from '../src/team-mentions.ts';
import { mailHarness } from './fixtures/mail-harness.ts';
import { stopHarness } from './fixtures/stop-harness.ts';

let fixture: Awaited<ReturnType<typeof mailHarness>>;
const previous = process.env.SUMMON_HOME;
beforeEach(async () => {
	fixture = await mailHarness();
	process.env.SUMMON_HOME = fixture.records;
});
afterEach(async () => {
	if (previous === undefined) delete process.env.SUMMON_HOME;
	else process.env.SUMMON_HOME = previous;
	await fixture.dispose();
});

function harness(ownedTeam?: Team, previousTeamStart: string | null = null, initialCursor = 0) {
	const sent: TeamEvent[] = [];
	const diagnostics: MentionScanDiagnostic[] = [];
	const team =
		ownedTeam ??
		new Team(
			'bun',
			'cli.ts',
			(event) => sent.push(event),
			() => {
				throw new Error('Unexpected provider launch');
			},
		);
	let halted = false;
	let canSend = true;
	const timers = createTeamTimers({
		team,
		send: (event) => sent.push(event),
		canSend: () => canSend,
		halted: () => halted,
		initialCursor,
		previousTeamStart,
		onMentionDiagnostic: (diagnostic) => diagnostics.push(diagnostic),
	});
	return {
		team,
		timers,
		sent,
		diagnostics,
		halt: () => {
			halted = true;
		},
		allowSend: (value: boolean) => {
			canSend = value;
		},
	};
}
const post = () =>
	appendLocalEvent({
		sender: { kind: 'user', id: 'operator' },
		text: 'Fixture room event',
		replyTo: null,
		source: 'local',
	});

test('mention polling persists each event cursor and recovers only once', async () => {
	const h = harness();
	await post();
	await post();
	await saveMentionCursor(0);
	const recovered = spyOn(h.team, 'recoverMissedMentionWakes').mockResolvedValue();
	const seen: number[] = [];
	const wake = spyOn(h.team, 'wakeMentions').mockImplementation(async () => {
		seen.push(await initialMentionCursor());
	});
	try {
		await h.timers.scanMentions();
		expect(seen).toEqual([0, 1]);
		expect(await initialMentionCursor()).toBe(2);
		const firstScan = h.diagnostics[0];
		if (firstScan?.kind !== 'scan') throw new Error('Missing first scan diagnostic');
		expect(firstScan.outcome).toBe('complete');
		await h.timers.scanRest();
		const restScan = h.diagnostics.find((record) => record.kind === 'rest-scan');
		expect(restScan?.rest?.ownerCount).toBe(2);
		expect(restScan?.rest?.slowestOwners.map((owner) => owner.name).sort()).toEqual([
			'alpha',
			'beta',
		]);
		expect(restScan?.rest?.slowestOwners).toHaveLength(2);
		const firstOwner = restScan?.rest?.slowestOwners[0];
		expect(firstOwner?.outcome).toBe('unchanged');
		expect(Number.isFinite(firstOwner?.durationMs)).toBe(true);
		expect(Number.isFinite(firstOwner?.wakeMs)).toBe(true);
		expect(Number.isFinite(firstOwner?.errorMs)).toBe(true);
		for (const stage of [
			'hibernation',
			'communication',
			'schedules',
			'recovery',
			'events',
			'settings',
			'wake',
			'cursor',
			'flush',
		] as const)
			expect(firstScan.stagesMs).toHaveProperty(stage);
		await h.timers.scanMentions();
		expect(seen).toEqual([0, 1]);
		expect(recovered).toHaveBeenCalledTimes(1);
	} finally {
		wake.mockRestore();
		recovered.mockRestore();
		await h.timers.stop();
	}
});

test('paused communication leaves the cursor unchanged and does not wake', async () => {
	const h = harness();
	await post();
	await saveMentionCursor(0);
	await setCommunicationPause(true);
	const wake = spyOn(h.team, 'wakeMentions').mockResolvedValue();
	try {
		await h.timers.scanMentions();
		expect(await initialMentionCursor()).toBe(0);
		expect(wake).not.toHaveBeenCalled();
		expect(h.diagnostics).toMatchObject([{ kind: 'scan', outcome: 'paused', skippedTicks: 0 }]);
	} finally {
		wake.mockRestore();
		await h.timers.stop();
	}
});

test('failed mention scan records its stage and reports the error', async () => {
	const h = harness();
	const failure = new Error('fixture hibernation failure');
	const sync = spyOn(h.team, 'syncHibernation').mockRejectedValue(failure);
	const report = spyOn(h.team, 'error').mockImplementation(() => {});
	try {
		await h.timers.scanMentions();
		expect(report).toHaveBeenCalledWith(failure);
		const failed = h.diagnostics[0];
		if (failed?.kind !== 'scan') throw new Error('Missing failed scan diagnostic');
		expect(failed.outcome).toBe('failed');
		expect(Number.isFinite(failed.stagesMs.hibernation)).toBe(true);
	} finally {
		report.mockRestore();
		sync.mockRestore();
		await h.timers.stop();
	}
});

test('overlapping scans are excluded and stop waits for the current scan', async () => {
	const h = harness();
	await setCommunicationPause(true);
	const entered = Promise.withResolvers<undefined>();
	const release = Promise.withResolvers<undefined>();
	const sync = spyOn(h.team, 'syncHibernation').mockImplementation(async () => {
		entered.resolve(undefined);
		await release.promise;
	});
	const scan = h.timers.scanMentions();
	await entered.promise;
	await h.timers.scanMentions();
	expect(sync).toHaveBeenCalledTimes(1);
	expect(h.diagnostics).toMatchObject([
		{ kind: 'overlap', activeStage: 'hibernation', skippedTicks: 1 },
	]);
	let stopped = false;
	const stopping = h.timers.stop().then(() => {
		stopped = true;
	});
	await Promise.resolve();
	expect(stopped).toBe(false);
	release.resolve(undefined);
	await Promise.all([scan, stopping]);
	expect(stopped).toBe(true);
	expect(h.diagnostics).toMatchObject([
		{ kind: 'overlap', skippedTicks: 1 },
		{ kind: 'scan', outcome: 'paused', skippedTicks: 1 },
	]);
	const completed = h.diagnostics[1];
	if (completed?.kind !== 'scan') throw new Error('Missing completed scan diagnostic');
	expect(completed.stagesMs).toHaveProperty('hibernation');
	expect(completed.stagesMs).toHaveProperty('communication');
	await h.timers.scanMentions();
	expect(sync).toHaveBeenCalledTimes(1);
	sync.mockRestore();
});

test('roster and Board polling deduplicate changes and respect readiness and halt', async () => {
	const h = harness();
	const snapshot = spyOn(h.team, 'snapshot').mockResolvedValue({ agents: [], selected: '' });
	try {
		h.allowSend(false);
		await h.timers.checkRoster();
		await h.timers.checkBoard();
		expect(h.sent).toEqual([]);
		h.allowSend(true);
		await h.timers.checkRoster();
		await h.timers.checkBoard();
		await h.timers.checkRoster();
		await h.timers.checkBoard();
		expect(h.sent.map((event) => event.type)).toEqual(['snapshot', 'board']);
		h.team.selected = 'alpha';
		snapshot.mockResolvedValue({ agents: [], selected: 'alpha' });
		await createBoardItem({ title: 'Fixture task', owner: 'alpha' });
		await h.timers.checkRoster();
		await h.timers.checkBoard();
		expect(h.sent.map((event) => event.type)).toEqual([
			'snapshot',
			'board',
			'snapshot',
			'board',
		]);
		h.halt();
		await h.timers.checkRoster();
		await h.timers.checkBoard();
		expect(h.sent).toHaveLength(4);
	} finally {
		snapshot.mockRestore();
		await h.timers.stop();
	}
});

test('startup recovery leaves the claimed resume alone while other seats receive later work', async () => {
	const alpha = await loadAgent('alpha');
	if (!alpha) throw new Error('Missing fixture seat');
	await saveAgent('alpha', { ...alpha, provider: 'kilo' });
	const h = harness(stopHarness().team, new Date(Date.now() - 60_000).toISOString());
	for (const name of ['alpha', 'beta']) {
		expect((await fixture.run(['--rest', 'ready'], name)).code).toBe(0);
		const state = await readRest(name);
		if (!state) throw new Error('Missing fixture rest confirmation');
		await writeFile(
			join(fixture.records, 'runtime', name, 'rest.json'),
			JSON.stringify({ ...state, mode: 'stopped' }),
		);
	}
	await appendLocalEvent({
		sender: { kind: 'user', id: 'operator' },
		text: '@alpha Fixture addressed work',
		replyTo: null,
		source: 'local',
	});
	const alphaClaimed = Promise.withResolvers<undefined>();
	const resumeAlpha = Promise.withResolvers<undefined>();
	const start = h.team.start.bind(h.team);
	const started = spyOn(h.team, 'start').mockImplementation(async (name, select, reason) => {
		if (name === 'alpha' && reason === 'rest-work') {
			alphaClaimed.resolve(undefined);
			await resumeAlpha.promise;
		}
		await start(name, select, reason);
	});
	const rest = h.timers.scanRest();
	try {
		await alphaClaimed.promise;
		expect((await readRest('beta'))?.mode).toBe('stopped');
		await appendLocalEvent({
			sender: { kind: 'user', id: 'operator' },
			text: '@beta Work arriving on the next tick',
			replyTo: null,
			source: 'local',
		});
		await h.timers.scanMentions();
		expect(await initialMentionCursor()).toBe(2);
		expect((await readRest('alpha'))?.mode).toBe('waking');
		for (let attempt = 0; attempt < 20; attempt++) {
			await h.timers.scanRest();
			if ((await readRest('beta'))?.mode === 'awake') break;
			await Bun.sleep(50);
		}
		expect((await readRest('beta'))?.mode).toBe('awake');
		expect(started.mock.calls.filter(([name]) => name === 'alpha')).toHaveLength(1);
	} finally {
		resumeAlpha.resolve(undefined);
		await rest;
		started.mockRestore();
		await h.timers.stop();
		await h.team.shutdown();
	}
	expect((await readRest('alpha'))?.mode).toBe('awake');
	expect(
		h.diagnostics.some(
			(record) => record.kind === 'rest-scan' && record.overlappingTicks === 1,
		),
	).toBe(true);
}, 15000);

test('a held rest lock retains the addressed start while later Room work advances', async () => {
	const h = harness(stopHarness().team);
	const started = spyOn(h.team, 'start');
	const entered = Promise.withResolvers<undefined>();
	const release = Promise.withResolvers<undefined>();
	const holding = locked(
		join(fixture.records, 'runtime', 'alpha', 'rest.json.lock'),
		async () => {
			entered.resolve(undefined);
			await release.promise;
		},
	);
	try {
		await entered.promise;
		for (const target of ['alpha', 'beta']) {
			await appendLocalEvent({
				sender: { kind: 'user', id: 'operator' },
				text: `@${target} Fixture addressed work`,
				replyTo: null,
				source: 'local',
			});
		}
		const scan = h.timers.scanMentions();
		const finished = await Promise.race([
			scan.then(() => true),
			Bun.sleep(2000).then(() => false),
		]);
		expect(finished).toBe(true);
		expect(await initialMentionCursor()).toBe(2);
		expect(started.mock.calls.map(([name]) => name)).toEqual(['beta']);
		expect((await mentionWakes.readPendingMentionWake('alpha'))?.start).toEqual({
			id: 1,
			reason: 'mention',
		});
		await h.timers.stop();
		release.resolve(undefined);
		await holding;

		const restarted = harness(h.team, null, await initialMentionCursor());
		try {
			await restarted.timers.scanMentions();
			await restarted.timers.scanMentions();
			expect(started.mock.calls.map(([name]) => name)).toEqual(['beta', 'alpha']);
			expect((await mentionWakes.readPendingMentionWake('alpha'))?.start).toBeUndefined();
		} finally {
			await restarted.timers.stop();
		}
	} finally {
		release.resolve(undefined);
		await holding;
		await h.timers.stop();
		started.mockRestore();
		await h.team.shutdown();
	}
}, 15000);

test.each(['mention', 'recovery'] as const)(
	'%s retries the exact start after its first durable write fails',
	async (reason) => {
		const alpha = await loadAgent('alpha');
		if (!alpha) throw new Error('Missing fixture seat');
		await saveAgent('alpha', { ...alpha, provider: 'kilo' });
		const event = await appendLocalEvent({
			sender: { kind: 'user', id: 'operator' },
			text: '@alpha Fixture addressed work',
			replyTo: null,
			source: 'local',
		});
		const cursor = reason === 'recovery' ? event.id : 0;
		const since = reason === 'recovery' ? new Date(Date.now() - 60_000).toISOString() : null;
		await saveMentionCursor(cursor);
		const h = harness(stopHarness().team, since, cursor);
		const started = spyOn(h.team, 'start');
		const queue = spyOn(mentionWakes, 'queueMentionWake').mockRejectedValueOnce(
			new Error('Fixture deferred-start write failure'),
		);
		const entered = Promise.withResolvers<undefined>();
		const release = Promise.withResolvers<undefined>();
		const holding = locked(
			join(fixture.records, 'runtime', 'alpha', 'rest.json.lock'),
			async () => {
				entered.resolve(undefined);
				await release.promise;
			},
		);
		try {
			await entered.promise;
			await h.timers.scanMentions();
			expect(await initialMentionCursor()).toBe(cursor);
			expect(await mentionWakes.readPendingMentionWake('alpha')).toBeUndefined();
			expect(started).not.toHaveBeenCalled();
			expect(
				h.diagnostics.some(
					(record) => record.kind === 'scan' && record.outcome === 'failed',
				),
			).toBe(true);

			await h.timers.scanMentions();
			expect(await initialMentionCursor()).toBe(event.id);
			expect((await mentionWakes.readPendingMentionWake('alpha'))?.start).toEqual({
				id: event.id,
				reason,
			});
			release.resolve(undefined);
			await holding;
			await h.timers.scanMentions();
			expect(started.mock.calls.map(([name, , trigger]) => [name, trigger])).toEqual([
				['alpha', reason],
			]);
			expect((await mentionWakes.readPendingMentionWake('alpha'))?.start).toBeUndefined();
		} finally {
			release.resolve(undefined);
			await holding;
			await h.timers.stop();
			queue.mockRestore();
			started.mockRestore();
			await h.team.shutdown();
		}
	},
);

test('hibernation cancels a deferred start and preserves the unread Room event', async () => {
	const event = await appendLocalEvent({
		sender: { kind: 'user', id: 'operator' },
		text: '@alpha Fixture addressed work',
		replyTo: null,
		source: 'local',
	});
	await saveMentionCursor(event.id);
	await mentionWakes.queueMentionWake('alpha', event.id, false, 'mention');
	const h = harness(stopHarness().team, null, event.id);
	const started = spyOn(h.team, 'start');
	try {
		await setHibernation('alpha', true);
		await h.timers.scanMentions();
		expect(await mentionWakes.readPendingMentionWake('alpha')).toEqual({
			through: event.id,
			notify: false,
		});
		await setHibernation('alpha', false);
		await h.timers.scanMentions();
		expect(started).not.toHaveBeenCalled();
	} finally {
		await h.timers.stop();
		started.mockRestore();
		await h.team.shutdown();
	}
});

test('an uncertain rest outcome blocks a deferred Room start and startup recovery', async () => {
	const alpha = await loadAgent('alpha');
	if (!alpha) throw new Error('Missing fixture seat');
	await saveAgent('alpha', { ...alpha, provider: 'kilo' });
	expect((await fixture.run(['--rest', 'ready'], 'alpha')).code).toBe(0);
	const state = await readRest('alpha');
	if (!state) throw new Error('Missing rest confirmation');
	const restPath = join(fixture.records, 'runtime', 'alpha', 'rest.json');
	const owned = stopHarness();
	const h = harness(owned.team);
	const started = spyOn(h.team, 'start');
	const entered = Promise.withResolvers<undefined>();
	const release = Promise.withResolvers<undefined>();
	const holding = locked(`${restPath}.lock`, async () => {
		entered.resolve(undefined);
		await release.promise;
		await writeFile(restPath, JSON.stringify({ ...state, mode: 'waking', resume: true }));
	});
	try {
		await entered.promise;
		const event = await appendLocalEvent({
			sender: { kind: 'user', id: 'operator' },
			text: '@alpha Fixture addressed work',
			replyTo: null,
			source: 'local',
		});
		await h.timers.scanMentions();
		expect((await mentionWakes.readPendingMentionWake('alpha'))?.start?.id).toBe(event.id);
		release.resolve(undefined);
		await holding;
		await finishRestWake('alpha', state.id, 'Fixture uncertain rest wake');
		await h.timers.scanMentions();
		expect(started).not.toHaveBeenCalled();
		expect((await mentionWakes.readPendingMentionWake('alpha'))?.start).toBeUndefined();
		expect((await readRest('alpha'))?.mode).toBe('uncertain');
		expect(
			owned.events.some(
				(report) =>
					report.type === 'error' &&
					report.message.includes('inspect the failed rest resume'),
			),
		).toBe(true);

		const since = new Date(Date.parse(event.at) - 1000).toISOString();
		const restarted = harness(h.team, since, event.id);
		try {
			await restarted.timers.scanMentions();
			expect(started).not.toHaveBeenCalled();
		} finally {
			await restarted.timers.stop();
		}
	} finally {
		release.resolve(undefined);
		await holding;
		await h.timers.stop();
		started.mockRestore();
		await h.team.shutdown();
	}
});

test('a running seat can receive steering after a failed resume and manual start clears the hold', async () => {
	const alpha = await loadAgent('alpha');
	if (!alpha) throw new Error('Missing fixture seat');
	await saveAgent('alpha', { ...alpha, provider: 'kilo' });
	expect((await fixture.run(['--rest', 'ready'], 'alpha')).code).toBe(0);
	const state = await readRest('alpha');
	if (!state) throw new Error('Missing rest confirmation');
	const h = harness(stopHarness().team);
	const started = spyOn(h.team, 'start');
	try {
		await h.team.start('alpha', false, 'rest-work');
		await writeFile(
			join(fixture.records, 'runtime', 'alpha', 'rest.json'),
			JSON.stringify({ ...state, mode: 'waking', resume: true }),
		);
		await finishRestWake('alpha', state.id, 'Fixture notice failed after the resume launched');
		const steering = await appendLocalEvent({
			sender: { kind: 'user', id: 'operator' },
			text: '@alpha Fixture steering',
			replyTo: null,
			source: 'local',
		});
		await h.timers.scanMentions();
		expect((await mentionWakes.readPendingMentionWake('alpha'))?.through).toBe(steering.id);
		expect(started.mock.calls.map(([, , reason]) => reason)).toEqual(['rest-work']);
		expect((await readRest('alpha'))?.mode).toBe('uncertain');

		await h.team.stop('alpha');
		await h.team.start('alpha', false, 'operator');
		const nonce = h.team.sessions.get('alpha')?.launch.nonce;
		expect(await readRest('alpha')).toMatchObject({ mode: 'awake', nonce, resume: false });
		await h.team.stop('alpha');
		await appendLocalEvent({
			sender: { kind: 'user', id: 'operator' },
			text: '@alpha New work after manual recovery',
			replyTo: null,
			source: 'local',
		});
		await h.timers.scanMentions();
		expect(started.mock.calls.map(([, , reason]) => reason)).toEqual([
			'rest-work',
			'operator',
			'mention',
		]);
		expect(h.team.sessions.get('alpha')?.agent.status).toBe('running');
	} finally {
		await h.timers.stop();
		started.mockRestore();
		await h.team.shutdown();
	}
}, 30000);
